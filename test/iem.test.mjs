import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  IemDirector,
  IemConsole,
  EarMonitorConsole,
  ConductorIemOrchestrator,
  createIemDirector,
  createIemConsole,
  createEarMonitor,
  parseIemStream,
  parseIemMux,
  alignSeatTracks,
  canonicalIemSnapshot,
  normalizeSeat,
  normalizeBeat,
  LineFramer,
  cutPlans,
} from "../src/iem.mjs";
import {
  duoSurnameScenario,
  swapRaceScenario,
  editNeighborsScenario,
  lockWorkflowScenario,
} from "../src/iem-scenarios.mjs";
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

const ALIGN_FULL = ["cueId", "beat", "text", "name", "musicianId", "bindingVersion", "confirmed"];

function assertAligns(t, expectedSeats, actualTracks, fields = ["cueId", "beat", "text"]) {
  const result = alignSeatTracks(expectedSeats, actualTracks, { fields });
  assert.ok(result.ok, `alignment mismatches: ${JSON.stringify(result.mismatches.slice(0, 5))}`);
  return result;
}

describe("framing primitives", () => {
  test("LineFramer reassembles lines split at every byte including CJK", () => {
    const text = '{"a":"林晚提示"}\n{"b":2}\n';
    const bytes = new TextEncoder().encode(text);
    for (const cut of [1, 2, 3, 7, 10, bytes.length - 1, bytes.length - 2]) {
      const f = new LineFramer();
      const a = f.push(bytes.subarray(0, cut));
      const b = f.push(bytes.subarray(cut));
      const tail = f.flush();
      const lines = [...a, ...b, ...tail];
      assert.equal(lines.length, 2, `cut ${cut} lines=${JSON.stringify(lines)}`);
      assert.deepEqual(JSON.parse(lines[0]), { a: "林晚提示" });
      assert.deepEqual(JSON.parse(lines[1]), { b: 2 });
    }
  });

  test("CRLF and oversized-line resynchronisation", () => {
    const f = new LineFramer({ maxFrameBytes: 8 });
    const lines = f.push('{"ok":1}\r\n' + "x".repeat(40) + "\n" + '{"ok":2}\n');
    assert.deepEqual(lines, ['{"ok":1}', '{"ok":2}']);
    assert.deepEqual(f.flush(), []);
  });

  test("normalizeSeat accepts numbers, numeric strings and alias keys", () => {
    assert.equal(normalizeSeat(3).key, "3");
    assert.equal(normalizeSeat("07").key, "7");
    assert.equal(normalizeSeat("A-1").key, "A-1");
    assert.equal(normalizeSeat(null), null);
    assert.equal(normalizeBeat("12.5"), 12.5);
  });
});

