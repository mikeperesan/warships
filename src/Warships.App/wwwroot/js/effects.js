import * as THREE from "three";

// Effects for the 3D view: foam wakes, bow waves, smoke and glows.

const WAKE_POINTS = 64;
const WAKE_MS = 5000;

// Soft round sprite textures, made once and shared. Marked "shared" so removing one
// ship doesn't free a texture that other ships still use.
let glowTexture = null;
let smokeTexture = null;

export function glow() {
    glowTexture ??= radialTexture([[0, "rgba(255,255,255,1)"], [0.25, "rgba(255,236,190,0.85)"], [1, "rgba(255,180,90,0)"]]);
    return glowTexture;
}

export function smoke() {
    smokeTexture ??= radialTexture([[0, "rgba(64,64,66,0.9)"], [0.55, "rgba(88,88,92,0.45)"], [1, "rgba(110,110,115,0)"]]);
    return smokeTexture;
}

function radialTexture(stops) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const c = canvas.getContext("2d");
    const gradient = c.createRadialGradient(32, 32, 0, 32, 32, 32);
    for (const [offset, color] of stops) {
        gradient.addColorStop(offset, color);
    }
    c.fillStyle = gradient;
    c.fillRect(0, 0, 64, 64);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.userData.shared = true;
    return texture;
}

// A glowing sprite, for missiles and fireballs. Additive, so it brightens what's behind it.
export function glowSprite(color, size) {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: glow(),
        color,
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
    }));
    sprite.scale.setScalar(size);
    return sprite;
}

export function smokeSprite(size) {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: smoke(), transparent: true, depthWrite: false }));
    sprite.scale.setScalar(size);
    return sprite;
}

// A foam trail on the water behind a moving ship. It follows the path the ship really
// took, so it curves when the ship turns, widens as it spreads and fades after a few seconds.
export class Wake {
    constructor(shipLength) {
        this.shipLength = shipLength;
        this.points = [];   // newest first: { x, z, t }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(WAKE_POINTS * 6), 3).setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(WAKE_POINTS * 8), 4).setUsage(THREE.DynamicDrawUsage));
        const index = [];
        for (let i = 0; i < WAKE_POINTS - 1; i++) {
            const a = i * 2;
            index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
        }
        geometry.setIndex(index);
        this.mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
            vertexColors: true,
            transparent: true,
            depthWrite: false,
            side: THREE.DoubleSide,
            toneMapped: false,
        }));
        this.mesh.frustumCulled = false;
    }

    // stern: where the wake starts, in three.js coordinates. moving: whether the ship is under way.
    update(stern, moving, now) {
        const points = this.points;
        if (moving) {
            if (points.length < 2) {
                points.unshift({ x: stern.x, z: stern.z, t: now }, { x: stern.x, z: stern.z, t: now });
            }
            // The newest point rides along with the stern. Once it's far enough from the
            // next one, it's left behind on the water and a new one takes over.
            const [head, next] = points;
            head.x = stern.x;
            head.z = stern.z;
            head.t = now;
            if (Math.hypot(head.x - next.x, head.z - next.z) > this.shipLength * 0.08) {
                points.unshift({ x: stern.x, z: stern.z, t: now });
            }
        }
        while (points.length > WAKE_POINTS || (points.length > 0 && now - points[points.length - 1].t > WAKE_MS)) {
            points.pop();
        }

        const positions = this.mesh.geometry.attributes.position;
        const colors = this.mesh.geometry.attributes.color;
        for (let i = 0; i < points.length; i++) {
            const point = points[i];
            const neighbor = points[i + 1] ?? points[i - 1] ?? point;
            const sign = points[i + 1] ? 1 : -1;
            let dx = (point.x - neighbor.x) * sign;
            let dz = (point.z - neighbor.z) * sign;
            const length = Math.hypot(dx, dz) || 1;
            dx /= length;
            dz /= length;
            const age = Math.min(1, (now - point.t) / WAKE_MS);
            const halfWidth = this.shipLength * (0.05 + 0.45 * age);
            const alpha = 0.6 * Math.pow(1 - age, 1.5);
            // Left and right edges of the trail, across the direction of travel.
            positions.setXYZ(i * 2, point.x - dz * halfWidth, 0.015, point.z + dx * halfWidth);
            positions.setXYZ(i * 2 + 1, point.x + dz * halfWidth, 0.015, point.z - dx * halfWidth);
            colors.setXYZW(i * 2, 1, 1, 1, alpha);
            colors.setXYZW(i * 2 + 1, 1, 1, 1, alpha);
        }
        positions.needsUpdate = true;
        colors.needsUpdate = true;
        this.mesh.geometry.setDrawRange(0, Math.max(0, (points.length - 1) * 6));
    }

    dispose() {
        this.mesh.geometry.dispose();
        this.mesh.material.dispose();
    }
}

// White water pushed aside at the bow: a V that shows while the ship is moving.
export function bowWave(shipLength) {
    const L = shipLength;
    const y = 0.012;
    const vertices = new Float32Array([
        0, y, -L * 0.52, -L * 0.2, y, -L * 0.12, -L * 0.11, y, -L * 0.14,
        0, y, -L * 0.52, L * 0.11, y, -L * 0.14, L * 0.2, y, -L * 0.12,
    ]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(vertices, 3));
    return new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        color: "#ffffff",
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
    }));
}

// Smoke rising from a damaged ship: a few puffs that drift up and aft, then fade.
export class SmokePlume {
    constructor(shipLength, height, z) {
        this.shipLength = shipLength;
        this.height = height;
        this.z = z;
        this.group = new THREE.Group();
        this.puffs = Array.from({ length: 6 }, () => smokeSprite(shipLength * 0.1));
        this.group.add(...this.puffs);
    }

    // amount: 0 (no damage) to 1 (one hit from sinking).
    update(now, amount) {
        this.group.visible = amount > 0;
        if (!this.group.visible) {
            return;
        }
        const L = this.shipLength;
        this.puffs.forEach((puff, i) => {
            const phase = (now / 1800 + i / this.puffs.length) % 1;
            puff.position.set(Math.sin(i * 2.1) * L * 0.02, this.height + phase * L * 0.6, this.z + phase * L * 0.35);
            puff.scale.setScalar(L * (0.08 + phase * 0.28));
            puff.material.opacity = amount * 0.75 * (1 - phase);
        });
    }
}
