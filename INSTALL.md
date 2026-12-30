# Installing ChannelGate on a new machine

A step-by-step guide to get the gateway running on a fresh Linux host. ChannelGate runs on
**Linux only**: the daemon is a systemd service and every channel runs inside its own rootless
Podman container (Ubuntu 24.04 is the tested distribution). For what it does and how it works,
see [README.md](./README.md).

Before choosing a server, see [VPS sizing and hosting](documentation/src/content/docs/configuration/vps-sizing.md)
for production and pilot configurations, concurrency, storage, and backups.

## 1. Prerequisites

- **Linux with systemd** (Ubuntu 24.04 tested). The daemon refuses to start anywhere else.
- **Node.js ≥ 24.22.3** for 0.7.3. The 0.7.0 stable release requires Node.js ≥ 24.0.0.
  Install the current Node 24 LTS release and verify with `node -v`. The daemon and default
  runtime image use Node 24. Install from <https://nodejs.org> or your distribution's packages.
- **Claude Code CLI**, installed and signed in on the host as the daemon user. Turns run inside
  the channel containers (the runtime image ships the engine CLIs), and the gateway relays that
  host login's short-lived access token into each container — the credentials file itself is
  never copied or mounted. Alternatives: paste a `claude setup-token` value in *Settings →
  Container runtime*, or set `ANTHROPIC_API_KEY` for a service install with no interactive login.
  ```bash
  npm install -g @anthropic-ai/claude-code
  claude login          # or set ANTHROPIC_API_KEY
  claude --version      # must work
  ```
