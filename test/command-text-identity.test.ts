// Text identity of the typed commands that moved into the command registry
// (src/gateway/commands.ts): /help, /tasks, /compact, /loop, /model, /license, /effort and
// /harnesses. The fixtures were recorded from the per-intake implementations the registry
// replaced (the shared ingest's conversation-controls.js and session-controls.ts, and the
// if/else chain of Slack's message pipeline), so an answer that changes by one byte fails here.
// The commands Slack gained with the move (/tasks and /loop [status|stop]) are pinned below.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
// The Slack commands go through the real registration path: keep its work folders in the scratch dir.
process.env.CG_WORKSPACE_DIR = path.join(String(scratch), "workspaces");

const { setUser, upsertChannelEntry, patchChannelMeta } = await import("../src/config/store.js");
const { processMessageEvent, runQueue } = await import("../src/slack/message-pipeline.js");
const { parseSlashCommand } = await import("../src/slack/message-normalize.js");
const { HELP_TEXT, slackHelpText } = await import("../src/slack/help.js");
const { slackSlashCommandsGuide } = await import("../src/slack/slash-commands.ts");
const { TEAMS_HELP_TEXT } = await import("../src/platforms/msteams/help.js");
const { GOOGLE_CHAT_HELP_TEXT } = await import("../src/platforms/googlechat/help.js");
const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
const { commandHelpLine, sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");
const { slackCommandReplyText } = await import("../src/slack/command-replies.ts");
const { armLoop, stopThreadLoops, threadLoops } = await import("../src/gateway/loops.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { COMMAND_CORPUS, normalizeReply } = await import("./fixtures/command-corpus.ts");
const { SLACK_COMMAND_CORPUS } = await import("./fixtures/slack-command-corpus.ts");

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const wakeup = { kind: "loop_wakeup", mode: "dynamic", delaySeconds: 300, prompt: "check the deploy", reason: "watching the deploy", noop: false };
type Posted = { channel?: string; thread_ts?: string; text?: string; blocks?: unknown[] };

// ── Microsoft Teams and Google Chat (the shared ingest) ───────────────────────────────────────
test("the shared ingest answers every migrated command exactly as before the registry", async () => {
  const expected = fixture("command-text-identity.json");
  const actual: Record<string, unknown> = {};
  for (const scenario of COMMAND_CORPUS) {
    const command = createConversationControls().command as unknown as (input: Record<string, unknown>) => Promise<boolean>;
    const channel = `teams:19:${scenario.id}@thread.v2`, session = "group:root";
    if (scenario.loop) armLoop({ channelId: channel, slug: scenario.id, threadTs: session, authorId: "29:creator", wakeup });
    for (const [index, text] of scenario.texts.entries()) {
      const replies: string[] = [];
      const handled = await command({ message: { conversationId: channel, userId: scenario.user || "29:creator", text, trigger: "message" }, sessionKey: session, slug: scenario.id,
        meta: { ...scenario.meta }, authorIsAdmin: Boolean(scenario.admin), reply: async (value: string) => { replies.push(value); },
        pendingForSession: scenario.pending ? async () => scenario.pending : null });
      actual[`${scenario.id} ${index} | ${text}`] = { handled, replies: replies.map(normalizeReply) };
    }
    stopThreadLoops(channel, session);
  }
  assert.ok(Object.keys(expected).length > 300);
  assert.deepEqual(Object.keys(actual), Object.keys(expected));
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key);
});

// The line the shared ingest answered `/help` with, verbatim from conversation-controls.js, with
// the scope word the three runtime commands gained since, `/my` (a person's own settings) and
// `/automation` (the typed twin of an automation post's ⏰ Automation button), and `/btw` (a side
// question, gateway/side-question.ts) since 0.7.3.
const OLD_HELP_LINE = "Commands: /help, /home, /pending, /dashboard, /call, /automation, /my, /status, /tasks, /context, /compact, /loop [stop], /btw <question>, /goal, /persistent, /doctor, /memory, /usage, /mcp, /skills, /rewind, /plan, /learn, /stop (or /cancel), /clear, /model [channel] [harness] [model|default], /license [channel] [any|name[, name…]|default], /effort [channel] [level|default], /harnesses [all|entry[, entry…]] (what this conversation may run on; admins change it). In a group chat, quote the message or bot reply to control its session and include the bot mention. A new unquoted group message starts a new session.";
// The settings definitions' commands the registry serves since (src/gateway/settings/setting-commands.ts).
// And `/resume`, `/menu`, `/delete` and `/clean`, Slack's own until 0.7.3.
const HELP_LINE = OLD_HELP_LINE.replace("admins change it).", "admins change it), /resume [command or session id], /menu, /delete (admins: remove my messages in this session and reset it), /clean [off] [message] (admins: run this session bare), /mode [read|worker|admin], /auto [on|off], /clean-mode channel [on|off], /network [on|off], "
  + "/workdir [path|none], /folders [add <path> [ro|rw]|remove <path>|none], /drive [link|off], /agent-description <text>, /agent-examples <one; two; three>, /agent-hidden [on|off], /vpn [on|off].");

test("the shared /help line is generated from the registry and reads as it did", () => {
  const served = COMMANDS.help("platform-ingest");
  assert.equal(commandHelpLine(served), HELP_LINE);
  assert.equal(sessionCommandReplyText({ kind: "help", commands: served }), HELP_LINE);
  // A command the ingest stops serving leaves the line; one it gains is on it without an edit here.
  assert.doesNotMatch(commandHelpLine(served.filter((command) => command.name !== "license")), /\/license/);
  assert.match(commandHelpLine([...served, { name: "brandnew", summary: "test", line: null }]), /\/vpn \[on\|off\], \/brandnew\. In a group chat/);
  assert.match(commandHelpLine([...served, { name: "other", summary: "test", line: "/other <thing>" }]), /, \/other <thing>\. In a group chat/);
});

test("the Teams and Google Chat guides name every command the registry serves there", () => {
  for (const name of COMMANDS.served("platform-ingest")) {
    assert.ok(TEAMS_HELP_TEXT.includes(`/${name}`), `Teams guide: /${name}`);
    assert.ok(GOOGLE_CHAT_HELP_TEXT.includes(`/${name}`), `Google Chat guide: /${name}`);
  }
});

// ── Slack ─────────────────────────────────────────────────────────────────────────────────────
function fakeSlack() {
  const posted: Posted[] = [];
  let seq = 0;
  const ok = async () => ({ ok: true });
  return {
    posted,
    chat: { postMessage: async (message: Posted) => { posted.push(message); return { ok: true, ts: `bot.${++seq}` }; }, update: ok, postEphemeral: ok },
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, real_name: "Command User" } }), list: async () => ({ members: [], response_metadata: {} }) },
    conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [], response_metadata: {} }) },
    apiCall: ok,
  };
}
let slackTs = 9000;
const nextTs = () => `${++slackTs}.000`;
async function slackSay(channel: string, user: string, thread: string, text: string) {
  const client = fakeSlack();
  await processMessageEvent({ type: "message", channel, channel_type: "im", user, text, thread_ts: thread, ts: nextTs() }, client, { botUserId: "U_BOT", teamId: "T_CMD" });
  return client.posted;
}

