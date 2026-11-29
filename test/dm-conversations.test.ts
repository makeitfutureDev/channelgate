// The direct message's conversation tools, daemon side: the agent in a person's OWN direct
// message lists, reads, sends a request into and marks Done that person's conversations. The
// identity rule, the Activity page's access rule, the visible request, the authored turn and the
// report back into the direct message are proven here with no chat transport.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { beforeEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { RUN_ORIGINS, PRINCIPAL_KIND_BY_ORIGIN } = await load("../src/engines/contract.js");
const { createConversationService, CONVERSATION_STATUS_FILTERS } = await import("../src/gateway/conversations.ts");
const { createDmConversations, DM_CONVERSATION_ACTIONS, MAX_REQUESTS_IN_FLIGHT } = await import("../src/gateway/dm-conversations.ts");
const { DM_REQUEST_ORIGIN, VOICE_CALL_ORIGIN, DELEGATED_ORIGINS, delegatedKind, isDelegatedOrigin, reportDelegatedResult } = await import("../src/gateway/delegated-turn.ts");
const { CONVERSATION_STATUSES } = await import("../src/mcp/tools/my-conversations.ts");

const HOME = "900.000001";
const ROWS = [
  { channel_id: "C_WORK", thread_ts: "55.000001", title: "Build the page", channelName: "#c_work", status: "working", last_message_ms: 3_000 },
  { channel_id: "C_SALES", thread_ts: "44.000001", title: "Pipeline review", channelName: "#c_sales", status: "waiting", last_message_ms: 2_000 },
];

async function channel(id: string, { type = "channel", dmUserId = "" } = {}) {
  await upsertChannelEntry(id, { name: `#${id.toLowerCase()}`, type, isDM: type === "im" });
  const entry = await getChannelEntry(id);
  await saveChannelMeta(entry.slug, { access: "approved", isDM: type === "im", ...(dmUserId ? { dmUserId } : {}) });
  return entry;
}

type Overrides = Record<string, unknown>;
async function fixture({ service: serviceOverrides = {}, ...overrides }: Overrides & { service?: Overrides } = {}) {
  const mine = await channel("D_MINE", { type: "im", dmUserId: "U_MINE" });
  const theirs = await channel("D_THEIRS", { type: "im", dmUserId: "U_OTHER" });
  const work = await channel("C_WORK"), sales = await channel("C_SALES"), secret = await channel("C_SECRET");
  const posted: any[] = [], records: any[] = [], delivered: any[] = [], runs: any[] = [], indexed: any[] = [], done: any[] = [], reports: any[] = [], logs: any[] = [];
  const allowedThreads = new Set(["C_WORK:55.000001", "C_WORK:", "C_SALES:44.000001", "C_SALES:", `D_MINE:${HOME}`, "D_MINE:800.000001"]);
  const service = createConversationService({
    runner: async (args: any) => { runs.push(args); await delay(5); return { content: "Updated the README.", engine: "claude" }; },
    queue: createRunQueue(), record: async (row: any) => { records.push(row); },
    post: async (_client: unknown, message: any) => { posted.push(message); return { messageId: `${posted.length}00.000100` }; },
    progress: () => null, directory: async () => null,
    deliver: async (_client: unknown, args: any) => { delivered.push(args); },
    access: async (_client: unknown, userId: string) => ({
      user: { approved: userId === "U_MINE", isAdmin: false },
      allows: (entry: any, threadKey = "") => allowedThreads.has(`${entry.channelId}:${threadKey}`),
    }),
    readThread: async () => [{ ts: "1", from: "U_MINE", text: "Please build it" }, { ts: "2", from: "agent", text: "Building." }],
    snapshot: async (_client: unknown, owner: string) => ({ rows: owner === "U_MINE" ? ROWS : [] }),
    recordRequest: async () => true,
    indexOpenedThread: async (_client: unknown, args: any) => { indexed.push(args); },
    markDone: async (_client: unknown, args: any) => { done.push(args); return { done: true, title: "Build the page" }; },
    ...serviceOverrides,
  });
  let ids = 0;
  const dm = createDmConversations({
    service, connection: () => ({ client: { live: true }, workspaceId: "T_WORK", botUserId: "U_BOT" }),
    report: (async (_client: unknown, rec: any, outcome: any) => { reports.push({ rec, outcome }); return true; }) as any,
    log: async (kind: string, data: Record<string, unknown>) => { logs.push({ kind, ...data }); }, newId: () => `id-${++ids}`,
    ...overrides,
  });
  const body = (action: string, more: Record<string, unknown> = {}) =>
    ({ action, channelId: "D_MINE", slug: mine.slug, createdBy: "U_MINE", threadKey: HOME, principalTrusted: true, ...more });
  const settled = async (count = 1) => { for (let i = 0; i < 200 && reports.length < count; i++) await delay(5); };
  return { dm, service, body, settled, mine, theirs, work, sales, secret, posted, records, delivered, runs, indexed, done, reports, logs, allowedThreads };
}

