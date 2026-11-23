# Warships

A real-time multiplayer naval game for CSE312. Each player commands three ships in a real-world sea and battles everyone else in that sea. The coastlines are real, and so is the distance a shell flies.

**Deployed app:** https://YOUR-DOMAIN (TODO: replace once deployed)

## Running locally

Requires Docker with Docker Compose. From the repo root:

```bash
docker compose up --build
```

Then open http://localhost:8080. No other setup is needed.

http://localhost:8080/health reports whether the app can reach the database. http://localhost:8080/api/stats shows the number of players and how fast the game loop and PostGIS queries are running.

## Project layout

| Path | What it is |
| --- | --- |
| `compose.yml` | Local setup: nginx, the auth server, the app, and Postgres with PostGIS |
| `compose.prod.yml` | Deployment overrides: ports 80/443 and the TLS certificate |
| `nginx/` | nginx configs. `app-routes.conf` holds the routes both setups share |
| `db/` | The database image: Postgres 17 plus the PostGIS extension |
| `src/Warships.Auth/` | The auth server (ASP.NET Core Razor Pages): `/register`, `/login`, `/logout` |
| `src/Warships.App/` | The app (ASP.NET Core) |
| `src/Warships.App/Game/` | The game server: seas, ships, shells, and the 20-per-second game loop |
| `src/Warships.App/Geo/GeoStore.cs` | Every PostGIS query the game makes |
| `src/Warships.App/GeoData/` | Map data (seas and coastlines), loaded into PostGIS on startup |
| `src/Warships.App/wwwroot/` | The browser side: `index.html`, `js/game.js` (networking, controls), `js/map-view.js` (drawing) |
| `tools/geodata/prepare.sql` | How the map data was made from Natural Earth |

## How to play (Objective 3)

1. Log in, then pick one of four seas: the Mediterranean, the Caribbean, the North Sea or the South China Sea. The list shows how many people are in each. Your fleet stays in that sea until all three ships sink.
2. Tap one of your ships (yellow) to select it, then tap the water to sail there. Ships sail in straight lines and stop at the coast, so steer around land with a few taps.
3. To shoot, turn on **Fire mode** and tap a target. On a computer you can also right-click, or press F. Your closest reloaded ship fires. Each ship reloads for 4 seconds.
4. Shells take 1.5 seconds to land, and everyone sees the red circle where each one will land. Every ship inside the circle when it lands takes a hit, so aim ahead of moving ships and keep your own moving. Two hits sink a ship. Your shells never hurt your own ships.
5. New fleets can't be hit for 5 seconds, or until they fire. When your last ship sinks you see your stats and can pick a sea again.

Keys: 1, 2 and 3 select a ship. Z switches between the close-up view and the whole sea.

How it works:

- The server runs the game and sends every player in a sea the positions of all ships 20 times a second over a WebSocket (`/ws`). Browsers only send commands ("move this ship there", "fire there"). The server checks each one: the ship must belong to the sender, the gun must be reloaded, and the target is limited to the gun's range.
- The WebSocket only accepts logged-in users. The app checks the JWT in the `auth_token` cookie during the handshake, and also checks the `Origin` header, so other websites can't open a connection with your cookie. Every action uses the username from the JWT, never anything the browser sends.
- Each account can have one game open at a time. Opening a second tab ends the first.
- Speeds and ranges scale with each sea's size, so a game in the small North Sea plays at the same pace as one in the large South China Sea.

## How accounts work

