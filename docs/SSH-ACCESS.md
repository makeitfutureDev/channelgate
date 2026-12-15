# SSH access to channel containers

## Shared outbound SSH key

For agents connecting **to other servers**, every channel on one gateway shares one Ed25519
identity. The daemon creates it once under `<gateway-root>/config/agent-ssh/` and mounts only
that directory, read-only, at `/home/agent/.ssh/channelgate`. Other HOME files and existing local
SSH keys, configuration and known_hosts remain separate. Project/admin containers, scheduled and
background runs use the same key; recreated containers retain it. A `/sudo` host run uses the
same host-side identity, whose path is supplied in its runtime preamble.

Ask an agent in any channel for its public key, or read:

```sh
cat ~/.ssh/channelgate/id_ed25519.pub
```

Add that single line to the intended remote account's `~/.ssh/authorized_keys`. Then connect with
the normal SSH client (substitute the authorized account and server):

```sh
ssh -i ~/.ssh/channelgate/id_ed25519 -o IdentitiesOnly=yes \
  -o BatchMode=yes -o ConnectTimeout=15 \
  -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p' user@server.example.com
```

Keep SSH host-key verification enabled. This key does not approve a destination or enable the
channel's Network switch; existing per-channel egress approvals still apply. It is distinct from
developers' personal keys for SSH **into** ChannelGate described below. Separate gateway
installations generate separate identities; this is not one vendor-wide private key.

The shared private key is intentionally readable by anyone with shell access in an agent
container. A read-only mount prevents modifying the central pair, not copying it. Never paste,
upload or log the private key. Grant the public key only the remote account access intended for
all authorized channels. Existing per-channel keys are retained for migration; agents return the
shared `.pub` file by default and do not generate replacements.

The first upgraded run recreates old containers to add the new mount using the existing lease
drain rules. No container-image rebuild is needed for this host-side bind mount. Startup and
container preparation validate the pair; incomplete, corrupt or linked files fail closed instead
of silently rotating the key. Preserve `config/agent-ssh/` when moving or restoring a gateway;
`npm run backup` includes it in the encrypted config backup. Losing the entire directory requires
restoring it from backup to retain access already configured on servers.

## Developer access into channel containers

Developers can open a real SSH session — terminal, VS Code Remote-SSH, sftp, port forwards —
inside the channel container selected for their current role, matching their own ordinary chat
turns, without any account on the gateway host and without any container ever listening on a
port. One key per person,
registered once from chat; an admin, a channel manager and the owner of a direct message enable
their own access per channel at once, and anyone else's request waits for a manager's approval
card; the container stays up for as long as a session is open.

## How it works

```
laptop ──ssh──▶ gateway host: login account `channelgate-ssh`
                  sshd Match block → ForceCommand cg-ssh-attach (no pty, no forwarding, no shell)
                    │  unix socket: which key, which channel
                    ▼
                ChannelGate daemon (src/gateway/ssh-broker.js)
                  key → registered user → channel admits them → SSH grant → not home-mounted
                  container lease (never idle-stopped while the session lives)
                  prepares <artifacts>/ssh/{sshd_config,authorized_keys}, refreshes the Claude relay
                    │  podman exec -i <container> cg-sshd      (sshd -i on stdio, unprivileged)
                    ▼
                the channel container: the developer's ssh client completes a SECOND handshake with
                this sshd, so the pty, the shell, sftp and every port forward live in the container
```

Two hops, on purpose. The outer hop authenticates the person and names the channel; everything a
client could ask of the host is denied there (`restrict` on every key line, `ForceCommand`,
`PermitTTY no`, no forwarding, no agent, no rc file). The inner hop is a full SSH session served by
an sshd running *inside* the container as the unprivileged `agent` user, in inetd mode on the byte
stream the daemon piped through. The container's network namespace is where forwards land, which
is what makes VS Code Remote-SSH and "forward my app's port 3000" work.

## Operator setup (once)

Prerequisites on the gateway host: `openssh-server` with `Include /etc/ssh/sshd_config.d/*.conf`
at the top of `/etc/ssh/sshd_config` (Debian/Ubuntu default), a Node install the installer can find (it looks on root's `PATH`, then in the invoking user's and the service account's `~/.local`, nvm, volta and fnm trees, then the system locations; `CG_NODE_BIN` overrides), and the channel
image rebuilt at spec 1.4.0 or later (`npm run build:image` — it now ships `openssh-server` and the
`cg-sshd` helper; containers are recreated on their next turn).

```bash
sudo CG_SSH_HOST=ssh.example.com CG_SSH_PORT=22 bash scripts/install-ssh-access.sh
```

`CG_SSH_HOST`/`CG_SSH_PORT` are the address and port at which developers reach **this machine's
sshd** — a NAT-forwarded port on the office router, a VPN name, a bare IP. They are NOT the
gateway's web URL: a hostname behind an HTTP proxy such as Cloudflare never carries SSH, and the
connection block would simply hang. The installer probes the address and compares the answering
host key with this machine's own; a different key aborts, no answer is a warning (NAT hairpin
often refuses a self-connection). The recorded values live in `endpoint.json` and go straight
into every `channel_ssh` (action `show`) block, so fix them by rerunning the installer.

