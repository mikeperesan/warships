// The leaderboard on the home page: the best captains by ships sunk, then hits, from
// every finished battle. Shown to everyone, logged in or not. It refreshes itself every
// 30 seconds while it's on screen, so it's up to date when you're back in port.

const PERIODS = [["day", "Last 24 hours"], ["all", "All time"]];

export function showLeaderboard(section, me) {
    let period = "day";
    const tabs = {};
    const header = element("div", "", "leaderboard-header");
    header.append(element("h2", "Leaderboard"));
    const tabRow = element("div", "", "leaderboard-tabs");
    for (const [key, label] of PERIODS) {
        const tab = element("button", label);
        tab.type = "button";
        tab.addEventListener("click", () => {
            period = key;
            load();
        });
        tabs[key] = tab;
        tabRow.append(tab);
    }
    header.append(tabRow);
    const body = element("div", "", "leaderboard-body");
    section.replaceChildren(header, body);

    async function load() {
        for (const [key, tab] of Object.entries(tabs)) {
            tab.classList.toggle("active", key === period);
            tab.setAttribute("aria-pressed", String(key === period));
        }
        try {
            const rows = await fetch(`/api/leaderboard?period=${period}`).then(response => response.json());
            body.replaceChildren(rows.length ? table(rows, me) : element("p", "No battles yet. Be the first!", "status"));
        } catch {
            body.replaceChildren(element("p", "The leaderboard isn't available right now.", "status"));
        }
    }

    load();
    // Back from a battle (game.js): show the new results right away.
    window.addEventListener("warships:port", load);
    setInterval(() => {
        // Only while someone can see it: not while a battle covers the page or the tab is hidden.
        if (section.offsetParent !== null && document.visibilityState === "visible") {
            load();
        }
    }, 30000);
}

function table(rows, me) {
    const result = element("table", "", "leaderboard-table");
    const head = element("tr", "");
    for (const [text, className] of [["#", "number"], ["Captain", ""], ["Ships sunk", "number"], ["Hits", "number"], ["Battles", "number"]]) {
        const th = element("th", text, className);
        th.scope = "col";
        head.append(th);
    }
    const thead = element("thead", "");
    thead.append(head);
    const tbody = element("tbody", "");
    rows.forEach((row, i) => {
        const mine = me && row.username.toLowerCase() === me.toLowerCase();
        const tr = element("tr", "", mine ? "me" : "");
        // The name opens that captain's profile page.
        const name = element("td", "");
        const link = element("a", mine ? `${row.username} (you)` : row.username);
        link.href = `/profile.html?u=${encodeURIComponent(row.username)}`;
        name.append(link);
        tr.append(
            element("td", String(i + 1), "number"),
            name,
            element("td", row.sunk.toLocaleString(), "number"),
            element("td", row.hits.toLocaleString(), "number"),
            element("td", row.battles.toLocaleString(), "number"));
        tbody.append(tr);
    });
    result.append(thead, tbody);
    return result;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}