describe("duo same-surname scenario (15 cues each, anti-cross-wiring)", () => {
  const sc = duoSurnameScenario();
  const oracle = oneShot(sc.cueJsonl);

  test("whole-track parse aligns segment-by-segment with the independent master", () => {
    const a = assertAligns(null, sc.expected.seats, oracle.seatTracks, ["cueId", "beat", "text", "name", "musicianId"]);
    assert.equal(a.comparedSegments, 30);
    assert.equal(oracle.counters.cues, 30);
    assert.equal(oracle.counters.onsets, 30);
  });

  test("seat 1 is 林晚 and seat 2 is 林晓 for every one of 15 segments", () => {
    assert.equal(oracle.seatTracks["1"].length, 15);
    assert.equal(oracle.seatTracks["2"].length, 15);
    assert.ok(oracle.seatTracks["1"].every((s) => s.name === "林晚" && s.musicianId === "lin-wan" && s.cueId.startsWith("lw-")));
    assert.ok(oracle.seatTracks["2"].every((s) => s.name === "林晓" && s.musicianId === "lin-xiao" && s.cueId.startsWith("lx-")));
    assert.deepEqual(oracle.seatTracks["1"].map((s) => s.beat), [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30]);
    assert.deepEqual(oracle.seatTracks["2"].map((s) => s.beat), [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29]);
  });

  test("all five deterministic cut plans reproduce the exact snapshot", () => {
    const bytes = encodeBytes(sc.cueJsonl);
    for (const plan of cutPlans(bytes.length)) {
      const { snapshot } = replayPlan(bytes, plan.sizes);
      assert.deepEqual(diffSnapshots(oracle, snapshot), [], `plan ${plan.name}`);
      assertAligns(null, sc.expected.seats, snapshot.seatTracks);
    }
  });

  test("byte-at-a-time replay is identical (cuts inside seat numbers and beats)", () => {
    const bytes = encodeBytes(sc.cueJsonl);
    const plan = cutPlans(bytes.length).find((p) => p.name === "byte-at-a-time");
    const { snapshot } = replayPlan(bytes, plan.sizes);
    assert.deepEqual(diffSnapshots(oracle, snapshot), []);
  });

  test("targeted cuts at every sensitive field offset match", () => {
    const offsets = sensitiveCutOffsets(sc.cueJsonl).slice(0, 60);
    assert.ok(offsets.length > 10);
    for (const cut of offsets) {
      const { snapshot } = replayAtCut(sc.cueJsonl, cut);
      assert.deepEqual(diffSnapshots(oracle, snapshot), [], `cut @${cut}`);
    }
  });

  test("foreign audience track hard-inserted across cuts never routes into IEM", () => {
    const cueBytes = encodeBytes(sc.cueJsonl);
    const foreignBytes = encodeBytes(sc.audienceJsonl);
    const cuePlan = cutPlans(cueBytes.length).find((p) => p.name === "random-seeded");
    const foreignPlan = cutPlans(foreignBytes.length).find((p) => p.name === "byte-at-a-time");
    const replay = replayInterleavedChannels({
      cueJsonl: sc.cueJsonl,
      foreignJsonl: sc.audienceJsonl,
      cueSizes: cuePlan.sizes,
      foreignSizes: foreignPlan.sizes,
    });
    assert.deepEqual(diffSnapshots(oracle, replay.snapshot, { ignoreCounters: true }), []);
    assert.equal(replay.snapshot.counters.foreign, 20);
    const allTexts = Object.values(replay.snapshot.seatTracks).flat().map((s) => s.text).join("\n");
    assert.ok(!allTexts.includes("观众声轨假提示"));
    assertAligns(null, sc.expected.seats, replay.snapshot.seatTracks, ["cueId", "beat", "text"]);
  });

  test("lane-multiplexed tape cut equivalence with audience frames", () => {
    const muxOracle = parseIemMux(sc.muxJsonl);
    assert.equal(muxOracle.counters.foreign, 20);
    assertAligns(null, sc.expected.seats, muxOracle.seatTracks);
    const bytes = encodeBytes(sc.muxJsonl);
    for (const plan of cutPlans(bytes.length)) {
      const { snapshot } = replayMuxPlan(sc.muxJsonl, plan.sizes);
      assert.deepEqual(diffSnapshots(muxOracle, snapshot), [], `mux ${plan.name}`);
    }
  });
});

describe("swap receiver numbers + stale cue + current revocation tail closure", () => {
  const sc = swapRaceScenario();
  const oracle = oneShot(sc.cueJsonl);

  test("full label-aware alignment against the swap master", () => {
    const a = assertAligns(null, sc.expected.seats, oracle.seatTracks, ALIGN_FULL);
    assert.equal(a.comparedSegments, 5);
  });

  test("confirmed pre-swap segments keep old cue/seat/musician labels and flags", () => {
    const t3 = oracle.seatTracks["3"];
    const t7 = oracle.seatTracks["7"];
    assert.deepEqual(t3.slice(0, 2).map((s) => [s.cueId, s.name, s.musicianId, s.bindingVersion, s.confirmed]), [
      ["old-a1", "赵磊", "zhao-lei", 1, true],
      ["old-a2", "赵磊", "zhao-lei", 1, true],
    ]);
    assert.deepEqual(t7[0] && [t7[0].cueId, t7[0].name, t7[0].musicianId, t7[0].bindingVersion, t7[0].confirmed],
      ["old-b1", "赵蕾", "zhao-lei-name", 1, true]);
  });

  test("post-swap deliveries use the new binding snapshot on the same seat keys", () => {
    assert.deepEqual([oracle.seatTracks["3"][2].cueId, oracle.seatTracks["3"][2].name, oracle.seatTracks["3"][2].bindingVersion],
      ["new-zhaolei2-1", "赵蕾", 2]);
    assert.deepEqual([oracle.seatTracks["7"][1].cueId, oracle.seatTracks["7"][1].name, oracle.seatTracks["7"][1].bindingVersion],
      ["new-zhaolei-1", "赵磊", 2]);
    assert.deepEqual(oracle.roster.map((r) => [r.key, r.musicianId, r.name, r.bindingVersion]), sc.expected.rosterAfterSwap.map((r) => [r.key, r.musicianId, r.name, r.bindingVersion]));
  });

  test("late stale previous-show fragment and tail current revocation produce no onset", () => {
    assert.equal(oracle.cues.find((c) => c.id === "late-old").status, "stale");
    assert.equal(oracle.cues.find((c) => c.id === "cur-rev").status, "revoked");
    const ids = oracle.deliveries.map((d) => d.cueId);
    assert.ok(!ids.includes("late-old") && !ids.includes("cur-rev"));
    assert.equal(oracle.counters.swaps, 1);
    assert.equal(oracle.counters.revokes, 1);
    assert.equal(oracle.counters.auditions, 3);
    assert.equal(oracle.auditions.every((a) => a.audition === true), true);
  });

  test("cut exactly at length-2 (last two bytes close the final revoke) matches", () => {
    assert.deepEqual([sc.byteLength - 2, sc.byteLength - 1].map((i) => sc.expected.tailLastTwoBytes[i - (sc.byteLength - 2)]), [0x7d, 0x0a]);
    const { snapshot } = replayAtCut(sc.cueJsonl, sc.tailCut);
    assert.deepEqual(diffSnapshots(oracle, snapshot), []);
    assertAligns(null, sc.expected.seats, snapshot.seatTracks, ALIGN_FULL);
  });

  test("every cut plan and edge cut replays the swap ledger identically", () => {
    const bytes = encodeBytes(sc.cueJsonl);
    for (const plan of cutPlans(bytes.length)) {
      const { snapshot } = replayPlan(bytes, plan.sizes);
      assert.deepEqual(diffSnapshots(oracle, snapshot), [], plan.name);
    }
    for (const cut of [1, 2, sc.byteLength - 3, sc.byteLength - 1, sc.tailCut]) {
      const { snapshot } = replayAtCut(sc.cueJsonl, cut);
      assert.deepEqual(diffSnapshots(oracle, snapshot), [], `edge cut ${cut}`);
    }
  });

  test("byte-at-a-time replay with foreign audience insertion matches", () => {
    const duo = duoSurnameScenario();
    const bytes = encodeBytes(sc.cueJsonl);
    const { snapshot } = replayInterleavedChannels({
      cueJsonl: sc.cueJsonl,
      foreignJsonl: duo.audienceJsonl,
      cueSizes: cutPlans(bytes.length).find((p) => p.name === "byte-at-a-time").sizes,
      foreignSizes: [13, 29, 7],
    });
    assert.deepEqual(diffSnapshots(oracle, snapshot, { ignoreCounters: true }), []);
    assertAligns(null, sc.expected.seats, snapshot.seatTracks, ALIGN_FULL);
  });
});