The installer is idempotent and creates:

- the login account (`CG_SSH_USER`, default `channelgate-ssh`): system account, locked password,
  home under the attach dir, `/bin/sh` only so sshd can run the forced command;
- the attach directory (`CG_SSH_DIR`, default `/var/lib/channelgate-ssh`), owned by the daemon's
  account and group-owned by the login account (mode 2750): `endpoint.json` (what developers are
  told), the daemon-exported `authorized_keys` (0640) and the daemon's `attach.sock` (0660);
- root-owned copies of `scripts/cg-ssh-attach.mjs` and `scripts/cg-ssh-authorized-keys` under
  `/usr/local/lib/channelgate/` (the login account cannot read the checkout; sshd insists an
  `AuthorizedKeysCommand` is root-owned);
- `/etc/ssh/sshd_config.d/channelgate.conf`, validated with `sshd -t` and reloaded.

Other knobs: `CG_SSH_PORT` (the host sshd's port, default 22), `CG_SERVICE_USER` when the daemon
does not run as `channelgate`/`claude-gateway` (it defaults to the checkout's owner),
`CG_NODE_BIN`. The installer keeps a root-owned COPY of the Node binary beside the wrapper (`/usr/local/lib/channelgate/node`), because the login account cannot traverse a per-user install under a private home; re-run the installer after upgrading Node or after an update that changes `scripts/cg-ssh-attach.mjs`. It never fails silently: every abort names the failing line.

The daemon needs no restart: it checks the directory every minute, closes any session records a
previous daemon left open, exports the registered keys and binds the socket. Its boot log says
`[ssh] attach socket …`. Until then every key registration (`add_credential` with type
`ssh_key`) answers that the host is not set up
yet, and `channel_ssh` (action `show`) names the installer.

## Developer flow

1. **Register your key once**, in any channel or DM with the assistant:
   "add my SSH key `ssh-ed25519 AAAA… me@laptop`" (the `.pub` line, never the private key). The
   assistant answers with the SHA256 fingerprint (`add_credential` with type `ssh_key`;
   `list_credentials` and `remove_credential` with the same type list and remove your keys). Keys
   are per person, up to five, and a key can belong to one account only.
2. **Ask for your own access**: say "enable SSH access for me" in that channel
   (`channel_ssh` with action `grant` and no `user` argument, or your own id/mention). Anyone who
   may talk there may ask — an admin or an approved user the channel's access policy admits; there
   are no guests, so nobody outside those two gets this far. What happens next depends on who you
   are there (since 2026-12-05), on every chat system:
   - an **admin**, one of the channel's **managers** (Settings → Access → who may manage: an
     approved member where the channel is managed by its members, a listed person where it is
     managed by a list) and the **owner of a direct message** get it at once;
   - **anyone else** — an approved user in a channel that only admins or listed managers manage —
     is told the request is *awaiting approval*. The exact call is saved with no
     deadline and survives a restart; an approval card is posted in the thread, and the gateway
     applies the grant when one of the channel's managers (or an admin) approves it. The
     requester's own click does not count, Auto mode never answers it, and the grant is refused
     at the click if the requester has lost access to the channel meanwhile. A manager can also
     skip the card and grant directly ("grant SSH access to @person"). On a chat connection that
     cannot deliver clickable cards (Google Chat over Pub/Sub), that direct grant, or the admin UI's
     pending approvals list, is how it is approved.
   The rule is asked on every request by someone who holds no grant, not only the first: after
   your access is removed, getting it back is a new request. Personal key registration and
   removal need no approval (a key alone opens nothing). Grants are per channel, audited as
   `channel_meta_changed` (`sshUsers`) plus `ssh_self_grant_approved` (requester and approver)
   when a card was approved, and never admit someone the channel's access policy would refuse.
   Managers grant or revoke access for other people; that is automatic for a manager (since
   2026-10-07) and refused for anyone else. A grant names its person exactly (user id or
   @mention); a value that is neither, nor the id of an account the gateway knows, is refused and
   nothing is stored. A revoke also accepts the display name "show SSH access" lists beside each
   id (case-insensitive, a leading `@` ignored), matched only against the people who hold access
   in that channel: one match is revoked and named with its id, a name several holders share is
   refused with their ids, and a name nobody there has is refused with the list of who has access.
   To remove your own access, say "remove my SSH access" (`channel_ssh` with action `revoke`, no `user`);
   that is always immediate.
3. **Connect**: "show SSH access" in the channel prints the block to paste into `~/.ssh/config`:

   ```
   Host acme-app
     HostName acme-app
     User agent
     ProxyCommand ssh channelgate-ssh@gateway.example.com acme-app
   ```

   Then `ssh acme-app`, `sftp acme-app`, `ssh -L 3000:localhost:3000 acme-app`, or VS Code
   Remote-SSH → `acme-app`. The channel rides in the ProxyCommand: one key, one config block per
   channel, several channels at once. The first connection records the channel's own host key.

To open VS Code directly on the channel folder, use the command "show SSH access" prints:
`code --remote ssh-remote+acme-app <channel folder>`. Connecting from Remote-SSH's own menu opens an
empty window instead; its File → Open Folder dialog starts in the channel folder (a custom work
folder included), because every session seeds `files.dialog.defaultPath` in the container's VS Code
machine settings — merge-only, and never over a value you set yourself.

Inside, you are user `agent` in the channel's work folder (an interactive login starts there;
image spec 1.5.1), with the same environment an engine turn gets and the channel's persistent
`/home/agent` for their runtime scope (installed tools, `gh`/`vercel`/`supabase` logins, Claude and
Codex history). Current organization admins use the admin container and legacy HOME (`cg-…`);
members use the separate project container and HOME (`cgp2-…`). The work folder is
shared, and Claude/Codex conversation files are shared across both roles for the built-in Claude
Code and Codex logins (an added license keeps its sessions in each role's own HOME, the adapter
fact `channelHistory`). CLI logins, settings,
MCP payloads and native background-job databases stay separate. "Show SSH access" names the
requester's scope. SSH rechecks roles while connected; a scope change disconnects the session
before preparing more credentials, and reconnecting selects the current scope. The existing
Admin-mode + `containerFullAccessHome` refusal still applies to everyone.

