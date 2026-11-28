import { BridgeView } from "./bridge-view.js";
import { Radar } from "./radar.js";
import { Lobby } from "./lobby.js";
import { Chat } from "./chat.js";
import { setUpAudio, sounds, isMuted, setMuted } from "./audio.js";
import { Projection, bearing, distanceKm, lerpHeading, FRIENDLY_COLOR, teamColor, CRATES } from "./geo.js";

// The server sends the game state 20 times a second. Ships glide between updates.
const TICK_MS = 50;
const THROTTLE_NAMES = ["STOP", "HALF", "FULL"];

// Holding fire sets how far the missile flies: from 5% of gun range up to full range
// after 2 seconds of holding.
const CHARGE_MS = 2000;
const MIN_RANGE_FRACTION = 0.05;

const $ = id => document.getElementById(id);
const ui = {
    home: $("home"),
    lobby: $("lobby"),
    game: $("game"),
    view: $("view"),
    radar: $("radar"),
    seaName: $("sea-name"),
    teamName: $("team-name"),
    banner: $("banner"),
    boosts: $("boosts"),
    feed: $("feed"),
    lookAhead: $("look-ahead"),
    heading: $("heading"),
    speed: $("speed"),
    rudderLeft: $("rudder-left"),
    rudderRight: $("rudder-right"),
    throttleButtons: [...document.querySelectorAll("[data-throttle]")],
    target: $("target"),
    chargeBar: $("charge-bar"),
    reloadBar: $("reload-bar"),
    fireButton: $("fire-button"),
    hull: $("hull"),
    rangeDown: $("range-down"),
    rangeUp: $("range-up"),
    rangeLabel: $("range-label"),
    crew: $("crew"),
    leaveButton: $("leave-button"),
    results: $("results"),
    resultsTitle: $("results-title"),
    stats: $("stats"),
    backToPort: $("back-to-port"),
    playAgain: $("play-again"),
    tutorial: $("tutorial"),
    tutorialSteps: $("tutorial-steps"),
    tutorialOk: $("tutorial-ok"),
    chat: $("chat"),
    chatHome: $("chat-home"),
    soundToggle: $("sound-toggle"),
    victory: $("victory"),
    abilityButton: $("ability-button"),
    abilityName: $("ability-name"),
    abilityState: $("ability-state"),
    abilityBar: $("ability-bar"),
    victoryTitle: $("victory-title"),
    victoryDetail: $("victory-detail"),
    bridge: document.querySelector("#game .bridge"),
};

let socket = null;
let myId = null;
let lobby = null;
let chat = null;
let battle = null;   // everything about the battle you're in, or null while in port
const mapCache = new Map();

export function startGame(globe) {
    lobby = new Lobby(ui.lobby, {
        watch: sea => send({ type: "watch", sea }),
        join: (sea, team, ship) => send({ type: "join", sea, team, ship }),
        quickPlay: () => send({ type: "quickplay" }),
        nameTeam: name => send({ type: "nameteam", name }),
        leave: () => send({ type: "leave" }),
    }, globe);
    if (globe?.seaOutlines) {
        lobby.setSeaAreas(globe.seaOutlines);
    }
    chat = new Chat(ui.chat);
    setUpAudio();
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
        case "seas":
            lobby.showSeas(message.seas, message.eventSea);
            break;
        case "sea":
            lobby.showSea(message);
            break;
        case "launched":
            startBattle(message);
            break;
        case "state":
            applyState(message);
            break;
        case "gameover":
            if (battle) {
                battle.over = true;
                // Let the last splash play out before showing the results.
                setTimeout(() => showResults(message), message.teamSunk ? 1500 : 0);
            }
            break;
        case "replaced":
            showNotice("Warships is open in another tab, so this one stopped.");
            break;
        case "teamname":
            lobby.teamNameResult(message);
            break;
    }
}

// ---- Starting and leaving a battle ----

