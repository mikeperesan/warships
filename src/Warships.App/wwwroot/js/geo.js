// Map math and map symbols shared by the 3D view, the radar and the big screen.

const KM_PER_DEGREE = 111.32;

// Turns longitude/latitude into flat kilometers around a sea's center (x = east,
// y = north), and back. Accurate enough at the size of a sea.
export class Projection {
    constructor([minLon, minLat, maxLon, maxLat]) {
        this.lon0 = (minLon + maxLon) / 2;
        this.lat0 = (minLat + maxLat) / 2;
        this.cos = Math.cos((this.lat0 * Math.PI) / 180);
        const corner = this.toKm(maxLon, maxLat);
        this.halfWidthKm = corner.x;
        this.halfHeightKm = corner.y;
    }

    toKm(lon, lat) {
        return { x: (lon - this.lon0) * this.cos * KM_PER_DEGREE, y: (lat - this.lat0) * KM_PER_DEGREE };
    }

    toLonLat(x, y) {
        return { lon: this.lon0 + x / (this.cos * KM_PER_DEGREE), lat: this.lat0 + y / KM_PER_DEGREE };
    }
}

// Calls back with every polygon in some GeoJSON (a geometry, a feature, or a whole
// collection of features). Each polygon is a list of rings: [[lon, lat], ...].
export function forEachPolygon(geometry, polygon) {
    if (!geometry) {
        return;
    }
    switch (geometry.type) {
        case "FeatureCollection":
            geometry.features.forEach(feature => forEachPolygon(feature.geometry, polygon));
            break;
        case "Feature":
            forEachPolygon(geometry.geometry, polygon);
            break;
        case "Polygon":
            polygon(geometry.coordinates);
            break;
        case "MultiPolygon":
            geometry.coordinates.forEach(polygon);
            break;
        case "GeometryCollection":
            geometry.geometries.forEach(part => forEachPolygon(part, polygon));
            break;
    }
}

// Compass bearing in degrees from one km point to another (0 = north, 90 = east).
export function bearing(from, to) {
    const degrees = (Math.atan2(to.x - from.x, to.y - from.y) * 180) / Math.PI;
    return (degrees + 360) % 360;
}

export function distanceKm(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
}

// Shortest way to blend two compass headings.
export function lerpHeading(from, to, t) {
    const delta = ((to - from + 540) % 360) - 180;
    return (from + delta * t + 360) % 360;
}

// Colors for enemy teams (by team color index). Your own team is always green.
export const FRIENDLY_COLOR = "#6be585";
const TEAM_COLORS = ["#ff5a4e", "#ffb238", "#c86bfa", "#ff7eb6", "#5b8def", "#f2f2f2", "#ff9f68", "#b388ff"];

export function teamColor(colorIndex) {
    return TEAM_COLORS[colorIndex % TEAM_COLORS.length];
}

// Supply crates: what each kind is called, what it does, and its color on the radar, in 3D
// and on the big screen. The server decides the rules (Balance.cs).
export const CRATES = {
    repair: { name: "Repair kit", does: "one hit mended", color: "#6be585" },
    ammo: { name: "Ammunition", does: "guns reload twice as fast", color: "#ffd166" },
    coal: { name: "Coal", does: "half again as fast", color: "#ff8c5a" },
};

// Harbors, where stopped ships repair.
export const PORT_COLOR = "#7fd8ff";

// A small anchor at (x, y) on a 2D canvas, `size` pixels tall, in the current stroke style.
export function drawAnchor(c, x, y, size) {
    const s = size / 2;
    c.beginPath();
    c.arc(x, y - s * 0.75, s * 0.22, 0, 2 * Math.PI);   // the ring at the top
    c.moveTo(x, y - s * 0.53);
    c.lineTo(x, y + s * 0.85);                          // the shank
    c.moveTo(x - s * 0.4, y - s * 0.25);
    c.lineTo(x + s * 0.4, y - s * 0.25);                // the stock
    c.moveTo(x - s * 0.8, y + s * 0.2);
    c.quadraticCurveTo(x - s * 0.65, y + s * 0.9, x, y + s * 0.85);
    c.quadraticCurveTo(x + s * 0.65, y + s * 0.9, x + s * 0.8, y + s * 0.2);   // the arms
    c.stroke();
}

// A supply crate on a 2D canvas: a diamond in the crate's color.
export function drawCrate(c, x, y, size, kind) {
    c.beginPath();
    c.moveTo(x, y - size);
    c.lineTo(x + size, y);
    c.lineTo(x, y + size);
    c.lineTo(x - size, y);
    c.closePath();
    c.fillStyle = CRATES[kind]?.color ?? "#ffffff";
    c.fill();
    c.lineWidth = 1.5;
    c.strokeStyle = "#06141f";
    c.stroke();
}