const NEW_SLACK_LINES = [
  ...["goal", "persistent", "doctor", "memory", "usage", "mcp", "skills", "rewind", "plan", "learn"].map(name => COMMANDS.get(name)!.help!["slack-pipeline"]!),
  "• `/tasks` — what is running and queued in this thread, and its loop",
  "• `/loop [status|stop]` — show this thread's loop, or end only the loop (`/loop 5m <task>` still asks Claude Code to start one)",
  // A side question (gateway/side-question.ts), 0.7.3.
  "• `/btw <question>` — a side question about this thread's work, answered while it keeps running and not added to the conversation",
  // The typed runtime commands Slack gained with the grammar every chat system shares.
  "• `/license [channel] [any|name[, name…]|default]` — where a harness has several licenses: show them, or choose the one this thread (with `channel`: the conversation) runs on and the ones to move to when it fails",
  "• `/effort [channel] [level|default]` — show or change the reasoning effort of this thread, or with `channel` of the conversation",
  // `/clean`, the registry's on every chat system since 0.7.3 (gateway/session-commands.ts).
  "• `/clean <message>` — run this thread bare (admin): no MCP servers, skills or gateway context, just the base model and your message; `/clean off` reverts",
  // The settings definitions' typed commands (src/gateway/settings/setting-commands.ts).
  "• `/auto [on|off]` — Auto: Approve the agent's tool requests automatically. Turning it on in Read-only selects Worker. An organization admin changes a channel's; a direct message's owner their own",
  "• `/clean-mode channel [on|off]` — Clean: Run the bare model, without skills or connectors. Only an organization admin changes it",
  "• `/network [on|off]` — Network: Let the agent reach public internet hosts. Off: only the engine and the conversation's selected connectors. Only an organization admin changes it",
  // The conversation's folders and agent-directory profile (src/gateway/settings/workspace.ts, directory.ts).
  "• `/workdir [path|none]` — Work folder: The folder this conversation's agent works in, mounted read-write into its container: an absolute path to an existing directory inside the allowed root, never one of the gateway's own trees. `none` goes back to the default gateway folder. Applies from the next message. Only an organization admin changes it",
  "• `/folders [add <path> [ro|rw]|remove <path>|none]` — Additional folders: Host folders mounted into this conversation's container beside its work folder, at the same paths, one per line as `rw <path>` or `ro <path>`. Change them with `add <path> [ro|rw]` (read-write unless the last word is ro), `remove <path>`, `none`, or the whole list (lines, or `;` separated; a bare path is read-write). Each must be an existing directory inside the allowed root, outside the gateway's own trees, and overlap neither the work folder nor another entry; at most 16. Another conversation's folder is allowed: this conversation's members then see its files, instructions and memory. Applies from the next message, which recreates the container. Only an organization admin changes it",
  "• `/drive [link|off]` — Google Drive folder: The Google Drive folder two-way-synced with this conversation's whole work folder (agent instructions, memory, secrets and anything in .driveignore stay local): a folder link (…/folders/<id>), an ?id=<id> link or a bare folder id; `off` unlinks it. Linking needs an Enterprise license, Drive sync switched on with a service-account key in Settings, and the folder shared with that account. Takes effect on the next sync. Only an organization admin changes it",
  "• `/agent-description <text>` — Agent description: What this conversation's agent is for, in a sentence or two (at most 600 characters): other conversations' agents find it with search_agents when they look for a specialist. `none` clears it. Whoever manages the conversation changes it",
  "• `/agent-examples <one; two; three>` — Agent examples: Example tasks this conversation's agent handles, shown with its directory entry: one per line, or separated by `;` on one line (at most 6, each at most 160 characters). `none` clears them. Whoever manages the conversation changes it",
  "• `/agent-hidden [on|off]` — Hidden from the agent directory: Keep this conversation's agent out of agent discovery (search_agents). It does not change who may use the conversation. Whoever manages the conversation changes it",
  // The VPN switch, whose value lives in the host VPN service (src/gateway/settings/vpn.ts).
  "• `/vpn [on|off]` — VPN: This conversation's isolated VPN service, with its automatic startup, on or off. An administrator imports its profile and prepares the service first; turning it on needs Network on and the VPN's channel secrets. A VPN that is starting is not connected yet. Nothing here configures profiles, routes or container rights. Whoever manages the conversation (in a direct message, its owner; in an older one, an organization admin) changes it",
  // A person's own settings, answered privately (src/gateway/my-command.ts).
  "• `/my` — your own settings, shown only to you: reminders, summaries, reply mentions, voice clips and your voice preferences; `/my reminders off` changes one. Type it after a mention, `@agent /my`, in the direct message too: it is not one of the app's Slack slash commands, so Slack refuses it bare",
];
// What the same change reworded in the guide, as [now, before].
const REMOVED_SLACK_LINE = "• `/update` — update the gateway to the latest version and restart (admin)";
const REWORDED_SLACK_TEXT = [
  // The queued-message merge option shipped after the original guide.
  ["• *Control a live run:* press Slack's native *Stop* button on the thread, send `@agent stop` in a channel thread (a bare `stop` needs no mention only in a DM), or react 🛑 to stop just that run. `/stop` at top level stops every active run in this channel. Another message sent while I work queues automatically. Use *Merge to previous queue* when offered to combine it with your previous waiting request, *Steer Conversation* to run that waiting request next, or *Cancel Request* to remove it. `/next <message>` also queues directly; no Add to Queue click is needed.\n",
    "• *Control a live run:* press Slack's native *Stop* button on the thread, send `@agent stop` in a channel thread (a bare `stop` needs no mention only in a DM), or react 🛑 to stop just that run. `/stop` at top level stops every active run in this channel. Another message sent while I work queues automatically. Use *Steer Conversation* to run that waiting request next, or *Cancel Request* to remove it. `/next <message>` also queues directly; no Add to Queue click is needed.\n"],
  ["• `/context [all]` — last input tokens and optional prompt breakdown", "• `/context` — token usage of the last turn"],
  // /mode is the settings definition's command now, and a channel's mode an organization admin's.
  ["• `/mode [read|worker|admin]` — Mode: What the agent may do here: Read-only (reads, asks before anything else), Worker (commands and file edits in the conversation's container) or Admin (every tool without asking, for organization admins; Worker for everyone else). An organization admin changes a channel's; a direct message's owner their own",
    "• `/mode [read|worker|admin]` — show or set this channel's base mode; `bash` is an alias for Worker. Managers may change Read-only/Worker; Admin requires an organization admin. Set Auto and Clean separately in Settings"],
  ["`/mode`, `/auto`, `/clean-mode` and `/network` show the conversation's mode and options (an organization admin changes them; a direct message's owner changes their own mode and Auto).",
    "`/mode` shows the channel's tool-access mode."],
  ["• `/model` — choose channel/thread scope, an enabled engine, model, and effort (access policy is set in Settings); `/model [channel] [harness] [model|default]` sets it by typing: this thread's pin, or with `channel` the conversation's default",
    "• `/model` — choose channel/thread scope, an enabled engine, model, and effort (access policy is set in Settings)"],
  // Audio and video have a configured transcription provider since 2026-12-21 (local Whisper or Gemini).
  ["Audio and video use the configured transcription provider. Start the message with `:tlocal` for Whisper or `:tcloud` for Gemini. With the local default, voice clips can fall back to a completed Slack transcript; if none exists, click *Generate transcript* and trigger me again.",
    "When enabled and installed, audio is transcribed locally with Whisper large-v3-turbo; otherwise I use a completed Slack transcript. If none exists, click *Generate transcript* and trigger me again."],
  // /compact names the harnesses from their adapters' supports.compact (agy-chat-wording).
  ["• `/compact` — compact this thread's history on harnesses that support it (Claude Code; Codex → use `/clear`)",
    "• `/compact` — compact this thread's history on engines that support it (Claude Code, including Qwen; Codex → use `/clear`)"],
  // The sentence naming the registered commands is built from Slack's one list of them
  // (src/slack/slash-commands.ts; test/slack-slash-commands.test.ts holds it to the manifest).
  // `/followups` and the words `my followups` were removed in 0.7.3 (`/pending` stays).
  ["• `/pending` — threads where I'm waiting on your decision (the bare word `pending` works too)",
    "• `/pending` — threads where I'm waiting on your decision (alias `/followups`; bare `pending` / `my followups` work too)"],
  [slackSlashCommandsGuide(),
    "The registered `/menu`, `/secrets`, `/model`, `/status`, and `/stop` Slack commands run at conversation top level without a mention."],
];

