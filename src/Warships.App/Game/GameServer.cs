using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using System.Text.RegularExpressions;
using Warships.App.Geo;

namespace Warships.App.Game;

// Runs every sea. Game state is only ever changed on the game loop (TickAsync).
// Other threads (WebSocket connections, finished PostGIS queries) hand their work to
// the loop through _inbox, so the game state needs no locks.
//
// A player's path: browse the seas -> look at one sea's teams -> join a team in port
// -> the team launches -> captain one ship -> (ship sinks: watch the team) -> the whole
// team is sunk -> results -> back to that sea's teams.
public class GameServer(GeoStore geo, ILogger<GameServer> logger, IConfiguration config)
{
    // Presentation settings, from EVENT_SEA and EVENT_COUNTDOWN in .env (see "Event mode"
    // in README.md). With an event sea, Quick Play sends everyone into that one sea.
    private readonly string? _eventSea = config["Event:Sea"] is { Length: > 0 } eventSea ? eventSea : null;
    private readonly TimeSpan _launchCountdown = TimeSpan.FromSeconds(
        Math.Clamp(config.GetValue("Event:CountdownSeconds", Balance.LaunchCountdown.TotalSeconds), 5, 300));

    // Limited radar (LIMITED_RADAR in .env, off unless set): each team only sees enemies
    // within its ships' radar range. Off, everyone in a sea sees everyone, as the course's
    // "see all other users" requirement asks; turn it on for practice games.
    private readonly bool _limitedRadar = config.GetValue("Game:LimitedRadar", false);
    private readonly ConcurrentQueue<Action> _inbox = new();
    private readonly Dictionary<string, Sea> _seas = [];
    private readonly Dictionary<int, PlayerConnection> _connections = [];   // by user id
    private int _nextShipId = 1;
    private int _nextTeamId = 1;
    private int _nextMissileId = 1;
    private int _nextTorpedoId = 1;
    private int _nextCrateId = 1;
    private long _tickNumber;

    // Radar: the enemy ships each team can see this tick (team id -> ship ids).
    private Dictionary<int, HashSet<int>> _visible = [];
    private TimeSpan _lastTick = GameClock.Now;
    private TimeSpan _nextLobbyUpdate;
    private bool _positionsWereEmpty;

    public int PlayerCount { get; private set; }
    public int ShipCount { get; private set; }

    // How long each tick takes. It has 50 ms before the next one is due.
    public QueryTimer TickTimes { get; } = new();

    // A random id for this run of the game. Team ids start again from 1 when the app
    // restarts, so the chat server uses this to keep a new Team 1 out of an old one's chat.
    private readonly string _runId = Guid.NewGuid().ToString("N");

    // For the chat server (src/Warships.Chat): everyone looking at a sea or on a team, and
    // where. Game state is only read on the game loop, so this asks the loop through _inbox.
    public Task<ChatRooms> GetChatRoomsAsync()
    {
        var answer = new TaskCompletionSource<ChatRooms>(TaskCreationOptions.RunContinuationsAsynchronously);
        _inbox.Enqueue(() =>
        {
            var members = new List<ChatRoomMember>();
            foreach (var connection in _connections.Values)
            {
                var team = connection.Player?.Team;
                if ((team?.Sea ?? connection.Watching) is { } sea)
                {
                    members.Add(new ChatRoomMember(connection.UserId, sea.Id, sea.Name, team?.Id, team?.Name));
                }
            }
            answer.TrySetResult(new ChatRooms(_runId, members));
        });
        return answer.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    public async Task LoadSeasAsync()
    {
        foreach (var sea in await geo.LoadSeasAsync())
        {
            _seas[sea.Id] = sea;
        }
        foreach (var port in await geo.LoadPortsAsync())
        {
            _seas.GetValueOrDefault(port.SeaId)?.Ports.Add(port);
        }
    }

    // ---- Connections (each runs on its own task) ----

    public async Task RunConnectionAsync(WebSocket socket, int userId, string username, CancellationToken requestAborted)
    {
        var connection = new PlayerConnection(socket, userId, username);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(requestAborted);
        _inbox.Enqueue(() => Connect(connection));
        var sending = connection.RunSendLoopAsync(stop.Token);

        try
        {
            await ReceiveLoopAsync(connection, stop.Token);
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException)
        {
            // The browser closed the tab or lost its connection.
        }
        finally
        {
            _inbox.Enqueue(() => Disconnect(connection));
            connection.Close();
            stop.CancelAfter(TimeSpan.FromSeconds(2));
            await sending;
        }
    }

    private async Task ReceiveLoopAsync(PlayerConnection connection, CancellationToken cancel)
    {
        var buffer = new byte[4096];
        while (true)
        {
            var result = await connection.Socket.ReceiveAsync(new ArraySegment<byte>(buffer), cancel);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                return;
            }
            // Our commands are small text messages. Anything else isn't from our page.
            if (!result.EndOfMessage || result.MessageType != WebSocketMessageType.Text)
            {
                return;
            }
            HandleMessage(connection, buffer[..result.Count]);
        }
    }

    // Reads one command from the browser and queues it for the game loop. Ship commands
    // never name a ship: they always go to the ship this connection's user captains.
    private void HandleMessage(PlayerConnection connection, byte[] data)
    {
        if (!connection.AllowCommand())
        {
            return;
        }
        try
        {
            using var document = JsonDocument.Parse(data);
            var message = document.RootElement;
            switch (message.GetProperty("type").GetString())
            {
                case "watch":
                    var watchSea = message.TryGetProperty("sea", out var sea) && sea.ValueKind == JsonValueKind.String
                        ? sea.GetString()
                        : null;
                    _inbox.Enqueue(() => Watch(connection, watchSea));
                    break;
                case "join":
                    var joinSea = message.GetProperty("sea").GetString() ?? "";
                    int? teamId = message.TryGetProperty("team", out var team) && team.ValueKind == JsonValueKind.Number
                        ? team.GetInt32()
                        : null;
                    var shipClass = message.GetProperty("ship").GetString() ?? "";
                    _inbox.Enqueue(() => Join(connection, joinSea, teamId, shipClass));
                    break;
                case "quickplay":
                    _inbox.Enqueue(() => QuickPlay(connection));
                    break;                
                case "nameteam":
                    var teamName = message.GetProperty("name").GetString() ?? "";
                    _inbox.Enqueue(() => NameTeam(connection, teamName));
                    break;
                case "spectate":
                    var spectateSea = message.TryGetProperty("sea", out var shown) && shown.ValueKind == JsonValueKind.String
                        ? shown.GetString()
                        : null;
                    _inbox.Enqueue(() => Spectate(connection, spectateSea));
                    break;
                case "leave":
                    _inbox.Enqueue(() => Leave(connection));
                    break;
                case "helm":
                    var rudder = Math.Clamp(message.GetProperty("rudder").GetInt32(), -1, 1);
                    _inbox.Enqueue(() => Helm(connection, rudder));
                    break;
                case "throttle":
                    var level = Math.Clamp(message.GetProperty("level").GetInt32(), 0, Balance.ThrottleLevels);
                    _inbox.Enqueue(() => SetThrottle(connection, level));
                    break;
                case "fire":
                    var target = ReadPoint(message.GetProperty("at"));
                    var heavy = message.TryGetProperty("heavy", out var heavyFlag) && heavyFlag.ValueKind == JsonValueKind.True;
                    _inbox.Enqueue(() => Fire(connection, target, heavy));
                    break;
                case "ability":
                    GeoPoint? toward = message.TryGetProperty("at", out var at) && at.ValueKind == JsonValueKind.Array
                        ? ReadPoint(at)
                        : null;
                    _inbox.Enqueue(() => UseAbility(connection, toward));
                    break;
            }
        }
        catch (Exception e) when (e is JsonException or KeyNotFoundException or InvalidOperationException
                                      or FormatException or IndexOutOfRangeException)
        {
            // Malformed message: ignore it.
        }
    }