- **Antigravity (Beta) needs nothing on the host:** Google's Antigravity CLI ships pinned in the
  channel image. To use it, add a "Google sign-in (personal)" license under Settings → Licenses and
  sign it in as the service user with `npm run agy-login -- <license id>`
  ([docs/OPERATIONS.md](./docs/OPERATIONS.md#antigravity-beta-licenses)).
- **(Optional) OpenAI Codex CLI** — only if you'll use the Codex engine. Its host sign-in is
  relayed into the channel containers through the egress proxy — each container gets an access-only
  stand-in, never the host's login file (sessions stay per channel):
  ```bash
  npm install -g @openai/codex
  codex login           # or set OPENAI_API_KEY
  ```
- **Rootless Podman** — required: every channel runs its engines in a container of its
  own, and the daemon refuses to boot without a container CLI. `sudo apt install podman uidmap`
  and confirm the daemon user has `/etc/subuid` + `/etc/subgid` ranges; the installer then builds
  the channel image itself (`npm run build:image` is the manual equivalent). Setup, settings and
  caveats are in [`docs/OPERATIONS.md`](./docs/OPERATIONS.md#container-runtime).
- A **Slack workspace** where you can create an app.

## 2. Get the code

```bash
git clone https://github.com/makeitfutureDev/channelgate.git
cd channelgate
```

## 3. Run the installer

```bash
npm run setup
```

This checks the Linux/Node/CLI/Podman prerequisites, installs dependencies, asks whether to use
local voice transcription (pinned `whisper.cpp` plus the multilingual `large-v3-turbo` model) and
records that choice, and creates `.env`. The daemon normally runs as its own service account, so
the service installer (`sudo bash scripts/install-systemd.sh`, next section) is what **builds the
channel container image** and provisions Whisper (and `ffmpeg`, and `rclone` for Google Drive
sync), as that account and in its runtime root. With `npm run setup -- --no-service` — you run the
daemon yourself, as your own user — setup does both itself, in your own home: it builds the image,
provisions Whisper and installs `rclone`. Choosing Whisper downloads about 1.5 GiB; the installer
uses the available package manager for a missing `ffmpeg` when permitted, or explains which
prerequisite is missing.

The channel image is where every conversation's shared toolchain lives — the pinned engine CLIs,
`ffmpeg`/`ffprobe`, OpenCV, `faster-whisper` and its pre-cached `small` speech model for the
video workflow built into `gateway-usage` — so building it is part of the install, not a step to remember later.
It takes several minutes on a cold cache and is run as the daemon user. Pass `--skip-image` (or set
`CG_BUILD_IMAGE=no`) to defer it, and run `npm run build:image` before the first message; a build
that fails is reported with that same remedy and never aborts the rest of the install.

The runtime and model are reused on subsequent setup/update runs. A no-Whisper install skips them
on later updates too. For unattended installs, make the choice explicit:

```bash
npm run setup -- --with-whisper
npm run setup -- --without-whisper
```

`CG_INSTALL_WHISPER=yes|no` is the equivalent automation setting. To provision or repair the local
assets independently:

```bash
npm run whisper:install
```

On a **system-service install** (`sudo bash scripts/install-systemd.sh`), the daemon runs as the
`channelgate` account with its own runtime root (`/var/lib/channelgate`), not the home of whoever
ran `npm run setup`. Setup therefore only records your answer; the service installer carries it
over (an explicit `--with-whisper`/`--without-whisper`, `CG_INSTALL_WHISPER` or the service's
existing setting take precedence), installs `ffmpeg` as root and provisions the Whisper runtime and
models as the service account. To add or repair Whisper on an existing service install, re-run
`sudo bash scripts/install-systemd.sh --with-whisper`, or install `ffmpeg` as root and run
`npm run whisper:install` **as the service account** with `HOME` and `CHANNELGATE_DIR` set to its
runtime root. Running `npm run whisper:install` as root installs into root's home, where the
daemon never looks.

**Settings → Voice notes** shows whether local Whisper is actually installed: when the switch is on
but `ffmpeg`, `whisper.cpp` or the speech model is missing, the card names the missing pieces, the
daemon logs a warning at boot, and a voice note that cannot be transcribed says the same thing in
chat instead of a generic "disabled or unavailable".

#### The systemd service (starts at boot, restarts on failure)

The service is a separate, root-only step because it creates a dedicated non-login account and
hands it the checkout:

```bash
sudo bash scripts/install-systemd.sh      # = npm run service:install, run as root
```

It provisions the final service user's subordinate UID/GID ranges, user runtime and cgroup
delegation, installs the host-side `rclone` binary used by Google Drive synchronization, then
builds/probes the image in that user's own rootless Podman store. A foreground `--no-service`
setup installs `rclone` into `~/.local/bin` instead. Downloads are checked against the release
checksum; a failed optional install leaves Drive sync dormant and prints a manual remedy. It writes
`/etc/systemd/system/channelgate.service`, with `ProtectSystem=strict`, `ProtectHome=read-only`
and persistent private `/tmp`/`/var/tmp` backing under the service HOME. A managed Podman
configuration keeps container cgroups inside the delegated system service, and the unit's
`KillMode=process` keeps those containers running across a gateway restart. Existing installations
need the idle migration checks in `docs/OPERATIONS.md` (Rootless Podman system-service upgrades);
installing the new unit alone does not repair old containers or a stale pause namespace. A unit
written by an older installer still ends every channel container on each restart: run
`sudo bash scripts/repair-service-unit.sh` once (no restart needed).
The daemon must permit Podman's setuid namespace helpers; every channel
container still uses no-new-privileges and dropped capabilities. API credentials belong in the
0600 `/var/lib/channelgate/service.env` before starting real turns. Manage it with `systemctl`:

```bash
sudo systemctl status channelgate
sudo systemctl restart channelgate
sudo journalctl -u channelgate -f
sudo bash scripts/uninstall-systemd.sh    # = npm run service:uninstall — removes the unit, keeps the runtime root
```

To let developers SSH straight into channel containers (one key per person, granted per channel
from chat, nothing listening on a port), run the one-time `sudo CG_SSH_HOST=<host> bash
scripts/install-ssh-access.sh` after the image is built — see `docs/SSH-ACCESS.md`.

`npm run setup -- --no-service` is for running the daemon as your own user without the system
service: setup then builds the channel image, provisions Whisper and installs `rclone` in your own
home (without it, the service installer does those as the service account), and `npm start` runs
the daemon in the foreground. The service identities, the engine credentials of the login-less
account and the user-scope alternative (`~/.config/systemd/user/channelgate.service`) are in
[`docs/OPERATIONS.md`](./docs/OPERATIONS.md#service-identities).

The admin UI + health endpoint come up on <http://localhost:4747> (set `PORT` in `.env` to change).

### Safe updates

Operators of any edition can update manually from the checkout configured as the systemd unit's
`WorkingDirectory`. The system installer gives the `channelgate` account a `nologin` shell.
From an administrator's shell, run the command directly as the service account:

```bash
cd /path/to/channelgate &&
  sudo -u channelgate env HOME=/var/lib/channelgate CHANNELGATE_DIR=/var/lib/channelgate \
    XDG_RUNTIME_DIR="/run/user/$(id -u channelgate)" npm run update
```

For a customized install, use the unit's account and values for `HOME`, `CHANNELGATE_DIR`,
`XDG_RUNTIME_DIR`, and `PATH` if Node or npm is outside the system path. For a user-scope service,
run `npm run update` as its owner with the service's runtime environment. Keep the deployment on
its configured upstream branch (`main` for stable installations). Enterprise additionally offers the dashboard Update button
and `update_gateway` (an admin asks the agent in chat); other editions show the commit count behind and manual
update guidance, and managed update requests are refused by the server.

The updater takes a recovery snapshot before a full update. For a separate encrypted config
backup, use the same service-account command with `npm run backup` and confirm it succeeds
before updating. If the CLI reports that it cannot read the daemon's health credentials,
check that the service is running and that `CHANNELGATE_DIR` matches the unit.

Managed updates require the service account's systemd user manager and bus. They launch a
separate transient service so restarting the daemon cannot kill the updater. A missing user bus
is a reported launch failure; operators can still invoke the CLI manually from a host terminal.
The updater requires an active `channelgate.service` under systemd (system or user scope) so it
can prove both candidate and rollback restarts.

Before changing Git it checks upstream access, a clean fast-forward-only checkout, Node/npm,
settings, service state, free space, and the current gateway health (the serving daemon must be
healthy and on the checkout's revision, with its container runtime available); it records which
chat transports (Slack, Microsoft Teams, Google Chat) are connected. No engine turn is run. Base
staging requires 1 GiB free. If local Whisper is enabled but its 1.5 GiB model is missing, the
calculated requirement becomes 3 GiB; disabling local Whisper makes the large optional download
explicit and skips it.

The updater installs exact dependencies (including development tools), checks production
dependency advisories, runs validation, and provisions the candidate. The 0.7.0 updater runs
static and regression tests. The 0.7.3 updater can also use quick checks when the candidate's CI
passed. The `--full-checks` and `--quick-checks` flags require the 0.7.3 updater.

After a full restart, the updater verifies the new daemon instance, expected revision, container
runtime availability and required chat reconnections. The 0.7.0 updater checks Slack reconnection.
The 0.7.3 updater checks every chat transport that was connected before the update. Neither runs
a live Claude or Codex turn. The image check runs local executable version commands.

The managed channel image ships its own Claude Code and Codex versions from
[`containers/versions.json`](./containers/versions.json). Updating those CLIs on the host leaves
the image versions unchanged. For a newer channel CLI, update to a ChannelGate release that pins
it. The updater rebuilds the managed image when its inputs change. An “image is current” message
means the built image matches the checkout's inputs. A build warning can appear even when the
daemon update succeeds. See [Container runtime](./docs/OPERATIONS.md#container-runtime).

A post-change failure automatically restores the prior revision and dependencies and verifies that
restored build. Manual updates write progress to the terminal. Managed updates launched from
the dashboard or chat write to `<runtime root>/logs/update.log`. Both save status to
`<runtime root>/update-state.json` and recovery snapshots under `<runtime root>/update-backups/`.
The default runtime root is `/var/lib/channelgate` for a system-service install and
`~/.channelgate` for a user install. The dashboard keeps polling through long phases and reconnects,
asks for login if the restart cleared the admin session, retains the last result across refreshes, and reports a dead updater as interrupted with completion
and rollback unverified. Check the log and service before retrying an interrupted update.

A release that changes only the dashboards takes a shorter path: the updater verifies the new
commit's dashboard files, runs the checks, and switches the served dashboards without restarting
the daemon or touching running turns (a failure restores the previous dashboards). The dashboards
are always served from verified commits, never from the checkout's working tree, so a landed or
uncommitted dashboard change shows only after a dashboard-only update or a restart. When the
updater takes the full path instead, `update-state.json` says why (`dashboardSkipReason`). See
[the operations runbook](./docs/OPERATIONS.md#upgrade-and-rollback-canary).

**Updating from 0.7.0:** upgrade the host's Node to 24.22.3 or newer and point the service at it
BEFORE running the update. The 0.7.0 updater does not check the new version's Node floor, so the
update would restart into the refusal and roll back. The runbook's *Updating a 0.7.0 gateway to
0.7.3* covers the order, keeping the previous Node for a rollback, and what a rollback to 0.7.0
changes for Microsoft Teams and Google Chat people's Activity sign-ins.

## 4. Create the Slack app (from the manifest)

For an existing app, add `/menu` from the updated `slack-app-manifest.json` to its App Manifest
(or Slash Commands configuration) to enable the native command. After restarting the gateway,
`@agent /menu` also works as a normal channel message without an app configuration update.

**Upgrade note: `/license` and `/effort` (once per Slack app).** The manifest lists them beside
`/model` since 0.7.1. An app created from an earlier manifest does not have them: Slack itself
answers "not a valid command" and nothing reaches the gateway. Do one of these once:

- **Re-import the manifest:** <https://api.slack.com/apps> → your app → **App Manifest** → paste
  the current `slack-app-manifest.json` → **Save**. The whole file replaces the app's settings,
  so put your own app name, description and bot name back into it first; to change nothing
  else, copy only the two entries into the app's own `features.slash_commands`. The two
  commands need no new scope (Slack asks for a reinstall only when the pasted file adds scopes
  the app does not hold yet).
- **Or add the two by hand:** **Slash Commands** → **Create New Command**, once for `/license`
  and once for `/effort`, with the description and usage hint of the manifest's entry. In Socket
  Mode the request URL is not used.

Until then both keep working as typed messages after a mention (`@agent /license …`,
`@agent /effort …`), with no Slack app change, and `/help` says so. Microsoft Teams and Google
Chat take the typed commands and need nothing.

1. Go to <https://api.slack.com/apps> → **Create New App** → **From a manifest**.
2. Pick your workspace, paste the contents of [`slack-app-manifest.json`](./slack-app-manifest.json),
   and create. It preconfigures Socket Mode, all scopes, events, the Assistant feature, the
   slash commands (`/menu`, `/stop`, `/status-cg`, `/secrets`, `/model`, `/license`, `/effort`,
   `/home`) and the *Browse channel files* and *Channel secrets* message shortcuts.
3. **Basic Information → App-Level Tokens** → generate a token with `connections:write`
   → this is `SLACK_APP_TOKEN` (`xapp-…`).
4. **Install App** → install to the workspace → copy the **Bot User OAuth Token**
   → `SLACK_BOT_TOKEN` (`xoxb-…`).
5. **Basic Information** → copy the **Signing Secret** → `SLACK_SIGNING_SECRET`.

## 5. Configure tokens

Open <http://localhost:4747> → **Settings** tab → paste the three Slack tokens →
**Save & connect**. The status banner should turn green (`● Connected as @… in …`).

(Alternatively, put `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN` / `SLACK_SIGNING_SECRET` in `.env` and
restart — but the UI is easier, and UI settings override `.env`.)

**Without opening the dashboard.** Every setting, the first organization admins and API-key
engine licenses can be written from a terminal on this machine, before the first start or while
the gateway runs, from one JSON document whose secrets are references to environment variables:

```sh
npm run settings -- plan setup.json                       # what it would change
npm run settings -- apply setup.json --secrets-stdin      # NAME=value lines on standard input
npm run settings -- status                                # what is still missing
```

This is how a script or an agent sets up an instance over SSH. The document's format, the secret
references and the exit codes are in
[the operations runbook](./docs/OPERATIONS.md#configuring-the-gateway-from-a-terminal-or-a-file).

### License key

A fresh install serves **one conversation** (channel, DM, or group) per UTC month, with 500 AI
messages in it — enough to evaluate it end to end. A **free key**, created with your email on the
ChannelGate platform, unlocks every conversation and keeps the 500-message monthly limit per
conversation; an Enterprise License removes the limit.

Open **Settings → License**, paste the key, **Save**, then **Verify now**. (Or set
`CHANNELGATE_LICENSE_KEY` in `.env` before the first boot.) The card shows the tier, when the key
was last verified, and this month's usage per conversation. Tiers, offline behaviour, and exactly
what the deployment sends are in [`docs/LICENSE-KEYS.md`](docs/LICENSE-KEYS.md); a key is never
required for the daemon to run, and an unlicensed or unreachable state never kills a run.

## 6. Set up access

In the admin UI:
- **Users** — approve the people who may use the bot (set their Composio token if they have one).
  There is one kind of user: the bot answers only admins and *approved* users, in channels and DMs
  alike. When someone who is not approved writes to it in a channel, the organization's admins get
  a card there to approve them as a user (or decide it on the Approvals page).
- **Channels** — once the bot is invited to a channel and has seen a message there, it appears
  here. Choose who it admits: *Approved members*, *Admins only* or *Locked — named members only*
  (named members are admins and approved users the channel admits whatever the setting; on Slack,
  approved people in a channel open to approved members are added to them when they join). Set
  MCPs, skills, working folder, mode, or a channel-wide Composio token as needed. A shared
  channel's mode, Auto, Clean and network switch are an organization admin's; anyone who may talk
  there can change its harness, license, model and effort. The full rules are in
  [the operations runbook](./docs/OPERATIONS.md#who-may-change-a-conversations-settings).

## 7. Use it

- **DM** the bot — it replies (no mention needed).
- In a **channel**, `/invite` the bot, then **@mention** it.
- Attach a **voice clip** to that mention, react 🤖 to an existing voice message, or send one in a
  DM. Local Whisper is tried first when enabled. Otherwise the gateway reads Slack's completed
  transcript; click **Generate transcript** and trigger the bot again if Slack has not made one yet.
  Typed text is preserved as instructions and raw audio never reaches Claude or Codex.
- Browse the channel workspace with `/files`; from a thread, use the *Browse channel files* message
  shortcut or mention the bot with `/files`.
- Stop a run: `/stop`, react 🛑 on a message, or send `stop` in the thread — in a channel that
  message must @mention the bot (a DM needs no mention).
- Switch harness (Claude Code ↔ Codex), license, model or effort for a thread or the conversation
  with `/model`, `/license` or `/effort`, or in the conversation's **Settings**, on Slack,
  Microsoft Teams and Google Chat alike; `/help` lists the other typed commands.
- Open your own Activity dashboard with `/dashboard` (or a reply's **Dashboard** button), once the
  **Public URL** is set.

### Set up a first team workflow

For a shared workflow, start with one dedicated channel and one representative task:

1. Invite the bot and the people who will use it. A private Slack channel limits who can see the
   conversation in Slack; ChannelGate still checks each sender against its own user and channel
   access settings. Approve users and choose the channel access policy in the admin UI.
2. Set the channel's working folder, tool mode and network access for that task. Keep ordinary
   work in the channel container. Reserve the admin-only `/sudo` thread for host maintenance;
   [the runtime boundaries](./docs/OPERATIONS.md#container-runtime) explain the difference.
3. Put the source documents the agent may use in the channel workspace, and add standing
   instructions for durable rules. A thread resumes its own engine session; channel memory is
   separate and can supply useful context to later threads in that conversation. Inspect and
   correct saved memory as the workflow develops. Changes to channel instructions follow the
   gateway's approval controls.
4. Turn a repeated procedure into a skill with a clear trigger and steps. Grant it to the channel
   or its template. Review a third-party skill's source and trial it with oversight before using it
   in scheduled work. Keep a workflow specific to one channel in that channel's skill section;
   see the [skills guide](./docs/SKILLS.md).
5. Connect only the needed apps. Choose a requester's personal account for personal work and a
   channel or organization account for shared work. Personal connections remain scoped to their
   owner; the selected agent connection can serve the channel. Test the chosen account with a small,
   representative request before relying on a larger automation.
6. Run that task in the channel, inspect the answer and requested approvals, then adjust the
   instructions, skills and access settings from what actually happened. Check usage and audit
   history in the admin UI when reviewing the pilot.

Slack Socket Mode needs no public inbound URL. If operators need the admin UI or approval links
from outside the host, put a tunnel or reverse proxy in front of the loopback service, set
**Settings → Gateway & runtime → Public URL** to its HTTPS origin, and set **Behind a reverse proxy** to
the proxy you run (`cloudflare`, or `xff` for nginx/caddy) so the login backoff keys on each real
client — without it, all remote logins share one backoff bucket. See
[reverse proxies and tunnels](./docs/OPERATIONS.md#reverse-proxies-and-tunnels).

## Backup & restore config (encrypted)

The gateway's state (the database `~/.channelgate/gateway.db`, `~/.channelgate/config` and the
channel metadata under `~/.channelgate/channels`) holds the chat and Composio tokens, user
approvals, channel settings and admin-saved manual pages. Back it up **encrypted, outside the
repo** — credential blobs never belong in git history, even encrypted:

```bash
npm run backup     # AES-256 encrypts a database snapshot + config → ~/.channelgate/backups/config.tar.gz.enc
```

- The key is never stored with the blob:
  - default: a random key is generated once at `~/.channelgate/.backup-key` (keep it safe), **or**
  - set your own: `CG_BACKUP_PASSPHRASE='…' npm run backup` (nothing is written to disk).
- Re-run `npm run backup` anytime to snapshot the latest config, then copy the blob **and**
  the key somewhere safe off the machine (external drive, password manager, private storage).

**Restore on another machine** (the daemon running as your own user):
```bash
git clone https://github.com/makeitfutureDev/channelgate.git && cd channelgate
npm run setup -- --no-service    # dependencies, the channel image and Whisper, in your own home
# copy your backup blob over — default location, or point CG_BACKUP_FILE at it:
#   mkdir -p ~/.channelgate/backups && cp /path/to/config.tar.gz.enc ~/.channelgate/backups/
# provide the SAME key you backed up with — either:
#   cp /path/to/.backup-key ~/.channelgate/.backup-key      (the generated key), or
#   export CG_BACKUP_PASSPHRASE='…'                            (your passphrase)
npm run restore    # decrypts into ~/.channelgate
npm start          # or: systemctl --user restart channelgate (the user-scope unit)
```

With the system service (`scripts/install-systemd.sh`) the daemon runs as the `channelgate`
account (or the one `CG_SERVICE_USER` named at install; an older install keeps `claude-gateway`),
and its runtime root is that account's home, `/var/lib/channelgate` (`CG_SERVICE_HOME`; older
installs `/var/lib/claude-gateway`). Restore into that root, as that account, with the service
stopped:

```bash
sudo systemctl stop channelgate
# put the blob and the key where the service account can read them, then:
sudo -u channelgate env HOME=/var/lib/channelgate CHANNELGATE_DIR=/var/lib/channelgate \
  CG_BACKUP_FILE=/var/lib/channelgate/backups/config.tar.gz.enc \
  CG_BACKUP_KEY_FILE=/var/lib/channelgate/.backup-key \
  bash scripts/restore-config.sh          # run from the checkout; it asks you to type RESTORE
sudo systemctl start channelgate
```

The backup holds the gateway database, `config/` and the channel metadata. It does **not** hold the
engine sign-ins (the Claude Code and Codex logins of the operator or service account, and the
gateway's own sign-in directories under `engine-state/`): sign the engines in again on the new
machine before the first message. `docs/OPERATIONS.md` → *Backup and restore* lists every entry
of the runtime root as backed up, deliberately excluded or regenerable. After an update, take a
fresh backup before `npm run restore:drill`: the drill requires the restored schema to match the
installed release.

> ⚠️ Without the key the backup cannot be decrypted. If you used the generated
> `~/.channelgate/.backup-key`, copy that file somewhere safe — it's the only way to restore.

## Where data lives

Channel **working folders** (the "discussions" — where the agent runs, reads/writes files,
uploads, `AGENTS.md`) live in a visible **`~/ChannelGate/<platform>/<channel>/`** (override the root
with `CG_WORKSPACE_DIR`), where `<platform>` is `slack`, `teams`, or `google-chat` — taken from the
channel's own record, so two surfaces never share a folder. A per-channel custom working folder is
used verbatim and is never namespaced. The hidden **`~/.channelgate/`** holds everything else
(below), with per-channel metadata under `channels/<platform>/<channel>/`.

### Upgrading from Claude Gateway for Slack

The first boot after the update runs `scripts/migrate-channelgate.mjs` automatically, before the
database opens and before Slack connects. It refuses while the old daemon (or a detached background
job, or a self-update transaction) is still running, then moves `~/.claude-gateway/` →
`~/.channelgate/` and each channel's `~/Slack Agent/<slug>/` → `~/ChannelGate/<platform>/<slug>/`,
rewrites stored absolute paths, regenerates every channel's lockdown file, and leaves a `MOVED.md`
breadcrumb behind. Channels with a custom working folder are left exactly where they are. Nothing
is ever overwritten: an existing destination is skipped and reported.

Preview it first:

```bash
node scripts/migrate-channelgate.mjs --dry-run   # prints the plan, changes nothing
```

If the migration refuses or fails, the daemon keeps serving from the OLD paths (it pins
`CHANNELGATE_DIR` / `CG_WORKSPACE_DIR` back to them for that process) and logs what to clear.
`CLAUDE_GATEWAY_DIR` and `CLAUDE_GATEWAY_DB` are still honoured — with a one-time deprecation
warning — for one major; rename them to `CHANNELGATE_DIR` / `CHANNELGATE_DB`. Re-run
`sudo bash scripts/install-systemd.sh` to move the service to the new unit; the installer removes
the pre-rename one first.

**Checkouts cloned from the previous repository.** The code moved to
`https://github.com/makeitfutureDev/channelgate` on 2026-09-03 with a fresh history (one initial
commit of the scrubbed tree); the old `claude-gateway-slack` repository is a read-only archive. Point
an existing checkout at the new repository and reset it onto the same tree — a plain `git pull`
cannot fast-forward across unrelated histories, and the updater refuses a diverged checkout by
design:

```bash
git remote set-url origin https://github.com/makeitfutureDev/channelgate.git
git fetch origin
git reset --hard origin/main      # identical files, new history
```

Then restart the service once: the updater compares the running revision with the checkout's
`HEAD` before it touches anything. To rename the checkout directory as well (the launch layout is
`~/Code/channelgate`), stop the daemon, move the directory, and repath every store that recorded the
old location — the channel records whose `workDir` is the checkout, Claude/Codex session state, the
per-channel lockdown files and the installed service definition:

```bash
node scripts/migrate-channelgate.mjs --repath --from "$OLD_CHECKOUT" --to "$NEW_CHECKOUT"
node scripts/migrate-channelgate.mjs --verify --from "$OLD_CHECKOUT" --to "$NEW_CHECKOUT"   # must print 0
```

The repath rewrites the service definition's `WorkingDirectory` and prints the reload command
(`systemctl --user daemon-reload`) to run before starting the service again. See
`docs/OPERATIONS.md` → `--repath`.



Everything runtime is under `~/.channelgate/` (override with `CHANNELGATE_DIR`): config,
sessions, logs, and—only when installed—the local Whisper executable in
`tools/whisper/v1.9.1/` plus `models/whisper/ggml-large-v3-turbo.bin`, and the small
`ggml-tiny.bin` and `ggml-silero-v5.1.2.bin` a voice call uses to hear "unmute". This directory is **not** in
the repo—back it up if you want to preserve config/sessions. Advanced deployments may override
`WHISPER_CLI_PATH`, `WHISPER_MODEL_PATH`, `WHISPER_LISTENER_MODEL_PATH`, `WHISPER_VAD_MODEL_PATH`, `WHISPER_FFMPEG_PATH`, or the five-minute
`WHISPER_TIMEOUT_MS`.

## Troubleshooting

- **"localhost refused to connect"** — the daemon isn't running. `systemctl status channelgate`;
  restart with `sudo systemctl restart channelgate` (or `npm start`). Check
  `journalctl -u channelgate` and the runtime root's `logs/`.
- **Bot won't answer in a channel** — the author must be **approved** (Users tab) and the bot
  must be **@mentioned** (DMs need neither). New channels are fail-closed.
- **Images come back as "HTML"/can't read** — the Slack app needs the `files:read` scope; update
  the manifest and **reinstall** the app.
- **Voice transcript is unavailable** — check **Settings → Voice notes**: if it says the switch is on
  but not installed, it names what is missing. Run `npm run whisper:install` as the account the
  daemon runs as (on a system-service install: `sudo bash scripts/install-systemd.sh --with-whisper`)
  and follow the missing `ffmpeg` guidance. Otherwise click **Generate transcript** on the Slack
  voice note, then mention the bot again or react 🤖. Setup treats selected local provisioning
  failure as fatal; an update warns and keeps the gateway online.
- **Codex 401 / won't run** — `codex` isn't authenticated; run `codex login`.
