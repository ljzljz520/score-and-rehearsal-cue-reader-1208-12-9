/**
 * Conductor IEM console UI.
 *
 * Drives the isomorphic IemDirector (same module the Node acceptance and
 * tests use) and exposes window.__iem for scripts/iem-ui-check.mjs.
 */
import { IemDirector, alignSeatTracks, cutPlans, mulberry32 } from "/src/iem.mjs";
import {
  duoSurnameScenario,
  swapRaceScenario,
  editNeighborsScenario,
  lockWorkflowScenario,
} from "/src/iem-scenarios.mjs";
import {
  oneShot,
  runAllCutPlans,
  replayInterleavedChannels,
  diffSnapshots,
  encodeBytes,
} from "/src/iem-replay.mjs";
import { runSeatLoadInProcess, IEM_P95_LIMIT_MS } from "/src/iem-bench.mjs";
import { createAudio } from "/audio.js";

const $ = (id) => document.getElementById(id);

const SCENARIO_BUILDERS = {
  duo: duoSurnameScenario,
  swap: swapRaceScenario,
  edit: editNeighborsScenario,
  lock: lockWorkflowScenario,
};
const FULL_FIELDS = ["cueId", "beat", "text", "name", "musicianId", "bindingVersion", "confirmed"];

const audio = createAudio({ volume: 0.2 });

let director = new IemDirector();
let selectedSeat = "1";
let trackSeat = "1";
let autoTimer = null;
let autoStop = false;
let renderQueued = false;

// ---------------------------------------------------------------- toast/log

function toast(message, kind = "info") {
  let el = $("toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = `iem-toast show ${kind}`;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    el.className = "iem-toast";
  }, 2400);
}

const EVENT_LABELS = {
  "iem.cue": "提示入库",
  "iem.cue.update": "提示修改",
  "iem.revoke": "撤回",
  "iem.withdraw": "整场撤回",
  "iem.swap": "换耳返号",
  "iem.beat": "踩拍",
  "iem.onset": "耳返起音",
  "iem.audition": "亲自试听",
  "iem.confirm": "确认已播",
  "iem.lock": "清单锁死",
  "iem.unlock": "解锁",
  "iem.locked-reject": "锁后命令拒绝",
  "iem.foreign": "外轨帧隔离",
  "iem.malformed": "坏帧跳过",
  "iem.draft-incomplete": "残条未上",
};

