import * as THREE from "three";

// Warship models built from simple shapes. The bow points north (-z), the waterline is
// y = 0, and every size is a fraction of the ship's length, so one set of code makes all
// three classes at any scale.

export function buildShip(classIndex, length, teamColor) {
    const width = length * 0.15;
    const deck = length * 0.06;   // main deck height above the water
    const m = materials(teamColor);
    const model = new THREE.Group();

    model.add(hull(length, width, deck, m));
    // Team color: a stripe down the middle of the deck.
    model.add(box(width * 0.16, length * 0.004, length * 0.6, 0, deck, length * 0.04, m.team));

    const build = [battleship, destroyer, patrolBoat][classIndex] ?? destroyer;
    const parts = build(model, length, width, deck, m);
    return { model, ...parts };
}

function materials(teamColor) {
    return {
        hull: new THREE.MeshStandardMaterial({ color: "#5d666d", roughness: 0.55, metalness: 0.25 }),
        deck: new THREE.MeshStandardMaterial({ color: "#8b857a", roughness: 0.85, metalness: 0.05 }),
        top: new THREE.MeshStandardMaterial({ color: "#acb5bc", roughness: 0.5, metalness: 0.2 }),
        dark: new THREE.MeshStandardMaterial({ color: "#2b3034", roughness: 0.6, metalness: 0.3 }),
        boot: new THREE.MeshStandardMaterial({ color: "#5e211d", roughness: 0.7, metalness: 0.1 }),
        glass: new THREE.MeshStandardMaterial({ color: "#14222c", roughness: 0.15, metalness: 0.7 }),
        team: new THREE.MeshStandardMaterial({ color: teamColor, emissive: teamColor, emissiveIntensity: 0.35, roughness: 0.5 }),
    };
}

// The hull seen from above: a pointed, curved bow and a rounded stern.
function hullOutline(length, width) {
    const half = width / 2;
    const s = new THREE.Shape();
    s.moveTo(0, length * 0.5);
    s.quadraticCurveTo(half, length * 0.32, half, length * 0.12);
    s.lineTo(half, -length * 0.38);
    s.quadraticCurveTo(half, -length * 0.5, half * 0.6, -length * 0.5);
    s.lineTo(-half * 0.6, -length * 0.5);
    s.quadraticCurveTo(-half, -length * 0.5, -half, -length * 0.38);
    s.lineTo(-half, length * 0.12);
    s.quadraticCurveTo(-half, length * 0.32, 0, length * 0.5);
    return s;
}

function hull(length, width, deck, m) {
    const group = new THREE.Group();
    const below = length * 0.03;   // how far the hull sits below the waterline

    // Extruding the outline upward gives grey sides and a deck-colored top.
    const sides = new THREE.ExtrudeGeometry(hullOutline(length, width), {
        depth: deck + below,
        bevelEnabled: true,
        bevelThickness: length * 0.003,
        bevelSize: length * 0.003,
        bevelSegments: 2,
        curveSegments: 10,
    });
    sides.rotateX(-Math.PI / 2);   // outline's +y (bow) -> north (-z), extrusion -> up
    const main = new THREE.Mesh(sides, [m.deck, m.hull]);   // [top and bottom, sides]
    main.position.y = -below;
    group.add(main);

    // A dark red band along the waterline, like a real warship's hull paint.
    const band = new THREE.ExtrudeGeometry(hullOutline(length * 1.006, width * 1.06), {
        depth: length * 0.02,
        bevelEnabled: false,
        curveSegments: 10,
    });
    band.rotateX(-Math.PI / 2);
    const boot = new THREE.Mesh(band, m.boot);
    boot.position.y = -length * 0.012;
    group.add(boot);
    return group;
}

// Each class returns its spinning radar and where its smoke comes out when damaged.

function battleship(model, length, width, deck, m) {
    model.add(at(turret(length, width * 0.46, 2, -1, m), 0, deck, -length * 0.31));
    const barbette = new THREE.Mesh(new THREE.CylinderGeometry(width * 0.24, width * 0.26, length * 0.025, 20), m.top);
    barbette.position.set(0, deck + length * 0.0125, -length * 0.19);
    model.add(barbette);
    model.add(at(turret(length, width * 0.44, 2, -1, m), 0, deck + length * 0.025, -length * 0.19));
    model.add(at(turret(length, width * 0.46, 2, 1, m), 0, deck, length * 0.31));

    model.add(box(width * 0.62, length * 0.05, length * 0.26, 0, deck, length * 0.02, m.top));
    model.add(box(width * 0.42, length * 0.07, length * 0.08, 0, deck + length * 0.05, -length * 0.06, m.top));
    model.add(box(width * 0.44, length * 0.012, length * 0.083, 0, deck + length * 0.095, -length * 0.06, m.glass));
    model.add(box(width * 0.3, length * 0.035, length * 0.05, 0, deck + length * 0.12, -length * 0.06, m.top));
    model.add(at(funnel(length, length * 0.03, length * 0.08, m), 0, deck + length * 0.05, length * 0.1));

    const { group, radar } = mast(length, width, length * 0.11, m);
    model.add(at(group, 0, deck + length * 0.155, -length * 0.06));
    return { radar, smokeHeight: deck + length * 0.13, smokeZ: length * 0.1 };
}