The shared transcript directories live under `~/ChannelGate/.runtime-history/<installId>/<platform>/<slug>/`
(or beside the configured runtime artifact root). Both containers mount them into
`/home/agent/.claude/projects`, `.codex/sessions` and
`.codex/archived_sessions`. They contain no login files, file-backup snapshots or native SQLite job state.
The first use copies legacy project history additively, after project writers finish, without
changing the original HOME. Divergent files or unsafe links stop migration without overwriting.
Legacy admin history remains in its original HOME for a reviewed import: older versions could
copy host `/sudo` transcripts there, so it cannot safely be published wholesale.

**Two Codex limits (Codex 0.174, found 2026-12-12).** Codex lists sessions from an index in each
HOME (`~/.codex/state_5.sqlite`), not from the session files, and that index stays separate per
role because it holds account, remote-control and tool records. A conversation the other role
started is therefore missing from `codex resume`'s picker until it has been opened once by id:
`codex resume <id>` (the command on the thread's Settings → Diagnostics page) opens it with its
content, and from then on that role's picker lists it. Claude Code reads the shared files
directly and is not affected. Second, archiving a Codex session inside a channel container fails
with `Cross-device link (os error 18)`: the session and archive directories are two separate
mounts, and Codex archives by moving the file between them. The session stays where it was and
nothing is lost. Merging the two mounts fixes it and needs every channel container recreated;
that change is not made yet.
`codex` in a session is the channel's **selected Codex license**, in that license's own directory
in the channel's HOME — the same account a chat turn of that channel runs on:

- the license the channel is set to (its own engine, else the gateway default) when that is a
  Codex license the channel may use: the gateway's own sign-in, Codex EU, an added ChatGPT
  sign-in, the channel's own account, or an API-key / cloud-provider / custom-server license;
- in a channel that runs on Claude Code, the channel's Codex sign-in instead: the gateway's own
  when the channel's Approved harnesses admit it, else the first admitted sign-in license, else —
  when no sign-in is admitted — the first admitted API-key or cloud license (what typing `codex`
  in chat picks there);
- when the channel may use no Codex license, or the selected one could not be placed (not signed
  in on the host, the egress proxy not this container's network), `codex` is **not signed in** and
  says so on start (`codex: …`). It is never replaced by another account's.

A sign-in is the access-only relay file a turn writes (a proxy placeholder, no refresh token; in
the legacy bridge mode the gateway's own sign-in is the mounted host file and the dedicated ones
are unavailable, as in a turn). An **API-key, cloud-provider or custom-server license** has no
sign-in file: the wrapper starts `codex` with that license's provider settings and with the
channel's *placeholder* for its key, which the gateway's egress proxy swaps for the real key on
that license's own server only, and only while the channel has live work — your open session
counts. The key itself never enters the container, so such a license needs the egress proxy (it
is refused by name in the legacy bridge mode). `OPENAI_*` names and the provider's own SDK names
(`AWS_*` on Bedrock, the Google names on Vertex) from your secrets are dropped for that `codex`,
as they are for a turn. A license that serves only the models it lists starts on the channel's
model when the license lists it, else on the license's default, else on its first listed model;
`-m` on your command line still wins. The session's shell carries no `CODEX_HOME`: the `codex` wrapper
names the selected license's directory itself, so a `CODEX_HOME` you type — the footer's Resume
command names its session's directory — wins. A program that starts the pinned CLI directly
(`/usr/local/bin/codex`), bypassing the wrapper, reads `~/.codex`. The session stays on the
selected license: it does not move to another license of a pool the way a turn does.

`codex` in a session also gets what a chat turn's Codex gets:
the gateway tools, your own Composio accounts as `composio-user`, the channel's as
`composio-agent`, the channel's selected MCP servers and your channel secrets. Started from your
home, `/` or a parent of the channel folder it moves into the channel folder so its `AGENTS.md`
applies. Like Claude's claude.ai connectors, the ChatGPT connectors of the shared Codex sign-in
(`codex_apps`) are off in a session except apps the channel selected — they belong to the
operator's account. For any other command, `with-secrets <command>`
runs it with your channel secrets (bare `with-secrets` prints how to load them into the shell).

Codex's own sandbox (bubblewrap) will not start while the container's added capabilities are held,
so the session's `codex` starts without them whenever Codex enforces a sandbox itself — the same
rule a chat turn follows — and keeps them only when your command runs without one:
`--dangerously-bypass-approvals-and-sandbox` (`--yolo`), `-s danger-full-access` /
`--sandbox=danger-full-access`, `-c sandbox_mode="danger-full-access"`, or the same setting at the
top of the session's `config.toml` with no profile selected. Shell commands inside the
sandbox then simply run; a no-sandbox run can still write the image's toolchain.

`agy` (Antigravity, Beta) in a session is the channel's **Antigravity personal Google sign-in
license** when the conversation is set to Antigravity: its engine or license pool (its own, or the
gateway default's when it has none) names such a license, or its Approved harnesses explicitly
name one or the Antigravity harness — an unset list is not enough. It is the license the
conversation is set to, else the first such one that is signed in. It starts the image's
pinned CLI in a private session home under
the channel's artifact folder (`agy/home-…`) holding the session's MCP servers (the gateway tools
for you on the `ssh` toolset, `composio-user`, the channel's selected servers) and a copy of the
license's sign-in. No approval hook is installed: Antigravity asks you in the terminal, in its own
review mode. The Google identity names of your secrets (`GEMINI_API_KEY`, `GOOGLE_*` project and
endpoint names, `AGY_*`) are dropped for it, as for a turn. A sign-in the CLI refreshed goes back
to the license (later expiry, same sign-in only) when your last session in the channel ends, and
the session home is removed then. A license that is not signed in makes `agy` refuse with the
terminal command (`npm run agy-login -- <id>`). In any other conversation `agy` only says
that this conversation does not use Antigravity and that an admin can select an Antigravity
license for it: no sign-in copy is made and Google's endpoints stay closed. A daemon restart
ends the session; at boot the gateway removes every Antigravity session or turn home left
behind (the copy in it is not written back). The VS Code editor attach gets no `agy` session (a
known limit).

Everyone in a container is that one `agent` user: set your
git identity per session, and expect to see other sessions' processes. A daemon restart drops
brokered sessions — reconnect.

### `claude` in a session is a chat turn's Claude

Before your shell starts, the daemon prepares the session the way it prepares a turn in that
channel, refreshes it every 20 minutes while any session is open, and re-prepares it within a
second of a change that concerns it (a secret or MCP selection added to the channel, an
organization secret, your own secrets or Composio token). A `claude` that is already running
keeps the environment and servers it started with, like any process. For a NEW secret the
running `claude` needs no restart: `list_credentials` (type `secret`) is live, `CG_SESSION_ENV` names the session's
current env file, and the assistant sources it in the same command (`. "$CG_SESSION_ENV"; gh …`).
A new MCP server does need a new `claude`; the SSH connection itself needs no reconnect. What a
session gets:

- **The channel's tool policy and MCP allowlist** — the same lockdown file every turn runs with.
- **The same MCP servers a turn gets:** the gateway's control tools (memory, schedules, skills,
  channel settings, the conversation's own chat tools (history, files, and on Slack its native
  tables, charts and Lists); not the background-job, progress and approval-card
  tools, which speak into a thread a session does not have), `composio-user` for YOUR connected
  accounts, `composio-agent` for the channel's, the Make connection and the channel's selected catalog
  servers — and nothing else (`--strict-mcp-config`): the operator's own claude.ai connectors
  are not loaded.
- **The same skills a turn by you gets:** the channel's granted skills (organization and
  conversation grants, its skill template included), the gateway's own `gateway-usage` and
  `channel-memory`, the channel's custom agents, and YOUR personal skill grants — passed to
  `claude` as `--plugin-dir`s (the turn's content-addressed `gateway-shared-skills` plugin, and a
  `gateway-user-grants` plugin in your own session directory that no other developer's session
  names; it is removed with your session files). A Lean channel gets only the gateway's own
  skills, as its turns do, except for an organization admin in an Admin channel. A changed grant
  reaches the next `claude` you start, like a new MCP server. Not delivered: plugin packages
  (granted `.claude-plugin` / `.codex-plugin` packages, whose hooks and servers load only on an
  authorized live admin turn) — their skills are missing in a session. Codex reads the work
  folder's `.agents/skills` itself, so it has the channel's shared skills; your personal skill
  grants reach `claude` only (Codex has no per-process skill folder, and its home in the container
  is shared by everyone with access to the channel).
- **The run environment:** the organization's, your own and the channel's secrets, by the names a
  turn is told about, sourced by the `claude` wrapper so Claude's tools have them. Your shell can
  read them too (`env`), exactly as a turn's process can read its own. Behind the egress proxy
  (the default) they are **placeholders** — see "Network and secrets inside a session" below.
- **The gateway's Claude login, shown as the account it is:** `/status` says "Claude Max
  account" with the operator's organization and email, `/usage` shows the plan's windows, and the
  default model is the plan's. It is the operator's login (the same one every turn uses): your
  session's usage counts against it. Claude reads the login from an access-only file the daemon
  writes and refreshes; it holds no refresh token and is removed when the container's last session
  ends. Behind the egress proxy its access token is the channel's relay placeholder (the plan,
  expiry and rate tier beside it are the real login's — they are facts, not secrets), so the file
  is useless outside the container. `claude -r <session id>` resumes a native session stored in
  the shared channel history, including ordinary conversations created by the other role.
  Host `/sudo` history stays separate; it is never copied back into shared channel history.
- **Unless the channel is set to another Claude license.** When the channel's own license (or,
  for a channel that names none, the gateway default) is a Claude license an admin added — a
  second Claude sign-in, a custom server, an Anthropic API key, a Bedrock/Vertex/Foundry route —
  and the channel may use it, `claude` in a session is THAT license, as the channel's turns are:
  it runs in the license's own directory (`~/.cg-licenses/<id>`), with the provider settings a
  turn gets and the channel's placeholder as its credential. Nothing of that license is written
  into the box — no login file, no key, no token — so `/status` shows a token from the
  environment ("Claude API") rather than a plan, and Claude Code may ask once whether to use
  the key it finds in the environment. Keys, endpoints and cloud settings your shell or secrets
  carry are dropped first, exactly as for a turn on that license. A license with its own model
  list starts on the channel's model when the license lists it, else its first; your own
  `--model` wins. It needs the egress proxy (only the proxy can turn the placeholder into the
  credential) and, for a sign-in, a signed-in license: when it cannot be placed `claude` prints
  why and is signed out in that license's directory — the gateway's own login never stands in.
  Every other channel — one on the gateway's Claude login, a Codex channel, a channel on a
  shipped provider harness — keeps the gateway's own login above, unchanged.
