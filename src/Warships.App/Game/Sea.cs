namespace Warships.App.Game;

// One sea players can join: its rules (scaled to its size) and everything in it right now.
public class Sea(string id, string name, double sizeMeters)
{
    public string Id { get; } = id;
    public string Name { get; } = name;
    public double SizeMeters { get; } = sizeMeters;

    public double FullSpeedMetersPerSecond => SizeMeters * Balance.FullSpeedPerSecond;
    public double GunRangeMeters => SizeMeters * Balance.GunRange;
    public double SplashRadiusMeters => SizeMeters * Balance.SplashRadius;

    public List<Team> Teams { get; } = [];                  // in port and at sea
    public Dictionary<int, Ship> Ships { get; } = [];       // afloat, by ship id
    public List<Missile> Missiles { get; } = [];
    public HashSet<PlayerConnection> Spectators { get; } = [];   // big screens showing this sea
    public int NextTeamNumber { get; set; } = 1;

    public IEnumerable<Player> PlayersAtSea =>
        Teams.Where(team => team.State == TeamState.AtSea).SelectMany(team => team.Crew.Values);

    // What happened this tick. Sent with the next state message, then cleared.
    public bool RosterChanged { get; set; }
    public List<object> NewShots { get; } = [];
    public List<object> Splashes { get; } = [];
    public List<object> Sinkings { get; } = [];
    public List<object> Victories { get; } = [];   // "Team X rules this sea" announcements

    // Players whose team was sunk this tick: they get this tick's state, then their results.
    public List<(PlayerConnection Connection, byte[] GameOver)> Departures { get; } = [];
}
