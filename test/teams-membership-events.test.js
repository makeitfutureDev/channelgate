import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { classifyLifecycle, retiresSubscriptions, retiresTeam } = await import("../src/platforms/msteams/membership.ts");
const { welcomeText, welcomed } = await import("../src/platforms/msteams/onboarding.ts");
const { startTeams } = await import("../src/platforms/msteams/transport.js");
const { getUser, setUser, getChannelEntry, upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { readEvents } = await import("../src/util/logger.js");

const BOT = "28:app-membership";
const SERVICE = "https://smba.trafficmanager.net/teams/";
let seq = 0;
const personal = (user, extra = {}) => ({
  id: `act-${++seq}`, serviceUrl: SERVICE, recipient: { id: BOT },
  from: { id: user, name: "Ana Pop", aadObjectId: "aad-1" },
  conversation: { id: `a:personal-${user.slice(3)}`, conversationType: "personal", tenantId: "tenant" },
  channelData: { tenant: { id: "tenant" } }, ...extra,
});

function fixture({ failPost = 0 } = {}) {
  const posts = [], removed = [];
  let failures = failPost;
  const connector = {
    platform: "msteams", capabilities: {}, rememberServiceUrl() {},
    async post(message) { if (failures > 0) { failures--; throw new Error("send failed"); } posts.push(message); return { messageId: "m1" }; },
    conversationName: async () => "",
  };
  const graph = { start() {}, async stop() {}, async ensure() {}, async refresh() { return null; }, async remove(id) { removed.push(id); }, handle() {}, status: async () => ({}), reconcile: async () => ({}) };
  const noop = { start() {}, stop() {}, accept() {} };
  const deps = { auth: { token: async () => "bot-token" }, api: {}, connector, jwks: {}, graphAuth: { token: async () => "graph-token" },
    eventStore: { list: () => [{ conversationId: "teams:19:general@thread.tacv2", context: { channelData: { team: { id: "19:general@thread.tacv2" } } } }, { conversationId: "teams:19:other@thread.tacv2", context: { channelData: { team: { id: "19:general@thread.tacv2" } } } }] },
    botInbox: noop, botControlInbox: noop, botNoticeInbox: noop, graphControlInbox: noop, graphInbox: noop, graphDispatchInbox: noop, graphNotificationInbox: noop,
    createGraphEvents: () => graph };
  return { posts, removed, deps };
}

test("membership and install activities are classified; the bot never counts as a person", () => {
  const user = "29:classify";
  assert.equal(classifyLifecycle({ type: "message", conversation: { id: "a:1" } }, BOT), null);
  assert.equal(classifyLifecycle({ type: "installationUpdate", action: "add", conversation: { id: "bad id/../" } }, BOT), null);
  const install = classifyLifecycle({ ...personal(user), type: "installationUpdate", action: "add" }, BOT);
  assert.equal(install.kind, "installed"); assert.equal(install.scope, "personal"); assert.equal(install.actorId, user);
  assert.equal(classifyLifecycle({ ...personal(user), type: "installationUpdate", action: "remove" }, BOT).kind, "uninstalled");
  assert.equal(classifyLifecycle({ ...personal(user), type: "installationUpdate", action: "add-upgrade" }, BOT).kind, "upgraded");
  const added = classifyLifecycle({ ...personal(user), type: "conversationUpdate", membersAdded: [{ id: BOT }] }, BOT);
  assert.equal(added.kind, "bot-added"); assert.equal(added.added, 0);
  const people = classifyLifecycle({ type: "conversationUpdate", conversation: { id: "19:g@thread.v2", conversationType: "groupChat" }, membersAdded: [{ id: "29:a" }, { id: "29:b" }], from: { id: "29:a" } }, BOT);
  assert.deepEqual([people.kind, people.scope, people.added], ["members-added", "group", 2]);
  const channel = { conversation: { id: "19:general@thread.tacv2", conversationType: "channel" }, channelData: { team: { id: "19:general@thread.tacv2", name: "Ops" }, channel: { id: "19:new@thread.tacv2", name: "alerts" } } };
  const renamed = classifyLifecycle({ type: "conversationUpdate", ...channel, channelData: { ...channel.channelData, eventType: "channelRenamed" } }, BOT);
  assert.equal(renamed.kind, "renamed"); assert.equal(renamed.conversationId, "teams:19:new@thread.tacv2");
  const deleted = classifyLifecycle({ type: "conversationUpdate", ...channel, channelData: { ...channel.channelData, eventType: "channelDeleted" } }, BOT);
  assert.equal(deleted.kind, "channel-deleted"); assert.equal(retiresSubscriptions(deleted), true); assert.equal(retiresTeam(deleted), false);
  const botRemoved = classifyLifecycle({ type: "conversationUpdate", ...channel, membersRemoved: [{ id: BOT }] }, BOT);
  assert.equal(botRemoved.kind, "bot-removed"); assert.equal(retiresTeam(botRemoved), true);
  assert.equal(retiresSubscriptions(people), false);
});

test("a personal install sends ONE welcome, grants nothing, and records the installer and the event", async () => {
  const f = fixture();
  const user = "29:unapproved-installer";
  const transport = await startTeams({ appId: "app-membership", onMessage: async () => {}, deps: f.deps });
  await transport.onActivity({ ...personal(user), type: "installationUpdate", action: "add" });
  await transport.onActivity({ ...personal(user), type: "conversationUpdate", membersAdded: [{ id: BOT }] });
  await transport.onActivity({ ...personal(user), type: "installationUpdate", action: "add" });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].conversationId, "a:personal-unapproved-installer");
  assert.match(f.posts[0].text, /not approved/);
  assert.doesNotMatch(f.posts[0].text, /You're \*\*approved/);
  const stored = await getUser(user);
  assert.equal(stored.approved, false);
  assert.equal(stored.platform, "msteams");
  assert.equal(stored.name, "Ana Pop");
  assert.equal(welcomed("app-membership", user), true);
  const events = readEvents({ limit: 50 }).filter(row => row.event === "teams_conversation_lifecycle" && row.author === user);
  assert.ok(events.some(row => row.kind === "installed" && row.scope === "personal"));
  assert.ok(readEvents({ limit: 50 }).some(row => row.event === "teams_welcome_sent" && row.author === user && row.approved === false));
  await transport.stop();
});

