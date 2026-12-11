/**
 * 指挥耳返编排模块（conductor IEM orchestration）。
 *
 * 一条独立的「耳返提示轨」以 JSONL 增量命令驱动：
 *   roster/seat  注册接收席号 ↔ 乐手绑定
 *   cue/assign   把一条提示（正文 + 目标拍）指派给指定席
 *   open/text/close  分片到达的提示正文，close 后才成条
 *   cue.update   修改单条提示（只动该 id，不影响相邻提示）
 *   revoke/withdraw  撤回（已录取的音轨段保留，只影响后续下发）
 *   swap         两个乐手交换耳返号（席位绑定交换，历史录音不可变）
 *   beat/click   拍点时钟；踩到目标拍时向该席耳返起音
 *   confirm      确认某段已播（历史段保留旧提示号）
 *   lock         锁死本场清单，之后的增量命令不再改动锁定底稿
 *
 * 严格隔离：lane 为 audience/score/hint 的帧以及任何非 IEM 命令只计数，
 * 永远不会进入席位耳返下发路径。
 *
 * 流式等价：所有输入都经过字节安全的 LineFramer，任意字节切点（含多字节
 * UTF-8 与帧中间）、其它轨数据在块间插入、最后两个字节处交错闭合，续传后
 * 的语义结果与整轨一次解析完全一致。
 */

import { LineFramer } from "./framing.mjs";

export { LineFramer, mulberry32, cutPlans, slicePlan, toBytes } from "./framing.mjs";

export const IEM_PROTOCOL_VERSION = 1;

export const IEM_LANES = Object.freeze({
  IEM: "iem",
  MONITOR: "monitor",
  EAR: "ear",
  CUE_TRACK: "cue-track",
  CUE: "cue",
  AUDIENCE: "audience",
  AUD: "aud",
  SCORE: "score",
  HINT: "hint",
});

/** Lane values that carry IEM orchestration commands. */
export const IEM_COMMAND_LANES = new Set([
  "iem",
  "monitor",
  "ear",
  "cue-track",
  "cuetrack",
  "cue",
  "in-ear",
  "inearmonitor",
]);

/** Lanes whose bytes are foreign audio / score / subtitle traffic. */
export const FOREIGN_LANES = new Set(["audience", "aud", "audience-track", "观众", "观众声轨", "score", "hint", "mux"]);

export const IEM_TYPES = Object.freeze([
  "show.start",
  "show.begin",
  "show",
  "start",
  "roster",
  "seats",
  "seat",
  "seat.bind",
  "bind",
  "receiver",
  "musician",
  "cue",
  "assign",
  "cue.add",
  "cue.upsert",
  "cue.assign",
  "cue.set",
  "cue.update",
  "cue.patch",
  "cue.edit",
  "update",
  "patch",
  "open",
  "iem.open",
  "cue.open",
  "text",
  "iem.text",
  "cue.text",
  "close",
  "iem.close",
  "cue.close",
  "revoke",
  "cue.revoke",
  "withdraw",
  "show.withdraw",
  "swap",
  "seat.swap",
  "swap-seats",
  "swapSeats",
  "rebind",
  "beat",
  "click",
  "tick",
  "pulse",
  "confirm",
  "played",
  "ack",
  "lock",
  "lock.show",
  "finalize",
  "freeze",
  "unlock",
  "unlock.show",
  "audition",
  "preview",
]);

const FIELD_ALIASES = Object.freeze({
  id: ["id", "cueId", "cueID", "promptId", "commandId"],
  cueId: ["cueId", "cueID", "id", "promptId"],
  seat: ["seat", "seatId", "seatNo", "seatNumber", "seatIndex", "receiver", "receiverId", "channel", "chan", "seatNo", "席号", "席位", "接收席号"],
  seats: ["seats", "seatIds", "seatNumbers", "targets", "receivers", "channels", "席位列表"],
  beat: ["beat", "beatIndex", "beatNo", "beatPosition", "atBeat", "targetBeat", "onsetBeat", "startBeat", "拍点", "起音拍", "目标拍"],
  text: ["text", "body", "cueText", "content", "message", "prompt", "cue", "正文", "提示正文", "内容"],
  name: ["name", "musician", "musicianName", "player", "playerName", "performer", "artist", "乐手", "姓名", "乐手姓名"],
  musicianId: ["musicianId", "playerId", "performerId", "artistId", "memberId", "乐手id"],
  showId: ["showId", "show", "show_id", "performanceId", "tapeId", "场次"],
  generation: ["generation", "gen", "epoch", "revision"],
  swapA: ["a", "seatA", "from", "source", "first", "left", "甲"],
  swapB: ["b", "seatB", "to", "target", "second", "right", "乙"],
});

function field(frame, key) {
  for (const name of FIELD_ALIASES[key] ?? [key]) {
    if (frame[name] !== undefined && frame[name] !== null) return frame[name];
  }
  return undefined;
}

export function normalizeSeat(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return { key: String(value), no: value, raw: value };
  }
  if (typeof value === "bigint") return { key: String(value), no: Number(value), raw: value };
  if (typeof value === "string") {
    const t = value.trim();
    if (t === "") return null;
    if (/^[+-]?\d+$/.test(t)) {
      const no = Number(t);
      return { key: String(no), no, raw: t };
    }
    return { key: t, no: null, raw: t };
  }
  return null;
}

export function normalizeBeat(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const t = value.trim();
    if (/^[+-]?\d+(\.\d+)?$/.test(t)) return Number(t);
  }
  return null;
}

function normalizeText(value, maxBytes) {
  if (typeof value !== "string") return null;
  if (value.length > maxBytes) return value.slice(0, maxBytes);
  return value;
}

