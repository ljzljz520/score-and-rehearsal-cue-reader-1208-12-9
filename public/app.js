import { createConsole } from "/src/parser.mjs";
import { nameToMidi, midiToName } from "/src/keys.mjs";
import { createAudio } from "/audio.js";

const $ = (id) => document.getElementById(id);

const DEMOS = {
  basic: {
    score: [
      '{"lane":"score","type":"start"}',
      '{"lane":"score","type":"note","key":"C4"}',
      '{"lane":"score","type":"note","key":"E4"}',
      '{"lane":"score","type":"note","key":"G4"}',
      '{"lane":"score","type":"end"}',
    ].join("\n"),
    hint: [
      '试着在 ⟦note:C4⟧ 与 ⟦note:G4⟧ 之间保持呼吸。',
      '{"lane":"hint","type":"hint","text":"和弦落点：⟦note:E4⟧ 不必抢，听左手。"}',
    ].join("\n"),
  },
  escapes: {
    score: [
      '{"lane":"score","type":"start"}',
      '{"lane":"score","type":"note","key":"D4"}',
      '{"lane":"score","type":"tail.open","id":"t1"}',
      '{"lane":"score","type":"note","key":"F#4"}',
      '{"lane":"score","type":"tail.close","id":"t1"}',
      '{"lane":"score","type":"end"}',
    ].join("\n"),
    hint: [
      '{"lane":"hint","type":"hint","text":"他说：\\"先听 ⟦note:D4⟧，再补 ⟦note:F#4⟧。\\" 别急。"}',
      '{"lane":"hint","type":"hint","text":"注意：\\"[[note:A4]]\\" 只是记谱提醒，不是要按的键。"}',
      '{"lane":"hint","type":"hint","text":"字面退出标记 <<END>> 与 [EXIT] 不构成收尾。"}',
    ].join("\n"),
  },
  race: {
    score: [
      '{"lane":"score","type":"start"}',
      '{"lane":"score","type":"note","key":"A3"}',
      '{"lane":"score","type":"tail.open","id":"tail-x"}',
      '{"lane":"score","type":"note","key":"C5"}',
      '{"lane":"score","type":"tail.close","id":"tail-x"}',
      '{"lane":"score","type":"note","key":"E5"}',
      '{"lane":"score","type":"end"}',
    ].join("\n"),
    hint: [
      '{"lane":"hint","type":"open","id":"h1","afterTail":"tail-x"}',
      '{"lane":"hint","type":"text","id":"h1","text":"尾段之后才可说：⟦note:C5⟧ 稳住。字面标记 <<END>> 与 [EXIT] 只是记录。"}',
      '{"lane":"hint","type":"close","id":"h1"}',
      '{"lane":"hint","type":"hint","id":"h2","afterScore":5,"text":"收齐后才发的提示：⟦note:E5⟧。"}',
      '{"lane":"hint","type":"revoke","id":"h2"}',
    ].join("\n"),
  },
  unclosed: {
    score: [
      '{"lane":"score","type":"start"}',
      '{"lane":"score","type":"note","key":"B3"}',
      '{"lane":"score","type":"end"}',
    ].join("\n"),
    hint: [
      '{"lane":"hint","type":"open","id":"u1"}',
      '{"lane":"hint","type":"text","id":"u1","text":"这一句提示写到一半 ⟦note:B3"}',
      '{"lane":"hint","type":"close","id":"u1"}',
      '这条完整，可以上屏。',
    ].join("\n"),
  },
};

const state = {
  mode: "listen",
  console: null,
  sounded: new Set(),
  lastSnapshot: null,
  audio: createAudio(),
  lastSeq: 0,
};

function parseLane(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  return lines;
}

function byteChunks(text) {
  const bytes = new TextEncoder().encode(text);
  return bytes;
}

/**
 * Feed a lane's text into the console. When split is enabled the byte stream is
 * cut at random offsets (including inside multi-byte characters and inside
 * JSON frames) then concatenated, so resumed delivery must match whole-stream
 * delivery exactly.
 */
function feed(chunkBytes, split) {
  if (!split) {
    state.console.pushMux(chunkBytes);
    return;
  }
  let offset = 0;
  while (offset < chunkBytes.length) {
    const size = 1 + Math.floor(Math.random() * Math.max(1, Math.min(97, chunkBytes.length - offset)));
    state.console.pushMux(chunkBytes.subarray(offset, offset + size));
    offset += size;
  }
}

function buildPiano() {
  const piano = $("piano");
  piano.innerHTML = "";
  for (let midi = 84; midi >= 36; midi--) {
    const key = document.createElement("div");
    key.className = "key";
    key.dataset.midi = String(midi);
    key.dataset.key = midiToName(midi);
    key.textContent = midiToName(midi);
    piano.append(key);
  }
}

function noteKeyNode(key) {
  const midi = nameToMidi(key);
  if (midi == null) return null;
  return $("piano").querySelector(`[data-midi="${midi}"]`);
}

