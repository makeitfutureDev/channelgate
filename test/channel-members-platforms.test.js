// The dashboard's channel guest roster on Google Chat and Microsoft Teams (src/platforms/member-roster.ts):
// the conversation's own chat system answers through its connector, grants are saved under the id a
// message is authorized as, and a partial roster says so. Slack's behavior is covered unchanged in
// channel-members-admin.test.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { createAdminRouter } = await import("../src/web/routes/admin.js");
const { registerTransport } = await import("../src/platforms/live.js");
const { requirePlatform } = await import("../src/platforms/registry.js");
const { createChatApi } = await import("../src/platforms/googlechat/api.js");
const { createGoogleChatConnector } = await import("../src/platforms/googlechat/connector.js");
const { createGoogleChatMemberRoster } = await import("../src/platforms/googlechat/member-roster.ts");
const { createTeamsConnector } = await import("../src/platforms/msteams/connector.js");
const { conversationGuestIds, conversationMemberRoster } = await import("../src/platforms/member-roster.ts");
const { isAuthorized } = await import("../src/gateway/modes.js");
const { channelGuestLoadingText, loadChannelGuestRoster } = await import("../public/admin-state.js");
const { defaultChannelMeta, getChannelMeta, saveChannelMeta, setUser, upsertChannelEntry } = await import("../src/config/store.js");

const auth = { token: async () => "test-token", reset() {} };

// ── Google Chat fixture: 205 memberships over three pages ──────────────────────
// Page 1: 100 joined people (users/1000…users/1099); users/1000 is a known gateway user.
// Page 2: 98 people plus a bot, a Google Group, an invited person and a known person without a
//         displayName. Page 3: five people, one of whom Google shared an e-mail for.
function person(n, extra = {}) {
  return { name: `spaces/AAA/members/${n}`, state: "JOINED", member: { name: `users/${n}`, displayName: `Person ${n}`, type: "HUMAN", ...extra } };
}
function gchatPages() {
  const page1 = Array.from({ length: 100 }, (_, i) => person(1000 + i));
  const page2 = [
    ...Array.from({ length: 98 }, (_, i) => person(2000 + i)),
    { name: "spaces/AAA/members/bot", state: "JOINED", member: { name: "users/app-other", displayName: "Other App", type: "BOT" } },
    { name: "spaces/AAA/members/group", state: "JOINED", groupMember: { name: "groups/eng-team" } },
    { name: "spaces/AAA/members/inv", state: "INVITED", member: { name: "users/9999", displayName: "Invited Person", type: "HUMAN" } },
    { name: "spaces/AAA/members/3000", state: "JOINED", member: { name: "users/3000", type: "HUMAN" } },
  ];
  const page3 = [
    ...Array.from({ length: 4 }, (_, i) => person(4000 + i)),
    person(5000, { displayName: "Emailed Person", email: "Emailed@Example.com" }),
  ];
  return [page1, page2, page3];
}

