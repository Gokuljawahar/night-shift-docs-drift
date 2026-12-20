import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fixer, gatekeeper, handoff, scout, stillMismatched } from "./agents.js";
import { githubClient, gitClient, sonarClient } from "./clients.js";
import { loadConfig, parseHours } from "./config.js";
import { createStepRunner } from "./durable.js";
import { createLogger } from "./log.js";
import { reporter } from "./reporter.js";
import { State } from "./state.js";

const TASK_ID = "docs-drift";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FINISHED = ["merged", "flagged", "failed", "already-fixed"];

async function main() {
  const cfg = loadConfig();
  cfg.hours = parseHours(process.argv.slice(2));
  const log = createLogger(cfg.runsDir, cfg.secrets);
  const state = new State(cfg.stateDir, log);
  mkdirSync(cfg.stateDir, { recursive: true });
  // The previous run did not finish: its journal claims belong to a dead driver, so take them over and resume.
  const previousUnfinished = Boolean(state.data.running);
  const step = createStepRunner({
    journalFile: join(cfg.stateDir, "journal.jsonl"),
    taskId: TASK_ID,
    log,
    takeOver: previousUnfinished,
    claimLeaseMs: cfg.tirionTimeoutMs + cfg.sonarTimeoutMs + 3_600_000
  });

  // A resumed run keeps its original deadline.
  const resumed = state.data.running && state.data.deadline;
  state.begin();
  if (!resumed) state.data.deadline = cfg.hours ? Date.now() + cfg.hours * 3_600_000 : null;
  state.save();
  const deadline = state.data.deadline;
  const gh = githubClient(cfg, log);
  const sonar = sonarClient(cfg, log);
  const git = gitClient(cfg, log);

  while (true) {
    state.data.cycle = (state.data.cycle ?? 0) + (state.data.cycleOpen ? 0 : 1);
    state.data.cycleOpen = true;
    state.save();
    log.info("cycle", `cycle ${state.data.cycle} starting${deadline ? `, deadline ${new Date(deadline).toISOString()}` : ""}`);
    try {
      await cycle();
    } catch (err) {
      state.event("crash", `cycle ${state.data.cycle} aborted: ${err.message}`);
      log.error("run", err.message);
      process.exitCode = 1;
    }
    state.data.cycleOpen = false;
    state.save();
    handoff(log, "scout", "reporter", `cycle ${state.data.cycle} finished`);
    reporter({ cfg, log, state });
    if (!deadline || Date.now() + cfg.cyclePauseMs >= deadline) break;
    log.info("cycle", `sleeping ${cfg.cyclePauseMs / 60_000} min before the next cycle`);
    await sleep(cfg.cyclePauseMs);
  }
  state.end();

  /** One pass: rescan from the latest base, then fix and gate each new item. */
  async function cycle() {
    const base = cfg.baseBranch || (await gh.defaultBranch());
    await git.ensureClone(base);

    if (!state.data.scoutDone) {
      state.data.scannedDocs ??= [];
      state.data.cycleAdded ??= 0;
      await scout({
        cfg, log, repoDir: git.dir,
        // MAX_ITEMS caps new items per cycle; finished items stay in state and are never re-added.
        addItem: (it) => {
          if (state.data.cycleAdded >= cfg.maxItemsPerCycle) return false;
          const added = state.addItem(it);
          if (added) { state.data.cycleAdded++; state.save(); }
          return added;
        },
        isDocDone: (d) => state.data.scannedDocs.includes(d),
        markDocDone: (d) => { state.data.scannedDocs.push(d); state.save(); }
      });
      state.data.scoutDone = true;
      state.save();
    } else {
      log.info("scout", "already complete this cycle, skipping");
    }

    // Fixer and Gatekeeper per item; a failing item is flagged and the loop moves on.
    for (const item of state.items()) {
      if (FINISHED.includes(item.status)) continue;
      await processItem(item, base);
    }

    // Reset per cycle so the next cycle rescans the docs.
    state.data.scoutDone = false;
    state.data.scannedDocs = [];
    state.data.cycleAdded = 0;
    state.save();
  }

  async function processItem(item, base) {
    let note = item.failureNote;
    while (item.attempts < cfg.maxItemAttempts) {
      const pass = item.gatePass ?? 1;
      const tag = `${item.id}-p${pass}-a${item.attempts}`;
      try {
        const { branch, noChanges } = await step(`${tag}-fix`, "fix", async () => {
          state.update(item.id, { status: "fixing" }, `fix pass ${pass}`);
          return await fixer({ cfg, log, git, item, base, failureNote: note });
        });
        if (noChanges) {
          // Tirion changed nothing: ask Scout once whether the drift still exists on the latest base.
          const exists = await step(`${tag}-recheck`, "recheck", async () => ({ exists: await stillMismatched({ cfg, log, repoDir: git.dir, item }) }));
          if (!exists.exists) {
            state.update(item.id, { status: "already-fixed", reason: "mismatch no longer exists on the latest base branch" }, "already fixed");
            log.info("scout", `${item.id}: already fixed on ${base}, moving on`);
            return;
          }
          throw new Error("tirion made no changes but the mismatch still exists");
        }
        state.update(item.id, { status: "fixed", branch }, "branch pushed");
        const res = await step(`${tag}-gate`, "gate", async () => {
          state.update(item.id, { status: "gating" }, "opening PR / waiting for SonarQube");
          return await gatekeeper({ log, gh, sonar, git, item, branch, base, pass });
        });
        if (res.merged) {
          state.update(item.id, { status: "merged", pr: res.pr }, "merged");
          return;
        }
        if (pass >= 2) {
          state.update(item.id, { status: "flagged", pr: res.pr, reason: `quality gate failed twice: ${res.failed}` }, "flagged");
          log.warn("gatekeeper", `${item.id}: flagged after retry`);
          return;
        }
        note = res.failed;
        state.update(item.id, { gatePass: pass + 1, failureNote: note, pr: res.pr, status: "retrying" }, `gate failed, retrying once: ${note}`);
        item.gatePass = pass + 1;
      } catch (err) {
        // A journal claim conflict is not an item failure: never count it or re-run the fixer.
        if (err.claimConflict) throw err;
        item.attempts += 1;
        state.update(item.id, { attempts: item.attempts, reason: err.message }, `error: ${err.message}`);
        log.error("item", `${item.id} attempt ${item.attempts}/${cfg.maxItemAttempts}: ${err.message}`);
      }
    }
    state.update(item.id, { status: "failed" }, "gave up; moving on");
  }
}

main().catch((e) => {
  console.error(String(e.message || e));
  process.exitCode = 1;
});
