import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Crash-safe state: atomic write (tmp + rename) after every mutation. */
export class State {
  constructor(dir, log) {
    this.dir = dir;
    this.log = log;
    this.file = join(dir, "state.json");
    mkdirSync(dir, { recursive: true });
    this.data = existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, "utf8"))
      : { startedAt: new Date().toISOString(), running: false, scoutDone: false, items: {}, events: [] };
  }

  save() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.file);
  }

  event(kind, detail) {
    this.data.events.push({ at: new Date().toISOString(), kind, detail });
    this.save();
  }

  /** Detect a previous run that never marked itself finished (killed / crashed). */
  begin() {
    if (this.data.running) {
      this.event("resume", `previous run did not finish cleanly (started ${this.data.lastStart}); resuming from saved step`);
      this.log?.warn("resume", "recovered from an unfinished previous run");
    }
    this.data.running = true;
    this.data.lastStart = new Date().toISOString();
    this.save();
  }

  end() {
    this.data.running = false;
    this.save();
  }

  addItem(item) {
    if (this.data.items[item.id]) return false;
    this.data.items[item.id] = { ...item, status: "pending", attempts: 0, history: [] };
    this.save();
    return true;
  }

  update(id, patch, note) {
    const it = this.data.items[id];
    Object.assign(it, patch);
    if (note) it.history.push({ at: new Date().toISOString(), note });
    this.save();
  }

  items() {
    return Object.values(this.data.items);
  }
}
