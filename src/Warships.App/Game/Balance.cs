namespace Warships.App.Game;

// The three kinds of ship in a team. Each player captains one. RadarRange is a fraction of
// the sea's size, like the other distances below. Each class has one ability (the E key).
public record ShipClass(string Id, string Name, int Health, double SpeedFactor, double TurnDegreesPerSecond,
    double RadarRange, string Ability, TimeSpan AbilityCooldown);

// Game tuning in one place. Distances are fractions of a sea's "size" (the square
// root of its water area), so a small sea plays at the same pace as a big one.
public static class Balance
{
    public const int TicksPerSecond = 20;

    // Slow and tough with short radar, middle of the road, fast and fragile with long radar
    // (the team's scout).
    public static readonly ShipClass[] Classes =
    [
        new("battleship", "Battleship", Health: 3, SpeedFactor: 0.7, TurnDegreesPerSecond: 12,
            RadarRange: 0.32, Ability: "Heavy shell", AbilityCooldown: TimeSpan.FromSeconds(20)),
        new("destroyer", "Destroyer", Health: 2, SpeedFactor: 1.0, TurnDegreesPerSecond: 20,
            RadarRange: 0.40, Ability: "Torpedo", AbilityCooldown: TimeSpan.FromSeconds(15)),
        new("patrol", "Patrol boat", Health: 1, SpeedFactor: 1.4, TurnDegreesPerSecond: 32,
            RadarRange: 0.55, Ability: "Smoke screen", AbilityCooldown: TimeSpan.FromSeconds(25)),
    ];

    // A team sets sail when every ship has a captain, or this long after its first player joins.
    public static readonly TimeSpan LaunchCountdown = TimeSpan.FromSeconds(60);

    // Fractions of the sea's size.
    public const double FullSpeedPerSecond = 1.0 / 75;    // a destroyer at full throttle
    public const double GunRange = 0.25;
    public const double SplashRadius = 0.01;

    // Throttle settings: 0 = stop, 1 = half, 2 = full.
    public const int ThrottleLevels = 2;

    public static readonly TimeSpan MissileFlight = TimeSpan.FromSeconds(1.5);
    public static readonly TimeSpan Reload = TimeSpan.FromSeconds(4);
    public static readonly TimeSpan SpawnProtection = TimeSpan.FromSeconds(5);

    // Battleship: the next shot flies farther, splashes wider and does more damage.
    public const double HeavyShellRange = 1.6;     // times gun range
    public const double HeavyShellSplash = 1.4;    // times the splash radius
    public const int HeavyShellDamage = 2;

    // Destroyer: a torpedo runs straight along the aim and hits the first enemy in its way.
    public const double TorpedoSpeed = 3.0;        // times a destroyer's full speed
    public const double TorpedoRange = 1.2;        // times gun range
    public const double TorpedoHitRadius = 0.8;    // times the splash radius
    public const int TorpedoDamage = 2;

    // Patrol boat: shells and torpedoes can't hit it (and, with limited radar, enemy radar
    // can't see it) until this runs out or it fires.
    public static readonly TimeSpan SmokeDuration = TimeSpan.FromSeconds(8);

    // Messages a browser may send per second before the rest are ignored.
    public const int MaxCommandsPerSecond = 30;
}
