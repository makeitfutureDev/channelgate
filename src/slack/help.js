// Practical, user-facing operating guide returned by the typed `/help` command. Keep this separate
// from app.js so its important workflows can be regression-tested without wiring a Slack app.
import { COMMANDS } from "../gateway/commands.ts";

const GUIDE =
  "*How to use me*\n" +
  "In a DM, just send your request. In a channel, write `@agent your request`; keep follow-ups in the thread and @mention me again there. For typed commands in a channel, use forms such as `@agent /help`. The registered `/menu`, `/secrets`, `/model`, `/license`, `/effort`, `/status`, and `/stop` Slack commands run at conversation top level without a mention; typed there, `/model`, `/license` and `/effort` are about the conversation's default.\n\n" +
  "• *Ask another channel's agent:* `@agent ask #sales what is the Q4 pipeline?` sends your exact text to that channel's agent; it answers in a thread there and the reply comes back here. You must be a member of both channels.\n" +
  "• *Act on a message:* react with a configured activation emoji (default 🤖) to a new top-level message or a message in one of my threads. Administrators choose Slack’s own list in Settings → Agent defaults → Message activation reactions. In another bot's thread, @mention me instead.\n" +
  "• *Voice prompts:* attach a voice clip. In channels, @mention me or react 🤖 to start; DMs keep their normal behavior. When enabled and installed, audio is transcribed locally with Whisper large-v3-turbo; otherwise I use a completed Slack transcript. If none exists, click *Generate transcript* and trigger me again. Typed text stays as instructions, and raw audio is never sent to Claude or Codex.\n" +
  "• *Control a live run:* press Slack's native *Stop* button on the thread, send `@agent stop` in a channel thread (a bare `stop` needs no mention only in a DM), or react 🛑 to stop just that run. `/stop` at top level stops every active run in this channel. Another message sent while I work queues automatically. Use *Steer Conversation* to run that waiting request next, or *Cancel Request* to remove it. `/next <message>` also queues directly; no Add to Queue click is needed.\n" +
  "• *Open files:* attach a file/image and ask me to read it, or use the 📂 button on a reply to browse this channel's folder, create new files/folders, and upload multiple files or a folder directly through the secured browser flow when configured—without storing the upload in Slack. With a Public URL, an opened file can be downloaded directly. In Worker/Auto mode, valid UTF-8 text files, including `.env`, JSON, configs, and scripts, can be edited regardless of extension; protected managed/credential/key paths stay read-only. You can also preview and share a file into the conversation, or say `send this file here` to have me attach a workspace file up to 25 MB directly in this thread. The Browse channel files message shortcut also keeps the selected thread.\n" +
  "• *Settings:* open ⚙️ Settings on a reply or from `/menu`. The pages are Agent · Access · MCP · Variables · Skills · Schedules · API tokens · Diagnostics · You (DMs omit Access). API tokens creates and revokes your run API tokens for this conversation (managers and admins see everyone's). Agent manages channel defaults and this thread’s engine, model, and effort, plus Read-only, Worker, or Admin access. Auto approves tool requests; Lean omits optional skills and connectors. Allow network is a separate switch. A dedicated channel Codex login is a separate harness choice; other enabled engines remain selectable. An admin configures its ChatGPT sign-in or API key in the conversation’s admin settings.\n" +
  "• *Add Composio:* In Personal mode, DM me `set my Composio token to …`, then delete the token message. In SDK mode, the admin key creates stable personal/channel identities automatically; you can manage your personal connections, while channel managers manage shared connections. Existing tokens remain saved when modes change. Use Settings → MCP for connections and Cloud MCP selections. An admin can also add an HTTPS MCP URL and Bearer token in the admin UI → conversation Connections → Custom MCP servers, or Users → Personal MCP servers for one person’s runs. OAuth connections go through Composio. Say whose account to use when it matters.\n" +
  "• *Skills:* say `list skills` to browse the gateway's catalog, `add the <skill> skill for me` to carry one in your own runs, or (managers) `add the <skill> skill to this channel` / `apply the Development skills template`. Say `use the <skill name> skill` when you want one explicitly. Manage channel grants in Settings → Skills, or ask me to create or update a skill. New skills belong to this channel (personal in a DM) unless you request another scope; organization library changes follow admin governance. Unavailable grants produce a warning while available skills still load.\n" +
  "• *Questions and approvals:* answer clarification cards or use *Answer questions* for longer forms; choices are drafts until you submit. Permission cards show who may approve. Your submitted answer continues this thread.\n" +
  "• *Memory and rules:* say `remember that …` for a durable channel fact, or `always …` for a standing behavior rule. Memory is channel-scoped; never put secrets in it.\n" +
  "• *Gateway skills:* `gateway-usage` is installed automatically and teaches me chat tools, formatting, reminders, files, video understanding, and administration. `channel-memory` is automatic when channel memory is enabled—there is nothing to install.\n" +
  "• *Reminders and schedules:* ask naturally, for example `remind me in 2 hours to call the client` or `every Monday at 09:00 summarize new messages`. Reminders only post a nudge; scheduled tasks wake the agent to do work. Ask `list schedules` or `delete schedule <id>`, or open Settings → Schedules to see next runs, pause or resume recurring schedules, cancel reminders, and stop loops. Checks can run every fixed number of days and DM you only on a matching result, then stop. For short repeated checks in this thread, ask a Claude Code engine to loop, for example `keep checking the deploy every 5 minutes until it finishes`; loops have a finite tick budget. React ✅ to acknowledge a tracked reminder.\n" +
  "• *Long-running work:* ask me to run it in the background. When this channel’s mode permits it, the gateway keeps the job alive after the current turn and reports back in this thread when it finishes. Container shell jobs start directly in Auto mode; host shell jobs require an admin’s exact-command approval.\n" +
  "• *SSH access:* when the host is configured for SSH, give me your `.pub` key, then say `enable SSH access for me` and `show my SSH connection instructions`. A manager or admin gets their own access at once; a request from anyone else waits for an approval card that a manager approves, and everyone can remove their own. Granting another person access needs a manager; containers with the operator home mounted cannot be opened through SSH.\n" +
  "• *Direct host work:* an organization admin can enable `/sudo` for one thread. Its admin messages run directly as the gateway daemon OS user, outside the channel container; non-admin messages to that thread are rejected. Use `/sudo off` to restore the normal container.\n" +
  "• *Useful checks:* `/status` shows active runs, background jobs, and schedules; `/pending` shows threads waiting on your decision; `/home` privately lists your conversations, open work and an Activity link; `/model` chooses an enabled engine (including opt-in Qwen providers), model, and effort; `@agent :shortcut [:effort] task` picks a configured model for this thread, and `@agent :low|:mid|:high task` changes only the effort (the selectors may follow the mention anywhere in your message); `/mode` shows the channel's tool-access mode.\n\n";

