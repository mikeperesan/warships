import { QUERIES, HISTORY_SECONDS, watchStats, formatMs, withMs } from "./live-stats.js";

// The live stats page (stats.html): Objective 4's PostGIS timings from the running game,
// updated every second. Every number is also in the table, so the charts are extras.

const SVG = "http://www.w3.org/2000/svg";
const $ = id => document.getElementById(id);
const ui = { tiles: $("stat-tiles"), chart: $("tick-chart"), tooltip: $("tick-tooltip"), rows: $("query-rows"), status: $("stats-status") };
let latest = null;
let hoverIndex = null;   // which second the pointer is over on the tick chart, or null

watchStats(stats => {
    ui.status.textContent = stats ? "" : "Can't reach the game right now. Retrying…";
    if (stats) {
        latest = stats;
        render();
    }
});
window.addEventListener("resize", () => latest && render());
ui.chart.addEventListener("pointermove", event => {
    const series = latest?.queries.tick.history ?? [];
    const rect = ui.chart.getBoundingClientRect();
    const plot = plotArea(rect.width);
    const x = event.clientX - rect.left;
    // Seconds ago under the pointer, then which value that is (the newest is last).
    const ago = Math.round((1 - (x - plot.left) / plot.width) * (HISTORY_SECONDS - 1));
    const index = series.length - 1 - ago;
    hoverIndex = index >= 0 && index < series.length ? index : null;
    renderChart();
});
ui.chart.addEventListener("pointerleave", () => {
    hoverIndex = null;
    renderChart();
});

function render() {
    renderTiles();
    renderChart();
    renderTable();
}

function renderTiles() {
    const tick = latest.queries.tick;
    const tiles = [
        ["Captains playing", latest.players.toLocaleString(), "in port and at sea"],
        ["Ships at sea", latest.ships.toLocaleString(), "across all four seas"],
        ["Game tick", withMs(tick.averageMs), "average over the last second, of a 50 ms budget"],
        ["Dropped messages", latest.droppedMessages.toLocaleString(), "to slow browsers, since the app started"],
    ];
    ui.tiles.replaceChildren(...tiles.map(([label, value, note]) => {
        const tile = element("div", "", "tile");
        tile.append(element("span", label, "label"), element("strong", value, "value"), element("span", note, "note"));
        return tile;
    }));
}

// ---- The game tick over the last 2 minutes: one line, one axis. The window is always
// 2 minutes wide, with now on the right, so the line grows in from the right at first. ----

function plotArea(width) {
    return { left: 44, top: 12, width: Math.max(10, width - 44 - 16), height: 170 };
}

function renderChart() {
    if (!latest) {
        return;
    }
    const series = latest.queries.tick.history;
    const width = ui.chart.clientWidth;
    const plot = plotArea(width);
    const max = niceMax(Math.max(1, ...series.filter(v => v !== null)));
    const x = i => plot.left + plot.width * (1 - (series.length - 1 - i) / (HISTORY_SECONDS - 1));
    const y = v => plot.top + plot.height - (v / max) * plot.height;

    const svg = svgElement("svg", { width, height: plot.top + plot.height + 28, role: "img",
        "aria-label": `Game tick time over the last 2 minutes. Latest: ${withMs(series.at(-1))}.` });

    // Recessive gridlines with clean values.
    for (const value of [0, max / 2, max]) {
        svg.append(svgElement("line", { x1: plot.left, x2: plot.left + plot.width, y1: y(value), y2: y(value), class: "grid" }));
        svg.append(svgText(`${formatMs(value)} ms`, plot.left - 6, y(value) + 4, "axis right"));
    }
    svg.append(svgText("2 min ago", plot.left, plot.top + plot.height + 20, "axis"));
    svg.append(svgText("now", plot.left + plot.width, plot.top + plot.height + 20, "axis right"));

    // The line, with gaps where a second has no value, a faint wash under it, and a dot at the end.
    const points = series.map((v, i) => (v === null ? null : [x(i), y(v)]));
    const line = pathFor(points);
    if (line) {
        const area = points.filter(Boolean);
        svg.append(svgElement("path", {
            d: `M${area[0][0]},${y(0)} ${area.map(([px, py]) => `L${px},${py}`).join(" ")} L${area.at(-1)[0]},${y(0)}Z`,
            class: "wash",
        }));
        svg.append(svgElement("path", { d: line, class: "line" }));
        const [ex, ey] = area.at(-1);
        svg.append(svgElement("circle", { cx: ex, cy: ey, r: 4, class: "end" }));
    }

    // Crosshair and readout for the second under the pointer.
    ui.tooltip.hidden = hoverIndex === null || series[hoverIndex] === undefined;
    if (!ui.tooltip.hidden) {
        const hx = x(hoverIndex);
        svg.append(svgElement("line", { x1: hx, x2: hx, y1: plot.top, y2: plot.top + plot.height, class: "crosshair" }));
        const ago = series.length - 1 - hoverIndex;
        ui.tooltip.replaceChildren(
            element("strong", withMs(series[hoverIndex])),
            element("span", ago === 0 ? "now" : `${ago} s ago`));
        ui.tooltip.style.left = `${Math.min(hx + 12, width - 110)}px`;
    }
    ui.chart.replaceChildren(svg);
}

