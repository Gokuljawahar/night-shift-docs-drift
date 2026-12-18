import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseItems } from "../src/agents.js";
import { loadConfig, redact } from "../src/config.js";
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
  const env = { GITHUB_TOKEN: "ghp_secretsecretsecretsecret1", SONAR_TOKEN: "sonarsecret", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p", TARGET_REPO: "a/b", MODEL_API_KEY: "modelkey123" };
  const cfg = loadConfig(env);
  assert.equal(redact("tok sonarsecret and modelkey123", cfg.secrets), "tok *** and ***");
});
