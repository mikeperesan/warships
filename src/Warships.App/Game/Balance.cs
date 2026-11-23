namespace Warships.App.Game;

// Game tuning in one place. Distances are fractions of a sea's "size" (the square
// root of its water area), so a small sea plays at the same pace as a big one.
public static class Balance
{
    public const int TicksPerSecond = 20;
    public const int ShipsPerPlayer = 3;
    public const int ShipHealth = 2;

    // Fractions of the sea's size.
    public const double SpeedPerSecond = 1.0 / 50;
    public const double GunRange = 0.3;
    public const double SplashRadius = 0.025;
    public const double SpawnSpread = 0.06;

    public static readonly TimeSpan ShellFlight = TimeSpan.FromSeconds(1.5);
    public static readonly TimeSpan Reload = TimeSpan.FromSeconds(4);
    public static readonly TimeSpan SpawnProtection = TimeSpan.FromSeconds(5);

    // Messages a browser may send per second before the rest are ignored.
    public const int MaxCommandsPerSecond = 20;
}
