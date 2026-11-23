namespace Warships.App.Game;

// One sea players can join: its rules (scaled to its size) and everything in it right now.
public class Sea(string id, string name, double sizeMeters)
{
    public string Id { get; } = id;
    public string Name { get; } = name;

    public double SpeedMetersPerSecond => sizeMeters * Balance.SpeedPerSecond;
    public double GunRangeMeters => sizeMeters * Balance.GunRange;
    public double SplashRadiusMeters => sizeMeters * Balance.SplashRadius;
    public double SpawnSpreadMeters => sizeMeters * Balance.SpawnSpread;

    public Dictionary<int, Player> Players { get; } = [];   // by user id
    public Dictionary<int, Ship> Ships { get; } = [];       // by ship id
    public List<Shell> Shells { get; } = [];

    // What happened this tick. Sent with the next state message, then cleared.
    public bool RosterChanged { get; set; }
    public List<object> NewShots { get; } = [];
    public List<object> Splashes { get; } = [];
    public List<object> Sinkings { get; } = [];

    // Players whose last ship sank this tick: they get this tick's state, then their results.
    public List<(PlayerConnection Connection, byte[] GameOver)> Departures { get; } = [];
}