- nginx sends `/register`, `/login` and `/logout` to the auth server. Every other request goes to the app, so the app never sees a password.
- On first start, the auth server creates an RSA key pair. The private key stays on the `jwt-private` volume, which only the auth server mounts. The public key goes on the `jwt-public` volume, which the app mounts read-only. Both volumes survive restarts.
- Logging in sets an `auth_token` cookie holding a JWT signed with RS256 that expires after 24 hours. The cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` when served over HTTPS.
- The app checks each JWT with the public key alone. It doesn't call the auth server or look anything up in the database. It accepts only RS256 tokens, with a valid signature, before their `exp` time.
- Logging out deletes the cookie. All three account forms use XSRF tokens.

## Deployment

The deployed server runs the same containers. nginx serves HTTPS on port 443 and redirects port 80 to HTTPS. Steps for a fresh Ubuntu server (2 GB of RAM is enough; building the .NET image can run out of memory on 1 GB):

1. Point the domain's DNS A record at the server's public IP. Allow ports 22, 80 and 443 in the cloud provider's firewall.
2. Install Docker Engine and the Compose plugin: https://docs.docker.com/engine/install/ubuntu/
3. Install certbot and get a certificate. Nothing may be using port 80 while this runs.
   ```bash
   sudo snap install --classic certbot
   sudo certbot certonly --standalone -d your-domain.example
   ```
4. Clone the repo. Create `.env` from the example, then fill in `DOMAIN` and `POSTGRES_PASSWORD`.
   ```bash
   cp .env.example .env
   ```
5. Start everything:
   ```bash
   docker compose -f compose.yml -f compose.prod.yml up -d --build
   ```
6. Check that https://your-domain.example loads with no certificate warning, and that http://your-domain.example redirects to it.

To deploy new commits, run `git pull`, then the command from step 5 again.

Notes:

- The certificate's private key stays in `/etc/letsencrypt` on the server. Never copy it into the repo.
- The database has no published port, so it can't be reached from the internet. Don't add one.
- Postgres only reads `POSTGRES_PASSWORD` when it first creates its data volume, so set `.env` before the first start.
- Let's Encrypt certificates last about 90 days, which covers the rest of the semester. To renew one, stop nginx (`docker compose -f compose.yml -f compose.prod.yml stop nginx`), run `sudo certbot renew`, then start nginx again.

## Objective 4: Real-world geography with PostGIS spatial queries

**Category:** Databases and Data. The game's map is the real world, and Postgres does the geography with the [PostGIS](https://postgis.net/) extension. This is the handout's example of "spatial queries that find nearby users fast enough to run on every update."

What PostGIS does, all in `src/Warships.App/Geo/GeoStore.cs`:

- **Real coastlines.** On startup the app loads each sea's water and the land around it into PostGIS from `GeoData/`. We made those files from [Natural Earth](https://www.naturalearthdata.com/) (public domain) with PostGIS too (`tools/geodata/prepare.sql`). That script joins the named parts of each sea, clips and simplifies the coastlines, and subtracts land from the sea, keeping only the largest connected body of water.
- **Where a ship can sail** (every move order). The route is a straight line. `ST_Intersection` cuts it with the sea's water polygon, and `ST_LineLocatePoint` finds the first piece, the one that starts at the ship. Its end is where the ship meets land or the edge of the sea, so ships stop at the coast and can't leave their sea.
- **Who a shell hits** (every time one lands). The game loop writes every ship's position to the `ship_positions` table on every tick, 20 times a second, in one batched statement. A shell landing runs `ST_DWithin` on `geography` values to find every ship within the splash radius, measured in real meters on the curved Earth. A GiST spatial index makes this an index lookup instead of checking every ship.
- **Where new fleets start.** `ST_GeneratePoints` picks 25 random spots on the water, and the game keeps the one farthest from every ship already there (`ST_Distance` on `geography`). The fleet is scattered around that spot, keeping only spots on water. To test "on water" quickly, each sea is cut into small pieces with `ST_Subdivide` and indexed, so the check only looks at the one or two pieces nearby.
- **Fair rules on any sea.** Each sea's size (the square root of `ST_Area` of its water, in square meters) scales ship speed, gun range and splash radius.

**Evidence:** `/api/stats` reports live timings for each kind of query. In a test with 40 simulated players fighting in the Mediterranean:

| | Average |
| --- | --- |
| Whole game tick (budget: 50 ms) | 1.7 ms |
| Writing every ship's position (each tick) | 1.7 ms |
| Splash query (each landing shell) | 1.1 ms |
| Route query (each move order) | 4.3 ms |
| Spawn query (each new fleet) | about 200 ms |

The server dropped no messages. Every ship checked was on water, and ships sent straight at land stopped within 500 m of the coast.