- **Unless the channel does not approve it.** The gateway's own login is the license `claude`. In
  a channel whose Approved harnesses leave it out, a session never gets it: `claude` there is an
  added Claude license the channel may use (a sign-in before a keyed one, placed as above), and
  when there is none it prints `claude: no Claude license is usable in this channel — claude in
  this session is not signed in` and starts signed out. The access-only login file, the account
  record and the editor token an earlier session left are removed, and the egress proxy refuses
  the gateway's login for that channel whatever is still lying around. Approve Claude again and
  the next refresh (or reconnect) restores it. Signing in to your own Anthropic account inside
  the container is your own account, not a gateway license, and is not affected.

Codex over SSH uses the same selected license as a channel turn (above); the `ssh_session_start`
event records it as `codexLicense`, with `codexProblem` when it is not signed in — and Claude's as
`claudeLicense` (`claude` for the gateway's own login, empty when the channel may use none), with `claudeProblem`. "show SSH access" in the
channel prints what a session gets. If a part could not be prepared — no Claude login on the
host, a channel whose Composio session is unavailable — the attach still succeeds and the daemon
log names the part.

## Network and secrets inside a session (the egress proxy)

Channel containers run with `--network none` and reach the outside only through the gateway's
egress proxy (image spec 1.6.0). An SSH session is inside that container, so the same rules apply:

- **The proxy environment is set for you.** sshd starts every session with a clean environment,
  so the daemon writes the complete proxy/CA set (`HTTP(S)_PROXY` → `http://127.0.0.1:3128`,
  `NO_PROXY`, `NODE_USE_ENV_PROXY=1`, the CA-bundle variables → `/run/channelgate/egress-ca.pem`,
  `CG_EGRESS=proxy`), Chromium's proxy arguments for your own `agent-browser`
  (`AGENT_BROWSER_ARGS`) and `GIT_SSH_COMMAND` into the session's one `SetEnv` line, and again at
  the top of the session's env file — so `. "$CG_SESSION_ENV"` (and `with-secrets`, and the
  `claude`/`codex` wrappers) re-assert them if a shell changed them. `ALL_PROXY` is unset. The
  channel's *Allow network* switch is enforced there: off, only the engine endpoints and the
  channel's connectors answer (`curl` gets `403 network-off`); on, any public host.