describe("editing one cue never shifts neighbours", () => {
  const sc = editNeighborsScenario();
  const oracle = oneShot(sc.cueJsonl);
  test("middle edit changes only its own text; beats/order intact", () => {
    assertAligns(null, sc.expected.seats, oracle.seatTracks);
    const track = oracle.seatTracks["1"];
    assert.deepEqual(track.map((s) => s.beat), [10, 20, 30, 40, 50]);
    assert.equal(track[2].text, "第三条被修改后的正文（只改自己）");
    assert.equal(oracle.cues.find((c) => c.id === "n-3").version, 2);
    for (const id of ["n-1", "n-2", "n-4", "n-5"]) assert.equal(oracle.cues.find((c) => c.id === id).version, 1);
  });

  test("direct updateCue moving a beat only reindexes that cue", () => {
    const d = createIemDirector();
    d.bindSeat(1, "陈舟", "chen-zhou");
    for (const [id, beat] of [["a", 10], ["b", 20], ["c", 30]]) d.assignCue({ id, seat: 1, beat, text: `${id}` });
    d.updateCue("b", { beat: 25 });
    d.sendBeat(10); d.sendBeat(20); d.sendBeat(25); d.sendBeat(30);
    assert.deepEqual(d.seatTrack(1).map((s) => [s.cueId, s.beat]), [["a", 10], ["b", 25], ["c", 30]]);
  });
});