function appendLog(kind, detail) {
  const box = $("event-log");
  if (!box) return;
  const line = document.createElement("div");
  line.className = `event-line ${kind}`;
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  let text = detail ?? "";
  if (detail && typeof detail === "object") {
    try { text = JSON.stringify(detail); } catch { text = String(detail); }
  }
  line.textContent = `[${time}] ${EVENT_LABELS[kind] ?? kind} ${text}`.trim();
  box.appendChild(line);
  while (box.children.length > 220) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

director.on((event) => {
  if (event?.kind === "iem.onset" && $("audio-toggle")?.checked) {
    const midi = 60 + ((event.segment?.seatNo ?? 0) % 12);
    audio.play(midi);
  }
  if (event?.kind === "iem.onset") {
    appendLog("iem.onset", `${event.segment.cueId} @beat${event.segment.onsetBeat} → 席${event.segment.seatKey} ${event.segment.name ?? ""} (${event.latencyMs.toFixed(2)}ms)`);
  } else if (event?.kind === "iem.swap") {
    appendLog("iem.swap", `epoch ${event.epoch}: 席${event.a.key}↔席${event.b.key}（${event.a.name} / ${event.b.name}）`);
  } else if (event?.kind === "iem.lock") {
    appendLog("iem.lock", `fingerprint ${event.lock.fingerprint}，${event.lock.cueCount} 条 / ${event.lock.seatCount} 席`);
  } else if (event?.kind === "iem.locked-reject") {
    appendLog("iem.locked-reject", `${event.type} 已被锁死清单拒绝`);
  } else if (event?.kind === "iem.revoke") {
    appendLog("iem.revoke", event.id);
  } else if (event?.kind === "iem.audition") {
    appendLog("iem.audition", `席${event.seat.key} 试听 ${event.segment.cueId}`);
  } else if (event?.kind === "iem.foreign") {
    appendLog("iem.foreign", `lane=${event.lane} type=${event.type} 不进耳返`);
  } else if (event?.kind === "iem.cue") {
    appendLog("iem.cue", `${event.cue.id} → 席[${event.cue.seatKeys.join(",")}] @${event.cue.beat}`);
  } else if (event?.kind === "iem.cue.update") {
    appendLog("iem.cue.update", `${event.cue.id} v${event.cue.version}`);
  } else if (event?.kind === "iem.beat") {
    appendLog("iem.beat", `beat ${event.beat}`);
  }
});

// ---------------------------------------------------------------- rendering

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderAll();
  });
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderSeatGrid(snap) {
  const grid = $("seat-grid");
  const keys = snap.roster.map((r) => r.key);
  const extra = Object.keys(snap.seatTracks).filter((k) => !keys.includes(k));
  const allKeys = [...keys, ...extra];
  $("roster-meta").textContent = `${allKeys.length} 席`;
  grid.innerHTML = allKeys.map((key) => {
    const seat = snap.roster.find((r) => r.key === key) ?? snap.seats[key];
    const name = seat?.name;
    const ver = seat?.bindingVersion ?? 0;
    const cls = [
      "seat-chip",
      key === selectedSeat ? "selected" : "",
      ver >= 2 ? "swapped" : "",
      name ? "" : "empty",
    ].join(" ");
    return `<button type="button" class="${cls}" data-seat="${esc(key)}" aria-pressed="${key === selectedSeat}">
      <span class="seat-no">席 ${esc(seat?.seatNo ?? key)}</span>
      <span class="seat-name">${esc(name ?? "未绑定")}</span>
      <span class="seat-ver">绑定 v${ver}</span>
    </button>`;
  }).join("");
}

function renderTrackTabs(snap) {
  const tabs = $("track-seat-tabs");
  const keys = snap.roster.map((r) => r.key);
  for (const k of Object.keys(snap.seatTracks)) if (!keys.includes(k)) keys.push(k);
  if (!keys.includes(trackSeat) && keys.length) trackSeat = keys[0];
  tabs.innerHTML = keys.map((key) => {
    const seat = snap.roster.find((r) => r.key === key);
    const count = (snap.seatTracks[key] ?? []).length;
    return `<button type="button" class="track-tab ${key === trackSeat ? "active" : ""}" data-track-seat="${esc(key)}">
      席 ${esc(seat?.seatNo ?? key)}${seat?.name ? ` · ${esc(seat.name)}` : ""} (${count})
    </button>`;
  }).join("");
  $("track-meta").textContent = `当前：席 ${trackSeat}`;
}

function renderTrackList(snap) {
  const list = $("track-list");
  const segs = snap.seatTracks[trackSeat] ?? [];
  const auditions = snap.auditions.filter((a) => a.seatKey === trackSeat);
  if (segs.length === 0 && auditions.length === 0) {
    list.innerHTML = `<li class="empty-hint">该席还没有录取到起音段。指派提示并踩中目标拍后，这里会逐段出现。</li>`;
    return;
  }
  const cueHtml = segs.map((s) => `
    <li class="seg ${s.confirmed ? "confirmed" : ""}">
      <div class="seg-head">
        <span class="beat">@${esc(s.beat)}</span>
        <span class="cid">${esc(s.cueId)}</span>
        <span class="who">${esc(s.name ?? "未绑定")} / ${esc(s.musicianId ?? "")}</span>
        <span class="vtag">绑定 v${esc(s.bindingVersion)}</span>
        ${s.confirmed ? '<span class="badge active">已确认播过</span>' : '<span class="badge">未确认</span>'}
      </div>
      <div class="seg-text">${esc(s.text)}</div>
      <div class="seg-actions">
        <button type="button" data-confirm="${esc(s.cueId)}" data-beat="${esc(s.beat)}" ${s.confirmed ? "disabled" : ""}>确认此段已播</button>
      </div>
    </li>`).join("");
  const audHtml = auditions.map((a) => `
    <li class="seg audition">
      <div class="seg-head">
        <span class="beat">试听 @${esc(a.beat)}</span>
        <span class="cid">${esc(a.cueId)}</span>
        <span class="who">${esc(a.name ?? "")}</span>
        <span class="vtag">v${esc(a.bindingVersion)}</span>
        <span class="badge stale">试听不入正式轨</span>
      </div>
      <div class="seg-text">${esc(a.text)}</div>
    </li>`).join("");
  list.innerHTML = cueHtml + audHtml;
}

