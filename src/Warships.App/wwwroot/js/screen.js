import { Projection, forEachPolygon, lerpHeading, teamColor, drawAnchor, drawCrate, CRATES, PORT_COLOR } from "./geo.js";
import { watchStats, withMs } from "./live-stats.js";

// The big screen for a projector: one whole sea with every ship, missile and splash, its
// harbors and supply crates, a QR code to join, the teams and best captains, and the live
// PostGIS timings.
// It watches through the game's own WebSocket with the "spectate" command, so it needs
// a logged-in account (one only for the screen: one game per account).

const TICK_MS = 50;
const SHIP_SIZE = [11, 9, 7];   // battleship, destroyer, patrol boat, in pixels
const $ = id => document.getElementById(id);
const ui = {
    map: $("sea-map"),
    seaName: $("screen-sea"),
    status: $("screen-status"),
    feed: $("screen-feed"),
    seas: $("screen-seas"),
    teams: $("screen-teams"),
    port: $("screen-port"),
    captains: $("screen-captains"),
    stats: $("screen-stats"),
    joinUrl: $("join-url"),
    login: $("screen-login"),
    victory: $("screen-victory"),
    victoryTitle: $("screen-victory-title"),
    victoryDetail: $("screen-victory-detail"),
};

let socket = null;
let wantedSea = new URLSearchParams(location.search).get("sea");
let view = null;   // the sea on screen: map, ships, missiles... or null until it arrives
const mapCache = new Map();

start();

async function start() {
    ui.joinUrl.textContent = location.host;
    watchStats(showStats);
    const me = await fetch("/api/me").then(response => response.json());
    if (!me.username) {
        ui.login.hidden = false;
        return;
    }
    connect();
    requestAnimationFrame(draw);
}

// ---- The connection ----

function connect() {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${scheme}://${location.host}/ws`);
    socket.addEventListener("open", () => send({ type: "spectate", sea: wantedSea }));
    socket.addEventListener("message", event => handle(JSON.parse(event.data)));
    socket.addEventListener("close", () => {
        if (socket.replaced) {
            return;
        }
        // The app restarted or the network dropped. A projector should come back on its own.
        ui.status.textContent = "Reconnecting…";
        setTimeout(connect, 3000);
    });
}

function send(message) {
    if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
    }
}

function handle(message) {
    switch (message.type) {
        case "spectating":
            showSea(message);
            break;
        case "state":
            if (view) {
                applyState(message);
            }
            break;
        case "scoreboard":
            showScoreboard(message);
            break;
        case "seas":
            showSeaButtons(message.seas);
            break;
        case "replaced":
            socket.replaced = true;
            ui.status.textContent = "This account was opened somewhere else, so the screen stopped. Use an account just for the screen, then reload.";
            break;
    }
}

async function showSea(message) {
    wantedSea = message.sea.id;
    history.replaceState(null, "", `?sea=${encodeURIComponent(wantedSea)}`);
    ui.seaName.textContent = message.sea.name;
    ui.status.textContent = "";
    ui.feed.replaceChildren();
    const current = {
        sea: message.sea,
        splashKm: message.rules.splashRadiusMeters / 1000,
        dockKm: message.rules.dockRadiusMeters / 1000,
        ports: message.ports,   // [{ id, name, at: [lon, lat], town: [lon, lat] }]
        crates: [],
        teams: message.teams,
        players: message.players,
        classes: message.classes,
        ships: new Map(),
        missiles: [],
        splashes: [],
        wrecks: [],
        torpedoes: [],
        map: null,
    };
    view = current;
    if (!mapCache.has(message.sea.id)) {
        const map = await fetch(`/api/seas/${encodeURIComponent(message.sea.id)}/map`).then(response => response.json());
        const projection = new Projection(map.bbox);
        mapCache.set(message.sea.id, { projection, land: toPath(map.land, projection), water: toPath(map.water, projection) });
    }
    if (view === current) {
        view.map = mapCache.get(message.sea.id);
    }
}

