import { MapView } from "./map-view.js";

// The server sends the game state 20 times a second. Ships glide between updates.
const TICK_MS = 50;

const ui = {
    home: document.getElementById("home"),
    lobby: document.getElementById("lobby"),
    seaList: document.getElementById("sea-list"),
    game: document.getElementById("game"),
    canvas: document.getElementById("map"),
    seaName: document.getElementById("sea-name"),
    seaPlayers: document.getElementById("sea-players"),
    fireButton: document.getElementById("fire-button"),
    zoomButton: document.getElementById("zoom-button"),
    feed: document.getElementById("feed"),
    fleet: document.getElementById("fleet"),
    results: document.getElementById("results"),
    stats: document.getElementById("stats"),
    playAgain: document.getElementById("play-again"),
};

let socket = null;
let myId = null;            // my user id, from the server
let sea = null;             // { id, name, rules } while playing
let view = null;            // MapView for that sea
let alive = false;          // false once my last ship sinks

const ships = new Map();    // ship id -> latest known state
let players = {};           // user id -> username, for everyone in my sea
let fleet = [];             // my three ship ids, in order (keys 1-3)
let fleetNumbers = new Map();
let fleetButtons = [];
let selectedId = null;
let fireMode = false;
let closeUp = true;
let lastFocus = null;
const readyAt = new Map();  // my ship id -> when its gun is reloaded (performance.now() time)
let shells = [];            // shells in the air
let splashes = [];          // recent splashes, for the ripple animation

const seaButtons = new Map();
const mapCache = new Map();

export function startGame() {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${scheme}://${location.host}/ws`);
    socket.addEventListener("message", event => handleMessage(JSON.parse(event.data)));
    socket.addEventListener("close", () => showNotice("Disconnected from the game. Refresh the page to reconnect."));
    setUpControls();
    requestAnimationFrame(draw);
}

function send(message) {
    if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message));
    }
}

function handleMessage(message) {
    switch (message.type) {
        case "hello":
            myId = message.you;
            break;
        case "lobby":
            showLobby(message.seas);
            break;
        case "joined":
            startPlaying(message);
            break;
        case "state":
            applyState(message);
            break;
        case "gameover":
            alive = false;
            // Let the last splash play out before showing the results.
            setTimeout(() => showResults(message.stats), 1500);
            break;
        case "replaced":
            showNotice("Warships is open in another tab, so this one stopped.");
            break;
    }
}

// ---- Lobby ----

function showLobby(seas) {
    ui.lobby.hidden = false;
    for (const option of seas) {
        let button = seaButtons.get(option.id);
        if (!button) {
            button = document.createElement("button");
            button.type = "button";
            button.addEventListener("click", () => send({ type: "join", sea: option.id }));
            seaButtons.set(option.id, button);
            ui.seaList.append(button);
        }
        const count = `${option.players} ${option.players === 1 ? "player" : "players"}`;
        button.textContent = `${option.name} · ${count}`;
    }
}

async function startPlaying(message) {
    sea = { id: message.sea.id, name: message.sea.name, rules: message.rules };
    alive = true;
    view = null;
    ships.clear();
    players = {};
    shells = [];
    splashes = [];
    readyAt.clear();
    fleet = message.ships;
    fleetNumbers = new Map(fleet.map((id, index) => [id, index + 1]));
    selectedId = fleet[0];
    fireMode = false;
    lastFocus = null;

    buildFleetPanel();
    updateButtons();
    ui.seaName.textContent = sea.name;
    ui.results.hidden = true;
    ui.home.hidden = true;
    ui.game.hidden = false;

    view = new MapView(ui.canvas, await loadMap(sea.id));
}

async function loadMap(seaId) {
    if (!mapCache.has(seaId)) {
        const response = await fetch(`/api/seas/${encodeURIComponent(seaId)}/map`);
        mapCache.set(seaId, await response.json());
    }
    return mapCache.get(seaId);
}

function backToLobby() {
    sea = null;
    view = null;
    ships.clear();
    ui.game.hidden = true;
    ui.home.hidden = false;
}

// ---- Updates from the server ----

