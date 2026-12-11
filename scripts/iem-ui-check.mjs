#!/usr/bin/env node
/**
 * Headless browser verification for the Conductor IEM console (/iem.html).
 * Drives the real page and the window.__iem harness and asserts the same
 * narrative guarantees as the Node acceptance suite, plus DOM wiring.
 *
 *   npm run check:iem:ui
 *   IEM_UI_PORT=8898 PLAYWRIGHT_LIB_PATH=/path/to/libs node scripts/iem-ui-check.mjs
 */
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.IEM_UI_PORT ?? 8898);
const BASE = `http://127.0.0.1:${PORT}`;

// Containers without root can extract Chromium's .deb dependencies under
// /tmp/pw-libs and point PLAYWRIGHT_LIB_PATH at them; fall back to that
// known local layout so `npm run check:iem:ui` works without extra env.
function resolveLibPath() {
  if (process.env.PLAYWRIGHT_LIB_PATH) return process.env.PLAYWRIGHT_LIB_PATH;
  const candidates = [
    "/tmp/pw-libs/usr/lib/aarch64-linux-gnu",
    "/tmp/pw-libs/lib/aarch64-linux-gnu",
  ];
  const existing = candidates.filter((dir) => {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
  });
  return existing.length ? existing.join(":") : undefined;
}
const LIB_PATH = resolveLibPath();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}

