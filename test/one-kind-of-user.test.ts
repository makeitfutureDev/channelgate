// One kind of user. There are organization admins and approved users, and nobody else talks to the
// agent: no per-channel guest, no "everyone" channel. A person who is neither gets ONE admin-only
// card, "Approve <name> as a ChannelGate user?", which makes them an approved user everywhere.
//
// The card is driven here through the real approval engine on each chat system: Slack through the
// shared refusal entry and its click handler, Microsoft Teams and Google Chat end to end through
// the shared intake (platforms/ingest.js) and the verified card callback.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { CHANNEL_ACCESS_MODES, getDefaultChannelAccess, saveSettings, getSettings } = await import("../src/config/settings.js");
const { channelAccessOf } = await import("../src/config/channel-settings.ts");
const modes = await import("../src/gateway/modes.js");
const { isAuthorized, accessRequestReply } = modes;
const { requestApproval, handlePlatformApproval, canResolveApproval, setDurableApprovalExecutor, applyApprovalDecision, lookupApproval, listPendingApprovals } = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await import("../src/gateway/approval-requests.js");
const { changeChannelSettings } = await import("../src/config/channel-settings-service.ts");
const { setManualUserApproval } = await import("../src/config/user-approval.ts");
const { createUsersRouter } = await import("../src/web/routes/users.js");
const { requestAccessOnRefusal } = await import("../src/gateway/access-requests.ts");
const { USER_APPROVAL_ACTION, userApprovalAction, requestUserApproval, executeUserApproval, setUserApprovalRequester } = await import("../src/gateway/user-approval-requests.ts");
const { CHANNEL_ACCESS_ACTION, ACCESS_REQUEST_COOLDOWN_MS, channelAccessAction, requestChannelAccess, executeChannelAccessApproval, setChannelAccessApprovalRequester } = await import("../src/gateway/channel-access-approvals.js");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { withChatUi, withTeamsUi } = await import("./fixtures/ui-connectors.ts");
// The connection's own card renderer (renderUi / updateUi), as the real connector carries it.
const withUi = (connector: any) => (connector.platform === "msteams" ? withTeamsUi(connector) : withChatUi(connector));
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");

// What server.js wires at boot: both cards post through the approval engine, and a decided card
// runs its own executor.
setUserApprovalRequester((request: any) => requestApproval(null, request));
setChannelAccessApprovalRequester((request: any) => requestApproval(null, request));
setDurableApprovalExecutor(async (record: any) => record.action?.kind === USER_APPROVAL_ACTION ? executeUserApproval(record)
  : record.action?.kind === CHANNEL_ACCESS_ACTION ? executeChannelAccessApproval(record) : { ok: false, error: "unexpected action" });
after(() => { setUserApprovalRequester(null); setChannelAccessApprovalRequester(null); setDurableApprovalExecutor(null); });

const roles = (isAdminUser = false, isApprovedUser = false) => ({ isAdminUser, isApprovedUser });
const pendingFor = (requesterId: string) => findPendingApproval(approvalActionKey(userApprovalAction({ requesterId })));
const events = (name: string, author: string) => getDb().prepare("SELECT * FROM events WHERE event = ? AND author = ?").all(name, author) as any[];

// ── The rule ────────────────────────────────────────────────────────────────────────────────────
test("the full truth table: only admins and approved users are ever admitted", () => {
  const WHO = { admin: roles(true, false), approved: roles(false, true), nobody: roles(false, false) };
  // [access, on the named-members list, excluded] → who gets in.
  const table: [string | undefined, boolean, boolean, { admin: boolean; approved: boolean }][] = [
    [undefined, false, false, { admin: true, approved: true }],
    ["approved", false, false, { admin: true, approved: true }],
    ["approved", true, false, { admin: true, approved: true }],
    ["approved", false, true, { admin: true, approved: false }],
    ["approved", true, true, { admin: true, approved: false }],
    ["admins", false, false, { admin: true, approved: false }],
    ["admins", true, false, { admin: true, approved: true }],
    ["admins", true, true, { admin: true, approved: false }],
    ["none", false, false, { admin: false, approved: false }],
    ["none", true, false, { admin: true, approved: true }],
    ["none", true, true, { admin: true, approved: false }],
    // The retired mode and an unknown value read as "approved".
    ["everyone", false, false, { admin: true, approved: true }],
    ["everyone", false, true, { admin: true, approved: false }],
    ["bogus", false, false, { admin: true, approved: true }],
  ];
  for (const [access, named, excluded, expected] of table) {
    const meta = { ...(access ? { access } : {}), ...(named ? { allowedUsers: ["U_X"] } : {}), ...(excluded ? { excludedUsers: ["U_X"] } : {}) };
    const label = JSON.stringify(meta);
    assert.equal(isAuthorized(meta, "U_X", false, WHO.admin), expected.admin, `admin ${label}`);
    assert.equal(isAuthorized(meta, "U_X", false, WHO.approved), expected.approved, `approved ${label}`);
    assert.equal(isAuthorized(meta, "U_X", false, WHO.nobody), false, `a person who is not approved ${label}`);
    // A direct message knows no policy and no list: admins and approved users, nobody else.
    assert.equal(isAuthorized(meta, "U_X", true, WHO.admin), true);
    assert.equal(isAuthorized(meta, "U_X", true, WHO.approved), true);
    assert.equal(isAuthorized(meta, "U_X", true, WHO.nobody), false);
  }
  // The variants that existed only for guests and open channels are gone with them.
  assert.equal("isIndividuallyAuthorized" in modes, false);
  assert.equal("admittedByOpenAccess" in modes, false);
});

test("the \"everyone\" mode is retired: not offered, read as approved, and rewritten on the record's next save", async () => {
  assert.deepEqual([...CHANNEL_ACCESS_MODES], ["approved", "admins", "none"]);
  assert.equal(channelAccessOf({ access: "everyone" }), "approved");
  assert.equal(channelAccessOf({}), "approved");
  assert.equal(channelAccessOf({ access: "none" }), "none");
  // A stored gateway default of "everyone" gives new channels "approved".
  const before = getSettings().defaultChannelAccess;
  try {
    saveSettings({ defaultChannelAccess: "everyone" });
    assert.equal(getDefaultChannelAccess(), "approved");
  } finally { saveSettings({ defaultChannelAccess: before || "approved" }); }
  // A row written before the upgrade (straight into the table, as the old daemon left it).
  const entry = await store.upsertChannelEntry("C_OLD_OPEN", { name: "old-open", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: "C_OLD_OPEN", access: "approved", allowedUsers: ["U_OLD_GUEST"] });
  const raw = () => JSON.parse((getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(entry.slug) as any).data);
  getDb().prepare("UPDATE channel_meta SET data = ? WHERE slug = ?").run(JSON.stringify({ ...raw(), access: "everyone" }), entry.slug);
  store.resetWorkspaceSnapshot();
  assert.equal(raw().access, "everyone");
  const meta = await store.getChannelMeta(entry.slug);
  assert.equal(meta.access, "approved", "one normalising reader");
  assert.equal(isAuthorized(meta, "U_OLD_STRANGER", false, roles()), false);
  assert.equal(isAuthorized(meta, "U_OLD_GUEST", false, roles()), false, "a former guest is not admitted, and is not approved by the upgrade");
  assert.equal(isAuthorized(meta, "U_OLD_MEMBER", false, roles(false, true)), true);
  await store.patchChannelMeta(entry.slug, { allowNetwork: false });
  assert.equal(raw().access, "approved", "the stored record converges on its next write");
});

