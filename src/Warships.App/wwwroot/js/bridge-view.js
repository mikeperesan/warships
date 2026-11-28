import * as THREE from "three";
import { forEachPolygon, CRATES, PORT_COLOR } from "./geo.js";
import { COLORS, SUN_DIRECTION, makeSky, makeWater, updateWater } from "./ocean.js";
import { buildShip } from "./ship-model.js";
import { SmokePlume, Wake, bowWave, glowSprite, smokeSprite } from "./effects.js";

// The 3D view of the battle, following your ship from just above and behind, drawn with three.js.
// World units are kilometers: three.js x = east, y = up, z = south (so north is -z).
// Ships are drawn much bigger than real ships so you can still see them tens of
// kilometers away. Everything scales with the size of the sea.

const CLASS_SCALE = [1.3, 1.0, 0.7];         // battleship, destroyer, patrol boat
const CLASS_SPEED = [0.7, 1.0, 1.4];

export class BridgeView {
    // ports: the sea's harbors, in km ({ name, x, y }).
    constructor(canvas, map, projection, rules, ports = []) {
        this.canvas = canvas;
        this.projection = projection;
        const seaKm = rules.seaSizeMeters / 1000;
        const rangeKm = rules.gunRangeMeters / 1000;
        this.shipLength = seaKm * 0.004;
        this.splashKm = rules.splashRadiusMeters / 1000;
        this.crateKm = (rules.cratePickupMeters ?? 0) / 1000;
        this.heavyScale = (rules.heavyShellSplashMeters ?? rules.splashRadiusMeters) / rules.splashRadiusMeters;

        this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: true });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        // Film-like tone mapping: brighter highlights without washing out the colors.
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1.05;

        this.scene = new THREE.Scene();
        this.scene.background = COLORS.horizon;
        // Haze: ships fade in as they come within about twice gun range.
        const fogNear = rangeKm * 0.6;
        const fogFar = rangeKm * 2.5;
        this.scene.fog = new THREE.Fog(COLORS.horizon, fogNear, fogFar);

        this.camera = new THREE.PerspectiveCamera(60, 1, 0.01, seaKm * 4);

        this.scene.add(new THREE.HemisphereLight("#dcecf7", "#1e3747", 1.1));
        const sun = new THREE.DirectionalLight(COLORS.sun, 2.4);
        sun.position.copy(SUN_DIRECTION).multiplyScalar(100);
        this.scene.add(sun);

        this.sky = makeSky(seaKm * 3);
        this.water = makeWater(seaKm * 8, this.shipLength, fogNear, fogFar);
        this.scene.add(this.sky, this.water);

        // Low hills: tall enough to show on the horizon, low enough not to hide ships.
        this.addLand(map.land, seaKm * 0.0005);
        this.addSeaEdge(map.water);
        this.ports = ports.map(port => this.addPort(port, (rules.dockRadiusMeters ?? 0) / 1000));
        // Harbor names only show nearby: farther out the haze would turn them into pale boxes.
        this.portLabelKm = rangeKm * 1.5;

        this.ships = new Map();      // ship id -> everything drawn for that ship
        this.missiles = new Map();   // missile id -> { head, trail, target }
        this.splashes = new Map();   // splash key -> { column, ring, fireball, smoke }
        this.torpedoes = new Map();  // torpedo id -> { head, wake }
        this.crates = new Map();     // crate id -> { group, box, glow }

        // While fire is held: a circle where the missile will land, and a beam above it,
        // since a circle lying flat on the water is hard to see far away.
        this.aimMarker = new THREE.Group();
        this.aimMarker.add(flatRing(this.splashKm, "#ffe066", 0.95));
        const beamHeight = this.shipLength * 3;
        const beam = new THREE.Mesh(
            new THREE.CylinderGeometry(this.shipLength * 0.08, this.shipLength * 0.08, beamHeight, 8, 1, true),
            new THREE.MeshBasicMaterial({ color: "#ffe066", transparent: true, opacity: 0.6, depthWrite: false, toneMapped: false }));
        beam.position.y = beamHeight / 2;
        this.aimMarker.add(beam);
        this.aimMarker.visible = false;
        this.scene.add(this.aimMarker);

        this.raycaster = new THREE.Raycaster();
        this.waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    }

    // Land masses, raised a little so coastlines show up on the horizon.
    addLand(geometry, height) {
        const material = new THREE.MeshStandardMaterial({ color: "#76835a", roughness: 1, metalness: 0, flatShading: true });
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
        const material = new THREE.LineBasicMaterial({ color: "#ffffff", transparent: true, opacity: 0.35, toneMapped: false });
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

    // A harbor: a lighthouse with a blinking lamp, the circle to stop in for repairs, and
    // its name. Returns the parts render() changes: the lamp blinks, the name hides far away.
    addPort(port, dockKm) {
        const height = this.shipLength * 1.8;
        const radius = this.shipLength * 0.12;
        const group = new THREE.Group();
        const tower = new THREE.Mesh(
            new THREE.CylinderGeometry(radius * 0.7, radius, height, 12),
            new THREE.MeshStandardMaterial({ color: "#f2f2ee", roughness: 0.6 }));
        tower.position.y = height / 2;
        const band = new THREE.Mesh(
            new THREE.CylinderGeometry(radius * 0.86, radius * 0.92, height * 0.18, 12),
            new THREE.MeshStandardMaterial({ color: "#c8352b", roughness: 0.6 }));
        band.position.y = height * 0.45;
        const lamp = glowSprite("#fff3b0", this.shipLength * 0.9);
        lamp.position.y = height * 1.02;
        const label = makeLabel(`⚓ ${port.name}`, PORT_COLOR);
        label.position.y = height * 1.25;
        group.add(tower, band, lamp, label);
        if (dockKm > 0) {
            const ring = flatRing(dockKm, PORT_COLOR, 0.35);
            ring.position.y = 0.04;
            group.add(ring);
        }
        group.position.set(port.x, 0, -port.y);
        this.scene.add(group);
        return { lamp, label, x: port.x, z: -port.y };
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
        this.updateShips(scene.ships, scene.now);
        this.updateMissiles(scene.missiles);
        this.updateSplashes(scene.splashes, scene.now);
        this.updateTorpedoes(scene.torpedoes ?? [], scene.now);
        this.updateCrates(scene.crates ?? [], scene.now);
        this.aimMarker.scale.setScalar(scene.aimScale ?? 1);
        // Harbor lamps blink once every 3 seconds.
        const blink = (scene.now % 3000) < 400 ? 1 : 0.25;
        for (const port of this.ports) {
            port.lamp.material.opacity = blink;
        }

        this.aimMarker.visible = scene.aim !== null;
        if (scene.aim) {
            this.aimMarker.position.set(scene.aim.x, 0.03, -scene.aim.y);
        }

        this.placeCamera(scene.viewShip, scene.lookYaw);
        for (const port of this.ports) {
            port.label.visible = Math.hypot(port.x - this.camera.position.x, port.z - this.camera.position.z) < this.portLabelKm;
        }
        this.sky.position.copy(this.camera.position);
        updateWater(this.water, this.camera, scene.now);
        this.renderer.render(this.scene, this.camera);
    }

    // Follow the ship being viewed from just above and behind it, looking past its bow.
    // Looking around swings the camera around the ship, so the middle of the screen
    // always lines up with where the guns point.
    placeCamera(viewShip, lookYaw) {
        if (!viewShip) {
            return;
        }
        const length = this.shipLength * CLASS_SCALE[viewShip.classIndex];
        const look = ((viewShip.heading + lookYaw) * Math.PI) / 180;
        // "Ahead" in three.js coordinates is (sin, 0, -cos) of the compass angle.
        const aheadX = Math.sin(look);
        const aheadZ = -Math.cos(look);
        const shipX = viewShip.pos.x;
        const shipZ = -viewShip.pos.y;

        // Close enough that your ship fills the lower part of the screen, aimed far enough
        // ahead that the crosshair and the sea in front stay clear.
        const behind = length * 1.3;
        const height = length * 0.5;
        this.camera.position.set(shipX - aheadX * behind, height, shipZ - aheadZ * behind);
        this.camera.lookAt(shipX + aheadX * length * 6, 0, shipZ + aheadZ * length * 6);
    }

    updateShips(ships, now) {
        const seconds = now / 1000;
        const seen = new Set();
        for (const ship of ships) {
            seen.add(ship.id);
            const entry = this.ships.get(ship.id) ?? this.addShip(ship);
            const length = this.shipLength * CLASS_SCALE[ship.classIndex];
            const heading = (ship.heading * Math.PI) / 180;

            entry.group.position.set(ship.pos.x, 0, -ship.pos.y);
            entry.group.rotation.y = -heading;
            entry.shield.visible = ship.protected;

            // A gentle roll and pitch on the swell, different for every ship.
            const seed = ship.id * 1.7;
            entry.model.rotation.x = Math.sin(seconds * 0.9 + seed) * 0.012;
            entry.model.rotation.z = Math.sin(seconds * 0.7 + seed * 1.3) * 0.025;
            entry.model.position.y = Math.sin(seconds * 1.1 + seed) * length * 0.004;
            entry.radar.rotation.y = seconds * 3 + seed;

            // Foam: a wake behind and a wave at the bow, both stronger the faster the ship goes.
            const speed = (ship.throttle / 2) * CLASS_SPEED[ship.classIndex];
            const moving = speed > 0 && !ship.aground;
            entry.bowWave.material.opacity = moving ? 0.35 + 0.3 * speed : 0;
            entry.wake.update(
                { x: ship.pos.x - Math.sin(heading) * length * 0.48, z: -ship.pos.y + Math.cos(heading) * length * 0.48 },
                moving,
                now);

            // Smoke pours out as the ship takes damage: none when untouched, the most when
            // one more hit would sink it.
            const damage = ship.maxHealth > 1 ? (ship.maxHealth - ship.health) / (ship.maxHealth - 1) : 0;
            entry.smoke.update(now, damage);

            // A patrol boat's smoke screen: a slowly turning cloud around it. Only its own
            // team ever sees this, since enemy radar can't see the boat at all.
            if (ship.smoke && !entry.smokeScreen) {
                entry.smokeScreen = new THREE.Group();
                for (let i = 0; i < 8; i++) {
                    const puff = smokeSprite(length * (1.2 + (i % 3) * 0.35));
                    puff.material.opacity = ship.own ? 0.35 : 0.75;   // you can still see out of your own smoke
                    const angle = (i / 8) * Math.PI * 2;
                    puff.position.set(Math.cos(angle) * length * 0.7, length * (0.25 + (i % 2) * 0.2), Math.sin(angle) * length * 0.7);
                    entry.smokeScreen.add(puff);
                }
                entry.group.add(entry.smokeScreen);
            }
            if (entry.smokeScreen) {
                entry.smokeScreen.visible = ship.smoke;
                entry.smokeScreen.rotation.y = seconds * 0.3;
            }

            this.updateLabel(entry, ship, length);
        }
        for (const [id, entry] of this.ships) {
            if (!seen.has(id)) {
                this.scene.remove(entry.group, entry.wake.mesh);
                entry.wake.dispose();
                disposeTree(entry.group);
                this.ships.delete(id);
            }
        }
    }

    // Your own ship has no label. Others show their captain and how many hits they can take.
    updateLabel(entry, ship, length) {
        const labelKey = ship.own ? "" : `${ship.name}|${ship.health}|${ship.color}`;
        if (labelKey === entry.labelKey) {
            return;
        }
        if (entry.label) {
            entry.group.remove(entry.label);
            disposeSprite(entry.label);
            entry.label = null;
        }
        if (labelKey) {
            const pips = "■".repeat(ship.health) + "□".repeat(Math.max(0, ship.maxHealth - ship.health));
            entry.label = makeLabel(`${ship.name} ${pips}`, ship.color);
            entry.label.position.y = length * 0.45;
            entry.group.add(entry.label);
        }
        entry.labelKey = labelKey;
    }

    addShip(ship) {
        const length = this.shipLength * CLASS_SCALE[ship.classIndex];
        const { model, radar, smokeHeight, smokeZ } = buildShip(ship.classIndex, length, ship.color);
        const group = new THREE.Group();
        group.add(model);

        const shield = flatRing(length * 0.75, "#7cc4ef", 0.8);
        shield.position.y = 0.04;
        const wave = bowWave(length);
        const smoke = new SmokePlume(length, smokeHeight, smokeZ);
        group.add(shield, wave, smoke.group);

        const wake = new Wake(length);
        this.scene.add(group, wake.mesh);
        const entry = { group, model, radar, shield, bowWave: wave, smoke, wake, label: null, labelKey: null };
        this.ships.set(ship.id, entry);
        return entry;
    }

    // Missiles: a glowing head on an arc with a fading trail, and a red circle where
    // they'll land, so everyone can see them coming.
    updateMissiles(missiles) {
        const seen = new Set();
        for (const missile of missiles) {
            seen.add(missile.id);
            let entry = this.missiles.get(missile.id);
            if (!entry) {
                const head = glowSprite("#ffc466", this.shipLength * 0.35);
                const trailGeometry = new THREE.BufferGeometry();
                trailGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(17 * 3), 3));
                const colors = new Float32Array(17 * 4);
                for (let i = 0; i <= 16; i++) {
                    colors.set([1, 0.92, 0.75, (i / 16) ** 1.5], i * 4);   // fades toward the tail
                }
                trailGeometry.setAttribute("color", new THREE.BufferAttribute(colors, 4));
                const trail = new THREE.Line(trailGeometry, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, toneMapped: false }));
                trail.frustumCulled = false;

                const target = flatRing(this.splashKm, "#ff5a4e", 0.85);
                const disc = new THREE.Mesh(
                    new THREE.CircleGeometry(this.splashKm, 48),
                    new THREE.MeshBasicMaterial({ color: "#ff5a4e", transparent: true, opacity: 0.18, depthWrite: false, toneMapped: false }));
                target.add(disc);
                target.position.set(missile.to.x, 0.03, -missile.to.y);
                if (missile.heavy) {
                    target.scale.setScalar(this.heavyScale);   // a heavy shell splashes wider
                }
                this.scene.add(head, trail, target);
                entry = { head, trail, target };
                this.missiles.set(missile.id, entry);
            }
            const arc = t => new THREE.Vector3(
                missile.from.x + (missile.to.x - missile.from.x) * t,
                missile.distance * 0.12 * 4 * t * (1 - t) + 0.2,
                -(missile.from.y + (missile.to.y - missile.from.y) * t));
            entry.head.position.copy(arc(missile.progress));
            const positions = entry.trail.geometry.attributes.position;
            for (let i = 0; i <= 16; i++) {
                const point = arc(Math.max(0, missile.progress - 0.35 + (0.35 * i) / 16));
                positions.setXYZ(i, point.x, point.y, point.z);
            }
            positions.needsUpdate = true;
        }
        for (const [id, entry] of this.missiles) {
            if (!seen.has(id)) {
                this.scene.remove(entry.head, entry.trail, entry.target);
                disposeTree(entry.head);
                disposeTree(entry.trail);
                disposeTree(entry.target);
                this.missiles.delete(id);
            }
        }
    }

    // Torpedoes: a small glow just above the water with a foam wake behind it.
    updateTorpedoes(torpedoes, now) {
        const seen = new Set();
        for (const torpedo of torpedoes) {
            seen.add(torpedo.id);
            let entry = this.torpedoes.get(torpedo.id);
            if (!entry) {
                const head = glowSprite(torpedo.friendly ? "#b9ffcf" : "#ffffff", this.shipLength * 0.3);
                const wake = new Wake(this.shipLength * 0.2);   // a thin streak, not a ship's wake
                this.scene.add(head, wake.mesh);
                entry = { head, wake };
                this.torpedoes.set(torpedo.id, entry);
            }
            entry.head.position.set(torpedo.pos.x, 0.05, -torpedo.pos.y);
            entry.wake.update({ x: torpedo.pos.x, z: -torpedo.pos.y }, true, now);
        }
        for (const [id, entry] of this.torpedoes) {
            if (!seen.has(id)) {
                this.scene.remove(entry.head, entry.wake.mesh);
                entry.wake.dispose();
                disposeTree(entry.head);
                this.torpedoes.delete(id);
            }
        }
    }

    // Supply crates: a box in the crate's color bobbing on the swell, a glow above it so it
    // shows from far away, and a faint circle showing how close you have to sail.
    updateCrates(crates, now) {
        const seen = new Set();
        const size = this.shipLength * 0.3;
        for (const crate of crates) {
            seen.add(crate.id);
            let entry = this.crates.get(crate.id);
            if (!entry) {
                const color = CRATES[crate.kind]?.color ?? "#ffffff";
                const group = new THREE.Group();
                const box = new THREE.Mesh(
                    new THREE.BoxGeometry(size, size, size),
                    new THREE.MeshStandardMaterial({ color, roughness: 0.7, emissive: color, emissiveIntensity: 0.25 }));
                const glow = glowSprite(color, this.shipLength * 0.8);
                glow.position.y = size * 2.2;
                group.add(box, glow);
                if (this.crateKm > 0) {
                    group.add(flatRing(this.crateKm, color, 0.3));
                }
                group.position.set(crate.pos.x, 0, -crate.pos.y);
                this.scene.add(group);
                entry = { group, box, glow };
                this.crates.set(crate.id, entry);
            }
            const t = now / 1000 + crate.id;
            entry.box.position.y = size * (0.35 + 0.12 * Math.sin(t * 1.6));
            entry.box.rotation.set(Math.sin(t * 0.9) * 0.15, t * 0.5, Math.sin(t * 1.1) * 0.12);
            entry.glow.material.opacity = 0.55 + 0.25 * Math.sin(t * 3);
        }
        for (const [id, entry] of this.crates) {
            if (!seen.has(id)) {
                this.scene.remove(entry.group);
                disposeTree(entry.group);
                this.crates.delete(id);
            }
        }
    }

    // A column of water and a ring spreading out. A hit adds a fireball and black smoke.
    updateSplashes(splashes, now) {
        const seen = new Set();
        for (const splash of splashes) {
            seen.add(splash.key);
            let entry = this.splashes.get(splash.key);
            if (!entry) {
                const column = new THREE.Mesh(
                    new THREE.CylinderGeometry(this.splashKm * 0.12, this.splashKm * 0.3, 1, 16, 1, true),
                    new THREE.MeshBasicMaterial({ color: "#f4fbff", transparent: true, depthWrite: false, toneMapped: false }));
                const ring = flatRing(this.splashKm, "#ffffff", 0.9);
                column.position.set(splash.at.x, 0, -splash.at.y);
                ring.position.set(splash.at.x, 0.05, -splash.at.y);
                this.scene.add(column, ring);
                entry = { column, ring, fireball: null, smoke: null };
                if (splash.hit) {
                    entry.fireball = glowSprite("#ff8a3c", this.shipLength);
                    entry.smoke = smokeSprite(this.shipLength);
                    entry.fireball.position.set(splash.at.x, this.shipLength * 0.2, -splash.at.y);
                    entry.smoke.position.copy(entry.fireball.position);
                    this.scene.add(entry.fireball, entry.smoke);
                }
                this.splashes.set(splash.key, entry);
            }
            const age = Math.min(1, (now - splash.time) / 1000);
            const height = this.shipLength * 1.2 * Math.sin(age * Math.PI);
            entry.column.scale.y = Math.max(0.001, height);
            entry.column.position.y = height / 2;
            entry.column.material.opacity = 0.9 * (1 - age);
            entry.ring.scale.setScalar(0.3 + 0.9 * age);
            entry.ring.material.opacity = 0.9 * (1 - age);
            if (entry.fireball) {
                entry.fireball.scale.setScalar(this.shipLength * (0.4 + 1.4 * age));
                entry.fireball.material.opacity = Math.max(0, 1 - age * 1.6);
                entry.smoke.scale.setScalar(this.shipLength * (0.5 + 1.5 * age));
                entry.smoke.position.y = this.shipLength * (0.2 + 0.8 * age);
                entry.smoke.material.opacity = 0.8 * (1 - age);
            }
        }
        for (const [key, entry] of this.splashes) {
            if (!seen.has(key)) {
                for (const object of [entry.column, entry.ring, entry.fireball, entry.smoke]) {
                    if (object) {
                        this.scene.remove(object);
                        disposeTree(object);
                    }
                }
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
        for (const entry of this.ships.values()) {
            entry.wake.dispose();
        }
        disposeTree(this.scene);
        this.renderer.dispose();
    }
}

function flatRing(radius, color, opacity) {
    const mesh = new THREE.Mesh(
        new THREE.RingGeometry(radius * 0.9, radius, 64),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }));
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
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, sizeAttenuation: false, toneMapped: false }));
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

// Frees GPU memory for everything under `object`, except textures shared between objects.
function disposeTree(object) {
    object.traverse(child => {
        child.geometry?.dispose();
        const materials = Array.isArray(child.material) ? child.material : child.material ? [child.material] : [];
        for (const material of materials) {
            if (material.map && !material.map.userData.shared) {
                material.map.dispose();
            }
            material.dispose();
        }
    });
}
