import { DEFAULTS, HINT_TYPES, SCORE_TYPES } from "./protocol.mjs";
import { normalizeKey, nameToMidi, midiToName } from "./keys.mjs";

const OPEN_ANGLE = "⟦";
const CLOSE_ANGLE = "⟧";

/**
 * Suggestion scanner. This is display-only: tokens found here are rendered as
 * hint suggestions and are never routed to the keyboard/audio path. The score
 * lane is the only source of sounding keys.
 */
export function scanHintText(text) {
  const notes = [];
  let unclosed = null;
  let i = 0;

  while (i < text.length) {
    const angle = text.indexOf(OPEN_ANGLE, i);
    const bracket = text.indexOf("[[note", i);
    const nextAngle = angle === -1 ? Infinity : angle;
    const nextBracket = bracket === -1 ? Infinity : bracket;
    if (nextAngle === Infinity && nextBracket === Infinity) break;

    if (nextAngle <= nextBracket) {
      const close = text.indexOf(CLOSE_ANGLE, nextAngle + 1);
      if (close === -1) {
        unclosed = nextAngle;
        break;
      }
      const m = /^note(?::|\s+)([A-G][#b]?-?\d{1,2}\b)\s*$/.exec(text.slice(nextAngle + 1, close));
      if (m) {
        const midi = nameToMidi(m[1]);
        if (midi != null) notes.push({ key: midiToName(midi), midi, start: nextAngle, end: close + 1 });
      }
      i = close + 1;
    } else {
      const rest = text.slice(nextBracket);
      const m = /^\[\[note(?::|\s+)([A-G][#b]?-?\d{1,2}\b)\]\]/.exec(rest);
      if (!m) {
        unclosed = nextBracket;
        break;
      }
      const midi = nameToMidi(m[1]);
      if (midi != null) {
        notes.push({ key: midiToName(midi), midi, start: nextBracket, end: nextBracket + m[0].length });
      }
      i = nextBracket + m[0].length;
    }
  }

  return { notes, unclosed };
}

function toBytes(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (typeof SharedArrayBuffer !== "undefined" && chunk instanceof SharedArrayBuffer) {
    return new Uint8Array(chunk);
  }
  return null;
}

/**
 * Stream-safe UTF-8 line reader. Handles chunks cut anywhere, including inside
 * multi-byte characters, and normalizes trailing CR so CRLF input works too.
 * Only one string buffer concat/slice happens per push, keeping large inputs
 * linear.
 */
class LineReader {
  constructor(maxFrameBytes) {
    this.max = maxFrameBytes;
    this.decoder = new TextDecoder("utf-8");
    this.buffer = "";
    this.overflow = false;
  }

  push(chunk) {
    let text;
    const bytes = toBytes(chunk);
    if (bytes) text = this.decoder.decode(bytes, { stream: true });
    else if (typeof chunk === "string") text = chunk;
    else throw new TypeError("chunk must be a string or binary buffer");

    // One allocation per push (plus per output line).
    const combined = this.buffer + text;
    const lines = [];
    let cursor = 0;

    if (this.overflow) {
      const reset = combined.indexOf("\n");
      if (reset === -1) {
        this.buffer = "";
        return lines;
      }
      cursor = reset + 1;
      this.overflow = false;
    }

    let idx;
    while ((idx = combined.indexOf("\n", cursor)) !== -1) {
      let line = combined.slice(cursor, idx);
      cursor = idx + 1;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > this.max) continue;
      lines.push(line);
    }

    let rest = combined.slice(cursor);
    if (rest.length > this.max) {
      rest = "";
      this.overflow = true;
    }
    this.buffer = rest;
    return lines;
  }

  flush() {
    const decodedTail = this.decoder.decode();
    const combined = this.buffer + decodedTail;
    this.buffer = "";
    if (this.overflow) {
      this.overflow = false;
      return [];
    }
    if (combined === "") return [];
    return [combined.endsWith("\r") ? combined.slice(0, -1) : combined];
  }
}

class Emitter {
  constructor() {
    this.listeners = new Set();
  }
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(event) {
    for (const fn of this.listeners) fn(event);
  }
}

export class ScoreLane extends Emitter {
  constructor(options = {}) {
    super();
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULTS.maxFrameBytes;
    this.keepKeyHistory = options.keepKeyHistory !== false;
    this.reader = new LineReader(this.maxFrameBytes);

    // Sounding watermark. Only a valid score-lane note frame advances it.
    this.seq = 0;
    this.keys = [];
    this.started = false;
    this.ended = false;
    this.tailOpen = false;
    this.tailId = null;
    this.closedTails = new Set();
    this.tailCounter = 0;
    this.counters = { lines: 0, notes: 0, ignored: 0, malformed: 0, afterEnd: 0 };
  }

  push(chunk) {
    for (const line of this.reader.push(chunk)) this.ingestLine(line);
    return this;
  }

  flush() {
    for (const line of this.reader.flush()) this.ingestLine(line);
    return this;
  }

  ingestLine(line) {
    if (line === "") return;
    this.counters.lines++;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      // Free text on the score channel is never tokenized and never sounds.
      this.counters.malformed++;
      return;
    }
    this.ingestFrame(frame);
  }

  ingestFrame(frame) {
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) {
      this.counters.ignored++;
      return;
    }
    if (this.ended) {
      this.counters.afterEnd++;
      return;
    }

    switch (frame.type) {
      case "start":
        this.started = true;
        this.emit({ kind: "score.start" });
        break;
      case "note":
        this._note(frame);
        break;
      case "mark":
        break;
      case "tail.open": {
        this.tailCounter++;
        this.tailId =
          typeof frame.id === "string" && frame.id !== "" ? frame.id : `tail-${this.tailCounter}`;
        this.tailOpen = true;
        this.emit({ kind: "tail.open", id: this.tailId });
        break;
      }
      case "tail.close": {
        const id = typeof frame.id === "string" && frame.id !== "" ? frame.id : this.tailId;
        if (!this.tailOpen || id !== this.tailId) {
          this.counters.ignored++;
          break;
        }
        this.tailOpen = false;
        this.closedTails.add(id);
        this.emit({ kind: "tail.close", id });
        break;
      }
      case "end":
        this.ended = true;
        this.emit({ kind: "score.end" });
        break;
      default:
        this.counters.ignored++;
    }
  }

  _note(frame) {
    const normalized = normalizeKey(frame);
    if (!normalized) {
      this.counters.ignored++;
      return;
    }
    this.seq++;
    const record = {
      seq: this.seq,
      midi: normalized.midi,
      key: normalized.key,
      segment: this.tailOpen ? "tail" : "body",
      tailId: this.tailOpen ? this.tailId : null,
    };
    if (this.keepKeyHistory) this.keys.push(record);
    this.counters.notes++;
    this.emit({ kind: "note", note: record });
  }

  soundingKeys() {
    return this.keepKeyHistory ? this.keys.map((n) => n.key) : null;
  }
}

export class HintLane extends Emitter {
  constructor(options = {}) {
    super();
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULTS.maxFrameBytes;
    this.maxText = options.maxHintTextBytes ?? DEFAULTS.maxHintTextBytes;
    this.maxIdChars = options.maxIdChars ?? DEFAULTS.maxIdChars;
    this.reader = new LineReader(this.maxFrameBytes);

    this.entries = new Map();
    this.committed = [];
    this.held = new Set(); // entries closed but not yet committed (order only)
    this.order = 0;
    this.commitOrder = 0;
    this.rawCounter = 0;
    this.score = null;
    this.counters = {
      lines: 0,
      frames: 0,
      malformed: 0,
      ignored: 0,
      commits: 0,
      revokes: 0,
      incomplete: 0,
    };
  }

  attachScore(score) {
    this.score = score;
    score.on((event) => {
      if (event.kind === "note" || event.kind === "tail.close" || event.kind === "score.end") {
        this.recheck();
      }
    });
  }

  push(chunk) {
    for (const line of this.reader.push(chunk)) this.ingestLine(line);
    return this;
  }

  flush() {
    for (const line of this.reader.flush()) this.ingestLine(line);
    return this;
  }

  ingestLine(line) {
    if (line === "") return;
    this.counters.lines++;

    if (line.startsWith("{")) {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        this._rawLine(line);
        return;
      }
      this.ingestFrame(frame);
      return;
    }
    this._rawLine(line);
  }

  ingestFrame(frame) {
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) {
      this.counters.ignored++;
      return;
    }
    this.counters.frames++;
    switch (frame.type) {
      case "open":
        this._open(frame);
        break;
      case "text":
        this._text(frame);
        break;
      case "close":
        this._close(frame);
        break;
      case "hint":
        this._single(frame);
        break;
      case "revoke":
        this._revoke(frame);
        break;
      default:
        // Any non-hint envelope on this lane is inert — never a sounding event.
        this.counters.ignored++;
    }
  }

  _validId(id) {
    return typeof id === "string" && id.length > 0 && id.length <= this.maxIdChars;
  }

  _open(frame) {
    if (!this._validId(frame.id)) {
      this.counters.ignored++;
      return;
    }
    const existing = this.entries.get(frame.id);
    if (existing && existing.state !== "revoked") {
      this.counters.ignored++;
      return;
    }
    this._makeEntry(frame.id, "frame", {
      afterScore: Number.isInteger(frame.afterScore) ? frame.afterScore : null,
      afterTail: this._validId(frame.afterTail) ? frame.afterTail : null,
    });
  }

  _makeEntry(id, source, meta = {}) {
    const entry = {
      id,
      source,
      order: ++this.order,
      text: "",
      afterScore: meta.afterScore ?? null,
      afterTail: meta.afterTail ?? null,
      framesClosed: source === "raw",
      inlineClosed: false,
      state: "open", // open | complete | committed | revoked
      suggestions: [],
      truncated: false,
      commitSeq: 0,
    };
    this.entries.set(id, entry);
    return entry;
  }

  _text(frame) {
    const entry = this.entries.get(frame.id);
    if (!entry || entry.state === "revoked" || entry.framesClosed) {
      this.counters.ignored++;
      return;
    }
    if (typeof frame.text !== "string") {
      this.counters.ignored++;
      return;
    }
    this._append(entry, frame.text);
    this._tryCommit(entry);
  }

  _append(entry, text) {
    if (entry.text.length + text.length > this.maxText) {
      const room = Math.max(0, this.maxText - entry.text.length);
      entry.text += text.slice(0, room);
      entry.truncated = true;
      return;
    }
    entry.text += text;
  }

  _close(frame) {
    const entry = this.entries.get(frame.id);
    if (!entry || entry.state === "revoked" || entry.framesClosed) {
      this.counters.ignored++;
      return;
    }
    entry.framesClosed = true;
    this._tryCommit(entry);
  }

  _single(frame) {
    if (typeof frame.text !== "string") {
      this.counters.ignored++;
      return;
    }
    const id = this._validId(frame.id) ? frame.id : `hint-${++this.rawCounter}`;
    const existing = this.entries.get(id);
    if (existing && existing.state !== "revoked") {
      this.counters.ignored++;
      return;
    }
    const entry = this._makeEntry(id, "frame", {
      afterScore: Number.isInteger(frame.afterScore) ? frame.afterScore : null,
      afterTail: this._validId(frame.afterTail) ? frame.afterTail : null,
    });
    this._append(entry, frame.text);
    entry.framesClosed = true;
    this._tryCommit(entry);
  }

  _rawLine(line) {
    const entry = this._makeEntry(`raw-${++this.rawCounter}`, "raw");
    this._append(entry, line);
    this._tryCommit(entry);
  }

  _revoke(frame) {
    const entry = this.entries.get(frame.id);
    if (!entry) {
      this.counters.ignored++;
      return;
    }
    if (entry.state === "revoked") return;
    entry.state = "revoked";
    const at = this.committed.indexOf(entry);
    if (at !== -1) this.committed.splice(at, 1);
    this.held.delete(entry);
    this.counters.revokes++;
    this.emit({ kind: "hint.revoke", id: entry.id });
  }

  gatesOpen(entry) {
    if (!this.score) return true;
    if (entry.afterScore != null && this.score.seq < entry.afterScore) return false;
    if (entry.afterTail != null && !this.score.closedTails.has(entry.afterTail)) return false;
    return true;
  }

  _tryCommit(entry) {
    if (entry.state === "revoked" || entry.state === "committed") return;
    if (!entry.framesClosed) return;

    const scan = scanHintText(entry.text);
    entry.suggestions = scan.notes;
    entry.inlineClosed = scan.unclosed == null;

    // An unclosed inline hint must never surface in the subtitle area.
    if (!entry.inlineClosed) {
      entry.state = "open";
      this.counters.incomplete++;
      return;
    }

    entry.state = "complete";
    // Held back until the requested notes have all been received.
    if (!this.gatesOpen(entry)) {
      this.held.add(entry);
      return;
    }

    this._publish(entry);
  }

  _publish(entry) {
    entry.state = "committed";
    entry.commitSeq = ++this.commitOrder;
    this.committed.push(entry);
    this.held.delete(entry);
    this.counters.commits++;
    this.emit({
      kind: "hint.commit",
      id: entry.id,
      text: entry.text,
      suggestions: entry.suggestions.map((n) => n.key),
    });
  }

  recheck() {
    if (this.held.size === 0) return;
    for (const entry of this.held) {
      if (entry.state === "complete" && this.gatesOpen(entry)) this._publish(entry);
    }
  }

  subtitles() {
    return this.committed.map((entry) => ({
      id: entry.id,
      text: entry.text,
      suggestions: entry.suggestions.map((n) => n.key),
      commitSeq: entry.commitSeq,
    }));
  }

  pending() {
    const out = [];
    for (const entry of this.entries.values()) {
      if (entry.state === "open" || entry.state === "complete") {
        out.push({
          id: entry.id,
          text: entry.text,
          source: entry.source,
          reasons: {
            notClosed: !entry.framesClosed,
            inlineOpen: entry.framesClosed && !entry.inlineClosed,
            gates: entry.framesClosed && entry.inlineClosed && !this.gatesOpen(entry),
          },
        });
      }
    }
    return out;
  }
}

export class StreamConsole extends Emitter {
  constructor(options = {}) {
    super();
    this.score = new ScoreLane(options);
    this.hint = new HintLane(options);
    this.hint.attachScore(this.score);
    this.muxReader = new LineReader(options.maxFrameBytes ?? DEFAULTS.maxFrameBytes);
    this.counters = { muxLines: 0, muxInert: 0 };

    this.score.on((event) => this.emit(event));
    this.hint.on((event) => this.emit(event));
  }

  pushScore(chunk) {
    this.score.push(chunk);
    return this;
  }

  pushHint(chunk) {
    this.hint.push(chunk);
    return this;
  }

  /**
   * Multiplexed input. JSON frames must declare their lane. Frames without a
   * lane, or with a type that does not belong to their lane, are inert: in
   * particular a hint-lane frame can never sound a key, and prose can never
   * end the score.
   */
  pushMux(chunk) {
    for (const line of this.muxReader.push(chunk)) this._muxLine(line);
    return this;
  }

  _muxLine(line) {
    if (line === "") return;
    this.counters.muxLines++;

    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      this.hint.ingestLine(line);
      return;
    }
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) {
      this.hint.ingestLine(line);
      return;
    }

    const type = frame.type;
    if (frame.lane === "score") {
      if (SCORE_TYPES.includes(type)) this.score.ingestFrame(frame);
      else this.counters.muxInert++;
      return;
    }
    if (frame.lane === "hint") {
      if (HINT_TYPES.includes(type)) this.hint.ingestFrame(frame);
      else this.counters.muxInert++;
      return;
    }

    // No lane: hint envelopes are honoured, score frames are ignored.
    if (HINT_TYPES.includes(type)) this.hint.ingestFrame(frame);
    else this.counters.muxInert++;
  }

  flush() {
    this.score.flush();
    this.hint.flush();
    for (const line of this.muxReader.flush()) this._muxLine(line);
    return this;
  }

  snapshot() {
    return {
      seq: this.score.seq,
      keys: this.score.soundingKeys(),
      keyRecords: this.score.keepKeyHistory ? this.score.keys : null,
      tail: {
        open: this.score.tailOpen,
        id: this.score.tailId,
        closed: [...this.score.closedTails],
      },
      ended: this.score.ended,
      subtitles: this.hint.subtitles(),
      pending: this.hint.pending(),
      counters: {
        score: { ...this.score.counters },
        hint: { ...this.hint.counters },
        mux: { ...this.counters },
      },
    };
  }
}

export function createConsole(options = {}) {
  return new StreamConsole(options);
}
