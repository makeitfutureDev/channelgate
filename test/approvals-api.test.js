// Admin approvals API (GET /api/approvals, POST /api/approvals/:id, POST
// /api/approvals/thread-choice/:id) — the surface that lets an approval be resolved WITHOUT a real
// Slack client click, which is what previously blocked automation and QA.
//
// Hermetic: it boots the real Express app on an ephemeral loopback port against a scratch gateway
// dir, and raises real approvals through requestApproval() with a fake Slack client — no engine and
// no Slack socket. The point of the file is PARITY: the same request resolved through the API and
// through the Slack button must produce the same decision, the same channel/thread state and the
// same card, differing only in the principal.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;

const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { hashPassword } = await import("../src/web/security.js");
const { createWebApp } = await import("../src/web/app.js");
const { requestApproval, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js");
const { busyThreadChoices, createBusyThreadChoiceStore } = await import("../src/slack/busy-thread-choice.js");
const { runQueue } = await import("../src/slack/message-lifecycle.js");
const { clearActiveRun, listActiveRuns, recordActiveRun } = await import("../src/gateway/active-runs.js");
const { readEvents } = await import("../src/util/logger.js");

const PASSWORD = "approvals-api-password";
const SLUG = "approvals-api";
const CHANNEL = "C_APPROVALS_API";
const ADMIN = "U_AA_ADMIN";
const MEMBER = "U_AA_MEMBER";

await setUser(ADMIN, { name: "AA Admin", approved: true, isAdmin: true });
await setUser(MEMBER, { name: "AA Member", approved: true, isAdmin: false });
await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), channelId: CHANNEL, access: "approved", autoMode: false, adminMode: false, approvedTools: [] });
saveSettings({ adminPassword: await hashPassword(PASSWORD) });

// Fake Slack client: records the card it posts and every edit made to it.
const posted = [];
const updates = [];
const client = {
  chat: {
    postMessage: async (payload) => {
      // The record carries the ts Slack answered with, so a click can name the card it is on.
      const record = { ...payload, ts: `1900.${posted.length + 1}` };
      posted.push(record);
      return { ts: record.ts };
    },
    postEphemeral: async () => {},
    update: async (payload) => updates.push(payload),
    delete: async () => {},
  },
};
setApprovalClient(client);

const app = createWebApp({ slack: { snapshot: () => ({ status: "connected", connected: true }), getClient: () => client } });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
});
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

// This suite tests approval parity, not authenticator signatures. Issue a fixture session for
// the existing admin identity; passkey/browser suites separately verify the login ceremonies.
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
let sessionHeader;
createAdminSession({ headers: {} }, { setHeader: (_name, value) => { sessionHeader = value; } }, ensureUserAdminAccount(ADMIN));
const cookie = sessionHeader.split(";", 1)[0];