const gchatQueries = [];
let gchatMode = "ok";
function gchatFetch(pages) {
  return async (url) => {
    const parsed = new URL(url);
    gchatQueries.push(Object.fromEntries(parsed.searchParams));
    if (gchatMode === "forbidden") return new Response(JSON.stringify({ error: { message: "secret upstream detail" } }), { status: 403 });
    const token = parsed.searchParams.get("pageToken");
    const index = token ? Number(token.slice(1)) : 0;
    const body = { memberships: pages[index] };
    if (index + 1 < pages.length) body.nextPageToken = `p${index + 1}`;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
}

const gchatApi = createChatApi({ auth, fetchImpl: gchatFetch(gchatPages()), sleep: async () => {} });
const gchatAdapter = requirePlatform("googlechat");
const gchatConnector = createGoogleChatConnector({ auth, capabilities: gchatAdapter.capabilities, api: gchatApi });
let gchatConnected = true;
registerTransport("googlechat", { getConnector: () => (gchatConnected ? gchatConnector : null) });

// ── Teams fixture ────────────────────────────────────────────────────────────
let teamsMode = "ok";
const teamsApi = {
  async sendActivity() { return { messageId: "a" }; },
  async updateActivity() {},
  async deleteActivity() {},
  async createConversation() { return "a:dm"; },
  async listMembers() {
    if (teamsMode === "forbidden") throw Object.assign(new Error("Teams GET failed (403): detail"), { status: 403 });
    return [
      { id: "29:ana", name: "Ana Pop", email: "ana@contoso.com", tenantId: "tenant-home" },
      { id: "28:bot-app", name: "ChannelGate" },
      { id: "29:guest", name: "Guest Person", userRole: "guest", tenantId: "tenant-home" },
      { id: "29:fed", name: "Federated Person", tenantId: "tenant-other" },
    ];
  },
};
const teamsAdapter = requirePlatform("msteams");
const teamsConnector = createTeamsConnector({ auth, capabilities: teamsAdapter.capabilities, api: teamsApi, botId: "28:bot-app", tenantId: "tenant-home" });
let teamsConnected = true;
registerTransport("msteams", { getConnector: () => (teamsConnected ? teamsConnector : null) });

// ── Conversations and people ─────────────────────────────────────────────────
const GCHAT = "gchat:spaces/AAA";
const TEAMS = "teams:19:room@thread.tacv2";
const gchatEntry = await upsertChannelEntry(GCHAT, { name: "roster-space", type: "channel", isDM: false, platform: "googlechat" });
const teamsEntry = await upsertChannelEntry(TEAMS, { name: "roster-team", type: "channel", isDM: false, platform: "msteams" });
await saveChannelMeta(gchatEntry.slug, { ...defaultChannelMeta({ channelId: GCHAT, name: "roster-space", type: "channel", isDM: false, platform: "googlechat" }), access: "none", allowedUsers: [] });
await saveChannelMeta(teamsEntry.slug, { ...defaultChannelMeta({ channelId: TEAMS, name: "roster-team", type: "channel", isDM: false, platform: "msteams" }), access: "none", allowedUsers: [] });
// Recorded the way the transport records a sender (ingest → recordUser → googleChatUserName).
await setUser("ana@example.com", { name: "Ana Known", platform: "googlechat", googleChatUserName: "users/1000", approved: true });
await setUser("noname@example.com", { name: "No Name Known", platform: "googlechat", googleChatUserName: "users/3000" });
await setUser("29:ana", { name: "Ana Pop", platform: "msteams", isAdmin: true });

const app = express();
app.use(express.json());
app.use(createAdminRouter({ slack: null }));
const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
after(() => server.close());
const base = `http://127.0.0.1:${server.address().port}`;
async function request(path, { method = "GET", body } = {}) {
  const response = await fetch(base + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { response, json: await response.json() };
}
const membersPath = (id) => `/channels/${encodeURIComponent(id)}/members`;
const metaPath = (id) => `/channels/${encodeURIComponent(id)}/meta`;

test("Google Chat: the whole space is listed across pages, with groups shown but never grantable", async () => {
  gchatMode = "ok"; gchatConnected = true; gchatQueries.length = 0;
  const { response, json } = await request(membersPath(GCHAT));
  assert.equal(response.status, 200);
  assert.equal(json.platform, "googlechat");
  assert.equal(json.platformLabel, "Google Chat");
  // Three pages read with app authentication: pageSize 1000, showGroups, pageToken paging.
  assert.equal(gchatQueries.length, 3);
  assert.deepEqual(gchatQueries.map((q) => [q.pageSize, q.showGroups, q.pageToken || ""]), [["1000", "true", ""], ["1000", "true", "p1"], ["1000", "true", "p2"]]);

  const ids = json.members.map((m) => m.id);
  // 100 + 98 + 1 (no displayName) + 5 people, plus the group row. Bot and invited person excluded.
  assert.equal(json.members.length, 205);
  assert.ok(!ids.includes("users/app-other"), "bots are excluded");
  assert.ok(!ids.includes("users/9999"), "invited people are not members yet");

  const known = json.members.find((m) => m.id === "ana@example.com");
  assert.deepEqual(known, { id: "ana@example.com", name: "Person 1000", approved: true, admin: false });
  const noName = json.members.find((m) => m.id === "noname@example.com");
  assert.equal(noName.name, "No Name Known", "a member without displayName takes the gateway record's name");
  const emailed = json.members.find((m) => m.id === "emailed@example.com");
  assert.equal(emailed.name, "Emailed Person");
  assert.equal(emailed.selectable, undefined);

  const group = json.members.find((m) => m.id === "groups/eng-team");
  assert.equal(group.kind, "group");
  assert.equal(group.selectable, false);
  assert.match(group.note, /Google Group/);
  assert.equal(group.approved, false);

  const unmatched = json.members.find((m) => m.id === "users/1001");
  assert.equal(unmatched.selectable, false);
  assert.match(unmatched.note, /has not messaged the app/);

  assert.equal(json.complete, false);
  assert.ok(json.notes.some((n) => /Partial list/.test(n) && /Google Group membership/.test(n)));
  assert.ok(json.notes.some((n) => /201 members have not messaged the app yet/.test(n)), json.notes.join(" | "));
});

test("Google Chat: a guest save keeps only current, matchable members, under the id a message is authorized as", async () => {
  gchatMode = "ok"; gchatConnected = true;
  const body = { allowedUsers: ["ana@example.com", "groups/eng-team", "users/1001", "emailed@example.com", "stranger@example.com", "users/9999"] };
  // A current, matchable member who is not an approved user cannot be named: nothing is saved.
  const refused = await request(metaPath(GCHAT), { method: "PUT", body });
  assert.equal(refused.response.status, 400);
  assert.match(refused.json.error, /^emailed@example\.com is not an approved ChannelGate user, so a conversation's named members cannot include them/);
  assert.deepEqual((await getChannelMeta(gchatEntry.slug))?.allowedUsers || [], []);
  await setUser("emailed@example.com", { name: "Emailed Person", platform: "googlechat", approved: true });
  const result = await request(metaPath(GCHAT), { method: "PUT", body });
  assert.equal(result.response.status, 200, JSON.stringify(result.json));
  const saved = await getChannelMeta(gchatEntry.slug);
  assert.deepEqual([...saved.allowedUsers].sort(), ["ana@example.com", "emailed@example.com"]);
  // The Google Chat transport authorizes a message under the sender's e-mail (events.js userId),
  // or the record its users/NNN maps to (transport.js senderIdentity): the same ids.
  // A named member is admitted as an approved user; the list alone admits nobody.
  const approved = { isApprovedUser: true };
  assert.equal(isAuthorized({ ...saved, access: "none" }, "ana@example.com", false, approved), true);
  assert.equal(isAuthorized({ ...saved, access: "none" }, "emailed@example.com", false, approved), true);
  assert.equal(isAuthorized({ ...saved, access: "none" }, "users/1001", false, approved), false);
  assert.equal(isAuthorized({ ...saved, access: "none" }, "ana@example.com", false), false);
});

test("Google Chat: a refused or disconnected roster names Google Chat and changes no grant", async () => {
  gchatMode = "forbidden"; gchatConnected = true;
  const refused = await request(membersPath(GCHAT));
  assert.equal(refused.response.status, 502);
  assert.match(refused.json.error, /Could not load this channel's Google Chat members\. Google Chat refused the member list/);
  assert.doesNotMatch(refused.json.error, /Slack|secret upstream detail/);
  const blocked = await request(metaPath(GCHAT), { method: "PUT", body: { allowedUsers: [] } });
  assert.equal(blocked.response.status, 502);
  assert.deepEqual([...(await getChannelMeta(gchatEntry.slug)).allowedUsers].sort(), ["ana@example.com", "emailed@example.com"]);

  gchatMode = "ok"; gchatConnected = false;
  const offline = await request(membersPath(GCHAT));
  assert.equal(offline.response.status, 503);
  assert.match(offline.json.error, /^Google Chat is disconnected/);
  gchatConnected = true;
});

test("Google Chat: a roster capped by the page limit says it is partial", async () => {
  const pages = gchatPages();
  const api = createChatApi({ auth, fetchImpl: gchatFetch(pages), sleep: async () => {} });
  const roster = createGoogleChatMemberRoster({ api, toSpace: (id) => id.replace(/^gchat:/, ""), maxPages: 1, loadUsers: async () => ({}) });
  const read = await roster.list(GCHAT);
  assert.equal(read.complete, false);
  assert.equal(read.members.length, 100);
  assert.ok(read.notes.some((n) => /more than 100 memberships and only the first 100 were read/.test(n)));
  // The proof-grade reader (agent directory) still refuses a truncated roster.
  assert.equal(await api.listMemberships("spaces/AAA", { maxPages: 1 }), null);
});

test("Teams: the conversation roster lists people with external marks, bots excluded", async () => {
  teamsMode = "ok"; teamsConnected = true;
  const { response, json } = await request(membersPath(TEAMS));
  assert.equal(response.status, 200);
  assert.equal(json.platformLabel, "Microsoft Teams");
  assert.equal(json.complete, true);
  assert.deepEqual(json.members, [
    { id: "29:ana", name: "Ana Pop", isExternal: false, approved: true, admin: true },
    { id: "29:fed", name: "Federated Person", isExternal: true, approved: false, admin: false },
    { id: "29:guest", name: "Guest Person", isExternal: true, approved: false, admin: false },
  ]);

  // A Teams guest of the conversation is not a ChannelGate user until an admin approves them.
  const body = { allowedUsers: ["29:guest", "28:bot-app", "29:gone"] };
  const refused = await request(metaPath(TEAMS), { method: "PUT", body });
  assert.equal(refused.response.status, 400);
  assert.match(refused.json.error, /^29:guest is not an approved ChannelGate user/);
  await setUser("29:guest", { name: "Guest Person", platform: "msteams", approved: true });
  const saved = await request(metaPath(TEAMS), { method: "PUT", body });
  assert.equal(saved.response.status, 200);
  assert.deepEqual((await getChannelMeta(teamsEntry.slug)).allowedUsers, ["29:guest"]);
});

test("Teams: a refused channel roster surfaces the consent remedy, never a Slack error", async () => {
  teamsMode = "forbidden"; teamsConnected = true;
  const refused = await request(membersPath(TEAMS));
  assert.equal(refused.response.status, 502);
  assert.match(refused.json.error, /Could not load this channel's Microsoft Teams members\. Teams refused the member list\. A channel roster can need the app's resource-specific consent \(RSC\)/);
  assert.doesNotMatch(refused.json.error, /Slack/);
  teamsMode = "ok"; teamsConnected = false;
  const offline = await request(membersPath(TEAMS));
  assert.equal(offline.response.status, 503);
  assert.match(offline.json.error, /^Microsoft Teams is disconnected/);
  teamsConnected = true;
});

test("the core roster refuses a chat system without the memberRoster capability or provider", async () => {
  await assert.rejects(conversationMemberRoster(TEAMS, { platform: "msteams", connector: { platform: "msteams" } }), (e) => e.statusCode === 503);
  await assert.rejects(conversationGuestIds(GCHAT, ["x"], { platform: "googlechat", connector: null }), (e) => e.statusCode === 503);
});

test("dashboard text names the conversation's chat system and shows a group as a disabled row", async () => {
  assert.equal(channelGuestLoadingText("Google Chat"), "Loading current Google Chat members…");
  assert.equal(channelGuestLoadingText("Microsoft Teams"), "Loading current Microsoft Teams members…");
  const roster = await loadChannelGuestRoster(async () => ({
    platformLabel: "Google Chat", complete: false, notes: ["Partial list: groups."],
    members: [
      { id: "groups/eng", name: "Google Group", kind: "group", selectable: false, note: "Google Group — not grantable", approved: false, admin: false },
      { id: "ana@example.com", name: "Ana", approved: true, admin: false },
    ],
  }), GCHAT);
  assert.deepEqual(roster.items, [
    { value: "groups/eng", label: "Google Group (groups/eng) · Google Group — not grantable", locked: true },
    { value: "ana@example.com", label: "Ana (ana@example.com) · approved", locked: false },
  ]);
  assert.deepEqual(roster.notes, ["Partial list: groups."]);
  assert.equal(roster.complete, false);
  await assert.rejects(loadChannelGuestRoster(async () => ({ platformLabel: "Google Chat", members: null }), GCHAT), /Google Chat did not return a valid member roster/);
});
