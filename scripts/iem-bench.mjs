/**
 * Four-core × 6-seat = 24-seat IEM latency benchmark.
 *
 * Spawns exactly four worker threads (one per simulated core slice), each
 * driving six receiver seats through 200 target beats (1200 cues per worker,
 * 4800 total). Every delivered segment contributes a beat-hit -> onset
 * latency sample. Hard gate: pooled P95 <= 55 ms.
 *
 * Writes reports/iem-bench-report.json (format iem-bench-v1) and exits
 * non-zero when the gate fails.
 */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { aggregateLoadSlices, IEM_P95_LIMIT_MS } from "../src/iem-bench.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const reportsDir = path.join(root, "reports");
const WORKER_COUNT = Number(process.env.IEM_BENCH_WORKERS ?? 4);
const SEATS_PER_WORKER = Number(process.env.IEM_BENCH_SEATS_PER_WORKER ?? 6);
const BEATS = Number(process.env.IEM_BENCH_BEATS ?? 200);
const TIMEOUT_MS = 120_000;

function runWorker(workerId, seatStart) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./iem-bench-worker.mjs", import.meta.url));
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(new Error(`iem bench worker ${workerId} timed out`));
    }, TIMEOUT_MS);

    worker.on("message", (m) => {
      if (m?.type === "result" && m.workerId === workerId) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().then(() => resolve(m.result), reject);
      } else if (m?.type === "error" && m.workerId === workerId) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().then(() => reject(new Error(m.error)), reject);
      }
    });
    worker.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    worker.on("exit", (code) => {
      if (!settled && code !== 0) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`iem bench worker ${workerId} exited ${code}`));
      }
    });
    worker.postMessage({ type: "run", id: `w${workerId}`, workerId, seats: SEATS_PER_WORKER, seatStart, beats: BEATS });
  });
}

async function main() {
  const wall0 = performance.now();
  const slices = await Promise.all(
    Array.from({ length: WORKER_COUNT }, (_, i) => runWorker(i, i * SEATS_PER_WORKER + 1)),
  );
  const wallMs = Number((performance.now() - wall0).toFixed(3));
  const verdict = aggregateLoadSlices(slices);

  const report = {
    format: "iem-bench-v1",
    generatedAt: new Date().toISOString(),
    ok: verdict.ok,
    thresholdMs: IEM_P95_LIMIT_MS,
    wallMs,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? null,
      workerThreads: WORKER_COUNT,
      seatsPerWorker: SEATS_PER_WORKER,
      totalSeats: verdict.seats,
      beats: BEATS,
      totalCues: slices.reduce((n, s) => n + s.cueCount, 0),
      totalOnsets: verdict.pooled.samples,
    },
    pooledLatency: verdict.pooled,
    worstWorkerP95Ms: verdict.worstWorkerP95Ms,
    workers: slices.map((s, i) => ({
      workerId: i,
      seatStart: s.seatStart,
      seatNumbers: s.seatNumbers,
      cueCount: s.cueCount,
      onsetCount: s.onsetCount,
      wallMs: s.wallMs,
      latency: s.latency,
      beatDispatch: s.beatDispatch,
      ok: s.ok,
    })),
  };

  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, "iem-bench-report.json"), JSON.stringify(report, null, 2) + "\n");

  console.log(`[iem-bench] ${WORKER_COUNT} workers x ${SEATS_PER_WORKER} seats = ${verdict.seats} seats, ${BEATS} beats`);
  console.log(`[iem-bench] pooled samples=${verdict.pooled.samples} P50=${verdict.pooled.p50}ms P95=${verdict.pooled.p95}ms P99=${verdict.pooled.p99}ms max=${verdict.pooled.max}ms`);
  console.log(`[iem-bench] worst worker P95=${verdict.worstWorkerP95Ms}ms gate<=${IEM_P95_LIMIT_MS}ms -> ${verdict.ok ? "PASS" : "FAIL"}`);
  for (const w of report.workers) {
    console.log(`  worker ${w.workerId}: seats ${w.seatNumbers[0]}..${w.seatNumbers.at(-1)} P95=${w.latency.p95}ms max=${w.latency.max}ms`);
  }
  console.log(`[iem-bench] report -> reports/iem-bench-report.json`);

  if (!report.ok) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
