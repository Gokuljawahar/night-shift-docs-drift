import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { askModel, tirionRun } from "./clients.js";

const read = (p) => readFileSync(p, "utf8");

function walk(dir, exts, out = [], skip = /node_modules|\.git|build|coverage|test/) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (skip.test(name)) continue;
    const st = statSync(p);
    if (st.isDirectory()) walk(p, exts, out, skip);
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

const SCOUT_PROMPT = `You are Scout, a documentation drift detector for the yargs CLI library.
You get a digest of the source code (exports, JSDoc comments, option definitions) and ONE documentation file.
Report only concrete, verifiable mismatches: a documented function/option/behaviour that does not exist, has a different name,
signature, default or type in code; an exported function or option missing from the docs; or a doc comment that contradicts the code.
Do not report style issues or guesses. Reply with ONLY a JSON array (no prose, no fences). Each element:
{"kind":"function|option|cli-behaviour|doc-comment","file":"path of the file to edit","title":"short title","description":"what the docs say vs what code does","evidence":"quote with file:line from the digest"}
Return [] when nothing is wrong. At most 8 items.`;

export function parseItems(text) {
  const m = String(text).match(/\[[\s\S]*\]/);
  if (!m) return [];
  let arr;
  try { arr = JSON.parse(m[0]); } catch { return []; }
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
    const answer = await askModel(cfg, log, "Scout", SCOUT_PROMPT, `SOURCE DIGEST:\n${digest}\n\nDOC FILE ${rel}:\n${doc}`);
    const items = parseItems(answer);
    let added = 0;
    for (const it of items) if (addItem(it)) added++;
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
  if (await git.hasChanges()) {
    await git.commitAll(`docs: ${item.title}`);
  } else if (!(await git.aheadOfBase(base))) {
    throw Object.assign(new Error("tirion made no changes"), { retryable: false });
  }
  await git.push(branch);
  return branch;
}

/** Agent 3: Gatekeeper. Opens the PR, waits for SonarQube, merges only on a passing gate. */
export async function gatekeeper({ log, gh, sonar, item, branch, base }) {
  let pr = await gh.findPr(branch);
  if (!pr) {
    pr = await gh.openPr(branch, base, `docs: ${item.title}`, `Automated docs drift fix (${item.kind}).\n\n${item.description}\n\nEvidence: ${item.evidence}`);
    log.info("gatekeeper", `${item.id}: opened PR #${pr.number}`);
  } else {
    log.info("gatekeeper", `${item.id}: reusing PR #${pr.number}`);
  }
  if (pr.merged_at) return { pr: pr.number, merged: true };
  const gate = await sonar.qualityGate(pr.number);
  log.info("gatekeeper", `${item.id}: PR #${pr.number} quality gate ${gate.status}`);
  if (gate.status === "OK") {
    await gh.merge(pr.number, `docs: ${item.title}`);
    log.info("gatekeeper", `${item.id}: merged PR #${pr.number}`);
    return { pr: pr.number, merged: true };
  }
  return { pr: pr.number, merged: false, failed: gate.failed.join("; ") || gate.status };
}