function applyState(message) {
    const now = performance.now();
    if (message.players) {
        players = message.players;
    }

    // Ships arrive as [id, owner, lon, lat, heading, health, protected].
    const present = new Set();
    for (const [id, owner, lon, lat, heading, health, protectedFlag] of message.ships) {
        present.add(id);
        const ship = ships.get(id);
        // Glide from wherever the ship is drawn right now to its new position.
        const from = ship ? shipPosition(ship, now) : { lon, lat };
        ships.set(id, {
            id, owner, lon, lat, heading, health,
            protected: protectedFlag === 1,
            fromLon: from.lon,
            fromLat: from.lat,
            updatedAt: now,
        });
    }
    for (const id of [...ships.keys()]) {
        if (!present.has(id)) {
            ships.delete(id);
        }
    }

    for (const shot of message.shots ?? []) {
        shells.push({ id: shot.id, from: shot.from, to: shot.to, firedAt: now, landsAt: now + shot.flightMs });
        if (shot.owner === myId) {
            readyAt.set(shot.ship, now + shot.reloadMs);
        }
    }

    for (const splash of message.splashes ?? []) {
        shells = shells.filter(shell => shell.id !== splash.shot);
        splashes.push({ at: splash.at, time: now, hit: splash.hits.length > 0 });
        for (const id of splash.hits) {
            if (fleetNumbers.has(id)) {
                showFeed(`Your ship ${fleetNumbers.get(id)} was hit!`);
            }
        }
    }

    for (const sinking of message.sunk ?? []) {
        if (sinking.owner === myId) {
            showFeed(`${sinking.byName} sank your ship ${fleetNumbers.get(sinking.ship)}.`);
        } else if (sinking.by === myId) {
            showFeed(`You sank one of ${sinking.ownerName}'s ships!`);
        } else {
            showFeed(`${sinking.byName} sank one of ${sinking.ownerName}'s ships.`);
        }
    }

    if (!ships.has(selectedId)) {
        selectedId = fleet.find(id => ships.has(id)) ?? null;
    }
    const count = Object.keys(players).length;
    ui.seaPlayers.textContent = `${count} ${count === 1 ? "player" : "players"}`;
}

function showResults(stats) {
    const rows = [
        ["Time afloat", `${Math.floor(stats.secondsAlive / 60)}m ${stats.secondsAlive % 60}s`],
        ["Shots fired", stats.shotsFired],
        ["Hits", stats.hits],
        ["Ships you sank", stats.shipsSunk],
    ];
    ui.stats.replaceChildren(...rows.flatMap(([label, value]) => [element("dt", label), element("dd", String(value))]));
    ui.results.hidden = false;
}

// ---- Controls ----

function setUpControls() {
    ui.canvas.addEventListener("pointerdown", onPointerDown);
    ui.canvas.addEventListener("contextmenu", event => event.preventDefault());
    ui.fireButton.addEventListener("click", () => {
        fireMode = !fireMode;
        updateButtons();
    });
    ui.zoomButton.addEventListener("click", () => {
        closeUp = !closeUp;
        updateButtons();
    });
    ui.playAgain.addEventListener("click", backToLobby);
    window.addEventListener("keydown", onKeyDown);
}

function onPointerDown(event) {
    if (!view || !alive) {
        return;
    }
    const rect = ui.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const point = view.toLonLat(x, y);

    if (fireMode || event.button === 2) {
        fireAt(point);
        return;
    }
    const tapped = myShipNear(x, y);
    if (tapped !== null) {
        selectedId = tapped;
        return;
    }
    if (selectedId !== null) {
        send({ type: "move", ship: selectedId, to: [point.lon, point.lat] });
    }
}

function onKeyDown(event) {
    if (!alive || ui.game.hidden) {
        return;
    }
    const key = event.key.toLowerCase();
    if (key === "1" || key === "2" || key === "3") {
        const id = fleet[Number(key) - 1];
        if (ships.has(id)) {
            selectedId = id;
        }
    } else if (key === "f") {
        fireMode = !fireMode;
        updateButtons();
    } else if (key === "z") {
        closeUp = !closeUp;
        updateButtons();
    }
}

// Fires from whichever reloaded ship is closest to the target.
function fireAt(point) {
    const now = performance.now();
    const ready = fleet
        .map(id => ships.get(id))
        .filter(ship => ship && (readyAt.get(ship.id) ?? 0) <= now);
    if (ready.length === 0) {
        showFeed("All guns are reloading.");
        return;
    }
    const shooter = ready.reduce((best, ship) =>
        distanceMeters(ship, point) < distanceMeters(best, point) ? ship : best);
    send({ type: "fire", ship: shooter.id, at: [point.lon, point.lat] });
    // Assume it fired until the server's shot message says exactly when it reloads.
    readyAt.set(shooter.id, now + sea.rules.reloadMs);
}

