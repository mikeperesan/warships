import { teamColor } from "./geo.js";

// The lobby: the list of seas, then one sea's teams in port, where you pick a team and a
// ship. Built with createElement and textContent, so usernames are never treated as HTML.
// The globe (if the browser can draw it) turns to whichever sea you point at or pick.
export class Lobby {
    constructor(element, actions, globe) {
        this.element = element;
        this.actions = actions;   // { watch(seaId | null), join(seaId, teamId | null, shipClass), quickPlay(), nameTeam(name), leave() }
        this.globe = globe;
        this.countdowns = [];     // { teamId, endsAt, total, text, bar }
        this.shown = null;        // what's on screen, so unchanged updates don't rebuild it
        this.seaAreas = new Map();
        setInterval(() => this.updateCountdowns(), 200);
    }

    // Sea sizes for the cards, from the globe's outline data.
    setSeaAreas(outlines) {
        for (const feature of outlines.features) {
            this.seaAreas.set(feature.properties.id, feature.properties.areaKm2);
        }
    }

    // The server sends the lobby every second. Rebuilding the buttons each time could
    // swallow a click, so only rebuild when something visible actually changed.
    unchanged(content) {
        const key = JSON.stringify(content);
        if (key === this.shown) {
            return true;
        }
        this.shown = key;
        return false;
    }

 // eventSea: the sea Quick Play sends everyone to on presentation day, or null.
 showSeas(seas, eventSea) {
     if (this.globe) {
         this.globe.onPick = seaId => this.actions.watch(seaId);
     }
     if (this.unchanged({ seas, eventSea })) {
            return;
        }
        this.countdowns = [];
        if (this.mode !== "seas") {
            this.mode = "seas";
            this.globe?.focus(null);   // back from a sea: let the globe drift again
        }

        const list = element("div", "", "sea-list");
        for (const sea of seas) {
            const card = element("button", "", "sea-card");
            card.type = "button";
            const area = this.seaAreas.get(sea.id);
            card.append(
                element("span", sea.name, "sea-name"),
                element("span", area ? `${(area / 1e6).toFixed(1)} million km²` : "", "sea-area"),
                pills([[`${sea.atSea} at sea`, sea.atSea > 0], [`${sea.inPort} in port`, sea.inPort > 0]]));
            card.addEventListener("click", () => this.actions.watch(sea.id));
            // Pointing at a sea turns the globe to it.
            for (const enter of ["mouseenter", "focus"]) {
                card.addEventListener(enter, () => this.globe?.focus(sea.id));
            }
            for (const leave of ["mouseleave", "blur"]) {
                card.addEventListener(leave, () => this.globe?.focus(null));
            }
            list.append(card);
        }
     this.element.replaceChildren(
         this.quickPlayButton(seas, eventSea),
         element("h2", "Or choose a sea"),
         element("p", "Every team has a battleship, a destroyer and a patrol boat, each with its own captain.", "status"),
         list);
 }

 // One tap to play: the server picks the sea, the team and a free ship.
 quickPlayButton(seas, eventSea) {
     const button = element("button", "", "quick-play");
     button.type = "button";
     const where = seas.find(sea => sea.id === eventSea)?.name;
     button.append(
         element("strong", "Quick Play"),
         element("span", where ? `Join the battle in the ${where}` : "Join the busiest battle", "quick-play-where"));
     button.addEventListener("click", () => this.actions.quickPlay());
     return button;
 }