    private static GeoPoint ReadPoint(JsonElement element)
    {
        var point = new GeoPoint(element[0].GetDouble(), element[1].GetDouble());
        return GeoMath.IsValid(point) ? point : throw new FormatException("Coordinates out of range.");
    }

    // ---- The game loop ----

    public async Task TickAsync()
    {
        var now = GameClock.Now;
        // Normally 0.05 s. Capped so a stalled tick doesn't teleport ships.
        var seconds = Math.Clamp((now - _lastTick).TotalSeconds, 0, 0.25);
        _lastTick = now;

        while (_inbox.TryDequeue(out var work))
        {
            work();
        }

        LaunchReadyTeams(now);
        UpdateCrates(now);
        await MoveShipsAsync(seconds, now);

        // PostGIS gets every ship's position on every tick, so the splash queries below
        // see exactly where ships are right now.
        var allShips = _seas.Values.SelectMany(sea => sea.Ships.Values).ToList();
        if (allShips.Count > 0 || !_positionsWereEmpty)
        {
            try
            {
                await geo.WritePositionsAsync(allShips, now);
                _positionsWereEmpty = allShips.Count == 0;
            }
            catch (Exception e)
            {
                logger.LogError(e, "Writing ship positions failed");
            }
        }

        // With every position saved: who can see whom (limited radar only), and which torpedoes hit.
        await UpdateRadarAsync(_limitedRadar && allShips.Count > 0);
        await CheckTorpedoesAsync(now);

        // Supplies, 4 times a second: who is in a harbor, and who reached a crate.
        if (++_tickNumber % Balance.SupplyCheckEvery == 0)
        {
            await CheckPortsAsync(now);
            await CheckCratesAsync(now);
        }

        foreach (var sea in _seas.Values)
        {
            var landed = sea.Missiles.Where(missile => missile.LandsAt <= now).ToList();
            foreach (var missile in landed)
            {
                sea.Missiles.Remove(missile);
                await LandMissileAsync(sea, missile, now);
            }
        }

        foreach (var sea in _seas.Values)
        {
            BroadcastState(sea, now);
        }

        if (now >= _nextLobbyUpdate)
        {
            foreach (var connection in _connections.Values)
            {
                SendLobbyView(connection);
            }
            foreach (var sea in _seas.Values.Where(sea => sea.Spectators.Count > 0))
            {
                var scoreboard = ScoreboardMessage(sea, now);
                foreach (var screen in sea.Spectators)
                {
                    screen.Send(scoreboard);
                }
            }
            _nextLobbyUpdate = now + TimeSpan.FromSeconds(1);
        }

        PlayerCount = _seas.Values.Sum(sea => sea.Teams.Sum(team => team.Crew.Count));
        ShipCount = allShips.Count;
    }

    // Objective 4: every moving ship's next position is checked against the real
    // coastline (and the sea's edge) with one PostGIS query per tick.
    private async Task MoveShipsAsync(double seconds, TimeSpan now)
    {
        var moves = new List<(Ship Ship, GeoPoint Next)>();
        var torpedoMoves = new List<(Sea Sea, Torpedo Torpedo, GeoPoint Next, double Meters)>();
        foreach (var sea in _seas.Values)
        {
            foreach (var torpedo in sea.Torpedoes)
            {
                var meters = sea.TorpedoSpeedMetersPerSecond * seconds;
                torpedoMoves.Add((sea, torpedo, GeoMath.Move(torpedo.Position, torpedo.Heading, meters), meters));
            }
        }
        foreach (var sea in _seas.Values)
        {
            foreach (var ship in sea.Ships.Values)
            {
                ship.Turn(seconds);
                if (ship.Throttle > 0)
                {
                    moves.Add((ship, ship.NextPosition(sea.FullSpeedMetersPerSecond, seconds, now)));
                }
                else
                {
                    ship.Aground = false;
                }
            }
        }
        if (moves.Count == 0 && torpedoMoves.Count == 0)
        {
            return;
        }

        // One PostGIS water check for every moving ship and torpedo (torpedoes go in with
        // negative ids, so they can't be mistaken for ships).
        HashSet<int> offWater;
        try
        {
            offWater = await geo.FindOffWaterAsync(moves.Select(m => (m.Ship.Id, m.Ship.Sea.Id, m.Next))
                .Concat(torpedoMoves.Select(m => (-m.Torpedo.Id, m.Sea.Id, m.Next)))
                .ToList());
        }
        catch (Exception e)
        {
            // Without an answer, nobody moves this tick rather than risk sailing onto land.
            logger.LogError(e, "Water check failed");
            offWater = moves.Select(m => m.Ship.Id).Concat(torpedoMoves.Select(m => -m.Torpedo.Id)).ToHashSet();
            torpedoMoves.Clear();   // and torpedoes wait too, rather than hit a coast that isn't there
        }

        // A torpedo that reaches land bursts on the shore; one that has run its range sinks.
        foreach (var (sea, torpedo, next, meters) in torpedoMoves)
        {
            torpedo.RemainingMeters -= meters;
            if (offWater.Contains(-torpedo.Id))
            {
                sea.Torpedoes.Remove(torpedo);
                sea.Splashes.Add(new { missile = -torpedo.Id, at = Point(torpedo.Position), hits = Array.Empty<int>(), torpedo = true });
            }
            else if (torpedo.RemainingMeters <= 0)
            {
                sea.Torpedoes.Remove(torpedo);
            }
            else
            {
                torpedo.Position = next;
            }
        }

        foreach (var (ship, next) in moves)
        {
            ship.Aground = offWater.Contains(ship.Id);
            if (!ship.Aground)
            {
                ship.Position = next;
            }
        }
    }

