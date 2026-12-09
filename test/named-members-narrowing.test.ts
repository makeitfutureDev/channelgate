// Narrowing a conversation's access, on every door and every chat system.
//
// The first rule kept only admins and the ids "ticked in the same save", on the theory that the
// list under "Approved members" is a roster SEED. That is true on Slack, where the gateway adds
// the approved people it sees; Microsoft Teams and Google Chat have no seed, so every entry there
// was ticked by a manager. A mode-only save (the Teams and Google Chat cards send only the field
// that changed; the dashboard sends the list only when it was edited) then wiped a deliberately
// chosen list, could lock the acting manager out of their own settings card, and could leave the
// conversation locked with nobody named. What holds now, in the audited write, for every door:
//   - the person who narrows stays named (an approved user or an admin);
//   - only SEEDED entries and people who are not users leave the list: a chosen member stays;
//   - a narrowing write never leaves a conversation locked with an empty list;
//   - every door reports the same count from the same write.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { getDb } = await import("../src/db/index.js");
const { isAuthorized } = await import("../src/gateway/modes.js") as unknown as { isAuthorized: (...args: any[]) => boolean };
const { changeChannelSettings, commitChannelSettingsChange } = await import("../src/config/channel-settings-service.ts");
const namedMembers = await import("../src/config/named-members.ts") as unknown as Record<string, (...args: any[]) => any>;
const { platformSupports } = await import("../src/platforms/registry.js") as unknown as { platformSupports: (id: string, key: string) => unknown };
const { createChannelsRouter } = await import("../src/web/routes/channels.js") as unknown as { createChannelsRouter: () => any };
const { saveAccessSettings } = await import("../src/slack/app.js") as unknown as { saveAccessSettings: (...args: any[]) => Promise<any> };
const { accessSettingsSnapshot, readAccessFieldValue } = await import("../src/slack/access-settings.js") as unknown as Record<string, (...args: any[]) => any>;
const { handleGoogleChatSettings, buildGoogleChatSettings } = await import("../src/platforms/googlechat/settings.js") as unknown as Record<string, (...args: any[]) => Promise<any>>;
const { googleChatWorkspaceContext } = await import("../src/platforms/googlechat/workspace-access.js") as unknown as { googleChatWorkspaceContext: unknown };
const { createTeamsControls } = await import("../src/platforms/msteams/controls.js") as unknown as { createTeamsControls: (...args: any[]) => any };
const { modelsForEngine } = await import("../src/engines/registry.js") as unknown as { modelsForEngine: (engine: string) => { value: string }[] };

const app = express();
app.use(express.json());
app.use(createChannelsRouter());
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || error.status || 500).json({ error: error.message }));
const server: any = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
after(() => { server.closeAllConnections(); server.close(); });
const put = (url: string, body: unknown) => fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const eventsFor = (name: string, channel: string) => (getDb().prepare("SELECT data FROM events WHERE event = ? AND channel = ? ORDER BY rowid").all(name, channel) as { data: string }[]).map((row) => JSON.parse(row.data));
async function channel(id: string, meta: Record<string, unknown>, platform = "slack") {
  const entry = await store.upsertChannelEntry(id, { name: id.toLowerCase().replace(/[^a-z0-9]+/g, "-"), type: "channel", isDM: false, platform });
  await store.saveChannelMeta(entry.slug, { channelId: id, platform, ...meta });
  return entry.slug as string;
}
const named = async (slug: string) => (await store.getChannelMeta(slug)).allowedUsers || [];
const admits = async (slug: string, id: string, isAdminUser = false) => isAuthorized(await store.getChannelMeta(slug), id, false, { isAdminUser, isApprovedUser: true });

// ── Google Chat: the card that saves one field at a time ────────────────────────────────────────
const gchatOptions = (resource: string) => ({ connector: { botUserId: "users/bot", api: { listMembers: async () => [{ id: resource, name: "Member" }] } }, authorize: googleChatWorkspaceContext });
async function gchatCard(space: string, userId: string, slug: string) {
  const state: any = { message: { conversationId: space, userId }, entry: await store.getChannelEntry(space), meta: await store.getChannelMeta(slug), sessionKey: "s" };
  return state;
}

