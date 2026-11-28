using System.Diagnostics;

namespace Warships.App.Geo;

// Tracks how long one kind of PostGIS query takes, for /api/stats.
public class QueryTimer
{
    private readonly Lock _lock = new();
    private long _count;
    private double _totalMs;
    private double _maxMs;
    private double _lastMs;

    public async Task<T> Time<T>(Func<Task<T>> query)
    {
        var stopwatch = Stopwatch.StartNew();
        var result = await query();
        Record(stopwatch.Elapsed.TotalMilliseconds);
        return result;
    }

    public async Task Time(Func<Task> query)
    {
        var stopwatch = Stopwatch.StartNew();
        await query();
        Record(stopwatch.Elapsed.TotalMilliseconds);
    }

    private void Record(double ms)
    {
        lock (_lock)
        {
            _count++;
            _totalMs += ms;
            _maxMs = Math.Max(_maxMs, ms);
            _lastMs = ms;
        }
    }

    public object Snapshot()
    {
        lock (_lock)
        {
            return new
            {
                count = _count,
                // The running total lets the stats pages work out the average over just the
                // last second: (change in totalMs) / (change in count).
                totalMs = Math.Round(_totalMs, 1),
                averageMs = _count == 0 ? 0 : Math.Round(_totalMs / _count, 2),
                lastMs = Math.Round(_lastMs, 2),
                maxMs = Math.Round(_maxMs, 2),
            };
        }
    }
}