async function startBattle(message) {
    leaveBattleView();
    // Set up the battle right away so no state messages are missed while the map loads.
    battle = {
        sea: message.sea,
        team: message.team,
        myShipId: message.ship,
        myClass: message.shipClass,
        abilityReadyAt: 0,      // when your ship's ability can be used again
        heavyArmed: false,      // battleship: the next shot is a heavy shell
        torpedoes: new Map(),
        ports: message.ports,   // real harbors: [{ id, name, at: [lon, lat], town: [lon, lat] }]
        crates: [],             // supply crates floating right now
        reloadMs: message.rules.reloadMs,   // your last reload (half as long with ammunition)
        repairAt: null,         // when your ship's next hit is mended in port, or null
        ammoUntil: 0,           // crate boosts on your ship: when they run out
        coalUntil: 0,
        rules: message.rules,
        classes: message.classes,
        ships: new Map(),
        players: {},
        teams: {},
        missiles: [],
        splashes: [],
        charge: null,   // when the player started holding fire, or null
        lookYaw: 0,     // how far the view (and the guns) are turned from the bow, in degrees
        rangeIndex: 1,
        rudder: 0,
        reloadUntil: 0,
        alive: true,
        over: false,
        lastViewShip: null,
        projection: null,
        view: null,
        radar: null,
    };
    ui.seaName.textContent = message.sea.name;
    ui.abilityName.textContent = message.classes.find(c => c.id === message.shipClass)?.ability ?? "Ability";
    ui.teamName.textContent = message.team.name;
    ui.results.hidden = true;
    ui.home.hidden = true;
    ui.game.hidden = false;
    chat.dock(ui.bridge, true);
    keepScreenOn(true);
    showSoundSetting();
    sounds.horn(0.7);
    showTutorialOnce();

    const current = battle;
    const map = await loadMap(message.sea.id);
    if (battle !== current) {
        return;
    }
    battle.projection = new Projection(map.bbox);
    battle.wholeSeaKm = 2 * Math.hypot(battle.projection.halfWidthKm, battle.projection.halfHeightKm);
    battle.portsKm = battle.ports.map(port => ({
        id: port.id, name: port.name, ...battle.projection.toKm(...port.at), town: battle.projection.toKm(...port.town),
    }));
    battle.view = new BridgeView(ui.view, map, battle.projection, battle.rules, battle.portsKm);
    battle.radar = new Radar(ui.radar, map, battle.projection);
}

async function loadMap(seaId) {
    if (!mapCache.has(seaId)) {
        const response = await fetch(`/api/seas/${encodeURIComponent(seaId)}/map`);
        mapCache.set(seaId, await response.json());
    }
    return mapCache.get(seaId);
}

function leaveBattleView() {
    battle?.view?.dispose();
    battle = null;
}

function backToPort() {
    leaveBattleView();
    ui.tutorial.hidden = true;
    ui.victory.hidden = true;
    ui.game.hidden = true;
    ui.home.hidden = false;
    chat.dock(ui.chatHome, false);
    keepScreenOn(false);
    // Lets the home page refresh your rank and the leaderboard (home.js, leaderboard.js).
    window.dispatchEvent(new Event("warships:port"));
}

// Straight onto a new team, picked the same way as the lobby's Quick Play button.
function playAgain() {
    backToPort();
    send({ type: "quickplay" });
}

// ---- First-battle tutorial ----
// Shown at the start of your first battle in this browser. Phones get touch controls,
// computers get keys.

const TUTORIAL_KEY = "warships.tutorialSeen";

function showTutorialOnce() {
    if (readStorage(TUTORIAL_KEY)) {
        return;
    }
    const touch = matchMedia("(pointer: coarse)").matches;
    const steps = touch
        ? [
            ["Steer", "Hold ◀ Port or Starboard ▶."],
            ["Speed", "Tap Stop, Half or Full."],
            ["Aim", "Drag the view, or tap the sea or the radar. Your guns point where you look."],
            ["Fire", "Hold the red button. The longer you hold, the farther it flies. Let go to fire."],
            ["Ability", "Tap the ability button: a heavy shell, a torpedo or a smoke screen, depending on your ship."],
            ["Supplies", "Sail over a floating crate for a repair, faster reloads or speed. Damaged? Stop in a harbor (⚓ on the radar) to mend your hull."],
        ]
        : [
            ["Steer", "Hold A or D, or the ◀ Port and Starboard ▶ buttons."],
            ["Speed", "W and S change speed: Stop, Half, Full."],
            ["Aim", "Drag the view, or click the sea or the radar. Your guns point where you look."],
            ["Fire", "Hold Space. The longer you hold, the farther it flies. Let go to fire."],
            ["Ability", "E: a heavy shell (battleship), a torpedo (destroyer) or a smoke screen (patrol boat)."],
            ["Supplies", "Sail over a floating crate for a repair, faster reloads or speed. Damaged? Stop in a harbor (⚓ on the radar) to mend your hull."],
        ];
    if (battle?.rules.limitedRadar) {
        steps.push(["Radar", "You only see enemies inside your team's radar circles. The patrol boat sees farthest."]);
    }
    steps.push(["Safe start", "Nobody can hit you for the first few seconds, unless you fire first."]);
    ui.tutorialSteps.replaceChildren(...steps.map(([title, text]) => {
        const item = element("li", "");
        item.append(element("strong", title), element("span", text));
        return item;
    }));
    ui.tutorial.hidden = false;
}

function closeTutorial() {
    ui.tutorial.hidden = true;
    writeStorage(TUTORIAL_KEY, "1");
}

// Saved settings are a convenience: private windows can refuse them, so never fail.
function readStorage(key) {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function writeStorage(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Ignore: the tutorial just shows again next time.
    }
}

