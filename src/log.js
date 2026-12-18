import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "./config.js";

export const today = (d = new Date()) => d.toISOString().slice(0, 10);

/** Timestamped, secret-redacted log of every step, appended to runs/run-YYYY-MM-DD.log. */
export function createLogger(runsDir, secrets = []) {
  mkdirSync(runsDir, { recursive: true });
  const file = join(runsDir, `run-${today()}.log`);
  const write = (level, step, msg) => {
    const line = redact(`${new Date().toISOString()} [${level}] ${step}: ${msg}`, secrets);
    appendFileSync(file, line + "\n");
    console.log(line);
  };
  return {
    file,
    info: (step, msg) => write("INFO", step, msg),
    warn: (step, msg) => write("WARN", step, msg),
    error: (step, msg) => write("ERROR", step, msg)
  };
}