// The same state players at sea get, 20 times a second.
function applyState(message) {
    const now = performance.now();
    // Sinkings first, while the sunk ship and its team are still known, to mark where it
    // went down and color the names.
    for (const sinking of message.sunk ?? []) {
        const ship = view.ships.get(sinking.ship);
        if (ship) {
            view.wrecks.push({ lon: ship.lon, lat: ship.lat, time: now });
        }
        addFeed(sinking);
    }
    if (message.players) {
        view.players = message.players;
    }
    if (message.teams) {
        view.teams = message.teams;
    }

    // [id, captain, team, class, lon, lat, heading, throttle, health, protected, aground, smoke, port]
    // The big screen sees every ship, including ones hidden from enemy radar.
    const present = new Set();
    for (const [id, captain, team, classIndex, lon, lat, heading, throttle, health, protectedFlag, , smoke, port] of message.ships) {
        present.add(id);
        const previous = view.ships.get(id);
        const from = previous ? interpolate(previous, now) : { lon, lat, heading };
        view.ships.set(id, {
            captain, team, classIndex, lon, lat, heading, health,
            protected: protectedFlag === 1,
            smoke: smoke === 1,
            // Stopped in a harbor with damage to mend.
            repairing: port > 0 && throttle === 0 && health < (view.classes?.[classIndex]?.health ?? 0),
            fromLon: from.lon, fromLat: from.lat, fromHeading: from.heading,
            updatedAt: now,
        });
    }
    for (const id of [...view.ships.keys()]) {
        if (!present.has(id)) {
            view.ships.delete(id);
        }
    }

    // Torpedoes: [id, lon, lat, heading, team]. Crates: [id, lon, lat, kind].
    view.torpedoes = message.torpedoes ?? [];
    view.crates = message.crates ?? [];
    for (const pickup of message.pickups ?? []) {
        addPickupFeed(pickup);
    }

    for (const shot of message.shots ?? []) {
        view.missiles.push({ id: shot.id, team: shot.team, from: shot.from, to: shot.to, firedAt: now, landsAt: now + shot.flightMs });
    }
    for (const splash of message.splashes ?? []) {
        view.missiles = view.missiles.filter(missile => missile.id !== splash.missile);
        view.splashes.push({ at: splash.at, hit: splash.hits.length > 0, time: now });
    }
    if (message.victory) {
        showVictory(message.victory);
    }
}

// The last rival team went down: announce the team that rules the sea, for 8 seconds.
let victoryTimer = null;

function showVictory(victory) {
    ui.victoryTitle.textContent = `${victory.name} rules the ${victory.sea}!`;
    ui.victoryDetail.textContent = `${victory.defeated} was the last team to fall.`;
    ui.victory.hidden = false;
    ui.victory.style.setProperty("--team", teamColor(victory.color));
    clearTimeout(victoryTimer);
    victoryTimer = setTimeout(() => (ui.victory.hidden = true), 8000);
}

function interpolate(ship, now) {
    const t = Math.min(1, (now - ship.updatedAt) / TICK_MS);
    return {
        lon: ship.fromLon + (ship.lon - ship.fromLon) * t,
        lat: ship.fromLat + (ship.lat - ship.fromLat) * t,
        heading: lerpHeading(ship.fromHeading, ship.heading, t),
    };
}

// ---- The map (every animation frame) ----

