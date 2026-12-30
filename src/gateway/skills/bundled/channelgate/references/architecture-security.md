# Architecture and security

## Runtime boundary

ChannelGate targets Linux with systemd and rootless Podman. Each conversation has separate
project and trusted-admin runtime scopes. Containers are created lazily with dropped capabilities,
no `sudo`, and a durable HOME volume at `/home/agent`. By default each scope has these directory
bind mounts at identical host/container paths:

- the conversation work folder;
- its clean workspace;
- its artifact directory, which also backs `/tmp` and `/var/tmp`;
- the additional folders an organization admin declared for the conversation
  (`workspace.extraFolders`), read-write or read-only, each re-checked at every spawn; a folder that
  no longer passes fails the spawn closed.

Beside them the container gets only the read-only control socket, the conversation's own read-only
egress socket directory and the CA trust bundle. The operator HOME, gateway runtime root/database,
daemon checkout, sibling conversations, and host credential stores are normally not mounted. An
admin conversation may deliberately point its work folder at a host repository; that one directory
is then visible read-write, but nothing beside it.

The explicit boundary exception is a Slack thread whose current organization admin enabled typed
`/sudo`. That thread resolves the registered host backend: engine and inherited background work
run directly as the daemon OS user with the host filesystem, processes, native HOME, commands and
network. It is not Admin channel mode and not a mount. Only current admins can toggle or message
it; every ingress/run rechecks authority, non-admin messages are rejected before work starts, and
stored channel metadata or run-API overrides cannot select it. `/sudo off` restores the container.

One operator-chosen exception: with the gateway-wide **Admin channels can access the host home**
switch on (`containerFullAccessHome`, Settings → Container runtime, off by default), ONLY a current
organization admin's trusted run in an Admin/Full-access channel receives a read-write mount of
the gateway user's whole home at its identical path. The trusted admin runtime scope, Admin
channel mode and gateway switch must all apply. It includes other conversations' work folders and
memory, repositories, the gateway runtime root and database, logs and metadata. Container-engine
storage and the gateway's own credential stores stay masked: the gateway `config/` directory,
`engine-state/` (engine homes, license sign-ins), update snapshots, `run-tmp/`, the backup key,
the daemon's `.env`/`service.env`, and the operator's Claude `.credentials.json` and Codex
`auth.json` (their session histories stay visible). It does not mount the whole host filesystem or
grant host root.

Non-admin members run in a separate project container with only their resolved project
mounts, including in an Admin channel; they receive no operator-home mount. Admin tool bypass is
a separate permission decision, and with the gateway switch off Admin mode adds no home mount.
The switch is a boolean, never a path, and changes the container fingerprint for recreation at the
next eligible turn. No MCP tool can flip it. The injected `gateway-usage` runtime note states this
run's resolved grant. `$HOME` and `~` remain that runtime's own channel HOME at `/home/agent`,
even when the operator home is mounted at another path.

Containers are stopped when idle and recreated when their create-time fingerprint changes. The
HOME volume and mounted workspace/artifacts survive both. Active foreground runs, background work,
scheduled runs, editors, and memory reviewers hold leases; never stop or recreate a leased
container. Deleting a conversation is the exceptional operation that may remove its HOME volume.

## Honest network model

Containers run with `--network none`; their only egress is the daemon's per-channel egress proxy
(`src/gateway/egress/`) over a read-only unix socket whose path is the channel identity. The proxy
enforces *Allow network* on every request (off: engine endpoints + the channel's selected remote
MCPs; on: public destinations), always refuses private, loopback and metadata addresses (every
resolved address checked and pinned), terminates TLS with a per-deployment CA, and swaps
placeholder credentials for real ones only on their declared hosts while the channel has live
work. There is no per-domain allow-list when the switch is on. The legacy `containerEgressMode =
"bridge"` and a channel's `rawNetwork` restore the open bridge, where the switch is advisory again;
`networkEnforcedFor(target)` is the one answer every surface uses. Codex read mode refuses network
itself. When explaining the enforced OFF policy, state that requests outside the permitted engine
endpoints and selected connectors receive **HTTP 403 `network-off`**. OFF preserves those engine
and connector routes; it does not disconnect them.

Do not promise more than that: a member with a live placeholder can use the real credential on its
declared hosts, and request-signing or raw-protocol secrets stay raw.

## Permission modes

Modes are tool presets. Admin additionally qualifies for the operator-home grant described above
when the operator has enabled its separate gateway-wide switch. There are three base modes:

- Read-only: read tools; anything else asks. Codex uses its read-only sandbox mode.
- Worker: shell and file writes allowed within mounted state.
- Admin: only an organization admin author's own live turn gets the bypass (Claude
  `--dangerously-skip-permissions`, Codex `--dangerously-bypass-approvals-and-sandbox`); everyone
  else runs as Worker with the selected options, and the run still stays inside its container.
  Antigravity (Beta) has no bypass flag here: its hook asks the gateway about every tool call, and
  the gateway answers from the same posture as Claude (the admin bypass is the hook approving).

