// Activity → Channels (src/web/activity-channels.ts over src/gateway/channels-view.ts): the
// conversations a person may set up and one conversation's setup, proven over HTTP against the
// real Activity router with a signed-in Slack account, a linked Microsoft Teams account and a
// scripted Teams roster. What is held here: the list is the person's own conversations, a person
// who does not take part gets the same refusal on every route, no answer carries a secret's value,
// a write needs the session's own token, each change is allowed by the rule its other doors use
// (a participant's variables, a manager's servers and access, an admin's catalog connections), a
// conversation that shares another's setup is changed there, and the settings layer answers at
// conversation scope only.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
await load("./fixtures/shipped-model-lists.ts");
const { getDb } = await load("../src/db/index.js");
const { saveSettings } = await load("../src/config/settings.js");
const { setUser, upsertChannelEntry, getChannelEntry, getChannelMeta, saveChannelMeta } = await load("../src/config/store.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { storedPublicListing } = await import("./fixtures/slack-stored-privacy.ts");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { patchChannelEnv } = await load("../src/config/channel-env.js");
const { invalidateConversationMembers } = await load("../src/slack/members.js");
const { workspaceFolder } = await load("../src/config/paths.js");
const { tempDir } = await load("./helpers.js");
const { mkdirSync, realpathSync } = await import("node:fs");
const nodePath = await import("node:path");
// The visible workspace sits under the allowed root, so one conversation can work in another's folder.
const ROOT = realpathSync(tempDir("cg-activity-channels-"));
process.env.CG_WORKSPACE_DIR = nodePath.join(ROOT, "ChannelGate");

type Loose = Record<string, any>;
saveSettings({ fsRoots: [ROOT], engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });

const SLACK = "U0CHAN", OTHER = "U0OTHER", TEAMS = "29:chan", TEAMS_OTHER = "29:colleague", TEAMS_GUEST = "29:guest";
const GENERAL = "CCHAN1", PRIVATE = "CCHAN2", LINKED = "CCHAN3", OPEN = "CCHAN4", DM = "DCHAN1", OTHERS_DM = "DCHAN2", TEAMS_CHANNEL = "teams:19:chan@thread.tacv2";
const UNAVAILABLE = { error: "Activity is unavailable. Open a new dashboard link from your chat with the agent." };
const SECRET_VALUE = "sk-live-0123456789abcdefWXYZ", MCP_TOKEN = "mcp-token-0123456789-QRST", SHARED_TOKEN = "composio-shared-0123456789-LMNO";

let roster: string[] = [];
// Who Slack reports in each channel; the person is in none they are not listed in.
const slackMembers: Record<string, string[]> = {};
// How often the account's own listing of public channels was read, when the client offers it.
let listings = 0;

async function fixture({ admin = false, manage = "admins" }: { admin?: boolean; manage?: string } = {}) {
  await setUser(SLACK, { approved: true, isAdmin: admin, name: "Ana Pop" });
  await setUser(OTHER, { approved: true, isAdmin: false, name: "Other Person" });
  await setUser(TEAMS, { approved: true, isAdmin: admin, name: "Ana Pop", platform: "msteams" });
  await setUser(TEAMS_OTHER, { approved: true, isAdmin: false, name: "Colleague", platform: "msteams" });
  await setActivityIdentities(SLACK, [TEAMS]);
  await upsertChannelEntry(GENERAL, { name: "general", type: "channel" });
  await upsertChannelEntry(PRIVATE, { name: "leadership", type: "group" });
  await upsertChannelEntry(LINKED, { name: "general-two", type: "channel" });
  await upsertChannelEntry(OPEN, { name: "announcements", type: "channel" });
  await upsertChannelEntry(DM, { name: "Ana Pop", type: "im" });
  await upsertChannelEntry(OTHERS_DM, { name: "Other Person", type: "im" });
  await upsertChannelEntry(TEAMS_CHANNEL, { name: "finance", type: "channel" });
  const entries: Loose = {};
  for (const [key, id] of Object.entries({ general: GENERAL, leadership: PRIVATE, linked: LINKED, open: OPEN, dm: DM, othersDm: OTHERS_DM, teams: TEAMS_CHANNEL })) entries[key] = await getChannelEntry(id);
  await saveChannelMeta(entries.general.slug, {
    access: "approved", manageAccess: manage,
    env: patchChannelEnv({}, { set: { name: "STRIPE_KEY", value: SECRET_VALUE, exposure: "hidden" }, actor: OTHER }),
    customMcps: [{ name: "linear", url: "https://mcp.linear.app/mcp", token: MCP_TOKEN, authType: "bearer" }],
    composioToken: SHARED_TOKEN, composioTokenLabel: "Team account",
  });
  await saveChannelMeta(entries.leadership.slug, { access: "approved" });
  // A public channel every approved account may talk in and, by its own rule, manage: the person
  // has not joined it.
  await saveChannelMeta(entries.open.slug, { access: "approved", manageAccess: "members" });
  // A conversation that works in another's folder shares that conversation's setup.
  const shared = workspaceFolder(entries.general.slug, "slack");
  mkdirSync(shared, { recursive: true });
  await saveChannelMeta(entries.linked.slug, { access: "approved", workDir: realpathSync(shared) });
  await saveChannelMeta(entries.dm.slug, { isDM: true, dmUserId: SLACK });
  await saveChannelMeta(entries.othersDm.slug, { isDM: true, dmUserId: OTHER });
  await saveChannelMeta(entries.teams.slug, { access: "approved", manageAccess: manage });
  // A conversation's setup is its members': the chat system's own member list decides, for a
  // public channel as for a private one and a direct message.
  slackMembers[GENERAL] = [SLACK, OTHER]; slackMembers[LINKED] = [SLACK]; slackMembers[OPEN] = [OTHER];
  slackMembers[PRIVATE] = [OTHER]; slackMembers[DM] = [SLACK]; slackMembers[OTHERS_DM] = [OTHER];
  const named = (id: string) => ({ id, name: id === TEAMS ? "Ana Pop" : id === TEAMS_OTHER ? "Colleague" : "Guest" });
  const connector = { platform: "msteams", ready: () => true, post: async () => ({ messageId: "1" }),
    api: { listMembers: async () => roster.map(named) },
    memberRoster: { list: async () => ({ members: roster.map(named), complete: true }) } };
  registerTransport("msteams", { getConnector: () => connector });
  roster = [TEAMS, TEAMS_OTHER, TEAMS_GUEST];
  return entries;
}

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "thread_overrides", "events", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports(); forgetListMemberships(); resetActivityStateForTests();
  roster = []; listings = 0; invalidateConversationMembers();
  for (const key of Object.keys(slackMembers)) delete slackMembers[key];
});

