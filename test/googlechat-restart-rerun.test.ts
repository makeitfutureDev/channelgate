// The restart rule on Google Chat, through the real transport (durable intake), the shared ingest
// and the session queue: a turn a restart interrupted is re-run once in its session, a second
// interruption is reported, and a fork's opening request, a button click and a reaction control
// keep their old handling. Every Chat write is a recording fake.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const [{ startGoogleChat }, { getDb, toJson }, { createIngest }, { setUser }, { googleChatAdapter }, { inboundRequestId }] = await Promise.all([
  import("../src/platforms/googlechat/transport.js"), import("../src/db/index.js"), import("../src/platforms/ingest.js"),
  import("../src/config/store.js"), import("../src/platforms/googlechat.js"), import("../src/gateway/turn-answer.ts"),
]);

const log = { error() {}, warn() {}, info() {}, log() {} };
const BOT = { name: "users/bot", type: "BOT" };
const ana = { email: "ana-rerun@example.com", name: "users/7101" };
await setUser(ana.email, { name: "Ana", approved: true, googleChatUserName: ana.name });
const RERUN = /interrupted by a gateway restart while working on your last message — picking it back up now/;
const GAVE_UP = /interrupted repeatedly while working on your last message and have stopped retrying/;
const REPORTED = /This request was interrupted before its outcome could be confirmed.*not run again automatically/;

async function until(predicate: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !predicate()) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), `Google Chat intake did not reach: ${what}`);
}
type Post = { text: string; threadKey?: string; conversationId?: string; ephemeralTo?: string };
type Run = { text: string; threadKey: string; origin: string; channelId: string; untrustedPrincipal?: boolean };
type Row = { status: string; data: string };

