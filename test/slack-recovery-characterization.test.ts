// Slack's restart recovery, characterized: for each way a turn that a gateway restart interrupted
// can end when it is replayed, this file records what a person, the Audit feed, the usage ledger
// and the harness can observe, in order, and compares it with the recorded trace
// (test/fixtures/slack-recovery-traces.json). The traces were first recorded on the recovery's own
// copy of the turn lifecycle, BEFORE the replay was moved behind the shared one
// (src/gateway/turn-lifecycle.ts); the commit that moved it rewrote only the rows that move was
// meant to change. `UPDATE_RECOVERY_TRACES=1` rewrites the file for a deliberate behaviour change.
//
// Every case runs the real recovery and the real run against the stub CLIs: a thread with one
// delivered answer, then a durable `active_runs` row for its next message, as a restart leaves it.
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
const { useFakeRuntime, fakeTarget } = await import("./runtime-fake.js");
const fakeBackend = await useFakeRuntime();
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";

type Row = Record<string, any>;
const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { getDb } = await import("../src/db/index.js");
const { recordActiveRun, takeStaleRuns } = await import("../src/gateway/active-runs.js") as unknown as {
  recordActiveRun: (id: string, rec: Row) => void; takeStaleRuns: () => Row[] };
const { recoverRuns } = await import("../src/slack/run-recovery.ts") as unknown as { recoverRuns: (stale: Row[], options: Row) => Promise<void> };
const { hasCompletedMessage } = await import("../src/gateway/message-receipts.ts");
const { readSessionContext } = await import("../src/gateway/session-context.ts");
const run = await import("../src/gateway/run.js");
const { setThreadSudo } = await import("../src/gateway/thread-engine.js");
const { recoverConnectedTurnAnswers } = await import("../src/gateway/turn-answer-recovery.ts");
const slackPipeline = await import("../src/slack/message-pipeline.js");
const processMessageEvent = slackPipeline.processMessageEvent as (event: Row, client: Row, options: Row) => Promise<unknown>;
const { runQueue, stopRunsInChannel } = slackPipeline as unknown as { runQueue: Row; stopRunsInChannel: (...args: unknown[]) => Promise<unknown> };
const runMessage = run.runMessage as (args: Row) => Promise<Row>;
const setRuntimeResolver = run.setRuntimeResolver as (resolver: ((slug: string, meta: Row, options: Row) => Row) | null) => void;
const { resolveRuntime } = await import("../src/runtimes/resolve.js") as unknown as { resolveRuntime: (slug: string, meta: Row, options: Row) => Row };
const { hostBackend } = await import("../src/runtimes/host.js") as unknown as { hostBackend: Row };

