# ChannelGate — AGENTS.md

The one instruction file for Claude Code, Codex and contributors; edit it here only. `CLAUDE.md`
is not tracked: a local Claude Code session links it (`ln -s AGENTS.md CLAUDE.md`), and in a
ChannelGate channel whose work folder is this repository the gateway assembles it (this guide,
then `AGENTS.local.md`, then the channel's own rules) and links `AGENTS.override.md` to it for
Codex. A deployment may keep private rules in a gitignored `AGENTS.local.md`: **when that file
exists, read it before starting any task — it is binding alongside this one.**

**Size budget: this file stays under 26,000 bytes** (`test/agent-context-qa-policy.test.js` fails
above it). Codex loads at most 32 KiB of project instructions and drops the rest, and the
assembled file adds the private and channel rules after this guide. What every session needs is
here: the rules and the workflow. Module detail, mechanics and recorded exceptions are in
`docs/CODE-MAP.md`, read on demand; put new detail there.

## What this is

A **self-hosted Linux daemon** (Node ESM, Express, `node:sqlite`) that runs coding agents inside
team chat: Slack, and Microsoft Teams and Google Chat in Beta. Every conversation gets its own
work folder (`~/ChannelGate/<platform>/<slug>/`), its own rootless Podman containers, its own
persistent memory and one engine session per thread. Each message runs a headless engine turn in
that container: Claude Code (`claude -p`), OpenAI Codex (`codex exec`) or, in Beta and only on an
admin-added license, Antigravity (`agy -p`). An admin web UI in the same process manages users,
channels, engines, connections, skills, secrets, schedules, usage and the license.

A turn flows one way: chat system → gate (mention, `isAuthorized()`) → `runMessage()` in
`src/gateway/run.ts` (the ordered pre-attempt stages, product license admission among them) → the
channel's container → the engine → typed events → the reply, degraded to what the chat system
renders → usage ledger → memory review.

Project records: `FEATURES.md` (shipped behavior), `TEST-PLAN.md` (the cumulative regression and
the live acceptance gates), `CHANGELOG.md` (user-visible changes); `TEST-PLAN-ARCHIVE.md` holds
unexecuted items that predate 0.7.1 (the rule is in its header). References: `README.md`,
`INSTALL.md`, `CONTRIBUTING.md`, `docs/OPERATIONS.md`, `docs/PLATFORMS.md`, `docs/SKILLS.md`,
`docs/ENGINE-CAPABILITIES.md`, `docs/COMPATIBILITY.md`.

## Where things live

`docs/CODE-MAP.md` has one entry per module family with its contract, the annotated turn and the
table list. **Read the entries for the folders you are about to change before the first edit**,
and update them in the same change.

| Area | Where |
|---|---|
| A turn: its ordered checks, its attempts | `src/gateway/run.ts`, `src/gateway/run-stages/` (`PRE_ATTEMPT_STAGES` in `order.ts`), `src/gateway/run-attempts/` |
| Typed commands | `src/gateway/commands.ts` |
| Settings, whoever asks | `src/gateway/settings/`; the gateway's own in `src/config/gateway-settings.ts`, a channel record's in `src/config/channel-settings.ts` |
| Harnesses and licenses | `src/engines/` |
| Where a process runs; the image | `src/runtimes/`, `containers/` |
| Chat systems | `src/platforms/` (contract, capabilities, adapter services), `src/slack/`, `src/platforms/msteams/`, `src/platforms/googlechat/` |
| Cards and their clicks | `src/platforms/ui-intent.ts`, `src/gateway/card-actions.ts` |
| Gateway tools (MCP) | `src/mcp/tools/`, `src/mcp/gateway-server.js` |
| Egress proxy, placeholders, grants | `src/gateway/egress/` |
| Skills, channel memory, approvals | `src/gateway/skills/`, `src/gateway/channel-memory.js`, `src/gateway/approvals.ts` |
| Admin API and dashboards | `src/web/`, `ui/` (sources), `public/ui/` (the built release) |
| Database | `src/db/`, the `*-store.ts` modules |
| Licensing plane (proprietary) | `src/ee/` |
| Checks, release, tests | `scripts/`, `test/` (flat, run by `scripts/run-tests.mjs`, never a bare glob) |

A feature is written once in the core. Its usual home ("Where a change goes" in
`CONTRIBUTING.md` has the detail):

- a command: one `defineCommand` entry. A setting: a definition and its writer in the settings
  layer; a door (command, menu, dashboard, voice, tool) supplies who is asking, never a second
  copy of a rule.
- a card or button: a `uiCard` and a `defineCardAction`. A gateway tool: a module under
  `src/mcp/tools/` that declares its audience; a family of operations is one tool with an `action`.
- a check before a turn: a stage in `PRE_ATTEMPT_STAGES`. An engine event: a kind in
  `src/engines/events.ts` first.
- a chat-system difference: a capability or an adapter service. A harness difference: a fact on
  the adapter's manifest. An engine: a runner and a manifest, never another `engine === …` branch.
- SQL: a `<module>-store.ts`. A schema change: a new migration appended to
  `src/db/migrations.js`, never an edit of an old one.
- a dashboard page: TypeScript under `ui/`, built with `npm run build:ui`; the built files are
  committed, never edited by hand.

Operational data is one SQLite database, `~/.channelgate/gateway.db`, reached only through
`src/db/` and the store modules; a container never sees the file and a run reads gateway state
only through the control MCP. Daemon settings are `~/.channelgate/config/settings.json` (it
overrides `.env`). Nothing under `~/.channelgate/` or `~/ChannelGate/` is in the repository.

## Non-negotiable rules

Each rule is stated here in short. Its mechanics, the names to look for and its recorded
exceptions are under "The rules in detail" in `docs/CODE-MAP.md`: read that entry before changing
code a rule touches. Change a rule here first and there in the same change.

- **Confinement is the product, and the container is the default boundary.** Every ordinary turn
  (foreground, background job, schedule, API run, memory review) runs in the channel's rootless
  Podman container: `--cap-drop ALL`, no `sudo`, `--network none`. It mounts only the per-channel
  HOME volume and, at identical paths, the work folder, the clean workspace, the artifact dir and
  the admin-declared additional folders (re-checked at every spawn, failing closed), plus the
  read-only control socket, the channel's own egress socket and the CA bundle. Never the host
  home, the gateway root, `gateway.db`, another channel's folder, the daemon checkout or the
  operator's `~/.claude` / `~/.codex`. The only way out is the egress proxy, whose live policy is
  the channel's *Allow network* switch: off admits the engine endpoints and the channel's
  selected remote MCPs, on admits public destinations, private, loopback and metadata addresses
  are always refused, and there is no per-domain allow-list. A proxy that cannot start fails runs
  closed and never opens the bridge. The switch is advisory only under the legacy
  `containerEgressMode = "bridge"`, a channel's admin-set `rawNetwork` or a `/sudo` thread, and
  is reported as such everywhere. The lockdown file carries policy, never a `sandbox` block, and
  nothing a run does changes its mounts. The escapes, each decided on the author's CURRENT role
  at every spawn, never from metadata, prompt text, a stored job or a run-API override:
  - Slack `/sudo`: one thread, organization admins only (every sender and background launch is
    re-authorized), the engine runs as the daemon OS user on the host. A delegated request
    (`my_conversations` `send`, a voice task) is refused there, never quietly moved to the
    container.
  - Admin channels run in containers too; a host directory used as a work folder is handed to
    the container whole, so put nothing there the channel must not see.
  - `containerFullAccessHome` (off by default, not settable through MCP tools): an admin's run
    in an Admin-mode channel gets the daemon user's whole home read-write, with the container
    engine's storage and the gateway's own credential stores masked. Non-admin authors run in a
    separate project container and see none of it; memory reviews always use that project lane.
- **Secrets never ride a listing response.** `/api/settings`, `/api/channels`, `/api/users` and
  the channel-meta PUT return `has*` / `last4` only. A value is fetched one at a time from
  `POST /api/secrets/reveal`, which re-checks the admin password and audit-logs what was revealed,
  never the value. A new secret field goes in the `src/web/secrets.js` allowlist, resolved by
  name. The admin password is a scrypt hash and is not revealable.
- **A channel's secrets are write-only and never leave the channel.** Every surface returns name,
  provider, last4 and who/when, with no reveal path, not even for admins. Names are validated on
  write and re-filtered at the runner boundary (`safeSpawnEnv`), because an arbitrary name is code
  execution or identity hijack. Values and placeholders are redacted from replies, the live stream
  and job output; a run is told the injected NAMES only. Behind the proxy a secret with a known or
  approved destination is only a placeholder, swapped on those hosts while the channel has live
  work; one with no destination is hidden or readable by its kind (`secretExposure`). Every spawn
  site resolves through `resolveEgressRunEnv`, never `resolveRunEnv` directly.
- **The gateway uses the operator's own Claude login and never copies a credential file.** Which
  login answers a turn is decided only by `src/gateway/claude-login.js`; no other module stats,
  reads, links or copies a `.credentials.json`. A run receives a relay of the access token, and
  behind the proxy only the channel's placeholder, swapped on the provider's hosts and refused for
  a license the channel does not approve. No resolvable login fails the turn closed with the
  remedy named. Codex is the twin (`src/gateway/codex-token-relay.js`). The login files the
  gateway writes for the two are access-only, with no refresh token; Antigravity's per-license
  sign-in is the recorded exception (`src/gateway/agy-login.ts`). A new consumer asks the resolver.
- **Secrets** live in gitignored configuration and the SQLite user store, never in published
  source. Never hardcode or log a token; `npm run secret-scan` stays clean.
- **A run is never killed for being quiet, and never capped by runtime.** At the inactivity
  window the watchdog probes whether the engine PROCESS exists and, if so, reports the wait and
  keeps going. A turn ends only on a vanished process or the absolute `CG_MAX_SILENCE` budget;
  `COMMAND_TIMEOUT` is how often a quiet turn reports itself. Every runner uses
  `createStallWatchdog` and keeps no timer of its own. Progress is STDOUT; stderr records liveness
  but never resets the silence budget. A turn that dies says why.
- **The user must always be able to tell a run is alive.** Long turns carry a ticking heartbeat,
  quiet stretches say "still connected", and both queues report position. A new waiting state
  announces itself.
- **A pinned runtime is never traded away.** Cross-harness failover exists so a DEFAULT never
  strands a thread. A harness or model the user pinned by hand (`/model` for this thread, a
  `claude` / `codex` directive, a per-run API override) fails with the harness's own error plus
  the manual-switch hint; no recovery step runs the turn on another harness or model
  (`mayRunOnModel`). Another license of the same harness that serves the same model may answer.
  Channel and gateway defaults are not pins. Recorded exceptions: Antigravity never fails over
  across harnesses, default or pin; a model the gateway retired reads as its successor wherever
  it is stored.
- **Composio identities stay distinct.** `composio-user` is the author's personal token,
  `composio-agent` the channel's own; there is no organization-wide token and no fallback between
  them (a DM gets only `composio-user`), and no folder stores either in plain settings. "My
  account" is `composio-user`, "your / the channel's account" is `composio-agent`: pronouns name
  the logical identity, so a matching service owner never authorizes substitution and never
  blocks the identity asked for. Reads may use either or both unless the user restricts them;
  a write needs the intended identity and account, clarified only when unresolved. One recorded
  exception: a department's current manager may run READ-ONLY app tools on a member's identity,
  only through the script relay, audited before the read. Nothing else relaxes this.
- **Composio is the only external Slack MCP.** No hosted per-user Slack MCP, no `connect_slack`
  or `xoxp` OAuth. The gateway's own bot-token tools act as the BOT and stay hard-scoped to the
  current channel id.
- **Only admins get `--dangerously-skip-permissions`** (Codex:
  `--dangerously-bypass-approvals-and-sandbox`), and only in an Admin-mode channel: a live
  foreground turn by an author who is an organization admin at that spawn, or a live run API turn
  (its key is an admin credential acting as the `api` principal). The decision is made once, in
  `src/gateway/run-stages/escalation.ts`, from the origin table (`src/gateway/origins.ts`), never
  from a chat system's id; an unknown origin means no bypass. Everyone else runs on the folder's
  allowlist and answers tool requests through the `permission_prompt` card or Auto mode.
- **Authorization (who may talk)** is `isAuthorized()` in `src/gateway/modes.js`, checked before
  anything else on every surface. There is one kind of user: an admin, or a person an admin
  approved. Unknown people are denied everywhere, DMs included; there is no guest and no
  "everyone" mode. A channel may narrow access to `admins` or `none` and never widen it; its named
  members are still only approved people. Who may change access settings is `canManage()`; a
  shared conversation's mode, Auto, Clean and network switch are an organization admin's alone. The
  run API caller's `author` is attribution only, never trusted for rank or personal scope.
- **Mention gating:** answer a DM without a mention; everywhere else require an explicit mention
  of the bot. The only bypasses are the reaction trigger on a thread the bot already engaged, the
  scan for mentions posted before the bot joined, and registered slash commands at top level.
- **Platform capabilities are declared once and fail closed.** Every difference between chat
  systems lives in the adapter's capability descriptor and is read through `platformSupports()`
  / `capabilitiesFor()`, never by comparing a platform id. An undeclared capability is the least
  capable value, an unknown key throws, and a stored record with no platform is Slack's. Replies
  are degraded on the way out (`src/platforms/format/degrade.js`), not by teaching the model a
  dialect. Unattended posts go through `postNotice` / `postDirectMessage`; a transport that is not
  wired throws on write.
- **Layering: a feature lives once in the core, and a chat system is a leaf.** Chat systems only
  turn events into the shared message shape and render replies. The core reaches one only through
  `src/platforms/` (capabilities, notices, the conversation surface, adapter services through
  `platformService(id, name)`). Nothing outside a chat system's folder imports it and no chat
  system imports another; `npm run check:static` enforces this with no baseline.
- **Build cross platform and cross harness.** A feature works on Slack, Microsoft Teams and Google
  Chat and with Claude Code and Codex, through the shared core and the two contracts. If a chat
  system or harness genuinely cannot support it (a missing capability, not missing effort), stop
  before building, say what cannot work where and why, continue only with the requester's
  approval, and record the limit in `FEATURES.md`.
- **New code is TypeScript**: gateway, chat and engine integrations, both dashboards and the
  website. An existing `.js` file may take a focused fix.
- **Guard rails** (`scripts/static-guard-rails.mjs`, part of `npm run check:static`). Five checks
  are zero-tolerance, with no baseline to add to: no comparison with a chat system's name outside
  the chat folders and descriptor files; no comparison with a harness name outside `src/engines/`
  (dashboard sources included); no `.prepare(` in a chat folder, `src/web/` or `src/mcp/`; no
  native card markup outside the chat folders and their renderers; no `git` child process outside
  `src/gateway/safe-git.ts`. Two recorded lists only shrink: JavaScript files under `src/`, and
  core files that still hold SQL. When you touch a listed file, take it off its list; adding one
  is a hand edit with a stated reason in the pull request.
- **Linux only:** systemd and rootless Podman, no macOS or BSD branches. Prefer portable Node APIs
  to shelling out, and keep any shell POSIX-portable.
- **`src/ee/` is proprietary and its enforcement is not optional.** It is source-visible under
  its own `LICENSE-EE.md`. Removing, disabling or circumventing the key verification, the usage
  limits or the usage reporting (the `admitProductLicense` stage and its place in
  `PRE_ATTEMPT_STAGES` included) is a license violation. Patches there, new tiers or limits and
  any licensing, CLA or trademark text need a prior discussion.
- **One worktree per task; never edit a shared checkout's working tree.** Several threads,
  schedules and background jobs run in the same folder, and two of them editing one working tree
  silently overwrite each other. Commands, landing and cleanup are in Contributor workflow.
- **Project records:** keep `FEATURES.md` and `TEST-PLAN.md` aligned with shipped code. There is
  no `TASKS.md`: do not create, consult or update one, and do not make a brainstorming or
  plan-writing phase a prerequisite. The active request, the repository, focused acceptance
  criteria and the tests are the working source of truth.
- **Behavior changes need acceptance evidence.** Update `FEATURES.md` and `TEST-PLAN.md`, with
  regression tests and reproducible acceptance instructions for Claude and Codex whenever both
  can reach the behavior. State exact fixtures, setup, prompt/action, expected evidence and pass
  rules. Mark a case engine-independent only when the engine cannot affect it. Contributors need
  no private QA service access: include results and unexecuted live cases in the PR. Maintainers
  complete the applicable live release gates before declaring a release ready.

## Contributor workflow

### One worktree per task — before your first edit

**Never edit tracked files in a shared checkout's working tree.** Two tasks editing one working
tree overwrite each other's uncommitted changes with no error and no trace. This is not waived by
a task being small, urgent, one file or already started: six features built directly in the
served checkout once ended up interleaved at hunk level and could not be separated again.

Run this before the first edit of any task that creates, modifies or deletes a tracked file
(read-only questions, status checks and analysis need none of it):

```sh
git rev-parse --is-inside-work-tree                 # confirm this is the repo
git fetch origin
grep -qx '.worktrees/' .git/info/exclude 2>/dev/null || echo '.worktrees/' >> .git/info/exclude
git worktree add -b <type>/<slug> .worktrees/<slug> origin/beta
```

- Branch from `origin/beta`, never from `main` and never from the shared checkout's HEAD.
- `<type>` is `feat`, `fix`, `docs`, `chore` or `test`; `<slug>` names the work. If the branch
  exists, another task owns it: pick a different slug.
- Worktrees live in `.worktrees/` inside the repo folder, on every deployment, so they stay
  within the channel's mounted work folder.
- Do every edit, test run and commit under `.worktrees/<slug>/…`. Commit early: only committed
  work survives a concurrent thread, and a commit never waits for another task. Stage only your
  own files, never `git add -A` or `git commit -a`.
- The shared checkout stays on `beta` and clean. Never switch its branch or edit its files.
- One task, one worktree. Two features are two branches, even when they touch the same file.
- If you find uncommitted changes in the shared checkout that you did not write, they are another
  task's work in progress. Leave them, say so in your reply, and open your own worktree.

Land from the shared checkout, under `npm run with-landing-lock -- <command>` where the checkout
serves a daemon: bring `beta` current, `git merge --no-ff <type>/<slug>`, re-run a proportionate
check after any conflict resolution, then `git push origin beta`. Hold the lock only for that
bounded refresh, check, merge and push. A task waiting for it is "waiting to land", never "cannot
commit". Preserve both sides of conflicts in `FEATURES.md`, `TEST-PLAN.md` and `CHANGELOG.md`.

Clean up only after `git merge-base --is-ancestor <type>/<slug> beta` succeeds, and then all of
it, in this order:

```sh
git worktree remove .worktrees/<slug>        # the task worktree (never rm -rf it)
git branch -d <type>/<slug>                  # the local branch
git push origin --delete <type>/<slug>       # the GitHub branch, if it was ever pushed
git fetch --prune origin                     # drop stale origin/* refs
```

Use `git worktree remove`, never `rm -rf`: a plain delete leaves the entry `prunable` and blocks
the branch delete (`git worktree prune` recovers it). Delete only the task's own
`<type>/<slug>`, never `main`, `beta` or any `archive/*` ref, and never delete an unmerged branch,
local or on GitHub: leave it and say so. At the start of a session, `git worktree list` and
`git branch --merged beta` show leftovers of landed work to clean up the same way.

### Beta development and stable promotion

- `beta` is the integration branch for all development, fixes, documentation and tests. Pull
  requests target `beta`; completed work is merged and pushed there.
- `main` is the stable release branch for downstream installations. Completing a task, or
  permission to push `beta`, never authorizes a merge or push to `main`, and a shared served
  checkout is never switched to `main` to publish a release.
- Promote `beta` to `main` only after BOTH a full test pass and an explicit confirmation to
  release that exact candidate, from the project owner or a person the deployment's private rules
  name. Prepare a release PR and report its candidate commit, scope, test results and live
  acceptance evidence BEFORE asking. Earlier general approval, silence or a beta merge is not
  release approval. Procedure and gates: `docs/MAINTAINER-RELEASE.md`,
  `docs/RELEASE-CHECKLIST.md`, `docs/RELEASE-ACCEPTANCE.md`.
- A full test pass is `npm run test:coverage`, `npm run check:static`, `npm run secret-scan`,
  `npm run test:security-coverage`, `npm audit --omit=dev --audit-level=high` and
  `npm run check:dco -- origin/main..HEAD` (`origin/beta..HEAD` for a development branch), plus
  passing CI and every applicable live release gate in `TEST-PLAN.md` for Claude and Codex. A
  skipped, blocked, failed or unexecuted required check is not a pass.
- Approval and evidence belong to the exact tested candidate. If its content changes, rerun the
  applicable checks and get a fresh confirmation. Release only the approved candidate, without
  later beta commits, and keep `beta` up to date with the approved stable history.
- These rules bind Claude and Codex alike and override any skill default that says to merge
  completed work into `main`.

Write conventional imperative commit subjects and sign off every commit under `CLA.md`
(`git commit -s`; the trailer is the CLA acceptance). The repository is public: keep customer,
channel and person names, credentials and private system links out of commits and out of this
file. A pull request carries the design note and the actual check output. External contributors
push to their own fork; see [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and for what
needs a prior discussion.
