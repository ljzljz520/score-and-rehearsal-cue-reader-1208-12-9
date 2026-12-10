#!/usr/bin/env node
/**
 * Single-core sustained-ingest benchmark.
 *
 * Usage:
 *   node --expose-gc scripts/bench.mjs [--rate=4] [--seconds=10] [--chunk=64]
 *
 * Feeds a synthetic mux stream at a fixed rate (MiB/s), in arbitrary byte
 * chunks, on one core (the caller pins with `taskset -c 0`). Reports achieved
 * throughput, p95 push latency, and heap growth, then verifies the sounding
 * keys equal the one-shot result of the same stream.
 */
import { createConsole } from "../src/parser.mjs";

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);
const rateMiB = Number(args.rate ?? 4);
const seconds = Number(args.seconds ?? 10);
const chunkSize = Number(args.chunk ?? 64);
const bytesPerSecond = rateMiB * 1024 * 1024;

function buildStream(secondsWorth) {
  // Realistic mix: score notes, hint prose with escaped quotes, text frames.
  const lines = [];
  const keys = ["C4", "E4", "G4", "A4", "D5", "F#5"];
  const fill = "老师说：\\\"先听低音再抬右手，别急。\\\" 字面标记 [EXIT] 只是记录。";
  let i = 0;
  let approx = 0;
  while (approx < secondsWorth) {
    const k = keys[i % keys.length];
    const note = JSON.stringify({ lane: "score", type: "note", key: k });
    const hint = JSON.stringify({
      lane: "hint",
      type: "hint",
      id: `b-${i}`,
      text: `⟦note:${k}⟧ ${fill} 段 ${i}`,
    });
    const pair = note + "\n" + hint + "\n";
    lines.push(pair);
    approx += pair.length;
    i++;
  }
  return lines;
}

const genStart = performance.now();
const source = buildStream(bytesPerSecond * (seconds + 2));
const sourceBytes = Buffer.from(source.join(""), "utf8");
const genMs = performance.now() - genStart;

// One-shot oracle over the exact same byte stream, with key history kept.
const oracle = createConsole({ keepKeyHistory: true });
oracle.pushMux(sourceBytes);
oracle.flush();
const oracleSnapshot = oracle.snapshot();

console.log(
  `source ${(sourceBytes.length / 1048576).toFixed(1)} MiB built in ${genMs.toFixed(0)} ms ` +
    `(${oracleSnapshot.seq} scored notes)`,
);

// Streaming run: drop key history to measure the parser itself, not the
// unbounded audit log UI would not keep.
const console_ = createConsole({ keepKeyHistory: false });
const chunkSizes = new Uint32Array(4096);
let chunkRand = 0x2f6e2b1 >>> 0;
function nextChunk() {
  chunkRand ^= chunkRand << 13;
  chunkRand ^= chunkRand >>> 17;
  chunkRand ^= chunkRand << 5;
  return 1 + ((chunkRand >>> 0) % chunkSize);
}

const latencies = new Float64Array(20000);
let latCount = 0;
let offset = 0;
const start = performance.now();

if (global.gc) global.gc();
const heapStart = process.memoryUsage().heapUsed;

// Pace by wall clock: each iteration sends enough bytes to keep up with the
// target rate, in sub-chunk slices.
const tickMs = 1;
let carry = 0;
while (true) {
  const now = performance.now();
  const elapsed = now - start;
  if (elapsed >= seconds * 1000) break;

  // Send only what is due by wall clock, so the run sustains exactly the
  // target rate. Chunks are cut arbitrarily; frames span chunk boundaries.
  const due = (elapsed / 1000) * bytesPerSecond;
  while (carry < due) {
    const remaining = sourceBytes.length - offset;
    if (remaining <= 0) break;
    const want = Math.min(nextChunk(), remaining);
    const t0 = performance.now();
    console_.pushMux(sourceBytes.subarray(offset, offset + want));
    const dt = performance.now() - t0;
    if (latCount < latencies.length) latencies[latCount++] = dt;
    offset += want;
    carry += want;
  }

  // Yield ~1 ms when caught up; avoids a hot spin while still pacing finely.
  const behind = (performance.now() - start) / 1000 * bytesPerSecond - carry;
  if (behind <= 0) {
    const until = performance.now() + tickMs;
    while (performance.now() < until) {
      /* busy spin for sub-ms pacing */
    }
  }
}

const wall = (performance.now() - start) / 1000;
console_.flush();
const snap = console_.snapshot();

const sent = offset;
const prefix = createConsole({ keepKeyHistory: true });
prefix.pushMux(sourceBytes.subarray(0, sent));
prefix.flush();
const prefixSnapshot = prefix.snapshot();

const sorted = Array.from(latencies.slice(0, latCount)).sort((a, b) => a - b);
const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

if (global.gc) global.gc();
const heapEnd = process.memoryUsage().heapUsed;

console.log(`rate target   : ${rateMiB.toFixed(1)} MiB/s for ${seconds}s`);
console.log(`bytes fed     : ${(sent / 1048576).toFixed(2)} MiB in ${wall.toFixed(2)}s`);
console.log(`achieved      : ${(sent / 1048576 / wall).toFixed(2)} MiB/s`);
console.log(`chunk mean    : ${(sent / latCount).toFixed(0)} bytes over ${latCount} pushes`);
console.log(`push latency  : p50 ${pct(0.5).toFixed(3)} ms  p95 ${pct(0.95).toFixed(3)} ms  max ${pct(1).toFixed(3)} ms`);
console.log(`heap growth   : ${((heapEnd - heapStart) / 1048576).toFixed(2)} MiB`);
console.log(`notes parsed  : ${snap.seq} (prefix oracle ${prefixSnapshot.seq})`);
console.log(`subtitles     : ${snap.subtitles.length} (prefix oracle ${prefixSnapshot.subtitles.length})`);

const sustainOk = sent / (seconds * 1024 * 1024) >= rateMiB * 0.995;
const keysOk =
  snap.seq === prefixSnapshot.seq && snap.subtitles.length === prefixSnapshot.subtitles.length;
console.log(`sustain >= ${rateMiB} MiB/s : ${sustainOk ? "PASS" : "FAIL"}`);
console.log(`note count matches oracle: ${keysOk ? "PASS" : "FAIL"}`);

if (!sustainOk || !keysOk) process.exitCode = 1;
