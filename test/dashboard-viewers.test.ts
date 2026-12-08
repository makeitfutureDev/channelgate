// The Activity dashboard's Skills, Automations and API-token pages across chat systems. A
// conversation on another chat system than the signed-in account's is opened by the account the
// person holds THERE (an administrator's link), under that account's own approval, the channel's
// access policy and its live membership. Proven against the real Microsoft Teams conversation
// surface with a scripted roster: a member sees it, a non-member does not, and a chat system whose
// roster cannot be read shows nothing. Also here: a list reuses a decided membership for a short
// time while opening a conversation never does, a direct message on another chat system is only
// its owner's, Google Chat through its own surface, the HTTP route with a Google Chat id, the
// ROI page's skill and spend scope, and every dashboard route that takes such a conversation
// (lists, views, writes, the Calls page's thread links) for a member, a non-member, a person
// with no linked account, an unreadable roster and a disconnected chat system.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { addSchedule } = await load("../src/config/schedules.js");
const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
const automations = await load("../src/gateway/automations-view.js");
const skills = await load("../src/gateway/skills-view.js");
const tokens = await load("../src/gateway/api-tokens-view.js");
const { conversationViewers, forgetListMemberships, LIST_MEMBERSHIP_TTL_MS } = await import("../src/gateway/dashboard-viewers.ts");
const { roiOverview } = await load("../src/gateway/roi-view.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { saveCallHistory } = await load("../src/gateway/voice/history.js");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { linkedCallThreadUrl } = await import("../src/gateway/call-thread-links.ts");

const SLACK = "U_VIEWER", TEAMS = "29:viewer", OTHER = "29:other";
const SLACK_CHANNEL = "CVIEW1", TEAMS_CHANNEL = "teams:19:view@thread.tacv2";

// The signed-in (Slack) account's own rule, scripted. It says yes to everything it is asked, so a
// Teams conversation that shows up can only have been admitted by the Teams account's own check.
// It is a member of every conversation of its own chat system (what a setup page asks on top).
function slackAccess({ isAdmin = false } = {}) {
  const asked: string[] = [];
  return { asked, user: { approved: true, isAdmin }, allows: async (entry: any) => { asked.push(entry.channelId); return true; }, member: async () => true };
}

let roster: string[] = [];
let rosterDown = false;
let rosterReads = 0;
function connectTeams() {
  const connector = { platform: "msteams", ready: () => true, post: async () => ({}),
    api: { listMembers: async () => { rosterReads++; if (rosterDown) throw new Error("roster unavailable"); return roster.map((id) => ({ id })); } } };
  registerTransport("msteams", { getConnector: () => connector });
}

async function fixture() {
  await setUser(SLACK, { approved: true, isAdmin: false, name: "Viewer" });
  await setUser(TEAMS, { approved: true, isAdmin: false, name: "Viewer", platform: "msteams" });
  await setUser(OTHER, { approved: true, isAdmin: false, name: "Other", platform: "msteams" });
  await setActivityIdentities(SLACK, [TEAMS]);
  await upsertChannelEntry(SLACK_CHANNEL, { name: "general", type: "channel" });
  await upsertChannelEntry(TEAMS_CHANNEL, { name: "finance", type: "channel" });
  const slackEntry = await getChannelEntry(SLACK_CHANNEL), teamsEntry = await getChannelEntry(TEAMS_CHANNEL);
  await saveChannelMeta(slackEntry.slug, { access: "approved" });
  await saveChannelMeta(teamsEntry.slug, { access: "approved" });
  addSchedule({ channelId: SLACK_CHANNEL, slug: slackEntry.slug, cron: "0 9 * * *", prompt: "p", description: "Slack task", createdBy: SLACK });
  const mine = addSchedule({ channelId: TEAMS_CHANNEL, slug: teamsEntry.slug, cron: "0 9 * * *", prompt: "p", description: "Mine", createdBy: TEAMS });
  const theirs = addSchedule({ channelId: TEAMS_CHANNEL, slug: teamsEntry.slug, cron: "0 9 * * *", prompt: "p", description: "Theirs", createdBy: OTHER });
  addSchedule({ channelId: TEAMS_CHANNEL, slug: teamsEntry.slug, cron: "0 9 * * *", prompt: "p", description: "Sudo", createdBy: OTHER, sudo: true });
  return { slackEntry, teamsEntry, mine, theirs };
}

const ids = (rows: any[]) => rows.map((row) => row.channelId).filter((id) => id !== skills.PERSONAL_SKILLS_ID).sort();
async function listed(access: any) {
  return {
    skills: ids(await skills.skillChannels(access, SLACK)),
    tokens: ids(await tokens.apiTokenChannels(access, SLACK)),
    automations: ids(await automations.automationChannels(access, SLACK)),
    board: ids((await automations.automationBoard(access, SLACK)).conversations),
  };
}

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "schedules", "schedule_runs", "api_tokens", "skill_usage", "roi_assignments", "usage_components", "usage", "platform_threads", "voice_calls"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports();
  forgetListMemberships();
  roster = []; rosterDown = false; rosterReads = 0;
});

