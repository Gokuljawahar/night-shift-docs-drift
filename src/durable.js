import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";

const CLAIM_CONFLICT = /claimed by another driver/i;

/** True when an error only says another (dead) driver holds the step's journal claim. */
export const isClaimConflict = (err) => CLAIM_CONFLICT.test(String(err?.message ?? err));

/**
 * Run saved steps: a step that already succeeded in the journal is replayed, not redone.
 *
 * `takeOver` is set when state shows the previous run did not finish: its claims belong to a dead
 * driver, so this process takes them over (Omega `takeOverStepIds`) and resumes the interrupted step.
 * `claimLeaseMs` must exceed the longest step (Tirion run + SonarQube wait).
 */
export function createStepRunner({ journalFile, taskId, log, takeOver = false, claimLeaseMs }) {
  const journal = new FileOmegaDurableTaskJournalStore(journalFile);
  return async function step(epochId, stepId, handler) {
    const receipt = await runOmegaDurableTaskEpoch({
      taskId,
      epochId,
      journal,
      ...(claimLeaseMs ? { claimLeaseMs } : {}),
      ...(takeOver ? { takeOverStepIds: [stepId] } : {}),
      steps: [{ stepId, stepKind: "activity", handler: async () => ({ result: (await handler()) ?? null }) }]
    });
    const s = receipt.steps[0];
    if (s.status !== "succeeded") {
      const message = s.error || `step ${epochId} failed`;
      throw Object.assign(new Error(message), { claimConflict: isClaimConflict(message), retryable: false });
    }
    if (s.replayed) log.info("resume", `${epochId}: replayed from journal, not redone`);
    return s.result;
  };
}