- **Secrets are placeholders.** Every secret with an egress rule (the built-in GitHub, Vercel,
  Supabase, Make and Composio names, or one an admin marked *Used on hosts*) is a `cgph_…`
  placeholder in your environment. The proxy swaps in the real value only on that secret's hosts,
  so `gh`, `vercel`, `git` over HTTPS and `curl -H "Authorization: Bearer $TOKEN"` work as usual and
  `printenv` shows nothing worth copying out. A secret without a rule is still the raw value and
  flagged *unprotected* (the session status and `session.md` name it); with *Withhold unprotected
  secrets* on it is not in the session at all.
- **Your personal secrets pause while someone else is attached.** A personal placeholder swaps
  only while its owner is working in the channel (a turn, a job or your own session) and **no other
  person** has an SSH session open there. While one is, the proxy answers
  `403 secret-refused … another-person-ssh-session` for your personal secrets — and for every other
  member's personal secrets while you are attached — and each turn's credential note says
  personal secrets are paused. Channel and organization secrets are not affected.
- **`-L` forwards to external hosts no longer work.** A local forward is dialled from inside the
  container, which has no route: `ssh -L 5432:db.example.com:5432 acme-app` fails. Forwards to
  container-local ports (`ssh -L 3000:localhost:3000 acme-app`) and every `-R` forward are
  unchanged. Reach an external database through the channel's VPN/database helper, or ask an admin
  to approve its exact host and SSH port using `channel_hosts` (action `allow_ssh`) and connect from inside
  using `cg-egress-connect` as the SSH ProxyCommand (and `-p` for a custom port).