    // A team sets sail when it's full, or when its countdown runs out.
    private void LaunchReadyTeams(TimeSpan now)
    {
        foreach (var sea in _seas.Values)
        {
            var ready = sea.Teams.Where(team => team.State == TeamState.Forming && (team.IsFull || now >= team.LaunchAt)).ToList();
            foreach (var team in ready)
            {
                team.State = TeamState.Launching;
                SendSeaViewToWatchers(sea);
                RunInBackground(async () =>
                {
                    try
                    {
                        var spots = await geo.SpawnPointsAsync(sea.Id, Balance.Classes.Length);
                        _inbox.Enqueue(() => PutTeamToSea(team, spots));
                    }
                    catch
                    {
                        _inbox.Enqueue(() => team.State = TeamState.Forming);   // try again next tick
                        throw;
                    }
                });
            }
        }
    }

    private void PutTeamToSea(Team team, List<GeoPoint> spots)
    {
        var sea = team.Sea;
        if (team.Crew.Count == 0)
        {
            sea.Teams.Remove(team);
            return;
        }

        var now = GameClock.Now;
        var index = 0;
        foreach (var player in team.Crew.Values)
        {
            var ship = new Ship(_nextShipId++, player, spots[index++ % spots.Count], heading: Random.Shared.Next(360))
            {
                ProtectedUntil = now + Balance.SpawnProtection,
            };
            player.Ship = ship;
            player.LaunchedAt = now;
            sea.Ships[ship.Id] = ship;
        }
        team.State = TeamState.AtSea;
        team.LaunchedAt = now;
        sea.RosterChanged = true;

        foreach (var player in team.Crew.Values)
        {
            player.Connection.Send(LaunchedMessage(player));
        }
        SendSeaViewToWatchers(sea);
    }

    // ---- Things players do (all run on the game loop) ----

    private void Connect(PlayerConnection connection)
    {
        // One game per account: opening a new tab replaces the old one.
        if (_connections.TryGetValue(connection.UserId, out var old))
        {
            if (old.Player is not null)
            {
                RemovePlayer(old.Player, GameClock.Now, sendResults: false);
            }
            old.Send(Json(new { type = "replaced" }));
            old.Close();
        }

        _connections[connection.UserId] = connection;
        connection.Send(Json(new { type = "hello", you = connection.UserId, username = connection.Username }));
        SendLobbyView(connection);
    }

    private void Disconnect(PlayerConnection connection)
    {
        StopSpectating(connection);
        if (connection.Player is not null)
        {
            RemovePlayer(connection.Player, GameClock.Now, sendResults: false);
        }
        if (IsCurrent(connection))
        {
            _connections.Remove(connection.UserId);
        }
    }

    // Look at one sea's teams (seaId) or at the list of seas (null).
    private void Watch(PlayerConnection connection, string? seaId)
    {
        if (!IsCurrent(connection) || connection.Player is not null)
        {
            return;   // in a team: stay with it
        }
        connection.Watching = seaId is not null && _seas.TryGetValue(seaId, out var sea) ? sea : null;
        SendLobbyView(connection);
    }

    // Join a team in port as the captain of one kind of ship. No team id = start a new team.
    private void Join(PlayerConnection connection, string seaId, int? teamId, string shipClassId)
    {
        var shipClass = Balance.Classes.FirstOrDefault(c => c.Id == shipClassId);
        if (!IsCurrent(connection) || connection.Player is not null || shipClass is null
            || !_seas.TryGetValue(seaId, out var sea))
        {
            return;
        }

        Team? team;
        if (teamId is null)
        {
            var number = sea.NextTeamNumber++;
            team = new Team(_nextTeamId++, $"Team {number}", number - 1, sea, GameClock.Now + _launchCountdown)
            {
                FounderId = connection.UserId,
            };
            sea.Teams.Add(team);
        }
        else
        {
            team = sea.Teams.FirstOrDefault(t => t.Id == teamId && t.State == TeamState.Forming);
            if (team is null || team.Crew.ContainsKey(shipClass.Id))
            {
                return;   // gone, already launched, or that ship is taken
            }
        }

        var player = new Player(connection, team, shipClass);
        StopSpectating(connection);
        team.Crew[shipClass.Id] = player;
        connection.Player = player;
        connection.Watching = sea;
        SendSeaViewToWatchers(sea);
    }
 // Quick Play: one tap puts you on a team. You go to the event sea if one is set, so a
 // whole audience ends up in the same battle, and otherwise to the busiest sea. There
 // you join the team in port with the most captains that still has a free ship, so
 // teams fill up and set sail quickly. If there's no such team, you start a new one.
 private void QuickPlay(PlayerConnection connection)
 {
     if (!IsCurrent(connection) || connection.Player is not null)
     {
         return;
     }

     var sea = DefaultSea();
     var team = sea.Teams
         .Where(t => t.State == TeamState.Forming && !t.IsFull)
         .OrderByDescending(t => t.Crew.Count)
         .ThenBy(t => t.LaunchAt)
         .FirstOrDefault();
     // The first free ship, in the order battleship, destroyer, patrol boat.
     var shipClass = Balance.Classes.First(c => team is null || !team.Crew.ContainsKey(c.Id));
     Join(connection, sea.Id, team?.Id, shipClass.Id);
 }
    // The captain who started a team can name it while it's in port. Names are 2 to 20
    // letters, digits, spaces, apostrophes, periods or hyphens, starting with a letter or
    // digit, and must differ from every other team's name in the sea. The browser shows
    // them as text only, never as HTML.
    private void NameTeam(PlayerConnection connection, string requested)
    {
        if (!IsCurrent(connection) || connection.Player?.Team is not { State: TeamState.Forming } team
            || team.FounderId != connection.UserId)
        {
            return;
        }
        var name = Regex.Replace(requested.Trim(), @"\s+", " ");
        string? problem = null;
        if (!TeamNamePattern.IsMatch(name))
        {
            problem = "Team names are 2 to 20 letters, digits, spaces, ' . or -, starting with a letter or digit.";
        }
        else if (team.Sea.Teams.Any(other => other != team && string.Equals(other.Name, name, StringComparison.OrdinalIgnoreCase)))
        {
            problem = "Another team in this sea already has that name.";
        }
        if (problem is not null)
        {
            connection.Send(Json(new { type = "teamname", ok = false, problem }));
            return;
        }
        team.Name = name;
        connection.Send(Json(new { type = "teamname", ok = true }));
        SendSeaViewToWatchers(team.Sea);
    }

