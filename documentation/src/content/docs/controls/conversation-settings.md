---
title: Conversation and operator controls
description: Exact gateway control arguments for modes, work folders, Drive sync, VPN, updates, restart, and the operating guide.
---

These controls are capability-bound to the current conversation, except the explicitly gateway-wide update, restart, and operating-guide controls. Tool availability still depends on the run's verified toolset and platform.

Persistent control changes require the current authorized human decision through the gateway approval path. Auto approval of engine tools does not approve these control-plane changes. The managed updater has an explicit Auto/Admin exception; restart has an Admin exception, described below. Read-only tools do not require that extra sign-off.

## set_channel_agent_profile

Describe or hide the current channel's specialist agent without changing its skills or access.

| Argument | Required | Meaning and default |
| --- | --- | --- |
| `description` | No | Purpose, up to 600 characters. Empty clears the curated purpose. |
| `examples` | No | Up to six example tasks, each up to 160 characters. Empty array clears them. |
| `hidden` | No | Hide/unhide this agent in discovery. |

**Authority:** Authenticated current-channel manager or admin with current gateway access.
Channel-scoped and reversible; no second approval card. API/untrusted principals are refused.
At least one field is required semantically; omitted fields remain unchanged.

**Result:** Saved profile, immediately available to subsequent directory lookups. Without a
curated purpose, platform purpose/topic supplies it. Announce the saved change in the reply.
The audit records actor, channel and changed keys without descriptive content.