    showSea(message) {
        // Don't rebuild the page under someone typing a team name: show the latest view
        // as soon as they're done.
        if (this.nameInput && document.activeElement === this.nameInput) {
            this.pendingSea = message;
            return;
        }
        const { sea, teams, classes, myTeam, myShip, atSea, countdownMs, canNameTeam } = message;
        const inTeam = myTeam !== null;
        if (!inTeam) {
            this.draftName = null;
            this.lastNameProblem = null;
        }
        const now = performance.now();
        this.mode = "sea";
        this.globe?.focus(sea.id);
        if (this.globe) {
            this.globe.onPick = null;   // stay on this sea until you go back
        }

        // Countdowns tick on their own, so they don't count as a change.
        const visible = { sea, myTeam, myShip, atSea, canNameTeam, teams: teams.map(({ id, name, crew }) => ({ id, name, crew })) };
        if (this.unchanged(visible)) {
            for (const countdown of this.countdowns) {
                const team = teams.find(t => t.id === countdown.teamId);
                if (team) {
                    countdown.endsAt = now + team.launchInMs;
                }
            }
            return;
        }
        this.countdowns = [];

        const back = element("button", "← All seas", "link");
        back.type = "button";
        back.disabled = inTeam;
        back.addEventListener("click", () => this.actions.watch(null));

        const parts = [
            back,
            element("h2", sea.name),
            pills([[`${atSea} ${atSea === 1 ? "captain" : "captains"} at sea`, atSea > 0]]),
        ];

        if (inTeam) {
            const mine = teams.find(team => team.id === myTeam);
            const shipName = classes.find(c => c.id === myShip)?.name ?? myShip;
            const panel = element("div", "", "my-team");
            panel.append(
                element("strong", `You're the ${shipName} captain on ${mine?.name ?? "your team"}.`),
                element("span", "Setting sail when all three ships have captains, or when the countdown ends.", "status"));
            if (mine) {
                panel.append(this.countdown(mine, countdownMs, now));
            }
            if (canNameTeam) {
                panel.append(this.nameForm());
            }
            const leave = element("button", "Leave team");
            leave.type = "button";
            leave.addEventListener("click", () => this.actions.leave());
            panel.append(leave);
            parts.push(panel);
        }

        parts.push(element("h3", "Teams in port"));
        if (teams.length === 0) {
            parts.push(element("p", "No teams in port yet. Start one below and others can join you.", "status"));
        }
        const grid = element("div", "", "team-grid");
        for (const team of teams) {
            grid.append(this.teamCard(sea, team, classes, inTeam, myTeam, countdownMs, now));
        }
        parts.push(grid);

        if (!inTeam) {
            parts.push(element("h3", "Start a new team"));
            const choices = element("div", "", "class-grid");
            for (const shipClass of classes) {
                const card = element("div", "", "class-card");
                const start = element("button", "Choose");
                start.setAttribute("aria-label", `Start a new team as the ${shipClass.name} captain`);
                start.type = "button";
                start.addEventListener("click", () => this.actions.join(sea.id, null, shipClass.id));
                card.append(shipIcon(shipClass.id), element("strong", shipClass.name), shipStats(shipClass), start);
                choices.append(card);
            }
            parts.push(choices);
        }

        this.element.replaceChildren(...parts);
    }

    teamCard(sea, team, classes, inTeam, myTeam, countdownMs, now) {
        const card = element("div", "", "team-card");
        card.style.setProperty("--team-color", teamColor(team.color));
        if (team.id === myTeam) {
            card.classList.add("mine");
        }
        const heading = element("div", "", "team-heading");
        heading.append(element("span", "", "team-dot"), element("strong", team.name));
        card.append(heading, this.countdown(team, countdownMs, now));

        for (const shipClass of classes) {
            const slot = element("div", "", "team-slot");
            const about = element("div", "", "slot-about");
            about.append(element("span", shipClass.name, "slot-class"), shipStats(shipClass));
            slot.append(shipIcon(shipClass.id), about);
            const captain = team.crew[shipClass.id];
            if (captain) {
                slot.append(element("span", captain, "captain"));
            } else {
                const join = element("button", "Join");
                join.type = "button";
                join.disabled = inTeam;
                join.addEventListener("click", () => this.actions.join(sea.id, team.id, shipClass.id));
                slot.append(join);
            }
            card.append(slot);
        }
        return card;
    }