    private static readonly Regex TeamNamePattern = new(@"^[\p{L}\p{N}][\p{L}\p{N} '.\-]{1,19}\z");

    // The event sea if one is set, so a whole audience ends up in the same battle, and
    // otherwise the busiest sea. Used by Quick Play and by big screens.
    private Sea DefaultSea() => _eventSea is not null && _seas.TryGetValue(_eventSea, out var eventSea)
        ? eventSea
        : _seas.Values.OrderByDescending(s => s.Teams.Sum(team => team.Crew.Count)).ThenBy(s => s.Name).First();

    // A big screen (screen.html) shows one whole sea: it gets the same state players at
    // sea get 20 times a second, plus a scoreboard once a second. It only watches: it has
    // no ship, so ship commands from it go nowhere. No sea id = the default sea.
    private void Spectate(PlayerConnection connection, string? seaId)
    {
        if (!IsCurrent(connection) || connection.Player is not null)
        {
            return;
        }
        var sea = seaId is not null && _seas.TryGetValue(seaId, out var chosen) ? chosen : DefaultSea();
        StopSpectating(connection);
        connection.Spectating = sea;
        sea.Spectators.Add(connection);
        connection.Send(SpectatingMessage(sea));
    }

    private static void StopSpectating(PlayerConnection connection)
    {
        connection.Spectating?.Spectators.Remove(connection);
        connection.Spectating = null;
    }

    // Leave your team: in port, just step off. At sea (or watching after sinking), your
    // ship leaves the game and you get your results.
    private void Leave(PlayerConnection connection)
    {
        if (connection.Player is { } player)
        {
            RemovePlayer(player, GameClock.Now, sendResults: player.Team.State == TeamState.AtSea);
        }
        SendLobbyView(connection);
    }

    private void Helm(PlayerConnection connection, int rudder)
    {
        if (connection.Player?.Ship is { } ship)
        {
            ship.Rudder = rudder;
        }
    }

    private void SetThrottle(PlayerConnection connection, int level)
    {
        if (connection.Player?.Ship is { } ship)
        {
            ship.Throttle = level;
        }
    }

    private void Fire(PlayerConnection connection, GeoPoint target, bool heavy)
    {
        var ship = connection.Player?.Ship;
        var now = GameClock.Now;
        if (ship is null || ship.ReadyToFireAt > now)
        {
            return;
        }

        var player = ship.Captain;
        var sea = ship.Sea;

        // The battleship's ability: a heavy shell flies farther and hits harder. The
        // browser asks for one; the server decides whether it's ready.
        var heavyShell = heavy && ship.Class.Id == "battleship" && ship.AbilityReadyAt <= now;
        var range = sea.GunRangeMeters * (heavyShell ? Balance.HeavyShellRange : 1);

        // Out of range: the missile flies as far as it can in that direction.
        var distance = GeoMath.Distance(ship.Position, target);
        if (distance > range)
        {
            target = GeoMath.Lerp(ship.Position, target, range / distance);
        }

        var missile = new Missile(_nextMissileId++, player, ship.Position, target, now + Balance.MissileFlight, heavyShell);
        sea.Missiles.Add(missile);
        var reload = ship.ReloadTime(now);   // halved by ammunition from a crate
        ship.ReadyToFireAt = now + reload;
        ship.ProtectedUntil = now;   // firing ends spawn protection: no attacking from safety
        ship.SmokeUntil = now;       // and gives a smoke screen away
        if (heavyShell)
        {
            ship.AbilityReadyAt = now + ship.Class.AbilityCooldown;
        }
        player.ShotsFired++;
        sea.NewShots.Add(new Shot(missile.Id, ship, ship.Position, target, heavyShell, reload));
    }

    // Each ship's ability (the E key). Destroyer: a torpedo toward `toward`. Patrol boat: a
    // smoke screen. The battleship's heavy shell comes with its next shot instead (Fire).
    private void UseAbility(PlayerConnection connection, GeoPoint? toward)
    {
        var ship = connection.Player?.Ship;
        var now = GameClock.Now;
        if (ship is null || ship.AbilityReadyAt > now)
        {
            return;
        }
        var sea = ship.Sea;
        switch (ship.Class.Id)
        {
            case "destroyer" when toward is { } spot && GeoMath.Distance(ship.Position, spot) > 1:
                var heading = GeoMath.Bearing(ship.Position, spot);
                sea.Torpedoes.Add(new Torpedo(_nextTorpedoId++, ship.Captain, ship.Position, heading, sea.TorpedoRangeMeters));
                ship.ProtectedUntil = now;   // attacking ends spawn protection
                break;
            case "patrol":
                ship.SmokeUntil = now + Balance.SmokeDuration;
                break;
            default:
                return;
        }
        ship.AbilityReadyAt = now + ship.Class.AbilityCooldown;
    }

    // Radar, every tick: one PostGIS query finds the enemy ships each team can see.
    private async Task UpdateRadarAsync(bool needed)
    {
        if (!needed)
        {
            _visible = [];
            return;
        }
        try
        {
            var visible = new Dictionary<int, HashSet<int>>();
            foreach (var (teamId, shipId) in await geo.VisibleShipsAsync())
            {
                if (!visible.TryGetValue(teamId, out var ships))
                {
                    visible[teamId] = ships = [];
                }
                ships.Add(shipId);
            }
            _visible = visible;
        }
        catch (Exception e)
        {
            // Keep last tick's picture rather than blind everyone.
            logger.LogError(e, "Radar check failed");
        }
    }

