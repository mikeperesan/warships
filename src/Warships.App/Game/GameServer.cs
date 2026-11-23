using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using Warships.App.Geo;

namespace Warships.App.Game;

// Runs every sea. Game state is only ever changed on the game loop (TickAsync).
// Other threads (WebSocket connections, finished PostGIS queries) hand their work to
// the loop through _inbox, so the game state needs no locks.
public class GameServer(GeoStore geo, ILogger<GameServer> logger)
{
    private readonly ConcurrentQueue<Action> _inbox = new();
    private readonly Dictionary<string, Sea> _seas = [];
    private readonly Dictionary<int, PlayerConnection> _connections = [];   // by user id
    private int _nextShipId = 1;
    private int _nextShellId = 1;
    private TimeSpan _lastTick = GameClock.Now;
    private TimeSpan _nextLobbyUpdate;
    private bool _positionsWereEmpty;

    public int PlayerCount { get; private set; }
    public int ShipCount { get; private set; }

    // How long each tick takes. It has 50 ms before the next one is due.
    public QueryTimer TickTimes { get; } = new();

    public async Task LoadSeasAsync()
    {
        foreach (var sea in await geo.LoadSeasAsync())
        {
            _seas[sea.Id] = sea;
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

    // Reads one command from the browser and queues it for the game loop.
    // The loop checks that the ship belongs to this connection's user before using it.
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
                case "join":
                    var seaId = message.GetProperty("sea").GetString() ?? "";
                    _inbox.Enqueue(() => Join(connection, seaId));
                    break;
                case "move":
                    var shipToMove = message.GetProperty("ship").GetInt32();
                    var destination = ReadPoint(message.GetProperty("to"));
                    _inbox.Enqueue(() => Move(connection, shipToMove, destination));
                    break;
                case "fire":
                    var shipToFire = message.GetProperty("ship").GetInt32();
                    var target = ReadPoint(message.GetProperty("at"));
                    _inbox.Enqueue(() => Fire(connection, shipToFire, target));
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

        foreach (var sea in _seas.Values)
        {
            foreach (var ship in sea.Ships.Values)
            {
                ship.Advance(sea.SpeedMetersPerSecond * seconds);
            }
        }

        // Objective 4: PostGIS gets every ship's position on every tick, so the splash
        // queries below see exactly where ships are right now.
        var allShips = _seas.Values.SelectMany(sea => sea.Ships.Values).ToList();
        if (allShips.Count > 0 || !_positionsWereEmpty)
        {
            try
            {
                await geo.WritePositionsAsync(allShips);
                _positionsWereEmpty = allShips.Count == 0;
            }
            catch (Exception e)
            {
                logger.LogError(e, "Writing ship positions failed");
            }
        }

        foreach (var sea in _seas.Values)
        {
            var landed = sea.Shells.Where(shell => shell.LandsAt <= now).ToList();
            foreach (var shell in landed)
            {
                sea.Shells.Remove(shell);
                await LandShellAsync(sea, shell, now);
            }
        }

        foreach (var sea in _seas.Values)
        {
            BroadcastState(sea, now);
        }

        if (now >= _nextLobbyUpdate)
        {
            SendLobbyToIdlePlayers();
            _nextLobbyUpdate = now + TimeSpan.FromSeconds(1);
        }

        PlayerCount = _seas.Values.Sum(sea => sea.Players.Count);
        ShipCount = allShips.Count;
    }

    // ---- Things players do (all run on the game loop) ----

    private void Connect(PlayerConnection connection)
    {
        // One game per account: opening a new tab replaces the old one.
        if (_connections.TryGetValue(connection.UserId, out var old))
        {
            if (old.Player is not null)
            {
                EndLife(old.Player, GameClock.Now, sunk: false);
            }
            old.Send(Json(new { type = "replaced" }));
            old.Close();
        }

        _connections[connection.UserId] = connection;
        connection.Send(Json(new { type = "hello", you = connection.UserId, username = connection.Username }));
        connection.Send(LobbyMessage());
    }

    private void Disconnect(PlayerConnection connection)
    {
        if (connection.Player is not null)
        {
            EndLife(connection.Player, GameClock.Now, sunk: false);
        }
        if (IsCurrent(connection))
        {
            _connections.Remove(connection.UserId);
        }
    }

    private void Join(PlayerConnection connection, string seaId)
    {
        if (!IsCurrent(connection) || connection.Player is not null || connection.Joining
            || !_seas.TryGetValue(seaId, out var sea))
        {
            return;
        }

        connection.Joining = true;
        RunInBackground(async () =>
        {
            try
            {
                var spots = await geo.SpawnPointsAsync(sea.Id, sea.SpawnSpreadMeters, Balance.ShipsPerPlayer);
                _inbox.Enqueue(() => AddFleet(connection, sea, spots));
            }
            catch
            {
                _inbox.Enqueue(() => connection.Joining = false);
                throw;
            }
        });
    }

    private void AddFleet(PlayerConnection connection, Sea sea, List<GeoPoint> spots)
    {
        connection.Joining = false;
        if (!IsCurrent(connection) || connection.Player is not null)
        {
            return;
        }

        var now = GameClock.Now;
        var player = new Player(connection, sea);
        foreach (var spot in spots)
        {
            var ship = new Ship(_nextShipId++, player, spot) { ProtectedUntil = now + Balance.SpawnProtection };
            player.Ships.Add(ship);
            sea.Ships[ship.Id] = ship;
        }
        sea.Players[player.UserId] = player;
        sea.RosterChanged = true;
        connection.Player = player;

        connection.Send(Json(new
        {
            type = "joined",
            sea = new { id = sea.Id, name = sea.Name },
            ships = player.Ships.Select(ship => ship.Id),
            rules = new
            {
                gunRangeMeters = sea.GunRangeMeters,
                splashRadiusMeters = sea.SplashRadiusMeters,
                speedMetersPerSecond = sea.SpeedMetersPerSecond,
                reloadMs = Balance.Reload.TotalMilliseconds,
                flightMs = Balance.ShellFlight.TotalMilliseconds,
                shipHealth = Balance.ShipHealth,
            },
        }));
    }

    private void Move(PlayerConnection connection, int shipId, GeoPoint target)
    {
        var ship = OwnShip(connection, shipId);
        if (ship is null)
        {
            return;
        }

        var sea = ship.Owner.Sea;
        var from = ship.Position;
        var request = ++ship.LatestRouteRequest;

        // Ask PostGIS how far the ship can go before land or the sea's edge, without
        // holding up the game loop. The answer comes back through the inbox.
        RunInBackground(async () =>
        {
            var fraction = await geo.ClipRouteAsync(sea.Id, from, target);
            _inbox.Enqueue(() =>
            {
                if (!sea.Ships.ContainsKey(ship.Id) || ship.LatestRouteRequest != request)
                {
                    return;
                }
                if (fraction <= 0)
                {
                    ship.Stop();
                }
                else
                {
                    ship.SailTo(GeoMath.Lerp(from, target, fraction));
                }
            });
        });
    }

    private void Fire(PlayerConnection connection, int shipId, GeoPoint target)
    {
        var ship = OwnShip(connection, shipId);
        var now = GameClock.Now;
        if (ship is null || ship.ReadyToFireAt > now)
        {
            return;
        }

        var player = ship.Owner;
        var sea = player.Sea;

        // Out of range: the shell flies as far as it can in that direction.
        var distance = GeoMath.Distance(ship.Position, target);
        if (distance > sea.GunRangeMeters)
        {
            target = GeoMath.Lerp(ship.Position, target, sea.GunRangeMeters / distance);
        }

        var shell = new Shell(_nextShellId++, player, ship.Id, ship.Position, target, now + Balance.ShellFlight);
        sea.Shells.Add(shell);
        ship.ReadyToFireAt = now + Balance.Reload;
        player.ShotsFired++;

        // Firing ends spawn protection, so nobody can attack from safety.
        foreach (var ownShip in player.Ships)
        {
            ownShip.ProtectedUntil = now;
        }

        sea.NewShots.Add(new
        {
            id = shell.Id,
            ship = ship.Id,
            owner = player.UserId,
            from = Point(shell.From),
            to = Point(shell.Target),
            flightMs = Balance.ShellFlight.TotalMilliseconds,
            reloadMs = Balance.Reload.TotalMilliseconds,
        });
    }

    private async Task LandShellAsync(Sea sea, Shell shell, TimeSpan now)
    {
        List<int> nearby;
        try
        {
            nearby = await geo.ShipsWithinAsync(sea.Id, shell.Target, sea.SplashRadiusMeters);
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
            // Your own shells can't hurt you, and new fleets are briefly protected.
            if (ship.Owner == shell.Owner || ship.ProtectedUntil > now)
            {
                continue;
            }

            hits.Add(ship.Id);
            ship.Health--;
            shell.Owner.Hits++;
            if (ship.Health <= 0)
            {
                SinkShip(sea, ship, shell.Owner, now);
            }
        }

        sea.Splashes.Add(new { shot = shell.Id, at = Point(shell.Target), hits });
    }

    private void SinkShip(Sea sea, Ship ship, Player sinker, TimeSpan now)
    {
        var owner = ship.Owner;
        sea.Ships.Remove(ship.Id);
        owner.Ships.Remove(ship);
        sinker.ShipsSunk++;
        sea.Sinkings.Add(new { ship = ship.Id, owner = owner.UserId, ownerName = owner.Username, by = sinker.UserId, byName = sinker.Username });

        if (owner.Ships.Count == 0)
        {
            EndLife(owner, now, sunk: true);
        }
    }

    // A life ends when the last ship sinks or the player leaves.
    private void EndLife(Player player, TimeSpan now, bool sunk)
    {
        var sea = player.Sea;
        foreach (var ship in player.Ships)
        {
            sea.Ships.Remove(ship.Id);
        }
        player.Ships.Clear();
        sea.Players.Remove(player.UserId);
        sea.RosterChanged = true;
        if (player.Connection.Player == player)
        {
            player.Connection.Player = null;
        }

        if (sunk)
        {
            var gameOver = Json(new
            {
                type = "gameover",
                stats = new
                {
                    secondsAlive = (int)(now - player.JoinedGameTime).TotalSeconds,
                    shotsFired = player.ShotsFired,
                    hits = player.Hits,
                    shipsSunk = player.ShipsSunk,
                },
            });
            sea.Departures.Add((player.Connection, gameOver));
        }

        RunInBackground(() => geo.SaveLifeAsync(player, DateTime.UtcNow));
    }

    // ---- Sending ----

    // One message per sea per tick, serialized once and sent to everyone in that sea.
    // Ships are compact arrays: [id, owner, lon, lat, heading, health, protected].
    private void BroadcastState(Sea sea, TimeSpan now)
    {
        if (sea.Players.Count == 0 && sea.Departures.Count == 0)
        {
            return;
        }

        var message = new Dictionary<string, object>
        {
            ["type"] = "state",
            ["ships"] = sea.Ships.Values.Select(ship => new object[]
            {
                ship.Id,
                ship.Owner.UserId,
                Math.Round(ship.Position.Lon, 4),
                Math.Round(ship.Position.Lat, 4),
                (int)ship.Heading,
                ship.Health,
                ship.ProtectedUntil > now ? 1 : 0,
            }).ToArray(),
        };
        if (sea.RosterChanged)
        {
            message["players"] = sea.Players.Values.ToDictionary(p => p.UserId.ToString(), p => p.Username);
            sea.RosterChanged = false;
        }
        if (sea.NewShots.Count > 0)
        {
            message["shots"] = sea.NewShots.ToArray();
        }
        if (sea.Splashes.Count > 0)
        {
            message["splashes"] = sea.Splashes.ToArray();
        }
        if (sea.Sinkings.Count > 0)
        {
            message["sunk"] = sea.Sinkings.ToArray();
        }

        var bytes = Json(message);
        foreach (var player in sea.Players.Values)
        {
            player.Connection.Send(bytes);
        }
        foreach (var (connection, gameOver) in sea.Departures)
        {
            connection.Send(bytes);
            connection.Send(gameOver);
            connection.Send(LobbyMessage());
        }

        sea.NewShots.Clear();
        sea.Splashes.Clear();
        sea.Sinkings.Clear();
        sea.Departures.Clear();
    }

    private void SendLobbyToIdlePlayers()
    {
        var lobby = LobbyMessage();
        foreach (var connection in _connections.Values)
        {
            if (connection.Player is null)
            {
                connection.Send(lobby);
            }
        }
    }

    private byte[] LobbyMessage() => Json(new
    {
        type = "lobby",
        seas = _seas.Values.Select(sea => new { id = sea.Id, name = sea.Name, players = sea.Players.Count }),
    });

    // ---- Helpers ----

    private bool IsCurrent(PlayerConnection connection) =>
        _connections.TryGetValue(connection.UserId, out var current) && current == connection;

    // The ship only if it belongs to this connection's player (from their JWT) and is still afloat.
    private static Ship? OwnShip(PlayerConnection connection, int shipId) =>
        connection.Player?.Ships.FirstOrDefault(ship => ship.Id == shipId);

    private static double[] Point(GeoPoint point) => [Math.Round(point.Lon, 4), Math.Round(point.Lat, 4)];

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
