// A conversation's named members (`allowedUsers`) are admins and approved users. Three places kept
// people on that list whom nobody chose to keep there, each of which would be let in later by an
// approval made somewhere else:
//   - narrowing a conversation to Admins only or Locked kept every id that was not approved;
//   - un-approving a person left them named wherever they had been named;
//   - the approval card announced how many restricted conversations name the person as a number
//     fixed when the card was posted, not when the admin decided.
// And three writers of the list went around the audited write's "approved users only" rule.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { getDb } = await import("../src/db/index.js");
const { isAuthorized } = await import("../src/gateway/modes.js") as unknown as { isAuthorized: (...args: any[]) => boolean };
const { changeChannelSettings } = await import("../src/config/channel-settings-service.ts");
const { narrowedNamedMembers, seedNamedMembers, restrictedConversationsNaming } = await import("../src/config/named-members.ts");
const { setManualUserApproval } = await import("../src/config/user-approval.ts");
const { createChannelsRouter } = await import("../src/web/routes/channels.js") as unknown as { createChannelsRouter: () => any };
const { createUsersRouter } = await import("../src/web/routes/users.js") as unknown as { createUsersRouter: () => any };
const { saveAccessSettings } = await import("../src/slack/app.js") as unknown as { saveAccessSettings: (...args: any[]) => Promise<any> };
const { accessSettingsSnapshot, readAccessFieldValue } = await import("../src/slack/access-settings.js") as unknown as Record<string, (...args: any[]) => any>;
const { syncAllowedFromMembers } = await import("../src/slack/message-pipeline.js") as unknown as { syncAllowedFromMembers: (...args: any[]) => Promise<any> };
const { handleGoogleChatSettings, buildGoogleChatSettings } = await import("../src/platforms/googlechat/settings.js") as unknown as Record<string, (...args: any[]) => Promise<any>>;
const { modelsForEngine } = await import("../src/engines/registry.js") as unknown as { modelsForEngine: (engine: string) => { value: string }[] };
const { createTeamsControls } = await import("../src/platforms/msteams/controls.js") as unknown as { createTeamsControls: (...args: any[]) => any };
const { googleChatWorkspaceContext } = await import("../src/platforms/googlechat/workspace-access.js") as unknown as { googleChatWorkspaceContext: unknown };
const { requestApproval, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval } = await import("../src/gateway/approval-requests.js") as unknown as Record<string, (...args: any[]) => any>;
const { USER_APPROVAL_ACTION, userApprovalAction, executeUserApproval, setUserApprovalRequester, describeUserApprovalRequest } = await import("../src/gateway/user-approval-requests.ts");
const { CHANNEL_ACCESS_ACTION, channelAccessAction, executeChannelAccessApproval, setChannelAccessApprovalRequester } = await import("../src/gateway/channel-access-approvals.js") as unknown as Record<string, any>;
const { requestAccessOnRefusal } = await import("../src/gateway/access-requests.ts");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js") as unknown as Record<string, (...args: any[]) => any>;

setUserApprovalRequester((request: any) => requestApproval(null, request));
setChannelAccessApprovalRequester((request: any) => requestApproval(null, request));
setDurableApprovalExecutor(async (record: any) => record.action?.kind === USER_APPROVAL_ACTION ? executeUserApproval(record)
  : record.action?.kind === CHANNEL_ACCESS_ACTION ? executeChannelAccessApproval(record) : { ok: false, error: "unexpected action" });
after(() => { setUserApprovalRequester(null); setChannelAccessApprovalRequester(null); setDurableApprovalExecutor(null); setApprovalClient(null); });

const app = express();
app.use(express.json());
app.use(createChannelsRouter());
app.use(createUsersRouter());
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || error.status || 500).json({ error: error.message }));
const server: any = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
after(() => { server.closeAllConnections(); server.close(); });
const put = (url: string, body: unknown) => fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const eventsFor = (name: string, key: "channel" | "author", value: string) => (getDb().prepare(`SELECT data FROM events WHERE event = ? AND ${key} = ? ORDER BY rowid`).all(name, value) as { data: string }[]).map((row) => JSON.parse(row.data));
async function channel(id: string, meta: Record<string, unknown>, platform = "slack") {
  const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase().replace(/[^a-z0-9]+/g, "-"), type: "channel", isDM: false, platform });
  await store.saveChannelMeta(entry.slug, { channelId: id, ...meta });
  return entry.slug as string;
}
const named = async (slug: string) => (await store.getChannelMeta(slug)).allowedUsers || [];

