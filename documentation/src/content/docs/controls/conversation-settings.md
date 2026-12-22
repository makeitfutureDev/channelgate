---
title: Conversation and operator controls
description: Exact gateway control arguments for conversation settings (modes, work folders, additional folders, Drive sync, VPN, agent profile), updates, restart, and the operating guide.
---

These controls are capability-bound to the current conversation, except the explicitly gateway-wide update, restart, and operating-guide controls. Tool availability still depends on the run's verified toolset and platform.

Persistent control changes require the current authorized human decision through the gateway approval path. Auto approval of engine tools does not approve these control-plane changes. Gateway update and restart are the exception: an admin's call runs in every mode without an approval card, and anyone else is refused. Read-only tools do not require that extra sign-off.

## list_settings

**Arguments:** none. **Authority:** anyone allowed to talk in the conversation, from a turn a person started.

Lists this thread's own settings (harness, license, model, effort), then **Settings of this conversation**: `posture.mode`, `posture.auto`, `posture.network`, `posture.skillSwap`, `policy.approvedHarnesses`, the work folder (`workspace.workDir`, with the shared-setup link when there is one), the additional folders (`workspace.extraFolders`), the Google Drive folder (`workspace.driveFolder`, with sync readiness and, when the daemon is reachable, the last sync pass), where a VPN service is prepared the VPN (`vpn.enabled`, with safe status JSON and missing secret names, never a profile or a credential) and the agent directory profile (`directory.description`, `directory.examples`, `directory.hidden`), each with its current value, the values this requester may choose, values that need an approval card (marked `[approval card]`), and why a setting cannot be changed by this requester. An organization admin also sees every harness and license entry that can be approved. Lean is not listed: the agent never changes it. Last come the requester's own settings (`personal.*`). Changes nothing.

In an SSH session `list_settings` only reads: the conversation's approved harnesses (with the approvable entries for an organization admin), its work folder, its additional folders, its Drive folder with the last sync pass and, with current access, its VPN status. It says that changes come from a chat turn or the conversation's Settings; nothing is changed over SSH.

## change_setting

**Required:** `key`, `value`. **Authority:** per key, as below; only from a turn a person started (a schedule, background agent or loop tick is refused before any card).

Changes one setting. The key decides what it changes; no argument names a thread, a conversation or a person:

- **This thread:** `runtime.harness` (`claude`, `codex`, and `agy` once an Antigravity (Beta) license is added and switched on), `runtime.license`, `runtime.model` and `runtime.effort`, anyone allowed to talk here. The value `default` removes the thread's own choice. A harness set here is a pin: the thread is no longer answered by the other harness when this one fails. It never changes another thread or the conversation's defaults.
- **The requester's own settings:** `personal.*`, always the verified requester's own record, never another person's. An API run or another conversation's agent is no verified person and is refused. They include:
  - `personal.replyMentions` (`on`, `off`): automatic mentions of the requester in completed replies in shared conversations. New users start off; existing users keep on until they opt out. Direct messages never add one; explicit mentions in an answer still work.
  - `personal.voiceAutoStart` (`on`, `off`, off by default): a voice clip the requester sends as a reply in a thread where this agent answered last starts it without a mention. Never for top-level messages, direct messages, a clip that mentions someone or a thread where another agent spoke after this one. On Microsoft Teams and Google Chat it needs an administrator to turn on delivery of unmentioned messages.
  - `personal.composioToken`: the requester's personal Composio consumer key (at least six characters, no spaces), their `composio-user` identity. Accepted only in the requester's own direct message; in a shared conversation it is refused and nothing is saved. Every answer to a pasted key tells the person to delete that message, which chat history keeps readable; the key is never said back. An empty value removes it anywhere, together with its label, and stops it at once in runs in progress. Prefer the private settings forms (Slack App Home, Settings → You, the Activity page) so a key never becomes a message.
- **This conversation:** the keys in the table below.

A conversation change is effective on the next message (the network switch on the next request). Every conversation change is audited as the requester (`channel_meta_changed`, source `mcp`). A request for the value the conversation already has changes nothing, posts no card and says so.