test("Google Chat: a manager's mode-only Lock keeps the members they chose and themself; they can still open their card and undo it", async () => {
  const MGR = "r3-mgr@example.com", BOB = "r3-bob@example.com", GUEST = "r3-guest@example.com";
  await store.setUser(MGR, { approved: true, googleChatUserName: "users/r3-mgr" });
  await store.setUser(BOB, { approved: true });
  const slug = await channel("gchat:spaces/r3lock", { engine: "claude", access: "approved", manageAccess: "members", allowedUsers: [MGR, BOB, GUEST] }, "googlechat");
  const options = gchatOptions("users/r3-mgr");
  const state = await gchatCard("gchat:spaces/r3lock", MGR, slug);
  await buildGoogleChatSettings(state, "r3-lock", options);
  await handleGoogleChatSettings("settings.access", { field: "access", access_access: "none" }, state, "r3-lock", options);
  const locked = await store.getChannelMeta(slug);
  assert.equal(locked.access, "none");
  assert.deepEqual(locked.allowedUsers, [MGR, BOB], "the chosen members stay; the id that is no user leaves");
  assert.match(state.notice, /Access setting saved/);
  assert.match(state.notice, /1 previously admitted member was removed from the named members/, "the card reports the count");
  assert.deepEqual(eventsFor("channel_access_members_evicted", "gchat:spaces/r3lock").map((row) => row.count), [1]);
  assert.equal(await admits(slug, MGR), true, "the manager is not locked out");
  assert.equal(await admits(slug, BOB), true);
  // Their own settings card still opens, and the same door undoes the lock.
  const again = await gchatCard("gchat:spaces/r3lock", MGR, slug);
  await buildGoogleChatSettings(again, "r3-lock-2", options);
  await handleGoogleChatSettings("settings.access", { field: "access", access_access: "approved" }, again, "r3-lock-2", options);
  assert.equal((await store.getChannelMeta(slug)).access, "approved");
  assert.deepEqual(await named(slug), [MGR, BOB]);
});

test("Google Chat: a manager who was never named and locks the conversation is named by that save, and is told", async () => {
  const MGR = "r3-unnamed@example.com", BOB = "r3-bob2@example.com";
  await store.setUser(MGR, { approved: true, googleChatUserName: "users/r3-unnamed" });
  await store.setUser(BOB, { approved: true });
  const options = gchatOptions("users/r3-unnamed");
  // Nobody was named at all: the lock would have left an empty list.
  const empty = await channel("gchat:spaces/r3empty", { engine: "claude", access: "approved", manageAccess: "members", allowedUsers: [] }, "googlechat");
  const state = await gchatCard("gchat:spaces/r3empty", MGR, empty);
  await buildGoogleChatSettings(state, "r3-empty", options);
  await handleGoogleChatSettings("settings.access", { field: "access", access_access: "none" }, state, "r3-empty", options);
  assert.deepEqual(await named(empty), [MGR]);
  assert.match(state.notice, /You were added to the named members/);
  assert.equal(await admits(empty, MGR), true);
  // "Admins only" would not admit an approved manager by role either.
  const admins = await channel("gchat:spaces/r3admins", { engine: "claude", access: "approved", manageAccess: "members", allowedUsers: [BOB] }, "googlechat");
  const second = await gchatCard("gchat:spaces/r3admins", MGR, admins);
  await buildGoogleChatSettings(second, "r3-admins", options);
  await handleGoogleChatSettings("settings.access", { field: "access", access_access: "admins" }, second, "r3-admins", options);
  assert.deepEqual(await named(admins), [BOB, MGR]);
  assert.equal(await admits(admins, MGR), true);
});

