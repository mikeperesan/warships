using System.Collections.Concurrent;
using Npgsql;
using Warships.App.Game;

namespace Warships.App.Geo;

// Every PostGIS query the game makes (Objective 4).
//  - geometry values are longitude/latitude (SRID 4326), good for "which side of the coast".
//  - geography values measure real meters on the Earth's surface, good for "how far".
// All values are passed as parameters ($1, $2, ...), never pasted into SQL.
public class GeoStore(NpgsqlDataSource db)
{
    public QueryTimer PositionWrites { get; } = new();
    public QueryTimer SplashQueries { get; } = new();
    public QueryTimer RouteQueries { get; } = new();
    public QueryTimer SpawnQueries { get; } = new();

    private readonly ConcurrentDictionary<string, string> _mapCache = new();

    // The game loop's own connection, so its queries never wait behind background work
    // for a pooled connection. Only the loop uses it, one query at a time.
    private NpgsqlConnection? _loopConnection;

    // Route and spawn queries run off the game loop. Capping how many run at once keeps a
    // burst of clicks from swamping the database (and slowing the loop's own queries).
    private readonly SemaphoreSlim _backgroundSlots = new(4);

    // Creates the tables, then reloads the map from GeoData/ so the database always
    // matches the files in the repo.
    public async Task SetUpAsync()
    {
        var dataFolder = Path.Combine(AppContext.BaseDirectory, "GeoData");
        var seasJson = await File.ReadAllTextAsync(Path.Combine(dataFolder, "seas.geojson"));
        var landJson = await File.ReadAllTextAsync(Path.Combine(dataFolder, "land.geojson"));

        await using var connection = await db.OpenConnectionAsync();
        await using var transaction = await connection.BeginTransactionAsync();

        await ExecuteAsync(connection, """
            CREATE EXTENSION IF NOT EXISTS postgis;

            -- The playable water of each sea (the sea minus land).
            CREATE TABLE IF NOT EXISTS seas (
                id     TEXT PRIMARY KEY,
                name   TEXT NOT NULL,
                water  GEOMETRY(MultiPolygon, 4326) NOT NULL,
                size_m DOUBLE PRECISION NOT NULL
            );

            -- The same water cut into small pieces (at most 128 points each) with a spatial
            -- index, so "is this point on water?" only tests the one or two nearby pieces
            -- instead of a polygon with thousands of points.
            CREATE TABLE IF NOT EXISTS water_parts (
                sea_id TEXT NOT NULL,
                geom   GEOMETRY(Geometry, 4326) NOT NULL
            );
            CREATE INDEX IF NOT EXISTS water_parts_geom_idx ON water_parts USING GIST (geom);

            -- Coastlines around the seas, for drawing the map.
            CREATE TABLE IF NOT EXISTS land (
                id   INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                geom GEOMETRY(MultiPolygon, 4326) NOT NULL
            );
            CREATE INDEX IF NOT EXISTS land_geom_idx ON land USING GIST (geom);

            -- Where every ship is right now, rewritten every game tick. UNLOGGED skips the
            -- crash-safety log: it's fast, and this data is useless after a restart anyway.
            CREATE UNLOGGED TABLE IF NOT EXISTS ship_positions (
                ship_id INTEGER PRIMARY KEY,
                sea_id  TEXT NOT NULL,
                pos     GEOGRAPHY(Point, 4326) NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ship_positions_pos_idx ON ship_positions USING GIST (pos);

            -- One row per finished life, for stats.
            CREATE TABLE IF NOT EXISTS lives (
                id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                user_id     INTEGER NOT NULL,
                username    TEXT NOT NULL,
                sea_id      TEXT NOT NULL,
                started_at  TIMESTAMPTZ NOT NULL,
                ended_at    TIMESTAMPTZ NOT NULL,
                shots_fired INTEGER NOT NULL,
                hits        INTEGER NOT NULL,
                ships_sunk  INTEGER NOT NULL
            );

            TRUNCATE seas, water_parts, land, ship_positions;
            """);

        await ExecuteAsync(connection, """
            INSERT INTO land (geom)
            SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(
                       ST_SetSRID(ST_GeomFromGeoJSON(f ->> 'geometry'), 4326)), 3))
            FROM jsonb_array_elements($1::jsonb -> 'features') f
            """, landJson);

        // size_m: the square root of the sea's area in square meters, used to scale the rules.
        await ExecuteAsync(connection, """
            INSERT INTO seas (id, name, water, size_m)
            SELECT id, name, water, sqrt(ST_Area(water::geography))
            FROM (
                SELECT f -> 'properties' ->> 'id' AS id,
                       f -> 'properties' ->> 'name' AS name,
                       ST_Multi(ST_CollectionExtract(ST_MakeValid(
                           ST_SetSRID(ST_GeomFromGeoJSON(f ->> 'geometry'), 4326)), 3)) AS water
                FROM jsonb_array_elements($1::jsonb -> 'features') f
            ) parsed
            """, seasJson);

        await ExecuteAsync(connection, """
            INSERT INTO water_parts (sea_id, geom)
            SELECT id, ST_Subdivide(water, 128) FROM seas;
            ANALYZE water_parts;
            """);

        await transaction.CommitAsync();
    }