| Key | Values | Who may ask |
| --- | --- | --- |
| `posture.mode` | `read`, `worker`, `admin` | Organization admin. Entering or leaving Admin mode posts a durable organization-admin approval card and is applied on the click. |
| `posture.auto` | `on`, `off` | Organization admin. Auto enables workspace writes and auto-approves eligible engine tool prompts; control-plane decisions still need their human authority. |
| `posture.network` | `on`, `off` | Organization admin. Proxy-mode containers enforce off by permitting only engine endpoints and selected connectors; on allows public internet destinations with no per-domain allowlist. Private and loopback destinations need an exact admin-approved route; metadata destinations stay blocked. Legacy open-bridge or raw-network configurations make the switch advisory and must be reported as such. |
| `posture.skillSwap` | `on`, `off` | A channel manager or organization admin. Lets a skill's `model:` field move the turn to its preferred model; a person's `/model` pin takes precedence. |
| `policy.approvedHarnesses` | `all`, or entries from `list_settings` separated by commas | Organization admin, Enterprise only. Which harnesses and licenses `/model` may select here; the list must include the conversation's current license. It takes effect at the next engine launch and applies to license pool moves and fallback. |
| `workspace.workDir` | an absolute path, or `none` | Organization admin. An existing directory inside the operator's allowed filesystem roots, outside the gateway's own runtime, login and storage trees and other conversations' custom folders (another conversation's default folder is linked as shared setup). Stored as its real path; files are neither copied nor deleted. `none` restores the default `~/ChannelGate/<platform>/<conversation>/` folder. Effective on the next message. Dangerous tools still also require Admin mode and an admin author. |
| `workspace.extraFolders` | `add <path> rw`, `add <path> ro`, `remove <path>`, `none`, or the whole list one `rw <path>` / `ro <path>` per line | Organization admin. Additional host folders mounted at their identical paths beside the work folder. Each must be an existing directory inside an allowed root, outside the gateway's own trees, and must not overlap the work folder or another entry; a symlink is stored as its real target. Another conversation's folder is an explicit sharing decision: its files, instructions and memory become visible here. Adding a folder or turning one read-write posts a durable organization-admin approval card with the folder and its mode, applied on the click and refused there when the requester lost the authority; removing one is immediate. The next message recreates the container. |
| `workspace.driveFolder` | a Drive `/folders/<id>` link, an `?id=<id>` link or a bare folder id, or `off` | Organization admin. Linking needs an Enterprise license, Drive sync switched on with a service-account key, and the folder shared (Editor) with that service account; the answer names the service account and reports a read-only connection test, whose failure does not make the link a verified connection. The whole conversation folder two-way syncs on the next sweep; instructions, memory, secrets and `.driveignore` patterns stay local. `off` unlinks without deleting files on either side. |
| `vpn.enabled` | `on`, `off` | A channel manager or organization admin, with current conversation access. Enables or disables the operator-provisioned VPN service and its automatic startup; it cannot provision a profile, change routes or grant container rights. The service rechecks authorization before acting. A starting result is not proof of connection: the answer carries the status, and `list_settings` reads it again. |
| `directory.description` | text up to 600 characters, or `none` | A channel manager or organization admin with current conversation access; never the run API or another conversation's agent. What this agent is for, found by other agents through [search_agents](/docs/controls/knowledge-and-instructions/#search_agents). |
| `directory.examples` | up to six example tasks of at most 160 characters, one per line or separated by `;`, or `none` | As `directory.description`. |
| `directory.hidden` | `on`, `off` | As `directory.description`. Hides or shows this agent in discovery without removing the conversation. Publishing a profile never widens private channel visibility; the audit (`agent_directory_profile_changed`) records actor, channel and changed keys without the content. |

Mode, Auto and mounts are separate from each other: no value adds a host mount, and the network switch is its own key. `posture.lean` is refused through the agent; Lean is changed in the conversation's settings or with `/lean channel`.

