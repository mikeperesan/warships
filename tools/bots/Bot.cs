using System.Diagnostics;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Warships.Bots;

// What a bot knows about one ship, from the server's state messages.
public record ShipView(int Id, int Team, double Lon, double Lat, double Heading, bool Aground,
    double LonPerSecond, double LatPerSecond, int Health = 0, int Port = 0);

// A supply crate floating on the sea.
public record CrateView(double Lon, double Lat, string Kind);

// One computer captain. It logs in and plays over a WebSocket exactly like a browser:
// same pages, same cookie, same messages. The server treats it like any other player.
public class Bot
{
    // How far off a bot's aim is, as a multiple of the splash radius (0 = perfect).
    private const double AimError = 1.2;

    private readonly ClientWebSocket _socket = new();
    private readonly SemaphoreSlim _sendLock = new(1);
    private readonly Lock _lock = new();
    private readonly Dictionary<int, ShipView> _ships = [];
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private double _lastStateSeconds;

    private int _rudder = 99;
    private int _throttle = -1;
    private double _nextShotSeconds;
    private double _hardTurnUntil;
    private double _wanderHeading = Random.Shared.Next(360);
    private double _nextWanderChange;
    private string? _shipClass;           // battleship, destroyer or patrol
    private double _abilityCooldown;      // seconds
    private double _nextAbilitySeconds;
    private (double Lon, double Lat, double Seconds)? _lastSeenEnemy;   // radar is limited: remember where
    private readonly int _circleSide = Random.Shared.Next(2) == 0 ? -1 : 1;
    private int _maxHealth;
    private List<(double Lon, double Lat)> _ports = [];   // harbor docks, where ships repair
    private List<CrateView> _crates = [];

    private Bot(string username) => Username = username;

    public string Username { get; }
    public bool Closed { get; private set; }
    public int? TeamInPort { get; private set; }   // the team this bot joined, until it launches
    public int? ShipId { get; private set; }       // set from launch until the team's game is over
    public JsonObject? LastSeaView { get; private set; }
    public JsonObject? Rules { get; private set; }
    private DateTime _idleSince = DateTime.MinValue;

    // Free to join a team: connected, not in one, and rested a few seconds since the last game.
    public bool IsIdle => !Closed && TeamInPort is null && ShipId is null
                          && DateTime.UtcNow - _idleSince > TimeSpan.FromSeconds(5);

    public static async Task<Bot> StartAsync(string server, string username)
    {
        var bot = new Bot(username);
        var token = await LogInAsync(server, username, RandomPassword());
        var origin = new Uri(server).GetLeftPart(UriPartial.Authority);
        bot._socket.Options.SetRequestHeader("Cookie", $"auth_token={token}");
        bot._socket.Options.SetRequestHeader("Origin", origin);
        var socketUri = new Uri(origin.Replace("https://", "wss://").Replace("http://", "ws://") + "/ws");
        await bot._socket.ConnectAsync(socketUri, CancellationToken.None);
        _ = Task.Run(bot.ReceiveLoopAsync);
        _ = Task.Run(bot.CaptainLoopAsync);
        return bot;
    }

    public Task WatchAsync(string sea) => SendAsync(new { type = "watch", sea });

    public Task JoinAsync(string sea, int? team, string ship) => SendAsync(new { type = "join", sea, team, ship });

    public Task LeaveAsync() => SendAsync(new { type = "leave" });

