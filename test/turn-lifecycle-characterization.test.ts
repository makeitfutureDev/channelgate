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
const backend = await useFakeRuntime() as unknown as { calls: { spawn: Row[] } };
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";

const { setUser, getChannelEntry } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const { listActiveRuns } = await import("../src/gateway/active-runs.js");
const { readSessionContext } = await import("../src/gateway/session-context.ts");
const { ALREADY_FINISHED } = await import("../src/gateway/thread-turn-queue.ts");
const { resetEngineCooldowns } = await import("../src/gateway/run.js");
const { performShutdown, isForceStopping } = await import("../src/gateway/shutdown.js");
const slackPipeline = await import("../src/slack/message-pipeline.js");
const { slackQueueTransport } = await import("../src/slack/busy-thread-choice.js");
const { handleSlackUiAction } = await import("../src/slack/ui-actions.ts");
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js");
const { createGoogleChatControls } = await import("../src/platforms/googlechat/controls.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const ingestModule = await import("../src/platforms/ingest.js");
const inboundModule = await import("../src/platforms/inbound.js");
const { recoverConnectedTurnAnswers } = await import("../src/gateway/turn-answer-recovery.ts");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { CONTINUE_PROMPT } = await import("../src/gateway/turn-resume.ts");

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
const EVENT_FACTS = ["files", "carried", "error", "mode", "engine", "to", "kind", "bothFailed", "reasons", "platform", "threadKey", "reason", "attempts"];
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
// The durable outbox's rows for one conversation: the state of each saved answer and how often it was tried.
const answersOf = (conversation: string) => (getDb().prepare("SELECT state, attempts FROM turn_answers WHERE instr(id, ?) ORDER BY rowid").all(conversation) as Row[]).map(row => `${row.state}:${row.attempts}`);
const stoppedOf = (slug: string) => (getDb().prepare("SELECT thread_key, data FROM stopped_turns WHERE slug = ? ORDER BY thread_key").all(slug) as Row[])
  .map(row => ({ thread: plain(row.thread_key), text: plain(JSON.parse(row.data).text) }));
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
      postMessage: async (message: Row) => {
        if (client.refuse?.(message)) { note("post (refused)", message); throw Object.assign(new Error("An API error occurred: channel_not_found"), { data: { error: "channel_not_found" } }); }
        note("post", message);
        return { ok: true, ts: `bot.${++seq}` };
      },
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
        stop: async ({ markdown_text = "" }: Row = {}) => {
          if (client.refuse?.({ text: streamed + markdown_text })) { note("stream.stop (refused)", { thread_ts, text: streamed + markdown_text }); throw Object.assign(new Error("An API error occurred: channel_not_found"), { data: { error: "channel_not_found" } }); }
          note("stream.stop", { thread_ts, text: streamed + markdown_text });
          return { ok: true };
        } };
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
  // The saved-answer recovery tick, as the daemon runs it while Slack is connected, `afterMs` from now.
  const recover = (afterMs: number) => recoverConnectedTurnAnswers({ snapshot: () => ({ connected: true, teamId: options.teamId, botUserId: options.botUserId }), getClient: () => client }, Date.now() + afterMs);
  return { user, channel, slug, client, options, event, send, result, recover };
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
  // Stop once the run is really under way: its configuration is audited and the running marker is up.
  await until(() => s.client.trace.some((call: Row) => call.op === "reaction.add")
    && getDb().prepare("SELECT 1 FROM events WHERE event = 'run_config' AND channel = ?").get(s.channel), "the run to start");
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
  s.client.chat.postMessage = async (message: Row) => { const posted = await post(message); raw.push({ ...message, ts: posted?.ts }); return posted; };
  const second = s.send("100.2", "the replacement task", { thread_ts: "100.1" });
  const steerOf = (message: Row) => message.blocks?.flatMap((b: Row) => b.elements || []).find((el: Row) => String(el.action_id).startsWith("cgui:queue.steer:"));
  await until(() => raw.some(steerOf), "the queue card");
  const card = raw.find(steerOf) as Row;
  // The card model's button, through the card action router (as Slack delivers a `cgui:` click).
  await (handleSlackUiAction as (...args: unknown[]) => Promise<unknown>)({ ack: async () => {}, client: s.client,
    body: { type: "block_actions", user: { id: s.user }, channel: { id: s.channel }, container: { message_ts: card.ts, thread_ts: "100.1" }, actions: [steerOf(card)] } },
  { transport: slackQueueTransport() });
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