function draw() {
    requestAnimationFrame(draw);
    const canvas = ui.map;
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
    }
    const c = canvas.getContext("2d");
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    c.clearRect(0, 0, width, height);
    if (!view?.map) {
        return;
    }

    // Fit the whole sea, with room around it for the title and the feed.
    const { projection, land, water } = view.map;
    const scale = Math.min((width - 48) / (2 * projection.halfWidthKm), (height - 48) / (2 * projection.halfHeightKm));
    const cx = width / 2;
    const cy = height / 2;
    const toScreen = (lon, lat) => {
        const p = projection.toKm(lon, lat);
        return { x: cx + p.x * scale, y: cy - p.y * scale };
    };

    c.save();
    c.translate(cx, cy);
    c.scale(scale, -scale);
    c.fillStyle = "#0d3a57";
    c.fill(water, "evenodd");
    c.fillStyle = "#2c4a36";
    c.fill(land, "evenodd");
    c.lineWidth = 1.2 / scale;
    c.strokeStyle = "#6f9f7b";
    c.stroke(land);
    c.restore();

    const now = performance.now();
    const splashPx = Math.max(4, view.splashKm * scale);

    // Harbors: a dotted line from the real port to its dock, the circle to stop in for
    // repairs, an anchor and the name.
    c.font = "600 12px system-ui, sans-serif";
    c.textAlign = "center";
    for (const port of view.ports ?? []) {
        const dock = toScreen(...port.at);
        const town = toScreen(...port.town);
        c.strokeStyle = "rgba(127, 216, 255, 0.5)";
        c.lineWidth = 1;
        c.setLineDash([2, 4]);
        c.beginPath();
        c.moveTo(town.x, town.y);
        c.lineTo(dock.x, dock.y);
        c.stroke();
        c.beginPath();
        c.arc(dock.x, dock.y, Math.max(8, view.dockKm * scale), 0, 2 * Math.PI);
        c.stroke();
        c.setLineDash([]);
        c.fillStyle = PORT_COLOR;
        c.fillRect(town.x - 2, town.y - 2, 4, 4);
        c.strokeStyle = PORT_COLOR;
        c.lineWidth = 1.6;
        drawAnchor(c, dock.x, dock.y, 14);
        c.shadowColor = "#000";
        c.shadowBlur = 4;
        c.fillText(port.name, dock.x, dock.y + 20);
        c.shadowBlur = 0;
    }

    // Supply crates, gently pulsing.
    for (const [id, lon, lat, kind] of view.crates) {
        const p = toScreen(lon, lat);
        drawCrate(c, p.x, p.y, 6 + Math.sin(now / 300 + id), kind);
    }

    // Missiles in the air: a line from the ship, and the red circle where they'll land.
    for (const missile of view.missiles) {
        const from = toScreen(...missile.from);
        const to = toScreen(...missile.to);
        const t = Math.min(1, (now - missile.firedAt) / (missile.landsAt - missile.firedAt));
        c.beginPath();
        c.arc(to.x, to.y, splashPx, 0, 2 * Math.PI);
        c.fillStyle = "rgba(255, 80, 80, 0.18)";
        c.fill();
        c.strokeStyle = "rgba(255, 120, 120, 0.85)";
        c.lineWidth = 1.5;
        c.stroke();
        c.beginPath();
        c.moveTo(from.x, from.y);
        c.lineTo(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
        c.strokeStyle = "rgba(255, 255, 255, 0.7)";
        c.stroke();
    }

    // Splashes and sinkings: rings that grow and fade.
    view.splashes = view.splashes.filter(splash => now - splash.time < 1200);
    for (const splash of view.splashes) {
        const t = (now - splash.time) / 1200;
        const p = toScreen(...splash.at);
        ring(c, p, splashPx * (1 + t), splash.hit ? `rgba(255, 170, 60, ${1 - t})` : `rgba(255, 255, 255, ${0.7 * (1 - t)})`, 2.5);
    }
    view.wrecks = view.wrecks.filter(wreck => now - wreck.time < 2500);
    for (const wreck of view.wrecks) {
        const t = (now - wreck.time) / 2500;
        ring(c, toScreen(wreck.lon, wreck.lat), 10 + 40 * t, `rgba(255, 120, 40, ${1 - t})`, 4);
    }

    // Torpedoes: a white streak pointing the way they run.
    c.strokeStyle = "#ffffff";
    c.lineWidth = 2.5;
    for (const [, lon, lat, heading] of view.torpedoes) {
        const p = toScreen(lon, lat);
        const angle = (heading * Math.PI) / 180;
        c.beginPath();
        c.moveTo(p.x - Math.sin(angle) * 10, p.y + Math.cos(angle) * 10);
        c.lineTo(p.x + Math.sin(angle) * 4, p.y - Math.cos(angle) * 4);
        c.stroke();
    }

    // Ships: a triangle in the team's color pointing where the ship is heading, with
    // the captain's name above it (left out when the sea is crowded).
    const labels = view.ships.size <= 45;
    c.font = "600 13px system-ui, sans-serif";
    c.textAlign = "center";
    for (const ship of view.ships.values()) {
        const at = interpolate(ship, now);
        const p = toScreen(at.lon, at.lat);
        const size = SHIP_SIZE[ship.classIndex] ?? 8;
        const color = teamColor(view.teams[ship.team]?.color ?? 0);
        if (ship.protected) {
            ring(c, p, size + 6, "rgba(127, 243, 255, 0.6)", 1.5);
        }
        if (ship.repairing) {
            // A ring in the harbor color that pulses while the hull is mended.
            ring(c, p, size + 5 + 3 * Math.sin(now / 200), PORT_COLOR, 2);
        }
        if (ship.smoke) {
            // A smoke screen: hidden from enemy radar, but the room can see it.
            c.beginPath();
            c.arc(p.x, p.y, size * 2.6, 0, 2 * Math.PI);
            c.fillStyle = "rgba(170, 176, 184, 0.45)";
            c.fill();
        }
        c.save();
        c.translate(p.x, p.y);
        c.rotate((at.heading * Math.PI) / 180);
        c.beginPath();
        c.moveTo(0, -size);
        c.lineTo(size * 0.65, size);
        c.lineTo(-size * 0.65, size);
        c.closePath();
        c.fillStyle = color;
        c.fill();
        c.lineWidth = 2;
        c.strokeStyle = "#06141f";
        c.stroke();
        c.restore();
        if (labels) {
            c.fillStyle = "#e8f1f7";
            c.shadowColor = "#000";
            c.shadowBlur = 4;
            c.fillText(view.players[ship.captain] ?? "", p.x, p.y - size - 6);
            c.shadowBlur = 0;
        }
    }

    if (view.ships.size === 0) {
        c.fillStyle = "#9fbcd0";
        c.font = "600 22px system-ui, sans-serif";
        c.fillText("No ships at sea yet. Scan the code to set sail!", cx, height - 40);
    }
}