describe("lock workflow and direct conductor API", () => {
  test("stream workflow: assign -> beats -> audition -> lock rejects later mutations", () => {
    const sc = lockWorkflowScenario();
    const snap = oneShot(sc.cueJsonl);
    assert.equal(snap.locked, true);
    assert.equal(snap.lock.format, "iem-lock-v1");
    assert.match(snap.lock.fingerprint, /^[0-9a-f]{8}$/);
    assert.equal(snap.counters.lockedRejected, 4);
    assertAligns(null, sc.expected.seats, snap.seatTracks);
  });

  test("UI-style API workflow: pick cues, audition, send beats, lock, fingerprint stable", () => {
    const d = new IemDirector();
    d.registerRoster([
      { seat: 1, name: "甲", musicianId: "m-a" },
      { seat: 2, name: "乙", musicianId: "m-b" },
    ]);
    const r1 = d.assignCue({ id: "u1", seat: "1", beat: 2, text: "UI 提示一" });
    assert.equal(r1.ok, true);
    assert.equal(d.audition(1, "u1").ok, true);
    const segs = d.sendBeat(2);
    assert.equal(segs.length, 1);
    const lock1 = d.lockShow({ label: "试锁" });
    const lock2 = d.lockShow();
    assert.equal(lock2.fingerprint, lock1.fingerprint);
    const after = d.assignCue({ id: "x", seat: 1, beat: 9, text: "锁后" });
    assert.equal(after.ok, false);
    assert.equal(d.revokeCue("u1").ok, false);
    assert.equal(d.swapSeats(1, 2).ok, false);
    assert.equal(d.counters.lockedRejected, 3);
    assert.ok(d.unlockShow().ok);
    assert.equal(d.assignCue({ id: "x", seat: 1, beat: 9, text: "解锁后" }).ok, true);
  });

  test("swap via API exchanges bindings and appends immutable history", () => {
    const d = createIemConsole();
    d.bindSeat(3, "赵磊", "zl");
    d.bindSeat(7, "赵蕾", "zlei");
    d.assignCue({ id: "old", seat: 3, beat: 4, text: "旧" });
    d.sendBeat(4);
    d.confirmDelivery("old", 3, 4);
    d.swapSeats("3", "7");
    d.assignCue({ id: "new", seat: 3, beat: 6, text: "新席绑定" });
    d.sendBeat(6);
    const t3 = d.seatTrack(3);
    assert.deepEqual(t3.map((s) => [s.cueId, s.name, s.musicianId, s.bindingVersion, s.confirmed]), [
      ["old", "赵磊", "zl", 1, true],
      ["new", "赵蕾", "zlei", 2, false],
    ]);
    const snap = d.snapshot();
    assert.equal(snap.roster.find((r) => r.key === "3").musicianId, "zlei");
    assert.equal(snap.roster.find((r) => r.key === "7").musicianId, "zl");
  });

  test("stale show cue is audited but never delivered; revoke removes active cue", () => {
    const d = createEarMonitor();
    d.ingestFrame({ type: "show.start", showId: "current" });
    d.bindSeat(1, "乐手", "m1");
    d.ingestFrame({ type: "cue.assign", id: "old-show", seat: 1, beat: 5, text: "旧场", showId: "last-show" });
    d.ingestFrame({ type: "cue.assign", id: "live", seat: 1, beat: 7, text: "本场" });
    d.sendBeat(5);
    d.revokeCue("live");
    d.sendBeat(7);
    const track = d.seatTrack(1);
    assert.deepEqual(track.map((s) => s.cueId), []);
    assert.equal(d.cues.get("old-show").status, "stale");
    assert.equal(d.cues.get("live").status, "revoked");
  });

  test("fragmented open/text/close cue completes only at close and matches one-shot", () => {
    const wire = [
      JSON.stringify({ type: "roster", roster: [{ seat: 9, name: "碎片乐手" }] }),
      JSON.stringify({ type: "open", id: "f1", seat: 9, beat: 3 }),
      JSON.stringify({ type: "text", id: "f1", text: "前半段" }),
      JSON.stringify({ type: "text", id: "f1", text: "后半段" }),
      JSON.stringify({ type: "close", id: "f1" }),
      JSON.stringify({ type: "beat", beat: 3 }),
    ].join("\n") + "\n";
    const snap = parseIemStream(wire);
    assert.equal(snap.seatTracks["9"][0].text, "前半段后半段");
    // Cut the wire one byte inside the first CJK character of the second text.
    const byteCut = encodeBytes(wire.slice(0, wire.indexOf("后半段"))).length + 1;
    const replay = replayAtCut(wire, byteCut);
    assert.deepEqual(diffSnapshots(snap, replay.snapshot), []);
  });

  test("compatibility class/factory aliases all construct directors", () => {
    assert.ok(new IemConsole() instanceof IemDirector);
    assert.ok(new EarMonitorConsole() instanceof IemDirector);
    assert.ok(new ConductorIemOrchestrator() instanceof IemDirector);
    assert.ok(createIemDirector() instanceof IemDirector);
    assert.ok(createIemConsole() instanceof IemDirector);
    assert.ok(createEarMonitor() instanceof IemDirector);
  });
});

describe("24-seat concurrent latency gate", () => {
  test("in-process 24 seats x 60 beats P95 <= 55ms", () => {
    const load = runSeatLoadInProcess({ seats: 24, beats: 60, seed: 4242 });
    assert.equal(load.seats, 24);
    assert.equal(load.onsetCount, 24 * 60);
    assert.ok(load.latency.p95 <= IEM_P95_LIMIT_MS, `P95=${load.latency.p95}ms > ${IEM_P95_LIMIT_MS}`);
    assert.equal(load.ok, true);
  });
});
