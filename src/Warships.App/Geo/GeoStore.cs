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
    public QueryTimer WaterChecks { get; } = new();
    public QueryTimer PositionWrites { get; } = new();
    public QueryTimer SplashQueries { get; } = new();
    public QueryTimer SpawnQueries { get; } = new();
    public QueryTimer RadarChecks { get; } = new();
    public QueryTimer TorpedoChecks { get; } = new();
    public QueryTimer PortChecks { get; } = new();
    public QueryTimer CrateChecks { get; } = new();
    public QueryTimer CrateSpawns { get; } = new();

    private readonly ConcurrentDictionary<string, string> _mapCache = new();

    // The game loop's own connection, so its queries never wait behind background work
    // for a pooled connection. Only the loop uses it, one query at a time.
    private NpgsqlConnection? _loopConnection;

    // Spawn queries run off the game loop. Capping how many run at once keeps a burst of
    // teams launching from swamping the database (and slowing the loop's own queries).
    private readonly SemaphoreSlim _backgroundSlots = new(4);

    // Creates the tables, then reloads the map from GeoData/ so the database always
    // matches the files in the repo.
    public async Task SetUpAsync()
    {
        var dataFolder = Path.Combine(AppContext.BaseDirectory, "GeoData");
        var seasJson = await File.ReadAllTextAsync(Path.Combine(dataFolder, "seas.geojson"));
        var landJson = await File.ReadAllTextAsync(Path.Combine(dataFolder, "land.geojson"));
        var portsJson = await File.ReadAllTextAsync(Path.Combine(dataFolder, "ports.geojson"));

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
            -- For radar: whose ship it is, how far it sees, and whether smoke hides it.
            ALTER TABLE ship_positions ADD COLUMN IF NOT EXISTS team_id INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE ship_positions ADD COLUMN IF NOT EXISTS radar_m DOUBLE PRECISION NOT NULL DEFAULT 0;
            ALTER TABLE ship_positions ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false;

            -- Real harbors where ships repair (from Natural Earth, see tools/geodata/ports.sql).
            -- town: where the port really is. dock: the nearest spot on the sea's open water.
            CREATE TABLE IF NOT EXISTS ports (
                id       INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                sea_id   TEXT NOT NULL,
                name     TEXT NOT NULL,
                town     GEOMETRY(Point, 4326) NOT NULL,
                dock     GEOGRAPHY(Point, 4326) NOT NULL,
                radius_m DOUBLE PRECISION NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ports_dock_idx ON ports USING GIST (dock);

            -- One row per player per game, for stats.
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
            ALTER TABLE lives ADD COLUMN IF NOT EXISTS ship_class TEXT;
            ALTER TABLE lives ADD COLUMN IF NOT EXISTS victories INTEGER NOT NULL DEFAULT 0;
            -- For the leaderboard's "last 24 hours".
            CREATE INDEX IF NOT EXISTS lives_ended_at_idx ON lives (ended_at);
            -- For profile pages (names are case-insensitive, like logins).
            CREATE INDEX IF NOT EXISTS lives_username_idx ON lives (lower(username));

            TRUNCATE seas, water_parts, land, ship_positions;
            TRUNCATE ports RESTART IDENTITY;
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

        // The harbors. Each one's dock is on the sea's open water near the real port (see
        // tools/geodata/ports.sql). A ship anywhere within radius_m of it is in port.
        await using (var ports = new NpgsqlCommand("""
            INSERT INTO ports (sea_id, name, town, dock, radius_m)
            SELECT s.id, p.name, p.town, p.dock::geography, s.size_m * $2
            FROM (
                SELECT f -> 'properties' ->> 'sea' AS sea_id,
                       f -> 'properties' ->> 'name' AS name,
                       ST_SetSRID(ST_MakePoint((f -> 'properties' -> 'town' ->> 0)::float8,
                                               (f -> 'properties' -> 'town' ->> 1)::float8), 4326) AS town,
                       ST_SetSRID(ST_GeomFromGeoJSON(f ->> 'geometry'), 4326) AS dock
                FROM jsonb_array_elements($1::jsonb -> 'features') f
            ) p
            JOIN seas s ON s.id = p.sea_id
            ORDER BY s.id, p.name
            """, connection))
        {
            ports.Parameters.AddWithValue(portsJson);
            ports.Parameters.AddWithValue(Balance.DockRadius);
            await ports.ExecuteNonQueryAsync();
        }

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

    public async Task<List<Port>> LoadPortsAsync()
    {
        await using var command = db.CreateCommand("""
            SELECT id, sea_id, name, ST_X(dock::geometry), ST_Y(dock::geometry), ST_X(town), ST_Y(town)
            FROM ports ORDER BY id
            """);
        await using var reader = await command.ExecuteReaderAsync();
        var ports = new List<Port>();
        while (await reader.ReadAsync())
        {
            ports.Add(new Port(reader.GetInt32(0), reader.GetString(1), reader.GetString(2),
                new GeoPoint(reader.GetDouble(3), reader.GetDouble(4)), new GeoPoint(reader.GetDouble(5), reader.GetDouble(6))));
        }
        return ports;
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

    // Every sea's outline, simplified to about 5 km, with its bounding box and area:
    // for the spinning globe in the lobby. Built once, like the maps.
    public async Task<string> GetSeaOutlinesJsonAsync()
    {
        if (_mapCache.TryGetValue("*outlines", out var cached))
        {
            return cached;
        }

        await using var command = db.CreateCommand("""
            SELECT json_build_object(
                'type', 'FeatureCollection',
                'features', json_agg(json_build_object(
                    'type', 'Feature',
                    'properties', json_build_object(
                        'id', id,
                        'name', name,
                        'bbox', json_build_array(ST_XMin(water), ST_YMin(water), ST_XMax(water), ST_YMax(water)),
                        'areaKm2', round(ST_Area(water::geography) / 1e6)),
                    'geometry', ST_AsGeoJSON(ST_SimplifyPreserveTopology(water, 0.05), 3)::json)
                    ORDER BY name)
            )::text
            FROM seas
            """);
        var json = (string)(await command.ExecuteScalarAsync())!;
        _mapCache["*outlines"] = json;
        return json;
    }

    // Runs on every game tick, for every moving ship: is the spot it's about to sail into
    // still on its sea's water? Returns the ships that would hit land or leave the sea.
    // One query for all ships. Each spot is tested only against the small, indexed
    // water_parts pieces around it (ST_Covers uses the GiST index).
    public Task<HashSet<int>> FindOffWaterAsync(IReadOnlyList<(int ShipId, string SeaId, GeoPoint Spot)> moves) => WaterChecks.Time(async () =>
    {
        await using var command = new NpgsqlCommand("""
            SELECT t.id
            FROM unnest($1::integer[], $2::text[], $3::float8[], $4::float8[]) AS t (id, sea, lon, lat)
            WHERE NOT EXISTS (
                SELECT 1
                FROM water_parts wp
                WHERE wp.sea_id = t.sea
                  AND ST_Covers(wp.geom, ST_SetSRID(ST_MakePoint(t.lon, t.lat), 4326))
            )
            """, await LoopConnectionAsync());
        command.Parameters.Add(new NpgsqlParameter { Value = moves.Select(m => m.ShipId).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = moves.Select(m => m.SeaId).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = moves.Select(m => m.Spot.Lon).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = moves.Select(m => m.Spot.Lat).ToArray() });

        var offWater = new HashSet<int>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            offWater.Add(reader.GetInt32(0));
        }
        return offWater;
    });

    // Starting spots for a team's ships. Pick 40 random spots on the sea's water, keep the
    // 12 farthest from every ship already there, and hand out `count` of those at random.
    public Task<List<GeoPoint>> SpawnPointsAsync(string seaId, int count) => InBackgroundSlot(() => SpawnQueries.Time(async () =>
    {
        await using var command = db.CreateCommand("""
            WITH candidates AS (
                SELECT (ST_Dump(ST_GeneratePoints(water, 40))).geom AS point FROM seas WHERE id = $1
            ),
            safest AS (
                SELECT c.point
                FROM candidates c
                ORDER BY (SELECT min(ST_Distance(c.point::geography, sp.pos))
                          FROM ship_positions sp
                          WHERE sp.sea_id = $1) DESC NULLS FIRST
                LIMIT 12
            )
            SELECT ST_X(point), ST_Y(point) FROM safest ORDER BY random() LIMIT $2
            """);
        command.Parameters.AddWithValue(seaId);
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
        return spots;
    }));

    // Records where every ship is. Two statements in one round trip: drop ships that are
    // gone, then insert or update the rest. ship_positions has a spatial (GiST) index.
    public Task WritePositionsAsync(IReadOnlyList<Ship> ships, TimeSpan now) => PositionWrites.Time(async () =>
    {
        var ids = new int[ships.Count];
        var seaIds = new string[ships.Count];
        var lons = new double[ships.Count];
        var lats = new double[ships.Count];
        var teamIds = new int[ships.Count];
        var radars = new double[ships.Count];
        var hidden = new bool[ships.Count];
        for (var i = 0; i < ships.Count; i++)
        {
            ids[i] = ships[i].Id;
            seaIds[i] = ships[i].Sea.Id;
            lons[i] = ships[i].Position.Lon;
            lats[i] = ships[i].Position.Lat;
            teamIds[i] = ships[i].Team.Id;
            radars[i] = ships[i].RadarMeters;
            hidden[i] = ships[i].SmokeUntil > now;
        }

        await using var batch = (await LoopConnectionAsync()).CreateBatch();
        batch.BatchCommands.Add(new NpgsqlBatchCommand(
            "DELETE FROM ship_positions WHERE NOT (ship_id = ANY ($1))")
        {
            Parameters = { new() { Value = ids } },
        });
        batch.BatchCommands.Add(new NpgsqlBatchCommand("""
            INSERT INTO ship_positions (ship_id, sea_id, pos, team_id, radar_m, hidden)
            SELECT id, sea, ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography, team, radar, hide
            FROM unnest($1::integer[], $2::text[], $3::float8[], $4::float8[], $5::integer[], $6::float8[], $7::boolean[])
                AS t (id, sea, lon, lat, team, radar, hide)
            ON CONFLICT (ship_id) DO UPDATE SET pos = EXCLUDED.pos, sea_id = EXCLUDED.sea_id, team_id = EXCLUDED.team_id,
                radar_m = EXCLUDED.radar_m, hidden = EXCLUDED.hidden
            """)
        {
            Parameters =
            {
                new() { Value = ids }, new() { Value = seaIds }, new() { Value = lons }, new() { Value = lats },
                new() { Value = teamIds }, new() { Value = radars }, new() { Value = hidden },
            },
        });
        await batch.ExecuteNonQueryAsync();
    });

    // Radar, every tick while limited radar is on: which enemy ships each team can see. A
    // team sees a ship when it is within the radar range of any of the team's own ships,
    // measured in real meters on the curved Earth (geography). Ships hidden by smoke are left
    // out. The GiST index on ship_positions.pos turns each ship's "who is near me?" into an
    // index lookup.
    public Task<List<(int TeamId, int ShipId)>> VisibleShipsAsync() => RadarChecks.Time(async () =>
    {
        await using var command = new NpgsqlCommand("""
            SELECT DISTINCT observer.team_id, target.ship_id
            FROM ship_positions observer
            JOIN ship_positions target
              ON target.sea_id = observer.sea_id
             AND target.team_id <> observer.team_id
             AND NOT target.hidden
             AND ST_DWithin(observer.pos, target.pos, observer.radar_m)
            """, await LoopConnectionAsync());
        var pairs = new List<(int, int)>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            pairs.Add((reader.GetInt32(0), reader.GetInt32(1)));
        }
        return pairs;
    });

    // Torpedoes, every tick while any are running: the enemy ships within hit range of each
    // one, nearest first. One query for all torpedoes in all seas.
    public Task<List<(int TorpedoId, int ShipId)>> TorpedoHitsAsync(
        IReadOnlyList<(int TorpedoId, string SeaId, int TeamId, GeoPoint Spot, double Meters)> torpedoes) => TorpedoChecks.Time(async () =>
    {
        await using var command = new NpgsqlCommand("""
            SELECT t.id, sp.ship_id
            FROM unnest($1::integer[], $2::text[], $3::integer[], $4::float8[], $5::float8[], $6::float8[])
                AS t (id, sea, team, lon, lat, meters)
            JOIN ship_positions sp
              ON sp.sea_id = t.sea
             AND sp.team_id <> t.team
             AND ST_DWithin(sp.pos, ST_SetSRID(ST_MakePoint(t.lon, t.lat), 4326)::geography, t.meters)
            ORDER BY t.id, ST_Distance(sp.pos, ST_SetSRID(ST_MakePoint(t.lon, t.lat), 4326)::geography)
            """, await LoopConnectionAsync());
        command.Parameters.Add(new NpgsqlParameter { Value = torpedoes.Select(t => t.TorpedoId).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = torpedoes.Select(t => t.SeaId).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = torpedoes.Select(t => t.TeamId).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = torpedoes.Select(t => t.Spot.Lon).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = torpedoes.Select(t => t.Spot.Lat).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = torpedoes.Select(t => t.Meters).ToArray() });
        var hits = new List<(int, int)>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            hits.Add((reader.GetInt32(0), reader.GetInt32(1)));
        }
        return hits;
    });

    // Repairs, 4 times a second: which ships are inside a harbor's circle of their own sea.
    // Returns ship id -> port id.
    public Task<Dictionary<int, int>> ShipsInPortAsync() => PortChecks.Time(async () =>
    {
        await using var command = new NpgsqlCommand("""
            SELECT sp.ship_id, p.id
            FROM ship_positions sp
            JOIN ports p
              ON p.sea_id = sp.sea_id
             AND ST_DWithin(sp.pos, p.dock, p.radius_m)
            """, await LoopConnectionAsync());
        var inPort = new Dictionary<int, int>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            inPort[reader.GetInt32(0)] = reader.GetInt32(1);
        }
        return inPort;
    });

    // Supply crates, 4 times a second: the ships within reach of each crate, nearest first.
    // One query for every crate in every sea.
    public Task<List<(int CrateId, int ShipId)>> CratesReachedAsync(
        IReadOnlyList<(int CrateId, string SeaId, GeoPoint Spot, double Meters)> crates) => CrateChecks.Time(async () =>
    {
        await using var command = new NpgsqlCommand("""
            SELECT c.id, sp.ship_id
            FROM unnest($1::integer[], $2::text[], $3::float8[], $4::float8[], $5::float8[])
                AS c (id, sea, lon, lat, meters)
            JOIN ship_positions sp
              ON sp.sea_id = c.sea
             AND ST_DWithin(sp.pos, ST_SetSRID(ST_MakePoint(c.lon, c.lat), 4326)::geography, c.meters)
            ORDER BY c.id, ST_Distance(sp.pos, ST_SetSRID(ST_MakePoint(c.lon, c.lat), 4326)::geography)
            """, await LoopConnectionAsync());
        command.Parameters.Add(new NpgsqlParameter { Value = crates.Select(c => c.CrateId).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = crates.Select(c => c.SeaId).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = crates.Select(c => c.Spot.Lon).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = crates.Select(c => c.Spot.Lat).ToArray() });
        command.Parameters.Add(new NpgsqlParameter { Value = crates.Select(c => c.Meters).ToArray() });
        var reached = new List<(int, int)>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            reached.Add((reader.GetInt32(0), reader.GetInt32(1)));
        }
        return reached;
    });

    // Where the next supply crate floats: 10 random spots on the sea's water (the same
    // ST_GeneratePoints as spawning), minus any within `clearMeters` of a ship, then one at
    // random. Null if every spot was too close to a ship (try again later). Runs off the
    // game loop.
    public Task<GeoPoint?> CrateSpotAsync(string seaId, double clearMeters) => InBackgroundSlot(() => CrateSpawns.Time(async () =>
    {
        await using var command = db.CreateCommand("""
            WITH candidates AS (
                SELECT (ST_Dump(ST_GeneratePoints(water, 10))).geom AS point FROM seas WHERE id = $1
            )
            SELECT ST_X(c.point), ST_Y(c.point)
            FROM candidates c
            WHERE NOT EXISTS (
                SELECT 1 FROM ship_positions sp
                WHERE sp.sea_id = $1 AND ST_DWithin(sp.pos, c.point::geography, $2))
            ORDER BY random()
            LIMIT 1
            """);
        command.Parameters.AddWithValue(seaId);
        command.Parameters.AddWithValue(clearMeters);
        await using var reader = await command.ExecuteReaderAsync();
        return await reader.ReadAsync() ? new GeoPoint(reader.GetDouble(0), reader.GetDouble(1)) : (GeoPoint?)null;
    }));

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

    // The home page's leaderboard: the 10 best captains by ships sunk (then hits), over
    // battles that ended within the given time, or all of them. Plain SQL, no PostGIS.
    // Practice bots (tools/bots, named like "nelson_bot417") are left out: it's for people.
    public async Task<List<LeaderboardRow>> GetLeaderboardAsync(TimeSpan? within)
    {
        await using var command = db.CreateCommand("""
            SELECT min(username) AS username,
                   sum(ships_sunk)::int AS sunk,
                   sum(hits)::int AS hits,
                   count(*)::int AS battles
            FROM lives
            WHERE ended_at >= $1
              AND username !~ '_bot[0-9]+$'
            GROUP BY user_id
            ORDER BY sunk DESC, hits DESC, battles, username
            LIMIT 10
            """);
        command.Parameters.AddWithValue(within is { } span ? DateTime.UtcNow - span : DateTime.UnixEpoch);

        var rows = new List<LeaderboardRow>();
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            rows.Add(new LeaderboardRow(reader.GetString(0), reader.GetInt32(1), reader.GetInt32(2), reader.GetInt32(3)));
        }
        return rows;
    }

    // A captain's profile page: career totals and their last 10 battles, or null if they
    // have never finished a battle. Plain SQL on the lives table, no PostGIS.
    public async Task<CaptainProfile?> GetProfileAsync(string username)
    {
        await using var connection = await db.OpenConnectionAsync();

        await using var totals = new NpgsqlCommand("""
            SELECT min(username), count(*)::int,
                   coalesce(sum(ships_sunk), 0)::int, coalesce(sum(hits), 0)::int,
                   coalesce(sum(shots_fired), 0)::int, coalesce(sum(victories), 0)::int,
                   min(started_at),
                   mode() WITHIN GROUP (ORDER BY ship_class)
            FROM lives
            WHERE lower(username) = lower($1)
            """, connection);
        totals.Parameters.AddWithValue(username);
        string name;
        int battles, sunk, hits, shots, victories;
        DateTime firstBattle;
        string? favorite;
        await using (var reader = await totals.ExecuteReaderAsync())
        {
            await reader.ReadAsync();
            battles = reader.GetInt32(1);
            if (battles == 0)
            {
                return null;
            }
            name = reader.GetString(0);
            (sunk, hits, shots, victories) = (reader.GetInt32(2), reader.GetInt32(3), reader.GetInt32(4), reader.GetInt32(5));
            firstBattle = reader.GetDateTime(6);
            favorite = reader.IsDBNull(7) ? null : reader.GetString(7);
        }

        await using var recent = new NpgsqlCommand("""
            SELECT coalesce(s.name, l.sea_id), l.ship_class, l.ended_at,
                   extract(epoch FROM l.ended_at - l.started_at)::int,
                   l.shots_fired, l.hits, l.ships_sunk, l.victories
            FROM lives l
            LEFT JOIN seas s ON s.id = l.sea_id
            WHERE lower(l.username) = lower($1)
            ORDER BY l.ended_at DESC
            LIMIT 10
            """, connection);
        recent.Parameters.AddWithValue(username);
        var rows = new List<BattleRow>();
        await using (var reader = await recent.ExecuteReaderAsync())
        {
            while (await reader.ReadAsync())
            {
                rows.Add(new BattleRow(
                    reader.GetString(0), ShipName(reader.IsDBNull(1) ? null : reader.GetString(1)), reader.GetDateTime(2),
                    reader.GetInt32(3), reader.GetInt32(4), reader.GetInt32(5), reader.GetInt32(6), reader.GetInt32(7)));
            }
        }
        return new CaptainProfile(name, battles, sunk, hits, shots, victories, firstBattle, ShipName(favorite), rows);
    }

    private static string? ShipName(string? classId) =>
        classId is null ? null : Balance.Classes.FirstOrDefault(c => c.Id == classId)?.Name ?? classId;

    public async Task SaveLifeAsync(Player player, DateTime endedAt)
    {
        await using var command = db.CreateCommand("""
            INSERT INTO lives (user_id, username, sea_id, started_at, ended_at, shots_fired, hits, ships_sunk, ship_class, victories)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            """);
        command.Parameters.AddWithValue(player.UserId);
        command.Parameters.AddWithValue(player.Username);
        command.Parameters.AddWithValue(player.Team.Sea.Id);
        command.Parameters.AddWithValue(player.JoinedAt);
        command.Parameters.AddWithValue(endedAt);
        command.Parameters.AddWithValue(player.ShotsFired);
        command.Parameters.AddWithValue(player.Hits);
        command.Parameters.AddWithValue(player.ShipsSunk);
        command.Parameters.AddWithValue(player.ShipClass.Id);
        command.Parameters.AddWithValue(player.Victories);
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

public record LeaderboardRow(string Username, int Sunk, int Hits, int Battles);

public record CaptainProfile(string Username, int Battles, int Sunk, int Hits, int Shots, int Victories,
    DateTime FirstBattle, string? FavoriteShip, List<BattleRow> Recent);

public record BattleRow(string Sea, string? Ship, DateTime Ended, int Seconds, int Shots, int Hits, int Sunk, int Victories);
