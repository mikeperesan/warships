using System.Diagnostics;

namespace Warships.App.Game;

// Game time since the server started, from a clock that only moves forward.
// The wall clock (DateTime.UtcNow) can jump when the system corrects it. In testing it
// jumped about 6 seconds back and forth, which made ships leap backward along their routes.
public static class GameClock
{
    private static readonly long Start = Stopwatch.GetTimestamp();

    public static TimeSpan Now => Stopwatch.GetElapsedTime(Start);
}