function fnv1a32(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

/** Minimal multi-target seat extraction from a cue/assign frame. */
function extractTargets(frame) {
  const out = [];
  const push = (v) => {
    const s = normalizeSeat(v);
    if (s && !out.some((x) => x.key === s.key)) out.push(s);
  };
  const single = field(frame, "seat");
  if (single !== undefined) push(single);
  const multi = field(frame, "seats");
  if (Array.isArray(multi)) for (const v of multi) push(v);
  return out;
}

class IemEmitter {
  constructor() {
    this.handlers = new Set();
    this.kindHandlers = new Map();
  }

  /** Subscribe to every event with one callback, or to one event kind. */
  on(handlerOrKind, maybeHandler) {
    if (typeof handlerOrKind === "function") {
      this.handlers.add(handlerOrKind);
      return () => this.handlers.delete(handlerOrKind);
    }
    const kind = String(handlerOrKind);
    const fn = maybeHandler;
    if (typeof fn !== "function") throw new TypeError("on(kind, handler) requires a function");
    if (!this.kindHandlers.has(kind)) this.kindHandlers.set(kind, new Set());
    this.kindHandlers.get(kind).add(fn);
    return () => this.kindHandlers.get(kind)?.delete(fn);
  }

  off(handlerOrKind, maybeHandler) {
    if (typeof handlerOrKind === "function") {
      this.handlers.delete(handlerOrKind);
      return;
    }
    this.kindHandlers.get(String(handlerOrKind))?.delete(maybeHandler);
  }

  emit(event) {
    for (const fn of this.handlers) fn(event);
    const kind = event?.kind;
    if (kind) {
      for (const fn of this.kindHandlers.get(kind) ?? []) fn(event);
      // Convenience aliases so callers can subscribe to short domain names.
      const short = kind.startsWith("iem.") ? kind.slice(4) : null;
      if (short) for (const fn of this.kindHandlers.get(short) ?? []) fn(event);
    }
  }
}

function emptyCounters() {
  return {
    lines: 0,
    frames: 0,
    malformed: 0,
    ignored: 0,
    foreign: 0,
    roster: 0,
    cues: 0,
    updates: 0,
    fragments: 0,
    revokes: 0,
    swaps: 0,
    beats: 0,
    onsets: 0,
    auditions: 0,
    confirms: 0,
    stale: 0,
    lockedRejected: 0,
    incomplete: 0,
  };
}

/**
 * The orchestration engine. One instance per show/rehearsal room.
 */
export class IemDirector extends IemEmitter {
  constructor(options = {}) {
    super();
    this.maxFrameBytes = options.maxFrameBytes ?? 1024 * 1024;
    this.maxTextChars = options.maxHintTextChars ?? options.maxTextChars ?? 256 * 1024;
    this.maxIdChars = options.maxIdChars ?? 128;
    this.maxSeats = options.maxSeats ?? 512;
    this.now = typeof options.now === "function" ? options.now : () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    this.includeClicksInTracks = options.includeClicksInTracks === true;

    this.cueFramer = new LineFramer({ maxFrameBytes: this.maxFrameBytes });
    this.trackFramer = new LineFramer({ maxFrameBytes: this.maxFrameBytes });
    this.muxFramer = new LineFramer({ maxFrameBytes: this.maxFrameBytes });

    this.commandSeq = 0;
    this.deliverySeq = 0;
    this.showId = null;
    this.generation = null;
    this.clockBeat = 0;
    this.locked = false;
    this.lock = null;
    this.bindingEpoch = 0;

    /** seatKey -> SeatState */
    this.seats = new Map();
    /** musicianId -> { id, name, surname? } */
    this.musicians = new Map();
    /** cueId -> CueRecord */
    this.cues = new Map();
    /** cueId -> fragmented draft */
    this.drafts = new Map();
    /** beatKey(String(beat)) -> Set<cueId> index of effective-ish cues */
    this.beatIndex = new Map();

    this.deliveries = [];
    this.seatTracks = new Map(); // seatKey -> Segment[] (append-only recordings)
    this.auditions = [];
    this.beatLog = [];
    this.confirmedKeys = new Set();
    this.firedKeys = new Set();
    this.counters = emptyCounters();
  }

  // ------------------------------------------------------------------ input

  /** Feed bytes/text of the IEM cue track; safe at any byte cut. */
  pushCue(chunk) {
    for (const line of this.cueFramer.push(chunk)) this.ingestLine(line, { channel: "iem" });
    return this;
  }

  /** Alias used by generic stream drivers. */
  push(chunk) {
    return this.pushCue(chunk);
  }

  /**
   * Feed a foreign track (audience/score/hint) through its own reassembly
   * buffer. It is parsed for accounting only and can never reach IEM output.
   */
  pushTrack(lane, chunk) {
    const laneName = typeof lane === "string" ? lane : "foreign";
    for (const line of this.trackFramer.push(chunk)) this.ingestLine(line, { channel: laneName });
    return this;
  }

  /** Shorthand for the audience track. */
  pushAudience(chunk) {
    return this.pushTrack("audience", chunk);
  }

  /**
   * Feed an already lane-multiplexed JSONL byte stream through one framer.
   * Each JSON frame declares its lane; non-IEM lanes are isolated.
   */
  pushMux(chunk) {
    for (const line of this.muxFramer.push(chunk)) this.ingestLine(line, { channel: "mux" });
    return this;
  }

  flush() {
    for (const line of this.cueFramer.flush()) this.ingestLine(line, { channel: "iem" });
    for (const line of this.trackFramer.flush()) this.ingestLine(line, { channel: "track" });
    for (const line of this.muxFramer.flush()) this.ingestLine(line, { channel: "mux" });
    return this;
  }

  ingestLine(line, { channel = "iem" } = {}) {
    if (line === "" || line === undefined || line === null) return this;
    this.counters.lines++;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      // Free text / a splintered fragment that cannot form JSON is inert;
      // the framer has already resynchronised at the next newline.
      this.counters.malformed++;
      this.emit({ kind: "iem.malformed", line, channel });
      return this;
    }
    return this.ingestFrame(frame, { channel, rawLine: line });
  }

  ingestFrame(frame, { channel = "iem", rawLine = null } = {}) {
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) {
      this.counters.ignored++;
      return this;
    }
    this.counters.frames++;

    const lane = typeof frame.lane === "string" ? frame.lane.toLowerCase() : null;
    const effectiveChannel = lane ?? channel;

    // Explicit foreign lanes are isolated before any command interpretation.
    if (lane && FOREIGN_LANES.has(lane) && !IEM_COMMAND_LANES.has(lane)) {
      this.counters.foreign++;
      this.emit({ kind: "iem.foreign", lane, type: frame.type, channel: effectiveChannel });
      return this;
    }

    const type = typeof frame.type === "string" ? frame.type : "";
    const handler = this._handlersFor(type);
    if (!handler) {
      this.counters.ignored++;
      this.emit({ kind: "iem.ignored", type, lane });
      return this;
    }

    if (this.locked && this._isMutationType(type)) {
      this.counters.lockedRejected++;
      this.emit({ kind: "iem.locked-reject", type, frame });
      return this;
    }

    this.commandSeq++;
    try {
      handler.call(this, frame, { type, lane, channel: effectiveChannel, rawLine });
    } catch (err) {
      this.counters.ignored++;
      this.emit({ kind: "iem.error", type, error: err?.message ?? String(err) });
    }
    return this;
  }

  _handlersFor(type) {
    switch (type) {
      case "show.start":
      case "show.begin":
      case "show":
      case "start":
        return this._onShowStart;
      case "roster":
      case "seats":
        return this._onRoster;
      case "seat":
      case "seat.bind":
      case "bind":
      case "receiver":
      case "musician":
        return this._onSeatBind;
      case "cue":
      case "assign":
      case "cue.add":
      case "cue.upsert":
      case "cue.assign":
      case "cue.set":
        return this._onCueUpsert;
      case "cue.update":
      case "cue.patch":
      case "cue.edit":
      case "update":
      case "patch":
        return this._onCueUpdate;
      case "open":
      case "iem.open":
      case "cue.open":
        return this._onOpen;
      case "text":
      case "iem.text":
      case "cue.text":
        return this._onText;
      case "close":
      case "iem.close":
      case "cue.close":
        return this._onClose;
      case "revoke":
      case "cue.revoke":
        return this._onRevoke;
      case "withdraw":
      case "show.withdraw":
        return this._onWithdraw;
      case "swap":
      case "seat.swap":
      case "swap-seats":
      case "swapSeats":
      case "rebind":
        return this._onSwap;
      case "beat":
      case "click":
      case "tick":
      case "pulse":
        return this._onBeatFrame;
      case "confirm":
      case "played":
      case "ack":
        return this._onConfirm;
      case "lock":
      case "lock.show":
      case "finalize":
      case "freeze":
        return this._onLock;
      case "unlock":
      case "unlock.show":
        return this._onUnlock;
      case "audition":
      case "preview":
        return this._onAuditionFrame;
      default:
        return null;
    }
  }

  _isMutationType(type) {
    return [
      "roster", "seats", "seat", "seat.bind", "bind", "receiver", "musician",
      "cue", "assign", "cue.add", "cue.upsert", "cue.assign", "cue.set",
      "cue.update", "cue.patch", "cue.edit", "update", "patch",
      "open", "iem.open", "cue.open", "text", "iem.text", "cue.text",
      "close", "iem.close", "cue.close",
      "revoke", "cue.revoke", "withdraw", "show.withdraw",
      "swap", "seat.swap", "swap-seats", "swapSeats", "rebind",
    ].includes(type);
    // confirm/played/ack annotate the append-only playback ledger and stay
    // valid after lock; unlock is the explicit escape hatch for the freeze.
  }

  // ------------------------------------------------------------- roster API

  _ensureSeat(target) {
    const key = target.key;
    let seat = this.seats.get(key);
    if (!seat) {
      if (this.seats.size >= this.maxSeats) throw new Error(`seat limit ${this.maxSeats} exceeded`);
      seat = {
        key,
        seat: target.raw,
        seatNo: target.no,
        musicianId: null,
        name: null,
        bindingVersion: 0,
        boundSeq: 0,
      };
      this.seats.set(key, seat);
      this.seatTracks.set(key, []);
    }
    return seat;
  }

  _ensureMusician(id, name) {
    const mid = typeof id === "string" && id.length > 0 ? id : `musician-${name ?? "?"}`;
    let m = this.musicians.get(mid);
    if (!m) {
      const surname = typeof name === "string" ? name.trim().charAt(0) : null;
      m = { id: mid, name: name ?? mid, surname };
      this.musicians.set(mid, m);
    } else if (name != null) {
      m.name = name;
      if (!m.surname && typeof name === "string") m.surname = name.trim().charAt(0);
    }
    return m;
  }

  /** Bind one receiver seat to a musician (direct UI API). */
  bindSeat(seatValue, musicianName, musicianId) {
    const target = normalizeSeat(seatValue);
    if (!target) throw new TypeError("invalid seat");
    const seat = this._ensureSeat(target);
    const name = typeof musicianName === "string" && musicianName !== "" ? musicianName : seat.name;
    const mid = typeof musicianId === "string" && musicianId !== "" ? musicianId
      : (name != null ? `m-${String(name)}` : `m-${seat.key}`);
    const musician = this._ensureMusician(mid, name);
    const changed = seat.musicianId !== musician.id;
    seat.musicianId = musician.id;
    seat.name = musician.name;
    seat.bindingVersion += 1;
    seat.boundSeq = this.commandSeq;
    this.counters.roster++;
    this.emit({ kind: "iem.roster", seat: this.seatView(seat), musician });
    return this.seatView(seat);
  }

  /** Register a full roster: [{ seat, name, musicianId }]. */
  registerRoster(list) {
    if (!Array.isArray(list)) throw new TypeError("roster must be an array");
    const views = [];
    for (const entry of list) {
      if (entry === null || typeof entry !== "object") continue;
      const seatValue = entry.seat ?? entry.seatId ?? entry.seatNo ?? entry.receiver ?? entry.channel;
      const name = entry.name ?? entry.musician ?? entry.player;
      const mid = entry.musicianId ?? entry.playerId ?? entry.id;
      views.push(this.bindSeat(seatValue, name, mid));
    }
    return views;
  }

  _onRoster(frame) {
    const list = field(frame, "seats") ?? frame.roster ?? frame.members ?? frame.players ?? frame.receivers;
    if (!Array.isArray(list)) {
      this.counters.ignored++;
      return;
    }
    this.registerRoster(list);
  }

  _onSeatBind(frame) {
    const seatValue = field(frame, "seat");
    if (seatValue === undefined) {
      this.counters.ignored++;
      return;
    }
    const name = field(frame, "name");
    const mid = field(frame, "musicianId");
    this.bindSeat(seatValue, typeof name === "string" ? name : undefined, typeof mid === "string" ? mid : undefined);
  }

  // -------------------------------------------------------------- cue API

  _cueId(frame) {
    const id = field(frame, "id");
    if (typeof id === "string" && id.length > 0 && id.length <= this.maxIdChars) return id;
    if (typeof id === "number" && Number.isInteger(id)) return `cue-${id}`;
    return null;
  }

  _showScope(frame) {
    const show = field(frame, "showId");
    const generation = field(frame, "generation");
    return {
      showId: show !== undefined ? String(show) : null,
      generation: generation !== undefined ? String(generation) : null,
    };
  }

  _isStaleScope(showId, generation) {
    if (this.showId != null && showId != null && showId !== this.showId) return true;
    if (this.generation != null && generation != null && generation !== this.generation) return true;
    return false;
  }

  _indexCue(cue) {
    const key = String(cue.beat);
    if (!this.beatIndex.has(key)) this.beatIndex.set(key, new Set());
    this.beatIndex.get(key).add(cue.id);
  }

  _unindexCue(cue) {
    const set = this.beatIndex.get(String(cue.beat));
    if (set) {
      set.delete(cue.id);
      if (set.size === 0) this.beatIndex.delete(String(cue.beat));
    }
  }

  _makeCue({ id, text, targets, beat, showId, generation, source, commandSeq }) {
    const primary = targets[0] ?? null;
    const cue = {
      id,
      text: text ?? "",
      seatKey: primary ? primary.key : null,
      seat: primary ? primary.raw : null,
      seatNo: primary ? primary.no : null,
      seatKeys: targets.map((t) => t.key),
      beat,
      showId: showId ?? this.showId,
      generation: generation ?? this.generation,
      version: 1,
      status: "active", // active | revoked | stale
      source: source ?? "frame",
      createdAtSeq: commandSeq,
      updatedAtSeq: commandSeq,
      revokedAtSeq: null,
    };
    if (this._isStaleScope(cue.showId, cue.generation)) cue.status = "stale";
    if (cue.status === "stale") this.counters.stale++;
    this.cues.set(id, cue);
    this._indexCue(cue);
    return cue;
  }

  /** Direct UI API: assign (or upsert) a cue to one or more seats. */
  assignCue(spec = {}) {
    if (this.locked) {
      this.counters.lockedRejected++;
      this.emit({ kind: "iem.locked-reject", type: "cue", frame: spec });
      return { ok: false, reason: "locked" };
    }
    const id = this._cueId(spec) ?? `cue-ui-${this.commandSeq}-${this.counters.frames}-${this.cues.size + 1}`;
    const targets = extractTargets(spec);
    const beat = normalizeBeat(spec.beat ?? spec.atBeat ?? spec.targetBeat);
    const text = normalizeText(spec.text ?? spec.body ?? spec.content ?? "", this.maxTextChars) ?? "";
    if (targets.length === 0 || beat === null) {
      this.counters.ignored++;
      return { ok: false, reason: "missing-seat-or-beat" };
    }
    const scope = this._showScope(spec);
    const existing = this.cues.get(id);
    let cue;
    if (existing) {
      this._unindexCue(existing);
      existing.text = text;
      existing.seatKey = targets[0].key;
      existing.seat = targets[0].raw;
      existing.seatNo = targets[0].no;
      existing.seatKeys = targets.map((t) => t.key);
      existing.beat = beat;
      existing.showId = scope.showId ?? existing.showId;
      existing.generation = scope.generation ?? existing.generation;
      existing.version += 1;
      existing.updatedAtSeq = this.commandSeq;
      if (existing.status === "revoked") existing.status = "active";
      const wasStale = existing.status === "stale";
      if (this._isStaleScope(existing.showId, existing.generation)) existing.status = "stale";
      if (existing.status === "stale" && !wasStale) this.counters.stale++;
      cue = existing;
      this.counters.updates++;
      this.emit({ kind: "iem.cue.update", cue: this.cueView(cue) });
    } else {
      cue = this._makeCue({ id, text, targets, beat, ...scope, source: spec.source ?? "ui", commandSeq: this.commandSeq });
      this.counters.cues++;
      this.emit({ kind: "iem.cue", cue: this.cueView(cue) });
    }
    for (const t of targets) this._ensureSeat(t);
    return { ok: true, cue: this.cueView(cue) };
  }

  /** Patch one cue by id; all other cues and their beat positions are untouched. */
  updateCue(id, patch = {}) {
    if (this.locked) {
      this.counters.lockedRejected++;
      return { ok: false, reason: "locked" };
    }
    const cue = this.cues.get(String(id));
    if (!cue) {
      this.counters.ignored++;
      return { ok: false, reason: "unknown-cue" };
    }
    if (typeof patch.text === "string") cue.text = normalizeText(patch.text, this.maxTextChars);
    const beat = normalizeBeat(patch.beat ?? patch.atBeat ?? patch.targetBeat);
    if (beat !== null && beat !== cue.beat) {
      this._unindexCue(cue);
      cue.beat = beat;
      this._indexCue(cue);
    }
    const targets = extractTargets(patch);
    if (targets.length) {
      cue.seatKey = targets[0].key;
      cue.seat = targets[0].raw;
      cue.seatNo = targets[0].no;
      cue.seatKeys = targets.map((t) => t.key);
      for (const t of targets) this._ensureSeat(t);
    }
    const scope = this._showScope(patch);
    if (scope.showId) cue.showId = scope.showId;
    if (scope.generation) cue.generation = scope.generation;
    cue.version += 1;
    cue.updatedAtSeq = this.commandSeq;
    if (cue.status === "revoked" && patch.revoked !== true) cue.status = "active";
    const wasStale = cue.status === "stale";
    if (this._isStaleScope(cue.showId, cue.generation)) cue.status = "stale";
    if (cue.status === "stale" && !wasStale) this.counters.stale++;
    this.counters.updates++;
    this.emit({ kind: "iem.cue.update", cue: this.cueView(cue) });
    return { ok: true, cue: this.cueView(cue) };
  }

  _onCueUpsert(frame) {
    const id = this._cueId(frame) ?? `cue-frame-${this.commandSeq}-${this.counters.frames}`;
    const result = this.assignCue({ ...frame, id });
    if (!result.ok && result.reason === "missing-seat-or-beat") {
      // A cue frame may carry its routing on a companion open frame; the
      // frame is inert until the fragment lifecycle supplies routing.
      this.counters.ignored++;
    }
  }

  _onCueUpdate(frame) {
    const id = field(frame, "cueId") ?? field(frame, "id");
    const patch = frame.patch && typeof frame.patch === "object" ? frame.patch : frame;
    if (id === undefined) {
      this.counters.ignored++;
      return;
    }
    this.updateCue(String(id), patch);
  }

  // ------------------------------------------------------- fragmented text

  _onOpen(frame) {
    const id = this._cueId(frame) ?? `draft-${this.commandSeq}-${this.counters.frames}`;
    if (typeof id !== "string") {
      this.counters.ignored++;
      return;
    }
    const existing = this.drafts.get(id);
    if (existing && existing.closed) {
      this.counters.ignored++;
      return;
    }
    const scope = this._showScope(frame);
    const targets = extractTargets(frame);
    const beat = normalizeBeat(field(frame, "beat"));
    const draft = existing ?? { id, text: "", fields: {}, closed: false };
    draft.closed = false;
    if (targets.length) draft.targets = targets;
    if (beat !== null) draft.beat = beat;
    if (scope.showId) draft.showId = scope.showId;
    if (scope.generation) draft.generation = scope.generation;
    const headText = field(frame, "text");
    if (typeof headText === "string" && headText.length) draft.text += headText;
    this.drafts.set(id, draft);
    this.counters.fragments++;
    this.emit({ kind: "iem.draft-open", id });
  }

  _onText(frame) {
    const id = field(frame, "id") ?? field(frame, "cueId");
    const draft = this.drafts.get(String(id));
    if (!draft || draft.closed) {
      this.counters.ignored++;
      return;
    }
    const chunk = frame.text ?? frame.chunk ?? frame.delta;
    if (typeof chunk !== "string") {
      this.counters.ignored++;
      return;
    }
    draft.text = normalizeText(draft.text + chunk, this.maxTextChars) ?? draft.text;
    this.counters.fragments++;
  }

  _onClose(frame) {
    const id = field(frame, "id") ?? field(frame, "cueId");
    const draft = this.drafts.get(String(id));
    if (!draft) {
      // A close without open may still close a single-frame cue id: no-op safe.
      this.counters.ignored++;
      return;
    }
    draft.closed = true;
    const targets = draft.targets ?? [];
    const beat = draft.beat ?? null;
    if (targets.length === 0 || beat === null) {
      // Routing fields may arrive on the close frame itself.
      const closeTargets = extractTargets(frame);
      const closeBeat = normalizeBeat(field(frame, "beat"));
      if (closeTargets.length === 0 || closeBeat === null) {
        this.counters.incomplete++;
        this.emit({ kind: "iem.draft-incomplete", id, reasons: { seat: targets.length === 0, beat: beat === null } });
        return;
      }
      targets.push(...closeTargets);
      draft.beat = closeBeat;
    }
    const result = this.assignCue({
      id: draft.id,
      text: draft.text,
      seat: targets[0]?.raw,
      seats: targets.map((t) => t.raw),
      beat: draft.beat,
      showId: draft.showId,
      generation: draft.generation,
      source: "fragment",
    });
    this.drafts.delete(draft.id);
    if (!result.ok) this.counters.incomplete++;
  }

  // ------------------------------------------------------------- revocation

  revokeCue(id, { showId = null } = {}) {
    if (this.locked) {
      this.counters.lockedRejected++;
      return { ok: false, reason: "locked" };
    }
    const cue = this.cues.get(String(id));
    if (!cue) {
      this.counters.ignored++;
      return { ok: false, reason: "unknown-cue" };
    }
    if (cue.status === "revoked") return { ok: true, cue: this.cueView(cue), duplicate: true };
    cue.status = "revoked";
    cue.revokedAtSeq = this.commandSeq;
    this._unindexCue(cue);
    this.counters.revokes++;
    this.emit({ kind: "iem.revoke", id: cue.id, cue: this.cueView(cue), showId });
    return { ok: true, cue: this.cueView(cue) };
  }

  _onRevoke(frame) {
    const id = field(frame, "id") ?? field(frame, "cueId");
    if (id === undefined) {
      this.counters.ignored++;
      return;
    }
    const scope = this._showScope(frame);
    this.revokeCue(String(id), { showId: scope.showId });
  }

  /** Withdraw every active cue of a show (or every active cue when no id). */
  withdrawShow(showId = null) {
    if (this.locked) {
      this.counters.lockedRejected++;
      return { ok: false, reason: "locked" };
    }
    const withdrawn = [];
    for (const cue of this.cues.values()) {
      if (cue.status === "revoked") continue;
      if (showId != null && cue.showId !== showId) continue;
      cue.status = "revoked";
      cue.revokedAtSeq = this.commandSeq;
      this._unindexCue(cue);
      withdrawn.push(cue.id);
    }
    this.counters.revokes += withdrawn.length;
    this.emit({ kind: "iem.withdraw", showId, ids: withdrawn });
    return { ok: true, ids: withdrawn };
  }

  _onWithdraw(frame) {
    const showId = field(frame, "showId") ?? field(frame, "show");
    const all = frame.all === true || frame.scope === "all" || frame.scope === "show";
    this.withdrawShow(all || showId == null ? null : String(showId));
  }

  // ------------------------------------------------------------------ swap

  /** Exchange the musicians currently bound to two receiver seats. */
  swapSeats(aValue, bValue, meta = {}) {
    if (this.locked) {
      this.counters.lockedRejected++;
      this.emit({ kind: "iem.locked-reject", type: "swap", frame: { a: aValue, b: bValue } });
      return { ok: false, reason: "locked" };
    }
    const a = normalizeSeat(aValue);
    const b = normalizeSeat(bValue);
    if (!a || !b || a.key === b.key) {
      this.counters.ignored++;
      return { ok: false, reason: "invalid-seats" };
    }
    const seatA = this._ensureSeat(a);
    const seatB = this._ensureSeat(b);
    const beforeA = { musicianId: seatA.musicianId, name: seatA.name, bindingVersion: seatA.bindingVersion };
    const beforeB = { musicianId: seatB.musicianId, name: seatB.name, bindingVersion: seatB.bindingVersion };
    const tmp = { musicianId: seatA.musicianId, name: seatA.name };
    seatA.musicianId = seatB.musicianId;
    seatA.name = seatB.name;
    seatB.musicianId = tmp.musicianId;
    seatB.name = tmp.name;
    seatA.bindingVersion += 1;
    seatB.bindingVersion += 1;
    seatA.boundSeq = this.commandSeq;
    seatB.boundSeq = this.commandSeq;
    this.bindingEpoch += 1;
    this.counters.swaps++;
    const event = {
      kind: "iem.swap",
      swapId: meta.swapId ?? frameSwapId(this.commandSeq),
      epoch: this.bindingEpoch,
      a: this.seatView(seatA),
      b: this.seatView(seatB),
      before: { [a.key]: beforeA, [b.key]: beforeB },
    };
    this.emit(event);
    return { ok: true, event };
  }

  swapMusicians(musicianIdA, musicianIdB) {
    let seatA = null;
    let seatB = null;
    for (const seat of this.seats.values()) {
      if (seat.musicianId === musicianIdA) seatA = seat;
      if (seat.musicianId === musicianIdB) seatB = seat;
    }
    if (!seatA || !seatB) return { ok: false, reason: "musician-not-bound" };
    return this.swapSeats(seatA.key, seatB.key);
  }

  _onSwap(frame) {
    let a = field(frame, "swapA");
    let b = field(frame, "swapB");
    const pair = field(frame, "seats") ?? frame.swapSeats ?? frame.pair;
    if ((a === undefined || b === undefined) && Array.isArray(pair) && pair.length >= 2) {
      a = pair[0];
      b = pair[1];
    }
    if (a === undefined || b === undefined) {
      this.counters.ignored++;
      return;
    }
    this.swapSeats(a, b, { swapId: frame.swapId ?? frame.id });
  }

  // ------------------------------------------------------------------ show

  _onShowStart(frame) {
    const id = field(frame, "showId") ?? field(frame, "id") ?? frame.name;
    this.showId = id != null ? String(id) : `show-${this.commandSeq}`;
    const gen = field(frame, "generation");
    if (gen !== undefined) this.generation = String(gen);
    this.emit({ kind: "iem.show", showId: this.showId, generation: this.generation });
  }

  // ------------------------------------------------------------------ beat

  /**
   * Advance the conductor beat clock and fire every currently-valid cue whose
   * target beat equals the hit beat. Returns the segments produced.
   */
  sendBeat(beatValue, opts = {}) {
    const beat = normalizeBeat(beatValue);
    if (beat === null) {
      this.counters.ignored++;
      return [];
    }
    this.clockBeat = beat;
    this.counters.beats++;
    const hitAt = this.now();
    this.beatLog.push({ beat, at: hitAt });
    this.emit({ kind: "iem.beat", beat, at: hitAt });

    const ids = this.beatIndex.get(String(beat));
    const produced = [];
    if (!ids || ids.size === 0) return produced;

    // Deterministic cue order for equal-beat fan-out.
    const cueIds = [...ids].sort((x, y) => {
      const cx = this.cues.get(x);
      const cy = this.cues.get(y);
      return (cx?.createdAtSeq ?? 0) - (cy?.createdAtSeq ?? 0) || x.localeCompare(y);
    });

    for (const cueId of cueIds) {
      const cue = this.cues.get(cueId);
      if (!cue) continue;
      if (!this.locked && cue.status !== "active") continue;
      if (this.locked && cue.status === "revoked") continue;
      for (const seatKey of cue.seatKeys) {
        const seat = this.seats.get(seatKey) ?? this._ensureSeat(normalizeSeat(seatKey));
        const dedupKey = `${cue.id}|${seatKey}|${String(cue.beat)}|v${cue.version}`;
        if (this.firedKeys.has(dedupKey)) continue;
        this.firedKeys.add(dedupKey);

        const onsetAt = this.now();
        const segment = {
          id: `seg-${++this.deliverySeq}`,
          kind: "cue",
          cueId: cue.id,
          text: cue.text,
          beat: cue.beat,
          onsetBeat: beat,
          seatKey: seat.key,
          seat: seat.seat,
          seatNo: seat.seatNo,
          musicianId: seat.musicianId,
          name: seat.name,
          bindingVersion: seat.bindingVersion,
          epoch: this.bindingEpoch,
          showId: cue.showId,
          version: cue.version,
          commandSeq: cue.updatedAtSeq,
          hitAt: opts.hitAt ?? hitAt,
          onsetAt,
          latencyMs: Math.max(0, onsetAt - (opts.hitAt ?? hitAt)),
          audition: false,
          confirmed: this.confirmedKeys.has(`${cue.id}|${seat.key}`),
        };
        this.deliveries.push(segment);
        if (!this.seatTracks.has(seat.key)) this.seatTracks.set(seat.key, []);
        this.seatTracks.get(seat.key).push(segment);
        this.counters.onsets++;
        const event = { kind: "iem.onset", segment, cue: this.cueView(cue), seat: this.seatView(seat), latencyMs: segment.latencyMs };
        this.emit(event);
        this.emit({ kind: "delivery", ...event });
        this.emit({ kind: "onset", ...event });
        produced.push(segment);
      }
    }
    return produced;
  }

  _onBeatFrame(frame) {
    const beat = field(frame, "beat");
    this.sendBeat(beat);
    if (this.includeClicksInTracks && (frame.type === "click" || frame.click === true)) {
      for (const seat of this.seats.values()) {
        const seg = {
          id: `click-${this.counters.beats}-${seat.key}`,
          kind: "click",
          beat: normalizeBeat(beat),
          seatKey: seat.key,
          seat: seat.seat,
          seatNo: seat.seatNo,
          at: this.now(),
        };
        this.seatTracks.get(seat.key)?.push(seg);
      }
    }
  }

  // ------------------------------------------------------------- audition

  /**
   * Conductor puts on a seat's IEM and previews one cue immediately.
   * Auditions are flagged and kept out of the official recorded show tracks.
   */
  audition(seatValue, cueId = null, { play = true } = {}) {
    const target = normalizeSeat(seatValue);
    if (!target) return { ok: false, reason: "invalid-seat" };
    const seat = this._ensureSeat(target);
    let cue = cueId != null ? this.cues.get(String(cueId)) : null;
    if (!cue) {
      const candidates = [...this.cues.values()]
        .filter((c) => c.status === "active" && c.seatKeys.includes(seat.key))
        .sort((a, b) => a.beat - b.beat || a.createdAtSeq - b.createdAtSeq);
      cue = candidates[0] ?? null;
    }
    if (!cue) return { ok: false, reason: "no-cue-for-seat" };
    const at = this.now();
    const segment = {
      id: `aud-${this.auditions.length + 1}`,
      kind: "audition",
      cueId: cue.id,
      text: cue.text,
      beat: cue.beat,
      onsetBeat: cue.beat,
      seatKey: seat.key,
      seat: seat.seat,
      seatNo: seat.seatNo,
      musicianId: seat.musicianId,
      name: seat.name,
      bindingVersion: seat.bindingVersion,
      at,
      audition: true,
      confirmed: false,
    };
    this.auditions.push(segment);
    this.counters.auditions++;
    const event = { kind: "iem.audition", segment, cue: this.cueView(cue), seat: this.seatView(seat), play };
    this.emit(event);
    this.emit({ kind: "audition", ...event });
    return { ok: true, segment };
  }

  _onAuditionFrame(frame) {
    const seat = field(frame, "seat");
    const cueId = field(frame, "cueId") ?? field(frame, "id");
    this.audition(seat, cueId ?? null);
  }

  // -------------------------------------------------------------- confirm

  /** Mark the recorded segment for a cue+seat as confirmed played. */
  confirmDelivery(cueId, seatValue, beatValue = null) {
    const target = normalizeSeat(seatValue);
    if (!target) return { ok: false, reason: "invalid-seat" };
    this.confirmedKeys.add(`${String(cueId)}|${target.key}`);
    let marked = 0;
    for (const seg of this.seatTracks.get(target.key) ?? []) {
      if (seg.kind === "cue" && seg.cueId === String(cueId) && (beatValue === null || seg.beat === normalizeBeat(beatValue))) {
        seg.confirmed = true;
        marked++;
      }
    }
    this.counters.confirms++;
    this.emit({ kind: "iem.confirm", cueId: String(cueId), seatKey: target.key, marked });
    return { ok: true, marked };
  }

  _onConfirm(frame) {
    const cueId = field(frame, "cueId") ?? field(frame, "id");
    const seat = field(frame, "seat");
    const beat = field(frame, "beat");
    if (cueId === undefined || seat === undefined) {
      this.counters.ignored++;
      return;
    }
    this.confirmDelivery(String(cueId), seat, beat ?? null);
  }

  // ----------------------------------------------------------------- lock

  /** Freeze the current effective per-seat playlist into the locked show. */
  lockShow({ showId = this.showId, label = null } = {}) {
    if (this.locked && this.lock) return this.lock;
    const manifest = [];
    for (const seatKey of this.sortedSeatKeys()) {
      const seat = this.seats.get(seatKey);
      const cues = this.playlistForSeat(seatKey, { includeFired: true })
        .map((cue) => ({
          cueId: cue.id,
          seatKey: seat.key,
          seat: seat.seat,
          seatNo: seat.seatNo,
          beat: cue.beat,
          text: cue.text,
          musicianId: seat.musicianId,
          name: seat.name,
          bindingVersion: seat.bindingVersion,
          showId: cue.showId,
          version: cue.version,
        }))
        .sort((a, b) => a.beat - b.beat || a.cueId.localeCompare(b.cueId));
      for (const entry of cues) manifest.push(entry);
    }
    const fingerprint = fnv1a32(stableStringify(manifest));
    this.lock = {
      format: "iem-lock-v1",
      showId: showId ?? this.showId,
      label,
      lockedAt: new Date().toISOString(),
      fingerprint,
      seatCount: this.seats.size,
      cueCount: manifest.length,
      manifest,
    };
    this.locked = true;
    this.emit({ kind: "iem.lock", lock: this.lock });
    return this.lock;
  }

  _onLock(frame) {
    const showId = field(frame, "showId");
    this.lockShow({ showId: showId != null ? String(showId) : this.showId, label: field(frame, "label") ?? null });
  }

  unlockShow() {
    if (!this.locked) return { ok: true, wasLocked: false };
    this.locked = false;
    const previous = this.lock;
    this.lock = null;
    this.emit({ kind: "iem.unlock", previousFingerprint: previous?.fingerprint });
    return { ok: true, wasLocked: true };
  }

  _onUnlock() {
    this.unlockShow();
  }

  // ---------------------------------------------------------------- queries

  seatView(seat) {
    return {
      key: seat.key,
      seat: seat.seat,
      seatNo: seat.seatNo,
      musicianId: seat.musicianId,
      name: seat.name,
      bindingVersion: seat.bindingVersion,
      boundSeq: seat.boundSeq,
    };
  }

  cueView(cue) {
    return {
      id: cue.id,
      text: cue.text,
      seatKey: cue.seatKey,
      seat: cue.seat,
      seatNo: cue.seatNo,
      seatKeys: [...cue.seatKeys],
      beat: cue.beat,
      showId: cue.showId,
      generation: cue.generation,
      version: cue.version,
      status: cue.status,
      source: cue.source,
      createdAtSeq: cue.createdAtSeq,
      updatedAtSeq: cue.updatedAtSeq,
      revokedAtSeq: cue.revokedAtSeq,
    };
  }

  sortedSeatKeys() {
    return [...this.seats.keys()].sort((a, b) => {
      const sa = this.seats.get(a);
      const sb = this.seats.get(b);
      if (sa.seatNo != null && sb.seatNo != null && sa.seatNo !== sb.seatNo) return sa.seatNo - sb.seatNo;
      if (sa.seatNo != null && sb.seatNo == null) return -1;
      if (sa.seatNo == null && sb.seatNo != null) return 1;
      return a.localeCompare(b, undefined, { numeric: true });
    });
  }

  roster() {
    return this.sortedSeatKeys().map((k) => this.seatView(this.seats.get(k)));
  }

  /** Effective (non-revoked, current-show) cues, optionally restricted to seat. */
  playlistForSeat(seatKey, { includeFired = true } = {}) {
    return [...this.cues.values()]
      .filter((c) => c.status === "active" && c.seatKeys.includes(String(seatKey)))
      .filter((c) => includeFired || !this.firedKeys.has(`${c.id}|${String(seatKey)}|${String(c.beat)}|v${c.version}`))
      .sort((a, b) => a.beat - b.beat || a.createdAtSeq - b.createdAtSeq);
  }

  playlist() {
    return [...this.cues.values()]
      .filter((c) => c.status === "active")
      .sort((a, b) => a.beat - b.beat || a.createdAtSeq - b.createdAtSeq)
      .map((c) => this.cueView(c));
  }

  /** Append-only recorded IEM track for one receiver seat. */
  seatTrack(seatValue) {
    const target = normalizeSeat(seatValue);
    const key = target ? target.key : String(seatValue);
    return (this.seatTracks.get(key) ?? []).map((seg) => ({ ...seg }));
  }

  /** Per-seat cue segments in onset order (the "actually recorded IEM tracks"). */
  recordedTracks() {
    const out = {};
    for (const key of this.sortedSeatKeys()) {
      out[key] = (this.seatTracks.get(key) ?? [])
        .filter((s) => s.kind === "cue")
        .map((s) => ({
          cueId: s.cueId,
          beat: s.onsetBeat,
          targetBeat: s.beat,
          text: s.text,
          seatKey: s.seatKey,
          seat: s.seat,
          name: s.name,
          musicianId: s.musicianId,
          bindingVersion: s.bindingVersion,
          confirmed: s.confirmed,
          id: s.id,
        }));
    }
    return out;
  }

  snapshot() {
    const seats = {};
    for (const key of this.sortedSeatKeys()) {
      const seat = this.seats.get(key);
      seats[key] = {
        ...this.seatView(seat),
        track: this.seatTracks.get(key) ?? [],
        cueCount: (this.seatTracks.get(key) ?? []).filter((s) => s.kind === "cue").length,
      };
    }
    return {
      format: "iem-snapshot-v1",
      protocolVersion: IEM_PROTOCOL_VERSION,
      showId: this.showId,
      generation: this.generation,
      locked: this.locked,
      lock: this.lock ? { ...this.lock, manifest: this.lock.manifest.map((e) => ({ ...e })) } : null,
      clockBeat: this.clockBeat,
      roster: this.roster(),
      musicians: [...this.musicians.values()].map((m) => ({ ...m })),
      cues: [...this.cues.values()].map((c) => this.cueView(c)),
      playlist: this.playlist(),
      seats,
      seatTracks: this.recordedTracks(),
      deliveries: this.deliveries.map((d) => ({ ...d })),
      auditions: this.auditions.map((a) => ({ ...a })),
      beats: [...this.beatLog],
      counters: { ...this.counters },
    };
  }
}