test("a member of a Teams conversation sees it on all three pages, opened as their Teams account", async () => {
  const f = await fixture();
  connectTeams();
  roster = [TEAMS, OTHER];
  const access = slackAccess();
  const both = [SLACK_CHANNEL, TEAMS_CHANNEL].sort();
  assert.deepEqual(await listed(access), { skills: both, tokens: both, automations: both, board: both });
  assert.ok(!access.asked.includes(TEAMS_CHANNEL), "the signed-in account's rule never decides another chat system's conversation");
  // Its name says which chat system it is on; the signed-in account's own conversations read as before.
  for (const rows of [await skills.skillChannels(access, SLACK), await tokens.apiTokenChannels(access, SLACK), await automations.automationChannels(access, SLACK), (await automations.automationBoard(access, SLACK)).conversations]) {
    assert.deepEqual(rows.filter((row: any) => row.channelId !== skills.PERSONAL_SKILLS_ID).map((row: any) => row.name).sort(), ["#finance · Microsoft Teams", "#general"]);
  }

  const opened = await automations.checkedConversation(access, SLACK, TEAMS_CHANNEL);
  assert.equal(opened.userId, TEAMS);
  assert.equal(opened.entry.channelId, TEAMS_CHANNEL);
  assert.equal((await automations.checkedChannel(access, SLACK, TEAMS_CHANNEL)).slug, f.teamsEntry.slug);
  // Inside the conversation every decision is the Teams account's: its own rows, its own rights.
  const rows = automations.channelAutomations(opened.access, opened.userId, opened.entry);
  assert.deepEqual(rows.map((row: any) => [row.title, row.mine, row.canDelete]), [["Mine", true, true], ["Theirs", false, false]]);
  assert.throws(() => automations.deleteAutomation(opened.access, opened.userId, opened.entry, f.theirs.id), { status: 403 });

  const view = await skills.channelSkillsView(opened.access, opened.userId, opened.entry);
  assert.equal(view.kind, "channel");
  // A token minted from the dashboard there belongs to the Teams account, never the signed-in one.
  const minted = await tokens.createDashboardApiToken(access, SLACK, TEAMS_CHANNEL, "ci");
  assert.equal(minted.record.mine, true);
  const list = await tokens.apiTokenChannelView(access, SLACK, TEAMS_CHANNEL);
  assert.deepEqual(list.tokens.map((token: any) => [token.name, token.createdBy]), [["ci", TEAMS]]);

  // The signed-in account's own conversations are decided exactly as before.
  const own = await automations.checkedConversation(access, SLACK, SLACK_CHANNEL);
  assert.equal(own.userId, SLACK);
  assert.equal(own.access, access);
});

test("someone who is not a member of the Teams conversation does not see it and cannot open it", async () => {
  await fixture();
  connectTeams();
  roster = [OTHER];
  const access = slackAccess();
  assert.deepEqual(await listed(access), { skills: [SLACK_CHANNEL], tokens: [SLACK_CHANNEL], automations: [SLACK_CHANNEL], board: [SLACK_CHANNEL] });
  await assert.rejects(automations.checkedConversation(access, SLACK, TEAMS_CHANNEL), { status: 403 });
  await assert.rejects(tokens.createDashboardApiToken(access, SLACK, TEAMS_CHANNEL, "ci"), { status: 403 });
  await assert.rejects(skills.saveSkillSelection(access, SLACK, TEAMS_CHANNEL, []), { status: 403 });
});

test("a chat system whose roster cannot be read shows nothing", async () => {
  await fixture();
  const access = slackAccess();
  const none = { skills: [SLACK_CHANNEL], tokens: [SLACK_CHANNEL], automations: [SLACK_CHANNEL], board: [SLACK_CHANNEL] };
  // Not connected: there is no roster to ask.
  assert.deepEqual(await listed(access), none);
  await assert.rejects(automations.checkedConversation(access, SLACK, TEAMS_CHANNEL), { status: 403 });
  // Connected, and the roster read fails.
  connectTeams();
  roster = [TEAMS]; rosterDown = true;
  assert.deepEqual(await listed(access), none);
  await assert.rejects(automations.checkedConversation(access, SLACK, TEAMS_CHANNEL), { status: 403 });
  // A chat system that offers no way to check an account (no surface, no roster): nothing either.
  const viewers = await conversationViewers(access, SLACK, { accountAccess: async () => null });
  assert.equal(await viewers.in(await getChannelEntry(TEAMS_CHANNEL)), null);
  assert.deepEqual(ids(await automations.automationChannels(access, SLACK, { viewers })), [SLACK_CHANNEL]);
});

