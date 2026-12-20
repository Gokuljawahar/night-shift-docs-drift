import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agent, runAgent } from "@future-agi/omega-sdk";
import { httpJson, withRetry } from "./retry.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GitHub REST client; every call is wrapped in retry/backoff. */
export function githubClient(cfg, log) {
  const headers = {
    Authorization: `Bearer ${cfg.githubToken}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "night-shift-docs-drift"
  };
  const call = (method, path, body, opts) =>
    withRetry(
      () => httpJson(`https://api.github.com${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }, opts),
      { label: `github ${method} ${path.split("?")[0]}`, log }
    ).then((r) => r.body);
  const repo = `/repos/${cfg.targetRepo}`;
  return {
    defaultBranch: async () => (await call("GET", repo)).default_branch,
    findPr: async (branch) => {
      const owner = cfg.targetRepo.split("/")[0];
      const list = await call("GET", `${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`);
      return list[0] || null;
    },
    openPr: (branch, base, title, body) => call("POST", `${repo}/pulls`, { title, head: branch, base, body }),
    getPr: (n) => call("GET", `${repo}/pulls/${n}`),
    merge: (n, title) => call("PUT", `${repo}/pulls/${n}/merge`, { merge_method: "squash", commit_title: title }),
    comment: (n, body) => call("POST", `${repo}/issues/${n}/comments`, { body })
  };
}

/** SonarQube Cloud API client; every call is wrapped in retry/backoff. */
export function sonarClient(cfg, log) {
  const headers = { Authorization: `Bearer ${cfg.sonarToken}` };
  const get = (path, allow) =>
    withRetry(() => httpJson(`${cfg.sonarHost}${path}`, { headers }, { allow }), { label: `sonar GET ${path.split("?")[0]}`, log }).then((r) => r);
  return {
    /**
     * Run the scanner (`npx @sonar/scan`) on the PR branch checked out in `dir`. SONAR_TOKEN goes in the
     * child's environment only, never on the command line or in the log. Returns the Compute Engine task id.
     */
    async scan({ dir, prNumber, branch, base }) {
      const workingDir = join(cfg.workDir, "scannerwork"); // outside the clone so it is never committed
      const props = {
        "sonar.organization": cfg.sonarOrg,
        "sonar.projectKey": cfg.targetSonarProject,
        "sonar.host.url": cfg.sonarHost,
        "sonar.pullrequest.key": String(prNumber),
        "sonar.pullrequest.branch": branch,
        "sonar.pullrequest.base": base,
        "sonar.sources": ".",
        "sonar.exclusions": "node_modules/**,.git/**",
        "sonar.working.directory": workingDir
      };
      const args = ["@sonar/scan", ...Object.entries(props).map(([k, v]) => `-D${k}=${v}`)];
      // Prefer npm's bundled npx-cli.js (works on Windows without a shell); fall back to PATH.
      const npxCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
      const [cmd, cmdArgs] = existsSync(npxCli) ? [process.execPath, [npxCli, "--yes", ...args]] : ["npx", ["--yes", ...args]];
      mkdirSync(workingDir, { recursive: true });
      await withRetry(
        () => run(cmd, cmdArgs, { cwd: dir, env: { ...process.env, SONAR_TOKEN: cfg.sonarToken }, timeout: cfg.sonarTimeoutMs }).catch((e) => { throw Object.assign(e, { retryable: true }); }),
        { label: "sonar scanner", log, retries: 2, baseMs: 5000 }
      );
      const report = join(workingDir, "report-task.txt");
      if (!existsSync(report)) return {};
      const ceTaskId = /^ceTaskId=(.+)$/m.exec(readFileSync(report, "utf8"))?.[1]?.trim();
      return { ceTaskId };
    },

    /** Wait for the scanner's analysis task, so the gate we read belongs to this commit, not an earlier one. */
    async waitForTask(ceTaskId) {
      const deadline = Date.now() + cfg.sonarTimeoutMs;
      while (Date.now() < deadline) {
        const r = await get(`/api/ce/task?id=${encodeURIComponent(ceTaskId)}`);
        const status = r.body?.task?.status;
        if (status === "SUCCESS") return;
        if (status === "FAILED" || status === "CANCELED") {
          throw Object.assign(new Error(`SonarQube analysis task ${ceTaskId} ${status}`), { retryable: false });
        }
        log.info("sonar", `analysis task ${ceTaskId} is ${status ?? "unknown"}, polling again in ${cfg.sonarPollMs / 1000}s`);
        await sleep(cfg.sonarPollMs);
      }
      throw Object.assign(new Error(`SonarQube analysis task ${ceTaskId} did not finish in time`), { retryable: false });
    },

    /** Wait until analysis of the PR exists, then return {status, conditions}. */
    async qualityGate(prNumber) {
      const deadline = Date.now() + cfg.sonarTimeoutMs;
      const q = `projectKey=${encodeURIComponent(cfg.targetSonarProject)}&pullRequest=${prNumber}`;
      while (Date.now() < deadline) {
        const r = await get(`/api/qualitygates/project_status?${q}`, [404]);
        const ps = r.status === 200 ? r.body?.projectStatus : null;
        if (ps && ps.status && ps.status !== "NONE") {
          const failed = (ps.conditions || []).filter((c) => c.status === "ERROR");
          return { status: ps.status, failed: failed.map((c) => `${c.metricKey}: actual ${c.actualValue}, threshold ${c.errorThreshold}`) };
        }
        log.info("sonar", `PR #${prNumber}: analysis not ready yet, polling again in ${cfg.sonarPollMs / 1000}s`);
        await sleep(cfg.sonarPollMs);
      }
      const err = new Error(`SonarQube analysis for PR #${prNumber} not available after ${cfg.sonarTimeoutMs / 60000} min`);
      err.retryable = false;
      throw err;
    }
  };
}

