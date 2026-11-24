import * as THREE from "three";
import { forEachPolygon } from "./geo.js";

// The 3D view out of the bridge windows, drawn with three.js.
// World units are kilometers: three.js x = east, y = up, z = south (so north is -z).
// Ships are drawn much bigger than real ships so you can still see them tens of
// kilometers away. Everything scales with the size of the sea.

const CLASS_SCALE = [1.3, 1.0, 0.7];   // battleship, destroyer, patrol boat
const HULL_COLOR = "#59646c";
const SUPERSTRUCTURE_COLOR = "#a3adb5";

export class BridgeView {
    constructor(canvas, map, projection, rules) {
        this.canvas = canvas;
        this.projection = projection;
        const seaKm = rules.seaSizeMeters / 1000;
        const rangeKm = rules.gunRangeMeters / 1000;
        this.shipLength = seaKm * 0.004;
        this.splashKm = rules.splashRadiusMeters / 1000;

        this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

        this.scene = new THREE.Scene();
        const sky = new THREE.Color("#a7cde3");
        this.scene.background = sky;
        // Haze: ships fade in as they come within about twice gun range.
        this.scene.fog = new THREE.Fog(sky, rangeKm * 0.6, rangeKm * 2.5);

        this.camera = new THREE.PerspectiveCamera(65, 1, 0.01, seaKm * 4);

        this.scene.add(new THREE.HemisphereLight("#e4f3ff", "#1d3b4f", 1.3));
        const sun = new THREE.DirectionalLight("#ffffff", 1.5);
        sun.position.set(0.6, 1, 0.4);
        this.scene.add(sun);

        const water = new THREE.Mesh(
            new THREE.PlaneGeometry(seaKm * 8, seaKm * 8),
            new THREE.MeshPhongMaterial({ color: "#1f5f86", specular: "#4a7d9c", shininess: 40 }));
        water.rotation.x = -Math.PI / 2;
        this.scene.add(water);

        // Low enough to see over from the bridge, tall enough to show on the horizon.
        this.addLand(map.land, seaKm * 0.0005);
        this.addSeaEdge(map.water);

        this.ships = new Map();      // ship id -> { group, shield, label, labelKey }
        this.missiles = new Map();   // missile id -> { shell, trail, target }
        this.splashes = new Map();   // splash key -> { column, ring }

        this.aimRing = flatRing(this.splashKm, "#ffe066", 0.95);
        this.aimRing.visible = false;
        this.scene.add(this.aimRing);

        this.raycaster = new THREE.Raycaster();
        this.waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    }