/** One signed-in dashboard session of the Slack account over HTTP. */
async function dashboard(t: any, { listing = false }: { listing?: boolean } = {}) {
  let base = "";
  const client: Loose = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) },
    conversations: { members: async ({ channel }: { channel: string }) => ({ members: slackMembers[channel] || [] }) } };
  // The account's own listing of the public channels it joined, where the chat system offers it.
  // Asked without a user, it is the app's own listing of its public channels, which confirms a
  // stored public channel is public (src/slack/conversation-privacy.ts): answered from the store
  // and not counted as the account's listing.
  if (listing) client.users = { conversations: async ({ user }: { user?: string }) => { if (!user) return storedPublicListing(); listings++;
    return { channels: Object.entries(slackMembers).filter(([id, members]) => id.startsWith("C") && members.includes(user)).map(([id]) => ({ id })) }; } };
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base, voiceAvailable: () => false,
    incoming: { start() {}, stop() {} }, readSubscriptions: async () => ({ subscriptions: [] }) }));
  const server: any = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { resetActivityStateForTests(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const launch = createActivityGrantUrl({ baseUrl: base, ownerId: SLACK, teamId: "T_WORK", now: Date.now() });
  const exchanged = await fetch(`${base}/activity/exchange`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
  assert.equal(exchanged.status, 200);
  const { url } = await exchanged.json() as { url: string };
  const cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
  const html = await (await fetch(`${base}${url}`, { headers: { cookie } })).text();
  const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(html)?.[1] || "";
  assert.ok(csrf);
  const answer = async (response: Response) => { const raw = await response.text(); let body: Loose = {}; try { body = JSON.parse(raw); } catch { /* not JSON */ } return { status: response.status, body, raw }; };
  const at = (path: string) => `${base}${url}/api/channels${path}`;
  const one = (channelId: string, rest = "") => at(`/${encodeURIComponent(channelId)}${rest}`);
  const send = (target: string, body: unknown, headers: Loose = {}) => fetch(target, { method: "POST",
    headers: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf, ...headers }, body: JSON.stringify(body) });
  return {
    base, url, cookie, csrf,
    list: async () => answer(await fetch(at(""), { headers: { cookie } })),
    get: async (channelId: string, rest = "") => answer(await fetch(one(channelId, rest), { headers: { cookie } })),
    change: async (channelId: string, body: unknown, headers: Loose = {}) => answer(await send(one(channelId), body, headers)),
    settings: async (channelId: string, rest = "", query: Loose = {}) => answer(await fetch(`${one(channelId, `/settings${rest}`)}?${new URLSearchParams({ scope: "channel", ...query })}`, { headers: { cookie } })),
    save: async (channelId: string, body: unknown, headers: Loose = {}) => answer(await send(one(channelId, "/settings"), body, headers)),
    // The Skills part reads and saves through the dashboard's skills routes.
    skills: async (channelId = "") => answer(await fetch(`${base}${url}/api/skills${channelId ? `/${encodeURIComponent(channelId)}` : ""}`, { headers: { cookie } })),
    saveSkills: async (channelId: string, selected: string[]) => answer(await send(`${base}${url}/api/skills/${encodeURIComponent(channelId)}`, { selected })),
    // The API tokens part's own routes.
    tokens: async (channelId = "") => answer(await fetch(`${base}${url}/api/api-tokens${channelId ? `/${encodeURIComponent(channelId)}` : ""}`, { headers: { cookie } })),
    mint: async (channelId: string, name: string) => answer(await send(`${base}${url}/api/api-tokens/${encodeURIComponent(channelId)}`, { name })),
  };
}
const events = (name: string): Loose[] => (getDb().prepare("SELECT event, channel, author, slug, data FROM events ORDER BY id").all() as Loose[])
  .filter((row) => row.event === name).map((row) => ({ channel: row.channel, slug: row.slug, author: row.author, ...(row.data ? JSON.parse(row.data) : {}) }));
const metaOf = async (entry: Loose): Promise<Loose> => (await getChannelMeta(entry.slug)) as Loose;

test("the list is the person's own conversations, on every chat system they hold an account on", async (t) => {
  await fixture();
  const page = await dashboard(t);
  const listed = await page.list();
  assert.equal(listed.status, 200);
  const channels = listed.body.channels as Loose[];
  assert.deepEqual(channels.map((channel) => channel.channelId).sort(), [DM, GENERAL, LINKED, TEAMS_CHANNEL].sort(), "never a channel they are not in, never another person's direct messages");
  assert.equal(channels[0].channelId, DM, "their own direct messages come first");
  assert.deepEqual(channels[0], { channelId: DM, name: "Your direct messages", personal: true, linked: false, skills: 0, can: channels[0].can, platform: "slack", platformLabel: "Slack" });
  // Each conversation says which chat system it is on, by the server's id and label.
  const teamsRow = channels.find((channel) => channel.channelId === TEAMS_CHANNEL);
  assert.ok(teamsRow && teamsRow.platform !== "slack" && teamsRow.platformLabel && teamsRow.platformLabel !== "Slack", `the other chat system's: ${JSON.stringify(teamsRow)}`);
  const general = channels.find((channel) => channel.channelId === GENERAL)!;
  assert.deepEqual(general.can, { manage: false, connections: false, admin: false }, "a member who does not manage it");
  assert.equal(channels.find((channel) => channel.channelId === LINKED)!.linked, true);
  assert.doesNotMatch(listed.raw, new RegExp(`${SECRET_VALUE}|${MCP_TOKEN}|${SHARED_TOKEN}`));
});

test("a conversation the person does not take part in is refused the same way on every route", async (t) => {
  await fixture();
  const page = await dashboard(t);
  for (const channelId of [PRIVATE, OPEN, OTHERS_DM, "CNOTSTORED", "api"]) {
    for (const rest of ["", "/members", "/apps"]) assert.deepEqual(await page.get(channelId, rest), { status: 403, body: UNAVAILABLE, raw: JSON.stringify(UNAVAILABLE) }, `${channelId}${rest}`);
    for (const rest of ["", "/options", "/shown"]) assert.equal((await page.settings(channelId, rest, { key: "runtime.model" })).status, 403, `${channelId} settings${rest}`);
    assert.equal((await page.change(channelId, { action: "variable.save", name: "X_KEY", value: "v-0123456789" })).status, 403, channelId);
    assert.equal((await page.save(channelId, { scope: "channel", changes: [{ key: "runtime.model", value: "opus" }] })).status, 403, channelId);
  }
  assert.equal(events("channel_env_set").length, 0);
  // A signed-out request reads nothing.
  const signedOut = await fetch(`${page.base}${page.url}/api/channels`);
  assert.equal(signedOut.status, 401);
});

test("a public channel the person has not joined is neither listed nor changed, though its own rules would admit them", async (t) => {
  const entries = await fixture();
  // The account's own listing decides the list in one read; one conversation asks its members.
  const page = await dashboard(t, { listing: true });
  const listed = await page.list();
  assert.equal(listed.status, 200);
  assert.ok(!listed.body.channels.some((channel: Loose) => channel.channelId === OPEN), "not in the list");
  assert.ok(listed.body.channels.some((channel: Loose) => channel.channelId === GENERAL), "a joined public channel is");
  assert.equal(listings, 1, "one listing for the whole list");
  for (const body of [
    { action: "variable.save", name: "X_KEY", value: "v-0123456789" },
    { action: "mcp.save", name: "notes", url: "https://mcp.example.com/mcp", authType: "none" },
    { action: "connections.save", composioToken: "composio-0123456789" },
  ]) assert.deepEqual(await page.change(OPEN, body), { status: 403, body: UNAVAILABLE, raw: JSON.stringify(UNAVAILABLE) }, body.action);
  assert.equal((await page.save(OPEN, { scope: "channel", changes: [{ key: "access.who", value: "admins" }] })).status, 403);
  // The Skills part's own routes follow the same rule: not counted, not read, not saved.
  assert.ok(!(await page.skills()).body.channels.some((channel: Loose) => channel.channelId === OPEN), "no skills row");
  assert.ok((await page.skills()).body.channels.some((channel: Loose) => channel.channelId === GENERAL));
  assert.equal((await page.skills(OPEN)).status, 403);
  assert.equal((await page.saveSkills(OPEN, ["room-skill"])).status, 403);
  assert.equal((await page.skills(GENERAL)).status, 200);
  // And the API tokens part's: no row, no list, no new token.
  assert.ok(!(await page.tokens()).body.channels.some((channel: Loose) => channel.channelId === OPEN), "no tokens row");
  assert.ok((await page.tokens()).body.channels.some((channel: Loose) => channel.channelId === GENERAL));
  assert.equal((await page.tokens(OPEN)).status, 403);
  const refusedMint = await page.mint(OPEN, "Zapier");
  assert.equal(refusedMint.status, 403);
  assert.doesNotMatch(refusedMint.raw, /cgk_/);
  assert.equal((await page.tokens(GENERAL)).status, 200);
  const untouched = await metaOf(entries.open);
  assert.deepEqual(untouched.skills || [], []);
  assert.equal(untouched.env, undefined);
  assert.equal(untouched.customMcps, undefined);
  assert.equal(untouched.composioToken, undefined);
  assert.equal(untouched.access, "approved");
  // Joining it is what opens it; leaving it closes it again before the next write.
  slackMembers[OPEN] = [OTHER, SLACK];
  invalidateConversationMembers(OPEN);
  assert.equal((await page.get(OPEN)).status, 200);
  assert.equal((await page.skills(OPEN)).status, 200);
  assert.ok((await page.list()).body.channels.some((channel: Loose) => channel.channelId === OPEN), "listed once joined: the listing's own answer");
  slackMembers[OPEN] = [OTHER];
  invalidateConversationMembers(OPEN);
  assert.equal((await page.change(OPEN, { action: "variable.save", name: "X_KEY", value: "v-0123456789" })).status, 403);
  assert.equal((await page.saveSkills(OPEN, [])).status, 403);
  assert.equal((await metaOf(entries.open)).env, undefined);
});

test("without the account's own listing, each public channel is asked for its members", async (t) => {
  await fixture();
  const page = await dashboard(t);
  const ids = (await page.list()).body.channels.map((channel: Loose) => channel.channelId);
  assert.ok(ids.includes(GENERAL) && !ids.includes(OPEN) && !ids.includes(PRIVATE));
  assert.equal(listings, 0);
  const rows = (await page.skills()).body.channels.map((channel: Loose) => channel.channelId);
  assert.ok(rows.includes(GENERAL) && !rows.includes(OPEN));
});

test("the run API's own channel has no setup, for an organization admin too", async (t) => {
  await fixture({ admin: true });
  const page = await dashboard(t);
  for (const rest of ["", "/members", "/apps"]) assert.equal((await page.get("api", rest)).status, 403, rest);
  assert.equal((await page.settings("api", "", { key: "runtime.model" })).status, 403);
  assert.equal((await page.change("api", { action: "variable.save", name: "X_KEY", value: "v-0123456789" })).status, 403);
  assert.ok(!(await page.list()).body.channels.some((channel: Loose) => channel.channelId === "api"));
});

test("the setup shows names and last characters, never a secret's value", async (t) => {
  await fixture();
  const page = await dashboard(t);
  const shown = await page.get(GENERAL);
  assert.equal(shown.status, 200);
  const channel = shown.body.channel as Loose;
  assert.equal(channel.name, "#general");
  assert.equal(channel.personal, false);
  assert.deepEqual(channel.variables.map((item: Loose) => [item.name, item.exposure, item.last4]), [["STRIPE_KEY", "hidden", "WXYZ"]]);
  // Who set it: the stored id and the person's name from the gateway's user records.
  assert.deepEqual(channel.variables.map((item: Loose) => [item.setBy, item.setByName]), [[OTHER, "Other Person"]]);
  assert.deepEqual(channel.mcps.servers.map((item: Loose) => [item.name, item.url, item.authType, item.tokenLast4]), [["linear", "https://mcp.linear.app/mcp", "bearer", "QRST"]]);
  assert.deepEqual(channel.connections.composio, { configured: true, last4: "LMNO", label: "Team account" });
  assert.equal(channel.connections.make.configured, false);
  assert.doesNotMatch(shown.raw, new RegExp(`${SECRET_VALUE}|${MCP_TOKEN}|${SHARED_TOKEN}`), "no value in the answer");
  // Their own direct messages: personal, no shared setup of anybody else.
  const dm = (await page.get(DM)).body.channel as Loose;
  assert.equal(dm.personal, true);
  assert.equal(dm.name, "Your direct messages");
  assert.deepEqual(dm.variables, []);
  // A direct message has no members to choose from.
  assert.deepEqual((await page.get(DM, "/members")).body, { members: [], complete: true, notes: [] });
});

test("a participant adds, replaces and removes a variable; the value never comes back and a write needs the session's token", async (t) => {
  const entries = await fixture();
  const page = await dashboard(t);
  const NEW_VALUE = "pk-rotated-0123456789-ABCD";
  // No token, a wrong token, another origin: nothing is stored.
  for (const headers of [{ "X-CG-CSRF": "" }, { "X-CG-CSRF": "x".repeat(43) }, { Origin: "https://elsewhere.example" }]) {
    const refused = await page.change(GENERAL, { action: "variable.save", name: "API_KEY", value: NEW_VALUE }, headers);
    assert.ok([401, 403].includes(refused.status), JSON.stringify(headers));
  }
  assert.equal((await metaOf(entries.general)).env.API_KEY, undefined);
  const added = await page.change(GENERAL, { action: "variable.save", name: "API_KEY", value: NEW_VALUE });
  assert.equal(added.status, 200, added.raw);
  assert.match(added.body.notice, /^Added API_KEY\./);
  assert.deepEqual(added.body.channel.variables.map((item: Loose) => [item.name, item.exposure, item.last4]).sort(), [["API_KEY", "hidden", "ABCD"], ["STRIPE_KEY", "hidden", "WXYZ"]]);
  assert.deepEqual(added.body.channel.variables.find((item: Loose) => item.name === "API_KEY")?.setByName, "Ana Pop", "the row names who set it");
  assert.doesNotMatch(added.raw, new RegExp(`${NEW_VALUE}|${SECRET_VALUE}`));
  assert.deepEqual(events("channel_env_set").map((event) => [event.name, event.actor, event.via]), [["API_KEY", SLACK, "activity_channels"]]);
  assert.doesNotMatch(JSON.stringify(events("channel_env_set")), new RegExp(NEW_VALUE));
  // A refusal names the field and repeats nothing that was typed as a value.
  const bad = await page.change(GENERAL, { action: "variable.save", name: "LD_PRELOAD", value: NEW_VALUE });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.field, "name");
  assert.doesNotMatch(bad.raw, new RegExp(NEW_VALUE));
  assert.deepEqual(await page.change(GENERAL, { action: "variable.save", name: "EMPTY_ONE", value: "" }).then((answer) => [answer.status, answer.body.field]), [400, "value"]);
  const replaced = await page.change(GENERAL, { action: "variable.save", name: "API_KEY", value: "pk-second-0123456789-EFGH", readable: true });
  assert.match(replaced.body.notice, /^Replaced API_KEY\./);
  assert.equal(replaced.body.channel.variables.find((item: Loose) => item.name === "API_KEY").exposure, "hidden", "a replaced value keeps its type");
  const removed = await page.change(GENERAL, { action: "variable.remove", name: "API_KEY" });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.channel.variables.map((item: Loose) => item.name), ["STRIPE_KEY"]);
  assert.equal((await page.change(GENERAL, { action: "variable.remove", name: "API_KEY" })).status, 400, "it no longer exists");
  assert.equal((await page.change(GENERAL, { action: "nothing.known" })).status, 400);
});