// ── Microsoft Teams: the window whose one Apply sends only what differs from the card ───────────
async function teamsWindow(id: string, owner: string, meta: Record<string, unknown>, authorIsAdmin: boolean) {
  const entry = await store.upsertChannelEntry(id, { name: id.replace(/[^a-z0-9]+/gi, "-"), platform: "msteams", type: "mpim" });
  const stored = { channelId: id, isDM: false, platform: "msteams", engine: "claude", allowBash: true, allowNetwork: false, ...meta };
  await store.saveChannelMeta(entry.slug, stored);
  const sent: any[] = [];
  const controls = createTeamsControls({ connector: { botId: "28:bot", api: { sendActivity: async () => ({ messageId: "m" }), listMembers: async () => [{ id: owner, name: "Owner" }] },
    postCard: async (payload: any) => { sent.push(payload); return { messageId: `card-${id}` }; }, updateCard: async () => {}, openDm: async () => "" }, publicUrl: () => "https://gateway.example" });
  const cardOf = (result: any) => result.body.task?.type === "continue" ? result.body.task.value.card.content : result.body.task?.value || result.body.value;
  const walk = (item: any): any[] => !item || typeof item !== "object" ? [] : [item, ...Object.values(item).flatMap(walk)];
  const open = async () => {
    sent.length = 0;
    await controls.onCommand({ message: { text: "/settings", trigger: "message", conversationId: id, rawConversationId: id.slice(6), userId: owner, isDM: false, threadKey: "root" },
      entry, meta: await store.getChannelMeta(entry.slug), sessionKey: "s", authorIsAdmin, reply: async () => {} });
    const invoke = async (data: Record<string, unknown>, verb: string) => cardOf(await controls.onInvoke({ type: "invoke", name: verb === "settings.open" ? "task/fetch" : "task/submit", from: { id: owner },
      conversation: { id: id.slice(6) }, replyToId: `card-${id}`, serviceUrl: "https://smba.trafficmanager.net/teams/", value: { data: { ...data, cgAction: verb } } }));
    const menu = await invoke({ stateId: sent[0].card.actions[0].data.stateId }, "settings.open");
    const stateId = walk(menu.body).find((item) => typeof item.type === "string" && item.type.startsWith("Action."))!.data.stateId;
    await invoke({ stateId, page: "general" }, "settings.page");
    const apply = (access: string) => invoke({ stateId, scope: "channel", channel_engine: "claude", channel_model: modelsForEngine("claude")[0].value, channel_effort: "__default__", access_access: access }, "settings.runtime.apply");
    return { apply };
  };
  return { slug: entry.slug as string, open };
}

test("Microsoft Teams: the batch Apply that sends only the mode keeps the chosen members and the manager, and its card says how many left", async () => {
  const MGR = "29:r3-mgr", BOB = "29:r3-bob", GUEST = "29:r3-guest";
  await store.setUser(MGR, { approved: true });
  await store.setUser(BOB, { approved: true });
  const teams = await teamsWindow("teams:19:r3lock@thread.v2", MGR, { access: "approved", manageAccess: "members", allowedUsers: [MGR, BOB, GUEST] }, false);
  const card = await (await teams.open()).apply("none");
  const saved = await store.getChannelMeta(teams.slug);
  assert.equal(saved.access, "none");
  assert.deepEqual(saved.allowedUsers, [MGR, BOB]);
  assert.match(JSON.stringify(card), /1 previously admitted member was removed from the named members/);
  assert.equal(await admits(teams.slug, MGR), true);
  // The manager's own window still opens (it used to answer "Your access to these settings has
  // changed"), and widens the conversation again.
  await (await teams.open()).apply("approved");
  assert.equal((await store.getChannelMeta(teams.slug)).access, "approved");
  assert.deepEqual(await named(teams.slug), [MGR, BOB]);
});

