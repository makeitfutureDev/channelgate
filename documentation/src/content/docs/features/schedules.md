---
title: Schedules and reminders
description: Run recurring tasks or send one-time reminders with explicit timing, delivery, and notification settings.
---

Schedules run work later in the same conversation, using its workspace and permissions. Use an agent task for research, checks, or summaries; use a plain reminder when you only need a message and no model call.

## Create a schedule from chat

Describe the timing and task in the intended channel:

```text
Every weekday at 09:00, summarize newly opened issues.
Use one thread per day and do not mention the channel.
```

The assistant creates the schedule and reports its ID, timezone, and next run. Times use the **gateway's local timezone**, which can differ from your laptop or the container's UTC clock. Check the reported next run before relying on it.

A plain reminder can be phrased as:

```text
In two hours, remind us to check the deployment. Just post a reminder;
do not run an agent, and require a checkmark acknowledgement.
```

One-time schedules disappear after their run. Recurring tasks support cron timing and fixed intervals of 1–365 days.

## Edit and inspect

Open **Automations** in the admin website to edit title, enabled state, timing, prompt, notifications, and delivery. In Slack, **Settings → Automations** shows work belonging to the current conversation; ask the assistant to list or delete a schedule by its ID.

Every automation post carries a **⏰ Automation** button first among its controls: a scheduled task's result, its failure notice and a reminder (beside a reminder's **Acknowledge**), on Slack, Microsoft Teams and Google Chat. Clicking it privately gives you a 10-minute sign-in link to that automation's **Settings** tab, when you may talk in that conversation (a `/sudo` automation opens for organization administrators only). Type `/automation` in the post's thread for the same link, or `/automation <id>` anywhere in the conversation with the 8-character id the post lists; the command takes nothing else and never reaches the agent. A Google Chat connection that delivers no clicks shows `Automation: /automation <id>` under the post instead of the button.

On the Automations board, a red badge on **Automations** (the Activity dashboard's top menu and the admin console's sidebar) counts the automations that need your attention; it is hidden at zero and refreshes every minute. Each automation's strip of recent runs has two labelled rows, **Run** (how the run itself ended) and **Delivery** (whether its result was posted); an automation's detail adds a legend of the colours it shows.

Ask the assistant to change a task's visibility, result filtering, failure notifications or delivery with the `schedules` tool's `update` action. Use its `runs` action to inspect this conversation's run history, including completed one-time and deleted schedules. Its engine, task and delivery outcomes are separate; quiet delivery does not erase history. See [Automation controls](/docs/controls/automation) for exact arguments and [Automation delivery](/docs/features/automation-delivery) for quiet checks and fixed-thread reports.

The default minimum recurring interval is **60 minutes**, and the default ceiling is **20 enabled schedules per channel**. Administrators can adjust both in gateway settings.

## Delivery and notifications

By default, a scheduled task announces its run in the conversation and replies beneath that announcement; notification defaults to the channel. Explicitly request no mention or a particular person when that is preferable.

Tables, charts, file snippets and files the agent shares during a scheduled run land in that run's thread (its announcement, the day's thread or the configured delivery thread), on every chat system; a run delivered straight to the channel posts them at top level.

Optional daily-thread delivery groups recurring results into one thread per gateway-local day. Direct-channel delivery posts the result at top level. Match-based delivery can privately notify the creator only when a specified result prefix occurs, then stop the schedule.

Acknowledgement reminders close when someone reacts ✅. Without acknowledgement, the default escalation is a second notice after 120 minutes and a creator DM after 60 more minutes. Scheduled agent runs consume provider tokens and applicable license messages; plain reminders do not run a model.

## Related guides

- [Notifications and automation](/docs/configuration/notifications-and-automation)
- [Background jobs](/docs/features/background-jobs)
- [Usage and costs](/docs/features/usage-and-costs)
- [Licensing](/docs/features/licensing)

- [Reminders and acknowledgments](/docs/features/reminders-and-acknowledgments)
- [Conditional monitoring](/docs/features/conditional-monitoring)
- [Automation delivery](/docs/features/automation-delivery)
