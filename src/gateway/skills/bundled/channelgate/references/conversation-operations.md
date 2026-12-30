# Conversation operations

## Conversation settings

A conversation's settings are declared once in the settings layer (`src/gateway/settings/`) and
the doors write them through it: Slack's Settings page, the Teams and Google Chat settings card
and `/settings`, the typed commands (`/model`, `/license`, `/effort`, `/mode`, `/auto`,
`/clean-mode channel`, `/network`, `/workdir`, `/folders`, `/drive`, `/vpn`, `/agent-description`,
`/agent-examples`, `/agent-hidden`), the Activity thread Settings dialog, the admin dashboard's
conversation editor, and the agent's `list_settings` / `change_setting`. The layer decides who may
change what and refuses in the same words on every door and chat system; a screen offers only the
values that person may choose there. What the thread runs on (harness, license, model, effort) is
changed for the thread; the conversation's posture (mode, Auto, Clean, network, skill model swap),
approved harnesses, folders, Drive folder, VPN and agent profile belong to the conversation. A
shared conversation's mode, Auto, Clean and network, the approved harnesses and the folders are an
organization admin's; skill model swap, the VPN and the agent profile a manager's; a person's own
preferences (`personal.*`) their own. The agent's `change_setting` works only in a turn a person
started, never changes Clean, and posts an admin's approval card for entering or leaving Admin mode
or adding or widening an additional folder.

A conversation keeps ONE list of selected catalog connections ("Cloud MCP"), whichever harness
answers it; each door shows and edits that list, with a per-harness availability note, and the
agent uses `channel_connections`. When the answering harness cannot open a selected connection,
the thread is told once which ones and why; they stay selected.

## Work that outlives a turn

Foreground runs, daemon-owned background agents, approved background shell jobs, schedules, and
memory reviews all resolve their own runtime target at spawn and execute inside the same
conversation container. Background work that must outlive the current engine turn belongs to the
gateway daemon, not an engine subagent. It keeps a container lease and posts its result through the
active platform connector.

Schedules and reminders are thread-aware, durable, and re-resolve the channel configuration when
they fire. A missing platform transport throws instead of pretending delivery. An automation's
post carries ⏰ **Automation**; its typed twin `/automation` (in the post's thread, or
`/automation <id>` with the id the post lists) answers privately with a link to that automation's
Settings tab, under the button's rule, on every chat system. Restart requests
wait for active turns/jobs/update transactions to drain and cancel loudly if the gateway cannot
become idle.

## User-visible liveness

Substantial live work has an elapsed/activity heartbeat and, where available, semantic progress.
Global and per-thread queues report position. A quiet engine process is probed and reported as
still connected rather than killed at the ordinary inactivity interval. Any new waiting state must
be visible to the requester.

## Attachments and files

Inbound files are streamed into the conversation's `uploads/` tree with exclusive no-follow writes
and a shared 500 MB cap; declared or running over-size bodies are refused without leaving a partial
destination. Later thread replies can recover a root attachment, and `conversation_download_file`
fetches an earlier file of the current conversation by id/link on every chat system while
enforcing the same conversation and size scope. Paths are handed to the engine inside the mounted
work folder.

The built-in `gateway-usage` skill also carries local video understanding: ffmpeg/ffprobe,
OpenCV, faster-whisper, and the cached model ship in the image. Do not require or grant a separate
video skill.

## Platform capabilities

Slack, Google Chat, and Microsoft Teams normalize into one inbound shape and declare their
rendering, streaming, threading, edit, mention, modal, chart/table/list, and attachment capabilities
in adapters. Unknown capabilities fail closed; unknown legacy platform ids resolve as Slack.
Outbound formatting degrades by declared capability, and unattended writes go through the platform
connector. Read the injected `gateway-usage/references/platform.md` before choosing a native
artifact or promising a chat behavior.