    public async Task<List<Sea>> LoadSeasAsync()
    {
        await using var command = db.CreateCommand("SELECT id, name, size_m FROM seas ORDER BY name");
        await using var reader = await command.ExecuteReaderAsync();
        var seas = new List<Sea>();
        while (await reader.ReadAsync())
        {
            seas.Add(new Sea(reader.GetString(0), reader.GetString(1), reader.GetDouble(2)));
        }
        return seas;
    }

    // The sea's water, the land around it and its bounding box, as JSON for the browser.
    // The map never changes while the server runs, so each one is built once.
    public async Task<string?> GetMapJsonAsync(string seaId)
    {
        if (_mapCache.TryGetValue(seaId, out var cached))
        {
            return cached;
        }

        await using var command = db.CreateCommand("""
            SELECT json_build_object(
                'bbox', json_build_array(ST_XMin(s.water), ST_YMin(s.water), ST_XMax(s.water), ST_YMax(s.water)),
                'water', ST_AsGeoJSON(s.water, 4)::json,
                'land', ST_AsGeoJSON(ST_CollectionExtract(ST_Collect(l.geom), 3), 4)::json
            )::text
            FROM seas s
            LEFT JOIN land l ON l.geom && ST_Expand(s.water, 2)
            WHERE s.id = $1
            GROUP BY s.id, s.water
            """);
        command.Parameters.AddWithValue(seaId);
        if (await command.ExecuteScalarAsync() is not string json)
        {
            return null;
        }
        _mapCache[seaId] = json;
        return json;
    }

    // How far along the straight line from `from` to `to` a ship can sail before it would
    // hit land or leave its sea: 0 = not at all, 1 = all the way.
    public Task<double> ClipRouteAsync(string seaId, GeoPoint from, GeoPoint to) => InBackgroundSlot(() => RouteQueries.Time(async () =>
    {
        var length = GeoMath.Distance(from, to);
        if (length < 1)
        {
            return 0.0;
        }

        // Cut the route line by the water polygon, then find the piece of line that
        // starts where the ship is. Its far end is where the ship has to stop.
        await using var command = db.CreateCommand("""
            WITH route AS (
                SELECT ST_SetSRID(ST_MakeLine(ST_MakePoint($2, $3), ST_MakePoint($4, $5)), 4326) AS line
            ),
            pieces AS (
                SELECT ST_LineLocatePoint(r.line, ST_StartPoint(p.geom)) AS a,
                       ST_LineLocatePoint(r.line, ST_EndPoint(p.geom)) AS b
                FROM route r
                JOIN seas s ON s.id = $1
                CROSS JOIN LATERAL ST_Dump(ST_Intersection(r.line, s.water)) p
                WHERE ST_GeometryType(p.geom) = 'ST_LineString'
            )
            SELECT least(a, b) AS piece_start, greatest(a, b) AS piece_end
            FROM pieces
            ORDER BY piece_start
            LIMIT 1
            """);
        command.Parameters.AddWithValue(seaId);
        command.Parameters.AddWithValue(from.Lon);
        command.Parameters.AddWithValue(from.Lat);
        command.Parameters.AddWithValue(to.Lon);
        command.Parameters.AddWithValue(to.Lat);

        await using var reader = await command.ExecuteReaderAsync();
        if (!await reader.ReadAsync())
        {
            return 0.0;
        }
        var pieceStart = reader.GetDouble(0);
        var pieceEnd = reader.GetDouble(1);

        // The first piece of water has to start at the ship (allowing 1 km for rounding).
        if (pieceStart * length > 1000)
        {
            return 0.0;
        }
        if (pieceEnd >= 0.999999)
        {
            return 1.0;
        }
        // Stop 500 m short of the coast, so the ship stays in the water.
        return Math.Max(0, pieceEnd - 500 / length);
    }));