test("a link is what gives reach, and it never widens what the linked account may do", async () => {
  const f = await fixture();
  connectTeams();
  roster = [TEAMS, OTHER];
  // An organization admin on the signed-in side: the Teams account is not one, so a `/sudo`
  // automation in the Teams conversation stays hidden and other people's rows stay theirs.
  await setUser(SLACK, { isAdmin: true });
  const admin = slackAccess({ isAdmin: true });
  const opened = await automations.checkedConversation(admin, SLACK, TEAMS_CHANNEL);
  assert.deepEqual(automations.channelAutomations(opened.access, opened.userId, opened.entry).map((row: any) => row.title), ["Mine", "Theirs"]);
  const board = await automations.automationBoard(admin, SLACK);
  assert.deepEqual(board.automations.filter((a: any) => a.channelId === TEAMS_CHANNEL).map((a: any) => [a.title, a.canEdit]).sort(), [["Mine", true], ["Theirs", false]]);
  assert.equal((await automations.automationChannels(admin, SLACK)).find((c: any) => c.channelId === TEAMS_CHANNEL).count, 2);

  // The linked account loses its approval: it stops counting at once.
  await setUser(TEAMS, { approved: false });
  assert.deepEqual((await listed(slackAccess())).automations, [SLACK_CHANNEL]);
  await setUser(TEAMS, { approved: true });
  // The administrator removes the link: a member account nobody linked gives no reach.
  await setActivityIdentities(SLACK, []);
  assert.deepEqual(await listed(slackAccess()), { skills: [SLACK_CHANNEL], tokens: [SLACK_CHANNEL], automations: [SLACK_CHANNEL], board: [SLACK_CHANNEL] });
  await assert.rejects(automations.checkedConversation(slackAccess(), SLACK, TEAMS_CHANNEL), { status: 403 });
  assert.ok(f.mine.id);
});

test("the resolver: own chat system by the given rule, another one only by an approved linked account's own rule", async () => {
  const access = slackAccess();
  const identities = async () => [{ userId: SLACK, platform: "slack" }, { userId: TEAMS, platform: "msteams" }, { userId: "users/9", platform: "googlechat" }];
  const calls: string[] = [];
  const accountAccess = async (identity: { userId: string; platform: string }) => {
    calls.push(identity.userId);
    if (identity.platform === "googlechat") return { user: { approved: false }, allows: async () => true };
    return { user: { approved: true }, allows: async (entry: any) => { if (entry.channelId.endsWith("boom")) throw new Error("down"); return entry.channelId === TEAMS_CHANNEL; } };
  };
  const viewers = await conversationViewers(access, SLACK, { identities, accountAccess });
  assert.equal((await viewers.in({ channelId: SLACK_CHANNEL }))!.userId, SLACK);
  assert.equal(viewers.own({ channelId: TEAMS_CHANNEL }), null);
  assert.equal((await viewers.in({ channelId: TEAMS_CHANNEL }))!.userId, TEAMS);
  assert.equal(await viewers.in({ channelId: "teams:19:elsewhere@thread.tacv2" }), null);
  assert.equal(await viewers.in({ channelId: "teams:19:boom" }), null, "a failed check is not an answer");
  assert.equal(await viewers.in({ channelId: "gchat:spaces/AAA" }), null, "an account that is not approved opens nothing");
  assert.equal(await viewers.in(null), null);
  assert.deepEqual(calls, [TEAMS, "users/9"], "one access context per linked account per pass");
  // The signed-in rule refusing its own conversation is final: no linked account is tried for it.
  const refused = await conversationViewers({ ...access, allows: async () => false }, SLACK, { identities, accountAccess });
  assert.equal(await refused.in({ channelId: SLACK_CHANNEL }), null);
});

