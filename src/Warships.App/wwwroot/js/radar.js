import { forEachPolygon, drawAnchor, drawCrate, PORT_COLOR } from "./geo.js";

// The ship's radar: a round scope centered on your ship, with your heading pointing up
// (the same way the 3D view faces when you look ahead). Shows coastlines, harbors (an
// anchor, and the circle to stop in for repairs), supply crates, your team's radar coverage
// (dashed circles), every ship your team can see, missiles in the air and where they'll
// land, and torpedoes. Tap it to aim.
export class Radar {
    constructor(canvas, map, projection) {
        this.canvas = canvas;
        this.context = canvas.getContext("2d");
        this.projection = projection;
        this.land = toPath(map.land, projection);
        this.water = toPath(map.water, projection);
        this.center = { x: 0, y: 0 };
        this.heading = 0;
        this.scale = 1;   // pixels per km
    }

    // Screen pixel (CSS) for a km point, and back.
    toScreen(point) {
        const dx = point.x - this.center.x;
        const dy = point.y - this.center.y;
        const h = (this.heading * Math.PI) / 180;
        const rx = dx * Math.cos(h) - dy * Math.sin(h);
        const ry = dx * Math.sin(h) + dy * Math.cos(h);
        return { x: this.cx + rx * this.scale, y: this.cy - ry * this.scale };
    }

    toWorld(px, py) {
        const rx = (px - this.cx) / this.scale;
        const ry = -(py - this.cy) / this.scale;
        const h = (-this.heading * Math.PI) / 180;
        return {
            x: this.center.x + rx * Math.cos(h) - ry * Math.sin(h),
            y: this.center.y + rx * Math.sin(h) + ry * Math.cos(h),
        };
    }

    isInside(px, py) {
        return Math.hypot(px - this.cx, py - this.cy) <= this.radius;
    }

    render(scene) {
        const { now, center, heading, rangeKm, ships, missiles, aim, splashKm } = scene;
        this.fitCanvas();
        this.center = center;
        this.heading = heading;
        this.scale = this.radius / rangeKm;

        const c = this.context;
        c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
        c.clearRect(0, 0, this.width, this.height);

        // Everything is clipped to the round scope.
        c.save();
        c.beginPath();
        c.arc(this.cx, this.cy, this.radius, 0, 2 * Math.PI);
        c.fillStyle = "#04140c";
        c.fill();
        c.clip();

        // Coastlines, drawn in km and turned so your heading points up.
        c.save();
        c.translate(this.cx, this.cy);
        c.scale(this.scale, -this.scale);
        c.rotate((heading * Math.PI) / 180);
        c.translate(-center.x, -center.y);
        c.fillStyle = "#0a2e22";
        c.fill(this.water, "evenodd");
        c.fillStyle = "#2f5a3a";
        c.fill(this.land, "evenodd");
        c.lineWidth = 1 / this.scale;
        c.strokeStyle = "#5fae74";
        c.stroke(this.land);
        c.restore();

        this.drawRings(rangeKm);
        this.drawSweep(now);
        this.drawPorts(scene.ports ?? [], scene.dockKm ?? 0, rangeKm <= scene.labelRangeKm);
        for (const crate of scene.crates ?? []) {
            const p = this.toScreen(crate.pos);
            drawCrate(c, p.x, p.y, 4.5, crate.kind);
        }

        // Your team's radar coverage: enemies outside every dashed circle are invisible.
        c.setLineDash([5, 5]);
        c.strokeStyle = "rgba(155, 231, 168, 0.45)";
        c.lineWidth = 1;
        for (const ring of scene.radarRings ?? []) {
            const p = this.toScreen(ring);
            c.beginPath();
            c.arc(p.x, p.y, ring.r * this.scale, 0, 2 * Math.PI);
            c.stroke();
        }
        c.setLineDash([]);

        // Where your guns point, out to their range.
        if (scene.gunYaw !== null && scene.gunYaw !== undefined) {
            const yaw = (scene.gunYaw * Math.PI) / 180;
            const length = Math.min(this.radius, scene.gunRangeKm * this.scale);
            c.beginPath();
            c.moveTo(this.cx, this.cy);
            c.lineTo(this.cx + Math.sin(yaw) * length, this.cy - Math.cos(yaw) * length);
            c.setLineDash([4, 3]);
            c.strokeStyle = "rgba(255, 224, 102, 0.8)";
            c.lineWidth = 1.5;
            c.stroke();
            c.setLineDash([]);
        }

        for (const missile of missiles) {
            const target = this.toScreen(missile.to);
            const radiusKm = splashKm * (missile.heavy ? scene.heavyScale ?? 1 : 1);
            c.beginPath();
            c.arc(target.x, target.y, Math.max(3, radiusKm * this.scale), 0, 2 * Math.PI);
            c.fillStyle = "rgba(255, 80, 80, 0.2)";
            c.fill();
            c.strokeStyle = "rgba(255, 110, 110, 0.9)";
            c.lineWidth = 1;
            c.stroke();
            const p = this.toScreen(missile.position);
            c.fillStyle = "#ffffff";
            c.fillRect(p.x - 1.5, p.y - 1.5, 3, 3);
        }

        // Torpedoes: a short white streak pointing the way they run.
        c.strokeStyle = "#ffffff";
        c.lineWidth = 2;
        for (const torpedo of scene.torpedoes ?? []) {
            const p = this.toScreen(torpedo.pos);
            const angle = ((torpedo.heading - heading) * Math.PI) / 180;
            c.beginPath();
            c.moveTo(p.x - Math.sin(angle) * 6, p.y + Math.cos(angle) * 6);
            c.lineTo(p.x + Math.sin(angle) * 3, p.y - Math.cos(angle) * 3);
            c.stroke();
        }

        if (aim) {
            const p = this.toScreen(aim);
            c.beginPath();
            c.arc(p.x, p.y, Math.max(4, (scene.aimSplashKm ?? splashKm) * this.scale), 0, 2 * Math.PI);
            c.setLineDash([3, 3]);
            c.strokeStyle = "#ffe066";
            c.lineWidth = 1.5;
            c.stroke();
            c.setLineDash([]);
        }

        c.font = "10px system-ui, sans-serif";
        c.textAlign = "center";
        for (const ship of ships) {
            const p = this.toScreen(ship);
            const size = ship.own ? 7 : 5;
            c.save();
            c.translate(p.x, p.y);
            c.rotate(((ship.heading - heading) * Math.PI) / 180);
            c.beginPath();
            c.moveTo(0, -size);
            c.lineTo(size * 0.7, size);
            c.lineTo(-size * 0.7, size);
            c.closePath();
            c.fillStyle = ship.own ? "#ffffff" : ship.color;
            c.globalAlpha = ship.smoke ? 0.45 : 1;   // hidden in smoke from enemy radar
            c.fill();
            c.restore();
            if (!ship.own && rangeKm <= scene.labelRangeKm) {
                c.fillStyle = ship.color;
                c.fillText(ship.name, p.x, p.y - 8);
            }
        }
        c.restore();

        // Rim, with N marking true north.
        c.beginPath();
        c.arc(this.cx, this.cy, this.radius, 0, 2 * Math.PI);
        c.strokeStyle = "#5fae74";
        c.lineWidth = 2;
        c.stroke();
        const north = (-heading * Math.PI) / 180;
        c.fillStyle = "#9be7a8";
        c.font = "bold 11px system-ui, sans-serif";
        c.fillText("N", this.cx + Math.sin(north) * (this.radius - 9), this.cy - Math.cos(north) * (this.radius - 9) + 4);
    }