test("Slack answers every migrated thread command exactly as before the registry", async () => {
  const expected = fixture("slack-command-text-identity.json");
  const actual: Record<string, unknown> = {};
  for (const scenario of SLACK_COMMAND_CORPUS) {
    await setUser(scenario.user, { name: "Command User", approved: true, ...(scenario.admin ? { isAdmin: true } : {}) });
    const channel = `D_${scenario.id.toUpperCase().replace(/-/g, "_")}`;
    const entry = await upsertChannelEntry(channel, { name: scenario.id, type: "im", isDM: true });
    for (const [index, text] of scenario.texts.entries()) {
      if (index === 1 && scenario.engine) await patchChannelMeta(entry.slug, () => ({ engine: scenario.engine }));
      const posted = await slackSay(channel, scenario.user, nextTs(), text);
      actual[`${scenario.id} ${index} | ${text}`] = posted.map((message) => ({
        // The guide is compared on its own below: it gained the commands Slack gained.
        text: message.text === HELP_TEXT ? "<the Slack guide>" : String(message.text || ""), blocks: Array.isArray(message.blocks) ? message.blocks.length > 0 : false }));
    }
  }
  assert.deepEqual(Object.keys(actual), Object.keys(expected));
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key);
});

test("the Slack guide is the one it was, plus the commands Slack gained and the typed runtime grammar", () => {
  const lines = HELP_TEXT.split("\n");
  for (const line of NEW_SLACK_LINES) assert.equal(lines.filter((item) => item === line).length, 1, line);
  let before = lines.filter((line) => !NEW_SLACK_LINES.includes(line)).join("\n");
  for (const [now, was] of REWORDED_SLACK_TEXT) {
    assert.equal(before.split(now).length, 2, now);
    before = before.replace(now, was);
  }
  // The typed `/update` was removed in 0.7.3: an admin asks the agent (the `update_gateway` tool)
  // or uses the admin console. It was the last line of the list.
  assert.ok(!HELP_TEXT.includes("`/update`"));
  const stopLine = lines.find((line) => line.startsWith("• `/stop` — stop every active run"))!;
  assert.equal(before.split(stopLine).length, 2);
  before = before.replace(stopLine, `${stopLine}\n${REMOVED_SLACK_LINE}`);
  // sha256 of HELP_TEXT as src/slack/help.js spelled it out by hand before its command list was generated.
  assert.equal(createHash("sha256").update(before).digest("hex"), "f7dff5ad3c1cbbd5bd5128207c9f636e0aafdff6d17fff6d2067e9b924d54e50");
  assert.equal(slackCommandReplyText({ kind: "help", commands: COMMANDS.help("slack-pipeline") }), HELP_TEXT);
});

