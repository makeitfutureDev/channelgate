// API v2 of the Activity dashboard: every feed row and pinned conversation says what its chat
// system offers, as that system's adapter declares it (src/platforms/contract.js), and a
// conversation opens through the server's /open-channel redirect, built by the chat system's own
// conversation surface. Proven for Slack, Microsoft Teams and Google Chat with the shared harness's
// three signed-in owners (test/ui-browser-fixture.ts).
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string): Promise<Record<string, any>> => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { recordPlatformThreadMessage, recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { capabilitiesFor } = await load("../src/platforms/registry.js");
const { registerTransport } = await load("../src/platforms/live.js");
const { conversationSurface } = await import("../src/platforms/conversation-surface.ts");
const { activityPlatforms, feedPlatformFacts } = await import("../src/web/activity-boot.ts");
const { UI_API_VERSION } = await import("../src/web/ui-contract.ts");
const { activityApp, OWNERS } = await import("./ui-browser-fixture.ts");

const SLACK_CHANNEL = "CROWS1";
const TEAMS_RAW = "19:rows@thread.tacv2", TEAMS_CHANNEL = `teams:${TEAMS_RAW}`;
const SPACE = "gchat:spaces/ROWS", SPACE_THREAD = "spaces/ROWS/threads/T1";
const TENANT = "tenant-1", GROUP = "8f3c2a1e-4b5d-4c6e-9f70-1a2b3c4d5e6f";

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
});

// One Slack, one Teams and one Google Chat conversation, each with a thread of the right owner.
// The Teams thread was opened by the gateway (its link names neither team nor tenant) unless
// `inbound`, when a person's own message carried both.
async function conversations({ inbound = true } = {}) {
  await upsertChannelEntry(SLACK_CHANNEL, { name: "rows", type: "channel" });
  await upsertChannelEntry(TEAMS_CHANNEL, { name: "Finance desk", type: "channel" });
  await upsertChannelEntry(SPACE, { name: "launch", type: "channel" });
  for (const id of [SLACK_CHANNEL, TEAMS_CHANNEL, SPACE]) await saveChannelMeta((await getChannelEntry(id)).slug, { access: "approved" });
  const teams = await getChannelEntry(TEAMS_CHANNEL), space = await getChannelEntry(SPACE);
  for (const owner of [OWNERS.linked, OWNERS.teams]) {
    assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: teams.slug, threadKey: "1700000000000", messageId: "1700000000000", userId: owner, title: "Budget", opened: true, threaded: true }));
  }
  if (inbound) {
    assert.ok(recordPlatformThreadMessage({ slug: teams.slug, threadKey: "1700000000500", message: {
      platform: "msteams", conversationId: TEAMS_CHANNEL, rawConversationId: TEAMS_RAW, userId: OWNERS.teams, messageId: "1700000000500",
      threadKey: "1700000000500", kind: "channel", trigger: "message", text: "Forecast", raw: { tenantId: TENANT, teamId: GROUP, activity: { timestamp: new Date().toISOString() } } } }));
  }
  assert.ok(recordPlatformThreadRequest({ channelId: SPACE, slug: space.slug, threadKey: SPACE_THREAD, messageId: "spaces/ROWS/messages/M1", userId: OWNERS.gchat, title: "Launch plan", opened: true, threaded: true }));
}

const slackRows = async () => ({ rows: [{ channel_id: SLACK_CHANNEL, thread_ts: "100.000001", title: "Slack thread", channelName: "#rows", status: "idle", last_message_ms: 5, starter_id: OWNERS.slack }], total: 1 });
const threads = async (f: any, session: any) => {
  const response = await f.get(session, "/api/threads");
  assert.equal(response.status, 200);
  return { response, data: await response.json() as { rows: any[]; pinnedChannels: any[] } };
};
const href = (session: any, channelId: string) => `${session.url}/open-channel/${encodeURIComponent(channelId)}`;

test("the four dashboard facts are declared per chat system", () => {
  assert.deepEqual(["slack", "msteams", "googlechat"].map((id) => {
    const { conversationLinks, voiceClipAutoStart, nativePersonalSettings, completionMark } = capabilitiesFor(id);
    return [id, conversationLinks, voiceClipAutoStart, nativePersonalSettings, completionMark];
  }), [
    ["slack", "app-and-web", true, true, "reaction"],
    ["msteams", "web", true, false, "none"],
    ["googlechat", "web", true, false, "none"],
  ]);
});