    // "Sets sail in 42 s" with a bar that empties as the countdown runs.
    // The captain who started the team can name it while it's in port. The server checks
    // the rules and says why if it refuses a name.
    nameForm() {
        const form = element("form", "", "team-name-form");
        const input = document.createElement("input");
        input.id = "team-name-input";
        input.maxLength = 20;
        input.minLength = 2;
        input.required = true;
        input.autocomplete = "off";
        input.placeholder = "Name your team";
        input.value = this.draftName ?? "";
        input.setAttribute("aria-label", "Team name");
        input.addEventListener("input", () => (this.draftName = input.value));
        // Wait a moment after leaving the box, so a click on "Name team" still lands.
        input.addEventListener("blur", () => setTimeout(() => this.showPendingSea(), 250));
        const save = element("button", "Name team");
        save.type = "submit";
        this.nameProblem = element("p", this.lastNameProblem ?? "", "error team-name-problem");
        this.nameProblem.hidden = !this.lastNameProblem;
        form.addEventListener("submit", event => {
            event.preventDefault();
            this.actions.nameTeam(input.value);
            input.blur();
        });
        this.nameInput = input;
        form.append(input, save, this.nameProblem);
        return form;
    }

    // The server's answer to a new team name.
    teamNameResult(result) {
        this.lastNameProblem = result.ok ? null : result.problem;
        if (result.ok) {
            this.draftName = null;
            if (this.nameInput && document.activeElement !== this.nameInput) {
                this.nameInput.value = "";
            }
        }
        if (this.nameProblem) {
            this.nameProblem.textContent = this.lastNameProblem ?? "";
            this.nameProblem.hidden = !this.lastNameProblem;
        }
    }

    showPendingSea() {
        if (this.pendingSea && document.activeElement !== this.nameInput) {
            const message = this.pendingSea;
            this.pendingSea = null;
            this.showSea(message);
        }
    }

    countdown(team, countdownMs, now) {
        const wrapper = element("div", "", "countdown");
        const text = element("span", "");
        const track = element("div", "", "countdown-track");
        const bar = element("div", "", "countdown-bar");
        track.append(bar);
        wrapper.append(text, track);
        this.countdowns.push({ teamId: team.id, endsAt: now + team.launchInMs, total: countdownMs, text, bar });
        this.updateCountdowns();
        return wrapper;
    }

    updateCountdowns() {
        const now = performance.now();
        for (const { endsAt, total, text, bar } of this.countdowns) {
            const left = Math.max(0, endsAt - now);
            const seconds = Math.ceil(left / 1000);
            text.textContent = seconds > 0 ? `Sets sail in ${seconds} s` : "Setting sail…";
            bar.style.width = `${(left / total) * 100}%`;
        }
    }
}

// Little rounded labels, lit up when the count isn't zero.
function pills(items) {
    const row = element("span", "", "pills");
    for (const [text, active] of items) {
        row.append(element("span", text, active ? "pill active" : "pill"));
    }
    return row;
}

// Speed and armor (hits it can take) as small bars.
function shipStats(shipClass) {
    const stats = element("span", "", "ship-stats");
    stats.append(statBar("Speed", shipClass.speed / 1.4), statBar("Armor", shipClass.health / 3));
    stats.title = `${shipClass.speed < 1 ? "Slow" : shipClass.speed > 1 ? "Fast" : "Medium speed"}, sinks after ${shipClass.health} ${shipClass.health === 1 ? "hit" : "hits"}`;
    return stats;
}

function statBar(label, fraction) {
    const stat = element("span", "", "stat");
    const track = element("span", "", "stat-track");
    const fill = element("span", "", "stat-fill");
    fill.style.width = `${Math.round(fraction * 100)}%`;
    track.append(fill);
    stat.append(element("span", label, "stat-label"), track);
    return stat;
}

// Side views of the three ships, bow to the right.
const SHIP_SHAPES = {
    battleship: "M3 24h114l-9 10H13z M40 13h30v11H40z M50 4h9v9h-9z M74 15h6v9h-6z M14 18h18v6H14z M84 18h18v6H84z M100 20h14v2H100z M2 20h12v2H2z",
    destroyer: "M6 24h108l-11 10H16z M48 14h22v10H48z M56 6h6v8h-6z M34 16h6v8h-6z M84 19h14v5H84z M98 21h12v2H98z",
    patrol: "M20 25h84l-9 9H29z M46 16h26v9H46z M54 9h8v7h-8z M80 21h11v4H80z M91 22h9v2h-9z",
};

function shipIcon(classId) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 120 36");
    svg.setAttribute("class", "ship-icon");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", SHIP_SHAPES[classId] ?? SHIP_SHAPES.destroyer);
    svg.append(path);
    return svg;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}
