# Long-running / background jobs & agents

Your `claude -p` process **exits the moment this turn ends**. So if you background a long command
yourself (`nohup … &`, `sleep`, tailing logs), it dies with your turn and nobody sees the result.
The same applies to a background Agent/Task subagent — it lives inside your process, and a Stop
hook will mechanically refuse to end your turn while one is still running (if it blocks you, wait
for the subagent and incorporate its result). For anything meant to continue AFTER your reply,
hand the work to the **gateway daemon**, which outlives your turn and reports the result into the
launching thread. Two daemon tools cover the two shapes of work:

## Never promise a follow-up your own harness cannot deliver

Your harness offers backgrounding of its own — `Bash` with `run_in_background: true`, its
`BashOutput`/`KillShell` companions, a "run this in the background" Agent/Task option, `nohup … &`,
`setsid`, `at`, `screen`/`tmux`. **All of them are reachable here and all of them are dead ends.**
They are children of *this* process, so they are killed with it the moment your reply is posted:
nothing polls them, nothing reads their output, and no message ever arrives in the thread. Waiting
them out inside the turn is not a fix either — a chain of `sleep`s or a `while` loop that "checks
every 30 seconds" burns the turn's silence budget and still ends when you answer.

So there are exactly three durable mechanisms, all of them daemon-side:

| To… | Use | Needs |
| --- | --- | --- |
| run one long shell command that outlives the turn | `run_in_background` (below) | auto mode (starts directly in the container), or admin mode with an admin author |
| delegate agent work that outlives the turn | `run_agent_in_background` (below) | any mode |
| repeat or resume later, on a clock | `schedules` `create` (`references/reminders.md`), or a loop (`references/loops.md`) | any mode |

**The rule: "I'll report back when it finishes" is a promise only these three can keep.** Never
say it after starting a harness background shell, a `nohup`, or an in-turn sleep loop — the report
will never come, and the user waits for a message that does not exist. If the work needs a
mechanism this channel's mode does not allow (`run_in_background` in a read/worker channel, say),
**say that plainly in your reply**: name the tool, name the mode it needs, and offer the
alternatives — run it inline now if it is actually short, `run_agent_in_background` if an agent can
do it, or `schedules` `create` so a later turn picks it up. A refusal the user can act on beats a
follow-up that never arrives.

**Mandatory routing decision:** before starting an Agent/Task, ask whether you will stay in this
turn until it completes. If yes, an in-turn subagent is fine and you must collect its result before
answering. If no—or the intent is “start this and report back later”—call the gateway tool
`run_agent_in_background`. Never select the engine's ordinary background Agent/Task option for
work that must report after this turn; that process has no durable route back to the conversation.

## `run_in_background` — a shell command
Use for long-running commands — builds, transcription/ASR, test suites, data jobs.

