import * as THREE from "three";

// The sea and the sky for the 3D view, as small custom shaders.

export const SUN_DIRECTION = new THREE.Vector3(0.45, 0.3, -0.84).normalize();
export const COLORS = {
    horizon: new THREE.Color("#c4d9e4"),   // also the haze (fog) color
    zenith: new THREE.Color("#3a76b2"),
    sun: new THREE.Color("#fff1d6"),
    deepWater: new THREE.Color("#0a2c42"),
    shallowWater: new THREE.Color("#1d6a88"),
};

// Waves repeat every PERIOD ship-lengths. Every wave below fits a whole number of times
// into that, so the pattern can be measured from a moving origin near the camera (keeping
// the numbers small and precise) without any visible seam.
const PERIOD = 64.0;

// The water: one big flat plane. The waves are only in the lighting. Each pixel works out
// a wave slope, then mixes the water's own color with a reflection of the sky (more
// reflection at grazing angles, like real water) plus glints of sunlight.
export function makeWater(sizeKm, waveLengthKm, fogNear, fogFar) {
    const material = new THREE.ShaderMaterial({
        uniforms: {
            uTime: { value: 0 },
            uOrigin: { value: new THREE.Vector2() },
            uScale: { value: waveLengthKm },
            uSunDir: { value: SUN_DIRECTION },
            uSunColor: { value: COLORS.sun },
            uDeep: { value: COLORS.deepWater },
            uShallow: { value: COLORS.shallowWater },
            uHorizon: { value: COLORS.horizon },
            uZenith: { value: COLORS.zenith },
            uFogNear: { value: fogNear },
            uFogFar: { value: fogFar },
        },
        vertexShader: /* glsl */ `
            #include <common>
            #include <logdepthbuf_pars_vertex>
            varying vec3 vWorld;
            void main() {
                vec4 world = modelMatrix * vec4(position, 1.0);
                vWorld = world.xyz;
                gl_Position = projectionMatrix * viewMatrix * world;
                #include <logdepthbuf_vertex>
            }`,
        fragmentShader: /* glsl */ `
            #include <common>
            #include <logdepthbuf_pars_fragment>
            uniform float uTime;
            uniform vec2 uOrigin;
            uniform float uScale;
            uniform vec3 uSunDir;
            uniform vec3 uSunColor;
            uniform vec3 uDeep;
            uniform vec3 uShallow;
            uniform vec3 uHorizon;
            uniform vec3 uZenith;
            uniform float uFogNear;
            uniform float uFogFar;
            varying vec3 vWorld;

            const float PERIOD = ${PERIOD.toFixed(1)};

            // The slope of one sine wave. n = how many times it repeats per PERIOD along x and z.
            vec2 wave(vec2 p, vec2 n, float amplitude, float speed) {
                vec2 k = n * (6.2831853 / PERIOD);
                float phase = dot(k, p) - speed * sqrt(length(k)) * uTime;
                return amplitude * k * cos(phase);
            }

            void main() {
                #include <logdepthbuf_fragment>
                vec2 p = (vWorld.xz - uOrigin) / uScale;
                float dist = length(cameraPosition - vWorld);

                // Big swells plus small chop. Far away the waves fade out, which hides
                // shimmering and makes the distant sea glassy.
                vec2 slope = wave(p, vec2(40.0, 8.0), 0.030, 1.0)
                           + wave(p, vec2(-30.0, 50.0), 0.018, 1.1)
                           + wave(p, vec2(70.0, -58.0), 0.009, 1.2)
                           + wave(p, vec2(-100.0, -101.0), 0.004, 1.3)
                           + wave(p, vec2(160.0, 140.0), 0.0022, 1.4)
                           + wave(p, vec2(-230.0, 95.0), 0.0012, 1.5);
                slope *= 1.0 - smoothstep(8.0 * uScale, 90.0 * uScale, dist);

                vec3 normal = normalize(vec3(-slope.x, 1.0, -slope.y));
                vec3 toCamera = normalize(cameraPosition - vWorld);
                vec3 reflected = reflect(-toCamera, normal);

                float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(normal, toCamera), 0.0), 5.0);
                vec3 sky = mix(uHorizon, uZenith, pow(clamp(reflected.y, 0.0, 1.0), 0.5));
                float sunAngle = max(dot(reflected, uSunDir), 0.0);
                vec3 glint = uSunColor * (pow(sunAngle, 700.0) * 7.0 + pow(sunAngle, 60.0) * 0.25);
                vec3 body = mix(uDeep, uShallow, 0.2 + 0.4 * max(dot(normal, uSunDir), 0.0));

                vec3 color = mix(body, sky, fresnel) + glint;
                color = mix(color, uHorizon, smoothstep(uFogNear, uFogFar, dist));
                gl_FragColor = vec4(color, 1.0);
                #include <tonemapping_fragment>
                #include <colorspace_fragment>
            }`,
    });
    const water = new THREE.Mesh(new THREE.PlaneGeometry(sizeKm, sizeKm), material);
    water.rotation.x = -Math.PI / 2;
    water.frustumCulled = false;
    return water;
}

// Keeps the waves moving and their origin near the camera.
export function updateWater(water, camera, nowMs) {
    const uniforms = water.material.uniforms;
    const repeat = PERIOD * uniforms.uScale.value;
    uniforms.uTime.value = nowMs / 1000;
    uniforms.uOrigin.value.set(
        Math.floor(camera.position.x / repeat) * repeat,
        Math.floor(camera.position.z / repeat) * repeat);
}

// The sky: a big sphere around the camera, hazy at the horizon, deep blue overhead,
// with the sun in it (the same sun the water reflects).
export function makeSky(radiusKm) {
    const material = new THREE.ShaderMaterial({
        uniforms: {
            uSunDir: { value: SUN_DIRECTION },
            uSunColor: { value: COLORS.sun },
            uHorizon: { value: COLORS.horizon },
            uZenith: { value: COLORS.zenith },
        },
        vertexShader: /* glsl */ `
            varying vec3 vDirection;
            void main() {
                vDirection = position;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }`,
        fragmentShader: /* glsl */ `
            uniform vec3 uSunDir;
            uniform vec3 uSunColor;
            uniform vec3 uHorizon;
            uniform vec3 uZenith;
            varying vec3 vDirection;
            void main() {
                vec3 direction = normalize(vDirection);
                vec3 color = mix(uHorizon, uZenith, pow(clamp(direction.y, 0.0, 1.0), 0.45));
                float sun = max(dot(direction, uSunDir), 0.0);
                color += uSunColor * (pow(sun, 1500.0) * 10.0 + pow(sun, 14.0) * 0.2);
                gl_FragColor = vec4(color, 1.0);
                #include <tonemapping_fragment>
                #include <colorspace_fragment>
            }`,
        side: THREE.BackSide,
        depthWrite: false,
        depthTest: false,
    });
    const sky = new THREE.Mesh(new THREE.SphereGeometry(radiusKm, 32, 16), material);
    sky.renderOrder = -1;   // drawn first, behind everything
    sky.frustumCulled = false;
    return sky;
}