test("a list reuses a decided membership for a short time; opening a conversation always reads the roster again", async () => {
  const f = await fixture();
  connectTeams();
  roster = [TEAMS, OTHER];
  const both = [SLACK_CHANNEL, TEAMS_CHANNEL].sort();
  // Four lists, one Teams conversation: one roster read, and none on the next pass.
  assert.deepEqual(await listed(slackAccess()), { skills: both, tokens: both, automations: both, board: both });
  assert.equal(rosterReads, 1);
  assert.deepEqual(await listed(slackAccess()), { skills: both, tokens: both, automations: both, board: both });
  assert.equal(rosterReads, 1, "the second list pass asks the chat system nothing");
  // Opening it is never answered from a list's memory.
  await automations.checkedConversation(slackAccess(), SLACK, TEAMS_CHANNEL);
  await automations.checkedConversation(slackAccess(), SLACK, TEAMS_CHANNEL);
  assert.equal(rosterReads, 3);

  // The gateway's own rules are read on every pass: narrowing the conversation hides it at once,
  // without a roster read, and widening it back shows it again.
  await saveChannelMeta(f.teamsEntry.slug, { access: "admins" });
  assert.deepEqual((await listed(slackAccess())).skills, [SLACK_CHANNEL]);
  await saveChannelMeta(f.teamsEntry.slug, { access: "approved" });
  await setUser(TEAMS, { approved: false });
  assert.deepEqual((await listed(slackAccess())).tokens, [SLACK_CHANNEL]);
  await setUser(TEAMS, { approved: true });
  assert.deepEqual((await listed(slackAccess())).board, both);
  assert.equal(rosterReads, 3);

  // Removed from the Teams conversation: opening it is refused at once, and that answer is what
  // the lists use from then on.
  roster = [OTHER];
  await assert.rejects(automations.checkedConversation(slackAccess(), SLACK, TEAMS_CHANNEL), { status: 403 });
  assert.equal(rosterReads, 4);
  assert.deepEqual(await listed(slackAccess()), { skills: [SLACK_CHANNEL], tokens: [SLACK_CHANNEL], automations: [SLACK_CHANNEL], board: [SLACK_CHANNEL] });
  assert.equal(rosterReads, 4);
});

test("a roster read that failed is never remembered, and a remembered answer expires", async () => {
  await fixture();
  connectTeams();
  roster = [TEAMS]; rosterDown = true;
  assert.deepEqual((await listed(slackAccess())).skills, [SLACK_CHANNEL]);
  const failed = rosterReads;
  assert.ok(failed >= 1);
  // The chat system answers again: the very next list asks, and shows the conversation.
  rosterDown = false;
  assert.deepEqual((await listed(slackAccess())).skills, [SLACK_CHANNEL, TEAMS_CHANNEL].sort());
  assert.equal(rosterReads, failed + 1);

  // The window, on the resolver alone with a scripted clock.
  forgetListMemberships();
  let clock = 1_000_000, asked = 0, member = true;
  const identities = async () => [{ userId: SLACK, platform: "slack" }, { userId: TEAMS, platform: "msteams" }];
  const accountAccess = async () => ({ user: { approved: true }, allows: async () => { asked++; return member; } });
  const entry = { ...(await getChannelEntry(TEAMS_CHANNEL)), channelId: TEAMS_CHANNEL };
  const pass = async (options?: { list?: boolean }) => (await conversationViewers(slackAccess(), SLACK, { identities, accountAccess, now: () => clock })).in(entry, options);
  assert.equal((await pass({ list: true }))!.userId, TEAMS);
  member = false;
  clock += LIST_MEMBERSHIP_TTL_MS - 1;
  assert.equal((await pass({ list: true }))!.userId, TEAMS, "inside the window a list reuses the answer");
  assert.equal(asked, 1);
  clock += 1;
  assert.equal(await pass({ list: true }), null, "at the end of the window it asks again");
  assert.equal(asked, 2);
  // A refusal is remembered the same way, and only for a list.
  member = true;
  assert.equal(await pass({ list: true }), null);
  assert.equal(asked, 2);
  assert.equal((await pass())!.userId, TEAMS);
  assert.equal(asked, 3);
  // An access that could not reach its chat system gives no answer to keep.
  forgetListMemberships();
  const down = async () => ({ user: { approved: true }, unavailable: true, allows: async () => { asked++; return false; } });
  const offline = async () => (await conversationViewers(slackAccess(), SLACK, { identities, accountAccess: down, now: () => clock })).in(entry, { list: true });
  assert.equal(await offline(), null);
  assert.equal(await offline(), null);
  assert.equal(asked, 5);
});

