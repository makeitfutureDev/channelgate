// The approval card "Approve <name> as a ChannelGate user?" at the licence's user limit. A person
// the gateway has no record of counts against the limit when the approval creates their record
// (FEATURES, "One kind of user"): the admin's click is refused with the licence's own message, the
// person stays unapproved with no record, the card says why, and nothing is left half-decided, so
// the person's next message asks again once there is room.
//
// test/license-registration.test.js proves the cap in the store; this proves the card path ends
// in it, through the real approval engine and Slack's click handler.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { getEffectiveLimits } = await import("../src/ee/license.js");
const { requestApproval, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await import("../src/gateway/approval-requests.js");
const { requestAccessOnRefusal } = await import("../src/gateway/access-requests.ts");
const { USER_APPROVAL_ACTION, userApprovalAction, executeUserApproval, setUserApprovalRequester } = await import("../src/gateway/user-approval-requests.ts");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js");

// What server.js wires at boot.
setUserApprovalRequester((request: any) => requestApproval(null, request));
setDurableApprovalExecutor(async (record: any) => record.action?.kind === USER_APPROVAL_ACTION ? executeUserApproval(record) : { ok: false, error: "unexpected action" });
after(() => { setUserApprovalRequester(null); setDurableApprovalExecutor(null); testLicenseEnv(); });

const pendingFor = (requesterId: string) => findPendingApproval(approvalActionKey(userApprovalAction({ requesterId })));
const userCount = () => Number((getDb().prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n);

test("an admin's Approve at the licence's user limit is refused with the limit, creates no user, and the next card decides once there is room", async () => {
  getDb().exec("DELETE FROM users");
  testLicenseEnv({ tier: "free" });
  const limit = getEffectiveLimits().users as number;
  assert.equal(limit, 10, "the fixture licence caps registered users");
  const ADMIN = "U_LIMIT_ADMIN", NEW = "U_LIMIT_NEW";
  await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  for (let i = 1; i < limit; i++) await store.setUser(`U_LIMIT_SEAT_${i}`, { approved: true });
  assert.equal(userCount(), limit, "every seat is taken");

  const posted: any[] = [], updates: any[] = [];
  const client = { chat: {
    postMessage: async (payload: any) => { const record = { ...payload, ts: `2100.${posted.length + 1}` }; posted.push(record); return { ts: record.ts }; },
    postEphemeral: async () => {},
    update: async (payload: any) => { updates.push(payload); },
  } };
  setApprovalClient(client);
  const entry = await store.upsertChannelEntry("C_LIMIT", { name: "limit", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: "C_LIMIT", access: "approved", manageAccess: "members" });
  const meta = await store.getChannelMeta(entry.slug);
  const refuse = () => requestAccessOnRefusal({ channelId: "C_LIMIT", slug: entry.slug, meta, isDM: false, requesterId: NEW, requesterName: "New Person", threadKey: "1700.1" });
  const click = (id: string, ts: string) => handleApprovalClick({
    ack: async () => {}, body: { user: { id: ADMIN }, channel: { id: "C_LIMIT" }, message: { ts } }, action: { action_id: "cg_approve", value: id }, client,
  });

  // The card itself needs no seat: posting it creates no user record.
  assert.deepEqual(await refuse(), { kind: "user", posted: true });
  assert.equal(await store.getUser(NEW), null);
  const first = pendingFor(NEW);
  assert.equal(first.requiredTier, "admin");

  await click(first.id, posted[0].ts);
  const failed = getApprovalRequest(first.id);
  assert.equal(failed.status, "failed", "the approval did not happen");
  assert.match(String(failed.error), new RegExp(`^This ChannelGate install has reached its limit of ${limit} registered users\\. Existing records remain available\\.`));
  assert.equal(await store.getUser(NEW), null, "no record, so nothing that could later read as approved");
  assert.equal(await store.isApproved(NEW), false);
  assert.equal(userCount(), limit, "the limit holds");
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE event = 'user_approved' AND author = ?").get(NEW).n, 0, "no approval is audited");
  // The admin who clicked reads the reason on the card; the card is spent.
  assert.match(JSON.stringify(updates.at(-1)), /reached its limit of 10 registered users/);
  await click(first.id, posted[0].ts);
  assert.equal(getApprovalRequest(first.id).status, "failed", "a second click on the spent card decides nothing");
  assert.equal(await store.getUser(NEW), null);

  // Room is made (a licence without the cap): the person writes again, a new card is posted and
  // the same admin's click now makes them a user.
  assert.equal(pendingFor(NEW), null, "nothing is left pending behind the failed card");
  testLicenseEnv({ tier: "enterprise" });
  assert.deepEqual(await refuse(), { kind: "user", posted: true });
  const second = pendingFor(NEW);
  assert.notEqual(second.id, first.id);
  await click(second.id, posted.at(-1).ts);
  assert.equal(getApprovalRequest(second.id).status, "consumed");
  assert.equal((await store.getUser(NEW)).approved, true);
  assert.equal(userCount(), limit + 1);
});
