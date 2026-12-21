# Night Shift: Docs Drift Fixer

An overnight team of AI agents that keeps a repository's documentation in sync with its code.
Built for the WeMakeDevs **Night Shift** hackathon. Built with **Tirion**, runs on **Omega**, and every change is gated by **SonarQube Cloud**.

## What the agents do

| Agent | Role |
|---|---|
| Scout | Compares code with README, docs and doc comments, and records each place where they disagree |
| Fixer | Gives each drift item to Tirion (headless) to fix on a branch |
| Gatekeeper | Waits for SonarQube analysis and merges only when the quality gate passes |
| Reporter | Writes the morning report: what was fixed, what failed, what needs a human |

Progress is saved to disk after every step, so a killed process resumes from its last saved step without redoing work. Every step is logged with a timestamp under `runs/`.

## Setup

Requires Node.js 22.18+, `git`, and the `tirion` CLI (set its absolute path in `TIRION_PATH`).

```sh
npm install
cp .env.example .env   # then fill in the values
npm start                  # one cycle
npm start -- --hours 7     # keep cycling until the deadline
```

With `--hours N` the run loops: after each pass over the docs it rescans from the latest base branch (finished items are kept and never redone), sleeps `CYCLE_PAUSE_MINUTES`, and writes the morning report after every cycle and at the end. `MAX_ITEMS` caps new items per cycle.

`.env` values (see `.env.example`; never commit `.env`):

| Variable | Purpose |
|---|---|
| `GITHUB_TOKEN` | Token with repo access to `TARGET_REPO` (push, PRs, merge) |
| `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY` | SonarQube Cloud credentials and project |
| `TARGET_SONAR_PROJECT_KEY` | SonarQube Cloud project of `TARGET_REPO`; Gatekeeper scans the PR branch with `npx @sonar/scan` (automatic analysis skips docs-only PRs; needs npx and network) and reads that PR's quality gate. `SONAR_TOKEN` reaches the scanner through its environment only |
| `TIRION_PATH` | Absolute path to the tirion executable |
| `TARGET_REPO` | `owner/name` of the yargs fork to fix |
| `MODEL_API_KEY`, `MODEL` | API key and `vendor:model` used by Scout |
| Optional | `SONAR_HOST_URL`, `BASE_BRANCH`, `CYCLE_PAUSE_MINUTES`, `MAX_ITEMS` (per cycle), `MAX_ITEM_ATTEMPTS`, `SONAR_TIMEOUT_MINUTES`, `SONAR_POLL_SECONDS`, `TIRION_EXTRA_ARGS`, `TIRION_TIMEOUT_MINUTES`, `WORK_DIR` |

How a run works: Scout scans the clone in `workspace/` and records work items; for each item Fixer runs `tirion --prompt --mode build --prompt-permission-mode allow-and-record` (git tools denied, only Fixer commits) on branch `docs-drift/<id>`; Gatekeeper opens a PR, runs the SonarQube scanner on it (logged as its own `sonar-scan` step), waits for the analysis, and merges only if the quality gate passes (one retry, then the item is flagged). Reporter writes `runs/report-YYYY-MM-DD.md`. The four agents are Omega agents with declared handoffs (Scout -> Fixer -> Gatekeeper -> Reporter); each handoff is logged.

Crash safety: state is saved atomically to `state/state.json` and each fix/gate step is journaled with Omega's durable-task journal (`state/journal.jsonl`). Re-run `npm start` after a kill and finished steps are replayed, not redone; stale journal claims of the dead process are taken over so the interrupted step resumes, and a claim conflict never counts as a failed attempt or re-runs Tirion; the report lists resume events. Every step is logged with a timestamp to `runs/run-YYYY-MM-DD.log`. GitHub, SonarQube, git, Tirion and model calls retry with exponential backoff and honour `Retry-After` on 429s. An item that keeps failing is flagged in the report and the run moves on.

Tests: `npm test`.

**Demo video (2:21):** https://youtu.be/D-BVjOHBMbk

## Proof: the overnight run

The official run went from **2026-12-20 18:40 UTC to 2026-12-21 01:24 UTC (6 h 44 min)**, unattended, with `npm start -- --hours 7` from a clean state against the fork [Gokuljawahar/yargs](https://github.com/Gokuljawahar/yargs).

| | |
|---|---|
| Run log (unedited) | [`runs/run-2026-12-20.log`](runs/run-2026-12-20.log): the official run starts at the line `2026-12-20T18:40:04.766Z [INFO] cycle: cycle 1 starting, deadline 2026-12-21T01:40:04.763Z` (lines before it are the 20 Dec test runs) |
| Morning report | [`runs/report-2026-12-21.md`](runs/report-2026-12-21.md) |
| Cycles | 10 (30-minute pause between cycles; the run stopped on its own when another cycle would pass the deadline) |
| Drift items found | 100 |
| PRs merged | 65 on GitHub ([#16 to #80](https://github.com/Gokuljawahar/yargs/pulls?q=is%3Apr+is%3Amerged)), each merged only after its SonarQube quality gate passed |
| Already fixed on recheck | 16 (skipped, not redone) |
| Failed | 18 (listed in the report with their reasons) |
| Crashes | 0 |

**Pull-the-plug test.** The process was killed mid-run during testing (including during a quality-gate wait) and restarted: finished steps were replayed from the journal, not redone. These runs are in the same log, before the official run.

**Code quality.** This repo's SonarQube Cloud quality gate (Sonar way) passes on `main`: [Gokuljawahar_night-shift-docs-drift](https://sonarcloud.io/summary/overall?id=Gokuljawahar_night-shift-docs-drift&branch=main).

## AI tools used

- Tirion (main coding agent)
- Claude Code (repo setup and planning)

## License

MIT
