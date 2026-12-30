// The thread commands declared once in the command registry (src/gateway/commands.ts): /clear,
// /stop (and /cancel), /context and /status. Each intake path — Slack's message pipeline, and
// the ingest Microsoft Teams and Google Chat share — reaches the same core handler and only
// renders the reply it returns. The reply texts below were recorded from each surface BEFORE the
// commands moved into the registry, so they pin the wording a person sees to the character.
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
// The Slack commands go through the real registration path: keep its work folders in the scratch dir.
process.env.CG_WORKSPACE_DIR = path.join(String(scratch), "workspaces");

const { setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { processMessageEvent, runQueue } = await import("../src/slack/message-pipeline.js");
const { parseSlashCommand } = await import("../src/slack/message-normalize.js");
const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
const { armLoop, threadLoops } = await import("../src/gateway/loops.js");
const { getSession, saveSession } = await import("../src/gateway/sessions.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { ALREADY_FINISHED, claimFinish } = await import("../src/gateway/thread-turn-queue.ts");
type TurnHandle = import("../src/gateway/thread-turn-queue.ts").TurnHandle;
const { recordSessionContext } = await import("../src/gateway/session-context.ts");
const { createQuestion, getQuestion } = await import("../src/gateway/questions.js");

type Posted = { channel?: string; thread_ts?: string; text?: string };
const wakeup = { kind: "loop_wakeup", mode: "dynamic", delaySeconds: 300, prompt: "check the deploy", reason: "watching the deploy", noop: false };
const STATUS_IDLE = "Harness: Claude Code; model: engine default; effort: engine default. Idle.";
const STATUS_BUSY = "Harness: Claude Code; model: engine default; effort: engine default. 1 active/queued request(s).";
const LOOP_STOPPED = "🔁 Loop stopped — removed 1 pending loop tick; no further ticks are scheduled.";

// ── Slack ─────────────────────────────────────────────────────────────────────────────────────
const SLACK_USER = "U_SHARED_CMD";
await setUser(SLACK_USER, { name: "Command User", approved: true });

function fakeSlack() {
  const posted: Posted[] = [];
  let seq = 0;
  const ok = async () => ({ ok: true });
  const client = {
    posted,
    chat: { postMessage: async (message: Posted) => { posted.push(message); return { ok: true, ts: `bot.${++seq}` }; }, update: ok, postEphemeral: ok },
    users: {
      info: async ({ user }: { user: string }) => ({ user: { id: user, real_name: "Command User" } }),
      list: async () => ({ members: [{ id: SLACK_USER, real_name: "Command User" }], response_metadata: {} }),
    },
    conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [], response_metadata: {} }) },
    apiCall: ok,
    chatStream: ({ channel, thread_ts }: Posted) => {
      let streamed = "";
      return {
        ts: `stream.${++seq}`,
        append: async ({ markdown_text = "" }) => { streamed += markdown_text; },
        stop: async ({ markdown_text = "" } = {}) => { posted.push({ channel, thread_ts, text: streamed + markdown_text }); return { ok: true }; },
      };
    },
  };
  return client;
}
let slackTs = 7000;
const nextTs = () => `${++slackTs}.000`;
async function slackSay(channel: string, thread: string, text: string) {
  const client = fakeSlack();
  await processMessageEvent({ type: "message", channel, channel_type: "im", user: SLACK_USER, text, thread_ts: thread, ts: nextTs() }, client, { botUserId: "U_BOT", teamId: "T_SHARED_CMD" });
  return client.posted.map((message) => String(message.text || ""));
}