Two options sit beside the mode, plus the network switch described above:

- Auto: tool requests are approved automatically, so unattended shell work is possible.
- Clean: the bare model, without optional skills, connectors, credentials or memory injection; it is
  not a different filesystem boundary.

The conversation's settings layer (`src/gateway/settings/`) decides who may change these, the same
on every door (Settings page or card, typed `/mode`, `/auto`, `/clean-mode channel`, `/network`, the
dashboards, the agent's `change_setting`) and every chat system: a shared conversation's mode,
Auto, Clean and network are an organization admin's; a direct message's owner keeps its mode and
Auto, but entering Admin mode, Clean and the network switch are an organization admin's everywhere.
Entering or leaving Admin mode through the agent's tool posts an admin's approval card, and the
agent's tool never changes Clean.

The generated `.claude/settings.json` keeps `disableBypassPermissionsMode` and `disableAutoMode`
locked down for ordinary authors, lists in `additionalDirectories` only the additional folders the
container actually mounts (and, in the admin-author variant, the operator home when it is
mounted), disables Claude automatic memory/dreaming, and contains the explicit MCP/tool policy. The
daemon swaps in the admin-author variant only for the authorized turn.

## Authorization

An author may talk when they are an admin or approved member, including in their DM. An unknown or
unapproved author is denied everywhere: there is no per-conversation guest and no conversation open
to everyone. Their first message in a channel posts one card asking an organization admin to
approve them as a user. A conversation narrows who may talk (approved members, admins only, or
locked to its named members, with named members and excluded members beside the policy) and never
widens it; who may change that is the conversation's managers (`canManage()`). Posting proves
channel membership but does not replace approval. Outside DMs the bot also
requires an explicit mention. Dangerous permissions require both an admin author and an admin-mode
conversation.

Who is an admin is decided only by the gateway's own user records, and an organization admin's
own live turn has the same standing on Slack, Microsoft Teams and Google Chat, with Claude Code and
with Codex. The decision is made once in the core from the run's origin (`src/gateway/origins.ts`),
and the author's rank is read at every spawn for that account only (a linked account on another
chat system has only its own rank). Schedules, background agents, loop ticks, continuations,
restart replays, memory review, agent mail, delegated and voice-dispatched turns are never
escalated; an admin author's such run keeps the admin tier without the bypass. The gateway's own
control-plane cards (a settings change, a background shell command) still ask, also on an admin's
turn.

**Known limit on Teams and Google Chat** (accepted by the owner): the sender an inbound message
names is taken as delivered. A Teams activity's author is not bound by its Bot Framework token,
which is reusable for about an hour, and a Google Chat event's sender is a field of a payload
anyone allowed to publish to the operator's Pub/Sub topic can write. A party able to inject an
inbound message there can name an admin and receive admin standing, the bypass included. Operators
restrict publish rights on the Pub/Sub topic to Google Chat's own service account and keep the
Teams endpoint's TLS termination under their control. Slack events arrive over the Socket Mode
connection the daemon dialled, which nothing else can write to.

## Dashboards and sign-in

Every served admin dashboard, Activity layout and Calls view byte comes from verified Git objects
of the commit the gateway booted from, or of a later dashboard-only commit an update pinned and
verified for that process; never from the checkout's working tree, so an uncommitted edit never
reaches a browser. Sign-in pages and scripts always come from the boot commit.

Admin sign-in is a saved passkey with user verification (an optional password plus a private Slack
code can be enabled). Sensitive admin actions, such as revealing a secret, registering a passkey
or changing the public URL, need a sign-in verified within the last five minutes, and every reveal
is audited without its value. Adding or removing an Activity passkey needs the passkeys page's own
token and a session issued within the last ten minutes or a passkey step-up within the last five;
each change sends the owner a direct message on their own chat system.

## Engines and liveness

The engine registry owns capabilities, session identity, MCP transport, model/effort settings,
context limits, and credential fingerprints. Each engine id is a license of one harness (Claude
Code, Codex, or Antigravity in Beta): a selection is a harness plus an optional pool of more
licenses of that harness, walked before any cross-harness failover. Channel/gateway defaults may
fail over between Claude Code and Codex when safe; an explicit per-thread/per-run pin never silently
changes harness. Antigravity is never switched automatically, even as a default: its failure ends
with its own error and the manual-switch hint. It runs only in the channel container (`/sudo`
threads refuse it), in a private per-run home, and a work-folder `.agents` hook or MCP file refuses
its turns until an admin approves that exact content.

A quiet run is not killed merely for taking time. The shared watchdog checks process liveness,
reports continuing waits, and keeps the user informed through heartbeat/status updates. A run ends
on process disappearance or the absolute silence budget. Stderr is diagnostic commentary and does
not reset stdout activity. Replay/failover is permitted only when the failure classification and
tool/output state make it safe.