test("an admin who locks a conversation from chat stays named, so they can recover it from chat", async () => {
  const ADMIN = "29:r3-admin", BOB = "29:r3-bob-admin";
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  await store.setUser(BOB, { approved: true });
  const teams = await teamsWindow("teams:19:r3admin@thread.v2", ADMIN, { access: "approved", manageAccess: "admins", allowedUsers: [BOB] }, true);
  const card = await (await teams.open()).apply("none");
  assert.deepEqual(await named(teams.slug), [BOB, ADMIN], "under Locked even an admin must be named: the one who locks is");
  assert.match(JSON.stringify(card), /You were added to the named members/);
  assert.equal(await admits(teams.slug, ADMIN, true), true);
  // Recovering from chat: the same window, opened again by the admin, widens the conversation.
  await (await teams.open()).apply("approved");
  assert.equal((await store.getChannelMeta(teams.slug)).access, "approved");
  // "Admins only" admits an admin by role: nothing is added to the list for them.
  const second = await teamsWindow("teams:19:r3admin2@thread.v2", ADMIN, { access: "approved", manageAccess: "admins", allowedUsers: [BOB] }, true);
  await (await second.open()).apply("admins");
  assert.deepEqual(await named(second.slug), [BOB]);
});

// ── The admin dashboard ─────────────────────────────────────────────────────────────────────────
test("the dashboard: a mode-only save keeps a chosen list, reports the count, and refuses a lock that would name nobody", async () => {
  const BOB = "29:r3-web-bob", GUEST = "29:r3-web-guest";
  await store.setUser(BOB, { approved: true });
  const id = "teams:19:r3web@thread.v2";
  const slug = await channel(id, { ...store.defaultChannelMeta({ channelId: id, name: "r3-web", platform: "msteams" }), access: "approved", allowedUsers: [BOB, GUEST] }, "msteams");
  const res = await put(`/channels/${encodeURIComponent(id)}/meta`, { access: "admins" });
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.deepEqual(await named(slug), [BOB]);
  assert.equal(body.namedMembers.evicted, 1);
  assert.match(body.namedMembers.note, /1 previously admitted member was removed from the named members/);
  // A save that moves nothing about access reports nothing.
  const same = await (await put(`/channels/${encodeURIComponent(id)}/meta`, { access: "admins" })).json() as any;
  assert.equal(same.namedMembers.evicted, 0);
  assert.equal(same.namedMembers.note, "");

  // Locking with nobody left to name: refused in words, nothing written. The dashboard is not a
  // chat user, so there is no acting person to keep.
  const lonely = "teams:19:r3lonely@thread.v2";
  const lonelySlug = await channel(lonely, { ...store.defaultChannelMeta({ channelId: lonely, name: "r3-lonely", platform: "msteams" }), access: "approved", allowedUsers: [GUEST] }, "msteams");
  const refused = await put(`/channels/${encodeURIComponent(lonely)}/meta`, { access: "none" });
  assert.equal(refused.status, 400);
  assert.match((await refused.json() as any).error, /would leave nobody named/);
  const untouched = await store.getChannelMeta(lonelySlug);
  assert.deepEqual([untouched.access, untouched.allowedUsers], ["approved", [GUEST]]);
  assert.equal(eventsFor("channel_meta_changed", lonely).length, 0);
  // Naming someone in the same save is the way through (the dashboard's own write, without the
  // live roster check a named list needs from a connected chat system).
  const ok = await changeChannelSettings({ channelId: lonely, slug: lonelySlug, actor: "admin UI", patch: { access: "none", allowedUsers: [GUEST, BOB] } });
  assert.deepEqual(ok?.allowedUsers, [BOB]);
});