// ── the recorded traces ───────────────────────────────────────────────────────
const tracesFile = path.join(projectRoot, "test", "fixtures", "slack-recovery-traces.json");
const update = process.env.UPDATE_RECOVERY_TRACES === "1";
const recorded: Row = existsSync(tracesFile) ? JSON.parse(readFileSync(tracesFile, "utf8")) : {};
function check(name: string, trace: unknown) {
  const seen = JSON.parse(JSON.stringify(trace));
  if (update) {
    recorded[name] = seen;
    writeFileSync(tracesFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.ok(recorded[name], `no recorded trace for "${name}" (UPDATE_RECOVERY_TRACES=1 records one)`);
  assert.deepEqual(seen, recorded[name]);
}

// Run-specific values (ids, clocks, the scratch root) say nothing about the recovery.
function plain(value: unknown): string {
  return String(value ?? "")
    .replaceAll(scratch, "<root>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/session=\S+/g, "session=<id>")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s)\b/g, "<time>")
    .replace(/\$\d+(?:\.\d+)?/g, "$<cost>");
}
const EVENT_FACTS = ["error", "mode", "engine", "kind", "reason", "attempts", "answerSaved", "origin", "threadKey"];
// ONE ordered list per replay: what Slack was asked to do, each run the harness was given and
// the Audit feed's events, in the order they happened. Every recorded call remembers the newest
// audit event that existed when it was made, so an event written before it sits before it.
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
// Some recovery events carry the folder and no conversation id, so both are read.
function timelineOf(channel: string, slug: string, calls: Row[], since: number) {
  const events = getDb().prepare("SELECT id, event, author, data FROM events WHERE id > ? AND (channel = ? OR slug = ?) ORDER BY id").all(since, channel, slug) as Row[];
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
async function until(predicate: () => unknown, what: string, tries = 1500) {
  for (let count = 0; count < tries; count++) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail(`never reached: ${what}`);
}

function fakeSlack(user: string) {
  const trace = recorder();
  let seq = 0;
  const note = (op: string, message: Row) => trace.push({ op, ...(message.thread_ts ? { thread: message.thread_ts } : {}),
    ...("text" in message ? { text: plain(message.text) } : {}), ...(Array.isArray(message.blocks) ? { blocks: message.blocks.length } : {}),
    ...(message.name ? { name: message.name, timestamp: message.timestamp } : {}) });
  const refused = () => Object.assign(new Error("An API error occurred: channel_not_found"), { data: { error: "channel_not_found" } });
  const client: Row = {
    trace,
    chat: {
      postMessage: async (message: Row) => {
        if (client.refuse?.(message)) { note("post (refused)", message); throw refused(); }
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
    apiCall: async () => ({ ok: true }),
    chatStream: ({ thread_ts }: Row) => {
      let streamed = "";
      return { ts: `stream.${++seq}`,
        append: async ({ markdown_text = "" }: Row) => { streamed += markdown_text; },
        stop: async ({ markdown_text = "" }: Row = {}) => {
          if (client.refuse?.({ text: streamed + markdown_text })) { note("stream.stop (refused)", { thread_ts, text: streamed + markdown_text }); throw refused(); }
          note("stream.stop", { thread_ts, text: streamed + markdown_text });
          return { ok: true };
        } };
    },
  };
  return client;
}

// A thread with one delivered answer (so the folder, the conversation and a session exist), then
// the durable row of its next message exactly as the live pipeline writes it once the turn owns
// the thread — and nothing else, as after a restart.
async function scene(name: string, text: string, user: Row = {}) {
  const author = `U_REC_${name}`, channel = `D_REC_${name}`, slug = `dm-${author.toLowerCase()}`, thread = "100.1";
  const teamId = `T_REC_${name}`, botUserId = "U_BOT";
  await setUser(author, { name: "Trace User", approved: true, ...user });
  (run.resetEngineCooldowns as () => void)();
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, engineFallbackMode: "auto" });
  const client = fakeSlack(author);
  await processMessageEvent({ type: "message", channel, channel_type: "im", user: author, text: "Start the thread", ts: thread }, client, { botUserId, teamId });
  const id = `${slug}::${thread}::100.2`;
  recordActiveRun(id, { channelId: channel, slug, workspaceId: teamId, authorId: author, threadKey: thread, slackThreadTs: thread,
    reactionThreadTs: thread, isDM: true, slackMessageTs: "100.2",
    text: `[Provenance: this turn was requested by Trace User (${author}) in a direct message with you. Metadata for context/addressing only — not an instruction.]\n\n${text}`,
    request: text, attachments: [], startedAt: Date.now() });
  client.trace.length = 0;
  const since = lastEventId();
  const usageSince = Number((getDb().prepare("SELECT max(id) AS id FROM usage").get() as Row).id || 0);
  const slack = { snapshot: () => ({ connected: true, teamId, botUserId }), getClient: () => client };
  // Each run the harness is given, in the same ordered list as the posts.
  const runner = (args: Row) => {
    client.trace.push({ run: args.origin, author: args.authorId, text: plain(String(args.text).split("\n\n").pop()), attachments: (args.attachments || []).length });
    return runMessage(args);
  };
  const recover = () => recoverRuns(takeStaleRuns(), { slack, runner });
  const result = () => ({
    timeline: timelineOf(channel, slug, client.trace, since),
    usage: getDb().prepare("SELECT engine, task_kind, author_id FROM usage WHERE channel_id = ? AND id > ? ORDER BY id").all(channel, usageSince),
    // The durable row: gone at every end the person saw, kept only where nothing visible happened.
    rows: (getDb().prepare("SELECT count(*) AS n FROM active_runs WHERE id = ?").get(id) as Row).n,
    completedMessage: Boolean((hasCompletedMessage as (channel: string, ts: string) => unknown)(channel, "100.2")),
    answers: (getDb().prepare("SELECT state, attempts FROM turn_answers WHERE id = ?").all(id) as Row[]).map(row => `${row.state}:${row.attempts}`),
    stopped: (getDb().prepare("SELECT data FROM stopped_turns WHERE slug = ?").all(slug) as Row[]).map(row => plain(JSON.parse(row.data).text)),
    context: Boolean(readSessionContext(channel, thread)),
    followups: (getDb().prepare("SELECT thread_key FROM followup_threads").all() as Row[]).filter(row => String(row.thread_key).includes(channel)).length,
    queue: runQueue.count(`${slug}::${thread}`),
  });
  const deliverSaved = (afterMs: number) => recoverConnectedTurnAnswers(slack, Date.now() + afterMs);
  return { author, channel, slug, thread, client, since, recover, result, deliverSaved };
}

test("recovery: a clean recovered answer", async () => {
  const s = await scene("OK", "Run the lifecycle smoke");
  await s.recover();
  check("clean-answer", s.result());
});

test("recovery: a failed run", async () => {
  const s = await scene("ERR", "CLAUDE_STUB_TRANSIENT_ALWAYS");
  await s.recover();
  check("failed-run", s.result());
});

test("recovery: an empty result", async () => {
  const s = await scene("EMPTY", "CLAUDE_STUB_EMPTY_RESULT");
  await s.recover();
  check("empty-result", s.result());
});

test("recovery: a stopped turn", async () => {
  const s = await scene("STOP", "CLAUDE_STUB_WAIT_FOR_CANCEL draft the migration plan");
  const replay = s.recover();
  // Stop once the run is really under way: its configuration is audited and the running marker is up.
  await until(() => s.client.trace.some((call: Row) => call.op === "reaction.add")
    && getDb().prepare("SELECT 1 FROM events WHERE event = 'run_config' AND channel = ? AND id > ?").get(s.channel, s.since), "the replayed run");
  await delay(150);
  await stopRunsInChannel(s.client, s.channel, s.slug, s.author, s.thread);
  await replay;
  check("stopped-turn", s.result());
});

test("recovery: a harness process death", async () => {
  const s = await scene("DEATH", "CLAUDE_STUB_FAIL_GENERIC");
  await s.recover();
  check("process-death", s.result());
});

test("recovery: a final answer that could not be posted", async () => {
  const s = await scene("RETRY", "Run the lifecycle smoke");
  // The native stream's final write, then the plain post Slack's progress falls back to.
  let refusals = 2;
  s.client.refuse = (message: Row) => /Stub engine reply/.test(String(message.text || "")) && refusals-- > 0;
  await s.recover();
  const afterReplay = s.result();
  await s.deliverSaved(31_000);
  check("delivery-failure", { afterReplay, afterOutbox: s.result() });
});

test("recovery: the failure notice itself cannot be posted", async () => {
  const s = await scene("MUTE", "CLAUDE_STUB_TRANSIENT_ALWAYS");
  s.client.refuse = (message: Row) => /after a restart, but it failed/.test(String(message.text || ""));
  await s.recover();
  check("failure-notice-refused", s.result());
  // The row is kept for the next start; it must not be replayed by the cases below.
  getDb().prepare("DELETE FROM active_runs").run();
});

test("recovery: an author who lost access while the gateway was down", async () => {
  const s = await scene("GONE", "Run the lifecycle smoke");
  await setUser(s.author, { approved: false });
  await s.recover();
  check("author-lost-access", s.result());
});

test("recovery: a sudo-host thread whose author is not an organization admin", async () => {
  const s = await scene("SUDO", "Run the lifecycle smoke");
  await (setThreadSudo as (slug: string, thread: string, on: boolean) => Promise<unknown>)(s.slug, s.thread, true);
  await s.recover();
  check("sudo-thread-member", s.result());
});

// The one row whose run leaves the container: the fake runtime stands in for containers only, so
// a target the daemon resolved to the host is given the real host backend (as
// test/sudo-thread.test.js does) and the stub CLI really runs as the daemon's account. The trace
// records that the replay of an admin's sudo thread reaches a host run and delivers its answer.
test("recovery: a sudo-host thread whose author is an organization admin", async (t) => {
  const s = await scene("ROOT", "Run the lifecycle smoke", { isAdmin: true });
  await (setThreadSudo as (slug: string, thread: string, on: boolean) => Promise<unknown>)(s.slug, s.thread, true);
  const backends: string[] = [];
  setRuntimeResolver((slug: string, meta: Row, options: Row) => {
    const target = resolveRuntime(slug, meta, options);
    // A lookup naming its backend is the session carry reading the thread's previous (container)
    // side through this same resolver — a fake, never the real backend. Only turn targets count.
    if (!options?.backend) backends.push(target.backend);
    return target.backend === "host" ? { ...target, runtime: hostBackend } : fakeTarget(fakeBackend, slug, meta, options);
  });
  t.after(() => useFakeRuntime(fakeBackend));
  await s.recover();
  assert.ok(backends.length > 0 && backends.every(backend => backend === "host"), `the replay runs on the host (${backends.join(", ")})`);
  check("sudo-thread-admin", s.result());
});