const get = (path, headers = {}) => fetch(base + path, { headers });
const post = (path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
const admin = (path, body) => post(path, body, { cookie, "x-cg-request": "1" });

const tick = () => new Promise((r) => setImmediate(r));
const cardId = () => JSON.parse(posted.at(-1).blocks.find((b) => b.type === "actions").elements[0].value).r;

// Raise one real permission approval and return its id (the card is posted, the promise pends).
async function raise(threadKey, toolName = "Bash", toolInput = { command: "npm test" }) {
  const pending = requestApproval(null, { channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey, toolName, toolInput });
  await tick();
  return { pending, id: cardId() };
}

test("every route needs an admin session, and a state-changing one needs the CSRF header", async () => {
  assert.equal((await get("/api/approvals")).status, 401);
  assert.equal((await post("/api/approvals/whatever", { decision: "deny" })).status, 401);
  assert.equal((await post("/api/approvals/thread-choice/whatever", { choice: "cancel" })).status, 401);

  const { pending, id } = await raise("2.001");
  const noCsrf = await post(`/api/approvals/${id}`, { decision: "deny" }, { cookie });
  assert.equal(noCsrf.status, 403);
  assert.match((await noCsrf.json()).error, /X-CG-Request/i);
  // Refused before any decision was applied — the request is still pending and still resolvable.
  assert.equal((await admin(`/api/approvals/${id}`, { decision: "deny" })).status, 200);
  assert.equal((await pending).allow, false);
});

test("GET /api/approvals lists what is waiting, with names and no internal state", async () => {
  const { pending, id } = await raise("2.002", "Bash", { command: "rm -rf build" });
  const body = await (await get("/api/approvals", { cookie })).json();
  const row = body.approvals.find((a) => a.id === id);
  assert.ok(row, "the pending approval is listed");
  assert.equal(row.kind, "permission");
  assert.equal(row.channelId, CHANNEL);
  assert.equal(row.channelName, SLUG);
  assert.equal(row.requesterId, MEMBER);
  assert.equal(row.requesterName, "AA Member");
  assert.equal(row.tool, "Bash");
  assert.equal(row.threadKey, "2.002");
  assert.deepEqual(row.scopes, ["once", "thread", "forever"]);
  assert.match(row.createdAt, /^\d{4}-/);
  assert.ok(Date.parse(row.expiresAt) > Date.parse(row.createdAt), "a volatile card advertises its expiry");
  assert.equal(body.count, body.approvals.length + body.threadChoices.length);
  // The list is a summary, never the machinery: no continuation, no durable action record.
  for (const leaky of ["finish", "action", "workDir", "runKey"]) {
    assert.equal(row[leaky], undefined, `${leaky} must not be served`);
  }
  await admin(`/api/approvals/${id}`, { decision: "deny" });
  await pending;
});

test("approve/deny resolve the waiting run exactly as a click does, and say who decided", async () => {
  const approved = await raise("2.003");
  const okRes = await admin(`/api/approvals/${approved.id}`, { decision: "approve" });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.decision, "approve");
  assert.equal(okBody.scope, "once");
  assert.equal(okBody.resolvedBy, "admin UI");
  const decision = await approved.pending;
  assert.equal(decision.allow, true);
  assert.match(decision.reason, /Approved by the admin UI/);
  // The waiting agent is told a real principal, not a blank that reads like a timeout.
  assert.equal(decision.decidedBy, "admin UI");
  assert.match(JSON.stringify(updates.at(-1)), /Approved by the admin UI/);

  const denied = await raise("2.004");
  await admin(`/api/approvals/${denied.id}`, { decision: "deny" });
  const refusal = await denied.pending;
  assert.equal(refusal.allow, false);
  assert.match(refusal.reason, /Denied by the admin UI/);
});

test("scope thread and scope forever carry the same meaning they do on the buttons", async () => {
  const threadScoped = await raise("2.005", "WebFetch");
  await admin(`/api/approvals/${threadScoped.id}`, { decision: "approve", scope: "thread" });
  assert.equal((await threadScoped.pending).allow, true);
  // The thread allow-list is what makes a multi-step task stop re-asking: the next identical
  // request in the same thread resolves with no card at all.
  const cardsBefore = posted.length;
  const again = await requestApproval(null, { channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey: "2.005", toolName: "WebFetch", toolInput: {} });
  assert.equal(again.allow, true);
  assert.match(again.reason, /pre-approved for this thread/);
  assert.equal(posted.length, cardsBefore, "a thread-approved tool posts no second card");

  const forever = await raise("2.006", "Grep");
  await admin(`/api/approvals/${forever.id}`, { decision: "approve", scope: "forever" });
  assert.equal((await forever.pending).allow, true);
  assert.ok((await getChannelMeta(SLUG)).approvedTools.includes("Grep"), "forever persists to meta.approvedTools");
});

test("agent approvals expose only once and reject broader scopes without consuming the request", async () => {
  const toolName = "One explicit plan";
  const input = { channelId: CHANNEL, slug: SLUG, authorId: MEMBER, threadKey: "2.plan", toolName,
    toolInput: { details: "Reply with an approved marker" }, approvalType: "agent" };
  const pending = requestApproval(null, input);
  await tick();
  const id = cardId();
  try {
    const list = await (await get("/api/approvals", { cookie })).json();
    assert.deepEqual(list.approvals.find((a) => a.id === id).scopes, ["once"]);
    const before = (await getChannelMeta(SLUG)).approvedTools;
    for (const scope of ["thread", "forever"]) {
      const response = await admin(`/api/approvals/${id}`, { decision: "approve", scope });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /scope.*not supported/i);
      assert.ok((await (await get("/api/approvals", { cookie })).json()).approvals.some((a) => a.id === id));
      assert.deepEqual((await getChannelMeta(SLUG)).approvedTools, before);
      assert.equal(readEvents({ limit: 100 }).some((e) => e.event === "approval_resolved_by_admin" && e.approvalId === id), false);
    }
    assert.equal((await admin(`/api/approvals/${id}`, { decision: "approve", scope: "once" })).status, 200);
    assert.equal((await pending).allow, true);
    const repeat = requestApproval(null, input);
    await tick();
    const secondId = cardId();
    assert.notEqual(secondId, id, "a repeated explicit plan still requires a fresh human decision");
    await admin(`/api/approvals/${secondId}`, { decision: "deny" });
    assert.equal((await repeat).allow, false);
  } finally {
    await admin(`/api/approvals/${id}`, { decision: "deny" });
    await pending;
  }
});

