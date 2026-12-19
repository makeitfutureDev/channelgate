// Every typed in-thread command on Slack, through the real message pipeline: the text a person
// sends, what the gateway answers and WHERE (a reply in the thread, a private ephemeral reply, a
// card, or nothing), and whether the text reaches the engine instead. Recorded against the
// pipeline before the command handling moved out of it (src/slack/turn/in-thread-commands.ts), so
// it pins what each command says and where, and the order commands are recognized in: `stop`
// before the registry, `/next` before a directive, a declined `/loop 5m <task>` as a prompt.
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_WORKSPACE_DIR = path.join(String(scratch), "workspaces");

const { useFakeRuntime, createFakeRuntimeBackend } = await import("./runtime-fake.js");
const backend = createFakeRuntimeBackend();
const prompts: string[] = [];
backend.spawn = (_target: unknown, spec: { args: string[] }) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
  });
  const prompt = spec.args[spec.args.indexOf("-p") + 1];
  prompts.push(prompt);
  const id = spec.args.includes("-r") ? spec.args[spec.args.indexOf("-r") + 1] : spec.args[spec.args.indexOf("--session-id") + 1];
  queueMicrotask(() => {
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "engine answered", session_id: id, usage: { input_tokens: 3, output_tokens: 2 } }) + "\n");
    child.emit("close", 0, null);
  });
  return child;
};
await useFakeRuntime(backend);

const { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { processMessageEvent, runQueue } = await import("../src/slack/message-pipeline.js");
const { listActiveRuns } = await import("../src/gateway/active-runs.js");
const { shutdownPool } = await import("../src/engines/session-pool.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { setThreadClean } = await import("../src/gateway/thread-engine.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { slackHelpText } = await import("../src/slack/help.js");

saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0, composioMode: "personal" });
const BOT = "UITCBOT";
const ANA = "U_ITC_ANA";
const ADMIN = "U_ITC_ADMIN";
await setUser(ANA, { name: "Ana Commands", approved: true });
await setUser(ADMIN, { name: "Admin Commands", approved: true, isAdmin: true });
test.after(() => shutdownPool());

type Message = { channel?: string; thread_ts?: string; text?: string; blocks?: unknown[]; user?: string };
// Where an answer went: "thread" a normal reply in the asker's thread, "ephemeral" a private one,
// "card" a reply carrying blocks, "engine" the text started a turn (its prompt is recorded).
type Lane = "thread" | "ephemeral" | "card" | "engine" | "none";
type Outcome = { lane: Lane; text: string; prompt: string; queued: number; durable: number };

let seq = 0;
type Setup = (at: { slug: string; threadKey: string }) => Promise<unknown>;
async function send(text: string, { user = ANA, engine = "claude", topLevel = false, session = false, setup = null as Setup | null } = {}): Promise<Outcome> {
  const channelId = `C_ITC_${++seq}`;
  const info = { name: `itc-room-${seq}`, type: "channel", isDM: false };
  const entry = await upsertChannelEntry(channelId, info);
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, ...info, platform: undefined }), engine, access: "approved", template: "custom" });
  const posts: Message[] = [], ephemerals: Message[] = [];
  const ok = async () => ({ ok: true });
  const client = {
    chat: {
      postMessage: async (message: Message) => { posts.push(message); return { ok: true, ts: `bot.${posts.length}`, channel: message.channel }; },
      postEphemeral: async (message: Message) => { ephemerals.push(message); return { ok: true, message_ts: "eph.1" }; },
      update: ok, delete: ok,
      getPermalink: async ({ channel, message_ts }: { channel: string; message_ts: string }) => ({ ok: true, permalink: `https://example.slack.com/archives/${channel}/p${String(message_ts).replace(".", "")}` }),
    },
    apiCall: ok,
    auth: { test: async () => ({ ok: true, user_id: BOT, bot_id: "B1" }) },
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, real_name: "Command Person" } }), list: async () => ({ members: [] }) },
    conversations: {
      info: async () => ({ channel: { id: channelId, name: info.name, is_channel: true, is_member: true } }),
      replies: async () => ({ messages: [], response_metadata: {} }), history: async () => ({ messages: [] }),
      members: async () => ({ members: [ANA, ADMIN], response_metadata: {} }),
    },
    chatStream: () => ({ ts: "stream.1", append: ok, stop: ok }),
  };
  const ts = `${8000 + seq}.000100`;
  if (session) await saveSession(entry.slug, ts, `itc-session-${seq}`, engine, undefined, JSON.stringify({ backend: "container", scope: "project", history: "channel-v1" }));
  await setup?.({ slug: entry.slug, threadKey: ts });
  const before = prompts.length;
  await processMessageEvent({ type: "message", channel: channelId, channel_type: "channel", user, text: `<@${BOT}> ${text}`, ts,
    ...(topLevel ? {} : { thread_ts: ts }) }, client, { botUserId: BOT, teamId: "T_ITC" });
  const ran = prompts.slice(before);
  const runKey = `${entry.slug}::${ts}`;
  const base = { queued: runQueue.count(runKey), durable: listActiveRuns().filter((row: { slug: string }) => row.slug === entry.slug).length };
  if (ran.length) return { lane: "engine", text: "", prompt: ran.join("\n"), ...base };
  for (const message of [...posts, ...ephemerals]) assert.equal(message.thread_ts, ts, `the answer to ${text} stays in its thread`);
  if (ephemerals.length) {
    assert.equal(posts.length, 0, `${text}: nothing shared beside the private answer`);
    assert.equal(ephemerals[0].user, user);
    return { lane: "ephemeral", text: ephemerals.map((m) => m.text).join("\n"), prompt: "", ...base };
  }
  if (!posts.length) return { lane: "none", text: "", prompt: "", ...base };
  return { lane: posts.some((m) => Array.isArray(m.blocks) && m.blocks.length) ? "card" : "thread", text: posts.map((m) => m.text).join("\n"), prompt: "", ...base };
}