test("a direct message on another chat system is shown to its owner only", async () => {
  await fixture();
  connectTeams();
  roster = [TEAMS, OTHER];
  const DM = "teams:a:1viewerdm";
  await upsertChannelEntry(DM, { name: "dm", type: "im", isDM: true });
  const dm = await getChannelEntry(DM);
  addSchedule({ channelId: DM, slug: dm.slug, cron: "0 9 * * *", prompt: "p", description: "Personal", createdBy: TEAMS });
  const everywhere = [SLACK_CHANNEL, TEAMS_CHANNEL, DM].sort();

  // The linked account's own direct message.
  await saveChannelMeta(dm.slug, { isDM: true, dmUserId: TEAMS });
  assert.deepEqual(await listed(slackAccess()), { skills: everywhere, tokens: everywhere, automations: everywhere, board: everywhere });
  const named = async () => [(await skills.skillChannels(slackAccess(), SLACK)), await tokens.apiTokenChannels(slackAccess(), SLACK), await automations.automationChannels(slackAccess(), SLACK), (await automations.automationBoard(slackAccess(), SLACK)).conversations]
    .map((rows: any[]) => rows.find((row) => row.channelId === DM));
  for (const row of await named()) { assert.equal(row.personal, true); assert.match(row.name, /^Your direct messages.* · Microsoft Teams$/); }
  const opened = await automations.checkedConversation(slackAccess(), SLACK, DM);
  assert.equal(opened.userId, TEAMS);
  assert.deepEqual(automations.channelAutomations(opened.access, opened.userId, opened.entry).map((row: any) => row.title), ["Personal"]);

  // Someone else's direct message, even one the roster would let the account into: the owner is
  // compared with the account that opened it, never with the signed-in one.
  forgetListMemberships();
  for (const owner of [OTHER, SLACK]) {
    await saveChannelMeta(dm.slug, { isDM: true, dmUserId: owner });
    const without = [SLACK_CHANNEL, TEAMS_CHANNEL].sort();
    assert.deepEqual(await listed(slackAccess()), { skills: without, tokens: without, automations: without, board: without }, owner);
    await assert.rejects(automations.checkedConversation(slackAccess(), SLACK, DM), { status: 403 }, owner);
    await assert.rejects(tokens.createDashboardApiToken(slackAccess(), SLACK, DM, "ci"), { status: 403 }, owner);
  }
});

// Google Chat through its own conversation surface. The account is matched on the roster by its
// Google Chat resource name, by its own id, or by its e-mail address.
const GCHAT = "ana@example.com", GCHAT_NAME = "users/1234", SPACE = "gchat:spaces/AAA";
let spaceMembers: Array<{ id: string; email?: string }> = [];
async function googleChatFixture() {
  await setUser(SLACK, { approved: true, isAdmin: false, name: "Viewer" });
  await setUser(GCHAT, { approved: true, isAdmin: false, name: "Viewer", platform: "googlechat", googleChatUserName: GCHAT_NAME });
  await setActivityIdentities(SLACK, [GCHAT]);
  await upsertChannelEntry(SLACK_CHANNEL, { name: "general", type: "channel" });
  await upsertChannelEntry(SPACE, { name: "launch", type: "channel" });
  const space = await getChannelEntry(SPACE);
  await saveChannelMeta((await getChannelEntry(SLACK_CHANNEL)).slug, { access: "approved" });
  await saveChannelMeta(space.slug, { access: "approved" });
  addSchedule({ channelId: SPACE, slug: space.slug, cron: "0 9 * * *", prompt: "p", description: "Standup notes", createdBy: GCHAT });
  const asked: string[] = [];
  const connector = { platform: "googlechat", ready: () => true, post: async () => ({}),
    api: { listMembers: async (name: string) => { asked.push(name); return spaceMembers; } } };
  registerTransport("googlechat", { getConnector: () => connector });
  return { space, asked };
}

test("a member of a Google Chat space sees it, matched by resource name or e-mail; a non-member does not", async () => {
  const f = await googleChatFixture();
  // The fixture's only automation is in the space.
  const both = [SLACK_CHANNEL, SPACE].sort(), shown = { skills: both, tokens: both, automations: [SPACE], board: [SPACE] };
  for (const members of [[{ id: GCHAT_NAME }], [{ id: "users/777", email: GCHAT }], [{ id: GCHAT }]]) {
    forgetListMemberships();
    spaceMembers = [{ id: "users/1" }, ...members];
    assert.deepEqual(await listed(slackAccess()), shown, JSON.stringify(members));
    const opened = await automations.checkedConversation(slackAccess(), SLACK, SPACE);
    assert.equal(opened.userId, GCHAT);
    assert.deepEqual(automations.channelAutomations(opened.access, opened.userId, opened.entry).map((row: any) => [row.title, row.mine]), [["Standup notes", true]]);
  }
  assert.ok(f.asked.every((name) => name === "spaces/AAA"));
  assert.equal((await skills.skillChannels(slackAccess(), SLACK)).find((row: any) => row.channelId === SPACE).name, "#launch · Google Chat");

  forgetListMemberships();
  spaceMembers = [{ id: "users/1" }, { id: "users/777", email: "someone@example.com" }];
  assert.deepEqual(await listed(slackAccess()), { skills: [SLACK_CHANNEL], tokens: [SLACK_CHANNEL], automations: [], board: [] });
  await assert.rejects(automations.checkedConversation(slackAccess(), SLACK, SPACE), { status: 403 });
});

