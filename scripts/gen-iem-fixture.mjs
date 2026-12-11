/**
 * Generate the shipped IEM fixtures under fixtures/iem/:
 *   duo-surname.cue.jsonl / .audience.jsonl / .mux.jsonl
 *   swap-race.cue.jsonl
 *   edit-neighbors.cue.jsonl
 *   lock-workflow.cue.jsonl
 *   oracle.json   — independent per-seat master ledgers
 *   manifest.json — file list with sha256 and byte lengths
 *
 * Run: node scripts/gen-iem-fixture.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  duoSurnameScenario,
  swapRaceScenario,
  editNeighborsScenario,
  lockWorkflowScenario,
} from "../src/iem-scenarios.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const outDir = path.join(root, "fixtures", "iem");

export function generateFixtures({ log = true } = {}) {
  fs.mkdirSync(outDir, { recursive: true });

  const files = [];
  function writeFile(name, content) {
    const body = typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n";
    const file = path.join(outDir, name);
    fs.writeFileSync(file, body);
    const buf = Buffer.from(body, "utf8");
    files.push({
      name,
      bytes: buf.length,
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
    });
    if (log) console.log(`wrote fixtures/iem/${name} (${buf.length} bytes)`);
  }

  const duo = duoSurnameScenario();
  const swap = swapRaceScenario();
  const edit = editNeighborsScenario();
  const lock = lockWorkflowScenario();

  writeFile("duo-surname.cue.jsonl", duo.cueJsonl);
  writeFile("duo-surname.audience.jsonl", duo.audienceJsonl);
  writeFile("duo-surname.mux.jsonl", duo.muxJsonl);
  writeFile("swap-race.cue.jsonl", swap.cueJsonl);
  writeFile("edit-neighbors.cue.jsonl", edit.cueJsonl);
  writeFile("lock-workflow.cue.jsonl", lock.cueJsonl);

  const oracle = {
    format: "iem-oracle-v1",
    generatedAt: new Date().toISOString(),
    scenarios: {
      "duo-surname-15-each": {
        description: duo.description,
        cueFile: "duo-surname.cue.jsonl",
        audienceFile: "duo-surname.audience.jsonl",
        muxFile: "duo-surname.mux.jsonl",
        expected: duo.expected,
      },
      "swap-race-tail-interleave": {
        description: swap.description,
        cueFile: "swap-race.cue.jsonl",
        expected: swap.expected,
      },
      "edit-neighbors-stable": {
        description: edit.description,
        cueFile: "edit-neighbors.cue.jsonl",
        expected: edit.expected,
      },
      "lock-workflow-freeze": {
        description: lock.description,
        cueFile: "lock-workflow.cue.jsonl",
        expected: lock.expected,
      },
    },
  };
  writeFile("oracle.json", oracle);
  writeFile("manifest.json", { format: "iem-fixture-manifest-v1", generatedAt: new Date().toISOString(), files });

  if (log) console.log(`IEM fixtures ready in ${path.relative(root, outDir)} (${files.length} files)`);
  return { outDir, files, oracle };
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  generateFixtures();
}