function renderPlaylist(snap) {
  const ul = $("playlist");
  const active = snap.cues.filter((c) => c.status === "active").length;
  $("playlist-meta").textContent = `有效 ${active} / 共 ${snap.cues.length}`;
  const cues = [...snap.cues].sort((a, b) => a.beat - b.beat || a.createdAtSeq - b.createdAtSeq || a.id.localeCompare(b.id));
  if (!cues.length) {
    ul.innerHTML = `<li class="empty-hint" style="grid-column:1/-1">清单为空：先在左侧绑定席位并指派提示。</li>`;
    return;
  }
  ul.innerHTML = cues.map((c) => `
    <li data-cue-id="${esc(c.id)}" class="${c.status}">
      <span class="p-beat">${esc(c.beat)}拍</span>
      <span class="p-text" title="${esc(c.text)}">${esc(c.id)}｜席[${esc(c.seatKeys.join(","))}]｜${esc(c.text)}</span>
      <span class="badge ${c.status}">${c.status === "active" ? "有效" : c.status === "revoked" ? "已撤回" : "旧场"}</span>
    </li>`).join("");
}

const COUNTER_LABELS = {
  lines: "读到行", frames: "帧", malformed: "坏帧", ignored: "忽略", foreign: "外轨帧",
  roster: "绑定操作", cues: "提示条目", updates: "修改", fragments: "分片帧",
  revokes: "撤回", swaps: "换号", beats: "拍点", onsets: "起音", auditions: "试听",
  confirms: "确认", stale: "旧场提示", lockedRejected: "锁后拒绝", incomplete: "残条",
};

function renderCounters(snap) {
  const box = $("iem-counters");
  box.innerHTML = Object.entries(COUNTER_LABELS).map(([key, label]) => `
    <div class="counter-cell"><div class="n">${snap.counters[key] ?? 0}</div><div class="k">${label}</div></div>
  `).join("");
}

function renderLock(snap) {
  const pill = $("lock-pill");
  const fp = $("lock-fingerprint");
  if (snap.locked && snap.lock) {
    pill.textContent = `已锁死 · ${snap.lock.fingerprint}`;
    pill.className = "lock-pill locked";
    fp.classList.add("show");
    fp.textContent = `LOCK ${snap.lock.fingerprint}｜${snap.lock.cueCount} 条清单 / ${snap.lock.seatCount} 席｜${snap.lock.lockedAt ?? ""}${snap.lock.label ? `｜${snap.lock.label}` : ""}`;
    $("btn-lock").disabled = true;
    $("btn-assign").disabled = true;
    $("btn-update").disabled = true;
    $("btn-revoke").disabled = true;
    $("btn-bind").disabled = true;
  } else {
    pill.textContent = "未锁定 · 排练中";
    pill.className = "lock-pill";
    fp.classList.remove("show");
    fp.textContent = "";
    $("btn-lock").disabled = false;
    $("btn-assign").disabled = false;
    $("btn-update").disabled = false;
    $("btn-revoke").disabled = false;
    $("btn-bind").disabled = false;
  }
  $("footer-show").textContent = `show：${snap.showId ?? "—"}${snap.generation ? ` / gen ${snap.generation}` : ""}｜时钟 beat ${snap.clockBeat}`;
}