test("the dashboard's routes take a Google Chat conversation id, and refuse it to a non-member", async (t) => {
  await googleChatFixture();
  resetActivityStateForTests();
  let base = "";
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async () => ({ members: [] }) } };
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base }));
  const server: any = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { resetActivityStateForTests(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const launch = createActivityGrantUrl({ baseUrl: base, ownerId: SLACK, teamId: "T_WORK", now: Date.now() });
  const exchanged = await fetch(`${base}/activity/exchange`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
  assert.equal(exchanged.status, 200);
  const { url } = await exchanged.json() as { url: string };
  const cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
  const get = (path: string) => fetch(`${base}${url}${path}`, { headers: { cookie }, redirect: "manual" });

  // "gchat:spaces/AAA" has a slash: it travels as %2F and is one path segment.
  const encoded = encodeURIComponent(SPACE);
  assert.match(encoded, /%2F/);
  spaceMembers = [{ id: GCHAT_NAME }];
  const picker = await get("/api/automations");
  assert.equal(picker.status, 200);
  assert.ok(JSON.stringify(await picker.json()).includes(SPACE));
  const mine = await get(`/api/automations/${encoded}`);
  assert.equal(mine.status, 200);
  assert.deepEqual(((await mine.json()) as any).automations.map((row: any) => [row.title, row.mine]), [["Standup notes", true]]);
  const page = await get(`/api/skills/${encoded}`);
  assert.equal(page.status, 200);
  assert.equal(((await page.json()) as any).kind, "channel");
  // The same id with a raw slash is another path, never this conversation.
  assert.notEqual((await get(`/api/automations/${SPACE}`)).status, 200);

  spaceMembers = [{ id: "users/1" }];
  assert.equal((await get(`/api/automations/${encoded}`)).status, 403);
  assert.equal((await get(`/api/skills/${encoded}`)).status, 403);
});

test("the ROI page counts skill uses and spend in the same conversations as its automations", async () => {
  const f = await fixture();
  connectTeams();
  roster = [TEAMS, OTHER];
  // A second Teams conversation with no automation at all, and one the account is not allowed in.
  const QUIET = "teams:19:quiet@thread.tacv2", CLOSED = "teams:19:closed@thread.tacv2";
  await upsertChannelEntry(QUIET, { name: "quiet", type: "channel" });
  await upsertChannelEntry(CLOSED, { name: "closed", type: "channel" });
  const quiet = await getChannelEntry(QUIET), closed = await getChannelEntry(CLOSED);
  await saveChannelMeta(quiet.slug, { access: "approved" });
  await saveChannelMeta(closed.slug, { access: "admins" });
  const at = new Date(Date.now() - 60_000).toISOString();
  const use = (slug: string, user: string, run: string) => getDb().prepare("INSERT INTO skill_usage(ts, slug, channel_slug, user_id, run_id, signal) VALUES(?, 'invoice-check', ?, ?, ?, 'exact')").run(at, slug, user, run);
  use(f.slackEntry.slug, SLACK, "r1"); use(f.teamsEntry.slug, TEAMS, "r2"); use(quiet.slug, OTHER, "r3"); use(closed.slug, OTHER, "r4");
  const spend = (channel: string, cost: number) => getDb().prepare("INSERT INTO usage(channel_id, ts, cost_usd, task_kind) VALUES(?, ?, ?, 'interactive')").run(channel, at, cost);
  spend(SLACK_CHANNEL, 1); spend(TEAMS_CHANNEL, 2); spend(QUIET, 4); spend(CLOSED, 8);

  const overview = await roiOverview(slackAccess(), SLACK, { days: 30 });
  assert.deepEqual(overview.automations.items.map((item: any) => item.title).sort(), ["Mine", "Slack task", "Theirs"]);
  assert.deepEqual(overview.skills.items.map((item: any) => [item.id, item.runs, item.channels]), [["invoice-check", 3, 3]]);
  assert.deepEqual([overview.totals.costUsd, overview.totals.cost.runs, overview.totals.cost.scope], [7, 3, "accessible"]);

  // Out of the Teams conversations: both sides shrink to the signed-in account's own.
  forgetListMemberships();
  roster = [OTHER];
  const alone = await roiOverview(slackAccess(), SLACK, { days: 30 });
  assert.deepEqual(alone.skills.items.map((item: any) => [item.id, item.runs, item.channels]), [["invoice-check", 1, 1]]);
  assert.deepEqual([alone.totals.costUsd, alone.totals.cost.runs], [1, 1]);
});

// One signed-in dashboard session over HTTP, as the Slack account.
async function dashboard(t: any) {
  resetActivityStateForTests();
  let base = "";
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async () => ({ members: [] }) } };
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base, voiceAvailable: () => false }));
  const server: any = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { resetActivityStateForTests(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const launch = createActivityGrantUrl({ baseUrl: base, ownerId: SLACK, teamId: "T_WORK", now: Date.now() });
  const exchanged = await fetch(`${base}/activity/exchange`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
  assert.equal(exchanged.status, 200);
  const { url } = await exchanged.json() as { url: string };
  const cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
  const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(await (await fetch(`${base}${url}`, { headers: { cookie } })).text())?.[1];
  assert.ok(csrf);
  return {
    get: (path: string) => fetch(`${base}${url}${path}`, { headers: { cookie }, redirect: "manual" }),
    post: (path: string, body: unknown = {}) => fetch(`${base}${url}${path}`, { method: "POST", redirect: "manual",
      headers: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf! }, body: JSON.stringify(body) }),
  };
}

const THREAD = "1700000000000";
test("every dashboard route answers a Teams conversation to a member only, and fails closed otherwise", async (t) => {
  const f = await fixture();
  const at = new Date(Date.now() - 60_000).toISOString();
  getDb().prepare("INSERT INTO skill_usage(ts, slug, channel_slug, user_id, run_id, signal) VALUES(?, 'invoice-check', ?, ?, 'r1', 'exact')").run(at, f.teamsEntry.slug, TEAMS);
  // A thread the account wrote in on Teams, which one of the person's voice calls visited.
  assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: f.teamsEntry.slug, threadKey: THREAD, messageId: THREAD, userId: TEAMS, title: "Budget", opened: true, threaded: true }));
  const startedMs = Date.now();
  saveCallHistory({ id: "call-1", ownerId: SLACK, teamId: "T_WORK", startedMs, endedMs: startedMs + 1000, durationMs: 1000, costUSD: 0, model: "m", summary: "s", reason: "r",
    threads: [{ channelId: TEAMS_CHANNEL, channelName: "finance", threadTs: THREAD, title: "Budget", durationMs: 1000 }] });
  const web = await dashboard(t);
  const channel = encodeURIComponent(TEAMS_CHANNEL);
  const lists = ["/api/skills", "/api/api-tokens", "/api/automations", "/api/automations/board", "/api/automations/roi"];
  const views = [`/api/skills/${channel}`, `/api/api-tokens/${channel}`, `/api/automations/${channel}`, `/api/automations/${channel}/${f.mine.id}/runs`];
  const writes: Array<[string, unknown]> = [
    [`/api/skills/${channel}`, { selected: [] }],
    [`/api/api-tokens/${channel}`, { name: "ci" }],
    [`/api/api-tokens/${channel}/tok_missing/revoke`, {}],
    [`/api/automations/${channel}/${f.mine.id}/update`, { enabled: false }],
    [`/api/automations/${channel}/${f.mine.id}/acknowledge`, {}],
    [`/api/automations/${channel}/${f.mine.id}/roi`, { minutesSaved: 5, hourlyRate: 60 }],
    [`/api/automations/${channel}/${f.mine.id}/run`, {}],
    [`/api/automations/${channel}/${f.mine.id}/delete`, {}],
  ];
  const visited = async () => ((await (await web.get("/api/calls/call-1")).json()) as any).threads.map((thread: any) => thread.accessible);

  // Refused: not on the roster, no linked account, a roster that cannot be read, Teams disconnected.
  const refusals: Array<[string, () => Promise<void> | void]> = [
    ["not a member", () => { connectTeams(); roster = [OTHER]; }],
    ["no linked account", async () => { roster = [TEAMS, OTHER]; await setActivityIdentities(SLACK, []); }],
    ["roster unavailable", async () => { await setActivityIdentities(SLACK, [TEAMS]); rosterDown = true; }],
    ["Teams disconnected", () => { rosterDown = false; resetTransports(); }],
  ];
  for (const [state, arrange] of refusals) {
    await arrange();
    forgetListMemberships();
    for (const path of lists) {
      const response = await web.get(path);
      assert.equal(response.status, 200, `${state}: ${path}`);
      const body = JSON.stringify(await response.json());
      assert.ok(!body.includes(TEAMS_CHANNEL) && !body.includes("Mine") && !body.includes("invoice-check"), `${state}: ${path} shows nothing of it`);
    }
    for (const path of views) assert.equal((await web.get(path)).status, 403, `${state}: ${path}`);
    for (const [path, body] of writes) assert.equal((await web.post(path, body)).status, 403, `${state}: ${path}`);
    assert.deepEqual(await visited(), [false], `${state}: the visited thread is not a link`);
    assert.equal((await web.get("/calls/call-1/thread/0")).status, 403, state);
  }
  assert.equal(getDb().prepare("SELECT count(*) AS n FROM api_tokens").get().n, 0);
  assert.equal(getDb().prepare("SELECT count(*) AS n FROM schedules").get().n, 4, "nothing was deleted");

  // A member, through the linked Teams account.
  connectTeams();
  roster = [TEAMS, OTHER];
  forgetListMemberships();
  for (const path of lists) {
    const response = await web.get(path);
    assert.equal(response.status, 200, path);
    assert.ok(JSON.stringify(await response.json()).includes(path === "/api/automations/roi" ? "invoice-check" : TEAMS_CHANNEL), path);
  }
  for (const path of views) assert.equal((await web.get(path)).status, 200, path);
  assert.deepEqual(await visited(), [true]);
  const opened = await web.get("/calls/call-1/thread/0");
  assert.equal(opened.status, 303);
  assert.match(opened.headers.get("location")!, /^https:\/\/teams\.microsoft\.com\/l\/message\//);
  const minted = await web.post(`/api/api-tokens/${channel}`, { name: "ci" });
  assert.equal(minted.status, 200);
  const record = ((await minted.json()) as any).record;
  assert.equal(getDb().prepare("SELECT created_by FROM api_tokens").get().created_by, TEAMS, "the token belongs to the Teams account");
  assert.equal((await web.post(`/api/api-tokens/${channel}/${record.id}/revoke`)).status, 200);
  assert.equal((await web.post(`/api/skills/${channel}`, { selected: [] })).status, 200);
  assert.equal((await web.post(`/api/automations/${channel}/${f.mine.id}/update`, { enabled: false })).status, 200);
  assert.equal((await web.post(`/api/automations/${channel}/${f.mine.id}/roi`, { minutesSaved: 5, hourlyRate: 60 })).status, 200);
  assert.equal((await web.post(`/api/automations/${channel}/${f.mine.id}/acknowledge`)).status, 200);
  // Another account's automation there stays that account's: seen, never changed.
  assert.notEqual((await web.post(`/api/automations/${channel}/${f.theirs.id}/update`, { enabled: false })).status, 200);
  assert.notEqual((await web.post(`/api/automations/${channel}/${f.theirs.id}/delete`)).status, 200);
  assert.equal((await web.post(`/api/automations/${channel}/${f.mine.id}/delete`)).status, 200);
  assert.equal(getDb().prepare("SELECT count(*) AS n FROM schedules").get().n, 3);
});