test("the Slack command list follows the registry: nothing it lacks, everything it has", () => {
  const served = COMMANDS.help("slack-pipeline");
  const list = (text: string) => text.slice(text.indexOf("*Commands* (this thread/channel)\n")).split("\n").slice(1);
  for (const command of served) assert.ok(list(HELP_TEXT).includes(command.line || ""), `/${command.name} is listed with its declared line`);
  // The registry's commands Slack does not serve have no registry line there: `/status` and
  // `/stop` on the list are Slack's own registered slash commands, worded as such.
  assert.deepEqual(served.map((command) => command.name).filter((name) => ["status", "stop"].includes(name)), []);
  // The typed runtime commands sit together, in the order they are declared.
  const at = (name: string) => list(HELP_TEXT).findIndex((line) => line.startsWith(`• \`/${name}`));
  assert.deepEqual([at("license") - at("model"), at("effort") - at("model"), at("harnesses") - at("model")], [1, 2, 3]);
  const without = list(slackHelpText(served.filter((command) => command.name !== "compact")));
  assert.ok(without.every((line) => !line.includes("`/compact`")), "a command Slack stops serving leaves the list");
  assert.equal(without.length, list(HELP_TEXT).length - 1);
  const gained = list(slackHelpText([...served, { name: "brandnew", summary: "a new command", line: null }]));
  assert.equal(gained.at(-1), "• `/brandnew` — a new command", "a served command with no slot is still listed");
});

