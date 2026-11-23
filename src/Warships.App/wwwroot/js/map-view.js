// Draws a sea and everything in it on a canvas.
// Longitude/latitude are projected with a simple equirectangular projection centered on
// the sea (x = longitude × cos(middle latitude), y = −latitude), which looks right at sea scale.

const METERS_PER_DEGREE = 111_320;

const COLORS = {
    outside: "#06141f",
    water: "#1b5a80",
    land: "#cdbb8a",
    coast: "#8a7a52",
    mine: "#ffd166",
    enemy: "#ff6b6b",
    text: "#e8f1f7",
    textOutline: "rgba(6, 20, 31, 0.85)",
};

export class MapView {
    constructor(canvas, map) {
        this.canvas = canvas;
        this.context = canvas.getContext("2d");
        this.bbox = map.bbox;
        const [, minLat, , maxLat] = map.bbox;
        this.cosLat = Math.cos(((minLat + maxLat) / 2) * Math.PI / 180);
        this.water = toPath(map.water, this.cosLat);
        this.land = toPath(map.land, this.cosLat);
        this.closeUp = true;
        this.scale = 1;
        this.offsetX = 0;
        this.offsetY = 0;
    }

    // Screen position (CSS pixels) of a longitude/latitude, and back again.
    toScreen(lon, lat) {
        return { x: lon * this.cosLat * this.scale + this.offsetX, y: -lat * this.scale + this.offsetY };
    }

    toLonLat(x, y) {
        return { lon: (x - this.offsetX) / this.scale / this.cosLat, lat: -(y - this.offsetY) / this.scale };
    }

    metersToPixels(meters) {
        return (meters / METERS_PER_DEGREE) * this.scale;
    }

    render(scene) {
        this.fitCanvas();
        this.placeCamera(scene.focus, scene.rules.gunRangeMeters);

        const c = this.context;
        c.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
        c.fillStyle = COLORS.outside;
        c.fillRect(0, 0, this.width, this.height);

        this.drawMap();
        this.drawGunRange(scene);
        this.drawShells(scene);
        this.drawSplashes(scene);
        this.drawShips(scene);
    }

    // Keep the canvas sharp on high-resolution screens.
    fitCanvas() {
        const ratio = window.devicePixelRatio || 1;
        const width = this.canvas.clientWidth;
        const height = this.canvas.clientHeight;
        if (this.canvas.width !== Math.round(width * ratio) || this.canvas.height !== Math.round(height * ratio)) {
            this.canvas.width = Math.round(width * ratio);
            this.canvas.height = Math.round(height * ratio);
        }
        this.width = width;
        this.height = height;
        this.pixelRatio = ratio;
    }

    // Close-up follows `focus` and keeps the gun range circle filling most of the screen.
    // Otherwise the whole sea fits on screen.
    placeCamera(focus, gunRangeMeters) {
        const [minLon, minLat, maxLon, maxLat] = this.bbox;
        const wholeSea = 0.95 * Math.min(
            this.width / ((maxLon - minLon) * this.cosLat),
            this.height / (maxLat - minLat));

        let centerX = ((minLon + maxLon) / 2) * this.cosLat;
        let centerY = -(minLat + maxLat) / 2;
        this.scale = wholeSea;

        if (this.closeUp && focus) {
            const rangeInDegrees = gunRangeMeters / METERS_PER_DEGREE;
            this.scale = Math.max(wholeSea, Math.min(this.width, this.height) / (2.4 * rangeInDegrees));
            centerX = focus.lon * this.cosLat;
            centerY = -focus.lat;
        }

        this.offsetX = this.width / 2 - centerX * this.scale;
        this.offsetY = this.height / 2 - centerY * this.scale;
    }

    drawMap() {
        const c = this.context;
        c.save();
        // The paths are in map units, so let the canvas scale and move them onto the screen.
        c.setTransform(
            this.pixelRatio * this.scale, 0, 0, this.pixelRatio * this.scale,
            this.pixelRatio * this.offsetX, this.pixelRatio * this.offsetY);
        c.fillStyle = COLORS.water;
        c.fill(this.water, "evenodd");
        c.fillStyle = COLORS.land;
        c.fill(this.land, "evenodd");
        c.lineWidth = 1 / this.scale;
        c.strokeStyle = COLORS.coast;
        c.stroke(this.land);
        c.restore();
    }

    drawGunRange({ ships, selectedId, rules }) {
        const selected = ships.find(ship => ship.id === selectedId);
        if (!selected) {
            return;
        }
        const c = this.context;
        const center = this.toScreen(selected.pos.lon, selected.pos.lat);
        c.beginPath();
        c.arc(center.x, center.y, this.metersToPixels(rules.gunRangeMeters), 0, 2 * Math.PI);
        c.setLineDash([6, 6]);
        c.strokeStyle = "rgba(255, 255, 255, 0.35)";
        c.lineWidth = 1;
        c.stroke();
        c.setLineDash([]);
    }