    // Harbors: an anchor, the circle to stop in for repairs, and (zoomed in) the name.
    drawPorts(ports, dockKm, names) {
        const c = this.context;
        c.font = "9px system-ui, sans-serif";
        c.textAlign = "center";
        for (const port of ports) {
            const p = this.toScreen(port);
            if (Math.hypot(p.x - this.cx, p.y - this.cy) > this.radius + dockKm * this.scale + 10) {
                continue;
            }
            c.strokeStyle = "rgba(127, 216, 255, 0.55)";
            c.lineWidth = 1;
            c.setLineDash([2, 3]);
            c.beginPath();
            c.arc(p.x, p.y, Math.max(6, dockKm * this.scale), 0, 2 * Math.PI);
            c.stroke();
            c.setLineDash([]);
            c.strokeStyle = PORT_COLOR;
            c.lineWidth = 1.4;
            drawAnchor(c, p.x, p.y, 11);
            if (names) {
                c.fillStyle = PORT_COLOR;
                c.fillText(port.name, p.x, p.y + 16);
            }
        }
    }

    drawRings(rangeKm) {
        const c = this.context;
        c.strokeStyle = "rgba(95, 174, 116, 0.35)";
        c.lineWidth = 1;
        c.fillStyle = "rgba(155, 231, 168, 0.7)";
        c.font = "9px system-ui, sans-serif";
        c.textAlign = "left";
        for (let i = 1; i <= 3; i++) {
            const r = (this.radius * i) / 3;
            c.beginPath();
            c.arc(this.cx, this.cy, r, 0, 2 * Math.PI);
            c.stroke();
            c.fillText(`${Math.round((rangeKm * i) / 3)} km`, this.cx + 3, this.cy - r + 10);
        }
        // Your heading, straight up.
        c.beginPath();
        c.moveTo(this.cx, this.cy);
        c.lineTo(this.cx, this.cy - this.radius);
        c.stroke();
        c.textAlign = "center";
    }

    drawSweep(now) {
        const c = this.context;
        const angle = ((now / 2000) % 1) * 2 * Math.PI;
        const gradient = c.createConicGradient(angle - Math.PI / 2 - 0.6, this.cx, this.cy);
        gradient.addColorStop(0, "rgba(107, 229, 133, 0)");
        gradient.addColorStop(0.095, "rgba(107, 229, 133, 0.25)");
        gradient.addColorStop(0.1, "rgba(107, 229, 133, 0)");
        c.fillStyle = gradient;
        c.beginPath();
        c.arc(this.cx, this.cy, this.radius, 0, 2 * Math.PI);
        c.fill();
    }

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
        this.ratio = ratio;
        this.cx = width / 2;
        this.cy = height / 2;
        this.radius = Math.max(10, Math.min(width, height) / 2 - 4);
    }
}

function toPath(geometry, projection) {
    const path = new Path2D();
    forEachPolygon(geometry, polygon => {
        for (const ring of polygon) {
            ring.forEach(([lon, lat], i) => {
                const p = projection.toKm(lon, lat);
                if (i === 0) {
                    path.moveTo(p.x, p.y);
                } else {
                    path.lineTo(p.x, p.y);
                }
            });
            path.closePath();
        }
    });
    return path;
}