function renderAll() {
  const snap = director.snapshot();
  renderSeatGrid(snap);
  renderTrackTabs(snap);
  renderTrackList(snap);
  renderPlaylist(snap);
  renderCounters(snap);
  renderLock(snap);
}

// ---------------------------------------------------------------- feed

async function feedWire(text, { split = false } = {}) {
  const bytes = encodeBytes(text);
  let rand = mulberry32(0x20251211);
  let offset = 0;
  let chunks = 0;
  while (offset < bytes.length) {
    const size = split ? 1 + Math.floor(rand() * 48) : Math.min(128, bytes.length - offset);
    director.pushCue(bytes.subarray(offset, Math.min(offset + size, bytes.length)));
    offset += size;
    chunks++;
    if (chunks % 24 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  director.flush();
  renderAll();
  return { bytes: bytes.length, chunks };
}

async function loadScenario(name) {
  stopAuto();
  if (name === "blank") {
    director = new IemDirector();
    selectedSeat = "1";
    trackSeat = "1";
    $("wire-input").value = "";
    renderAll();
    toast("已重置为空白排练", "info");
    return director.snapshot();
  }
  if (name === "load24") {
    director = new IemDirector();
    for (let i = 1; i <= 24; i++) {
      director.bindSeat(i, `乐手${String(i).padStart(2, "0")}`, `bench-mus-${i}`);
    }
    selectedSeat = "1";
    trackSeat = "1";
    renderAll();
    toast("已填充 24 席名册（可运行延迟自检）", "info");
    return director.snapshot();
  }
  const builder = SCENARIO_BUILDERS[name];
  if (!builder) throw new Error(`unknown scenario ${name}`);
  const sc = builder();
  director = new IemDirector();
  selectedSeat = "1";
  trackSeat = Object.keys(sc.expected.seats)[0] ?? "1";
  $("wire-input").value = sc.cueJsonl;
  await feedWire(sc.cueJsonl, { split: true });
  $("scenario-select").value = name;
  renderAll();
  toast(`场景已载入并流式回放：${sc.name}`, "pass");
  return director.snapshot();
}

// ---------------------------------------------------------------- actions

function readTargetSeats() {
  const raw = $("cue-seat").value.trim();
  return raw.split(/[,，\s]+/).filter(Boolean);
}

function assignFromForm() {
  const spec = {
    id: $("cue-id").value.trim() || undefined,
    seat: readTargetSeats()[0],
    seats: readTargetSeats(),
    beat: Number($("cue-beat").value),
    text: $("cue-text").value,
  };
  const result = director.assignCue(spec);
  if (!result.ok) {
    toast(`指派失败：${result.reason}`, "fail");
    appendLog("iem.error", `assign rejected: ${result.reason}`);
  } else {
    toast(`已指派 ${result.cue.id} → 席[${result.cue.seatKeys.join(",")}] @${result.cue.beat}`, "pass");
    $("cue-id").value = result.cue.id;
  }
  renderAll();
  return result;
}

function updateFromForm() {
  const id = $("cue-selected-id").value.trim() || $("cue-id").value.trim();
  if (!id) { toast("请先在清单中点击一条提示，或填写提示 ID", "fail"); return; }
  const patch = { text: $("cue-text").value };
  const beat = Number($("cue-beat").value);
  if (Number.isFinite(beat)) patch.beat = beat;
  const seats = readTargetSeats();
  if (seats.length) patch.seats = seats;
  const result = director.updateCue(id, patch);
  toast(result.ok ? `已保存修改 ${id}（相邻提示不受影响）` : `修改失败：${result.reason}`, result.ok ? "pass" : "fail");
  renderAll();
}

function revokeFromForm() {
  const id = $("cue-selected-id").value.trim() || $("cue-id").value.trim();
  if (!id) { toast("请填写或选择要撤回的提示 ID", "fail"); return; }
  const result = director.revokeCue(id);
  toast(result.ok ? `已撤回 ${id}（已录段保留）` : `撤回失败：${result.reason}`, result.ok ? "pass" : "fail");
  renderAll();
}

function bindFromForm() {
  const seat = $("roster-seat").value.trim();
  const name = $("roster-name").value.trim();
  const mid = $("roster-mid").value.trim();
  if (!seat || !name) { toast("席号与乐手姓名必填", "fail"); return; }
  const view = director.bindSeat(seat, name, mid || undefined);
  selectedSeat = view.key;
  trackSeat = view.key;
  $("cue-seat").value = view.key;
  toast(`席 ${view.key} 已绑定 ${view.name}（v${view.bindingVersion}）`, "pass");
  renderAll();
}

function sendBeatFromInput() {
  const beat = Number($("beat-input").value);
  if (!Number.isFinite(beat)) { toast("拍点必须是数字", "fail"); return []; }
  const segs = director.sendBeat(beat);
  renderAll();
  return segs;
}

function auditionSelected() {
  const cueId = $("cue-selected-id").value.trim() || $("cue-id").value.trim() || null;
  const result = director.audition(selectedSeat, cueId);
  if (!result.ok) {
    toast(`试听失败：${result.reason}`, "fail");
    return result;
  }
  audio.setEnabled(true);
  $("audio-toggle").checked = true;
  audio.play(72);
  setTimeout(() => audio.play(76), 170);
  toast(`正在席 ${selectedSeat} 耳返试听：${result.segment.cueId}`, "pass");
  renderAll();
  return result;
}

function startAuto() {
  const from = Number($("auto-from").value);
  const to = Number($("auto-to").value);
  const interval = Math.max(20, Number($("auto-interval").value) || 120);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) { toast("走拍范围无效", "fail"); return; }
  autoStop = false;
  $("btn-auto").disabled = true;
  $("btn-auto-stop").disabled = false;
  let beat = from;
  const step = () => {
    if (autoStop || beat > to) { stopAuto(); return; }
    $("beat-input").value = beat;
    director.sendBeat(beat);
    renderAll();
    beat += 1;
    autoTimer = setTimeout(step, interval);
  };
  step();
}

function stopAuto() {
  autoStop = true;
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = null;
  $("btn-auto").disabled = false;
  $("btn-auto-stop").disabled = true;
}

// ---------------------------------------------------------------- self checks

async function runBrowserSelfCheck() {
  const box = $("selfcheck-result");
  box.classList.add("show");
  box.classList.remove("pass", "fail");
  box.textContent = "正在执行全切点与交错对表…";
  await new Promise((r) => setTimeout(r, 30));
  try {
    const lines = [];
    let ok = true;
    const cases = [
      { name: "duo-surname", build: duoSurnameScenario, fields: ["cueId", "beat", "text", "name", "musicianId"], interleave: true },
      { name: "swap-race", build: swapRaceScenario, fields: FULL_FIELDS, interleave: true },
      { name: "edit-neighbors", build: editNeighborsScenario, fields: ["cueId", "beat", "text"] },
      { name: "lock-workflow", build: lockWorkflowScenario, fields: ["cueId", "beat", "text"] },
    ];
    for (const c of cases) {
      const sc = c.build();
      const oracle = oneShot(sc.cueJsonl);
      const expected = sc.expected.seats;
      const alignment = alignSeatTracks(expected, oracle.seatTracks, { fields: c.fields });
      if (!alignment.ok) { ok = false; lines.push(`[${c.name}] 整轨对表 FAIL ${JSON.stringify(alignment.mismatches.slice(0, 3))}`); }
      else lines.push(`[${c.name}] 整轨逐段对表 PASS（${alignment.comparedSegments} 段）`);

      const plans = runAllCutPlans(sc.cueJsonl, oracle);
      const bad = plans.filter((p) => !p.ok);
      if (bad.length) { ok = false; lines.push(`[${c.name}] 切点计划 FAIL：${bad.map((b) => b.name).join(",")}`); }
      else lines.push(`[${c.name}] 5 套字节切点计划（含 byte-at-a-time）快照全等 PASS`);

      if (c.interleave) {
        const duo = duoSurnameScenario();
        const cueBytes = encodeBytes(sc.cueJsonl);
        const cueSizes = cutPlans(cueBytes.length).find((p) => p.name === "fixed-17").sizes;
        const replay = replayInterleavedChannels({
          cueJsonl: sc.cueJsonl,
          foreignJsonl: duo.audienceJsonl,
          cueSizes,
          foreignSizes: [19, 31, 7],
        });
        const diff = diffSnapshots(oracle, replay.snapshot, { ignoreCounters: true });
        if (diff.length) { ok = false; lines.push(`[${c.name}] 观众轨硬插交错 FAIL ${JSON.stringify(diff.slice(0, 2))}`); }
        else lines.push(`[${c.name}] 另一轨数据硬插交错回放一致 PASS（外轨帧 ${replay.snapshot.counters.foreign} 已隔离）`);
      }
    }
    lines.push(ok ? "结论：浏览器内流式校验全部吻合整轨解析。" : "结论：存在不一致，见上方 FAIL。");
    box.textContent = lines.join("\n");
    box.classList.add(ok ? "pass" : "fail");
    return { ok, lines };
  } catch (err) {
    box.textContent = `自检异常：${err && err.stack ? err.stack : String(err)}`;
    box.classList.add("fail");
    throw err;
  }
}

function runBrowserBench() {
  const box = $("selfcheck-result");
  box.classList.add("show");
  box.classList.remove("pass", "fail");
  try {
    const r = runSeatLoadInProcess({ seats: 24, beats: 120, seed: 20251211 });
    const ok = r.ok;
    const text = [
      `24 席 × 120 拍 = ${r.onsetCount} 个起音样本（单进程负载切片）`,
      `P50=${r.latency.p50}ms  P95=${r.latency.p95}ms  P99=${r.latency.p99}ms  max=${r.latency.max}ms`,
      `硬门限 P95 ≤ ${IEM_P95_LIMIT_MS}ms → ${ok ? "PASS" : "FAIL"}`,
      `（四核 4 worker × 6 席的正式报告由 npm run bench:iem 生成 reports/iem-bench-report.json）`,
    ].join("\n");
    box.textContent = text;
    box.classList.add(ok ? "pass" : "fail");
    return r;
  } catch (err) {
    box.textContent = `基准异常：${err && err.stack ? err.stack : String(err)}`;
    box.classList.add("fail");
    throw err;
  }
}

// ---------------------------------------------------------------- DOM events

$("btn-load-scenario").addEventListener("click", () => loadScenario($("scenario-select").value));
$("scenario-select").addEventListener("change", () => { /* load on button click */ });
$("btn-reset").addEventListener("click", () => loadScenario("blank"));
$("btn-load24").addEventListener("click", () => loadScenario("load24"));

$("seat-grid").addEventListener("click", (ev) => {
  const chip = ev.target.closest(".seat-chip");
  if (!chip) return;
  selectedSeat = chip.dataset.seat;
  trackSeat = selectedSeat;
  $("roster-seat").value = selectedSeat;
  $("cue-seat").value = selectedSeat;
  renderAll();
});

$("track-seat-tabs").addEventListener("click", (ev) => {
  const tab = ev.target.closest(".track-tab");
  if (!tab) return;
  trackSeat = tab.dataset.trackSeat;
  renderTrackTabs(director.snapshot());
  renderTrackList(director.snapshot());
});

$("track-list").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-confirm]");
  if (!btn) return;
  director.confirmDelivery(btn.dataset.confirm, trackSeat, Number(btn.dataset.beat));
  toast(`已确认 ${btn.dataset.confirm} 在席 ${trackSeat} 播过`, "pass");
  renderAll();
});

