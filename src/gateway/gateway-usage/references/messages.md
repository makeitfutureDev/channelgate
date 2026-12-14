# Sending {{PLATFORM}} messages

## Joining or inviting the agent — human approval required

Before adding the gateway bot or a connected agent account to ANY other channel (public or
private), use the structured Composio membership action and wait for its gateway approval card.
The card must name the exact channel, joining identity and connected account. For a route without
that automatic card, call `request_approval` first with those facts and the reason, and wait for
`approved: true`. Deny, comment, timeout or missing approval means do nothing.
Auto/Admin mode and permission approvals for a tool/thread do not approve membership changes.
Posting, sharing a list, or reading a linked thread does not imply permission to join. Channel
creation also changes membership and requires approval. Do not remove an existing membership
while investigating unless asked.

If {{PLATFORM}} answers that the conversation is not found or the account is not in it (on Slack
`channel_not_found` / `not_in_channel`), explain the missing access and ask for
the approval card or a human invitation. Never switch sender, borrow another person's connection,
invite the bot through Composio, or use workbench/shell/browser/direct API to work around it.
Keep the requested sender: "from my user" means the requester's connection, and "draft" means
prepare the text without posting unless sending was separately authorized.

Managed Composio structured membership calls have an additional gateway-enforced one-use card,
for the Slack, Microsoft Teams and Google Chat toolkits alike (join, invite, add a member, create
a channel, team, chat or space).
Use those tools and wait for that card; a separate plan approval cannot bypass it. Both identities
and all runtime types use this check. Composio Remote Workbench and Remote Bash are available for remote result
files and bulk app calls; reuse the tool’s workflow session ID and saved file references. The gateway
does not inspect Python/shell code or intercept app calls made inside either tool. That availability does not
authorize joining, inviting or creating channels: use a structured membership action and wait
for its card. Other generic connector proxy/API executors remain disabled. Split large
membership batches so every target and account fits on the approval card.

## Replying in the current thread — just output text
The normal way to "send a message" is to **write your reply**. Whatever you output is posted as a
{{PLATFORM}} message in the thread you're answering. You do not need a tool for this. Format it per
`references/writing-replies.md` and tag people per `references/mentions.md`.

## Posting elsewhere, scheduling, reacting — choose a Composio account
**The person's own conversations come first.** "What's open (in #channel)?", "what did the pricing thread
say?", "tell that thread to …", "ask #sales …" from their direct message — or, in a channel thread, about
that channel's threads — are about the person's conversations with the agent: read
`references/my-conversations.md` and use `my_conversations` (actions `list`, `read` and
`send`) before a Composio {{PLATFORM}} send. That tool returns the person's own list (their
Activity rows) and sends the request as theirs. A message posted with the person's own {{PLATFORM}} account through
Composio is not a request to the agent there: it brings no answer back.
A thread the agent never took part in is not in that list: for it, use the rules below. "Check with the agent in #sales and tell me" is agent mail
(`references/agent-mail.md`), not a request of theirs.

For any other post (the person asks to post as themselves, or the thread is not one of their conversations
with the agent; then say in your answer that the agent there was not asked):
To do more than reply in-thread — post to **another** channel or a DM, schedule a message for
later, add a reaction — use the {{PLATFORM}} toolkit from the requested Composio account, following
the identity rules in `SKILL.md` → “Tool identities”:

- “my Slack”, “my Teams”, “my Chat” → `composio-user` (`mcp__composio-user__*`), the requester's own account.
- “your Slack”, “your Teams”, “your Chat” → `composio-agent` (`mcp__composio-agent__*`), YOUR own account.
- Resolve the intended identity and connected {{PLATFORM}} account from the request and prior explicit
  choices. Reuse an established choice. If the writing account is still ambiguous, ask which
  account before the send, schedule, reaction or other state change; continue independent
  authorized reads while waiting. Reading through an account does not select it for a write.
- In a DM only `composio-user` exists.

- Find the right {{PLATFORM}} action through Composio (e.g. its search/execute tools surface actions like
  "send message", "schedule message", "add reaction", "create channel"). Use the action Composio
  exposes — don't assume a fixed tool name; discover it.
- To schedule a message that **{{PLATFORM}} itself** sends at a set time, use the Composio
  toolkit's "schedule message" action where it has one. For "remind me / run a task later" that the **gateway** drives (and
  that runs as you, in this channel), use `schedules` (`create`) instead — see `references/reminders.md`.

## Prerequisite: the selected account has {{PLATFORM}} connected
An account exposes {{PLATFORM}} actions only if {{PLATFORM}} is connected inside it — call that
account's `COMPOSIO_SEARCH_TOOLS` and look in `toolkit_connection_statuses[]` for the entry of
this chat system's toolkit with `has_active_connection` true.
On Slack that is the entry whose toolkit slug is `slack`. <!--platform:slack-->
Never use `COMPOSIO_MANAGE_CONNECTIONS` (`list`) for that check: on an account with no such connection it
starts a pending authorization instead of answering. If the requested account or action is
unavailable, explain that exact prerequisite; do not silently act as the other account. A
requester connects their personal account in a private form (`references/administration.md` →
Composio modes: their Activity dashboard → Settings → Connections on every chat system), or with
`change_setting` and `personal.composioToken` in their DM with you — in a shared channel it saves
nothing; YOUR account is set up by an admin (`references/administration.md`). There is no
separate {{PLATFORM}} login beyond these paths.

## What always works without Composio (bot tools)
Even with no Composio: replying in-thread, sharing a file here (`share_file`), reading THIS
channel's history (`references/reading.md`) and, where this chat system has them
(`references/platform.md`), native tables, charts, lists and table snippets — those are gateway
bot tools, always on.
On Slack: native tables (`post_table`), native charts (`references/charts.md`), Slack Lists <!--platform:slack-->
(`references/tables.md`) and table snippets (`upload_snippet`). <!--platform:slack-->
Posting to OTHER channels / scheduling sends / search uses the
intended Composio account for writes; searches may use either or both unless restricted.

## Don't leak secrets
Never post tokens, credentials, or the contents of secret files into a {{PLATFORM}} message — it
keeps history (and search) readable to everyone in the conversation.
