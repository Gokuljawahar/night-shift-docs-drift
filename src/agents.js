import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { askModel, omegaAgent, tirionRun } from "./clients.js";

const read = (p) => readFileSync(p, "utf8");

const SKIP_DIRS = new Set(["test", "tests", "node_modules", ".git", "build", "coverage"]);

export function walk(dir, exts, out = [], skip = SKIP_DIRS) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (!skip.has(name)) walk(p, exts, out, skip);
    }
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}

/** Condense source: keep doc comments, exports, function signatures and option definitions. */
export function codeDigest(root, limit = 60_000) {
  const files = [
    ...["index.mjs", "index.cjs", "yargs", "yargs.mjs"].map((f) => join(root, f)).filter(existsSync),
    ...walk(join(root, "lib"), [".js", ".mjs", ".cjs", ".ts"])
  ];
  let out = "";
  for (const f of files) {
    const keep = read(f)
      .split(/\r?\n/)
      .map((l, i) => ({ l, i: i + 1 }))
      .filter(({ l }) => /^\s*(\/\*\*|\*|export |module\.exports|(async )?function |[\w$]+\s*\([^)]*\)\s*\{|\.?(option|options|command|positional|alias|describe|default|demandOption|choices)\b)/.test(l))
      .map(({ l, i }) => `${i}: ${l.slice(0, 200)}`)
      .join("\n");
    if (keep) out += `\n=== ${relative(root, f)} ===\n${keep}\n`;
    if (out.length > limit) break;
  }
  return out.slice(0, limit);
}

export function docFiles(root) {
  const files = [join(root, "README.md"), ...walk(join(root, "docs"), [".md"])].filter(existsSync);
  // docs/api.md first: it is the primary target
  return files.sort((a, b) => Number(/api\.md$/.test(b)) - Number(/api\.md$/.test(a)));
}

/** Who may hand work to whom: planner (Scout) -> solver (Fixer) -> verifier (Gatekeeper) -> Reporter. */
export const HANDOFFS = {
  scout: ["fixer", "reporter"],
  fixer: ["gatekeeper"],
  gatekeeper: ["fixer", "reporter"],
  reporter: []
};

const ROLE_INSTRUCTIONS = {
  scout: "You are Scout, the planner. Find documentation drift and hand each work item to Fixer.",
  fixer: "You are Fixer, the solver. Fix one drift item on a branch with headless Tirion, then hand the branch to Gatekeeper.",
  gatekeeper: "You are Gatekeeper, the verifier. Merge only when the SonarQube quality gate passes; otherwise hand back to Fixer once, else to Reporter.",
  reporter: "You are Reporter. Summarise saved state into the morning report."
};

/** Real Omega agent specs for the team, with their declared handoff targets. */
export function buildTeam(cfg) {
  const team = {};
  for (const id of Object.keys(HANDOFFS)) {
    team[id] = omegaAgent(cfg, id, ROLE_INSTRUCTIONS[id], HANDOFFS[id]);
  }
  return team;
}

/** Explicit, logged handoff between two agents; refuses a route the team does not declare. */
export function handoff(log, from, to, summary) {
  if (!HANDOFFS[from]?.includes(to)) throw new Error(`handoff ${from} -> ${to} is not declared`);
  log.info("handoff", `${from} -> ${to}: ${summary}`);
}

const SCOUT_PROMPT = `You are Scout, a documentation drift detector for the yargs CLI library.
You get a digest of the source code (exports, JSDoc comments, option definitions) and ONE documentation file.
Report only concrete, verifiable mismatches: a documented function/option/behaviour that does not exist, has a different name,
signature, default or type in code; an exported function or option missing from the docs; or a doc comment that contradicts the code.
Do not report style issues or guesses. Reply with ONLY a JSON array (no prose, no fences). Each element:
{"kind":"function|option|cli-behaviour|doc-comment","file":"path of the file to edit","title":"short title","description":"what the docs say vs what code does","evidence":"quote with file:line from the digest"}
Return [] when nothing is wrong. At most 8 items.`;

export function parseItems(text) {
  const s = String(text);
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let arr;
  try { arr = JSON.parse(s.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x) => x && typeof x.title === "string" && typeof x.file === "string" && typeof x.description === "string")
    .map((x) => ({
      id: createHash("sha1").update(`${x.kind}|${x.file}|${x.title.toLowerCase()}`).digest("hex").slice(0, 10),
      kind: String(x.kind || "doc"),
      file: x.file,
      title: x.title.slice(0, 120),
      description: x.description,
      evidence: String(x.evidence || "")
    }));
}

