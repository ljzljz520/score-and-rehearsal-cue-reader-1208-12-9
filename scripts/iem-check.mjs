/**
 * One-command IEM verification: regenerate fixtures -> adversarial acceptance
 * -> four-worker 24-seat latency benchmark.
 *
 *   npm run check:iem
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const node = process.execPath;
const steps = [
  ["gen-iem-fixture", [path.join(here, "gen-iem-fixture.mjs")]],
  ["iem-acceptance", [path.join(here, "iem-acceptance.mjs")]],
  ["iem-bench", [path.join(here, "iem-bench.mjs")]],
];

let failed = 0;
for (const [name, args] of steps) {
  console.log(`\n=== ${name} ===`);
  const r = spawnSync(node, args, { stdio: "inherit", cwd: path.resolve(here, "..") });
  if (r.status !== 0) {
    console.error(`[iem-check] step ${name} failed with status ${r.status ?? r.signal}`);
    failed++;
    break;
  }
}
process.exit(failed === 0 ? 0 : 1);