test("unknown id → 404, a second resolution → 409, a malformed decision → 400", async () => {
  assert.equal((await admin("/api/approvals/does-not-exist", { decision: "deny" })).status, 404);

  const { pending, id } = await raise("2.007");
  assert.equal((await admin(`/api/approvals/${id}`, { decision: "approve" })).status, 200);
  await pending;
  const replay = await admin(`/api/approvals/${id}`, { decision: "approve" });
  assert.equal(replay.status, 409);
  assert.match((await replay.json()).error, /already resolved/i);

  const bad = await raise("2.008");
  assert.equal((await admin(`/api/approvals/${bad.id}`, { decision: "maybe" })).status, 400);
  assert.equal((await admin(`/api/approvals/${bad.id}`, { decision: "approve", scope: "everywhere" })).status, 400);
  await admin(`/api/approvals/${bad.id}`, { decision: "deny" });
  await bad.pending;
});

test("an API resolution and a Slack click leave identical state, and differ only in the principal", async () => {
  const viaApi = await raise("2.100", "Read");
  await admin(`/api/approvals/${viaApi.id}`, { decision: "approve", scope: "thread" });
  const apiDecision = await viaApi.pending;
  const apiCard = updates.at(-1);

  const viaClick = await raise("2.101", "Read");
  await handleApprovalClick({
    ack: async () => {},
    body: { user: { id: ADMIN }, channel: { id: CHANNEL }, message: { ts: posted.at(-1).ts } },
    action: { action_id: "cg_approve_thread", value: viaClick.id },
    client,
  });
  const clickDecision = await viaClick.pending;
  const clickCard = updates.at(-1);

  assert.equal(apiDecision.allow, clickDecision.allow);
  assert.equal(apiCard.text, clickCard.text);
  const normalize = (blocks, who) => JSON.stringify(blocks).replaceAll(who, "<DECIDER>");
  assert.equal(
    normalize(apiCard.blocks, "the admin UI"),
    normalize(clickCard.blocks, `<@${ADMIN}>`),
    "both paths render the same outcome card",
  );
});

test("a durable background-shell approval executes once through the API and cannot be replayed", async () => {
  const started = [];
  setDurableApprovalExecutor(async (record) => {
    started.push(record.action?.command);
    return { ok: true, id: "job-api-1", label: "durable api job" };
  });
  const decision = await requestApproval(null, {
    channelId: CHANNEL,
    slug: SLUG,
    authorId: ADMIN,
    threadKey: "2.200",
    toolName: "Background shell job (unsandboxed)",
    toolInput: { details: "$ echo durable-api" },
    approvalType: "agent",
    requiredTier: "admin",
    approveText: "Run it",
    durableAction: {
      kind: "background_shell",
      channelId: CHANNEL,
      slug: SLUG,
      authorId: ADMIN,
      threadKey: "2.200",
      command: "echo durable-api",
      label: "durable api job",
      maxMs: 60_000,
    },
  });
  assert.equal(decision.pending, true);
  const id = decision.approvalId;

  const listed = (await (await get("/api/approvals", { cookie })).json()).approvals.find((a) => a.id === id);
  assert.equal(listed.kind, "background_shell");
  assert.equal(listed.durable, true);
  assert.equal(listed.requiredTier, "admin");
  assert.equal(listed.expiresAt, null, "a durable approval never expires — that is the point of it");
  assert.deepEqual(listed.scopes, ["once"], "there is no thread/forever scope for a one-shot action");

  for (const scope of ["thread", "forever"]) {
    const refused = await admin(`/api/approvals/${id}`, { decision: "approve", scope });
    assert.equal(refused.status, 400, "one-shot durable actions cannot accept persistent scopes");
    assert.deepEqual(started, [], "invalid scope must not consume or execute the action");
    assert.ok((await (await get("/api/approvals", { cookie })).json()).approvals.some((a) => a.id === id));
  }
  const res = await admin(`/api/approvals/${id}`, { decision: "approve" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).jobId, "job-api-1");
  assert.deepEqual(started, ["echo durable-api"]);

  const replay = await admin(`/api/approvals/${id}`, { decision: "approve" });
  assert.equal(replay.status, 409);
  assert.deepEqual(started, ["echo durable-api"], "the exact action never runs twice");
  setDurableApprovalExecutor(null);
});