// One space and one subscription; each start() stands for one daemon process on the same database.
function fixture() {
  const space = `spaces/R${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const thread = `${space}/threads/work`;
  const SPACE = { name: space, displayName: "Restart tests", spaceType: "SPACE" };
  const subscription = `projects/cg-test/subscriptions/rerun-${randomUUID().slice(0, 8)}`;
  const namespace = `googlechat:${subscription}`;
  const seen: Run[] = [];
  let gate: Promise<void> | null = null;
  const run = async (args: Run) => { seen.push(args); if (gate) await gate; return { content: `answer ${seen.length}`, engine: "claude" }; };
  const personMessage = (name: string, text: string) => ({ name, text: `@Bot ${text}`, argumentText: ` ${text}`,
    sender: { name: ana.name, email: ana.email, displayName: ana.email, type: "HUMAN" }, thread: { name: thread },
    annotations: [{ type: "USER_MENTION", userMention: { user: BOT } }] });
  async function start(t: TestContext) {
    const posted: Post[] = [], edited: Post[] = [];
    const connector = { platform: "googlechat", capabilities: googleChatAdapter.capabilities, botUserId: BOT.name, api: {},
      async post(payload: Post) { posted.push(payload); return { conversationId: space, messageId: `${space}/messages/post-${randomUUID().slice(0, 8)}`, threadKey: payload.threadKey || "" }; },
      async edit(payload: Post) { edited.push(payload); }, async remove() {},
      async directory() { return { map: new Map(), maxWords: 1 }; } };
    const ingest = createIngest({ connector, run, log } as never);
    const transport = await startGoogleChat({ subscription, capabilities: googleChatAdapter.capabilities, botUserId: BOT.name,
      onMessage: (message: unknown, context: unknown) => ingest(message as never, context as never), onCard: async () => assert.fail("no card is dispatched"), log,
      deps: { auth: { token: async () => "t" }, api: {}, connector, puller: { start() {}, async stop() {} } } } as never);
    let stopped = false;
    const stop = async () => { if (!stopped) { stopped = true; await transport.stop(); } };
    t.after(stop);
    return { transport, posted, edited, stop, said: () => [...posted, ...edited].map(payload => payload.text) };
  }
  const row = (id: string) => getDb().prepare("SELECT status, data FROM inbound_events WHERE namespace = ? AND event_id = ?").get(namespace, id) as Row | undefined;
  // What a killed daemon leaves behind: the row still running under an owner that is gone.
  const seedRunning = (id: string, data: object) => getDb()
    .prepare("INSERT INTO inbound_events(namespace,event_id,conversation_id,status,created_ms,owner,data) VALUES(?,?,?,'running',?,'previous-process',?)")
    .run(namespace, id, id, Date.now(), toJson(data));
  return { space, thread, SPACE, namespace, seen, start, row, seedRunning, personMessage, hold() { let open = () => {}; gate = new Promise(resolve => { open = resolve; }); return () => { gate = null; open(); }; } };
}

test("a Google Chat turn interrupted by a restart is re-run once in its own session, and reported the second time", async t => {
  const f = fixture();
  const first = await f.start(t);
  const release = f.hold();
  const name = `${f.space}/messages/${randomUUID().slice(0, 8)}`;
  await first.transport.onEvent({ chat: { messagePayload: { space: f.SPACE, message: f.personMessage(name, "deploy the site") } } });
  await until(() => f.seen.length === 1, "first run");
  // The row of a turn that is running, as the real intake wrote it.
  const running = JSON.parse(f.row(name)!.data);
  assert.equal(running.inboxTurn, 1, "the turn's start is recorded on its row");
  release();
  await until(() => f.row(name)?.status === "done", "first answer");
  await first.stop();

  const requestId = inboundRequestId(f.namespace, name);
  const db = getDb();
  const killed = (extra: object) => db.prepare("UPDATE inbound_events SET status = 'running', owner = 'previous-process', data = ? WHERE namespace = ? AND event_id = ?")
    .run(toJson({ ...running, ...extra }), f.namespace, name);
  killed({});
  assert.equal(db.prepare("UPDATE thread_turn_receipts SET state = 'interrupted' WHERE request_id = ?").run(requestId).changes, 1);
  db.prepare("DELETE FROM turn_answers WHERE id = ?").run(requestId);

  const second = await f.start(t);
  await until(() => f.row(name)?.status === "done", "the re-run");
  await second.stop();
  assert.equal(f.seen.length, 2, "the interrupted turn runs again");
  assert.equal(f.seen[1].threadKey, f.seen[0].threadKey, "in the same session, so the engine resumes it");
  assert.equal(f.seen[1].text, f.seen[0].text);
  // The re-run resends a prompt nobody is watching: it runs as the daemon's `recovery`, as Slack's
  // restart replay does, so an admin author's re-run in an Admin-mode conversation keeps the admin
  // tier and never the bypass (what it spawns with: test/admin-turn-spawn-flags.test.ts).
  assert.equal(f.seen[0].origin, "googlechat_foreground");
  assert.equal(f.seen[1].origin, "recovery");
  assert.ok(!f.seen[1].untrustedPrincipal, "the person's own rank still applies");
  const { mayEscalate, adminUnattendedTier } = await import("../src/gateway/run.js");
  const admin = { meta: { adminMode: true }, isAdminAuthor: true };
  assert.equal(mayEscalate({ ...admin, origin: f.seen[0].origin, channelId: f.seen[0].channelId }), true, "the live turn escalates");
  assert.equal(mayEscalate({ ...admin, origin: f.seen[1].origin, channelId: f.seen[1].channelId }), false, "its re-run does not");
  assert.equal(adminUnattendedTier({ ...admin, dangerouslySkip: false }), true);
  assert.match(second.posted[0].text, RERUN);
  assert.equal(second.posted[0].threadKey, f.thread);
  assert.ok(second.said().some(text => /answer 2/.test(text)), "its answer is delivered");
  assert.ok(second.said().every(text => !REPORTED.test(text)));

  // The daemon dies again during the re-run: the row is running with its one re-run spent.
  killed({ inboxRerun: "used" });
  const third = await f.start(t);
  await until(() => f.row(name)?.status === "done", "the report");
  assert.equal(f.seen.length, 2, "never a second automatic re-run");
  assert.equal(third.posted.length, 1);
  assert.match(third.posted[0].text, GAVE_UP);
  assert.equal(third.posted[0].threadKey, f.thread);
});

test("a fork's opening request and a button click are reported, never re-run", async t => {
  const f = fixture();
  const forkName = `${f.space}/messages/fork`, cardName = `${f.space}/messages/card`;
  f.seedRunning(forkName, { event: { message: f.personMessage(forkName, "continue in the fork"), space: f.SPACE, fork: { id: "fork-1" } }, botId: BOT.name, inboxTurn: 1 });
  f.seedRunning("click-1", { event: { type: "card", space: f.SPACE, message: { name: cardName, thread: { name: f.thread } },
    user: { name: ana.name, email: ana.email }, action: { function: "files.browse" } }, botId: BOT.name, inboxTurn: 1 });
  const current = await f.start(t);
  await until(() => f.row(forkName)?.status === "done" && f.row("click-1")?.status === "done", "both reports");
  assert.equal(f.seen.length, 0, "neither is run again");
  assert.equal(current.posted.length, 2);
  assert.match(current.posted.find(payload => !payload.ephemeralTo)!.text, REPORTED);
  const click = current.posted.find(payload => payload.ephemeralTo)!;
  assert.equal(click.ephemeralTo, ana.name);
  assert.match(click.text, /button action was interrupted by a gateway restart/);
});

test("a reaction's turn is re-run like a message's; interrupted again it is reported, and a reaction that reached no turn stays silent", async t => {
  const f = fixture();
  const reacted = `${f.space}/messages/asked`;
  const reaction = (id: string, extra: object) => f.seedRunning(id, { event: { type: "reaction", action: "engage",
    reaction: { id, name: `${reacted}/reactions/${id}`, userName: ana.name, eventTime: new Date().toISOString(), space: f.space, messageName: reacted, emoji: { unicode: "🤖" } },
    message: f.personMessage(reacted, "summarize the thread"), space: f.SPACE, userId: ana.email, userName: "Ana" }, botId: BOT.name, threadKey: f.thread, ...extra });
  reaction("no-turn", {});
  const quiet = await f.start(t);
  await until(() => f.row("no-turn")?.status === "done", "the silent close");
  await quiet.stop();
  assert.equal(f.seen.length, 0);
  assert.deepEqual(quiet.posted, [], "the reactor can react again");

  reaction("spent", { inboxTurn: 1, inboxRerun: "used" });
  const spent = await f.start(t);
  await until(() => f.row("spent")?.status === "done", "the report");
  await spent.stop();
  assert.equal(f.seen.length, 0);
  assert.equal(spent.posted.length, 1);
  assert.match(spent.posted[0].text, GAVE_UP);
  assert.equal(spent.posted[0].threadKey, f.thread);

  reaction("started", { inboxTurn: 1 });
  const rerun = await f.start(t);
  await until(() => f.row("started")?.status === "done", "the re-run");
  assert.equal(f.seen.length, 1, "the reaction's turn runs again");
  assert.equal(f.seen[0].threadKey, f.thread);
  assert.match(rerun.posted[0].text, RERUN);
  assert.ok(rerun.said().some(text => /answer 1/.test(text)));
});