// ── (a) Narrowing a seeded list keeps admins and the people ticked in that save, nobody else ────
// (A record with no chat system is Slack's, where an unmarked list under the open policy is the
// roster seed. What a manager chose, on any chat system, is test/named-members-narrowing.test.ts.)
test("the narrowing rule: from Approved members to Admins only or Locked, only admins and ids ticked in the same save stay named", () => {
  const admins = new Set(["UADMIN"]);
  const isAdminId = { isAdminId: (id: string) => admins.has(id), isUserId: (id: string) => !["UGUEST", "UNKNOWN"].includes(id) };
  const current = { access: "approved", allowedUsers: ["UMEMBER", "UMEMBER2", "UGUEST", "UADMIN", "UNKNOWN"] };
  for (const access of ["admins", "none"]) {
    // The list as stored (an access-only save, or a form that sends the list back unchanged).
    assert.deepEqual(narrowedNamedMembers(current, { access }, isAdminId), { allowedUsers: ["UADMIN"], dropped: 4, actorNamed: false }, access);
    assert.deepEqual(narrowedNamedMembers(current, { access, allowedUsers: [...current.allowedUsers] }, isAdminId), { allowedUsers: ["UADMIN"], dropped: 4, actorNamed: false }, access);
    // A person ticked in this very save is the manager's explicit choice and stays.
    assert.deepEqual(narrowedNamedMembers(current, { access, allowedUsers: [...current.allowedUsers, "UTICKED"] }, isAdminId), { allowedUsers: ["UADMIN", "UTICKED"], dropped: 4, actorNamed: false }, access);
  }
  // Not a narrowing from the open policy: nothing is touched.
  assert.equal(narrowedNamedMembers(current, { access: "approved" }, isAdminId), null);
  assert.equal(narrowedNamedMembers(current, { allowNetwork: true }, isAdminId), null);
  assert.equal(narrowedNamedMembers({ access: "admins", allowedUsers: ["UGUEST"] }, { access: "none" }, isAdminId), null, "everyone under Admins only was chosen");
  assert.equal(narrowedNamedMembers({ access: "admins", allowedUsers: ["UGUEST"] }, { access: "approved" }, isAdminId), null, "widening resurrects nobody by itself");
  // A stored `everyone` (retired) reads as the open policy.
  assert.deepEqual(narrowedNamedMembers({ access: "everyone", allowedUsers: ["UGUEST"] }, { access: "admins" }, isAdminId), { allowedUsers: [], dropped: 1, actorNamed: false });
  assert.equal(narrowedNamedMembers({ access: "approved", allowedUsers: ["UADMIN"] }, { access: "none" }, isAdminId), null, "nothing to drop");
});

