// Sound effects, made in the browser with the Web Audio API, so there are no sound files
// to download or license. Browsers only allow sound after the player taps or presses a
// key, so the first tap or key press turns it on. The player can mute it (M, or the
// Sound button), and that choice is remembered in this browser.

const MUTE_KEY = "warships.muted";
const MAX_PER_SECOND = 12;   // a busy battle shouldn't turn into noise

let context = null;
let output = null;
let noise = null;
let muted = readMuted();
let recent = [];   // start times of recent sounds, for the limit above

export function setUpAudio() {
    const unlock = () => {
        if (!context) {
            const AudioContext = window.AudioContext || window.webkitAudioContext;
            if (!AudioContext) {
                return;
            }
            context = new AudioContext();
            output = context.createGain();
            output.gain.value = muted ? 0 : 0.6;
            output.connect(context.destination);
            noise = makeNoise(context);
        }
        if (context.state === "suspended") {
            context.resume();
        }
    };
    window.addEventListener("pointerdown", unlock, { capture: true });
    window.addEventListener("keydown", unlock, { capture: true });
}

export function isMuted() {
    return muted;
}

export function setMuted(value) {
    muted = value;
    if (output) {
        output.gain.value = muted ? 0 : 0.6;
    }
    try {
        localStorage.setItem(MUTE_KEY, muted ? "1" : "0");
    } catch {
        // Private windows can refuse storage: it just isn't remembered.
    }
}

// Each sound takes a volume from 0 to 1 (farther away is quieter).
export const sounds = {
    // Your guns: a deep thump with a crack on top.
    fire(volume = 1) {
        play(volume, (c, at, out) => {
            thump(c, at, out, 140, 45, 0.25, 0.9);
            burst(c, at, out, { type: "lowpass", from: 2500, to: 600, length: 0.18, level: 0.5 });
        });
    },
    // A missile landing in the water: a hiss that falls away.
    splash(volume = 1) {
        play(volume, (c, at, out) => {
            burst(c, at, out, { type: "bandpass", from: 1800, to: 400, length: 0.7, level: 0.7, q: 0.8 });
        });
    },
    // A hit: a short explosion.
    hit(volume = 1) {
        play(volume, (c, at, out) => {
            thump(c, at, out, 90, 30, 0.5, 1);
            burst(c, at, out, { type: "lowpass", from: 1400, to: 120, length: 0.9, level: 0.9 });
        });
    },
    // A ship going down: a long explosion and a low rumble.
    sink(volume = 1) {
        play(volume, (c, at, out) => {
            thump(c, at, out, 70, 25, 0.9, 1);
            burst(c, at, out, { type: "lowpass", from: 1000, to: 60, length: 1.8, level: 1 });
            tone(c, at + 0.1, out, { type: "sawtooth", from: 55, to: 35, length: 1.6, level: 0.25, filter: 300 });
        });
    },
    // Setting sail: a ship's horn.
    horn(volume = 1) {
        play(volume, (c, at, out) => {
            tone(c, at, out, { type: "sawtooth", from: 110, to: 108, length: 1.1, level: 0.35, filter: 700 });
            tone(c, at, out, { type: "sawtooth", from: 165, to: 162, length: 1.1, level: 0.25, filter: 700 });
        });
    },
    // You picked up a supply crate: two quick rising notes.
    pickup(volume = 1) {
        play(volume, (c, at, out) => {
            tone(c, at, out, { type: "triangle", from: 880, to: 880, length: 0.12, level: 0.35 });
            tone(c, at + 0.09, out, { type: "triangle", from: 1318.5, to: 1318.5, length: 0.25, level: 0.35 });
        });
    },
    // A hit mended in port: a hammer on steel.
    repair(volume = 1) {
        play(volume, (c, at, out) => {
            burst(c, at, out, { type: "bandpass", from: 3200, to: 2400, length: 0.08, level: 0.6, q: 4 });
            tone(c, at, out, { type: "triangle", from: 1240, to: 1180, length: 0.35, level: 0.2 });
        });
    },
    // Your team rules the sea: four rising notes.
    fanfare(volume = 1) {
        play(volume, (c, at, out) => {
            [523.25, 659.25, 783.99, 1046.5].forEach((note, i) => {
                tone(c, at + i * 0.16, out, { type: "triangle", from: note, to: note, length: i === 3 ? 0.7 : 0.22, level: 0.4 });
            });
        });
    },
};

function play(volume, make) {
    if (!context || muted || volume < 0.05 || context.state !== "running") {
        return;
    }
    const now = context.currentTime;
    recent = recent.filter(time => now - time < 1);
    if (recent.length >= MAX_PER_SECOND) {
        return;
    }
    recent.push(now);
    const gain = context.createGain();
    gain.gain.value = Math.min(1, volume);
    gain.connect(output);
    make(context, now, gain);
}

// A falling sine wave: the body of a gun or an explosion.
function thump(c, at, out, from, to, length, level) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.frequency.setValueAtTime(from, at);
    osc.frequency.exponentialRampToValueAtTime(to, at + length);
    envelope(gain, at, length, level);
    osc.connect(gain).connect(out);
    osc.start(at);
    osc.stop(at + length + 0.05);
}

// Filtered noise: splashes, cracks and the roar of an explosion.
function burst(c, at, out, { type, from, to, length, level, q = 0.7 }) {
    const source = c.createBufferSource();
    source.buffer = noise;
    source.loop = true;   // long sounds outlast the one-second clip
    const filter = c.createBiquadFilter();
    filter.type = type;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(from, at);
    filter.frequency.exponentialRampToValueAtTime(to, at + length);
    const gain = c.createGain();
    envelope(gain, at, length, level);
    source.connect(filter).connect(gain).connect(out);
    source.start(at, Math.random() * 0.5);
    source.stop(at + length + 0.05);
}

// A held note: horns, rumbles and the fanfare.
function tone(c, at, out, { type, from, to, length, level, filter }) {
    const osc = c.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(from, at);
    osc.frequency.linearRampToValueAtTime(to, at + length);
    const gain = c.createGain();
    envelope(gain, at, length, level);
    let node = osc.connect(gain);
    if (filter) {
        const lowpass = c.createBiquadFilter();
        lowpass.type = "lowpass";
        lowpass.frequency.value = filter;
        node = gain.connect(lowpass);
    }
    node.connect(out);
    osc.start(at);
    osc.stop(at + length + 0.05);
}

// Quick rise, then a smooth fade to silence.
function envelope(gain, at, length, level) {
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(level, at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
}

// One second of white noise, reused by every sound.
function makeNoise(c) {
    const buffer = c.createBuffer(1, c.sampleRate, c.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) {
        data[i] = Math.random() * 2 - 1;
    }
    return buffer;
}

function readMuted() {
    try {
        return localStorage.getItem(MUTE_KEY) === "1";
    } catch {
        return false;
    }
}