test("a conversation's servers, shared account and catalog connections follow the rule their other doors use", async (t) => {
  const entries = await fixture();
  const page = await dashboard(t);
  // A member who does not manage the conversation changes none of them.
  const server = await page.change(GENERAL, { action: "mcp.remove", name: "linear" });
  assert.equal(server.status, 403);
  assert.match(server.body.error, /manage/);
  assert.equal((await page.change(GENERAL, { action: "mcp.save", name: "notes", url: "https://notes.example.com/mcp", token: "notes-token-0123456789" })).status, 403);
  for (const body of [{ action: "connections.remove", connection: "composio" }, { action: "connections.save", composioToken: "another-token-0123456789" }, { action: "catalog.toggle", key: "x", on: true }]) {
    const refused = await page.change(GENERAL, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.doesNotMatch(refused.raw, /another-token/);
  }
  const before = await metaOf(entries.general);
  assert.equal(before.composioToken, SHARED_TOKEN);
  assert.equal(before.customMcps.length, 1);
  // An organization admin manages it: the server and the shared account go.
  await setUser(SLACK, { approved: true, isAdmin: true, name: "Ana Pop" });
  const asAdmin = await page.get(GENERAL);
  assert.deepEqual(asAdmin.body.channel.can, { manage: true, connections: true, admin: true });
  const removed = await page.change(GENERAL, { action: "mcp.remove", name: "linear" });
  assert.equal(removed.status, 200, removed.raw);
  assert.deepEqual(removed.body.channel.mcps.servers, []);
  const gone = await page.change(GENERAL, { action: "connections.remove", connection: "composio" });
  assert.equal(gone.status, 200, gone.raw);
  assert.equal(gone.body.channel.connections.composio.configured, false);
  const saved = await page.change(GENERAL, { action: "connections.save", composioToken: "fresh-shared-0123456789-UVWX", composioTokenLabel: "New team account" });
  assert.equal(saved.status, 200, saved.raw);
  assert.deepEqual(saved.body.channel.connections.composio, { configured: true, last4: "UVWX", label: "New team account" });
  assert.doesNotMatch(saved.raw, /fresh-shared-0123456789/);
  assert.equal((await metaOf(entries.general)).composioToken, "fresh-shared-0123456789-UVWX");
  // A token too short to be one is refused in the engine's own words, never echoed.
  const short = await page.change(GENERAL, { action: "connections.save", composioToken: "abc" });
  assert.equal(short.status, 400);
  assert.match(short.body.error, /at least six characters/);
});

test("a conversation that shares another's setup is changed there", async (t) => {
  const entries = await fixture({ admin: true });
  const page = await dashboard(t);
  const shown = (await page.get(LINKED)).body.channel as Loose;
  assert.equal(shown.linked, true);
  assert.equal(shown.sharedWith, "general", "named as every other door names it");
  for (const body of [{ action: "variable.save", name: "API_KEY", value: "v-0123456789-zzzz" }, { action: "connections.remove", connection: "composio" }, { action: "mcp.remove", name: "linear" }]) {
    const refused = await page.change(LINKED, body);
    assert.equal(refused.status, 409, JSON.stringify(body));
    assert.match(refused.body.error, /shares the setup of general\b/);
  }
  assert.deepEqual(shown.variables.map((item: Loose) => item.name), ["STRIPE_KEY"], "it shows the setup it shares, by name only");
  assert.deepEqual(Object.keys((await metaOf(entries.general)).env), ["STRIPE_KEY"], "nothing was added there through the other conversation");
  assert.equal((await metaOf(entries.general)).customMcps.length, 1);
  assert.equal((await metaOf(entries.general)).composioToken, SHARED_TOKEN, "the conversation it shares with is untouched");
});

test("the settings layer answers at conversation scope: a participant's default model, a manager's access", async (t) => {
  const entries = await fixture();
  const page = await dashboard(t);
  const runtime = await page.settings(GENERAL, "", { group: "runtime" });
  assert.equal(runtime.status, 200, runtime.raw);
  assert.deepEqual((runtime.body.settings as Loose[]).map((view) => view.key), ["runtime.harness", "runtime.license", "runtime.model", "runtime.effort"]);
  assert.ok((runtime.body.settings as Loose[]).every((view) => view.scope === "channel"));
  const shown = await page.settings(GENERAL, "/shown");
  assert.equal(shown.status, 200);
  assert.ok(shown.body.expected && typeof shown.body.expected === "object");
  // Only the conversation's default is offered here: a thread's own choice is the feed's dialog.
  assert.equal((await page.settings(GENERAL, "", { scope: "thread" })).status, 400);
  const options = await page.settings(GENERAL, "/options", { key: "runtime.model" });
  assert.equal(options.status, 200);
  const model = (options.body.options as Loose[]).find((option) => option.value)?.value as string;
  assert.ok(model, "a model is offered");
  // A write needs the session's token.
  assert.equal((await page.save(GENERAL, { scope: "channel", changes: [{ key: "runtime.model", value: model }] }, { "X-CG-CSRF": "" })).status, 403);
  const saved = await page.save(GENERAL, { scope: "channel", changes: [{ key: "runtime.model", value: model }], expected: shown.body.expected });
  assert.equal(saved.status, 200, saved.raw);
  assert.equal(saved.body.ok, true);
  assert.equal((await metaOf(entries.general)).model, model);
  // The form was filled from fields that have changed since: stale, never a silent overwrite.
  const stale = await page.save(GENERAL, { scope: "channel", changes: [{ key: "runtime.effort", value: "" }], expected: shown.body.expected });
  assert.equal(stale.status, 409, stale.raw);
  // Access is a manager's: a member reads it and is refused the change.
  const access = await page.settings(GENERAL, "", { group: "access" });
  assert.equal(access.status, 200);
  const who = (access.body.settings as Loose[]).find((view) => view.key === "access.who")!;
  assert.equal(who.value, "approved");
  assert.equal(who.editable, false);
  assert.ok(who.reason, "with the reason it cannot be changed");
  const refused = await page.save(GENERAL, { scope: "channel", changes: [{ key: "access.who", value: "admins" }] });
  assert.notEqual(refused.status, 200);
  assert.equal((await metaOf(entries.general)).access, "approved");
  // A direct message has no access settings at all.
  const dm = await page.settings(DM, "", { group: "access" });
  assert.ok(dm.status !== 200 || (dm.body.settings as Loose[]).every((view) => view.editable === false));
});

test("a manager on another chat system names members from that conversation's own roster", async (t) => {
  const entries = await fixture({ manage: "members" });
  const page = await dashboard(t);
  assert.deepEqual((await page.get(TEAMS_CHANNEL)).body.channel.can, { manage: true, connections: true, admin: false }, "as the account the person holds there");
  const members = await page.get(TEAMS_CHANNEL, "/members");
  assert.equal(members.status, 200, members.raw);
  assert.deepEqual((members.body.members as Loose[]).map((member) => [member.id, member.approved, member.admin]),
    [[TEAMS, true, false], [TEAMS_OTHER, true, false], [TEAMS_GUEST, false, false]], "who is a ChannelGate user is the gateway's own record");
  const access = await page.settings(TEAMS_CHANNEL, "", { group: "access" });
  assert.equal((access.body.settings as Loose[]).find((view) => view.key === "access.who")!.editable, true);
  const saved = await page.save(TEAMS_CHANNEL, { scope: "channel", changes: [{ key: "access.who", value: "none" }, { key: "access.namedUsers", value: [TEAMS, TEAMS_OTHER] }] });
  assert.equal(saved.status, 200, saved.raw);
  const meta = await metaOf(entries.teams);
  assert.equal(meta.access, "none");
  assert.deepEqual([...meta.allowedUsers].sort(), [TEAMS, TEAMS_OTHER].sort());
  assert.ok(events("channel_meta_changed").some((event) => event.channel === TEAMS_CHANNEL || event.slug === entries.teams.slug), "the audited write");
  // Someone who is not a ChannelGate user, or not in the conversation, is never named.
  for (const person of [TEAMS_GUEST, "29:stranger"]) {
    const refused = await page.save(TEAMS_CHANNEL, { scope: "channel", changes: [{ key: "access.namedUsers", value: [TEAMS, person] }] });
    assert.notEqual(refused.status, 200, person);
  }
  assert.deepEqual([...(await metaOf(entries.teams)).allowedUsers].sort(), [TEAMS, TEAMS_OTHER].sort());
  // Out of the conversation's roster, the same session reads and changes nothing there.
  roster = [TEAMS_OTHER];
  forgetListMemberships();
  assert.equal((await page.get(TEAMS_CHANNEL)).status, 403);
  assert.equal((await page.save(TEAMS_CHANNEL, { scope: "channel", changes: [{ key: "access.who", value: "approved" }] })).status, 403);
  assert.equal((await metaOf(entries.teams)).access, "none");
});

test("someone who does not manage a conversation gets the names its lists already hold, and nobody's standing", async (t) => {
  const entries = await fixture({ manage: "admins" });
  await saveChannelMeta(entries.teams.slug, { allowedUsers: [TEAMS_OTHER] });
  const page = await dashboard(t);
  assert.equal((await page.get(TEAMS_CHANNEL)).body.channel.can.manage, false);
  const members = await page.get(TEAMS_CHANNEL, "/members");
  assert.equal(members.status, 200, members.raw);
  assert.deepEqual(members.body.members, [{ id: TEAMS_OTHER, name: "Colleague", selectable: true, note: "", approved: false, admin: false }],
    "the named member by name only: no list of everyone, no approval or admin flags");
  assert.deepEqual(members.body.notes, []);
});

test("an account that is no longer approved reads and changes nothing", async (t) => {
  const entries = await fixture();
  const page = await dashboard(t);
  assert.equal((await page.list()).status, 200);
  await setUser(SLACK, { approved: false, isAdmin: false, name: "Ana Pop" });
  assert.notEqual((await page.list()).status, 200);
  assert.notEqual((await page.get(GENERAL)).status, 200);
  assert.notEqual((await page.change(GENERAL, { action: "variable.remove", name: "STRIPE_KEY" })).status, 200);
  assert.ok((await metaOf(entries.general)).env.STRIPE_KEY, "still stored");
});