// ── Slack: the seed is still only a seed, a chosen member is not ────────────────────────────────
test("Slack: seeded members leave on narrowing exactly as before; a member a manager ticked earlier stays; the admin who locks is named", async () => {
  assert.equal(platformSupports("slack", "namedMemberSeed"), true);
  assert.equal(platformSupports("msteams", "namedMemberSeed"), false);
  assert.equal(platformSupports("googlechat", "namedMemberSeed"), false);
  await store.setUser("UR3ADMIN", { approved: true, isAdmin: true });
  for (const id of ["UR3SEEDA", "UR3SEEDB", "UR3CHOSEN"]) await store.setUser(id, { approved: true });
  const client = { conversations: { members: async () => ({ members: ["UR3ADMIN", "UR3SEEDA", "UR3SEEDB", "UR3CHOSEN", "UBOT"] }) },
    users: { info: async ({ user }: { user: string }) => ({ user: { id: user, is_bot: user === "UBOT", name: user } }) } };
  const save = async (channelId: string, slug: string, field: string, action: Record<string, unknown>) => saveAccessSettings(client, { channelId, slug, ownerId: "UR3ADMIN" }, "UR3ADMIN",
    { ...accessSettingsSnapshot(await store.getChannelMeta(slug)), ...readAccessFieldValue(field, action) });

  // A list written before seeds were marked is the seed (nothing else can be told about it).
  const legacy = await channel("CR3LEGACY", { access: "approved", manageAccess: "admins", allowedUsers: ["UR3SEEDA", "UR3SEEDB"] });
  const first = await save("CR3LEGACY", legacy, "access", { selected_option: { value: "admins" } });
  assert.deepEqual(first.saved.allowedUsers, []);
  assert.equal(first.dropped, 2);
  assert.match(first.note, /Admins only: 2 previously admitted members were removed from the named members/);

  // The seed marks what it adds; a manager's own tick is not a seed.
  const slug = await channel("CR3CHOSEN", { access: "approved", manageAccess: "admins", allowedUsers: ["UR3SEEDA"] });
  const seeded = await namedMembers.seedNamedMembers(slug, ["UR3SEEDB"]);
  assert.deepEqual(seeded.added, ["UR3SEEDB"]);
  assert.deepEqual((await store.getChannelMeta(slug)).seededUsers, ["UR3SEEDA", "UR3SEEDB"]);
  await save("CR3CHOSEN", slug, "allowedUsers", { selected_users: ["UR3SEEDA", "UR3SEEDB", "UR3CHOSEN"] });
  assert.deepEqual((await store.getChannelMeta(slug)).seededUsers, ["UR3SEEDA", "UR3SEEDB"], "ticking a person does not turn them into a seed");
  const locked = await save("CR3CHOSEN", slug, "access", { selected_option: { value: "none" } });
  assert.deepEqual(locked.saved.allowedUsers, ["UR3CHOSEN", "UR3ADMIN"]);
  assert.equal(locked.dropped, 2);
  assert.match(locked.note, /Locked: 2 previously admitted members were removed from the named members\. You were added to the named members/);
  assert.deepEqual(locked.saved.seededUsers, [], "what a narrowing kept was chosen");
  assert.equal(eventsFor("channel_meta_changed", "CR3CHOSEN").some((row) => (row.keys || []).includes("seededUsers")), false, "the marker is bookkeeping, not policy");
  // Widened and seeded again, then narrowed again: only the new seed leaves.
  await save("CR3CHOSEN", slug, "access", { selected_option: { value: "approved" } });
  await namedMembers.seedNamedMembers(slug, ["UR3SEEDA"]);
  const again = await save("CR3CHOSEN", slug, "access", { selected_option: { value: "admins" } });
  assert.deepEqual(again.saved.allowedUsers, ["UR3CHOSEN", "UR3ADMIN"]);
  assert.equal(again.dropped, 1);
});

