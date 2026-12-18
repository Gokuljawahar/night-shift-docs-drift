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

_TODO: filled in during the build._

## AI tools used

- Tirion (main coding agent)
- Claude Code (repo setup and planning)

## License

MIT