test("Slack: an empty result is a failed run with the hint, not an answer", async () => {
  const s = await slackScene("EMPTY");
  await s.send("100.1", "CLAUDE_STUB_EMPTY_RESULT");
  check("slack/empty-result", s.result("100.1"));
});

// REC-301, Slack's failure notice: a turn that fails AFTER a tool ran and after part of its answer
// streamed. The person sees the partial text kept and marked as a partial answer, then one notice
// that the turn did not finish (continue in the same session, verify what ran); the turn is not
// replayed and its spend is banked once.
test("Slack: a turn that fails after a tool ran shows its partial text as incomplete, once, without a replay", async () => {
  const s = await slackScene("PARTIAL");
  await s.send("100.1", "CLAUDE_STUB_ANSWERLESS CLAUDE_STUB_PARTIAL_NARRATION");
  const result = s.result("100.1");
  const steps = result.timeline as Row[];
  const said = steps.filter(step => step.op && "text" in step);
  const partial = said.findIndex(step => String(step.text).startsWith("I will verify the update next."));
  assert.ok(partial >= 0, `the partial text is kept in the thread: ${JSON.stringify(said)}`);
  assert.match(String(said[partial].text), /partial answer/i, "and marked as a partial answer");
  const notices = said.filter(step => /did not finish this turn/.test(String(step.text)));
  assert.equal(notices.length, 1, "one failure notice");
  assert.ok(said.indexOf(notices[0]) > partial, "after the partial text");
  assert.match(String(notices[0].text), /continue in the same session and verify what already ran/);
  const audits = steps.filter(step => step.audit).map(step => step.audit);
  assert.equal(audits.filter(event => event === "run_config").length, 1, "one attempt: not replayed");
  assert.ok(audits.includes("run_error") && !audits.includes("run_done"), "a failed run, never a delivered one");
  assert.equal((result.usage as Row[]).length, 1, "spend banked once");
});

// EMPTY-RESULT-02, Slack's leg (Teams and Google Chat: empty-result-harness-name.test.ts): the
// turn starts on Codex, Codex is at its limit before any tool, Claude takes over through the real
// attempt loop and comes back with no output and zero tokens. The person is told it failed, naming
// Claude, the harness that answered; never Codex, and never a delivered answer.
test("Slack: a turn that came back empty from Claude after a real takeover from Codex is a failed run naming Claude", async () => {
  const s = await slackScene("EMPTYTAKEOVER", { engine: "codex", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true } });
  await s.send("100.1", "CODEX_STUB_LIMIT_FAIL_SAFE CLAUDE_STUB_EMPTY_RESULT");
  saveSettings({ engine: "claude", engineFallback: false });
  const { timeline } = s.result("100.1");
  const said = (timeline as Row[]).filter(step => step.op && "text" in step).map(step => String(step.text));
  const audits = (timeline as Row[]).filter(step => step.audit).map(step => step.audit);
  assert.ok(said.some(text => text.includes("Claude returned an empty result — 0 tokens, no output")), `the person is told Claude returned nothing: ${JSON.stringify(said)}`);
  assert.equal(said.some(text => /Codex returned an empty result/.test(text)), false, "never the harness the turn started on");
  assert.ok(audits.includes("run_error"), `the run is audited as failed: ${JSON.stringify(audits)}`);
  assert.equal(audits.includes("run_done"), false, "never a completed run");
});