// [typed text, options, lane, the reply text (exact string) or a pattern, for "engine" the prompt pattern]
type Row = [string, { user?: string; engine?: string; topLevel?: boolean; session?: boolean; setup?: Setup }, Lane, string | RegExp];
// The text the engine receives ends with the typed request, after the gateway's own preamble.
const asked = (text: string) => new RegExp(`\\n\\n${text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`);
const NOTHING_RUNNING = "Nothing is running in this thread right now.";
const PENDING_EMPTY = "✅ Nothing pending — I'm not waiting on your decision in any thread.";
const TABLE: Row[] = [
  ["/goal status", {}, "thread", /No running goal/],
  ["/goal verify the release", {}, "engine", /^(?:\/goal |\[Explicit goal request)/],
  ["/plan split this file", {}, "engine", /^\[Read-only review/],
  ["/doctor prompt-audit", {}, "engine", /conflicting or outdated rules/],
  ["/learn", {}, "engine", /reusable lessons/],
  ["/context all", {}, "thread", /Runtime/],
  ["/doctor", {}, "thread", /No changes are applied/],
  ["/memory", {}, "thread", /Channel memory/],
  ["/skills", {}, "thread", /skill inventory/],
  ["/mcp", {}, "thread", /MCP inventory/],
  ["/rewind", {}, "thread", /No recent checkpoints/],
  ["/btw what happened?", {}, "thread", /no conversation in this thread/i],
  // Stop words, before anything else (and never queued behind the turn they stop).
  ["stop", {}, "thread", NOTHING_RUNNING],
  ["Cancel!", {}, "thread", NOTHING_RUNNING],
  ["please stop", {}, "thread", NOTHING_RUNNING],
  ["stop active", {}, "thread", NOTHING_RUNNING],
  ["/stop active", {}, "thread", NOTHING_RUNNING],
  // The caller's own follow-ups, typed as a word.
  ["pending", {}, "thread", PENDING_EMPTY],
  // `/followups` and the words `followups`, `follow-ups`, `my followups`, `my follow-ups` were
  // removed in 0.7.3 (use `/pending`): ordinary text for the agent.
  ["my followups", {}, "engine", asked("my followups")],
  ["follow-ups", {}, "engine", asked("follow-ups")],
  // The personal commands every chat system shares: private in a channel thread.
  ["/home", {}, "ephemeral", /Your ChannelGate home/],
  ["/dashboard", {}, "ephemeral", "The Activity dashboard is not available on this gateway right now. An administrator can check its Public URL and this chat system's connection."],
  ["/call", {}, "ephemeral", "Voice calls are not enabled on this gateway. Ask an administrator to turn them on under Settings → Voice calls."],
  ["/my", {}, "ephemeral", /^⚙️ \*Your own settings\* \(yours only, in every conversation\):\n/],
  // The registry's commands, worded by command-replies.ts.
  ["/help", {}, "thread", slackHelpText(COMMANDS.help("slack-pipeline"))],
  ["/HELP", {}, "thread", slackHelpText(COMMANDS.help("slack-pipeline"))],
  ["/clear", {}, "thread", "🧹 Cleared — this thread will start a fresh session on your next message."],
  ["/context", {}, "thread", "No activity in this thread yet — send a message first."],
  ["/tasks", {}, "thread", /^\*Pending tasks in this thread\*\n▶️ Running: nothing\.\n⏳ Queued: nothing\.\n🔁 Loop: none\./],
  ["/loop", {}, "thread", /^No loop is running in this thread\. On Claude Code/],
  ["/loop status", {}, "thread", /^No loop is running in this thread\. On Claude Code/],
  ["/loop stop", {}, "thread", "No loop is running in this thread."],
  ["/harnesses", {}, "thread", "Approved here: every harness and license (no restriction).\nOnly an organization admin can change this list."],
  ["/model", {}, "card", "Change the model: pick scope, then harness (Claude Code / Codex), then model, then effort."],
  ["/license", {}, "thread", "License selection: Claude Code. Claude Code has a single license here, so there is nothing to choose."],
  ["/effort", {}, "thread", /^Effort: engine default\. Available: /],
  ["/mode", {}, "thread", /^Mode: Read-only\. Change it with \/mode \[read\|worker\|admin\]\.\n/],
  // Compaction: the thread's engine decides; Codex answers, Claude Code receives the command.
  ["/compact", { engine: "codex" }, "thread", "Codex doesn't support `/compact` — use `/clear` to start fresh, or open a new thread."],
  ["/Compact keep x", { session: true }, "engine", /^\/compact keep x$/],
  // Slack's own commands.
  ["/fork", {}, "thread", "Use `/fork [:model-shortcut] <new message>` inside a thread with a Claude or Codex session."],
  ["/fork try another way", {}, "thread", "This thread needs a completed Claude or Codex turn before it can be forked."],
  ["/menu", {}, "card", "Channel menu: Files, Variables, Settings, Dashboard"],
  ["/menu with words after it", {}, "card", "Channel menu: Files, Variables, Settings, Dashboard"],
  ["/delete", {}, "thread", "Only admins can use `/delete`."],
  ["/delete", { user: ADMIN }, "none", ""],
  ["/delete", { user: ADMIN, topLevel: true }, "thread", "`/delete` works inside a thread — run it as a reply in the thread you want wiped."],
  ["/files", {}, "thread", "The /files command has been removed. Use the 📂 button on a reply or the Browse channel files message shortcut."],
  ["/resume", {}, "thread", "No session in this thread yet — send a message first. To continue an existing session here, use `/resume <command or session id>`."],
  ["/resume not a session", {}, "thread", "I couldn't find a session id in that. Paste the command from Settings → Resume Session, or just the id:\n```/resume cd \"/path/to/folder\" && claude --resume <session-id>```"],
  ["/resume abcdef12-aaaa-4bbb-8ccc-123456789abc", { setup: ({ slug, threadKey }) => setThreadClean(slug, threadKey, true) }, "thread",
    "This thread is running `/clean`, so it can only continue a session built the same way. Send `/clean off` first if you want to adopt an existing session here."],
  ["/pending", {}, "thread", PENDING_EMPTY],
  ["/followups", {}, "engine", asked("/followups")],
  ["/engine", {}, "thread", "`/engine` was removed — `/model` now does it all: scope (channel or just this thread) → harness (Claude/Codex) → model → effort."],
  // The typed /update was removed in 0.7.3: the text is an ordinary request (an admin's agent has
  // the update_gateway tool; the admin console has the update controls).
  ["/update", {}, "engine", asked("/update")],
  // /next: an explicit queue alias, read before directives; what follows is a prompt, never re-read as a command.
  ["/next", {}, "thread", "Add the task after `/next` — e.g. `/next summarize the thread once you're done`."],
  ["/next stop", {}, "engine", asked("stop")],
  ["/next /help", {}, "engine", asked("/help")],
  ["/next codex", {}, "thread", "✅ This thread now uses *Codex*. What would you like me to do?"],
  // /sudo is read before every other command, and only an admin may use it.
  ["/sudo status", {}, "thread", "Only organization admins can use `/sudo`."],
  ["/sudo status", { user: ADMIN }, "thread", "Sudo is OFF for this thread. Runs use the channel's normal container runtime."],
  // Not commands on Slack's pipeline: they reach the engine as text.
  ["/loop 5m check the deploy", {}, "engine", asked("/loop 5m check the deploy")],
  ["/status", {}, "engine", asked("/status")],
  ["stop the presses tomorrow", {}, "engine", asked("stop the presses tomorrow")],
  ["hello there", {}, "engine", asked("hello there")],
];

for (const [typed, options, lane, expected] of TABLE) {
  test(`Slack in-thread: ${JSON.stringify(typed)}${options.user === ADMIN ? " (admin)" : ""}${options.engine ? ` on ${options.engine}` : ""}${options.topLevel ? " at top level" : ""} → ${lane}`, async () => {
    const outcome = await send(typed, options);
    if (process.env.ITC_PRINT) console.log(JSON.stringify({ typed, ...outcome }));
    assert.equal(outcome.lane, lane);
    const seen = lane === "engine" ? outcome.prompt : outcome.text;
    if (typeof expected === "string") assert.equal(seen, expected);
    else assert.match(seen, expected);
    // A command is answered at once: nothing is left queued or recorded as durable work.
    assert.equal(outcome.queued, 0);
    assert.equal(outcome.durable, 0);
  });
}

test("Slack in-thread: the registry reads the characters typed, not Slack's entities, and gets this thread's lane", async (t) => {
  const dispatched = t.mock.method(COMMANDS, "dispatch");
  const outcome = await send("/model a&amp;b &lt;c&gt;");
  assert.equal(outcome.lane, "thread");
  assert.equal(dispatched.mock.callCount(), 1);
  const [invocation, ctx] = dispatched.mock.calls[0].arguments as unknown as [{ name: string; arg: string }, { intake: string; actor: string; nativeRuntimePicker: boolean; lane: { workCount: () => Promise<number> } }];
  assert.deepEqual(invocation, { name: "model", arg: "a&b <c>" });
  assert.equal(ctx.intake, "slack-pipeline");
  assert.equal(ctx.actor, ANA);
  assert.equal(ctx.nativeRuntimePicker, true);
  assert.equal(await ctx.lane.workCount(), 0, "the lane of the asker's own thread");
});
