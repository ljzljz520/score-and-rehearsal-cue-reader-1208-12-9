#!/usr/bin/env node
/**
 * Headless browser verification. Starts the local server, drives the actual UI
 * (not a reimplementation), and asserts the behaviours the regression suite
 * covers at the parser level.
 */
import { spawn } from "node:child_process";
import { chromium } from "playwright-core";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.UI_PORT ?? 8899);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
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
const browser = await chromium.launch({
  // Some minimal containers need extra shared libraries on the loader path.
  env: process.env.PLAYWRIGHT_LIB_PATH
    ? { ...process.env, LD_LIBRARY_PATH: process.env.PLAYWRIGHT_LIB_PATH }
    : undefined,
});
const page = await browser.newPage();
await page.goto(BASE, { waitUntil: "networkidle" });

try {
  // The piano renders keys high→low, so DOM order is reverse of performance.
  const readKeys = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".key.sounded")].map((k) => k.dataset.key).reverse(),
    );

  // --- unclosed hint must not reach the subtitle area ---------------------
  await page.click('.demo[data-demo="unclosed"]');
  await page.click("#run");
  const unclosed = await page.evaluate(() => ({
    subtitles: [...document.querySelectorAll("#subtitles li")].map((li) => li.querySelector(".text").textContent),
    held: document.querySelector("#held").hidden ? 0 : Number(document.querySelector("#held-count").textContent),
    snap: window.__console.snapshot(),
  }));
  const unclosedKeys = await readKeys();
  check(
    "unclosed inline hint absent from subtitles",
    unclosed.subtitles.length === 1 && unclosed.subtitles[0] === "这条完整，可以上屏。",
    JSON.stringify(unclosed.subtitles),
  );
  check("unclosed inline hint held", unclosed.held === 1, `held=${unclosed.held}`);
  check("unclosed demo sounded keys", unclosedKeys.join(",") === "B3", unclosedKeys.join(","));

  // --- escaped quotes + literal exit markers + hint notes never sound ------
  await page.click('.demo[data-demo="escapes"]');
  await page.click("#run");
  const escapes = await page.evaluate(() => ({
    cueOnly: [...document.querySelectorAll(".key.cue:not(.sounded)")].map((k) => k.dataset.key),
    subtitles: [...document.querySelectorAll("#subtitles li .text")].map((n) => n.textContent),
    snap: window.__console.snapshot(),
  }));
  const escapesKeys = await readKeys();
  check("escape demo sounded keys exactly D4,F#4", escapesKeys.join(",") === "D4,F#4", escapesKeys.join(","));
  check("hint-only cue token A4 never sounds", escapes.cueOnly.includes("A4") && !escapesKeys.includes("A4"), escapes.cueOnly.join(","));
  check("literal <<END>> and [EXIT] inert", escapes.snap.ended === true && escapes.subtitles.length === 3, `ended=${escapes.snap.ended} subs=${escapes.subtitles.length}`);
  check("escaped quotes preserved verbatim", escapes.subtitles.some((s) => s.includes('"')), escapes.subtitles[0] ?? "");

  // --- whole vs split delivery equivalence in the live UI ------------------
  const wholeKeys = escapes.snap.keys;
  await page.check("#cut-feed");
  await page.click("#run");
  const split = await page.evaluate(() => window.__console.snapshot());
  check(
    "split/resume sounded keys identical to whole stream",
    JSON.stringify(split.keys) === JSON.stringify(wholeKeys),
    `${split.keys.length} vs ${wholeKeys.length}`,
  );
  check(
    "split/resume subtitles identical to whole stream",
    JSON.stringify(split.subtitles.map((s) => s.id)) ===
      JSON.stringify(escapes.snap.subtitles.map((s) => s.id)),
    `split ${split.subtitles.length}`,
  );
  await page.uncheck("#cut-feed");

  // --- tail / revoke race -------------------------------------------------
  await page.click('.demo[data-demo="race"]');
  await page.click("#run");
  const race = await page.evaluate(() => ({
    snap: window.__console.snapshot(),
    subtitles: [...document.querySelectorAll("#subtitles li")].map((li) => li.dataset.id),
    h1Text: document.querySelector('#subtitles li[data-id="h1"] .text')?.textContent ?? "",
  }));
  const raceKeys = await readKeys();
  check("race: recorded tail keys survive revoke", raceKeys.join(",") === "A3,C5,E5", raceKeys.join(","));
  check("race: revoked hint never surfaces", !race.subtitles.includes("h2"), race.subtitles.join(","));
  check("race: tail-gated hint surfaces only after close", race.subtitles.includes("h1"), race.subtitles.join(","));
  check("race: literal exit marker in h1 is inert text", race.h1Text.includes("[EXIT]") && race.snap.ended === true, race.h1Text);
  check(
    "race: pending only from unfilled gates",
    race.snap.pending.every((p) => p.reasons.gates || p.reasons.notClosed || p.reasons.inlineOpen),
    JSON.stringify(race.snap.pending),
  );

  // --- mode toggle -----------------------------------------------------
  await page.click("#mode-cue");
  const cueMode = await page.evaluate(() => ({
    cls: document.body.classList.contains("mode-cue"),
    badge: !document.querySelector("#cue-badge").hidden,
    listenSelected: document.querySelector("#mode-listen").getAttribute("aria-selected"),
  }));
  check("cue-only mode toggles presentation", cueMode.cls && cueMode.badge && cueMode.listenSelected === "false", JSON.stringify(cueMode));
  await page.click("#mode-listen");
  const listenMode = await page.evaluate(() => !document.body.classList.contains("mode-cue"));
  check("listen mode restores sounding view", listenMode);

  // --- basic demo -------------------------------------------------------
  await page.click('.demo[data-demo="basic"]');
  await page.click("#run");
  const basic = await page.evaluate(() => ({
    subtitles: [...document.querySelectorAll("#subtitles li")].map((li) => li.dataset.id),
  }));
  const basicKeys = await readKeys();
  check("basic demo sounds C4,E4,G4", basicKeys.join(",") === "C4,E4,G4", basicKeys.join(","));
  check("basic demo commits both hints", basic.subtitles.length === 2, basic.subtitles.join(","));
} finally {
  await browser.close();
  server.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed`);
if (failed.length) process.exitCode = 1;