/** Agent 1: Scout. Records each mismatch as a work item via addItem. */
export async function scout({ cfg, log, repoDir, addItem, markDocDone, isDocDone }) {
  const digest = codeDigest(repoDir);
  for (const file of docFiles(repoDir)) {
    const rel = relative(repoDir, file).replaceAll("\\", "/");
    if (isDocDone(rel)) {
      log.info("scout", `${rel}: already scanned, skipping`);
      continue;
    }
    const doc = read(file).slice(0, 40_000);
    const answer = await askModel(cfg, log, "Scout", SCOUT_PROMPT + "\n" + ROLE_INSTRUCTIONS.scout, `SOURCE DIGEST:\n${digest}\n\nDOC FILE ${rel}:\n${doc}`);
    const items = parseItems(answer);
    let added = 0;
    for (const it of items) {
      if (addItem(it)) {
        added++;
        handoff(log, "scout", "fixer", `${it.id} ${it.title}`);
      }
    }
    log.info("scout", `${rel}: ${items.length} mismatches found, ${added} new work items`);
    markDocDone(rel);
  }
}

/** Agent 2: Fixer. Hands one item to `tirion --prompt` in the clone, on the item's branch. */
export async function fixer({ cfg, log, git, item, base, failureNote }) {
  const branch = `docs-drift/${item.id}`;
  await git.checkoutBranch(branch, base);
  const prompt = [
    "Fix exactly one documentation drift in this repository. Make the smallest change that makes docs and code agree.",
    "Prefer editing documentation or doc comments; change code only if the docs are clearly right and the code is a bug.",
    "Do not touch unrelated files, do not run git commands, do not commit.",
    `Kind: ${item.kind}`, `File: ${item.file}`, `Title: ${item.title}`,
    `Problem: ${item.description}`, `Evidence: ${item.evidence}`,
    failureNote ? `The previous attempt failed the SonarQube quality gate: ${failureNote}. Fix those issues too.` : ""
  ].filter(Boolean).join("\n");
  log.info("fixer", `${item.id}: running tirion on branch ${branch}`);
  await tirionRun(cfg, log, git.dir, prompt);
  handoff(log, "fixer", "gatekeeper", `${item.id} branch ${branch}`);
  if (await git.hasChanges()) {
    await git.commitAll(`docs: ${item.title}`);
  } else if (!(await git.aheadOfBase(base))) {
    throw Object.assign(new Error("tirion made no changes"), { retryable: false });
  }
  await git.push(branch);
  return branch;
}

/** Agent 3: Gatekeeper. Opens the PR, waits for SonarQube, merges only on a passing gate. */
export async function gatekeeper({ log, gh, sonar, git, item, branch, base, pass = 1 }) {
  let pr = await gh.findPr(branch);
  if (!pr) {
    pr = await gh.openPr(branch, base, `docs: ${item.title}`, `Automated docs drift fix (${item.kind}).\n\n${item.description}\n\nEvidence: ${item.evidence}`);
    log.info("gatekeeper", `${item.id}: opened PR #${pr.number}`);
  } else {
    log.info("gatekeeper", `${item.id}: reusing PR #${pr.number}`);
  }
  if (pr.merged_at) return { pr: pr.number, merged: true };
  // Automatic analysis skips docs-only PRs, so run the scanner on the PR branch ourselves (own log step).
  await git.checkoutBranch(branch, base);
  log.info("sonar-scan", `${item.id}: scanning PR #${pr.number} (${branch} -> ${base})`);
  const scan = await sonar.scan({ dir: git.dir, prNumber: pr.number, branch, base });
  log.info("sonar-scan", `${item.id}: scanner finished${scan.ceTaskId ? `, analysis task ${scan.ceTaskId}` : ""}`);
  if (scan.ceTaskId) await sonar.waitForTask(scan.ceTaskId);
  const gate = await sonar.qualityGate(pr.number);
  log.info("gatekeeper", `${item.id}: PR #${pr.number} quality gate ${gate.status}`);
  if (gate.status === "OK") {
    await gh.merge(pr.number, `docs: ${item.title}`);
    log.info("gatekeeper", `${item.id}: merged PR #${pr.number}`);
    handoff(log, "gatekeeper", "reporter", `${item.id} merged as PR #${pr.number}`);
    return { pr: pr.number, merged: true };
  }
  handoff(log, "gatekeeper", pass >= 2 ? "reporter" : "fixer", `${item.id} gate ${gate.status}`);
  return { pr: pr.number, merged: false, failed: gate.failed.join("; ") || gate.status };
}