    // Torpedoes that reached an enemy ship this tick. A torpedo hits the nearest one, unless
    // it's still under spawn protection.
    private async Task CheckTorpedoesAsync(TimeSpan now)
    {
        var running = _seas.Values.SelectMany(sea => sea.Torpedoes.Select(torpedo => (Sea: sea, Torpedo: torpedo))).ToList();
        if (running.Count == 0)
        {
            return;
        }
        List<(int TorpedoId, int ShipId)> reached;
        try
        {
            reached = await geo.TorpedoHitsAsync(running.Select(r => (r.Torpedo.Id, r.Sea.Id, r.Torpedo.Owner.Team.Id,
                r.Torpedo.Position, r.Sea.SplashRadiusMeters * Balance.TorpedoHitRadius)).ToList());
        }
        catch (Exception e)
        {
            logger.LogError(e, "Torpedo check failed");
            return;
        }

        foreach (var (sea, torpedo) in running)
        {
            var target = reached.Where(hit => hit.TorpedoId == torpedo.Id)
                .Select(hit => sea.Ships.GetValueOrDefault(hit.ShipId))
                .FirstOrDefault(ship => ship is not null && ship.ProtectedUntil <= now && ship.SmokeUntil <= now);
            if (target is null)
            {
                continue;
            }
            sea.Torpedoes.Remove(torpedo);
            target.Health -= Balance.TorpedoDamage;
            target.NextRepairAt = null;   // getting hit starts the repair clock again
            torpedo.Owner.Hits++;
            sea.Splashes.Add(new { missile = -torpedo.Id, at = Point(torpedo.Position), hits = new[] { target.Id }, torpedo = true });
            if (target.Health <= 0)
            {
                SinkShip(sea, target, torpedo.Owner, now);
            }
        }
    }

    // Supply crates: ones nobody took sink, and a sea with ships in it gets a new one every
    // few seconds. PostGIS picks the spot, off the game loop.
    private void UpdateCrates(TimeSpan now)
    {
        foreach (var sea in _seas.Values)
        {
            sea.Crates.RemoveAll(crate => crate.SinksAt <= now);
            var wanted = Math.Min(Balance.MaxCrates, 2 + sea.Ships.Count / 3);
            if (sea.Ships.Count == 0 || sea.CrateComing || now < sea.NextCrateAt || sea.Crates.Count >= wanted)
            {
                continue;
            }
            sea.CrateComing = true;
            sea.NextCrateAt = now + Balance.CrateEvery;
            RunInBackground(async () =>
            {
                GeoPoint? spot = null;
                try
                {
                    spot = await geo.CrateSpotAsync(sea.Id, sea.SizeMeters * Balance.CrateClearance);
                }
                finally
                {
                    _inbox.Enqueue(() =>
                    {
                        sea.CrateComing = false;
                        if (spot is { } at && sea.Ships.Count > 0)
                        {
                            // The kind the sea has fewest of (ties at random), so there's always a mix.
                            var kind = Balance.CrateKinds.OrderBy(k => sea.Crates.Count(crate => crate.Kind == k))
                                .ThenBy(_ => Random.Shared.Next()).First();
                            sea.Crates.Add(new Crate(_nextCrateId++, kind, at, GameClock.Now + Balance.CrateLifetime));
                        }
                    });
                }
            });
        }
    }

    // Repairs: one PostGIS query finds which ships are inside a harbor's circle. A damaged
    // ship stopped there mends one hit every RepairTime.
    private async Task CheckPortsAsync(TimeSpan now)
    {
        var ships = _seas.Values.SelectMany(sea => sea.Ships.Values).ToList();
        if (ships.Count == 0)
        {
            return;
        }
        Dictionary<int, int> inPort;
        try
        {
            inPort = await geo.ShipsInPortAsync();
        }
        catch (Exception e)
        {
            logger.LogError(e, "Port check failed");
            return;
        }

        foreach (var ship in ships)
        {
            ship.InPort = inPort.TryGetValue(ship.Id, out var portId) ? ship.Sea.Ports.Find(port => port.Id == portId) : null;
            var repairing = ship.InPort is not null && ship.Throttle == 0 && ship.Health < ship.Class.Health;
            if (!repairing)
            {
                ship.NextRepairAt = null;
            }
            else if (ship.NextRepairAt is null)
            {
                ship.NextRepairAt = now + Balance.RepairTime;
            }
            else if (now >= ship.NextRepairAt)
            {
                Mend(ship);
                ship.NextRepairAt = ship.Health < ship.Class.Health ? now + Balance.RepairTime : null;
            }
        }
    }

    // Supply crates: one PostGIS query finds the ships within reach of each crate. The
    // nearest one that can use it gets it (repair kits only go to damaged ships).
    private async Task CheckCratesAsync(TimeSpan now)
    {
        var floating = _seas.Values.Where(sea => sea.Ships.Count > 0)
            .SelectMany(sea => sea.Crates.Select(crate => (Sea: sea, Crate: crate))).ToList();
        if (floating.Count == 0)
        {
            return;
        }
        List<(int CrateId, int ShipId)> reached;
        try
        {
            reached = await geo.CratesReachedAsync(floating.Select(f => (f.Crate.Id, f.Sea.Id, f.Crate.Position, f.Sea.CratePickupMeters)).ToList());
        }
        catch (Exception e)
        {
            logger.LogError(e, "Crate check failed");
            return;
        }

        foreach (var (sea, crate) in floating)
        {
            var ship = reached.Where(hit => hit.CrateId == crate.Id)
                .Select(hit => sea.Ships.GetValueOrDefault(hit.ShipId))
                .FirstOrDefault(ship => ship is not null && (crate.Kind != "repair" || ship.Health < ship.Class.Health));
            if (ship is null)
            {
                continue;
            }
            sea.Crates.Remove(crate);
            switch (crate.Kind)
            {
                case "repair":
                    Mend(ship);
                    break;
                case "ammo":
                    ship.ReadyToFireAt = now;   // reloaded at once
                    ship.AmmoUntil = now + Balance.AmmoDuration;
                    break;
                case "coal":
                    ship.CoalUntil = now + Balance.CoalDuration;
                    break;
            }
            ship.Captain.CratesTaken++;
            sea.Pickups.Add(new
            {
                crate = crate.Id,
                kind = crate.Kind,
                ship = ship.Id,
                captain = ship.Captain.UserId,
                captainName = ship.Captain.Username,
                team = ship.Team.Id,
                at = Point(crate.Position),
            });
        }
    }

    private static void Mend(Ship ship)
    {
        ship.Health = Math.Min(ship.Class.Health, ship.Health + 1);
        ship.Captain.HitsRepaired++;
    }