// A dashboard save sends the whole record back, the list included. One that changes nothing about
// access (retired or unknown keys only) leaves the stored record exactly as it was: no `seededUsers`
// marker is written where the list did not move.
test("Slack: a dashboard save that moves nothing about access writes no seededUsers marker", async () => {
  const fresh = "CR3NOOP";
  const freshSlug = await channel(fresh, store.defaultChannelMeta({ channelId: fresh, name: "r3-noop", type: "channel", isDM: false }));
  const before = await store.getChannelMeta(freshSlug);
  assert.equal(Object.hasOwn(before, "seededUsers"), false);
  for (const body of [{ runtime: "host" }, { networkDomains: ["example.com"] }]) {
    const res = await put(`/channels/${fresh}/meta`, body);
    assert.equal(res.status, 200);
    const after = await store.getChannelMeta(freshSlug);
    assert.deepEqual(after, before, `${Object.keys(body)[0]}: the stored record is unchanged`);
  }
  // A list stored before the marker existed (read as the seed on Slack) stays unmarked, and its
  // seed still leaves on a later narrowing exactly as before.
  await store.setUser("UR3NOOPA", { approved: true });
  const legacy = await channel("CR3NOOPLEGACY", { ...store.defaultChannelMeta({ channelId: "CR3NOOPLEGACY", name: "r3-noop-legacy", type: "channel", isDM: false }), access: "approved", allowedUsers: ["UR3NOOPA"] });
  const legacyBefore = await store.getChannelMeta(legacy);
  assert.equal((await put("/channels/CR3NOOPLEGACY/meta", { runtime: "host" })).status, 200);
  assert.deepEqual(await store.getChannelMeta(legacy), legacyBefore);
  assert.equal((await put("/channels/CR3NOOPLEGACY/meta", { access: "admins" })).status, 200);
  assert.deepEqual(await named(legacy), [], "the unmarked seed left on narrowing");
  // The rule itself: an unchanged list is no move; a changed one still records the marker.
  assert.equal(namedMembers.seededUsersAfter({ platform: "slack", access: "approved", allowedUsers: ["A"] }, { allowedUsers: ["A"] }), null);
  assert.deepEqual(namedMembers.seededUsersAfter({ platform: "slack", access: "approved", allowedUsers: ["A"] }, { allowedUsers: ["A", "B"] }), ["A"]);
});

// ── The rule itself ─────────────────────────────────────────────────────────────────────────────
test("the rule: who stays named when access is tightened", () => {
  const admins = new Set(["ADMIN"]), users = new Set(["ADMIN", "MGR", "BOB"]);
  const facts = (more: Record<string, unknown> = {}) => ({ isAdminId: (id: string) => admins.has(id), isUserId: (id: string) => users.has(id), ...more });
  const rule = namedMembers.narrowedNamedMembers;
  const chosen = { platform: "msteams", access: "approved", allowedUsers: ["MGR", "BOB", "GUEST"] };
  // The reviewer's case: a chosen list and a mode-only save.
  assert.deepEqual(rule(chosen, { access: "none" }, facts({ actor: "MGR" })), { allowedUsers: ["MGR", "BOB"], dropped: 1, actorNamed: false });
  assert.deepEqual(rule({ ...chosen, allowedUsers: ["MGR", "BOB"] }, { access: "none" }, facts({ actor: "MGR" })), null, "nothing leaves, nothing to add");
  // Where a seed exists, a list with no marker is the seed; the actor is kept all the same.
  const legacy = { platform: "slack", access: "approved", allowedUsers: ["MGR", "BOB", "ADMIN"] };
  assert.deepEqual(rule(legacy, { access: "admins" }, facts({ actor: "MGR" })), { allowedUsers: ["MGR", "ADMIN"], dropped: 1, actorNamed: false });
  assert.deepEqual(rule({ ...legacy, seededUsers: ["MGR"] }, { access: "admins" }, facts()), { allowedUsers: ["BOB", "ADMIN"], dropped: 1, actorNamed: false });
  // A person ticked in the same save stays, as before.
  assert.deepEqual(rule(legacy, { access: "admins", allowedUsers: [...legacy.allowedUsers, "NEW"] }, facts()), { allowedUsers: ["ADMIN", "NEW"], dropped: 2, actorNamed: false });
  // The actor is added only when the new policy would not admit them, and only when they are a user.
  assert.deepEqual(rule({ ...chosen, allowedUsers: ["BOB"] }, { access: "admins" }, facts({ actor: "ADMIN" })), null, "an admin is admitted by role");
  assert.deepEqual(rule({ ...chosen, allowedUsers: ["BOB"] }, { access: "none" }, facts({ actor: "ADMIN" })), { allowedUsers: ["BOB", "ADMIN"], dropped: 0, actorNamed: true });
  assert.deepEqual(rule({ ...chosen, allowedUsers: ["BOB"] }, { access: "none" }, facts({ actor: "STRANGER" })), null);
  assert.deepEqual(rule({ ...chosen, allowedUsers: ["BOB"] }, { access: "none" }, facts({ actor: "admin UI" })), null);
  // Admins only → Locked tightens too: nobody is evicted (everyone there was chosen), the actor
  // is named, and an empty list is refused.
  assert.deepEqual(rule({ platform: "slack", access: "admins", allowedUsers: ["GUEST", "BOB"] }, { access: "none" }, facts({ actor: "ADMIN" })), { allowedUsers: ["GUEST", "BOB", "ADMIN"], dropped: 0, actorNamed: true });
  assert.throws(() => rule({ access: "admins", allowedUsers: [] }, { access: "none" }, facts()), /would leave nobody named/);
  assert.throws(() => rule({ platform: "msteams", access: "approved", allowedUsers: ["GUEST"] }, { access: "none" }, facts({ actor: "admin UI" })), /would leave nobody named/);
  // A direct message's record has no list to be let in by: nobody is added, nothing is refused.
  assert.equal(rule({ isDM: true, access: "approved", allowedUsers: [] }, { access: "none" }, facts({ actor: "MGR" })), null);
  // Not a tightening: nothing is touched.
  assert.equal(rule(chosen, { access: "approved" }, facts({ actor: "MGR" })), null);
  assert.equal(rule(chosen, { allowNetwork: true }, facts({ actor: "MGR" })), null);
  assert.equal(rule({ access: "none", allowedUsers: [] }, { access: "admins" }, facts()), null);
});

