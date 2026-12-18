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

Requires Node.js 22.18+, `git`, and the `tirion` CLI on your PATH.

```sh
npm install
cp .env.example .env   # then fill in the values
npm start
```

`.env` values (see `.env.example`; never commit `.env`):

| Variable | Purpose |
|---|---|
| `GITHUB_TOKEN` | Token with repo access to `TARGET_REPO` (push, PRs, merge) |
| `SONAR_TOKEN`, `SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY` | SonarQube Cloud analysis of `TARGET_REPO` (PR analysis must be enabled) |
| `TARGET_REPO` | `owner/name` of the yargs fork to fix |
| `MODEL_API_KEY`, `MODEL` | API key and `vendor:model` used by Scout |
| Optional | `SONAR_HOST_URL`, `BASE_BRANCH`, `MAX_ITEMS`, `MAX_ITEM_ATTEMPTS`, `SONAR_TIMEOUT_MINUTES`, `SONAR_POLL_SECONDS`, `TIRION_EXTRA_ARGS`, `TIRION_TIMEOUT_MINUTES`, `WORK_DIR` |

How a run works: Scout scans the clone in `workspace/` and records work items; for each item Fixer runs `tirion --prompt` on branch `docs-drift/<id>`; Gatekeeper opens a PR, waits for SonarQube, and merges only if the quality gate passes (one retry, then the item is flagged). Reporter writes `runs/report-YYYY-MM-DD.md`.

Crash safety: state is saved atomically to `state/state.json` and each fix/gate step is journaled with Omega's durable-task journal (`state/journal.jsonl`). Re-run `npm start` after a kill and finished steps are replayed, not redone; the report lists resume events. Every step is logged with a timestamp to `runs/run-YYYY-MM-DD.log`. GitHub, SonarQube, git, Tirion and model calls retry with exponential backoff and honour `Retry-After` on 429s. An item that keeps failing is flagged in the report and the run moves on.

Tests: `npm test`.

## AI tools used

- Tirion (main coding agent)
- Claude Code (repo setup and planning)

## License

MIT
