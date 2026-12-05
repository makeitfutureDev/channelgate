// The turn lifecycle, characterized: for a matrix of turns on Slack and on Google Chat (the
// surface Teams shares its turn with) this file records what a person, the Audit feed and the
// usage ledger can observe, in order, and compares it with the trace recorded BEFORE the two
// lifecycles were moved behind src/gateway/turn-lifecycle.ts
// (test/fixtures/turn-lifecycle-traces.json). A refactor of the lifecycle must leave every trace
// as it is; `UPDATE_TURN_TRACES=1` rewrites the file for a deliberate behaviour change.
//
// Slack runs the real pipeline against the stub CLIs; Google Chat runs the real transport, durable
// inbox, controls and ingest over a recording connector and a held run. The forced-exit cases come
// last: the exit phase is a process-wide flag that never clears.
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scratch = String(ensureTestEnv());
process.env.CG_TRANSIENT_RETRY_DELAY_MS = "40";
delete process.env.CG_TRANSIENT_RETRY_ATTEMPTS;
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";

const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const { listActiveRuns } = await import("../src/gateway/active-runs.js");
const { readSessionContext } = await import("../src/gateway/session-context.ts");
const { resetEngineCooldowns } = await import("../src/gateway/run.js");
const { performShutdown, isForceStopping } = await import("../src/gateway/shutdown.js");
const slackPipeline = await import("../src/slack/message-pipeline.js");
const { BUSY_THREAD_STEER_ACTION, handleBusyThreadChoice } = await import("../src/slack/busy-thread-choice.js");
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js");
const { createGoogleChatControls } = await import("../src/platforms/googlechat/controls.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const ingestModule = await import("../src/platforms/ingest.js");
const inboundModule = await import("../src/platforms/inbound.js");

type Row = Record<string, any>;
const processMessageEvent = slackPipeline.processMessageEvent as (event: Row, client: Row, options: Row) => Promise<unknown>;
const { runQueue, stopRunsInChannel } = slackPipeline as unknown as { runQueue: Row; stopRunsInChannel: (...args: unknown[]) => Promise<unknown> };
const createIngest = ingestModule.createIngest as unknown as (options: Row) => (message: Row, context?: Row) => Promise<Row>;
const makeInbound = inboundModule.makeInbound as (fields: Row) => Row;
const quiet = { error() {}, warn() {}, info() {}, log() {} };

// ── the recorded traces ───────────────────────────────────────────────────────
const tracesFile = path.join(projectRoot, "test", "fixtures", "turn-lifecycle-traces.json");
const update = process.env.UPDATE_TURN_TRACES === "1";
const recorded: Row = existsSync(tracesFile) ? JSON.parse(readFileSync(tracesFile, "utf8")) : {};
function check(name: string, trace: unknown) {
  const seen = JSON.parse(JSON.stringify(trace));
  if (update) {
    recorded[name] = seen;
    writeFileSync(tracesFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.ok(recorded[name], `no recorded trace for "${name}" (UPDATE_TURN_TRACES=1 records one)`);
  assert.deepEqual(seen, recorded[name]);
}

// Run-specific values (ids, clocks, the scratch root) say nothing about the lifecycle.
function plain(value: unknown): string {
  return String(value ?? "")
    .replaceAll(scratch, "<root>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/session=\S+/g, "session=<id>")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s)\b/g, "<time>")
    .replace(/\$\d+(?:\.\d+)?/g, "$<cost>");
}
const EVENT_FACTS = ["files", "carried", "error", "mode", "engine", "to", "kind", "bothFailed", "reasons", "platform", "threadKey"];
// ONE ordered list per turn: what the chat system was asked to do (posts, edits, cards, the test's
// hook stand-ins) and the Audit feed's events, in the order they happened. Every recorded call
// remembers the newest audit event that existed when it was made, so an event written before a
// post sits before it in the list and one written after it sits after.
const lastEventId = () => Number((getDb().prepare("SELECT max(id) AS id FROM events").get() as Row).id || 0);
const eventMark = new WeakMap<object, number>();
function recorder(): Row[] {
  const list: Row[] = [];
  const push = list.push.bind(list);
  list.push = (...entries: Row[]) => {
    for (const entry of entries) eventMark.set(entry, lastEventId());
    return push(...entries);
  };
  return list;
}
function timelineOf(channel: string, calls: Row[]) {
  const events = getDb().prepare("SELECT id, event, author, data FROM events WHERE channel = ? ORDER BY id").all(channel) as Row[];
  const audit = (row: Row) => {
    const facts = row.data ? JSON.parse(row.data) : {};
    return { audit: row.event, ...(row.author ? { author: row.author } : {}), ...Object.fromEntries(EVENT_FACTS.filter(key => key in facts).map(key => [key, plain(facts[key])])) };
  };
  const list: Row[] = [];
  let next = 0;
  for (const call of calls) {
    for (; next < events.length && events[next].id <= (eventMark.get(call) ?? Infinity); next++) list.push(audit(events[next]));
    list.push(call);
  }
  for (; next < events.length; next++) list.push(audit(events[next]));
  return list;
}
const usageOf = (channel: string) => getDb().prepare("SELECT engine, task_kind, author_id FROM usage WHERE channel_id = ? ORDER BY id").all(channel);
const followupsOf = (needle: string) => (getDb().prepare("SELECT thread_key FROM followup_threads ORDER BY thread_key").all() as Row[])
  .map(row => String(row.thread_key)).filter(key => key.includes(needle));
async function until(predicate: () => unknown, what: string, tries = 1500) {
  for (let count = 0; count < tries; count++) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail(`never reached: ${what}`);
}

// ── Slack ─────────────────────────────────────────────────────────────────────
function blocksOf(blocks: unknown) {
  if (!Array.isArray(blocks)) return undefined;
  return blocks.map((block: Row) => block.type === "actions" ? `actions:${(block.elements || []).map((el: Row) => el.action_id).join(",")}`
    : block.type === "section" ? `section:${plain(block.text?.text)}` : String(block.type));
}
function fakeSlack(user: string) {
  const trace = recorder();
  let seq = 0;
  const note = (op: string, message: Row) => trace.push({ op, ...(message.thread_ts ? { thread: message.thread_ts } : {}), ...(message.ts ? { ts: message.ts } : {}),
    ...("text" in message ? { text: plain(message.text) } : {}), ...(message.blocks ? { blocks: blocksOf(message.blocks) } : {}),
    ...(message.name ? { name: message.name, timestamp: message.timestamp } : {}) });
  const ok = async () => ({ ok: true });
  const client: Row = {
    trace,
    chat: {
      postMessage: async (message: Row) => { note("post", message); return { ok: true, ts: `bot.${++seq}` }; },
      update: async (message: Row) => { note("update", message); return { ok: true }; },
      delete: async (message: Row) => { note("delete", message); return { ok: true }; },
      postEphemeral: async (message: Row) => { note("ephemeral", message); return { ok: true }; },
    },
    reactions: {
      add: async (args: Row) => { note("reaction.add", args); return { ok: true }; },
      remove: async (args: Row) => { note("reaction.remove", args); return { ok: true }; },
    },
    users: {
      info: async ({ user: id }: Row) => ({ user: { id, real_name: "Trace User" } }),
      list: async () => ({ members: [{ id: user, real_name: "Trace User" }], response_metadata: {} }),
    },
    conversations: {
      history: async () => ({ messages: [] }),
      replies: async () => ({ messages: [], response_metadata: {} }),
      info: async ({ channel }: Row) => ({ channel: { id: channel } }),
      members: async () => ({ members: [user], response_metadata: {} }),
    },
    files: { info: async () => ({ file: {} }) },
    apiCall: ok,
    chatStream: ({ thread_ts }: Row) => {
      let streamed = "";
      return { ts: `stream.${++seq}`,
        append: async ({ markdown_text = "" }: Row) => { streamed += markdown_text; },
        stop: async ({ markdown_text = "" }: Row = {}) => { note("stream.stop", { thread_ts, text: streamed + markdown_text }); return { ok: true }; } };
    },
  };
  return client;
}
async function slackScene(name: string, settings: Row = {}) {
  const user = `U_TLC_${name}`, channel = `D_TLC_${name}`, slug = `dm-${user.toLowerCase()}`;
  await setUser(user, { name: "Trace User", approved: true });
  resetEngineCooldowns();
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, engineFallbackMode: "auto", ...settings });
  const client = fakeSlack(user);
  const options = { botUserId: "U_BOT", teamId: `T_TLC_${name}` };
  const event = (ts: string, text: string, more: Row = {}) => ({ type: "message", channel, channel_type: "im", user, text, ts, ...more });
  const send = (ts: string, text: string, more: Row = {}) => processMessageEvent(event(ts, text, more), client, options);
  const result = (thread: string) => ({
    timeline: timelineOf(channel, client.trace),
    usage: usageOf(channel),
    activeRuns: (listActiveRuns() as Row[]).filter(run => run.channelId === channel).length,
    context: Boolean(readSessionContext(channel, thread)),
    followups: followupsOf(channel).length,
    queue: runQueue.count(`${slug}::${thread}`),
  });
  return { user, channel, slug, client, options, event, send, result };
}

test("Slack: a delivered answer", async () => {
  const s = await slackScene("OK");
  await s.send("100.1", "Run the lifecycle smoke");
  check("slack/success", s.result("100.1"));
});

test("Slack: a process death is resumed once, automatically", async () => {
  const s = await slackScene("DEATH");
  await s.send("100.1", "CLAUDE_STUB_FAIL_GENERIC");
  check("slack/process-death-auto-resume", s.result("100.1"));
});

test("Slack: an engine error the person is told about", async () => {
  const s = await slackScene("ERR");
  await s.send("100.1", "CLAUDE_STUB_TRANSIENT_ALWAYS");
  check("slack/engine-error", s.result("100.1"));
});

test("Slack: a stopped turn", async () => {
  const s = await slackScene("STOP");
  const running = s.send("100.1", "CLAUDE_STUB_WAIT_FOR_CANCEL");
  await until(() => s.client.trace.some((call: Row) => call.op === "reaction.add"), "the run to start");
  await delay(150);
  await stopRunsInChannel(s.client, s.channel, s.slug, s.user, "100.1");
  await running;
  check("slack/stop", s.result("100.1"));
});

test("Slack: a message queued behind a busy thread, then steered in", async () => {
  const s = await slackScene("STEER");
  const first = s.send("100.1", "CLAUDE_STUB_WAIT_FOR_CANCEL");
  await until(() => runQueue.isActive(`${s.slug}::100.1`), "the first run");
  await until(() => s.client.trace.some((call: Row) => call.op === "reaction.add"), "the first run's progress");
  await delay(150);
  const raw: Row[] = [];
  const post = s.client.chat.postMessage;
  s.client.chat.postMessage = async (message: Row) => { raw.push(message); return post(message); };
  const second = s.send("100.2", "the replacement task", { thread_ts: "100.1" });
  await until(() => raw.some(message => message.blocks?.some((b: Row) => b.elements?.some((el: Row) => el.action_id === BUSY_THREAD_STEER_ACTION))), "the queue card");
  const card = raw.find(message => message.blocks?.some((b: Row) => b.elements?.some((el: Row) => el.action_id === BUSY_THREAD_STEER_ACTION)));
  const steer = card?.blocks.flatMap((b: Row) => b.elements || []).find((el: Row) => el.action_id === BUSY_THREAD_STEER_ACTION);
  await (handleBusyThreadChoice as (...args: unknown[]) => Promise<unknown>)({ ack: async () => {},
    body: { user: { id: s.user }, channel: { id: s.channel }, message: { ts: "bot.choice", thread_ts: "100.1" } }, action: steer, client: s.client },
  { processMessage: processMessageEvent });
  await Promise.all([first, second]);
  check("slack/queued-then-steer", s.result("100.1"));
});

test("Slack: ask before switching harness", async () => {
  const s = await slackScene("ASK", { engineFallback: true, engineFallbackMode: "ask", engineEnabled: { claude: true, codex: true } });
  await s.send("100.1", "CLAUDE_STUB_LIMIT_FAIL_SAFE");
  check("slack/ask-switch", s.result("100.1"));
  saveSettings({ engineFallbackMode: "auto", engineFallback: false });
});

test("Slack: an attachment that cannot be downloaded", async () => {
  const s = await slackScene("FILE");
  await s.send("100.1", "read the plan", { files: [{ id: "F_TLC_1", name: "plan.txt", mimetype: "text/plain", size: 12 }] });
  check("slack/attachment-failure", s.result("100.1"));
});

// ── Google Chat ───────────────────────────────────────────────────────────────
const BOT = { name: "users/bot", type: "BOT" };
const ana = { email: "tlc-ana@example.com", name: "users/9101" };
await setUser(ana.email, { name: "Ana", approved: true, googleChatUserName: ana.name });

// Runs each turn until the test releases or fails it, or until its signal aborts.
function heldRuns() {
  const seen: Row[] = [];
  const settle = new Map<string, { done: () => void; fail: (error: unknown) => void }>();
  const run = async (args: Row) => {
    seen.push(args);
    if (args.fallbackPolicy === "ask" && /ASK_SWITCH/.test(args.text)) {
      throw Object.assign(new Error("Claude usage limit reached"), { details: { engine: "claude", providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: "codex", kind: "usage_limit" } } });
    }
    await new Promise<void>((resolve, reject) => {
      settle.set(args.text, { done: resolve, fail: reject });
      if (args.signal.aborted) { reject(new Error("stopped")); return; }
      args.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    });
    return { content: `answer to ${args.text}`, engine: "claude", costUSD: 0.01, durationMs: 5 };
  };
  return { seen, run, release: (text: string) => settle.get(text)?.done(), fail: (text: string, error: unknown) => settle.get(text)?.fail(error),
    releaseAll: () => { for (const { done } of settle.values()) done(); } };
}
function chatConnector(space: string) {
  const trace = recorder();
  const cards: Row[] = [];
  let sent = 0;
  const say = (op: string, payload: Row) => trace.push({ op, ...(payload.messageId ? { messageId: payload.messageId } : {}),
    ...("text" in payload ? { text: plain(payload.text) } : {}), ...(payload.card ? { card: plain(payload.card?.header?.title || "card") } : {}) });
  const connector: Row = { platform: "googlechat", capabilities: googleChatAdapter.capabilities, botUserId: BOT.name, api: {}, trace, cards,
    async post(payload: Row) { say("post", { ...payload, messageId: "" }); return { conversationId: space, messageId: `${space}/messages/post-${++sent}`, threadKey: payload.threadKey || "" }; },
    async postCard(payload: Row) { cards.push(payload); say("card", { ...payload, messageId: "" }); return { conversationId: space, messageId: `${space}/messages/card-${cards.length}`, threadKey: payload.threadKey || "" }; },
    async updateCard(payload: Row) { say("card.update", payload); },
    async edit(payload: Row) { say("edit", payload); },
    async remove(payload: Row) { say("remove", payload); },
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
  return connector;
}
async function chatScene(t: { after: (fn: () => unknown) => void }, name: string) {
  const space = `spaces/TLC_${name}`, thread = `${space}/threads/work`, channel = `gchat:${space}`;
  const SPACE = { name: space, displayName: `Trace ${name}`, spaceType: "SPACE" };
  const held = heldRuns(), connector = chatConnector(space);
  const hook = (op: string) => (args: Row) => { connector.trace.push({ op, threadKey: plain(args.threadKey), ...("savedInTurn" in args ? { savedInTurn: args.savedInTurn } : {}), ...(args.err ? { error: plain(args.err?.message) } : {}) }); return null; };
  const controls = (createGoogleChatControls as unknown as (options: Row) => Row)({ connector, authorize: async () => assert.fail("no workspace access"), log: quiet });
  const ingest = createIngest({ connector, run: held.run, log: quiet, onCommand: controls.onCommand, controls: controls.conversation, queueNotice: controls.queueNotice,
    harnessSwitch: controls.harnessSwitch, queueMemoryReview: hook("hook:memory-review"), diagnoseRunError: hook("hook:diagnose") });
  const subscription = `projects/cg-test/subscriptions/tlc-${name.toLowerCase()}`;
  const transport = await (startGoogleChat as (options: Row) => Promise<Row>)({ subscription, capabilities: googleChatAdapter.capabilities,
    onMessage: (message: Row, context: Row) => ingest(message, context), onCard: controls.onCard, log: quiet,
    deps: { auth: { token: async () => "t" }, api: {}, connector, puller: { start() {}, async stop() {} } } });
  t.after(async () => { held.releaseAll(); await transport.stop(); });
  let count = 0;
  const send = async (text: string) => {
    const id = `${space}/messages/in-${++count}`;
    await transport.onEvent({ chat: { messagePayload: { space: SPACE, message: { name: id, text: `@Bot ${text}`, argumentText: ` ${text}`,
      sender: { name: ana.name, email: ana.email, displayName: ana.email, type: "HUMAN" }, thread: { name: thread },
      annotations: [{ type: "USER_MENTION", userMention: { user: BOT } }] } } } });
    return id;
  };
  const click = async (button: Row, cardIndex: number) => {
    await transport.onEvent({ chat: { user: { name: ana.name, email: ana.email, type: "HUMAN" }, buttonClickedPayload: {
      space: SPACE, message: { name: `${space}/messages/card-${cardIndex + 1}`, thread: { name: thread }, sender: BOT }, action: button.onClick.action } } }, {}, { messageId: `click-${name}-${cardIndex}` });
  };
  const rows = () => (getDb().prepare("SELECT event_id, status FROM inbound_events WHERE namespace = ? ORDER BY rowid").all(`googlechat:${subscription}`) as Row[])
    .filter(row => String(row.event_id).includes("/messages/in-")).map(row => `${String(row.event_id).split("/").pop()}:${row.status}`);
  const said = (pattern: RegExp) => connector.trace.some((call: Row) => pattern.test(String(call.text || "")));
  const result = () => ({ timeline: timelineOf(channel, connector.trace), usage: usageOf(channel), inbox: rows(),
    context: Boolean(readSessionContext(channel, thread)), followups: followupsOf(space).length, runs: held.seen.length });
  return { space, thread, channel, held, connector, send, click, rows, said, result };
}
const settled = (scene: { rows: () => string[] }) => until(() => scene.rows().every(row => row.endsWith(":done")), "every inbox row done");

test("Google Chat: a delivered answer", async t => {
  const c = await chatScene(t, "OK");
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the run");
  c.held.release("first");
  await until(() => c.connector.trace.some((call: Row) => call.op === "hook:memory-review"), "the post-delivery hooks");
  await settled(c);
  check("googlechat/success", c.result());
});

test("Google Chat: an engine error", async t => {
  const c = await chatScene(t, "ERR");
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the run");
  c.held.fail("first", Object.assign(new Error("provider unavailable"), { details: { engine: "claude", providerError: true } }));
  await until(() => c.connector.trace.some((call: Row) => call.op === "hook:diagnose"), "the failure hooks");
  await settled(c);
  check("googlechat/engine-error", c.result());
});

test("Google Chat: a stopped turn", async t => {
  const c = await chatScene(t, "STOP");
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the run");
  await c.send("/stop");
  await until(() => c.said(/^Stopped\.$/), "the stopped answer");
  await settled(c);
  await delay(50);
  check("googlechat/stop", c.result());
});

test("Google Chat: a message queued behind a busy thread, then steered in", async t => {
  const c = await chatScene(t, "STEER");
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the first run");
  await c.send("second");
  const queueCard = () => c.connector.cards.find((payload: Row) => payload.card?.header?.title?.startsWith("⏳ Waiting"));
  await until(queueCard, "the queue card");
  const card = queueCard();
  const [steer] = card.card.sections.flatMap((section: Row) => section.widgets).flatMap((widget: Row) => widget.buttonList?.buttons || []);
  await c.click(steer, c.connector.cards.indexOf(card));
  await until(() => c.held.seen.length === 2, "the steered run");
  await until(() => c.said(/Interrupted to answer your newer message/), "the interrupted answer");
  c.held.release("second");
  await until(() => c.said(/answer to second/), "the second answer");
  await settled(c);
  await delay(50);
  check("googlechat/queued-then-steer", c.result());
});

test("Google Chat: ask before switching harness", async t => {
  saveSettings({ engine: "claude", engineFallback: true, engineFallbackMode: "ask", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  t.after(() => saveSettings({ engineFallbackMode: "auto", engineFallback: false }));
  const c = await chatScene(t, "ASK");
  await c.send("ASK_SWITCH please");
  await until(() => c.connector.trace.some((call: Row) => call.op === "card"), "the harness card");
  await settled(c);
  await delay(50);
  check("googlechat/ask-switch", c.result());
});

test("Google Chat: an attachment the bot cannot read", async () => {
  const space = "spaces/TLC_FILE", connector = chatConnector(space), held = heldRuns();
  const ingest = createIngest({ connector, run: held.run, log: quiet, queueMemoryReview: (args: Row) => { connector.trace.push({ op: "hook:memory-review", savedInTurn: args.savedInTurn }); return null; } });
  const turn = ingest(makeInbound({ platform: "googlechat", conversationId: space, conversationName: "Trace FILE", kind: "channel", userId: ana.email, userName: "Ana",
    text: "read the plan", mentionsBot: true, messageId: `${space}/messages/in-1`, threadKey: `${space}/threads/work`, attachments: [{ name: "plan.txt", mimeType: "text/plain" }] }));
  await until(() => held.seen.length === 1, "the run");
  held.release(held.seen[0].text);
  const outcome = await turn;
  check("googlechat/attachment-failure", { timeline: timelineOf(`gchat:${space}`, connector.trace), usage: usageOf(`gchat:${space}`),
    prompt: plain(held.seen[0].text), attachments: held.seen[0].attachments, answered: plain(outcome.result?.content) });
});

// ── the daemon's forced exit (last: the flag never clears) ────────────────────
test("a forced exit ends a running turn without an answer on either surface, and keeps its durable record", async t => {
  const s = await slackScene("EXIT");
  const running = s.send("100.1", "CLAUDE_STUB_WAIT_FOR_CANCEL");
  await until(() => s.client.trace.some((call: Row) => call.op === "reaction.add"), "the Slack run");
  await delay(150);
  const c = await chatScene(t, "EXIT");
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the Google Chat run");

  assert.equal(isForceStopping(), false);
  await (performShutdown as (options: Row) => Promise<unknown>)({ reason: "test exit", drainTimeoutMs: 0, killAfterMs: 0, disconnectTimeoutMs: 0,
    stopMonitoring: async () => {}, getActivity: () => ({ total: 0, queued: 0, cold: 0, warmPending: 0, warmProcesses: 0 }),
    sweepWarm: () => 0, sweepCold: () => 0, sweepWarmFinal: () => 0, sweepColdFinal: () => 0, exit: () => {}, logger: quiet, sleep: async () => {} });
  assert.equal(isForceStopping(), true);
  // What the final sweep does to each turn: its engine process ends under it.
  runQueue.activeHandle(`${s.slug}::100.1`).controller.abort();
  c.held.fail("first", new Error("engine process ended"));
  await running;
  await until(() => !c.rows().some(row => row.endsWith(":queued")), "the Google Chat turn to end");
  await delay(100);
  check("slack/forced-exit", s.result("100.1"));
  check("googlechat/forced-exit", c.result());
});