test("refusal replies say which card was posted", () => {
  assert.match(accessRequestReply("Ana", { kind: "user", posted: true }), /not a ChannelGate user yet\. I've asked the organization's admins to approve you\. Send your message again/);
  assert.match(accessRequestReply("Ana", { kind: "user", pending: true }), /approve you \(the request is still waiting\)\. Send/);
  // The one card waits in another conversation: say where it can be decided.
  assert.match(accessRequestReply("Ana", { kind: "user", pending: true, elsewhere: true }),
    /still waiting in the conversation where you first wrote to me; an organization admin can also decide it on the admin dashboard's Approvals page\)\. Send/);
  assert.doesNotMatch(accessRequestReply("Ana", { kind: "user", posted: true, elsewhere: true } as any), /still waiting/);
  assert.match(accessRequestReply("Ana", { kind: "user", denied: true }), /an admin recently declined/);
  assert.equal(accessRequestReply("Ana", { kind: "user", skipped: "policy" } as any), "");
  assert.match(accessRequestReply("Ana", { kind: "channel", posted: true }), /asked this channel's admins and managers/);
  assert.match(accessRequestReply("Ana", { kind: "channel", denied: true }), /a channel manager recently declined/);
  assert.equal(accessRequestReply("Ana", {}), "");
});

// ── Which card, where ───────────────────────────────────────────────────────────────────────────
test("which card a refusal posts: the admin's for a person who is not a user, the managers' for an approved user a channel leaves out, none where it would promise nothing", async () => {
  const cards: any[] = [];
  const request = async (args: any) => { cards.push(args); return { pending: true, reason: "" }; };
  const ask = (input: Record<string, unknown>) => requestUserApproval({ request, channelId: "C_WHICH", slug: "which", requesterId: "U_WHICH_NEW", requesterName: "Newcomer", ...input });
  await store.setUser("U_WHICH_MEMBER", { approved: true });

  // Approval would let them in here: the card, admin tier, saying what approval grants.
  assert.deepEqual(await ask({ meta: { access: "approved" }, threadKey: "t1" }), { posted: true });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].requiredTier, "admin");
  assert.equal(cards[0].approvalType, "agent", "never the auto-approvable permission kind");
  assert.equal(cards[0].durableAction.kind, USER_APPROVAL_ACTION);
  assert.equal(cards[0].authorId, "U_WHICH_NEW");
  assert.match(cards[0].toolInput.details, /^Approve Newcomer \(U_WHICH_NEW\) as a ChannelGate user\?/);
  assert.match(cards[0].toolInput.details, /use the agent in this conversation, in any conversation open to approved members that they are a member of, and in their own direct message/);
  assert.match(cards[0].toolInput.details, /A restricted conversation whose named members already include them admits them too \(none did when this card was posted; the count is taken again when you decide\)/);
  assert.match(cards[0].toolInput.details, /Only an organization admin can decide this/);
  // A locked or admins-only channel that names them (a former guest) is one approval away too.
  for (const access of ["none", "admins"]) assert.deepEqual(await ask({ meta: { access, allowedUsers: ["U_WHICH_NEW"] } }), { posted: true });
  // Where the channel's own policy would still refuse them, approval is not what they lack here.
  cards.length = 0;
  for (const meta of [{ access: "admins" }, { access: "none" }, { access: "none", allowedUsers: ["U_SOMEONE_ELSE"] }, { access: "approved", excludedUsers: ["U_WHICH_NEW"] }]) {
    assert.deepEqual(await ask({ meta }), { skipped: "policy" }, JSON.stringify(meta));
  }
  // Never in a direct message, an archived conversation, or for someone who already is a user.
  assert.equal((await ask({ meta: {}, isDM: true })).skipped, "not-applicable");
  assert.equal((await ask({ meta: { isDM: true } })).skipped, "not-applicable");
  assert.equal((await ask({ meta: { archived: true } })).skipped, "inactive");
  assert.equal((await ask({ meta: {}, requesterId: "U_WHICH_MEMBER" })).skipped, "already-approved");
  assert.equal(cards.length, 0);
  const broken = await requestUserApproval({ request: async () => { throw new Error("chat down"); }, channelId: "C_WHICH", slug: "which", meta: {}, requesterId: "U_WHICH_OTHER" });
  assert.match(String(broken.skipped), /chat down/, "a delivery failure never throws into the refusal path");
});

// ── Slack: the shared refusal entry and the click handler ───────────────────────────────────────
test("Slack: one card per person across the gateway; a manager who is no admin cannot decide; an admin's click makes the person a user", async () => {
  const posted: any[] = [], updates: any[] = [], whispers: any[] = [];
  const client = { chat: {
    postMessage: async (payload: any) => { const record = { ...payload, ts: `1900.${posted.length + 1}` }; posted.push(record); return { ts: record.ts }; },
    postEphemeral: async (payload: any) => { whispers.push(payload); },
    update: async (payload: any) => { updates.push(payload); },
  } };
  setApprovalClient(client);
  const ADMIN = "U_OKU_ADMIN", MANAGER = "U_OKU_MANAGER", NEW = "U_OKU_NEW", OTHER = "U_OKU_OTHER";
  await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  await store.setUser(MANAGER, { name: "Manager", approved: true });
  const channel = async (id: string, meta: Record<string, unknown> = {}) => {
    const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase(), type: "channel", isDM: false });
    // Its approved members manage it: MANAGER is a channel manager, and not an admin.
    await store.saveChannelMeta(entry.slug, { channelId: id, access: "approved", manageAccess: "members", ...meta });
    return { id, slug: entry.slug as string, meta: await store.getChannelMeta(entry.slug) };
  };
  const one = await channel("C_OKU_ONE"), two = await channel("C_OKU_TWO"), locked = await channel("C_OKU_LOCKED", { access: "none", allowedUsers: [ADMIN] });
  const refuse = (c: { id: string; slug: string; meta: any }, requesterId: string, threadKey = "1700.1") =>
    requestAccessOnRefusal({ channelId: c.id, slug: c.slug, meta: c.meta, isDM: false, requesterId, requesterName: "New Person", threadKey });

  // No user row at all: refused, and the card is posted in the conversation they wrote in.
  assert.equal(await store.getUser(NEW), null);
  assert.equal(isAuthorized(one.meta, NEW, false, roles()), false);
  assert.deepEqual(await refuse(one, NEW), { kind: "user", posted: true });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].channel, one.id);
  assert.equal(posted[0].thread_ts, "1700.1");
  assert.match(JSON.stringify(posted[0].blocks), /Approve New Person \(U_OKU_NEW\) as a ChannelGate user\?/);
  assert.match(JSON.stringify(posted[0].blocks), /Only a gateway admin can approve this/);
  const record = pendingFor(NEW);
  assert.equal(record.requiredTier, "admin");
  assert.equal(record.channelId, one.id);
  // A second message — same channel, another thread, another channel — re-uses that one card.
  assert.deepEqual(await refuse(one, NEW, "1700.2"), { kind: "user", pending: true });
  assert.deepEqual(await refuse(two, NEW), { kind: "user", pending: true, elsewhere: true }, "and says it waits elsewhere");
  assert.equal(posted.length, 1, "one card per person across the whole gateway");
  // A direct message gets no card, and a channel whose policy would still refuse them gets none.
  assert.deepEqual(await requestAccessOnRefusal({ channelId: "D_OKU", slug: "dm", meta: { isDM: true }, isDM: true, requesterId: OTHER }), {});
  assert.deepEqual(await refuse(locked, OTHER), { kind: "user", skipped: "policy" });
  assert.equal(posted.length, 1);

  const click = (userId: string, actionId: string, at: { channel?: string; ts?: string; value?: string } = {}) => handleApprovalClick({
    ack: async () => {},
    body: { user: { id: userId }, channel: { id: at.channel || one.id }, message: { ts: at.ts || posted[0].ts } },
    action: { action_id: actionId, value: at.value || record.id }, client,
  });
  // Nobody but an organization admin decides it, in either direction: not the person themself,
  // not a channel manager, and not a click carried from another message or conversation.
  for (const [who, action] of [[NEW, "cg_approve"], [NEW, "cg_deny"], [MANAGER, "cg_approve"], [MANAGER, "cg_deny"]] as [string, string][]) {
    await click(who, action);
    assert.equal(getApprovalRequest(record.id).status, "pending", `${who} ${action}`);
  }
  assert.equal((await canResolveApproval(record, MANAGER)).allowed, false);
  assert.equal((await canResolveApproval(record, MANAGER)).clickerCanManage, true, "a manager of the channel, and still not the decider");
  await click(ADMIN, "cg_approve", { channel: two.id });
  await click(ADMIN, "cg_approve", { ts: "1900.999" });
  assert.equal(getApprovalRequest(record.id).status, "pending", "a forged or misplaced click decides nothing");
  assert.equal((await store.getUser(NEW)), null);

  await click(ADMIN, "cg_approve");
  assert.equal(getApprovalRequest(record.id).status, "consumed");
  const user = await store.getUser(NEW);
  assert.equal(user.approved, true);
  assert.equal(user.isAdmin, false, "approval gives no admin rights");
  assert.equal(user.name, "New Person", "a new record takes the name the chat system gave");
  assert.deepEqual([user.approvalSource, user.autoApprovalBlocked], ["manual", false], "the same record change as the Users page's Approve");
  assert.equal(events("user_approved", NEW).length, 1);
  assert.match(String(events("user_approved", NEW)[0].data), new RegExp(`"decidedBy":"${ADMIN}"`));
  // The person is a user everywhere now: this channel, another open one, their direct message.
  const now = roles(await store.isAdminPrincipal(NEW), await store.isApproved(NEW));
  assert.equal(isAuthorized(one.meta, NEW, false, now), true);
  assert.equal(isAuthorized(two.meta, NEW, false, now), true);
  assert.equal(isAuthorized({ isDM: true }, NEW, true, now), true);
  assert.equal(isAuthorized(locked.meta, NEW, false, now), false, "a locked channel still names its own members");
  // The card is single-use, and there is nothing left to ask.
  await click(ADMIN, "cg_approve");
  assert.equal(events("user_approved", NEW).length, 1);
  assert.equal(pendingFor(NEW), null);

  // Now an approved user, the locked channel that leaves them out posts ITS card: the managers'.
  const before = posted.length;
  assert.deepEqual(await refuse(locked, NEW), { kind: "channel", posted: true });
  assert.equal(posted.length, before + 1);
  assert.match(JSON.stringify(posted.at(-1).blocks), /Allow New Person \(U_OKU_NEW\) to use the agent in this channel\?/);
  assert.match(JSON.stringify(posted.at(-1).blocks), /Only a channel manager \(or a gateway admin\) can approve this/);
});