test("rows carry their chat system's label, open link facts and a conversation link only where one exists", async (t) => {
  await conversations({ inbound: false });
  const f = await activityApp(t, { options: { snapshot: slackRows } });
  const slack = await f.signIn("slack");
  const { response, data } = await threads(f, slack);
  assert.equal(response.headers.get("x-cg-api"), String(UI_API_VERSION));
  assert.ok(UI_API_VERSION >= 2, "the row facts arrived with API v2");
  const byPlatform = Object.fromEntries(data.rows.map((row) => [row.platform, row]));
  assert.deepEqual(Object.keys(byPlatform).sort(), ["msteams", "slack"], "the Slack owner sees its own and its linked Teams account's threads");
  const facts = (row: any) => ({ platform: row.platform, platformLabel: row.platformLabel, openLabel: row.openLabel, openTitle: row.openTitle, canOpenInBrowser: row.canOpenInBrowser, channelHref: row.channelHref });
  assert.deepEqual(facts(byPlatform.slack), { platform: "slack", platformLabel: "Slack", openLabel: "Open in Slack",
    openTitle: "Open in Slack · Ctrl/⌘-click opens it in the browser", canOpenInBrowser: true, channelHref: href(slack, SLACK_CHANNEL) });
  // Only gateway-opened threads: Teams names no team, so no channel link can be derived yet.
  assert.deepEqual(facts(byPlatform.msteams), { platform: "msteams", platformLabel: "Microsoft Teams", openLabel: "Open in Microsoft Teams",
    openTitle: "Open in Microsoft Teams", canOpenInBrowser: false, channelHref: undefined });
  assert.equal(Object.hasOwn(byPlatform.msteams, "channelHref"), false);
  assert.match(byPlatform.msteams.channelName, / · Microsoft Teams$/, "the adapter's label names the chat system");

  const chat = await f.signIn("gchat");
  const [row] = (await threads(f, chat)).data.rows;
  assert.deepEqual(facts(row), { platform: "googlechat", platformLabel: "Google Chat", openLabel: "Open in Google Chat",
    openTitle: "Open in Google Chat", canOpenInBrowser: false, channelHref: href(chat, SPACE) });
  assert.match(row.channelName, / · Google Chat$/);
});

test("a Teams conversation gets its link once an indexed thread names its team and tenant", async (t) => {
  await conversations();
  const f = await activityApp(t);
  const teams = await f.signIn("teams");
  const rows = (await threads(f, teams)).data.rows;
  assert.ok(rows.length > 0);
  for (const row of rows) assert.equal(row.channelHref, href(teams, TEAMS_CHANNEL));
  const opened = await f.get(teams, `/open-channel/${encodeURIComponent(TEAMS_CHANNEL)}`);
  assert.equal(opened.status, 303);
  const target = new URL(opened.headers.get("location")!);
  assert.equal(target.origin + target.pathname, `https://teams.microsoft.com/l/channel/${encodeURIComponent(TEAMS_RAW)}/${encodeURIComponent("Finance desk")}`);
  assert.equal(target.searchParams.get("groupId"), GROUP);
  assert.equal(target.searchParams.get("tenantId"), TENANT);
  // ?browser=1 changes nothing for a web-only chat system.
  assert.equal((await f.get(teams, `/open-channel/${encodeURIComponent(TEAMS_CHANNEL)}?browser=1`)).headers.get("location"), target.href);
});

test("/open-channel redirects to the chat system's own link and refuses a person who may not open the conversation", async (t) => {
  await conversations();
  const f = await activityApp(t, { options: { snapshot: slackRows } });
  const slack = await f.signIn("slack"), chat = await f.signIn("gchat"), teams = await f.signIn("teams");
  const open = (session: any, channelId: string, query = "") => f.get(session, `/open-channel/${encodeURIComponent(channelId)}${query}`);

  const app = await open(slack, SLACK_CHANNEL);
  assert.equal(app.status, 303);
  assert.equal(app.headers.get("location"), `slack://channel?team=T_WORK&id=${SLACK_CHANNEL}`);
  const web = await open(slack, SLACK_CHANNEL, "?browser=1");
  assert.equal(web.status, 303);
  assert.equal(web.headers.get("location"), `https://app.slack.com/client/T_WORK/${SLACK_CHANNEL}`);
  const space = await open(chat, SPACE);
  assert.equal(space.status, 303);
  assert.equal(space.headers.get("location"), "https://chat.google.com/room/ROWS");

  // Not a member: no account on that chat system, or not on the conversation's roster.
  assert.equal((await open(chat, SLACK_CHANNEL)).status, 404);
  assert.equal((await open(teams, SPACE)).status, 404);
  assert.equal((await open(slack, "CNOSUCH1")).status, 404);
  assert.equal((await open(slack, "gchat:spaces/NOSUCH")).status, 404);
  // Removed from the space: the roster is read again on every open.
  registerTransport("googlechat", { getConnector: () => ({ platform: "googlechat", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => [] } }) });
  assert.equal((await open(chat, SPACE)).status, 404, "access is checked on every open");
  // The session itself is checked first.
  assert.equal((await fetch(`${chat.base}/open-channel/${encodeURIComponent(SPACE)}`, { redirect: "manual" })).status, 401);
  await setUser(OWNERS.slack, { approved: false });
  assert.equal((await open(slack, SLACK_CHANNEL)).status, 403);
});