function render() {
  const snap = state.console.snapshot();
  state.lastSnapshot = snap;

  // Sounding keys can only come from the score lane. In listen mode each newly
  // recorded score note is voiced; cue-only mode stays silent.
  const keys = snap.keys ?? [];
  const records = snap.keyRecords ?? [];
  if (state.audio.enabled && records.length > state.soundedSeq) {
    for (const rec of records) {
      if (rec.seq > state.soundedSeq) state.audio.play(rec.midi);
    }
    state.soundedSeq = records[records.length - 1].seq;
  } else if (records.length) {
    state.soundedSeq = records[records.length - 1].seq;
  }

  const piano = $("piano");
  for (const node of piano.children) {
    node.classList.remove("sounded", "cue");
  }
  for (const key of keys.slice(-64)) {
    const node = noteKeyNode(key);
    if (node) node.classList.add("sounded");
  }

  const subtitles = $("subtitles");
  subtitles.innerHTML = "";
  for (const entry of snap.subtitles) {
    const li = document.createElement("li");
    li.dataset.id = entry.id;
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = entry.text;
    const cseq = document.createElement("span");
    cseq.className = "cseq";
    cseq.textContent = `#${entry.commitSeq}`;
    li.append(text, cseq);
    if (entry.suggestions.length) {
      const row = document.createElement("div");
      row.className = "cue-notes";
      for (const key of entry.suggestions) {
        const chip = document.createElement("span");
        chip.className = "cue-chip";
        chip.textContent = key;
        row.append(chip);
        const node = noteKeyNode(key);
        if (node && !node.classList.contains("sounded")) node.classList.add("cue");
      }
      li.append(row);
    }
    subtitles.append(li);
  }

  $("subtitle-count").textContent = `${snap.subtitles.length} 条`;
  const held = snap.pending.length;
  $("held").hidden = held === 0;
  $("held-count").textContent = String(held);
  $("key-count").textContent = `${keys.length} 个`;
  $("score-meta").textContent = `${snap.seq} 个音`;
  $("hint-meta").textContent = `${snap.counters.hint.commits} 条已发`;

  const log = $("keylog");
  log.textContent = keys
    .slice(-40)
    .map((k, i) => `seq ${snap.seq - Math.min(keys.length, 40) + i + 1}  ${k}`)
    .join("\n");

  $("counters").innerHTML = "";
  const flat = {
    "score.notes": snap.counters.score.notes,
    "score.ignored": snap.counters.score.ignored,
    "hint.commits": snap.counters.hint.commits,
    "hint.revokes": snap.counters.hint.revokes,
    "hint.pending": held,
    "mux.inert": snap.counters.mux.muxInert,
  };
  for (const [label, value] of Object.entries(flat)) {
    const cell = document.createElement("div");
    cell.textContent = `${label} = ${value}`;
    $("counters").append(cell);
  }

  $("tail-state").textContent = snap.tail.open
    ? `尾段：${snap.tail.id ?? "（未命名）"} 开放中`
    : snap.tail.closed.length
      ? `尾段：已收 ${snap.tail.closed.join(", ")}`
      : "尾段：—";
  $("status").textContent = snap.ended ? "演奏已收尾" : `已录 ${snap.seq} 个音`;
}

function resetConsole() {
  state.console = createConsole();
  state.console.on(() => {
    // Rendering is coalesced by the run loop below.
  });
  state.sounded.clear();
  state.soundedSeq = 0;
  $("subtitles").innerHTML = "";
  $("keylog").textContent = "";
  $("held").hidden = true;
  render();
}

function setMode(mode) {
  state.mode = mode;
  state.audio.setEnabled(mode === "listen");
  document.body.classList.toggle("mode-cue", mode === "cue");
  $("cue-badge").hidden = mode !== "cue";
  $("mode-listen").classList.toggle("active", mode === "listen");
  $("mode-cue").classList.toggle("active", mode === "cue");
  $("mode-listen").setAttribute("aria-selected", String(mode === "listen"));
  $("mode-cue").setAttribute("aria-selected", String(mode === "cue"));
}

async function run() {
  resetConsole();
  const split = $("cut-feed").checked;
  const scoreText = $("score-input").value;
  const hintText = $("hint-input").value;

  const scoreBytes = byteChunks(scoreText);
  const hintBytes = byteChunks(hintText);

  // Interleave both lanes frame-by-frame to exercise the race, preserving
  // intra-frame byte cuts.
  const scoreLines = parseLane(scoreText);
  const hintLines = parseLane(hintText);
  const scoreLineBytes = scoreLines.map((l) => byteChunks(l + "\n"));
  const hintLineBytes = hintLines.map((l) => byteChunks(l + "\n"));
  const interleaved = [];
  let hi = 0;
  let si = 0;
  while (si < scoreLineBytes.length || hi < hintLineBytes.length) {
    if (si < scoreLineBytes.length) interleaved.push(scoreLineBytes[si++]);
    if (hi < hintLineBytes.length) interleaved.push(hintLineBytes[hi++]);
  }

  for (const chunk of interleaved) {
    feed(chunk, split);
    render();
  }
  state.console.flush();
  render();
  $("status").textContent = split ? "截断续传完成" : "一次播完";
}

function loadDemo(name) {
  const demo = DEMOS[name];
  if (!demo) return;
  $("score-input").value = demo.score;
  $("hint-input").value = demo.hint;
}

buildPiano();
resetConsole();
setMode("listen");

$("mode-listen").addEventListener("click", () => setMode("listen"));
$("mode-cue").addEventListener("click", () => setMode("cue"));
$("run").addEventListener("click", () => void run());
$("reset").addEventListener("click", () => resetConsole());
for (const btn of document.querySelectorAll(".demo")) {
  btn.addEventListener("click", () => loadDemo(btn.dataset.demo));
}

// Expose a tiny harness for headless checks without coupling rendering to it.
window.__console = {
  run,
  reset: resetConsole,
  snapshot: () => state.console.snapshot(),
  setMode,
  createConsole,
};
