// A click is bound to the card it was posted as. A click that names a real pending approval but
// arrives from another message or another conversation decides nothing (one-kind-of-user.test.ts
// holds that), tells the clicker privately, and is an Audit feed event: `approval_click_mismatch`
// with the conversation the click came from, the approval it named and who clicked. A click on the
// card itself writes no such row.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const load = (name: string) => import(name);
const store = await load("../src/config/store.js");
const { getDb } = await load("../src/db/index.js");
const { requestApproval, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await load("../src/gateway/approval-requests.js");
const { requestAccessOnRefusal } = await import("../src/gateway/access-requests.ts");
const { USER_APPROVAL_ACTION, userApprovalAction, executeUserApproval, setUserApprovalRequester } = await import("../src/gateway/user-approval-requests.ts");
const { handleApprovalClick, setApprovalClient } = await load("../src/slack/approvals.js");

setUserApprovalRequester((request: any) => requestApproval(null, request));
setDurableApprovalExecutor(async (record: any) => record.action?.kind === USER_APPROVAL_ACTION ? executeUserApproval(record) : { ok: false, error: "unexpected action" });
after(() => { setUserApprovalRequester(null); setDurableApprovalExecutor(null); });

const mismatches = () => (getDb().prepare("SELECT channel, data FROM events WHERE event = 'approval_click_mismatch' ORDER BY id").all() as Row[])
  .map((row) => ({ channel: row.channel, ...JSON.parse(row.data || "{}") }));

test("a click carrying another message's timestamp, or another conversation, is audited once each and decides nothing; the card's own click is not", async () => {
  const ADMIN = "U_CLICK_ADMIN", NEW = "U_CLICK_NEW";
  await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const posted: Row[] = [], whispers: Row[] = [];
  const client = { chat: {
    postMessage: async (payload: Row) => { const record = { ...payload, ts: `2200.${posted.length + 1}` }; posted.push(record); return { ts: record.ts }; },
    postEphemeral: async (payload: Row) => { whispers.push(payload); },
    update: async () => {},
  } };
  setApprovalClient(client);
  for (const id of ["C_CLICK_ONE", "C_CLICK_TWO"]) {
    const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase(), type: "channel", isDM: false });
    await store.saveChannelMeta(entry.slug, { channelId: id, access: "approved", manageAccess: "members" });
  }
  const one = await store.getChannelEntry("C_CLICK_ONE");
  assert.deepEqual(await requestAccessOnRefusal({ channelId: "C_CLICK_ONE", slug: one.slug, meta: await store.getChannelMeta(one.slug), isDM: false, requesterId: NEW, requesterName: "New Person", threadKey: "1700.1" }), { kind: "user", posted: true });
  const record = findPendingApproval(approvalActionKey(userApprovalAction({ requesterId: NEW })));
  const click = (at: { channel?: string; ts?: string }) => handleApprovalClick({ ack: async () => {}, client,
    body: { user: { id: ADMIN }, channel: { id: at.channel || "C_CLICK_ONE" }, message: { ts: at.ts || posted[0].ts } }, action: { action_id: "cg_approve", value: record.id } });
  assert.deepEqual(mismatches(), []);

  // The right conversation, another message's timestamp.
  await click({ ts: "2200.999" });
  assert.deepEqual(mismatches(), [{ channel: "C_CLICK_ONE", approvalId: record.id, user: ADMIN }]);
  assert.equal(getApprovalRequest(record.id).status, "pending");
  assert.equal(whispers.length, 1);
  assert.deepEqual([whispers[0].channel, whispers[0].user], ["C_CLICK_ONE", ADMIN]);
  assert.match(whispers[0].text, /This button is not on the card this approval was posted as, so it decides nothing/);

  // The card's timestamp, replayed from another conversation.
  await click({ channel: "C_CLICK_TWO" });
  assert.deepEqual(mismatches().map((row) => [row.channel, row.approvalId, row.user]), [["C_CLICK_ONE", record.id, ADMIN], ["C_CLICK_TWO", record.id, ADMIN]]);
  assert.equal(getApprovalRequest(record.id).status, "pending");
  assert.equal(await store.getUser(NEW), null, "nobody was approved");

  // The card itself: decided, and no further row.
  await click({});
  assert.equal(getApprovalRequest(record.id).status, "consumed");
  assert.equal((await store.getUser(NEW)).approved, true);
  assert.equal(mismatches().length, 2);
});