test("every door that narrows applies it: the audited write, the admin dashboard, Slack's Access page, the Google Chat card and the Microsoft Teams window", async () => {
  await store.setUser("U_NARROW_ADMIN", { approved: true, isAdmin: true });
  await store.setUser("U_NARROW_MEMBER", { approved: true });
  await store.setUser("U_NARROW_TICKED", { approved: true });
  await store.setUser("U_NARROW_GUEST", { approved: false });
  const seeded = ["U_NARROW_MEMBER", "U_NARROW_GUEST", "U_NARROW_ADMIN", "U_NARROW_NOBODY"];

  // The audited write itself (what the agent's channel tools and every settings card end in).
  const direct = await channel("C_NARROW_DIRECT", { access: "approved", allowedUsers: seeded });
  const saved = await changeChannelSettings({ channelId: "C_NARROW_DIRECT", slug: direct, actor: "U_NARROW_ADMIN", source: "test-door", patch: { access: "none" } });
  assert.deepEqual(saved?.allowedUsers, ["U_NARROW_ADMIN"]);
  assert.deepEqual(eventsFor("channel_access_members_evicted", "channel", "C_NARROW_DIRECT").map((row) => [row.count, row.access, row.source]), [[3, "none", "test-door"]]);
  assert.equal(eventsFor("channel_meta_changed", "channel", "C_NARROW_DIRECT").length, 1);
  // The person an earlier release left on the list is not let in by a later approval.
  await setManualUserApproval("U_NARROW_GUEST", { approved: true, decidedBy: "admin UI", source: "admin_ui" });
  assert.equal(isAuthorized(await store.getChannelMeta(direct), "U_NARROW_GUEST", false, { isAdminUser: false, isApprovedUser: true }), false);
  await setManualUserApproval("U_NARROW_GUEST", { approved: false, decidedBy: "admin UI", source: "admin_ui" });
  // A person ticked in the same save stays; an unrelated save under the narrow policy moves nothing.
  const ticked = await channel("C_NARROW_TICKED", { access: "approved", allowedUsers: seeded });
  const withTick = await changeChannelSettings({ channelId: "C_NARROW_TICKED", slug: ticked, actor: "U_NARROW_ADMIN", patch: { access: "admins", allowedUsers: [...seeded, "U_NARROW_TICKED"] } });
  assert.deepEqual(withTick?.allowedUsers, ["U_NARROW_ADMIN", "U_NARROW_TICKED"]);
  await changeChannelSettings({ channelId: "C_NARROW_TICKED", slug: ticked, actor: "U_NARROW_ADMIN", patch: { allowNetwork: true } });
  assert.deepEqual(await named(ticked), ["U_NARROW_ADMIN", "U_NARROW_TICKED"]);

  // The admin dashboard's channel save.
  const web = await channel("C_NARROW_WEB", { ...store.defaultChannelMeta({ channelId: "C_NARROW_WEB", name: "narrow-web" }), access: "approved", allowedUsers: seeded });
  const res = await put("/channels/C_NARROW_WEB/meta", { access: "admins" });
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual(await named(web), ["U_NARROW_ADMIN"]);
  assert.equal(eventsFor("channel_access_members_evicted", "channel", "C_NARROW_WEB")[0].count, 3);

  // Slack's Access page (Slack-shaped ids: its form validates them).
  await store.setUser("UNARROWADMIN", { approved: true, isAdmin: true });
  await store.setUser("UNARROWMEMBER", { approved: true });
  await store.setUser("UNARROWGUEST", { approved: false });
  const slack = await channel("CNARROWSLACK", { access: "approved", manageAccess: "admins", allowedUsers: ["UNARROWMEMBER", "UNARROWGUEST"] });
  const client = { conversations: { members: async () => ({ members: ["UNARROWADMIN", "UNARROWMEMBER", "UNARROWGUEST", "UBOT"] }) },
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, is_bot: user === "UBOT", name: user } }) } };
  const state = { channelId: "CNARROWSLACK", slug: slack, ownerId: "UNARROWADMIN" };
  const result = await saveAccessSettings(client, state, "UNARROWADMIN", { ...accessSettingsSnapshot(await store.getChannelMeta(slack)), ...readAccessFieldValue("access", { selected_option: { value: "admins" } }) });
  assert.deepEqual(result.saved.allowedUsers, [], "the un-approved id is no longer left on the list");
  assert.equal(result.dropped, 2);
  assert.deepEqual(eventsFor("channel_access_members_evicted", "channel", "CNARROWSLACK").map((row) => row.count), [2], "one event, not one per layer");

  // The Google Chat settings card (the settings engine Microsoft Teams' card shares).
  const owner = "narrow-owner@example.com";
  await store.setUser(owner, { approved: true, isAdmin: true, googleChatUserName: "users/narrow-owner" });
  await store.setUser("narrow-member@example.com", { approved: true });
  const gchat = await channel("gchat:spaces/narrow", { platform: "googlechat", engine: "claude", access: "approved", manageAccess: "admins", allowedUsers: ["narrow-member@example.com", "narrow-guest@example.com", owner] }, "googlechat");
  const entry = await store.getChannelEntry("gchat:spaces/narrow");
  const cardState = { message: { conversationId: "gchat:spaces/narrow", userId: owner }, entry, meta: await store.getChannelMeta(gchat), sessionKey: "s" };
  const options = { connector: { botUserId: "users/bot", api: { listMembers: async () => [{ id: "users/narrow-owner", name: "Owner" }] } }, authorize: googleChatWorkspaceContext };
  await buildGoogleChatSettings(cardState, "narrow-state", options);
  await handleGoogleChatSettings("settings.access", { field: "access", access_access: "none" }, cardState, "narrow-state", options);
  // Google Chat has no roster seed: the approved member on the list was ticked by a manager and
  // stays; the id that is no user leaves; the admin who locks it keeps their own grant.
  assert.deepEqual(await named(gchat), ["narrow-member@example.com", owner]);

  // The Microsoft Teams settings window (its one Save for the whole section).
  const teamsOwner = "29:narrow-owner", teamsId = "teams:19:narrow@thread.v2";
  await store.setUser(teamsOwner, { approved: true, isAdmin: true });
  await store.setUser("29:narrow-member", { approved: true });
  const teamsEntry = await store.upsertChannelEntry(teamsId, { name: "Narrow teams", platform: "msteams", type: "mpim" });
  const teamsMeta = { channelId: teamsId, isDM: false, platform: "msteams", engine: "claude", access: "approved", manageAccess: "admins", allowBash: true, allowNetwork: false,
    allowedUsers: ["29:narrow-member", "29:narrow-guest", teamsOwner] };
  await store.saveChannelMeta(teamsEntry.slug, teamsMeta);
  const sent: any[] = [];
  const controls = createTeamsControls({ connector: { botId: "28:bot", api: { sendActivity: async () => ({ messageId: "m" }), listMembers: async () => [{ id: teamsOwner, name: "Owner" }] },
    postCard: async (payload: any) => { sent.push(payload); return { messageId: "card1" }; }, updateCard: async () => {}, openDm: async () => "" }, publicUrl: () => "https://gateway.example" });
  await controls.onCommand({ message: { text: "/settings", trigger: "message", conversationId: teamsId, rawConversationId: teamsId.slice(6), userId: teamsOwner, isDM: false, threadKey: "root" },
    entry: teamsEntry, meta: teamsMeta, sessionKey: "s", authorIsAdmin: true, reply: async () => {} });
  const cardOf = (result: any) => result.body.task?.type === "continue" ? result.body.task.value.card.content : result.body.task?.value || result.body.value;
  const invoke = async (data: Record<string, unknown>, verb: string) => cardOf(await controls.onInvoke({ type: "invoke", name: verb === "settings.open" ? "task/fetch" : "task/submit", from: { id: teamsOwner },
    conversation: { id: teamsId.slice(6) }, replyToId: "card1", serviceUrl: "https://smba.trafficmanager.net/teams/", value: { data: { ...data, cgAction: verb } } }));
  const menu = await invoke({ stateId: sent[0].card.actions[0].data.stateId }, "settings.open");
  const walk = (item: any): any[] => !item || typeof item !== "object" ? [] : [item, ...Object.values(item).flatMap(walk)];
  const stateId = walk(menu.body).find((item) => typeof item.type === "string" && item.type.startsWith("Action."))!.data.stateId;
  await invoke({ stateId, page: "general" }, "settings.page");
  await invoke({ stateId, scope: "channel", channel_engine: "claude", channel_model: modelsForEngine("claude")[0].value, channel_effort: "__default__", access_access: "admins" }, "settings.runtime.apply");
  const teamsSaved = await store.getChannelMeta(teamsEntry.slug);
  assert.equal(teamsSaved.access, "admins");
  assert.deepEqual(teamsSaved.allowedUsers, ["29:narrow-member", teamsOwner], "nor has Microsoft Teams: the chosen member stays");
});