test("Slack: an organization admin a locked channel does not name decides its access card and an admin-tier sign-off there; a bystander is told privately", async () => {
  const { handleSlackUiAction } = await import("../src/slack/ui-actions.ts");
  const posted: any[] = [], updates: any[] = [], whispers: any[] = [];
  const client: any = {
    chat: {
      postMessage: async (payload: any) => { const record = { ...payload, ts: `1950.${posted.length + 1}` }; posted.push(record); return { ts: record.ts }; },
      postEphemeral: async (payload: any) => { whispers.push(payload); },
      update: async (payload: any) => { updates.push(payload); },
    },
    views: { open: async () => ({}), update: async () => ({}) },
  };
  setApprovalClient(client);
  const ADMIN = "U_LOCKS_ADMIN", NAMED = "U_LOCKS_NAMED", ASKER = "U_LOCKS_ASKER", BYSTANDER = "U_LOCKS_BYSTANDER";
  await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  for (const id of [NAMED, ASKER, BYSTANDER]) await store.setUser(id, { name: id, approved: true });
  const entry = await store.upsertChannelEntry("C_LOCKS", { name: "locks", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: "C_LOCKS", access: "none", allowedUsers: [NAMED] });
  const meta = await store.getChannelMeta(entry.slug);
  assert.equal(isAuthorized(meta, ADMIN, false, roles(true, true)), false, "the locked channel does not admit the admin to talk");

  // The access card, clicked on its new button.
  assert.deepEqual(await requestAccessOnRefusal({ channelId: "C_LOCKS", slug: entry.slug, meta, isDM: false, requesterId: ASKER, requesterName: "Asker", threadKey: "1700.7" }), { kind: "channel", posted: true });
  const card = posted.at(-1);
  const approve = card.blocks.find((block: any) => block.type === "actions").elements[0];
  assert.equal(approve.action_id, "cgui:approval.respond:0");
  const click = (user: string) => handleSlackUiAction({ ack: async () => {}, client,
    body: { type: "block_actions", user: { id: user }, channel: { id: "C_LOCKS" }, container: { type: "message", channel_id: "C_LOCKS", message_ts: card.ts }, actions: [{ action_id: approve.action_id, value: approve.value }] } });
  const record = findPendingApproval(approvalActionKey(channelAccessAction({ channelId: "C_LOCKS", slug: entry.slug, requesterId: ASKER })));
  await click(BYSTANDER);
  assert.equal(whispers.at(-1).text, "You're not allowed to approve actions for this run.");
  assert.equal(getApprovalRequest(record.id).status, "pending");
  await click(ADMIN);
  assert.equal(getApprovalRequest(record.id).status, "consumed");
  assert.deepEqual((await store.getChannelMeta(entry.slug)).allowedUsers, [NAMED, ASKER]);
  assert.equal(whispers.length, 1, "the admin is told nothing privately: the card repaints");

  // An admin-tier sign-off the named member's run asked for, clicked on a card posted before the card model.
  const pending = requestApproval(null, { channelId: "C_LOCKS", slug: entry.slug, authorId: NAMED, threadKey: "1700.8", toolName: "Review plan", toolInput: { details: "Exact plan" }, approvalType: "agent", requiredTier: "admin" } as any);
  await new Promise((resolve) => setImmediate(resolve));
  const signOff = posted.at(-1);
  const id = JSON.parse(signOff.blocks.find((block: any) => block.type === "actions").elements[0].value).r;
  await handleApprovalClick({ ack: async () => {}, client, body: { user: { id: ADMIN }, channel: { id: "C_LOCKS" }, message: { ts: signOff.ts } }, action: { action_id: "cg_approve", value: id } });
  const answer: any = await pending;
  assert.deepEqual([answer.allow, answer.reason], [true, `Approved by <@${ADMIN}>`]);
  assert.equal(updates.at(-1).text, "Resolved");
  assert.equal(whispers.length, 1);
});

test("the executor trusts only its saved record and the live user store", async () => {
  const ADMIN = "U_EXEC_ADMIN", MANAGER = "U_EXEC_MANAGER", NEW = "U_EXEC_NEW";
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  await store.setUser(MANAGER, { approved: true });
  const entry = await store.upsertChannelEntry("C_EXEC", { name: "exec", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: "C_EXEC", access: "approved", manageAccess: "custom", managers: [MANAGER] });
  const action = userApprovalAction({ channelId: "C_EXEC", slug: entry.slug, requesterId: NEW, requesterName: "Exec New" });
  const saved = (decidedBy: string, more: Record<string, unknown> = {}) => ({ status: "executing", action, channelId: "C_EXEC", slug: entry.slug, authorId: NEW, decidedBy, ...more });

  for (const decider of [MANAGER, NEW, "", "U_NEVER_SEEN", "api", "link"]) {
    const refused = await executeUserApproval(saved(decider));
    assert.equal(refused.ok, false, decider);
    assert.match(String(refused.error), /Only an organization admin can approve a ChannelGate user/);
  }
  // An admin demoted between the click being claimed and the action running is no admin.
  await store.setUser(ADMIN, { isAdmin: false });
  assert.equal((await executeUserApproval(saved(ADMIN))).ok, false);
  await store.setUser(ADMIN, { isAdmin: true });
  // A payload that names another person than the card was saved for, or another conversation.
  for (const forged of [
    saved(ADMIN, { authorId: "U_EXEC_SOMEONE_ELSE" }),
    saved(ADMIN, { action: { ...action, authorId: "U_EXEC_SOMEONE_ELSE" } }),
    saved(ADMIN, { channelId: "C_OTHER" }),
    saved(ADMIN, { action: { ...action, kind: CHANNEL_ACCESS_ACTION } }),
    saved(ADMIN, { status: "pending" }),
    saved(ADMIN, { action: { ...action, slug: "another-slug" }, slug: "another-slug" }),
  ]) {
    assert.equal((await executeUserApproval(forged as any)).ok, false);
  }
  assert.equal(await store.getUser(NEW), null);
  assert.equal(await store.getUser("U_EXEC_SOMEONE_ELSE"), null);

  const done = await executeUserApproval(saved(ADMIN));
  assert.equal(done.ok, true, done.error);
  assert.match(String(done.message), /Exec New is now an approved ChannelGate user\. Ask them to send their message again/);
  assert.equal((await store.getUser(NEW)).approved, true);
  // The admin dashboard decides as an admin session; a repeat changes nothing.
  const again = await executeUserApproval(saved("admin UI"));
  assert.match(String(again.message), /already an approved ChannelGate user/);
  assert.equal(events("user_approved", NEW).length, 1);

  // The channel's own card is for approved users only: it never admits anyone else.
  const { channelAccessAction } = await import("../src/gateway/channel-access-approvals.js");
  const access = channelAccessAction({ channelId: "C_EXEC", slug: entry.slug, requesterId: "U_EXEC_STRANGER" });
  const refused = await executeChannelAccessApproval({ status: "executing", action: access, channelId: "C_EXEC", slug: entry.slug, authorId: "U_EXEC_STRANGER", decidedBy: ADMIN });
  assert.equal(refused.ok, false);
  assert.match(String(refused.error), /not an approved ChannelGate user/);
  assert.deepEqual((await store.getChannelMeta(entry.slug)).allowedUsers || [], []);
});

