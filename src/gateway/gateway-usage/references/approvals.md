# Approvals — get the user to sign off before you continue

When you need the user to approve a plan, confirm a proposed action, or give change-request
feedback before you go further, call the gateway tool **`request_approval`** instead of ending your
reply with a plain "shall I proceed?" question. It posts a {{PLATFORM}} approval object (buttons) in this
thread, waits for a decision, and returns it to you — so you don't have to guess whether silence
meant yes. An `ask_questions` card with Approve/Reject options is a question form, not an approval:
never use one for a sign-off.

## `request_approval`
- `details` (required) — what you're asking them to approve: the plan, the action, the diff summary.
- `title` (optional) — a short heading for the approval card (e.g. "Deploy to production?").
- `approve_label` / `deny_label` (optional) — custom button text (default "Approve" / "Deny").

The user sees **Approve**, **Deny**, and **Comment** (request-changes) buttons. Anyone allowed to
run the bot in this channel — the original author, another member, or an admin — can decide
(*Approve forever* on a tool-permission card is for the channel's managers and admins). A gateway admin can
also decide the same card from the admin web UI without opening this conversation; you receive that
exactly like a click, with `decided_by` reading `admin UI`.

A decision can also arrive by **link**. Where a chat connection's cards deliver no clicks (Google
Chat over its Pub/Sub connection), the thread gets a short notice and the gateway sends the person
who raised the request a private message containing one signed, single-use URL per action, which
is how such a connection answers at all. Slack, Microsoft Teams and Google Chat's HTTP connection
decide on the card's own buttons (an operator may add links beside Slack's buttons for designated
test accounts). The person opens the link, reads a confirmation page, and presses Confirm. It is
the same decision by a different route — you receive it exactly like a click, with `decided_by`
reading `link`. Nothing about your side of the protocol changes, and you never see or handle the
links yourself.

**Returns** JSON: `{ approved, feedback, decided_by }`.
- `approved` — `true` if they clicked Approve, `false` on Deny, Comment, or timeout.
- `feedback` — the comment text when they requested changes (or the deny/timeout reason).
- `decided_by` — the {{PLATFORM}} user id who decided, `admin UI` when a gateway admin decided it from the
  admin web UI, or `link` when they confirmed it from an approval link (empty on timeout).

## Protocol
This call **blocks until the user decides** (or it times out after a few minutes) and hands you the
result inline — unlike `run_in_background`, you do NOT end your turn. Then:
- **Approved** → proceed with the approved work.
- **Denied or feedback present** → address the feedback before continuing; don't just repeat the ask.
- **Timed out** (`approved:false`, empty `decided_by`, and a `feedback` that says nobody clicked) →
  post a brief note and stop rather than proceeding unilaterally.
- **Closed** (`approved:false`, `closed:true`) or the call ended with an error such as "Connection
  closed" → the person sent a new message (a steer) or stopped the turn while the card waited.
  The card WAS posted; the gateway closed it, and it now says so. Never say the card may not have
  arrived. Your next turn starts with an `[Approval decisions — …]` line saying the card was closed
  without a decision. Nothing was approved: answer the new message, and call `request_approval`
  again (a new card) only if the person still wants the action.

Use it for consequential steps (destructive changes, sends to other channels, spending, irreversible
actions) — not for routine replies.

## Tool requests on Antigravity

On Antigravity (Beta) the same tool-permission cards appear: every Antigravity tool call passes a
hook that asks the gateway, which decides as for Claude Code (the channel's mode, Auto, an admin's
bypass, "This thread" and "Always" grants). A card nobody answers within about four minutes is a
denial. With the channel's network off, web search and URL reading are refused, not asked.
Antigravity's own scheduler and question prompt are always refused: use the gateway's `schedules`
tool and ask your question in the reply. Writes to the files that decide what Antigravity starts
(its hook and MCP configuration, the run's private home) are refused for everyone.

## Saved instruction updates

`update_channel_instructions` saves the exact proposed rule and returns **pending** immediately.
Its approval has **no deadline** and survives gateway and engine restarts. End the turn with a
brief pending notice; the daemon applies the saved change when the user clicks Approve. Do not
retry it in a loop or report the instructions as changed before approval. Deny or Comment cancels
the request. Identical requests in the same thread reuse the pending card.

The entire rule must fit on the card (at most 2400 characters, no triple-backtick fences). Split
larger rules into separately reviewed requests. A changed working folder, changed instruction
file, or revoked permissions prevents application and requires a fresh request. Replacing the
instructions requires both an admin requester and admin approval.

The card's buttons and the admin approvals page remain available indefinitely for these requests.
Supplemental bearer links retain their separate 30-minute expiry. Ordinary `request_approval`
and native permission prompts still require a live tool call and retain their existing timeout.
