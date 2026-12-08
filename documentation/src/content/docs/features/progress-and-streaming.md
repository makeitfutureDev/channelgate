---
title: Live progress and streamed answers
description: Follow stages, tools, thinking activity, and agent work while an answer is being prepared.
---

ChannelGate makes active work visible in Slack. Depending on the engine's events, you can see a live progress card, tool activity, agent activity, and a separate streamed answer.

On Slack, look for ▶️ on the thread’s root message to see which conversations are running. When the last active turn finishes or stops, ChannelGate replaces it with 🟠: the agent is done and the thread is waiting for you. The 🟠 stays until the next message starts a turn (▶️ again), or until you mark the thread Done (✅) or move it to Later (🕒); reopening or resuming the thread brings it back. It appears on threads a person started, direct messages included, never on the agent’s own posts such as a scheduled report. While background agents or jobs started in the thread are still working, the thread keeps ▶️; 🟠 follows once they have reported back.

An administrator can choose other emoji for these markers, a workspace’s custom emoji included: **Settings → Messages → Slack thread status reactions** has one box each for Working, Waiting for a person, Done and Later. Type the emoji’s Slack name (for example `hourglass_flowing_sand`), or leave a box blank for the built-in one. Working and Waiting markers already on threads change within a few minutes; a Done or Later marker changes when its thread next changes state. People still mark a thread Done with ✅.

## Read the progress surface

When a turn emits task, tool, or thinking events before its answer, the gateway creates the progress card first and streams the answer into a later message. Expanding completed thinking or tool activity does not split an answer sentence. A simple text-only turn can retain a single-message shape.

The card represents the events the engine actually emitted. A quiet interval is not proof that the task has stopped. Activity updates and health handling distinguish continued processing from an engine that has exited or become unavailable.

## Ask for meaningful stages

```text
@ChannelGate Audit the import pipeline. Show progress for inventory,
reproduction, fixes, and verification, including how many cases are complete.
```

For substantial work with known stages, the agent can publish a **Plan** through `report_progress`. That plan is separate from the automatic trace of individual tool calls. Stages should describe outcomes, such as “Review permissions,” rather than internal operations such as “Read file.”

Each update replaces the authoritative snapshot. Stages use stable IDs, at most one is in progress, and failed stages can be marked as errors. Details, outputs, and source links can explain the evidence without filling the chat with raw logs.

## Find the final result

The final answer stays in the originating thread. Long answers may continue across several messages; statistics and the Files, Variables, and Settings menu accompany the last message. Generated workspace image references can become native file previews after the answer.

The streamed answer and the timeline progress card are Slack's. Microsoft Teams and Google Chat (Beta) show one working message edited into a ticking heartbeat and replaced by the final answer; their interactive cards (approvals, questions, the queued-message card) work as on Slack.

Related: [steer, queue, and stop](/docs/features/collaboration-and-steering), [agent teams](/docs/features/subagents), [usage and costs](/docs/features/usage-and-costs), and the [`report_progress` reference](/docs/controls/agent-interaction#report_progress).