function ring(c, p, radius, color, width) {
    c.beginPath();
    c.arc(p.x, p.y, radius, 0, 2 * Math.PI);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
}

function toPath(geometry, projection) {
    const path = new Path2D();
    forEachPolygon(geometry, polygon => {
        for (const ring of polygon) {
            ring.forEach(([lon, lat], i) => {
                const p = projection.toKm(lon, lat);
                if (i === 0) {
                    path.moveTo(p.x, p.y);
                } else {
                    path.lineTo(p.x, p.y);
                }
            });
            path.closePath();
        }
    });
    return path;
}

// ---- The side panel and feed ----

function addFeed(sinking) {
    const line = element("li", "");
    line.append(
        labelled(sinking.byName, view.teams[sinking.byTeam]?.color),
        " sank ",
        labelled(sinking.captainName, view.teams[sinking.team]?.color),
        `'s ${sinking.shipClass}`);
    ui.feed.prepend(line);
    while (ui.feed.children.length > 6) {
        ui.feed.lastElementChild.remove();
    }
}

// "Name picked up a repair kit", with the crate's color as the dot.
function addPickupFeed(pickup) {
    const crate = CRATES[pickup.kind];
    const line = element("li", "");
    const dot = element("span", "", "dot");
    dot.style.background = crate?.color ?? "#ffffff";
    line.append(labelled(pickup.captainName, view.teams[pickup.team]?.color), " picked up ", dot, ` ${crate?.name.toLowerCase() ?? "a crate"}`);
    ui.feed.prepend(line);
    while (ui.feed.children.length > 6) {
        ui.feed.lastElementChild.remove();
    }
}