$("playlist").addEventListener("click", (ev) => {
  const li = ev.target.closest("li[data-cue-id]");
  if (!li) return;
  const cue = director.cues.get(li.dataset.cueId);
  if (!cue) return;
  $("cue-selected-id").value = cue.id;
  $("cue-id").value = cue.id;
  $("cue-seat").value = cue.seatKeys.join(",");
  $("cue-beat").value = cue.beat;
  $("cue-text").value = cue.text;
  selectedSeat = cue.seatKeys[0] ?? selectedSeat;
  trackSeat = selectedSeat;
  renderAll();
  toast(`已载入 ${cue.id} 到表单，可修改后保存`, "info");
});

$("btn-bind").addEventListener("click", bindFromForm);
$("btn-assign").addEventListener("click", assignFromForm);
$("btn-update").addEventListener("click", updateFromForm);
$("btn-revoke").addEventListener("click", revokeFromForm);
$("btn-beat").addEventListener("click", sendBeatFromInput);
$("btn-audition").addEventListener("click", auditionSelected);
$("btn-auto").addEventListener("click", startAuto);
$("btn-auto-stop").addEventListener("click", stopAuto);

$("audio-toggle").addEventListener("change", (ev) => {
  audio.setEnabled(ev.target.checked);
  if (ev.target.checked) audio.play(72);
});