function showResults(message) {
    const s = message.stats;
    const rows = [
        ["Your ship", message.shipClass],
        ["Time afloat", formatSeconds(s.secondsAfloat)],
        ["Missiles fired", s.shotsFired],
        ["Hits", s.hits],
        ["Ships you sank", s.shipsSunk],
        [`Ships ${message.team} sank`, s.teamShipsSunk],
        [`${message.team} at sea`, formatSeconds(s.teamSecondsAtSea)],
    ];
    if (s.seasRuled > 0) {
        rows.push(["Times your team ruled the sea", s.seasRuled]);
    }
    if (s.cratesTaken > 0) {
        rows.push(["Supply crates", s.cratesTaken]);
    }
    if (s.hitsRepaired > 0) {
        rows.push(["Hits repaired", s.hitsRepaired]);
    }
    ui.resultsTitle.textContent = message.teamSunk ? `${message.team} was sunk` : "You left the battle";
    ui.stats.replaceChildren(...rows.flatMap(([label, value]) => [element("dt", label), element("dd", String(value))]));
    ui.results.hidden = false;
}

// ---- Updates from the server ----

function applyState(message) {
    if (!battle) {
        return;
    }
    const now = performance.now();
    if (message.players) {
        battle.players = message.players;
    }
    if (message.teams) {
        battle.teams = message.teams;
    }

    // [id, captain, team, class, lon, lat, heading, throttle, health, protected, aground, smoke, port]
    // With limited radar these are your team's ships and the enemies your team can see.
    // port: the id of the harbor the ship is in, 0 at sea.
    const healthBefore = battle.ships.get(battle.myShipId)?.health;
    const present = new Set();
    for (const [id, captain, team, classIndex, lon, lat, heading, throttle, health, protectedFlag, aground, smoke, port] of message.ships) {
        present.add(id);
        const previous = battle.ships.get(id);
        const from = previous ? interpolate(previous, now) : { lon, lat, heading };
        battle.ships.set(id, {
            id, captain, team, classIndex, lon, lat, heading, throttle, health,
            protected: protectedFlag === 1,
            aground: aground === 1,
            smoke: smoke === 1,
            port,
            fromLon: from.lon,
            fromLat: from.lat,
            fromHeading: from.heading,
            updatedAt: now,
        });
    }
    for (const id of [...battle.ships.keys()]) {
        if (!present.has(id)) {
            battle.ships.delete(id);
        }
    }
    if (battle.alive && !present.has(battle.myShipId)) {
        battle.alive = false;
        setRudder(0);
    }
    const mine = battle.ships.get(battle.myShipId);
    if (mine && healthBefore !== undefined && mine.health > healthBefore) {
        sounds.repair(1);
        if (mine.port) {
            showFeed(`Hit repaired in ${portName(mine.port)}.`);
        }
    }

    for (const shot of message.shots ?? []) {
        // A missile from a ship your radar can't see comes without a starting point: you
        // only see where it will land.
        battle.missiles.push({ id: shot.id, from: shot.from ?? shot.to, to: shot.to, heavy: shot.heavy, firedAt: now, landsAt: now + shot.flightMs });
        soundAt(shot.from, shot.ship === battle.myShipId ? 1 : 0.6, sounds.fire);
        if (shot.ship === battle.myShipId) {
            battle.reloadUntil = now + shot.reloadMs;
            battle.reloadMs = shot.reloadMs;
        }
    }
    for (const splash of message.splashes ?? []) {
        battle.missiles = battle.missiles.filter(missile => missile.id !== splash.missile);
        battle.splashes.push({ key: splash.missile, at: splash.at, time: now, hit: splash.hits.length > 0 });
        soundAt(splash.at, 1, splash.hits.length > 0 ? sounds.hit : sounds.splash);
        if (splash.hits.includes(battle.myShipId)) {
            showFeed("You've been hit!");
            buzz(200);
        }
    }
    for (const sinking of message.sunk ?? []) {
        if (sinking.captain === myId) {
            showFeed(`${sinking.byName} sank your ${sinking.shipClass}.`);
            buzz([150, 80, 400]);
            sounds.sink(1);
        } else if (sinking.by === myId) {
            showFeed(`You sank ${sinking.captainName}'s ${sinking.shipClass}!`);
            sounds.sink(0.8);
        } else {
            showFeed(`${sinking.byName} sank ${sinking.captainName}'s ${sinking.shipClass}.`);
        }
    }
    if (message.victory) {
        showVictory(message.victory);
    }

    // Supply crates: [id, lon, lat, kind], and who just took one.
    battle.crates = (message.crates ?? []).map(([id, lon, lat, kind]) => ({ id, lon, lat, kind }));
    for (const pickup of message.pickups ?? []) {
        const crate = CRATES[pickup.kind];
        if (pickup.ship === battle.myShipId) {
            showFeed(`${crate.name}: ${crate.does}!`);
            sounds.pickup(1);
            buzz(60);
            if (pickup.kind === "ammo") {
                battle.reloadUntil = now;   // reloaded at once
            }
        } else if (pickup.team === battle.team.id) {
            showFeed(`${pickup.captainName} picked up ${crate.name.toLowerCase()}.`);
        } else {
            showFeed(`${pickup.captainName} grabbed ${crate.name.toLowerCase()}.`);
        }
    }

    // Your ship's repairs in port and crate boosts, by the server's clock.
    const repairMs = message.repairs?.[battle.myShipId];
    battle.repairAt = repairMs === undefined ? null : now + repairMs;
    const [ammoMs, coalMs] = message.boosts?.[battle.myShipId] ?? [0, 0];
    battle.ammoUntil = now + ammoMs;
    battle.coalUntil = now + coalMs;

    // Torpedoes: [id, lon, lat, heading, team]. Between messages they run on (see draw).
    battle.torpedoes = new Map((message.torpedoes ?? []).map(([id, lon, lat, heading, team]) =>
        [id, { id, lon, lat, heading, team, updatedAt: now }]));

    // When your ability is ready again, by the server's clock.
    const abilityMs = message.abilities?.[battle.myShipId];
    if (abilityMs !== undefined) {
        battle.abilityReadyAt = now + abilityMs;
    }
}

