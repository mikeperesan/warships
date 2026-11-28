// Reads /api/stats once a second for the big screen and the stats page. The app reports
// running totals since it started; this turns them into what happened in the last
// second (how often each query ran, and its average time) and keeps the last 2 minutes.

export const QUERIES = [
    { key: "tick", name: "Whole game tick", when: "20 times a second (budget: 50 ms)", path: s => s.ticks },
    { key: "water", name: "Water check for every moving ship", when: "Every tick", path: s => s.postgis.waterChecksEveryTick },
    { key: "positions", name: "Writing every ship's position", when: "Every tick", path: s => s.postgis.positionWritesEveryTick },
    { key: "radar", name: "Radar: who sees whom (ST_DWithin)", when: "Every tick", path: s => s.postgis.radarChecksEveryTick },
    { key: "torpedo", name: "Torpedo hits (ST_DWithin)", when: "Every tick a torpedo runs", path: s => s.postgis.torpedoChecks },
    { key: "port", name: "Harbors: who is in port (ST_DWithin)", when: "4 times a second", path: s => s.postgis.portChecks },
    { key: "crate", name: "Crates: who reached one (ST_DWithin)", when: "4 times a second while crates float", path: s => s.postgis.crateChecks },
    { key: "crateSpot", name: "New crate spot (ST_GeneratePoints)", when: "Each new crate", path: s => s.postgis.crateSpawns },
    { key: "splash", name: "Splash query (ST_DWithin)", when: "Each landing missile", path: s => s.postgis.splashQueries },
    { key: "spawn", name: "Spawn query (ST_GeneratePoints)", when: "Each team launch", path: s => s.postgis.spawnQueries },
];

export const HISTORY_SECONDS = 120;

// Calls onUpdate(view) every second. view is null while the app can't be reached.
export function watchStats(onUpdate) {
    const history = Object.fromEntries(QUERIES.map(query => [query.key, []]));
    let previous = null;

    async function poll() {
        try {
            const response = await fetch("/api/stats", { cache: "no-store" });
            const stats = await response.json();
            const at = performance.now();
            const view = { players: stats.players, ships: stats.ships, droppedMessages: stats.droppedMessages, queries: {} };
            for (const query of QUERIES) {
                const now = query.path(stats);
                const before = previous ? query.path(previous.stats) : null;
                const recent = lastSecond(now, before, (at - (previous?.at ?? at)) / 1000);
                const series = history[query.key];
                series.push(recent.averageMs);
                if (series.length > HISTORY_SECONDS) {
                    series.shift();
                }
                view.queries[query.key] = { ...recent, sinceStartMs: now.averageMs, maxMs: now.maxMs, count: now.count, history: series };
            }
            previous = { stats, at };
            onUpdate(view);
        } catch {
            onUpdate(null);
        }
        setTimeout(poll, 1000);
    }
    poll();
}

// Runs per second and average time since the last poll. Null average: it didn't run.
// (After an app restart the totals start again from zero: that second has no value.)
function lastSecond(now, before, seconds) {
    if (!before || seconds <= 0 || now.count < before.count) {
        return { perSecond: null, averageMs: null };
    }
    const runs = now.count - before.count;
    return {
        perSecond: runs / seconds,
        averageMs: runs > 0 ? Math.max(0, (now.totalMs - before.totalMs) / runs) : null,
    };
}

export function formatMs(ms) {
    if (ms === null || ms === undefined) {
        return "–";
    }
    return ms < 10 ? ms.toFixed(1) : Math.round(ms).toLocaleString();
}

// "1.2 ms", or "–" when there's no value (the query didn't run in that second).
export function withMs(ms) {
    return ms === null || ms === undefined ? "–" : `${formatMs(ms)} ms`;
}
