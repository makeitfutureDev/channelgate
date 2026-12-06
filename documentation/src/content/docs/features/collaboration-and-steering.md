---
title: Collaboration and steering
description: Stop, redirect, or queue work while the agent is running.
---

Progress updates show tool activity, elapsed time, and queue status while a turn runs. When another request arrives in a busy thread, ChannelGate queues it automatically instead of silently mixing instructions, on Slack, Microsoft Teams and Google Chat alike.

## Choose how a follow-up should run

The queued message gets a card with **Added to queue**, **Steer Conversation**, and **Cancel Request**. No click is needed: the message runs on its own when the work ahead of it finishes.

- **Added to queue** closes the card and changes nothing.
- **Steer Conversation** moves the message to the front and interrupts the active task so it runs next. Warm Claude sessions support live steering; other runtime states are interrupted and the message starts a new turn.
- **Cancel Request** discards the queued message. It does not cancel the work already underway.

If another person owns the active run, or the active run changed since the card was posted, steering keeps your message queued rather than interrupting that work. Only the sender of the follow-up, or an organization admin with access to the conversation, can answer its card. The card stays usable while the message waits. Administrators can also resolve pending decisions through the admin interface.

## Queue a specific next task

Use the typed `/next` shortcut with an instruction:

```text
@ChannelGate /next After the implementation finishes, summarize the changed files.
```

A bare `/next` displays usage guidance. Attachments belonging to the queued request travel with that request, so the next task can use its own input files.

## Stop the correct scope

An in-thread stop control targets that thread. The Slack `/stop` slash command stops all active runs in the channel or DM because Slack does not include thread information in that command. Supported stop reactions and stop messages use the same interruption path. These controls recheck access because stopping a run can affect another person's work.

Stopping cannot undo files already written or external actions already completed. Review the workspace and connected system before retrying an interrupted task. The stopped reply provides session controls so you can continue with a clear next request.

Multiple threads can run independently but share conversation files. Coordinate edits or use Git worktrees for simultaneous coding. Related: [threads and sessions](/docs/features/threads-and-sessions), [shared workspaces](/docs/features/shared-workspaces), and [access and users](/docs/configuration/access-and-users).
