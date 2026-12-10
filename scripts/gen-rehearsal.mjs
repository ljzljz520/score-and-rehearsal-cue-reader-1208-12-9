#!/usr/bin/env node
/**
 * Generates fixtures/rehearsal.jsonl: 200 independent rehearsal records.
 *
 * Each record embeds two *independent* ground truths plus one interleaved
 * delivery stream:
 *   - score:   the original performance list (authoritative sounding keys)
 *   - expect:  the subtitle transcript (authoritative committed hints)
 *   - mux:     both lanes interleaved, byte-cut friendly
 *
 * Hint text deliberately contains escaped double quotes, escaped backslashes
 * and note-like tokens, plus literal exit markers. Deterministic seed so the
 * file regenerates byte-for-byte.
 */
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const OUT = resolve(ROOT, "fixtures/rehearsal.jsonl");

let seed = 0x9e3779b9;
function rand() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x100000000;
}
function pick(list) {
  return list[Math.floor(rand() * list.length)];
}
function int(min, max) {
  return min + Math.floor(rand() * (max - min + 1));
}

const KEYS = [
  "C3","D3","E3","G3","A3","B3","C4","D4","E4","F4","G4","A4","B4",
  "C5","D5","E5","F#5","G#5","A5",
];
const PHRASES = [
  "先听低音再抬右手",
  "这里换气，不要抢拍",
  "和弦落点稍微提前",
  "把附点拉满再收",
  "左手保持，右手放松",
  "这一小节慢半拍练",
  "尾音别拖，干净收",
  "听共鸣位置再移动",
];
const EXIT_MARKERS = ["<<END>>", "[EXIT]", "{{exit}}", '{"type":"end"}'];

function cue(key, style) {
  return style === 0 ? `⟦note:${key}⟧` : `[[note:${key}]]`;
}

/**
 * Builds hint prose containing real double quotes (which become \" in the
 * JSON line) and a literal backslash-quote pair (which becomes \\\" in JSON).
 */
function hintText() {
  const parts = [pick(PHRASES), cue(pick(KEYS), rand() < 0.5 ? 0 : 1)];
  if (rand() < 0.8) parts.push(pick(PHRASES));
  const marker = pick(EXIT_MARKERS);
  parts.push(`字面标记 ${marker} 只是练习记录，不结束演奏`);
  if (rand() < 0.7) {
    parts.push(`老师说："${pick(PHRASES)}，${cue(pick(KEYS), 0)}"`);
  }
  if (rand() < 0.5) {
    // Literal backslash directly before a quote: JSON must double-escape it.
    parts.push(`代号 \\"${pick(KEYS)}\\" 是草稿标注`);
  }
  return parts.join("，");
}

const lines = [];
let notesTotal = 0;

for (let i = 1; i <= 200; i++) {
  const id = `rec-${String(i).padStart(3, "0")}`;
  const noteCount = int(3, 12);
  const tailAt = noteCount > 4 ? int(2, noteCount - 1) : -1;

  const scoreFrames = [{ lane: "score", type: "start" }];
  const hintFrames = [];
  const expectKeys = [];
  const expectSubtitles = [];

  for (let n = 1; n <= noteCount; n++) {
    if (n === tailAt) scoreFrames.push({ lane: "score", type: "tail.open", id: `${id}-t` });
    const key = pick(KEYS);
    scoreFrames.push({ lane: "score", type: "note", key });
    expectKeys.push(key);
    notesTotal++;
  }
  if (tailAt !== -1) scoreFrames.push({ lane: "score", type: "tail.close", id: `${id}-t` });

  const h1 = `${id}-h1`;
  const h1Text = hintText();
  const cut = Math.floor(h1Text.length / 2);
  hintFrames.push(
    { lane: "hint", type: "open", id: h1 },
    { lane: "hint", type: "text", id: h1, text: h1Text.slice(0, cut) },
    { lane: "hint", type: "text", id: h1, text: h1Text.slice(cut) },
    { lane: "hint", type: "close", id: h1 },
  );
  expectSubtitles.push({ id: h1, text: h1Text });

  const h2Text = hintText();
  hintFrames.push({ lane: "hint", type: "hint", id: `${id}-h2`, text: h2Text });
  expectSubtitles.push({ id: `${id}-h2`, text: h2Text });

  if (tailAt !== -1) {
    const h3 = `${id}-h3`;
    const h3Text = hintText();
    hintFrames.push(
      { lane: "hint", type: "open", id: h3, afterTail: `${id}-t` },
      { lane: "hint", type: "text", id: h3, text: h3Text },
      { lane: "hint", type: "close", id: h3 },
    );
    expectSubtitles.push({ id: h3, text: h3Text, gatedOnTail: `${id}-t` });
  }

  scoreFrames.push({ lane: "score", type: "end" });

  const mux = [];
  let hi = 0;
  let si = 0;
  while (si < scoreFrames.length || hi < hintFrames.length) {
    if (si < scoreFrames.length) mux.push(JSON.stringify(scoreFrames[si++]));
    if (hi < hintFrames.length) mux.push(JSON.stringify(hintFrames[hi++]));
  }

  const score = scoreFrames.map((f) => JSON.stringify(f)).join("\n") + "\n";
  const hint = hintFrames.map((f) => JSON.stringify(f)).join("\n") + "\n";

  lines.push(
    JSON.stringify({
      id,
      noteCount,
      tailAt,
      score,
      hint,
      mux: mux.join("\n") + "\n",
      expect: { keys: expectKeys, subtitles: expectSubtitles },
    }),
  );
}

mkdirSync(dirname(OUT), { recursive: true });
const ws = createWriteStream(OUT);
for (const line of lines) ws.write(line + "\n");
ws.end();
ws.on("finish", () => {
  console.log(`wrote ${lines.length} records (${notesTotal} scored notes) to ${OUT}`);
});