    // Land masses, raised a little so coastlines show up on the horizon.
    addLand(geometry, height) {
        const material = new THREE.MeshLambertMaterial({ color: "#7f8f5c" });
        forEachPolygon(geometry, polygon => {
            const shape = new THREE.Shape(this.ringToVectors(polygon[0]));
            for (const hole of polygon.slice(1)) {
                shape.holes.push(new THREE.Path(this.ringToVectors(hole)));
            }
            const mesh = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false }), material);
            mesh.geometry.rotateX(-Math.PI / 2);   // shape's x/y (east/north) -> x/-z, extrusion -> up
            this.scene.add(mesh);
        });
    }

    // A faint line on the water where the sea ends. Ships can't sail past it.
    addSeaEdge(geometry) {
        const material = new THREE.LineBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.35 });
        forEachPolygon(geometry, polygon => {
            for (const ring of polygon) {
                const points = ring.map(([lon, lat]) => {
                    const p = this.projection.toKm(lon, lat);
                    return new THREE.Vector3(p.x, 0.05, -p.y);
                });
                this.scene.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points), material));
            }
        });
    }

    ringToVectors(ring) {
        const points = ring.map(([lon, lat]) => {
            const p = this.projection.toKm(lon, lat);
            return new THREE.Vector2(p.x, p.y);
        });
        if (points.length > 1 && points[0].equals(points[points.length - 1])) {
            points.pop();   // GeoJSON repeats the first point at the end
        }
        return points;
    }

    // The km point on the water under a screen position, or null (sky, or too far).
    pickWater(clientX, clientY) {
        const rect = this.canvas.getBoundingClientRect();
        const ndc = new THREE.Vector2(
            ((clientX - rect.left) / rect.width) * 2 - 1,
            -((clientY - rect.top) / rect.height) * 2 + 1);
        this.raycaster.setFromCamera(ndc, this.camera);
        const hit = this.raycaster.ray.intersectPlane(this.waterPlane, new THREE.Vector3());
        if (!hit || hit.distanceTo(this.camera.position) > this.camera.far) {
            return null;
        }
        return { x: hit.x, y: -hit.z };
    }

    render(scene) {
        this.fitCanvas();
        this.updateShips(scene.ships);
        this.updateMissiles(scene.missiles);
        this.updateSplashes(scene.splashes, scene.now);

        this.aimRing.visible = scene.aim !== null;
        if (scene.aim) {
            this.aimRing.position.set(scene.aim.x, 0.03, -scene.aim.y);
        }

        this.placeCamera(scene.viewShip, scene.lookYaw);
        this.renderer.render(this.scene, this.camera);
    }

    // Stand on the bridge of the ship being viewed, looking over the bow (plus any
    // look-around angle).
    placeCamera(viewShip, lookYaw) {
        if (!viewShip) {
            return;
        }
        const length = this.shipLength * CLASS_SCALE[viewShip.classIndex];
        const heading = (viewShip.heading * Math.PI) / 180;
        const look = ((viewShip.heading + lookYaw) * Math.PI) / 180;
        // The bridge sits a little behind the middle of the ship. "Ahead" in three.js
        // coordinates is (sin(heading), 0, -cos(heading)), so behind is the opposite.
        const aft = length * 0.06;
        this.camera.position.set(
            viewShip.pos.x - Math.sin(heading) * aft,
            length * 0.24,
            -viewShip.pos.y + Math.cos(heading) * aft);
        this.camera.lookAt(
            this.camera.position.x + Math.sin(look) * 100,
            this.camera.position.y - 3,
            this.camera.position.z - Math.cos(look) * 100);
    }

    updateShips(ships) {
        const seen = new Set();
        for (const ship of ships) {
            seen.add(ship.id);
            let entry = this.ships.get(ship.id);
            if (!entry) {
                entry = this.addShip(ship);
            }
            entry.group.position.set(ship.pos.x, 0, -ship.pos.y);
            entry.group.rotation.y = (-ship.heading * Math.PI) / 180;
            entry.shield.visible = ship.protected;

            // Your own ship has no label: you're standing on it.
            const labelKey = ship.own ? "" : `${ship.name}|${ship.health}|${ship.color}`;
            if (labelKey !== entry.labelKey) {
                if (entry.label) {
                    entry.group.remove(entry.label);
                    disposeSprite(entry.label);
                    entry.label = null;
                }
                if (labelKey) {
                    const pips = "■".repeat(ship.health) + "□".repeat(Math.max(0, ship.maxHealth - ship.health));
                    entry.label = makeLabel(`${ship.name} ${pips}`, ship.color);
                    entry.label.position.y = this.shipLength * CLASS_SCALE[ship.classIndex] * 0.45;
                    entry.group.add(entry.label);
                }
                entry.labelKey = labelKey;
            }
        }
        for (const [id, entry] of this.ships) {
            if (!seen.has(id)) {
                this.scene.remove(entry.group);
                disposeTree(entry.group);
                this.ships.delete(id);
            }
        }
    }

    addShip(ship) {
        const length = this.shipLength * CLASS_SCALE[ship.classIndex];
        const group = buildShip(ship.classIndex, length, ship.color);
        const shield = flatRing(length * 0.75, "#7cc4ef", 0.8);
        shield.position.y = 0.04;
        group.add(shield);
        this.scene.add(group);
        const entry = { group, shield, label: null, labelKey: null };
        this.ships.set(ship.id, entry);
        return entry;
    }

    // Missiles fly in an arc and show a red circle where they'll land, so everyone
    // can see them coming.
    updateMissiles(missiles) {
        const seen = new Set();
        for (const missile of missiles) {
            seen.add(missile.id);
            let entry = this.missiles.get(missile.id);
            if (!entry) {
                const shell = new THREE.Mesh(
                    new THREE.SphereGeometry(this.shipLength * 0.06, 12, 8),
                    new THREE.MeshBasicMaterial({ color: "#ffcf70" }));
                const trail = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: "#fff2c8" }));
                const target = flatRing(this.splashKm, "#ff5a4e", 0.85);
                const disc = new THREE.Mesh(
                    new THREE.CircleGeometry(this.splashKm, 48),
                    new THREE.MeshBasicMaterial({ color: "#ff5a4e", transparent: true, opacity: 0.18, depthWrite: false }));
                disc.rotation.x = -Math.PI / 2;
                target.add(disc);
                target.position.set(missile.to.x, 0.03, -missile.to.y);
                this.scene.add(shell, trail, target);
                entry = { shell, trail, target };
                this.missiles.set(missile.id, entry);
            }
            const arc = t => {
                const height = missile.distance * 0.12 * 4 * t * (1 - t);
                return new THREE.Vector3(
                    missile.from.x + (missile.to.x - missile.from.x) * t,
                    height + 0.2,
                    -(missile.from.y + (missile.to.y - missile.from.y) * t));
            };
            entry.shell.position.copy(arc(missile.progress));
            const points = [];
            for (let i = 0; i <= 16; i++) {
                points.push(arc((missile.progress * i) / 16));
            }
            entry.trail.geometry.dispose();
            entry.trail.geometry = new THREE.BufferGeometry().setFromPoints(points);
        }
        for (const [id, entry] of this.missiles) {
            if (!seen.has(id)) {
                this.scene.remove(entry.shell, entry.trail, entry.target);
                disposeTree(entry.shell);
                disposeTree(entry.trail);
                disposeTree(entry.target);
                this.missiles.delete(id);
            }
        }
    }

    // A column of water and a ring spreading out, for about a second.
    updateSplashes(splashes, now) {
        const seen = new Set();
        for (const splash of splashes) {
            seen.add(splash.key);
            let entry = this.splashes.get(splash.key);
            if (!entry) {
                const column = new THREE.Mesh(
                    new THREE.CylinderGeometry(this.splashKm * 0.15, this.splashKm * 0.3, 1, 16, 1, true),
                    new THREE.MeshBasicMaterial({ color: splash.hit ? "#ffb24a" : "#f4fbff", transparent: true }));
                const ring = flatRing(this.splashKm, "#ffffff", 0.9);
                column.position.set(splash.at.x, 0, -splash.at.y);
                ring.position.set(splash.at.x, 0.05, -splash.at.y);
                this.scene.add(column, ring);
                entry = { column, ring };
                this.splashes.set(splash.key, entry);
            }
            const age = Math.min(1, (now - splash.time) / 1000);
            const height = this.shipLength * 1.2 * Math.sin(age * Math.PI);
            entry.column.scale.y = Math.max(0.001, height);
            entry.column.position.y = height / 2;
            entry.column.material.opacity = 1 - age;
            entry.ring.scale.setScalar(0.3 + 0.9 * age);
            entry.ring.material.opacity = 0.9 * (1 - age);
        }
        for (const [key, entry] of this.splashes) {
            if (!seen.has(key)) {
                this.scene.remove(entry.column, entry.ring);
                disposeTree(entry.column);
                disposeTree(entry.ring);
                this.splashes.delete(key);
            }
        }
    }

    fitCanvas() {
        const width = this.canvas.clientWidth;
        const height = this.canvas.clientHeight;
        if (width !== this.width || height !== this.height) {
            this.width = width;
            this.height = height;
            this.renderer.setSize(width, height, false);
            this.camera.aspect = width / Math.max(1, height);
            this.camera.updateProjectionMatrix();
        }
    }

    dispose() {
        disposeTree(this.scene);
        this.renderer.dispose();
    }
}