// EN-12: a message with a file, on a Codex conversation whose plan limit is reached before any tool:
// the file is downloaded once, Claude answers, and the person gets exactly ONE answer, in the
// thread they wrote in, with the switch named.
test("Slack: a Codex limit on a message with a file is answered once by Claude in the same thread, the file downloaded once", async () => {
  const s = await slackScene("ATTACHTAKEOVER", { engine: "codex", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true } });
  const spawnsBefore = backend.calls.spawn.length;
  const file = { id: "F_TLC_EN12", name: "plan.txt", mimetype: "text/plain", size: 18, url_private_download: "data:text/plain,the plan in a file" };
  const downloads: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: unknown) => {
    downloads.push(String((input as { url?: string })?.url ?? input));
    return realFetch(input as Parameters<typeof fetch>[0], init as Parameters<typeof fetch>[1]);
  }) as typeof fetch;
  try {
    await s.send("100.1", "CODEX_STUB_LIMIT_FAIL_SAFE read the plan", { files: [file] });
  } finally { globalThis.fetch = realFetch; }
  saveSettings({ engine: "claude", engineFallback: false });
  const { timeline } = s.result("100.1");
  const said = (timeline as Row[]).filter(step => step.op && "text" in step);
  const answers = said.filter(step => /Stub engine reply/.test(String(step.text)));
  assert.equal(answers.length, 1, `one answer: ${JSON.stringify(said)}`);
  assert.equal(answers[0].thread, "100.1", "in the thread the person wrote in");
  assert.match(String(answers[0].text), /Codex hit its usage limit.*using Claude/i, "the switch is named");
  const engines = backend.calls.spawn.slice(spawnsBefore).map((call: Row) => path.basename(String(call.cmd))).filter((cmd: string) => cmd === "claude" || cmd === "codex");
  assert.deepEqual(engines, ["codex", "claude"]);
  const { readdirSync } = await import("node:fs");
  const { workspaceRoot } = await import("../src/config/paths.js");
  const found = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? found(path.join(dir, e.name)) : e.name === "FTLCEN12-plan.txt" ? [path.join(dir, e.name)] : []) : [];
  const copies = found(workspaceRoot()).filter(file => !file.includes(`${path.sep}.downloaded${path.sep}`)); // .downloaded/ holds the delivered-marker
  assert.equal(copies.length, 1, `saved once: ${JSON.stringify(copies)}`);
  assert.equal(downloads.filter(url => url === file.url_private_download).length, 1, "fetched once, not again for the takeover");
  assert.equal(readFileSync(copies[0], "utf8"), "the plan in a file");
  const prompts = backend.calls.spawn.slice(spawnsBefore).filter((call: Row) => ["claude", "codex"].includes(path.basename(String(call.cmd))));
  for (const call of prompts) assert.ok((call.args as string[]).some(arg => String(arg).includes(copies[0])), `${path.basename(String(call.cmd))} was handed the saved file`);
});

const isAnswer = (message: Row) => /Stub engine reply/.test(String(message.text || ""));
test("Slack: a final answer that could not be posted is retried by the outbox, never reported as a failed run", async () => {
  const s = await slackScene("RETRY");
  // The native stream's final write, then the plain post Slack's progress falls back to.
  let refusals = 2;
  s.client.refuse = (message: Row) => isAnswer(message) && refusals-- > 0;
  await s.send("100.1", "Run the lifecycle smoke");
  const afterTurn = answersOf(`${s.slug}::`);
  await s.recover(31_000);
  check("slack/delivery-failure-retried", { ...s.result("100.1"), answers: { afterTurn, afterRecovery: answersOf(`${s.slug}::`) } });
});

test("Slack: an answer that can never be posted is given up on once, in the Audit feed, and the person is never told the run failed", async () => {
  const s = await slackScene("GONE");
  s.client.refuse = isAnswer;
  await s.send("100.1", "Run the lifecycle smoke");
  await s.recover(31_000);
  await s.recover(120_000);
  await s.recover(600_000);
  check("slack/delivery-failure-abandoned", { ...s.result("100.1"), answers: answersOf(`${s.slug}::`) });
});

// QA CAP-API-CONTROLS-01: a stop that lands while the answer is being posted. The answer was
// claimed before the post began (gateway/thread-turn-queue.ts claimFinish), so the stop stops
// nothing and says the turn had finished: never "Stopped" beside an answer that arrives.
test("Slack: a stop while the answer is being posted is told the turn finished, and the answer arrives", async () => {
  const s = await slackScene("LATESTOP");
  let stopping: Promise<unknown> | null = null;
  s.client.refuse = (message: Row) => {
    if (isAnswer(message) && !stopping) stopping = stopRunsInChannel(s.client, s.channel, s.slug, s.user, "100.1");
    return false;
  };
  await s.send("100.1", "Run the lifecycle smoke");
  assert.ok(stopping, "the stop arrived while the answer was being posted");
  assert.equal(await stopping, 0, "nothing was stopped");
  const texts = (s.client.trace as Row[]).map(call => String(call.text || ""));
  assert.ok(texts.some(text => /Stub engine reply/.test(text)), "the answer was delivered");
  assert.ok(texts.includes(plain(ALREADY_FINISHED)), "the thread is told the turn had already finished");
  assert.equal(texts.some(text => /Stopped/.test(text)), false, "never \"Stopped\" beside a delivered answer");
  assert.equal(getDb().prepare("SELECT 1 FROM events WHERE event = 'run_stopped' AND channel = ?").get(s.channel), undefined, "no stopped run is recorded");
  assert.equal(getDb().prepare("SELECT 1 FROM events WHERE event = 'run_done' AND channel = ?").get(s.channel) ? true : false, true);
});