test("Slack /clear answers with its own wording, through the registry", async (t) => {
  const dispatched = t.mock.method(COMMANDS, "dispatch");
  const channel = "D_SHARED_CLEAR";
  const entry = await upsertChannelEntry(channel, { name: "shared-clear", type: "im", isDM: true });

  // Idle thread.
  const idle = nextTs();
  await saveSession(entry.slug, idle, "idle-session", "claude");
  assert.deepEqual(await slackSay(channel, idle, "/clear"), ["🧹 Cleared — this thread will start a fresh session on your next message."]);
  assert.equal(await getSession(entry.slug, idle), "");

  // A live run and a loop in the thread.
  const busy = nextTs();
  const handle = { aborted: false, controller: new AbortController(), authorId: SLACK_USER };
  await runQueue.acquire(`${entry.slug}::${busy}`, handle);
  armLoop({ channelId: channel, slug: entry.slug, threadTs: busy, authorId: SLACK_USER, wakeup });
  assert.deepEqual(await slackSay(channel, busy, "/CLEAR now"),
    ["🧹 Cleared — stopped the in-flight run and this thread will start a fresh session on your next message. The thread's loop was stopped too."]);
  assert.equal(handle.aborted, true);
  assert.equal(threadLoops(channel, busy).length, 0);
  runQueue.release(`${entry.slug}::${busy}`, handle);

  assert.equal(dispatched.mock.callCount(), 2);
  assert.deepEqual(dispatched.mock.calls.map((call) => [call.arguments[0].name, call.arguments[1].intake]), [["clear", "slack-pipeline"], ["clear", "slack-pipeline"]]);
});

test("Slack /clear still cancels the thread's pending questions and says so, in its own words", async () => {
  const channel = "D_SHARED_CLEAR_Q";
  const entry = await upsertChannelEntry(channel, { name: "shared-clear-q", type: "im", isDM: true });
  const thread = nextTs();
  const question = createQuestion({ channelId: channel, threadKey: thread, authorId: SLACK_USER, slug: entry.slug, isDM: true },
    { title: "Plan", questions: [{ id: "next", prompt: "What next?", type: "text" }] });
  assert.deepEqual(await slackSay(channel, thread, "/clear"),
    ["🧹 Cleared — this thread will start a fresh session on your next message. Pending questions were cancelled too."]);
  assert.equal(getQuestion(question.id).status, "cancelled");
  // Nothing left to cancel: the note is gone.
  assert.deepEqual(await slackSay(channel, thread, "/clear"), ["🧹 Cleared — this thread will start a fresh session on your next message."]);
});

test("Slack /context reports the thread's last turn, and /clear forgets it", async (t) => {
  const dispatched = t.mock.method(COMMANDS, "dispatch");
  const channel = "D_SHARED_CONTEXT";
  const entry = await upsertChannelEntry(channel, { name: "shared-context", type: "im", isDM: true });
  const thread = nextTs();
  assert.deepEqual(await slackSay(channel, thread, "/context"), ["No activity in this thread yet — send a message first."]);

  // The figure a delivered turn records, with and without a reported window.
  recordSessionContext(channel, thread, { contextTokens: 42_000, contextWindow: 200_000, model: "claude-test" });
  assert.deepEqual(await slackSay(channel, thread, "/context"), [`🧠 Context: ~${(42_000).toLocaleString()} tokens (21% of ${(200_000).toLocaleString()}) · model claude-test`]);
  recordSessionContext(channel, thread, { contextTokens: 1_234 });
  assert.deepEqual(await slackSay(channel, thread, "/context"), [`🧠 Context: ~${(1_234).toLocaleString()} tokens (window not reported by the harness)`]);

  await slackSay(channel, thread, "/clear");
  assert.deepEqual(await slackSay(channel, thread, "/context"), ["No activity in this thread yet — send a message first."]);
  assert.equal(await getSession(entry.slug, thread), "");
  assert.deepEqual(dispatched.mock.calls.map((call) => call.arguments[0].name), ["context", "context", "context", "clear", "context"]);
});

test("Slack serves the thread commands it has, /license and /effort among them: a typed /stop or /status is not one", () => {
  assert.deepEqual(COMMANDS.served("slack-pipeline"), ["help", "tasks", "context", "compact", "loop", "btw", "goal", "persistent", "doctor", "memory", "usage", "mcp", "skills", "rewind", "plan", "learn", "clear", "model", "license", "effort", "harnesses", "resume", "menu", "delete", "clean", "mode", "auto", "clean-mode", "network", "workdir", "folders", "drive", "agent-description", "agent-examples", "agent-hidden", "vpn"]);
  for (const text of ["/stop", "/cancel", "/status"]) assert.equal(parseSlashCommand(text), null, text);
  // Every name the registry serves on Slack is a command to Slack's own reader, never a prompt.
  // A message-stage command (`/clean`) is read from the request after its directives instead.
  for (const name of COMMANDS.served("slack-pipeline")) assert.equal(parseSlashCommand(`/${name}`)?.cmd, COMMANDS.get(name)?.message ? undefined : name, name);
  assert.deepEqual(parseSlashCommand("/license any"), { cmd: "license", arg: "any" });
  assert.deepEqual(parseSlashCommand("/effort channel high"), { cmd: "effort", arg: "channel high" });
});

