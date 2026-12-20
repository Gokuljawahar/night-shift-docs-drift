import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { today } from "./log.js";

/** Agent 4: Reporter. Writes runs/report-YYYY-MM-DD.md from saved state only. */
export function reporter({ cfg, log, state }) {
  const items = state.items();
  const by = (s) => items.filter((i) => i.status === s);
  const fixed = by("merged");
  const failed = by("failed");
  const human = items.filter((i) => i.status === "flagged" || i.status === "failed");
  const already = by("already-fixed");
  const waiting = items.filter((i) => !["merged", "flagged", "failed", "already-fixed"].includes(i.status));
  const link = (i) => (i.pr ? ` ([PR #${i.pr}](https://github.com/${cfg.targetRepo}/pull/${i.pr}))` : "");
  const section = (title, list, fmt) => `## ${title}\n\n${list.length ? list.map(fmt).join("\n") : "_None._"}\n`;

  const md = [
    `# Docs drift report ${today()}`,
    "",
    `Target: \`${cfg.targetRepo}\` · work items: ${items.length} · merged: ${fixed.length} · failed: ${failed.length} · flagged: ${by("flagged").length} · already fixed: ${already.length} · unfinished: ${waiting.length}`,
    "",
    section("Fixed", fixed, (i) => `- **${i.title}** (\`${i.file}\`)${link(i)}`),
    section("Already fixed (no change needed)", already, (i) => `- **${i.title}** (\`${i.file}\`)`),
    section("Failed", failed, (i) => `- **${i.title}** (\`${i.file}\`): ${i.reason || "repeated errors"} after ${i.attempts} attempts`),
    section("Needs a human", human, (i) => `- **${i.title}** (\`${i.file}\`)${link(i)}: ${i.reason || "see log"}`),
    section("Unfinished", waiting, (i) => `- **${i.title}**: status \`${i.status}\``),
    section("Crash / resume events", state.data.events.filter((e) => e.kind === "resume" || e.kind === "crash"), (e) => `- ${e.at}: ${e.kind}: ${e.detail}`),
    `Step log: \`${cfg.runsDir ? "runs/" : ""}run-${today()}.log\``,
    ""
  ].join("\n");

  mkdirSync(cfg.runsDir, { recursive: true });
  const file = join(cfg.runsDir, `report-${today()}.md`);
  writeFileSync(file, md);
  log.info("reporter", `wrote ${file}`);
  return file;
}
