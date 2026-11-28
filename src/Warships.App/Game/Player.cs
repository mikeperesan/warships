namespace Warships.App.Game;

// One player's time on a team: from joining in port until the team is gone (or they leave).
public class Player(PlayerConnection connection, Team team, ShipClass shipClass)
{
    public PlayerConnection Connection { get; } = connection;
    public int UserId => Connection.UserId;
    public string Username => Connection.Username;
    public Team Team { get; } = team;
    public ShipClass ShipClass { get; } = shipClass;

    // Null in port and after sinking.
    public Ship? Ship { get; set; }

    public DateTime JoinedAt { get; } = DateTime.UtcNow;   // saved with the stats
    public TimeSpan? LaunchedAt { get; set; }               // game time
    public TimeSpan? SankAt { get; set; }

    public int ShotsFired { get; set; }
    public int Hits { get; set; }
    public int ShipsSunk { get; set; }
    public int Victories { get; set; }   // times this player's team was the last one left in its sea
    public int CratesTaken { get; set; }
    public int HitsRepaired { get; set; }   // in port or with repair kits
}

public record Missile(int Id, Player Owner, GeoPoint From, GeoPoint Target, TimeSpan LandsAt, bool Heavy);

// A destroyer's torpedo: it runs straight on until it hits an enemy, reaches land, or has
// gone its full range.
public class Torpedo(int id, Player owner, GeoPoint position, double heading, double rangeMeters)
{
    public int Id { get; } = id;
    public Player Owner { get; } = owner;
    public GeoPoint Position { get; set; } = position;
    public double Heading { get; } = heading;
    public double RemainingMeters { get; set; } = rangeMeters;
}
