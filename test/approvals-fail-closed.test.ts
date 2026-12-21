// The fail-closed paths of the approval decision engine (src/gateway/approvals.ts): what happens
// when the durable row cannot be saved, the card cannot be posted, the decision links a connection
// depends on cannot be delivered, nobody decides in time, a durable request is denied or answered
// with a comment, the daemon's durable executor is not registered yet, or that executor throws.
// Each case asserts what a person and the gateway can observe: the answer the waiting call gets,
// the stored row's state (or its absence), what the card is repainted to, the links that die with
// a refused request, and that nothing runs twice.
import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const { setUser, saveChannelMeta } = await load("../src/config/store.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { getDb } = await load("../src/db/index.js");
const {
  requestApproval, lookupApproval, listPendingApprovals, handlePlatformApproval, setDurableApprovalExecutor, DURABLE_APPROVALS_UNAVAILABLE,
} = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await load("../src/gateway/approval-requests.js");
const { setApprovalClient } = await load("../src/slack/approvals.js"); // also registers the Block Kit card renderer

const SLACK = "C_FAIL_CLOSED", SLUG = "fail-closed", ADMIN = "U_FAIL_CLOSED_ADMIN";
const CHAT = "gchat:spaces/fail-closed", CHAT_SLUG = "chat-fail-closed", CHAT_AUTHOR = "users/fail-closed-author";
await setUser(ADMIN, { name: "Fail Closed Admin", approved: true, isAdmin: true });
await setUser(CHAT_AUTHOR, { name: "Chat Author", approved: true });
await saveChannelMeta(SLUG, { channelId: SLACK, platform: "slack", access: "approved", autoMode: false, adminMode: false });
await saveChannelMeta(CHAT_SLUG, { channelId: CHAT, platform: "googlechat", access: "approved", autoMode: false, adminMode: false });
after(() => { setApprovalClient(null); setDurableApprovalExecutor(null); });

const tick = () => new Promise((resolve) => setImmediate(resolve));

// A Slack client double. `post` decides what chat.postMessage answers (a ts, a throw, no ts).
function slackClient(post: (payload: Row, n: number) => Promise<Row> = async (_payload, n) => ({ ts: `1900.${n}` })) {
  const posted: Row[] = [], updates: Row[] = [];
  return {
    posted, updates,
    chat: {
      postMessage: async (payload: Row) => { posted.push(payload); return post(payload, posted.length); },
      postEphemeral: async () => {},
      update: async (payload: Row) => { updates.push(payload); return { ok: true }; },
    },
  };
}

let threadSeq = 0;
const shellAction = (command: string, threadKey = `1900.${++threadSeq}`) => ({
  kind: "background_shell", channelId: SLACK, slug: SLUG, authorId: ADMIN, threadKey, command, label: `fail-closed ${command}`, maxMs: 60_000,
});
const askDurable = (action: Row, channelId = SLACK, slug = SLUG, authorId = ADMIN) => requestApproval(null, {
  channelId, slug, authorId, threadKey: action.threadKey, toolName: "Background shell job (unsandboxed)",
  toolInput: { details: `$ ${action.command}` }, approvalType: "agent", requiredTier: channelId === SLACK ? "admin" : "",
  approveText: "Run it", denyText: "Deny", durableAction: action,
});
const rowsFor = (actionKey: string) => (getDb().prepare("SELECT id, status FROM approval_requests WHERE action_key = ?").all(actionKey) as Row[])
  .map((row) => ({ id: row.id, status: row.status }));

// ── Which requests are the same request ─────────────────────────────────────────
// A durable request is reused only while its action key matches (one pending row per key). The key
// must carry every field that changes what is authorized, and only those: a field left out would
// let one click authorize a different action; a field kept in would post duplicate cards.

test("the durable action key separates every authority-bearing field of each kind and ignores the rest", () => {
  const key = approvalActionKey;
  const shell = shellAction("echo key", "1900.k1");
  assert.equal(key(shell), key({ ...shell, label: "renamed card" }), "wording never makes a second authorization");
  for (const field of ["command", "workDir", "threadKey", "authorId", "channelId", "slug"]) {
    assert.notEqual(key(shell), key({ ...shell, [field]: `${shell[field as keyof typeof shell] || ""}-other` }), `background_shell ${field}`);
  }
  assert.notEqual(key(shell), key({ ...shell, maxMs: 120_000 }), "background_shell maxMs");

  // One card per secret and server, whichever thread or author tripped it.
  const secret = { kind: "secret_host", channelId: SLACK, slug: SLUG, secretName: "API_TOKEN", scope: "channel", ownerId: "", host: "api.example.com", entrySetAt: 5 };
  assert.equal(key({ ...secret, threadKey: "1", authorId: "U1" }), key({ ...secret, threadKey: "2", authorId: "U2" }));
  for (const [field, value] of [["host", "evil.example.com"], ["secretName", "OTHER"], ["scope", "personal"], ["ownerId", "U9"], ["entrySetAt", 6]] as [string, unknown][]) {
    assert.notEqual(key(secret), key({ ...secret, [field]: value }), `secret_host ${field}`);
  }

  // One card per exact call: argument order is not a difference, an argument value is.
  const call = { kind: "control_plane", channelId: SLACK, slug: SLUG, authorId: ADMIN, threadKey: "1", tool: "change_setting", tier: "admin" };
  assert.equal(key({ ...call, args: { a: 1, b: { c: 2, d: 3 } } }), key({ ...call, args: { b: { d: 3, c: 2 }, a: 1 } }));
  assert.notEqual(key({ ...call, args: { a: 1 } }), key({ ...call, args: { a: 2 } }));
  assert.notEqual(key({ ...call, args: {} }), key({ ...call, args: {}, tier: "manage" }));
  assert.notEqual(key({ ...call, args: {} }), key({ ...call, args: {}, tool: "other_tool" }));

  const forks = { kind: "thread_forks", channelId: SLACK, slug: SLUG, authorId: ADMIN, threadKey: "1", forks: [{ prompt: "a" }], sourceSessionId: "s1", sourceEngine: "e1", sourceScope: "thread" };
  assert.notEqual(key(forks), key({ ...forks, forks: [{ prompt: "b" }] }));
  assert.notEqual(key(forks), key({ ...forks, sourceSessionId: "s2" }));

  // One card per file content per channel, whichever thread or author.
  const agy = { kind: "agy_workspace_config", channelId: SLACK, slug: SLUG, path: ".agents/mcp.json", sha256: "aa" };
  assert.equal(key({ ...agy, threadKey: "1", authorId: "U1" }), key({ ...agy, threadKey: "2", authorId: "U2" }));
  assert.notEqual(key(agy), key({ ...agy, sha256: "bb" }));
  assert.notEqual(key(agy), key({ ...agy, path: ".agents/hooks.json" }));

  // One card per person per channel; one card per person across the whole gateway.
  const access = { kind: "channel_access", channelId: SLACK, slug: SLUG, authorId: "U_PERSON" };
  assert.equal(key({ ...access, threadKey: "1" }), key({ ...access, threadKey: "2" }));
  assert.notEqual(key(access), key({ ...access, authorId: "U_OTHER" }));
  const person = { kind: "user_approval", authorId: "U_PERSON" };
  assert.equal(key({ ...person, channelId: "C1", slug: "one", threadKey: "1" }), key({ ...person, channelId: "C2", slug: "two", threadKey: "2" }));
  assert.notEqual(key(person), key({ ...person, authorId: "U_OTHER" }));

  const instructions = { kind: "channel_instructions", channelId: SLACK, slug: SLUG, authorId: ADMIN, threadKey: "1", text: "Be brief", mode: "replace", fingerprint: "f1" };
  for (const [field, value] of [["text", "Be verbose"], ["mode", "append"], ["fingerprint", "f2"]]) {
    assert.notEqual(key(instructions), key({ ...instructions, [field]: value }), `channel_instructions ${field}`);
  }
  // Two kinds never share a key, even with the same common fields.
  assert.notEqual(key({ ...shell, kind: "background_shell" }), key({ ...shell, kind: "channel_instructions" }));
});

// ── Saving the durable row ──────────────────────────────────────────────────────

test("a durable request that loses the pending-action race to another writer reuses the winner, posts nothing, and the next request restores the winner's card once", async () => {
  const client = slackClient();
  setApprovalClient(client);
  const action = shellAction("echo race");
  const key = approvalActionKey(action);
  // Another connection (the stdio entry of the control server opens the same database) inserts the
  // same pending action between this request's lookup and its insert. The trigger stands in for
  // that writer: it inserts the winner row, then fails this insert the way the partial unique
  // index does. RAISE(FAIL) keeps the winner, as the other connection's committed row would be.
  const db = getDb();
  db.exec(`CREATE TEMP TRIGGER fail_closed_race BEFORE INSERT ON main.approval_requests
    WHEN NEW.action_key = '${key}' AND NEW.id <> 'fail-closed-winner' BEGIN
      INSERT INTO main.approval_requests(id, action_key, status, created_ms, updated_ms, data)
        VALUES('fail-closed-winner', NEW.action_key, 'pending', 1, 1, NEW.data);
      SELECT RAISE(FAIL, 'UNIQUE constraint failed: approval_requests.action_key');
    END`);
  let answer: Row;
  try {
    answer = await askDurable(action);
  } finally {
    db.exec("DROP TRIGGER fail_closed_race");
  }
  assert.deepEqual(answer, { allow: false, pending: true, approvalId: "fail-closed-winner", reason: "approval is already pending" });
  assert.deepEqual(rowsFor(key), [{ id: "fail-closed-winner", status: "pending" }], "only the winner's row exists");
  assert.equal(client.posted.length, 0, "the loser posts no second card");

  // The winner's own card was never recorded (its writer stopped before posting): the next identical
  // request posts it for the winner's id, once, and records its message.
  const again = await askDurable(action);
  assert.equal(again.approvalId, "fail-closed-winner");
  assert.equal(again.pending, true);
  assert.equal(client.posted.length, 1);
  assert.equal(findPendingApproval(key).msgTs, "1900.1");
  await askDurable(action);
  assert.equal(client.posted.length, 1, "a recorded card is not posted again");
});

test("any other failure to save a durable request refuses it: no row, no card, and the error is named", async () => {
  const client = slackClient();
  setApprovalClient(client);
  const action = shellAction("echo unsaved");
  const key = approvalActionKey(action);
  const db = getDb();
  db.exec(`CREATE TEMP TRIGGER fail_closed_io BEFORE INSERT ON main.approval_requests
    WHEN NEW.action_key = '${key}' BEGIN SELECT RAISE(ABORT, 'disk I/O error (fixture)'); END`);
  let answer: Row;
  try {
    answer = await askDurable(action);
  } finally {
    db.exec("DROP TRIGGER fail_closed_io");
  }
  assert.equal(answer.allow, false);
  assert.equal(answer.pending, undefined, "nothing is pending");
  assert.equal(answer.approvalId, undefined);
  assert.equal(answer.reason, "couldn't persist the approval request: disk I/O error (fixture)");
  assert.deepEqual(rowsFor(key), []);
  assert.equal(client.posted.length, 0, "no card is posted for a request that was not saved");
});

// ── Posting the card ────────────────────────────────────────────────────────────

test("a durable card that cannot be posted leaves no row behind, so the same request asks again with a fresh card", async () => {
  // Slack refuses the post, and Slack answers without a usable message ts: both are a card nobody can decide.
  for (const [name, post] of [
    ["throws", async () => { throw new Error("channel_not_found"); }],
    ["no ts", async () => ({ ok: true })],
  ] as [string, () => Promise<Row>][]) {
    const failing = slackClient(post);
    setApprovalClient(failing);
    const action = shellAction(`echo unposted ${name}`);
    const key = approvalActionKey(action);
    const answer = await askDurable(action);
    assert.equal(answer.allow, false, name);
    assert.equal(answer.pending, undefined, name);
    assert.match(answer.reason, /^couldn't post the approval prompt: /, name);
    assert.match(answer.reason, name === "throws" ? /channel_not_found/ : /no usable message ts/, name);
    assert.equal(failing.posted.length, 1, name);
    assert.deepEqual(rowsFor(key), [], `${name}: the row is deleted`);
    assert.ok(!listPendingApprovals().some((row: Row) => row.label === action.label), `${name}: nothing is listed as pending`);

    // Not "still pending; the existing button remains active": a working client gets a new card.
    const working = slackClient();
    setApprovalClient(working);
    const retry = await askDurable(action);
    assert.equal(retry.pending, true, name);
    assert.equal(working.posted.length, 1, name);
    assert.equal(rowsFor(key).length, 1, name);
  }
});

test("a chat connection whose card post returns no message identity is treated as a failed post: no row is kept", async () => {
  const google = { platform: "googlechat", ready: () => true, post: async () => ({}), edit: async () => {}, openDm: async () => "" };
  registerTransport("googlechat", { getConnector: () => google });
  try {
    const action = { ...shellAction("echo no identity"), channelId: CHAT, slug: CHAT_SLUG, authorId: CHAT_AUTHOR };
    const answer = await askDurable(action, CHAT, CHAT_SLUG, CHAT_AUTHOR);
    assert.equal(answer.allow, false);
    assert.equal(answer.pending, undefined);
    assert.equal(answer.reason, "couldn't post the approval prompt: Approval delivery returned no message identity");
    assert.deepEqual(rowsFor(approvalActionKey(action)), []);
  } finally { unregisterTransport("googlechat"); }
});

test("a volatile card that cannot be posted answers the waiting call at once and leaves nothing pending", async () => {
  const failing = slackClient(async () => { throw new Error("not_in_channel"); });
  setApprovalClient(failing);
  const answer = await requestApproval(null, { channelId: SLACK, slug: SLUG, authorId: ADMIN, threadKey: "1900.700",
    toolName: "Plan: unposted volatile", toolInput: { details: "fixture" }, approvalType: "agent" });
  assert.deepEqual(answer, { allow: false, reason: "couldn't post the approval prompt: not_in_channel" });
  assert.ok(!listPendingApprovals().some((row: Row) => row.tool === "Plan: unposted volatile"));
});

// ── Decision links a connection depends on ──────────────────────────────────────
// A Google Chat app on the Pub/Sub connection shows no buttons whose clicks arrive: its requests are
// decided only through private links. When the private message cannot be delivered, nobody could
// ever decide the card, so the request is refused instead of left pending.

function pubSubChat() {
  const posts: Row[] = [], edits: Row[] = [];
  const google = {
    platform: "googlechat", ready: () => true,
    post: async (payload: Row) => { posts.push(payload); return { messageId: `spaces/fail-closed/messages/${posts.length}` }; },
    edit: async (payload: Row) => { edits.push(payload); },
    // The person has no direct message with the app: the private links have nowhere to go.
    openDm: async () => "",
  };
  registerTransport("googlechat", { getConnector: () => google });
  return { posts, edits };
}
const linkTokensSince = (rowid: number) => getDb().prepare(
  "SELECT rowid, approval_id, action, scope, used_ms FROM approval_link_tokens WHERE rowid > ? ORDER BY rowid").all(rowid) as Row[];
const lastTokenRow = () => Number((getDb().prepare("SELECT coalesce(max(rowid), 0) AS n FROM approval_link_tokens").get() as Row).n);

test("a durable request whose required decision links cannot be delivered is refused, deleted, and its minted links are dead", async () => {
  const { posts } = pubSubChat();
  const before = lastTokenRow();
  try {
    const action = { ...shellAction("echo linkless"), channelId: CHAT, slug: CHAT_SLUG, authorId: CHAT_AUTHOR };
    const answer = await askDurable(action, CHAT, CHAT_SLUG, CHAT_AUTHOR);
    assert.deepEqual(answer, { allow: false, reason: "Approval refused: private decision links could not be delivered." });
    assert.deepEqual(rowsFor(approvalActionKey(action)), [], "the saved request is deleted");
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /Check your private chat for decision links/);
    // The links were minted for the requester's own choices on a sign-off (approve once with the
    // card's own label, deny) and every one of them was retired with the refusal.
    const tokens = linkTokensSince(before);
    assert.deepEqual(tokens.map((row) => [row.action, row.scope]), [["approve", "once"], ["deny", ""]]);
    assert.ok(tokens.every((row) => row.used_ms > 0), "no link to a refused request stays spendable");
    const id = tokens[0].approval_id;
    assert.equal(getApprovalRequest(id), null);
    // A late decision by id finds a request already handled, never a live one.
    const late = lookupApproval(id);
    assert.equal(late.entry, null);
    assert.equal(late.resolved, true);
  } finally { unregisterTransport("googlechat"); }
});

test("a volatile request whose required decision links cannot be delivered is refused and its room notice says so", async () => {
  const { posts, edits } = pubSubChat();
  try {
    const answer = await requestApproval(null, { channelId: CHAT, slug: CHAT_SLUG, authorId: CHAT_AUTHOR, threadKey: "spaces/fail-closed/threads/t1",
      toolName: "Plan: linkless volatile", toolInput: { details: "fixture" }, approvalType: "agent" });
    assert.deepEqual(answer, { allow: false, reason: "Approval refused: private decision links could not be delivered." });
    assert.ok(!listPendingApprovals().some((row: Row) => row.tool === "Plan: linkless volatile"), "nothing waits on the card");
    await tick();
    assert.equal(edits.length, 1);
    assert.equal(posts.length, 1);
    assert.equal(edits[0].messageId, "spaces/fail-closed/messages/1", "the posted notice is the one rewritten");
    assert.match(edits[0].text, /refused because private decision links could not be delivered/);
  } finally { unregisterTransport("googlechat"); }
});

// ── Nobody decides ──────────────────────────────────────────────────────────────

test("a volatile card nobody decides within four minutes refuses the call and is repainted as expired", async () => {
  const client = slackClient();
  setApprovalClient(client);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const pending = requestApproval(null, { channelId: SLACK, slug: SLUG, authorId: ADMIN, threadKey: "1900.800",
      toolName: "Plan: nobody clicks", toolInput: { details: "fixture" }, approvalType: "agent" });
    let row: Row | undefined;
    for (let i = 0; i < 50 && !row; i++) { await tick(); row = listPendingApprovals().find((r: Row) => r.tool === "Plan: nobody clicks"); }
    assert.ok(row, "the card is pending");
    assert.equal(row.expiresAt - row.createdAt, 4 * 60 * 1000);
    mock.timers.tick(4 * 60 * 1000 - 1);
    await tick();
    assert.ok(lookupApproval(row.id).entry, "still decidable a moment before the deadline");
    mock.timers.tick(1);
    assert.deepEqual(await pending, { allow: false, reason: "approval timed out (no one clicked)" });
    await tick();
    assert.equal(client.updates.length, 1);
    assert.equal(client.updates[0].ts, "1900.1", "the posted card is the one repainted");
    assert.equal(client.updates[0].text, "Approval expired");
    assert.match(JSON.stringify(client.updates[0].blocks), /Nobody clicked within 4 minutes; the request was refused/);
    // The expired card decides nothing any more.
    const late = await handlePlatformApproval({ id: row.id, conversationId: SLACK, messageId: "1900.1", actorId: ADMIN, decision: "approve", scope: "once" });
    assert.equal(late.ok, false);
    assert.equal(late.code, 404);
  } finally { mock.timers.reset(); }
});