test("declining changes nothing and starts a cooling-off period for that person, gateway-wide", async () => {
  const posted: any[] = [];
  const client = { chat: { postMessage: async (payload: any) => { posted.push(payload); return { ts: `2000.${posted.length}` }; }, postEphemeral: async () => {}, update: async () => {} } };
  setApprovalClient(client);
  const ADMIN = "U_COOL_ADMIN", NEW = "U_COOL_NEW";
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  const metas: Record<string, any> = {};
  for (const id of ["C_COOL_ONE", "C_COOL_TWO"]) {
    const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase(), type: "channel", isDM: false });
    await store.saveChannelMeta(entry.slug, { channelId: id, access: "approved" });
    metas[id] = { slug: entry.slug, meta: await store.getChannelMeta(entry.slug) };
  }
  const refuse = (id: string) => requestAccessOnRefusal({ channelId: id, slug: metas[id].slug, meta: metas[id].meta, requesterId: NEW, threadKey: "1700.5" });
  assert.deepEqual(await refuse("C_COOL_ONE"), { kind: "user", posted: true });
  const record = pendingFor(NEW);
  await handleApprovalClick({ ack: async () => {}, body: { user: { id: ADMIN }, channel: { id: "C_COOL_ONE" }, message: { ts: "2000.1" } }, action: { action_id: "cg_deny", value: record.id }, client });
  assert.equal(getApprovalRequest(record.id).status, "denied");
  assert.equal(await store.getUser(NEW), null, "declining creates and changes nothing");
  // No new card for a day, in that conversation or any other.
  assert.deepEqual(await refuse("C_COOL_ONE"), { kind: "user", denied: true });
  assert.deepEqual(await refuse("C_COOL_TWO"), { kind: "user", denied: true });
  assert.equal(posted.length, 1);
  assert.match(accessRequestReply("<@U_COOL_NEW>", await refuse("C_COOL_TWO")), /an admin recently declined a request to approve you/);
  // After the period the next message asks again.
  const later = await requestUserApproval({ channelId: "C_COOL_TWO", slug: metas.C_COOL_TWO.slug, meta: metas.C_COOL_TWO.meta, requesterId: NEW, threadKey: "1700.6", now: Date.now() + ACCESS_REQUEST_COOLDOWN_MS + 1000 });
  assert.deepEqual(later, { posted: true });
  assert.equal(posted.length, 2);
});