// The last rival team in this sea just went down: one team rules it.
function showVictory(victory) {
    const ours = victory.team === battle.team.id;
    ui.victoryTitle.textContent = ours ? `Your team rules the ${victory.sea}!` : `${victory.name} rules the ${victory.sea}!`;
    ui.victoryDetail.textContent = `${victory.defeated} was the last team to fall.`;
    ui.victory.hidden = false;
    // Restart the banner's entrance even if one is already showing.
    ui.victory.classList.remove("show");
    void ui.victory.offsetWidth;
    ui.victory.classList.add("show");
    clearTimeout(battle.victoryTimer);
    battle.victoryTimer = setTimeout(() => (ui.victory.hidden = true), 6000);
    showFeed(ours ? "Your team rules the sea!" : `${victory.name} rules the sea.`);
    if (ours) {
        sounds.fanfare(1);
        buzz([80, 60, 80, 60, 240]);
    } else {
        sounds.horn(0.6);
    }
}

function interpolate(ship, now) {
    const t = Math.min(1, (now - ship.updatedAt) / TICK_MS);
    return {
        lon: ship.fromLon + (ship.lon - ship.fromLon) * t,
        lat: ship.fromLat + (ship.lat - ship.fromLat) * t,
        heading: lerpHeading(ship.fromHeading, ship.heading, t),
    };
}

// ---- Drawing (every animation frame) ----

function draw() {
    requestAnimationFrame(draw);
    if (!battle?.view || ui.game.hidden) {
        return;
    }
    const now = performance.now();
    const projection = battle.projection;

    const ships = [...battle.ships.values()].map(ship => {
        const at = interpolate(ship, now);
        const friendly = ship.team === battle.team.id;
        return {
            ...ship,
            ...projection.toKm(at.lon, at.lat),
            pos: projection.toKm(at.lon, at.lat),
            heading: at.heading,
            friendly,
            own: ship.id === battle.myShipId,
            color: friendly ? FRIENDLY_COLOR : teamColor(battle.teams[ship.team]?.color ?? 0),
            name: battle.players[ship.captain] ?? "?",
            maxHealth: battle.classes[ship.classIndex].health,
        };
    });

    // Look out from your own ship, or (after it sinks) from a teammate's.
    const viewShip = ships.find(ship => ship.own)
        ?? ships.filter(ship => ship.friendly).sort((a, b) => a.classIndex - b.classIndex)[0]
        ?? battle.lastViewShip;
    battle.lastViewShip = viewShip;

    const missiles = battle.missiles.map(missile => {
        const from = projection.toKm(missile.from[0], missile.from[1]);
        const to = projection.toKm(missile.to[0], missile.to[1]);
        const progress = Math.min(1, Math.max(0, (now - missile.firedAt) / (missile.landsAt - missile.firedAt)));
        return {
            id: missile.id, from, to, progress, heavy: missile.heavy,
            distance: distanceKm(from, to),
            position: { x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress },
        };
    });
    const splashes = battle.splashes.map(splash => ({ ...splash, at: projection.toKm(splash.at[0], splash.at[1]) }));

    // Torpedoes run on along their heading between the server's messages.
    const torpedoKmPerMs = battle.rules.torpedoSpeedMetersPerSecond / 1e6;
    const torpedoes = [...battle.torpedoes.values()].map(torpedo => {
        const start = projection.toKm(torpedo.lon, torpedo.lat);
        const ahead = Math.min(250, now - torpedo.updatedAt) * torpedoKmPerMs;
        const radians = (torpedo.heading * Math.PI) / 180;
        return {
            id: torpedo.id, heading: torpedo.heading, friendly: torpedo.team === battle.team.id,
            pos: { x: start.x + Math.sin(radians) * ahead, y: start.y + Math.cos(radians) * ahead },
        };
    });

    // With limited radar (LIMITED_RADAR on the server): your team's coverage, a circle around
    // each of its ships. Enemies outside every circle aren't sent to you at all.
    const radarRings = !battle.rules.limitedRadar ? [] : ships.filter(ship => ship.friendly)
        .map(ship => ({ x: ship.pos.x, y: ship.pos.y, r: battle.classes[ship.classIndex].radarMeters / 1000 }));
    const heavyScale = battle.rules.heavyShellSplashMeters / battle.rules.splashRadiusMeters;

    // While fire is held, show where the missile would land if released now.
    const own = ships.find(ship => ship.own);
    const aim = own && battle.charge !== null ? landingSpot(own, chargeDistanceKm(now)) : null;

    const crates = battle.crates.map(crate => ({ ...crate, pos: projection.toKm(crate.lon, crate.lat) }));

    battle.view.render({ now, ships, viewShip, lookYaw: battle.lookYaw, missiles, splashes, aim, torpedoes, crates,
        aimScale: battle.heavyArmed ? heavyScale : 1 });
    if (viewShip) {
        battle.radar.render({
            now,
            center: viewShip.pos,
            heading: viewShip.heading,
            rangeKm: rangeOptions()[battle.rangeIndex],
            labelRangeKm: battle.rules.gunRangeMeters / 1000 * 2,
            ships,
            missiles,
            aim,
            gunYaw: own ? battle.lookYaw : null,
            gunRangeKm: battle.rules.gunRangeMeters / 1000,
            splashKm: battle.rules.splashRadiusMeters / 1000,
            heavyScale,
            aimSplashKm: (battle.rules.splashRadiusMeters / 1000) * (battle.heavyArmed ? heavyScale : 1),
            torpedoes,
            radarRings,
            ports: battle.portsKm,
            dockKm: battle.rules.dockRadiusMeters / 1000,
            crates,
        });
    }

    battle.missiles = battle.missiles.filter(missile => now < missile.landsAt + 500);
    battle.splashes = battle.splashes.filter(splash => now - splash.time < 1000);
    updatePanels(now, ships, viewShip);
}

