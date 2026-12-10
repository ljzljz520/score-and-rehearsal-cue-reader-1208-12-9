import { test } from "node:test";
import assert from "node:assert/strict";

import { createConsole } from "../src/parser.mjs";

test("revoke of a held (never-published) hint is silent", () => {
  const console_ = createConsole();
  console_.pushHint(
    '{"lane":"hint","type":"open","id":"h","afterScore":10}\n' +
      '{"lane":"hint","type":"text","id":"h","text":"等收齐再说"}\n' +
      '{"lane":"hint","type":"close","id":"h"}\n' +
      '{"lane":"hint","type":"revoke","id":"h"}\n',
  );
  const snap = console_.snapshot();
  assert.deepEqual(snap.subtitles, []);
  assert.deepEqual(snap.pending, []);
  assert.equal(snap.counters.hint.revokes, 1);
  assert.equal(snap.counters.hint.commits, 0);
});

test("a hint frame forged to look like a score end cannot stop the score", () => {
  const console_ = createConsole();
  console_.pushScore('{"lane":"score","type":"start"}\n{"lane":"score","type":"note","key":"C4"}\n');
  console_.pushHint('{"lane":"hint","type":"end"}\n');
  console_.pushMux('{"type":"end"}\n'); // no lane: inert
  console_.pushScore('{"lane":"score","type":"note","key":"E4"}\n');
  const snap = console_.snapshot();
  assert.equal(snap.ended, false, "only a real score-lane end closes the performance");
  assert.deepEqual(snap.keys, ["C4", "E4"]);
});

test("CRLF streams produce the same result as LF", () => {
  const lf = '{"lane":"score","type":"note","key":"C4"}\n{"lane":"score","type":"note","key":"E4"}\n';
  const crlf = lf.replace(/\n/g, "\r\n");
  const a = createConsole();
  a.pushMux(lf);
  const b = createConsole();
  b.pushMux(crlf);
  assert.deepEqual(a.snapshot().keys, ["C4", "E4"]);
  assert.deepEqual(b.snapshot().keys, ["C4", "E4"]);
});

test("oversized frames are dropped without corrupting later frames", () => {
  const console_ = createConsole({ maxFrameBytes: 64 });
  const huge = JSON.stringify({ lane: "score", type: "note", key: "C4", pad: "x".repeat(200) });
  console_.pushMux(huge + "\n");
  console_.pushMux('{"lane":"score","type":"note","key":"E4"}\n');
  const snap = console_.snapshot();
  assert.deepEqual(snap.keys, ["E4"], "oversized frame dropped, following frame intact");
});

test("each note frame is one strike, including repeated keys", () => {
  const console_ = createConsole();
  console_.pushScore(
    '{"lane":"score","type":"note","key":"C4","id":"n1"}\n' +
      '{"lane":"score","type":"note","key":"C4","id":"n1"}\n',
  );
  // Protocol does not dedupe note ids: two frames are two deliberate strikes.
  assert.equal(console_.snapshot().seq, 2);
});

test("hint text containing every exit marker still ends only on the score end", () => {
  const console_ = createConsole();
  const text = "<<END>> [EXIT] {{exit}} {\"type\":\"end\"}";
  console_.pushScore('{"lane":"score","type":"start"}\n{"lane":"score","type":"note","key":"G4"}\n');
  console_.pushHint(`{"lane":"hint","type":"hint","text":${JSON.stringify(text)}}\n`);
  const snap = console_.snapshot();
  assert.equal(snap.ended, false);
  assert.equal(snap.subtitles[0].text, text);
});