// ── Deciding ────────────────────────────────────────────────────────────────────

test("a comment on a volatile sign-off refuses it with the comment and repaints the card as resolved", async () => {
  const client = slackClient();
  setApprovalClient(client);
  const pending = requestApproval(null, { channelId: SLACK, slug: SLUG, authorId: ADMIN, threadKey: "1900.900",
    toolName: "Plan: commented", toolInput: { details: "fixture" }, approvalType: "agent" });
  await tick();
  const id = listPendingApprovals().find((r: Row) => r.tool === "Plan: commented")!.id;
  const result = await handlePlatformApproval({ id, conversationId: SLACK, messageId: "1900.1", actorId: ADMIN, decision: "comment", comment: "Only the notes folder, please" });
  assert.deepEqual(result, { ok: true, decision: "deny", scope: "", outcome: `Changes requested by <@${ADMIN}>` });
  const answer = await pending;
  assert.equal(answer.allow, false);
  assert.equal(answer.comment, "Only the notes folder, please");
  assert.equal(answer.decidedBy, ADMIN);
  assert.equal(client.updates.at(-1)!.text, "Resolved");
  assert.match(JSON.stringify(client.updates.at(-1)!.blocks), /Only the notes folder, please/);
  const again = await handlePlatformApproval({ id, conversationId: SLACK, messageId: "1900.1", actorId: ADMIN, decision: "approve", scope: "once" });
  assert.equal(again.code, 409);
});