test("Slack /tasks and /loop [status|stop] answer in the thread; a loop request stays a message", async () => {
  const user = "U_IDENTITY_TASKS", other = "U_IDENTITY_OTHER";
  await setUser(user, { name: "Command User", approved: true });
  const channel = "D_IDENTITY_TASKS";
  const entry = await upsertChannelEntry(channel, { name: "identity-tasks", type: "im", isDM: true });
  const texts = async (thread: string, text: string) => (await slackSay(channel, user, thread, text)).map((message) => String(message.text || "").replace(/next tick [^·]+ ·/g, "next tick <when> ·"));
  const controls = "Controls: `stop` (after my mention in a channel) or 🛑 stops this thread’s running and queued work and its loop; `/loop stop` ends only the loop; `/status` at conversation top level lists background jobs and schedules. Anyone who may talk here may stop the thread’s work, whoever asked for it.";
  const noLoop = "No loop is running in this thread. On Claude Code, ask for one in plain words (`keep checking the deploy every 5 minutes until it finishes`) or with `/loop 5m <task>`; each loop has a finite tick budget. Codex cannot pace a loop, so ask it for a schedule instead.";

  const idle = nextTs();
  assert.deepEqual(await texts(idle, "/context"), ["No activity in this thread yet — send a message first."]);
  assert.deepEqual(await texts(idle, "/tasks"), [["*Pending tasks in this thread*", "▶️ Running: nothing.", "⏳ Queued: nothing.", "🔁 Loop: none.", controls].join("\n")]);
  assert.deepEqual(await texts(idle, "/loop"), [noLoop]);
  assert.deepEqual(await texts(idle, "/LOOP status"), [noLoop]);
  assert.deepEqual(await texts(idle, "/loop stop"), ["No loop is running in this thread."]);

  // Another person's request holds the thread, the viewer's own waits behind it, a loop tick
  // waits too, and the thread has a pending loop.
  const busy = nextTs(), key = `${entry.slug}::${busy}`;
  const running = { aborted: false, controller: new AbortController(), authorId: other };
  const queued = { aborted: false, controller: new AbortController(), authorId: user };
  const tick = { aborted: false, controller: new AbortController(), authorId: user, loop: true, origin: "loop_tick" };
  await runQueue.acquire(key, running);
  const waiting = [runQueue.acquire(key, queued), runQueue.acquire(key, tick)];
  armLoop({ channelId: channel, slug: entry.slug, threadTs: busy, authorId: user, wakeup });
  const loopLine = "🔁 Loop (self-paced): next tick <when> · 24 ticks left · started by you — “watching the deploy”.";
  assert.deepEqual(await texts(busy, "/tasks"), [["*Pending tasks in this thread*", "▶️ Running: 1 request (including another person’s).", "⏳ Queued: 2 requests (yours).", loopLine, controls].join("\n")]);
  assert.deepEqual(await texts(busy, "/loop"), [`${loopLine}\nEnd it with \`/loop stop\` in this thread (after my mention in a channel); \`stop\` also ends it, with the thread’s other work.`]);
  // Only the loop ends: its pending tick durably and the tick in the queue; people's requests stay.
  assert.deepEqual(await texts(busy, "/loop stop"), ["🔁 Loop stopped — removed 1 pending loop tick; no further ticks are scheduled."]);
  assert.equal(threadLoops(channel, busy).length, 0);
  assert.deepEqual([running.aborted, queued.aborted, tick.aborted, tick.controller.signal.aborted], [false, false, true, true]);
  assert.deepEqual(await texts(busy, "/loop stop"), ["No loop is running in this thread."]);
  runQueue.release(key, running);
  await waiting[0]; runQueue.release(key, queued);
  await waiting[1]; runQueue.release(key, tick);

  // `/loop 5m <task>` asks the harness for its own loop: Slack's parser knows the name, and the
  // registry declines the tail, so the pipeline treats it as an ordinary message.
  assert.deepEqual(parseSlashCommand("/loop 5m check the deploy"), { cmd: "loop", arg: "5m check the deploy" });
  assert.equal(COMMANDS.declines({ name: "loop", arg: "5m check the deploy" }, "slack-pipeline"), true);
  assert.equal(COMMANDS.declines({ name: "loop", arg: "stop" }, "slack-pipeline"), false);
  // A command the Slack pipeline does not serve has no Slack wording; a typed runtime command reads "thread".
  assert.equal(slackCommandReplyText({ kind: "stopped", work: true, loops: 0, questionsCancelled: false }), null);
  assert.equal(slackCommandReplyText({ kind: "effort-saved", effort: "high" }), "Thread effort: high.");
  assert.equal(slackCommandReplyText({ kind: "model-picker" }), null, "the wizard is the answer; the pipeline opens it");
});