function startServer() {
  const child = spawn(process.execPath, [resolve(ROOT, "scripts/server.mjs")], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("server did not start"));
    }, 5000);
    child.stdout.on("data", (buf) => {
      if (buf.toString().includes("listening")) {
        clearTimeout(timer);
        resolvePromise(child);
      }
    });
    child.stderr.on("data", (buf) => process.stderr.write(`[server] ${buf}`));
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}`));
    });
  });
}

const server = await startServer();
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    env: LIB_PATH ? { ...process.env, LD_LIBRARY_PATH: LIB_PATH } : undefined,
  });
} catch (err) {
  console.error("Chromium launch failed:", err.message);
  console.error("Install it with: npx playwright-core install chromium");
  server.kill();
  process.exit(2);
}

const page = await browser.newPage();
const consoleErrors = [];
page.on("console", (m) => {
  if (m.type() === "error") consoleErrors.push(m.text());
});
page.on("pageerror", (err) => consoleErrors.push(String(err)));

try {
  await page.goto(`${BASE}/iem.html`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => window.__iem && window.__iem.ready === true, undefined, { timeout: 15000 });
  check("IEM page boots and exposes window.__iem", true);

  // --- Duo surname scenario through the real chunked streaming loader ------
  const duo = await page.evaluate(async () => {
    const snap = await window.__iem.loadScenario("duo");
    return {
      roster: snap.roster.map((r) => [r.key, r.name, r.musicianId]),
      t1: snap.seatTracks["1"].map((s) => [s.cueId, s.beat, s.name]),
      t2: snap.seatTracks["2"].map((s) => [s.cueId, s.beat, s.name]),
      foreign: snap.counters.foreign,
      onsets: snap.counters.onsets,
    };
  });
  check("duo loaded: roster 林晚@1 / 林晓@2",
    JSON.stringify(duo.roster) === JSON.stringify([["1", "林晚", "lin-wan"], ["2", "林晓", "lin-xiao"]]),
    JSON.stringify(duo.roster));
  check("duo: seat 1 has 15 林晚 segments on even beats",
    duo.t1.length === 15 && duo.t1.every((s, i) => s[0] === `lw-${String(i + 1).padStart(2, "0")}` && s[1] === (i + 1) * 2 && s[2] === "林晚"),
    `${duo.t1.length} segments`);
  check("duo: seat 2 has 15 林晓 segments on odd beats",
    duo.t2.length === 15 && duo.t2.every((s, i) => s[0] === `lx-${String(i + 1).padStart(2, "0")}` && s[1] === i * 2 + 1 && s[2] === "林晓"),
    `${duo.t2.length} segments`);
  check("duo: 30 onsets and no foreign frames on pure cue channel", duo.onsets === 30 && duo.foreign === 0, `onsets=${duo.onsets} foreign=${duo.foreign}`);

  const duoDom = await page.evaluate(() => ({
    chips: document.querySelectorAll(".seat-chip").length,
    tabs: document.querySelectorAll(".track-tab").length,
    playlist: document.querySelectorAll("#playlist li[data-cue-id]").length,
    cueSegs: document.querySelectorAll("#track-list li.seg:not(.audition)").length,
    counterOnsets: document.querySelector('#iem-counters .counter-cell:nth-child(10) .n')?.textContent,
  }));
  check("DOM renders 2 seat chips, 2 track tabs, 30 playlist rows, 15 seat-1 segments",
    duoDom.chips === 2 && duoDom.tabs === 2 && duoDom.playlist === 30 && duoDom.cueSegs === 15,
    JSON.stringify(duoDom));

  // --- Manual conductor workflow through real form controls ---------------
  await page.click("#btn-reset");
  await page.fill("#roster-seat", "5");
  await page.fill("#roster-name", "指挥测试乐手");
  await page.fill("#roster-mid", "tester-5");
  await page.click("#btn-bind");
  const bound = await page.evaluate(() => window.__iem.snapshot().roster.find((r) => r.key === "5"));
  check("form bind creates seat 5 mapping", bound && bound.name === "指挥测试乐手" && bound.musicianId === "tester-5", JSON.stringify(bound));

  await page.fill("#cue-id", "ui-1");
  await page.fill("#cue-beat", "7");
  await page.fill("#cue-text", "界面手工提示：第七拍进");
  await page.click("#btn-assign");
  await page.fill("#beat-input", "7");
  await page.click("#btn-beat");
  const manual = await page.evaluate(() => {
    const s = window.__iem.snapshot();
    return { track: s.seatTracks["5"], onsets: s.counters.onsets };
  });
  check("form assign + beat button produces the exact seat-5 onset",
    manual.onsets === 1 && manual.track[0]?.cueId === "ui-1" && manual.track[0]?.beat === 7
      && manual.track[0]?.text === "界面手工提示：第七拍进" && manual.track[0]?.name === "指挥测试乐手",
    JSON.stringify(manual.track[0]));

  await page.click("#btn-audition");
  const auditionCount = await page.evaluate(() => window.__iem.snapshot().auditions.length);
  check("audition button records one preview outside the official track", auditionCount === 1, `auditions=${auditionCount}`);

  await page.click("#btn-lock");
  const locked = await page.evaluate(() => {
    const s = window.__iem.snapshot();
    return { locked: s.locked, fp: s.lock?.fingerprint, rejected: s.counters.lockedRejected };
  });
  check("lock button freezes the manifest with an 8-hex fingerprint", locked.locked && /^[0-9a-f]{8}$/.test(locked.fp), JSON.stringify(locked));
  const pill = await page.textContent("#lock-pill");
  check("lock pill shows locked state and fingerprint", pill.includes("已锁死") && pill.includes(locked.fp), pill);

  await page.fill("#cue-id", "late-after-lock");
  await page.fill("#cue-text", "锁后想加");
  // The assign button is correctly disabled by the lock; the locked engine
  // still rejects an assignment arriving through the harness/stream path.
  const postLockAssign = await page.evaluate(() =>
    window.__iem.assignCue({ id: "late-after-lock", seat: "5", beat: 12, text: "锁后想加" }));
  const rejectedAfter = await page.evaluate(() => window.__iem.snapshot().counters.lockedRejected);
  check("post-lock assignment is rejected by the locked engine and counted",
    postLockAssign.ok === false && postLockAssign.reason === "locked" && rejectedAfter === 1,
    JSON.stringify({ postLockAssign, rejectedAfter }));
  const lockButtonsDisabled = await page.evaluate(() => ({
    assign: document.querySelector("#btn-assign").disabled,
    bind: document.querySelector("#btn-bind").disabled,
  }));
  check("mutation controls disable while locked", lockButtonsDisabled.assign && lockButtonsDisabled.bind, JSON.stringify(lockButtonsDisabled));

  // --- In-page self-check (cut equivalence + interleave) -------------------
  await page.click("#btn-selfcheck");
  await page.waitForFunction(
    () => {
      const box = document.querySelector("#selfcheck-result");
      return box.classList.contains("pass") || box.classList.contains("fail");
    },
    undefined,
    { timeout: 120000 },
  );
  const selfCheckText = await page.textContent("#selfcheck-result");
  check("in-browser cut/interleave self-check reports PASS for all scenarios",
    selfCheckText.includes("全部吻合") && !selfCheckText.includes("FAIL") && !selfCheckText.includes("自检异常"),
    selfCheckText.slice(0, 1200));

  // --- In-page 24-seat latency self-test -----------------------------------
  await page.click("#btn-bench-ui");
  await page.waitForFunction(
    () => {
      const box = document.querySelector("#selfcheck-result");
      return box.classList.contains("pass") || box.classList.contains("fail");
    },
    undefined,
    { timeout: 60000 },
  );
  const benchText = await page.textContent("#selfcheck-result");
  const p95Match = benchText.match(/P95=([0-9.]+)ms/);
  const p95 = p95Match ? Number(p95Match[1]) : Infinity;
  check("in-browser 24-seat P95 <= 55ms", p95 <= 55 && benchText.includes("PASS"), benchText.split("\n").slice(0, 3).join(" / "));

  // --- Swap scenario: label-aware DOM tracking + confirm wiring ------------
  await page.evaluate(() => window.__iem.loadScenario("swap"));
  const swap = await page.evaluate(() => {
    const s = window.__iem.snapshot();
    return {
      t3: s.seatTracks["3"].map((x) => [x.cueId, x.name, x.bindingVersion, x.confirmed]),
      t7: s.seatTracks["7"].map((x) => [x.cueId, x.name, x.bindingVersion, x.confirmed]),
      stale: s.cues.find((c) => c.id === "late-old")?.status,
      revoked: s.cues.find((c) => c.id === "cur-rev")?.status,
    };
  });
  check("swap harness: seat 3 keeps old 赵磊 confirmed segments then new 赵蕾 v2",
    JSON.stringify(swap.t3) === JSON.stringify([
      ["old-a1", "赵磊", 1, true],
      ["old-a2", "赵磊", 1, true],
      ["new-zhaolei2-1", "赵蕾", 2, false],
    ]), JSON.stringify(swap.t3));
  check("swap harness: seat 7 old 赵蕾 then new 赵磊",
    JSON.stringify(swap.t7) === JSON.stringify([
      ["old-b1", "赵蕾", 1, true],
      ["new-zhaolei-1", "赵磊", 2, false],
    ]), JSON.stringify(swap.t7));
  check("swap harness: stale/revoked tail cues excluded", swap.stale === "stale" && swap.revoked === "revoked");

  await page.click('.track-tab[data-track-seat="7"]');
  const t7DomIds = await page.evaluate(() =>
    [...document.querySelectorAll('#track-list li.seg:not(.audition) .cid')].map((e) => e.textContent));
  check("clicking seat-7 tab renders exactly its two official segments in order",
    JSON.stringify(t7DomIds) === JSON.stringify(["old-b1", "new-zhaolei-1"]), JSON.stringify(t7DomIds));

  await page.click('.track-tab[data-track-seat="3"]');
  await page.click('#track-list [data-confirm="new-zhaolei2-1"]');
  const confirmed = await page.evaluate(() =>
    window.__iem.snapshot().seatTracks["3"].find((s) => s.cueId === "new-zhaolei2-1")?.confirmed);
  check("confirm button marks the post-swap segment played", confirmed === true);

  // --- Nav link from the original console ---------------------------------
  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  const entryHref = await page.getAttribute("a.iem-entry", "href");
  check("original score console links to /iem.html", entryHref === "/iem.html", entryHref);

  check("no browser console/page errors during the whole run", consoleErrors.length === 0, consoleErrors.slice(0, 5).join(" | "));
} catch (err) {
  check("UI script completed without a Playwright/timeout error", false, err && err.stack ? err.stack.split("\n").slice(0, 4).join(" || ") : String(err));
  try {
    const boxText = await page.textContent("#selfcheck-result").catch(() => "(no selfcheck box)");
    console.error(`[diag] #selfcheck-result:\n${boxText?.slice(0, 2000)}`);
  } catch { /* page gone */ }
  console.error(`[diag] console/page errors (${consoleErrors.length}):\n${consoleErrors.slice(0, 10).join("\n")}`);
  await page.screenshot({ path: "/tmp/iem-ui-fail.png", fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  server.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} IEM browser checks passed`);
if (failed.length) process.exitCode = 1;