function destroyer(model, length, width, deck, m) {
    model.add(at(turret(length, width * 0.4, 1, -1, m), 0, deck, -length * 0.3));
    model.add(at(turret(length, width * 0.4, 1, 1, m), 0, deck, length * 0.34));

    model.add(box(width * 0.62, length * 0.045, length * 0.22, 0, deck, -length * 0.1, m.top));
    model.add(box(width * 0.5, length * 0.045, length * 0.08, 0, deck + length * 0.045, -length * 0.14, m.top));
    model.add(box(width * 0.52, length * 0.012, length * 0.083, 0, deck + length * 0.07, -length * 0.14, m.glass));
    model.add(at(funnel(length, length * 0.022, length * 0.07, m), 0, deck, length * 0.05));
    model.add(at(funnel(length, length * 0.022, length * 0.07, m), 0, deck, length * 0.15));
    model.add(box(width * 0.35, length * 0.015, length * 0.07, 0, deck, length * 0.24, m.dark));   // torpedo tubes

    const { group, radar } = mast(length, width, length * 0.12, m);
    model.add(at(group, 0, deck + length * 0.09, -length * 0.08));
    return { radar, smokeHeight: deck + length * 0.07, smokeZ: length * 0.1 };
}

function patrolBoat(model, length, width, deck, m) {
    model.add(at(turret(length, width * 0.34, 1, -1, m), 0, deck, -length * 0.27));

    model.add(box(width * 0.64, length * 0.06, length * 0.28, 0, deck, length * 0.04, m.top));
    model.add(box(width * 0.66, length * 0.022, length * 0.07, 0, deck + length * 0.035, -length * 0.08, m.glass));
    model.add(box(width * 0.5, length * 0.03, length * 0.1, 0, deck + length * 0.06, length * 0.03, m.top));

    const { group, radar } = mast(length, width, length * 0.08, m);
    model.add(at(group, 0, deck + length * 0.09, length * 0.04));
    return { radar, smokeHeight: deck + length * 0.08, smokeZ: length * 0.08 };
}

// A gun turret on a round base. facing -1 points the barrels forward, 1 points them aft.
function turret(length, size, barrels, facing, m) {
    const group = new THREE.Group();
    const base = new THREE.Mesh(new THREE.CylinderGeometry(size * 0.5, size * 0.55, length * 0.02, 20), m.top);
    base.position.y = length * 0.01;
    group.add(base);
    group.add(box(size * 0.85, length * 0.026, size * 0.95, 0, length * 0.012, facing * size * 0.05, m.top));
    for (let i = 0; i < barrels; i++) {
        const barrel = new THREE.Mesh(new THREE.CylinderGeometry(length * 0.0045, length * 0.0055, length * 0.12, 8), m.dark);
        barrel.rotation.x = Math.PI / 2;
        barrel.position.set((i - (barrels - 1) / 2) * size * 0.3, length * 0.028, facing * (size * 0.45 + length * 0.06));
        group.add(barrel);
    }
    return group;
}

function funnel(length, radius, height, m) {
    const group = new THREE.Group();
    const stack = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius * 1.1, height, 16), m.top);
    stack.position.y = height / 2;
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(radius * 1.02, radius * 1.02, height * 0.15, 16), m.dark);
    cap.position.y = height * 0.95;
    group.add(stack, cap);
    return group;
}

// A mast with a yard, a team flag and a radar that spins on top.
function mast(length, width, height, m) {
    const group = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(length * 0.003, length * 0.004, height, 6), m.dark);
    pole.position.y = height / 2;
    group.add(pole);
    group.add(box(width * 0.6, length * 0.003, length * 0.003, 0, height * 0.72, 0, m.dark));
    group.add(box(length * 0.0015, length * 0.02, length * 0.035, 0, height * 0.78, length * 0.02, m.team));
    const radar = new THREE.Group();
    radar.position.y = height;
    radar.add(box(width * 0.4, length * 0.012, length * 0.005, 0, 0, 0, m.top));
    group.add(radar);
    return { group, radar };
}

function box(w, h, d, x, y, z, material) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
    mesh.position.set(x, y + h / 2, z);
    return mesh;
}

function at(object, x, y, z) {
    object.position.set(x, y, z);
    return object;
}