test("every resolution writes an approval_resolved_by_admin event naming the principal, never a value", async () => {
  const { pending, id } = await raise("2.300", "Bash", { command: "curl https://example.test/secret-token" });
  await admin(`/api/approvals/${id}`, { decision: "deny" });
  await pending;
  const event = readEvents({ limit: 50 }).find((e) => e.event === "approval_resolved_by_admin" && e.approvalId === id);
  assert.ok(event, "the resolution is auditable");
  assert.equal(event.principal, "admin UI");
  assert.equal(event.decision, "deny");
  assert.equal(event.channel, CHANNEL);
  assert.equal(event.author, MEMBER);
  assert.equal(event.tool, "Bash");
  assert.doesNotMatch(JSON.stringify(event), /secret-token/, "the audit row records the decision, never the value");
});

// A queued busy-thread card as Slack keeps it: the run ahead, the waiting message and its record.
async function queuedChoice(thread, text, { aheadAuthor = MEMBER } = {}) {
  const key = `${SLUG}::${thread}`;
  const active = { runId: `${key}::active`, authorId: aheadAuthor, controller: new AbortController() };
  await runQueue.acquire(key, active);
  const queued = { runId: `${key}::queued`, authorId: MEMBER };
  const waiting = runQueue.acquire(key, queued);
  recordActiveRun(queued.runId, { channelId: CHANNEL, slug: SLUG, threadKey: thread, authorId: MEMBER, text });
  const choiceId = busyThreadChoices.create({ event: { channel: CHANNEL, user: MEMBER, thread_ts: thread, ts: `${thread}.2`, text },
    runKey: key, queuedRunId: queued.runId, targetRunId: active.runId });
  const cleanup = async () => {
    if (runQueue.activeHandle(key) === active) runQueue.release(key, active);
    if (runQueue.isQueued(key, queued.runId)) runQueue.cancelQueued(key, queued.runId);
    await waiting.catch(() => {});
    if (runQueue.activeHandle(key) === queued) runQueue.release(key, queued);
    clearActiveRun(queued.runId);
    busyThreadChoices.discard(choiceId);
  };
  return { key, active, queued, choiceId, cleanup };
}

test("busy-thread cards: cancel drops the waiting message; unknown and claimed ids refuse", async () => {
  assert.equal((await admin("/api/approvals/thread-choice/nope", { choice: "cancel" })).status, 404);
  const q = await queuedChoice("2.400", "and also check the logs");
  try {
    const listed = (await (await get("/api/approvals", { cookie })).json()).threadChoices.find((c) => c.id === q.choiceId);
    assert.ok(listed, "the busy-thread card is listed beside the approvals");
    assert.equal(listed.requesterId, MEMBER);
    assert.deepEqual(listed.choices, ["steer", "cancel"]);

    assert.equal((await admin(`/api/approvals/thread-choice/${q.choiceId}`, { choice: "sideways" })).status, 400);
    const res = await admin(`/api/approvals/thread-choice/${q.choiceId}`, { choice: "cancel" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).cancelled, true);
    assert.equal(runQueue.isQueued(q.key, q.queued.runId), false, "the waiting message is dropped");
    assert.equal(listActiveRuns().some((r) => r.id === q.queued.runId), false);
    assert.equal(q.active.controller.signal.aborted, false, "the run in progress keeps going");
    assert.equal(busyThreadChoices.take(q.choiceId, MEMBER).ok, false, "the row is gone, so no click can resurrect it");
    assert.equal((await admin(`/api/approvals/thread-choice/${q.choiceId}`, { choice: "cancel" })).status, 404);
  } finally {
    await q.cleanup();
  }
});

