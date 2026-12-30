# Operations runbook

## Parallel agent runs

In the admin UI, open **Settings → Agent defaults → Parallel agent runs**. Set the total
concurrent agent runs and the slots reserved for live chat/foreground API requests. Reserved
slots are part of the total: 32 total with 2 reserved permits up to 30 background runs.
Interactive requests can use any free slot. Extra work queues; save applies immediately to
existing queues, and lowering the total lets current runs finish. Lowering the total alone
also reduces the reservation when necessary to keep one background slot. This is independent
of **Access & security → Container runtime → Max containers running at once**.

Until an admin value is saved, `MAX_CONCURRENT_RUNS` (default 8) and
`RESERVED_INTERACTIVE_RUNS` (default 2) supply the limits. Stored admin values take precedence.

## Private user Activity dashboard

With the gateway's **Public URL** set to its reachable HTTPS origin, approved users and admins
open the dashboard from their own chat system, by the same rule on Slack, Microsoft Teams and
Google Chat: the typed `/dashboard` (or `/home`), answered privately, and a reply's **Dashboard**
button, which gives whoever clicks it a link for their OWN account when that account may talk in
the conversation right now; on Slack also **Home → Activity → Open live dashboard**. With voice
calls set up ([VOICE-CALLS.md](VOICE-CALLS.md)), the typed `/call` and a reply's **Call** button
open a private browser call bound to that thread the same way, on every chat system. An
automation's ⏰ **Automation** button and the typed `/automation` open that automation's settings
the same way.
A session belongs to the one account that asked and needs that account's chat system connected;
Slack does not have to be. This is served by the existing daemon and does not
require administrator login, a new service or Slack OAuth setup. HTTP is accepted only on loopback
for local development. Forward `/activity/*` to the daemon; preserve Host and Origin, disable
proxy buffering for `/activity/*/stream`, and allow long-lived SSE connections. The bare
administrator `/activity` history page retains its existing authentication.

The private link expires after ten minutes and exchanges once. The browser session it opens lasts
12 hours; a passkey sign-in (or an admin's hand-off from the admin dashboard) lasts 30 days.
Sessions are stored as a hash of the cookie, so they survive a gateway restart, and every request
re-checks the person's approval, the passkey and the admin account, so revoking any of them ends a
session at once. Ask for a fresh link with `/dashboard`. Treat unused links as credentials and
never publish them in a shared channel.
No thread history or admin credentials are exposed to the frontend. Private memberships are
revalidated every snapshot and at least every 15 seconds while connected; transient Slack failures
hide unverifiable rows. Done/Reopen shares Slack completion/reminder state. Working → Idle means
the agent finished replying; explicit completion is still required to hide the thread.

**Activity passkeys.** A person adds or removes an Activity passkey only on the **Manage
passkeys** page itself (Activity Settings → General), which carries its own token that no other
dashboard page or API answer holds. A session older than 10 minutes must first confirm one of the
person's existing passkeys (the confirmation counts for 5 minutes); a person with none is told to
open a new Dashboard link and try again within 10 minutes. Every passkey added or removed sends
its owner a direct message on their own chat system (Slack, Microsoft Teams or Google Chat), so an
enrolment the person did not make is visible to them.

**Starting on voice clips.** A person who turns on *Start on voice clips in agent threads*
(Activity Settings, `/my`, or `change_setting` key `personal.voiceAutoStart`) can reply with a
voice clip in a thread where the agent answered last, and the agent starts without a mention,
with Claude Code and Codex alike. Never on a top-level message, in a direct message, when the clip
mentions someone, or after another agent spoke in the thread. What each chat system needs from the
operator:

- **Slack:** nothing beyond the bundled app manifest.
- **Microsoft Teams:** the all-message setup (*Observe edits and robot reactions on all messages*
  with the app's channel-message permission, `docs/PLATFORMS.md` → *Optional all-message edit and
  reaction events*); it works in channel threads.
- **Google Chat:** the Workspace Events subscriptions of setup step 8 in `docs/PLATFORMS.md`; it
  works in space threads.

The Activity setting says where it works for the person's chat system.

## Who may use the agent: one kind of user

Only organization admins and approved users talk to the agent, in channels and direct messages
alike. A conversation's access setting (**Approved members**, **Admins only**, **Locked — named
members only**) narrows that and never widens it; its **named members** are admins and approved
users it admits whatever the setting.

- **Approving a person.** Either on the admin dashboard's Users page, or from the card the
  gateway posts when a person who is not approved writes to the agent in a channel ("Approve
  <name> as a ChannelGate user?"). Only an organization admin can decide the card, in whichever
  conversation it was posted. Both write the same record change and the same audit event:
  `user_approved` naming who decided (`decidedBy`) and the door (`source`: `admin_ui` or
  `approval_card`); un-approving on the Users page writes `user_unapproved`; the request is
  `user_approval_requested`. One card per person across the gateway; a decline starts a 24-hour
  cooling-off period for that person. A pending card is also on the dashboard's Approvals page,
  and a message the person sends in another conversation says so. A card left in a conversation
  that was archived or that the agent was removed from is retired
  (`user_approval_request_retired`) and the person's next message posts a new one.
  The card is posted only where approval is what the person lacks: not in a direct message, and
  not in an admins-only or locked conversation that does not name them. On a chat connection
  that delivers no card clicks (Google Chat over Pub/Sub) the request is saved and announced
  once in the conversation without buttons: decide it on the dashboard's Approvals page (or
  approve the person on the Users page).
- **Restricted conversations that already name the person.** Approval also lets the person into
  every admins-only or locked conversation whose named members include them. The card gives the
  number as of its posting; it is counted again when the admin decides: the card's result gives
  the number, `user_approved` lists the conversations (`namedIn`, shown on the Activity page
  under Admin & security events), and the Users page names them when the approval is made
  there. To review them first, use the second query below, or untick the person on the
  conversation's access settings (the dashboard marks them "listed, not admitted until an admin
  approves them as a user"). Nobody who is not an approved user can be added to a
  conversation's named members any more, on any settings surface.
- **Named members are kept to people somebody chose.** Switching a conversation from Approved
  members to Admins only or Locked removes the roster the open policy seeded and anyone who is
  not a user, on every settings surface (`channel_access_members_evicted`, count only, beside
  the `channel_meta_changed` row that shows the list before and after). Organization admins,
  members a manager ticked, people ticked in that save and the person making the change stay;
  the person is added when the new policy would not admit them otherwise, and the settings
  surface says so and how many people were removed. Only Slack seeds a roster (recorded per
  conversation as `seededUsers`; a Slack list from before that marker counts as seeded under
  Approved members): on Microsoft Teams and Google Chat every named member was chosen and
  survives a mode-only change. A save that would leave a conversation Locked with nobody named
  is refused (the dashboard answers 400: tick a member in the same save, or choose Admins only).
  Un-approving a person, or taking the admin role from a person who is not approved, removes
  them from every conversation's named members: one `channel_meta_changed` per conversation
  with `source: user_unapproved`, and `user_unapproved` lists them in `removedFrom`. Neither is
  undone by approving the person again. Conversations that share one access list (a linked work
  folder) are changed once, in the conversation that owns the list. If the lists could not be
  read, the approval change is still saved and audited and the Users page says the lists were
  not checked: review restricted conversations' Access settings by hand. Conversations narrowed
  BEFORE this release can still name people who are not users; the second upgrade query below
  lists them.
- **A conversation the agent was removed from.** On Slack, Microsoft Teams and Google Chat the
  chat system's own event marks the conversation archived (`conversation_archived` in the Audit
  feed, with the event as `detail`; the admin dashboard shows it as Archived). Turns there are
  refused, its schedules pause, and a pending approval card posted there is retired so the
  person's next message elsewhere posts a new one. Adding the agent again restores it
  (`conversation_restored`), and so does a message the chat system delivers from it after the
  removal (not a message from before the removal that is replayed after a restart, and not a
  turn the gateway itself started). On Teams a team-wide removal marks the team's own
  conversation and the channels with a Graph subscription, each with the team it was archived
  for (`archivedGroups`); another channel of that team keeps its record until someone writes
  there. The bot added to the team again, the app installed again, or the team unarchived or
  restored brings ALL of those conversations back at once, and their schedules run again on
  their next due minute; a restored channel brings back that channel. A channel deleted on its
  own stays archived when its team returns. To list what is marked:

  ```sh
  sqlite3 ~/.channelgate/gateway.db "SELECT slug, json_extract(data,'$.archivedAt') AS since FROM channel_meta WHERE json_extract(data,'$.archived')=1 AND json_extract(data,'$.archivedReason')='bot_removed';"
  ```
- **Automation stops with its author.** A schedule, reminder or loop fires as the person who
  created it, a background job and its continuation run as the person who launched it, and a
  message interrupted by a restart is replayed as its author. Each asks, when it starts, whether
  that person may still use the agent in the conversation (the rule a typed message meets). If
  not, it does not start: the Audit feed gets `automated_turn_refused` (`origin`: `schedule`,
  `background_agent`, `background_job`, `continuation` or `recovery`), and the thread or
  conversation gets one notice. A schedule is also **paused**: disabled, with the status
  `paused: its creator is no longer allowed to use the agent here` and a `schedule_paused` event
  (`reason: creator_not_allowed`). It stays paused when its creator is approved again; resume it
  on the Automations page (or the `schedules` tool's `update` action), or have a current user create it again. A
  one-time schedule is cancelled instead (its row removed; `schedule_paused` has
  `retired: true`). A schedule with failure notices off, or one that only sends a direct message
  on a match, is paused without a notice in the conversation: the event and the run record are
  the trail. A replay whose author could not be checked (the gateway could not read the records)
  is not run and not counted as a refusal: `run_recover_skip` with `reason: author check
  failed`, and the thread is asked to send the message again.
  Schedules owned by the run API (`api`), by another conversation's agent (`agent:<slug>`) or by
  no author are not affected. To find the paused ones, and the ones that will pause at their
  next fire because their creator is not a user:

  ```sh
  # Paused schedules of people who are no longer users
  sqlite3 ~/.channelgate/gateway.db "SELECT json_extract(data,'$.id') AS id, channel_id, json_extract(data,'$.createdBy') AS creator, json_extract(data,'$.description') AS title FROM schedules WHERE json_extract(data,'$.lastStatus') LIKE 'paused: its creator%';"
  # Enabled schedules whose creator is not an approved user or admin (they pause at their next fire)
  sqlite3 ~/.channelgate/gateway.db "SELECT json_extract(s.data,'$.id') AS id, s.channel_id, json_extract(s.data,'$.createdBy') AS creator FROM schedules s LEFT JOIN users u ON u.user_id = json_extract(s.data,'$.createdBy') WHERE s.enabled = 1 AND json_extract(s.data,'$.createdBy') NOT IN ('', 'api') AND json_extract(s.data,'$.createdBy') NOT LIKE 'agent:%' AND (u.user_id IS NULL OR (COALESCE(json_extract(u.data,'$.approved'),0)=0 AND COALESCE(json_extract(u.data,'$.isAdmin'),0)=0));"
  ```

  The second query covers approval only; a creator who is approved but no longer admitted by a
  restricted conversation (taken off its named members, or excluded) pauses the same way.
- **Upgrading from a release with channel guests or "Everyone in this channel".** Both are gone.
  A conversation stored with access `everyone` behaves as **Approved members** from the first
  start and its record is rewritten on its next save. A person named on a conversation's list who
  is not an approved user is no longer admitted; nobody is approved by the upgrade. Their next
  message there posts the approval card (in a conversation open to approved members or one that
  names them). To see who is affected before or after upgrading, with the daemon's database:

  ```sh
  # Conversations stored with the retired "everyone" mode
  sqlite3 ~/.channelgate/gateway.db "SELECT slug FROM channel_meta WHERE json_extract(data,'$.access')='everyone';"
  # People named on a conversation's list who are not approved users (the former guests)
  sqlite3 ~/.channelgate/gateway.db "SELECT m.slug, j.value AS person FROM channel_meta m, json_each(m.data,'$.allowedUsers') j LEFT JOIN users u ON u.user_id = j.value WHERE u.user_id IS NULL OR (COALESCE(json_extract(u.data,'$.approved'),0)=0 AND COALESCE(json_extract(u.data,'$.isAdmin'),0)=0);"
  ```

  Approve the ones who should keep working on the Users page BEFORE upgrading; leave the rest.
  The first start of the upgraded gateway cleans the lists once (`src/gateway/guest-list-cleanup.ts`,
  flagged `guest_list_cleanup_v1` in `_meta`): it removes from every conversation's named members
  (`allowedUsers`) and named managers (`managers`) the people who are neither an organization admin
  nor an approved user at that moment, and writes one `channel_meta_changed` event per conversation
  it changed (source `guest-list-cleanup`, actor `gateway`, naming the lists). Nothing else is
  touched: not the excluded members, not the pending access requests, not the access or manage
  policy, and a conversation with nobody to remove is not written. So a person approved before the
  upgrade stays a named member; one approved after it must be named again on the conversation's
  Access page. The second query above therefore finds nobody once the upgraded gateway has started.

## Who may change a conversation's settings

One rule decides each setting, the same on every door: the conversation's Settings page or card
on Slack, Microsoft Teams and Google Chat, the typed commands, the Activity thread Settings
dialog, the agent's `change_setting`, and the admin dashboard's conversation editor. A screen
offers only what the person may choose there; a setting they cannot change shows its value and
the reason.

- **Mode, Auto, Clean and Allow network** of a shared conversation are an organization admin's; a
  channel manager no longer changes them. In a direct message its owner keeps its mode and Auto,
  except that only an organization admin switches a conversation INTO Admin mode. **Clean** and
  **Allow network** are an organization admin's everywhere, a person's own direct message
  included; a direct message whose Clean is already on stays on until an admin turns it off.
  Automation (a schedule, a background agent, a loop) changes none of them.
- **Harness, license, model and effort** are anyone's who may talk in the conversation, for a
  thread or for the conversation, within the harnesses an admin approved there (`/model`,
  `/license`, `/effort`, the Settings runtime rows).
- **Access** (who may use and manage) stays a manager's. The approved-harness lock (`/harnesses`,
  Enterprise), the work folder, additional folders and the Drive folder are an organization
  admin's. Skill model swap, the VPN and the agent directory profile are whoever manages the
  conversation's (in a direct message, its owner's when its stored manager rule admits them).

