import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseItems, splitSections, walk } from "../src/agents.js";
import { loadConfig, redact, trimTrailingSlashes } from "../src/config.js";
import { parseRetryAfter, withRetry } from "../src/retry.js";
import { State } from "../src/state.js";

test("withRetry backs off exponentially and honours Retry-After", async () => {
  const waits = [];
  let calls = 0;
  const out = await withRetry(
    async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("rate"), { status: 429, retryAfterMs: 7000 });
      if (calls === 2) throw Object.assign(new Error("boom"), { status: 503 });
      return "ok";
    },
    { sleep: async (ms) => waits.push(ms), random: () => 0.5, baseMs: 100 }
  );
  assert.equal(out, "ok");
  assert.equal(waits[0], 7000);
  assert.equal(waits[1], 200);
});

test("withRetry does not retry a 404", async () => {
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw Object.assign(new Error("x"), { status: 404 }); }, { sleep: async () => {} }));
  assert.equal(calls, 1);
});

test("parseRetryAfter reads seconds and dates", () => {
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4000), 6000);
  assert.equal(parseRetryAfter(undefined), undefined);
});

test("state persists and detects an unfinished run", () => {
  const dir = mkdtempSync(join(tmpdir(), "ns-"));
  const a = new State(dir);
  a.begin();
  a.addItem({ id: "x1", title: "t" });
  const b = new State(dir);
  b.begin();
  assert.equal(b.data.events.at(-1).kind, "resume");
  assert.ok(b.data.items.x1);
});

test("parseItems extracts stable ids and ignores junk", () => {
  const txt = 'here: [{"kind":"option","file":"docs/api.md","title":"A","description":"d","evidence":"e"},{"bad":1}]';
  const items = parseItems(txt);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, parseItems(txt)[0].id);
  assert.deepEqual(parseItems("nothing"), []);
});

test("config requires values and redacts secrets", () => {
  assert.throws(() => loadConfig({}), /Missing required/);
  const env = { GITHUB_TOKEN: "ghp_secretsecretsecretsecret1", SONAR_TOKEN: "sonarsecret", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p", TARGET_SONAR_PROJECT_KEY: "tp", TIRION_PATH: process.platform === "win32" ? "C:\\tirion\\tirion.exe" : "/usr/bin/tirion", TARGET_REPO: "a/b", MODEL_API_KEY: "modelkey123" };
  const cfg = loadConfig(env);
  assert.equal(redact("tok sonarsecret and modelkey123", cfg.secrets), "tok *** and ***");
});

test("trimTrailingSlashes strips only trailing slashes", () => {
  assert.equal(trimTrailingSlashes("https://x.io///"), "https://x.io");
  assert.equal(trimTrailingSlashes("https://x.io"), "https://x.io");
  assert.equal(trimTrailingSlashes("///"), "");
});

test("splitSections splits at headings, keeps fenced # lines, and caps size", () => {
  const md = "# A\ntext\n```\n# not a heading\n```\n## B\nmore\n";
  const parts = splitSections(md);
  assert.equal(parts.length, 2);
  assert.ok(parts[0].includes("# not a heading"));
  const big = "# H\n" + "line\n".repeat(5000);
  const capped = splitSections(big, 1000);
  assert.ok(capped.length > 1);
  assert.ok(capped.every((p) => p.length <= 1010));
  assert.equal(capped.join("").replace(/\s/g, ""), big.replace(/\s/g, ""));
});

test("walk skips only exact directory names", () => {
  const dir = mkdtempSync(join(tmpdir(), "ns-walk-"));
  for (const d of ["lib", "test", "node_modules", "latest", "contest"]) {
    mkdirSync(join(dir, d));
    writeFileSync(join(dir, d, "f.js"), "x");
  }
  const found = walk(dir, [".js"]).map((p) => p.slice(dir.length + 1).split(/[\\/]/)[0]).sort();
  assert.deepEqual(found, ["contest", "latest", "lib"]);
});

test("config defaults: Tirion args deny git, per-target Sonar key, TIRION_PATH absolute", () => {
  const env = { GITHUB_TOKEN: "g", SONAR_TOKEN: "s", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p", TARGET_SONAR_PROJECT_KEY: "tp", TARGET_REPO: "a/b", MODEL_API_KEY: "m", TIRION_PATH: process.platform === "win32" ? "C:\\t\\tirion.exe" : "/t/tirion" };
  const cfg = loadConfig(env);
  assert.deepEqual(cfg.tirionArgs.slice(0, 4), ["--mode", "build", "--prompt-permission-mode", "allow-and-record"]);
  assert.ok(cfg.tirionArgs.includes("--deny-tool"));
  assert.equal(cfg.targetSonarProject, "tp");
  assert.throws(() => loadConfig({ ...env, TIRION_PATH: "tirion" }), /absolute/);
});

test("a process killed mid-run replays the finished step instead of redoing it", async () => {
  const work = mkdtempSync(join(tmpdir(), "ns-kill-"));
  const worker = new URL("./fixtures/step-worker.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const launch = (mode) => {
    const child = spawn(process.execPath, [worker], { env: { ...process.env, WORK: work, MODE: mode }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    const exited = new Promise((r) => child.on("exit", r));
    return { child, exited, output: () => out };
  };
  const first = launch("hang");
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("step a never finished")), 30_000);
    first.child.stdout.on("data", () => { if (first.output().includes("STEP_DONE a")) { clearTimeout(t); resolve(); } });
  });
  first.child.kill("SIGKILL");
  await first.exited;
  const second = launch("finish");
  await second.exited;
  assert.match(second.output(), /replayed from journal/);
  assert.match(second.output(), /ALL_DONE/);
  assert.equal(readFileSync(join(work, "marker.txt"), "utf8"), "a\nb\n");
});

async function killDuringGate(extraEnv) {
  const work = mkdtempSync(join(tmpdir(), "ns-gate-"));
  const worker = new URL("./fixtures/gate-worker.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const launch = (env) => {
    const child = spawn(process.execPath, [worker], { env: { ...process.env, WORK: work, ...env }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    return { child, exited: new Promise((r) => child.on("exit", r)), output: () => out };
  };
  const first = launch({ MODE: "hang" });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("gate step never started")), 30_000);
    first.child.stdout.on("data", () => { if (first.output().includes("GATE_STARTED")) { clearTimeout(t); resolve(); } });
  });
  first.child.kill("SIGKILL");
  await first.exited;
  const second = launch({ MODE: "finish", ...extraEnv });
  await second.exited;
  return { work, out: second.output() };
}

test("kill during the gate step: restart takes over the claim and never re-runs the fixer", async () => {
  const { work, out } = await killDuringGate({ TAKEOVER: "1" });
  assert.match(out, /item-fix: replayed from journal/);
  assert.match(out, /ALL_DONE/);
  assert.equal(readFileSync(join(work, "tirion-runs.txt"), "utf8"), "tirion\n");
  assert.equal(readFileSync(join(work, "gate-runs.txt"), "utf8"), "gate\n");
});

test("a claim conflict is flagged as such and does not run the fixer again", async () => {
  const { work, out } = await killDuringGate({ TAKEOVER: "0" });
  assert.match(out, /claimConflict=true/);
  assert.equal(readFileSync(join(work, "tirion-runs.txt"), "utf8"), "tirion\n");
});