// ── Microsoft Teams and Google Chat: end to end through the shared intake ───────────────────────
const SURFACES: { label: string; platform: string; raw: string; conversationId: string; other: string; threadKey: string; person: (name: string) => string; capabilities?: unknown }[] = [
  { label: "Microsoft Teams", platform: "msteams", raw: "19:oku@thread.tacv2", conversationId: "teams:19:oku@thread.tacv2", other: "19:oku-two@thread.tacv2", threadKey: "1000", person: (name) => `29:oku-${name}` },
  { label: "Google Chat", platform: "googlechat", raw: "spaces/OKU", conversationId: "gchat:spaces/OKU", other: "spaces/OKUTWO", threadKey: "spaces/OKU/threads/t1", person: (name) => `oku-${name}@example.com`,
    capabilities: { ...googleChatAdapter.capabilities, buttons: true } },
];
for (const surface of SURFACES) {
  test(`${surface.label}: a person who is not a user is refused with one admin-only card; approval lets their next message, another conversation and their direct message in`, async (t) => {
    const cards: any[] = [], replies: any[] = [], runs: any[] = [];
    const connector: any = {
      platform: surface.platform, ready: () => true, ...(surface.capabilities ? { capabilities: surface.capabilities } : {}),
      post: async (payload: any) => { replies.push(payload); return { conversationId: payload.conversationId, messageId: `reply-${replies.length}`, threadKey: payload.threadKey }; },
      edit: async () => {},
      postCard: async (payload: any) => { cards.push(payload); return { conversationId: payload.conversationId, messageId: `card-${cards.length}` }; },
      updateCard: async () => {}, openDm: async () => "",
    };
    withUi(connector);
    registerTransport(surface.platform, { getConnector: () => connector });
    t.after(() => unregisterTransport(surface.platform));
    const ADMIN = surface.person("admin"), MANAGER = surface.person("manager"), NEW = surface.person("new");
    await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
    await store.setUser(MANAGER, { name: "Manager", approved: true });
    const options = { connector, log: console, run: async (turn: any) => { runs.push(turn); return { engine: "claude", content: "ANSWER" }; } };
    const ingest = createIngest(options);
    const prefix = surface.conversationId.slice(0, surface.conversationId.length - surface.raw.length);
    const message = (rawConversationId: string, userId: string, messageId: string, more: Record<string, unknown> = {}) => ({
      platform: surface.platform, rawConversationId, conversationId: `${prefix}${rawConversationId}`, threadKey: surface.threadKey, isDM: false, kind: "channel",
      conversationName: "One kind of user", userId, userName: "New Person", mentionsBot: true, trigger: "message", messageId, text: "hello", attachments: [], ...more,
    });

    // First message: refused in words, and one card in the conversation it was written in.
    assert.deepEqual(await ingest(message(surface.raw, NEW, "m1")), { skipped: "unauthorized" });
    assert.equal(runs.length, 0);
    assert.match(replies.at(-1).text, /New Person, you're not a ChannelGate user yet\. I've asked the organization's admins to approve you/);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].conversationId, surface.conversationId);
    assert.match(JSON.stringify(cards[0]), /as a ChannelGate user\?/);
    const record = pendingFor(NEW);
    assert.equal(record.requiredTier, "admin");
    assert.equal(record.channelId, surface.conversationId);
    assert.equal(record.msgTs, "card-1");
    // A second message, and one in another conversation, point at the card that is waiting.
    await ingest(message(surface.raw, NEW, "m2"));
    assert.match(replies.at(-1).text, /the request is still waiting/);
    await ingest(message(surface.other, NEW, "m3"));
    assert.match(replies.at(-1).text, /still waiting in the conversation where you first wrote to me; an organization admin can also decide it on the admin dashboard's Approvals page/);
    assert.equal(cards.length, 1, "one card per person across the whole gateway");
    // A direct message from them is refused as before, with no card.
    await ingest(message(`${surface.raw}-dm`, NEW, "m4", { isDM: true, kind: "dm" }));
    assert.match(replies.at(-1).text, /you're not approved to use ChannelGate yet\. An admin can approve you in the Users settings/);
    assert.equal(cards.length, 1);
    assert.equal(runs.length, 0);
    // An approved member this conversation's Access settings leave out is told that, never "not approved".
    const excludedSlug = (await store.getChannelEntry(surface.conversationId)).slug;
    await store.patchChannelMeta(excludedSlug, () => ({ excludedUsers: [MANAGER] }));
    assert.deepEqual(await ingest(message(surface.raw, MANAGER, "m-excluded")), { skipped: "unauthorized" });
    assert.match(replies.at(-1).text, /you're an approved ChannelGate user, but this conversation's Access settings leave you out\. Ask an admin or one of its managers/);
    assert.doesNotMatch(replies.at(-1).text, /not approved/);
    assert.equal(cards.length, 1, "an exclusion posts no card");
    await store.patchChannelMeta(excludedSlug, () => ({ excludedUsers: [] }));
    assert.equal(runs.length, 0);

    const decide = (actorId: string, decision: string, more: Record<string, unknown> = {}) =>
      handlePlatformApproval({ id: record.id, conversationId: surface.conversationId, messageId: "card-1", actorId, decision, ...more });
    // A channel manager who is not an admin cannot decide it, in either direction; neither can the
    // person the card is about, nor a callback that names another message or conversation.
    const meta = await store.getChannelMeta((await store.getChannelEntry(surface.conversationId)).slug);
    assert.equal(modes.canManage(meta, { authorId: MANAGER, isApprovedUser: true }), true, "the fixture's manager does manage this conversation");
    for (const [who, decision] of [[MANAGER, "approve"], [MANAGER, "deny"], [NEW, "approve"], [NEW, "deny"]]) {
      assert.equal((await decide(who, decision)).code, 403, `${who} ${decision}`);
    }
    assert.equal((await decide(ADMIN, "approve", { messageId: "card-forged" })).code, 403);
    assert.equal((await decide(ADMIN, "approve", { conversationId: `${prefix}${surface.other}` })).code, 403);
    assert.equal(getApprovalRequest(record.id).status, "pending");
    assert.equal((await store.getUser(NEW))?.approved || false, false);

    const approved = await decide(ADMIN, "approve");
    assert.equal(approved.ok, true, approved.error);
    assert.equal(getApprovalRequest(record.id).status, "consumed");
    const user = await store.getUser(NEW);
    assert.equal(user.approved, true);
    assert.equal(user.isAdmin, false);
    assert.equal(user.approvalSource, "manual");
    assert.equal(events("user_approved", NEW).length, 1);
    assert.equal((await decide(ADMIN, "approve")).code, 409, "a stale card decides nothing more");

    // The refused message is not replayed; their next one runs — here, in another conversation
    // open to approved members, and in their own direct message.
    assert.equal(runs.length, 0);
    for (const [id, raw, more] of [["m5", surface.raw, {}], ["m6", surface.other, {}], ["m7", `${surface.raw}-dm`, { isDM: true, kind: "dm" }]] as [string, string, Record<string, unknown>][]) {
      const ranBefore: number = runs.length;
      await ingest(message(raw, NEW, id, more));
      assert.equal(runs.length, ranBefore + 1, `${id} is admitted`);
    }
    assert.equal(cards.length, 1, "nothing more to ask");
  });
}

// ── A card that can no longer be decided where it is, and what approval also opens ──────────────
test("the card counts the restricted conversations that already name the person; a card stranded in an archived conversation is retired and the next message posts a fresh one", async () => {
  const posted: any[] = [];
  const client = { chat: { postMessage: async (payload: any) => { posted.push(payload); return { ts: `2100.${posted.length}` }; }, postEphemeral: async () => {}, update: async () => {} } };
  setApprovalClient(client);
  const ADMIN = "U_STALE_ADMIN", NEW = "U_STALE_NEW";
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  const channels: Record<string, { id: string; slug: string; meta: any }> = {};
  // Records as an earlier release left them: NEW was a guest of two restricted channels.
  for (const [id, meta] of Object.entries({
    C_STALE_A: { access: "approved" }, C_STALE_B: { access: "approved" },
    C_STALE_LOCKED: { access: "none", allowedUsers: [NEW] }, C_STALE_ADMINS: { access: "admins", allowedUsers: [NEW] },
    // Not counted: an exclusion keeps them out, an archived channel admits nobody, an open one needs no list.
    C_STALE_EXCLUDED: { access: "admins", allowedUsers: [NEW], excludedUsers: [NEW] },
    C_STALE_GONE: { access: "none", allowedUsers: [NEW], archived: true },
    C_STALE_OPEN: { access: "approved", allowedUsers: [NEW] },
  })) {
    const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase(), type: "channel", isDM: false });
    await store.saveChannelMeta(entry.slug, { channelId: id, ...meta });
    channels[id] = { id, slug: entry.slug, meta: await store.getChannelMeta(entry.slug) };
  }
  const refuse = (id: string) => requestAccessOnRefusal({ channelId: id, slug: channels[id].slug, meta: channels[id].meta, requesterId: NEW, requesterName: "Stale New", threadKey: "1700.7" });
  const click = (channel: string, ts: string, value: string) => handleApprovalClick({ ack: async () => {}, body: { user: { id: ADMIN }, channel: { id: channel }, message: { ts } }, action: { action_id: "cg_approve", value }, client });

  assert.deepEqual(await refuse("C_STALE_A"), { kind: "user", posted: true });
  assert.match(JSON.stringify(posted[0].blocks), /A restricted conversation whose named members already include them admits them too \(2 did when this card was posted; the count is taken again when you decide\)/);
  const first = pendingFor(NEW);
  assert.equal(first.channelId, "C_STALE_A");

  // The conversation holding the card is archived (which is also what removing the agent from a
  // conversation records): nobody can decide it there, and a durable request never expires.
  await store.patchChannelMeta(channels.C_STALE_A.slug, { archived: true });
  assert.deepEqual(await refuse("C_STALE_B"), { kind: "user", posted: true }, "a fresh card where the person writes now, not \"still waiting\"");
  assert.equal(posted.length, 2);
  assert.equal(posted[1].channel, "C_STALE_B");
  assert.equal(getApprovalRequest(first.id).status, "failed");
  assert.match(getApprovalRequest(first.id).error, /^Retired: the conversation this card was posted in is no longer active/);
  assert.equal(events("user_approval_request_retired", NEW).length, 1);
  const second = pendingFor(NEW);
  assert.notEqual(second.id, first.id);
  assert.equal(second.channelId, "C_STALE_B");
  // Retiring is not a decline (no cooling-off started), and the retired card decides nothing.
  await click("C_STALE_A", "2100.1", first.id);
  assert.equal(await store.getUser(NEW), null);
  assert.deepEqual(await refuse("C_STALE_B"), { kind: "user", pending: true });
  assert.equal(posted.length, 2);

  await click("C_STALE_B", "2100.2", second.id);
  assert.equal((await store.getUser(NEW)).approved, true);
  // What the card announced: the restricted conversations that named them admit them now.
  const now = roles(false, true);
  assert.equal(isAuthorized(channels.C_STALE_LOCKED.meta, NEW, false, now), true);
  assert.equal(isAuthorized(channels.C_STALE_ADMINS.meta, NEW, false, now), true);
  assert.equal(isAuthorized(channels.C_STALE_EXCLUDED.meta, NEW, false, now), false);
});

// ── A chat connection without approval buttons ──────────────────────────────────────────────────
test("Google Chat without card clicks: the request is saved and announced once, and the admin dashboard decides it", async (t) => {
  const cards: any[] = [], replies: any[] = [], edits: any[] = [], runs: any[] = [];
  const connector: any = {
    platform: "googlechat", ready: () => true, capabilities: { ...googleChatAdapter.capabilities, buttons: false },
    post: async (payload: any) => { replies.push(payload); return { conversationId: payload.conversationId, messageId: `notice-${replies.length}`, threadKey: payload.threadKey }; },
    edit: async (payload: any) => { edits.push(payload); },
    postCard: async (payload: any) => { cards.push(payload); return { conversationId: payload.conversationId, messageId: `card-${cards.length}` }; },
    updateCard: async () => {}, openDm: async () => "",
  };
  registerTransport("googlechat", { getConnector: () => connector });
  t.after(() => unregisterTransport("googlechat"));
  const NEW = "noclick-new@example.com", MEMBER = "noclick-member@example.com";
  await store.setUser(MEMBER, { name: "Member", approved: true });
  const options = { connector, log: console, run: async (turn: any) => { runs.push(turn); return { engine: "claude", content: "ANSWER" }; } };
  const ingest = createIngest(options);
  const message = (messageId: string) => ({
    platform: "googlechat", rawConversationId: "spaces/NOCLICK", conversationId: "gchat:spaces/NOCLICK", threadKey: "spaces/NOCLICK/threads/t1", isDM: false, kind: "channel",
    conversationName: "No clicks", userId: NEW, userName: "New Person", mentionsBot: true, trigger: "message", messageId, text: "hello", attachments: [],
  });

  assert.deepEqual(await ingest(message("n1")), { skipped: "unauthorized" });
  // One notice saying in full what is asked and where it is decided, then the refusal.
  assert.equal(replies.length, 2);
  assert.match(replies[0].text, /^Approval requested: ChannelGate user approval\n\nApprove New Person \(noclick-new@example\.com\) as a ChannelGate user\?/);
  assert.match(replies[0].text, /This chat connection shows no approval buttons: an organization admin decides this on the admin dashboard's Approvals page\.$/);
  assert.doesNotMatch(replies[0].text, /private chat|decision links/, "no promise of links this card never has");
  assert.match(replies[1].text, /you're not a ChannelGate user yet\. I've asked the organization's admins to approve you\. Send your message again/);
  assert.equal(cards.length, 0);
  // The request is saved: it dedupes, and it is on the dashboard's Approvals page.
  const record = pendingFor(NEW);
  assert.equal(record.msgTs, "notice-1");
  assert.equal(record.requiredTier, "admin");
  assert.equal(listPendingApprovals().some((row: any) => row.id === record.id && row.kind === USER_APPROVAL_ACTION), true);
  await ingest(message("n2"));
  await ingest(message("n3"));
  assert.equal(replies.length, 4, "no second notice");
  assert.match(replies.at(-1).text, /\(the request is still waiting\)/);
  assert.equal(pendingFor(NEW).id, record.id);

  // Decided as the admin dashboard's Approvals page decides (web/routes/approvals.js).
  const { entry, durable } = lookupApproval(record.id);
  const decided = await applyApprovalDecision({ id: record.id, entry, durable, decision: "approve", scope: "once", actorId: "admin UI", actorLabel: "the admin UI" });
  assert.equal(decided.ok, true, decided.error);
  assert.equal((await store.getUser(NEW)).approved, true);
  assert.match(String(events("user_approved", NEW)[0].data), /"decidedBy":"admin UI"/);
  assert.equal(edits.length, 1, "the notice is replaced by the outcome");
  assert.equal(edits[0].messageId, "notice-1");
  await ingest(message("n4"));
  assert.equal(runs.length, 1);

  // The channel's own card behaves the same there: saved once, announced once.
  const entryRow = await store.upsertChannelEntry("gchat:spaces/NOCLICKADMINS", { name: "no-click-admins", type: "channel", isDM: false, platform: "googlechat" });
  await store.saveChannelMeta(entryRow.slug, { channelId: "gchat:spaces/NOCLICKADMINS", access: "admins" });
  const meta = await store.getChannelMeta(entryRow.slug);
  const ask = () => requestAccessOnRefusal({ channelId: "gchat:spaces/NOCLICKADMINS", slug: entryRow.slug, meta, requesterId: MEMBER, requesterName: "Member", threadKey: "spaces/NOCLICKADMINS/threads/t1" });
  const before = replies.length;
  assert.deepEqual(await ask(), { kind: "channel", posted: true });
  assert.deepEqual(await ask(), { kind: "channel", pending: true });
  assert.equal(replies.length, before + 1);
  assert.match(replies.at(-1).text, /Allow Member \(noclick-member@example\.com\) to use the agent in this channel\?[\s\S]*an organization admin decides this on the admin dashboard's Approvals page\.$/);
  assert.equal(findPendingApproval(approvalActionKey(channelAccessAction({ channelId: "gchat:spaces/NOCLICKADMINS", slug: entryRow.slug, requesterId: MEMBER })))?.msgTs, `notice-${replies.length}`);
});

// ── A locked conversation that names a former guest and no admin ────────────────────────────────
for (const surface of SURFACES) {
  test(`${surface.label}: an organization admin decides the cards of a locked conversation that does not name them, as on Slack; a named member only the conversation's own`, async (t) => {
    const cards: any[] = [];
    const connector: any = {
      platform: surface.platform, ready: () => true, ...(surface.capabilities ? { capabilities: surface.capabilities } : {}),
      post: async (payload: any) => ({ conversationId: payload.conversationId, messageId: "reply" }), edit: async () => {},
      postCard: async (payload: any) => { cards.push(payload); return { conversationId: payload.conversationId, messageId: `locked-card-${cards.length}` }; },
      updateCard: async () => {}, openDm: async () => "",
    };
    withUi(connector);
    registerTransport(surface.platform, { getConnector: () => connector });
    t.after(() => unregisterTransport(surface.platform));
    const ADMIN = surface.person("lock-admin"), NAMED = surface.person("lock-named"), GUEST = surface.person("lock-guest"), OUTSIDER = surface.person("lock-outsider");
    await store.setUser(ADMIN, { approved: true, isAdmin: true });
    await store.setUser(NAMED, { approved: true });
    await store.setUser(OUTSIDER, { approved: true });
    const channelId = `${surface.conversationId}-locked`;
    const entry = await store.upsertChannelEntry(channelId, { name: "locked", type: "channel", isDM: false, platform: surface.platform });
    await store.saveChannelMeta(entry.slug, { channelId, access: "none", allowedUsers: [GUEST, NAMED] });
    const meta = await store.getChannelMeta(entry.slug);
    assert.equal(isAuthorized(meta, ADMIN, false, roles(true, true)), false, "a locked conversation admits only the people it names, admins included");
    const refuse = (requesterId: string) => requestAccessOnRefusal({ channelId, slug: entry.slug, meta, requesterId, requesterName: "Asker", threadKey: surface.threadKey });

    assert.deepEqual(await refuse(GUEST), { kind: "user", posted: true });
    const record = pendingFor(GUEST);
    const decide = (id: string, messageId: string, actorId: string) => handlePlatformApproval({ id, conversationId: channelId, messageId, actorId, decision: "approve" });
    // A named member who is no admin may talk here and still cannot make anyone a user.
    assert.equal((await decide(record.id, record.msgTs, NAMED)).code, 403);
    assert.equal((await store.getUser(GUEST))?.approved || false, false);
    const approved = await decide(record.id, record.msgTs, ADMIN);
    assert.equal(approved.ok, true, approved.error);
    assert.equal((await store.getUser(GUEST)).approved, true);

    // The conversation's own card too (Slack's rule: an organization admin decides a card wherever
    // it was posted; the access executor admits an admin's decision the same way). Someone who may
    // not talk here decides nothing.
    assert.deepEqual(await refuse(OUTSIDER), { kind: "channel", posted: true });
    const access = findPendingApproval(approvalActionKey(channelAccessAction({ channelId, slug: entry.slug, requesterId: OUTSIDER })));
    const STRANGER = surface.person("lock-stranger");
    await store.setUser(STRANGER, { approved: true });
    const refused = await decide(access.id, access.msgTs, STRANGER);
    assert.equal(refused.code, 403);
    assert.match(String(refused.error), /not authorized for this conversation/);
    assert.deepEqual((await store.getChannelMeta(entry.slug)).allowedUsers, [GUEST, NAMED]);
    const admitted = await decide(access.id, access.msgTs, ADMIN);
    assert.equal(admitted.ok, true, admitted.error);
    assert.deepEqual((await store.getChannelMeta(entry.slug)).allowedUsers, [GUEST, NAMED, OUTSIDER]);
  });
}

// ── The channel's own card, for approved users only ─────────────────────────────────────────────
test("the channel's card: an approved user a restricted channel leaves out asks its managers once; DMs, excluded people and people who are not users get none", async () => {
  const ASKER = "U_CHAN_ASKER", LATE = "U_CHAN_LATE";
  for (const id of [ASKER, LATE]) await store.setUser(id, { approved: true });
  const entry = await store.upsertChannelEntry("C_CHAN_ASK", { name: "chan-ask", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: "C_CHAN_ASK", access: "admins" });
  const meta = await store.getChannelMeta(entry.slug);
  const cards: any[] = [];
  const request = async (args: any) => { cards.push(args); return { pending: true, reason: cards.length > 1 ? "already pending" : "" }; };
  const ask = (input: Record<string, unknown> = {}) => requestChannelAccess({ request, channelId: "C_CHAN_ASK", slug: entry.slug, meta, requesterId: ASKER, requesterName: "Asker", threadKey: "1700.9", ...input } as any);

  assert.deepEqual(await ask(), { posted: true });
  assert.equal(cards[0].requiredTier, "manage", "only admins or this channel's managers decide");
  assert.equal(cards[0].approvalType, "agent");
  assert.equal(cards[0].durableAction.kind, CHANNEL_ACCESS_ACTION);
  assert.equal(cards[0].durableAction.threadKey, "", "one card per person per channel, whichever thread");
  assert.match(cards[0].toolInput.details, /^Allow Asker \(U_CHAN_ASKER\) to use the agent in this channel\?/);
  assert.match(cards[0].toolInput.details, /They are already an approved ChannelGate user; this changes nothing anywhere else and gives no admin rights/);
  assert.deepEqual(await ask({ threadKey: "1700.10" }), { pending: true });
  const before = cards.length;
  assert.equal((await ask({ isDM: true })).skipped, "not-applicable");
  assert.equal((await ask({ meta: { ...meta, isDM: true } })).skipped, "not-applicable");
  assert.equal((await ask({ meta: { ...meta, excludedUsers: [LATE] }, requesterId: LATE })).skipped, "excluded");
  assert.equal((await ask({ meta: { ...meta, archived: true } })).skipped, "inactive");
  assert.equal((await ask({ requesterId: "U_CHAN_STRANGER" })).skipped, "not-approved", "a person who is not a user is the admin's card, never this one");
  assert.equal(cards.length, before);
  const broken = await ask({ request: async () => { throw new Error("chat down"); } });
  assert.match(String(broken.skipped), /chat down/, "a delivery failure never throws into the refusal path");
  assert.equal((await ask({ request: async () => ({ pending: false, reason: "no client" }) })).skipped, "no client");
});

test("the channel's card: only an admin or a manager who may talk there lets the person in, by the saved record alone", async () => {
  const ADMIN = "U_CHX_ADMIN", MANAGER = "U_CHX_MANAGER", OUTSIDE_MANAGER = "U_CHX_OUTSIDE_MANAGER", MEMBER = "U_CHX_MEMBER";
  const ASKERS = ["U_CHX_ASKER1", "U_CHX_ASKER2", "U_CHX_ASKER3"], LATE = "U_CHX_LATE";
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  for (const id of [MANAGER, OUTSIDE_MANAGER, MEMBER, LATE, ...ASKERS]) await store.setUser(id, { approved: true });
  const entry = await store.upsertChannelEntry("C_CHX", { name: "chx", type: "channel", isDM: false });
  // Admins only; MANAGER is named (so admitted) and a manager; OUTSIDE_MANAGER is on the managers
  // list but not admitted here; MEMBER is named and no manager.
  await store.saveChannelMeta(entry.slug, { channelId: "C_CHX", access: "admins", manageAccess: "custom", managers: [MANAGER, OUTSIDE_MANAGER], allowedUsers: [MANAGER, MEMBER] });
  const action = (requesterId: string) => channelAccessAction({ channelId: "C_CHX", slug: entry.slug, requesterId, requesterName: `Name of ${requesterId}` });
  const saved = (requesterId: string, decidedBy: string, more: Record<string, unknown> = {}) => ({ status: "executing", action: action(requesterId), channelId: "C_CHX", slug: entry.slug, authorId: requesterId, decidedBy, ...more });
  const named = async () => (await store.getChannelMeta(entry.slug)).allowedUsers;

  for (const decider of [MEMBER, OUTSIDE_MANAGER, ASKERS[0], "U_CHX_NEVER_SEEN", "", "link"]) {
    const refused = await executeChannelAccessApproval(saved(ASKERS[0], decider));
    assert.equal(refused.ok, false, decider);
    assert.match(String(refused.error), /Only an admin or a manager of this channel can approve access here/);
  }
  assert.deepEqual(await named(), [MANAGER, MEMBER]);

  // A manager's approval names the person; the rule then admits them, here only.
  const granted = await executeChannelAccessApproval(saved(ASKERS[0], MANAGER));
  assert.equal(granted.ok, true, granted.error);
  assert.match(String(granted.message), /Name of U_CHX_ASKER1 can now use the agent in this channel\. Ask them to send their message again/);
  assert.deepEqual(await named(), [MANAGER, MEMBER, ASKERS[0]]);
  assert.equal(isAuthorized(await store.getChannelMeta(entry.slug), ASKERS[0], false, roles(false, true)), true);
  assert.equal(isAuthorized({ access: "admins" }, ASKERS[0], false, roles(false, true)), false, "nothing changed anywhere else");
  assert.equal(events("channel_access_granted", ASKERS[0]).length, 1);
  assert.match(String(events("channel_access_granted", ASKERS[0])[0].data), new RegExp(`"decidedBy":"${MANAGER}"`));
  // Idempotent.
  const again = await executeChannelAccessApproval(saved(ASKERS[0], ADMIN));
  assert.match(String(again.message), /can already use the agent here/);
  assert.equal(events("channel_access_granted", ASKERS[0]).length, 1);
  // An organization admin and the admin dashboard decide too.
  assert.equal((await executeChannelAccessApproval(saved(ASKERS[1], ADMIN))).ok, true);
  assert.equal((await executeChannelAccessApproval(saved(ASKERS[2], "admin UI"))).ok, true);
  assert.deepEqual(await named(), [MANAGER, MEMBER, ...ASKERS]);

  // A record that does not match its own action, or is not the one being executed, applies nothing.
  for (const forged of [
    saved(LATE, ADMIN, { authorId: "U_CHX_SOMEONE_ELSE" }),
    saved(LATE, ADMIN, { channelId: "C_OTHER" }),
    saved(LATE, ADMIN, { slug: "another-slug" }),
    saved(LATE, ADMIN, { status: "pending" }),
    saved(LATE, ADMIN, { action: { ...action(LATE), kind: USER_APPROVAL_ACTION } }),
  ]) assert.equal((await executeChannelAccessApproval(forged as any)).ok, false);
  // An exclusion set after the card was posted is a manager's later decision: it stands.
  await store.patchChannelMeta(entry.slug, { excludedUsers: [LATE] });
  assert.match(String((await executeChannelAccessApproval(saved(LATE, ADMIN))).error), /excluded from this channel/);
  // Someone un-approved since the card was posted is not admitted by it.
  await store.patchChannelMeta(entry.slug, { excludedUsers: [] });
  await store.setUser(LATE, { approved: false });
  assert.match(String((await executeChannelAccessApproval(saved(LATE, ADMIN))).error), /not an approved ChannelGate user/);
  await store.setUser(LATE, { approved: true });
  await store.patchChannelMeta(entry.slug, { archived: true });
  assert.match(String((await executeChannelAccessApproval(saved(LATE, ADMIN))).error), /archived/);
  assert.deepEqual(await named(), [MANAGER, MEMBER, ...ASKERS]);
  // A direct message has no channel access to give.
  const dm = await store.upsertChannelEntry("D_CHX", { name: "dm-chx", type: "im", isDM: true });
  await store.saveChannelMeta(dm.slug, { channelId: "D_CHX", isDM: true });
  const dmAction = channelAccessAction({ channelId: "D_CHX", slug: dm.slug, requesterId: LATE });
  assert.match(String((await executeChannelAccessApproval({ status: "executing", action: dmAction, channelId: "D_CHX", slug: dm.slug, authorId: LATE, decidedBy: ADMIN })).error), /Direct messages are governed by user approval/);
});

test("the channel's card on Slack: a member who cannot manage decides nothing, a manager's decline starts that channel's own cooling-off", async () => {
  const posted: any[] = [];
  const client = { chat: { postMessage: async (payload: any) => { posted.push(payload); return { ts: `2200.${posted.length}` }; }, postEphemeral: async () => {}, update: async () => {} } };
  setApprovalClient(client);
  const MANAGER = "U_CHC_MANAGER", MEMBER = "U_CHC_MEMBER", ASKER = "U_CHC_ASKER";
  for (const id of [MANAGER, MEMBER, ASKER]) await store.setUser(id, { approved: true });
  const metas: Record<string, { slug: string; meta: any }> = {};
  for (const id of ["C_CHC_ONE", "C_CHC_TWO"]) {
    const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase(), type: "channel", isDM: false });
    await store.saveChannelMeta(entry.slug, { channelId: id, access: "none", manageAccess: "custom", managers: [MANAGER], allowedUsers: [MANAGER, MEMBER] });
    metas[id] = { slug: entry.slug, meta: await store.getChannelMeta(entry.slug) };
  }
  const refuse = (id: string) => requestAccessOnRefusal({ channelId: id, slug: metas[id].slug, meta: metas[id].meta, requesterId: ASKER, requesterName: "Asker", threadKey: "1700.11" });
  assert.deepEqual(await refuse("C_CHC_ONE"), { kind: "channel", posted: true });
  const record = findPendingApproval(approvalActionKey(channelAccessAction({ channelId: "C_CHC_ONE", slug: metas.C_CHC_ONE.slug, requesterId: ASKER })));
  assert.equal(record.requiredTier, "manage");
  const click = (userId: string, actionId: string) => handleApprovalClick({ ack: async () => {}, body: { user: { id: userId }, channel: { id: "C_CHC_ONE" }, message: { ts: "2200.1" } }, action: { action_id: actionId, value: record.id }, client });
  // A named member may talk here, and approving is still a manager's: the person asking cannot either.
  await click(MEMBER, "cg_approve");
  await click(ASKER, "cg_approve");
  assert.equal(getApprovalRequest(record.id).status, "pending");
  assert.deepEqual((await store.getChannelMeta(metas.C_CHC_ONE.slug)).allowedUsers, [MANAGER, MEMBER]);
  await click(MANAGER, "cg_deny");
  assert.equal(getApprovalRequest(record.id).status, "denied");
  assert.deepEqual((await store.getChannelMeta(metas.C_CHC_ONE.slug)).allowedUsers, [MANAGER, MEMBER], "declining changes nothing");
  // No new card in that channel for a day; another channel's managers are asked on their own.
  assert.deepEqual(await refuse("C_CHC_ONE"), { kind: "channel", denied: true });
  assert.equal(posted.length, 1);
  assert.deepEqual(await refuse("C_CHC_TWO"), { kind: "channel", posted: true });
  const later = await requestChannelAccess({ channelId: "C_CHC_ONE", slug: metas.C_CHC_ONE.slug, meta: metas.C_CHC_ONE.meta, requesterId: ASKER, threadKey: "1700.12", now: Date.now() + ACCESS_REQUEST_COOLDOWN_MS + 1000 } as any);
  assert.deepEqual(later, { posted: true });
  assert.equal(posted.length, 3);
});

// ── Named members: approved users only, on every door ───────────────────────────────────────────
test("no settings door can add a person who is not an approved user to a conversation's named members; one already listed can be removed", async () => {
  const ADMIN = "U_NAMED_ADMIN", MEMBER = "U_NAMED_MEMBER", FORMER = "U_NAMED_FORMER", STRANGER = "U_NAMED_STRANGER";
  await store.setUser(ADMIN, { isAdmin: true });
  await store.setUser(MEMBER, { approved: true });
  await store.setUser("U_NAMED_UNAPPROVED", { name: "Known, not approved" });
  const entry = await store.upsertChannelEntry("C_NAMED", { name: "named", type: "channel", isDM: false });
  // FORMER was named by an earlier release and is no user.
  await store.saveChannelMeta(entry.slug, { channelId: "C_NAMED", access: "none", allowedUsers: [FORMER] });
  // The audited write every settings door ends in (Slack, Teams, Google Chat, dashboard, agent tools).
  const change = (patch: any) => changeChannelSettings({ channelId: "C_NAMED", slug: entry.slug, actor: ADMIN, source: "test", patch });
  const named = async () => (await store.getChannelMeta(entry.slug)).allowedUsers;
  const refusal = (ids: RegExp) => (error: any) => error.statusCode === 400 && error.code === "named_member_not_approved" && ids.test(error.message) && !error.message.includes(FORMER);

  await assert.rejects(change({ allowedUsers: [FORMER, STRANGER] }), refusal(/^U_NAMED_STRANGER is not an approved ChannelGate user, so a conversation's named members cannot include them\. An organization admin approves users first/));
  await assert.rejects(change((current: any) => ({ allowedUsers: [...current.allowedUsers, MEMBER, STRANGER, "U_NAMED_UNAPPROVED"] })), refusal(/^U_NAMED_STRANGER, U_NAMED_UNAPPROVED are not approved ChannelGate users/));
  assert.deepEqual(await named(), [FORMER], "a refused save writes nothing");
  // Admins and approved users can be named; the entry already stored is left alone by other saves.
  await change({ allowedUsers: [FORMER, MEMBER, ADMIN] });
  await change({ allowNetwork: false });
  assert.deepEqual(await named(), [FORMER, MEMBER, ADMIN]);
  // It can be removed, and then not added back.
  await change({ allowedUsers: [MEMBER, ADMIN] });
  assert.deepEqual(await named(), [MEMBER, ADMIN]);
  await assert.rejects(change({ allowedUsers: [MEMBER, ADMIN, FORMER] }), (error: any) => error.code === "named_member_not_approved");
  // Once an admin approves them, they can be named like anyone else.
  await store.setUser(FORMER, { approved: true });
  await change({ allowedUsers: [MEMBER, ADMIN, FORMER] });
  assert.deepEqual(await named(), [MEMBER, ADMIN, FORMER]);
});

// ── One approval write, one audit event ─────────────────────────────────────────────────────────
test("approving on the Users page and approving from the card are the same write with the same audit event", async (t) => {
  const app = express();
  app.use(express.json());
  app.use(createUsersRouter());
  const server: any = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const PAGE = "U_PAGE_NEW";
  const save = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${server.address().port}/users/${PAGE}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  assert.equal((await save({ name: "Page New", approved: true })).status, 200);
  const user = await store.getUser(PAGE);
  assert.deepEqual([user.name, user.approved, user.approvalSource, user.autoApprovalBlocked], ["Page New", true, "manual", false]);
  assert.equal(events("user_approved", PAGE).length, 1);
  assert.deepEqual(JSON.parse(events("user_approved", PAGE)[0].data), { decidedBy: "admin UI", source: "admin_ui", namedIn: [] });
  // The page sends the tick with every save of the person's form: no event without a change.
  assert.equal((await save({ approved: true, nudges: false })).status, 200);
  assert.equal((await save({ name: "Renamed" })).status, 200);
  assert.equal(events("user_approved", PAGE).length, 1);
  assert.equal((await store.getUser(PAGE)).approved, true);
  // Un-approving is recorded too, and blocks automatic re-approval as before.
  assert.equal((await save({ approved: false })).status, 200);
  assert.deepEqual([(await store.getUser(PAGE)).approved, (await store.getUser(PAGE)).autoApprovalBlocked], [false, true]);
  assert.equal(events("user_unapproved", PAGE).length, 1);
  assert.equal(events("user_approved", PAGE).length, 1);

  // The card's executor goes through the same function: same record, same event, its own source.
  const CARD = "U_PAGE_CARD";
  const saved = await setManualUserApproval(CARD, { approved: true, decidedBy: "U_PAGE_ADMIN", source: "approval_card", channel: "C_PAGE", slug: "page", patch: { name: "Card New" } });
  assert.deepEqual([saved.name, saved.approved, saved.approvalSource, saved.autoApprovalBlocked], ["Card New", true, "manual", false]);
  const [row] = events("user_approved", CARD);
  assert.deepEqual([row.channel, row.slug, JSON.parse(row.data)], ["C_PAGE", "page", { decidedBy: "U_PAGE_ADMIN", source: "approval_card", namedIn: [] }]);
});
