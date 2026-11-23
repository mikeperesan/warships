-- Builds the game's map data from Natural Earth (public domain, https://www.naturalearthdata.com).
-- Output: src/Warships.App/GeoData/seas.geojson and land.geojson. The game only needs those
-- two files; this script just records how they were made.
--
-- To rebuild them (from the repo root, with the two Natural Earth files from
-- github.com/nvkelso/natural-earth-vector/tree/master/geojson in some folder DATA):
--   docker build -t warships-geoprep ./db
--   docker run -d --name geoprep -e POSTGRES_PASSWORD=prep -v DATA:/data:ro \
--     -v ./src/Warships.App/GeoData:/out -v ./tools/geodata:/tools:ro warships-geoprep
--   docker exec geoprep psql -U postgres -f /tools/prepare.sql
--   docker rm -f geoprep

\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS postgis;

-- Named seas, gulfs and straits.
CREATE TEMP TABLE marine AS
SELECT f->'properties'->>'name' AS name,
       ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(f->>'geometry'), 4326)) AS geom
FROM jsonb_array_elements(pg_read_file('/data/ne_10m_geography_marine_polys.geojson')::jsonb->'features') f;

-- Every land mass on Earth.
CREATE TEMP TABLE world_land AS
SELECT ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(f->>'geometry'), 4326)) AS geom
FROM jsonb_array_elements(pg_read_file('/data/ne_10m_land.geojson')::jsonb->'features') f;

-- The seas players can choose. Natural Earth splits some of them into named parts.
CREATE TEMP TABLE sea_list (id TEXT, name TEXT, parts TEXT[]);
INSERT INTO sea_list VALUES
    ('med', 'Mediterranean Sea', ARRAY[
        'Mediterranean Sea', 'Alboran Sea', 'Balearic Sea', 'Golfe du Lion', 'Ligurian Sea',
        'Tyrrhenian Sea', 'Adriatic Sea', 'Ionian Sea', 'Gulf of Gabès', 'Gulf of Sidra',
        'Aegean Sea', 'Sea of Crete']),
    ('caribbean', 'Caribbean Sea', ARRAY['Caribbean Sea', 'Gulf of Honduras']),
    ('north', 'North Sea', ARRAY['North Sea', 'Skagerrak']),
    ('scs', 'South China Sea', ARRAY['South China Sea', 'Gulf of Thailand', 'Gulf of Tonkin']);

CREATE TEMP TABLE sea_area AS
SELECT s.id, s.name, ST_UnaryUnion(ST_Collect(m.geom)) AS geom
FROM sea_list s
JOIN marine m ON m.name = ANY (s.parts)
GROUP BY s.id, s.name;

-- Land within 2 degrees of each sea, clipped to that box and simplified (about 1 km tolerance).
CREATE TEMP TABLE near_land AS
SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(
           ST_SimplifyPreserveTopology(ST_Intersection(w.geom, ST_Expand(ST_Envelope(a.geom), 2)), 0.01)
       ), 3)) AS geom
FROM sea_area a
JOIN world_land w ON w.geom && ST_Expand(ST_Envelope(a.geom), 2);
DELETE FROM near_land WHERE ST_IsEmpty(geom);

-- Where ships can sail: the sea minus land. Keep only the biggest connected piece,
-- so no ship can spawn in a lagoon it can't sail out of.
CREATE TEMP TABLE water AS
SELECT a.id, a.name,
       (SELECT d.geom
        FROM ST_Dump(ST_Difference(
                 ST_SimplifyPreserveTopology(a.geom, 0.01),
                 coalesce((SELECT ST_Union(l.geom) FROM near_land l WHERE l.geom && a.geom),
                          'SRID=4326;POLYGON EMPTY'::geometry))) d
        ORDER BY ST_Area(d.geom) DESC
        LIMIT 1) AS geom
FROM sea_area a;

\pset format unaligned
\pset tuples_only on
\pset pager off

\o /out/seas.geojson
SELECT json_build_object(
    'type', 'FeatureCollection',
    'features', json_agg(json_build_object(
        'type', 'Feature',
        'properties', json_build_object('id', id, 'name', name),
        'geometry', ST_AsGeoJSON(geom, 4)::json) ORDER BY id))
FROM water;

\o /out/land.geojson
SELECT json_build_object(
    'type', 'FeatureCollection',
    'features', json_agg(json_build_object(
        'type', 'Feature',
        'properties', json_build_object(),
        'geometry', ST_AsGeoJSON(geom, 4)::json)))
FROM near_land;

\o