**Restrictions:** Always this conversation; model arguments cannot target another channel.
Publishing a purpose never widens private channel visibility. See
[search_agents](/docs/controls/knowledge-and-instructions/#search_agents).

## list_settings

**Arguments:** none. **Authority:** anyone allowed to talk in the conversation, from a turn a person started.

Lists this thread's own settings (harness, license, model, effort), then **Settings of this conversation**: `posture.mode`, `posture.auto`, `posture.network`, `posture.skillSwap` and `policy.approvedHarnesses`, each with its current value, the values this requester may choose, values that need an approval card (marked `[approval card]`), and why a setting cannot be changed by this requester. An organization admin also sees every harness and license entry that can be approved. Lean is not listed: the agent never changes it. Last come the requester's own settings (`personal.*`). Changes nothing.

In an SSH session `list_settings` only reads the conversation's approved harnesses (with the approvable entries for an organization admin); nothing is changed over SSH.

## change_setting

**Required:** `key`, `value`. **Authority:** per key, as below; only from a turn a person started (a schedule, background agent or loop tick is refused before any card).

Changes one setting. The key decides what it changes; no argument names a thread, a conversation or a person:

- **This thread:** `runtime.harness` (`claude`, `codex`), `runtime.license`, `runtime.model` and `runtime.effort`, anyone allowed to talk here. The value `default` removes the thread's own choice. A harness set here is a pin: the thread is no longer answered by the other harness when this one fails. It never changes another thread or the conversation's defaults.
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

Mode, Auto and mounts are separate from each other: no value adds a host mount, and the network switch is its own key. `posture.lean` is refused through the agent; Lean is changed in the conversation's settings or with `/lean channel`.

Example arguments:

```json
{"key":"posture.network","value":"off"}
```

```json
{"key":"policy.approvedHarnesses","value":"harness:claude, codex"}
```

**Renamed in 0.7.3:** `set_channel_admin_mode`, `set_channel_bash`, `set_channel_network`, `set_channel_auto_mode`, `set_channel_skill_swap`, `set_channel_approved_harnesses`, `set_my_reply_mentions`, `set_my_voice_auto_start`, `set_my_composio_token` and `clear_my_composio_token` became keys of `change_setting`, and `get_channel_approved_harnesses` became `list_settings`. The older names no longer work: a call by one changes nothing and is answered with the key and value to use now, and an approval card saved under one before the upgrade is refused when clicked (ask again).

## get_channel_vpn_status

**Arguments:** none. **Authority:** current conversation access and valid capability.

Returns safe JSON describing the already configured isolated VPN service, readiness states, and missing secret names. It never returns profile or credential contents. Off, connecting, connected, and failed are distinct outcomes.

Example arguments:

```json
{}
```

## set_channel_vpn

**Required:** `enabled` (boolean). **Optional:** none. **Authority:** current conversation manager or admin, valid capability/access, with control approval.

Enables/disables the operator-provisioned VPN service and automatic startup. It cannot provision a profile, change routes, or grant container rights. A starting result is not proof of connection; read status again. The service rechecks authorization before applying the action.

Example arguments:

```json
{"enabled":true}
```

## get_channel_workdir

**Arguments:** none. **Authority:** authorized participant.

Reports the current custom workspace or the default `~/ChannelGate/<platform>/<conversation>/` location. It does not browse its contents or mutate the folder.

Example arguments:

```json
{}
```

## set_channel_workdir

**Required:** `path` (absolute string). **Optional:** none. **Authority:** admin, with control approval.

Sets an existing directory as this conversation's workspace for the next message. The real path must lie inside the operator's allowed filesystem root; nonexistent directories, files, and paths outside that root are refused. It changes the configured folder rather than copying an old workspace into it. Container adoption can wait for active conflicting leases.

Example arguments:

```json
{"path":"/home/gateway/Code/project"}
```

## clear_channel_workdir

**Arguments:** none. **Authority:** admin, with control approval.

Clears the custom path and restores the default workspace on the next message. Existing files are not deleted or migrated by this control.

Example arguments:

```json
{}
```

## list_folders

**Optional:** `path` (absolute string). **Required:** none. **Default:** the allowed filesystem root. **Authority:** admin.

Lists subfolders and parent navigation inside that root. It is a daemon-side authorized browse, not evidence that an ordinary conversation container has all those host paths mounted. Refused paths are not retried outside the root.

Example arguments:

```json
{"path":"/home/gateway/Code"}
```

## get_channel_drive_folder

**Arguments:** none. **Authority:** authorized participant.

Reports this conversation's linked Drive folder, global enable/key readiness, and last safe sync status when the daemon is reachable. A link alone does not enable sync. Instructions, memory, secrets, and excluded files stay local.

Example arguments:

```json
{}
```

## sync_channel_drive

**Arguments:** none. **Authority:** authorized participant in this conversation.

Requests two-way sync of the already linked folder. Needs global sync enabled, service-account configuration, and the daemon service. It waits about **40 seconds** for completion; a longer pass continues in the daemon and can be checked through folder status. A busy result does not start a duplicate pass. It cannot target another conversation.

Example arguments:

```json
{}
```

## set_channel_drive_folder

**Required:** `link` (string). **Optional:** none. **Authority:** admin, with control approval.

Accepts a Drive `/folders/<id>` URL, an `?id=<id>` link, or a bare folder ID. Stores the link and runs a read-only connection test. A failed test is reported and does not turn the saved link into a verified connection. Also needs global sync enabled, the service-account key, and Editor access to that folder. First sync/resync and exclusions follow the Drive guide.

Example arguments:

```json
{"link":"https://drive.google.com/drive/folders/example-folder-id"}
```

## clear_channel_drive_folder

**Arguments:** none. **Authority:** admin, with control approval.

Unlinks the folder and disables scheduled sync for this conversation. Already synced files remain on both sides; this is not a delete operation.

Example arguments:

```json
{}
```

## update_gateway

**Arguments:** none. **Authority:** entitled Enterprise gateway admin.

Starts the managed transactional update. An admin author in Auto or Admin mode skips the extra control click; other modes require a decision. One transaction can run at once. Returns transaction status rather than a completed upgrade. The detached runner reports the final result, verifies readiness, and can roll back a failed candidate. Other editions retain the host `npm run update` workflow.

Example arguments:

```json
{}
```

## restart_gateway

**Arguments:** none. **Authority:** admin.

Queues a safe daemon restart, allowing the current turn to finish and checking ongoing engine, background, API, and update work. Default polling is **30 seconds**, for up to **five minutes**. If work remains, it cancels and reports. Admin mode skips the extra control click; Auto alone does not. End the requesting agent turn after the queued response so it can drain. This tool has no force argument.

Example arguments:

```json
{}
```

## get_gateway_guide

**Optional:** `file` (path inside the guide). **Required:** none. **Default:** list guide files. **Authority:** authorized participant.

With no file, lists built-in and overridden operating-guide files. With a file such as `references/reminders.md`, returns its current content and origin. This is the gateway-wide operating guide, distinct from a conversation's standing instructions.

Example arguments:

```json
{"file":"SKILL.md"}
```

## update_gateway_guide

**Required:** `content` (full Markdown string). **Optional:** `file` (guide-relative path). **Default file:** `SKILL.md`. **Authority:** admin, with control approval.

Replaces one override file; new reference names are allowed within the guide's supported path rules. The overlay takes effect for conversations on their next message. Use general operating guidance; organization facts belong in appropriate instructions/memory. Omitted source files still inherit shipped defaults.

Example arguments:

```json
{"file":"references/reporting.md","content":"# Reporting\n\nLink each actionable item to its source."}
```

## reset_gateway_guide

**Optional:** `file` (guide-relative path). **Required:** none. **Default:** reset all customizations. **Authority:** admin, with control approval.

Drops the named override or the entire overlay, restoring shipped defaults on next message. It does not erase channel memory or custom standing instructions.

Example arguments:

```json
{"file":"references/reporting.md"}
```

## Related guides

- [Channel settings](/docs/configuration/channel-settings)
- [Runtime lifecycle](/docs/features/runtime-lifecycle)
- [Drive sync](/docs/features/drive-sync)
- [Updates and rollback](/docs/features/updates)
- [Restart and recovery](/docs/features/restart-and-recovery)

## list_channel_folders

**Arguments:** none.

**Scope and result:** Lists this conversation's additional host-folder mounts and their
read-only/read-write modes. This grants no access to folders outside the existing mount policy.

## add_channel_folder

**Required:** `path` (an existing absolute host directory). **Optional:** `mode` (`rw` or `ro`,
default `rw`).

**Scope and result:** An administrator requests an additional folder mount at its identical host
path in this conversation's container. Adding a mount requires a human approval card. The folder
must resolve inside an allowed root, outside the gateway's own runtime, login and storage trees,
and must not overlap the work folder or another mount. Another conversation's directory is an
explicit sharing decision: its files, instructions and memory become visible here. The change
applies on the next turn when the container is recreated; it does not change other conversations.

## remove_channel_folder

**Required:** `path` (the exact path reported by `list_channel_folders`).

**Scope and result:** An administrator removes that additional mount from the current
conversation. Removal narrows access and needs no additional approval card. It takes effect on
the next turn; the host folder's files and other conversations' mounts are preserved.