    private async Task LandMissileAsync(Sea sea, Missile missile, TimeSpan now)
    {
        List<int> nearby;
        try
        {
            var radius = sea.SplashRadiusMeters * (missile.Heavy ? Balance.HeavyShellSplash : 1);
            nearby = await geo.ShipsWithinAsync(sea.Id, missile.Target, radius);
        }
        catch (Exception e)
        {
            logger.LogError(e, "Splash query failed");
            nearby = [];
        }

        var hits = new List<int>();
        foreach (var shipId in nearby)
        {
            if (!sea.Ships.TryGetValue(shipId, out var ship))
            {
                continue;
            }
            // Teammates can't hurt each other, new ships are briefly protected, and shells
            // can't find a ship inside a smoke screen.
            if (ship.Team == missile.Owner.Team || ship.ProtectedUntil > now || ship.SmokeUntil > now)
            {
                continue;
            }

            hits.Add(ship.Id);
            ship.Health -= missile.Heavy ? Balance.HeavyShellDamage : 1;
            ship.NextRepairAt = null;   // getting hit starts the repair clock again
            missile.Owner.Hits++;
            if (ship.Health <= 0)
            {
                SinkShip(sea, ship, missile.Owner, now);
            }
        }

        sea.Splashes.Add(new { missile = missile.Id, at = Point(missile.Target), hits, heavy = missile.Heavy });
    }

    private void SinkShip(Sea sea, Ship ship, Player sinker, TimeSpan now)
    {
        var captain = ship.Captain;
        sea.Ships.Remove(ship.Id);
        captain.Ship = null;
        captain.SankAt = now;
        sinker.ShipsSunk++;
        sea.Sinkings.Add(new
        {
            ship = ship.Id,
            captain = captain.UserId,
            captainName = captain.Username,
            shipClass = ship.Class.Name,
            by = sinker.UserId,
            byName = sinker.Username,
            team = captain.Team.Id,      // for the big screen's colors
            byTeam = sinker.Team.Id,
        });

        if (captain.Team.IsSunk)
        {
            EndTeam(captain.Team, now);
        }
    }

    // Takes one player out of their team: they left, closed the tab, or opened another tab.
    private void RemovePlayer(Player player, TimeSpan now, bool sendResults)
    {
        var team = player.Team;
        var sea = team.Sea;
        team.Crew.Remove(player.ShipClass.Id);
        player.Connection.Player = null;
        if (player.Ship is { } ship)
        {
            sea.Ships.Remove(ship.Id);
            player.Ship = null;
            player.SankAt = now;
        }

        switch (team.State)
        {
            case TeamState.Forming:
                if (team.Crew.Count == 0)
                {
                    sea.Teams.Remove(team);
                }
                SendSeaViewToWatchers(sea);
                break;
            case TeamState.AtSea:
                sea.RosterChanged = true;
                if (sendResults)
                {
                    player.Connection.Send(GameOverMessage(player, now, teamSunk: false));
                }
                SaveLife(player);
                if (team.IsSunk)
                {
                    EndTeam(team, now);
                }
                break;
        }
    }

    // The team's last ship is gone: everyone still on it gets their results.
    private void EndTeam(Team team, TimeSpan now)
    {
        var sea = team.Sea;
        sea.Teams.Remove(team);
        sea.RosterChanged = true;
        foreach (var player in team.Crew.Values)
        {
            player.Connection.Player = null;
            sea.Departures.Add((player.Connection, team.Id, GameOverMessage(player, now, teamSunk: true)));
            SaveLife(player);
        }

        // That was the last rival: the one team left at sea rules it. Everyone at sea (and
        // the big screens) hears it with the next state message.
        var remaining = sea.Teams.Where(t => t.State == TeamState.AtSea).ToList();
        if (remaining.Count == 1)
        {
            var winner = remaining[0];
            foreach (var player in winner.Crew.Values)
            {
                player.Victories++;
            }
            sea.Victories.Add(new { team = winner.Id, name = winner.Name, color = winner.Color, sea = sea.Name, defeated = team.Name });
        }
    }

    private void SaveLife(Player player)
    {
        if (player.LaunchedAt is not null)
        {
            RunInBackground(() => geo.SaveLifeAsync(player, DateTime.UtcNow));
        }
    }

    // ---- Sending ----

    // One message per sea per tick, serialized once and sent to everyone at sea there.
    // Ships are compact arrays:
    // [id, captain, team, class, lon, lat, heading, throttle, health, protected, aground, smoke, port]
    // (port: the id of the harbor the ship is in, 0 at sea)
    // Radar is limited, so each team gets its own message: its own ships, plus the enemy
    // ships its radar sees this tick. Enemies out of sight are never sent, so they can't be
    // found in the browser either. Big screens see everything.
    private void BroadcastState(Sea sea, TimeSpan now)
    {
        var players = sea.PlayersAtSea.ToList();
        if (players.Count == 0 && sea.Spectators.Count == 0 && sea.Departures.Count == 0)
        {
            // Nobody to tell. Still drop this tick's events, or the next team to sail here
            // would get old shots, sinkings and victories.
            ClearEvents(sea);
            return;
        }

        // What everyone gets, whatever their team.
        var shared = new Dictionary<string, object>
        {
            ["type"] = "state",
            // Torpedoes are always visible: their wake gives them away. [id, lon, lat, heading, team]
            ["torpedoes"] = sea.Torpedoes.Select(t => new object[]
            {
                t.Id, Math.Round(t.Position.Lon, 5), Math.Round(t.Position.Lat, 5), Math.Round(t.Heading, 1), t.Owner.Team.Id,
            }).ToArray(),
            // Supply crates are there for anyone to grab. [id, lon, lat, kind]
            ["crates"] = sea.Crates.Select(c => new object[]
            {
                c.Id, Math.Round(c.Position.Lon, 5), Math.Round(c.Position.Lat, 5), c.Kind,
            }).ToArray(),
        };
        if (sea.RosterChanged)
        {
            var teams = sea.Teams.Where(team => team.State == TeamState.AtSea).ToList();
            shared["teams"] = teams.ToDictionary(team => team.Id.ToString(), team => new { name = team.Name, color = team.Color });
            shared["players"] = teams.SelectMany(team => team.Crew.Values)
                .ToDictionary(player => player.UserId.ToString(), player => player.Username);
            sea.RosterChanged = false;
        }
        if (sea.Splashes.Count > 0)
        {
            shared["splashes"] = sea.Splashes.ToArray();
        }
        if (sea.Sinkings.Count > 0)
        {
            shared["sunk"] = sea.Sinkings.ToArray();
        }
        if (sea.Victories.Count > 0)
        {
            shared["victory"] = sea.Victories[^1];
        }
        if (sea.Pickups.Count > 0)
        {
            shared["pickups"] = sea.Pickups.ToArray();
        }

        // One message per team (team id 0: the big screens' view of everything).
        var views = new Dictionary<int, byte[]>();
        byte[] ViewFor(int teamId)
        {
            if (!views.TryGetValue(teamId, out var bytes))
            {
                views[teamId] = bytes = StateMessage(sea, shared, teamId, now);
            }
            return bytes;
        }

        foreach (var player in players)
        {
            player.Connection.Send(ViewFor(player.Team.Id));
        }
        foreach (var screen in sea.Spectators)
        {
            screen.Send(ViewFor(0));
        }
        foreach (var (connection, teamId, gameOver) in sea.Departures)
        {
            connection.Send(ViewFor(teamId));
            connection.Send(gameOver);
            SendLobbyView(connection);
        }

        ClearEvents(sea);
    }

