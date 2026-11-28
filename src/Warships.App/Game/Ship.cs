namespace Warships.App.Game;

public class Ship(int id, Player captain, GeoPoint position, double heading)
{
    public int Id { get; } = id;
    public Player Captain { get; } = captain;
    public ShipClass Class => Captain.ShipClass;
    public Team Team => Captain.Team;
    public Sea Sea => Captain.Team.Sea;

    public GeoPoint Position { get; set; } = position;
    public double Heading { get; private set; } = heading;   // degrees: 0 = north, 90 = east
    public int Rudder { get; set; }                          // -1 = turning left, 0 = straight, 1 = right
    public int Throttle { get; set; }                        // 0 = stop up to Balance.ThrottleLevels = full
    public bool Aground { get; set; }                        // land or the sea's edge is dead ahead

    public int Health { get; set; } = captain.ShipClass.Health;
    public TimeSpan ReadyToFireAt { get; set; }    // game time (GameClock)
    public TimeSpan ProtectedUntil { get; set; }
    public TimeSpan AbilityReadyAt { get; set; }   // when this ship's ability can be used again
    public TimeSpan SmokeUntil { get; set; }       // patrol boats: hidden from enemy radar until then

    // Supplies: the port the ship is in (null: at sea), when its next hit is mended (null:
    // not repairing), and when crate boosts run out.
    public Port? InPort { get; set; }
    public TimeSpan? NextRepairAt { get; set; }
    public TimeSpan AmmoUntil { get; set; }
    public TimeSpan CoalUntil { get; set; }

    public double RadarMeters => Sea.SizeMeters * Class.RadarRange;

    // Ammunition from a crate makes the guns reload twice as fast.
    public TimeSpan ReloadTime(TimeSpan now) => AmmoUntil > now ? Balance.Reload / 2 : Balance.Reload;

    public void Turn(double seconds)
    {
        Heading = (Heading + Rudder * Class.TurnDegreesPerSecond * seconds + 360) % 360;
    }

    // Where the ship would be after `seconds` at its current heading and throttle (faster on
    // coal from a crate). The game loop asks PostGIS whether that spot is on water before
    // moving it there.
    public GeoPoint NextPosition(double fullSpeedMetersPerSecond, double seconds, TimeSpan now)
    {
        var boost = CoalUntil > now ? Balance.CoalSpeed : 1;
        var speed = fullSpeedMetersPerSecond * Class.SpeedFactor * boost * Throttle / Balance.ThrottleLevels;
        return GeoMath.Move(Position, Heading, speed * seconds);
    }
}
