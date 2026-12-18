import { existsSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";

const REQUIRED = ["GITHUB_TOKEN", "SONAR_TOKEN", "SONAR_ORGANIZATION", "SONAR_PROJECT_KEY", "TARGET_REPO", "MODEL_API_KEY"];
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
  return {
    root,
    githubToken: env.GITHUB_TOKEN,
    sonarToken: env.SONAR_TOKEN,
    sonarOrg: env.SONAR_ORGANIZATION,
    sonarProject: env.SONAR_PROJECT_KEY,
    sonarHost: (env.SONAR_HOST_URL || "https://sonarcloud.io").replace(/\/+$/, ""),
    targetRepo: env.TARGET_REPO,
    modelApiKey: env.MODEL_API_KEY,
    model: env.MODEL || "openai:gpt-4o-mini",
    baseBranch: env.BASE_BRANCH || "",
    maxItems: intOf(env.MAX_ITEMS, 10),
    maxItemAttempts: intOf(env.MAX_ITEM_ATTEMPTS, 3),
    sonarTimeoutMs: intOf(env.SONAR_TIMEOUT_MINUTES, 15) * 60_000,
    sonarPollMs: intOf(env.SONAR_POLL_SECONDS, 20) * 1000,
    tirionArgs: (env.TIRION_EXTRA_ARGS || "").split(/\s+/).filter(Boolean),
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