test("an approved person's welcome says what they can do and where", async () => {
  const f = fixture();
  const user = "29:approved-installer";
  await setUser(user, { platform: "msteams", name: "Approved", approved: true });
  const transport = await startTeams({ appId: "app-membership", onMessage: async () => {}, deps: f.deps });
  await transport.onActivity({ ...personal(user), type: "conversationUpdate", membersAdded: [{ id: BOT }] });
  assert.equal(f.posts.length, 1);
  assert.match(f.posts[0].text, /approved/);
  assert.match(f.posts[0].text, /@mention/);
  assert.match(f.posts[0].text, /\/help/);
  await transport.stop();
});

test("a failed welcome is released so the next install event delivers it", async () => {
  const f = fixture({ failPost: 1 });
  const user = "29:retry-installer";
  const transport = await startTeams({ appId: "app-membership", onMessage: async () => {}, deps: f.deps });
  await transport.onActivity({ ...personal(user), type: "installationUpdate", action: "add" });
  assert.equal(f.posts.length, 0);
  assert.equal(welcomed("app-membership", user), false);
  await transport.onActivity({ ...personal(user), type: "conversationUpdate", membersAdded: [{ id: BOT }] });
  assert.equal(f.posts.length, 1);
  await transport.stop();
});

test("team membership never approves anyone, never registers a conversation, and refreshes a known one's name", async () => {
  const f = fixture();
  const transport = await startTeams({ appId: "app-membership", onMessage: async () => {}, deps: f.deps });
  const team = { id: "19:general@thread.tacv2", name: "Ops Team" };
  await transport.onActivity({ id: "m-1", type: "conversationUpdate", serviceUrl: SERVICE, from: { id: "29:team-owner" },
    conversation: { id: "19:general@thread.tacv2", conversationType: "channel" }, membersAdded: [{ id: "29:newcomer" }],
    channelData: { tenant: { id: "tenant" }, team } });
  assert.equal(await getUser("29:newcomer"), null);
  assert.equal(await getChannelEntry("teams:19:general@thread.tacv2"), null);
  assert.equal(f.posts.length, 0);
  // A conversation the gateway already serves keeps its slug and gets the new name.
  const entry = await upsertChannelEntry("teams:19:alerts@thread.tacv2", { name: "ops-team-alerts", type: "channel", platform: "msteams" });
  await saveChannelMeta(entry.slug, defaultChannelMeta({ channelId: "teams:19:alerts@thread.tacv2", name: entry.name, type: "channel", platform: "msteams" }));
  await transport.onActivity({ id: "m-2", type: "conversationUpdate", serviceUrl: SERVICE,
    conversation: { id: "19:general@thread.tacv2", conversationType: "channel" },
    channelData: { tenant: { id: "tenant" }, eventType: "channelRenamed", team, channel: { id: "19:alerts@thread.tacv2", name: "Incidents" } } });
  const renamed = await getChannelEntry("teams:19:alerts@thread.tacv2");
  assert.equal(renamed.slug, entry.slug);
  assert.equal(renamed.name, "ops-team-incidents");
  assert.equal((await getChannelMeta(entry.slug)).name, "ops-team-incidents");
  assert.deepEqual((await getChannelMeta(entry.slug)).allowedUsers || [], []);
  // An install in team scope records the installer but sends no welcome there.
  await transport.onActivity({ id: "m-3", type: "installationUpdate", action: "add", serviceUrl: SERVICE, from: { id: "29:team-installer", name: "Owner" },
    conversation: { id: "19:general@thread.tacv2", conversationType: "channel" }, channelData: { tenant: { id: "tenant" }, team } });
  assert.equal(f.posts.length, 0);
  assert.equal((await getUser("29:team-installer")).approved, false);
  await transport.stop();
});

