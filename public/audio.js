const SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function midiToName(midi) {
  return `${SHARP[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

function nameToMidi(name) {
  const m = /^([A-G])(#|b)?(-?\d{1,2})$/.exec(name ?? "");
  if (!m) return null;
  const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]];
  const octave = Number(m[3]);
  let semi = base + (octave + 1) * 12;
  if (m[2] === "#") semi += 1;
  if (m[2] === "b") semi -= 1;
  return semi >= 0 && semi <= 127 ? semi : null;
}

/**
 * Plays sounding keys with Web Audio. Cue notes from hint text are never
 * passed here — only callers that received a score-lane note may call play().
 * A lightweight WAV-ish tone via an oscillator keeps the demo dependency-free.
 */
export function createAudio({ volume = 0.18 } = {}) {
  let ctx = null;
  let enabled = false;

  function ensure() {
    if (!ctx) {
      const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!Ctor) return null;
      ctx = new Ctor();
    }
    if (ctx.state === "suspended") ctx.resume();
    return ctx;
  }

  function setEnabled(on) {
    enabled = on;
    if (on) ensure();
  }

  function play(midi) {
    if (!enabled) return;
    const audio = ensure();
    if (!audio) return;
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    osc.frequency.value = freq;
    osc.type = "triangle";
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(volume, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    osc.connect(gain).connect(audio.destination);
    osc.start(now);
    osc.stop(now + 0.36);
  }

  return {
    setEnabled,
    play,
    midiToName,
    nameToMidi,
    get enabled() {
      return enabled;
    },
  };
}