async function durableCard(command: string) {
  const client = slackClient();
  setApprovalClient(client);
  const action = shellAction(command);
  const answer = await askDurable(action);
  assert.equal(answer.pending, true);
  return { client, id: answer.approvalId as string, cardTs: client.posted.length ? "1900.1" : "", action };
}
const click = (id: string, cardTs: string, extra: Row) => handlePlatformApproval({ id, conversationId: SLACK, messageId: cardTs, actorId: ADMIN, ...extra });

test("a denied durable request is recorded as denied, owed to its thread, repainted, executes nothing, and cannot be decided again", async () => {
  const executed: Row[] = [];
  setDurableApprovalExecutor(async (record: Row) => { executed.push(record); return { ok: true, id: "job-never" }; });
  const { client, id, cardTs } = await durableCard("echo denied");

  const denied = await click(id, cardTs, { decision: "deny" });
  assert.deepEqual(denied, { ok: true, decision: "deny", scope: "", outcome: `Denied by <@${ADMIN}>` });
  const row = getApprovalRequest(id);
  assert.equal(row.status, "denied");
  assert.equal(row.decidedBy, ADMIN);
  assert.equal(row.reason, `Denied by <@${ADMIN}>`);
  assert.equal(row.comment, undefined);
  assert.equal(row.sessionNote, "due", "the thread's next turn is told the outcome");
  assert.equal(client.updates.length, 1);
  assert.equal(client.updates[0].ts, cardTs);
  assert.equal(client.updates[0].text, "Denied");

  // A second click, of either kind, is refused and changes nothing.
  for (const extra of [{ decision: "deny" }, { decision: "approve", scope: "once" }]) {
    const again = await click(id, cardTs, extra);
    assert.equal(again.ok, false);
    assert.equal(again.code, 409);
  }
  // The stale entry a click handler may still hold cannot be decided either (the row's CAS).
  const { applyApprovalDecision } = await import("../src/gateway/approvals.ts");
  const stale = { ...row, status: "pending" };
  assert.deepEqual(await applyApprovalDecision({ id, entry: stale, durable: true, decision: "deny", actorId: ADMIN }),
    { ok: false, code: 409, error: "this approval was already handled" });
  assert.deepEqual(await applyApprovalDecision({ id, entry: stale, durable: true, decision: "approve", actorId: ADMIN }),
    { ok: false, code: 409, error: "this approval was already handled" });
  assert.equal(executed.length, 0, "a denied action never runs");
  assert.equal(getApprovalRequest(id).status, "denied");
  assert.equal(client.updates.length, 1);
});