    // Every shell shows where it will land, so players can see it coming and dodge.
    drawShells({ now, shells, rules }) {
        const c = this.context;
        const splashPixels = this.metersToPixels(rules.splashRadiusMeters);
        for (const shell of shells) {
            const target = this.toScreen(shell.to[0], shell.to[1]);
            c.beginPath();
            c.arc(target.x, target.y, splashPixels, 0, 2 * Math.PI);
            c.fillStyle = "rgba(255, 80, 80, 0.15)";
            c.fill();
            c.setLineDash([4, 4]);
            c.strokeStyle = "rgba(255, 100, 100, 0.8)";
            c.lineWidth = 1.5;
            c.stroke();
            c.setLineDash([]);

            const progress = Math.min(1, Math.max(0, (now - shell.firedAt) / (shell.landsAt - shell.firedAt)));
            const lon = shell.from[0] + (shell.to[0] - shell.from[0]) * progress;
            const lat = shell.from[1] + (shell.to[1] - shell.from[1]) * progress;
            const position = this.toScreen(lon, lat);
            const lift = Math.sin(progress * Math.PI) * 18;   // a little arc, like a lobbed shell
            c.beginPath();
            c.arc(position.x, position.y - lift, 3, 0, 2 * Math.PI);
            c.fillStyle = "#ffffff";
            c.fill();
        }
    }

    drawSplashes({ now, splashes, rules }) {
        const c = this.context;
        const splashPixels = this.metersToPixels(rules.splashRadiusMeters);
        for (const splash of splashes) {
            const age = Math.min(1, (now - splash.time) / 1000);
            const center = this.toScreen(splash.at[0], splash.at[1]);
            c.beginPath();
            c.arc(center.x, center.y, splashPixels * (0.3 + 0.7 * age), 0, 2 * Math.PI);
            c.strokeStyle = splash.hit ? `rgba(255, 170, 60, ${1 - age})` : `rgba(255, 255, 255, ${1 - age})`;
            c.lineWidth = 3;
            c.stroke();
        }
    }

    drawShips({ ships, myId, selectedId, fleetNumbers, players, rules }) {
        const c = this.context;
        for (const ship of ships) {
            const mine = ship.owner === myId;
            const p = this.toScreen(ship.pos.lon, ship.pos.lat);

            c.save();
            c.translate(p.x, p.y);
            if (ship.id === selectedId) {
                c.beginPath();
                c.arc(0, 0, 15, 0, 2 * Math.PI);
                c.strokeStyle = "#ffffff";
                c.lineWidth = 2;
                c.stroke();
            }
            if (ship.protected) {
                c.beginPath();
                c.arc(0, 0, 19, 0, 2 * Math.PI);
                c.setLineDash([3, 3]);
                c.strokeStyle = "#7cc4ef";
                c.lineWidth = 2;
                c.stroke();
                c.setLineDash([]);
            }

            // The hull, pointing the way the ship is heading (0 = north = up).
            c.rotate((ship.heading * Math.PI) / 180);
            c.beginPath();
            c.moveTo(0, -11);
            c.quadraticCurveTo(6, -3, 4, 9);
            c.lineTo(-4, 9);
            c.quadraticCurveTo(-6, -3, 0, -11);
            c.fillStyle = mine ? COLORS.mine : COLORS.enemy;
            c.fill();
            c.strokeStyle = COLORS.outside;
            c.lineWidth = 1.5;
            c.stroke();
            c.restore();

            // Health pips under the ship.
            for (let i = 0; i < rules.shipHealth; i++) {
                c.fillStyle = i < ship.health ? "#7be08f" : "rgba(255, 255, 255, 0.25)";
                c.fillRect(p.x - rules.shipHealth * 4 + i * 8 + 1, p.y + 14, 6, 3);
            }

            // Your ships show their number (keys 1-3). Other ships show their captain.
            const label = mine ? String(fleetNumbers.get(ship.id) ?? "") : (players[ship.owner] ?? "");
            c.font = "12px system-ui, sans-serif";
            c.textAlign = "center";
            c.lineWidth = 3;
            c.strokeStyle = COLORS.textOutline;
            c.strokeText(label, p.x, p.y - 18);
            c.fillStyle = COLORS.text;
            c.fillText(label, p.x, p.y - 18);
        }
    }
}

// Turns GeoJSON polygons into one canvas path in map units.
function toPath(geometry, cosLat) {
    const path = new Path2D();
    for (const polygon of polygonsOf(geometry)) {
        for (const ring of polygon) {
            ring.forEach(([lon, lat], i) => {
                if (i === 0) {
                    path.moveTo(lon * cosLat, -lat);
                } else {
                    path.lineTo(lon * cosLat, -lat);
                }
            });
            path.closePath();
        }
    }
    return path;
}

function polygonsOf(geometry) {
    if (!geometry) {
        return [];
    }
    switch (geometry.type) {
        case "Polygon":
            return [geometry.coordinates];
        case "MultiPolygon":
            return geometry.coordinates;
        case "GeometryCollection":
            return geometry.geometries.flatMap(polygonsOf);
        default:
            return [];
    }
}