// ---- One row per PostGIS query, each with its own small chart of the last 2 minutes ----

function renderTable() {
    ui.rows.replaceChildren(...QUERIES.filter(query => query.key !== "tick").map(query => {
        const q = latest.queries[query.key];
        const row = document.createElement("tr");
        const name = element("th", "");
        name.scope = "row";
        const label = element("div", "", "query-name");
        label.append(element("strong", query.name), element("span", query.when, "note"));
        name.append(label);
        row.append(
            name,
            element("td", q.count.toLocaleString(), "number"),
            element("td", q.perSecond === null ? "–" : q.perSecond.toFixed(1), "number"),
            element("td", withMs(q.averageMs), "number"),
            element("td", q.count ? withMs(q.sinceStartMs) : "–", "number"),
            element("td", q.count ? withMs(q.maxMs) : "–", "number"),
            sparklineCell(q.history, query.name));
        return row;
    }));
}

function sparklineCell(series, name) {
    const cell = document.createElement("td");
    const width = 140, height = 30;
    const values = series.filter(v => v !== null);
    const svg = svgElement("svg", { width, height, role: "img",
        "aria-label": values.length ? `${name}: last 2 minutes` : `${name}: hasn't run in the last 2 minutes` });
    if (values.length) {
        const max = Math.max(...values) || 1;
        const points = series.map((v, i) => v === null ? null
            : [2 + (width - 4) * (1 - (series.length - 1 - i) / (HISTORY_SECONDS - 1)), height - 3 - (v / max) * (height - 6)]);
        svg.append(svgElement("path", { d: pathFor(points), class: "line thin" }));
        const last = points.filter(Boolean).at(-1);
        svg.append(svgElement("circle", { cx: last[0], cy: last[1], r: 2.5, class: "end" }));
    }
    cell.append(svg);
    return cell;
}

// ---- Small helpers ----

// An SVG path through the points, broken wherever a point is null.
function pathFor(points) {
    let d = "";
    let pen = false;
    for (const point of points) {
        if (!point) {
            pen = false;
            continue;
        }
        d += `${pen ? "L" : "M"}${point[0].toFixed(1)},${point[1].toFixed(1)} `;
        pen = true;
    }
    return d.trim();
}

// Rounds a maximum up to 1, 2 or 5 times a power of ten, so the gridlines read cleanly.
function niceMax(value) {
    const power = 10 ** Math.floor(Math.log10(value));
    return [1, 2, 5, 10].map(step => step * power).find(step => step >= value);
}

function svgElement(tag, attributes) {
    const node = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) {
        node.setAttribute(name, value);
    }
    return node;
}

function svgText(text, x, y, className) {
    const node = svgElement("text", { x, y, class: className });
    node.textContent = text;
    return node;
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) {
        node.className = className;
    }
    return node;
}