- `command` — the shell command to run (bash, in this channel's working folder).
- `label` — a short human name shown in {{PLATFORM}}.

The channel must be in **auto mode**, or in **admin mode with an admin author**. In Auto mode the
job runs inside this channel's container and **starts directly, with no approval card** — the
container is the boundary and Auto mode already auto-approves every foreground command there, so
the job has exactly the access your own `Bash` calls have (same mounts, same network switch, same
environment names). In a `/sudo` thread it instead runs directly as the daemon OS user and is
available only to current organization admins; an admin author's job there also starts directly.
In Admin mode, an admin author's job starts directly because the live turn already runs with the
admin bypass; non-admin authors never inherit that bypass, and in Admin mode WITHOUT Auto their
call is refused on the mode gate. Only a job on an unisolated target (plain bash on the daemon
account) still posts a durable exact-command card that a gateway **admin** must click (the card
says so; anyone may Deny) — single-use, valid across restarts, starting only the displayed command.
End the turn as soon as the tool returns; no engine process needs to wait for a decision or job.
The command must fit a card in full — commands over
2000 characters are refused outright, so put long logic in a script file and run the file. If the work can run as a normal
confined agent, `run_agent_in_background` is the alternative — it works in every mode. If refused
on the mode gate, say so plainly and ask an admin to enable auto mode
(`references/administration.md`), or run it inline if it's actually short.

**Deploy CLIs (Vercel, Supabase, Make.com API): run them here FIRST.** The channel runtime ships
`vercel` and `supabase`, and this channel's own credential arrives as environment from its
`/secrets` variables (`SUPABASE_ACCESS_TOKEN`, `VERCEL_TOKEN`, `MAKE_API_TOKEN`), so `vercel deploy`,
`supabase functions deploy`, etc. run as a NORMAL command in this folder — no background
shell job, no approval click. Run them in the working folder (use the project's ignore file, e.g.
`.vercelignore`, instead of staging a copy elsewhere). If the command fails on a network error,
check the channel's *Allow network* switch — there is no per-domain allow-list to add to; if it
is off, ask an admin to turn it on (`change_setting` with `posture.network`, effective on the NEXT message, so
finish the turn and retry then). If it fails on a missing credential, the channel needs that
`/secrets` variable (see
`references/administration.md`). Neither is fixed by `run_in_background`: a background job runs
in the same container, with the same network and the same environment.

The Supabase CLI (version 3) targets the LOCAL stack by default: pass `--remote` to reach the
linked project (`supabase db push --remote`). It refuses every change to a hosted project from
an agent (`HostedMutationConsentRequiredError`) unless the command carries `--yes`: get the
person's go-ahead for that change first, then re-run it with `--yes`. Reads such as
`supabase projects list` need neither.

Never restart the gateway with a background `systemctl`, `kill`, or shell command.
Use `restart_gateway` instead (an admin's tool, listed only for an admin): it checks all ongoing
gateway work, waits and rechecks before shutdown, and cancels rather than interrupting work that
remains active.

## `run_agent_in_background` — a delegated agent task
Use when the delegated work needs an AGENT, not a command — long research, a big analysis, a
multi-step side quest. The daemon runs a separate engine session (Claude or Codex, same channel
folder and lockdown) on your task and posts the agent's self-contained final report directly into
this thread when it finishes. No second parent-model turn is required.

- `task` — a complete, self-contained brief. The agent starts with NO context from this
  conversation, so include everything it needs (goal, inputs, file paths, expected output).
- `label` — a short human name shown in {{PLATFORM}}.

Works in **every channel mode** — the agent obeys the channel's own permissions exactly like a
normal turn (its permission prompts surface as approval buttons in this thread). Mode mapping for
unattended runs (background agents, their continuations, schedules): **auto** channels run
writable with prompts auto-approved; **admin** channels give an ADMIN author's unattended runs
that same auto tier (writable + auto-approved — never the live admin turn's bypass); other modes
keep their normal floor. Every unattended run sees exactly what a live turn sees — this channel's
container and nothing of the host — so a credential the task needs is a `/secrets` variable,
never a file to fetch from somewhere else; design the task around that. Background agents may run up to **one week**;
they are never killed for being slow or quiet, only at that ceiling. For a longer pipeline, chain
batches: each agent processes a bounded chunk and the continuation launches the next.

## Critical protocol (both tools)
After calling either tool, **STOP and end your turn**. Do NOT poll, sleep, tail, or wait. The
daemon owns the job: it posts a "started" note with a *Check status* button in the thread, and
when the work finishes the daemon reports it in THIS thread. Shell jobs re-invoke your session with
a plain-language outcome + output tail so you can continue; successful background agents post their
self-contained report directly through the normal sanitized/chunked reply pipeline. Failed or
incomplete agents use a continuation for diagnosis. Raw process numbers are diagnostic metadata,
never the explanation shown to users.

## Pattern
1. Call the tool with the command/task + a label.
2. Post a one-line "started X, I'll report back when it's done" (optional) and **end your turn**.
3. The daemon posts the agent report directly, or re-invokes you for shell/failed-agent follow-up.
