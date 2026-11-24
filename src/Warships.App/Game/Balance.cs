namespace Warships.App.Game;

// The three kinds of ship in a team. Each player captains one.
public record ShipClass(string Id, string Name, int Health, double SpeedFactor, double TurnDegreesPerSecond);

// Game tuning in one place. Distances are fractions of a sea's "size" (the square
// root of its water area), so a small sea plays at the same pace as a big one.
public static class Balance
{
    public const int TicksPerSecond = 20;

    // Slow and tough, middle of the road, fast and fragile.
    public static readonly ShipClass[] Classes =
    [
        new("battleship", "Battleship", Health: 3, SpeedFactor: 0.7, TurnDegreesPerSecond: 12),
        new("destroyer", "Destroyer", Health: 2, SpeedFactor: 1.0, TurnDegreesPerSecond: 20),
        new("patrol", "Patrol boat", Health: 1, SpeedFactor: 1.4, TurnDegreesPerSecond: 32),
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

    // Messages a browser may send per second before the rest are ignored.
    public const int MaxCommandsPerSecond = 30;
}
