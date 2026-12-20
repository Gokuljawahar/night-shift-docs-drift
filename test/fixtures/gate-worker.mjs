// Test worker: a "fix" step (stands in for Tirion) then a "gate" step. In MODE=hang the gate step hangs after
// announcing GATE_STARTED so the test can SIGKILL it mid-gate. TAKEOVER=1 mimics a restart after an unfinished run.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createStepRunner } from "../../src/durable.js";

const dir = process.env.WORK;
const log = { info: (s, m) => console.log(`${s}: ${m}`) };
const step = createStepRunner({
  journalFile: join(dir, "journal.jsonl"),
  taskId: "t",
  log,
  takeOver: process.env.TAKEOVER === "1"
});

try {
  await step("item-fix", "fix", async () => {
    appendFileSync(join(dir, "tirion-runs.txt"), "tirion\n");
    return { branch: "b" };
  });
  await step("item-gate", "gate", async () => {
    console.log("GATE_STARTED");
    if (process.env.MODE !== "finish") await new Promise(() => setInterval(() => {}, 1000));
    appendFileSync(join(dir, "gate-runs.txt"), "gate\n");
    return { merged: true };
  });
  console.log("ALL_DONE");
} catch (err) {
  console.log(`FAILED claimConflict=${err.claimConflict}: ${err.message}`);
  process.exitCode = 1;
}
