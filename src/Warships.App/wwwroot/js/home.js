import { startGame } from "./game.js";
import { Globe } from "./globe.js";
import { showLeaderboard } from "./leaderboard.js";
import { meritOf, rankFor } from "./ranks.js";

// The home page: a spinning globe with the four seas, and either the lobby (logged in)
// or links to log in and register.
async function start() {
    const globe = await makeGlobe();
    const account = document.getElementById("account");
    const lobby = document.getElementById("lobby");

    // The login token is in an HttpOnly cookie that this script can't read, so ask the app.
    const response = await fetch("/api/me");
    const me = await response.json();
    showLeaderboard(document.getElementById("leaderboard"), me.username);

    // textContent and createElement never treat the username as HTML.
    if (me.username) {
        // Your rank and name, linking to your record. Everyone starts as an Ensign.
        const title = element("span", "Ensign ");
        const profile = link("/profile.html", "");
        profile.append(title, element("strong", me.username));
        account.append(profile, " · ", link("/logout", "Log out"));
        const showRank = () => fetch(`/api/profile/${encodeURIComponent(me.username)}`)
            .then(response => (response.ok ? response.json() : null))
            .then(record => {
                if (record?.battles > 0) {
                    title.textContent = `${rankFor(meritOf(record)).current.title} `;
                }
            })
            .catch(() => {});
        showRank();
        // Back from a battle (game.js): the rank may have gone up.
        window.addEventListener("warships:port", showRank);
        startGame(globe);
    } else {
        const actions = element("div", "", "cta");
        actions.append(link("/login", "Log in", "button primary"), link("/register", "Create an account", "button"));
        lobby.replaceChildren(
            element("h2", "Choose your sea"),
            element("p", "Log in to pick one of four real seas, join a team of three captains and set sail.", "status"),
            actions);
    }
}

// The globe needs WebGL and the map data. Without them the page still works, just without it.
async function makeGlobe() {
    const panel = document.getElementById("globe-panel");
    try {
        const [worldLand, seaOutlines] = await Promise.all([
            fetch("/data/world-land.json").then(r => r.json()),
            fetch("/api/seas/outlines").then(r => r.json()),
        ]);
        const globe = new Globe(document.getElementById("globe"), document.getElementById("globe-label"), worldLand, seaOutlines);
        globe.seaOutlines = seaOutlines;
        return globe;
    } catch (error) {
        console.warn("Globe unavailable:", error);
        panel.hidden = true;
        return null;
    }
}

function link(href, text, className) {
    const a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    if (className) {
        a.className = className;
    }
    return a;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}

start();