// ── (b) Un-approving a person takes them off every list that names them ─────────────────────────
test("un-approving a person removes them from every conversation's named members, one audit row per changed conversation", async () => {
  const PERSON = "U_UNAPPROVE_PERSON", OTHER = "U_UNAPPROVE_OTHER";
  await store.setUser(PERSON, { name: "Person", approved: true });
  await store.setUser(OTHER, { name: "Other", approved: true });
  const locked = await channel("C_UNAPPROVE_LOCKED", { access: "none", allowedUsers: [PERSON, OTHER] });
  const admins = await channel("C_UNAPPROVE_ADMINS", { access: "admins", allowedUsers: [PERSON] });
  const open = await channel("C_UNAPPROVE_OPEN", { access: "approved", allowedUsers: [OTHER, PERSON] });
  const untouched = await channel("C_UNAPPROVE_UNTOUCHED", { access: "none", allowedUsers: [OTHER], managers: [PERSON] });

  // Saving the person's form again while still approved changes nothing.
  const same = await setManualUserApproval(PERSON, { approved: true, decidedBy: "admin UI", source: "admin_ui" });
  assert.deepEqual(same.removedNamedMembers || [], []);
  assert.deepEqual(await named(locked), [PERSON, OTHER]);

  const result = await setManualUserApproval(PERSON, { approved: false, decidedBy: "admin UI", source: "admin_ui" });
  assert.equal(result.approved, false);
  assert.deepEqual((result.removedNamedMembers || []).map((row: any) => row.channelId).sort(), ["C_UNAPPROVE_ADMINS", "C_UNAPPROVE_LOCKED", "C_UNAPPROVE_OPEN"]);
  assert.deepEqual(await named(locked), [OTHER]);
  assert.deepEqual(await named(admins), []);
  assert.deepEqual(await named(open), [OTHER]);
  assert.deepEqual(await named(untouched), [OTHER]);
  assert.deepEqual((await store.getChannelMeta(untouched)).managers, [PERSON], "only the named-members list is touched");
  // One audit row per changed conversation, naming only the key that moved.
  for (const id of ["C_UNAPPROVE_LOCKED", "C_UNAPPROVE_ADMINS", "C_UNAPPROVE_OPEN"]) {
    const rows = eventsFor("channel_meta_changed", "channel", id);
    assert.equal(rows.length, 1, id);
    assert.deepEqual(rows[0].keys, ["allowedUsers"]);
    assert.equal(rows[0].source, "user_unapproved");
    assert.equal(rows[0].actor, "admin UI");
  }
  assert.equal(eventsFor("channel_meta_changed", "channel", "C_UNAPPROVE_UNTOUCHED").length, 0);
  const unapproved = eventsFor("user_unapproved", "author", PERSON);
  assert.equal(unapproved.length, 1);
  assert.deepEqual([...unapproved[0].removedFrom].sort(), ["C_UNAPPROVE_ADMINS", "C_UNAPPROVE_LOCKED", "C_UNAPPROVE_OPEN"]);
  // Approving them again does not put them back anywhere.
  const again = await setManualUserApproval(PERSON, { approved: true, decidedBy: "admin UI", source: "admin_ui" });
  assert.deepEqual(again.namedIn || [], []);
  assert.equal(isAuthorized(await store.getChannelMeta(locked), PERSON, false, { isAdminUser: false, isApprovedUser: true }), false);
  assert.equal(isAuthorized(await store.getChannelMeta(admins), PERSON, false, { isAdminUser: false, isApprovedUser: true }), false);

  // Someone who stays an admin is still a user: nothing is removed.
  const ADMIN = "U_UNAPPROVE_ADMIN";
  await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const adminNamed = await channel("C_UNAPPROVE_ADMIN_NAMED", { access: "none", allowedUsers: [ADMIN] });
  const kept = await setManualUserApproval(ADMIN, { approved: false, decidedBy: "admin UI", source: "admin_ui" });
  assert.deepEqual(kept.removedNamedMembers || [], []);
  assert.deepEqual(await named(adminNamed), [ADMIN]);
  // ...until the same form takes the admin role away too: then they are no user at all.
  const demoted = await setManualUserApproval(ADMIN, { approved: false, decidedBy: "admin UI", source: "admin_ui", patch: { isAdmin: false } });
  assert.deepEqual(demoted.removedNamedMembers.map((row: any) => row.channelId), ["C_UNAPPROVE_ADMIN_NAMED"]);
  assert.deepEqual(await named(adminNamed), []);

  // The Users page says what it did.
  const VIA_PAGE = "U_UNAPPROVE_PAGE";
  await store.setUser(VIA_PAGE, { name: "Via Page", approved: true });
  await store.patchChannelMeta(locked, (current: any) => ({ allowedUsers: [...current.allowedUsers, VIA_PAGE] }));
  const res = await put(`/users/${VIA_PAGE}`, { name: "Via Page", approved: false });
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.equal(body.user.approved, false);
  assert.deepEqual(body.removedNamedMembers.map((row: any) => row.channelId), ["C_UNAPPROVE_LOCKED"]);
  assert.equal(typeof body.removedNamedMembers[0].name, "string");
  assert.deepEqual(await named(locked), [OTHER]);
  const repeat: any = await (await put(`/users/${VIA_PAGE}`, { name: "Via Page", approved: false })).json();
  assert.deepEqual(repeat.removedNamedMembers || [], [], "an unchanged save reports nothing");
});

