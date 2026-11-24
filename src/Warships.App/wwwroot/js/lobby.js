// The lobby: the list of seas, then one sea's teams in port, where you pick a team and a
// ship. Built with createElement and textContent, so usernames are never treated as HTML.
export class Lobby {
    constructor(element, actions) {
        this.element = element;
        this.actions = actions;   // { watch(seaId | null), join(seaId, teamId | null, shipClass), leave() }
        this.countdowns = [];     // { span, teamId, endsAt }
        this.shown = null;        // what's on screen, so unchanged updates don't rebuild it
        setInterval(() => this.updateCountdowns(), 250);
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

    showSeas(seas) {
        if (this.unchanged({ seas })) {
            return;
        }
        this.countdowns = [];
        const list = element("div", "", "sea-list");
        for (const sea of seas) {
            const button = element("button", `${sea.name} · ${sea.atSea} at sea, ${sea.inPort} in port`);
            button.type = "button";
            button.addEventListener("click", () => this.actions.watch(sea.id));
            list.append(button);
        }
        this.element.replaceChildren(
            element("h2", "Choose a sea"),
            element("p", "Each team has a battleship, a destroyer and a patrol boat, with one captain each.", "status"),
            list);
    }

    showSea(message) {
        const { sea, teams, classes, myTeam, myShip, atSea } = message;
        const inTeam = myTeam !== null;
        const now = performance.now();

        // Countdowns tick on their own, so they don't count as a change.
        const visible = { sea, myTeam, myShip, atSea, teams: teams.map(({ id, name, crew }) => ({ id, name, crew })) };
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

        const parts = [back, element("h2", sea.name), element("p", `${atSea} ${atSea === 1 ? "captain" : "captains"} at sea right now.`, "status")];

        if (inTeam) {
            const mine = teams.find(team => team.id === myTeam);
            const shipName = classes.find(c => c.id === myShip)?.name ?? myShip;
            const note = element("div", "", "my-team");
            const countdown = element("span", "");
            note.append(
                element("p", `You're the ${shipName} captain on ${mine?.name ?? "your team"}.`),
                element("p", "", "status"));
            note.lastChild.append("Setting sail in ", countdown, ", or as soon as all three ships have captains.");
            if (mine) {
                this.countdowns.push({ span: countdown, teamId: mine.id, endsAt: now + mine.launchInMs });
            } else {
                countdown.textContent = "a moment";
            }
            const leave = element("button", "Leave team");
            leave.type = "button";
            leave.addEventListener("click", () => this.actions.leave());
            note.append(leave);
            parts.push(note);
        }

        parts.push(element("h3", "Teams in port"));
        if (teams.length === 0) {
            parts.push(element("p", "No teams in port. Start one below.", "status"));
        }
        for (const team of teams) {
            parts.push(this.teamCard(sea, team, classes, inTeam, myTeam, now));
        }

        if (!inTeam) {
            parts.push(element("h3", "Start a new team"));
            const choices = element("div", "", "class-choices");
            for (const shipClass of classes) {
                const button = element("button", `${shipClass.name}: ${describe(shipClass)}`);
                button.type = "button";
                button.addEventListener("click", () => this.actions.join(sea.id, null, shipClass.id));
                choices.append(button);
            }
            parts.push(choices);
        }

        this.element.replaceChildren(...parts);
    }

    teamCard(sea, team, classes, inTeam, myTeam, now) {
        const card = element("div", "", "team-card");
        if (team.id === myTeam) {
            card.classList.add("mine");
        }
        const countdown = element("span", "");
        this.countdowns.push({ span: countdown, teamId: team.id, endsAt: now + team.launchInMs });
        const heading = element("div", "", "team-heading");
        heading.append(element("strong", team.name), " · sets sail in ", countdown);
        card.append(heading);

        for (const shipClass of classes) {
            const row = element("div", "", "team-slot");
            row.append(element("span", `${shipClass.name} (${describe(shipClass)})`));
            const captain = team.crew[shipClass.id];
            if (captain) {
                row.append(element("span", captain, "captain"));
            } else {
                const join = element("button", "Join");
                join.type = "button";
                join.disabled = inTeam;
                join.addEventListener("click", () => this.actions.join(sea.id, team.id, shipClass.id));
                row.append(join);
            }
            card.append(row);
        }
        return card;
    }

    updateCountdowns() {
        const now = performance.now();
        for (const { span, endsAt } of this.countdowns) {
            const seconds = Math.max(0, Math.ceil((endsAt - now) / 1000));
            span.textContent = seconds > 0 ? `${seconds} s` : "a moment";
        }
    }
}

function describe(shipClass) {
    const speed = shipClass.speed < 1 ? "slow" : shipClass.speed > 1 ? "fast" : "medium speed";
    return `${speed}, sinks after ${shipClass.health} ${shipClass.health === 1 ? "hit" : "hits"}`;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}