- **Outbound SSH goes through a helper.** `git clone git@github.com:org/repo.git` works in a
  session as is: `GIT_SSH_COMMAND` runs `ssh -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect
  %h %p'`, which asks the proxy for a raw tunnel. The proxy allows one only to `github.com:22` and
  the channel's declared raw hosts, and only with *Allow network* on. For your own `ssh`, pass the
  same option (`ssh -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p' user@host`) or
  add it to a config of your own — the gateway never writes the shared `~/.ssh`. The first
  connection asks you to accept the host key as usual. The proxy **cannot inject an SSH key**: you
  authenticate with a key you bring (agent forwarding is off, so it has to be in the box, where
  everyone in the channel can read it — prefer a deploy key scoped to one repository), and a
  destination-restricted key broker is a later item.
- **VS Code servers.** Client versions the image pre-installs need no download. For any other
  version the Remote-SSH installer's `curl` goes through the proxy environment, so it needs *Allow
  network* on; with it off, set `"remote.SSH.localServerDownload": "always"` on your laptop so the
  client downloads the server and copies it in over the session.
- **The editor token file.** `<artifacts>/vscode/claude-token` (read by the `claude` wrapper
  outside an SSH session, e.g. an operator's `npm run attach` terminal or `npm run vscode` window)
  holds the same relay placeholder, and is removed when the container's last session ends as well
  as when the last operator attach in the container ends. An open `npm run vscode` window or
  `npm run attach` terminal counts as live work for the channel's own and organization secrets and
  the Claude and Codex logins, never for anyone's personal ones.

Under the legacy *Legacy open network* mode, a channel's `rawNetwork` escape or a `/sudo` thread
none of this applies: values are real, and the network is the container's own.

## What the daemon checks on every connection

- the presented key is registered (unknown keys are refused before anything else is looked up);
- the channel exists and admits that user (`isAuthorized()`: an admin or an approved user — there
  are no guests — within the channel's access policy, its named members and its exclusions; a
  direct message has no policy);
- the user is on the channel's `sshUsers` grant list;
- the channel would **not** mount the operator's home: while a channel is in Admin mode and the
  gateway's `containerFullAccessHome` switch is on, SSH is refused with that reason. That mount
  is for an admin's own chat turns, never for a developer's shell.

Every refusal is one line in the developer's terminal naming the remedy, and an
`ssh_attach_refused` event. Every accepted session is an `ssh_session_start` / `ssh_session_end`
pair in `events` and a row in `ssh_sessions` (who, which channel, from where, how long, why it
ended); `channel_ssh` (action `show`) lists the live ones.

## Security model, plainly

- **The host side can do nothing.** `channelgate-ssh` has no password, no shell of its own, no
  container access and no home content; sshd forces the attach wrapper and denies pty, forwarding,
  agent forwarding, tunnels and rc files; every exported key line repeats `restrict,command=`.
  A bug in the wrapper escapes to an account that can only talk to the daemon's socket, and the
  daemon re-verifies everything.
- **Nothing listens.** The in-container sshd runs on stdio for one session; there is no port on
  the host or in the container. The host sshd's single port is the only door.
- **Revocation is immediate for new connections** (the host file is regenerated on every key
  change; the container file on every attach). An already-open session ends when it disconnects;
  a manager who needs it gone now stops the container (`podman stop`) or restarts the daemon.
- **Sessions hold a container lease.** The idle reaper and the max-running eviction never stop a
  container with a live session, and a container rebuild waits for the session like it waits for
  a run. `ClientAlive` inside the container reaps a dead TCP peer in about three minutes, so a
  laptop that vanished cannot pin a container forever.
- **A session has the channel's secrets, like a turn does — as placeholders.** They sit in
  per-developer files under the channel's artifact dir (`ssh/users/<id>/`), selected by the
  `CG_SSH_USER` name sshd sets from the developer's own key line and admits nothing else for. The
  files are per developer for correctness — your `composio-user` is yours — not for secrecy from
  each other: everyone in the box is one uid, and a shell can read a running turn's
  `/proc/<pid>/environ`, the CLI logins in `/home/agent`, the Codex sign-in mount and the Claude
  login file anyway. Behind the egress proxy that is bounded: what anyone in the box can read is a
  placeholder that only works from inside it, on its declared hosts, while the channel has live
  work (a personal one only while its owner is here and nobody else is attached); the MCP tokens
  are relayed by the daemon and never in the box at all. Unprotected secrets and the CLI logins in
  `/home/agent` are still real. Grant SSH as you would grant a login to the project box.
- **The Claude login file holds no refresh token.** It cannot rotate the operator's session or
  sign the host out; it expires with the access token and is rewritten by the 20-minute refresh.
- **Claude never self-updates inside a channel** (`DISABLE_AUTOUPDATER=1` on every container): a
  copy it once installed into `~/.npm-global/bin` — first on the image PATH — had replaced the
  pinned CLI for every turn in that channel and shadowed the login wrapper.
- **Agent forwarding is off** inside the container: every session is the same uid, so a forwarded
  agent would be usable by anyone else in the box.

## Files and troubleshooting

| Where | What |
| --- | --- |
| `/var/lib/channelgate-ssh/endpoint.json` | host, port, login account, attach command (installer-written) |
| `/var/lib/channelgate-ssh/authorized_keys` | every registered key, `restrict,command=` (daemon-written) |
| `/var/lib/channelgate-ssh/attach.sock` | the daemon's attach socket (0660, group = login account) |
| `/etc/ssh/sshd_config.d/channelgate.conf` | the Match block for the login account, plus an `AllowUsers`/`AllowGroups` line when the host restricts logins |
| `<artifacts>/<platform>/<slug>/ssh/` | `sshd_config` (its one `SetEnv` carries the container env + the proxy set), `authorized_keys`, `host_key` for the container (identical path inside) |
| `<artifacts>/<platform>/<slug>/ssh/users/<id>/` | one developer's `env` (proxy set first, then secrets — placeholders behind the proxy), `session.md`, `settings.json`, `mcp.json`, `claude-login.sh` (only in a channel set to an added Claude license: that license's directory, provider settings and the channel's placeholder — never a key or a token), Codex's `codex-login.sh` (which license's directory `codex` runs in, and for an API/cloud license its provider settings and the channel's placeholder — never a key), `codex-args.sh` + `codex-secrets.json` (the capability only) |
| `<artifacts>/<platform>/<slug>/vscode/claude-token` | the Claude login the wrapper reads outside an SSH session (the relay placeholder behind the proxy); removed with the container's last session |
| `gateway.db` → `ssh_keys`, `ssh_sessions`, `events` | keys, sessions, audit |

- *`channelgate-ssh@…: Permission denied (publickey)`* straight away, with nothing in the daemon
  log — the **host** sshd refused the login account before the gateway was ever asked, and a
  refusal by an access list looks exactly like a wrong key. Most often an `AllowUsers` or
  `AllowGroups` line in a hardening file names the machine's real people and not the login
  account. The installer checks this with `sshd -T -C user=channelgate-ssh,…` and appends the
  account to the list inside `channelgate.conf` (lists accumulate; your own line is untouched), so
  rerunning it is the fix (a rerun keeps the configured endpoint). A `DenyUsers`/`DenyGroups`
  match cannot be overridden and stops the installer with the file to edit.
- *`Too many authentication failures`*, or a refusal only on a laptop with several keys — the
  host's `MaxAuthTries` (often 3 on a hardened host) ran out before your agent offered the key you
  registered. Both hops authenticate separately with that same key, and an `IdentityFile` in the
  `Host` block does **not** reach the `ProxyCommand` hop, so pin it in both places:

  ```
  Host acme-app
    HostName acme-app
    User agent
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
    ProxyCommand ssh -p 2222 -o IdentitiesOnly=yes -i ~/.ssh/id_ed25519 channelgate-ssh@gw.example.com acme-app
  ```

  Point both paths at the key whose fingerprint `list_credentials` (type `ssh_key`) shows. If that key lives only in
  an agent (Secretive, 1Password, a hardware key), point them at its **public** key file instead:
  `IdentitiesOnly` then selects that agent key rather than refusing the agent. The generated block
  leaves this out on purpose — a guessed path would lock out exactly those agent-only setups.
- *"this SSH key is not registered"* — register it from chat; the key must be the same one the
  ssh client offers (`ssh -v` shows which).
- *"you have no SSH grant on …"* — say "enable SSH access for me" in that channel. A manager or
  admin gets it at once; anyone else's request waits for a manager's approval card (step 2).
- *"the gateway attach socket is unavailable"* — the daemon is down, or the installer ran with a
  different `CG_SSH_DIR` than the daemon's `CHANNELGATE_SSH_DIR`.
- *Attach fails with `ENOENT` although the daemon looks healthy* (`ss -xl` still lists
  `attach.sock` as listening, but the file is gone) — the socket file was deleted underneath a live
  listener. Restart the daemon to rebind it. Current releases never delete a socket another process
  is serving, and log `already served by another process` instead of taking it over; that line
  means a second gateway on this host is using the same attach directory.
- *`UNPROTECTED PRIVATE KEY FILE` / `bad permissions` for `ssh/host_key` in the gateway log* —
  the channel's host key became group- or world-readable (a copy or a restore). Current releases
  reset it to `0600` before every session; on an older one, `chmod 600` it by hand.
- *Host key changed* warnings — the channel's `ssh/host_key` was removed (a deleted channel
  artifact dir); remove the stale `known_hosts` line.