// ── (c) How many restricted conversations name the person: counted when the admin decides ──────
test("the restricted conversations that name a person are counted when the decision is made, and listed in its audit event", async () => {
  const posted: any[] = [], updates: any[] = [];
  const client = { chat: { postMessage: async (payload: any) => { posted.push(payload); return { ts: `4100.${posted.length}` }; }, postEphemeral: async () => {}, update: async (payload: any) => { updates.push(payload); } } };
  setApprovalClient(client);
  const ADMIN = "U_COUNT_ADMIN", NEW = "U_COUNT_NEW";
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  const home = await channel("C_COUNT_HOME", { access: "approved" });
  // The state an earlier release left: NEW was a guest of two restricted conversations.
  const first = await channel("C_COUNT_FIRST", { access: "none", allowedUsers: [NEW] });
  await channel("C_COUNT_SECOND", { access: "admins", allowedUsers: [NEW] });
  assert.deepEqual((await restrictedConversationsNaming(NEW)).map((row) => row.channelId).sort(), ["C_COUNT_FIRST", "C_COUNT_SECOND"]);

  assert.deepEqual(await requestAccessOnRefusal({ channelId: "C_COUNT_HOME", slug: home, meta: await store.getChannelMeta(home), requesterId: NEW, requesterName: "Count New", threadKey: "1800.1" }), { kind: "user", posted: true });
  // The card gives the number as of its posting and says so.
  assert.match(JSON.stringify(posted[0].blocks), /2 did when this card was posted/);
  assert.doesNotMatch(JSON.stringify(posted[0].blocks), /do now|does now/);
  assert.match(describeUserApprovalRequest(userApprovalAction({ requesterId: NEW }), { alsoNamedIn: 0 }), /none did when this card was posted/);

  // Between the card and the decision, one of them takes the person off its list.
  await store.patchChannelMeta(first, { allowedUsers: [] });
  const record = findPendingApproval(approvalActionKey(userApprovalAction({ requesterId: NEW })));
  await handleApprovalClick({ ack: async () => {}, body: { user: { id: ADMIN }, channel: { id: "C_COUNT_HOME" }, message: { ts: "4100.1" } }, action: { action_id: "cg_approve", value: record.id }, client });
  assert.equal((await store.getUser(NEW)).approved, true);
  // The result on the card counts what is true now, without naming other conversations there.
  const outcome = JSON.stringify(updates.at(-1));
  assert.match(outcome, /1 restricted conversation that already named them admits them now/);
  assert.doesNotMatch(outcome, /C_COUNT_SECOND|c-count-second/);
  // The audit event lists them.
  const approved = eventsFor("user_approved", "author", NEW);
  assert.equal(approved.length, 1);
  assert.deepEqual(approved[0].namedIn, ["C_COUNT_SECOND"]);

  // The Users page's Approve is the same decision and reports the same list.
  const VIA_PAGE = "U_COUNT_PAGE";
  await store.setUser(VIA_PAGE, { name: "Count Page", approved: false });
  await store.patchChannelMeta(first, { allowedUsers: [VIA_PAGE] });
  const body: any = await (await put(`/users/${VIA_PAGE}`, { name: "Count Page", approved: true })).json();
  assert.deepEqual(body.namedIn.map((row: any) => row.channelId), ["C_COUNT_FIRST"]);
  assert.deepEqual(eventsFor("user_approved", "author", VIA_PAGE)[0].namedIn, ["C_COUNT_FIRST"]);
});