    private byte[] StateMessage(Sea sea, Dictionary<string, object> shared, int teamId, TimeSpan now)
    {
        var everything = teamId == 0 || !_limitedRadar;
        var seen = _visible.GetValueOrDefault(teamId);
        bool Sees(Ship ship) => everything || ship.Team.Id == teamId || (seen?.Contains(ship.Id) ?? false);

        var message = new Dictionary<string, object>(shared)
        {
            ["ships"] = sea.Ships.Values.Where(Sees).Select(ship => new object[]
            {
                ship.Id,
                ship.Captain.UserId,
                ship.Team.Id,
                Array.IndexOf(Balance.Classes, ship.Class),
                Math.Round(ship.Position.Lon, 5),
                Math.Round(ship.Position.Lat, 5),
                Math.Round(ship.Heading, 1),
                ship.Throttle,
                ship.Health,
                ship.ProtectedUntil > now ? 1 : 0,
                ship.Aground ? 1 : 0,
                ship.SmokeUntil > now ? 1 : 0,
                ship.InPort?.Id ?? 0,
            }).ToArray(),
        };
        if (sea.NewShots.Count > 0)
        {
            // Everyone sees where a missile will land. Only teams that can see the ship that
            // fired it learn where it came from.
            message["shots"] = sea.NewShots.Select(shot => new
            {
                id = shot.Id,
                ship = shot.Ship.Id,
                captain = shot.Ship.Captain.UserId,
                team = shot.Ship.Team.Id,
                from = Sees(shot.Ship) ? Point(shot.From) : null,
                to = Point(shot.To),
                heavy = shot.Heavy,
                flightMs = Balance.MissileFlight.TotalMilliseconds,
                reloadMs = shot.Reload.TotalMilliseconds,
            }).ToArray();
        }
        if (teamId != 0)
        {
            var ours = sea.Ships.Values.Where(ship => ship.Team.Id == teamId).ToList();
            // When each of this team's ships can use its ability again, in milliseconds from now.
            message["abilities"] = ours.ToDictionary(ship => ship.Id.ToString(), ship => MsLeft(ship.AbilityReadyAt - now));
            // Ships repairing in port: when the next hit is mended.
            message["repairs"] = ours.Where(ship => ship.NextRepairAt is not null)
                .ToDictionary(ship => ship.Id.ToString(), ship => MsLeft(ship.NextRepairAt!.Value - now));
            // Crate boosts still running: [ammunition, coal], milliseconds left.
            message["boosts"] = ours.Where(ship => ship.AmmoUntil > now || ship.CoalUntil > now)
                .ToDictionary(ship => ship.Id.ToString(), ship => new[] { MsLeft(ship.AmmoUntil - now), MsLeft(ship.CoalUntil - now) });
        }
        return Json(message);
    }

    private static double MsLeft(TimeSpan left) => Math.Max(0, Math.Round(left.TotalMilliseconds));

    private static void ClearEvents(Sea sea)
    {
        sea.NewShots.Clear();
        sea.Splashes.Clear();
        sea.Sinkings.Clear();
        sea.Victories.Clear();
        sea.Pickups.Clear();
        sea.Departures.Clear();
    }

    // Players not at sea see either the list of seas or one sea's teams in port.
    private void SendLobbyView(PlayerConnection connection)
    {
        if (!IsCurrent(connection) || connection.Player is { Team.State: not TeamState.Forming })
        {
            return;
        }
        connection.Send(connection.Watching is { } sea ? SeaViewMessage(sea, connection) : SeasMessage());
    }

    private void SendSeaViewToWatchers(Sea sea)
    {
        foreach (var connection in _connections.Values)
        {
            if (connection.Watching == sea)
            {
                SendLobbyView(connection);
            }
        }
    }

    // What a big screen needs before the first state message: the sea, its rules, and who
    // is at sea (later changes come with the state messages, like for players).
    private static byte[] SpectatingMessage(Sea sea)
    {
        var teams = sea.Teams.Where(team => team.State == TeamState.AtSea).ToList();
        return Json(new
        {
            type = "spectating",
            sea = new { id = sea.Id, name = sea.Name },
            rules = new
            {
                splashRadiusMeters = sea.SplashRadiusMeters,
                gunRangeMeters = sea.GunRangeMeters,
                dockRadiusMeters = sea.DockRadiusMeters,
                cratePickupMeters = sea.CratePickupMeters,
            },
            classes = Balance.Classes.Select(c => new { id = c.Id, name = c.Name, health = c.Health }),
            ports = PortsMessage(sea),
            teams = teams.ToDictionary(team => team.Id.ToString(), team => new { name = team.Name, color = team.Color }),
            players = teams.SelectMany(team => team.Crew.Values)
                .ToDictionary(player => player.UserId.ToString(), player => player.Username),
        });
    }

    // Once a second for big screens: each team at sea, the best captains there, and the
    // teams waiting in port.
    private static byte[] ScoreboardMessage(Sea sea, TimeSpan now)
    {
        var atSea = sea.Teams.Where(team => team.State == TeamState.AtSea).ToList();
        var inPort = sea.Teams.Where(team => team.State == TeamState.Forming).ToList();
        return Json(new
        {
            type = "scoreboard",
            teams = atSea
                .Select(team => new
                {
                    id = team.Id,
                    name = team.Name,
                    color = team.Color,
                    afloat = team.Crew.Values.Count(player => player.Ship is not null),
                    sunk = team.Crew.Values.Sum(player => player.ShipsSunk),
                })
                .OrderByDescending(team => team.afloat).ThenByDescending(team => team.sunk).ThenBy(team => team.id),
            captains = atSea.SelectMany(team => team.Crew.Values)
                .OrderByDescending(player => player.ShipsSunk).ThenByDescending(player => player.Hits).ThenBy(player => player.Username)
                .Take(8)
                .Select(player => new
                {
                    name = player.Username,
                    color = player.Team.Color,
                    sunk = player.ShipsSunk,
                    hits = player.Hits,
                    afloat = player.Ship is not null,
                }),
            port = new
            {
                teams = inPort.Count,
                captains = inPort.Sum(team => team.Crew.Count),
                nextLaunchMs = inPort.Count == 0 ? (double?)null : inPort.Min(team => Math.Max(0, (team.LaunchAt - now).TotalMilliseconds)),
            },
        });
    }