test("Slack: the request a person stopped is carried into the thread's next message, once", async () => {
  const s = await slackScene("CARRY");
  await s.send("100.1", "Start the thread");
  const second = s.send("100.2", "CLAUDE_STUB_WAIT_FOR_CANCEL draft the migration plan", { thread_ts: "100.1" });
  await until(() => (listActiveRuns() as Row[]).some(run => run.channelId === s.channel && /draft the migration plan/.test(run.text || "")), "the second run");
  await delay(150);
  await stopRunsInChannel(s.client, s.channel, s.slug, s.user, "100.1");
  await second;
  const saved = stoppedOf(s.slug);
  const third = s.send("100.3", "CLAUDE_STUB_WAIT_FOR_CANCEL make it shorter", { thread_ts: "100.1" });
  await until(() => (listActiveRuns() as Row[]).some(run => run.channelId === s.channel && /make it shorter/.test(run.text || "")), "the third run");
  const prompt = plain((listActiveRuns() as Row[]).find(run => run.channelId === s.channel)?.text);
  const afterNextMessage = stoppedOf(s.slug);
  await delay(150);
  await stopRunsInChannel(s.client, s.channel, s.slug, s.user, "100.1");
  await third;
  check("slack/stopped-turn-context", { saved, prompt, afterNextMessage });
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
    return answers.get(args.text) || { content: `answer to ${args.text}`, engine: "claude", costUSD: 0.01, durationMs: 5 };
  };
  const answers = new Map<string, Row>();
  return { seen, run, answerWith: (text: string, answer: Row) => answers.set(text, answer), release: (text: string) => settle.get(text)?.done(), fail: (text: string, error: unknown) => settle.get(text)?.fail(error),
    releaseAll: () => { for (const { done } of settle.values()) done(); } };
}
function chatConnector(space: string) {
  const trace = recorder();
  const cards: Row[] = [];
  let sent = 0;
  const say = (op: string, payload: Row) => trace.push({ op, ...(payload.messageId ? { messageId: payload.messageId } : {}),
    ...("text" in payload ? { text: plain(payload.text) } : {}), ...(payload.card ? { card: plain(payload.card?.header?.title || "card") } : {}) });
  const refused = (op: string, payload: Row) => {
    if (!connector.refuse?.(payload)) return;
    say(`${op} (refused)`, payload);
    throw new Error("Google Chat API 404: space not found");
  };
  const connector: Row = { platform: "googlechat", capabilities: googleChatAdapter.capabilities, botUserId: BOT.name, api: {}, trace, cards,
    async post(payload: Row) { refused("post", { ...payload, messageId: "" }); say("post", { ...payload, messageId: "" }); return { conversationId: space, messageId: `${space}/messages/post-${++sent}`, threadKey: payload.threadKey || "" }; },
    async postCard(payload: Row) { cards.push(payload); say("card", { ...payload, messageId: "" }); return { conversationId: space, messageId: `${space}/messages/card-${cards.length}`, threadKey: payload.threadKey || "" }; },
    async updateCard(payload: Row) { say("card.update", payload); },
    async edit(payload: Row) { refused("edit", payload); say("edit", payload); },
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
    deps: { auth: { token: async () => "t", clientEmail: "chat-app@cg-test.example" }, api: {}, connector, puller: { start() {}, async stop() {} } } });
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
  const said = (pattern: RegExp) => connector.trace.some((call: Row) => !String(call.op).endsWith("(refused)") && pattern.test(String(call.text || "")));
  // The saved-answer recovery tick with this connector live, `afterMs` from now.
  const recover = async (afterMs: number) => {
    registerTransport("googlechat", { getConnector: () => connector });
    try { await recoverConnectedTurnAnswers({ snapshot: () => ({ connected: false }), getClient: () => null }, Date.now() + afterMs); }
    finally { unregisterTransport("googlechat"); }
  };
  const slug = async () => String((await (getChannelEntry as (id: string) => Promise<Row | null>)(channel))?.slug || "");
  const prompts = () => held.seen.map((args: Row) => plain(args.text));
  const result = () => ({ timeline: timelineOf(channel, connector.trace), usage: usageOf(channel), inbox: rows(),
    context: Boolean(readSessionContext(channel, thread)), followups: followupsOf(space).length, runs: held.seen.length });
  return { space, thread, channel, held, connector, send, click, rows, said, result, recover, slug, prompts };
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
  const queueCard = () => c.connector.cards.find((payload: Row) => payload.card?.header?.title?.startsWith("⏳ Your message is queued"));
  await until(queueCard, "the queue card");
  const card = queueCard();
  const [, steer] = card.card.sections.flatMap((section: Row) => section.widgets).flatMap((widget: Row) => widget.buttonList?.buttons || []);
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

