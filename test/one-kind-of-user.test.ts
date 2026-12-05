// One kind of user. There are organization admins and approved users, and nobody else talks to the
// agent: no per-channel guest, no "everyone" channel. A person who is neither gets ONE admin-only
// card, "Approve <name> as a ChannelGate user?", which makes them an approved user everywhere.
//
// The card is driven here through the real approval engine on each chat system: Slack through the
// shared refusal entry and its click handler, Microsoft Teams and Google Chat end to end through
// the shared intake (platforms/ingest.js) and the verified card callback.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js");
const { getDb } = await import("../src/db/index.js");
const { CHANNEL_ACCESS_MODES, getDefaultChannelAccess, saveSettings, getSettings } = await import("../src/config/settings.js");
const { channelAccessOf } = await import("../src/config/channel-settings.ts");
const modes = await import("../src/gateway/modes.js");
const { isAuthorized, accessRequestReply } = modes;
const { requestApproval, handlePlatformApproval, canResolveApproval, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await import("../src/gateway/approval-requests.js");
const { requestAccessOnRefusal } = await import("../src/gateway/access-requests.ts");
const { USER_APPROVAL_ACTION, userApprovalAction, requestUserApproval, executeUserApproval, setUserApprovalRequester } = await import("../src/gateway/user-approval-requests.ts");
const { CHANNEL_ACCESS_ACTION, ACCESS_REQUEST_COOLDOWN_MS, executeChannelAccessApproval, setChannelAccessApprovalRequester } = await import("../src/gateway/channel-access-approvals.js");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { createIngest } = await import("../src/platforms/ingest.js");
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
  assert.match(accessRequestReply("Ana", { kind: "user", pending: true }), /still waiting/);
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
  assert.match(JSON.stringify(posted[0].blocks), /Only a gateway \*admin\* can approve this/);
  const record = pendingFor(NEW);
  assert.equal(record.requiredTier, "admin");
  assert.equal(record.channelId, one.id);
  // A second message — same channel, another thread, another channel — re-uses that one card.
  assert.deepEqual(await refuse(one, NEW, "1700.2"), { kind: "user", pending: true });
  assert.deepEqual(await refuse(two, NEW), { kind: "user", pending: true });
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
  assert.match(JSON.stringify(posted.at(-1).blocks), /Only a channel \*manager\* \(or a gateway admin\) can approve this/);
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
    assert.match(replies.at(-1).text, /the request is still waiting/);
    assert.equal(cards.length, 1, "one card per person across the whole gateway");
    // A direct message from them is refused as before, with no card.
    await ingest(message(`${surface.raw}-dm`, NEW, "m4", { isDM: true, kind: "dm" }));
    assert.match(replies.at(-1).text, /you're not approved to use ChannelGate yet\. An admin can approve you in the Users settings/);
    assert.equal(cards.length, 1);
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
