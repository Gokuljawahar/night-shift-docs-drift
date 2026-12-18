import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";
import { fixer, gatekeeper, scout } from "./agents.js";
import { githubClient, gitClient, sonarClient } from "./clients.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./log.js";
import { reporter } from "./reporter.js";
import { State } from "./state.js";

const TASK_ID = "docs-drift";

async function main() {
  const cfg = loadConfig();
  const log = createLogger(cfg.runsDir, cfg.secrets);
  const state = new State(cfg.stateDir, log);
  mkdirSync(cfg.stateDir, { recursive: true });
  const journal = new FileOmegaDurableTaskJournalStore(join(cfg.stateDir, "journal.jsonl"));

  /** Run one saved step: replayed from the journal if it already succeeded before a crash. */
  async function step(epochId, stepId, handler) {
    const receipt = await runOmegaDurableTaskEpoch({
      taskId: TASK_ID,
      epochId,
      journal,
      steps: [{ stepId, stepKind: "activity", handler: async () => ({ result: (await handler()) ?? null }) }]
    });
    const s = receipt.steps[0];
    if (s.status !== "succeeded") throw new Error(s.error || `step ${epochId} failed`);
    if (s.replayed) log.info("resume", `${epochId}: replayed from journal, not redone`);
    return s.result;
  }

  state.begin();
  const gh = githubClient(cfg, log);
  const sonar = sonarClient(cfg, log);
  const git = gitClient(cfg, log);
  try {
    const base = cfg.baseBranch || (await gh.defaultBranch());
    await git.ensureClone(base);

    // Agent 1: Scout
    if (!state.data.scoutDone) {
      state.data.scannedDocs ??= [];
      await scout({
        cfg, log, repoDir: git.dir,
        addItem: (it) => state.data.items && Object.keys(state.data.items).length < cfg.maxItems && state.addItem(it),
        isDocDone: (d) => state.data.scannedDocs.includes(d),
        markDocDone: (d) => { state.data.scannedDocs.push(d); state.save(); }
      });
      state.data.scoutDone = true;
      state.save();
    } else {
      log.info("scout", "already complete, skipping");
    }

    // Agents 2 and 3 per item; a failing item is flagged and the loop moves on.
    for (const item of state.items()) {
      if (["merged", "flagged", "failed"].includes(item.status)) continue;
      await processItem(item);
    }
  } catch (err) {
    state.event("crash", `run aborted: ${err.message}`);
    log.error("run", err.message);
    process.exitCode = 1;
  } finally {
    // Agent 4: Reporter always runs
    reporter({ cfg, log, state });
    state.end();
  }

  async function processItem(item) {
    const base = cfg.baseBranch || (await gh.defaultBranch());
    let note = item.failureNote;
    while (item.attempts < cfg.maxItemAttempts) {
      const pass = item.gatePass ?? 1;
      const tag = `${item.id}-p${pass}-a${item.attempts}`;
      try {
        const { branch } = await step(`${tag}-fix`, "fix", async () => {
          state.update(item.id, { status: "fixing" }, `fix pass ${pass}`);
          return { branch: await fixer({ cfg, log, git, item, base, failureNote: note }) };
        });
        state.update(item.id, { status: "fixed", branch }, "branch pushed");
        const res = await step(`${tag}-gate`, "gate", async () => {
          state.update(item.id, { status: "gating" }, "opening PR / waiting for SonarQube");
          return await gatekeeper({ log, gh, sonar, item, branch, base });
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