test("pinned conversations carry their label and link, and no new field carries a credential", async (t) => {
  await conversations();
  const f = await activityApp(t, { options: { snapshot: slackRows } });
  await setUser(OWNERS.slack, { activityPinnedChannels: [SLACK_CHANNEL, TEAMS_CHANNEL, SPACE] });
  const slack = await f.signIn("slack");
  const { data } = await threads(f, slack);
  assert.deepEqual(data.pinnedChannels.map(({ channelId, platformLabel, channelHref }) => ({ channelId, platformLabel, channelHref })), [
    { channelId: SLACK_CHANNEL, platformLabel: "Slack", channelHref: href(slack, SLACK_CHANNEL) },
    { channelId: TEAMS_CHANNEL, platformLabel: "Microsoft Teams", channelHref: href(slack, TEAMS_CHANNEL) },
  ], "a pinned conversation the person cannot open (no Google Chat account) is left out");
  const added = ["platformLabel", "openLabel", "openTitle", "canOpenInBrowser", "channelHref"];
  for (const item of [...data.rows, ...data.pinnedChannels]) {
    for (const key of added) {
      const value = String(item[key] ?? "");
      assert.doesNotMatch(value, /xox[a-z]-|cgph_|token|secret|tenantId|groupId|T_WORK/i, `${key}: ${value}`);
      if (key === "channelHref" && value) assert.ok(value.startsWith(`${slack.url}/open-channel/`), "a conversation link is always the server's own redirect");
    }
  }
});

test("boot names the person's chat systems with their declared facts", async (t) => {
  const f = await activityApp(t);
  const slack = await f.signIn("slack"), chat = await f.signIn("gchat");
  const boot = async (session: any) => (await (await f.get(session, "/api/boot")).json() as { platforms: any[] }).platforms;
  assert.deepEqual(await boot(slack), [
    { id: "slack", label: "Slack", conversationLinks: "app-and-web", voiceClipAutoStart: true, nativePersonalSettings: true, completionMark: "reaction" },
    { id: "msteams", label: "Microsoft Teams", conversationLinks: "web", voiceClipAutoStart: true, nativePersonalSettings: false, completionMark: "none" },
  ]);
  assert.deepEqual(await boot(chat), [
    { id: "googlechat", label: "Google Chat", conversationLinks: "web", voiceClipAutoStart: true, nativePersonalSettings: false, completionMark: "none" },
  ]);
});

test("the facts follow the declared capabilities, not the chat system's name", async (t) => {
  // A stand-in adapter declaration: Google Chat without voice-clip auto-start, with app links.
  const stubbed = (platform: string) => (platform === "googlechat" ? { ...capabilitiesFor(platform), voiceClipAutoStart: false, conversationLinks: "app-and-web" } : capabilitiesFor(platform));
  assert.equal(activityPlatforms(["googlechat"])[0].voiceClipAutoStart, true);
  assert.equal(activityPlatforms(["googlechat"], stubbed)[0].voiceClipAutoStart, false);
  assert.equal(activityPlatforms(["googlechat", "googlechat"]).length, 1, "one entry per chat system");
  assert.equal(feedPlatformFacts("googlechat", stubbed).canOpenInBrowser, true);
  assert.equal(feedPlatformFacts("googlechat", stubbed).openTitle, "Open in Google Chat · Ctrl/⌘-click opens it in the browser");
  const none = (platform: string) => ({ ...capabilitiesFor(platform), conversationLinks: "none" });
  await conversations();
  const f = await activityApp(t, { options: { capabilities: stubbed } });
  const chat = await f.signIn("gchat");
  const [platform] = (await (await f.get(chat, "/api/boot")).json() as { platforms: any[] }).platforms;
  assert.equal(platform.voiceClipAutoStart, false);
  assert.equal(platform.conversationLinks, "app-and-web");
  assert.equal((await threads(f, chat)).data.rows[0].canOpenInBrowser, true);
  const g = await activityApp(t, { options: { capabilities: none } });
  const plain = await g.signIn("gchat");
  const [row] = (await threads(g, plain)).data.rows;
  assert.equal(Object.hasOwn(row, "channelHref"), false, "no conversation link where the chat system declares none");
  assert.equal((await g.get(plain, `/open-channel/${encodeURIComponent(SPACE)}`)).status, 404);
});

