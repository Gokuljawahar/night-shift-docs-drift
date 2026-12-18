import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";

/** Run saved steps: a step that already succeeded in the journal is replayed, not redone. */
export function createStepRunner({ journalFile, taskId, log }) {
  const journal = new FileOmegaDurableTaskJournalStore(journalFile);
  return async function step(epochId, stepId, handler) {
    const receipt = await runOmegaDurableTaskEpoch({
      taskId,
      epochId,
      journal,
      steps: [{ stepId, stepKind: "activity", handler: async () => ({ result: (await handler()) ?? null }) }]
    });
    const s = receipt.steps[0];
    if (s.status !== "succeeded") throw new Error(s.error || `step ${epochId} failed`);
    if (s.replayed) log.info("resume", `${epochId}: replayed from journal, not redone`);
    return s.result;
  };
}