// ── The writers that went around the audited write ──────────────────────────────────────────────
test("seeding named members never adds a person who is not a user, never throws, and stops when the conversation is narrowed", async () => {
  await store.setUser("U_SEED_MEMBER", { approved: true });
  await store.setUser("U_SEED_ADMIN", { approved: false, isAdmin: true });
  await store.setUser("U_SEED_GUEST", { approved: false });
  const slug = await channel("C_SEED", { access: "approved", allowedUsers: ["U_SEED_OLD"] });
  const seeded = await seedNamedMembers(slug, ["U_SEED_MEMBER", "U_SEED_GUEST", "U_SEED_NOBODY", "U_SEED_ADMIN", "U_SEED_MEMBER"]);
  assert.deepEqual(seeded?.added, ["U_SEED_MEMBER", "U_SEED_ADMIN"]);
  assert.deepEqual(await named(slug), ["U_SEED_OLD", "U_SEED_MEMBER", "U_SEED_ADMIN"], "an entry already stored is left alone");
  assert.equal(await seedNamedMembers(slug, ["U_SEED_GUEST", "U_SEED_MEMBER"]), null, "nothing new to add");
  assert.equal(eventsFor("channel_meta_changed", "channel", "C_SEED").length, 0, "seeding is bookkeeping, not an audited decision");
  // The policy is read inside the write: a conversation narrowed meanwhile is not seeded.
  await store.patchChannelMeta(slug, { access: "admins" });
  await store.setUser("U_SEED_LATE", { approved: true });
  assert.equal(await seedNamedMembers(slug, ["U_SEED_LATE"]), null);
  assert.equal(await seedNamedMembers("no-such-conversation", ["U_SEED_LATE"]), null);

  // Slack's roster seed goes through it. The record a caller holds can be stale (it was read
  // before the roster call): the seed decides on what is stored, so a conversation narrowed in
  // between is not seeded, and people who are not users are never added.
  const roster = await channel("C_SEED_ROSTER", { access: "approved" });
  const client = { conversations: { members: async () => ({ members: ["U_SEED_MEMBER", "U_SEED_GUEST", "U_SEED_LATE"] }) } };
  const stale = await store.getChannelMeta(roster);
  await store.patchChannelMeta(roster, { access: "none" });
  const unchanged = await syncAllowedFromMembers(client, "C_SEED_ROSTER", roster, stale);
  assert.equal(unchanged, stale);
  assert.deepEqual(await named(roster), [], "a conversation locked since the caller read it is not seeded");
  await store.patchChannelMeta(roster, { access: "approved" });
  const next = await syncAllowedFromMembers(client, "C_SEED_ROSTER", roster, await store.getChannelMeta(roster));
  assert.deepEqual([...next.allowedUsers].sort(), ["U_SEED_LATE", "U_SEED_MEMBER"]);
});