// Radar ranges: half gun range, gun range, twice gun range, the whole sea.
function rangeOptions() {
    const gunKm = battle.rules.gunRangeMeters / 1000;
    return [gunKm / 2, gunKm, gunKm * 2, battle.wholeSeaKm];
}

function updatePanels(now, ships, viewShip) {
    const own = ships.find(ship => ship.own);

    setText(ui.heading, viewShip ? `${String(Math.round(viewShip.heading) % 360).padStart(3, "0")}°` : "---");
    setText(ui.speed, own ? THROTTLE_NAMES[own.throttle] : "—");
    ui.throttleButtons.forEach(button => button.classList.toggle("active", own?.throttle === Number(button.dataset.throttle)));

    // Guns: the bearing they point, and (while fire is held) how far the missile will fly.
    const charging = own && battle.charge !== null;
    if (own) {
        const gunBearing = String(Math.round(gunBearingOf(own))).padStart(3, "0");
        setText(ui.target, charging ? `${gunBearing}° · ${Math.round(chargeDistanceKm(now))} km` : `${gunBearing}°`);
    } else {
        setText(ui.target, "—");
    }
    const chargeFraction = charging ? (chargeDistanceKm(now) / firingRangeKm() - MIN_RANGE_FRACTION) / (1 - MIN_RANGE_FRACTION) : 0;
    ui.chargeBar.style.width = `${chargeFraction * 100}%`;

    const reloadLeft = Math.max(0, battle.reloadUntil - now);
    ui.reloadBar.style.width = `${100 - Math.min(1, reloadLeft / battle.reloadMs) * 100}%`;
    ui.fireButton.disabled = !own || (reloadLeft > 0 && !charging) || battle.over;
    setText(ui.fireButton,
        charging ? "Release to fire"
            : reloadLeft > 0 ? `Reloading ${(reloadLeft / 1000).toFixed(1)} s`
                : "Hold to fire");

    // Ability: ready, armed (the battleship's heavy shell), or cooling down.
    const abilityLeft = Math.max(0, battle.abilityReadyAt - now);
    const cooldown = battle.classes.find(c => c.id === battle.myClass)?.abilityCooldownMs ?? 1;
    ui.abilityBar.style.width = `${100 - Math.min(1, abilityLeft / cooldown) * 100}%`;
    ui.abilityButton.disabled = !own || battle.over || abilityLeft > 0;
    ui.abilityButton.classList.toggle("armed", battle.heavyArmed);
    setText(ui.abilityState, battle.heavyArmed ? "armed: fire!" : abilityLeft > 0 ? `${Math.ceil(abilityLeft / 1000)} s` : "ready");

    if (own) {
        setText(ui.hull, "■".repeat(own.health) + "□".repeat(own.maxHealth - own.health));
    } else {
        setText(ui.hull, "Sunk");
    }

    // Crate boosts that are still running, with the seconds left.
    const boosts = [];
    if (own && battle.ammoUntil > now) {
        boosts.push(["ammo", `${CRATES.ammo.name} ${Math.ceil((battle.ammoUntil - now) / 1000)} s`]);
    }
    if (own && battle.coalUntil > now) {
        boosts.push(["coal", `${CRATES.coal.name} ${Math.ceil((battle.coalUntil - now) / 1000)} s`]);
    }
    const boostText = boosts.map(([, text]) => text).join("|");
    if (ui.boosts.dataset.text !== boostText) {
        ui.boosts.dataset.text = boostText;
        ui.boosts.replaceChildren(...boosts.map(([kind, text]) => element("span", text, kind)));
        ui.boosts.hidden = boosts.length === 0;
    }

    const rangeKm = rangeOptions()[battle.rangeIndex];
    setText(ui.rangeLabel, battle.rangeIndex === 3 ? "Whole sea" : `${Math.round(rangeKm)} km`);
    ui.rangeDown.disabled = battle.rangeIndex === 0;
    ui.rangeUp.disabled = battle.rangeIndex === 3;
    ui.lookAhead.hidden = Math.abs(battle.lookYaw) < 1;

    // Your team: each ship, its captain and how many hits it can still take.
    const lines = battle.classes.map((shipClass, classIndex) => {
        const ship = ships.find(s => s.friendly && s.classIndex === classIndex);
        if (ship) {
            const pips = "■".repeat(ship.health) + "□".repeat(ship.maxHealth - ship.health);
            return `${shipClass.name}: ${ship.name} ${pips}${ship.own ? " (you)" : ""}`;
        }
        return `${shipClass.name}: —`;
    });
    const crewText = lines.join("\n");
    if (ui.crew.dataset.text !== crewText) {
        ui.crew.dataset.text = crewText;
        ui.crew.replaceChildren(...lines.map(line => element("li", line)));
    }

    let banner = "";
    if (battle.over) {
        banner = "";
    } else if (!own) {
        banner = viewShip ? `Your ship sank. Watching ${viewShip.name}'s ${battle.classes[viewShip.classIndex].name}.` : "Your ship sank.";
    } else if (own.aground) {
        banner = "AGROUND: land or the edge of the sea is ahead. Turn away.";
    } else if (own.smoke) {
        banner = battle.rules.limitedRadar
            ? "Smoke screen: enemy radar can't see you and shells can't hit you. Firing gives you away."
            : "Smoke screen: shells and torpedoes can't hit you. Firing gives you away.";
    } else if (own.port) {
        const name = portName(own.port);
        banner = own.health >= own.maxHealth ? `In ${name} harbor. Your hull is whole.`
            : battle.repairAt !== null ? `Repairing in ${name}: one hit mended in ${Math.max(0, (battle.repairAt - now) / 1000).toFixed(1)} s. Getting hit starts it again.`
                : own.throttle > 0 ? `In ${name} harbor: stop to repair.`
                    : `In ${name} harbor.`;
    } else if (own.protected) {
        banner = "Spawn protection: you can't be hit until it ends or you fire.";
    }
    setText(ui.banner, banner);
    ui.banner.hidden = banner === "";
    ui.game.classList.toggle("sunk", !own);
}

