---
title: Chat commands
description: Find the controls for workspace settings, thread sessions, models, queues, and status.
---

Chat controls let you manage an agent conversation without describing every change in a prompt. In Slack, commands can be native slash commands or text typed inside an existing thread; Microsoft Teams and Google Chat answer the same typed commands. Start with `/help` for the commands supported by your installed version and chat system.

## Common controls

| Control | Use |
| --- | --- |
| `/menu` | Show the reply menu for this thread: Files, Variables, Settings and, on Teams and Google Chat, Dashboard and, while voice calls are on, Call. |
| `/model` | Choose the supported harness, license, model, and effort using the scope picker, or type `/model [channel] [harness] [model\|default]`. |
| `/license`, `/effort` | Show or change the license or reasoning effort of this thread, or with `channel` of the conversation. |
| `/harnesses` | Show which harnesses and licenses the conversation may run on; an administrator changes the list. |
| `/tasks`, `/status` | Show what is running and queued in this thread, or the conversation's active work and schedules. |
| `/loop [status\|stop]` | Show this thread's repeating loop, or end only the loop. |
| `/home`, `/dashboard`, `/call` | Privately get your overview, an Activity dashboard sign-in link, or a voice-call link (while voice calls are on). |
| `/my` | Show or change your own settings: reminders, summaries, reply mentions and voice preferences. |
| `/context` | Inspect the latest context usage recorded for the thread. |
| `/clear` | Clear the thread's session and start fresh on its next turn. |
| `/resume` | Show a terminal resume command, or adopt an eligible local session with an argument. |
| `/clean [off]` | Organization admins: run this thread bare (no connections, skills or gateway context): `/clean <request>` starts a fresh bare session; `/clean off` returns to the conversation's normal tools. The thread stays bare for everyone's later messages. |
| `/fork <task>` | Create a new thread from an eligible completed Claude or Codex container session (Slack threads, Teams channel reply chains, Google Chat threaded spaces). |
| `/compact` | Compact a supported Claude session; Codex does not support this control. |
| `/pending` | List your conversations that are waiting for a response. |
| `/automation [id]` | Privately get a link to an automation's settings: in the thread of its post, or with the id the post lists. |
| `/next <task>` | Queue a task behind the current work. |
| `stop` | Stop active work in the thread, subject to control authorization. |

A message such as “What is the status?” asks the agent about its work instead of running `/status`. On Slack the registered slash command is `/status-cg` (`/status` is Slack's own; some apps list it as `/status`); Microsoft Teams and Google Chat answer a typed `/status`.

## Settings commands

Each conversation setting the Settings screen shows can also be read or changed by typing its command: `/mode`, `/auto`, `/clean-mode channel`, `/network`, `/vpn [on|off]`, `/workdir`, `/folders`, `/drive`, `/agent-description`, `/agent-examples` and `/agent-hidden`. Bare, a command shows the current value and who may change it; with a value it changes the setting through the same authority checks and audit as the Settings screen, on Slack, Microsoft Teams and Google Chat alike. The agent changes the same settings with [`change_setting`](/docs/controls/conversation-settings).

## Use the correct scope

Type a thread-specific command as a reply in that thread. Mention gating still applies where the chat surface requires it. By default, model changes in a channel require administrator authority. The gateway administrator can allow all authorized channel users through the model-change policy; the picker explains the available scope.

Clearing a session does not delete shared files, memory, or standing instructions. Forking duplicates eligible session history into a new thread; the conversation's working folder remains shared.

## Administrator controls

`/sudo` explicitly selects direct-host execution for an administrator-only thread. To update the gateway, an administrator asks the agent (it has the `update_gateway` tool) or uses the admin console; there is no typed `/update`. Their availability does not grant an ordinary user administrator authority.

The old `/engine` control has been replaced by `/model`. `/license` shows and changes the [engine licenses](/docs/features/engine-licenses) of the current session: `/license any`, `/license` followed by one or more license names separated by commas, or `/license default` to follow the conversation again. `/sudo` is Slack-only; `/delete` (organization admins) removes a whole Slack thread, but on Microsoft Teams and Google Chat only the agent's own messages of the session, and then resets the session; other differences between chat systems are listed in the [platform reference](/docs/platforms).

## Related guides

- [Models and effort](/docs/features/models-and-effort)
- [Resume and recovery](/docs/features/session-recovery)
- [Steer, queue, and stop](/docs/features/collaboration-and-steering)
