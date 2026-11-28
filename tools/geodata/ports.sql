-- Picks real harbors for each sea from Natural Earth's ports (public domain,
-- https://www.naturalearthdata.com). In the game, ships repair there.
-- Output: src/Warships.App/GeoData/ports.geojson. Like prepare.sql, this only records how
-- that file was made; the game just loads the file.
--
-- To rebuild it, run it the same way as prepare.sql (see the top of that file), after
-- prepare.sql has made seas.geojson, with ne_10m_ports.geojson from
-- github.com/nvkelso/natural-earth-vector/tree/master/geojson in DATA:
--   docker exec geoprep psql -U postgres -f /tools/ports.sql

\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS postgis;

-- Every port in Natural Earth (about 1,100), with its importance: a lower scalerank is a
-- bigger port.
CREATE TEMP TABLE ports_raw AS
SELECT f->'properties'->>'name' AS name,
       (f->'properties'->>'scalerank')::int AS scalerank,
       ST_SetSRID(ST_GeomFromGeoJSON(f->>'geometry'), 4326) AS geom
FROM jsonb_array_elements(pg_read_file('/data/ne_10m_ports.geojson')::jsonb->'features') f
WHERE f->'properties'->>'name' IS NOT NULL;

-- The game's seas, each sea's size (the square root of its water's area in square meters),
-- and its open water: the water shrunk away from every coast by 2.1% of the sea's size (a
-- negative buffer, measured in meters on the Earth). In the game a harbor's circle has a
-- radius of 3% of the sea's size (Balance.DockRadius), so a circle centered on open water is
-- mostly water.
CREATE TEMP TABLE sea AS
SELECT id, water, size_m, ST_Buffer(water::geography, -size_m * 0.021)::geometry AS open_water
FROM (
    SELECT id, water, sqrt(ST_Area(water::geography)) AS size_m
    FROM (
        SELECT f->'properties'->>'id' AS id, ST_SetSRID(ST_GeomFromGeoJSON(f->>'geometry'), 4326) AS water
        FROM jsonb_array_elements(pg_read_file('/out/seas.geojson')::jsonb->'features') f
    ) parsed
) sized;

-- Ports on each sea's shore (within 25 km of its water), each with its dock: the spot on
-- the open water nearest the port. Many real ports are up a river or at the end of a fjord,
-- far too narrow for the game's ships, so ships repair at the dock instead.
CREATE TEMP TABLE candidate AS
SELECT row_number() OVER () AS id, s.id AS sea_id, s.size_m, p.name, p.scalerank,
       p.geom AS town, ST_ClosestPoint(s.open_water, p.geom) AS dock
FROM ports_raw p
JOIN sea s
  ON p.geom && ST_Expand(s.water, 0.5)
 AND ST_DWithin(p.geom::geography, s.water::geography, 25000);

-- Pick 8 per sea, one at a time: each time, a port of the biggest size class left, and of
-- those the one whose dock is farthest from the docks already picked, so harbors spread
-- around the coast. (Natural Earth gives many ports the same size class.) No two docks
-- within a tenth of the sea's size, so harbor circles never touch.
CREATE TEMP TABLE chosen AS
WITH RECURSIVE pick (sea_id, ids, n) AS (
    (SELECT DISTINCT ON (sea_id) sea_id, ARRAY[id], 1
     FROM candidate
     ORDER BY sea_id, scalerank, name)
  UNION ALL
    SELECT pick.sea_id, pick.ids || next.id, pick.n + 1
    FROM pick
    CROSS JOIN LATERAL (
        SELECT c.id
        FROM candidate c
        CROSS JOIN LATERAL (
            SELECT min(ST_Distance(c.dock::geography, o.dock::geography)) AS meters
            FROM candidate o WHERE o.id = ANY (pick.ids)) nearest
        WHERE c.sea_id = pick.sea_id
          AND c.id <> ALL (pick.ids)
          AND nearest.meters > c.size_m * 0.1
        ORDER BY c.scalerank, nearest.meters DESC
        LIMIT 1) next
    WHERE pick.n < 8
)
SELECT c.sea_id, c.name, c.town, c.dock
FROM (SELECT DISTINCT ON (sea_id) sea_id, ids FROM pick ORDER BY sea_id, n DESC) final
JOIN candidate c ON c.id = ANY (final.ids);

\pset format unaligned
\pset tuples_only on
\pset pager off

-- One point per harbor: its dock. "town" is where the real port is, [longitude, latitude].
\o /out/ports.geojson
SELECT json_build_object(
    'type', 'FeatureCollection',
    'features', json_agg(json_build_object(
        'type', 'Feature',
        'properties', json_build_object('sea', sea_id, 'name', name,
            'town', json_build_array(round(ST_X(town)::numeric, 5), round(ST_Y(town)::numeric, 5))),
        'geometry', ST_AsGeoJSON(dock, 5)::json) ORDER BY sea_id, name))
FROM chosen;
\o