function frameSwapId(seq) {
  return `swap-${seq}`;
}

/**
 * One-shot whole-track parse: feed the complete cue track and flush. This is
 * the oracle that every byte-cut / interleaved replay must match.
 */
export function parseIemStream(input, options = {}) {
  const director = new IemDirector(options);
  if (typeof input === "string" || input instanceof Uint8Array || input instanceof ArrayBuffer) {
    director.pushCue(input);
  } else if (input && typeof input === "object" && typeof input.text === "string") {
    director.pushCue(input.text);
  } else {
    throw new TypeError("parseIemStream expects a string or binary chunk");
  }
  director.flush();
  return director.snapshot();
}

export const parseIemTrack = parseIemStream;

/** One-shot parse of a lane-multiplexed stream (cue + audience + others). */
export function parseIemMux(input, options = {}) {
  const director = new IemDirector(options);
  director.pushMux(input);
  director.flush();
  return director.snapshot();
}

/**
 * Segment-by-segment alignment of an independent full-tape master against the
 * per-seat actually-recorded IEM tracks.
 *
 * expected: { [seatKey]: [{ cueId, beat, text, ... }] }
 * actual:   snapshot.seatTracks or { [seatKey]: [segments] }
 */
export function alignSeatTracks(expected, actual, { fields = ["cueId", "beat", "text"] } = {}) {
  const actualBySeat = actual && !Array.isArray(actual) && Object.prototype.hasOwnProperty.call(actual, "cueId")
    ? { __single__: actual }
    : actual;
  const mismatches = [];
  let compared = 0;
  let expectedSegments = 0;
  let actualSegments = 0;
  const seatKeys = new Set([...Object.keys(expected ?? {}), ...Object.keys(actualBySeat ?? {})]);

  for (const seatKey of [...seatKeys].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
    const want = expected?.[seatKey] ?? expected?.[String(seatKey)] ?? [];
    const got = actualBySeat?.[seatKey] ?? actualBySeat?.[String(seatKey)] ?? [];
    expectedSegments += want.length;
    actualSegments += got.length;
    if (want.length !== got.length) {
      mismatches.push({ seat: seatKey, index: null, kind: "length", expected: want.length, actual: got.length });
    }
    const n = Math.min(want.length, got.length);
    for (let i = 0; i < n; i++) {
      compared++;
      for (const f of fields) {
        const w = want[i]?.[f];
        const g = got[i]?.[f];
        const wn = typeof w === "number" ? w : w == null ? null : String(w);
        const gn = typeof g === "number" ? g : g == null ? null : String(g);
        if (wn !== gn) {
          mismatches.push({ seat: seatKey, index: i, field: f, expected: w, actual: g });
        }
      }
    }
  }

  return {
    ok: mismatches.length === 0 && expectedSegments === actualSegments,
    seatCount: seatKeys.size,
    comparedSegments: compared,
    expectedSegments,
    actualSegments,
    mismatches,
  };
}