const activeRuns = () => getDb().prepare("SELECT id, data FROM active_runs").all().map((row: any) => ({ id: row.id, ...JSON.parse(row.data) }));

beforeEach(async () => {
  for (const table of ["channels", "channel_meta", "active_runs", "users", "turn_answers"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu" });
  await setUser("U_OTHER", { approved: true, isAdmin: false, name: "Other" });
});

test("the tools work only in the author's own direct message, decided from the verified run identity", async () => {
  const f = await fixture();
  const ok = await f.dm.handle(f.body("list"));
  assert.equal(ok.ok, true);
  const refused = async (more: Record<string, unknown>, status = 403) => {
    const out: any = await f.dm.handle(f.body("list", more));
    assert.equal(out.ok, false, JSON.stringify(more));
    assert.equal(out.status, status, JSON.stringify(more));
    return out.error as string;
  };
  const ownDm = /only in your own direct message/;
  assert.match(await refused({ principalTrusted: false }), ownDm, "an unverified principal");
  assert.match(await refused({ principalTrusted: "true" }), ownDm, "a truthy string is not a verified principal");
  assert.match(await refused({ createdBy: "" }), ownDm, "no author");
  assert.match(await refused({ slug: f.theirs.slug }), ownDm, "a slug that is not this conversation's");
  assert.match(await refused({ channelId: "D_THEIRS", slug: f.theirs.slug }), ownDm, "another person's direct message");
  assert.match(await refused({ channelId: "D_THEIRS", slug: f.theirs.slug, createdBy: "U_OTHER", principalTrusted: false }), ownDm);
  assert.match(await refused({ channelId: "C_WORK", slug: f.work.slug }), ownDm, "a channel");
  assert.match(await refused({ channelId: "C_UNKNOWN", slug: "nope" }), ownDm, "an unregistered conversation");
  // A direct message whose stored owner is someone else never serves the author, whatever the id says.
  await saveChannelMeta(f.mine.slug, { access: "approved", isDM: true, dmUserId: "U_OTHER" });
  assert.match(await refused({}), ownDm);

  const unknown: any = await f.dm.handle(f.body("erase"));
  assert.deepEqual({ ok: unknown.ok, status: unknown.status }, { ok: false, status: 400 });
  assert.deepEqual([...DM_CONVERSATION_ACTIONS], ["list", "read", "check", "send", "done"]);
  for (const inherited of ["constructor", "toString", "__proto__"]) assert.equal(((await f.dm.handle(f.body(inherited))) as any).status, 400, inherited);
});

test("the direct message's chat system does not matter: a linked account works with the person's conversations everywhere", async () => {
  // The person's Microsoft Teams account, linked to their main account by an administrator.
  await setUser("29:teams-me", { approved: true, isAdmin: false, name: "Tiberiu", platform: "msteams" });
  await setActivityIdentities("U_MINE", ["29:teams-me"]);
  const home = await channel("teams:19:dm-thread", { type: "im", dmUserId: "29:teams-me" });
  const asked: string[] = [];
  const f = await fixture({
    connection: (platform: string) => { asked.push(platform); return { client: { platform }, workspaceId: "", botUserId: "" }; },
    service: { connection: (platform: string) => ({ client: { live: platform }, workspaceId: "T_WORK", botUserId: "U_BOT" }) },
  });
  const from = (action: string, more: Record<string, unknown> = {}) =>
    f.body(action, { channelId: "teams:19:dm-thread", slug: home.slug, createdBy: "29:teams-me", threadKey: "teams:19:dm-thread", ...more });

  const listed: any = await f.dm.handle(from("list"));
  assert.equal(listed.ok, true);
  assert.deepEqual(asked, ["msteams"], "the direct message's own chat system is the connection that is checked");
  assert.deepEqual(listed.conversations.map((row: any) => row.id), ["C_WORK:55.000001", "C_SALES:44.000001"], "the linked main account's conversations are the person's");

  const sent: any = await f.dm.handle(from("send", { id: "C_WORK:55.000001", request: "Also update the README." }));
  assert.equal(sent.ok, true);
  await f.settled();
  assert.equal(f.posted[0].conversationId, "C_WORK");
  assert.equal(f.runs[0].authorId, "U_MINE", "the turn is authored by the account the person holds where the conversation lives");
  assert.equal(f.runs[0].channelId, "C_WORK");
  assert.deepEqual(f.reports[0].rec.reportTo.channelId, "teams:19:dm-thread", "the result is reported back where the person asked");
  const logged = f.logs.find((row) => row.kind === "dm_request");
  assert.deepEqual({ authorId: logged.authorId, requestedBy: logged.requestedBy }, { authorId: "U_MINE", requestedBy: "29:teams-me" });

  // The link is what carries the reach: once it is removed the same account sees only its own.
  await setActivityIdentities("U_MINE", []);
  const alone: any = await f.dm.handle(from("list"));
  assert.deepEqual(alone.conversations, []);
  const refused: any = await f.dm.handle(from("send", { id: "C_WORK:55.000001", request: "Again." }));
  assert.deepEqual({ ok: refused.ok, status: refused.status }, { ok: false, status: 403 });
});

test("a dropped connection is refused in words", async () => {
  const down = await fixture({ connection: () => null });
  const offline: any = await down.dm.handle(down.body("list"));
  assert.deepEqual({ ok: offline.ok, status: offline.status }, { ok: false, status: 503 });
  assert.match(offline.error, /chat connection is not available/);
});

test("list and read are the person's own conversations, admitted by the Activity rule", async () => {
  const f = await fixture();
  const listed: any = await f.dm.handle(f.body("list", { status: "open", limit: 5 }));
  assert.deepEqual(listed.conversations.map((row: any) => row.id), ["C_WORK:55.000001", "C_SALES:44.000001"]);
  assert.equal(listed.total, 2);

  const read: any = await f.dm.handle(f.body("read", { id: "C_WORK:55.000001" }));
  assert.equal(read.ok, true);
  assert.equal(read.conversation, "#c_work");
  assert.deepEqual(read.messages, [{ from: "Tiberiu", text: "Please build it" }, { from: "Agent", text: "Building." }]);

  const notMine: any = await f.dm.handle(f.body("read", { id: "C_SECRET:77.000001" }));
  assert.deepEqual({ ok: notMine.ok, status: notMine.status }, { ok: false, status: 403 });
  const unknown: any = await f.dm.handle(f.body("read", { id: "C_GONE:77.000001" }));
  assert.equal(unknown.status, 404);
  const bad: any = await f.dm.handle(f.body("read", { id: "not an id" }));
  assert.equal(bad.status, 400);
  assert.match(bad.error, /list_my_conversations/);
});

test("a request into an existing thread is posted under the person's name, run as them, and reported back", async () => {
  let during: any[] = [];
  const f = await fixture({ service: { runner: async (args: any) => { during = activeRuns(); f.runs.push(args); await delay(5); return { content: "Updated the README.", engine: "codex" }; } } });
  const sent: any = await f.dm.handle(f.body("send", { id: "C_WORK:55.000001", request: "Also update the README." }));
  assert.deepEqual(sent, { ok: true, status: "started", id: "C_WORK:55.000001", conversation: "#c_work", opened: false });
  await f.settled();

  assert.equal(f.posted[0].conversationId, "C_WORK");
  assert.equal(f.posted[0].threadKey, "55.000001");
  assert.equal(f.posted[0].text, "💬 *Tiberiu (via direct message):* Also update the README.");
  assert.equal(f.runs.length, 1);
  const run = f.runs[0];
  assert.equal(run.authorId, "U_MINE", "the turn is authored by the person, never by the agent");
  assert.equal(run.origin, DM_REQUEST_ORIGIN);
  assert.equal(run.channelId, "C_WORK");
  assert.equal(run.threadKey, "55.000001");
  assert.match(run.text, /^Also update the README\.\n\n\[Direct message note: Tiberiu sent this request from their direct message/);

  // Durable while it runs: the row names the origin and where the outcome is reported.
  assert.equal(during.length, 1);
  assert.equal(during[0].id, "dm:id-1");
  assert.equal(during[0].origin, DM_REQUEST_ORIGIN);
  assert.equal(during[0].authorId, "U_MINE");
  assert.deepEqual(during[0].reportTo, { channelId: "D_MINE", threadKey: HOME, label: "#c_work" });
  assert.equal(during[0].voiceExecutionStarted, true);
  assert.equal(activeRuns().length, 0, "a finished request leaves no durable row");

  assert.equal(f.delivered.length, 1, "the answer itself is delivered in the thread it was asked for");
  assert.equal(f.delivered[0].channel, "C_WORK");
  assert.equal(f.records[0].taskKind, "dm-request");
  assert.equal(f.records[0].authorId, "U_MINE");
  assert.equal(f.reports.length, 1);
  assert.deepEqual(f.reports[0].rec, { channelId: "C_WORK", threadKey: "55.000001", reportTo: { channelId: "D_MINE", threadKey: HOME, label: "#c_work" } });
  assert.equal(f.reports[0].outcome.result.content, "Updated the README.");
  assert.equal(f.reports[0].outcome.failure, "");
  assert.deepEqual(f.logs.filter((row) => row.kind === "dm_request"), [{ kind: "dm_request", runId: "dm:id-1", authorId: "U_MINE", channel: "C_WORK", threadKey: "55.000001", opened: false }]);
});

test("a request by channel opens a new visible thread and runs there once", async () => {
  const f = await fixture();
  f.allowedThreads.add("C_SALES:100.000100"); // the thread the person is about to start is theirs
  const sent: any = await f.dm.handle(f.body("send", { channel: "#c_sales", request: "What is the pipeline?" }));
  assert.equal(sent.ok, true);
  assert.equal(sent.opened, true);
  assert.equal(sent.id, "C_SALES:100.000100");
  await f.settled();
  assert.equal(f.posted.length, 1, "the opening message is the request; it is not posted a second time");
  assert.equal(f.posted[0].conversationId, "C_SALES");
  assert.equal(f.posted[0].threadKey, undefined);
  assert.equal(f.posted[0].text, "💬 *Tiberiu (via direct message):* What is the pipeline?");
  assert.deepEqual(f.indexed[0], { channelId: "C_SALES", slug: f.sales.slug, threadKey: "100.000100", creatorId: "U_MINE", botUserId: "U_BOT", title: "What is the pipeline?", posted: { messageId: "100.000100" } });
  assert.equal(f.runs[0].threadKey, "100.000100");
  assert.equal(f.runs[0].authorId, "U_MINE");
  assert.equal(f.reports[0].rec.reportTo.label, "#c_sales");
});

test("another thread of the person's own direct message can take a request; the turn's own thread cannot", async () => {
  const f = await fixture();
  const same: any = await f.dm.handle(f.body("send", { id: `D_MINE:${HOME}`, request: "Loop" }));
  assert.equal(same.status, 400);
  assert.match(same.error, /That conversation is this one/);
  const other: any = await f.dm.handle(f.body("send", { id: "D_MINE:800.000001", request: "Continue the notes" }));
  assert.equal(other.ok, true);
  await f.settled();
  assert.equal(f.runs[0].channelId, "D_MINE");
  assert.equal(f.runs[0].threadKey, "800.000001");
});

test("a request that cannot be accepted posts nothing and starts nothing", async () => {
  const f = await fixture();
  const refused = async (more: Record<string, unknown>, status: number, words: RegExp) => {
    for (const action of ["check", "send"]) {
      const out: any = await f.dm.handle(f.body(action, more));
      assert.equal(out.ok, false, `${action} ${JSON.stringify(more)}`);
      assert.equal(out.status, status, `${action} ${JSON.stringify(more)}`);
      assert.match(out.error, words);
    }
  };
  await refused({ id: "C_WORK:55.000001", request: "   " }, 400, /request was empty/);
  await refused({ request: "Hello" }, 400, /exactly one destination/);
  await refused({ id: "C_WORK:55.000001", channel: "#c_work", request: "Hello" }, 400, /exactly one destination/);
  await refused({ id: "C_SECRET:77.000001", request: "Hello" }, 403, /not authorized to send a request into that conversation/);
  await refused({ channel: "#c_secret", request: "Hello" }, 403, /not authorized to start a conversation in that channel/);
  await refused({ channel: "#nowhere", request: "Hello" }, 404, /No channel named/);
  await refused({ id: "C_WORK:55.000001", request: "Hello", threadKey: "" }, 400, /no thread to report the result back to/);
  assert.equal(f.posted.length, 0);
  assert.equal(f.runs.length, 0);
  assert.equal(activeRuns().length, 0);

  const check: any = await f.dm.handle(f.body("check", { id: "C_WORK:55.000001", request: "Hello" }));
  assert.deepEqual(check, { ok: true, conversation: "#c_work", opens: false });
  const opens: any = await f.dm.handle(f.body("check", { channel: "c_sales", request: "Hello" }));
  assert.deepEqual(opens, { ok: true, conversation: "#c_sales", opens: true });
  assert.equal(f.posted.length, 0, "a check posts nothing and opens no thread");
  assert.equal(activeRuns().length, 0);
});

test("a failed request tells the thread and the direct message; a stopped one says so", async () => {
  const f = await fixture({ service: { runner: async () => { throw new Error("the engine is signed out"); } } });
  await f.dm.handle(f.body("send", { id: "C_WORK:55.000001", request: "Try it" }));
  await f.settled();
  assert.equal(f.reports[0].outcome.result, null);
  assert.equal(f.reports[0].outcome.failure, "the engine is signed out");
  assert.match(f.posted.at(-1).text, /The request from a direct message could not run: the engine is signed out/);
  assert.equal(f.posted.at(-1).conversationId, "C_WORK");
  assert.equal(activeRuns().length, 0);

  // Access lost between acceptance and the start of the turn: nothing runs.
  const g = await fixture({ service: { recordRequest: async () => { g.allowedThreads.delete("C_WORK:55.000001"); return true; } } });
  await g.dm.handle(g.body("send", { id: "C_WORK:55.000001", request: "Try it" }));
  await g.settled();
  assert.equal(g.runs.length, 0);
  assert.match(g.reports[0].outcome.failure, /requester no longer has access to this thread/);
});

test("a person's requests in flight are capped, and the count is given back when one ends", async () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const f = await fixture({ service: { runner: async (args: any) => { f.runs.push(args); await gate; return { content: "ok", engine: "claude" }; } } });
  for (let i = 0; i < MAX_REQUESTS_IN_FLIGHT; i++) {
    const sent: any = await f.dm.handle(f.body("send", { id: "C_WORK:55.000001", request: `Request ${i + 1}` }));
    assert.equal(sent.ok, true, `request ${i + 1}`);
  }
  const over: any = await f.dm.handle(f.body("send", { id: "C_SALES:44.000001", request: "One too many" }));
  assert.equal(over.status, 429);
  assert.match(over.error, /5 of your requests are still running/);
  assert.equal(((await f.dm.handle(f.body("check", { id: "C_SALES:44.000001", request: "One too many" }))) as any).status, 429);
  open();
  await f.settled(MAX_REQUESTS_IN_FLIGHT);
  assert.equal(f.runs.length, MAX_REQUESTS_IN_FLIGHT, "the thread's own queue ran them one after another");
  assert.deepEqual(f.runs.map((run) => run.text.split("\n")[0]), ["Request 1", "Request 2", "Request 3", "Request 4", "Request 5"]);
  await delay(20);
  const again: any = await f.dm.handle(f.body("send", { id: "C_SALES:44.000001", request: "Now there is room" }));
  assert.equal(again.ok, true);
  await f.settled(MAX_REQUESTS_IN_FLIGHT + 1);
});

test("marking Done is the person's own action and never the turn's own thread", async () => {
  const f = await fixture();
  const marked: any = await f.dm.handle(f.body("done", { id: "C_WORK:55.000001" }));
  assert.deepEqual(marked, { ok: true, id: "C_WORK:55.000001", done: true, title: "Build the page" });
  assert.equal(f.done[0].channelId, "C_WORK");
  assert.equal(f.done[0].threadKey, "55.000001");
  assert.equal(f.done[0].userId, "U_MINE");
  const own: any = await f.dm.handle(f.body("done", { id: `D_MINE:${HOME}` }));
  assert.equal(own.status, 400);
  assert.equal(f.done.length, 1);
});

test("the report back into the direct message names the place, links the thread and stays short", async () => {
  const posts: any[] = [];
  const post = async (_client: unknown, message: any) => { posts.push(message); return { messageId: "1.1" }; };
  const client = { chat: { getPermalink: async ({ channel, message_ts }: any) => ({ permalink: `https://chat.example/${channel}/${message_ts}` }) } };
  const rec = { channelId: "C_WORK", threadKey: "55.000001", reportTo: { channelId: "D_MINE", threadKey: HOME, label: "#c_work" } };

  assert.equal(await reportDelegatedResult(client, rec, { result: { content: "Updated the **README**." } }, { post }), true);
  assert.equal(posts[0].conversationId, "D_MINE");
  assert.equal(posts[0].threadKey, HOME);
  assert.match(posts[0].text, /Finished in #c_work/);
  assert.match(posts[0].text, /https:\/\/chat\.example\/C_WORK\/55\.000001/);
  assert.match(posts[0].text, /Updated the \*README\*\./, "formatted for the direct message's own chat system");

  await reportDelegatedResult(client, rec, { result: { content: "x".repeat(4_000) } }, { post });
  assert.match(posts[1].text, /The full answer is in the thread/);
  assert.ok(posts[1].text.length < 2_000);

  await reportDelegatedResult(client, rec, { result: null, failure: "it was stopped" }, { post });
  assert.match(posts[2].text, /The request in #c_work did not finish/);
  assert.match(posts[2].text, /it was stopped/);
  await reportDelegatedResult(client, rec, { result: { content: "  " } }, { post });
  assert.match(posts[3].text, /did not finish.*it returned no answer/s);

  // A voice request has nowhere else to report, and a failing post is never thrown.
  assert.equal(await reportDelegatedResult(client, { channelId: "C_WORK", threadKey: "55.000001" }, { result: { content: "ok" } }, { post }), false);
  assert.equal(await reportDelegatedResult(client, { ...rec, reportTo: { channelId: "D_MINE", threadKey: "", label: "x" } }, { result: { content: "ok" } }, { post }), false);
  assert.equal(await reportDelegatedResult(client, rec, { result: { content: "ok" } }, { post: async () => { throw new Error("down"); } }), false);
  assert.equal(posts.length, 4);
});

test("a request from a direct message is a delegated, interactive user turn that cannot escalate", async () => {
  assert.ok(RUN_ORIGINS.includes(DM_REQUEST_ORIGIN));
  assert.equal(PRINCIPAL_KIND_BY_ORIGIN[DM_REQUEST_ORIGIN], "user");
  assert.deepEqual([...DELEGATED_ORIGINS], [VOICE_CALL_ORIGIN, DM_REQUEST_ORIGIN]);
  assert.ok(isDelegatedOrigin(DM_REQUEST_ORIGIN));
  assert.equal(delegatedKind(DM_REQUEST_ORIGIN)!.taskKind, "dm-request");
  assert.equal(delegatedKind(DM_REQUEST_ORIGIN)!.answerAccess, "delegated");
  assert.equal(delegatedKind(VOICE_CALL_ORIGIN)!.taskKind, "voice-task");
  assert.equal(delegatedKind("slack_foreground"), null);
  assert.equal(delegatedKind("__proto__"), null);
  const source = (file: string) => fs.readFileSync(path.resolve(import.meta.dirname, "..", file), "utf8");
  const run = source("src/gateway/run.js");
  assert.match(run, /INTERACTIVE_RUN_ORIGINS = new Set\(\[[^\]]*"dm_request"/);
  assert.doesNotMatch(run.match(/ESCALATABLE_ORIGINS = new Set\(\[[^\]]*\]/)![0], /dm_request/, "a delegated request never reaches the host");
  assert.match(source("src/gateway/active-runs.js"), /delegated \? rec\.origin : "recovery"/, "a recovered request keeps its origin");
  // The tool's status list is the service's; the tool module itself stays free of gateway code.
  assert.deepEqual([...CONVERSATION_STATUSES], [...CONVERSATION_STATUS_FILTERS]);
  const imports = (file: string) => [...source(file).matchAll(/^import[^;]*?from "([^"]+)";/gms)].map((match) => match[1]);
  assert.deepEqual(imports("src/mcp/tools/my-conversations.ts"), ["zod", "@modelcontextprotocol/sdk/server/mcp.js"]);
  for (const file of ["src/gateway/dm-conversations.ts", "src/gateway/delegated-turn.ts", "src/gateway/conversations.ts"]) {
    assert.ok(!imports(file).some((name) => /(^|\/)slack\//.test(name)), `${file} reaches chat systems only through the conversation surface`);
  }
});
