const SHARP_NAMES = Object.freeze([
  "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
]);

const LETTER_PITCH = Object.freeze({
  C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11,
});

export function midiToName(midi) {
  if (!Number.isInteger(midi) || midi < 0 || midi > 127) return null;
  return `${SHARP_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

export function nameToMidi(name) {
  if (typeof name !== "string") return null;
  const match = /^([A-G])(#|b)?(-?\d{1,2})$/.exec(name);
  if (!match) return null;
  const [, letter, accidental, octaveText] = match;
  const octave = Number(octaveText);
  if (!Number.isInteger(octave) || octave < -1 || octave > 9) return null;
  let semitone = LETTER_PITCH[letter] + (octave + 1) * 12;
  if (accidental === "#") semitone += 1;
  if (accidental === "b") semitone -= 1;
  if (semitone < 0 || semitone > 127) return null;
  return semitone;
}

export function normalizeKey({ midi, key }) {
  if (Number.isInteger(midi)) {
    if (midi < 0 || midi > 127) return null;
    if (key != null && nameToMidi(key) !== midi) return null;
    return { midi, key: midiToName(midi) };
  }
  if (typeof key === "string") {
    const parsed = nameToMidi(key);
    if (parsed == null) return null;
    return { midi: parsed, key: midiToName(parsed) };
  }
  return null;
}