/** Semantic canonicalisation used to compare two replay snapshots. */
export function canonicalIemSnapshot(snap) {
  return {
    showId: snap.showId,
    locked: snap.locked,
    clockBeat: snap.clockBeat,
    roster: snap.roster.map((r) => [r.key, r.musicianId, r.name, r.bindingVersion]),
    cues: snap.cues.map((c) => [c.id, c.text, c.seatKeys, c.beat, c.showId, c.generation, c.version, c.status]),
    seatTracks: Object.fromEntries(
      Object.entries(snap.seatTracks).map(([k, segs]) => [
        k,
        segs.map((s) => [s.cueId, s.beat, s.text, s.name, s.musicianId, s.bindingVersion, s.confirmed]),
      ]),
    ),
    deliveries: snap.deliveries.map((d) => [d.cueId, d.seatKey, d.onsetBeat, d.text, d.name, d.bindingVersion]),
    counters: { ...snap.counters },
  };
}

export function createIemDirector(options) {
  return new IemDirector(options);
}

export const createIemConsole = (options) => new IemDirector(options);
export const createEarMonitor = (options) => new IemDirector(options);
export const createEarMonitorConsole = (options) => new IemDirector(options);
export const createIemOrchestrator = (options) => new IemDirector(options);

// Convenience class aliases for callers that prefer the domain names.
export class IemConsole extends IemDirector {}
export class EarMonitorConsole extends IemDirector {}
export class ConductorIemOrchestrator extends IemDirector {}