// ── Microsoft Teams and Google Chat (the shared ingest) ───────────────────────────────────────
for (const [label, channel] of [["Microsoft Teams", "teams:19:sharedcmd@thread.v2"], ["Google Chat", "googlechat:spaces/SHAREDCMD"]] as const) {
  const slug = `sharedcmd-${label.toLowerCase().replace(/\s+/g, "-")}`;
  const deferred = () => { let resolve = () => {}; const promise = new Promise<void>((done) => { resolve = done; }); return { promise, resolve }; };
  const harness = () => {
    const controls = createConversationControls();
    const replies: string[] = [];
    const reply = async (text: string) => { replies.push(text); };
    const input = (text: string, sessionKey: string, extra: Record<string, unknown> = {}) => ({
      message: { conversationId: channel, userId: "29:participant", text, trigger: "message", ...extra }, sessionKey, slug, meta: { engine: "claude" }, authorIsAdmin: false, reply });
    const command = (text: string, sessionKey: string, extra: Record<string, unknown> = {}) => controls.command(input(text, sessionKey, extra));
    // A request that runs until it is stopped.
    const occupy = async (sessionKey: string) => {
      const started = deferred();
      const done = controls.execute({ message: { conversationId: channel, userId: "29:author" }, sessionKey, queued: async () => {},
        work: async (signal: AbortSignal) => { started.resolve(); await new Promise((stop) => signal.addEventListener("abort", stop, { once: true })); } });
      await started.promise;
      return { done };
    };
    // A request that outlives its stop until the test lets it end.
    const linger = async (sessionKey: string) => {
      const started = deferred(), finish = deferred();
      const done = controls.execute({ message: { conversationId: channel, userId: "29:author" }, sessionKey, queued: async () => {},
        work: async () => { started.resolve(); await finish.promise; } });
      await started.promise;
      return { done, finish: finish.resolve };
    };
    return { controls, replies, command, occupy, linger, input };
  };

  test(`${label} /stop and /cancel answer with the session wording, through the registry`, async (t) => {
    const dispatched = t.mock.method(COMMANDS, "dispatch");
    const { replies, command, occupy } = harness();
    assert.equal(await command("/stop", "stop-idle"), true);
    assert.equal(replies.at(-1), "No active work in this session.");

    for (const text of ["/stop", "/CANCEL please"]) {
      const running = await occupy("stop-busy");
      assert.equal(await command(text, "stop-busy"), true);
      assert.equal(replies.at(-1), "Stop requested for this session’s active and queued work.", text);
      await running.done;
    }

    armLoop({ channelId: channel, slug, threadTs: "stop-loop", authorId: "29:author", wakeup });
    await command("/stop", "stop-loop");
    assert.equal(replies.at(-1), LOOP_STOPPED);

    const running = await occupy("stop-both");
    armLoop({ channelId: channel, slug, threadTs: "stop-both", authorId: "29:author", wakeup });
    await command("/cancel", "stop-both");
    assert.equal(replies.at(-1), `Stop requested for this session’s active and queued work. ${LOOP_STOPPED}`);
    await running.done;

    // The 🛑 reaction is the same stop; any other reaction's quoted text is never a command.
    const reacted = await occupy("stop-reaction");
    assert.equal(await command("/clear", "stop-reaction", { trigger: "reaction", reactionAction: "stop" }), true);
    assert.equal(replies.at(-1), "Stop requested for this session’s active and queued work.");
    await reacted.done;
    assert.equal(await command("/stop", "stop-reaction", { trigger: "reaction", reactionAction: "ack" }), false);

    assert.deepEqual(dispatched.mock.calls.map((call) => [call.arguments[0].name, call.arguments[1].intake]),
      [["stop", "platform-ingest"], ["stop", "platform-ingest"], ["cancel", "platform-ingest"], ["stop", "platform-ingest"], ["cancel", "platform-ingest"], ["stop", "platform-ingest"]]);
  });

  // A stop that arrives once the running request's answer is going out (the answer claimed on its
  // queue handle, gateway/thread-turn-queue.ts claimFinish) stops nothing and says so.
  test(`${label} /stop after the answer was claimed says the request had finished, never stopped`, async () => {
    const { controls, replies, command } = harness();
    const claimed = deferred(), finish = deferred();
    let aborted = false;
    const done = controls.execute({ message: { conversationId: channel, userId: "29:author" }, sessionKey: "stop-finished", queued: async () => {},
      work: async (signal: AbortSignal, _note: unknown, handle: TurnHandle) => {
        assert.equal(claimFinish(handle), true);
        claimed.resolve();
        await finish.promise;
        aborted = signal.aborted || handle.aborted === true;
      } });
    await claimed.promise;
    assert.equal(await command("/stop", "stop-finished"), true);
    assert.equal(replies.at(-1), ALREADY_FINISHED);
    finish.resolve();
    await done;
    assert.equal(aborted, false, "the finished request was left alone");
  });

  test(`${label} /clear answers with the session wording, through the registry`, async (t) => {
    const dispatched = t.mock.method(COMMANDS, "dispatch");
    const { replies, command, linger } = harness();
    await saveSession(slug, "clear-idle", "before", "claude");
    assert.equal(await command("/clear", "clear-idle"), true);
    assert.deepEqual(replies, ["Clearing this session; waiting for its active work to stop…", "Session cleared. Your next message in this session starts fresh."]);
    assert.equal(await getSession(slug, "clear-idle"), "");

    replies.length = 0;
    const running = await linger("clear-busy");
    armLoop({ channelId: channel, slug, threadTs: "clear-busy", authorId: "29:author", wakeup });
    recordSessionContext(channel, "clear-busy", { contextTokens: 9_000, contextWindow: 200_000 });
    const clearing = command("/clear", "clear-busy");
    // A second /clear, and a /stop, while the first one waits for the work to end.
    await new Promise((resolve) => setImmediate(resolve));
    await command("/clear", "clear-busy");
    await command("/stop", "clear-busy");
    running.finish();
    await Promise.all([running.done, clearing]);
    assert.deepEqual(replies, ["Clearing this session; waiting for its active work to stop…", "This session is already being cleared.", "This session is already being cleared.",
      "Session cleared. Your next message in this session starts fresh. Its loop was stopped too."]);
    assert.equal(threadLoops(channel, "clear-busy").length, 0);
    // The cleared session's context figure went with it.
    const after: string[] = [];
    await harness().controls.command({ ...harness().input("/context", "clear-busy"), reply: async (text: string) => { after.push(text); } });
    assert.deepEqual(after, ["No context figure for this session yet. Send a request first; the figure is kept until the gateway restarts."]);
    assert.deepEqual(dispatched.mock.calls.map((call) => call.arguments[0].name), ["clear", "clear", "clear", "stop", "context"]);
  });

  test(`${label} /stop, /cancel and /clear cancel the session's pending question forms once, in the registry's sequence`, async (t) => {
    const dispatched = t.mock.method(COMMANDS, "dispatch");
    const { controls, replies, input, occupy } = harness();
    const settled: string[][] = [];
    const settleQuestions = async (records: { id: string }[]) => { settled.push(records.map((record) => record.id)); };
    const command = (text: string, sessionKey: string) => (controls.command as unknown as (options: Record<string, unknown>) => Promise<boolean>)({ ...input(text, sessionKey), settleQuestions });
    const ask = (sessionKey: string, title = "Plan") => createQuestion({ channelId: channel, threadKey: sessionKey, authorId: "29:author", slug, isDM: false },
      { title, questions: [{ id: "next", prompt: "What next?", type: "text" }] });
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    // Only a form is waiting: it is cancelled, its card is handed over for replacement, once.
    for (const text of ["/stop", "/cancel"]) {
      const question = ask(`q-${text}`), elsewhere = ask(`q-other-${text}`);
      assert.equal(await command(text, `q-${text}`), true);
      assert.equal(replies.at(-1), "Pending questions were cancelled.", text);
      assert.equal(getQuestion(question.id).status, "cancelled");
      assert.equal(getQuestion(elsewhere.id).status, "pending", "another session's form is not this session's");
      await flush();
      assert.deepEqual(settled.splice(0), [[question.id]], "the cancelled card is replaced exactly once");
      // A second stop finds nothing: no second cancel, no second replacement.
      await command(text, `q-${text}`);
      assert.equal(replies.at(-1), "No active work in this session.");
      await flush();
      assert.deepEqual(settled, []);
    }

    // A running request and a form: both stop, and the answer names both.
    const running = await occupy("q-busy");
    const busy = ask("q-busy");
    await command("/stop", "q-busy");
    assert.equal(replies.at(-1), "Stop requested for this session’s active and queued work. Pending questions were cancelled too.");
    assert.equal(getQuestion(busy.id).status, "cancelled");
    await running.done;
    await flush();
    assert.deepEqual(settled.splice(0), [[busy.id]]);

    // /clear cancels them in the same step.
    const cleared = ask("q-clear");
    replies.length = 0;
    await command("/clear", "q-clear");
    assert.deepEqual(replies, ["Clearing this session; waiting for its active work to stop…", "Session cleared. Your next message in this session starts fresh. Pending questions were cancelled too."]);
    assert.equal(getQuestion(cleared.id).status, "cancelled");
    await flush();
    assert.deepEqual(settled.splice(0), [[cleared.id]]);

    // /status and /context are answered by the same registry and cancel nothing.
    const kept = ask("q-kept");
    await command("/status", "q-kept");
    await command("/context", "q-kept");
    await flush();
    assert.equal(getQuestion(kept.id).status, "pending");
    assert.deepEqual(settled, []);
    assert.ok(dispatched.mock.calls.every((call) => call.arguments[1].intake === "platform-ingest"));
    assert.deepEqual(dispatched.mock.calls.map((call) => call.arguments[0].name), ["stop", "stop", "cancel", "cancel", "stop", "clear", "status", "context"]);
  });

  test(`${label} /status reports the session's runtime, through the registry`, async (t) => {
    const dispatched = t.mock.method(COMMANDS, "dispatch");
    const { replies, command, occupy } = harness();
    assert.equal(await command("/status", "status-idle"), true);
    assert.equal(replies.at(-1), STATUS_IDLE);
    const running = await occupy("status-busy");
    await command("/STATUS please", "status-busy");
    assert.equal(replies.at(-1), STATUS_BUSY);
    await command("/stop", "status-busy");
    await running.done;
    assert.deepEqual(dispatched.mock.calls.map((call) => call.arguments[0].name), ["status", "status", "stop"]);
  });

  test(`${label} /context reports this session's last turn, through the registry`, async (t) => {
    const dispatched = t.mock.method(COMMANDS, "dispatch");
    const { replies, command: run } = harness();
    assert.equal(await run("/context", "ctx"), true);
    assert.equal(replies.at(-1), "No context figure for this session yet. Send a request first; the figure is kept until the gateway restarts.");
    recordSessionContext(channel, "ctx", { contextTokens: 42_000, contextWindow: 200_000, model: "claude-test" });
    await run("/Context now", "ctx");
    assert.equal(replies.at(-1), "🧠 Context: ~42,000 tokens (21% of 200,000) · model claude-test. Use /compact on Claude Code to shrink it, or /clear to start fresh.");
    recordSessionContext(channel, "ctx-bare", { contextTokens: 1_234 });
    await run("/context", "ctx-bare");
    assert.equal(replies.at(-1), "🧠 Context: ~1,234 tokens (window not reported by the harness). Use /compact on Claude Code to shrink it, or /clear to start fresh.");
    assert.equal(await run("/context", "ctx", { trigger: "reaction" }), false, "reaction content is never a command");
    assert.deepEqual(dispatched.mock.calls.map((call) => [call.arguments[0].name, call.arguments[1].intake]),
      [["context", "platform-ingest"], ["context", "platform-ingest"], ["context", "platform-ingest"]]);
  });
}
