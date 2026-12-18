// Test worker: runs two journaled steps. Step "a" appends to a marker file and reports; step "b" then hangs
// until MODE=finish. The test SIGKILLs it after "STEP_DONE a", restarts it, and checks "a" is replayed.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createStepRunner } from "../../src/durable.js";

const dir = process.env.WORK;
const log = { info: (s, m) => console.log(`${s}: ${m}`) };
const step = createStepRunner({ journalFile: join(dir, "journal.jsonl"), taskId: "t", log });

await step("e-a", "a", async () => {
  appendFileSync(join(dir, "marker.txt"), "a\n");
  return { ok: true };
});
console.log("STEP_DONE a");

await step("e-b", "b", async () => {
  if (process.env.MODE !== "finish") await new Promise(() => setInterval(() => {}, 1000));
  appendFileSync(join(dir, "marker.txt"), "b\n");
  return { ok: true };
});
console.log("ALL_DONE");
