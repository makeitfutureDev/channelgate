// Characterization of what src/gateway/agent-mail.js stores in `agent_messages` and returns from
// it: the reads (getAgentMessage, listAgentMessages), the row a send inserts, the row every later
// step rewrites, and the three hourly counts that admit a send, so the statements can move behind
// a store module unchanged.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { AgentMail, AgentMailError, getAgentMessage, listAgentMessages, MAX_PER_PAIR_PER_WINDOW, MAX_PER_SOURCE_PER_WINDOW, WINDOW_MS } = await import("../src/gateway/agent-mail.js");

type Row = Record<string, unknown>;
type Loose = Record<string, any>;
const REQUESTER = "U_ASKER", SOURCE = "C_MARKETING", TARGET = "C_SALES", ORIGIN_THREAD = "1700000000.000100";
const CLOCK = 1_800_000_000_000;
const row = (id: string) => { const found = getDb().prepare("SELECT * FROM agent_messages WHERE id = ?").get(id) as Row | undefined; return found ? { ...found } : undefined; };
const count = () => (getDb().prepare("SELECT count(*) AS n FROM agent_messages").get() as { n: number }).n;
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
function seed(over: Partial<Record<"id" | "from_channel_id" | "from_slug" | "from_thread_key" | "requested_by" | "to_channel_id" | "to_slug" | "to_thread_key" | "status" | "data", string>
  & Record<"created_ms" | "updated_ms", number>> = {}) {
  const full = { id: "seed", from_channel_id: SOURCE, from_slug: "c_marketing", from_thread_key: ORIGIN_THREAD, requested_by: REQUESTER,
    to_channel_id: TARGET, to_slug: "c_sales", to_thread_key: "", status: "delivered", created_ms: CLOCK - 1_000, updated_ms: CLOCK - 500, data: "{}", ...over };
  getDb().prepare(`INSERT INTO agent_messages (id, from_channel_id, from_slug, from_thread_key, requested_by, to_channel_id, to_slug, to_thread_key, status, created_ms, updated_ms, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(full.id, full.from_channel_id, full.from_slug, full.from_thread_key, full.requested_by,
    full.to_channel_id, full.to_slug, full.to_thread_key, full.status, full.created_ms, full.updated_ms, full.data);
}
let posted = 0;
function fixture() {
  const entries = new Map<string, Loose>(), metas = new Map<string, Loose>();
  for (const id of [SOURCE, TARGET, "C_OTHER"]) {
    const slug = id.toLowerCase();
    entries.set(id, { channelId: id, slug, name: slug.replace(/^c_/, ""), type: "channel", isDM: false });
    metas.set(slug, { channelId: id, type: "channel", isDM: false, access: "approved" });
  }
  const clock = { now: CLOCK };
  // What resolveClient answers, call by call: the last entry repeats.
  const connected: boolean[] = [true];
  let resolved = 0;
  const client = {
    platform: "slack", capabilities: { richCards: "block-kit" },
    async post(payload: Loose) { posted += 1; return { messageId: `1700000001.${String(posted).padStart(6, "0")}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
  };
  const runs: Loose[] = [];
  const agentMail = new AgentMail({
    loadChannels: async () => [...entries.values()],
    loadEntry: async (id: string) => entries.get(id) || null,
    loadMeta: async (slug: string) => metas.get(slug) || null,
    loadUser: async (id: string) => (id === REQUESTER ? { approved: true, name: "Alex" } : null),
    checkMembership: async () => ({ inSource: true, inTarget: true, target: { type: "channel", archived: false } }),
    resolveClient: () => {
      const answer = connected[Math.min(resolved, connected.length - 1)];
      resolved += 1;
      return answer ? client : null;
    },
    runner: async (args: Loose) => {
      runs.push(args);
      return args.origin === "agent_message"
        ? { content: "Pipeline: 12 open deals.", engine: "claude", costUSD: 0.01 }
        : { content: "Relayed.", engine: "claude", costUSD: 0.002 };
    },
    deliver: async () => {},
    setStatus: async () => true,
    progress: async () => ({ ownsFinal: false, onDelta: () => {}, onEvent: () => {}, stop: async () => {}, finalize: async () => {} }),
    now: () => clock.now,
    turnMaxMs: 60_000,
  } as Loose);
  const send = (over: Loose = {}) => agentMail.send({ channelId: SOURCE, slug: "c_marketing", createdBy: REQUESTER, threadKey: ORIGIN_THREAD, to: TARGET, message: "What is the Q4 pipeline?", origin: "slack_foreground", ...over });
  const settle = async () => { for (let i = 0; i < 600; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  // A send that is admitted starts an exchange of its own; let it finish before the next step.
  const sendAndSettle = async (over: Loose = {}) => { const sent = await send(over); await settle(); return sent; };
  return { agentMail, send, sendAndSettle, settle, clock, connected, runs };
}
const refused = (code: string) => (error: unknown) => {
  assert.ok(error instanceof AgentMailError, `expected AgentMailError, got ${(error as Error)?.message}`);
  assert.equal((error as Loose).code, code);
  return true;
};
beforeEach(() => { getDb().exec("DELETE FROM agent_messages"); });

test("getAgentMessage returns the row's columns with its stored data spread over them, or null", () => {
  seed({ id: "m-1", to_thread_key: "1700000002.000001", status: "answered", created_ms: 11, updated_ms: 22,
    data: JSON.stringify({ message: "Hello", reply: "Hi", turns: 2, messages: [{ from: "origin", text: "Hello", ms: 11 }], costUSD: 0.25, status: "data-wins" }) });
  assert.deepEqual(plain(getAgentMessage("m-1")), {
    id: "m-1", fromChannelId: SOURCE, fromSlug: "c_marketing", fromThreadKey: ORIGIN_THREAD, requestedBy: REQUESTER,
    toChannelId: TARGET, toSlug: "c_sales", toThreadKey: "1700000002.000001", status: "data-wins", createdMs: 11, updatedMs: 22,
    message: "Hello", reply: "Hi", turns: 2, messages: [{ from: "origin", text: "Hello", ms: 11 }], costUSD: 0.25,
  });
  seed({ id: "m-2", data: "not json" });
  assert.deepEqual(plain(getAgentMessage("m-2")), {
    id: "m-2", fromChannelId: SOURCE, fromSlug: "c_marketing", fromThreadKey: ORIGIN_THREAD, requestedBy: REQUESTER,
    toChannelId: TARGET, toSlug: "c_sales", toThreadKey: "", status: "delivered", createdMs: CLOCK - 1_000, updatedMs: CLOCK - 500,
  });
  assert.equal(getAgentMessage("m-missing"), null);
  assert.equal(getAgentMessage(undefined), null);
  assert.equal(getAgentMessage(null), null);
});

test("listAgentMessages returns newest first, optionally one status, within its row limits", () => {
  for (let i = 0; i < 6; i++) seed({ id: `m-${i}`, status: i % 2 ? "failed" : "delivered", created_ms: 100 + i });
  assert.deepEqual(listAgentMessages().map((r: Loose) => r.id), ["m-5", "m-4", "m-3", "m-2", "m-1", "m-0"]);
  assert.deepEqual(listAgentMessages({ status: "failed" }).map((r: Loose) => r.id), ["m-5", "m-3", "m-1"]);
  assert.deepEqual(listAgentMessages({ status: "failed", limit: 2 }).map((r: Loose) => r.id), ["m-5", "m-3"]);
  assert.deepEqual(listAgentMessages({ limit: 2 }).map((r: Loose) => r.id), ["m-5", "m-4"]);
  assert.deepEqual(listAgentMessages({ status: "running" }), []);
  // A limit that is not a positive number falls back to 50; one below 1 is raised to 1.
  assert.equal(listAgentMessages({ limit: 0 }).length, 6);
  assert.equal(listAgentMessages({ limit: -3 }).length, 1);
  assert.deepEqual(plain(listAgentMessages({ limit: 1 })[0]), {
    id: "m-5", fromChannelId: SOURCE, fromSlug: "c_marketing", fromThreadKey: ORIGIN_THREAD, requestedBy: REQUESTER,
    toChannelId: TARGET, toSlug: "c_sales", toThreadKey: "", status: "failed", createdMs: 105, updatedMs: CLOCK - 500,
  });
});

test("a delivery that cannot start rewrites the sent row as failed, changing only status, time and data", async () => {
  const f = fixture();
  f.connected.push(false); // connected for the send, gone when delivery starts
  const sent = await f.send();
  assert.match(sent.id, /^[0-9a-f-]{12}$/);
  assert.deepEqual(sent, { id: sent.id, to: { channelId: TARGET, name: "sales", slug: "c_sales" } });
  await f.settle();
  const failed = row(sent.id) as Row;
  const error = "The conversation connector disconnected before the message could be delivered.";
  assert.deepEqual({ ...failed, updated_ms: 0, data: "" }, {
    id: sent.id, from_channel_id: SOURCE, from_slug: "c_marketing", from_thread_key: ORIGIN_THREAD, requested_by: REQUESTER,
    to_channel_id: TARGET, to_slug: "c_sales", to_thread_key: "", status: "failed", created_ms: CLOCK, updated_ms: 0, data: "",
  });
  assert.equal(failed.data, JSON.stringify({ message: "What is the Q4 pipeline?", origin: "slack_foreground", fromName: "marketing", toName: "sales",
    reply: "", error, deliveryAttempts: 0, turns: 0, messages: [], continueRequested: false }));
  assert.equal(typeof failed.updated_ms, "number");
  assert.ok(Number(failed.updated_ms) > 1_700_000_000_000 && Number(failed.updated_ms) !== CLOCK);
  assert.equal(getAgentMessage(sent.id).error, error);
});

test("a send inserts one queued row carrying its clock twice and its data in construction order", async () => {
  const f = fixture();
  f.connected.push(false);
  // Read the only row the table holds when delivery starts: it is still exactly what was inserted.
  const original = f.agentMail.resolveClient;
  let inserted: Row | undefined;
  let calls = 0;
  f.agentMail.resolveClient = (channelId: string) => {
    calls += 1;
    if (calls === 2) inserted = { ...(getDb().prepare("SELECT * FROM agent_messages").get() as Row) };
    return original(channelId);
  };
  const sent = await f.send({ slug: "", origin: undefined });
  await f.settle();
  assert.deepEqual(inserted, {
    id: sent.id, from_channel_id: SOURCE, from_slug: "c_marketing", from_thread_key: ORIGIN_THREAD, requested_by: REQUESTER,
    to_channel_id: TARGET, to_slug: "c_sales", to_thread_key: "", status: "queued", created_ms: CLOCK, updated_ms: CLOCK,
    data: JSON.stringify({ message: "What is the Q4 pipeline?", origin: "", fromName: "marketing", toName: "sales",
      reply: "", error: "", deliveryAttempts: 0, turns: 0, messages: [], continueRequested: false }),
  });
});

test("a complete exchange leaves one delivered row with the target thread and the transcript in its data", async () => {
  const f = fixture();
  const sent = await f.send();
  await f.settle();
  const stored = row(sent.id) as Row;
  assert.equal(stored.status, "delivered");
  assert.match(String(stored.to_thread_key), /^1700000001\.\d{6}$/);
  assert.equal(stored.created_ms, CLOCK);
  assert.ok(Number(stored.updated_ms) > 1_700_000_000_000);
  assert.deepEqual(JSON.parse(String(stored.data)), {
    message: "What is the Q4 pipeline?", origin: "slack_foreground", fromName: "marketing", toName: "sales",
    reply: "Pipeline: 12 open deals.", error: "", deliveryAttempts: 1, turns: 1,
    messages: [{ from: "origin", text: "What is the Q4 pipeline?", ms: CLOCK }, { from: "target", text: "Pipeline: 12 open deals.", ms: CLOCK }],
    continueRequested: false, startedMs: CLOCK, answeredMs: CLOCK, engine: "claude", costUSD: 0.01, deliveredMs: CLOCK,
  });
  assert.equal(count(), 1);
  assert.deepEqual(f.runs.map((run) => run.origin), ["agent_message", "continuation"]);
});

test("a send is refused, and nothing stored, while the pair has a conversation in flight", async () => {
  for (const status of ["queued", "running", "answered", "awaiting_origin"]) {
    getDb().exec("DELETE FROM agent_messages");
    seed({ id: `open-${status}`, status, created_ms: CLOCK - 10 * WINDOW_MS });
    await assert.rejects(fixture().send(), refused("in_flight"));
    assert.equal(count(), 1);
  }
  // Another thread, or another target, is another pair.
  getDb().exec("DELETE FROM agent_messages");
  seed({ id: "other-thread", status: "running", from_thread_key: "1700000000.000999" });
  seed({ id: "other-target", status: "running", to_channel_id: "C_OTHER" });
  await fixture().sendAndSettle();
  assert.equal(count(), 3);
});

test("a send is refused at the pair's hourly limit; refused and older rows do not count", async () => {
  for (let i = 0; i < MAX_PER_PAIR_PER_WINDOW; i++) seed({ id: `pair-${i}`, status: "delivered", created_ms: CLOCK - WINDOW_MS + i });
  await assert.rejects(fixture().send(), refused("pair_cap"));
  assert.equal(count(), MAX_PER_PAIR_PER_WINDOW);
  // The oldest one sits exactly on the window's edge and counts; a millisecond older and it does not.
  getDb().prepare("UPDATE agent_messages SET created_ms = ? WHERE id = 'pair-0'").run(CLOCK - WINDOW_MS - 1);
  seed({ id: "pair-refused", status: "refused", created_ms: CLOCK - 5 });
  await fixture().sendAndSettle();
  assert.equal(count(), MAX_PER_PAIR_PER_WINDOW + 2);
});

test("a send is refused at the source conversation's hourly limit across every target", async () => {
  for (let i = 0; i < MAX_PER_SOURCE_PER_WINDOW; i++) seed({ id: `source-${i}`, status: "failed", to_channel_id: "C_OTHER", from_thread_key: `1700000000.${String(i).padStart(6, "0")}`, created_ms: CLOCK - WINDOW_MS + i });
  await assert.rejects(fixture().send(), refused("source_cap"));
  assert.equal(count(), MAX_PER_SOURCE_PER_WINDOW);
  getDb().prepare("UPDATE agent_messages SET status = 'refused' WHERE id = 'source-3'").run();
  await fixture().sendAndSettle();
  assert.equal(count(), MAX_PER_SOURCE_PER_WINDOW + 1);
  // Rows sent from another conversation never count against this one.
  getDb().exec("DELETE FROM agent_messages");
  for (let i = 0; i < MAX_PER_SOURCE_PER_WINDOW; i++) seed({ id: `elsewhere-${i}`, status: "failed", from_channel_id: "C_OTHER", to_channel_id: TARGET, from_thread_key: `1700000000.${String(i).padStart(6, "0")}` });
  await fixture().sendAndSettle();
});

test("recover fails every interrupted exchange in place and counts the answered ones for redelivery", async () => {
  seed({ id: "was-queued", status: "queued", created_ms: 10, data: JSON.stringify({ message: "one", toName: "sales" }) });
  seed({ id: "was-running", status: "running", created_ms: 20, to_thread_key: "1700000003.000001", from_thread_key: "1700000000.000200", data: JSON.stringify({ message: "two", turns: 1 }) });
  seed({ id: "was-waiting", status: "awaiting_origin", created_ms: 30, from_thread_key: "1700000000.000300" });
  seed({ id: "was-done", status: "delivered", created_ms: 40, from_thread_key: "1700000000.000400", data: JSON.stringify({ message: "four" }) });
  seed({ id: "was-refused", status: "refused", created_ms: 50, from_thread_key: "1700000000.000500" });
  const f = fixture();
  assert.deepEqual(await f.agentMail.recover(), { interrupted: 3, redelivered: 0 });
  const sales = "The gateway restarted while the #sales agent conversation was in progress. It was not retried; ask again if still needed.";
  const slug = "The gateway restarted while the c_sales agent conversation was in progress. It was not retried; ask again if still needed.";
  assert.deepEqual([row("was-queued")?.status, row("was-queued")?.to_thread_key, JSON.parse(String(row("was-queued")?.data))],
    ["failed", "", { message: "one", toName: "sales", error: sales }]);
  assert.deepEqual([row("was-running")?.status, row("was-running")?.to_thread_key, JSON.parse(String(row("was-running")?.data))],
    ["failed", "1700000003.000001", { message: "two", turns: 1, error: slug }]);
  assert.deepEqual([row("was-waiting")?.status, JSON.parse(String(row("was-waiting")?.data))], ["failed", { error: slug }]);
  assert.deepEqual([row("was-done")?.status, row("was-done")?.updated_ms, row("was-done")?.data], ["delivered", CLOCK - 500, JSON.stringify({ message: "four" })]);
  assert.deepEqual([row("was-refused")?.status, row("was-refused")?.data], ["refused", "{}"]);
  assert.equal(row("was-queued")?.created_ms, 10);
  assert.ok(Number(row("was-queued")?.updated_ms) > 1_700_000_000_000);
});