test("Google Chat: a process death is resumed once, automatically", async t => {
  const c = await chatScene(t, "DEATH");
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the run");
  c.held.fail("first", Object.assign(new Error("Claude session ended"), { details: { engine: "claude", processEnded: true } }));
  await until(() => c.held.seen.length === 2, "the resumed run");
  assert.equal(c.held.seen[1].text, CONTINUE_PROMPT);
  assert.deepEqual(c.held.seen[1].attachments, []);
  c.held.release(CONTINUE_PROMPT);
  await until(() => c.connector.trace.some((call: Row) => call.op === "hook:memory-review"), "the post-delivery hooks");
  await settled(c);
  check("googlechat/process-death-auto-resume", c.result());
});

test("Google Chat: an empty result is a failed run with the hint, not an answer", async t => {
  const c = await chatScene(t, "EMPTY");
  c.held.answerWith("first", { content: "", engine: "claude", usage: { input_tokens: 0, output_tokens: 0 } });
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the run");
  c.held.release("first");
  await until(() => c.connector.trace.some((call: Row) => call.op === "hook:diagnose"), "the failure hooks");
  await settled(c);
  check("googlechat/empty-result", c.result());
});

const isChatAnswer = (payload: Row) => /answer to first/.test(String(payload.text || ""));
test("Google Chat: a final answer that could not be posted is retried by the outbox, never reported as a failed run", async t => {
  const c = await chatScene(t, "RETRY");
  // The edit of the working line and the fresh post that replaces a failed edit.
  let refusals = 2;
  c.connector.refuse = (payload: Row) => isChatAnswer(payload) && refusals-- > 0;
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the run");
  c.held.release("first");
  await until(() => answersOf("spaces/TLC_RETRY").some(row => row.startsWith("uncertain")), "the failed send");
  await settled(c);
  const afterTurn = answersOf("spaces/TLC_RETRY");
  await c.recover(31_000);
  check("googlechat/delivery-failure-retried", { ...c.result(), answers: { afterTurn, afterRecovery: answersOf("spaces/TLC_RETRY") } });
});

test("Google Chat: an answer that can never be posted is given up on once, in the Audit feed, and the person is never told the run failed", async t => {
  const c = await chatScene(t, "GONE");
  c.connector.refuse = isChatAnswer;
  await c.send("first");
  await until(() => c.held.seen.length === 1, "the run");
  c.held.release("first");
  await until(() => answersOf("spaces/TLC_GONE").some(row => row.startsWith("uncertain")), "the failed send");
  await settled(c);
  await c.recover(31_000);
  await c.recover(120_000);
  await c.recover(600_000);
  check("googlechat/delivery-failure-abandoned", { ...c.result(), answers: answersOf("spaces/TLC_GONE") });
});

test("Google Chat: the request a person stopped is carried into the session's next message, once", async t => {
  const c = await chatScene(t, "CARRY");
  // The session already exists: the thread has been answered before.
  await c.send("hello");
  await until(() => c.held.seen.length === 1, "the first run");
  c.held.release("hello");
  await settled(c);
  const slug = await c.slug();
  await saveSession(slug, c.thread, "11111111-2222-3333-4444-555555555555", "claude");
  await c.send("draft the migration plan");
  await until(() => c.held.seen.length === 2, "the second run");
  await c.send("/stop");
  await until(() => c.said(/^Stopped\.$/), "the stopped answer");
  await settled(c);
  const saved = stoppedOf(slug);
  await c.send("make it shorter");
  await until(() => c.held.seen.length === 3, "the third run");
  c.held.release(c.held.seen[2].text);
  await until(() => c.said(/answer to /), "the third answer");
  await settled(c);
  await delay(50);
  check("googlechat/stopped-turn-context", { saved, prompts: c.prompts(), afterNextMessage: stoppedOf(slug) });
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
