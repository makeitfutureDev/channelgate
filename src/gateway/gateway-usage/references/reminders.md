# Reminders & scheduled tasks

Use the gateway tool **`schedules`** with action `create` (always available) to run something later — once or on
a repeating schedule — in THIS channel. It runs as **you** (your tokens, your mode) in this
channel's folder, and posts back here. Creating and deleting ordinary schedules needs NO approval click —
just call the tool. Say what you scheduled (and when it will fire) in your reply so the channel
can see it, and use its actions `list` / `delete` to show or undo it.

**Every schedule time is the gateway's own local zone** — never assume UTC. The tool reply names
that zone and the next fire time; quote the zone back to the user exactly as given instead of
converting or relabelling it.

## One-time vs recurring
- **One-time:** pass `in_minutes` (run N minutes from now, e.g. `120` = in 2 hours) OR `run_at`
  (an ISO-8601 local datetime like `2026-06-26T15:30`). Leave `cron` empty. It runs once, then
  auto-deletes.
- **Recurring:** pass `cron` — a 5-field expression `minute hour day-of-month month day-of-week`
  in the gateway's local zone. Examples: `0 9 * * *` = every day 09:00; `0 9 * * 1` = Mondays 09:00;
  `0 * * * *` = hourly. Recurring schedules must fire no more often than the configured minimum
  interval (default 60 min) or the call is rejected.
- **Fixed interval:** pass `interval_days` (1–365) instead of `cron`. The first run is that many
  24-hour days after creation; later runs keep the same interval and skip periods missed during downtime.

## Task vs reminder
- `kind:"task"` (default) — actually runs a Claude session with your `prompt` at that time (it
  does real work and reports the result). Costs tokens.
- `kind:"reminder"` — posts a **single reminder message** (the `prompt`/`description` text). No
  Claude session, no token cost. Use this for plain "remind the channel to X" nudges.

## Fields
- `prompt` — what to do (task) or the reminder text (reminder). Required.
  When the result must mention someone, write them in the prompt the way a reply does, as
  `@Name` ("post: @Dana the check is done"); never put a user id in the prompt or tell the later
  run to build a mention from one — a model-written raw id token is shown as text, not a ping.
- `sudo` — default false. Only use true when an organization admin explicitly asks for host
  execution. It runs an ordinary task directly as the daemon OS account with host HOME/network
  and permission bypass, after an admin approval of the exact MCP request. The original creator
  must currently be an admin at creation, update and every fire. Reminders and loops cannot use
  it. Action `update` can enable/disable it; every edit leaving sudo enabled needs the exact
  `expected_prompt` read from action `list`. Sudo is never inherited from a source `/sudo`
  thread, and `sudo:false` restores the container for future fires.
- `description` — short title shown in the "Running:" announcement.
- `notify` — who gets pinged: `"channel"` (@channel, default), `"owner"` (the automation's owner —
  follows an ownership change), `"user"` (pass the person's user id in `notify_user`; it defaults
  to you), or `"none"` (quiet). The gateway renders the ping in this
  chat system's own mention form. Teams bots cannot mention a whole channel, so a channel-wide
  reminder there posts without a ping; use `"user"` when one person must be notified on Teams. A
  reminder someone asks for THEMSELF ("remind me …") pings that person: `kind:"reminder"`,
  `notify:"user"`, their id in `notify_user`. A reminder for the channel ("remind the channel /
  us / everyone …") and a recurring task ("every morning do X") keep the default (@channel in the
  run's own thread); `"none"` only when the user asked for silence.
- `prompt` of a reminder — the person's own words, unembellished ("rotate the keys", not a
  longer sentence of yours).
- `delivery` (task schedules only) — leave it unset (`"standard"`: announces every run and threads
  its result) unless the user asked otherwise. `"channel"` posts the result directly at channel
  level with no thread and no ping — only when explicitly requested; `"daily-thread"` creates
  one top-level “Running” message on the first run of each server-local day and threads every run
  result for that day beneath it. Each run still starts a fresh, context-less agent session.
- For "check silently and message me only if found," set `delivery:"dm-on-match"` and a distinctive
  `match_prefix` such as `FOUND:`. Tell the task to start its answer with that exact prefix only
  when a verified finding exists. This mode posts no routine announcement or result; only matching
  results are DM'd to the schedule creator, then the schedule stops. Failures remain in schedule status and event logs.
- Reminder acknowledgement (only when `kind:"reminder"`): `ack:true` requires someone to react
  ✅. If nobody does within `ack_escalate_minutes` (default 120) a second notice is posted; after
  `ack_dm_minutes` (default 60) more the creator is DM'd and the chain closes. Any ✅ closes it;
  wherever the chat system's cards carry buttons (Slack, Teams, Google Chat) the reminder's
  Acknowledge button closes it too.