// ---- Controls ----

function setUpControls() {
    // Steering: hold the rudder buttons, or A/D or the arrow keys.
    for (const [button, direction] of [[ui.rudderLeft, -1], [ui.rudderRight, 1]]) {
        button.addEventListener("pointerdown", event => {
            event.preventDefault();
            setRudder(direction);
        });
        for (const release of ["pointerup", "pointerleave", "pointercancel"]) {
            button.addEventListener(release, () => {
                if (battle?.rudder === direction) {
                    setRudder(0);
                }
            });
        }
    }
    for (const button of ui.throttleButtons) {
        button.addEventListener("click", () => setThrottle(Number(button.dataset.throttle)));
    }
    // Fire: hold the button (or Space or F) to set the distance, let go to fire.
    ui.fireButton.addEventListener("pointerdown", event => {
        event.preventDefault();
        ui.fireButton.setPointerCapture(event.pointerId);   // still fires if the finger slides off
        startCharge();
    });
    ui.fireButton.addEventListener("pointerup", releaseCharge);
    ui.fireButton.addEventListener("pointercancel", cancelCharge);
    ui.fireButton.addEventListener("contextmenu", event => event.preventDefault());
    window.addEventListener("blur", cancelCharge);
    ui.rangeDown.addEventListener("click", () => changeRange(-1));
    ui.rangeUp.addEventListener("click", () => changeRange(1));
    ui.lookAhead.addEventListener("click", () => {
        if (battle) battle.lookYaw = 0;
    });
    ui.leaveButton.addEventListener("click", () => send({ type: "leave" }));
    ui.backToPort.addEventListener("click", backToPort);
    ui.playAgain.addEventListener("click", playAgain);
    ui.tutorialOk.addEventListener("click", closeTutorial);
    ui.abilityButton.addEventListener("click", useAbility);
    ui.soundToggle.addEventListener("click", () => {
        setMuted(!isMuted());
        showSoundSetting();
    });
    setUpViewPointer();
    ui.radar.addEventListener("pointerdown", event => {
        if (!battle?.radar) return;
        const rect = ui.radar.getBoundingClientRect();
        const x = event.clientX - rect.left;
        const y = event.clientY - rect.top;
        if (battle.radar.isInside(x, y)) {
            turnGunsToward(battle.radar.toWorld(x, y));
        }
    });

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
}

