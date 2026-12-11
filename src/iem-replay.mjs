/**
 * Adversarial replay kit for the IEM streaming guarantees.
 *
 * Used by scripts/iem-acceptance.mjs and test/iem.test.mjs so both the
 * external-style acceptance run and the shipped node:test suite exercise the
 * exact same byte-cut / foreign-track interleave machinery.
 */

import { IemDirector, parseIemStream, canonicalIemSnapshot } from "./iem.mjs";
import { cutPlans, slicePlan } from "./framing.mjs";

export function encodeBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof input === "string") return new TextEncoder().encode(input);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError("expected string or bytes");
}

export function decodeBytes(bytes) {
  return new TextDecoder("utf-8").decode(bytes);
}

/** One-shot whole-track oracle snapshot. */
export function oneShot(jsonl, options = {}) {
  return parseIemStream(jsonl, options);
}

/**
 * Replay a JSONL tape through one director using an explicit chunk-size plan.
 * Every chunk is fed as bytes so mid-UTF-8 / mid-frame cuts are real.
 */
export function replayPlan(jsonlOrBytes, sizes, options = {}) {
  const bytes = encodeBytes(jsonlOrBytes);
  const director = new IemDirector(options.directorOptions ?? {});
  for (const chunk of slicePlan(bytes, sizes)) director.pushCue(chunk);
  director.flush();
  return { snapshot: director.snapshot(), director, bytes };
}

/** Replay with the named deterministic cut plan (byte-at-a-time, fixed-3...). */
export function replayNamedPlan(jsonl, planName, options = {}) {
  const bytes = encodeBytes(jsonl);
  const plan = cutPlans(bytes.length).find((p) => p.name === planName);
  if (!plan) throw new Error(`unknown plan ${planName}`);
  return replayPlan(bytes, plan.sizes, options);
}

/** Two-chunk replay cut exactly at a byte offset. */
export function replayAtCut(jsonl, cut, options = {}) {
  const bytes = encodeBytes(jsonl);
  const sizes = [Math.max(0, Math.min(cut, bytes.length)), Math.max(0, bytes.length - cut)];
  return replayPlan(bytes, sizes, options);
}

/**
 * Find byte offsets that fall inside the numeric/string values of sensitive
 * fields ("seat", "beat") plus every byte of CJK text values. These are the
 * targeted "cut inside receiver seat number and beat field" positions.
 */
export function sensitiveCutOffsets(jsonl) {
  const bytes = encodeBytes(jsonl);
  const offsets = new Set();
  let lineStart = 0;
  for (const rawLine of jsonl.split("\n")) {
    const lineBytes = encodeBytes(rawLine);
    for (const field of ["seat", "beat", "seatNo", "targetBeat", "onsetBeat"]) {
      const re = new RegExp(`"${field}"\\s*:\\s*("?)([^",}\\]\\s]+)\\1`);
      const m = re.exec(rawLine);
      if (m) {
        const value = m[2];
        const valuePos = m.index + m[0].indexOf(value);
        for (let k = 0; k < value.length; k++) offsets.add(lineStart + valuePos + k);
        offsets.add(lineStart + m.index + m[0].length);
      }
    }
    // Every byte position inside CJK runs of the line.
    const cjk = /[⺀-鿿豈-﫿]/g;
    let cm;
    while ((cm = cjk.exec(rawLine))) {
      const charBytes = encodeBytes(cm[0]);
      const charByteStart = encodeBytes(rawLine.slice(0, cm.index)).length;
      for (let k = 0; k < charBytes.length; k++) offsets.add(lineStart + charByteStart + k);
    }
    lineStart += lineBytes.length + 1; // account for the LF separator
  }
  return [...offsets].filter((c) => c > 0 && c < bytes.length).sort((a, b) => a - b);
}

function deepDiff(a, b, path = "$", out = [], limit = 20) {
  if (out.length >= limit) return out;
  if (a === b) return out;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) {
      out.push({ path, expected: a, actual: b });
      return out;
    }
    for (let i = 0; i < a.length; i++) deepDiff(a[i], b[i], `${path}[${i}]`, out, limit);
    return out;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    out.push({ path, expected: a, actual: b });
    return out;
  }
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  for (const k of [...keys].sort()) {
    deepDiff(a?.[k], b?.[k], `${path}.${k}`, out, limit);
    if (out.length >= limit) break;
  }
  return out;
}

/** Compare two snapshots through the canonical semantic projection. */
export function diffSnapshots(a, b, { ignoreCounters = false } = {}) {
  const ca = canonicalIemSnapshot(a);
  const cb = canonicalIemSnapshot(b);
  if (ignoreCounters) {
    delete ca.counters;
    delete cb.counters;
  }
  return deepDiff(ca, cb);
}

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * Replay the IEM cue track and a foreign track through ONE director using
 * independent per-channel byte reassembly, with both streams cut at arbitrary
 * chunk boundaries and chunks hard-inserted alternately. This models the
 * validator cutting the cue stream at arbitrary bytes while another track's
 * data is inserted and replayed together.
 */
export function replayInterleavedChannels({ cueJsonl, foreignJsonl, cueSizes, foreignSizes = [17], directorOptions = {} }) {
  const cueBytes = encodeBytes(cueJsonl);
  const foreignBytes = encodeBytes(foreignJsonl);
  const cueChunks = slicePlan(cueBytes, cueSizes);
  const foreignChunks = slicePlan(foreignBytes, foreignSizes);
  const director = new IemDirector(directorOptions);
  const n = Math.max(cueChunks.length, foreignChunks.length);
  for (let i = 0; i < n; i++) {
    if (cueChunks[i]) director.pushCue(cueChunks[i]);
    if (foreignChunks[i]) director.pushAudience(foreignChunks[i]);
  }
  director.flush();
  return { snapshot: director.snapshot(), director };
}

/** Replay a lane-multiplexed tape with a cut plan through the mux framer. */
export function replayMuxPlan(muxJsonl, sizes, options = {}) {
  const bytes = encodeBytes(muxJsonl);
  const director = new IemDirector(options.directorOptions ?? {});
  for (const chunk of slicePlan(bytes, sizes)) director.pushMux(chunk);
  director.flush();
  return { snapshot: director.snapshot(), director, bytes };
}

/** Convenience: run every built-in cut plan and return per-plan diffs. */
export function runAllCutPlans(jsonl, oracleSnapshot, options = {}) {
  const bytes = encodeBytes(jsonl);
  const results = [];
  for (const plan of cutPlans(bytes.length, options.planSeed ? { seed: options.planSeed } : {})) {
    const { snapshot } = replayPlan(bytes, plan.sizes, options);
    const diff = diffSnapshots(oracleSnapshot, snapshot);
    results.push({ name: plan.name, chunks: plan.sizes.length, cutPoints: plan.sizes.length - 1, ok: diff.length === 0, diff });
  }
  return results;
}