Example arguments:

```json
{"key":"posture.network","value":"off"}
```

```json
{"key":"policy.approvedHarnesses","value":"harness:claude, codex"}
```

```json
{"key":"workspace.extraFolders","value":"add /srv/shared ro"}
```

**Renamed in 0.7.3:** the older tools that read or changed a conversation's mode, shell, network, Auto, skill model swap, approved harnesses, work folder, additional folders, Drive folder, VPN and agent profile, and a person's reply mentions, voice auto-start and Composio key, became keys of `change_setting` (and `list_settings` for reading). These conversation settings now change only from a turn a person started: a schedule, background work or a loop is refused. Older tool names no longer work: a call by one changes nothing and is answered with the key and value to use now, and an approval card saved under one before the upgrade is carried over to the new call by the update, except a card to leave Admin mode or to turn the shell on, which is closed (ask again).

## list_folders

**Optional:** `path` (absolute string). **Required:** none. **Default:** the allowed filesystem root. **Authority:** admin.

Lists subfolders and parent navigation inside that root, to pick a folder for `workspace.workDir` or `workspace.extraFolders`. It is a daemon-side authorized browse, not evidence that an ordinary conversation container has all those host paths mounted. Refused paths are not retried outside the root.

Example arguments:

```json
{"path":"/home/gateway/Code"}
```

## sync_channel_drive

**Arguments:** none. **Authority:** authorized participant in this conversation.

Requests two-way sync of the already linked folder (`workspace.driveFolder`). Needs global sync enabled, service-account configuration, and the daemon service. It waits about **40 seconds** for completion; a longer pass continues in the daemon: check the outcome later with `list_settings`. It also works from a schedule. A busy result does not start a duplicate pass. It cannot target another conversation.

Example arguments:

```json
{}
```

## gateway_settings

Read and change the gateway's own settings, the ones that hold for every conversation: one tool with an `action` (`list`, `change`). Both actions are an organization admin's; anyone else is refused, and the tool is not offered to them.

### `list`

