# Compatibility matrix

Next release: **0.7.3**, prepared from `beta`. Stable promotion awaits full testing and
explicit organization-admin approval of the exact candidate.
The component matrix below describes this candidate.

## What the GitHub checks prove

Continuous integration (CI) runs automatically on code changes. GitHub creates a disposable Linux
runner, installs the committed dependencies, checks syntax and sign-offs, scans for credentials
and dependency advisories, and runs automated tests and coverage checks on the supported Node
versions. A failed check includes the failing command and log; a green check applies to that
revision and those fixtures.

The nightly compatibility workflow reads its pinned Claude and Codex targets from
`containers/versions.json`, the same manifest used to build the runtime image. It probes the real
CLI interfaces and runs simulated transport tests without provider credentials. Separate latest
version probes report upstream drift.

Live acceptance uses a deployed gateway, actual chat interactions, authenticated model turns and
operating-system fixtures. Its test registry records setup, prompts, expected evidence, results
and retests. A green CI run is not a substitute for those live cases; their reproducible public
definitions are in `TEST-PLAN.md` and `docs/RELEASE-ACCEPTANCE.md`.

## Supported versions

| Component | Supported | Release gate |
| --- | --- | --- |
| Operating system | Linux (systemd) with rootless Podman; Ubuntu 24.04 tested | CI on Ubuntu |
| Node.js | 24.22.3 minimum (a High-rated security release; the daemon refuses to start below it and the updater refuses a new version whose floor the host Node does not meet); current Node 24 LTS recommended for host and container. The exact minimum and latest 24.x run in CI. The optional SQLite FTS5 index still degrades to a plain scan if absent | Full matrix CI |
| Claude Code | Pinned nightly target `2.1.318` (official installer) | Real CLI surface + stub transport |
| Codex CLI | Pinned nightly target `0.170.0`. The container login relay relies on three behaviors verified on 0.156.1 (2026-09-26 spike, `TEST-PLAN.md` P4): a turn runs on an `auth.json` with an access token and an empty refresh token; a valid access token is not refreshed because of `last_refresh` age; `login status` and a turn accept a JWT whose signature segment is a placeholder. `codex exec` needs a closed stdin. Re-run the spike on a Codex bump | Real CLI surface + stub transport; the relay spike before promotion |
| TypeScript (type check only; Node strips the types at run time) | Held at `5.9.3` for 0.7.3. TypeScript 7 is a major rewrite of the compiler, and `tsconfig.json` relies on `erasableSyntaxOnly`, which keeps every source file runnable by Node's type stripping; revisit after 0.7.3 | `npm run check:types` in CI |
| SQLite | Built-in `node:sqlite` | Migrations + backup/restore quick-check |
| VS Code (editor attach) | Any client. Servers for `1.139.0` and `1.138.0` are shared in the channel image (image spec 1.5.0); another version downloads its own into the channel volume as before | Live image test (`npm run test:live-container`) + a real Remote-SSH / attach connection before promotion |
| Slack | Socket Mode Slack app manifest in repository | Real workspace canary before promotion |

Compatibility is versioned with each Git tag. A CLI version outside the tested target is
best-effort until the nightly canary and full release checklist pass.
