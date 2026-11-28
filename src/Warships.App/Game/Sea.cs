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
    public double TorpedoSpeedMetersPerSecond => FullSpeedMetersPerSecond * Balance.TorpedoSpeed;
    public double TorpedoRangeMeters => GunRangeMeters * Balance.TorpedoRange;
    public double DockRadiusMeters => SizeMeters * Balance.DockRadius;
    public double CratePickupMeters => SizeMeters * Balance.CratePickup;

    public List<Team> Teams { get; } = [];                  // in port and at sea
    public Dictionary<int, Ship> Ships { get; } = [];       // afloat, by ship id
    public List<Missile> Missiles { get; } = [];
    public List<Torpedo> Torpedoes { get; } = [];
    public HashSet<PlayerConnection> Spectators { get; } = [];   // big screens showing this sea
    public int NextTeamNumber { get; set; } = 1;

    public List<Port> Ports { get; } = [];      // real harbors on this sea's coast
    public List<Crate> Crates { get; } = [];    // supply crates floating right now
    public TimeSpan NextCrateAt { get; set; }
    public bool CrateComing { get; set; }       // a spot for the next crate is being picked

    public IEnumerable<Player> PlayersAtSea =>
        Teams.Where(team => team.State == TeamState.AtSea).SelectMany(team => team.Crew.Values);

    // What happened this tick. Sent with the next state message, then cleared.
    public bool RosterChanged { get; set; }
    public List<Shot> NewShots { get; } = [];
    public List<object> Splashes { get; } = [];
    public List<object> Sinkings { get; } = [];
    public List<object> Victories { get; } = [];   // "Team X rules this sea" announcements
    public List<object> Pickups { get; } = [];     // crates taken

    // Players whose team was sunk this tick: they get this tick's state (as their team saw
    // it), then their results.
    public List<(PlayerConnection Connection, int TeamId, byte[] GameOver)> Departures { get; } = [];
}

// A missile fired this tick, for the next state message. Who fired it is public, but where
// from is only sent to teams whose radar can see the ship that fired.
public record Shot(int Id, Ship Ship, GeoPoint From, GeoPoint To, bool Heavy, TimeSpan Reload);

// A real harbor (from Natural Earth). Town is where the port really is, often up a river or
// at the end of a fjord. Dock is the nearest spot on the sea's open water, where ships repair.
public record Port(int Id, string SeaId, string Name, GeoPoint Dock, GeoPoint Town);

// A supply crate: Kind is one of Balance.CrateKinds.
public record Crate(int Id, string Kind, GeoPoint Position, TimeSpan SinksAt);
