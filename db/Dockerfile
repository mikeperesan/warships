# Postgres 17 plus the PostGIS extension (Objective 4).
# Installed from the PostgreSQL apt repository the official image already uses,
# so it builds on both Intel/AMD and ARM machines.
FROM postgres:17
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        postgresql-17-postgis-3 \
        postgresql-17-postgis-3-scripts \
    && rm -rf /var/lib/apt/lists/*
