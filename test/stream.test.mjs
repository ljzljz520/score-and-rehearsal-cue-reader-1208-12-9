import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createConsole, scanHintText } from "../src/parser.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const FIXTURE = resolve(ROOT, "fixtures/rehearsal.jsonl");
const records = readFileSync(FIXTURE, "utf8")
  .split("\n")
  .filter((l) => l.length > 0)
  .map((l) => JSON.parse(l));

function runWhole(record) {
  const console_ = createConsole();
  console_.pushMux(record.mux);
  console_.flush();
  return console_.snapshot();
}

function runSplit(record, cutChunks) {
  const bytes = new TextEncoder().encode(record.mux);
  const console_ = createConsole();
  let offset = 0;
  for (const size of cutChunks) {
    if (offset >= bytes.length) break;
    console_.pushMux(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (offset < bytes.length) console_.pushMux(bytes.subarray(offset));
  console_.flush();
  return console_.snapshot();
}

function assertMatchesOracle(snap, record, label) {
  const expectedKeys = record.expect.keys;
  const sounded = snap.keys;
  assert.deepEqual(sounded, expectedKeys, `${label}: sounded keys must equal the score list`);
  assert.equal(snap.seq, expectedKeys.length, `${label}: watermark`);

  const gotIds = snap.subtitles.map((s) => s.id);
  const wantIds = record.expect.subtitles.map((s) => s.id);
  assert.deepEqual(gotIds, wantIds, `${label}: subtitle ids`);

  for (const want of record.expect.subtitles) {
    const got = snap.subtitles.find((s) => s.id === want.id);
    assert.ok(got, `${label}: subtitle ${want.id} present`);
    assert.equal(got.text, want.text, `${label}: subtitle ${want.id} exact text`);
  }

  // The subtitle transcript and the performance list must agree on cue tokens:
  // every suggestion is exactly the token scanned out of the committed text.
  for (const sub of snap.subtitles) {
    const scanned = scanHintText(sub.text).notes.map((n) => n.key);
    assert.deepEqual(sub.suggestions, scanned, `${label}: suggestions for ${sub.id}`);
  }
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("hint text never routes note-like tokens to the sounding lane", () => {
  const console_ = createConsole();
  const text = '老师说：\\"先听 ⟦note:C4⟧，再补 [[note:G4]]，别按 ⟦note:A4⟧\\"。';
  console_.pushHint(`{"lane":"hint","type":"hint","text":${JSON.stringify(text)}}\n`);
  const snap = console_.snapshot();
  assert.equal(snap.seq, 0);
  assert.deepEqual(snap.keys, []);
  assert.equal(snap.subtitles.length, 1);
  assert.deepEqual(
    snap.subtitles[0].suggestions,
    ["C4", "G4", "A4"],
    "cue tokens surface as suggestions only",
  );
});

test("literal exit markers inside subtitles do not end the score", () => {
  const console_ = createConsole();
  console_.pushScore('{"lane":"score","type":"start"}\n{"lane":"score","type":"note","key":"C4"}\n');
  for (const marker of ["<<END>>", "[EXIT]", "{{exit}}", '{"type":"end"}']) {
    console_.pushHint(`{"lane":"hint","type":"hint","text":${JSON.stringify(`记录里写着 ${marker}`)}}\n`);
  }
  console_.pushScore('{"lane":"score","type":"note","key":"E4"}\n');
  console_.pushScore('{"lane":"score","type":"end"}\n');
  const snap = console_.snapshot();
  assert.deepEqual(snap.keys, ["C4", "E4"], "both real notes sound; markers are inert");
  assert.equal(snap.ended, true, "only the real score end frame closes");
  assert.equal(snap.subtitles.length, 4);
});

test("unclosed inline hint never reaches the subtitle area", () => {
  const console_ = createConsole();
  console_.pushHint(
    '{"lane":"hint","type":"open","id":"u1"}\n' +
      '{"lane":"hint","type":"text","id":"u1","text":"写到一半 ⟦note:B3"}\n' +
      '{"lane":"hint","type":"close","id":"u1"}\n',
  );
  console_.pushHint("这条完整，可以上屏。\n");
  const snap = console_.snapshot();
  assert.deepEqual(
    snap.subtitles.map((s) => s.id),
    ["raw-1"],
    "only the complete line is committed",
  );
  assert.equal(snap.subtitles[0].text, "这条完整，可以上屏。");
  const held = snap.pending.find((p) => p.id === "u1");
  assert.ok(held, "u1 is held, not published");
  assert.equal(held.reasons.inlineOpen, true);
});

test("tail-tail and revoke race: keys survive, gated hints wait", () => {
  const console_ = createConsole();
  // Score: body note, open tail, two tail notes, close tail, body note, end.
  console_.pushScore(
    '{"lane":"score","type":"start"}\n' +
      '{"lane":"score","type":"note","key":"A3"}\n' +
      '{"lane":"score","type":"tail.open","id":"tx"}\n' +
      '{"lane":"score","type":"note","key":"C5"}\n',
  );
  // Hint opens while tail still open, but its text is complete.
  console_.pushHint(
    '{"lane":"hint","type":"open","id":"g1","afterTail":"tx"}\n' +
      '{"lane":"hint","type":"text","id":"g1","text":"尾段之后才可说：⟦note:C5⟧"}\n' +
      '{"lane":"hint","type":"close","id":"g1"}\n',
  );
  let snap = console_.snapshot();
  assert.deepEqual(snap.subtitles, [], "gated hint must not surface before tail closes");
  const held = snap.pending.find((p) => p.id === "g1");
  assert.equal(held.reasons.gates, true, "held for gates, not completeness");

  // Complete the tail and add more score notes.
  console_.pushScore(
    '{"lane":"score","type":"note","key":"E5"}\n' +
      '{"lane":"score","type":"tail.close","id":"tx"}\n' +
      '{"lane":"score","type":"note","key":"G5"}\n',
  );
  snap = console_.snapshot();
  assert.deepEqual(snap.keys, ["A3", "C5", "E5", "G5"], "all recorded tail keys remain");
  assert.deepEqual(snap.subtitles.map((s) => s.id), ["g1"]);

  // A revoke of another hint must not clear recorded keys.
  console_.pushHint('{"lane":"hint","type":"hint","id":"g2","text":"收齐后才发的提示：⟦note:E5⟧"}\n');
  console_.pushHint('{"lane":"hint","type":"revoke","id":"g2"}\n');
  snap = console_.snapshot();
  assert.deepEqual(snap.subtitles.map((s) => s.id), ["g1"], "g2 revoked");
  assert.deepEqual(snap.keys, ["A3", "C5", "E5", "G5"], "revoke never touches the sounding lane");
  assert.equal(snap.counters.hint.revokes, 1);

  // A hint gated on a score watermark that has not been reached stays held.
  console_.pushHint('{"lane":"hint","type":"hint","id":"g3","afterScore":9,"text":"等到第 9 个音再说"}\n');
  snap = console_.snapshot();
  const g3 = snap.pending.find((p) => p.id === "g3");
  assert.ok(g3, "g3 held until score watermark 9");
  assert.equal(g3.reasons.gates, true);
});

test("all 200 rehearsal records match both oracles under whole delivery", () => {
  for (const record of records) {
    assertMatchesOracle(runWhole(record), record, `${record.id} whole`);
  }
});

test("all 200 rehearsal records survive every byte cut point", () => {
  for (const record of records) {
    const total = new TextEncoder().encode(record.mux).length;
    const rand = mulberry32(0x1234abcd);
    // Sequential single-byte cuts around frame boundaries + random multi-byte
    // cuts; the concatenation is identical to one-shot delivery.
    const plans = [
      Array.from({ length: total }, () => 1),
      Array.from({ length: Math.ceil(total / 3) }, () => 3),
      Array.from({ length: Math.ceil(total / 17) }, () => 17),
      Array.from({ length: 2000 }, () => 1 + Math.floor(rand() * 40)),
      Array.from({ length: 7 }, () => Math.ceil(total / 7)),
    ];
    for (const plan of plans) {
      const snap = runSplit(record, plan);
      assertMatchesOracle(snap, record, `${record.id} split`);
    }
  }
});

test("interleaving lanes in a different order yields the same sounding keys", () => {
  // Score delivered fully first, hints afterwards; hints must catch up via
  // recheck when their gates are already satisfied.
  for (const record of records) {
    const console_ = createConsole();
    console_.pushScore(record.score);
    console_.pushHint(record.hint);
    console_.flush();
    const snap = console_.snapshot();
    assert.deepEqual(snap.keys, record.expect.keys, `${record.id} score-first keys`);
    assert.deepEqual(
      snap.subtitles.map((s) => s.id),
      record.expect.subtitles.map((s) => s.id),
      `${record.id} score-first subtitles`,
    );
  }
});

test("hint lane can never sound a key even with a forged score frame", () => {
  const console_ = createConsole();
  console_.pushHint(
    '{"lane":"score","type":"note","key":"C4"}\n' +
      '{"lane":"hint","type":"note","key":"C4"}\n' +
      '{"type":"note","key":"C4"}\n' +
      '{"lane":"hint","type":"hint","text":"⟦note:C4⟧"}\n',
  );
  const snap = console_.snapshot();
  assert.equal(snap.seq, 0, "no hint-lane frame advances the sounding watermark");
  assert.deepEqual(snap.keys, []);
  assert.equal(snap.subtitles.length, 1);
});