function myShipNear(x, y) {
    let nearest = null;
    let nearestDistance = 24;   // pixels: generous enough for fingers
    for (const id of fleet) {
        const ship = ships.get(id);
        if (!ship) {
            continue;
        }
        const position = shipPosition(ship, performance.now());
        const screen = view.toScreen(position.lon, position.lat);
        const distance = Math.hypot(screen.x - x, screen.y - y);
        if (distance < nearestDistance) {
            nearest = id;
            nearestDistance = distance;
        }
    }
    return nearest;
}

function updateButtons() {
    ui.fireButton.textContent = `Fire mode: ${fireMode ? "on" : "off"}`;
    ui.fireButton.classList.toggle("active", fireMode);
    ui.zoomButton.textContent = closeUp ? "Whole sea" : "Close-up";
    ui.canvas.classList.toggle("aiming", fireMode);
}

function buildFleetPanel() {
    fleetButtons = fleet.map(id => {
        const button = document.createElement("button");
        button.type = "button";
        button.addEventListener("click", () => {
            if (ships.has(id)) {
                selectedId = id;
            }
        });
        return button;
    });
    ui.fleet.replaceChildren(...fleetButtons);
}

function updateFleetPanel(now) {
    fleet.forEach((id, index) => {
        const button = fleetButtons[index];
        const ship = ships.get(id);
        let text = `Ship ${index + 1}: sunk`;
        if (ship) {
            const health = "■".repeat(ship.health) + "□".repeat(Math.max(0, sea.rules.shipHealth - ship.health));
            const wait = ((readyAt.get(id) ?? 0) - now) / 1000;
            text = `Ship ${index + 1} ${health} ${wait > 0 ? `reloading ${wait.toFixed(1)}s` : "ready"}`;
        }
        if (button.textContent !== text) {
            button.textContent = text;
        }
        button.disabled = !ship;
        button.classList.toggle("selected", id === selectedId);
    });
}

// ---- Drawing ----

function draw() {
    requestAnimationFrame(draw);
    if (!view || !sea || ui.game.hidden) {
        return;
    }
    const now = performance.now();
    const shipList = [...ships.values()].map(ship => ({ ...ship, pos: shipPosition(ship, now) }));
    const selected = shipList.find(ship => ship.id === selectedId);
    if (selected) {
        lastFocus = selected.pos;
    }

    view.closeUp = closeUp;
    view.render({
        now,
        ships: shipList,
        myId,
        selectedId: alive ? selectedId : null,
        fleetNumbers,
        players,
        shells,
        splashes,
        rules: sea.rules,
        focus: lastFocus,
    });

    shells = shells.filter(shell => now < shell.landsAt + 300);
    splashes = splashes.filter(splash => now - splash.time < 1000);
    updateFleetPanel(now);
}

function shipPosition(ship, now) {
    const t = Math.min(1, (now - ship.updatedAt) / TICK_MS);
    return {
        lon: ship.fromLon + (ship.lon - ship.fromLon) * t,
        lat: ship.fromLat + (ship.lat - ship.fromLat) * t,
    };
}

// ---- Small helpers ----

function showFeed(text) {
    const line = element("div", text);
    ui.feed.append(line);
    while (ui.feed.children.length > 4) {
        ui.feed.firstElementChild.remove();
    }
    setTimeout(() => line.remove(), 5000);
}

// Messages that matter whether or not a game is on screen.
function showNotice(text) {
    if (ui.game.hidden) {
        ui.seaList.replaceChildren(element("p", text));
        seaButtons.clear();
    } else {
        showFeed(text);
    }
}

function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
}

// Great-circle distance in meters between two { lon, lat } points.
function distanceMeters(a, b) {
    const radians = Math.PI / 180;
    const dLat = (b.lat - a.lat) * radians;
    const dLon = (b.lon - a.lon) * radians;
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(a.lat * radians) * Math.cos(b.lat * radians) * Math.sin(dLon / 2) ** 2;
    return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}