test("busy-thread cards: steer moves the queued message first and interrupts; queue acknowledges and changes nothing", async () => {
  const steer = await queuedChoice("2.500", "actually, do the other thing");
  try {
    const res = await admin(`/api/approvals/thread-choice/${steer.choiceId}`, { choice: "steer" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).accepted, true);
    assert.equal(steer.active.controller.signal.aborted, true, "the run ahead is interrupted");
    assert.equal(busyThreadChoices.get(steer.choiceId), null);
  } finally {
    await steer.cleanup();
  }
  const queue = await queuedChoice("2.510", "and then this");
  try {
    const res = await admin(`/api/approvals/thread-choice/${queue.choiceId}`, { choice: "queue" });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).accepted, true);
    assert.equal(runQueue.isQueued(queue.key, queue.queued.runId), true, "the message keeps its place");
    assert.equal(queue.active.controller.signal.aborted, false);
    assert.equal(busyThreadChoices.get(queue.choiceId), null, "the card is closed");
  } finally {
    await queue.cleanup();
  }
});

test("busy-thread cards: a steer kept queued behind another person's run is reported and audited as not applied", async () => {
  const kept = await queuedChoice("2.520", "kept by the admin API", { aheadAuthor: ADMIN });
  try {
    const res = await admin(`/api/approvals/thread-choice/${kept.choiceId}`, { choice: "steer" });
    assert.equal(res.status, 200, "the HTTP contract is unchanged");
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.accepted, false);
    assert.equal(body.cancelled, false);
    assert.equal(body.outcome, "other-author");
    assert.equal(body.stillQueued, true);
    assert.match(body.reason, /belongs to another person/);
    assert.equal(kept.active.controller.signal.aborted, false, "the other person's run is not interrupted");
    assert.equal(runQueue.isQueued(kept.key, kept.queued.runId), true, "the message is still queued");
    assert.ok(busyThreadChoices.get(kept.choiceId), "the card can still be answered");
    const events = readEvents({ limit: 50 }).filter((e) => e.approvalId === kept.choiceId);
    assert.equal(events.some((e) => e.event === "approval_resolved_by_admin"), false, "a kept steer is not a resolution");
    const notApplied = events.find((e) => e.event === "approval_not_applied_by_admin");
    assert.equal(notApplied?.outcome, "other-author");
    assert.equal(notApplied?.stillQueued, true);

    const cancel = await admin(`/api/approvals/thread-choice/${kept.choiceId}`, { choice: "cancel" });
    const cancelled = await cancel.json();
    assert.equal(cancelled.accepted, true);
    assert.equal(cancelled.outcome, "cancelled");
    assert.equal(cancelled.stillQueued, false);
    assert.equal(readEvents({ limit: 50 }).find((e) => e.event === "approval_resolved_by_admin" && e.approvalId === kept.choiceId)?.outcome, "cancelled");
  } finally {
    await kept.cleanup();
  }
});

test("busy-thread cards: a record from before queued cards is not listed, answers 404 expired and never re-enters the pipeline", async () => {
  const event = { channel: CHANNEL, user: MEMBER, ts: "2.600", text: "LEGACY-API-ASK-FIRST" };
  // Written as a pre-0.7.0 daemon did (ask first; the message never ran).
  const choiceId = createBusyThreadChoiceStore().create({ event, options: { botUserId: "U_BOT" } });
  try {
    assert.equal((await (await get("/api/approvals", { cookie })).json()).threadChoices.some((c) => c.id === choiceId), false);
    for (const choice of ["steer", "queue"]) {
      const res = await admin(`/api/approvals/thread-choice/${choiceId}`, { choice });
      assert.equal(res.status, 404, choice);
      assert.match((await res.json()).error, /already been used, stopped, or expired/);
    }
    assert.equal(busyThreadChoices.get(choiceId), null, "the stale record is dropped");
    assert.equal(listActiveRuns().some((r) => r.text === event.text), false, "no turn was accepted");
    assert.equal(readEvents({ limit: 50 }).some((e) => e.event === "approval_resolved_by_admin" && e.approvalId === choiceId), false, "nothing was decided");
  } finally {
    busyThreadChoices.discard(choiceId);
  }
});