    // Starting spots for a new fleet. Pick 25 random spots on the sea's water and keep the
    // one farthest from every ship already there. Then scatter the fleet around it, keeping
    // only spots on water. The center itself comes last, as a fallback.
    public Task<List<GeoPoint>> SpawnPointsAsync(string seaId, double spreadMeters, int count) => InBackgroundSlot(() => SpawnQueries.Time(async () =>
    {
        await using var command = db.CreateCommand("""
            WITH candidates AS (
                SELECT (ST_Dump(ST_GeneratePoints(water, 25))).geom AS point FROM seas WHERE id = $1
            ),
            best AS (
                SELECT c.point
                FROM candidates c
                ORDER BY (SELECT min(ST_Distance(c.point::geography, sp.pos))
                          FROM ship_positions sp
                          WHERE sp.sea_id = $1) DESC NULLS FIRST
                LIMIT 1
            ),
            around AS (
                SELECT (ST_Dump(ST_GeneratePoints(ST_Buffer(best.point::geography, $2)::geometry, 12))).geom AS spot
                FROM best
            ),
            on_water AS (
                SELECT a.spot
                FROM around a
                WHERE EXISTS (SELECT 1 FROM water_parts wp WHERE wp.sea_id = $1 AND ST_Covers(wp.geom, a.spot))
                LIMIT $3
            )
            SELECT ST_X(spot), ST_Y(spot) FROM on_water
            UNION ALL
            SELECT ST_X(point), ST_Y(point) FROM best
            """);
        command.Parameters.AddWithValue(seaId);
        command.Parameters.AddWithValue(spreadMeters);
        command.Parameters.AddWithValue(count);

        var spots = new List<GeoPoint>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            spots.Add(new GeoPoint(reader.GetDouble(0), reader.GetDouble(1)));
        }
        if (spots.Count == 0)
        {
            throw new InvalidOperationException($"No spawn spots found in sea {seaId}.");
        }
        while (spots.Count < count)
        {
            spots.Add(spots[^1]);
        }
        return spots.Take(count).ToList();
    }));

    // Records where every ship is. Two statements in one round trip: drop ships that are
    // gone, then insert or update the rest. ship_positions has a spatial (GiST) index.
    public Task WritePositionsAsync(IReadOnlyList<Ship> ships) => PositionWrites.Time(async () =>
    {
        var ids = new int[ships.Count];
        var seaIds = new string[ships.Count];
        var lons = new double[ships.Count];
        var lats = new double[ships.Count];
        for (var i = 0; i < ships.Count; i++)
        {
            ids[i] = ships[i].Id;
            seaIds[i] = ships[i].Owner.Sea.Id;
            lons[i] = ships[i].Position.Lon;
            lats[i] = ships[i].Position.Lat;
        }

        await using var batch = (await LoopConnectionAsync()).CreateBatch();
        batch.BatchCommands.Add(new NpgsqlBatchCommand(
            "DELETE FROM ship_positions WHERE NOT (ship_id = ANY ($1))")
        {
            Parameters = { new() { Value = ids } },
        });
        batch.BatchCommands.Add(new NpgsqlBatchCommand("""
            INSERT INTO ship_positions (ship_id, sea_id, pos)
            SELECT id, sea, ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography
            FROM unnest($1::integer[], $2::text[], $3::float8[], $4::float8[]) AS t (id, sea, lon, lat)
            ON CONFLICT (ship_id) DO UPDATE SET pos = EXCLUDED.pos, sea_id = EXCLUDED.sea_id
            """)
        {
            Parameters = { new() { Value = ids }, new() { Value = seaIds }, new() { Value = lons }, new() { Value = lats } },
        });
        await batch.ExecuteNonQueryAsync();
    });

    // Every ship within `meters` of a point, measured on the Earth's surface.
    // ST_DWithin on geography uses the GiST index, so this stays fast with many ships.
    public Task<List<int>> ShipsWithinAsync(string seaId, GeoPoint point, double meters) => SplashQueries.Time(async () =>
    {
        await using var command = new NpgsqlCommand("""
            SELECT ship_id
            FROM ship_positions
            WHERE sea_id = $1
              AND ST_DWithin(pos, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, $4)
            """, await LoopConnectionAsync());
        command.Parameters.AddWithValue(seaId);
        command.Parameters.AddWithValue(point.Lon);
        command.Parameters.AddWithValue(point.Lat);
        command.Parameters.AddWithValue(meters);

        var ids = new List<int>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            ids.Add(reader.GetInt32(0));
        }
        return ids;
    });

    public async Task SaveLifeAsync(Player player, DateTime endedAt)
    {
        await using var command = db.CreateCommand("""
            INSERT INTO lives (user_id, username, sea_id, started_at, ended_at, shots_fired, hits, ships_sunk)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            """);
        command.Parameters.AddWithValue(player.UserId);
        command.Parameters.AddWithValue(player.Username);
        command.Parameters.AddWithValue(player.Sea.Id);
        command.Parameters.AddWithValue(player.JoinedAt);
        command.Parameters.AddWithValue(endedAt);
        command.Parameters.AddWithValue(player.ShotsFired);
        command.Parameters.AddWithValue(player.Hits);
        command.Parameters.AddWithValue(player.ShipsSunk);
        await command.ExecuteNonQueryAsync();
    }

    private async Task<NpgsqlConnection> LoopConnectionAsync()
    {
        if (_loopConnection is { State: System.Data.ConnectionState.Open })
        {
            return _loopConnection;
        }
        // First use, or the database restarted: open a fresh connection.
        if (_loopConnection is not null)
        {
            await _loopConnection.DisposeAsync();
        }
        _loopConnection = await db.OpenConnectionAsync();
        return _loopConnection;
    }

    private async Task<T> InBackgroundSlot<T>(Func<Task<T>> work)
    {
        await _backgroundSlots.WaitAsync();
        try
        {
            return await work();
        }
        finally
        {
            _backgroundSlots.Release();
        }
    }

    private static async Task ExecuteAsync(NpgsqlConnection connection, string sql, string? jsonParameter = null)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        if (jsonParameter is not null)
        {
            command.Parameters.AddWithValue(jsonParameter);
        }
        await command.ExecuteNonQueryAsync();
    }
}
