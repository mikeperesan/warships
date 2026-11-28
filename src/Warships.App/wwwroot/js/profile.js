import { RANKS, meritOf, rankFor } from "./ranks.js";

// A captain's profile page: /profile.html?u=<username>, or your own without ?u=.
// Every number comes from /api/profile, which reads the battles the game saves.
// Names and seas are shown with textContent, never as HTML.

const root = document.getElementById("profile");
start();

async function start() {
    let username = new URLSearchParams(location.search).get("u");
    const me = (await fetch("/api/me").then(r => r.json()).catch(() => ({}))).username ?? null;
    username ??= me;
    if (!username) {
        root.replaceChildren(element("p", "Log in to see your record, or open a captain from the leaderboard.", "status"));
        return;
    }
    const response = await fetch(`/api/profile/${encodeURIComponent(username)}`);
    const profile = response.ok ? await response.json() : { battles: 0 };
    if (profile.battles === 0) {
        const mine = me && username.toLowerCase() === me.toLowerCase();
        root.replaceChildren(
            element("h1", username),
            element("p", mine ? "No battles yet. Your record starts after your first battle." : "No battles yet for this captain.", "status"));
        document.title = `Warships · ${username}`;
        return;
    }
    document.title = `Warships · ${profile.username}`;
    root.replaceChildren(...render(profile, me));
}

function render(profile, me) {
    const merit = meritOf(profile);
    const rank = rankFor(merit);
    const mine = me && profile.username.toLowerCase() === me.toLowerCase();

    // Rank: insignia, title, and the way to the next one.
    const header = element("header", "", "profile-header");
    const insignia = element("div", "", "insignia");
    insignia.setAttribute("aria-hidden", "true");
    for (let i = 0; i < RANKS.length - 1; i++) {
        insignia.append(element("span", "", i < rank.index ? "stripe earned" : "stripe"));
    }
    const titles = element("div", "", "profile-titles");
    titles.append(
        element("span", rank.current.title, "rank-title"),
        element("h1", profile.username),
        element("span", mine ? "Your record" : `Fighting since ${formatDate(profile.firstBattle)}`, "status"));
    header.append(insignia, titles);

    const progress = element("div", "", "rank-progress");
    const bar = element("div", "", "meter");
    const fill = element("div", "");
    fill.style.width = `${Math.round(rank.progress * 100)}%`;
    bar.append(fill);
    progress.append(
        bar,
        element("span", rank.next
            ? `${merit} merit · ${rank.next.merit - merit} more to ${rank.next.title}`
            : `${merit} merit · the highest rank`, "status"));

    // Career totals.
    const tiles = element("div", "", "profile-tiles");
    for (const [label, value] of [
        ["Battles", profile.battles],
        ["Ships sunk", profile.sunk],
        ["Hits", profile.hits],
        ["Missiles fired", profile.shots],
        ["Seas ruled", profile.victories],
        ["Favorite ship", profile.favoriteShip ?? "–"],
    ]) {
        const tile = element("div", "", "profile-tile");
        tile.append(element("span", label, "label"), element("strong", String(value)));
        tiles.append(tile);
    }

    // The last 10 battles.
    const table = element("table", "", "profile-table");
    const head = element("tr", "");
    for (const [text, className] of [["When", ""], ["Sea", ""], ["Ship", ""], ["Sunk", "number"], ["Hits", "number"], ["Fired", "number"], ["Length", "number"]]) {
        const th = element("th", text, className);
        th.scope = "col";
        head.append(th);
    }
    const thead = element("thead", "");
    thead.append(head);
    const tbody = element("tbody", "");
    for (const battle of profile.recent) {
        const tr = element("tr", "");
        const sea = element("td", battle.sea);
        if (battle.victories > 0) {
            sea.append(" ", element("span", "Ruled it", "chip"));
        }
        tr.append(
            element("td", timeAgo(battle.ended)),
            sea,
            element("td", battle.ship ?? "–"),
            element("td", String(battle.sunk), "number"),
            element("td", String(battle.hits), "number"),
            element("td", String(battle.shots), "number"),
            element("td", formatLength(battle.seconds), "number"));
        tbody.append(tr);
    }
    table.append(thead, tbody);
    const wrap = element("div", "", "table-scroll");
    wrap.append(table);

    const ladder = element("p", `Ranks: ${RANKS.map(r => `${r.title} (${r.merit})`).join(" · ")}. Merit is ships sunk, plus 3 each time your team rules a sea.`, "status rank-ladder");

    return [header, progress, tiles, element("h2", "Recent battles"), wrap, ladder];
}

function timeAgo(iso) {
    const minutes = Math.round((Date.now() - new Date(iso)) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
    return formatDate(iso);
}

function formatDate(iso) {
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function formatLength(seconds) {
    return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}