test("the conversation surfaces build the links; a link that cannot be derived is empty", async () => {
  await conversations({ inbound: false });
  const slack = conversationSurface("slack"), teams = conversationSurface("msteams"), chat = conversationSurface("googlechat");
  assert.equal(await slack.channelLink!(null, SLACK_CHANNEL, { workspaceId: "T_WORK" }), `slack://channel?team=T_WORK&id=${SLACK_CHANNEL}`);
  assert.equal(await slack.channelLink!(null, SLACK_CHANNEL, { workspaceId: "T_WORK", browser: true }), `https://app.slack.com/client/T_WORK/${SLACK_CHANNEL}`);
  for (const [workspaceId, channelId] of [["", SLACK_CHANNEL], ["T_WORK", "not a channel"], ["bad team", SLACK_CHANNEL], ["T_WORK", "C1/../x"]]) {
    assert.equal(await slack.channelLink!(null, channelId, { workspaceId }), "", `${workspaceId} ${channelId}`);
  }
  assert.equal(await chat.channelLink!(null, SPACE), "https://chat.google.com/room/ROWS");
  assert.equal(await chat.channelLink!(null, "gchat:spaces/NOSUCH"), "", "an unknown conversation has no link");
  assert.equal(await chat.channelLink!(null, TEAMS_CHANNEL), "", "another chat system's conversation is not this surface's");
  assert.equal(await teams.channelLink!(null, TEAMS_CHANNEL), "", "only gateway-opened threads: no team to name");
  // A group chat needs only its own id.
  const chatId = "teams:19:abc@thread.v2";
  await upsertChannelEntry(chatId, { name: "Group", type: "group" });
  const group = await getChannelEntry(chatId);
  recordPlatformThreadRequest({ channelId: chatId, slug: group.slug, threadKey: "group:1", messageId: "1", userId: OWNERS.teams, title: "Hi", opened: true, threaded: false });
  const link = new URL(await teams.channelLink!(null, chatId));
  assert.equal(link.origin + link.pathname, `https://teams.microsoft.com/l/chat/${encodeURIComponent("19:abc@thread.v2")}/conversations`);
});

// Bot Framework intake records what Teams' links cannot use: a personal chat with the bot under an
// a:… id, and a channel's team under its 19:… id rather than the Entra group GUID.
test("a Teams link is built only from ids the Teams client resolves", async (t) => {
  const teams = conversationSurface("msteams");
  const dmId = "teams:a:1xyz";
  await upsertChannelEntry(dmId, { name: "Direct", type: "im" });
  const dm = await getChannelEntry(dmId);
  await saveChannelMeta(dm.slug, { access: "approved" });
  assert.ok(recordPlatformThreadMessage({ slug: dm.slug, threadKey: dmId, message: {
    platform: "msteams", conversationId: dmId, rawConversationId: "a:1xyz", userId: OWNERS.teams, messageId: "1700000000700",
    threadKey: dmId, isDM: true, kind: "dm", trigger: "message", text: "Hello", raw: { tenantId: TENANT, activity: { timestamp: new Date().toISOString() } } } }));
  assert.equal(await teams.channelLink!(null, dmId), "", "a bot's personal chat has no Teams chat id");
  const f = await activityApp(t);
  const session = await f.signIn("teams");
  const rows = (await threads(f, session)).data.rows.filter((row: any) => row.channelId === dmId);
  assert.equal(rows.length, 1, "the person's own direct message is on their dashboard");
  for (const row of rows) assert.equal(Object.hasOwn(row, "channelHref"), false, "no link to a personal chat");
  assert.equal((await f.get(session, `/open-channel/${encodeURIComponent(dmId)}`)).status, 404);

  await conversations({ inbound: false });
  const channel = await getChannelEntry(TEAMS_CHANNEL);
  assert.ok(recordPlatformThreadMessage({ slug: channel.slug, threadKey: "1700000000600", message: {
    platform: "msteams", conversationId: TEAMS_CHANNEL, rawConversationId: TEAMS_RAW, userId: OWNERS.teams, messageId: "1700000000600",
    threadKey: "1700000000600", kind: "channel", trigger: "message", text: "Forecast", raw: { tenantId: TENANT, teamId: "19:team@thread.tacv2", activity: { timestamp: new Date().toISOString() } } } }));
  assert.equal(await teams.channelLink!(null, TEAMS_CHANNEL), "", "a team named by its 19:… id is no groupId");
});