// The command list, in the order the guide shows it. A `{ command }` slot is a command of the
// registry (gateway/commands.ts): its line is the one its declaration gives Slack, it is left out
// when Slack does not serve that command, and a served command with no slot is listed at the end,
// so the list can neither name a registry command this chat system lacks nor omit one it has. The
// plain lines are the commands Slack still executes itself (its registered slash commands and the
// rest of src/slack/message-pipeline.js) and the personal commands of gateway/chat-home.ts.
const COMMAND_LIST = [
  "• `/menu` — show only the Files, Variables, and Settings buttons; use `@agent /menu` inside a channel thread",
  { command: "help" },
  { command: "clear" },
  "• `/fork [:model-shortcut] <new message>` — branch from a completed Claude or Codex container session into a linked new Slack thread; same-engine shortcuts fork the session, other-engine shortcuts start a new session with Slack history (busy threads queue the fork automatically)",
  "• `/delete` — delete this thread's messages (admin; irreversible—everyone's if an admin user token is set in Settings, otherwise mine only)",
  "• `/secrets` — open Variables for this channel, your personal scope, and (admins) the organization. Listings show names and masked values; add/replace follows your permissions. Channel values override personal values, then organization values. Hidden secrets work only on approved servers; a new server can require an admin approval. Passwords and connection strings stay usable by programs. Stored values are never shown in this console",
  { command: "context" },
  "• `/resume` — terminal command to open this thread's session locally; `/resume <command or session id>` continues an existing session from this channel's folder in this thread",
  "• `/pending` — threads where I'm waiting on your decision (alias `/followups`; bare `pending` / `my followups` work too)",
  "• `/home` — your overview, shown only to you: the conversations you can talk in, your open conversations, and a personal Activity sign-in link that expires in 10 minutes (in a channel thread use `@agent /home`; the App Home tab is unchanged)",
  "• `/my` — your own settings, shown only to you: reminders, summaries, reply mentions, voice clips and your voice preferences; `/my reminders off` changes one. Type it after a mention, `@agent /my`, in the direct message too: it is not one of the app's Slack slash commands, so Slack refuses it bare",
  { command: "model" },
  { command: "license" },
  { command: "effort" },
  { command: "harnesses" },
  { command: "compact" },
  { command: "tasks" },
  { command: "loop" },
  "• `/mode [read|worker|admin]` — show or set this channel's base mode; `bash` is an alias for Worker. Managers may change Read-only/Worker; Admin requires an organization admin. Set Auto and Lean separately in Settings",
  "• `/sudo [on|off|status]` or `/sudo <message>` — organization-admin-only direct host execution; `@agent /sudo <message>` enables the thread and runs the request immediately; `/sudo` means on",
  "• `/next <message>` — queue after the current run; waiting requests have Steer and Cancel controls",
  "• `/status` (or `/status-cg` where an app registers it under that name) — show active work and schedules in this conversation (top-level Slack command)",
  "• `/stop` — stop every active run in this conversation (top-level; for one thread use `@agent stop`, `stop` in a DM, or 🛑)",
  "• `/update` — update the gateway to the latest version and restart (admin)",
];

/** The guide with its command list built from the commands the registry serves on Slack. */
export function slackHelpText(commands = COMMANDS.help("slack-pipeline")) {
  const line = (command) => command.line || `• \`/${command.name}\` — ${command.summary}`;
  const placed = new Set(COMMAND_LIST.map((slot) => slot.command).filter(Boolean));
  const listed = COMMAND_LIST.flatMap((slot) => {
    if (typeof slot === "string") return [slot];
    const command = commands.find((item) => item.name === slot.command);
    return command ? [line(command)] : [];
  });
  return `${GUIDE}*Commands* (this thread/channel)\n${[...listed, ...commands.filter((command) => !placed.has(command.name)).map(line)].join("\n")}`;
}

export const HELP_TEXT = slackHelpText();