    private byte[] SeasMessage() => Json(new
    {
        type = "seas",
        eventSea = _eventSea,
        seas = _seas.Values.Select(sea => new
        {
            id = sea.Id,
            name = sea.Name,
            atSea = sea.Teams.Where(team => team.State != TeamState.Forming).Sum(team => team.Crew.Count),
            inPort = sea.Teams.Where(team => team.State == TeamState.Forming).Sum(team => team.Crew.Count),
        }),
    });

    private byte[] SeaViewMessage(Sea sea, PlayerConnection connection)
    {
        var now = GameClock.Now;
        return Json(new
        {
            type = "sea",
            sea = new { id = sea.Id, name = sea.Name },
            myTeam = connection.Player?.Team.Id,
            myShip = connection.Player?.ShipClass.Id,
            canNameTeam = connection.Player?.Team is { State: TeamState.Forming } myTeam && myTeam.FounderId == connection.UserId,
            atSea = sea.Teams.Where(team => team.State != TeamState.Forming).Sum(team => team.Crew.Count),
            countdownMs = _launchCountdown.TotalMilliseconds,
            classes = Balance.Classes.Select(c => new { id = c.Id, name = c.Name, health = c.Health, speed = c.SpeedFactor }),
            teams = sea.Teams.Where(team => team.State == TeamState.Forming).Select(team => new
            {
                id = team.Id,
                name = team.Name,
                color = team.Color,
                launchInMs = Math.Max(0, (team.LaunchAt - now).TotalMilliseconds),
                crew = Balance.Classes.ToDictionary(c => c.Id, c => team.Crew.TryGetValue(c.Id, out var p) ? p.Username : null),
            }),
        });
    }

    private byte[] LaunchedMessage(Player player)
    {
        var team = player.Team;
        var sea = team.Sea;
        return Json(new
        {
            type = "launched",
            sea = new { id = sea.Id, name = sea.Name },
            team = new { id = team.Id, name = team.Name, color = team.Color },
            ship = player.Ship!.Id,
            shipClass = player.ShipClass.Id,
            rules = new
            {
                seaSizeMeters = sea.SizeMeters,
                gunRangeMeters = sea.GunRangeMeters,
                splashRadiusMeters = sea.SplashRadiusMeters,
                fullSpeedMetersPerSecond = sea.FullSpeedMetersPerSecond,
                throttleLevels = Balance.ThrottleLevels,
                reloadMs = Balance.Reload.TotalMilliseconds,
                flightMs = Balance.MissileFlight.TotalMilliseconds,
                heavyShellRangeMeters = sea.GunRangeMeters * Balance.HeavyShellRange,
                heavyShellSplashMeters = sea.SplashRadiusMeters * Balance.HeavyShellSplash,
                torpedoRangeMeters = sea.TorpedoRangeMeters,
                torpedoSpeedMetersPerSecond = sea.TorpedoSpeedMetersPerSecond,
                torpedoHitMeters = sea.SplashRadiusMeters * Balance.TorpedoHitRadius,
                smokeMs = Balance.SmokeDuration.TotalMilliseconds,
                limitedRadar = _limitedRadar,
                dockRadiusMeters = sea.DockRadiusMeters,
                repairMs = Balance.RepairTime.TotalMilliseconds,
                cratePickupMeters = sea.CratePickupMeters,
                ammoMs = Balance.AmmoDuration.TotalMilliseconds,
                coalMs = Balance.CoalDuration.TotalMilliseconds,
                coalSpeed = Balance.CoalSpeed,
            },
            ports = PortsMessage(sea),
            classes = Balance.Classes.Select(c => new
            {
                id = c.Id,
                name = c.Name,
                health = c.Health,
                speedFactor = c.SpeedFactor,
                turnDegreesPerSecond = c.TurnDegreesPerSecond,
                radarMeters = sea.SizeMeters * c.RadarRange,
                ability = c.Ability,
                abilityCooldownMs = c.AbilityCooldown.TotalMilliseconds,
            }),
        });
    }

    // The sea's harbors: where to repair (at) and where the real port is (town).
    private static object[] PortsMessage(Sea sea) =>
        sea.Ports.Select(port => (object)new { id = port.Id, name = port.Name, at = Point(port.Dock), town = Point(port.Town) }).ToArray();

    private static byte[] GameOverMessage(Player player, TimeSpan now, bool teamSunk)
    {
        var team = player.Team;
        var launched = player.LaunchedAt ?? now;
        return Json(new
        {
            type = "gameover",
            teamSunk,
            team = team.Name,
            shipClass = player.ShipClass.Name,
            stats = new
            {
                secondsAfloat = (int)((player.SankAt ?? now) - launched).TotalSeconds,
                shotsFired = player.ShotsFired,
                hits = player.Hits,
                shipsSunk = player.ShipsSunk,
                teamShipsSunk = team.Crew.Values.Sum(p => p.ShipsSunk),
                teamSecondsAtSea = (int)(now - (team.LaunchedAt ?? now)).TotalSeconds,
                seasRuled = player.Victories,
                cratesTaken = player.CratesTaken,
                hitsRepaired = player.HitsRepaired,
            },
        });
    }

    // ---- Helpers ----

    private bool IsCurrent(PlayerConnection connection) =>
        _connections.TryGetValue(connection.UserId, out var current) && current == connection;

    private static double[] Point(GeoPoint point) => [Math.Round(point.Lon, 5), Math.Round(point.Lat, 5)];

    private static byte[] Json(object value) => JsonSerializer.SerializeToUtf8Bytes(value);

    private void RunInBackground(Func<Task> work)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                await work();
            }
            catch (Exception e)
            {
                logger.LogError(e, "Background game work failed");
            }
        });
    }
}

// What GetChatRoomsAsync reports to the chat server.
public record ChatRooms(string Game, List<ChatRoomMember> Members);

public record ChatRoomMember(int UserId, string SeaId, string SeaName, int? TeamId, string? TeamName);
