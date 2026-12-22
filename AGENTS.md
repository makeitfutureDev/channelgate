# ChannelGate — AGENTS.md

Canonical instruction file for Claude Code, Codex and contributors — edit here only. `CLAUDE.md` is
not tracked: for a local Claude Code session link it to this file (`ln -s AGENTS.md CLAUDE.md`); in
a ChannelGate channel whose work folder is this repository the gateway assembles it (this guide,
then `AGENTS.local.md`, then the channel's own rules) and links `AGENTS.override.md` to it for
Codex. A deployment may add private rules in a gitignored `AGENTS.local.md`: **when that file
exists, read it before starting any task — it is binding alongside this one** (see Contributor
workflow).

## What this is

A **self-hosted Linux daemon** (Node ESM, Express, `node:sqlite`) that runs coding agents inside
team chat. Every conversation — a Slack DM, group or channel; Microsoft Teams and Google Chat in
Beta — gets its **own work folder** (`~/ChannelGate/<platform>/<slug>/`), its **own rootless
Podman containers for project and admin authors**, its own persistent memory and one engine
session per thread and runtime lane. Each ordinary message runs a **headless engine turn inside
that container**: Claude Code (`claude -p`, the primary engine),
OpenAI Codex (`codex exec`) or, in Beta and only on an admin-added license, Google's Antigravity
(`agy -p`). An organization admin can explicitly turn one Slack thread into a direct-host
`/sudo` thread; only admins may then message it. The container is the default confinement boundary;
the folder's `.claude/settings.json` carries the tool policy. A built-in admin web UI (same process) manages users, channels, engines,
MCP connections, skills, per-channel secrets, schedules, usage and the license. `src/ee/` is the
proprietary licensing plane (see the rules).

Project records: `FEATURES.md` (shipped behavior), `TEST-PLAN.md` (the cumulative regression and
the live acceptance gates) and `CHANGELOG.md` (user-visible changes). `TEST-PLAN-ARCHIVE.md` holds
the open items that predate 0.7.1, moved out of `TEST-PLAN.md` unexecuted (the rule is in its
header); an item comes back only with a QA registry case. There is no `TASKS.md` and no
mandatory planning phase (rule below). Operator and design references: `README.md`, `INSTALL.md`,
`docs/OPERATIONS.md`, `docs/PLATFORMS.md`, `docs/SKILLS.md`, `docs/ENGINE-CAPABILITIES.md`,
`docs/COMPATIBILITY.md`, `docs/LICENSE-KEYS.md`. The bundled skills
`channelgate`, `headless-app-creator` and `skill-authoring` (`src/gateway/skills/bundled/`) describe
this repository's own conventions to agents working on it.

## Architecture (the contract)

```
Chat surface: Slack (Socket Mode, @slack/bolt) · Google Chat (Pub/Sub pull) · Teams (JWKS-verified webhook)
  │  native intake: src/slack/message-pipeline.js (+ src/slack/turn/) and src/platforms/ingest.js
  │  shared admission and foreground turn lifecycle: src/gateway/message-flow.ts + turn-lifecycle.ts
  │  typed commands (src/gateway/commands.ts) answered before a turn; settings changed only
  │    through the settings layer (src/gateway/settings/), whichever door asks
  ▼
Gateway daemon
  │  gate: DM → no mention needed · elsewhere → explicit @bot mention
  │  authz: isAuthorized() — admin or approved user only, within the channel's access policy
  │  src/gateway/run.ts runMessage(TurnRequest), its pre-attempt stages in the one order of
  │  src/gateway/run-stages/order.ts (PRE_ATTEMPT_STAGES):
  │  origin, principal, settings, license selection, budget, then product license admission
  │  (src/ee/limits.js, its own stage), then provision ~/ChannelGate/<platform>/<slug>/
  │    (.claude/settings.json lockdown, managed CLAUDE.md block, gateway-usage + channel-memory skills,
  │     granted catalog skills)
  │  resolve runtime: normal → ensure the channel container; admin-authenticated `/sudo` thread → host
  │    (container: HOME volume, work folder + clean workspace + artifact dir at identical paths,
  │     control socket read-only, --network none + the per-channel egress proxy socket;
  │     host: daemon OS account and native HOME/toolchain)
  │  resolve session: thread key → engine session id (resume) | fresh (memory catalog prepended)
  │  build MCP config: gateway control (socket bridge) + composio-user (author) + composio-agent
  │    (channel token) + selected catalog/plugin servers → a 0600 file in the artifact dir
  │  attempt loop (src/gateway/run-attempts/): the turn's own attempt, retry in place, the license
  │    pool walk, the Claude↔Codex takeover for an unpinned default
  ▼
exec in the resolved runtime (Claude, cold):
  claude -p <text> --output-format stream-json --verbose --include-partial-messages
         --setting-sources "" --settings <lockdown> --append-system-prompt-file <CLAUDE.md>
         [--model M] [--effort E] (--session-id <new> | -r <id>) --mcp-config <file> --strict-mcp-config
         --permission-prompt-tool mcp__gateway__permission_prompt [--plugin-dir …]
         [--dangerously-skip-permissions   ← a live turn by an admin author in an Admin channel,
                                             or the run API (src/gateway/run-stages/escalation.ts)]
  warm pool: the same flags, prompt over stdin with --input-format stream-json
  Codex: codex exec [resume <id>] --json -c … (sandbox, MCP, approval policy as -c overrides;
         argv from src/engines/codex-args.ts, each output line read by codex-stream.ts + codex-events.ts)
  │  parse NDJSON → typed TurnEvents (src/engines/events.ts) → status (turn-status.ts),
  │    final text, tokens/cost
  ▼
post/edit the reply in the thread (degraded to the surface's capabilities) → usage ledger → memory review
  cards (approvals, queue, harness switch, questions, notices): one neutral UiCard
  (src/platforms/ui-intent.ts) drawn by each chat system's ui-render, every click through its
  ui-actions into the one router src/gateway/card-actions.ts
```

## Where things live

- `src/start.js` + `src/platform-gate.js` + `src/server.js` — entry and boot. `start.js` checks the
  Node floor (≥ 24.22.3, `node:sqlite`) with NO static imports, the gate refuses every non-Linux
  host with one plain line, then `server.js` boots in this order: `.env`, the legacy-layout
  migration FIRST, the runtime root + database + singleton lock, settings over env, the skills
  catalog, hardening, the container CLI probe (FATAL without one), the MCP socket, Express,
  license verification (started, never awaited), Slack + the other transports, automation.
- `src/config/` — `paths.js` (every location; env `CHANNELGATE_DIR`, `CHANNELGATE_DB`,
  `CG_WORKSPACE_DIR`; the pre-rename `CLAUDE_GATEWAY_*` names still resolve with a one-time
  warning), `settings.js` (UI-managed settings, getters, engine enablement, the runtime-change
  policy), `gateway-settings.ts` (the settings.json field table: one declaration per key — type,
  literal default, environment variable, secret kind, writer, authority, Enterprise feature, when
  a change applies, admin section; a new gateway setting is declared there first, and
  `test/gateway-settings-table.test.ts` fails on a key without an entry. `GET /api/settings`
  lists from its `listing` facts, `GET /api/settings/schema` (`src/web/gateway-settings-schema.ts`)
  hands the admin Settings page each key's facts and never a value, and `PUT /api/settings` reads
  the plain keys from its `write` declarations and runs the declared after-save effects
  (`src/web/settings-write.ts`)), `node-floor.ts` (the Node.js floor, declared once: the daemon's
  second start gate and the updater read it; `test/node-floor.test.ts` holds every other copy of
  the number equal to it), `store.js`
  (users/channels CRUD), `schedules.js`, `acks.js`, `harden.js` (0700/0600
  on the runtime root and its secret files at boot, fatal on failure; the first-boot admin
  password), `channel-env.js` (per-channel environment secrets: write-only, provider-shaped,
  reserved-name validation, `safeSpawnEnv`), `cli-catalog.js` (the deploy CLIs the image ships
  and the env names each reads), `channel-audit.js` (`channel_meta_changed` events carrying only
  the changed keys), `dead-fields.js` (retired fields stripped on every write),
  `channel-settings.ts` (the channel record's field table: type, default, audited, listing mask —
  a new channel setting is declared there first; undeclared stored fields still round-trip) and
  `channel-settings-service.ts` (`changeChannelSettings`: the audited write the settings doors —
  Slack, the Teams / Google Chat / browser engine, admin REST, the agent's channel tools — call
  after their own authority check).
- `src/db/` — `index.js` (the one lazy `node:sqlite` connection: WAL, `busy_timeout`,
  `foreign_keys`, migrations on open, the one-time legacy JSON import behind `_meta` flags),
  `migrations.js` (versioned on `PRAGMA user_version`, currently 78 — append, never edit), the
  data rewrites a numbered migration calls (`*-migration.ts`; `retired-tool-cards-migration.ts` is
  the one-time pass that translates or closes approval cards saved under a retired gateway tool
  name and removes "approve forever" grants of one), `import-legacy.js`, `fts.js` (only what
  migration 17 needs: the memory search index it created is retired, dropped by migration 78).
- `src/gateway/run.ts` — the run orchestrator, the heart of a turn and its typed entry:
  `runMessage(request: TurnRequest)` (`turn-request.ts`). It keeps the ORDER of a turn's steps;
  the steps themselves are typed modules beside it. `src/gateway/run.js` is the logic-free door
  callers import (`export * from "./run.ts"`).
  Everything it decides BEFORE the first attempt is the ordered stages of
  `src/gateway/run-stages/` (TypeScript; each takes the typed context so far and returns the
  facts it adds, or ends the turn): the origin and principal, the effective settings, engine
  selection and precedence (per-run override → thread pin → channel → gateway default), the
  channel budget, product license admission, the runtime target and folder, the session and
  model, the environment and integrations (MCP assembly), the posture, and the
  grant artifacts and per-attempt preambles (runtime identity, container access facts, channel
  credential names, the memory catalog). The one list `PRE_ATTEMPT_STAGES` in
  `run-stages/order.ts` is where the order of a turn's checks is read; it is typed position by
  position (`PreAttemptStageList`), so a list that leaves the admission out or moves it does not
  compile. Product license admission is its own stage, `admitProductLicense`
  (`run-stages/product-license.ts`, the only caller of `licenseAdmission()`), whose result every
  later stage requires.
  Everything between those stages and the result is the attempt loop,
  `src/gateway/run-attempts/` (TypeScript): who may answer instead of the turn's own license and
  the pin facts (`candidates.ts`), the failover decision ladder as pure functions (`failover.ts`), one attempt, the turn's own or a
  takeover's (`attempt.ts`, built by `attempt-context.ts`), retrying an attempt in place
  (`transient-retry.ts`), the license pool walk and the Claude↔Codex takeover (`takeover.ts`),
  bringing the run environment up (`runtime-up.ts`) and the session row, the result object and
  a failed turn's usage (`post-run.ts`); the run slot, the credential gate, the lease, the
  liveness mark, the cooldown reroute and the minting of the run capability (`prepare.ts`);
  what a turn sets up before its first attempt and takes down after its last (`turn-shell.ts`);
  one action per failover decision (`recovery.ts`, `RECOVERY_ACTIONS`: a decision kind without
  an action fails `npm run check:types`); a skill's preferred model asked for mid-turn
  (`skill-swap.ts`) and every step after the turn's own answer (`after-answer.ts`); how a result
  or a throw is read (`classify.ts`), the cooldowns it starts (`cooldowns.ts`) and which engine
  events reach the caller (`turn-events.ts`). The global run slots are `src/gateway/run-slots.ts`;
  the bypass decision (`originMayEscalate`, `mayEscalate`), the per-run overrides and the
  thread's harness decision are the stage seams `run-stages/escalation.ts`, `overrides.ts` and
  `session.ts` (`run.js` re-exports their names). `run.ts` itself holds the sequence that calls
  them. `test/run-path-function-sizes.test.ts` fails on any function of these files over 120
  lines, and `test/run-failover-paths.test.ts` records every attempt-loop path.
- `src/gateway/folders.js` + `library-skills.js` — channel folder provisioning: the generated
  `.claude/settings.json` (curated `permissions.allow`/`ask`/`deny`, `allowedMcpServers`,
  `autoMemoryEnabled:false`, `autoDreamEnabled:false`, the Stop hook — no `sandbox` block, no host
  path in `additionalDirectories` except the mounted additional folders and, in the admin variant,
  the operator home), the
  marker-guarded managed block in `CLAUDE.md` (`AGENTS.md` is a symlink to it: the channel's
  Mode/Auto/Lean/Network switches, the hard rules, the admin's global instructions), the
  `channel-memory` protocol and the granted catalog skills materialized as REAL files under
  `.claude/skills/` with `.agents/skills -> ../.claude/skills` for Codex. Conflicting local entries
  are archived under the runtime root's `skill-backups/` before replacement. The engine hooks
  shipped into the image live in `src/gateway/hooks/`: the Claude Stop hook that keeps a turn open
  while its background subagents run, and Antigravity's PreToolUse hook (`hooks/agy-pretool.ts`,
  image helper `agy-pretool-hook`) that asks the daemon about every Antigravity tool call.
- `src/gateway/guide.js` + `gateway-usage/` — the **`gateway-usage` skill**, the chat operating
  manual injected into EVERY channel folder each run (all modes, Lean included), resolved for the
  channel's platform: `platforms/<id>/<name>.md` overlays the shared `references/<name>.md`, the
  adapter's `guideDrop` removes files for absent capabilities, `{{PLATFORM}}`/`{{PLATFORM_ID}}`/
  `{{CONTAINER_ACCESS}}` are substituted at materialization. The default ships in git (the
  restorable baseline); admins override any file live via `gateway_guide` (actions `update` /
  `reset` / `get`), stored per file under
  `~/.channelgate/config/gateway-usage/` (override wins per file, so a `git pull` still surfaces
  new default files). `guide-overrides.ts` records the shipped page each override was based on
  (`.base.json` + `.base/` there, never materialized; inferred once from git for older ones) and
  flags an override the shipped page has moved past in `get`, the startup log, `compare` (diff
  from `line-diff.ts`) and `keep`; it only reports, never resets.
- `src/gateway/mcp-plan.ts` + `mcp.js` + `run-engine-mcp.js` + `mcp-catalog.js` + `mcp-discovery.js` +
  `mcp-capability.js` — the per-run MCP payload. `mcp-plan.ts` decides ONCE which built-in servers
  a run receives and whether the daemon relays each; `mcp.js` (JSON for Claude Code and Qwen) and
  `src/engines/codex.js` (`-c` overrides) only encode that plan — add a built-in server there, never
  in one serializer. The servers: the `gateway` control server (always; over the
  read-only socket bridge in containers, carrying only a signed HMAC run capability with a toolset
  and TTL), `composio-user` (the author's personal token only), `composio-agent` (the channel's
  own token only — no organization default; suppressed in DMs), the Make toolbox server when a token resolves, then
  — through the engine adapter — the channel/organization-selected catalog servers ("Cloud MCP":
  ONE list per conversation for every harness, `src/config/connection-list.ts`; each adapter
  reports what it cannot open, `src/gateway/connection-availability.ts`, shown on `/status` and
  the settings pages and never posted in a thread)
  and plugin-package servers mapped onto explicitly selected connections, plus the custom MCP
  connections people add by URL + Bearer token (`custom-mcps.js` rules, `custom-mcp-store.js`
  writes; relayed with a per-dial public-address check, `src/mcp/public-fetch.js`). Lean injects nothing.
  Slack beyond the gateway's own bot tools is the **Composio** Slack toolkit — there is no
  separate hosted Slack MCP. Composio SDK mode is Enterprise-only (`src/ee/`).
- `src/gateway/modes.js` — the three base modes `read` (Read-only), `worker` (shell + file
  writes) and `admin` (Worker for members; `--dangerously-skip-permissions` only for a trusted
  admin author), the two independent options **Auto** (`autoMode`: tool requests auto-approved)
  and **Lean** (`cleanMode`: no optional skills or connectors; an admin author in an Admin channel
  keeps full context), the orthogonal network switch (enforced by the egress proxy), plus `isAuthorized()` (who may
  talk) and `canManage()` (who may change a channel's access settings). A mode is a TOOL preset;
  what the container mounts is decided by the runtime backend alone.
- `src/gateway/settings/` — the **settings layer**: one set of functions that shows and changes
  a setting, whoever asks. A typed command, a chat menu, the Activity page, the admin page, the
  voice agent and a gateway tool are DOORS (`types.ts`). A door supplies three facts and nothing
  else: who is acting (a verified account, its principal kind and, for a run, its signed origin),
  its own proof that the account is in the conversation right now (`admission`), and whether its
  surface is private or shared. Authority is the layer's: `authority.ts` judges the rules
  (`participant`, `owner-or-manager`, `owner-or-manager-strict`, `manager`, `owner-or-admin`, `admin`, `self`, `operator`) on the account's
  LIVE user record and the conversation's STORED record, refuses the tool door for every origin
  that is not a turn a person is watching, and gives a delegated origin the stricter of the tool
  and the voice entry. `registry.ts` holds the definitions: a setting exists for a door only when
  it has one, and a definition that does not say what each of the six doors does with it is
  refused. `service.ts` is the five functions a door calls (`describeSettings`,
  `settingOptions`, `doorRuleFor`, `prepareSettingsChange`, `changeSettings`) with ONE order of
  checks, made again at the write (admission, the actor's roles, and inside the write's
  transaction what was planned on and the rule each moved setting's direction has then), and
  the rule that only `{ configured }` ever leaves it of a secret. A session that is working
  refuses nothing: the change is stored and the result says when it applies (`working`).
  `posture.ts` (mode, Auto, Lean, network, skill model swap: a shared conversation's first four
  are an organization admin's, a direct message's mode, Auto and Lean its owner's, the network
  switch and entering Admin mode always an admin's; one coherent mode function writes them), `access.ts` (who may use and manage a
  conversation, its named members and managers: a manager's, checked against the current human
  members) and `policy.ts` (the approved-harness lock: an admin's) declare the rest of a
  conversation's switches with their writers. Where a conversation's agent works and how it is
  described are settings too, never written by voice: `workspace.ts` (the work folder, the
  additional folders and the Google Drive folder, every value through the containment checks the
  doors already shared), `directory.ts` (the agent directory profile; no profile in a direct
  message) and `vpn.ts` (`vpn.enabled`, whose value lives in the host VPN service: its writer's
  plan is EXTERNAL, `service.ts` `WriterPlan.external`, carried out by the one VPN control with
  its own lock, checks and audit). A definition's `command` becomes a typed command on every chat
  system (`setting-commands.ts`: `/mode`, `/auto`, `/lean channel`, `/network`, `/workdir`,
  `/folders`, `/drive`, `/agent-description`, `/agent-examples`, `/agent-hidden`, `/vpn`). The
  admin dashboard's conversation editor reaches the same layer through its own doors:
  `src/web/admin-posture-door.ts` (mode, options, network, skill model swap, approved harnesses),
  `admin-config-door.ts` (folders, Drive, agent profile, VPN) and `admin-runtime-door.ts` (below).
  `runtime.ts` declares harness, license, model and effort for a session and for a
  conversation, with their writer (`resolveSelection`, `keepWhatStillFits`, the form helpers).
  The writer holds the ONE rule every door gets, never a branch on the door and no per-door
  fact: a stored effort is kept while it fits the model that will run, a stored model while it
  belongs to the license that will run, a new model must belong to that license and be a name
  of a known shape or one the license lists, the model list is refreshed before it is offered,
  "Any license" keeps the stored first license of the same harness, and a conversation default
  changed from inside a session (`target.sessionKey` at conversation scope) resets that session
  in the same admitted change (`sessionFollowsDefault`; the result's `session` says how, a
  prepared change's `session` and read-back say it beforehand, and effects that fail after the
  write leave the answer a stored change with a sentence in `notes`). The rule covers what a
  level KEEPS and a NEW model. A new effort is judged here for the doors that submit one as
  typed (commands, Activity, voice, the admin page); the chat menus still hand over an effort
  they judged on their own list (`resolvedByDoor`, the one hand-over, also used for a selection
  a door resolved), which stays until those menus read their choices from the layer. A surface
  with a deadline of its own (Slack's Settings modal inside a trigger_id's three seconds, a
  Teams or Google Chat card) refreshes its model lists through
  `src/engines/model-refresh.ts`: a small shared budget, then the list the registry holds.
  `session-busy.ts`, `audit.ts` (`thread_setting_changed`), `wording.ts` and `refusal.ts` are
  its parts;
  `thread-engine.js` `changeThreadRuntime` is the one transaction a session's rows are written
  in; `src/web/settings-api.ts` is the same service as JSON routes for a page to mount. Today
  the typed `/model`, `/license` and `/effort` (`runtime-commands.ts`: on every chat system, for
  one session and, with the scope word `channel`, for the conversation's default; Slack's
  registered slash commands of the same names reach them through `src/slack/runtime-slash.ts`),
  the agent's `list_settings` / `change_setting` (`src/mcp/tools/settings.ts`, the tool door, from
  the signed capability alone: one thread's runtime, the settings only a conversation holds — its
  switches, approved harnesses, folders, Drive, VPN and agent profile — and the requester's own;
  a conversation's runtime default stays shut there), the Activity page's thread Settings panel
  (`src/web/activity-thread-settings.ts` mounts the JSON routes under the page's own session,
  conversation and thread checks and acts as the account the person holds on the conversation's
  chat system; `src/web/activity-settings-panel.ts` is the browser side; the thread or, behind
  its "Change" choice, the conversation's default), Activity → Settings in channel scope
  (`src/web/activity-channels.ts`: the same routes at conversation scope under
  `/activity/<session>/api/channels/<id>/settings`, beside its own routes for a
  conversation's variables, servers, shared connections and mailboxes;
  `ui/activity/settings/channel-scope.ts` is the browser side) and the Gemini voice's
  `read_settings` / `change_setting` (`src/gateway/voice/settings-tools.ts`, the voice door:
  the thread the call is in or, with `scope`, the default of the conversation it is in, as the
  account the conversation service admitted), the admin
  dashboard's conversation editor (`src/web/admin-runtime-door.ts`, the admin door at
  conversation scope: the runtime keys of `PUT /api/channels/:id/meta` and `PUT /api/dms/:id`
  become one prepared change folded into the route's own audited write, with this door's own
  writer applying the layer's model and effort rule and the save rules it still keeps (a stored
  license since switched off can be saved again, the licenses to move to are stored as sent);
  the layer's two reads are mounted for the admin
  session under `/api/channels/:id/settings`, and `ui/admin/admin-ui-conversation-runtime.ts`
  is the browser side) and the Teams and
  Google Chat settings engine (`src/platforms/conversation-settings/door.ts`, the menu door:
  `general.ts` still reads the card, resolves the selection and words its refusals, a
  session's rows are written by `changeSettings`, and a conversation's default is planned with
  `prepareSettingsChange` and written inside the engine's own audited `ctx.patch`, so an Apply
  with access settings stays one write) go through the layer,
  and so do Slack's `/model` wizard, Settings runtime controls, and model and effort shortcuts
  (`src/slack/runtime-door.ts` builds each one's `DoorContext`), `/resume` on every chat system
  (`resumeDoor` in `src/gateway/session-commands.ts`) and, on every chat
  system, the `claude` / `codex` directive (`engine-directive.ts`) and the harness-switch
  card's pin (`src/platforms/harness-switch-choice.ts`). A chat door that resolved itself WHICH
  license a pick means (a wizard step, a card, a directive, a shortcut) hands that over through
  the layer's one hand-over (`src/gateway/runtime-pick.ts` `resolvedChanges`, the layer's
  `resolvedByDoor` — a value only code can make, never a form or a tool call): the selection is
  stored as handed over, after the door's own check that the license can run, and an effort as
  the door judged it; the model and what the level keeps still go through the writer's rule.
  There is no second mechanism and no door fact beside it. The two door-specific audit events
  (`thread_runtime_updated`, `channel_runtime_updated`) are retired: a session's change is one
  `thread_setting_changed` row and a conversation's one `channel_meta_changed` row, on every
  door. A person's OWN settings are the layer's too (`personal.ts`, scope `person`, authority
  `self`, the voice door shut): reminders, summaries, reply mentions, voice auto-start, the
  voice preferences and the personal Composio key and label, with ONE writer that stores them,
  writes their audit events (`via` the door kind, `source` the surface) and, when the key is
  removed, removes the label and drops the person's live relays. Slack App Home and Settings →
  You (`src/slack/home-settings-door.ts`), the Teams and Google Chat cards
  (`src/platforms/personal-settings-card.ts`), the Activity page (`user-settings.js`), the admin
  user editor, `list_settings` / `change_setting` (`personal.*`) and the typed `/my` (`src/gateway/my-command.ts`, answered
  privately through `chat-home.ts`) reach them through `src/gateway/personal-settings.ts`. The
  layer never calls `isAuthorized` and imports no chat system, nothing from `src/web/` and
  nothing from `src/mcp/` except the personal writer's relay revocation
  (`remote-mcp-registry.js`: a removed key stops in running turns at once). From the voice
  folder it imports only `voice/mute-words.ts` (the phrase-list parser, a module that imports
  nothing), never the voice door. A new setting is a
  definition and its writer's plan; a new door is a `DoorContext`, never a second copy of a rule.
- `src/gateway/gateway-setup.ts` + `gateway-setup-secrets.ts` + `gateway-setup-words.ts` +
  `settings-socket.ts` + `settings-socket-protocol.ts` + `scripts/settings.ts` +
  `src/mcp/tools/gateway-settings.ts` — the gateway's OWN settings (the `settings.json` table of
  `src/config/gateway-settings.ts`) through the doors that are not the admin dashboard. There is
  one reading of a save, `planSettingsSave` / `commitSettingsSave` in
  `src/web/routes/settings.js`, which `PUT /api/settings` and every door below call; each save
  writes one `gateway_settings_changed` event (keys, actor, `source`, never a value).
  `gateway-setup.ts` is the door-neutral core: a setup DOCUMENT (`settings`, `admins`, `users`,
  `engineLicenses`) is read, planned (`planSetup`, stores nothing) and applied (`applySetup`,
  one `gateway_setup_applied` event); it is stricter than the dashboard (an unknown key or a
  value the rule does not accept refuses the whole document), idempotent, and never returns a
  secret — a plan shows a secret only as set, replaced or removed. People go through
  `setManualUserApproval`, licenses through `src/config/engine-licenses.js`. The operator's door
  is `npm run settings` (`status`, `schema`, `get`, `export`, `plan`, `apply`, `set`, `unset`):
  on a running gateway it speaks to the daemon's settings socket
  (`<runtime root>/config/settings/control.sock`, 0600 in a 0700 directory, one request and one
  reply, authority = the service account), so the after-save effects run; with no gateway it
  writes the runtime root itself under the singleton start lock (effects left to the next boot),
  which is how an install is configured BEFORE its first start; a running gateway without the
  socket is refused. Secrets enter a document by reference (`{ "fromEnv" }`, `{ "fromFile" }`,
  resolved by the command; `--secrets-stdin`), never on a command line. The agent's door is the
  `gateway_settings` tool (`list`, and `change` with MANY settings in one call behind ONE durable
  admin approval card that lists every change; applied on the click through `invokeApproved`,
  judged again then; asked only from a chat system's own foreground turn, `gatewaySettingsOrigin`,
  never a delegated request, the run API or automatic work). That door is an ALLOW-LIST,
  `toolDoorRefusal`: it changes a key only when `TOOL_DOOR_OPEN` names it (the settings that tune
  how the gateway behaves) or it is an engine's default model or effort. Every secret, every key
  that asks for a sign-in verified just now, the operator keys, every chat connection key,
  everything in `TOOL_DOOR_CLOSED` (a container's reach, the instruction text, licenses, where
  credentials or a conversation's content go, the approval mechanism, templates and grants),
  people and licenses are closed, and so is a setting added to the table later: opening one is
  an edit of `TOOL_DOOR_OPEN` with a stated reason. The card names every setting the call names
  and every change the save would make on its own; `test/gateway-setup.test.ts` holds the list
  to the table.
- `src/gateway/skills/` + `access-grants.js` + `plugin-runtime.js` + `run-grant-artifacts.js` —
  the **skills platform** (`docs/SKILLS.md`): a SQLite catalog of immutable content-hashed
  revisions holding the exact bytes of every file; owners `bundled` / `folder` (the operator's
  `~/.claude/skills`, `~/.agents/skills`, `GATEWAY_SKILL_SOURCES`) / `git` (tarball sync, webhook,
  publish back) / peer gateways; grants as the union organization ∪ channel (own + assigned
  template) ∪ department (the always active skills of the author's departments, read live) ∪
  personal, `requires:` resolved per message; governance flags Enabled / Discoverable
  / Mandatory; plugin packages (`.claude-plugin` / `.codex-plugin`) stored as one revision, their
  hooks admitted only on an authorized live admin turn. Shared grants materialize durably into
  `.claude/skills/`; personal and department grants become a per-run temporary plugin dir
  (`--plugin-dir`) for Claude and an explicit per-turn catalog for Codex, removed after the run and
  invisible to other authors (department skills that are all discoverable are published
  content-addressed under the artifact dir's `department-plugins/` instead, so the author's warm
  Claude process survives). Which of a person's stored personal grants are in force (a grant made
  through a department's availability lapses when no department offers it) is answered once, by
  `skills/grants-in-force.ts`, for runs, tools, tokens and pickers alike; what a CONVERSATION may
  receive is judged on its organization and channel tiers only, never on the author's own. The
  catalog's own MCP endpoint (`POST /mcp/skills`, `src/web/skills-mcp.js`) and its
  access tokens sit outside the admin session.
- `src/gateway/channel-memory.js` + `memory-search.ts` + `memory-review.js` — channel memory:
  `MEMORY.md` + `memory/<topic>.md` are the UNCAPPED, portable source of truth (I/O bounds only),
  written atomically in batches behind `update_channel_memory`; a fresh session gets a **catalog**
  prepended (fact and topic counts, topic file names — never the contents) and retrieves on demand
  via `search_channel_memory` and `read_channel_memory`. The search keeps no index: it reads the
  Markdown on every call and ranks it in process, one hit per saved line or topic passage, full
  matches before partial ones (`recall-text.ts`: query words, passages, matching, ranking and the
  answer's wording, a miss's next steps included), and scans the work folder's text documents
  beside memory (`channel-file-search.ts`: contained on opened descriptors, links never followed,
  bounded, a reached bound reported). The
  post-reply background reviewer is the engine contract's restricted utility turn in the same
  gated folder (`CG_TOOLSET=memory-review`, origin `memory_review`, only the save tool exposed,
  a fresh session on ONE fixed review model per harness, never the thread's session): a
  reduced-tool `claude -p` with every mutating tool denied where the conversation approves Claude
  Code, otherwise a read-only `codex exec --ephemeral` where it approves Codex; it saves what the
  model did not and announces it in the thread.
- `src/gateway/claude-login.js` + `claude-token-relay.js` + `login-watch.js` — the one home for
  "WHICH Claude login does the gateway use, and what does a run receive?". Precedence: a configured
  `claude setup-token` → the OPERATOR's `$CLAUDE_CONFIG_DIR`/`~/.claude` login → a login signed in
  to the gateway's engine home → `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` → a named remedy. The
  operator's login is NEVER copied, linked or mounted; every container run receives a RELAY of the
  resolved login's current ACCESS token in `CLAUDE_CODE_OAUTH_TOKEN` (behind the egress proxy, a
  placeholder the proxy swaps for it), refreshed by a cheap turn in that login's own config dir. The container credential modes, the health probe, the boot log,
  `/status` and the hourly login watch (which DMs admins at most once a day per message class
  while the login is expiring or missing) all read the same resolver. Codex's twins are
  `src/engines/codex-auth.js` (is Codex signed in) and `src/gateway/codex-token-relay.js` (which
  login a container run relays, its cheap-turn refresh in the login's own `CODEX_HOME`, and the
  access-only `auth.json` a container receives). Antigravity's (Beta) personal Google sign-in is
  per license, not gateway-wide: `src/gateway/agy-login.ts` is the ONLY reader of a license's
  sign-in file (`engine-state/licenses/<id>/agy-home`, written by `scripts/agy-login.ts` when an
  admin runs `npm run agy-login -- <id>` in the server terminal), copies it (0600) into each
  attempt's private run home and writes a refreshed copy back only for the same sign-in with a
  later expiry. There is no relay, placeholder or refresh turn for it: the real sign-in sits inside
  the container for the turn, an owner-accepted trade-off, and its values join the redactor.
- `src/gateway/{background,scheduler,followups,nudges,loops,api-runs}.js` (the SQL of two of
  them is beside them: `followups-store.ts` for the thread, done-marker and digest rows,
  `api-runs-store.ts` for the `api_jobs` response store) — daemon-side
  automation: background shell jobs and background agents that outlive the turn and report back
  into the thread, cron/one-time schedules (with the daily-thread delivery mode), pending-response
  digests, no-response nudges, the durable `/loop` pacing (the harness's own `ScheduleWakeup`/
  `CronCreate` calls become schedule rows with a tick budget), and the HTTP run API
  (`POST /api/runs`: API-key or admin-session auth, a synthetic `api` channel or a real thread,
  idempotency window, in-flight cap, `api_jobs`; the key is an admin credential and every run acts
  as the fixed admin `api` principal with no personal scope — the caller-supplied author is
  attribution only, never trusted for personal tokens or admin state).
- `src/gateway/departments.ts` + `departments-store.ts` + `src/web/routes/departments.ts` —
  **departments**: named groups of people an organization admin defines on the admin dashboard's
  Departments page (`ui/admin-pages/departments.ts`, contract `ui/contracts/departments.ts`), each
  person a manager or a member of it (`departments`, `department_members`, migration 76; a
  department's later fields, its skills, ride its JSON `data`). The logic validates the admin's
  writes (names unique without regard to case, only approved users and admins added, at most 500
  people) and audits them with ids only (`department_created`, `department_renamed`,
  `department_deleted`, `department_people_changed`). It also holds the standing helpers every use
  of a department asks — `departmentsOf`, `managedDepartments`, `departmentAuthority` — which read
  the store and the user records on every call and cache nothing: a person stands in a department
  only while approved or an admin, under their own account or a linked one
  (`person-identities.ts`), and never has authority over themself. People are stored by account id
  on whichever chat system it is; nothing compares a chat system.
- `src/gateway/conversations.ts` + `delegated-turn.ts` + `src/platforms/conversation-surface.ts` —
  one person's own conversations, worked from somewhere else (a voice call, the Activity page,
  their direct message): list, search, read, send a request into a thread, mark Done. The service
  is the only implementation and imports no chat system; each chat system registers a
  conversation surface (Slack's is `src/slack/conversation-surface.ts`; Microsoft Teams and Google
  Chat share `src/platforms/thread-conversation-surface.ts` over the gateway's own thread index,
  each handed its own roster check), and one without a surface is refused in words. It works
  ACROSS chat systems: `src/gateway/person-identities.ts` answers which accounts are one person
  (an administrator's link, read from either side), the service picks the account that belongs
  to the target conversation's chat system, checks that account on its own (approval, access,
  live membership) and authors the turn as it; a surface's `connection()` is how the core
  reaches that chat system, so no operation assumes the caller's chat client.
  `delegated-turn.ts` is the durable admission of a request asked through an intermediary;
  `delegated-recovery.ts` resumes such a request after a restart when its conversation is not on
  the default chat system (that one replays its own in `src/slack/run-recovery.ts`). A request
  into a `/sudo` thread is refused (`refuseSudo`, asked again by `run()` and by the run core). A new consumer calls
  the service; it never re-implements the access rule, compares a platform id, or imports a chat
  system's folder.
- `src/gateway/dm-conversations.ts` + `src/mcp/tools/my-conversations.ts` — the agent in a
  person's OWN direct message working with that person's conversations (`my_conversations`,
  actions `list`, `read`, `send`, `done`). The tool carries only the verified run identity over
  the `conversations` daemon IPC; the daemon handler
  decides — in a direct message its stored owner (`meta.dmUserId`) must be the author, and the
  scope is everything of theirs; in a channel thread the author must be allowed there, and the
  scope is that channel's threads; on any chat system — and then calls the conversation service. A request is a durable delegated turn with
  origin `dm_request` (a user principal, interactive, never escalatable), sent without a
  confirmation card because the person's own message in their direct message is the approval
  (so `send` is accepted only from a turn whose SIGNED origin a person's own message started,
  `personMessage` in `src/gateway/origins.ts`: a chat system's foreground turn, `recovery`, the
  person's own `ssh_session` (in their direct message only; no report back, the hub collects it)
  and `approved_continuation` — a secret-server approval's continuation of a turn whose origin,
  recorded by the daemon with the card, was one of these — never from a schedule, background
  agent, other continuation or delegated request), authored by them, and reported back into the direct message thread (`reportDelegatedResult`).
- `src/gateway/voice/` + `src/web/call-overlay.js` + `src/slack/call-button.js` — voice calls
  (`docs/VOICE-CALLS.md`): `gemini-live.js` is the Gemini Live WebSocket client (setup, binary
  PCM frames, transcription, function calls, usage deltas, resumption on `goAway`); `calls.js`
  the call manager — admission by the Dashboard rule, one bound conversation at a time (or none),
  the voice's tools (list/search the caller's OWN Activity conversations, switch thread or
  channel with the segment transcript posted to the thread left behind, read, dispatch), a spoken
  task dispatched as a turn AUTHORED BY THE CALLER with origin `voice_call` (interactive, never
  escalatable), `settings-tools.ts` (what the call's thread runs on, read and changed through
  the settings layer: `change_setting` has no "confirmed" argument, its first call only reads
  back, and the second commits only on a yes the gateway's own transcript holds from the
  caller's microphone after that read-back, in the same conversation, within two minutes and
  with no other tool call in between; GPT-Live has no tools, so there the request is a task),
  the hang-up summary, the `gemini-live` usage row and one memory line in the
  caller's DM folder. The browser side is an overlay on the Activity dashboard
  (`src/web/activity.js` routes: SSE down, octet-stream POSTs up; no WebSocket server); the
  Gemini key is a write-only setting (`getVoiceCallConfig`).
- `src/gateway/approvals.ts` (the decision engine: pending state, scopes, who may decide, the
  durable kinds, expiry) + `approval-card.ts` (the approval card, defined once in the card model
  below: what a pending request shows and offers and what its settled card says) +
  `src/gateway/{approval-requests,instruction-approvals,approval-link-tokens}.js` +
  `src/slack/approvals.js` (only Slack's API calls that post and repaint the card) +
  `src/web/approval-links.js` + `src/platforms/approval-delivery.js` —
  approvals: one decision path with scopes once / thread / forever ("forever" is admin-only), the
  `permission_prompt` and `request_approval` cards, durable approvals (`background_shell`,
  `channel_instructions`) that never expire and re-post after a restart, and signed single-use
  browser links (`/approve/<token>`: GET decides nothing, POST decides exactly once and re-checks
  authority) for surfaces whose clicks never arrive and for automation. A gateway tool's
  control-plane sign-off is `src/gateway/control-plane-approvals.js`.
- The **card model** — a card is described once, with no chat system's format in it, and every
  click comes back through one router. `src/platforms/ui-intent.ts` is the model (`UiCard`,
  `uiCard`, `uiActionButton`, `uiLinkButton`, `uiNotice`, the question form's inputs);
  `ui-plan.ts` picks the rung a card is shown on for one connection from its capabilities alone
  (inline buttons, a dialog, signed private browser links where no click arrives, or the text
  rung `ui-text.ts`, the whole card as words). Each chat system has one renderer and one click
  side: `src/slack/ui-render.ts` + `ui-actions.ts` (Block Kit; action ids `cgui:<action>:<index>`),
  `src/platforms/msteams/ui-render.ts` + `ui-actions.ts` (Adaptive Cards) and
  `src/platforms/googlechat/ui-render.ts` + `ui-actions.ts` (Cards v2). Every click becomes one
  `CardClick` for `src/gateway/card-actions.ts` (`routeCardAction`): identity comes only from the
  chat system's verified envelope, only actions registered with `defineCardAction` run (their
  handlers are in `card-action-handlers.ts`, each calling the same decision function every door
  calls and re-checking its own durable record), and anything else gets one fixed sentence.
  A button that must carry facts of its own is sealed with `card-action-seal.ts` (one
  per-deployment key, bound to the conversation it was posted in). The shared decisions behind
  the cards are `src/platforms/queue-choice.ts` (a message to a working thread is queued; Added
  to queue / Steer / Cancel), `harness-switch-choice.ts`, `question-forms.ts` and the approvals
  above; `postNotice({ text, ui })` carries a card to an unattended post. A new card action is a
  `defineCardAction`, never a per-platform handler.
- `src/gateway/egress/` — the **egress proxy** (container-secrets P2), a proxy-mode container's
  only network. The core (no database, no settings: `proxy.js` the HTTP/1.1 CONNECT proxy that
  TLS-terminates with the per-deployment CA of `ca.js`/`x509.js`, `policy.js` the destination
  policy with SSRF-checked pinned addresses, `rules.js` the placeholder → value swap in headers and
  query, `scrub.js` the response scrubber, `placeholders.js` the `cgph_…` format; `index.js` is its
  barrel) and the integration: `service.js` (boot, one unix listener per channel under
  `<root>/eg/<12 hex>/`, the per-request policy from the channel's CURRENT meta, the swap gate,
  audit, the container backend's hook), `grants.js` (migration-30 `egress_grants`: placeholder →
  scope/channel/owner/name, never a value; live value resolution; revocation;
  `resolveEgressRunEnv`, `containerClaudeCredential` and `containerCodexCredential` for every spawn
  site), `liveness.js`
  (turns, jobs, reviews, SSH sessions per channel — personal grants swap only while their owner is
  live and no other person's turn, job or SSH session is live there), `catalog-rules.js` (built-in rules per
  credential name + validation of an entry's "used on hosts"), `engine-hosts.js`. The container
  half: `src/runtimes/container/egress-hook.js` (the plan a target carries), `egress-env.js` (the
  ONE proxy/CA env list), `src/mcp/egress-forwarder.js` (staged into the image as
  `bin/cg-egress.mjs`) and `src/mcp/egress-connect.js` (the SSH `ProxyCommand` helper, staged as
  `bin/cg-egress-connect.mjs` behind the POSIX shim `containers/bin/cg-egress-connect`).
- `src/gateway/ssh-access.js` + `ssh-broker.js` + `ssh-session.js` + `src/mcp/tools/ssh-access.js` — SSH access to
  channel containers (`docs/SSH-ACCESS.md`): the per-person key registry (`ssh_keys`), the
  per-channel `sshUsers` grant list, the host `authorized_keys` export (every line
  `restrict,command=`), the in-container sshd files, the session records (`ssh_sessions`; both
  tables' statements are in `ssh-access-store.ts`), and the
  daemon's attach socket under `/var/lib/channelgate-ssh` (`CHANNELGATE_SSH_DIR`) — bound only
  once `scripts/install-ssh-access.sh` has set the host up. A session authorizes key → user →
  channel → grant → not operator-home-mounted, holds a container lease for its whole life, and
  pipes the developer's SSH stream into `exec -i <container> cg-sshd` (an unprivileged inetd-mode
  sshd in the image). `scripts/cg-ssh-attach.mjs` is the host wrapper (self-contained, copied
  root-owned by the installer). Nothing listens on a port anywhere.
- `src/gateway/safe-git.ts` — the ONE door for host-side git. The daemon runs git on the host in
  repositories a conversation's agent writes (a code channel's origin folder, a custom work
  folder) and in its own checkout (which an Admin channel on that folder writes); git executes
  programs those repositories' files name (hooks, `core.fsmonitor`, filters, diff drivers,
  pager, credential helper, ssh command, upload-pack). `hostGit` / `untrustedGit` add `-c`
  overrides and a scrubbed environment that turn every fixed-name executing key off (profile
  `untrusted`: no system or global config, no transport; profile `checkout`: the operator's own
  config kept, `checkoutFetchArgs` for a fetch); `resolveUntrustedRepository` refuses a `.git`
  link, gitfile, `commondir` or `alternates` outside the folder; `withScratchGitDir` runs
  content-converting work (a checkout, a diff of the working tree) in a daemon-owned git
  directory that borrows only the object store, because filter drivers named through
  `info/attributes` cannot be overridden. The `hostGitSpawns` guard rail fails any other git.
- `src/gateway/{updater,update-state,update-smoke,restart}.js` + `scripts/update-*` — the
  transactional self-update (the automatic path is an Enterprise entitlement; `scripts/update.sh`
  stays available to every operator): one durable transaction and lock, a detached built-ins-only
  runner (preflight, smoke, snapshot, install → restart → verify, automatic rollback), results on
  `/api/health`; `restart_gateway` drains turns, jobs, API runs and update transactions first.
  A dashboard-only change ships without a restart (`dashboard-diff.ts` / `dashboard-update.ts`,
  under `src/web/` above); a full update whose restarted gateway can no longer serve a dashboard
  it served before rolls back, and the runner refuses a target whose declared Node.js floor
  (`engines.node`, read with `src/config/node-floor.ts`) the host's Node does not meet.
- `src/gateway/system-health.js` + `system-health-collect.js` + `system-health-store.js` —
  daemon-side read-only Linux metrics, five-second samples, minute SQLite resource aggregates
  (30 days), storage history (186 days, hourly after 30 days), hardware snapshots/change events,
  and a data-dependent capacity forecast. Admin routes in `src/web/routes/system-health.js`,
  browser page the release page `ui/admin-pages/system-health` (contract
  `ui/contracts/system-health.ts`), isolated canary in `scripts/system-health-soak.mjs`.
- Smaller gateway modules: `sessions.js` + `thread-engine.js` (thread key ↔ engine session,
  per-thread pins), `engine-target.js` (the ONE place a resolved target is re-pointed at another
  license — its login and its directory — for a turn's pool move and an SSH session's `codex`), `session-adopt.js` + `session-carry.js` (`/resume` of a local session whose
  cwd is this channel; host → container carry-over), `stopped-turns.js` + `stopped-turn-context.ts` (the
  request a person stopped, carried once into their next message on every chat system),
  `turn-resume.ts` (the one automatic resume after a harness process death, classified by
  `src/engines/process-death.ts`), `active-runs.js` + `active-runs-store.ts`
  (durable rows so interactive Slack turns recover after a restart, their statements and
  transactions in the store; the replay itself is
  `src/slack/run-recovery.ts`, through the shared turn lifecycle), `usage.js` + `usage-store.ts`
  (the ledger's statements) + `usage-repair.js`,
  `model-info.js`, `runtime-identity.ts` + `runtime-provenance.ts` + `runtime-access.js` +
  `channel-credentials.js` (the per-attempt engine/model and where each comes from, mount and
  credential-name facts), `diagnosis.js` (a failed run opens
  a root-cause thread and proposes, never applies), `drivesync.js`, `transcribe.js` (local
  Whisper), `browser-env.js`, `make-toolbox.js`, `safe-fs.js` (no-follow writes under
  agent-writable folders), `channel-files.ts` + `channel-file-root.js` (a channel's file root
  with its mounts, and the containment, no-follow, protected-name and "may write" rules every
  explorer, browser door and export path shares), `shutdown.js`.
- Row stores for the chat systems and the web layer, which prepare no SQL of their own: a table
  with an owning module keeps its statements there (`slack-threads.js` also holds a root's
  marker columns, `public-file-links.js` the probe's row, `src/platforms/reply-sessions.js` a
  message's recorded session, `src/config/store.js` and `thread-engine.js` the raw rows the
  Slack sudo shortcut renders from, `src/util/logger.js` the authored events of one name,
  `src/db/index.js` the `_meta` key/value helpers); the others are `src/gateway/*-store.ts`,
  storage only, typed rows, no chat system imported: `inbound-event-store.ts` (the durable intake's
  statements on `inbound_events`: its own queue, pump and restart recovery, the
  transports' statements beside it, Slack's completed-message receipts,
  the Teams welcome claim and "Run again" rows), `teams-graph-subscription-store.ts`,
  `teams-file-launcher-store.ts`, `slack-running-reaction-store.ts`, `activity-session-store.ts`
  and `admin-session-store.ts` (rows only; the token hashing, every validity check and the
  cache stay in `src/web/`).
- Gateway modules that keep their logic and hold no SQL, each with its statements in a store
  beside it (one typed function per statement or transaction; no SQL text and no statement
  leaves a store, and the two that write inside a transaction their caller owns take the
  connection it runs on): `usage.js` + `usage-store.ts` (recording a run, the spend readers, the
  dashboard's statements and the SQL fragments they share), `external-usage.js` +
  `external-usage-store.ts` (the outside-usage scan's rows and bookmarks), `ssh-access.js` +
  `ssh-access-store.ts` (`ssh_keys`, `ssh_sessions`), `agent-mail.js` + `agent-mail-store.ts`
  (`agent_messages`), `voice/incoming.ts` + `voice/incoming-store.ts` (`user_devices`,
  `incoming_calls`) and
  `thread-speaker-store.ts` (who spoke last in a thread, for voice auto-start). The core modules
  that still prepare their own statements are the `sqlCoreFiles` list of
  `scripts/guard-rail-baseline.json` (see Guard rails), which only shrinks as each moves into a
  `<module>-store.ts` beside it.
- `src/engines/` — engines. `adapters.js` holds the validated manifests (`claude`, `codex`
  and their account variants, `qwen`); `registry.js` derives ids, the fallback graph (claude ↔ codex only) and the
  optional `credentialState()` fingerprint the orchestrator only ever COMPARES; `contract.js`
  enforces the required facts (cli, session identity, MCP transport, settings/meta keys,
  instruction file + skills dir, models/efforts, context window, resume command) and methods
  (`compileConfinement`, `run`, `interrupt`, `discoverMcps`, `health`), and validates the
  optional `utilityTurn` (`utility-turn.ts`: the restricted utility turn the memory reviewer runs,
  declared by Claude Code, Codex and their sign-in licenses; `registry.js` `utilityTurnOf`
  honours only a license's OWN declaration, never one inherited by spreading a base adapter). Add an engine by adding a
  runner + a manifest, never by adding another `engine === "codex"` branch. Runners: `claude.js`
  + `session-pool.js`/`persistent-session.js` (warm pool), `codex.js` (the process, the watchdog
  and the result; its argv is `codex-args.ts`, recorded whole in `test/fixtures/codex-args-argv.json`,
  the state its two output pipes build up is `codex-stream.ts`, and what one JSONL line or
  failure means is `codex-events.ts`, with recorded stream goldens), `qwen.js`, and Antigravity's
  `agy.ts` (the process and the stop) with `agy-args.ts` (the argv; the prompt rides stdin, a prompt
  over 180,000 bytes becomes a file), `agy-stream.ts` (stream-json events and failure kinds),
  `agy-env.ts` (the child env, stripping every Gemini/Google identity redirector), `agy-models.ts`
  (the pinned CLI's model families and efforts, joined into its slug) and `agy-mcp.ts` (its
  connection listing: stdio and streamable HTTP only). `retired.js` lists the ids of
  harnesses this build no longer ships (today `opencode`), so a stored channel default, thread pin,
  approval list or session stamp naming one resolves to the normal default instead of throwing.
  **Harnesses and licenses:** there are three harnesses (an adapter's `cli`: Claude Code, Codex
  and Antigravity, the last in Beta) and every engine id is a LICENSE of one — a credential plus its server. `license-state.js` holds the
  dependency-free facts (harnesses, license kinds and types, id shapes `<kind prefix><8 hex>` —
  the sign-in kinds `codex-lic-`/`claude-lic-` and the PROVIDER kinds `claude-api-`/`-aws-`/`-gcp-`/
  `-azure-` and `codex-api-`/`-aws-`/`-gcp-`/`-azure-`, each declaring the fields it asks for, its
  key schemes, relay headers and hosts — pool reader, sign-in directories, relay names). The third
  harness, Antigravity (`agy`, Beta), is a LICENSE-ONLY template (`licenseOnly`: its id never runs)
  whose one available kind is the personal Google sign-in `agy-lic-`; `agy-api-`/`agy-gcp-` stay
  `available: false` ("later release"). A word or click is read as a harness only through
  `registry.isOfferedHarness()` / `offeredHarnessIds()` (Antigravity once a license of it is added
  and switched on). Its turn-side modules: `src/gateway/agy-run-home.ts` (the private per-run HOME
  under `<artifact dir>/agy/home-…` holding its MCP config, hook, personal skills and rules;
  leftovers removed at boot by `removeLeftoverAgyRunHomes`), `agy-workspace-guard.ts` (work-folder
  `.agents` hooks/MCP/plugin files refuse the turn unless an admin approved their exact content),
  `agy-tool-policy.ts` + `tool-posture.ts` (the decision the hook asks for, from the one posture
  Claude's lockdown file is built from), `containers/bin/cg-agy` (the launcher, image helper
  `agy-launcher`) and the Google endpoints `src/gateway/egress/engine-hosts.js` holds per channel
  while an `agy-login` attempt is live there;
  `src/gateway/vertex-token.js` mints a Vertex license's access tokens from its stored
  service-account key (Google's fixed token endpoint only), so neither reaches a container;
  `license-adapters.js`
  turns each admin-added record (`settings.engineLicenses`, CRUD + verification in
  `src/config/engine-licenses.js`, admin routes `src/web/routes/licenses.js` at
  `/api/engine-licenses`) into a live adapter, re-synced by `settings.js` on every changed read
  and right after a write, so `ENGINE_IDS` is ONE array updated in place — never cache a copy or a
  Set of it. A selection is `engine` (the first license) plus a pool of more licenses of the same
  harness (`""` | `"any"` | ordered ids): settings `enginePool`, channel meta `licensePool`,
  thread override `license_pool`, run API `harness` + `licenses`. `src/gateway/license-pool.js`
  is the one place that validates a pool, lists a conversation's usable licenses and builds the
  picker shape every surface renders (`licensePicker`: no license control when a harness has one
  usable license); the attempt loop (`src/gateway/run-attempts/takeover.ts`) walks the pool
  before cross-harness failover, and a pool applies to a
  pinned thread because the harness does not change. The approved-harness lock
  (`src/gateway/channel-engines.js`) takes license ids and `harness:<cli>` entries. This is NOT
  the product license in `src/ee/`; new code says `engine-licenses` / `licensePool`.
  **Where harness differences live.** Harness names are compared only in `src/engines/` (and in
  the append-only `src/db/migrations.js`); everywhere else a difference is a FACT read through
  the registry. The per-harness facts are the `HARNESSES` table of `license-state.js`
  (`historyDir`, `tokenShape`, `cumulativeSessionCost`, `defaultModel`, `modelAliases`,
  `legacyPickerModels`, `modelIdPattern`, with `HARNESS_IDS` derived from it); usage accounting
  asks them through `harness-usage.ts`; a subscription login's quota reader is chosen by the
  provider id an adapter declares (`subscriptionUsage.provider`) in
  `src/gateway/subscription-providers.ts`; the MCP connection selection shape is the manifest's
  `mcpSelection` fact; and the questions that used to compare an engine id are `registry.js`
  helpers (`isBuiltinClaude`, `engineCodexHome`, `mcpSelectionShape`, `isLegacyPickerModel`).
  A table keyed by harness outside `src/engines/` is complete over `HARNESS_IDS`, with a test that
  says so (see Guard rails).
  Shared: `stream.js` (NDJSON → deltas/events), `events.ts` (the typed `TurnEvent` union of
  every event a run hands to `onEvent`: add a kind there first), `watchdog.js` (the ONE stall watchdog),
  `child-env.js` (the child env and passthrough list; `buildClaudeEnv`/`buildCodexEnv`
  live in their runners), `network-policy.js` (the switch checked against the
  engine's declared `networkModes`, and `networkEnforcedFor(target)` — enforced by the egress proxy,
  advisory only under the legacy bridge mode or a channel's `rawNetwork`), `model-discovery.js`, `engine-health.js`,
  `codex-auth.js` (is Codex signed in — reads the CLI's own `auth.json`), `loop-wakeup.js`,
  `runtime-target.js`. `adapters.js` reads `claude-login.js` lazily because a static import would
  close a cycle through `config/settings.js`.
- `src/runtimes/` — WHERE an engine process runs: `contract.js` (the RuntimeBackend contract),
  `resolve.js` (the one place that builds the RuntimeTarget a turn, a background job and the
  memory reviewer each receive at their OWN spawn), `registry.js` (registers the default container
  backend plus the admin-authenticated `/sudo` host backend; `local.js` remains an unregistered
  daemon-internal spawner kept for direct-runner tests), `host.js` (direct daemon-account spawn) and
  `container/` — the rootless Podman backend: the CLI probe (`podman`, then `docker`), the image
  (expected version + digest over every file in `containers/` + `image-bundle.js`'s digest over
  the `src/` files the build stages, compared with the built image's labels; a missing image fails
  the run closed with the `npm run build:image` remedy, a stale one is flagged and rebuilt on update),
  the lifecycle (create/start/stop, recreate by create-time fingerprint and image ID, leases, the
  idle reaper), exec (session-leader helpers so a later exec can signal the whole tree),
  credentials, the per-channel HOME volume and the mounts, the operator's VS Code lease
  (`npm run vscode -- <channel>`). The operator's terminal and VS Code attach are served by the
  daemon, `src/gateway/terminal-attach.ts` (a socket under the runtime root's `config/`: the
  container brought up as for a turn, its lease, the editor lease and the relayed logins held while
  the helper runs); the helper is `src/gateway/terminal-attach-client.ts`, run by
  `scripts/attach-terminal.ts` (`npm run attach -- <channel> … [-- <command>]`, the *On the gateway
  machine* resume command) and `scripts/open-vscode.mjs`.
- `containers/` — the runtime image: `Containerfile` (`node:24-bookworm-slim`, the `agent` user
  at the daemon's real uid/gid, tini, a root-owned toolchain under `/opt/channelgate`),
  `versions.json` (`imageSpecVersion` + every pin: Claude Code, Codex, `mcp-remote`, `vercel`,
  `supabase`, Playwright + `agent-browser` with Chromium, Python with OpenCV and faster-whisper;
  apt adds `gh`, `git`, `ffmpeg`, `ripgrep`, `psql` and friends) and `bin/` (the POSIX `cg-*`
  helpers: init, exec, probe, signal, sweep, the MCP socket bridge shim; `cg-init` also starts the
  egress forwarder under `CG_EGRESS=proxy`). `scripts/build-image.mjs` stages only the import
  closure of the engine-spawned helpers plus the verbatim socket bridge, egress forwarder and SSH
  ProxyCommand helper — the set declared once in `src/runtimes/container/image-bundle.js` and
  digested into the `cg.image.bundle` label — never the checkout.
- `src/mcp/` — `gateway-server.js` is a thin assembler over `tools/` (one module per family:
  `settings`, `credentials`, `skills`, `schedules`, `chat-replies`, `chat-lists`,
  `conversation-history`, `my-conversations`, `background`, `channel-admin`, `license`,
  `gateway-settings` and the rest), each registering its tools behind the verified capability, and `buildControlPlane` holds
  the control-plane gate table (which calls need an approval card, decided per action or per
  type through `gateByAction` / `gateByType`). A family of operations is ONE tool with an
  `action` argument, built with the action-tool kit `tool-actions.ts` (`actionTool`: a flat
  schema, the strict per-action fields checked before the gate, a per-action audience that
  narrows the listing). `tool-names.ts` is the retired-name table: `RETIRED_TOOLS` maps every
  older name, merged or renamed in 0.7.3, to the call to make now; such a name is never
  registered, listed, executed or translated on any call path — a call by it is refused with
  that replacement named (and audited), and an approval card saved under it
  was translated or closed once by `src/db/retired-tool-cards-migration.ts`
  (`scripts/retired-tool-names.mjs` reports saved texts on an install that still name one).
  Every registration declares WHO the
  tool is listed for — `server.registerTool("name", audience("admin", {…}), handler)`
  (`tool-audience.ts`: `always`, `everyone`, `manager`, `admin`, `dm-owner`) — and the server
  answers `tools/list` with the tools the caller belongs to, read from `ctx.requireAdmin` /
  `ctx.requireManage` when the list is asked for (`toolAudienceFacts`). The audience is derived
  from what the handler and the control-plane gate already enforce and replaces neither: a tool
  that is not listed stays registered and refuses in its own words when called by name. A
  registration without an audience throws; `GATEWAY_TOOL_NAMES` (the settings allow list) stays
  the full list. `socket-server.js` serves it on the
  daemon side over `~/.channelgate/run/mcp.sock` (bind-mounted read-only at `/run/channelgate`, no
  DB mount, no port), `socket-bridge.js` is the container-side stdio↔socket pipe copied into the
  image verbatim, `secret-env-bridge.js` launches credentialed stdio MCPs from a 0600 bundle so a
  secret never rides argv (`remote-secret-bridge.js` was retired in container-secrets P4). In a container the header-bearing
  remotes (Composio token mode, the Make toolbox) are the socket's `remote-mcp` service instead:
  `remote-mcp-registry.js` holds their URL + headers in daemon memory under the capability's jti,
  `remote-relay.js` dials them and relays the tools, so the credential never enters the container.
  `egress-forwarder.js` is the container-side half of the egress proxy (127.0.0.1:3128 → the
  channel's egress socket), copied into the image verbatim like `socket-bridge.js`;
  `egress-connect.js` is the SSH `ProxyCommand` over that forwarder (`CONNECT host:port`).
  `composio-exec.js` is the Composio SCRIPT RELAY (SDK mode only): the socket's `composio-exec`
  service, opened only by a `composio-exec`-scoped capability (`src/gateway/composio-exec-grant.js`
  writes it per turn, signed with the run's Composio workspace), runs app tools for a container
  script with the daemon's organization key, as `identity` `user`/`agent`, an admin's `userId` (a
  current admin in an Admin-mode channel) or a department's `member` (below), with the bundled
  client `gateway-usage/scripts/composio.mjs`. The `member` path admits only the origins
  `origins.ts` marks `departmentReads`, while the author's own work is live, only what
  `composio-read-only.ts` (a pure classifier) calls read only, checks `departmentAuthority` live on
  every request and again right before the call, and audits every use before it and every
  refusal (`department_account_read`, `department_account_refused`).
  `composio-approval.js` is the transport the socket server puts in front of every run's
  Composio connection (both identities, SDK and token mode, container and `/sudo`): the
  membership approval card (`composio-chat-toolkits.ts`) and the refusal of a connection removal
  asked of Composio's own connection tool (`composio-connection-guard.ts`, a pure decision;
  audited as `app_connection_remove_refused`).
- `src/platforms/` — the CHAT-SURFACE layer, to chat platforms what `src/engines/` is to engines.
  `contract.js` (the closed capability spec + fail-closed adapter validation), `registry.js` +
  `adapters.js` + `slack.js`/`googlechat.js`/`msteams.js` (per-platform FACTS: what renders, what
  streams, edit budget, threading, native artifacts, mention syntax, attachment reach,
  `folderName`, `guideDrop`, GA/Beta status, and the optional adapter SERVICES of
  `ADAPTER_SERVICES`, reached through `platformService(id, name)` — see Layering), the card
  model's shared files (`ui-intent.ts`, `ui-plan.ts`, `ui-text.ts`; see the card model above),
  `ids.js` (namespaced conversation ids; Slack's stay
  bare), `format/` (`degrade.js` capability-driven Markdown degradation, `mentions.js` the shared
  matcher, `gchat.js`, `teams.js`), `connector.js` + `notify.js` (`postNotice`/`postDirectMessage`,
  the ONE path unattended posts take), `inbound.js` (the one message shape every transport
  produces), `ingest.js` (gate → authorize → run → answer for the non-Slack surfaces),
  `durable-inbox.js` (SQLite at-least-once intake, resumed after a restart; its statements are
  in `src/gateway/inbound-event-store.ts`), the platform-neutral
  attachment, voice, text-command, reply-session and approval-delivery helpers,
  the shared thread owner and Activity projection (`src/gateway/thread-turn-owner.ts` and
  `thread-turn-view.ts`), saved final replies (`src/gateway/turn-answer.ts`),
  the shared admission and turn skeleton (`src/gateway/message-flow.ts`) and the lifecycle it
  drives for every chat system (`src/gateway/turn-lifecycle.ts`: when the run audit events are
  written, what a failed run becomes — a steer, a stop, a forced exit, a refusal in words
  (`turn-refusal.ts`), a held message, the harness-switch card or a reported error — usage
  banking, the durable delivery and the post-delivery hooks; a chat system supplies typed ports,
  never the sequence),
  the admitted command dispatcher (`src/gateway/chat-feature.ts`), the command registry
  (`src/gateway/commands.ts`: a typed command declared once — names, parser, who may run it, the
  intake paths that serve it, how `/help` lists it there, a handler that returns its answer as
  data each surface words, `src/slack/command-replies.ts` and `src/platforms/command-replies.ts`;
  today `/help`, `/status`, `/tasks`, `/context`, `/compact`,
  `/loop [status|stop]`, `/stop`, `/clear`, `/model`, `/license`, `/effort`, `/harnesses`,
  `/resume`, `/menu`, `/clean`, the admin-only `/delete` (`delete-command.ts`; the deletion is the
  chat system's `deleteThreadMessages` service behind the `threadDelete` capability: Slack's
  whole thread, Teams' and Google Chat's own messages recorded in `platform_own_messages`) and
  every settings-layer command (`setting-commands.ts`),
  with the larger handlers in `runtime-commands.ts` and `session-work-commands.ts`; a new
  command is a `defineCommand` entry there, never a branch in one intake) with the one control-command list every
  transport's routing pattern is derived from (`command-names.ts`, which also lists the names
  Slack's reader tells a typed command from a prompt by: the registry refuses to load when that
  list and the commands it serves on Slack differ), and the shared engine reply
  callbacks for Slack, Teams, Google Chat and voice (`src/gateway/turn-replies.ts`), and the
  one event-to-status reducer (`src/gateway/turn-status.ts`: what an engine event means for the
  status a person sees is decided there once; each surface only words the neutral status).
  Fork settings and the per-child execution journal live in `src/gateway/fork-settings.ts`
  and `fork-batch.ts`; Google Chat and Teams supply native thread operations to
  `src/platforms/channel-forks.ts`. Platform connection state comes from `live.js` (which
  transports are CONNECTED), `manager.js`, `boot.js` (what `server.js` calls). `googlechat/` and
  `msteams/` are the two non-Slack TRANSPORTS (auth, REST client, inbound normalization,
  connector; the Pub/Sub pull loop, or the JWKS-verified webhook at `/api/teams/messages`).
  Setup: `docs/PLATFORMS.md`.
- `src/slack/` — Bolt Socket Mode. `app.js` connects and registers, in a recorded order
  (`test/fixtures/slack-app-registrations.json`), the handlers that live beside it:
  `handlers/*.ts` (messages, reactions, membership, App Home, slash commands with the buttons
  beside them, the file explorer, secrets), `settings-modal/*.ts` (the Settings modal: its
  controls as one ordered route table in `actions.ts`, its view submissions in `views.ts`, its
  save, access, connection and VPN parts), and `ui-actions.ts` (one `app.action(/^cgui:/)` and
  one `app.view(/^cgui:/)` for every card of the card model, drawn by `ui-render.ts`).
  `message-pipeline.js` (Slack intake, durable queue and native delivery for the shared turn
  lifecycle; attachment preparation, thread context, the typed in-thread commands, the runtime
  selection, the thread queue, the run preparation and the reply surface in
  `turn/attachments.ts`, `turn/thread-context.ts`, `turn/in-thread-commands.ts`,
  `turn/runtime-selection.ts`, `turn/queue.ts`, `turn/prepare-run.ts` and `turn/reply-surface.ts`) with `message-normalize.js`, `download.js` (`uploads/<thread>/…`),
  `util.js` (dedupe, the per-thread run queue) and `members.js`; `progress.js` (assistant status,
  the timeline card, the heartbeat, the streamed answer), `deliver.js` (Slack's rendering for
  the unattended delivery path in `src/platforms/deliver.ts`), `footer.js` (stats + Resume / Files / Secrets / Settings / file buttons),
  `format.js` (mrkdwn), `manager.js` (live connect); the native bot-token artifacts `charts.js`,
  `tables.js`, `lists.js`, `upload.js`, `read.js`; the modals `channel-settings.js` (runtime, MCP,
  skills, secrets, access tabs), `secret-explorer.js` (list and write, never read),
  `file-explorer.js`, `model-wizard.js` (`/model`); and Slack's part of the shared cards
  `approvals.js`, `busy-thread-choice.js` (Added to queue / Steer / Cancel) and
  `engine-switch-choice.js` (posting and repainting only: the cards and decisions are the core's).
  `slash-commands.ts` is the one list of the registered slash commands: `/help` is built from
  it and a test holds it to `slack-app-manifest.json` and to the handlers.
- `src/web/` + `public/` + `ui/` — the admin API and the two dashboards (admin and Activity).
  `app.js` mounts the public
  self-authenticating routes (Teams webhook, `/approve/<token>`, `/mcp/skills`, the GitHub webhook)
  ahead of the admin auth stack; `routes/admin.js` is an aggregator over `routes/{settings,
  observability, approvals, schedules, channels, users, skills}.js`, with `routes/runs.js` (the run
  API) and `routes/approve.js` mounted separately. `secrets.js` is the name-resolved allowlist
  behind `POST /api/secrets/reveal` (in `routes/settings.js`); `security.js` holds scrypt password
  hashing, the Host/Origin (DNS-rebinding) guard, the SSRF check over `ip-policy.js`, path
  containment and the login limiter; `auth.js` (admin session + the run-API key, an admin
  credential scoped to `/api/runs`);
  `file-editor.js` / `file-download.js` / `file-upload.js` (one-time grant URLs → per-editor
  cookies, re-authorized on every request); `admin-assets.ts` and `calls-view-assets.ts`
  (versioned browser assets with the previous release retained); `skills-mcp.js`; the settings
  doors `settings-api.ts`, `admin-runtime-door.ts`, `admin-posture-door.ts`,
  `admin-config-door.ts`, `gateway-settings-schema.ts` and `settings-write.ts` (see the settings
  layer and `src/config/`).
  **Dashboard pages are release pages.** Their TypeScript sources are under `ui/`: the kit
  (`ui/kit/`: `definePage` / `mountPage`, resources, patching, actions, the release watcher),
  shared views (`ui/views/`), the admin pages (`ui/admin-pages/<view>.ts` + `<view>.page.json`),
  the Activity pages and chrome (`ui/activity/`), and the response contracts both sides
  type-check against (`ui/contracts/`, the only `ui/` path `src/` may import, as `import type`).
  `npm run build:ui` (`scripts/build-ui.ts`) writes the committed release under `public/ui/`:
  each module, the hand-written stylesheets beside them and `public/ui/release.json` (pages,
  styles, file hashes, the security epoch of `ui/security.json`). The server serves it at
  `/ui/<rev>/` with no session (`src/web/ui-assets.ts`), every byte read from verified Git
  objects of the ANCHOR commit (`dashboard-release.ts` + `git-objects.ts`), never from the
  working tree a channel's container may write; `ui-contract.ts` is what the server promises a
  release (page names, feature gates, the page API version), `ui-headers.ts` how an open tab
  learns of a newer or revoked release, `activity-shell.ts` + `activity-boot.ts` the one
  server-rendered Activity page, and `static-files.ts` the fonts and images still read from
  `public/`. The admin dashboard's shell is `public/app.js` (with `index.html`): it mounts each
  release page into its section and hands the pages that need the shell's own state their host
  through `RELEASE_PAGE_HOSTS`. The older `public/admin-*.js` modules and `ui/admin/` (built by
  `npm run build:admin`) take no new files; once a page's release version shipped, its legacy
  module is frozen in `scripts/ui-legacy-baseline.json`. The older Activity page
  (`src/web/activity-page.js` and the modules it draws, the fallback when no release can be
  served) and the legacy automation board are frozen there, so new dashboard behaviour is built
  in `ui/` only.
  `scripts/static-ui-boundary.mjs` (part
  of `npm run check:static`) holds the boundary: relative imports only, no HTML injection, no
  browser storage, no chat system's name in a release source.
  A change of release sources, their built modules, stylesheets, page declarations and the
  project records only is a DASHBOARD-ONLY release: `src/gateway/dashboard-diff.ts` is the
  updater's classifier (Node built-ins and git only, so `scripts/update-runner.mjs` can load it),
  `dashboard-update.ts` builds and publishes it by pinning the new anchor without a restart, and
  `node scripts/check-ui-only.mjs <base>` answers the same question for a landing. Anything else
  is a restart release.
- `src/ee/` — the **proprietary, source-visible** licensing plane (`LICENSE-EE.md`): `license.js`
  (key storage, Ed25519-verified platform responses, the state machine), `tiers.js`, `limits.js`
  (`licenseAdmission()`: conversation admission + the monthly per-conversation message cap, the
  usage report), `composio-*.js` (the Enterprise Composio SDK sessions), `update-entitlement.js`.
- `src/util/` — `redact.js` (the secret redactor for replies, streams and job output),
  `bounded-bytes.js` (inbound byte caps), `semaphore.js` (the global run slots), `proc.js`
  (process-group kills), `process-outcome.js` (human descriptions of exits), `logger.js` (the
  `events` table), `timezone.js` (daemon-local time vs UTC containers), `cron.js`, `keyed-lock.js`,
  `singleton.js`, `drops.js`, `tail.js`.
- `scripts/` — install and service (`install.sh`, `install-systemd.sh`, `install-ssh-access.sh` +
  `cg-ssh-attach.mjs` + `cg-ssh-authorized-keys`, `install-whisper.mjs`),
  updates (`update.sh` → `update-runner.mjs`), backup and restore (`backup-config.sh`,
  `restore-config.sh`, `restore-drill.sh`, `runtime-maintenance.mjs`), the image
  (`build-image.mjs`), the checks (`run-tests.mjs`, `static-check.mjs` + `static-secret-writes.mjs`
  — no secret-resolver value written under an artifact dir; `static-layer-imports.mjs` — no
  import of a chat system from outside it, zero-tolerance;
  `static-guard-rails.mjs` + `guard-rail-baseline.json` — the five zero-tolerance checks and the
  two file lists that only shrink; `static-ui-boundary.mjs` + `ui-legacy-baseline.json` and
  `check-ui-release.mjs` — the dashboard release's boundary and validity,
  `secret-scan.mjs`,
  `security-coverage.mjs`, `check-dco.mjs`), the dashboards (`build-ui.ts` → `npm run build:ui`,
  `build-admin.ts` → `npm run build:admin`, `check-ui-only.mjs`, `run-browser-tests.ts`, and
  `browser-pass.ts`, a read-only pass over every dashboard page in a real browser), the operator
  report `retired-tool-names.mjs`, the operator's settings command `settings.ts`
  (`npm run settings`), the nightly CLI canaries, release
  (`release-artifacts.mjs`, `check-release-candidate.mjs`, `reviewed-artifact-fixtures.json`),
  the landing lock (`with-landing-lock.mjs`, a Git ref with liveness checks) and the one-time
  migrations: `migrate-channelgate.mjs` (the pre-rename layout move `server.js` runs first at
  boot and never fails the boot on; `--dry-run`, `--repath --from <old> --to <new>`, `--verify`),
  `migrate-workspace.mjs`, `migrate-skills-manager.mjs`.
- `test/` — a flat directory of `*.test.js` and `*.test.ts` files run by `scripts/run-tests.mjs` (never a bare
  glob), `helpers.js` (`ensureTestEnv()` pins a scratch runtime root — call it before importing
  anything that opens the database; it also makes Codex model discovery fail in the test
  process, so a test offers the model lists the registry ships and never this machine's own
  account's; the runner fails if a test touched the real home),
  `fixtures/` (fake engines, plugins, a fake runtime backend), and two `*.live.test.js` files that
  self-skip unless `CG_LIVE_CONTAINER=1` / `CG_LIVE_PLUGIN_CONTAINER=1`. The page tests that
  drive a real Chromium are gated on `CG_BROWSER_MODULE` and skip in `npm test`:
  `npm run test:browser` (`scripts/run-browser-tests.ts`, and the `browser` job in CI) finds
  Playwright and Chromium and runs them, and fails when it finds none.
- `~/.channelgate/` — the runtime root (`gateway.db`, `config/` (with `egress-ca/` and the
  operator's `settings/control.sock`),
  `channels/<platform>/<slug>/` metadata mirrors, `logs/`, `run/mcp.sock` + `run/egress-ca.pem`
  (the trust bundle), `eg/<12 hex>/egress.sock` (per-channel egress sockets), `run-tmp/`,
  `engine-state/`, `clean-workspaces/`,
  `skill-backups/`, backups, update state). `~/ChannelGate/<platform>/<slug>/` — the visible work
  folders (or a per-channel custom path), with the hidden `.runtime/<platform>/<slug>` artifact
  tree beside them. The `<platform>` component is the adapter's `folderName` fact (`slack` /
  `teams` / `google-chat`) through `platformFolderName()`, never a literal; an unknown or missing
  platform is Slack's. None of it is in the repo.

## Config model (single source of truth)

Operational data lives in **one SQLite database**, `~/.channelgate/gateway.db` (built-in
`node:sqlite`, WAL). The daemon serves the control MCP in-process (one instance per socket
connection); the stdio-child entry of the same server opens the database concurrently, which
SQLite locking makes safe (the old shared JSON files were not). All access goes through `src/db/`
and the store modules; a container never sees the file, and a run reads gateway state only
through the control MCP.

- **To evolve the schema, append a new migration, never edit an old one.** `git pull` + restart
  auto-applies pending migrations on any machine.
- Tables: identity and conversations (`users`, `departments`, `department_members`, `channels`, `channel_meta`, `channel_meta_version`, `sessions`,
  `thread_overrides`, `conversation_reply_sessions`, `platform_own_messages`, `session_skill_offers`, `active_runs`, `stopped_turns`,
  `inbound_events`, `teams_graph_subscriptions`); automation (`schedules`, `acks`,
  `followup_threads`, `followup_done`, `followup_digest_messages`, `bg_jobs`, `api_jobs`, `api_conversations`, `schedule_runs`,
  `roi_assignments`);
  approvals and questions (`approval_requests`, `approval_link_tokens`, `question_requests`); SSH
  access (`ssh_keys`, `ssh_sessions`); skills (`skills`, `skill_revisions`,
  `skill_revision_files`, `skill_sources`, `skill_templates`, `skill_usage`, `skill_proposals`,
  `skill_access_tokens`); Composio SDK (`composio_sessions`); licensing (`license_usage`);
  dashboard data (`usage`, `usage_components`, `usage_requests`, `usage_repair_batches`,
  `events` — typed, indexed columns for day/week/month/channel/user rollups); system telemetry
  (`system_health_resources`, `system_health_storage`, `system_health_hardware`, `system_health_changes`); plus `_meta`
  (key/value, created at open). Config-shaped rows
  (`channel_meta`, `users`, `bg_jobs`) keep their full record in a JSON `data` blob so every field
  survives without a migration; `dead-fields.js` strips retired fields on write.

Config that stays as **files** (read wholesale / bootstrap, hand-editable):
- `~/.channelgate/config/settings.json` — UI-managed daemon settings (platform tokens, engine
  defaults, container runtime, license key). Gitignored; **overrides `.env`** (copied into
  `process.env` at boot and on save). Slack and the other transports can be (re)connected live
  via the managers — no process restart.
- `~/.channelgate/config/mcp-catalog.json` — the admin-curated MCP server catalog.
- `~/.channelgate/config/gateway-usage/` — per-file overrides of the `gateway-usage` skill.
- `~/.channelgate/channels/<platform>/<slug>/.claude/settings.json` — the per-channel lockdown
  contract Claude Code itself reads (must be a file): tool permissions, the MCP allowlist,
  memory-off and the Stop hook. No `sandbox` block — the container is the ordinary-run boundary;
  a sudo-host turn is explicitly outside it.
- `containers/versions.json` — the image contract: the spec version and every toolchain pin
  (`docs/COMPATIBILITY.md`; the nightly canaries read the same file).

## Non-negotiable rules

- **Confinement is the product, and the container is the default boundary.** Every ordinary turn —
  foreground, background job, schedule, API run, memory review — runs inside the channel's
  selected author container (rootless Podman, image-shipped toolchain, `--cap-drop ALL`, no `sudo`): a per-channel HOME
  volume at `/home/agent` (engine sessions, CLI logins, installed tools) and, bind-mounted at
  their identical absolute paths, ONLY the channel's work folder, its clean workspace, its
  artifact dir (`~/ChannelGate/.runtime/<platform>/<slug>`, which also backs `/tmp` and
  `/var/tmp`) and the channel's admin-declared **additional folders** (`meta.extraFolders`,
  `src/gateway/extra-folders.js`: each an existing real directory inside the allowlisted root
  that is none of the daemon's own trees — any conversation folder is allowed, another channel's
  default folder included, as the admin's explicit sharing decision — never overlapping the work
  folder or each other, read-write or read-only,
  re-checked at every spawn and failing the spawn closed when it no longer passes; a symlink is
  never what decides a mount — the daemon stores and mounts the link's real target), plus the
  read-only control socket, the channel's OWN read-only egress socket
  directory and the CA trust bundle. Nothing else exists on that side: no host home,
  no gateway root, no `gateway.db`, no other channel's folder or egress socket, no daemon checkout,
  no operator `~/.claude`/`~/.codex`. Every container runs with `--network none`: its only way out
  is the daemon's egress proxy (`src/gateway/egress/`) over that per-channel socket, whose PATH is
  the channel identity. The per-channel *Allow network* switch (`allowNetwork`) is the proxy's live
  policy — off admits only the engine endpoints and the channel's selected remote MCPs, on admits
  public destinations, private/loopback/metadata addresses are always refused, and the gateway's
  own address answers a channel for public file links only (`self-destination.ts`) — and is also
  checked against the engine's declared `networkModes` (Codex read mode refuses network on its
  own); there is no per-domain allow-list. A proxy-mode container holds no
  ruled secret and no Claude login: it holds placeholders the proxy swaps for real values only on
  their declared hosts and only while the channel has live work (`NETWORK_POLICY_ENFORCED = true`,
  asked per target through `networkEnforcedFor`). Two operator/admin escapes make the switch
  advisory again and are reported as such everywhere: the gateway-wide LEGACY
  `containerEgressMode = "bridge"` (the open bridge and raw secret values) and a channel's
  admin-set `rawNetwork` (the bridge beside the proxy). A proxy that cannot start never opens the
  bridge: proxy-mode runs fail closed with the remedy. Every channel folder still gets the lockdown file
  (`autoMemoryEnabled:false`, `autoDreamEnabled:false`, curated `permissions.allow`, the MCP
  allowlist, the Stop hook) — it carries POLICY, never a `sandbox` block, and nothing a run can
  do changes what its container mounts. The one process-boundary escape hatch is typed Slack
  `/sudo`, scoped to exactly one thread: only a current organization admin can enable or disable it,
  every sender and background launch is re-authorized as an admin, non-admin messages are rejected
  before hydration or process spawn, and the resolved engine runs directly as the daemon OS user
  with its host filesystem, processes, HOME, commands and network. The flag is a thread posture,
  never reusable authority; stored channel metadata and run-API overrides cannot select the host.
  A request asked through an intermediary (a delegated origin: `my_conversations` `send`, a voice
  call's task) is NEVER run in a sudo thread, whoever asked: the conversation service refuses it
  before anything is posted or queued, and the run core refuses it again before the runtime is
  resolved — a refusal, never a quiet move to the container (`src/gateway/delegated-sudo.ts`).
  Turning it off restores the container, and native session state is carried across the boundary
  when possible. Admin channels otherwise run in containers too: the admin author's live turn adds the bypass flag, and the work folder is
  mounted read-write like any other's — so an admin channel whose work folder is a host directory
  (the gateway's own checkout, say) hands that directory, and only that directory, to its
  container, everything in it included. That is the intended trust model for admin channels; put
  nothing in such a folder that the channel must not see. The one operator-chosen widening is the
  gateway-wide *Admin channels can access the host home* switch (Settings → Container runtime,
  `containerFullAccessHome`, OFF by default): only a currently authorized organization admin's
  run in an Admin-mode channel gets the daemon user's WHOLE home read-write at its identical
  path — other channel folders, repositories, the gateway runtime root, `gateway.db` and
  metadata — with the container engine's storage and the gateway's OWN credential stores masked
  (`src/runtimes/container/operator-home-masks.ts`): the runtime root's `config/`,
  `engine-state/`, `update-backups/`, `run-tmp/` and `.backup-key`, the daemon's `.env` and
  `service.env`, the operator's Claude `.credentials.json` and Codex `auth.json`, and, where they
  exist, Antigravity's sign-in token file (`~/.gemini/antigravity-cli/antigravity-oauth-token`),
  `~/.config/antigravity/` and global `~/.gemini/config/mcp_config.json` and gcloud's
  `credentials.db`, `access_tokens.db`, `application_default_credentials.json` and
  `legacy_credentials/` (their session histories and configurations stay visible). Each is resolved from the live configuration
  (`CHANNELGATE_DIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `CLOUDSDK_CONFIG`) and masked only when it exists inside the
  home — a tmpfs over a directory, a read-only `/dev/null` bind over a file, and for the two
  login files (replaced by rename on every refresh) a tmpfs over their directory with its other
  entries bound back — and `ensureUp` rebuilds a running container whose mask a host-side rename
  detached. Non-admin members use a separate project
  container, retain Worker with the selected Auto/Lean options, and cannot read the operator
  home, other channels or admin engine histories. The daemon checks the author's current role
  when resolving each foreground or background spawn; metadata, prompt text and a stored job's
  claimed role cannot grant a mount. Admins retain the legacy container/HOME/artifact lane;
  project authors use a fresh `cgp2-` container, HOME and temporary volumes and a separate
  `.runtime-project-v2/<platform>/<slug>` artifact root. The project and clean workspace remain
  shared, so files deliberately stored there are visible to admitted authors. Lane changes start fresh engine sessions and
  do not transfer admin history. Memory reviews always use the project lane. The switch remains
  boolean, part of create-time reconciliation, and unavailable through MCP tools.
- **Secrets never ride a listing response.** `/api/settings`, `/api/channels`, `/api/users` and the
  channel-meta PUT return `has*`/`last4` ONLY. A value is fetched one at a time from
  `POST /api/secrets/reveal`, which re-checks the admin password even for a valid session and
  audit-logs what was revealed (never the value). New secret fields go in the `src/web/secrets.js`
  allowlist — resolved by NAME with own-property checks, so it can never become "read any config
  key". The admin password is stored as a scrypt hash and is deliberately not revealable.
- **A run is never killed for being quiet, and never capped by runtime.** Reaching the inactivity
  window makes the watchdog probe whether the engine PROCESS still exists and, if it does, REPORT
  the wait to the user and keep going. A turn ends only on a vanished process or the absolute
  `CG_MAX_SILENCE` budget. `COMMAND_TIMEOUT` = how often a quiet turn reports itself, NOT when it
  dies (both are read per turn, in the posture stage `src/gateway/run-stages/posture.ts`). Every runner goes through `createStallWatchdog`;
  none keeps its own timer. Progress is STDOUT: engine stderr is commentary (retry/backoff/sign-in
  chatter) that records liveness but never resets the silence budget, or a wedged-but-chatty
  process becomes immortal — liveness is the pid probe's job. A turn that dies for ANY
  classifiable reason says which one: a wedged turn's buffered stderr is classified on the way
  out, and a credential failure it names before a tool has run is replay-safe, so it fails over
  instead of dead-ending.
- **The user must always be able to tell a run is alive.** Long turns carry a ticking heartbeat row
  (elapsed + last activity + running subagents), quiet stretches say "still connected", and both
  queues (global run slots, per-thread) report position. Any new waiting state must announce
  itself — silence that looks like death is the bug this exists to prevent.
- **A pinned runtime is never traded away.** Cross-engine failover exists so a DEFAULT never
  strands a thread. Owner-approved exception: Antigravity (Beta) may be a conversation or thread
  default with NO cross-harness failover (it has no edge in the graph); its failure that no other
  Antigravity license of the selection takes over ends with Antigravity's own error plus the
  manual-switch hint, default or pin alike. When the user pinned this thread's harness/model by hand (`/model` → "just this
  thread", a `claude`/`codex` directive, or a per-run API override), the turn fails with the
  harness's OWN error plus the manual-switch hint instead of being quietly answered by the other
  engine. The same holds for a pinned MODEL: no automatic recovery step (the retry on the gateway
  default, a capacity continuation, a skill's preferred model, a license of the selection or a
  stand-in for a switched-off one) runs the turn on another model — one rule,
  `mayRunOnModel` in `src/gateway/run-attempts/failover.ts`. Another license of the same harness
  that serves the same model may still answer. The hint is one sentence for every chat system
  (`src/gateway/runtime-switch-hint.ts`). Channel and gateway defaults are not pins.
  Owner-approved exception (2026-12-19): a model the gateway RETIRED (`src/engines/retired-models.ts`,
  one replacement per old id) reads as its successor wherever it is stored — a thread pin
  included — so the pin itself names the successor; the thread is told once. A provider
  license's own model ids are never rewritten. Retiring a model is a table entry, never a
  recovery step.
- **Composio identities stay distinct.** Inject the active author's personal token as
  `composio-user` and, independently, the channel's own token as `composio-agent`. There is no
  organization-wide Composio token and no fallback between the two (a channel without a token has
  no `composio-agent`; a DM gets only `composio-user`). A channel folder
  never stores either token in plain settings. "My account" means `composio-user`; "your/channel
  account" means `composio-agent` — pronouns name these LOGICAL identities, so a matching service
  owner never authorizes substitution and never blocks the identity the requester explicitly asked
  for. Reads/searches may use either or both unless the user restricts
  the account or scope. Writes/sends/state changes require the intended identity and connected
  account; reuse established choices and clarify only unresolved mutation identity. Independent
  authorized reads can continue while that clarification is pending.
  **One owner-approved exception (2026-12-12): a department's manager READS its people's
  accounts.** A trusted principal who manages a department right now may, in any conversation,
  run READ-ONLY app tools on the Composio identity of a person in that department — only through
  the Composio script relay's `member` selector in SDK mode (`src/mcp/composio-exec.js`), never as
  an MCP identity, a session, the Workbench or file staging. Only from a run whose SIGNED origin
  has the `departmentReads` fact (`src/gateway/origins.ts`, an allow-list: the person's own
  Slack, Teams or Google Chat turn, its restart `recovery`, their own `schedule` — loop ticks
  included — or `background_agent`); every run API origin (channel token or organization key),
  agent mail, a delegated or voice request, a continuation, an SSH session, an automated
  chat-system turn, a diagnosis and the memory review are refused, and their grants do not
  mention the path. Only while the author's OWN work is live in the conversation and nobody
  else's is (the egress liveness registry). Read only is the classifier
  `src/mcp/composio-read-only.ts` (connector tag `readOnlyHint`, no write hint, then a second
  filter by name: no write verb or run-together write stem, no meta, query or pass-through tool)
  and fails closed; the version that runs is the one classified. `departmentAuthority` is read
  live on every request and again right before the call; the same-person and account-ownership
  rules still apply. The people are not told; every use is audited BEFORE it happens (no row, no
  read) and refused attempts are audited, throttled. Nothing else relaxes this rule.
- **Composio is the only external Slack MCP.** There is NO hosted per-user Slack MCP and no
  `connect_slack`/`xoxp` OAuth (removed). Slack actions beyond the gateway's own bot tools —
  cross-channel search, sending elsewhere, scheduled sends, canvases, reactions — go through the
  **Slack toolkit inside Composio** (acting as the explicitly selected personal or shared
  account). The gateway's own bot-token Slack tools (Slack Lists, and the Slack connector behind
  `post_chart`, `post_table`, `upload_snippet`, `compose_reply`, `conversation_history`,
  `conversation_download_file` and `share_file`) act as the BOT and MUST stay hard-scoped to the
  current channel id, never an arbitrary one.
- **Platform capabilities are declared once and fail closed.** Every difference between chat
  surfaces (tables, headings, images, streaming, ephemeral messages, threads, native charts/Lists,
  attachment reach) lives in the adapter's capability descriptor in `src/platforms/`, and is read
  through `platformSupports()` / `capabilitiesFor()` — never by comparing a platform id to a
  literal. An undeclared capability resolves to the LEAST capable value, an unknown capability KEY
  throws, and an unknown/missing platform on a stored record resolves to Slack (every row written
  before multi-platform support is a Slack row). Reply formatting is degraded on the way OUT by
  `format/degrade.js`, not by teaching the model a per-surface dialect; each formatter re-proves
  the control-sequence escaping contract for its own platform. Unattended posts go through
  `postNotice`/`postDirectMessage`, and a platform whose transport is not wired gets a connector
  that THROWS on write — a silent no-op would look like a delivered answer to the scheduler.
- **Layering: a feature lives once in the core, and a chat system is a leaf.** The flow is chat
  system → gateway core → engine → reply. Slack (`src/slack/`), Google Chat
  (`src/platforms/googlechat/`) and Teams (`src/platforms/msteams/`) only turn their events into
  the shared message shape on the way in and render replies on the way out. A feature (a command,
  a tool, a card's decision, a schedule, a conversation operation) is ONE module in the core that
  every chat system and every engine reaches the same way. The core reaches a chat system only
  through `src/platforms/`: the adapter's capabilities, `postNotice`/`postDirectMessage`, the
  conversation surface, the shared message flow, and the adapter SERVICES: a function the core
  needs from one chat system (a workspace access check, a question form, an admin router, native
  code channels) is declared once in `ADAPTER_SERVICES` (`src/platforms/contract.js`), implemented
  on each adapter that offers it, and called through `platformService(id, name)`
  (`src/platforms/registry.js`), which refuses in words where a chat system lacks it — never an
  import of the chat system's folder. Nothing outside a chat system's folder imports it, and no
  chat system imports another. `npm run check:static` enforces this
  (`scripts/static-layer-imports.mjs`) with zero tolerance: every import that crossed the line
  when the rule was adopted has moved behind `src/platforms/`, the check keeps no baseline file
  (and `scripts/guard-rail-baseline.json` records no crossing either), so any new one fails and
  there is nothing to add it to. The only files that may
  import every chat system are the rule's `WIRING` list — the process entry (`src/server.js`),
  the transport boot (`src/platforms/boot.js`) and the conversation-surface registration
  (`src/platforms/conversation-surface.ts`); adding one needs a stated reason in the pull request.
- **Guard rails: five checks at zero, two file lists that only shrink.** `npm run check:static`
  also runs `scripts/static-guard-rails.mjs`. Five checks are **zero-tolerance** (all at zero
  since 0.7.3): nothing is recorded for them, every site fails, `scripts/guard-rail-baseline.json`
  holds no entry for them, a hand-added record is refused, and `--prune` writes none. The only
  exemptions are the folders and files each check names below, in the script, with a reason.
  The two file lists are recorded in `scripts/guard-rail-baseline.json`: a file that is not on
  its list fails, and so does a record with no file behind it, until it is removed with
  `node scripts/static-guard-rails.mjs --prune`, which never adds a file. Adding one is a hand
  edit that needs a stated reason in the pull request. When you touch a listed file, take it off
  its list rather than hold it.
  - **Chat-system names** (`platformLiterals`, 55 at adoption, zero-tolerance): a comparison of
    a value with `"slack"`, `"msteams"` or `"googlechat"` (`===`, `!==`, `==`, `!=`, a `case`
    label) anywhere in `src/` outside the three chat folders and the descriptor files
    `src/platforms/{slack,msteams,googlechat,adapters,registry,contract,ids}`. Declare the
    difference as a capability and read it through `platformSupports()` / `capabilitiesFor()`,
    or as an adapter service (see Layering above).
  - **Harness names** (`harnessLiterals`, 59 at adoption, zero-tolerance): the same comparisons
    with `"claude"`, `"codex"` or `"qwen"`, an adapter's `cli` or `modelFamily` compared with one
    included, anywhere in `src/` outside `src/engines/` and `src/db/migrations.js`, and in the
    dashboard sources: `ui/` and the hand-written files under `public/` (the generated copies —
    all of `public/ui/` and the `public/<name>.js` that `npm run build:admin` writes from
    `ui/admin/` — are skipped; their sources are scanned). The migrations are exempt by name
    (`HARNESS_EXEMPT_FILES`) because they are append-only and one rewrites stored historical
    engine ids. Put the difference on the adapter's manifest and read the
    fact. A table keyed by harness id outside `src/engines/` (`SESSION_LOCATORS`,
    `MCP_LISTERS`, `HARNESS_USAGE_SOURCES`, `SUBSCRIPTION_PROVIDERS`) must be complete over
    the registry's harness ids, with a test that says so, so a new harness cannot fall
    through it silently.
  - **SQL placement** (`sqlPrepare`, 75 at adoption, zero-tolerance): a `.prepare(` call in
    `src/slack/`, `src/platforms/msteams/`, `src/platforms/googlechat/`, `src/web/` or
    `src/mcp/`. A chat system and a front door reach data through a store module (the row
    stores under "Where things live").
  - **Native card markup** (`nativeCardLiterals`, 15 at adoption, zero-tolerance): a Block Kit
    action id key or block/element type, an Adaptive Card's `"AdaptiveCard"` / `"Action.*"`
    string, or a Cards v2 button list, click or selection input key anywhere in `src/`
    outside the three chat folders and the card renderers (`ui-render.*`). Describe a card once
    with `uiCard` (`src/platforms/ui-intent.ts`) and hand it to `postNotice({ text, ui })` or a
    connector's `renderUi` / `updateUi`; each chat system renders it.
  - **Host git** (`hostGitSpawns`, 0 at adoption on 2026-12-14, zero-tolerance): a child process
    started with `git` (`execFile` / `spawn` / `exec`, their sync and promisified forms and local
    aliases, or a shell string beginning `git `) anywhere in `src/` or in the scripts the daemon
    runs (`DAEMON_SCRIPTS`: `scripts/update-runner.mjs`, `update-launcher.mjs`,
    `with-landing-lock.mjs`) outside `src/gateway/safe-git.ts`. The one exemption is
    `src/gateway/ssh-statusline.js`, which runs inside the container. Run git through the helper.
  - **JavaScript files** (`javascriptFiles`, 552 at adoption): a `.js`, `.mjs` or `.cjs` file
    under `src/` that is not on the recorded list. New source is TypeScript; converting or
    deleting a recorded file means pruning its entry.
  - **SQL in core files** (`sqlCoreFiles`, 52 files at adoption): a file anywhere under `src/`
    that holds a `.prepare(` call and is not a store — not named `*-store.ts` / `*-store.js`,
    not under `src/db/`, and not one of the long-standing storage modules the script lists with
    a reason each (`STORAGE_MODULES`: `src/config/{store,schedules,acks,activity-passkeys}.js`,
    `src/gateway/approval-link-tokens.js`, `src/util/logger.js`). The record is a list of
    files, not of statements: a new file with SQL fails, and a recorded file leaves the list
    (prune) when its last statement has moved into a `<module>-store.ts` next to it. Adding a
    file to `STORAGE_MODULES` needs the same stated reason as adding a file to a list.
- **A channel's secrets are write-only and never leave the channel.** Per-channel environment
  secrets (`src/config/channel-env.js`) are what let one conversation act as its own Supabase or
  Vercel account instead of sharing the host's single login. Every surface returns name + provider
  + last4 + who/when and NOTHING else — no reveal path, not even for admins, and deliberately not
  in the `src/web/secrets.js` allowlist, whose named-getter shape is what stops it becoming "read
  any config key". Names are validated against the reserved prefixes and names on write AND
  re-filtered at the runner boundary (`safeSpawnEnv` from `channel-env.js`, applied inside
  `buildClaudeEnv`/`buildCodexEnv`), because an arbitrary name is code execution (`LD_PRELOAD`,
  `NODE_OPTIONS`, `PATH`) or identity hijack (`ANTHROPIC_BASE_URL`), and `extra` deliberately
  beats everything inherited. A rotated value must retire the warm process (the digest is in the
  pool fingerprint), a background job resolves at ITS own spawn because it outlives the run, and
  values are redacted out of replies, the live stream, and job output — write-only in the UI is
  not write-only at runtime: a run's process can read its own environment, and every attempt is
  told the injected NAMES so it can use them without printing them. In a proxy-mode container a
  secret with an egress rule (`src/gateway/egress/catalog-rules.js`, or the entry's own "used on
  hosts") is only its PLACEHOLDER — stable per scope/channel/owner/name, swapped for the live value
  by the proxy on the declared hosts — so rotation no longer needs to retire anything; the
  redactor still carries every REAL value — and every placeholder, so a hidden secret reads
  `[REDACTED]` in whichever form the process held it. A secret with NO known or declared destination is decided
  by its kind (`secretExposure` in `catalog-rules.js`): a web-API-looking one is HIDDEN — a
  placeholder swapped in a credential-like header or query parameter, but only on servers an admin APPROVED for
  that secret (`approvedHosts` on its entry); its first request to any other server is refused with
  a 403 while a durable admin-only approval card is posted in the live thread
  (`src/gateway/secret-host-approvals.js`), never swapped into the engines' own APIs — while a
  password, connection string, signing key or configuration value stays READABLE: raw and listed
  unprotected (withheld under `containerEgressSecretsStrict` — on for new installs, pinned off at boot for installs that predate it; `list_credentials` with type `secret` reports each such name as a finding). `change_credential` (type `secret`) forces hidden or readable with `mode`; with `allow_host` (admin) it approves a server without a card. Every spawn site resolves through
  `resolveEgressRunEnv`, never `resolveRunEnv` directly.
- **The gateway uses the operator's own Claude login, and never copies a credential file.** Which
  login answers a turn is decided ONLY by `src/gateway/claude-login.js`; no other module may stat,
  read, link or copy a `.credentials.json`. Claude Code writes that file by RENAME and rotates the
  refresh token on every refresh, so any second copy that refreshes logs the first one out — that is
  exactly how the gateway's own engine-home copy silently expired while the operator stayed signed
  in. A run receives a RELAY of the resolved login's ACCESS token instead, gateway-owned and
  applied last in the child env so a channel secret cannot displace it — and in a proxy-mode
  container not even that: the channel's relay PLACEHOLDER (`containerClaudeCredential`), which
  the egress proxy swaps for the current access token on `api.anthropic.com` only. A turn with no resolvable
  login fails closed with the remedy named when Claude is the selected engine; a missing optional
  child login does not block Codex or Qwen. Before every proxy-mode container turn,
  `nested-claude-login.js` prepares a private HOME env file containing only channel-bound relay
  placeholders and the nested CLI launcher — in a channel whose approved harnesses leave the
  license `claude` out, only a line saying so, and the proxy refuses that login's placeholder for
  the channel (`gatewayClaudeApprovedIn`), as an SSH session and the editor attach do. The proxy asks
  the same of EVERY engine login and provider key it swaps — each relay names its license
  (`relayLicenseOf` in `src/gateway/egress/catalog-rules.js`, asked by `relayApprovedIn` in
  `src/gateway/egress/grants.js`) — and closes
  an open WebSocket whose swapped login stops resolving. Qwen's main CLI bypasses that launcher; nested
  `claude` clears inherited provider settings before loading the Anthropic relay. API-key child
  logins also use destination-bound relay grants, and so does the gateway-managed main process of
  an install that authenticates with the daemon's own `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`:
  where the proxy is the container's only way out, both harnesses' environments carry the
  channel's relay placeholder under that name, never the key
  (`src/runtimes/container/engine-key-env.ts`; the legacy bridge mode, a raw-network channel and
  a key for a custom `ANTHROPIC_BASE_URL` keep the key). A new consumer
  asks the resolver; it never adds a second notion of "the login". The ONE login file the gateway
  writes is an interactive SSH session's (`src/gateway/ssh-session.js`): an ACCESS-ONLY
  `.credentials.json` in the channel's config dir — the relayed token, its expiry and plan facts,
  never a refresh token, so it can rotate nothing — plus the operator's account record, both
  written through the relay, refreshed with it, and removed when the channel's last session ends.
  Claude Code labels a token in the environment "Claude API" and hides the plan, the usage windows
  and the plan's default model; only a file login shows them, which is what a developer in a
  terminal needs to see. Codex is the twin (`src/gateway/codex-token-relay.js`): behind the egress
  proxy a container never mounts the operator's `auth.json`; the runner writes an ACCESS-ONLY
  `auth.json` into the channel's HOME volume before every Codex run (and an SSH session) whose
  access token is the channel's relay placeholder in JWT shape — the real claims, `cgph_r…` as the
  signature — and whose refresh token is empty, the proxy swaps the WHOLE token on the OpenAI/ChatGPT
  hosts only, and the daemon renews the real login with a cheap ephemeral `codex exec` in the
  login's own `CODEX_HOME`. It is written by rename, never through a mount. Only the legacy bridge
  mode and an API-key login keep the shared read-write file mount.
- **Only admins get `--dangerously-skip-permissions`** (Codex: `--dangerously-bypass-approvals-and-sandbox`),
  and only in an Admin-mode channel: a live foreground turn by an author who is an organization
  admin at that spawn, on any chat system (Slack, Microsoft Teams, Google Chat — who is an admin
  is decided only by the gateway's own user records), or a live HTTP run API turn, whose key is an
  admin credential acting as the `api` principal — `src/config/api-principal.js`. The decision is
  made once, in `originMayEscalate` + `mayEscalate` (`src/gateway/run-stages/escalation.ts`,
  applied by the posture stage), from the origin table
  (`src/gateway/origins.ts`, the `escalatable` fact), never from a chat system's id; a foreground
  origin counts only in its own chat system's conversations, a linked account on another chat
  system lends no rank, and an unknown origin means no bypass. Recorded limit: on Teams and Google
  Chat the sender an inbound message names is taken as delivered (the Bot Framework token is not
  bound to the activity body; a Google Chat event comes from the operator's Pub/Sub subscription
  or with the HTTP endpoint's Google token), so whoever can inject a message there can name an
  admin — operators restrict publish rights on the Pub/Sub topic. Everyone else
  runs with the folder's `permissions.allow` allowlist and answers tool requests through the
  `permission_prompt` approval card (or Auto mode); headless can't answer interactive prompts.
  Antigravity has no CLI bypass flag in this model: every Antigravity tool call goes through its
  PreToolUse hook to the daemon, which answers from the same posture function as Claude
  (`src/gateway/tool-posture.ts`), on the same cards; the admin bypass is the hook approving, and
  the files that decide what Antigravity starts stay refused under it.
- **Authorization (who may talk)** is `isAuthorized()` in `src/gateway/modes.js`, checked before
  anything else runs on every surface. There is **one kind of user**: a person is allowed only if
  they are an **admin** or **approved** (`approved` = approved by an organization admin). Approved
  users may talk in their DM and in any channel whose access policy is the default `approved`
  (membership is implied by posting); a channel may narrow that to `admins` or to `none` (locked),
  and never widen it. Unknown/un-approved users are denied **everywhere, including DMs**: there is
  no per-channel guest and no "everyone" mode (a stored `everyone` reads as `approved` through
  `channelAccessOf()` and is rewritten on the record's next save). A channel's **named members**
  (`meta.allowedUsers`, channels only, constrained to current members) are admins and approved
  users the channel admits whatever its policy — the way into an `admins` or locked channel; the
  list never admits anyone who is not approved, and the audited settings write
  (`src/config/channel-settings-service.ts`) refuses to add one. An un-approved person's message in a channel
  posts ONE durable card per person gateway-wide, "Approve <name> as a ChannelGate user?"
  (`src/gateway/user-approval-requests.ts`): only an organization admin decides it, approving
  is the same write and audit event as the Users page (`setManualUserApproval` in
  `src/config/user-approval.ts`), and a decline starts a
  24-hour cooling-off period. An approved user a narrowed channel leaves out gets the channel's
  own card for its managers instead (`channel-access-approvals.js`;
  `src/gateway/access-requests.ts` picks). Who may change a channel's
  access settings is `canManage()` (`meta.manageAccess`: admins, members, or a named list); a
  shared conversation's mode, Auto, Lean and network switch are an organization admin's alone
  (`src/gateway/settings/posture.ts`). This is authorization only; dangerous permissions still require an admin author **and** an admin-mode
  channel, and the run-API caller's `author` is never trusted for either (the run API KEY is: its
  runs act as the admin `api` principal, never as the named author, and get no personal scope).
- **Attachments:** image/file attachments are downloaded into the channel folder's `uploads/`
  (per-file cap in `src/util/bounded-bytes.js`, no-follow writes) and their paths handed to the
  engine as text (read via the Read tool — images render visually); a failed download is named,
  never pretended. Voice notes are transcribed locally (Whisper) when enabled.
- **Assistant status:** in an assistant/AI-app thread the bot shows the native shimmering
  status (`assistant.threads.setStatus`) with phrases that track progress; it no-ops elsewhere,
  where the streamed placeholder message is the feedback.
- **Mention gating:** respond in a DM without a mention; everywhere else require an explicit
  `<@BOT_ID>` mention. The only bypasses are the reaction trigger on a thread the bot already
  engaged and the scan for mentions posted before the bot joined; registered slash commands work
  at conversation top level.
- **Linux only:** ChannelGate targets Linux with systemd and rootless Podman — no macOS/launchd
  branches, no BSD-tool assumptions; `src/start.js` (through `platform-gate.js`) refuses every
  other platform with one plain line. Still prefer portable Node APIs over shelling out (`child_process` with `detached:true`
  instead of `setsid`, `node:fs`/`node:path` instead of shell utils) and keep any shell
  POSIX-portable.
- **Secrets** live in gitignored bootstrap/runtime configuration and the SQLite user store,
  outside published source. `users.json` is a legacy import only. Never hardcode or log tokens;
  `npm run secret-scan` must stay clean and CI runs it over candidate history too.
- **`src/ee/` is proprietary and the enforcement is not optional.** The directory is
  source-visible under its own `LICENSE-EE.md`, not the root Sustainable Use License. Removing,
  disabling or circumventing the key verification, the usage limits or the usage reporting —
  including the `licenseAdmission()` call site (the `admitProductLicense` stage in
  `src/gateway/run-stages/product-license.ts` and its place in `PRE_ATTEMPT_STAGES` in
  `src/gateway/run-stages/order.ts`) and the `license_usage` schema — is a license violation and is sent back in review. Patches to that directory, new
  tiers or limits, and any licensing/CLA/trademark text change need a prior discussion.
- **One worktree per task; never edit a shared checkout's working tree.** Several threads,
  schedules and background jobs run in the same folder, and two of them editing one working
  tree silently overwrite each other. Before the first edit of any task that touches a tracked
  file, open `.worktrees/<slug>` on its own branch from `origin/beta` and work only there; the
  shared checkout stays on `beta`, clean, and never changes branch. Uncommitted changes you did
  not write belong to another task — leave them and say so. Commands, landing and cleanup are
  under **One worktree per task** in Contributor workflow.
- **Project records:** shipped behavior lives in `FEATURES.md`; the cumulative regression lives in
  `TEST-PLAN.md`. Keep both aligned with shipped code. Do not create, consult, or update
  `TASKS.md`, and do not make a brainstorming or standalone plan-writing phase a prerequisite for
  implementation. Use the active request, repository state, focused acceptance criteria, and
  tests as the working source of truth.
- **Behavior changes need acceptance evidence.** Update `FEATURES.md` and `TEST-PLAN.md`, with
  regression tests and reproducible acceptance instructions for Claude and Codex whenever both
  can reach the behavior. State exact fixtures, setup, prompt/action, expected evidence and pass
  rules. Mark engine-independent cases only when the engine cannot affect them. Contributors need
  no private QA service access: include results and unexecuted live cases in the PR. Maintainers
  must complete the applicable live release gates before declaring a release ready.

## Contributor workflow

### One worktree per task — before your first edit

**Never edit tracked files in a shared checkout's working tree.** Several threads, schedules and
background jobs can run in the same folder at once, and two of them editing one working tree
overwrite each other's uncommitted changes with no error and no trace. This is not a style
preference and is not waived by a task being small, urgent, one file, or already started. The
failure it prevents is real and has happened here: six unrelated features were built directly in
the served checkout and left uncommitted, interleaved at hunk level across the same shared files,
and could no longer be separated into the six commits they should have been.

Run this before the first edit of any task that creates, modifies or deletes a tracked file
(read-only questions, status checks and analysis need none of it):

```sh
git rev-parse --is-inside-work-tree                 # confirm this is the repo
git fetch origin
grep -qx '.worktrees/' .git/info/exclude 2>/dev/null || echo '.worktrees/' >> .git/info/exclude
git worktree add -b <type>/<slug> .worktrees/<slug> origin/beta
```

- Branch from `origin/beta` — never from `main`, and never from the shared checkout's current HEAD.
- `<type>` is `feat`, `fix`, `docs`, `chore` or `test`; `<slug>` names the work. If the branch
  already exists, another task owns it: pick a different slug.
- Keep worktrees in `.worktrees/` **inside** the repo folder, so they stay within the channel's
  mounted working folder. The `info/exclude` line keeps them out of `git status` without touching
  the tracked `.gitignore`.
- Do every edit, test run and commit under `.worktrees/<slug>/…`, using paths inside the worktree
  rather than the matching path at the repo root. Commit early: only committed work survives a
  concurrent thread. Stage only your own files.
- The shared checkout stays on `beta` and clean. Never switch its branch, and never edit its files
  while a task worktree is open.
- One task, one worktree. Two features are two branches, even when they touch the same file — that
  is what keeps them separable later.

Land in the shared checkout (under the deployment's landing lock where one applies): bring `beta`
current, `git merge --no-ff <type>/<slug>`, re-run a proportionate check after any conflict
resolution, then push. Clean up only after `git merge-base --is-ancestor <type>/<slug> beta`
succeeds — and clean up ALL of it, every time, in this order:

```sh
git worktree remove .worktrees/<slug>        # the task worktree (never rm -rf it)
git branch -d <type>/<slug>                  # the local branch
git push origin --delete <type>/<slug>       # the GitHub branch, if it was ever pushed
git fetch --prune origin                     # drop stale origin/* refs
```

Remove the worktree with `git worktree remove`, never `rm -rf` the directory: that leaves git's
entry `prunable` and then blocks the branch delete (`git worktree prune` recovers it). A pull request merged on GitHub may already have deleted its
head branch; that is fine. Only ever delete the task's own `<type>/<slug>` — never `main`, `beta`
or any `archive/*` ref — and never delete an unmerged branch, local or on GitHub: leave it and
say so. At the start of a session, `git worktree list`, `git branch --merged beta` and
`git branch -r --merged origin/beta` show leftovers of landed work to clean up the same way.

If you find uncommitted changes in the shared checkout that you did not write, they are another
task's work in progress. Leave them alone, say so in your reply, and open your own worktree.

### Beta development and stable promotion

- `beta` is the integration branch for all new development, fixes, documentation and tests.
  Start each task from current `origin/beta` in its own branch/worktree; validate and land on
  `beta`, then push `origin beta`. Keep a served beta checkout on `beta` between tasks.
- `main` is the stable release branch for downstream installations. Completing a task or
  receiving permission to push to `beta` never authorizes a merge or push to `main`.
- Promote `beta` to `main` only after BOTH a full test pass and the user's explicit confirmation
  to release that exact candidate. Prepare a release PR and report its candidate commit, scope,
  test results and live acceptance evidence BEFORE asking for confirmation. A request to adopt
  this workflow, earlier general approval, silence, or a beta merge is not release approval.
  The maintainer procedure, gates and evidence rules are `docs/MAINTAINER-RELEASE.md`,
  `docs/RELEASE-CHECKLIST.md` and `docs/RELEASE-ACCEPTANCE.md`; the release workflow accepts only
  the package version's exact tag on `main` (`scripts/check-release-candidate.mjs`).
- A full test pass means `npm run test:coverage` (the full regression suite with coverage floors),
  `npm run check:static`, `npm run secret-scan`, `npm run test:security-coverage`,
  `npm audit --omit=dev --audit-level=high`, and `npm run check:dco -- origin/main..HEAD`
  (`origin/beta..HEAD` for a development branch), plus passing CI and every applicable live
  release gate in `TEST-PLAN.md` for Claude and Codex. Include exact fixtures, prompts/actions and
  observed evidence; a skipped, blocked, failed or unexecuted required check is not a pass. Only
  cases unaffected by engine choice may be marked engine-independent. Maintainers complete private
  deployment acceptance where applicable.
- Approval and evidence belong to the exact tested candidate. If its content changes, or
  integration with newer `main` changes the proposed release, rerun the applicable full checks
  and obtain fresh user confirmation before promotion. Release only the approved candidate;
  do not include later beta commits. Keep `beta` up to date with the approved stable history.
- These branch and release rules apply to both Claude and Codex and override generic skill
  defaults that say to merge completed tasks into `main`. Use the deployment's serialized landing
  lock for integration; never switch a shared served checkout to `main` merely to publish a release.

Open the task's own worktree first (see **One worktree per task** above; it is not optional).
Target development pull requests at `beta`; completed development work is merged and pushed to `beta`. Keep shared
integration checkouts clean, stage only your changes (never `git add -A` / `git commit -a`), write
conventional imperative subjects, sign off every commit under `CLA.md` (`git commit -s`; the
trailer is the CLA acceptance), and open a pull request with the design note and the actual check
output. External contributors push to their own fork and never need the publisher's GitHub account
or a production checkout. See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks, what is
accepted directly and what needs a prior discussion.

For a checkout actually serving a daemon, follow its deployment-specific landing policy: refresh,
verify and land under `npm run with-landing-lock -- <command>`. Maintainers serialize production
integration; this is not a requirement for outside contributors to deploy their own changes.
Preserve both sides of shared documentation conflicts (`FEATURES.md`, `TEST-PLAN.md` and
`CHANGELOG.md` are the usual hotspots). Delete task worktrees/branches only after confirming their
commits are safely integrated, or after an explicit owner-authorized handoff that preserves the
commits remotely.

A deployment may keep additional private QA account, test-channel and production landing details
in a gitignored `AGENTS.local.md`. Do not commit customer identities, credentials or private system
links to public contributor instructions. Session-specific operator instructions remain binding
for that session even when public documentation is revised.