// A name with a dot in its team's color. The name itself stays in the text color, so
// it's readable whatever the team's color.
function labelled(text, color) {
    const span = element("span", "", "who");
    const dot = element("span", "", "dot");
    if (color !== undefined) {
        dot.style.background = teamColor(color);
    }
    span.append(dot, element("span", text));
    return span;
}

function showScoreboard(message) {
    ui.teams.replaceChildren(...message.teams.map(team => {
        const item = element("li", "");
        const ships = element("span", "■".repeat(team.afloat) + "□".repeat(Math.max(0, 3 - team.afloat)), "afloat");
        ships.title = `${team.afloat} of 3 ships afloat`;
        item.append(labelled(team.name, team.color), ships, element("span", `${team.sunk} sunk`, "score"));
        return item;
    }));
    if (message.teams.length === 0) {
        ui.teams.append(element("li", "None yet", "status"));
    }

    ui.captains.replaceChildren(...message.captains.map(captain => {
        const item = element("li", "", captain.afloat ? "" : "sunk");
        item.append(labelled(captain.name, captain.color),
            element("span", `${captain.sunk} sunk · ${captain.hits} ${captain.hits === 1 ? "hit" : "hits"}`, "score"));
        return item;
    }));
    if (message.captains.length === 0) {
        ui.captains.append(element("li", "None yet", "status"));
    }

    const port = message.port;
    ui.port.textContent = port.teams === 0
        ? "Nobody waiting in port."
        : `${port.captains} ${port.captains === 1 ? "captain" : "captains"} in port on ${port.teams} ${port.teams === 1 ? "team" : "teams"}. Next team sets sail in ${Math.ceil(port.nextLaunchMs / 1000)} s.`;
}

function showSeaButtons(seas) {
    ui.seas.replaceChildren(...seas.map(sea => {
        const button = element("button", `${sea.name} · ${sea.atSea}`);
        button.type = "button";
        button.classList.toggle("active", sea.id === view?.sea.id);
        button.title = `${sea.atSea} at sea, ${sea.inPort} in port`;
        button.addEventListener("click", () => send({ type: "spectate", sea: sea.id }));
        return button;
    }));
}

// The strip along the bottom: Objective 4's PostGIS timings, live.
function showStats(stats) {
    if (!stats) {
        ui.stats.replaceChildren(element("span", "Stats unavailable", "status"));
        return;
    }
    const tiles = [
        ["Captains", stats.players.toLocaleString(), "playing now"],
        ["Game tick", withMs(stats.queries.tick.averageMs), "of a 50 ms budget"],
        ["Water check", withMs(stats.queries.water.averageMs), "every ship, every tick"],
        ["Position writes", withMs(stats.queries.positions.averageMs), "every ship, every tick"],
        // Radar only runs with LIMITED_RADAR on.
        ...(stats.queries.radar.count ? [["Radar check", withMs(stats.queries.radar.averageMs), "who sees whom, every tick"]] : []),
        ["Harbor check", withMs(stats.queries.port.averageMs), "who is in port, 4× a second"],
        ["Crate check", stats.queries.crate.count ? withMs(stats.queries.crate.averageMs) : "–", "who reached a crate"],
        ["Splash query", stats.queries.splash.count ? withMs(stats.queries.splash.sinceStartMs) : "–", "average per missile"],
        ["Spawn query", stats.queries.spawn.count ? withMs(stats.queries.spawn.sinceStartMs) : "–", "average per team"],
    ];
    ui.stats.replaceChildren(...tiles.map(([label, value, note]) => {
        const tile = element("div", "", "tile");
        tile.append(element("span", label, "label"), element("strong", value, "value"), element("span", note, "note"));
        return tile;
    }));
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}