    // Registers a new account (bots get a fresh one each run) and logs in, using the same
    // forms a person would, XSRF tokens included. Returns the JWT from the auth_token cookie.
    private static async Task<string> LogInAsync(string server, string username, string password)
    {
        var cookies = new CookieContainer();
        using var http = new HttpClient(new HttpClientHandler { CookieContainer = cookies, AllowAutoRedirect = false });
        foreach (var page in new[] { "register", "login" })
        {
            var form = await http.GetStringAsync($"{server}/{page}");
            var xsrf = Regex.Match(form, "name=\"__RequestVerificationToken\" type=\"hidden\" value=\"([^\"]+)\"").Groups[1].Value;
            await http.PostAsync($"{server}/{page}", new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["__RequestVerificationToken"] = xsrf,
                ["Username"] = username,
                ["Password"] = password,
            }));
        }
        return cookies.GetCookies(new Uri(server))["auth_token"]?.Value
            ?? throw new InvalidOperationException($"couldn't log in as {username}");
    }

    private static string RandomPassword() => Convert.ToHexString(Guid.NewGuid().ToByteArray());

    // ---- Playing ----

    // Five times a second: steer, set the throttle, and fire when there's a target in range.
    private async Task CaptainLoopAsync()
    {
        while (!Closed)
        {
            await Task.Delay(200);
            try
            {
                await ThinkAsync();
            }
            catch (Exception)
            {
                // Never let one bad moment stop the bot.
            }
        }
    }

    private async Task ThinkAsync()
    {
        ShipView? me;
        List<ShipView> enemies;
        List<CrateView> crates;
        lock (_lock)
        {
            if (ShipId is null || Rules is null || !_ships.TryGetValue(ShipId.Value, out me))
            {
                return;   // in port, or sunk and watching
            }
            enemies = _ships.Values.Where(ship => ship.Team != me.Team).ToList();
            crates = _crates;
        }

        var now = _clock.Elapsed.TotalSeconds;
        var range = Rules["gunRangeMeters"]!.GetValue<double>();
        var target = enemies.OrderBy(enemy => Distance(me, enemy)).FirstOrDefault();
        var distance = target is null ? double.MaxValue : Distance(me, target);

        // Radar only shows enemies within the team's range, so remember where one was last seen.
        if (target is not null)
        {
            _lastSeenEnemy = (target.Lon, target.Lat, now);
        }

        // Supplies, when no enemy is close: a damaged bot sails to the nearest harbor or repair
        // kit, and stops in the harbor until it's mended. Otherwise it goes for a crate it can
        // use, if one is near.
        (double Lon, double Lat)? supply = null;
        var stopToRepair = false;
        var damaged = me.Health < _maxHealth;
        if (target is null || distance > range * 1.2)
        {
            if (damaged && me.Port != 0)
            {
                stopToRepair = true;
            }
            else if (damaged && _ports.Count > 0)
            {
                supply = _ports.Concat(crates.Where(crate => crate.Kind == "repair").Select(crate => (crate.Lon, crate.Lat)))
                    .MinBy(spot => DistanceTo(me, spot.Lon, spot.Lat));
            }
            else if (crates.Where(crate => damaged || crate.Kind != "repair")
                         .MinBy(crate => DistanceTo(me, crate.Lon, crate.Lat)) is { } crate
                     && DistanceTo(me, crate.Lon, crate.Lat) < range * 2)
            {
                supply = (crate.Lon, crate.Lat);
            }
        }

        // Where to go: wander until there's an enemy (heading for the last one seen, for up to
        // half a minute), close in until in range, then circle the target side-on so incoming
        // missiles are more likely to miss.
        double wanted;
        if (supply is { } spot)
        {
            wanted = Bearing(me, spot.Lon, spot.Lat);
        }
        else if (target is null && _lastSeenEnemy is { } last && now - last.Seconds < 30)
        {
            wanted = Bearing(me, last.Lon, last.Lat);
            if (DistanceTo(me, last.Lon, last.Lat) < range * 0.3)
            {
                _lastSeenEnemy = null;   // nobody here any more
            }
        }
        else if (target is null)
        {
            if (now > _nextWanderChange)
            {
                _wanderHeading = (_wanderHeading + Random.Shared.Next(-90, 91) + 360) % 360;
                _nextWanderChange = now + 10;
            }
            wanted = _wanderHeading;
        }
        else if (distance > range * 0.7)
        {
            wanted = Bearing(me, target.Lon, target.Lat);
        }
        else
        {
            wanted = (Bearing(me, target.Lon, target.Lat) + 90 * _circleSide + 360) % 360;
        }

        // Ran aground: swing hard to one side for a couple of seconds.
        if (me.Aground && now > _hardTurnUntil)
        {
            _hardTurnUntil = now + 2.5;
        }
        var turn = ((wanted - me.Heading + 540) % 360) - 180;
        var rudder = now < _hardTurnUntil ? _circleSide : turn > 6 ? 1 : turn < -6 ? -1 : 0;
        if (rudder != _rudder)
        {
            _rudder = rudder;
            await SendAsync(new { type = "helm", rudder });
        }
        var throttle = stopToRepair ? 0 : 2;
        if (_throttle != throttle)
        {
            _throttle = throttle;
            await SendAsync(new { type = "throttle", level = throttle });
        }

        // Abilities: a torpedo where the enemy is heading, a heavy shell at an enemy just out
        // of normal range, or smoke when an enemy gets close to a fragile patrol boat.
        if (target is not null && now > _nextAbilitySeconds)
        {
            var used = false;
            switch (_shipClass)
            {
                case "destroyer" when distance < Rules["torpedoRangeMeters"]!.GetValue<double>() * 0.8:
                    var run = distance / Rules["torpedoSpeedMetersPerSecond"]!.GetValue<double>();
                    await SendAsync(new { type = "ability", at = new[] { target.Lon + target.LonPerSecond * run, target.Lat + target.LatPerSecond * run } });
                    used = true;
                    break;
                case "battleship" when distance > range && distance < Rules["heavyShellRangeMeters"]!.GetValue<double>() && now > _nextShotSeconds:
                    var flightTime = Rules["flightMs"]!.GetValue<double>() / 1000;
                    await SendAsync(new
                    {
                        type = "fire",
                        heavy = true,
                        at = new[] { target.Lon + target.LonPerSecond * flightTime, target.Lat + target.LatPerSecond * flightTime },
                    });
                    _nextShotSeconds = now + Rules["reloadMs"]!.GetValue<double>() / 1000 + 0.5;
                    used = true;
                    break;
                case "patrol" when distance < range * 0.8:
                    await SendAsync(new { type = "ability" });
                    _nextShotSeconds = Math.Max(_nextShotSeconds, now + 4);   // stay hidden a while
                    used = true;
                    break;
            }
            if (used)
            {
                _nextAbilitySeconds = now + _abilityCooldown + Random.Shared.NextDouble() * 3;
            }
        }

        // Fire: aim where the target will be when the missile lands, plus some error.
        if (target is not null && distance < range && now > _nextShotSeconds)
        {
            var flight = Rules["flightMs"]!.GetValue<double>() / 1000;
            var error = Rules["splashRadiusMeters"]!.GetValue<double>() * AimError;
            var (errorNorth, errorEast) = (Gaussian() * error, Gaussian() * error);
            var lon = target.Lon + target.LonPerSecond * flight + errorEast / MetersPerDegreeLon(target.Lat);
            var lat = target.Lat + target.LatPerSecond * flight + errorNorth / 111_320;
            await SendAsync(new { type = "fire", at = new[] { lon, lat } });
            var reload = Rules["reloadMs"]!.GetValue<double>() / 1000;
            _nextShotSeconds = now + reload + 0.5 + Random.Shared.NextDouble() * 2;
        }
    }

    // ---- Messages from the server ----

    private async Task ReceiveLoopAsync()
    {
        var buffer = new byte[1 << 20];
        try
        {
            while (true)
            {
                var length = 0;
                WebSocketReceiveResult result;
                do
                {
                    result = await _socket.ReceiveAsync(new ArraySegment<byte>(buffer, length, buffer.Length - length), CancellationToken.None);
                    length += result.Count;
                } while (!result.EndOfMessage);
                if (result.MessageType == WebSocketMessageType.Close)
                {
                    break;
                }
                Handle(JsonNode.Parse(buffer.AsSpan(0, length))!.AsObject());
            }
        }
        catch (Exception)
        {
            // Connection gone. Program.cs starts a replacement.
        }
        Closed = true;
    }

    private void Handle(JsonObject message)
    {
        lock (_lock)
        {
            switch (message["type"]!.ToString())
            {
                case "sea":
                    LastSeaView = message;
                    TeamInPort = message["myTeam"]?.GetValue<int>();
                    break;
                case "launched":
                    TeamInPort = null;
                    ShipId = message["ship"]!.GetValue<int>();
                    Rules = message["rules"]!.AsObject();
                    _shipClass = message["shipClass"]?.ToString();
                    _abilityCooldown = (message["classes"]?.AsArray()
                        .FirstOrDefault(c => c?["id"]?.ToString() == _shipClass)?["abilityCooldownMs"]?.GetValue<double>() ?? 20000) / 1000;
                    _nextAbilitySeconds = 0;
                    _lastSeenEnemy = null;
                    _maxHealth = message["classes"]?.AsArray()
                        .FirstOrDefault(c => c?["id"]?.ToString() == _shipClass)?["health"]?.GetValue<int>() ?? 1;
                    _ports = message["ports"]?.AsArray()
                        .Select(port => (port!["at"]![0]!.GetValue<double>(), port["at"]![1]!.GetValue<double>())).ToList() ?? [];
                    _rudder = 99;
                    _throttle = -1;
                    break;
                case "gameover":
                    ShipId = null;
                    _ships.Clear();
                    _idleSince = DateTime.UtcNow;
                    break;
                case "state":
                    ReadShips(message["ships"]!.AsArray());
                    _crates = message["crates"]?.AsArray()
                        .Select(c => new CrateView(c![1]!.GetValue<double>(), c[2]!.GetValue<double>(), c[3]!.ToString())).ToList() ?? [];
                    break;
            }
        }
    }

    // Ships arrive as [id, captain, team, class, lon, lat, heading, throttle, health, protected, aground, smoke, port].
    // Speed is worked out from how far each ship moved since the last message.
    private void ReadShips(JsonArray ships)
    {
        var now = _clock.Elapsed.TotalSeconds;
        var seconds = Math.Max(0.001, now - _lastStateSeconds);
        _lastStateSeconds = now;

        var seen = new HashSet<int>();
        foreach (var node in ships)
        {
            var s = node!.AsArray();
            var id = s[0]!.GetValue<int>();
            var lon = s[4]!.GetValue<double>();
            var lat = s[5]!.GetValue<double>();
            var (lonSpeed, latSpeed) = (0.0, 0.0);
            if (_ships.TryGetValue(id, out var before) && seconds < 1)
            {
                // Smooth the speed a little, since positions are rounded.
                lonSpeed = 0.7 * before.LonPerSecond + 0.3 * (lon - before.Lon) / seconds;
                latSpeed = 0.7 * before.LatPerSecond + 0.3 * (lat - before.Lat) / seconds;
            }
            _ships[id] = new ShipView(id, s[2]!.GetValue<int>(), lon, lat, s[6]!.GetValue<double>(),
                s[10]!.GetValue<int>() == 1, lonSpeed, latSpeed, s[8]!.GetValue<int>(), s.Count > 12 ? s[12]!.GetValue<int>() : 0);
            seen.Add(id);
        }
        foreach (var id in _ships.Keys.Where(id => !seen.Contains(id)).ToList())
        {
            _ships.Remove(id);
        }
    }

    private async Task SendAsync(object message)
    {
        await _sendLock.WaitAsync();
        try
        {
            await _socket.SendAsync(JsonSerializer.SerializeToUtf8Bytes(message), WebSocketMessageType.Text, true, CancellationToken.None);
        }
        catch (Exception)
        {
            Closed = true;
        }
        finally
        {
            _sendLock.Release();
        }
    }

    // ---- Geography ----

    private static double MetersPerDegreeLon(double lat) => 111_320 * Math.Cos(lat * Math.PI / 180);

    private static double Bearing(ShipView from, double lon, double lat)
    {
        var east = (lon - from.Lon) * Math.Cos(from.Lat * Math.PI / 180);
        var north = lat - from.Lat;
        return (Math.Atan2(east, north) * 180 / Math.PI + 360) % 360;
    }

    private static double Distance(ShipView a, ShipView b) => DistanceTo(a, b.Lon, b.Lat);

    private static double DistanceTo(ShipView a, double lon, double lat)
    {
        var east = (lon - a.Lon) * MetersPerDegreeLon((a.Lat + lat) / 2);
        var north = (lat - a.Lat) * 111_320;
        return Math.Sqrt(east * east + north * north);
    }

    // A random number from a bell curve (mean 0, standard deviation 1).
    private static double Gaussian() =>
        Math.Sqrt(-2 * Math.Log(1 - Random.Shared.NextDouble())) * Math.Cos(2 * Math.PI * Random.Shared.NextDouble());
}

// Captain names for bots. Each gets a random number too, since every run makes new accounts.
public static class Names
{
    private static readonly string[] Admirals =
    [
        "nelson", "drake", "jervis", "hood", "halsey", "nimitz", "togo", "tromp", "ruyter", "farragut",
        "decatur", "perry", "cochrane", "beatty", "raleigh", "hawke", "rodney", "anson", "benbow", "blake",
    ];

    public static string Next() => $"{Admirals[Random.Shared.Next(Admirals.Length)]}_bot{Random.Shared.Next(100, 1000)}";
}