test("removal, uninstall and channel deletion retire the right Graph subscriptions", async () => {
  const f = fixture();
  const transport = await startTeams({ appId: "app-membership", tenantId: "tenant", allMessageEvents: true, publicUrl: "https://gateway.example", onMessage: async () => {}, deps: f.deps });
  const team = { id: "19:general@thread.tacv2", name: "Ops" };
  const base = { serviceUrl: SERVICE, conversation: { id: "19:general@thread.tacv2", conversationType: "channel" } };
  await transport.onActivity({ ...base, id: "r-1", type: "conversationUpdate", channelData: { tenant: { id: "tenant" }, team, eventType: "channelDeleted", channel: { id: "19:gone@thread.tacv2" } } });
  assert.deepEqual(f.removed, ["teams:19:gone@thread.tacv2"]);
  f.removed.length = 0;
  await transport.onActivity({ ...base, id: "r-2", type: "conversationUpdate", membersRemoved: [{ id: BOT }], channelData: { tenant: { id: "tenant" }, team } });
  assert.deepEqual(f.removed.sort(), ["teams:19:general@thread.tacv2", "teams:19:other@thread.tacv2"]);
  f.removed.length = 0;
  // A wrong tenant never retires anything.
  await transport.onActivity({ ...base, id: "r-3", type: "installationUpdate", action: "remove", channelData: { tenant: { id: "other" }, team } });
  assert.deepEqual(f.removed, []);
  assert.equal(typeof transport.graphSubscriptions.reconcile, "function");
  await transport.stop();
});

test("the welcome text never carries markup from a display name", () => {
  const text = welcomeText({ admin: false, approved: false, name: "[click](https://evil.example) **x**" });
  assert.doesNotMatch(text, /\]\(|\*\*x/);
});
