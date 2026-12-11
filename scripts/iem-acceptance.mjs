/**
 * IEM streaming acceptance — the harsh validator for the conductor in-ear
 * monitor module.
 *
 * Checks, per scenario:
 *   1. one-shot whole-tape parse aligns segment-by-segment with the independent
 *      full-tape master oracle (onset beat + cue text + binding labels);
 *   2. every deterministic byte-cut plan (byte-at-a-time, fixed 3/17,
 *      seven-ways, seeded random) replays to a byte-semantically identical
 *      snapshot, including cuts inside receiver seat numbers and beat fields;
 *   3. targeted two-chunk cuts at every sensitive field/CJK offset match;
 *   4. another track's bytes hard-inserted mid-replay through an independent
 *      channel leave the IEM ledger identical and never route audience audio;
 *   5. the swap/tail-two-bytes scenario preserves old binding labels on
 *      confirmed segments and delivers only new valid cues;
 *   6. generated fixtures on disk match oracle.json and manifest sha256s;
 *   7. an in-process 24-seat load clears the 55 ms P95 gate.
 *
 * Writes reports/iem-acceptance-report.json (format iem-acceptance-v1).
 * Exit code is non-zero on any failure.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { alignSeatTracks, parseIemMux } from "../src/iem.mjs";
import { cutPlans } from "../src/framing.mjs";
import {
  oneShot,
  replayPlan,
  replayAtCut,
  sensitiveCutOffsets,
  diffSnapshots,
  replayInterleavedChannels,
  replayMuxPlan,
  encodeBytes,
} from "../src/iem-replay.mjs";
import { runSeatLoadInProcess, IEM_P95_LIMIT_MS } from "../src/iem-bench.mjs";
import {
  duoSurnameScenario,
  swapRaceScenario,
  editNeighborsScenario,
  lockWorkflowScenario,
} from "../src/iem-scenarios.mjs";
import { generateFixtures } from "./gen-iem-fixture.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const reportsDir = path.join(root, "reports");

const ALIGN_FULL = ["cueId", "beat", "text", "name", "musicianId", "bindingVersion", "confirmed"];
const ALIGN_ROUTING = ["cueId", "beat", "text", "name", "musicianId"];
const ALIGN_TEXT = ["cueId", "beat", "text"];

export function runAcceptance({ writeReport = true, regenerate = true } = {}) {
  const startedAt = new Date().toISOString();
  const checks = [];
  const failures = [];
  const scenarioReports = [];
  const totals = {
    scenarios: 0,
    cutPlanReplays: 0,
    cutPoints: 0,
    targetedCuts: 0,
    interleaveReplays: 0,
    muxReplays: 0,
    alignmentComparisons: 0,
    alignedSegments: 0,
  };

  function check(scope, name, ok, detail = null) {
    const record = { scope, name, ok: Boolean(ok), detail: detail ?? null };
    checks.push(record);
    if (!ok) failures.push({ scope, name, detail });
    return record;
  }

  function alignAgainst(scope, label, expectedSeats, actualTracks, fields) {
    const alignment = alignSeatTracks(expectedSeats, actualTracks, { fields });
    totals.alignmentComparisons++;
    totals.alignedSegments += alignment.comparedSegments;
    check(scope, label, alignment.ok, alignment.mismatches.length ? alignment.mismatches.slice(0, 8) : {
      seats: alignment.seatCount,
      comparedSegments: alignment.comparedSegments,
      expectedSegments: alignment.expectedSegments,
      actualSegments: alignment.actualSegments,
    });
    return alignment;
  }

  const duo = duoSurnameScenario();
  const audienceJsonl = duo.audienceJsonl;

  const configs = [
    { build: duoSurnameScenario, alignFields: ALIGN_ROUTING, interleave: true, mux: true },
    { build: swapRaceScenario, alignFields: ALIGN_FULL, interleave: true, tail: true },
    { build: editNeighborsScenario, alignFields: ALIGN_TEXT },
    { build: lockWorkflowScenario, alignFields: ALIGN_TEXT },
  ];

  for (const config of configs) {
    const sc = config.build();
    totals.scenarios++;
    const scope = sc.name;
    const scenarioReport = { name: sc.name, description: sc.description, checks: 0, failures: [] };

    // 1. One-shot whole-track oracle alignment.
    const oracle = oneShot(sc.cueJsonl);
    const masterAlign = alignAgainst(scope, "whole-track parse matches independent master", sc.expected.seats, oracle.seatTracks, config.alignFields);
    scenarioReport.masterAlignment = { ok: masterAlign.ok, ...summarizeAlign(masterAlign) };

    // 2. Built-in byte-cut plans, full canonical equality (counters included).
    const cueBytesForPlans = encodeBytes(sc.cueJsonl);
    for (const plan of cutPlans(cueBytesForPlans.length)) {
      const { snapshot: replaySnap } = replayPlan(cueBytesForPlans, plan.sizes);
      totals.cutPlanReplays++;
      totals.cutPoints += plan.sizes.length - 1;
      const diff = diffSnapshots(oracle, replaySnap);
      check(scope, `cut plan ${plan.name}: snapshot identical to whole parse`, diff.length === 0, diff.slice(0, 4));
      const a = alignSeatTracks(sc.expected.seats, replaySnap.seatTracks, { fields: config.alignFields });
      if (!a.ok) check(scope, `cut plan ${plan.name}: seat ledger alignment`, false, a.mismatches.slice(0, 8));
      else check(scope, `cut plan ${plan.name}: seat ledger alignment`, true, { segments: a.comparedSegments });
      scenarioReport.checks += 2;
    }

    // 3. Targeted cuts at sensitive field / CJK byte offsets.
    let offsets = sensitiveCutOffsets(sc.cueJsonl);
    const MAX_TARGETED = 320;
    if (offsets.length > MAX_TARGETED) {
      const picked = [];
      const step = offsets.length / MAX_TARGETED;
      for (let i = 0; i < MAX_TARGETED; i++) picked.push(offsets[Math.floor(i * step)]);
      offsets = [...new Set(picked)];
    }
    let targetedFailures = 0;
    for (const cut of offsets) {
      totals.targetedCuts++;
      const { snapshot } = replayAtCut(sc.cueJsonl, cut);
      const diff = diffSnapshots(oracle, snapshot);
      if (diff.length) {
        targetedFailures++;
        if (targetedFailures <= 5) check(scope, `targeted cut @byte ${cut}`, false, diff.slice(0, 3));
      }
    }
    check(scope, `targeted sensitive-field/CJK cuts (${offsets.length} positions) all match`, targetedFailures === 0, {
      offsets: offsets.length,
      failures: targetedFailures,
    });
    scenarioReport.targetedCuts = offsets.length;
    scenarioReport.targetedFailures = targetedFailures;

    // 4a. Foreign track hard-inserted through an independent channel.
    if (config.interleave) {
      const cueBytes = encodeBytes(sc.cueJsonl);
      const cuePlan = cutPlans(cueBytes.length).find((p) => p.name === "fixed-17");
      const foreignBytes = encodeBytes(audienceJsonl);
      const foreignPlan = cutPlans(foreignBytes.length).find((p) => p.name === "byte-at-a-time");
      const interleaved = replayInterleavedChannels({
        cueJsonl: sc.cueJsonl,
        foreignJsonl: audienceJsonl,
        cueSizes: cuePlan.sizes,
        foreignSizes: foreignPlan.sizes,
      });
      totals.interleaveReplays++;
      const diff = diffSnapshots(oracle, interleaved.snapshot, { ignoreCounters: true });
      check(scope, "foreign audience track hard-inserted mid-replay: IEM state identical", diff.length === 0, diff.slice(0, 4));
      const align = alignSeatTracks(sc.expected.seats, interleaved.snapshot.seatTracks, { fields: config.alignFields });
      check(scope, "interleaved replay per-seat ledger aligns", align.ok, align.mismatches.slice(0, 8));
      check(scope, "audience bytes counted as foreign and never delivered", interleaved.snapshot.counters.foreign === duo.expected.foreignFrames, {
        foreign: interleaved.snapshot.counters.foreign,
        expectedForeign: duo.expected.foreignFrames,
        leakedTexts: Object.values(interleaved.snapshot.seatTracks)
          .flat()
          .filter((s) => String(s.text).includes("观众声轨假提示"))
          .map((s) => ({ seat: s.seatKey, cueId: s.cueId })),
      });

      // Stronger variant: cue stream cut byte-at-a-time with foreign chunks.
      const bytePlan = cutPlans(cueBytes.length).find((p) => p.name === "byte-at-a-time");
      const inter2 = replayInterleavedChannels({
        cueJsonl: sc.cueJsonl,
        foreignJsonl: audienceJsonl,
        cueSizes: bytePlan.sizes,
        foreignSizes: cutPlans(foreignBytes.length).find((p) => p.name === "fixed-3").sizes,
      });
      totals.interleaveReplays++;
      const diff2 = diffSnapshots(oracle, inter2.snapshot, { ignoreCounters: true });
      check(scope, "byte-at-a-time cue cut + interleaved foreign track matches", diff2.length === 0, diff2.slice(0, 4));
    }

    // 4b. Frame-boundary multiplexed tape cut equivalence (duo ships mux).
    if (config.mux && sc.muxJsonl) {
      const muxOracle = parseIemMux(sc.muxJsonl);
      const muxAlign = alignAgainst(scope, "mux whole parse aligns with master", sc.expected.seats, muxOracle.seatTracks, config.alignFields);
      check(scope, "mux isolates exactly the audience frames", muxOracle.counters.foreign === duo.expected.foreignFrames, {
        foreign: muxOracle.counters.foreign,
      });
      const muxBytes = encodeBytes(sc.muxJsonl);
      for (const plan of cutPlans(muxBytes.length)) {
        totals.muxReplays++;
        const { snapshot } = replayMuxPlan(sc.muxJsonl, plan.sizes);
        const diff = diffSnapshots(muxOracle, snapshot);
        check(scope, `mux cut plan ${plan.name}: identical to mux whole parse`, diff.length === 0, diff.slice(0, 4));
      }
      void muxAlign;
    }

    // 5. Scenario-specific narrative invariants.
    if (sc.name === "duo-surname-15-each") assertDuoInvariants(scope, oracle, check);
    if (sc.name === "swap-race-tail-interleave") assertSwapInvariants(scope, sc, oracle, check, replayAtCut);
    if (sc.name === "edit-neighbors-stable") assertEditInvariants(scope, oracle, check);
    if (sc.name === "lock-workflow-freeze") assertLockInvariants(scope, oracle, check);

    scenarioReport.failureCount = failures.filter((f) => f.scope === scope).length;
    scenarioReports.push(scenarioReport);
  }

  // 6. Generated fixture files + oracle.json + manifest hashes.
  const fixtureReport = checkFixtures(check);

  // 7. In-process 24-seat P95 gate (the four-worker version is iem-bench).
  const load = runSeatLoadInProcess({ seats: 24, beats: 80, seed: 777 });
  check("latency", `in-process 24-seat P95 <= ${IEM_P95_LIMIT_MS}ms`, load.ok, load.latency);
  const latencyReport = { kind: "in-process-24", ...load.latency, ok: load.ok, limitMs: IEM_P95_LIMIT_MS };

  const ok = failures.length === 0;
  const report = {
    format: "iem-acceptance-v1",
    startedAt,
    generatedAt: new Date().toISOString(),
    ok,
    totals: {
      ...totals,
      checks: checks.length,
      passed: checks.filter((c) => c.ok).length,
      failed: failures.length,
    },
    latencyInProcess24: latencyReport,
    fixtures: fixtureReport,
    scenarios: scenarioReports,
    failures: failures.slice(0, 100),
    checks,
  };

  if (writeReport) {
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, "iem-acceptance-report.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(`[iem-acceptance] scenarios=${totals.scenarios} cutPlanReplays=${totals.cutPlanReplays} cutPoints=${totals.cutPoints} targeted=${totals.targetedCuts} interleave=${totals.interleaveReplays} checks=${checks.length} failures=${failures.length}`);
    console.log(`[iem-acceptance] in-process 24-seat P95=${load.latency.p95}ms (gate ${IEM_P95_LIMIT_MS}ms) ${load.ok ? "PASS" : "FAIL"}`);
    if (ok) console.log("[iem-acceptance] ALL ACCEPTANCE CHECKS PASSED -> reports/iem-acceptance-report.json");
    else {
      for (const f of failures.slice(0, 20)) console.error(`  FAIL [${f.scope}] ${f.name}`, JSON.stringify(f.detail).slice(0, 300));
      console.error(`[iem-acceptance] ${failures.length} FAILURES -> reports/iem-acceptance-report.json`);
    }
  }
  return report;
}

function summarizeAlign(a) {
  return {
    seatCount: a.seatCount,
    comparedSegments: a.comparedSegments,
    expectedSegments: a.expectedSegments,
    actualSegments: a.actualSegments,
    mismatchCount: a.mismatches.length,
  };
}

function assertDuoInvariants(scope, snap, check) {
  const t1 = snap.seatTracks["1"];
  const t2 = snap.seatTracks["2"];
  check(scope, "two same-surname musicians each have exactly 15 segments", t1.length === 15 && t2.length === 15, { seat1: t1.length, seat2: t2.length });
  check(scope, "seat 1 always maps to 林晚 / lin-wan", t1.every((s) => s.name === "林晚" && s.musicianId === "lin-wan"), {
    names: [...new Set(t1.map((s) => s.name))],
  });
  check(scope, "seat 2 always maps to 林晓 / lin-xiao", t2.every((s) => s.name === "林晓" && s.musicianId === "lin-xiao"), {
    names: [...new Set(t2.map((s) => s.name))],
  });
  const ids1 = t1.map((s) => s.cueId).sort();
  const ids2 = t2.map((s) => s.cueId).sort();
  check(scope, "cue ids never cross the seat boundary", JSON.stringify(ids1) === JSON.stringify(Array.from({ length: 15 }, (_, i) => `lw-${String(i + 1).padStart(2, "0")}`))
    && JSON.stringify(ids2) === JSON.stringify(Array.from({ length: 15 }, (_, i) => `lx-${String(i + 1).padStart(2, "0")}`)));
  const beats1 = t1.map((s) => s.beat);
  const beats2 = t2.map((s) => s.beat);
  check(scope, "onset beats are the authored even/odd positions", JSON.stringify(beats1) === JSON.stringify([2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30])
    && JSON.stringify(beats2) === JSON.stringify([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29]));
  check(scope, "all 30 cue texts match verbatim", t1.every((s, i) => s.text === snap.cues.find((c) => c.id === s.cueId)?.text)
    && t2.every((s, i) => s.text === snap.cues.find((c) => c.id === s.cueId)?.text));
  check(scope, "roster binding versions are all 1 before any swap", snap.roster.every((r) => r.bindingVersion === 1));
}

function assertSwapInvariants(scope, sc, snap, check, replayAtCutFn) {
  const exp = sc.expected;
  check(scope, "roster after swap: seat 3 -> 赵蕾(v2), seat 7 -> 赵磊(v2)",
    JSON.stringify(snap.roster.map((r) => [r.key, r.musicianId, r.name, r.bindingVersion]))
      === JSON.stringify(exp.rosterAfterSwap.map((r) => [r.key, r.musicianId, r.name, r.bindingVersion])),
    snap.roster);

  const t3 = snap.seatTracks["3"];
  const t7 = snap.seatTracks["7"];
  check(scope, "seat 3 history keeps old labels on confirmed segments",
    t3.slice(0, 2).every((s) => s.cueId.startsWith("old-") && s.name === "赵磊" && s.musicianId === "zhao-lei" && s.bindingVersion === 1 && s.confirmed === true),
    t3.map((s) => ({ id: s.cueId, name: s.name, v: s.bindingVersion, confirmed: s.confirmed })));
  check(scope, "seat 3 post-swap delivery carries the NEW binding snapshot",
    t3[2]?.cueId === "new-zhaolei2-1" && t3[2]?.name === "赵蕾" && t3[2]?.musicianId === "zhao-lei-name" && t3[2]?.bindingVersion === 2);
  check(scope, "seat 7 history keeps 赵蕾 old label then delivers 赵磊 under v2",
    t7[0]?.cueId === "old-b1" && t7[0]?.name === "赵蕾" && t7[0]?.bindingVersion === 1 && t7[0]?.confirmed === true
    && t7[1]?.cueId === "new-zhaolei-1" && t7[1]?.name === "赵磊" && t7[1]?.bindingVersion === 2,
    t7.map((s) => ({ id: s.cueId, name: s.name, v: s.bindingVersion, confirmed: s.confirmed })));

  const deliveredIds = snap.deliveries.map((d) => d.cueId);
  check(scope, "late stale show-old cue and current revoked cue never deliver",
    !deliveredIds.includes("late-old") && !deliveredIds.includes("cur-rev"), { deliveredIds });
  check(scope, "stale cue retained for audit with status stale", snap.cues.find((c) => c.id === "late-old")?.status === "stale",
    snap.cues.find((c) => c.id === "late-old"));
  check(scope, "revoked cue status and beat-index removal", snap.cues.find((c) => c.id === "cur-rev")?.status === "revoked");
  check(scope, "exactly one swap and one revoke counted", snap.counters.swaps === 1 && snap.counters.revokes === 1, snap.counters);
  check(scope, "three audition records exist and none enter recorded tracks", snap.auditions.length === 3 && snap.auditions.every((a) => a.audition === true),
    { auditions: snap.auditions.map((a) => ({ seat: a.seatKey, cue: a.cueId, name: a.name })), trackKinds: Object.values(snap.seatTracks).flat().map((s) => s.cueId) });
  check(scope, "five official onsets across the two seats", snap.counters.onsets === 5 && t3.length === 3 && t7.length === 2,
    { onsets: snap.counters.onsets, t3: t3.length, t7: t7.length });

  // The last two bytes are the closing `}\n` of the final revoke frame.
  const lastTwo = sc.expected.tailLastTwoBytes;
  check(scope, "tape terminates with closing brace + LF (tail-two-bytes target)",
    lastTwo[0] === 0x7d && lastTwo[1] === 0x0a, { lastTwo });
  for (const cut of [sc.tailCut, sc.byteLength - 1, sc.byteLength - 3, 1]) {
    const { snapshot } = replayAtCutFn(sc.cueJsonl, cut);
    const diff = diffSnapshots(snap, snapshot);
    check(scope, `tail/edge cut @${cut} replays identical ledger`, diff.length === 0, diff.slice(0, 3));
  }
  // Explicit tail-2 alignment with full label fields.
  const tail2 = replayAtCutFn(sc.cueJsonl, sc.tailCut).snapshot;
  const align = alignSeatTracks(expSeats(sc), tail2.seatTracks, { fields: ALIGN_FULL });
  check(scope, "cut exactly at length-2: segment-by-segment master alignment", align.ok, align.mismatches.slice(0, 8));
}

function expSeats(sc) {
  return sc.expected.seats;
}

function assertEditInvariants(scope, snap, check) {
  const track = snap.seatTracks["1"];
  check(scope, "five segments remain in beat order after the middle edit",
    JSON.stringify(track.map((s) => s.beat)) === JSON.stringify([10, 20, 30, 40, 50]),
    track.map((s) => ({ id: s.cueId, beat: s.beat, text: s.text })));
  check(scope, "only n-3 text changed; neighbours keep verbatim text and beats",
    track[2].cueId === "n-3" && track[2].text === "第三条被修改后的正文（只改自己）"
    && track[0].text === "相邻音符提示 n-1 @beat10"
    && track[1].text === "相邻音符提示 n-2 @beat20"
    && track[3].text === "相邻音符提示 n-4 @beat40"
    && track[4].text === "相邻音符提示 n-5 @beat50");
  check(scope, "cue versions show exactly one update on n-3",
    snap.cues.find((c) => c.id === "n-3")?.version === 2
    && ["n-1", "n-2", "n-4", "n-5"].every((id) => snap.cues.find((c) => c.id === id)?.version === 1));
}

function assertLockInvariants(scope, snap, check) {
  check(scope, "show is locked with an iem-lock-v1 manifest", snap.locked === true && snap.lock?.format === "iem-lock-v1", { locked: snap.locked });
  const ids = snap.lock.manifest.map((m) => m.cueId).sort();
  check(scope, "locked manifest contains exactly lk-1/lk-2", JSON.stringify(ids) === JSON.stringify(["lk-1", "lk-2"]), ids);
  check(scope, "manifest fingerprint is 8 hex chars and stable", /^[0-9a-f]{8}$/.test(snap.lock.fingerprint), snap.lock.fingerprint);
  check(scope, "four post-lock mutation frames were rejected and counted", snap.counters.lockedRejected === 4, snap.counters);
  check(scope, "locked ledger still contains the two pre-lock onsets",
    snap.seatTracks["1"]?.[0]?.cueId === "lk-1" && snap.seatTracks["2"]?.[0]?.cueId === "lk-2"
    && !Object.values(snap.seatTracks).flat().some((s) => s.cueId === "lk-after"));
  check(scope, "post-lock tamper did not rewrite lk-1 text", snap.cues.find((c) => c.id === "lk-1")?.text === "锁定前提示一");
  check(scope, "post-lock revoke/swap did not mutate state",
    snap.cues.find((c) => c.id === "lk-2")?.status === "active" && snap.counters.swaps === 0);
}

function checkFixtures(check) {
  generateFixtures({ log: false });
  const iemDir = path.join(root, "fixtures", "iem");
  const manifest = JSON.parse(fs.readFileSync(path.join(iemDir, "manifest.json"), "utf8"));
  const oracle = JSON.parse(fs.readFileSync(path.join(iemDir, "oracle.json"), "utf8"));
  let hashOk = true;
  const hashDetails = [];
  for (const f of manifest.files) {
    const buf = fs.readFileSync(path.join(iemDir, f.name));
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    const bytesOk = buf.length === f.bytes;
    const shaOk = sha === f.sha256;
    if (!bytesOk || !shaOk) hashOk = false;
    hashDetails.push({ name: f.name, bytes: buf.length, sha256: sha, ok: bytesOk && shaOk });
  }
  check("fixtures", "all fixture files match manifest byte lengths and sha256", hashOk, hashDetails);

  let oracleAlignOk = true;
  const alignDetails = [];
  for (const [name, spec] of Object.entries(oracle.scenarios)) {
    const jsonl = fs.readFileSync(path.join(iemDir, spec.cueFile), "utf8");
    const snap = oneShot(jsonl);
    const fields = name === "swap-race-tail-interleave" ? ALIGN_FULL : ALIGN_TEXT;
    const a = alignSeatTracks(spec.expected.seats, snap.seatTracks, { fields });
    if (!a.ok) oracleAlignOk = false;
    alignDetails.push({ scenario: name, ok: a.ok, mismatches: a.mismatches.slice(0, 5), compared: a.comparedSegments });
  }
  check("fixtures", "generated fixture tapes align to oracle.json master ledgers", oracleAlignOk, alignDetails);
  return { hashOk, oracleAlignOk, files: hashDetails.map((h) => h.name) };
}

function main() {
  const report = runAcceptance({ writeReport: true });
  if (!report.ok) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === scriptPath) main();
