// The Activity dashboard's Skills, Automations and API-token pages across chat systems. A
// conversation on another chat system than the signed-in account's is opened by the account the
// person holds THERE (an administrator's link), under that account's own approval, the channel's
// access policy and its live membership. Proven against the real Microsoft Teams conversation
// surface with a scripted roster: a member sees it, a non-member does not, and a chat system whose
// roster cannot be read shows nothing.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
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
const { conversationViewers } = await import("../src/gateway/dashboard-viewers.ts");

const SLACK = "U_VIEWER", TEAMS = "29:viewer", OTHER = "29:other";
const SLACK_CHANNEL = "CVIEW1", TEAMS_CHANNEL = "teams:19:view@thread.tacv2";

// The signed-in (Slack) account's own rule, scripted. It says yes to everything it is asked, so a
// Teams conversation that shows up can only have been admitted by the Teams account's own check.
function slackAccess({ isAdmin = false } = {}) {
  const asked: string[] = [];
  return { asked, user: { approved: true, isAdmin }, allows: async (entry: any) => { asked.push(entry.channelId); return true; } };
}

let roster: string[] = [];
let rosterDown = false;
function connectTeams() {
  const connector = { platform: "msteams", ready: () => true, post: async () => ({}),
    api: { listMembers: async () => { if (rosterDown) throw new Error("roster unavailable"); return roster.map((id) => ({ id })); } } };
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
  for (const table of ["channels", "channel_meta", "users", "schedules", "schedule_runs", "api_tokens"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports();
  roster = []; rosterDown = false;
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