$("btn-lock").addEventListener("click", () => {
  const lock = director.lockShow({ label: "界面锁死" });
  toast(`清单已锁死，指纹 ${lock.fingerprint}`, "pass");
  renderAll();
});
$("btn-unlock").addEventListener("click", () => {
  director.unlockShow();
  toast("已解锁，可继续排练修正", "info");
  renderAll();
});

$("btn-feed").addEventListener("click", async () => {
  const text = $("wire-input").value;
  if (!text.trim()) { toast("请先粘贴 JSONL 帧", "fail"); return; }
  const result = await feedWire(text, { split: $("cut-feed-iem").checked });
  toast(`送入 ${result.bytes} 字节 / ${result.chunks} 块`, "pass");
});

$("btn-selfcheck").addEventListener("click", () => { runBrowserSelfCheck().catch(() => {}); });
$("btn-bench-ui").addEventListener("click", () => { try { runBrowserBench(); } catch { /* rendered in box */ } });

// ---------------------------------------------------------------- harness

window.__iem = {
  ready: true,
  get director() { return director; },
  snapshot: () => director.snapshot(),
  loadScenario,
  reset: () => loadScenario("blank"),
  bindSeat: (seat, name, musicianId) => director.bindSeat(seat, name, musicianId),
  registerRoster: (list) => director.registerRoster(list),
  assignCue: (spec) => director.assignCue(spec),
  updateCue: (id, patch) => director.updateCue(id, patch),
  revokeCue: (id) => director.revokeCue(id),
  swapSeats: (a, b) => director.swapSeats(a, b),
  sendBeat: (beat) => director.sendBeat(beat),
  audition: (seat, cueId) => director.audition(seat, cueId),
  confirm: (cueId, seat, beat) => director.confirmDelivery(cueId, seat, beat),
  lock: () => director.lockShow(),
  unlock: () => director.unlockShow(),
  feed: (text, opts) => feedWire(text, opts),
  selfCheck: runBrowserSelfCheck,
  bench: runBrowserBench,
  selectSeat: (seat) => { selectedSeat = String(seat); trackSeat = selectedSeat; renderAll(); },
  renderAll,
};

renderAll();
appendLog("iem.show", "指挥耳返编排台已就绪：载入验收场景或手动开始编排。");