test("the channel's own card adds its person through the audited write: one audit row, and a person who is not a user is refused", async () => {
  const MANAGER = "U_AUDITED_ADMIN", PERSON = "U_AUDITED_PERSON";
  await store.setUser(MANAGER, { approved: true, isAdmin: true });
  await store.setUser(PERSON, { name: "Audited", approved: true });
  const slug = await channel("C_AUDITED", { access: "admins" });
  const action = channelAccessAction({ channelId: "C_AUDITED", slug, requesterId: PERSON, requesterName: "Audited" });
  const record = { status: "executing", channelId: "C_AUDITED", slug, authorId: PERSON, decidedBy: MANAGER, action };
  const done = await executeChannelAccessApproval(record);
  assert.equal(done.ok, true, done.error);
  assert.deepEqual(await named(slug), [PERSON]);
  const rows = eventsFor("channel_meta_changed", "channel", "C_AUDITED");
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].keys, rows[0].source, rows[0].actor], [["allowedUsers"], "access_request", MANAGER]);
  assert.equal(eventsFor("channel_access_granted", "channel", "C_AUDITED").length, 1);
  assert.equal((await executeChannelAccessApproval(record)).message, "Audited can already use the agent here.");
  assert.equal(eventsFor("channel_meta_changed", "channel", "C_AUDITED").length, 1);
  // Never throws: a person who is no longer a user is refused in words.
  await store.setUser(PERSON, { approved: false });
  await store.patchChannelMeta(slug, { allowedUsers: [] });
  const refused = await executeChannelAccessApproval(record);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /not an approved ChannelGate user/);
  assert.deepEqual(await named(slug), []);
});
