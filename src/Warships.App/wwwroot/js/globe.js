import * as THREE from "three";
import { forEachPolygon } from "./geo.js";

// The Earth on the home page. It drifts slowly on its own. focus(seaId) turns it to that
// sea, zooms in, and outlines the sea. Clicking a sea on the globe calls onPick(seaId).
// The map is drawn on a canvas (longitude/latitude stretched flat) and wrapped around a sphere.

const MAP_WIDTH = 4096;
const MAP_HEIGHT = 2048;
const HIGHLIGHT = "#7ff3ff";
const IDLE_VIEW = { lat: 22, distance: 3.4 };

export class Globe {
    constructor(canvas, label, worldLand, seaOutlines) {
        this.canvas = canvas;
        this.label = label;
        this.worldLand = worldLand;
        this.seas = new Map(seaOutlines.features.map(feature => [feature.properties.id, feature]));
        this.focused = null;
        this.onPick = null;

        this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);

        this.scene.add(new THREE.AmbientLight("#ffffff", 0.85));
        const sun = new THREE.DirectionalLight("#ffffff", 1.7);
        sun.position.set(-3, 2, 4);
        this.scene.add(sun);

        this.mapCanvas = document.createElement("canvas");
        this.mapCanvas.width = MAP_WIDTH;
        this.mapCanvas.height = MAP_HEIGHT;
        this.texture = new THREE.CanvasTexture(this.mapCanvas);
        this.texture.colorSpace = THREE.SRGBColorSpace;
        this.texture.anisotropy = this.renderer.capabilities.getMaxAnisotropy();

        this.earth = new THREE.Group();
        this.sphere = new THREE.Mesh(
            new THREE.SphereGeometry(1, 128, 64),
            new THREE.MeshPhongMaterial({ map: this.texture, shininess: 14, specular: "#24506e" }));
        this.earth.add(this.sphere);
        this.outline = new THREE.Group();   // the focused sea's coastline, just above the surface
        this.earth.add(this.outline);
        this.scene.add(this.earth, atmosphere(), stars());

        // Where the camera looks now, and where it's heading.
        this.view = { lon: 10, ...IDLE_VIEW };
        this.target = { ...this.view };
        this.lastFrame = performance.now();
        this.raycaster = new THREE.Raycaster();
        canvas.addEventListener("click", event => this.pick(event));