// On the 3D view: a tap turns the view (and guns) toward that spot. A drag looks around.
function setUpViewPointer() {
    let start = null;
    ui.view.addEventListener("pointerdown", event => {
        start = { x: event.clientX, y: event.clientY, yaw: battle?.lookYaw ?? 0, dragging: false };
        ui.view.setPointerCapture(event.pointerId);
    });
    ui.view.addEventListener("pointermove", event => {
        if (!start || !battle) return;
        const dx = event.clientX - start.x;
        if (Math.abs(dx) > 8) {
            start.dragging = true;
        }
        if (start.dragging) {
            battle.lookYaw = Math.max(-180, Math.min(180, start.yaw - dx * 0.3));
        }
    });
    ui.view.addEventListener("pointerup", event => {
        if (start && !start.dragging && battle?.view) {
            const spot = battle.view.pickWater(event.clientX, event.clientY);
            if (spot) {
                turnGunsToward(spot);
            }
        }
        start = null;
    });
    ui.view.addEventListener("pointercancel", () => (start = null));
}

function onKeyDown(event) {
    // Keys typed into the chat are words, not ship controls.
    if (event.target instanceof Element && event.target.closest("input, textarea")) {
        return;
    }
    if (!battle || ui.game.hidden || event.repeat) {
        return;
    }
    // Enter opens the chat. Enter sends the message and Escape closes it again.
    if (event.key === "Enter" && chat.focus()) {
        event.preventDefault();
        return;
    }
    switch (event.key.toLowerCase()) {
        case "a":
        case "arrowleft":
            setRudder(-1);
            break;
        case "d":
        case "arrowright":
            setRudder(1);
            break;
        case "w":
        case "arrowup":
            setThrottle(Math.min(battle.rules.throttleLevels, currentThrottle() + 1));
            break;
        case "s":
        case "arrowdown":
            setThrottle(Math.max(0, currentThrottle() - 1));
            break;
        case " ":
        case "f":
            startCharge();
            break;
        case "[":
        case "-":
            changeRange(-1);
            break;
        case "]":
        case "=":
        case "+":
            changeRange(1);
            break;
        case "c":
            battle.lookYaw = 0;
            break;
        case "e":
            useAbility();
            break;
        case "m":
            setMuted(!isMuted());
            showSoundSetting();
            break;
        default:
            return;
    }
    event.preventDefault();
}

function onKeyUp(event) {
    if (!battle) {
        return;
    }
    const key = event.key.toLowerCase();
    if ((key === "a" || key === "arrowleft") && battle.rudder === -1) {
        setRudder(0);
    } else if ((key === "d" || key === "arrowright") && battle.rudder === 1) {
        setRudder(0);
    } else if (key === " " || key === "f") {
        releaseCharge();
    }
}

function setRudder(direction) {
    if (!battle || battle.rudder === direction) {
        return;
    }
    battle.rudder = direction;
    ui.rudderLeft.classList.toggle("active", direction === -1);
    ui.rudderRight.classList.toggle("active", direction === 1);
    if (battle.alive) {
        send({ type: "helm", rudder: direction });
    }
}

function setThrottle(level) {
    if (battle?.alive) {
        battle.throttleRequest = { level, at: performance.now() };
        send({ type: "throttle", level });
    }
}

// The throttle you asked for in the last second, which the server may not have
// confirmed yet, so pressing W twice quickly goes from STOP to FULL. Otherwise the
// throttle the server last confirmed for your ship.
function currentThrottle() {
    const request = battle?.throttleRequest;
    if (request && performance.now() - request.at < 1000) {
        return request.level;
    }
    return battle?.ships.get(battle.myShipId)?.throttle ?? 0;
}

function changeRange(step) {
    if (battle) {
        battle.rangeIndex = Math.max(0, Math.min(3, battle.rangeIndex + step));
    }
}

// ---- Aiming and firing ----
// The guns point where you're looking. The longer you hold fire, the farther the
// missile flies. Letting go fires it at that spot.

// Your ship's position (in km) and heading right now, or null if it's sunk.
function ownShipNow(now) {
    const ship = battle?.ships.get(battle.myShipId);
    if (!ship || !battle.projection) {
        return null;
    }
    const at = interpolate(ship, now);
    return { pos: battle.projection.toKm(at.lon, at.lat), heading: at.heading };
}

function gunBearingOf(own) {
    return (own.heading + battle.lookYaw + 360) % 360;
}

// Turn the view, and so the guns, toward a spot on the map.
function turnGunsToward(spot) {
    const own = ownShipNow(performance.now());
    if (own) {
        battle.lookYaw = ((bearing(own.pos, spot) - own.heading + 540) % 360) - 180;
    }
}

function chargeDistanceKm(now) {
    const fraction = Math.min(1, (now - battle.charge) / CHARGE_MS);
    return firingRangeKm() * (MIN_RANGE_FRACTION + (1 - MIN_RANGE_FRACTION) * fraction);
}