- *`403 secret-refused … another-person-ssh-session`* — someone else has an SSH session open in the
  channel, so personal secrets are paused (above); it clears the moment they disconnect.
  `channel-idle` means nothing is live in the channel — which a session itself is, so it only shows
  up from a shell outside any session.
- *`cg-egress-connect: the gateway's egress proxy refused github.com:22 (403 Forbidden) —
  network-off …`* — outbound SSH needs *Allow network* on; any other host must be a declared raw
  host. `kex_exchange_identification: Connection closed` right after it is ssh's own echo of that.
- *`cg-egress-connect: server.example.com:2222 is not a declared raw destination for this channel;
  the gateway's egress proxy carries only HTTPS (TLS) to it …`* — with *Allow network* on, an
  undeclared host:port still gets a tunnel, but one the proxy inspects, so only TLS passes. The
  helper sees the proxy's `X-ChannelGate-Tunnel: inspect` answer and refuses a non-TLS client (SSH,
  SQL Server, PostgreSQL) before a byte leaves the container. A client that waits for the server to
  speak first (MySQL, SMTP) gets the same line as a hint after five seconds. Ask for the exact host
  and port with `channel_hosts` (action `allow_ssh`, `{host, port}`).
- *Connection drops on daemon restart* — expected; reconnect.
- *History differs from another person's Slack session* — ordinary Claude/Codex channel histories
  share the same transcript mounts across roles. Compare the channel/install identity and check
  whether first-use project migration has completed. HOME credentials and private host `/sudo`
  sessions remain separate. Old admin-native transcripts require a reviewed import.
- *Host-key warning after a scope change* — each scope keeps its own key at
  `<artifactDir>/ssh/host_key`. Ordinary container rebuilds preserve that file. Ask an operator
  to verify the selected scope's fingerprint before updating the matching known-host entry;
  a changed key by itself is not proof of a harmless rebuild.
- `journalctl -u channelgate | grep '\[ssh\]'` shows binds, sessions and relay refresh failures.