        this.drawMap();
        requestAnimationFrame(this.frame);
    }

    focus(seaId) {
        const sea = (seaId && this.seas.get(seaId)) || null;
        const id = sea?.properties.id ?? null;
        if (id === this.focused) {
            return;
        }
        this.focused = id;
        this.drawMap();
        this.drawOutline(sea);
        this.label.textContent = sea ? sea.properties.name : "";

        if (sea) {
            const [minLon, minLat, maxLon, maxLat] = sea.properties.bbox;
            const lat = (minLat + maxLat) / 2;
            this.target.lon = (minLon + maxLon) / 2;
            this.target.lat = lat;
            // Zoom in until the sea fills about half of the view.
            const extent = radians(Math.max((maxLon - minLon) * Math.cos(radians(lat)), maxLat - minLat));
            this.target.distance = Math.min(3, Math.max(1.6, 1 + extent / (0.5 * radians(this.camera.fov))));
        } else {
            this.target.lat = IDLE_VIEW.lat;
            this.target.distance = IDLE_VIEW.distance;
        }
    }

    frame = now => {
        requestAnimationFrame(this.frame);
        const seconds = Math.min(0.1, (now - this.lastFrame) / 1000);
        this.lastFrame = now;
        if (!this.canvas.offsetParent || document.hidden) {
            return;   // not on screen
        }

        if (!this.focused) {
            this.target.lon -= 6 * seconds;   // drift, turning the way the real Earth does
        }
        const ease = 1 - Math.exp(-seconds * 3);
        this.view.lon += (((this.target.lon - this.view.lon + 540) % 360) - 180) * ease;
        this.view.lat += (this.target.lat - this.view.lat) * ease;
        this.view.distance += (this.target.distance - this.view.distance) * ease;

        // Turn the Earth so (view.lon, view.lat) faces the camera.
        this.earth.rotation.set(radians(this.view.lat), -radians(this.view.lon + 90), 0);
        this.camera.position.set(0, 0, this.view.distance);
        this.camera.lookAt(0, 0, 0);

        this.fitCanvas();
        this.renderer.render(this.scene, this.camera);
    };

    // Ocean, a faint grid, land, then the seas: the focused one filled and bright.
    drawMap() {
        const c = this.mapCanvas.getContext("2d");
        const ocean = c.createLinearGradient(0, 0, 0, MAP_HEIGHT);
        ocean.addColorStop(0, "#0a2a42");
        ocean.addColorStop(0.5, "#114f78");
        ocean.addColorStop(1, "#0a2a42");
        c.fillStyle = ocean;
        c.fillRect(0, 0, MAP_WIDTH, MAP_HEIGHT);

        c.strokeStyle = "rgba(160, 210, 255, 0.14)";
        c.lineWidth = 2;
        for (let lon = -180; lon <= 180; lon += 30) {
            c.beginPath();
            c.moveTo(mapX(lon), 0);
            c.lineTo(mapX(lon), MAP_HEIGHT);
            c.stroke();
        }
        for (let lat = -60; lat <= 60; lat += 30) {
            c.beginPath();
            c.moveTo(0, mapY(lat));
            c.lineTo(MAP_WIDTH, mapY(lat));
            c.stroke();
        }

        const focused = this.focused ? this.seas.get(this.focused) : null;
        if (focused) {
            c.fillStyle = "rgba(127, 243, 255, 0.4)";
            c.fill(mapPath(focused.geometry), "evenodd");
        }

        const land = mapPath(this.worldLand);
        c.fillStyle = "#3f6e50";
        c.fill(land);
        c.strokeStyle = "#7fb38c";
        c.lineWidth = 2;
        c.stroke(land);

        for (const [id, sea] of this.seas) {
            const isFocused = id === this.focused;
            c.strokeStyle = isFocused ? HIGHLIGHT : "rgba(127, 243, 255, 0.5)";
            c.lineWidth = isFocused ? 7 : 3;
            c.stroke(mapPath(sea.geometry));
        }
        this.texture.needsUpdate = true;
    }

    // A crisp line around the focused sea, floating just above the map.
    drawOutline(sea) {
        for (const line of [...this.outline.children]) {
            this.outline.remove(line);
            line.geometry.dispose();
            line.material.dispose();
        }
        if (!sea) {
            return;
        }
        forEachPolygon(sea.geometry, polygon => {
            for (const ring of polygon) {
                const points = ring.map(([lon, lat]) => spherePoint(lon, lat, 1.003));
                this.outline.add(new THREE.LineLoop(
                    new THREE.BufferGeometry().setFromPoints(points),
                    new THREE.LineBasicMaterial({ color: HIGHLIGHT })));
            }
        });
    }

    // Which sea (if any) is under a click, from where the click hits the sphere.
    pick(event) {
        if (!this.onPick) {
            return;
        }
        const rect = this.canvas.getBoundingClientRect();
        const pointer = new THREE.Vector2(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1);
        this.raycaster.setFromCamera(pointer, this.camera);
        const hit = this.raycaster.intersectObject(this.sphere)[0];
        if (!hit?.uv) {
            return;
        }
        const lon = hit.uv.x * 360 - 180;
        const lat = hit.uv.y * 180 - 90;
        for (const [id, sea] of this.seas) {
            const [minLon, minLat, maxLon, maxLat] = sea.properties.bbox;
            if (lon >= minLon && lon <= maxLon && lat >= minLat && lat <= maxLat) {
                this.onPick(id);
                return;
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
}

function radians(degrees) {
    return (degrees * Math.PI) / 180;
}

function mapX(lon) {
    return ((lon + 180) / 360) * MAP_WIDTH;
}

function mapY(lat) {
    return ((90 - lat) / 180) * MAP_HEIGHT;
}

function mapPath(geometry) {
    const path = new Path2D();
    forEachPolygon(geometry, polygon => {
        for (const ring of polygon) {
            ring.forEach(([lon, lat], i) => (i === 0 ? path.moveTo(mapX(lon), mapY(lat)) : path.lineTo(mapX(lon), mapY(lat))));
            path.closePath();
        }
    });
    return path;
}

// The point on the sphere where the map puts (lon, lat). Matches how three.js wraps a
// flat map around SphereGeometry.
function spherePoint(lon, lat, radius) {
    const phi = radians(lon + 180);
    const theta = radians(90 - lat);
    return new THREE.Vector3(
        -radius * Math.cos(phi) * Math.sin(theta),
        radius * Math.cos(theta),
        radius * Math.sin(phi) * Math.sin(theta));
}

// A soft blue glow around the edge of the Earth.
function atmosphere() {
    const material = new THREE.ShaderMaterial({
        vertexShader: `
            varying vec3 vNormal;
            void main() {
                vNormal = normalize(normalMatrix * normal);
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }`,
        fragmentShader: `
            varying vec3 vNormal;
            void main() {
                float glow = pow(max(0.0, 0.72 - dot(vNormal, vec3(0.0, 0.0, 1.0))), 3.0);
                gl_FragColor = vec4(0.45, 0.78, 1.0, 1.0) * glow;
            }`,
        side: THREE.BackSide,
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
    });
    return new THREE.Mesh(new THREE.SphereGeometry(1.14, 64, 32), material);
}

function stars() {
    const positions = [];
    for (let i = 0; i < 1500; i++) {
        const direction = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
        positions.push(...direction.multiplyScalar(30 + Math.random() * 20).toArray());
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    return new THREE.Points(geometry, new THREE.PointsMaterial({ color: "#d6e9ff", size: 0.12, transparent: true, opacity: 0.8 }));
}