const run = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${cmd} ${args[0]} failed: ${String(stderr || err.message).slice(0, 600)}`;
        err.retryable = false;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });

/** git helper for the clone of TARGET_REPO. Token is passed per-command, never stored in .git/config. */
export function gitClient(cfg, log) {
  const dir = join(cfg.workDir, "target");
  const auth = Buffer.from(`x-access-token:${cfg.githubToken}`).toString("base64");
  const authArgs = ["-c", `http.https://github.com/.extraheader=Authorization: Basic ${auth}`];
  const git = (args, remote = false) => run("git", [...(remote ? authArgs : []), ...args], { cwd: dir });
  // Network git operations are retried; local ones are not.
  const net = (args) => withRetry(() => git(args, true), { label: `git ${args[0]}`, log, retries: 3 });
  return {
    dir,
    async ensureClone(base) {
      if (!existsSync(join(dir, ".git"))) {
        mkdirSync(cfg.workDir, { recursive: true });
        await withRetry(
          () => run("git", [...authArgs, "clone", `https://github.com/${cfg.targetRepo}.git`, dir]),
          { label: "git clone", log, retries: 3 }
        );
      }
      await net(["fetch", "origin", "--prune"]);
      await git(["reset", "--hard"]);
      await git(["clean", "-fd"]);
      await git(["checkout", "-B", base, `origin/${base}`]);
    },
    async checkoutBranch(branch, base) {
      await git(["reset", "--hard"]);
      await git(["clean", "-fd"]);
      const remote = await git(["ls-remote", "--heads", "origin", branch]).catch(() => ({ stdout: "" }));
      await net(["fetch", "origin"]);
      const from = remote.stdout.trim() ? `origin/${branch}` : `origin/${base}`;
      await git(["checkout", "-B", branch, from]);
    },
    async hasChanges() {
      return (await git(["status", "--porcelain"])).stdout.trim().length > 0;
    },
    async commitAll(message) {
      await git(["add", "-A"]);
      await git(["-c", "user.name=night-shift", "-c", "user.email=night-shift@users.noreply.github.com", "commit", "-m", message]);
    },
    async aheadOfBase(base) {
      return Number((await git(["rev-list", "--count", `origin/${base}..HEAD`])).stdout.trim()) > 0;
    },
    push: (branch) => net(["push", "-u", "origin", branch])
  };
}

/** Run the Tirion CLI headlessly in cwd. Retry covers transient failures only (timeouts, 5xx-like exits are retried by caller policy). */
export function tirionRun(cfg, log, cwd, prompt) {
  return withRetry(
    () =>
      new Promise((resolve, reject) => {
        execFile(cfg.tirionPath, ["--prompt", prompt, ...cfg.tirionArgs], { cwd, timeout: cfg.tirionTimeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          if (err) {
            const e = new Error(`tirion failed: ${String(stderr || err.message).slice(0, 500)}`);
            if (/429|rate.?limit/i.test(String(stderr))) e.status = 429;
            else e.retryable = Boolean(err.killed); // retry only timeouts
            return reject(e);
          }
          resolve(stdout);
        });
      }),
    { label: "tirion --prompt", log, retries: 2, baseMs: 5000 }
  );
}

/** One model call through an Omega agent, with retry/backoff. */
export function omegaAgent(cfg, id, instructions, handoffs = []) {
  const [vendor] = cfg.model.split(":");
  const envName = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", google: "GOOGLE_API_KEY", gemini: "GEMINI_API_KEY" }[vendor];
  if (envName && !process.env[envName]) process.env[envName] = cfg.modelApiKey;
  return agent({ id, name: id[0].toUpperCase() + id.slice(1), instructions, model: cfg.model, handoffs });
}

export function askModel(cfg, log, name, instructions, input) {
  const spec = omegaAgent(cfg, name.toLowerCase(), instructions);
  return withRetry(async () => {
    const out = await runAgent(spec, input);
    const text = typeof out.content === "string" ? out.content : JSON.stringify(out.content);
    return text;
  }, { label: `model ${name}`, log });
}
