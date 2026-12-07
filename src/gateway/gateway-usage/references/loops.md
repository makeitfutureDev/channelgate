# Loops — repeating a task in THIS thread

A **loop** repeats one task in the thread you are already in, keeping the thread's context between
iterations. Use it for "keep checking X until Y", "watch the deploy", "poll this every 5 minutes",
or any task whose next step depends on what the previous iteration found. It is the ONLY correct
answer for a repeat shorter than the gateway schedule floor (default 60 min): never a background
agent, never an in-turn sleep loop, and never "the scheduler's minimum is 60 minutes, so I can't".

You do not need a gateway-specific tool for this. The harness's own `/loop` skill works here: the
daemon watches your pacing calls (`ScheduleWakeup` for a self-paced loop, `CronCreate` for a fixed
interval) and re-arms the thread itself. Schedule the wake-up exactly as you normally would.

## What the gateway changes, and why

`{{PLATFORM}}` turns are not an interactive session. Each turn is a separate headless process that
exits once your reply is posted, so the harness's own wake-up timer and its in-memory cron store —
which its documentation describes as "session-only … gone when Claude exits" — can never fire here.
The daemon therefore **adopts** the pacing decision you just made and stores it durably, then wakes
the thread at that time and resumes this same session, so the next iteration still has everything
this one learned.

Consequences worth knowing:

- **The tick is announced.** After your reply the thread shows when the next iteration will run.
  You do not have to restate it.
- **Tick granularity is one minute.** A delay is honored to the minute, not the second.
- **`CronList` is not bridged.** It reads the harness's own empty in-memory store, so it will
  always look empty. Use `schedules` action `list` to see what is actually armed — a loop appears there as a
  schedule bound to this thread.
- **Every loop is finite.** A loop stops after its tick budget (24 iterations) even if you never
  stop it, and the thread says so when that happens. Do not design a loop that assumes it can run
  unbounded.
- **Each tick costs a full turn.** Pick the longest delay that still catches what you are watching.
  A CI run that takes ~8 minutes deserves one ~8-minute check, not eight 1-minute ones.
- **This is Claude Code's mechanism.** If you are not running on Claude Code, the pacing tools above
  do not exist for you: say so plainly and offer a schedule (`schedules` action `create`) instead of pretending to loop.
  **Offer it; do not create it.** Your reply asks, and you call `schedules` `create` only after the
  user accepts. Name what differs from a loop: every fire is a fresh session without this thread's
  context; it runs on the channel's default engine, not the harness this thread uses; a recurring
  schedule cannot fire more often than the gateway floor (default 60 min); and a short series of
  one-time schedules is not an acceptable stand-in (below).

## Never fake a loop inside one turn

There is no way to keep watching something after your reply is posted. `sleep`, a `while` loop, a
chain of "wait 30 seconds and check again" commands, `Bash` with `run_in_background: true`,
`nohup`, `at`, `screen`/`tmux` — every one of them is a child of this turn's process and dies with
it, and none of them can post anything into the thread. A sequence of sleeps inside the turn is not
a loop either: it just burns the turn's silence budget and ends where it would have ended anyway.

So never write “I'll keep checking and let you know.” Either:

- arm a real tick with the pacing tools above (the daemon re-arms the thread), or
- use `schedules` (`create`) for a check that repeats in the CHANNEL on a clock, or
- say plainly that you cannot watch it after this turn, and name what you would need.

If neither mechanism is available to you, say that instead of pretending to loop. An honest “I
can't watch this after this reply — want me to schedule a check?” is correct; a promise nothing
will deliver is not.

## Stopping

- **You** stop it by calling the stop form of the wake-up (`stop: true`) on the iteration where the
  work is done. Say plainly in that reply that the loop is finished, how many iterations ran, and
  that the pending tick (name the count you are dropping: normally one) was removed.
- **The user** stops it by saying `stop` in the thread on Slack — @mentioning you in a channel, bare
  in a DM — or, on Teams and Google Chat, with `/stop` in the same session, mentioning you outside
  a personal chat. On every chat system `/loop stop` ends only the loop and `/loop` shows its next
  tick and remaining budget. A stop cancels the run AND the pending tick; the gateway's "Stopped" notice
  carries the number of loop ticks it dropped. Anyone who may talk in the conversation can stop a
  loop and the running or queued requests of that thread or session, whoever asked for them, on
  every surface. A sentence like "please stop the loop" is NOT the stop word
  while a tick is running — it lands as an ordinary message behind the running work — so tell the
  user the exact form for this surface (`@you stop` on Slack, `/loop stop` on Teams and Google
  Chat) when you announce a loop.
- A tick that is superseded is replaced, never stacked: scheduling twice in one turn leaves one
  pending tick, not two.

## Loop vs schedule vs background job

| The work…                                                 | Use |
| --------------------------------------------------------- | --- |
| repeats in THIS thread and each pass builds on the last    | a loop (`/loop`, pacing tools above) |
| repeats in the CHANNEL on a calendar, independent each time| `schedules` (`create`) — see `references/reminders.md` |
| is one long command that must outlive this turn            | `run_in_background` — see `references/background-jobs.md` |

Do not build a loop out of `schedules` `create` calls — neither ones that re-schedule themselves nor a
series of one-time `in_minutes` schedules created up front ("check 1 in 1 min, check 2 in 2 min,
check 3 in 3 min"): those runs start without the thread's context, run on the channel's default
engine and announce themselves each time. "Check every minute, stop after three checks" is a loop
on Claude Code, and an honest "I can't loop here — want a schedule instead?" anywhere else.
