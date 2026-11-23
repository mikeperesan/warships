namespace Warships.App.Game;

// One "life": a player's fleet in a sea, from joining until the last ship sinks.
public class Player(PlayerConnection connection, Sea sea)
{
    public PlayerConnection Connection { get; } = connection;
    public int UserId => Connection.UserId;
    public string Username => Connection.Username;
    public Sea Sea { get; } = sea;
    public List<Ship> Ships { get; } = [];
    public DateTime JoinedAt { get; } = DateTime.UtcNow;          // saved with the stats
    public TimeSpan JoinedGameTime { get; } = GameClock.Now;      // for measuring time afloat

    public int ShotsFired { get; set; }
    public int Hits { get; set; }
    public int ShipsSunk { get; set; }
}

public record Shell(int Id, Player Owner, int ShipId, GeoPoint From, GeoPoint Target, TimeSpan LandsAt);
