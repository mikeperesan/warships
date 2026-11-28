# Warships

A real-time multiplayer naval game for CSE312. Teams of three captains, one per ship, sail into a real-world sea and fight every other team there. You follow your ship in 3D from just above and behind it, and track everyone on radar. The coastlines are real, and so is the distance a missile flies.

**Deployed app:** https://312warships.me

## Running locally

Requires Docker with Docker Compose. From the repo root:

```bash
docker compose up --build
```

Then open http://localhost:8080. No other setup is needed.

http://localhost:8080/health reports whether the app can reach the database. http://localhost:8080/api/stats shows the number of players and how fast the game loop and PostGIS queries are running.

### Practicing against bots

To play without other people, start the app with the optional practice bots:

```bash
docker compose --profile bots up --build
```

- **Enemies:** two all-bot teams sail the North Sea. They hunt the nearest enemy, circle to dodge, and aim ahead of moving ships, with some deliberate inaccuracy. With no enemy close, a damaged bot heads for a harbor or a repair kit, and bots grab crates nearby. When a bot team sinks, it forms again.
- **Teammates:** pick the North Sea and start or join a team. Two bots take the empty ships, so you set sail right away.
- **Settings:** choose the sea and the number of enemy teams with `BOT_SEA` (`med`, `caribbean`, `north` or `scs`) and `BOT_TEAMS`, for example `BOT_SEA=med BOT_TEAMS=3 docker compose --profile bots up --build`.
- **Accounts:** bots register like players, with fresh accounts each run, named like `nelson_bot417`.
- **Stopping:** `docker compose --profile bots down`.

Plain `docker compose up` doesn't start the bots.

## Project layout

