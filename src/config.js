import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import dotenv from "dotenv";

const REQUIRED = ["GITHUB_TOKEN", "SONAR_TOKEN", "SONAR_ORGANIZATION", "SONAR_PROJECT_KEY", "TARGET_SONAR_PROJECT_KEY", "TARGET_REPO", "MODEL_API_KEY", "TIRION_PATH"];

/** Default headless Tirion flags; TIRION_EXTRA_ARGS replaces the mode/permission pair, never the git deny rules. */
export const TIRION_DEFAULT_ARGS = ["--mode", "build", "--prompt-permission-mode", "allow-and-record"];
/** Git is denied to Tirion so only Fixer commits and pushes. */
export const TIRION_DENY_GIT_ARGS = ["--deny-tool", "git*", "--deny-tool", "Bash(git*)"];

/** Read `--hours N` (fractions allowed) from argv; 0 = a single cycle. */
export function parseHours(argv) {
  const i = argv.indexOf("--hours");
  const n = i >= 0 ? Number(argv[i + 1]) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Strip trailing slashes without a backtracking regex. */
export function trimTrailingSlashes(s) {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}
const SECRET_KEYS = ["GITHUB_TOKEN", "SONAR_TOKEN", "MODEL_API_KEY"];

const intOf = (v, d) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export function loadConfig(env = process.env, root = process.cwd()) {
  if (env === process.env) {
    const file = resolve(root, ".env");
    if (existsSync(file)) dotenv.config({ path: file, quiet: true });
  }
  const missing = REQUIRED.filter((k) => !env[k] || env[k].trim() === "");
  if (missing.length) {
    throw new Error(`Missing required .env values: ${missing.join(", ")} (see .env.example)`);
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.TARGET_REPO)) {
    throw new Error("TARGET_REPO must look like owner/name");
  }
  if (!isAbsolute(env.TIRION_PATH)) {
    throw new Error("TIRION_PATH must be an absolute path to the tirion executable");
  }
  const extra = (env.TIRION_EXTRA_ARGS || "").split(/\s+/).filter(Boolean);
  return {
    root,
    githubToken: env.GITHUB_TOKEN,
    sonarToken: env.SONAR_TOKEN,
    sonarOrg: env.SONAR_ORGANIZATION,
    sonarProject: env.SONAR_PROJECT_KEY,
    targetSonarProject: env.TARGET_SONAR_PROJECT_KEY,
    tirionPath: env.TIRION_PATH,
    sonarHost: trimTrailingSlashes(env.SONAR_HOST_URL || "https://sonarcloud.io"),
    hours: 0,
    cyclePauseMs: intOf(env.CYCLE_PAUSE_MINUTES, 10) * 60_000,
    targetRepo: env.TARGET_REPO,
    modelApiKey: env.MODEL_API_KEY,
    model: env.MODEL || "openai:gpt-4o-mini",
    baseBranch: env.BASE_BRANCH || "",
    maxItemsPerCycle: intOf(env.MAX_ITEMS, 10),
    maxItemAttempts: intOf(env.MAX_ITEM_ATTEMPTS, 3),
    sonarTimeoutMs: intOf(env.SONAR_TIMEOUT_MINUTES, 15) * 60_000,
    sonarPollMs: intOf(env.SONAR_POLL_SECONDS, 20) * 1000,
    tirionArgs: [...(extra.length ? extra : TIRION_DEFAULT_ARGS), ...TIRION_DENY_GIT_ARGS],
    tirionTimeoutMs: intOf(env.TIRION_TIMEOUT_MINUTES, 30) * 60_000,
    workDir: resolve(root, env.WORK_DIR || "workspace"),
    stateDir: resolve(root, "state"),
    runsDir: resolve(root, "runs"),
    secrets: SECRET_KEYS.map((k) => env[k]).filter((v) => v && v.length >= 6)
  };
}

export function redact(text, secrets) {
  let out = String(text);
  for (const s of secrets) out = out.split(s).join("***");
  return out
    .replace(/(Authorization:\s*(?:Basic|Bearer|token)\s+)[^\s"']+/gi, "$1***")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "***");
}