// A simple warship from boxes and cylinders, bow pointing north (-z).
function buildShip(classIndex, length, deckColor) {
    const group = new THREE.Group();
    const width = length * 0.16;
    const hullMaterial = new THREE.MeshLambertMaterial({ color: HULL_COLOR });
    const topMaterial = new THREE.MeshLambertMaterial({ color: SUPERSTRUCTURE_COLOR });
    const deckMaterial = new THREE.MeshLambertMaterial({ color: deckColor });

    const outline = new THREE.Shape();
    outline.moveTo(0, length * 0.5);
    outline.lineTo(width / 2, length * 0.18);
    outline.lineTo(width / 2, -length * 0.5);
    outline.lineTo(-width / 2, -length * 0.5);
    outline.lineTo(-width / 2, length * 0.18);
    outline.closePath();
    const hullHeight = length * 0.07;
    const hull = new THREE.Mesh(new THREE.ExtrudeGeometry(outline, { depth: hullHeight, bevelEnabled: false }), hullMaterial);
    hull.geometry.rotateX(-Math.PI / 2);
    group.add(hull);

    // A stripe of team color along the deck.
    group.add(box(width * 0.5, length * 0.006, length * 0.7, 0, hullHeight, length * 0.02, deckMaterial));

    const towers = [
        { w: 0.6, h: 0.13, d: 0.18, z: 0.06 },   // battleship
        { w: 0.55, h: 0.1, d: 0.15, z: 0.02 },   // destroyer
        { w: 0.6, h: 0.07, d: 0.24, z: 0.06 },   // patrol boat
    ][classIndex];
    group.add(box(width * towers.w, length * towers.h, length * towers.d, 0, hullHeight, length * towers.z, topMaterial));

    const turrets = [[-0.26, 0.32], [-0.28], [-0.27]][classIndex];
    for (const z of turrets) {
        const turret = new THREE.Mesh(new THREE.CylinderGeometry(width * 0.24, width * 0.28, length * 0.03, 16), topMaterial);
        turret.position.set(0, hullHeight + length * 0.015, length * z);
        group.add(turret);
        const facing = z < 0 ? -1 : 1;
        group.add(box(width * 0.06, width * 0.06, length * 0.12, 0, hullHeight + length * 0.02, length * (z + facing * 0.07), topMaterial));
    }
    if (classIndex === 1) {
        const funnel = new THREE.Mesh(new THREE.CylinderGeometry(width * 0.13, width * 0.15, length * 0.09, 12), topMaterial);
        funnel.position.set(0, hullHeight + length * 0.045, length * 0.17);
        group.add(funnel);
    }
    return group;
}

function box(w, h, d, x, y, z, material) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, y + h / 2, z);
    return mesh;
}

function flatRing(radius, color, opacity) {
    const mesh = new THREE.Mesh(
        new THREE.RingGeometry(radius * 0.9, radius, 64),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    return mesh;
}

// A name tag that stays the same size on screen however far away the ship is.
function makeLabel(text, color) {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    const font = "bold 28px system-ui, sans-serif";
    context.font = font;
    canvas.width = Math.ceil(context.measureText(text).width) + 20;
    canvas.height = 40;
    context.font = font;
    context.fillStyle = "rgba(6, 20, 31, 0.7)";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = color;
    context.textBaseline = "middle";
    context.fillText(text, 10, canvas.height / 2 + 1);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, sizeAttenuation: false }));
    const height = 0.04;
    sprite.scale.set((height * canvas.width) / canvas.height, height, 1);
    sprite.center.set(0.5, 0);
    sprite.renderOrder = 10;
    return sprite;
}

function disposeSprite(sprite) {
    sprite.material.map?.dispose();
    sprite.material.dispose();
}

function disposeTree(object) {
    object.traverse(child => {
        child.geometry?.dispose();
        if (child.material) {
            child.material.map?.dispose();
            child.material.dispose();
        }
    });
}