test("a comment on a durable request is a denial that keeps the comment and repaints the card as resolved", async () => {
  const executed: Row[] = [];
  setDurableApprovalExecutor(async (record: Row) => { executed.push(record); return { ok: true, id: "job-never" }; });
  const { client, id, cardTs } = await durableCard("echo commented");
  const result = await click(id, cardTs, { decision: "comment", comment: "Run it with --dry-run first" });
  assert.deepEqual(result, { ok: true, decision: "deny", scope: "", outcome: `Changes requested by <@${ADMIN}>` });
  const row = getApprovalRequest(id);
  assert.equal(row.status, "denied");
  assert.equal(row.comment, "Run it with --dry-run first");
  assert.equal(row.reason, `Changes requested by <@${ADMIN}>`);
  assert.equal(client.updates.at(-1)!.text, "Resolved");
  assert.match(JSON.stringify(client.updates.at(-1)!.blocks), /Run it with --dry-run first/);
  assert.equal(executed.length, 0);
});

test("approving a durable request before the daemon registered its executor keeps it pending, and it runs once when the executor arrives", async () => {
  setDurableApprovalExecutor(null);
  const { client, id, cardTs } = await durableCard("echo early");
  const early = await click(id, cardTs, { scope: "once" });
  assert.deepEqual(early, { ok: false, code: 503, error: DURABLE_APPROVALS_UNAVAILABLE });
  assert.equal(getApprovalRequest(id).status, "pending", "the request is not consumed by a click that could not run it");
  assert.equal(client.updates.length, 0, "the card keeps its buttons");
  assert.ok(lookupApproval(id).entry);

  const executed: Row[] = [];
  setDurableApprovalExecutor(async (record: Row) => { executed.push(record); return { ok: true, id: "job-early", label: "early job" }; });
  const later = await click(id, cardTs, { scope: "once" });
  assert.equal(later.ok, true);
  assert.equal(later.jobId, "job-early");
  assert.equal(executed.length, 1);
  assert.equal(executed[0].action.command, "echo early");
  assert.equal(getApprovalRequest(id).status, "consumed");
  assert.equal((await click(id, cardTs, { scope: "once" })).code, 409);
  assert.equal(executed.length, 1);
});

test("an executor that throws fails the approved request with its message, repaints the card, and never runs it again", async () => {
  let calls = 0;
  setDurableApprovalExecutor(async () => { calls += 1; throw new Error("container runtime unavailable"); });
  const { client, id, cardTs } = await durableCard("echo throws");
  const result = await click(id, cardTs, { scope: "once" });
  assert.deepEqual(result, { ok: false, code: 502, decision: "approve", started: false, error: "container runtime unavailable" });
  const row = getApprovalRequest(id);
  assert.equal(row.status, "failed");
  assert.equal(row.error, "container runtime unavailable");
  assert.equal(row.decidedBy, ADMIN);
  assert.equal(row.sessionNote, "due", "the thread's next turn is told it failed");
  assert.equal(client.updates.at(-1)!.text, "Approved action could not start");
  assert.match(JSON.stringify(client.updates.at(-1)!.blocks), /container runtime unavailable/);
  assert.equal(lookupApproval(id).resolved, true);
  assert.equal((await click(id, cardTs, { scope: "once" })).code, 409);
  assert.equal(calls, 1, "a failed approval is not retried by a second click");
});