**Typed commands on every chat system.** `/help` lists them. On Slack, Microsoft Teams and Google
Chat alike: `/context`, `/clear`, `/compact`, `/tasks`, `/loop`, `/model`, `/license`,
`/effort`, `/harnesses`, `/mode`, `/auto`, `/clean-mode channel`, `/network`, `/workdir`, `/folders`,
`/drive`, `/vpn`, `/agent-description`, `/agent-examples`, `/agent-hidden`, and the personal
`/my`, `/dashboard` (`/home`), `/call` and `/automation` (bare in an automation post's thread, or
`/automation <id>`; anything else after it answers the usage). `/stop` and `/status` are typed commands on Teams and
Google Chat; Slack has its native `/stop` (or a 🛑 reaction, or `stop` in the thread) and
`/status-cg`. With no value a settings command shows the setting. `/resume [command or session id]`,
`/menu`, and the admin-only `/clean [off|message]` and `/delete` are typed commands on every chat
system (`/clean` is read after a harness directive, like the request it carries; a non-admin's
`/clean` in any form, a direct message included, is refused and runs nothing; on Microsoft Teams
and Google Chat `/delete` removes only the gateway's own messages of the session and resets it).
Slack keeps its own `/fork`, `/sudo` and `/next`. There is no typed `/update` or `/followups`: an
admin asks the agent (`update_gateway`) or uses the admin console, and `/pending` lists the threads
waiting on you. A workflow or custom
skill that sends a message starting with one of these words as a command runs the command instead
of reaching the agent.

**Admins on Microsoft Teams and Google Chat.** An organization admin's own turn in an Admin-mode
conversation runs with the permission bypass on Teams and Google Chat as on Slack. The sender a
Teams activity or a Google Chat event names is taken as delivered (`docs/PLATFORMS.md` → *What
works where* explains why). So: restrict publish rights on the Google Chat Pub/Sub topic to
Google's own service accounts (no person or other workload needs them), keep the Teams endpoint's
TLS termination under your control, and review which accounts hold the admin role on the Users
page.

## Dashboard users, passkeys and recovery

Use the existing **Users** list. Give the intended person the **Admin** role, open their details,
and choose **Invite to dashboard**. Share the generated single-use setup link privately; it expires
in 15 minutes and grants only passkey registration. Once registered, the user signs in with
**Sign in with a passkey**, without entering a username or password. Settings → Admin access
manages the signed-in user's keys. Add a spare authenticator before losing the primary device.

Existing passkeys are preserved. On first use after migration, select the owning admin from the
existing directory and request a private verification code. Enter it in the same browser within
five minutes. This binds the existing credential to that user's stable ID without replacing it.
The code is delivered only through the user's native private chat, never a public channel or API
response. Google Chat users need a previously learned native user resource for private delivery;
missing delivery configuration fails closed. Unlinked users must finish verification before using
ordinary dashboard APIs. Names and matching email labels never silently assign credentials.

Before the first passkey, **First-time setup** accepts the existing operator password. If known
admins exist, their private-code identity proof is required before enrollment. A fresh install
without known admins can configure its first connection temporarily; once admins exist, identity
linking is required. First enrollment permanently disables shared-password login and revokes its
sessions. Setup/recovery cannot restore password fallback.

Configure the final HTTPS **Public URL before enrollment**. Keys belong to that origin/hostname;
changing domains does not transfer them. Only explicit loopback origins permit local development
without HTTPS. Public URL changes require recent passkey verification after enrollment.

Removing a person's admin role revokes dashboard authority immediately, including existing sessions,
setup links and pending authenticator results. Restoring the role requires a new sign-in; old
sessions remain invalid. Deleting their user record also denies access. Role removal is allowed
for the last enrolled admin, so keep another enrolled admin or host recovery available. Revoke
sessions in the user's details when needed. Your final own key cannot be deleted normally.

For lost keys, run **on the gateway host as its daemon OS user**, from the checkout:

```sh
npm run admin:recover -- --user <existing-user-id>
```

The target must currently be an admin. Recovery revokes all its keys/sessions and prints one
registration-only URL valid for 15 minutes. Open privately at the configured HTTPS URL and enroll
a replacement. Treat that URL as a credential. The legacy `--username` option is reserved for
unlinked migration/bootstrap accounts; it cannot substitute for a known linked user's role.

Sessions survive a gateway restart (they are stored in the database as a hash of the cookie). A
passkey or password-plus-Slack-code session lasts 30 days and ends after 7 days without use; the
password-only bootstrap session expires after 30 minutes idle or 12 hours total. Revoking a user's
sessions, removing a passkey, disabling the account or changing the admin password still ends
them immediately. Sensitive mutations,
new authenticators and secret reveal require passkey verification within five minutes. The run
API bearer key remains scoped automation access and cannot enroll keys or log into the dashboard.

## Configuring the gateway from a terminal or a file

Everything the admin dashboard's Settings page stores can also be set from a terminal on the
gateway machine, with no dashboard login: `npm run settings`. It is the way to configure an
install **before its first start** (a deployment script, or an agent that installs ChannelGate
over SSH), and the way to change a running gateway from a script. Whoever can run the command as
the service account is the operator: there is no password, because that account can already read
and write the runtime root.

```sh
npm run settings -- status                    # is a gateway running, and what does it still lack
npm run settings -- schema                    # every key: what a value looks like, when it applies
npm run settings -- get [key …]               # current values; a secret shows only as set / not set
npm run settings -- export [-o setup.json]    # the configuration as a setup document (no secret in it)
npm run settings -- plan setup.json           # what applying the document would change; changes nothing
npm run settings -- apply setup.json          # apply it
npm run settings -- set maxConcurrentRuns=6 whisperEnabled=false
npm run settings -- set slackBotToken=env:SLACK_BOT_TOKEN      # a secret: from a variable or file:PATH
npm run settings -- unset geminiApiKey        # remove a stored secret
```

Add `--json` for one JSON line on standard output (what a script or an agent reads). Exit codes:
`0` done, `1` refused and nothing changed, `2` wrong usage, `3` applied in part (the output says
which part).

**Two states, one command.**

- **A gateway is running:** the command hands the document to the daemon over a local socket
  (`<runtime root>/config/settings/control.sock`, owner-only). The daemon validates it exactly as
  the dashboard's save does, stores it, writes the audit events and runs the after-save steps
  (reconnecting Slack with new tokens, syncing workspaces, and so on). The output says which
  settings need a restart.
- **No gateway is running:** the command writes the runtime root itself (`settings.json` 0600,
  the root 0700), holding the gateway's own start lock so a gateway cannot start half-way through.
  Validation and audit are the same; the after-save steps happen at the next start. A gateway
  that is running but offers no socket (an older build) is refused: nothing is written behind
  its back.

The runtime root is found as the service finds it: `CHANNELGATE_DIR` from the environment or the
checkout's `.env`, else the installed unit's, else `~/.channelgate`. Run the command as the
service account.

**The setup document** is JSON with up to four sections, each optional:

```json
{
  "settings": {
    "slackBotToken": { "fromEnv": "SLACK_BOT_TOKEN" },
    "slackAppToken": { "fromEnv": "SLACK_APP_TOKEN" },
    "slackSigningSecret": { "fromEnv": "SLACK_SIGNING_SECRET" },
    "adminPassword": { "fromEnv": "ADMIN_PASSWORD" },
    "licenseKey": { "fromFile": "/run/secrets/channelgate-license" },
    "maxConcurrentRuns": 6,
    "defaultClaudeModel": "claude-sonnet-5-5"
  },
  "admins": [{ "id": "U0123ABCD", "name": "First Admin" }],
  "users": ["U0456EFGH"],
  "engineLicenses": [
    { "kind": "claude-api", "label": "Main key", "apiKey": { "fromEnv": "ANTHROPIC_KEY" }, "default": true }
  ]
}
```

- `settings`: any key `schema` lists. A key that does not exist, a value its rule does not accept
  and a key the gateway keeps for itself are refused by name, and then **nothing** of the document
  is applied. `null` removes a stored secret.
- `admins` / `users`: chat account ids to make organization admins or approved users (the Users
  page's own write and audit events). The document only adds people; it never removes anyone or
  takes a role away.
- `engineLicenses`: provider licenses (an API key, AWS, Google Cloud, Azure), matched by kind and
  name: created when new, updated when a license of that name exists, checked against the provider
  as on the Engine licenses page. `"default": true` makes it the gateway's first license, unless
  its server just refused it: then it is stored, reported as not verified, and the default stays.

Applying the same document twice changes nothing the second time, so a deployment can re-run it.

**Secrets.** Give a secret as a reference: `{ "fromEnv": "NAME" }` (a variable of the command's
environment) or `{ "fromFile": "path" }`. Then the document holds no credential and can be kept
in a repository or pasted into a conversation. A reference fills in a secret only (a secret
setting, or a license's `apiKey` / `serviceAccount`): on any other key it is refused, so a
document cannot copy a variable or a file into a setting that is listed and printed. To hand the values over without leaving them in
a shell history or a process list, pipe them as `NAME=value` lines:

```sh
printf 'SLACK_BOT_TOKEN=%s\nSLACK_APP_TOKEN=%s\n' "$bot" "$app" | npm run settings -- apply setup.json --secrets-stdin
```

A secret written literally into the document is accepted with a warning that names where it is;
a secret on the command line (`set key=value`) is refused, because other processes can read it.
No command prints a secret, and `export` writes references, never values. The admin password is
stored hashed. Audit events (`gateway_settings_changed`, `gateway_setup_applied`) name the keys,
people and licenses, never a value.

**Deploying an instance without logging in to it.** From a machine that reaches the new server
over SSH (a person, a script, or an agent in a ChannelGate conversation): install ChannelGate
(`INSTALL.md` steps 1–3), copy the setup document, run `plan`, then `apply` with the secrets
piped over the SSH connection, then start the service and run `status`. `status` lists what is
still missing before people can use the gateway (a chat connection, an organization admin, a
dashboard password); it does not check that an engine is signed in, so send one test message.

What a document cannot do: sign in a Claude, ChatGPT or Antigravity **subscription** (a browser or
device flow a person completes; API-key licenses need none), and create the Slack app itself
(`INSTALL.md` step 4; its tokens then go in the document). After an apply that sets no
`adminPassword` the gateway generates none on first start, so the dashboard has no password login
until one is set; `status` says so.

**From a conversation.** An organization admin can also ask the agent: the `gateway_settings`
tool lists the settings and changes many in one call behind one approval card. It is much
narrower than the terminal. It changes only the settings on its own list, the ones that tune how
the gateway behaves (limits, reminders, defaults, rates), and nothing that decides whom the
gateway trusts, what a conversation reaches, where its content or a credential is sent, or what
every conversation is told; no secret, no chat connection, no people or licenses.
`npm run settings -- schema --json` marks every key it does not change with the reason in
`agent`. It answers only a message a person wrote in the conversation: a schedule, a relayed or
spoken request and the run API are refused.

## Backup and restore

Stop the daemon before restoring. Interactive restores require typing `RESTORE`; unattended
automation additionally requires the explicit `CG_RESTORE_CONFIRM=YES` environment flag.

`npm run backup` creates a transactionally consistent SQLite snapshot with `VACUUM INTO`, packages
the durable config/channel metadata, and encrypts it with AES-256-CBC/PBKDF2. Store the blob and key
separately off-host. Set `CG_BACKUP_PASSPHRASE` or `CG_BACKUP_KEY_FILE` in unattended environments.
Run `npm run restore:drill` after every material upgrade and at least monthly; it restores into a
disposable directory, runs SQLite `quick_check`, and fails unless the restored database's schema
version equals this checkout's latest migration (read from `src/db/migrations.js`): a backup taken
before an update fails the drill until you take a fresh one. Stop the service before a real
`npm run restore`.

Both scripts read the database from `CHANNELGATE_DB` (or the older `CLAUDE_GATEWAY_DB`) when it is
set (the same override `src/config/paths.js` honors), otherwise from `$CHANNELGATE_DIR/gateway.db`. A restore
**replaces** the managed `config/` and `channels/` directories rather than merging into them: each
is staged beside its destination, swapped in with `mv`, and the previous copy is removed only after
the swap succeeds — so a restored gateway never carries files the backup does not contain. If the
archive step fails, `npm run backup` aborts instead of writing a partial blob.

**Backup scope:** `npm run backup` covers the gateway's operational state — `gateway.db`, config,
and the gated `~/.channelgate/channels/` folders. It deliberately does NOT include the visible
channel workspaces (`~/ChannelGate/<platform>/<slug>/` or per-channel custom folders): those are working
directories, usually git repositories with their own remotes. Back them up separately if their
contents aren't pushed anywhere.

**What a backup contains.** Every entry the gateway and its systemd installer write directly under
the runtime root is one of three kinds (`test/backup-coverage.test.ts` holds the list and fails when
a new entry appears unclassified):

- **Backed up:** `gateway.db` (as a snapshot), `config/` (settings, MCP catalog, egress CA, the
  admin-saved manual pages under `config/gateway-usage/` with their shipped bases `.base.json` and
  `.base/`) and `channels/` (without each conversation's `uploads/`, `.claude/` lockdowns and
  `sessions.json`).
- **Deliberately excluded:** `.backup-key` (copy it off-host on its own), `engine-state/` (engine
  homes and license sign-ins: sign in again after a restore), `backups/`, `update-backups/`,
  `logs/`, `clean-workspaces/`, `skill-backups/`, and `services/` (a channel VPN service's host
  state: run its `configure` step again after a restore). On a `scripts/install-systemd.sh`
  install the runtime root is also the service account's HOME, so three more excluded entries sit
  there: `service.env` (the unit's engine API keys: a secrets file, copy it off-host on its own
  like `.backup-key`), `.local/` (the service account's Podman storage, which holds the runtime
  image and every channel's HOME volume: rebuild the image after a restore, and the HOME volumes
  start empty) and the default workspace `ChannelGate/` (see **Backup scope** above). Anything
  else a process puts under that HOME (an engine sign-in under `.claude/` or `.codex/`, say) is
  not in the backup either.
- **Regenerable** (recreated at boot, on first use, or by the installer or updater): the
  `gateway.db-wal`/`-shm` sidecars, `gateway.lock`, `run/`, `eg/`, `run-tmp/`, `tmp/`, `runtime/`,
  `drivesync/` (the next pass resyncs), the update transaction files (`update-state.json`,
  `update.lock`, `update-pending.json`, `update-smoke/`, `service-reload-required.json`), the
  dashboard pins `dashboard-anchors.json` and `activity-calls-release.json` (without them the
  daemon serves its boot commit), and, on a systemd install, `service-tmp/`, `service-var-tmp/` and
  `.config/` (the unit's temporary backing and Podman configuration, written by the installer).
  `tools/` and `models/` (the local Whisper install) come back only through
  `npm run whisper:install`, the systemd installer or the next update: until then voice notes and
  the voice-call listener have no local transcription.

## Service identities

Linux production installs use `sudo bash scripts/install-systemd.sh`, which creates the
non-login `channelgate` account and a mode-0700 `/var/lib/channelgate` (an install upgraded from the
pre-rename release keeps its existing `claude-gateway` account and `/var/lib/claude-gateway`, so no
data moves underneath it; only a fresh install gets the new names). It also `chown`s the
checkout to that account and verifies the account can write it — self-update runs `git` and `npm ci`
as the service user, which fails on a root-owned checkout. It also provisions local Whisper for
voice notes in the SERVICE account's runtime root: it carries over the choice `npm run setup`
recorded (or takes `--with-whisper` / `--without-whisper` / `CG_INSTALL_WHISPER`; an existing
service setting wins over setup's choice), installs `ffmpeg` as root, then runs the Whisper
provisioner as the service account. A Whisper failure never aborts the install; Settings → Voice
notes then names what is missing, and re-running the installer with `--with-whisper` repairs it.
Updates run as the service account and cannot install `ffmpeg` themselves. A single-user box may instead run a
user-scope unit (`~/.config/systemd/user/channelgate.service`, with `loginctl enable-linger` so it
survives logout); the updater and the migration find both scopes. `sudo bash
scripts/uninstall-systemd.sh` (`npm run service:uninstall`) removes either unit — current and
pre-rename names — stops the system unit's channel containers, and leaves the service account, the
containers' volumes and the runtime root in place. The service must never
share credentials or a runtime root with interactive development. ChannelGate runs on Linux only;
there is no other service packaging.

For maintenance on a system-service install, run commands directly as the service account.
The installer sets its shell to `/usr/sbin/nologin`, which prevents a login with
`su - channelgate`. Use the unit's working directory and environment as shown in
[Safe updates](../INSTALL.md#safe-updates). Use the same command prefix for `npm run backup`
and `npm run build:image` so they use the service runtime root and its own rootless image store.

**Engine credentials — Claude uses the host user's own login.** The gateway authenticates Claude
with the `claude` sign-in of the user the daemon runs as (`$CLAUDE_CONFIG_DIR`, else `~/.claude`) —
the same one that user maintains in their own shell. Keep that signed in and there is nothing else
to configure: the daemon reads the login where it lives, relays its current *access* token to each
container run, and refreshes it on the host when it gets close to expiry. The
credentials file is never copied, linked or mounted, because Claude Code rotates the refresh token
on every refresh and a second copy that refreshes logs the first one out.

A login *session* expires every few weeks and only a new interactive `claude` login moves that date.
The daemon prints the source and the date at boot (`[gateway] claude login: operator (…), session
expires …`), warns three days ahead, and shows the same line in `/status` and `/api/health`. Because
a daemon that has been up for weeks would otherwise never say it again, an hourly watch re-checks
the login while it runs: the gateway DMs every admin — on their own chat system (Slack, Microsoft
Teams or Google Chat), once per person when an administrator linked their accounts — daily from
three days before the login expires,
and daily while it is missing (once per UTC day per message class, remembered in the database so a
restart cannot turn it into a spam loop). The DM names the login, its expiry in UTC and in the
gateway's local timezone, and the remedy — never any token material. When it lapses, run `claude` as
the daemon's user and sign in again — no restart needed, and the next hourly check goes quiet on its
own.

Two alternatives remain, in this precedence: a `claude setup-token` value pasted into *Settings →
Container runtime* (long-lived, never rotates), and the daemon's own `ANTHROPIC_API_KEY`. A login
signed in to the gateway's own engine home (`<runtime root>/engine-state/claude/home/.claude`) also
still counts, behind the host user's.

*Measured, not assumed:* the relayed token rides the child's environment, but Claude Code strips
`CLAUDE_CODE_OAUTH_TOKEN` (and `ANTHROPIC_API_KEY`) from the environment of every Bash tool
subprocess — verified on 2026-09-02 on this host: a tool call running
`sh -c 'echo ${#CLAUDE_CODE_OAUTH_TOKEN}'` printed 0 while `HOME` was visible — so an agent cannot
`printenv` it from inside its container. What still inherits the process environment is a
stdio MCP server Claude Code itself spawns; only the gateway's own bridges and admin-curated catalog
servers are ever injected, and they run as the same user in any case. The token is the ACCESS half
only (hours), never the refresh token.

**Engine credentials on Linux:** For an unattended system-service install, configure API keys
for the service account. The installer creates a 0600
`<runtime root>/service.env` template read by the unit (`EnvironmentFile=`): fill in
`ANTHROPIC_API_KEY` (and `OPENAI_API_KEY` for Codex), then `systemctl restart channelgate`.
The installer also resolves the `claude`/`codex` binaries at install time and bakes their
directories into the unit's `PATH` — prefer system-wide CLI installs (e.g. npm prefix
`/usr/local`); a CLI inside a user home is exposed to the service read-only with a warning.
Without keys the daemon starts and serves the admin UI, but every engine turn fails
authentication — this file is the fix, not `claude login`. The containers honor the same key:
with no gateway login to relay, `ANTHROPIC_API_KEY` in the daemon's environment authenticates
Claude inside every container, so a keyed install never sees "no Claude login to relay". Behind
the egress proxy the container does not hold the key itself: under `ANTHROPIC_API_KEY` (and
`ANTHROPIC_AUTH_TOKEN`) it holds a placeholder that the proxy swaps for the daemon's current key
on `api.anthropic.com` only, while the channel has work running — so `printenv` in a channel
shows `cgph_r…`, a rotated key in `service.env` is picked up after the restart with nothing to
redo in the channels, and a script that sends that variable to any other server sends a useless
string. The key itself still reaches the container in three cases: the legacy open network
(*Settings → Container runtime*), a channel an admin gave the raw network, and a key that belongs
to your own Anthropic-compatible endpoint (`ANTHROPIC_BASE_URL` set). `OPENAI_API_KEY` and
`CODEX_API_KEY` in `service.env` are still passed to containers as they are (a Codex turn on the
gateway's Codex sign-in drops them): keep a key that agents should use only on its own servers as
a conversation secret with *Used on hosts* instead.

## Reverse proxies and tunnels

The daemon binds `127.0.0.1`. The supported way to reach it from outside the host — for the admin
UI over the internet, and for approval links a phone can open — is a tunnel or reverse proxy in
front of it on the SAME machine (cloudflared, nginx). Set *Settings → Gateway & runtime → Public URL* to
the public address: it is what approval links are built from, and its hostname is automatically
allowed past the DNS-rebinding guard (extra names go in `CG_ALLOWED_HOSTS`).

**Client addresses behind that hop.** Every request then arrives on a loopback socket, so
`req.ip` — and Express's idea of the client — is `127.0.0.1` for every caller on earth. Two things
count failures per address: the admin login backoff and the approval-link token backoff. Keyed on
the socket they share ONE bucket, and a handful of bad tokens or passwords from anywhere delays
every legitimate admin and every valid approval link. So **declare the proxy** in *Settings →
Connection → Behind a reverse proxy* (`trustProxy` in settings.json, or `CG_TRUST_PROXY` in
`.env`; the setting wins): `cloudflare` makes both limiters key on `CF-Connecting-IP`, which
cloudflared overwrites on every request; `xff` keys on the **last** hop of `X-Forwarded-For`, the
one your nginx/caddy appended (never the first, which the client typed). Without it, all remote
logins share one backoff bucket. A loopback socket on its own is deliberately NOT taken as proof
of a proxy — any process on the host or any tunnel opens one — so an undeclared header is ignored,
and a value that is not a valid IP address is ignored too. Independently of the key, more than 50
failed attempts in ten minutes across all clients puts every login on the maximum delay until the
window drains, which bounds guessing even where a header is misdeclared. A Public URL on a loopback
bind with no proxy declared is reported at every boot (`[gateway] WARNING: a Public URL is
configured on a loopback bind but no reverse proxy is declared …`).

**What a content network may change.** Every HTML page is sent with `Cache-Control: no-transform`,
so a network in front (Cloudflare and others) leaves the page as the gateway wrote it: features that
rewrite HTML, such as e-mail address hiding, do not apply to it. Two settings of such a network are
still the operator's: a fixed browser cache lifetime replaces the `no-cache` the gateway sends for
its scripts (choose "respect existing headers"), and a browser check may refuse a plain script
client of the run API (`POST /api/runs`) before the request reaches the gateway.

**The admin password in `.env`.** A password set in the admin UI is stored as a scrypt hash, and so
is the one generated on first boot. `ADMIN_PASSWORD` in `.env` is yours: the daemon verifies against
it and never rewrites the file, so a cleartext value stays cleartext. Replace it with a hash —
`npm run hash-password` asks for the password without echo (or reads it from stdin, never from the
command line) and prints the `ADMIN_PASSWORD='scrypt$…'` line to paste — or set the password in the
admin UI and delete the line. The UI password wins while both exist, which leaves the `.env` one as
a forgotten fallback that becomes the admin password again if the UI one is removed; the daemon
warns about both cases at boot and never prints the value.

Notes for operators:

- Express's app-wide `trust proxy` is deliberately NOT enabled: it would also re-point
  `req.secure` / `req.protocol` / `req.hostname` at client-supplied headers (the Host/Origin guard
  and the session cookie's `Secure` flag read those headers themselves, deliberately), and it knows
  nothing about `CF-Connecting-IP`. The `Secure` cookie decision still reads `x-forwarded-proto`
  on its own; that only ever makes the cookie stricter.
- Only declare a proxy you control and that sets the header on EVERY request. If clients can reach
  the daemon's port directly (a LAN bind) while `xff` is declared, a caller could append its own
  hop; keep the bind on loopback or firewall the port, as the rest of this guide assumes.
- The legacy `CG_TRUST_PROXY=1` still works and means `xff`.

## The ChannelGate rename migration

`scripts/migrate-channelgate.mjs` moves a pre-rename install onto the current layout:
`~/.claude-gateway/` → `~/.channelgate/`, `~/Slack Agent/<slug>/` →
`~/ChannelGate/<platform>/<slug>/`, and, inside the runtime root,
`channels/<slug>` → `channels/<platform>/<slug>` plus the same for `clean-workspaces/`. It runs
automatically at boot (before the database opens and before Slack connects) and as a post-update
step, and it is idempotent. Normal startup and post-update runs first check for a legacy runtime
root, registered flat metadata/clean workspace folders, unmoved default work folders, or an
unfinished migration marker. Already migrated installations return without scanning Claude/Codex
history, clearing run caches or regenerating channel settings. Custom work folders and unrelated
folders left under `~/Slack Agent` do not trigger the scan. This check also works for installations
that migrated before completion tracking existed.

A real migration writes `rename-migration.pending` in the runtime root before changing paths.
The marker moves with the root and remains on failures, collisions or unresolved session state,
so the next startup retries even if all physical folders already moved. Dry runs and busy refusals
do not create it. For an installation previously moved by hand or interrupted by an older version
without this marker, use the explicit `--verify` and `--repath` commands below; normal startup does
not audit transcript contents.

**What counts as "already migrated" is STATE, not existence.** The migration runs when the old root
holds a `gateway.db` or a `config/` directory and the new root holds neither. A `~/.channelgate/`
that exists but is empty of state — a stray `mkdir`, an engine probe, a test that forgot to pin its
environment — is treated as a leftover and the old install is MERGED into it, entry by entry;
nothing at the destination is ever overwritten, and a colliding name is logged with its old copy
left in place for you to reconcile. If the new root already holds gateway state it is never touched:
the run says so and leaves the old root alone. The same rule applies to the workspace: an empty
`~/ChannelGate/` is not a reason to skip the per-channel moves.

**Before it moves anything** it refuses if the pre-rename deployment is still working: a
`gateway.lock` held by a live pid (the daemon), an `update.lock` held by a live pid (a self-update
transaction), or any `bg_jobs` row whose recorded pid is still alive (a detached background shell
whose cwd is inside the old workspace). A refusal moves nothing.

### What gets repathed

Moving the folders is the easy half. Every store that RECORDS an absolute path has to follow, or
the daemon comes back pointing at directories that no longer exist:

| Store | What moves |
| --- | --- |
| Database JSON blobs | every `data` column in the schema — channel `workDir`, background-job `cwd`/`logFile`, approval and run records, anything a later migration adds |
| Database typed columns | every non-blob TEXT column holding a path (`usage_repair_batches.backup_path` today) |
| Config JSON | `config/settings.json`, `config/mcp-catalog.json` (a local MCP server's `command`/`args` can name a path), the pre-SQLite `users.json`/`channels.json`/`schedules.json` backups, `update-state.json`, each update backup's `manifest.json`, and the per-channel legacy `meta.json`/`sessions.json`/`thread-*.json` |
| Claude Code sessions | `<engineHome>/.claude/projects/<encoded-cwd>/` is renamed to the encoding of the channel's NEW cwd, and the `cwd` field inside every transcript (including per-session `subagents/` and `tool-results/`) follows — **only `cwd`**, see "state vs. content" below. **This is what keeps `/resume` working**: `claude -r <id>` finds the project from the cwd it is launched in, so without the rename every thread's history is invisible. `projects/` is normally a symlink into the operator's real `~/.claude`, and is resolved before anything under it is touched |
| Claude engine home | `.claude.json` (both copies) keys a `projects` map by absolute cwd |
| Codex state | the `threads` index's `rollout_path` column, each rollout's `session_meta`/`turn_context` `cwd` + `workspace_roots`, `config.toml`'s `[projects."…"]` sections, and `shell_snapshots` |
| Work folder text | `MEMORY.md`, `memory/<topic>.md`, `CLAUDE.md`/`AGENTS.md` — the agent's own prose can quote a path it was told to use |
| Service definitions | the installed systemd user unit (its log paths name the runtime root) |
| Per-channel lockdown | `.claude/settings.json` and `settings-admin.json` are REGENERATED, not rewritten |
| Per-channel `runtime/` | the content-addressed run caches (`claude-settings/<digest>.json`, `claude-plugins/<digest>/`) are DELETED. Their filename is a digest of their contents, so rewriting one would leave a file whose name no longer describes it; the next run recreates what it needs |

Two things are deliberately left alone: the historical `events` log (rewriting an audit trail would
make it say something that did not happen) and any path outside the roots that moved — a custom
per-channel `workDir`, or the repo checkout named in a unit's `WorkingDirectory`.

### State vs. content: what may be rewritten at all

An engine transcript is two things in one file. A few fields are **state** — the engine reads them
back to restore a session — and everything else is **content**: a record of what was said and done.
A message that quoted `~/Slack Agent/ops`, a `cat` whose stdout printed it, a shell command that ran
there. Rewriting content would edit history to say something that never happened, so the migration
never touches it and `--verify` never bills it.

The decision is made per JSON **key path**, never by substring, and the lists are deliberately tiny.
Anything not on one is content.

| Store | State keys | Everything else |
| --- | --- | --- |
| Claude transcripts (`projects/**/*.jsonl`, `subagents/*.json`) | `cwd` — the session's working directory, what `claude -r` and the migration's own project-dir resolution read back | `message.content[]`, `toolUseResult.*` (including `stdout`, `filePath`), `attachment.*`, and `snapshot.trackedFileBackups`, whose object KEYS are paths — object keys are never rewritten by anything |
| Codex rollouts (`sessions/**/*.jsonl`, format v0.143) | `payload.cwd` (the `session_meta` header and each `turn_context`) and `payload.workspace_roots[]` | `payload.state.*` under a `world_state` item, plus every message, argument and tool output |

**The `filesystem` key.** `world_state.payload.state.environments.filesystem` is a rendered XML blob
(`<filesystem><workspace_roots><root>…</root></workspace_roots><permission_profile …>`) that Codex
emits once per turn, next to the `turn_context` it was derived from, as the environment context
shown to the model. It is **content**, not state: Codex does not read it back to locate anything —
on resume it re-derives the world state from the restored `session_meta`/`turn_context` cwd, which
*is* repathed. The same goes for its neighbours `state.agents_md.directory` (the label on an inlined
copy of an AGENTS.md) and `state.environments.environments.local.cwd` (the same cwd, already covered
authoritatively). Repathing the two authoritative fields is what actually moves a session; rewriting
the snapshot would only rewrite what the model was once told.

### `--verify`

```bash
node scripts/migrate-channelgate.mjs --verify
```

A read-only sweep of every store above, grouped and counted, exiting 1 if any **state** still points
at a pre-rename root. It opens the database read-only and writes nothing, so it is safe while the
daemon runs — use it as a pre-flight and again as the acceptance check afterwards, where it must
print `0`. `--dry-run` ends with the same audit, so completeness can be judged BEFORE anything moves.

Three rules make the number mean something:

1. **Per key, not per substring** — the split above. Content is reported in its own
   `historical content — a record of what was said and done, left by design` section, next to the
   `events` log, and never counts toward the exit code. On a busy install it is normally the far
   larger number, and that is fine.
2. **A name is not state, a cwd is.** A Claude project directory is stale when its name is no longer
   the encoding of its own cwd, or when that cwd no longer exists — *not* because the name still
   spells a pre-rename path. A channel whose custom `workDir` really is `~/Slack Agent/<slug>` was
   deliberately left in place, so the directory encoding that cwd is exactly right.
3. **After the move, a path that still resolves is correct.** A state field naming a pre-rename path
   that still exists on disk points at a real directory that did not move. Those are listed under
   `still on disk — deliberately not moved, so the recorded path is correct` with the stores that
   reference them, so the reason the count is zero is visible rather than assumed. Before the move
   this exoneration is switched off — nothing has moved yet, so everything is billed, which is what
   makes the same command work as a pre-flight.

So a non-zero exit always means there is something to repair, and `--repath` is the repair.

### `--repath`

```bash
node scripts/migrate-channelgate.mjs --dry-run --repath   # preview
node scripts/migrate-channelgate.mjs --repath             # apply
```

Every rewrite pass the migration runs — database blobs and typed columns, config JSON, Claude
projects (including directory renames) and engine home, Codex index/rollouts/`config.toml`,
work-folder text, service definitions, and the per-channel lockdown regeneration — applied against
the **current** roots. It moves nothing: not the runtime root, not the workspace, not a single
channel folder. Use it when the one-time migration could not cover everything: a host somebody moved
by hand, a store that was locked when the boot migration went through, a channel folder an operator
relocated themselves.

Unlike the one-time migration, which drops every content-addressed run cache under
`channels/**/runtime/` (at migration time all of them name the old roots), a repath drops only a
cache that actually still mentions one — otherwise every run would cold-start a healthy install.

It prints the same plan and the same summary as a migration, and ends with the audit
(`audit (post-repath)`), so a run is its own acceptance check. It is **idempotent** — the rules are
keyed on the pre-rename roots and on the flat `channels/<slug>` layout, so a store already on the new
paths matches nothing and a second run reports zero and rewrites no byte. It refuses while the daemon
is running for exactly the reason the migration does (it rewrites the same live stores); `--dry-run`
reports the blocker and previews anyway, writing nothing.

#### `--from <old> --to <new>` — a folder you moved by hand

```bash
node scripts/migrate-channelgate.mjs --dry-run --repath --from /old/place --to /new/place   # preview
node scripts/migrate-channelgate.mjs --repath --from /old/place --to /new/place             # apply
node scripts/migrate-channelgate.mjs --verify --from /old/place --to /new/place             # count
```

The rename rules only know the roots the product renamed. A folder *you* moved — the daemon's own
checkout (`~/Code/claude-gateway` → `~/Code/channelgate`), a channel's custom `workDir`, a project
directory — is invisible to them, so hand the pair over and it becomes one more rewrite rule for
every pass above: the channel record, Claude project directories (renamed to the new cwd's encoding,
which is what keeps `-r` resume working) and their transcripts, the engine home's `.claude.json`,
Codex `config.toml`/index/rollouts, the moved folder's own `MEMORY.md`/`memory/*.md`, the installed
service definition (`WorkingDirectory`), and the per-channel settings regeneration. Repeat the two flags for
several folders. Move the folder FIRST, then repath: the rule says where the folder *is*, and the
prose is rewritten there. Both sides must be absolute and distinct, and the new path may not lie
under the old one (that rule would rewrite its own output on every run). A malformed or misplaced
pair (without `--repath`/`--verify`) exits 2 with usage before anything is read. `--verify` handed
the same pairs counts what still names the old side, so the acceptance check is the same command.

### Reloading the service after the migration

The migration rewrites the installed service definition, but the running service holds a CACHED
copy: `systemctl --user daemon-reload` is required before the next start reads the new log paths.
The migration cannot do this itself (it runs inside the service it would tear down), so it leaves
`<runtime root>/service-reload-required.json` and `scripts/update-runner.mjs` consumes it on the
next restart: `daemon-reload` (in the unit's own scope) before the restart signal. Restarting by
hand? Run the command the migration logged first.

`--dry-run` deliberately bypasses these checks and reports them instead — previewing the plan while
the daemon is up is exactly when an operator wants it. The finding is printed as the first plan line
(`busy: … — a real run would refuse right now`), the old database is opened read-only, and neither
new root is created.

**On refusal or failure the boot continues on the OLD paths.** The process pins `CHANNELGATE_DIR`
and `CG_WORKSPACE_DIR` back to the pre-rename roots for its own lifetime — an env override, not a
symlink, so nothing on disk pretends the move happened. Clear the blocker and restart, or run the
script by hand.

Preview with `node scripts/migrate-channelgate.mjs --dry-run`, which prints the same plan and writes
nothing. Channels with a custom `workDir` are never moved, an existing destination is never
clobbered (it is skipped and reported), a cross-device move copies and verifies before removing the
source, and each old location keeps a `MOVED.md` breadcrumb. Every channel's `.claude/settings.json`
is regenerated afterwards so nothing in it names a pre-rename path.

After migrating, re-run the service installer so the systemd unit matches the new name
(`channelgate.service`); the installer removes the pre-rename one first so an upgraded host never
runs two daemons against one runtime root.

## Container runtime

**This is the runtime — required, Linux-only.** Every channel's engine processes run inside a
long-lived container of that channel's own: its own HOME volume, its own CLI logins, its own
process namespace, and none of the host's files reachable beyond the channel's work folder and the
additional folders an admin declared for it (Settings → Additional folders, `/folders add`, or
the agent's `change_setting` key `workspace.extraFolders` behind an admin's approval card: existing directories inside an allowed root — the gateway user's home or
the *Additional allowed roots* listed under Settings → Container runtime — mounted at their identical
paths read-write or read-only, so one host folder — a shared project, a mounted file server — can
serve several conversations that each keep their own working folder). There
is no host fallback: the daemon refuses to boot without a usable container CLI, and a channel that
cannot get its container (no built image, no engine login) fails the turn closed with the remedy
named rather than running anywhere else. The daemon itself still runs on the host as an ordinary
service; only the engines are containerized.

**Prerequisites.** Rootless **Podman** is the supported runtime (Docker works and is probed as a
fallback, but rootless podman is what the uid story is built on). On Debian/Ubuntu:

```bash
sudo apt install podman uidmap
grep "^$USER:" /etc/subuid /etc/subgid    # must return a range for the DAEMON user
podman info --format '{{.Host.Security.Rootless}}'   # must be true
```

`uidmap` (the `newuidmap`/`newgidmap` helpers) and the `/etc/subuid` + `/etc/subgid` ranges are what
make `--userns=keep-id` work; without them files written inside a container come back owned by the
wrong uid on the host. Add the ranges with `sudo usermod --add-subuids 100000-165535 --add-subgids
100000-165535 <daemon-user>` and re-run `podman system migrate` if podman had already been used.
Everything below is run **as the user the daemon runs as** — a rootless store belongs to one user,
and two gateways on one host (each under its own account) get entirely separate stores.

**Build the image.** Nothing runs until the channel image exists; the daemon never builds one inside
a turn, because a build takes minutes and would look like a hung answer. `npm run setup` builds it
as part of a fresh install (skip with `--skip-image` / `CG_BUILD_IMAGE=no`); by hand:

```bash
npm run build:image                        # channelgate/runtime:<spec version> + :latest
npm run build:image -- --cli docker        # force a CLI
npm run build:image -- --no-cache
```

The build bakes the **daemon user's real uid/gid** into the image's `agent` user, so build it as
that user — building as someone else produces an image whose channels cannot write their own
workdir, and building as root is refused outright. CLI versions come from
`containers/versions.json`. Updating Claude Code or Codex on the host leaves the container
versions unchanged. A manual rebuild uses the same pins, even with `--no-cache`. To get a newer
CLI in the managed image, run the updater after your branch receives a release with the new pin.
Each idle channel picks up the rebuilt image on its next turn.

**The base image is refreshed on every build.** The build passes `--pull=newer` to podman, which
pulls `node:24-bookworm-slim` again when the registry holds a newer one and falls back to the local
copy when the registry cannot be reached; with docker it passes `--pull`, which needs the registry.
A newer base alone never triggers a rebuild: the daemon and the updater compare only the spec
version and the `containers/` and bundle digests (`needsImageBuild`), so an image built months ago
keeps the Node and Debian it was built with. After a Node security release, run
`npm run build:image -- --no-cache` once to rebuild on the refreshed base.

**A self-update rebuilds it for you.** The transactional updater runs the build itself, after
dependencies and before the restart, whenever the candidate
changed anything under `containers/`, changed a file the build copies in from `src/` (the
engine-spawned helpers and their imports, the MCP socket bridge, the egress forwarder and
`cg-egress-connect` — listed in `src/runtimes/container/image-bundle.js`), bumped
`imageSpecVersion`, or no image is built at all — so a
an update checks the image against the checkout's expected version and source digests
(`cg.image.digest` for `containers/`, `cg.image.bundle` for the staged `src/` files). Build or
executable-check failures leave an explicit image warning while the host daemon can still restart.
New container runs fail closed when the image is missing; an image that is merely stale keeps
running the files it was built from, and Settings → Container runtime says "Image rebuild
required" until it is rebuilt. Run `npm run build:image` to repair it, or retry Update / Repair
(the build is retried even when Git is already current). Active containers retain their current
image until idle. A manual `git pull` still needs a matching image rebuild — including one that
only changed a staged helper. A helper-only rebuild reuses the cached toolchain layers, so it
takes far less time than a pin bump.

**Settings → Container runtime** (admin UI):

| Setting | Meaning |
| --- | --- |
| Container CLI | `auto` (podman, then docker), or force one |
| Image reference | default `channelgate/runtime:latest` |
| Stop an idle channel container after | minutes, default 10 |
| Max containers running at once | default 8; past it the least-recently-used **idle** container is stopped |
| Process / memory / CPU limit | `--pids-limit` (default 4096), `--memory` (e.g. `2g`), `--cpus` (e.g. `1.5`); blank = no limit |
| Claude token for container runs | the output of `claude setup-token` on the gateway host — write-only |
| Full-access channels see the gateway home | off by default; on = current admin authors in Admin channels mount the gateway user's home; members keep a separate project container (see below) |
| Legacy open network (no egress proxy) | off by default (`containerEgressMode = "proxy"`); on (`"bridge"`) = the pre-proxy behavior: the open bridge network and raw secret values (see **Network** below) |
| Withhold automatically readable variables | `containerEgressSecretsStrict`: ON for a new install, OFF for an install that existed before this default (stored once at boot; your choice is never changed); on = a secret with no egress rule is withheld unless its stored choice is explicitly `readable`, off = it is injected raw and listed as unprotected |

Values that would reach the container CLI's argv are validated at the boundary: a flag, a space or a
shell metacharacter in the image/memory/cpu fields is rejected with an error, not silently cleaned.

**Engine logins.** By default a container Claude run is handed a RELAY of the host user's own
Claude login — its current access token, in `CLAUDE_CODE_OAUTH_TOKEN` — so keeping `claude` signed
in on the host is all a channel needs. Nothing is copied or mounted. Optionally run
`claude setup-token` on the gateway host and paste the value into *Claude token for container runs*:
that token is then used instead and never needs refreshing. Codex is RELAYED the same way behind
the egress proxy (see **Codex login relay** below): keep the host signed in with `codex login`;
nothing is mounted. Only the legacy open-network mode still bind-mounts
the selected `auth.json` read-write into a container (Codex rewrites it in place, so a
copy would fork the refresh chain). Codex *sessions* and history are per channel either way.

**Network (the egress proxy).** Every channel container runs with `--network none`: its only
interface is `lo`. The one way out is the daemon's egress proxy. `cg-init` starts a small forwarder
(`/opt/channelgate/bin/cg-egress.mjs`) on `127.0.0.1:3128` inside the container, every HTTP(S)
client there is pointed at it (`HTTP_PROXY`/`HTTPS_PROXY` and the lowercase twins, `NO_PROXY` for
loopback only, `NODE_USE_ENV_PROXY=1`), and the forwarder pipes each connection to the channel's
own unix socket — `~/.channelgate/eg/<12 hex>/egress.sock`, mounted read-only at
`/run/channelgate/egress/`. The socket path IS the channel's identity: the proxy never trusts what
the container says about itself, and no container can see another channel's socket. The proxy
terminates TLS with the deployment's egress CA (created once under
`~/.channelgate/config/egress-ca/`, `ca.key` 0600 never leaves the daemon) and applies the
channel's policy to every request:

- *Allow network* **off**: only the engine endpoints (`api.anthropic.com`, `claude.ai`,
  `statsig.anthropic.com`, `api.openai.com`, `chatgpt.com`, `auth.openai.com`, a configured Qwen
  endpoint) and the remote MCP servers this channel's runs were handed are reachable; anything
  else answers `403 {"error":"network-off"}`.
- *Allow network* **on**: any PUBLIC destination. Loopback, private, link-local (the cloud metadata
  address included), CGNAT and reserved ranges are always refused, checked on every resolved
  address and pinned for the connect, so DNS rebinding does not help.
- The switch is read on every request: a flip applies to the next connection, no recreate.
- **Raw sockets** (`ssh`, `psql`) get a plain CONNECT tunnel only while the network is on and only
  to `github.com:22` plus the hosts an admin lists in the channel's `egressRawHosts` (admin API:
  `PUT /api/channels/<id>/meta` with `{"egressRawHosts":["db.example.com"]}`), on ports 22, 5432
  and 6543. An exact `host:port` entry instead opens only that TCP port (1–65535),
  for example `"ssh.example.com:32921"` or `"sql.example.com:1433"`. IPv6 scoped entries use `[address]:port`.
  An agent may request one exact public host and TCP port using
  `channel_hosts({action: "allow_ssh", host: "ssh.example.com", port: 32921})`: its durable
  card can be approved by any currently authorized channel member with write access, even in Auto
  mode. Approval appends rather than replaces hosts; Network must be on, and private-address
  checks still apply on every connection. Admins retain the direct API path. A client has to be pointed at the proxy for that (a `ProxyCommand`); nothing else
  leaves the container.
- A channel that genuinely needs arbitrary raw sockets can be given the open bridge BESIDE the
  proxy: `{"rawNetwork": true}` on the same admin API. The proxy env stays set, so proxy-aware
  tools still use placeholders, but the switch is then advisory for that channel and every surface
  says so. Changing it recreates that channel's container at its next idle moment.

**The CA trust bundle.** At boot the daemon writes `~/.channelgate/run/egress-ca.pem` (0644): the
host's own `/etc/ssl/certs/ca-certificates.crt` followed by the egress CA, rewritten in place only
when its bytes change. It is mounted at `/run/channelgate/egress-ca.pem` and named by
`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`,
`PIP_CERT`, `NPM_CONFIG_CAFILE`, `CARGO_HTTP_CAINFO`, `AWS_CA_BUNDLE` and `DENO_CERT`; Chromium
(agent-browser) gets `--proxy-server` plus the CA's SPKI pin through `AGENT_BROWSER_ARGS`. A tool
that reads none of these fails TLS with an unknown-issuer error — point it at the bundle. Rotating
the CA means deleting `config/egress-ca/` and restarting; every container picks the new bundle up
at its next start.

**Secrets through the proxy.** A proxy-mode container never holds a channel, organization or
personal secret that has an egress rule, nor the relayed Claude login: it holds a placeholder
(`cgph_…`; the Claude token keeps its `sk-ant-oat01-` shape). The proxy swaps the placeholder for
the real value only on that secret's declared hosts and headers — GitHub, Vercel, Supabase, Make
and Composio token names have built-in rules; any other secret is protected once an admin fills
**Used on hosts** in the secrets editor (or passes `hosts` to `add_credential` with type `secret`) — and only while the
channel has live work (a turn, a background job, a memory review or an SSH session); a personal
secret additionally only while its owner is the one working there and NO work that is not theirs
is live there. Another author's turn, background job or SSH session pauses it (`403
another-author-active` / `another-person-ssh-session`); so does a run nobody owns — a run started
through the run API with the organization key, by another agent's message or by a
meeting-transcript automation (`403 unattended-run-active`) — and, for the moment it takes, the
memory review that follows another person's reply (`403 memory-review-active`). The review that
follows the owner's own reply does not pause their secrets. The pause ends when that work ends,
and each refusal says in a sentence what it is waiting for. If a channel receives long run API
runs while people use personal secrets in it, expect those secrets to pause for the length of
each run: give the automation its own channel, or store the credential as a channel secret.
Everything else about
a placeholder is forwarded unchanged: a placeholder sent to a host it was not declared for arrives
as the useless string it is. When declaring **Used on hosts**, avoid multi-tenant suffixes such as
`*.vercel.app`, `*.herokuapp.com` or `*.github.io`: a wildcard there covers every other customer's
deployment too, and a container could have the real value swapped into a request to a site it
controls. Rotation is live (the proxy
resolves the current value per request); removing a secret revokes its placeholder, and re-adding
mints a new one. An automatically readable secret with no rule is withheld entirely while
*Withhold automatically readable variables* is on (the default on a new install; the run's
credential note names it as withheld), or injected
raw and listed as **unprotected** in the admin UI and the run's own credential note while it is
off. Either way `list_credentials` (type `secret`) ends with a **Finding** naming each such secret; declare its *Used on
hosts* (or `hosts` with `add_credential`, type `secret`) to give containers a placeholder instead. If a CLI or another
program needs the raw value, explicitly choose `change_credential` (type `secret`) with `mode: "readable"` in the
owning conversation and scope, then approve its durable card. That stored choice permits raw
injection even with strict mode on; no other secret receives an exception. `list_credentials` reports
these separately as **Explicit readable**. Only a new process receives the change. Returning to
`auto` or `hidden` restores normal classification and strict withholding when no rule applies.
**A secret with no rule is decided by its kind.** One that looks like a web API token is
**hidden**: containers get a placeholder the proxy swaps in a credential-like header or query parameter (Authorization, x-api-key, `api_key=`, `token=`…), but only
on servers an admin approved for it. The first time a program sends it to a new server, the proxy
refuses that request (403, nothing sent) and posts an approval card in the conversation's active
thread: *Use secret X on api.example.com?* Who may click follows the secret's scope — an admin
for the organization's, anyone working in the conversation for its own, the owner for a personal
one (anyone eligible may Deny). The card never expires. Approving remembers the
server on the secret, for every later run, schedule and SSH session; it takes effect within five
seconds, so the agent just retries. No card is posted when there is no active thread (an SSH
session or a background job alone) — approve with `change_credential` (type `secret`, `allow_host`) instead. The engines' own
APIs are never approvable. A secret whose name or value shows it is used outside an HTTPS request —
a mail or database password, a connection string, a signing key — or that is configuration (an
`…_ID`, `…_REPO`, `…_REGION`) stays **readable** (raw, listed unprotected). `change_credential`
(type `secret`, `mode`) overrides the decision either way.
`SUPABASE_DB_PASSWORD` and other raw-protocol passwords can never be swapped: they stay raw
(withheld under strict unless explicitly made readable).

**A channel cannot call its own gateway.** The gateway's Public URL — and every other name the
web server answers its API for, plus the gateway's own port on this machine's addresses — is
recognized by the proxy. From inside a channel only a public file link (`GET`/`HEAD`
`/f/<token>`) can be fetched there; the run API, the admin API, approval links, upload and editor
pages and the skills endpoint answer `403 gateway-self`, and a raw tunnel to the gateway is
refused. If a workflow of yours had a channel call `POST /api/runs` on its own gateway, start
that run from outside the channel (a scheduler, a webhook, another host) or use the gateway's
schedule and background tools instead. Other gateways' addresses are ordinary destinations.

**What the proxy refuses on the way.** Inside a tunnel the request target must be a path (an
absolute-form `GET https://other/…` line is `400 absolute-form-in-tunnel`); a `Host` header naming
another host than the one the connection was approved for is `403 host-mismatch` (no domain
fronting through an allowed CDN host); a request with no `Host` gets the approved host and no
secret. A request that carried a swapped secret asks the upstream for an uncompressed answer, and
the real value is scrubbed back to the placeholder in response headers and in any readable body
(text, JSON, or no declared type). A body the upstream compresses anyway is decoded first (gzip,
deflate, br, zstd), scrubbed and delivered uncompressed, without its `Content-Encoding` header;
a declared binary body, a stacked or unknown coding, and a body that does not decode as its header
says pass through exactly as the upstream sent them, unscrubbed. Deadlines: DNS 5 s (`504 dns-timeout`), at most 16 destination lookups
in flight per channel (`503 too-many-lookups`), 256 open connections per channel socket, connect
15 s, response headers 60 s after the request was sent (`504 upstream-timeout`). Upstream TLS is
always verified, against Node's bundled roots plus the host's `/etc/ssl/certs/ca-certificates.crt`.

**After a daemon restart** the running proxy-mode containers get their channel listeners back at
boot (`[egress] restored N running container listener(s)`), so a recovered background job, an
attached editor or a process left running from an SSH session keeps its network without waiting
for the channel's next turn.

**Audit.** Every swap of a channel/organization/personal secret, every refusal, every blocked
destination and every raw tunnel is an `egress` event (names, hosts, reasons and byte counts —
never a value, a header or a placeholder). Ordinary requests, including the relayed Claude login's
swap on every API call, are only counted; `/api/health` → `containerRuntime.egress` shows whether
the proxy is up and how many channel listeners it holds.

**When the proxy is down.** A boot that cannot load the CA or write the bundle logs one line
(`[egress] proxy unavailable (…)`) and carries on; every proxy-mode run, background job and SSH
container then fails before spawning with `egress proxy unavailable: … Restart the gateway to retry,
or … set Settings → Container runtime → Egress to "bridge"`. A down proxy never silently opens the
bridge.

**The legacy escape.** *Legacy open network* (`containerEgressMode = "bridge"`) restores the
pre-proxy behavior for the whole gateway: containers on the default bridge network, raw secret
values in their environment, the switch advisory again. It exists for a host that cannot run the
proxy; leave it off otherwise. Switching it recreates each container at its next idle moment.

**Admin channels run in containers too.** An admin author's live turn adds the engine's bypass
flag; the channel's work folder is bind-mounted read-write like any other's. An admin channel
whose work folder is a host directory — the gateway's own checkout, say — hands that directory,
and only that directory, to its container: everything in it is visible there (the checkout's
`.env` included), nothing beside it is. That is the intended trust model for admin channels; put
nothing in such a folder that the channel must not see.

**Admin channels can access the host home** (Settings → Container runtime, off by default)
widens only current organization admins' runs in Admin/Full-access channels. Those runs get
read-write access to the gateway user's home at its identical path, including repositories,
other channels, logs, metadata and `gateway.db`. Container-engine storage and the gateway's own
credential stores stay masked: the runtime root's `config/` (`settings.json`, `egress-ca/`, DR
keys, service-account keys, `internal-auth.json`), `engine-state/` (engine homes and license
sign-ins), `update-backups/`, `run-tmp/` and `.backup-key`, the daemon's `.env` (in its working
directory) and `~/service.env`, and the operator's Claude `.credentials.json` (in
`$CLAUDE_CONFIG_DIR` or `~/.claude`) and Codex `auth.json` (in `$CODEX_HOME` or `~/.codex`), and
any Antigravity or Google Cloud sign-in made on the host: Antigravity's
`~/.gemini/antigravity-cli/antigravity-oauth-token`, `~/.config/antigravity/` and global
`~/.gemini/config/mcp_config.json`, and gcloud's `credentials.db`, `access_tokens.db`,
`application_default_credentials.json` and `legacy_credentials/` (under `$CLOUDSDK_CONFIG` when it
is set). Antigravity's conversations and gcloud's configurations stay visible. Each path is resolved from the live configuration and masked only when it exists inside the
home; a directory gets an empty tmpfs, a file a read-only `/dev/null` bind. The kernel detaches a
file mask when the host replaces that file by rename (Claude Code does on every token refresh),
so before each turn the daemon checks a running admin container's masks through
`/proc/<pid>/root` and rebuilds it — after the runs inside finish — when one fell off. Operations
that need those files (the DR scripts' `config/dr/`, `npm run restore`) run on the host or in a
`/sudo` thread. The grant does not provide host root access or the host's process namespace.

Non-admin members use a separate project container even when this switch is on.
They keep Worker with the channel's Auto/Clean options and cannot read outside the declared
project mounts. The daemon checks the author's current admin role at each spawn, including
background work; revocation removes the grant on the next resolved run. Memory reviews always
use the project container. Shared project files and channel memory remain visible to admitted
members, so do not put admin-only data in that working folder.

Admin authors retain the legacy container name, HOME and artifact directory, even in Worker
channels or with the switch off. Project authors use a fresh `cgp2-` container and separate
HOME, `/tmp`, `/var/tmp` and `.runtime-project-v2/<platform>/<slug>` artifact directory.
This prevents old admin transcripts, logins and scratch files from becoming visible to project authors. Switching
between lanes starts a fresh engine session without importing admin history. Container
recreation preserves each lane's own volumes. SSH access remains refused for a channel with
the optional Admin home grant enabled; this change does not extend that broker's authority.

**Where things live.** Containers and the per-channel HOME volumes live in the rootless podman store
under the daemon user's home — `~/.local/share/containers` by default; `podman info --format
'{{.Store.VolumePath}}'` prints the exact path. The channel's *work* directory is never a volume: it
is the same `~/ChannelGate/<platform>/<slug>` (or the channel's custom workdir) bind-mounted at the
identical absolute path, so host tooling and VS Code see the agent's files instantly. Per-run
engine-facing files (the settings copy, the MCP config, plugin dirs, job logs) live in
`~/ChannelGate/.runtime/<platform>/<slug>` for admins and
`~/ChannelGate/.runtime-project-v2/<platform>/<slug>` for project authors, each bind-mounted
at the identical path. Nothing under `~/.channelgate/` is mounted except the channel's clean workspace and the read-only control-socket
directory.

**What persists where.** The short version: everything a channel *accumulates* survives, and only
running *processes* do not. A channel container is stopped routinely — after
`containerIdleMinutes` of quiet, and to make room under `containerMaxRunning` — and recreated
whenever its create-time configuration changes (an image rebuild, a limit change). Neither loses
data.

| Where | Holds | Survives a `stop`/`start` | Survives a `rm` + recreate |
| --- | --- | --- | --- |
| Per-channel, per-author-lane HOME **volume** (`/home/agent`) | engine sessions and transcripts, CLI logins (`gh`, `vercel`, `supabase`, MCP auth), `npm -g`, `pip --user`/`pipx`/`uv`/`cargo` installs, caches, dotfiles | yes | yes — the daemon removes a HOME volume only when the CHANNEL is deleted, never on a rollback, a reconfiguration or an image bump |
| `/tmp` and `/var/tmp` (per-lane **volumes** `<container>-tmp` / `<container>-vtmp`) | scratch files, Claude Code's per-session scratchpad, anything an agent parks between turns | yes | yes |
| Channel work directory (`~/ChannelGate/<platform>/<slug>`, bind mount) | the project itself | yes — it is a host directory | yes |
| Per-run artifacts (`~/ChannelGate/.runtime/<platform>/<slug>` or `~/ChannelGate/.runtime-project-v2/<platform>/<slug>`, bind mount) | this run's settings copy, MCP config, job logs | yes | yes |
| Engine session history (Claude transcripts, Codex rollouts, subagent transcripts) | inside the HOME volume | yes | yes |
| `/run` (tmpfs, 64m, `noexec`) | run-helper pid files, the read-only control socket | **no** — fresh on every start, deliberately | no |
| `/tmp/codex-daemon-<uid>` (tmpfs, 1m, 0700, owned by the agent user) | Codex's app-server socket, which its sandbox requires on its own user-owned mount | **no** — a socket needs nothing kept | no |
| Image layers (`/usr`, `/opt/channelgate`, the pinned engines) | read-only and root-owned | yes | replaced by an image rebuild |
| Foreground/warm engine processes | — | no — a stop kills them; the turn replays | no |
| Detached background jobs | — | no — a stop kills them, and the next turn says so | no |

`/tmp` and `/var/tmp` were tmpfs until image spec 1.1.0, which meant the idle reaper's routine stop
emptied them ten minutes after every turn. They persist now, so they keep their contents — and
the size cap that came with tmpfs is gone with it: they grow against the disk, just like the
channel's work directory. Since 2026-09-27 they are per-channel podman volumes (`<container>-tmp`,
`<container>-vtmp`; inspect with `podman volume inspect` or `podman exec <container> ls /tmp`), not
host folders under `~/ChannelGate/.runtime/<platform>/<slug>/` — those were also visible inside the
container through the artifact mount, a mount alias Codex's sandbox refuses. The daemon deletes
them only with the channel, like the HOME volume.

**Optional VPN database service.** `npm run vpn` provisions an operator-managed OpenVPN service
and isolated database extractor without granting tunnel privileges to ordinary channel containers.
See [CHANNEL-VPN.md](CHANNEL-VPN.md) for protected profiles, channel Secrets, systemd persistence,
database-only routing and live acceptance requirements.

**Make.com CLI in every runtime image (spec 1.6.3).** `make-cli` is the official
[`@makehq/cli`](https://github.com/integromat/make-cli), pinned in
`containers/versions.json` and installed root-owned by the default image build. New deployments
receive it with the image; existing deployments rebuild with `npm run build:image` and let the
normal image-ID lifecycle recreate their containers. This is the Make automation CLI, separate
from the GNU build tool.

Set `MAKE_API_KEY` in the channel's Secrets and `MAKE_ZONE` to its actual API zone (for example
`eu2.make.com`). Set the zone's mode to **Readable** when strict secret handling requires an
explicit configuration grant. Use `make-cli --version`, `make-cli --help` and a read-only command
such as `make-cli scenarios list --team-id=<owned-team-id>` to verify setup. The upstream CLI
reads these names, not the older `MAKE_API` or `MAKE_API_TOKEN` names: no automatic credential
alias or host-account fallback is supplied. The API key's placeholder is swapped only on Make
hosts; the routing zone must remain a real hostname. Existing `MAKE_API_TOKEN` API integrations
retain their egress rule.

A deliberate interactive `make-cli login` saves credentials only under that channel's HOME at
`~/.config/make-cli/config.json`; a host's saved login is never imported. Prefer channel Secrets
for headless automation so credentials retain their egress protection. Saved login state, like
other per-channel HOME data, survives a recreate.

**Node runtime prerequisite.** The daemon, installer and updater require Node 24.22.3 or newer
(a High-rated security release of the Node 24 line); use the current Node 24 LTS patch on the
host. The daemon refuses to start below the floor with one line naming the Node it found, and the
installer stops at its first step. The updater reads the new version's `engines.node` before it
installs anything and refuses the update, with the remedy, when its own Node or the Node the
service's `ExecStart` runs is older than that floor; when `ExecStart` is not a direct `node`
binary it says it checked only its own Node. An updater OLDER than 0.7.3 does not make this check:
to update a 0.7.0 gateway, upgrade its Node and point the service at it first, otherwise the update
restarts into the refusal and rolls back (the steps, and how to keep the previous Node for a
rollback, are under *Updating a 0.7.0 gateway to 0.7.3* in
[Upgrade and rollback canary](#upgrade-and-rollback-canary)). This baseline satisfies the
Composio SDK and agent-browser requirements. The default container base is
`node:24-bookworm-slim`, and its resolved Node version is verified during image acceptance.
Rebuilding the container alone does not upgrade the host
Node installation.

**Local image processing.** Starting with image spec `1.7.1`, both `python` and `python3` run
Python 3 with Pillow (`from PIL import Image`). Use ImageMagick 6's `convert` to resize an image
and `montage` to assemble a contact sheet. These tools run offline. Existing installations pick
them up after an image rebuild when the gateway next recreates an idle channel container.

**Installing tools in a channel.** An agent can install whatever it needs, and it stays installed —
everything below writes inside the per-channel HOME volume:

| How | Lands in | Notes |
| --- | --- | --- |
| `npm install -g <pkg>` | `~/.npm-global/bin` | `NPM_CONFIG_PREFIX`; first on PATH, so a channel's own version wins over the image's |
| `pip install <pkg>` | `~/.local/bin` | `PIP_USER=1` + `PIP_BREAK_SYSTEM_PACKAGES=1`, so Debian's *externally-managed-environment* refusal never appears |
| `pipx install <app>` | `~/.local/pipx`, shims in `~/.local/bin` | the right choice for a Python CLI with its own dependencies |
| shell installers piped from `curl` (uv, rustup, bun, deno, …) | `~/.local/bin`, `~/.cargo/bin`, `~/.bun/bin`, `~/.deno/bin` | all four are on the image PATH |
| anything hand-dropped in `~/bin` | `~/bin` | on the image PATH |

Codex runs its shell commands through a **login** shell (`bash -lc`), and Debian's `/etc/profile` resets
PATH on the way in; the image re-asserts its PATH from `/etc/profile.d/channelgate-path.sh` (spec
1.1.1), so both engines see the same install dirs. In a Codex shell `~/.local/bin` and `~/bin` end
up ahead of `~/.npm-global/bin` (Debian's `~/.profile` prepends them once more) — a pip-installed
CLI with the same name as an npm one wins there, and the npm one wins in a Claude shell.
| `apt install` | — | **not available**: there is no `sudo` and the toolchain is root-owned by design, so a channel cannot replace its own engines. Ask the operator to add the package to `containers/Containerfile` and rebuild |

Inside a hand-made virtualenv, `pip install` needs `PIP_USER=0` (a `--user` install is not possible
in a venv); `pipx` handles this for itself. If a CLI installs but the shell cannot find it, the
container is running an image built before spec 1.1.0 widened the PATH — rebuild with
`npm run build:image`; the daemon logs that mismatch at boot.

**Thread `/sudo`: deliberate direct-host execution.** An organization admin may send the typed
message `@agent /sudo` or `@agent /sudo on` in a Slack channel thread (`/sudo` as message text in a
DM). This is an in-thread bot control, not the conversation-top-level Slack slash-command surface.
Use `@agent /sudo <message>` (or `/sudo on <message>`) to enable the thread and run that same
request immediately, preserving multiline text and attachments. An already enabled thread also
accepts inline requests. `/sudo off` and `/sudo status` accept no additional message text.
Subsequent messages in that thread run the selected engine directly
as the daemon OS user, with its host filesystem, process namespace, native HOME, installed commands
and network—not inside the channel container. Only current organization admins can change or use
the thread while sudo is enabled; other senders receive an explicit rejection before work starts.
Use `/sudo status` to inspect it and `/sudo off` to return to the normal container. Boundary changes
are refused while the thread has running or queued work. This is intentionally more powerful than
Admin channel mode or the operator-home mount: it removes the container process/filesystem boundary.
Treat it as root-equivalent to the daemon account and use it only in trusted operational threads.

**Sudo task schedules.** An organization admin can explicitly opt an ordinary task into host
execution using the `schedules` tool (`create` or `update`) with `sudo:true`, or the Automations editor's
sudo checkbox. MCP creation and edits that retain sudo require an admin approval of the exact
request. The scheduler reloads the enabled task and rechecks its creator's current admin role
before each host spawn. The task keeps its owner; reminders, loops and synthetic API owners
cannot enable sudo. Unchecking sudo restores container execution on future fires. Creating a
normal schedule inside a `/sudo` thread does not inherit host access.

Scheduled Slack forms address the task's creator and resume the specific per-fire session on
submission. A silent task creates a top-level form when there is no delivery thread. Forms from
sudo tasks retain their host posture for the original still-admin creator's explicit answer,
including after a one-time task retires; the delivery thread itself stays unchanged.

The stored sudo flag is not authority. Slack ingress, the run orchestrator, and background launches
recheck current admin status; the run API and channel metadata cannot select the host runtime.
Host child environments still use ChannelGate's reviewed allowlist rather than blindly copying all
daemon secrets, but a process running as the daemon user can access anything that OS account can.

**A thread's history follows `/sudo` boundary changes.** Claude history
(`projects/<cwd-key>/<id>.jsonl` plus its `<id>/` subagent directory) and Codex rollouts
(`sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`) normally live in the channel HOME volume. When sudo is
enabled, ChannelGate carries the active session container→host; when disabled, it carries it back.
If a copy is unavailable or fails, the existing transcript-healing path starts a fresh native
session while replaying the visible conversation. Stopping, starting or recreating a container
still preserves its HOME volume.

**Open a terminal in a channel container.** From the gateway checkout as the daemon's Linux user,
while the gateway runs:

```bash
npm run attach -- <channel-id-or-slug-or-exact-name>                       # a login shell in its folder
npm run attach -- <channel> --lane project -- claude -p "reply with OK"    # one command, its exit code
```

This is the command `/resume` and Settings → Diagnostics print as *On the gateway machine* for a
container session (`cd <checkout> && npm run -s attach -- <channel> --lane <lane> [--clean]
--engine <license> -- <engine> --resume <id>`). The gateway starts the container if it was stopped
(admin lane by default; `--lane project` is the project authors' container, `--clean` starts in the
clean workspace), holds it, and relays Claude's and Codex's logins for as long as the command runs,
then releases them — also on Ctrl+C, a closed terminal or a killed helper. A bare
`podman exec … claude` cannot do this: an idle channel's container is stopped, and behind the
egress proxy a plain exec is no live work, so the proxy refuses the relayed login
(`403 secret-refused … channel-idle`). A license the conversation's approved harnesses leave out is
refused before anything starts; the monthly AI allowance still applies at the proxy. The helper
reaches the gateway over a socket under the runtime root's `config/` directory, so it needs the
gateway running, from this checkout's version or later.

**Inspect and debug.**

**Attach VS Code to the same channel container.** Install VS Code's **Dev Containers** extension;
when the gateway uses Podman, set `dev.containers.dockerPath` to `podman`. From the gateway checkout
as the daemon's Linux user, run:

```bash
npm run vscode -- <channel-id-or-slug-or-exact-name>
```

The helper asks the running gateway to start the managed container if necessary (add
`--lane project` for the project authors' container) and opens the channel's real mounted workdir,
not a newly created dev container. Keep the helper terminal open: while `code --wait` runs, the
gateway holds the container and a signed editor lease, preventing idle or capacity eviction, and
keeps the relayed Claude and Codex logins current; closing the window releases them. The attached
terminal is user `agent` with the same persistent `/home/agent`, so its installed tools, GitHub and
provider CLI logins, Claude history, and Codex history are the channel's own existing state.

The VS Code server itself is not downloaded into the channel. The image carries one read-only copy
of each pinned version (`containers/versions.json` → `vscodeServers`, currently 1.139.0 and
1.138.0) under `/opt/channelgate/vscode-server`, and every container start links it into
`~/.vscode-server` — the attach layout (`bin/<commit>`) and the Remote-SSH layout
(`cli/servers/Stable-<commit>/server`, `code-<commit>`) alike — so an editor attach costs the volume
a few kilobytes instead of ~650 MB. A client on a version that is not pinned downloads its own server
into the volume exactly as before. To bump: add the new release's commit and VS Code's published
`sha256hash` values from `https://update.code.visualstudio.com/api/versions/commit:<commit>/server-linux-x64/stable`
and `…/cli-alpine-x64/stable`, drop the oldest, and rebuild; a mismatched download fails the build.
A channel opts out with `touch ~/.vscode-server/.cg-no-shared-server` inside its container. Servers a
client downloaded into a volume before this are left where they are — they show up in the storage
report as reclaimable, and nothing deletes them automatically.

### Container storage

Nothing reclaims container storage automatically, on purpose: every image build keeps the previous
runtime image, the idle reaper stops a channel's container without removing it, and a stopped
container keeps the image it was created from. Check it with the report, which changes nothing:

```bash
npm run runtime:storage              # what could be reclaimed, and why each item is kept or not
npm run runtime:storage -- --json    # the same report as JSON
npm run runtime:storage -- --apply   # remove exactly the lines the report marks `remove`
```

Run it as the gateway's own OS user (rootless container storage is per user). It removes a stopped
channel container only when it was created from a superseded image (the channel gets a fresh one
on the current image next time), never a running one; runtime images other than the current one,
the previous spec (`--keep-previous <n>`, default 1) and any still in use; untagged leftovers; and
anything named for another install **only** when every folder that install's containers mounted is
gone — a finished test run, not a second live gateway sharing this account. A channel's home volume
is never removed by it. The space estimate counts image layers once each. To make it routine,
schedule the report and read it; schedule `--apply` only if you have decided to.

Codex uses the channel's selected login, relayed in proxy mode. Claude's rotating credential
file is still never copied or mounted: the helper refreshes the gateway's normal subscription
access-token relay every 20 minutes and exposes only that access token to interactive `claude`
commands. Closing VS Code removes the live token and releases the lease; an interrupted helper is
detected by PID start identity and its stale lease is discarded automatically. A daemon configured
only with `ANTHROPIC_API_KEY` cannot currently export that key to an interactive editor terminal;
use the normal operator subscription login or a configured `claude setup-token` for this workflow. The editor lease is held in daemon-owned metadata, outside the writable container artifacts.

This is deliberately an operator command, not a remotely callable channel tool: VS Code provides a
full shell inside the container and bypasses chat tool presets. The container boundary remains the
same—only this channel's mounts exist, there is no `sudo`, and no gateway database, host home, or
other channel is exposed. Per-channel environment secrets remain write-only and are not exported
to the editor terminal.

**Let developers SSH into a channel container** (`docs/SSH-ACCESS.md`). Unlike the operator's
local VS Code attach, this is for people WITHOUT a host account: a one-time root installer
(`scripts/install-ssh-access.sh`) creates a no-shell login account whose forced command hands
each connection to the daemon, which authorizes the registered key against the channel's SSH
grant list and runs an unprivileged `sshd -i` inside the container on that stream. Keys and grants
are managed from chat (`add_credential` with type `ssh_key`, `channel_ssh` with actions
`grant` and `show`); a container with a live session is never idle-stopped; sessions and
refusals are in the Audit feed.

```bash
podman ps --filter label=channelgate=1                 # every ChannelGate container on this host
podman ps -a --filter label=cg.install=<install id>    # only THIS gateway's (see /api/health)
podman exec -it <container> bash                       # a raw shell (no relayed logins; prefer npm run attach)
podman logs <container>                                # cg-init output
podman volume ls | grep -- -home                       # the per-channel HOME volumes
```

`/api/health` (authenticated) carries a `containerRuntime` block: the CLI kind, version and
rootlessness, whether the image is present, the control socket, and every running container with its
lease count and idle time. `/status` in a channel names its backend, container, image, state and
uptime. An attached `podman exec` terminal inherits the channel's environment, not the daemon's.

**Rollback.** One lever: roll the release back through the transactional updater. It deletes
nothing — HOME volumes are removed only when a channel is deleted, never on a rollback or a
reconfiguration, and the two temp trees are host directories the daemon never touches, so the
restored release finds every CLI login and every scratch file where it was left. There is no
per-channel or gateway-wide "back to the host" switch: the container is the only place a turn runs.

**Known caveats (v0.8 P1).**

- **Per-user Codex skill grants are not delivered in containers.** The per-run Codex skill overlay
  was built for a synthetic host HOME that a container does not have; a Codex run gets the
  channel's skills through the mounted workdir, but not that overlay.
- **Codex sessions are per channel; the sign-in is mounted only outside the proxy.** Under the
  legacy open-network mode each container mounts its selected host `auth.json`. A `codex login`
  on the host that *replaces* the file leaves a
  running container holding the old inode — `/status` and `/api/health` report the drift; restart
  the channel's container (or let the reaper stop it) to pick the new one up. Behind the proxy the
  login is relayed and a new `codex login` takes effect on the next turn.
- **The relayed Claude login is a placeholder in proxy mode.** A proxy-mode container's
  `CLAUDE_CODE_OAUTH_TOKEN` is the channel's relay placeholder, swapped for the current access token
  only on `api.anthropic.com` while the channel has live work. Under the legacy bridge mode it is
  the real access token again, readable by the channel's own agent (it cannot rotate anything and
  dies within hours). A daemon that authenticates Claude with its own `ANTHROPIC_API_KEY` still
  passes that key through raw — the proxy does not rewrite it.
- **Engine keys that still reach a proxy-mode container raw.** A Qwen license's provider key
  (`ANTHROPIC_AUTH_TOKEN` pointed at the provider) still reaches that engine as a real value.
  Codex logins stored in `auth.json`, including API-key logins, are relayed behind the proxy.
- **A self-hosted Qwen endpoint on a private address is refused in proxy mode.** The proxy never
  connects to loopback, private, link-local or CGNAT addresses, and a configured Qwen base URL is no
  exception: point the license at a public endpoint, or run that channel under the legacy bridge
  mode.
- **Egress is policed per channel by the proxy; the switch is advisory only where the proxy is not
  the network.** Under `containerEgressMode = "bridge"` or a channel's `rawNetwork` escape the
  container has the open bridge and *Allow network* only tells the engines the channel's intent;
  every surface then says so — `/mode` and `/status` add "advisory — not enforced for this
  container", the gateway-managed block at the top of each `CLAUDE.md` and the per-attempt note tell
  the engine, and `run_config` records `networkEnforced: false` with `egress: "bridge"` or
  `"proxy+raw"`. In proxy mode `run_config` records `networkEnforced: true`, `egress: "proxy"`, and
  the names of any unprotected (`egressUnprotected`) or withheld (`egressWithheld`) secrets.
  `networkEnforcedFor(target)` in `src/engines/network-policy.js` is the one question every surface
  asks.
- **Codex's sign-in is a placeholder in proxy mode.** See **Codex login relay** below. The legacy
  bridge mode still mounts the selected `auth.json` file because it has no proxy swap.
- **SSH and VS Code sessions** run in the same `--network none` container with the proxy env and
  hold placeholders like a turn (container-secrets P3, `docs/SSH-ACCESS.md`); SSH `-L` forwards to
  external hosts do not work without the network.

**Codex login relay (container-secrets P4).** Behind the egress proxy a channel container never
sees the host's Codex login. Before each Codex run (and when an SSH session is prepared) the gateway
writes `/home/agent/.codex/auth.json` into the channel's own HOME volume: the access token is the
channel's relay placeholder shaped like a JWT (the real token's claims, `cgph_r…` in place of the
signature — the CLI reads the claims, the provider checks the signature), the refresh token is empty,
`last_refresh` is now. The proxy replaces that whole token with the host's current access token in
the `Authorization` header on `api.openai.com`, `chatgpt.com` and `auth.openai.com` only, while the
channel has live work. The container can use the login but cannot renew, rotate or take it anywhere:
sent elsewhere, or from another channel, it is worthless; a refresh attempt from inside is rejected
by OpenAI (empty refresh token). The host's login is renewed by the gateway itself: when its access
token (10-day lifetime) has less than 48 hours left, the next Codex run first spends one cheap
`codex exec --ephemeral --ignore-user-config` turn (`gpt-5.6-luna`, low effort) in the login's own
`CODEX_HOME` — the engine home when it holds a login, else `~/.codex` — exactly what your own shell
does. If the CLI declines to renew a still-valid token the gateway waits 6 hours before trying
again; a failed refresh logs `[codex-relay] host refresh turn exited …`. What to watch: a Codex turn
that fails with "This channel runs in a container, but … Run `codex login`" means the host is signed
out or its token expired and could not be renewed — run `codex login` on the host. The first Codex
turn after upgrading recreates each channel's container once (the mount is gone from its
fingerprint), and `cg-init` deletes an old copied Codex login carrying a refresh token from the
volume. The legacy open-network mode keeps the shared read-write mount (and says so in `/status`).

**A separate Codex login for one channel.** In the admin channel editor, Runtime → **Codex
login source** → **This channel's own login**. The choice comes before the engine and model
settings. **Default gateway login** shows the shared Slack, Claude and Codex status, with links
to the gateway Slack/Claude settings and direct ChatGPT or API-key sign-in for shared Codex.
Slack and Claude currently use the gateway connection regardless of the Codex choice. Choose
**This channel's own login** to show the dedicated Codex controls; channel connector overrides
remain in MCP Connections and Environment tokens.

Use **Sign in with ChatGPT** to start a device code
flow in the admin page; open the displayed link, enter its code, and wait for the status to show
the completed ChatGPT login. Device code sign-in may first need enabling in ChatGPT security
settings or workspace permissions. Alternatively, enter a Platform key in the private password
field and choose **Use API key**. A successful sign-in selects and saves **This channel's login**.
The page shows only the method and sign-in status after completion; it never returns the key.

For a terminal fallback, the editor shows that channel's Codex home directory on the **gateway
host**. Create it under the gateway service account and sign in there. For ChatGPT subscription
access, use `CODEX_HOME=<displayed directory> codex login
--device-auth` and complete the browser code flow. For an OpenAI Platform API key, use
`CODEX_HOME=<displayed directory> codex login --with-api-key`, supplying the key on standard
input as prompted by the CLI. Never put the key on the command line, in Slack, or in the channel
folder. `CODEX_HOME=<displayed directory> codex login status` checks the selected method. OpenAI
bills API-key runs separately from a ChatGPT subscription. The channel login does not fall back
to the gateway login if it is missing or expired.

For a laptop login, OpenAI documents copying `~/.codex/auth.json` to a headless host as a
fallback when device login is unavailable. Use an encrypted SSH transfer into the **displayed
host directory** with restrictive permissions and run Codex as the gateway service account so
the one host-side file can refresh. The file contains full credentials, including a refresh
token: do not upload it through Slack or the admin UI. Channel containers receive only a
channel-bound placeholder. A ChatGPT login is relayed as the JWT-shaped access token described
above; an API-key login is relayed as a separate placeholder swapped only in the Authorization
header at `api.openai.com`. The channel setting affects new Codex turns; it does not change
Claude authentication. An Admin channel with the optional full operator-home mount can read
host files under that mount, including the gateway's runtime root; use ordinary project channels
for credential isolation.

**Remote MCP relay (container-secrets P1).** Composio (`composio-user`, `composio-agent` in token
mode) and the Make toolbox never reach a container with their tokens. The
engine's MCP entry is the image's socket bridge naming the server (`CG_MCP_SERVICE=remote-mcp`);
the run's signed capability lists those names, and the daemon keeps the real URL and header in
memory (never on disk, never logged) for no longer than the capability's lifetime — 6 hours for a
turn, 12 for an SSH session — and normally only while something uses it: a cold turn's grant ends
with the turn, a warm Claude process's when the process retires, an SSH session's at its end, and a
person clearing their Composio token drops every grant minted for their runs at once. On a `remote-mcp` hello the daemon checks the claim and its own registration, dials the
service (https only — plus http to an admin-approved private host:port for a custom MCP; Streamable HTTP, falling back to HTTP+SSE on a 4xx) and relays the tools. What
an operator sees: the artifact dir's `cg-mcp-*.json` and Codex's `run/cg-codex-secrets-*.json` hold
no Composio or Make token (Codex's bundle holds only the capability), and a relay that fails
shows in the engine's MCP log as one fixed line — `remote MCP is not authorized for this run` (the
grant expired or was revoked, or the daemon restarted since the run started: in-memory
registrations do not survive a restart, so the next turn simply registers again), `too many remote
MCP connections for this run` (more than 8 at once for one server on one grant) or `remote MCP
unavailable` (the service could not be reached; the upstream error is deliberately not repeated,
and a failed tool call reads `remote MCP request failed`). `the gateway service takes no arguments`
means the channel image predates spec 1.6.0. A
`COMPOSIO_MCP_URL` override pointing at plain http cannot be relayed: container
runs skip that server and say so in the thread. The relay removes the credential from the box; the
egress proxy (above) is what polices where the box can connect. It needs image spec 1.6.0
(`npm run build:image`), which also ships the egress forwarder. Direct-host `/sudo`
threads keep the old shape: the engine dials the service itself.

**Claude login in containers:** with no `containerClaudeOauthToken`, each container Claude run
receives a RELAY of the gateway's resolved login — normally the host user's own `~/.claude` — as a
current OAuth access token in `CLAUDE_CODE_OAUTH_TOKEN` (refreshed on the host first by a cheap
haiku turn, in that login's own config dir, when under 30 minutes remain). The login file is never
copied: Claude Code rotates refresh tokens,
and a copy that refreshes logs the original out. A relayed access token cannot rotate anything. A
`claude setup-token` value, when configured, is used instead and needs no refresh.

**Service unit:** the system-service installer sets `KillMode=process`, like the units of other
container managers. systemd then signals only the daemon, which drains, marks the shutdown and
sweeps its own engine children (the container run groups) so interrupted execution is recorded
for reconciliation on the next boot. Nothing else in the unit's control group is touched — and on
a system-service install that group holds the channel containers themselves (see *Rootless Podman
system-service upgrades*). `control-group` (systemd's default) and `mixed` (what the installer
wrote before 0.7.0) SIGKILL every container, and the `conmon` that would have recorded its exit,
on each stop, restart and update: Podman keeps listing them as running, work inside them is lost,
and they have to be recreated.

- **Existing system-service installs:** run `sudo bash scripts/repair-service-unit.sh`
  (`npm run service:repair` as root) on the gateway host once. It rewrites only the `KillMode`
  line of the installed unit, reloads systemd and restarts nothing; the new value applies from the
  next stop. Updates cannot do this themselves — the updater runs as the service account. Until it
  is done the daemon says so at boot (`[container] WARNING: Every stop or restart of …`), in
  `GET /api/health` (`containerRuntime.service`) and under Settings → Container runtime, and
  recovers on its own: boot removes containers left listed as running with their processes gone,
  and each is recreated (HOME volume kept) on its channel's next message.
- **A stopped service leaves its containers up.** They are idle (no engine runs without the
  daemon) and the next start adopts them. To stop them as well, as the service account:
  `podman stop $(podman ps -q --filter label=cg.install)`. The uninstaller does this itself.
- **User-scope units** are unaffected when Podman uses its systemd cgroup manager (the default
  there): every container has a scope of its own outside the unit. If a user unit reports the
  boot warning, set `KillMode=process` under `[Service]` and `systemctl --user daemon-reload`.

## System health

Open **System health**, the last admin navigation item (`/system-health`). The host daemon reads
Linux `/proc` and `/sys` without elevated privileges or subprocesses. It samples every five
seconds even when no browser is open; browsers poll while visible and active. Pausing the page
does not stop background collection. Refresh also rescans hardware. CPU uses counter deltas
(the first sample is unknown),
RAM uses `MemAvailable`, and load is the Linux 1/5/15-minute load average. Storage measures the
filesystem containing the configured gateway runtime root, not the sum of disks in the hardware
inventory. Used bytes exclude free blocks; available bytes exclude filesystem-reserved blocks;
the usage percentage is used / (used + available), as for an unprivileged process.
References: [Linux proc documentation](https://www.kernel.org/doc/html/v6.2/filesystems/proc.html)
and [Node filesystem statistics](https://nodejs.org/docs/latest-v22.x/api/fs.html#class-fsstatfs).

Resource minute averages and peaks stay for 30 days. Storage stays for 186 days (at least six
calendar months); samples older than 30 days are reduced to hourly observations with preserved
peaks. Responses reduce long resource series to about 240 buckets and storage to daily points.
Empty history and missing metrics are reported without simulated values. Forecasts require at
least seven days of measured history and use only the segment since the last observed capacity
change. The estimate assumes continued growth at the fitted rate, not a guarantee of free space.

Hardware is read at startup, every five minutes and on refresh. The current snapshot and at most
100 change events are retained; no temperatures, serial numbers, MAC addresses or machine IDs are
collected. DIMM information and some device details may be unavailable without host interfaces;
the page reports unknowns. RAM/disks recognized by Linux appear at the next scan. Distribution
changes appear on rescan; a newly installed kernel appears only after booting it. Hardware details
remain behind the admin session and never appear on the public liveness endpoint.

Metrics use tables in the existing SQLite database. Retention applies only to these tables,
not audit/usage records. Do not impose a 100 MiB limit on the entire gateway database or force
global WAL truncation: other gateway records and readers share it. Measure incremental metrics
storage using an isolated canary, with 100 MiB for its database plus WAL as a safety budget.

Before enabling on a served host, run the canary **on that Linux host** from the tested checkout:

```sh
node scripts/system-health-soak.mjs --output /absolute/new-health-soak-report.json --storage-path /path/to/gateway-runtime-root
```

It runs in the foreground for 24 hours, reads the target filesystem, and writes metrics only to
a fresh temporary database. The JSON report updates every 30 seconds and records actual elapsed
time, errors, gaps, CPU, peak RSS, database plus WAL bytes, hardware visibility and persistence
after reopening. The report path must be new; the scratch database is removed at completion.
Use the service manager or a daemon-owned job to keep it alive when a session cannot remain open.
`--duration-seconds 65` is a quick smoke; it explicitly cannot pass the 24-hour gate. A report
with `containerDetected: true` describes the container's visible interfaces and is not evidence
of a host deployment. Even when false, independently verify where the process ran.

Review the measured overhead rather than treating the prototype estimates as guarantees. After
the host canary passes, use the normal serialized beta landing and safe restart procedure, log in,
and verify current samples, hardware visibility and history persistence on the actual daemon.

## Retention and log rotation

Run `npm run maintenance` daily from the service manager. `CG_RETENTION_DAYS` defaults to 30 and
removes expired backup files; `CG_MAX_LOG_BYTES` defaults to 10 MiB and retains one rotated copy.
Active logs are rotated by copy-truncate, not rename: systemd holds the daemon's
stdout/stderr file descriptor open, so a renamed file would keep growing under its new name and the
size cap would never apply to the live log again. Console output is centrally redacted for Slack/OpenAI-style tokens, bearer values, and secret query
parameters before systemd (or the journal) receives it. Database audit/usage retention is deliberately not
automated: legal and operational owners must define it before enabling destructive row pruning.

## Upgrade and rollback canary

Once the dashboard release support is running, eligible changes to the admin browser modules,
styles and shell, the common Activity theme and layout (`public/ui/activity/theme.css` and
`layout.css`, part of the versioned release), the release's pages, and the Calls view can ship
during an agent turn. Use the normal update entry
point. It holds the previous UI active during checks, activates the complete view, and verifies
the new content revision against the original gateway instance. A failed candidate restores the
previous view. A failed retry keeps the original verified views available. Open tabs can still
request the versioned assets of the last four commits the gateway served, across a restart too
(the list is `dashboard-anchors.json` under the runtime root). The authenticated health response
(`/api/health`) reports the UI revisions separately from the daemon's boot revision (`revision`):
`dashboard` is the commit the dashboards are served from (`session`, `anchor`, and `refused` with
`error` when a pinned commit was refused), `adminView`, `activityLayout` and `callsView` each
surface's revision, and `uiView` the dashboard release (`revision`, `api`, `epoch`, or `refused`
with `error`).

**Served dashboards come from commits, not from the working tree.** The admin dashboard (the
top level of `public/`), the Activity layout and the Calls view are read from verified Git
objects of an *anchor* commit: the commit the daemon booted from, or a later commit the
dashboard-only update pinned and verified for that daemon process. Every object id is recomputed
from the commit down, and only regular files are served; a symlink, an executable file or a
rewritten object fails the surface instead. The daemon accepts a pin only when the pinned commit
is a dashboard-only change of its boot commit and reads back verified; otherwise it serves the
boot commit, and authenticated health reports `dashboard: { session, anchor, refused: true,
error }`. The sign-in page and its scripts (`login.html`, `login.js`, `passkeys.js`, and
`/activity/passkeys.js`) always come from the boot commit. Only fonts and images (`.woff2`,
`.png`, `.svg`, `.ico`, `.webmanifest`) are still read from `public/` on disk, never through a
symlink, and `/ui/` is reserved (every request there answers 404).

**Release pages in the Activity dashboard.** A page of the versioned release (`public/ui`) is
served at the path its manifest claims below `/activity/<session>/`, re-checking the person's
access and the page's feature gates on every load; any other dashboard view is still the server's
own page, with the same navigation. Release pages run under an exact, path-scoped policy (only
`/ui/<revision>/` of their own release) and learn the served release from the `X-CG-UI`,
`X-CG-API` and `X-CG-UI-Epoch` headers of every authorized API answer and from the `release`
event of their live stream. A release of the same security epoch never interrupts anyone: open
tabs show a non-blocking Reload notice and keep working on the revision they loaded until the
person reloads. Raise `securityEpoch` (in `ui/security.json`) only to revoke a vulnerable
release: every open tab on an older revision then gets 409 `ui_reload_required` on its next
request (reads and writes alike) and its stream asks it to reload; an idle tab reloads by itself,
and a tab with an open dialog or unsaved input stays on a blocking banner whose writes are still
refused, so that input is lost on reload. The admin dashboard reaches the same release through the
`cg-ui/` import-map prefix; a release that changes only `public/ui` leaves health's
`adminView.revision` unchanged. Installing this support itself needs the full update (it changes
server code); later page and style releases take the dashboard path.

What this changes for operators and developers:

- A landing in the served checkout, a checkout by a failed full update, and an uncommitted edit
  in `public/` no longer change what the running gateway serves. The served dashboards change
  only on a dashboard-only update or a restart. To ship a landed dashboard change, run the
  updater: it computes the diff from the commit the gateway serves (`dashboard.anchor`) to the
  target, so it takes the dashboard path when that diff qualifies, even when the checkout is
  already at the upstream commit.
- When the dashboard path is not taken (the serving gateway refused its pin, reports another
  session, or the diff is not dashboard-only), the full update runs, and the update state records
  why as `dashboardSkipReason`.
- Local edits to admin assets show only after a commit and a restart (or a dashboard-only
  update). In a channel whose work folder is this checkout, that is what keeps a channel's
  containers, which can write that folder, from changing the served dashboards.
- A stable install changes only through the updater, which picks the path itself. A development
  gateway whose work is merged straight into its served checkout (one serving `beta`, say) differs
  only in that a merge serves nothing new: run `npm run update` after landing a dashboard change
  to ship it without a restart (the diff from the served commit qualifies even though the checkout
  is already current); any other change needs the full update or a restart.

The first installation of this support, changes to server-consumed frontend files, login changes,
and mixed backend releases use the full update. Its phases are: preflight → snapshot → checkout → install → audit → test →
provision → **channel image** → restart → verify, with an automatic rollback (restore → install →
restart → verify) on any failure up to the restart. The channel-image phase is the single exception
to that rollback: it only runs when the image is provably behind this revision, and a failure
there is reported and stepped over rather than rolled back (see
[Container runtime](#container-runtime)).

**Real-browser checks in an update.** On both paths the test phase runs `npm run check:static` and
`npm test` (the dashboard path runs `npm run check:types` first), then `npm run test:browser`, the
page tests in a real Chromium, when the host has a Playwright module and a Chromium. They run in
the same throwaway home as the unit suite, with `PLAYWRIGHT_BROWSERS_PATH` pointing at the service
account's own Playwright downloads (`$XDG_CACHE_HOME/ms-playwright` or `~/.cache/ms-playwright`,
unless the variable is already set). Before the run the updater starts the found Chromium once, and
Playwright's default headless build, which several page tests launch. A failing browser run fails
the candidate: the dashboard path restores the previous release, the full path rolls back. A host
without either piece, or whose browser does not start (missing system libraries, a download that
does not match the installed Playwright), records `browserChecks: "unavailable"` with the reason in
`browserChecksReason`, and the result says that only the unit-level suite ran. That is never
reported as a pass, and the update still goes ahead. `browserChecks` (`passed`, `failed` or
`unavailable`) and `browserChecksReason` are written to `<runtime root>/update-state.json` only;
`/api/health` and the update status shown in the dashboard and in chat carry the result sentence
and, for a failure, the candidate error.

**Quick checks for a candidate whose CI passed (0.7.3 updater).** The 0.7.0 stable updater runs
static and regression tests. The check levels and flags below require the 0.7.3 updater already
installed on the host. The test phase above is the `full` check level.
Right after preflight, before anything changes, the updater decides whether the candidate may take
the `quick` level instead: `npm run check:static`, then a boot smoke, and no `npm test` and no
browser files. Everything before the tests (preflight, snapshot, checkout, `npm ci`, `npm audit`)
and everything after (provisioning, channel image, restart, readiness) is the same on both levels,
and so is the rollback: a failing static check or boot smoke rolls back before the running gateway
is stopped.

- *When quick is used.* Only when the candidate's exact commit is proven: the update remote is a
  GitHub repository and GitHub's public API (two unauthenticated GETs, `…/commits/<sha>/check-runs`
  and `…/commits/<sha>/status`, ten seconds each, no credential ever sent) shows every check run
  completed and successful (a job CI skips on a push, such as the sign-off check, may be skipped),
  the CI jobs `test`, `browser` and `hygiene` among them, and no failing or pending commit status.
  Anything else (no check runs yet, one still running, failed, cancelled or neutral, a required job
  missing, a rate limit, a network error, a remote that is not GitHub) runs the full level exactly
  as before and logs the reason in one line. A commit whose CI has no `browser` job (anything
  before 0.7.3) therefore always gets the full level.
- *The boot smoke.* The candidate's own `src/start.js` boots in a throwaway folder under the
  system temporary directory (its own `HOME`, runtime root, work-folder root, `XDG_RUNTIME_DIR` and
  SSH directory) on a free loopback port that is none of 4747–4749 and not the live gateway's, with
  only `PATH`, `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ` taken from the updater's environment (no chat
  token, admin password or license key; its working directory has no `.env`) and therefore no chat
  transport. It passes when `/api/health` answers with the candidate's revision within three
  minutes; the process group is then stopped and the folder removed. The container CLI it sees is a
  stub that reports an empty rootless runtime and refuses every container command, because the
  boot's container reconcile would otherwise sweep the live gateway's channel containers; so the
  smoke proves that the new code loads, migrates an empty database, starts its boot services and
  serves, not that containers run. (`src/gateway/update-smoke.js` is a different probe: one engine
  turn in a disposable channel container, run from the admin API.)
- *Forcing a level.* `npm run update -- --full-checks` (or `bash scripts/update.sh --full-checks`)
  always runs the full level. `--quick-checks` asks for quick even when the setting says full, but
  still needs the proof; adding `--trust-candidate` takes quick without it and logs a loud warning
  with the missing proof's reason. For updates started from the dashboard or a chat, set
  `"updateChecks": "full"` in `<runtime root>/config/settings.json` to always run the full level
  (`"auto"`, the default, uses quick for a proven candidate; any other value runs full). The
  runner reads the file at each update; no restart is needed.
- *What is recorded.* `checkLevel` (`quick` or `full`) and `checkLevelReason` (the proof, the
  reason it is missing, or the flag) are in the update state and on `/api/health` (`update`), the
  update log has a `→ Checks: <level> — <reason>` line, and a successful quick update's result
  sentence ends with "Quick checks ran (static checks and a boot smoke instead of the test
  suites): …".

Playwright and Chromium are not dependencies of the gateway (the channel image pins both, in
`containers/versions.json` under `npm.playwright`). The updater looks for them as
`scripts/run-browser-tests.ts` does, in the service account's own environment and home:
`CG_BROWSER_MODULE` (Playwright's `index.mjs`) and `CG_BROWSER_EXECUTABLE` (a Chromium) when set,
otherwise `playwright` or `playwright-core` in the global npm root, then a Chromium that
Playwright downloaded for that account (`~/.cache/ms-playwright`, or `PLAYWRIGHT_BROWSERS_PATH`)
or one on `PATH`. Do not install Playwright into the checkout: the update's `npm ci` removes it.
One way to set a host up, with the pinned version:

```sh
cd <checkout>
PW=$(node -p "require('./containers/versions.json').npm.playwright")
sudo npx -y "playwright@$PW" install-deps chromium    # once, as root: Chromium's system libraries
# As the service account (the browser lands in its own ~/.cache/ms-playwright):
npm install --prefix ~/.local/lib/cg-playwright "playwright@$PW"
~/.local/lib/cg-playwright/node_modules/.bin/playwright install chromium
```

Then add `CG_BROWSER_MODULE=<home>/.local/lib/cg-playwright/node_modules/playwright/index.mjs` to
`service.env` and restart the service once, so updates started from the dashboard or a chat
see it; export the same line in the shell when you run `npm run update` by hand. A global
`sudo npm install -g "playwright@$PW"` works as well, without the variable. To check, run
`npm run test:browser -- test/activity-access-launch-browser.test.ts` as the service account:
it names the Playwright and Chromium it found, or says in one line which one is missing. Run
`playwright install chromium` with the same Playwright version the updater finds, so the headless
build it launches by default is downloaded too.

Before promotion: run static checks, the complete suite, `npm run backup`, `npm run restore:drill`,
then `npm run release:artifacts`. Deploy one canary service, verify `/api/health`, Slack mention/DM,
both enabled engines, approval gating, and backup restore. Then crawl every dashboard page of the
canary once as an admin and once as a person:

```sh
npm run browser:pass -- --base <canary URL> --storage <storageState.json> --out <dir> --as admin
```

It signs in with a Playwright `storageState` file you made for that session (keep it outside the
output folder), reads the dashboard release the canary serves, and writes a screenshot of each
page at desktop and phone widths in light and dark, with its console errors, failed requests, CSP
violations and phone-width overflow, into `report.json` and an `index.html` contact sheet. It is
read-only: every request other than `GET` is refused in the browser and listed, unless
`--allow-writes=<flow>` names one of the flows `--help` lists. No cookie, token or session value
reaches the output. Playwright and Chromium are found as for `npm run test:browser` (below). The
transactional updater automatically
returns Git/dependencies to the prior revision after a failed health check; runtime data snapshots
are never restored automatically. Keep the previous release artifact and backup until the canary
has run for 24 hours.

**After an upgrade, check the Slack app once.** An update changes the gateway, never the Slack
app: a slash command a release adds to `slack-app-manifest.json` exists in Slack only after the
app lists it. `/license` and `/effort` (in the manifest since 0.7.1) are the current case:
re-import the manifest or add the two commands by hand, once per Slack app (`INSTALL.md`,
section 4). Until then Slack answers "not a valid command" to them, both keep working as typed
messages after a mention (`@agent /effort high`), and `/help` says so. Slack gives a bot no way to see
which slash commands an installed app lists, so nothing warns about a missing one at boot (the
boot check covers scopes only). Microsoft Teams and Google Chat take the typed commands and need
no app change.

**Updating a 0.7.0 gateway to 0.7.3.** In this order:

1. **Node first.** 0.7.3 refuses to start below Node 24.22.3, and the 0.7.0 updater does not
   check a new version's Node floor: updated on an older Node, the gateway restarts into the
   refusal and the update rolls back. Install the new Node, make both the service's `ExecStart`
   and the `node` on the service account's `PATH` (the one the updater runs) name it, restart once
   on 0.7.0 (it runs on the new Node), then update. The system-service installer writes the
   absolute path of the `node` it found into the unit's `ExecStart` and `PATH`. To keep the
   previous Node for a rollback, install the new one in its own directory rather than over the
   old binary, and point the unit at it with a drop-in (`sudo systemctl edit channelgate`:
   `Environment=PATH=…` and an emptied `ExecStart=` followed by `ExecStart=<new node>
   <checkout>/src/start.js`; `systemctl --user edit channelgate` for a user-scope unit); going
   back is removing the drop-in. A rollback to 0.7.0 runs on the new Node as well, so the old one
   is only for a new Node that itself misbehaves, and 0.7.3 does not start on it: roll the code
   back first.
2. **The update migrates the database before the restart.** Its provisioning step opens the live
   database with the new code (`scripts/migrate-workspace.mjs`), so the schema is at migration 71
   while 0.7.0 still serves; 0.7.0 runs on the newer schema (it applies only migrations it knows).
   Migration 70 rebinds the Activity dashboard sessions, passkeys and call records of Microsoft
   Teams and Google Chat people from the Slack workspace to their own chat system; Slack people's
   rows are untouched. After a rollback to 0.7.0, which does not read the new binding, those
   people are signed out of Activity and their call history is hidden until 0.7.3 is back, and a
   duplicate passkey the migration could not move was deleted. Migration 71 changes approval cards
   still waiting under a retired gateway tool name to the call that name stands for now, or closes
   them, and drops "approve forever" entries for those names. The database as it was before the
   update is kept at
   `update-backups/<transaction id>/gateway.db` under the runtime root.
3. **After the update:** take a fresh `npm run backup` before the next `npm run restore:drill`
   (the drill wants the installed schema), rebuild the image once with
   `npm run build:image -- --no-cache`, check the Slack app (above), the people and lists the
   one-kind-of-user change affects (*Who may use the agent* above), and saved texts (below).

**After an upgrade to 0.7.3, check saved texts for renamed gateway tools.** 0.7.3 merged most
gateway tools into tools with an `action` (or a `type`, or a setting's `key`), and a call by an
older name is refused: an agent following a skill or an admin-saved manual page that still names
one gets an error and has to search for the new tool. `node scripts/retired-tool-names.mjs` (as
the service account; `--json` for a machine) lists the admin-saved manual pages under
`<runtime root>/config/gateway-usage/` and the catalog skills (the revision conversations
receive) that name an older tool, each with the call to use now. It only reads: the database is
opened read-only and nothing is rewritten. Fix a page with `gateway_guide` action `update` (or
`reset` it to the shipped page) and a skill with `skill` action `update`, or at its source for a
synced skill. The gateway says the same elsewhere: the boot log prints one `[guide]` line per
such page, `gateway_guide` action `get` marks it BROKEN, and saving a page or a skill that names
one answers with a warning line (the text is saved as given).

**Admin-saved pages of the chat operating manual.** An admin may override any page of the
`gateway-usage` manual (`gateway_guide` action `update`, behind an admin's card); the saved page
lives under `<runtime root>/config/gateway-usage/` and wins over the shipped page in every
conversation, including after every update: an update never resets or rewrites an override, so a
saved page keeps hiding what later releases change in the shipped one. To make that visible, each
saved page records the shipped page it was based on, in `config/gateway-usage/.base.json` with a
copy of those shipped bytes under `config/gateway-usage/.base/` (a page saved before the record
existed is matched once against the checkout's git history, else by file dates). Both are backed
up with `config/` and are never handed to a conversation. A saved page that is older than the
shipped page, identical to it, of unknown base, or that names a retired tool is reported:

- at every start, one `[guide] <file>: …` warning line per such page in the daemon log;
- in the admin dashboard, **Settings → Chat operating manual**: every saved page with its state
  (Current, Older than shipped, Same as shipped, New page, Unknown) and dates, with **Compare**
  (the difference against the shipped page, and what shipped changed since its base when known),
  **Keep mine** (marks the page reviewed until the shipped page changes again) and **Reset to
  shipped** (deletes the saved page), each asked first and shown in the Audit feed as "Chat
  operating manual page kept" or "… reset" (the file and the admin, never content). This section
  is not part of the Settings form's Save;
- in chat, `gateway_guide` action `get` flags the page, `compare` (anyone) shows the same
  difference, and `keep` and `reset` (admins) do what the dashboard buttons do.

**Settings that need a restart.** Most gateway settings apply on save. One that counts only after
the daemon restarts says so beside its label in the admin Settings form ("Takes effect after a
restart"), and after a save that changed one the Save bar says "Waiting for a restart: …" with a
link to System › Restart daemon; the save's `/api/settings` answer lists them as `restartNeeded`.

**Settings saves and the Slack connection.** A `PUT /api/settings` reconnects Slack only when the
body asks for it (`connectSlack: true`), when the save changed a Slack token (bot, app or signing
secret), or when Slack is configured but not connected (and not already reconnecting).
`connectSlack: false` never reconnects. A script that saves an unrelated key can leave the flag
out: it no longer drops a working connection, which pauses runs into Slack channels (the run API
answers 503, "membership being verified again") while each channel's membership is verified again.

The admin **Restart** button picks its exit code from the detected service manager (nonzero under
the unit's `Restart=on-failure`, clean 0 for an unmanaged foreground run). Nothing in the test suite
can prove a real systemd relaunch — that stays a manual canary step, and a follow-up if these
paths ever get an automated harness: press Restart on the canary and confirm the daemon comes back
with a new instance id.

## Antigravity (Beta) licenses

Google's Antigravity CLI ships in the channel image (`/opt/channelgate/bin/agy`, pinned in
`containers/versions.json`, its self-updater off); nothing is installed on the host. In 0.7.3 an
Antigravity license is a **personal Google sign-in**; Gemini API key and Google Cloud project
licenses come in a later release.

1. Settings → Licenses → *Add an Antigravity license* → "Google sign-in (personal)". Only a name is
   asked. Google's terms are shown beside the kind: sharing, pooling or reselling individual
   entitlements across users is not permitted, OAuth tokens may not be used directly inside
   third-party software (Google recommends a Gemini API key for that), and violations may suspend
   the Antigravity access.
2. On the gateway host, in a terminal **as the gateway's service user** in the gateway's checkout,
   with the same runtime root the service uses:

   ```sh
   npm run agy-login -- <license id>            # sign in (needs an interactive terminal)
   npm run agy-login -- <license id> --status   # exit 0 when signed in
   npm run agy-login -- <license id> --logout   # delete the sign-in
   ```

   The command loads the checkout's `.env`, takes `CHANNELGATE_DIR` from the gateway's systemd unit
   when the shell has none, and prints the runtime root it uses on its first line: a system install
   whose unit sets `CHANNELGATE_DIR` signs in to the wrong root if the shell disagrees. It runs the
   image's pinned CLI in a throwaway container (the daemon user's mapping, every capability
   dropped, no channel mount) whose HOME is the license's own directory,
   `<runtime root>/engine-state/licenses/<id>/agy-home`. No restart is needed.
3. Select the license for a conversation or a thread (Settings, `/model`, the `agy` directive) or
   approve it in a conversation's Approved harnesses. It is never the gateway default.

One sign-in serves every conversation that selects the license. Each attempt gets a 0600 copy of
the sign-in file in its private run home inside the container (an accepted trade-off: there is no
relay or placeholder for it), the model is told never to print it, and its values are redacted
from replies. A refreshed copy goes back to the license only for the same sign-in with a later
expiry. With a channel's network off, Antigravity's Google endpoints are admitted for that channel
while an Antigravity attempt is live there, to every process in it; `www.googleapis.com` is not
admitted. The hourly login watch tells admins when a license is not signed in, with the command.
At start the gateway removes every Antigravity run folder (`<artifact dir>/agy/home-*`) a previous
daemon left, without writing its copy back. The updater's image check includes `agy --version`
from the update after the one that installs 0.7.3 (that update runs the previous release's
runner).

## License keys

The daemon verifies its license key at boot and about every 24 hours, and reports usage counts
daily and once at shutdown. Both are fire-and-forget: neither can delay a boot, a turn, or an
exit, and neither can kill a run. Full model in [`LICENSE-KEYS.md`](LICENSE-KEYS.md); exact
payloads in [`PRIVACY-AND-DATA-FLOW.md`](PRIVACY-AND-DATA-FLOW.md).

**Day-to-day.** Settings → License shows the tier, the key's last four characters, the last
verification, the next scheduled check, a banner for any non-quiet state, and this month's
per-conversation usage against the limit. *Verify now* forces a check. In chat,
`gateway_license` (action `status`) answers the same question for anyone allowed in the channel.

**What each state means for an operator.**

| Banner | What happened | What to do |
| --- | --- | --- |
| *(none)* | `valid`, or `no_key` on a deliberately unlicensed install | nothing |
| offline grace | the platform has been unreachable for under 14 days; the last verified tier still applies | check egress to `CHANNELGATE_PLATFORM_URL`; it will heal itself when the network does |
| grace expired | unreachable for over 14 days | the tier is kept until the start of the next UTC month, then the no-key limits apply — fix connectivity before then, or ask for an offline payload |
| key rejected / revoked | the platform returned 401 / 403 | the no-key limits are already in force; install a valid key |

**Egress.** The only host the daemon itself contacts is `CHANNELGATE_PLATFORM_URL`
(`https://channelgate.dev` by default) over HTTPS, with a 10-second timeout. A
deployment that must originate no outbound traffic at all runs on `CHANNELGATE_LICENSE_PAYLOAD`
(an offline signed license) and makes no request.

**Backups.** The cached verification and the installation id live in `_meta` in `gateway.db`, and
this month's counters in `license_usage` — both are covered by the normal encrypted config backup.
Restoring an older database restores an older cached verification; the next check refreshes it.
Deleting the `_meta` installation-id row simply mints a new random one.

**Troubleshooting a refused conversation.** A refusal is always a visible reply in the thread, and
it is also logged: `license_run_refused` in the event log carries the conversation, the reason
(`conversation_limit` or `monthly_cap`), the UTC month, and the run count. Cross-check it against
Settings → License → *Usage this month*.

### Verifying and recovering a container toolchain update

The image carries a digest of its container build sources (`containers/`), a digest of the
helper files it stages from `src/`, and its pinned CLI versions. Update
compares this with the desired checkout even when no Git revision changed. A failed image build
is retried by the next Update; a zero exit with stale labels is reported as a failure. Custom image
references are operator-managed and are never silently replaced with the default image.

Container runtime status displays built/desired Claude and Codex versions, whether a rebuild is
needed, and how many existing containers await adoption. Active turns keep their image until idle.
Update results retain image-build warnings even when the daemon update succeeds.

Update runs directly on the gateway host through `bash scripts/update.sh`. The managed button
starts it in an independent systemd user service so it survives the daemon restart. Provider
logins, token relays, quotas and engine responses are not installation prerequisites. Git safety,
recovery snapshots, exact dependency installation, security audit, regression checks (static checks
and a boot smoke for a candidate whose CI passed, see the quick checks above), provisioning,
image drift/build checks, graceful restart and authenticated daemon readiness still apply.
The same complete repair runs when the checkout is already current. Node, Claude and Codex
executables are checked using `--version` in a temporary network-off, read-only container without
host mounts or credentials. Image build failures remain explicit warnings and are retried next time.
The restart signal drains active work: SIGUSR2 exits with the restart code for the shipped
Restart=on-failure unit; SIGTERM supports Restart=always and on-success.
Readiness allows ten minutes for large skill catalogs to reconcile. The isolated engine response
probe remains available as a separate diagnostic.


### Automatically approve company members

In Admin UI → Users → Auto-approval, enter exact company email domains and enable the policy.
It is off by default. Slack needs `users:read` and `users:read.email`; add the latter OAuth bot
scope and reinstall the app if email lookups return no email. Google Chat and Teams require a
provider-supplied sender email; if unavailable, approve the person manually. Matching does not
include subdomains: list each separately. No wildcard or URL is accepted.

Only Approved access is granted. Channel restrictions, registration limits and licensing remain
in force. Unchecking Approved in the user editor prevents later automatic reapproval; checking it
restores approval manually. Older unapproved records have no explicit opt-out until saved in the
editor. Disabling the policy or removing a domain does not revoke existing access.

Preview existing Slack users before applying a batch (up to 500 known users). Apply fetches fresh
profiles and rechecks the current policy and manual opt-outs. Lookup failures grant no access and
are counted in the result. Non-Slack users are checked on their next authenticated message.

## Rootless Podman system-service upgrades

The system-service installer writes only its managed
`~/.config/containers/containers.conf.d/99-channelgate-system-service.conf` for the dedicated
service account. It sets `cgroup_manager="cgroupfs"`: container processes stay beneath the
system unit's `Delegate=yes` hierarchy, so `podman exec` does not cross into a different
systemd ownership subtree. Some rootless cgroupfs versions do not create a per-container
subgroup at all; successful execution does not imply resource-limit enforcement.
A systemd-manager container created beneath `user@UID.service` can start
successfully yet reject every exec from a daemon in `/system.slice/channelgate.service`.
The installer checks the effective manager and refuses a conflicting later configuration;
it preserves the operator's main `containers.conf` and other snippets.

The unit bind-mounts service-owned mode-0700 `service-tmp` and `service-var-tmp` directories
under the service HOME onto `/tmp` and `/var/tmp`. This keeps temporary files private while
preserving their backing paths when Podman's rootless pause namespace outlives a daemon
restart. `PrivateTmp` is disabled because its backing directories are deleted on stop.
Existing temporary contents are retained; there is no automatic deletion or pruning.

Changing those settings does not repair an existing stale pause namespace or migrate
containers already created with another cgroup manager. For an **existing installation**, an
operator first arranges an idle maintenance window (no turns, background jobs, SSH/editor
sessions or other users of that account's Podman store), then:

1. Stop the gateway service. Confirm the service username, HOME and UID from the unit rather
   than assuming the fresh-install defaults.
2. As that service account, from a traversable working directory and with its own `HOME` and
   `XDG_RUNTIME_DIR=/run/user/<uid>`, inspect its named containers. Remove only stopped gateway
   containers that must be recreated after the manager change, by exact name with `podman rm`
   (without volume-removal options). Retain every channel HOME/tmp/var-tmp named volume.
3. Run `podman system migrate` as that account while its containers are stopped. This resets
   the account's shared pause namespace and affects its entire container store. If it reports
   a stale conmon exit, inspect the named container's state; do not proceed as if migration
   succeeded. Reconcile only the identified stopped containers, then rerun migration until it
   exits successfully. Do not put this operation in an unconditional `ExecStartPre`.
4. Run `sudo bash scripts/install-systemd.sh --no-start` from the intended installed revision
   to install the managed configuration and persistent temp mounts without starting the daemon.
   Remove any operator-added unconditional `podman system migrate` startup drop-in only after
   the idle migration succeeded; keep unrelated overrides. Start the service and verify
   `podman exec` through an actual gateway turn, then restart
   while idle and repeat. Require normal file access inside `/home/agent`, accurate resource-limit
   status (including the unenforced warning where applicable), and no `cgroup.procs` permission
   or deleted-namespace/pasta error. Source/image changes
   and per-channel state follow the normal deployment rules.

The resource-limit probe uses `--network none --pull never`: it needs neither pasta nor
registry access and never downloads a missing image. Missing image, mount namespace, timeout
and other launch failures are reported as **unverified limits**, separately from a positively
identified cgroup delegation failure. Probe diagnostics omit raw runtime output.

A zero exit from `podman run --memory ...` or matching `podman inspect` settings is not proof
of enforcement. In particular, rootless `cgroupfs` without an explicitly prepared cgroup parent
can accept CPU/memory/pids flags yet leave processes in the service's unrestricted cgroup. The
probe now requires actual kernel values for all three limits, inside the test container. An
unenforced or unreadable configuration disables advertised per-container limits and produces
an explicit warning; the gateway follows its existing run-without-limits fallback policy. This
installer fixes container execution but does not add a delegated-parent cgroup supervisor.
Operators requiring enforced per-container limits must use a correctly delegated configuration
and verify the probe succeeds; configured values alone are insufficient.