// How far your guns reach right now: farther with a heavy shell armed.
function firingRangeKm() {
    return (battle.heavyArmed ? battle.rules.heavyShellRangeMeters : battle.rules.gunRangeMeters) / 1000;
}

// Your ship's ability (E, or the ability button). Battleship: arm a heavy shell for the
// next shot. Destroyer: a torpedo along the way your guns point. Patrol boat: smoke.
function useAbility() {
    const now = performance.now();
    const own = battle?.alive && !battle.over ? ownShipNow(now) : null;
    if (!own || now < battle.abilityReadyAt) {
        return;
    }
    switch (battle.myClass) {
        case "battleship":
            battle.heavyArmed = !battle.heavyArmed;
            break;
        case "destroyer": {
            const target = landingSpot(own, battle.rules.torpedoRangeMeters / 1000);
            const spot = battle.projection.toLonLat(target.x, target.y);
            send({ type: "ability", at: [spot.lon, spot.lat] });
            battle.abilityReadyAt = now + 1000;   // until the server says exactly
            break;
        }
        case "patrol":
            send({ type: "ability" });
            battle.abilityReadyAt = now + 1000;
            break;
    }
}

// Where a missile lands if it flies `distance` km along the guns' bearing.
function landingSpot(own, distance) {
    const radians = (gunBearingOf(own) * Math.PI) / 180;
    return { x: own.pos.x + Math.sin(radians) * distance, y: own.pos.y + Math.cos(radians) * distance };
}

function startCharge() {
    const now = performance.now();
    if (!battle?.alive || battle.over || battle.charge !== null || now < battle.reloadUntil || !ownShipNow(now)) {
        return;
    }
    battle.charge = now;
}

function releaseCharge() {
    if (!battle || battle.charge === null) {
        return;
    }
    const now = performance.now();
    const distance = chargeDistanceKm(now);
    battle.charge = null;
    const own = ownShipNow(now);
    if (!own || !battle.alive || battle.over) {
        return;
    }
    const target = landingSpot(own, distance);
    const spot = battle.projection.toLonLat(target.x, target.y);
    send(battle.heavyArmed ? { type: "fire", at: [spot.lon, spot.lat], heavy: true } : { type: "fire", at: [spot.lon, spot.lat] });
    battle.heavyArmed = false;
    // Assume it fired. The server's shot message sets the exact reload time.
    battle.reloadUntil = now + (now < battle.ammoUntil ? battle.rules.reloadMs / 2 : battle.rules.reloadMs);
}

function cancelCharge() {
    if (battle) {
        battle.charge = null;
    }
}

// ---- Small helpers ----

// Keeps a phone's screen on during a battle, where the browser allows it. After sinking
// you only watch, and a phone that locks itself would drop the game. The browser lets go
// of the lock whenever the tab is hidden, so ask again when it's back.
let wakeLock = null;

async function keepScreenOn(on) {
    try {
        if (on && !wakeLock && document.visibilityState === "visible" && navigator.wakeLock) {
            wakeLock = await navigator.wakeLock.request("screen");
            wakeLock.addEventListener("release", () => (wakeLock = null));
        } else if (!on && wakeLock) {
            await wakeLock.release();
        }
    } catch {
        // Not allowed (battery saver, or an old browser): the screen dims as usual.
    }
}

document.addEventListener("visibilitychange", () => keepScreenOn(battle !== null && !ui.game.hidden));

// Plays a sound for something that happened at [lon, lat]: full volume at the ship the
// camera follows, fading to silence at about twice the gun range.
function soundAt(lonLat, loudness, play) {
    const listener = battle?.lastViewShip?.pos;
    if (!listener || !battle.projection || !lonLat) {
        play(loudness * 0.5);
        return;
    }
    const spot = battle.projection.toKm(lonLat[0], lonLat[1]);
    const fadeKm = (2 * battle.rules.gunRangeMeters) / 1000;
    play(loudness * Math.max(0, 1 - distanceKm(listener, spot) / fadeKm));
}

function showSoundSetting() {
    const off = isMuted();
    ui.soundToggle.textContent = off ? "Sound off" : "Sound on";
    ui.soundToggle.setAttribute("aria-pressed", String(!off));
}

// A short buzz on phones that can (Android). iPhones ignore it.
function buzz(pattern) {
    navigator.vibrate?.(pattern);
}

function portName(id) {
    return battle.ports.find(port => port.id === id)?.name ?? "port";
}

function showFeed(text) {
    const line = element("div", text);
    ui.feed.append(line);
    while (ui.feed.children.length > 4) {
        ui.feed.firstElementChild.remove();
    }
    setTimeout(() => line.remove(), 5000);
}

// Messages that matter whether or not a battle is on screen.
function showNotice(text) {
    if (ui.game.hidden) {
        ui.lobby.replaceChildren(element("p", text, "status"));
    } else {
        showFeed(text);
    }
}

function setText(node, text) {
    if (node.textContent !== text) {
        node.textContent = text;
    }
}

function formatSeconds(seconds) {
    return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}