## Quiet execution, outcome tracking and existing threads
- `execution_visibility:"silent"` omits startup announcements. This is independent of destination and notification mentions. Runs still appear in Admin UI → Automations → Runs.
- `result_policy:"on-result"` omits only an explicit healthy empty check (`no-op`). The scheduler appends outcome-report instructions automatically; do not require users to hand-write them. Failed, blocked and unreported work is never interpreted as an empty success.
- ROI: when the person says what a run is worth ("each run saves me 20 minutes", "my rate is 80 USD an hour"), pass `roi_minutes_saved` and `roi_hourly_rate` to `schedules` `create` / `update` (0 clears). Use only their numbers — never estimate or invent them. The Automations and ROI pages turn them into time saved, value and ROI against the run's AI cost; without an hourly rate the organization's default rate applies.
- Failures are their own setting (agent tasks only), set only when the user asks:
  `failure_delivery` — `"run-thread"` (default: the failed run's own thread), `"channel"` (a new
  top-level message), `"thread"` (`failure_thread`, defaults to this thread), `"dm"` (the owner's
  direct message), `"webhook"` (`failure_webhook`, a public http(s) URL that receives a JSON
  `automation.failed` POST; if it cannot be reached the notice is posted in the conversation
  instead) or `"none"`; `failure_ping` — `"channel"`, `"owner"`, `"user"` (`failure_ping_user`) or
  `"none"` (default). A failure webhook needs the owner or an admin, and a URL the automation does
  not already hold is saved only after an approval card that a member with write access clicks
  (the gateway posts failures there from outside this conversation's network switch): tell the
  person a card will ask; the whole call waits for that click. Durable run history always
  records the problem. `failure_notify:false` is the older spelling of `failure_delivery:"none"`.
- `owner` (organization admins only, `schedules` `create` and `update`) hands the automation
  to another approved person of this conversation. It then runs as THEM, with their accounts and
  personal connections — say so before doing it. A host-access (sudo) automation needs an admin owner.
- `delivery:"thread"` sends results into `delivery_thread`, defaulting to the current real thread. The destination stays in THIS conversation. Every fire starts a fresh agent session. Use daily-thread to group each day; with silent execution the first useful report creates the day’s anchor.
- These controls apply to agent tasks, not reminder messages. Keep existing defaults unless the user asks for silence or another destination.
- `schedules` action `runs` reads this conversation’s health metrics and bounded logs, including
  one-time/deleted automations. Supply `schedule_id` for one automation or `run_id` for one attempt.
  History lasts 90 days and starts with the feature; it does not backfill past runs. Engine
  execution/delivery are gateway facts; task results and connection checks are agent-reported
  evidence.
- `schedules` action `update` changes existing tasks’ prompt/title, visibility, result filtering, failure notifications and delivery destination. Updates retain the creator; changing sudo requires an admin and explicit authorization. They do not recreate a task under another identity.

## Change an existing task's instructions

When a user changes what an ongoing job should do, update that job instead of creating another
schedule or adding a channel-wide rule. First call `schedules` action `list`, identify the intended job,
then call action `list` with `id` to read its full prompt, creator, account instructions,
cadence, enabled state and delivery settings. Ask only if the target is still ambiguous.

Call `schedules` action `update` with the same `id`, the complete revised `prompt`, and `expected_prompt`
set to the exact prompt you just read. Optional `description` changes the title. Content edits
require the schedule creator or a gateway admin. Preserve unrelated prompt instructions and
account scope. The task retains its ID, creator, cadence, enabled state, delivery and history;
the new prompt applies to future fires. A changed/deleted row is refused; re-read and reconcile.
The update's answer is the read-back: it lists the saved task's id, title, schedule and stored
prompt, so report those values as stored (no separate `list` call is needed). Do not delete/recreate a job
as an editing workaround. If this run lacks prompt editing, report the limitation.

Reusable procedures belong in the relevant skill; the schedule should invoke that skill rather
than duplicate its entire procedure. See `references/memory-and-rules.md` and `references/skills.md`.

## Manage existing schedules
- `schedules` action `list` — list this channel's schedules (id, on/off, cron, description, who it
  notifies).
- `schedules` action `delete` — delete one by `id`.

People open one automation's settings themselves: every automation post leads with ⏰
**Automation** (a private link to that automation's Settings tab, for whoever presses it when they
may talk here), and the typed `/automation` does the same in the post's thread, or `/automation <id>`
with the id the post lists, anywhere in this conversation. Point people there; never paste such a
link yourself.

There's a per-channel cap on enabled schedules (a runaway backstop); if you hit it, delete an old
one first.

**Not for repeating work in THIS thread.** A schedule always starts a fresh, context-less run.
Standard delivery announces it in the channel. To iterate on something here, where each pass builds on the last,
use a loop instead — `references/loops.md`. That includes a short, counted repeat ("check every
minute, three times"): never emulate it with a series of one-time `in_minutes` schedules. If you have
no native pacing tools, say so and OFFER a schedule; create it only after the user accepts.

## Examples
- "Remind me in 2 hours to call the client" → `schedules` with `action:"create"`, `in_minutes:120`,
  `kind:"reminder"`, `prompt:"Call the client"`, `notify:"user"`, `notify_user:<their id>`.
- "Every weekday at 9am, summarize new messages" → `schedules` with `action:"create"`, `cron:"0 9 * * 1-5"`,
  `kind:"task"`, `prompt:"Summarize what's new in this channel since yesterday"`.
- "Monitor hourly, but group today's runs in one thread" → `schedules` with `action:"create"`,
  `cron:"0 * * * *"`, `kind:"task"`, `delivery:"daily-thread"`, and the monitoring prompt.
- "Post a standup reminder at 10:00 daily and make people ack it" → `schedules` with `action:"create"`,
  `cron:"0 10 * * *"`, `kind:"reminder"`, `ack:true`.

For a message that {{PLATFORM}} itself sends at a set time (not a gateway-driven run), use the
selected personal/shared Composio {{PLATFORM}} toolkit's “schedule message” action where it has one —
see `references/messages.md`.
