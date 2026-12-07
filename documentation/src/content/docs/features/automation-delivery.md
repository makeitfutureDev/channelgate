---
title: Automation delivery
description: Choose threaded results, daily threads, direct channel posts, or private matching alerts.
---

Schedule timing and result delivery are separate choices. A normal “every morning, summarize updates” request uses standard delivery unless you explicitly choose another mode.

## Delivery modes

| Mode | Result placement | When to use it |
| --- | --- | --- |
| `standard` | Running announcement with the answer in its thread | Default scheduled task |
| `daily-thread` | One running message per gateway-local day; runs threaded beneath it | Several recurring checks in one daily thread |
| `channel` | Result posted at top level without a result thread | A report intended for the channel feed |
| `dm-on-match` | Only a prefix-matching result DM'd to the creator, then checks stop | [Conditional monitoring](/docs/features/conditional-monitoring) |
| `thread` | Results in one existing thread in this conversation | Keep a monitor's reports together without new top-level anchors |

Daily-thread delivery is only for recurring tasks. It cannot be used for reminders, one-time tasks, or fixed `interval_days` schedules.

Fixed-thread delivery requires a valid existing thread ID in the same conversation and a platform with native threading. It does not share an ordinary schedule's engine session: each fire starts fresh. Synthetic engine session keys are not delivery threads.

## Quiet checks and useful results

Ask for `execution_visibility: "silent"` to skip running announcements. With `result_policy: "on-result"`, an explicitly reported healthy `no-op` also produces no result message. Useful results still arrive at the selected destination; a silent standard run without an anchor posts its result at top level. A silent daily-thread task creates its daily thread only when it has a result to deliver.

Engine completion and task completion are separate. Each task receives a structured reporting instruction: `succeeded` means expected work completed, `no-op` means all required checks succeeded with nothing to report, `blocked` means a prerequisite is missing, and `failed` means attempted work did not complete. A missing or invalid report is `unreported`. Connection claims are agent-reported evidence, not independent verification; an unavailable connection prevents success and an unknown connection prevents a healthy no-op.

Silence does not hide errors by default. `failure_notify: false` suppresses failure messages while preserving execution history. These options apply to agent tasks, not reminders. `notify: "none"` controls pings independently; it does not itself suppress messages. DM-on-match retains its separate rule of no routine or failure posts.

## When a run fails

A task's **Settings** tab on the Automations board (Activity → Automations or the admin console) has a **When a run fails** section, separate from *Which results post*: it covers a run that could not finish (an error, a timeout or a restart interruption), while *Only when the answer reports a problem* filters a finished run's answer. *Post the failure* sends the notice to the run's own thread (the default), a new message, an existing thread, the owner's direct message, a webhook, or nowhere; *Ping about the failure* chooses the conversation, the owner, a person picked by name, or nobody. A webhook receives a JSON `POST` with event `automation.failed`; if it fails, the notice is posted as a new message in the conversation instead. The webhook URL is write-only and is shown by its host only. When the agent sets or changes the URL through its `schedules` tool, an approval card shows the destination's host and path, and nothing is saved until a member with write access approves it. Reminders and thread loops keep a single switch, "Post a notice in the conversation when a run fails" (a reminder always posts it).

## Notification choices

`notify` defaults to `channel`. This means the channel is notified in the run's own thread; it does not change the result to a top-level post. `user` targets a named recipient, and `none` suppresses the ping. Ask for a personal recipient or silence explicitly. A user-mode schedule created through an HTTP API run must supply `notify_user`, because that principal is not a person to ping.

For example: “Every weekday at 9, publish the report at top level without a ping” selects `delivery: "channel"` and `notify: "none"`. “Keep today's checks together” selects `daily-thread`.

## Check delivery failures

**Automations** shows execution and delivery status. The scheduler saves completed task results before delivery so a delivery retry can send the saved result rather than rerun external actions. An interrupted running task can have unknown external effects; inspect before re-enabling it.

Ask the agent to inspect the `schedules` tool's `runs` action for this conversation's recent outcomes, connection evidence and bounded event trail, including completed one-time or deleted schedules. Completed history is retained for 90 days without backfill. Engine completion, task outcome and delivery status are separate facts; a failed delivery can coexist with completed work, and a suppressed message does not mean a run never happened.

Scheduled, background, API, and recovery posts have an unbound reply menu on every chat system, led by **⏰ Automation** on an automation's posts: each person who opens it is checked under their own current conversation access. Ordinary reply controls are bound to the original requester, with the documented admin exception for files. An automation menu grants no extra authority.

The connected platform determines how mentions and threading render: pings use each chat system's own mention form, and Microsoft Teams cannot mention a whole channel, so it posts without that ping. Slack delivery options are the reference workflow; consult the Beta platform guides for current differences.

## Related guides

- [Restart and recovery](/docs/features/restart-and-recovery)
- [Schedules](/docs/features/schedules)
- [Automation controls](/docs/controls/automation)