test("the audited write names the actor, refuses an empty lock for anybody who is no user, and returns one result every door reads", async () => {
  await store.setUser("U_R3_MGR", { approved: true });
  await store.setUser("U_R3_BOB", { approved: true });
  const id = "teams:19:r3service@thread.v2";
  const slug = await channel(id, { access: "approved", allowedUsers: ["U_R3_BOB", "U_R3_GUEST"] }, "msteams");
  // The run API's principal, an agent and the dashboard are nobody to keep.
  for (const actor of ["api", "agent:other", "admin UI"]) {
    const lonely = await channel(`teams:19:r3service-${actor.replace(/\W/g, "")}@thread.v2`, { access: "approved", allowedUsers: ["U_R3_GUEST"] }, "msteams");
    await assert.rejects(changeChannelSettings({ channelId: "x", slug: lonely, actor, patch: { access: "none" } }), (error: any) => error.code === "locked_without_members" && error.statusCode === 400);
    assert.equal((await store.getChannelMeta(lonely)).access, "approved");
  }
  const committed = await commitChannelSettingsChange({ channelId: id, slug, actor: "U_R3_MGR", source: "test-door", patch: { access: "none" } });
  assert.deepEqual(committed?.settings.allowedUsers, ["U_R3_BOB", "U_R3_MGR"]);
  assert.deepEqual([committed?.evicted, committed?.actorNamed], [1, true]);
  assert.equal(namedMembers.namedMembersNote(committed), " Locked: 1 previously admitted member was removed from the named members. You were added to the named members, so you keep access.");
  assert.equal(namedMembers.namedMembersNote(null), "");
  await committed?.audit();
  assert.deepEqual(eventsFor("channel_access_members_evicted", id).map((row) => [row.count, row.access, row.source]), [[1, "none", "test-door"]]);
  // A later approval does not let the evicted id in.
  await store.setUser("U_R3_GUEST", { approved: true });
  assert.equal(await admits(slug, "U_R3_GUEST"), false);
});