**Optional:** `section` (string), `query` (string: words from a setting's key). **Authority:** organization admin. **Extra control approval:** none.

Returns each setting's key, its current value, what a value looks like and when a change takes effect (at once, from the next message, when the chat connection reconnects, when a container is next recreated, or after a restart). A secret is shown only as set or not set. Settings an agent cannot change are marked.

```json
{"action":"list","query":"concurrent"}
```

### `change`

**Required:** `settings` (object: setting key → new value; up to 40 keys). **Authority:** organization admin, in a turn started by a message a person wrote in the conversation (a schedule, a background agent, a relayed or spoken request and the run API are refused). **Extra control approval:** one durable card that an organization admin approves.

Changes several settings in one call. The whole batch is checked first: an unknown key, a value the setting's rule does not accept, or a setting this control does not change refuses the call by name, and no card is posted. A change that would move another setting with it is refused until the call names that setting too. Otherwise one approval card lists every setting named, with its old value and its whole new value; a batch too long to show whole on one card is refused, so ask for fewer settings per call. Nothing changes until an organization admin approves it; then all of the batch is applied together, with the same validation, audit events and after-save steps as the admin dashboard's Save. The result names any setting that needs a gateway restart.

This control changes only the settings that tune how the gateway behaves: run limits, reminders and digests, schedule limits, voice call options, each harness's default model and effort, the memory review, container resource limits, reactions, cost display and rates. Everything else is changed in the admin dashboard or with `npm run settings` on the gateway machine: every secret, the chat connections, the dashboard's public address, what a conversation's container can reach, the instruction text every conversation is given, engine licenses and which is the default, default channel access, templates and organization-wide grants, the features that send content outside the organization, how connected accounts and approvals work, people and their roles. `list` marks each such setting.

```json
{"action":"change","settings":{"maxConcurrentRuns":6,"showMessageCost":false,"approvalLinks":"always"}}
```

## update_gateway

**Arguments:** none. **Authority:** entitled Enterprise gateway admin.

Starts the managed transactional update. An admin's call starts it in every mode with no approval card; anyone else is refused. One transaction can run at once. Returns transaction status rather than a completed upgrade. The detached runner reports the final result, verifies readiness, and can roll back a failed candidate. Other editions retain the host `npm run update` workflow.

Example arguments:

```json
{}
```

## restart_gateway

**Arguments:** none. **Authority:** admin.

Queues a safe daemon restart, allowing the current turn to finish and checking ongoing engine, background, API, and update work. Default polling is **30 seconds**, for up to **five minutes**. If work remains, it cancels and reports. An admin's call queues it in every mode with no approval card; anyone else is refused. End the requesting agent turn after the queued response so it can drain. This tool has no force argument.

Example arguments:

```json
{}
```

## gateway_guide

Read and customize the gateway operating guide (the `gateway-usage` skill: the chat operating manual every conversation receives, resolved for its chat system): one tool with an `action` (`get`, `compare`, `update`, `reset`, `keep`). Everyone may use `get` and `compare`; `update`, `reset` and `keep` are offered to administrators only. Each administrator-saved page records the shipped page it was based on, and `get` flags a saved page that is older than today's shipped page. Older tool names no longer work: a call by one runs nothing and is answered with the tool, action and fields to use now.

### `get`

**Optional:** `file` (path inside the guide). **Required:** none besides the action. **Default:** list guide files. **Authority:** authorized participant.

With no file, lists built-in and overridden operating-guide files. With a file such as `references/reminders.md`, returns its current content and origin. This is the gateway-wide operating guide, distinct from a conversation's standing instructions. An overridden page is flagged when it is older than the shipped page (with its save date, when the shipped page changed and, when known, the older shipped version it is identical to), and the list starts with the number of such pages.

Example arguments:

```json
{"action":"get","file":"SKILL.md"}
```

### `compare`

**Required:** `file` (guide-relative path of an overridden page). **Optional:** `against` (`shipped` or `base`). **Default:** `shipped`. **Authority:** authorized participant; read-only.

Answers a unified line diff with three lines of context, clipped when long. `shipped` turns the administrator-saved page into today's shipped page; `base` shows what the shipped page changed since the version the saved page was based on, and is refused in words when that version is not known. A page that is not overridden, or an added page with no shipped counterpart, is answered in words.

Example arguments:

```json
{"action":"compare","file":"references/reminders.md","against":"base"}
```

### `update`

**Required:** `content` (full Markdown string). **Optional:** `file` (guide-relative path). **Default file:** `SKILL.md`. **Authority:** admin, with control approval.

Replaces one override file; new reference names are allowed within the guide's supported path rules. The overlay takes effect for conversations on their next message. Use general operating guidance; organization facts belong in appropriate instructions/memory. Omitted source files still inherit shipped defaults.

Example arguments:

```json
{"action":"update","file":"references/reporting.md","content":"# Reporting\n\nLink each actionable item to its source."}
```

### `reset`

**Optional:** `file` (guide-relative path). **Required:** none besides the action. **Default:** reset all customizations. **Authority:** admin; applies without an approval card.

Drops the named override or the entire overlay, restoring shipped defaults on next message. It does not erase channel memory or custom standing instructions.

Example arguments:

```json
{"action":"reset","file":"references/reporting.md"}
```

### `keep`

**Required:** `file` (guide-relative path of an overridden page). **Authority:** admin; applies without an approval card.

Marks the administrator-saved page as reviewed against today's shipped page: the page stays as saved in every conversation and is flagged again only when the shipped page changes. Changes no page. Refused for a page that is not overridden or has no shipped counterpart.

Example arguments:

```json
{"action":"keep","file":"references/reminders.md"}
```

## Related guides

- [Channel settings](/docs/configuration/channel-settings)
- [Runtime lifecycle](/docs/features/runtime-lifecycle)
- [Drive sync](/docs/features/drive-sync)
- [Updates and rollback](/docs/features/updates)
- [Restart and recovery](/docs/features/restart-and-recovery)