| Path | What it is |
| --- | --- |
| `compose.yml` | Local setup: nginx, the auth server, the app, and Postgres with PostGIS |
| `compose.prod.yml` | Deployment overrides: ports 80/443 and the TLS certificate |
| `nginx/` | nginx configs. `app-routes.conf` holds the routes both setups share |
| `db/` | The database image: Postgres 17 plus the PostGIS extension |
| `src/Warships.Auth/` | The auth server (ASP.NET Core Razor Pages): `/register`, `/login`, `/logout` |
| `src/Warships.Chat/` | The chat server (ASP.NET Core): a room for each sea and each team, at `/chat/ws` |
| `src/Warships.App/` | The app (ASP.NET Core) |
| `src/Warships.App/Game/` | The game server: seas, teams, ships, missiles, and the 20-per-second game loop. Tuning is in `Balance.cs` |
| `src/Warships.App/Geo/GeoStore.cs` | Every PostGIS query the game makes |
| `src/Warships.App/GeoData/` | Map data (seas, coastlines and harbors), loaded into PostGIS on startup |
| `src/Warships.App/wwwroot/js/` | The browser side: `game.js` (networking, controls), `lobby.js` (seas and teams), `globe.js` (the spinning Earth on the home page), `bridge-view.js` (3D battle view), `radar.js`, `chat.js`, `leaderboard.js`, `audio.js` (sound effects), `profile.js` and `ranks.js` (profile pages) |
| `src/Warships.App/wwwroot/screen.html`, `stats.html` | The big screen for a projector and the live stats page (`js/screen.js`, `js/stats.js`, `js/live-stats.js`) |
| `src/Warships.App/wwwroot/data/world-land.json` | World coastlines for the globe ([Natural Earth](https://www.naturalearthdata.com/) 1:110m land, public domain) |
| `src/Warships.App/wwwroot/lib/three/` | [three.js](https://threejs.org/) 0.187 (MIT license), the 3D library, served from our own server |
| `tools/geodata/prepare.sql`, `ports.sql` | How the map data and the harbors were made from Natural Earth |
| `tools/bots/` | Optional practice bots that play over the same WebSocket as a browser |

## How to play (Objective 3)

1. Log in and pick one of four seas: the Mediterranean, the Caribbean, the North Sea or the South China Sea. The globe turns to show each sea as you point at it, and you can also click a sea on the globe.
2. Join a team in port, or start one. A team has three ships with one captain each, and you pick which:
   - **Battleship:** slow, takes 3 hits.
   - **Destroyer:** medium speed, takes 2 hits.
   - **Patrol boat:** fast, takes 1 hit.
3. The team sets sail as soon as all three ships have captains, or 60 seconds after its first captain joined. Ships start at random spots, away from other teams.
4. The camera follows your ship from just above and behind it.
   - **Steer:** hold **Port** or **Starboard**, or A/D or the arrow keys.
   - **Speed:** **Stop**, **Half** or **Full**, or W/S.
   - **Look around:** drag the view to swing the camera around your ship, or tap the sea or the radar to look that way. C looks ahead again.
   - Land and the edge of the sea stop your ship. Turn away if you run aground.
   - **On a phone held sideways,** steering and the radar are on the left, the guns and your team on the right, and the 3D view in the middle, so each thumb has its own controls.
5. **Aim and fire:** your guns point where you're looking, marked by the crosshair.
   - **Set the distance:** hold Space or F, or the **Fire** button. The longer you hold, the farther the missile flies, up to full range after 2 seconds. A yellow circle shows where it will land.
   - **Fire:** let go.
   - **Landing:** missiles take 1.5 seconds to land, and every ship within the red circle where one lands takes a hit. Everyone sees that circle, so keep moving, and aim ahead of moving ships.
   - Each ship reloads for 4 seconds. Teammates can't hurt each other.
6. **Radar:** it shows every ship in the sea, your team in green and other teams in their colors, plus missiles and where they'll land, harbors (anchors) and supply crates (diamonds). A yellow line shows where your guns point. Change its range with − and +, up to the whole sea.
7. **After sinking:** if your ship sinks, the camera follows a teammate's ship until your whole team is sunk. Then you see your results and go back to port.
8. **Ruling the sea:** when the last rival team in your sea goes down, every captain there (and the big screen) sees "*Your team* rules the *sea*!", and it counts on your profile. The battle goes on for whoever sails in next.
9. **Sound:** firing, splashes, hits, sinkings and a horn when you set sail, quieter the farther away they are. They're made in the browser with the Web Audio API, so there are no sound files. Turn sound off with the **Sound** button or M.
10. **Abilities:** each ship has one, on the **E** key or the ability button under Fire, with its own cooldown.
    - **Battleship, heavy shell (20 s):** arm it, and your next shot flies up to 1.6 times as far, splashes 1.4 times as wide and does 2 damage.
    - **Destroyer, torpedo (15 s):** runs straight the way your guns point, at 3 times a destroyer's top speed, and hits the first enemy in its path for 2 damage. Land stops it.
    - **Patrol boat, smoke screen (25 s):** for 8 seconds shells and torpedoes can't hit you. Firing ends it early.
11. **Harbors:** each sea has 8 real ports, like Bergen, Dover, Barcelona and Singapore. Each shows as an anchor on the radar and a lighthouse in 3D. Stop inside a harbor's circle and your ship mends one hit every 4 seconds, up to full health. Getting hit starts the clock again, and a stopped ship is an easy target. Many real ports are up a river or at the end of a fjord, too narrow for the game's ships, so each harbor's dock is on open water near the town. The big screen draws a dotted line from each dock to its real port.
12. **Supply crates:** crates float at random spots, and the first ship to sail over one gets it:
    - **Repair kit** (green): one hit mended. Only damaged ships pick these up.
    - **Ammunition** (yellow): your guns reload at once, then twice as fast for 20 seconds.
    - **Coal** (orange): half again as fast for 15 seconds.

    A sea with ships in it gets a new crate every 6 seconds, up to 2 plus one for every 3 ships, always a mix of kinds. A crate nobody takes sinks after 2 minutes. Everyone sees who took one, and your results count the crates you took and the hits you repaired.

How it works:

- **Server and messages:** the server runs the game and sends everyone at sea in a sea the state of every ship 20 times a second over a WebSocket (`/ws`). Browsers only send commands: rudder, throttle, fire at a spot, and join or leave a team. Commands never name a ship. They always go to the sender's own ship. The server checks the reload and limits shots to gun range.
- **Who can connect:** the WebSocket only accepts logged-in users. The app checks the JWT in the `auth_token` cookie during the handshake, and also checks the `Origin` header, so other websites can't open a connection with your cookie. Every action uses the user id and username from the JWT.
- **One game per account:** opening a second tab ends the first.
- **Fair pace in any sea:** speeds and ranges scale with each sea's size, so the small North Sea plays at the same pace as the large South China Sea.
- **3D scale:** the view is drawn with three.js, in kilometers. Ships are drawn much bigger than real ships so you can spot them tens of kilometers away, and name tags keep the same size at any distance.

## Chat

- **Rooms:** each sea has a room for everyone sailing in it or looking at its teams in port, and each team has a room of its own. Switch between them with the **Team** and **Sea** tabs.
- **In battle:** press Enter to type, Enter again to send, and Escape to go back to steering. Keys typed into the chat never steer the ship. On a phone, tap **Chat** to open it, and use the quick messages (Follow me, Help!, Nice shot, Good game).
- **Its own server:** the chat runs in its own container (`src/Warships.Chat`). nginx sends `/chat/` to it, so the page opens a second WebSocket, `/chat/ws`, next to the game's `/ws`.
- **Who can connect:** like the game, the chat server checks the JWT in the `auth_token` cookie with the auth server's public key, and checks the `Origin` header. Every message is sent under the username in the JWT, never a name from the browser.
- **Who is in which room:** players never choose a room. Once a second, the chat server asks the app who is on which team and looking at which sea (`/internal/rooms`). The app only answers that on its second port, 8081, which nginx never sends anything to, so browsers can't reach it. A team's room closes when the team is gone.
- **Limits:** messages are up to 200 characters, and each player can send 5 in a row, then one every 2 seconds. Line breaks become spaces, and characters that reverse the direction of text are removed. Each room keeps its last 30 messages in memory for players who arrive later; chat isn't saved in the database. The page shows messages with `textContent`, never as HTML.

## Limited radar (optional)

With `LIMITED_RADAR=true` in the server's `.env`, each team only sees enemy ships within its own ships' radar range: the battleship sees least far, the patrol boat farthest (the team's scout), and teammates share what they see. Enemies out of range are never sent to the browser, so they can't be found with developer tools either; a missile from a ship you can't see shows only where it will land. A patrol boat in smoke also drops off enemy radar. The radar shows your team's coverage as dashed circles.

It's off by default, because the project requires that everyone in the shared space can see all other users and what they're doing. Turn it on for practice games.

## Leaderboard, profiles and ranks

- **Leaderboard:** the home page shows the best captains of the last 24 hours and of all time, by ships sunk and then hits. It comes from the `lives` table, which gets one row per player per battle (`/api/leaderboard`). Practice bots (named like `nelson_bot417`) are left out.
- **Profiles:** click a name on the leaderboard, or your own name at the top of the home page, for that captain's record (`/profile.html`, from `/api/profile/{name}`): battles, ships sunk, hits, missiles fired, seas ruled, favorite ship, and the last 10 battles.
- **Ranks:** Ensign, Lieutenant, Lieutenant Commander, Commander, Captain, Commodore, Rear Admiral, Admiral. They go up with merit: every ship you sink, plus 3 each time your team rules a sea.
- **Team names:** the captain who starts a team can name it while it's in port. Names are 2 to 20 letters, digits, spaces, `'`, `.` or `-`, and no two teams in a sea can share one. The server checks this, and every page shows names as text, never as HTML.

## Big screen and live stats

- **Big screen** (`/screen.html`, for a projector): the whole sea, live, with every ship, missile, splash and sinking, the harbors and supply crates (and who picked them up), the teams at sea and the best captains, a QR code with the site's address to scan and join, and the PostGIS timings along the bottom. It shows the event sea (or else the busiest sea), with buttons for the others.
  - Log in on the projector's computer with an account just for the screen. Each account plays one game at a time, so playing on that account somewhere else stops the screen.
  - It watches through the game's WebSocket with a `spectate` command. A screen has no ship, so it can't steer or fire, and it isn't in any chat room.
  - The QR code comes from `/api/join-qr.svg`, which the app makes with [QRCoder](https://github.com/codebude/QRCoder) (MIT license).
- **Live stats** (`/stats.html`): Objective 4 evidence while the game runs. Every second it reads `/api/stats` and shows how many times each PostGIS query ran in the last second and how long it took, next to the averages since the app started, with the last 2 minutes as small charts.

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

### Event mode (presentation day)

For a room full of first-time players, two optional settings in the server's `.env` put everyone into one battle:

- `EVENT_SEA`: the sea every **Quick Play** goes to: `med`, `caribbean`, `north` or `scs`. Without it, Quick Play picks the busiest sea.
- `EVENT_COUNTDOWN`: how many seconds a team waits in port for more captains before it sets sail (normally 60).

For example, `EVENT_SEA=med` and `EVENT_COUNTDOWN=20`, then run the command from step 5 again. Put `/screen.html` on the projector (see "Big screen and live stats" below). Remove both lines (and run it again) to go back to normal play. Quick Play puts each player on the fullest team still in port that has a free ship, or starts a new team, so teams fill up and set sail quickly.

Notes:

- The certificate's private key stays in `/etc/letsencrypt` on the server. Never copy it into the repo.
- The database has no published port, so it can't be reached from the internet. Don't add one.
- Postgres only reads `POSTGRES_PASSWORD` when it first creates its data volume, so set `.env` before the first start.
- Let's Encrypt certificates last about 90 days, which covers the rest of the semester. To renew one, stop nginx (`docker compose -f compose.yml -f compose.prod.yml stop nginx`), run `sudo certbot renew`, then start nginx again.

## Objective 4: Real-world geography with PostGIS spatial queries

**Category:** Databases and Data. The game's map is the real world, and Postgres does the geography with the [PostGIS](https://postgis.net/) extension. This is the handout's example of "spatial queries that find nearby users fast enough to run on every update."

What PostGIS does, all in `src/Warships.App/Geo/GeoStore.cs`:

- **Real coastlines.** On startup the app loads each sea's water and the land around it into PostGIS from `GeoData/`. We made those files from [Natural Earth](https://www.naturalearthdata.com/) (public domain) with PostGIS too (`tools/geodata/prepare.sql`). That script joins the named parts of each sea, clips and simplifies the coastlines, and subtracts land from the sea, keeping only the largest connected body of water. The globe on the home page gets each sea's outline from PostGIS too (`/api/seas/outlines`, simplified with `ST_SimplifyPreserveTopology`, with each sea's area from `ST_Area`).
- **Keeping ships on the water** (every tick, 20 times a second). Before moving any ship, the game loop asks PostGIS, in one query for all moving ships, whether each ship's next position is still on its sea's water. A ship whose next step would hit land or cross the sea's edge stays put and is marked aground. Each sea's water is cut into small pieces (at most 128 points each) with `ST_Subdivide` and indexed with GiST, so `ST_Covers` only tests the one or two pieces under each ship instead of a polygon with thousands of points.
- **Who a missile hits** (every time one lands). The game loop also writes every ship's position to the `ship_positions` table on every tick, in one batched statement. A landing missile runs `ST_DWithin` on `geography` values to find every ship within the splash radius, measured in real meters on the curved Earth. A GiST spatial index makes this an index lookup instead of checking every ship.
- **Where a team starts.** `ST_GeneratePoints` picks 40 random spots on the water. The game keeps the 12 farthest from every ship already in the sea (`ST_Distance` on `geography`) and gives the team's ships random spots among those. The app's database connections turn off Postgres's JIT compiler (`Options=-c jit=off` in `compose.yml`): it judged this query expensive and spent about 200 ms compiling it to machine code on every launch, far longer than the query itself takes to run.
- **Radar** (every tick, with limited radar on). One query on `ship_positions` finds, for every team, the enemy ships within the radar range of any of its ships: a self-join with `ST_DWithin` on `geography`, so ranges are real meters on the curved Earth. The GiST index on `pos` turns each ship's "who is near me?" into an index lookup. Each team's state message then holds only what it can see.
- **Torpedoes** (every tick while one is running). Torpedoes go into the same per-tick water check as ships (so land stops them), and one more query finds the enemy ships within hit range of each torpedo (`ST_DWithin` on `geography`, nearest first with `ST_Distance`).
- **Real harbors.** `GeoData/ports.geojson` holds 8 real ports for each sea from Natural Earth's ports. `tools/geodata/ports.sql` picked them with PostGIS too. It keeps ports within 25 km of a sea's water (`ST_DWithin` on `geography`) and finds each one's dock on open water: it shrinks the water away from every coast with a negative `ST_Buffer` in meters, then takes the `ST_ClosestPoint` to the town. It then spreads the picks around the coast. In the game, one query 4 times a second joins `ship_positions` with the `ports` table to find every ship inside a harbor's circle (`ST_DWithin` on `geography`, with a GiST index on the docks). Ships stopped there repair.
- **Supply crates.** A new crate's spot comes from `ST_GeneratePoints` on the sea's water, skipping spots within 8% of the sea's size of any ship. That query runs off the game loop. Who reached a crate is one query for every crate in every sea, 4 times a second: `ST_DWithin` against `ship_positions`, nearest ship first.
- **Fair rules on any sea.** Each sea's size (the square root of `ST_Area` of its water, in square meters) scales ship speed, gun range and splash radius.

**Evidence:** `/api/stats` reports live timings for each kind of query, and `/stats.html` shows them as they change. We load-tested the deployed server (a DigitalOcean droplet with 2 GB of RAM) with practice bots fighting in the Mediterranean, adding captains in steps:

| | 30 captains | 60 captains | 100 captains |
| --- | --- | --- | --- |
| Ships at sea at once | 17 | 36 | 57 |
| Whole game tick (budget: 50 ms) | 6.4 ms | 9.1 ms | 11.7 ms |
| Slowest 5% of ticks | 9.5 ms | 20 ms | 17 ms |
| Water check for every moving ship (each tick) | 4.0 ms | 5.9 ms | 7.2 ms |
| Writing every ship's position (each tick) | 1.9 ms | 2.6 ms | 3.1 ms |
| Splash query (each landing missile) | 0.9 ms | 0.9 ms | 0.9 ms |
| Spawn query (each team launch) | 33 ms | 45 ms | 69 ms |

Each number is the median of the 2-second averages the server reported during that step (the slowest-5% row is their 95th percentile). No 2-second stretch went over the 50 ms budget, and the server dropped no messages. Before we turned off Postgres's JIT compiler, the same test at 100 captains had ticks of up to 93 ms and spawn queries of over a second.

Ships sailed at land ran aground on the water, and every ship checked in `ship_positions` was on water.