test("a visited thread on another chat system links only for the account that may open it", async () => {
  const f = await fixture();
  connectTeams();
  roster = [TEAMS, OTHER];
  assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: f.teamsEntry.slug, threadKey: THREAD, messageId: THREAD, userId: TEAMS, title: "Budget", opened: true, threaded: true }));
  const person = { client: {}, userId: SLACK };
  assert.match(await linkedCallThreadUrl(person, { channelId: TEAMS_CHANNEL, threadTs: THREAD }), /^https:\/\/teams\.microsoft\.com\//);
  // A thread that is not indexed, a conversation that is not registered, and a missing thread key.
  assert.equal(await linkedCallThreadUrl(person, { channelId: TEAMS_CHANNEL, threadTs: "1700000000999" }), "");
  assert.equal(await linkedCallThreadUrl(person, { channelId: "teams:19:gone@thread.tacv2", threadTs: THREAD }), "");
  assert.equal(await linkedCallThreadUrl(person, { channelId: TEAMS_CHANNEL }), "");
  // The channel narrowed to admins: the linked account is no longer admitted.
  await saveChannelMeta(f.teamsEntry.slug, { access: "admins" });
  assert.equal(await linkedCallThreadUrl(person, { channelId: TEAMS_CHANNEL, threadTs: THREAD }), "");
  // Only a plain https link is ever handed out.
  const service = { admit: async () => ({ actor: person }), link: async () => "javascript:alert(1)" } as any;
  assert.equal(await linkedCallThreadUrl(person, { channelId: TEAMS_CHANNEL, threadTs: THREAD }, service), "");
});
