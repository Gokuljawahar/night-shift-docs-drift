/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === "") return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export function isRetryable(err) {
  const s = err?.status;
  if (s === 429 || s === 408 || (s >= 500 && s <= 599)) return true;
  if (s) return false;
  if (err?.retryable === false) return false;
  return true; // network / provider transport errors carry no status
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run fn with exponential backoff and jitter. A 429 (or any error with retryAfterMs)
 * waits at least the server's Retry-After.
 */
export async function withRetry(fn, opts = {}) {
  const { label = "call", retries = 5, baseMs = 1000, maxMs = 60_000, log, sleep = sleepReal, random = Math.random } = opts;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      const backoff = Math.min(maxMs, baseMs * 2 ** attempt) * (0.75 + random() * 0.5);
      const wait = Math.max(backoff, err.retryAfterMs ?? 0);
      log?.warn("retry", `${label} failed (${err.status ?? err.code ?? err.message}); attempt ${attempt + 1}/${retries}, waiting ${Math.round(wait)}ms`);
      await sleep(wait);
    }
  }
}

/** fetch wrapper that throws errors carrying status and retryAfterMs. */
export async function httpJson(url, init = {}, { allow = [] } = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok && !allow.includes(res.status)) {
    const err = new Error(`HTTP ${res.status} ${init.method || "GET"} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
    throw err;
  }
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}
