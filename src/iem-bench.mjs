/**
 * IEM latency load model shared by the worker benchmark, the acceptance
 * script, the node:test suite and the browser UI self-check.
 *
 * The measured interval is exactly the task's contract:
 *   踩中目标拍 (beat hit timestamp t0) -> 该席耳返真正起音 (onset segment
 *   timestamp t1), one sample per delivered seat segment.
 */

import { IemDirector } from "./iem.mjs";
import { mulberry32 } from "./framing.mjs";

const perfNow = () => (globalThis.performance && typeof globalThis.performance.now === "function"
  ? globalThis.performance.now()
  : Date.now());

export const IEM_P95_LIMIT_MS = 55;
export const DEFAULT_BENCH = Object.freeze({ workers: 4, seatsPerWorker: 6, beats: 200, textChars: 24 });

/** Ceiling-index percentile matching the benchmark family convention. */
export function percentile(sortedAsc, p) {
  if (!Array.isArray(sortedAsc) || sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.ceil((p / 100) * sortedAsc.length) - 1);
  return sortedAsc[idx];
}

export function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((acc, x) => acc + x, 0);
  return {
    samples: n,
    min: n ? Number(sorted[0].toFixed(4)) : 0,
    p50: Number(percentile(sorted, 50).toFixed(4)),
    p90: Number(percentile(sorted, 90).toFixed(4)),
    p95: Number(percentile(sorted, 95).toFixed(4)),
    p99: Number(percentile(sorted, 99).toFixed(4)),
    max: n ? Number(sorted[n - 1].toFixed(4)) : 0,
    mean: n ? Number((sum / n).toFixed(4)) : 0,
  };
}

function makeCueText(rand, chars, seat, beat) {
  const pool = "指挥耳返提示正文测试林晚林晓赵磊赵蕾第三十四拍入口长音保持弱起接副歌独奏翻页";
  let body = "";
  for (let i = 0; i < chars; i++) body += pool[Math.floor(rand() * pool.length)];
  return `席${seat}拍${beat} ${body}`;
}

/**
 * Run one isolated load slice (normally one worker = 6 seats).
 * Returns per-onset latency samples and statistics.
 */
export function runSeatLoadInProcess(options = {}) {
  const seats = options.seats ?? DEFAULT_BENCH.seatsPerWorker;
  const seatStart = options.seatStart ?? 1;
  const beats = options.beats ?? DEFAULT_BENCH.beats;
  const textChars = options.textChars ?? DEFAULT_BENCH.textChars;
  const seed = options.seed ?? 20251211;
  const now = options.now ?? perfNow;

  const director = new IemDirector({ now });
  const seatNumbers = [];
  for (let i = 0; i < seats; i++) {
    const seat = seatStart + i;
    seatNumbers.push(seat);
    director.bindSeat(seat, `乐手${String(seat).padStart(2, "0")}`, `bench-mus-${seat}`);
  }

  const rand = mulberry32(seed ^ (seatStart * 0x9e3779b1));
  for (let b = 1; b <= beats; b++) {
    for (const seat of seatNumbers) {
      director.assignCue({
        id: `bench-cue-s${seat}-b${b}`,
        seat,
        beat: b,
        text: makeCueText(rand, textChars, seat, b),
        source: "bench",
      });
    }
  }

  const latencySamples = [];
  const beatWallSamples = [];
  const wallStart = now();
  for (let b = 1; b <= beats; b++) {
    const hitAt = now();
    const segments = director.sendBeat(b, { hitAt });
    const after = now();
    beatWallSamples.push(after - hitAt);
    for (const seg of segments) latencySamples.push(seg.latencyMs);
  }
  const wallMs = now() - wallStart;

  const latency = summarizeSamples(latencySamples);
  const beatDispatch = summarizeSamples(beatWallSamples);
  return {
    format: "iem-seat-load-v1",
    seatStart,
    seats,
    seatNumbers,
    beats,
    cueCount: seats * beats,
    onsetCount: latencySamples.length,
    wallMs: Number(wallMs.toFixed(3)),
    latency,
    beatDispatch,
    limitMs: IEM_P95_LIMIT_MS,
    ok: latency.p95 <= IEM_P95_LIMIT_MS,
    samples: latencySamples.map((x) => Number(x.toFixed(4))),
  };
}

/** Pool multiple slice results into the 24-seat aggregate verdict. */
export function aggregateLoadSlices(slices) {
  const all = slices.flatMap((s) => s.samples);
  const pooled = summarizeSamples(all);
  const worstWorkerP95Ms = Number(Math.max(...slices.map((s) => s.latency.p95)).toFixed(4));
  const seats = slices.reduce((n, s) => n + s.seats, 0);
  const ok = pooled.p95 <= IEM_P95_LIMIT_MS && slices.every((s) => s.ok);
  return { pooled, worstWorkerP95Ms, seats, ok };
}
