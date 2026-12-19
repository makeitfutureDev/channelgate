// The Activity page's thread Settings panel (src/web/activity-thread-settings.ts and
// src/web/activity-settings-panel.ts): one thread's harness, license, model and effort, shown
// and changed through the settings layer. Proven over HTTP against the real Activity router with
// a signed-in Slack account, a linked Microsoft Teams account and a scripted Teams roster: who
// acts is the account the person holds on the conversation's chat system, a person who does not
// take part gets 403 on every route, a write needs the session's own token, a form filled from
// rows that changed is refused as stale, the checks are made again from nothing before the
// write, and one line is posted in the thread. Then the panel itself against a small scripted
// page: what it asks for, what it sends, and that a harness change loads the choices again.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { saveSettings } = await load("../src/config/settings.js");
const { setUser, getUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
const { activityPage } = await load("../src/web/activity-page.js");
const { ACTIVITY_COLUMN_MIN_WIDTHS, activityColumns, validActivityColumnWidths } = await load("../src/web/activity-order.js");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { indexSlackThread } = await load("../src/gateway/slack-threads.js");
const { createSettingsRegistry, defineSetting } = await import("../src/gateway/settings/registry.ts");
const { createSettingsService } = await import("../src/gateway/settings/service.ts");
const { RUNTIME_SETTINGS, RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } = await import("../src/gateway/settings/runtime.ts");
const { threadSettingsBrowser, THREAD_SETTINGS_CSS, THREAD_SETTINGS_HTML } = await import("../src/web/activity-settings-panel.ts");
const fx = await import("./fixtures/settings-fixture.ts");

type Loose = Record<string, any>;
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra" });

const SLACK = "U0PANEL", TEAMS = "29:panel", TEAMS_OTHER = "29:other";
const SLACK_CHANNEL = "CPANEL1", SLACK_THREAD = "100.000001", TEAMS_CHANNEL = "teams:19:panel@thread.tacv2";
const THREAD = "1700000000000", OTHERS_THREAD = "1700000000500";
const UNAVAILABLE = { error: "Activity is unavailable. Open a new dashboard link from your chat with the agent." };
const NO_ROWS = { engine: "", licensePool: "", model: "", effort: "" };

let roster: string[] = [], rosterReads = 0;
const posted: Loose[] = [];
function connectTeams() {
  const connector = { platform: "msteams", ready: () => true, post: async (message: Loose) => { posted.push(message); return { messageId: "1" }; },
    api: { listMembers: async () => { rosterReads++; return roster.map((id) => ({ id })); } } };
  registerTransport("msteams", { getConnector: () => connector });
}

async function fixture({ slackAdmin = false, teamsAdmin = false } = {}) {
  await setUser(SLACK, { approved: true, isAdmin: slackAdmin, name: "Ana Pop" });
  await setUser(TEAMS, { approved: true, isAdmin: teamsAdmin, name: "Ana Pop", platform: "msteams" });
  await setUser(TEAMS_OTHER, { approved: true, isAdmin: false, name: "Other", platform: "msteams" });
  await setActivityIdentities(SLACK, [TEAMS]);
  await upsertChannelEntry(SLACK_CHANNEL, { name: "general", type: "channel" });
  await upsertChannelEntry(TEAMS_CHANNEL, { name: "finance", type: "channel" });
  const slack = await getChannelEntry(SLACK_CHANNEL), teams = await getChannelEntry(TEAMS_CHANNEL);
  for (const entry of [slack, teams]) await saveChannelMeta(entry.slug, { access: "approved" });
  assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: teams.slug, threadKey: THREAD, messageId: THREAD, userId: TEAMS, title: "Budget", opened: true, threaded: true }));
  assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: teams.slug, threadKey: OTHERS_THREAD, messageId: OTHERS_THREAD, userId: TEAMS_OTHER, title: "Theirs", opened: true, threaded: true }));
  assert.ok(indexSlackThread({ channelId: SLACK_CHANNEL, slug: slack.slug, root: { ts: SLACK_THREAD, user: SLACK, text: "Slack thread" }, agentEngaged: true }));
  connectTeams();
  roster = [TEAMS, TEAMS_OTHER];
  return { slack, teams };
}

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_thread_participants", "slack_threads", "thread_overrides", "events", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports(); forgetListMemberships(); resetActivityStateForTests();
  roster = []; rosterReads = 0; posted.length = 0;
});

/** One signed-in dashboard session of the Slack account over HTTP. */
async function dashboard(t: any, options: Loose = {}) {
  let base = "";
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async () => ({ members: [SLACK] }) } };
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base, voiceAvailable: () => false,
    incoming: { start() {}, stop() {} }, readSubscriptions: async () => ({ subscriptions: [] }), ...options }));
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
  const answer = async (response: Response) => ({ status: response.status, body: await response.json().catch(() => ({})) as Loose });
  const at = (channelId: string, thread: string, path = "", query: Loose = {}) =>
    `${base}${url}/api/conversations/${encodeURIComponent(channelId)}/settings${path}?${new URLSearchParams({ ...(thread ? { thread } : {}), ...query })}`;
  return {
    base, url, cookie, csrf, html, at,
    get: async (channelId: string, thread: string, path = "", query: Loose = {}) => answer(await fetch(at(channelId, thread, path, query), { headers: { cookie } })),
    post: async (channelId: string, thread: string, body: unknown, headers: Loose = {}) => answer(await fetch(at(channelId, thread), { method: "POST",
      headers: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf, ...headers }, body: JSON.stringify(body) })),
  };
}
const changed = () => fx.events("thread_setting_changed");
// The conversation's own settings beside its runtime default: posture, access, the approved
// harnesses, its folders and its agent-directory profile (this dialog draws only the runtime four).
const CONVERSATION_ONLY = ["posture.mode", "posture.auto", "posture.lean", "posture.network", "posture.skillSwap",
  "access.who", "access.managePolicy", "access.managers", "access.namedUsers", "access.excluded", "policy.approvedHarnesses",
  "workspace.workDir", "workspace.extraFolders", "workspace.driveFolder", "directory.description", "directory.examples", "directory.hidden"].map((key) => `channel:${key}`);
const keysOf = (body: Loose): string[] => (body.settings as Loose[]).map((view) => `${view.scope}:${view.key}`);

test("a person reads and changes a thread on another chat system as the account they hold there", async (t) => {
  const { teams } = await fixture();
  const web = await dashboard(t);

  const shown = await web.get(TEAMS_CHANNEL, THREAD, "/shown");
  assert.deepEqual([shown.status, shown.body], [200, { expected: NO_ROWS }]);
  const listed = await web.get(TEAMS_CHANNEL, THREAD, "", { scope: "thread" });
  assert.equal(listed.status, 200);
  assert.deepEqual(keysOf(listed.body), [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT].map((key) => `thread:${key}`));
  const model = listed.body.settings.find((view: Loose) => view.key === RUNTIME_MODEL);
  assert.deepEqual([model.value, model.effective, model.inheritedFrom, model.editable], ["", "sonnet", "gateway", true]);
  // Each view says which values this person may choose (`accepts`): every model of the list for
  // a participant; a list of licenses is not judged value by value.
  assert.ok(model.accepts.length > 1, JSON.stringify(model.accepts));
  assert.deepEqual(model.accepts, model.options.map((option: Loose) => option.value));
  assert.equal(listed.body.settings.find((view: Loose) => view.key === RUNTIME_LICENSE).accepts, null);
  // Without a scope the page is shown both: the thread's four and the conversation's default,
  // then the conversation's posture, access and approved harnesses (src/gateway/settings/).
  const everything = (await web.get(TEAMS_CHANNEL, THREAD)).body;
  assert.deepEqual(keysOf(everything), [...keysOf(listed.body), ...keysOf(listed.body).map((key) => key.replace("thread:", "channel:")), ...CONVERSATION_ONLY]);
  // A member of a shared conversation may choose no mode and no network: the stored mode is
  // listed alone, locked, beside the reason.
  const conversation = Object.fromEntries((everything.settings as Loose[]).filter((view) => view.scope === "channel").map((view) => [view.key, view]));
  assert.deepEqual([conversation["posture.mode"].accepts, conversation["posture.mode"].options.map((option: Loose) => [option.value, option.locked]), conversation["posture.mode"].editable],
    [[], [[conversation["posture.mode"].value, true]], false]);
  assert.deepEqual([conversation["posture.network"].accepts, conversation["posture.network"].editable], [[], false]);
  const options = await web.get(TEAMS_CHANNEL, THREAD, "/options", { scope: "thread", key: RUNTIME_MODEL, draft: JSON.stringify({ [RUNTIME_HARNESS]: "codex" }) });
  assert.equal(options.status, 200);
  assert.ok(options.body.options.some((option: Loose) => option.value === "gpt-6.1-terra"), JSON.stringify(options.body));
  assert.deepEqual([changed().length, posted.length], [0, 0], "a read writes and posts nothing");

  const saved = await web.post(TEAMS_CHANNEL, THREAD, { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }], expected: NO_ROWS });
  assert.deepEqual([saved.status, saved.body.ok, saved.body.changed.map((outcome: Loose) => [outcome.key, outcome.from, outcome.to])], [200, true, [[RUNTIME_EFFORT, "", "high"]]]);
  assert.deepEqual(fx.threadRows(teams.slug, THREAD), { effort: "high" });
  // The audit row names the Teams account (never the signed-in Slack one), the door and the thread.
  const rows = changed();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].channel, rows[0].author, rows[0].slug, rows[0].data.thread, rows[0].data.door, rows[0].data.source, rows[0].data.changed],
    [TEAMS_CHANNEL, TEAMS, teams.slug, THREAD, "activity", "activity", [{ key: RUNTIME_EFFORT, from: "", to: "high" }]]);
  // One line in the thread, because the people there do not see this page.
  assert.equal(posted.length, 1);
  assert.match(JSON.stringify(posted[0]), /Settings changed for this session: Effort is now high\./);
  assert.deepEqual((await web.get(TEAMS_CHANNEL, THREAD, "/shown")).body, { expected: { ...NO_ROWS, effort: "high" } });

  // The same value again is no change: no row, no line.
  const again = await web.post(TEAMS_CHANNEL, THREAD, { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }], expected: { ...NO_ROWS, effort: "high" } });
  assert.deepEqual([again.status, again.body.ok, again.body.changed, changed().length, posted.length], [200, true, [], 1, 1]);

  // A person's own settings are not this page's: neither listed, read nor changed here, and never said in the thread.
  assert.equal((await web.get(TEAMS_CHANNEL, THREAD, "", { scope: "person" })).status, 400);
  assert.equal((await web.get(TEAMS_CHANNEL, THREAD)).body.settings.some((view: Loose) => view.scope === "person"), false);
  const own = await web.post(TEAMS_CHANNEL, THREAD, { scope: "person", changes: [{ key: "personal.voice.instructions", value: "my private prompt" }] });
  assert.equal(own.status, 400);
  assert.equal(posted.length, 1);
  assert.equal(JSON.stringify(await getUser(TEAMS)).includes("my private prompt"), false);
});

test("the signed-in account's own chat system: a Slack thread is changed as that account", async (t) => {
  const { slack } = await fixture();
  const web = await dashboard(t);
  assert.deepEqual((await web.get(SLACK_CHANNEL, SLACK_THREAD, "/shown")).body, { expected: NO_ROWS });
  const saved = await web.post(SLACK_CHANNEL, SLACK_THREAD, { scope: "thread", changes: [{ key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_MODEL, value: "gpt-6.1-terra" }], expected: NO_ROWS });
  assert.deepEqual([saved.status, saved.body.ok], [200, true], JSON.stringify(saved.body));
  assert.deepEqual(fx.threadRows(slack.slug, SLACK_THREAD), { engine: "codex", model: "gpt-6.1-terra" });
  const rows = changed();
  assert.deepEqual([rows.length, rows[0].author, rows[0].data.door, rows[0].data.thread], [1, SLACK, "activity", SLACK_THREAD]);
});

test("a form filled from rows that changed since is refused as stale and overwrites nothing", async (t) => {
  const { teams } = await fixture();
  const web = await dashboard(t);
  const filled = (await web.get(TEAMS_CHANNEL, THREAD, "/shown")).body.expected;
  // Somebody changes the thread in chat while the form is open.
  assert.equal((await web.post(TEAMS_CHANNEL, THREAD, { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "low" }], expected: filled })).status, 200);
  const stale = await web.post(TEAMS_CHANNEL, THREAD, { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }], expected: filled });
  assert.deepEqual([stale.status, stale.body.ok, stale.body.refusal.code], [409, false, "stale"]);
  assert.deepEqual(fx.threadRows(teams.slug, THREAD), { effort: "low" });
  assert.equal(changed().length, 1);
  // Filled again, the same change goes through.
  const fresh = (await web.get(TEAMS_CHANNEL, THREAD, "/shown")).body.expected;
  assert.equal((await web.post(TEAMS_CHANNEL, THREAD, { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }], expected: fresh })).status, 200);
  assert.deepEqual(fx.threadRows(teams.slug, THREAD), { effort: "high" });
});

test("only somebody who takes part in the thread, through an account of their own, gets anything", async (t) => {
  const { teams } = await fixture();
  const web = await dashboard(t);
  const body = { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }] };
  const everyRoute = async (channelId: string, thread: string, status: number, state: string) => {
    for (const [path, query] of [["", { scope: "thread" }], ["/options", { scope: "thread", key: RUNTIME_MODEL }], ["/shown", {}]] as [string, Loose][]) {
      assert.deepEqual(await web.get(channelId, thread, path, query), { status, body: UNAVAILABLE }, `${state}: GET ${path || "/"}`);
    }
    assert.deepEqual(await web.post(channelId, thread, body), { status, body: UNAVAILABLE }, `${state}: POST`);
  };
  // A thread of the same conversation the person never wrote in.
  await everyRoute(TEAMS_CHANNEL, OTHERS_THREAD, 403, "another person's thread");
  await everyRoute(TEAMS_CHANNEL, "1700000000999", 403, "a thread that does not exist");
  await everyRoute("teams:19:nowhere@thread.tacv2", THREAD, 403, "a conversation that does not exist");
  await everyRoute(SLACK_CHANNEL, THREAD, 403, "another conversation's thread key");
  // Off the conversation's roster, without a linked account, and while the chat system is down.
  const refusals: [string, () => Promise<void> | void][] = [
    ["not a member", () => { roster = [TEAMS_OTHER]; }],
    ["no linked account", async () => { roster = [TEAMS, TEAMS_OTHER]; await setActivityIdentities(SLACK, []); }],
    ["chat system disconnected", async () => { await setActivityIdentities(SLACK, [TEAMS]); resetTransports(); }],
  ];
  for (const [state, arrange] of refusals) {
    await arrange();
    forgetListMemberships();
    await everyRoute(TEAMS_CHANNEL, THREAD, 403, state);
  }
  assert.deepEqual([fx.threadRows(teams.slug, THREAD), fx.threadRows(teams.slug, OTHERS_THREAD), changed().length, posted.length], [{}, {}, 0, 0]);
  // Back on the roster the same requests answer.
  connectTeams(); roster = [TEAMS]; forgetListMemberships();
  assert.equal((await web.get(TEAMS_CHANNEL, THREAD, "", { scope: "thread" })).status, 200);
});

test("a write needs the session's own token and origin; every route needs the session and a thread", async (t) => {
  const { teams } = await fixture();
  const web = await dashboard(t);
  const body = { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }] };
  assert.deepEqual(await web.post(TEAMS_CHANNEL, THREAD, body, { "X-CG-CSRF": "" }), { status: 403, body: UNAVAILABLE });
  assert.deepEqual(await web.post(TEAMS_CHANNEL, THREAD, body, { "X-CG-CSRF": "x".repeat(web.csrf.length) }), { status: 403, body: UNAVAILABLE });
  assert.deepEqual(await web.post(TEAMS_CHANNEL, THREAD, body, { Origin: "https://elsewhere.example" }), { status: 403, body: UNAVAILABLE });
  assert.deepEqual(await web.post(TEAMS_CHANNEL, THREAD, body, { cookie: "" }), { status: 401, body: UNAVAILABLE });
  const anonymous = await fetch(web.at(TEAMS_CHANNEL, THREAD, "", { scope: "thread" }));
  assert.equal(anonymous.status, 401);
  // No thread, or more than one: nothing in a request may leave the thread open.
  assert.equal((await web.get(TEAMS_CHANNEL, "", "", { scope: "thread" })).status, 400);
  assert.equal((await fetch(`${web.at(TEAMS_CHANNEL, THREAD)}&thread=${OTHERS_THREAD}`, { headers: { cookie: web.cookie } })).status, 400);
  assert.equal((await web.post(TEAMS_CHANNEL, "", body)).status, 400);
  // The stored rows are read only: nothing is written to that route.
  assert.notEqual((await fetch(web.at(TEAMS_CHANNEL, THREAD, "/shown"), { method: "POST", headers: { cookie: web.cookie, Origin: web.base, "Content-Type": "application/json", "X-CG-CSRF": web.csrf }, body: "{}" })).status, 200);
  assert.deepEqual([fx.threadRows(teams.slug, THREAD), changed().length], [{}, 0]);
});

test("the page changes the conversation's default too, under the same rule as every door: whoever takes part, manager or not", async (t) => {
  const { teams } = await fixture();
  // Only organization admins manage this conversation; the person is a member of it.
  await saveChannelMeta(teams.slug, { access: "approved", manageAccess: "admins" });
  const web = await dashboard(t);
  const stored = async () => { const meta = await getChannelMetaOf(teams.slug); return { engine: meta.engine || "", licensePool: meta.licensePool || "", model: meta.model || "", effort: meta.effort || "" }; };
  // What the form is filled from, and what it sends back: the conversation's own four fields.
  const shown = await web.get(TEAMS_CHANNEL, THREAD, "/shown", { scope: "channel" });
  assert.deepEqual([shown.status, shown.body], [200, { expected: NO_ROWS }]);
  assert.deepEqual(keysOf((await web.get(TEAMS_CHANNEL, THREAD, "", { scope: "channel" })).body), [...[RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT].map((key) => `channel:${key}`), ...CONVERSATION_ONLY]);
  const saved = await web.post(TEAMS_CHANNEL, THREAD, { scope: "channel", changes: [{ key: RUNTIME_EFFORT, value: "high" }], expected: shown.body.expected });
  assert.deepEqual([saved.status, saved.body.ok, saved.body.changed.map((outcome: Loose) => [outcome.key, outcome.scope, outcome.to])], [200, true, [[RUNTIME_EFFORT, "channel", "high"]]]);
  assert.deepEqual(await stored(), { ...NO_ROWS, effort: "high" });
  // One audited write as the account the person holds there, and one line in the thread the page was opened on.
  assert.deepEqual(fx.events("channel_meta_changed").map((row: Loose) => [row.author, row.data.source, row.data.changes.effort]), [[TEAMS, "activity", { from: null, to: "high" }]]);
  assert.deepEqual(posted.map((message) => [message.conversationId, message.threadKey, message.text]), [[TEAMS_CHANNEL, THREAD, "Settings changed for this conversation: Effort is now high."]]);
  // A form filled before that change is refused as stale and overwrites nothing.
  const stale = await web.post(TEAMS_CHANNEL, THREAD, { scope: "channel", changes: [{ key: RUNTIME_EFFORT, value: "low" }], expected: shown.body.expected });
  assert.deepEqual([stale.status, stale.body.refusal?.code, (await stored()).effort], [409, "stale", "high"]);

  const refused = async (body: unknown) => { const answer = await web.post(TEAMS_CHANNEL, THREAD, body); return [answer.status, answer.body.ok, answer.body.refusal?.code]; };
  assert.deepEqual(await refused({ scope: "thread", changes: [{ key: "runtime.speed", value: "fast" }] }), [400, false, "unknown"]);
  assert.deepEqual(await refused({ scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "no-such-level" }] }), [400, false, "invalid"]);
  assert.deepEqual(await refused({ scope: "channel", changes: [{ key: RUNTIME_EFFORT, value: "no-such-level" }] }), [400, false, "invalid"]);
  // The conversation's default is reached through a thread the person takes part in, like the thread itself.
  const others = await web.post(TEAMS_CHANNEL, OTHERS_THREAD, { scope: "channel", changes: [{ key: RUNTIME_EFFORT, value: "low" }] });
  assert.deepEqual([others.status, (await stored()).effort], [403, "high"]);
  assert.deepEqual([fx.threadRows(teams.slug, THREAD), changed().length], [{}, 0]);
});
const getChannelMetaOf = async (slug: string): Promise<Loose> => (await load("../src/config/store.js")).getChannelMeta(slug);

test("the rank that decides is the linked account's on the conversation's chat system, never the signed-in one's", async (t) => {
  const WHY_ADMIN = /organization admin/i;
  const guarded = defineSetting<boolean>({
    key: "test.guarded", group: "policy", scopes: ["thread"], label: "Guarded", description: "A switch only an organization admin moves.", kind: "toggle", writer: "policy",
    authority: () => "admin", readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", voice: "open", tool: "open" },
    read: async () => ({ value: false, effective: false, inheritedFrom: null }),
    parse: (raw) => raw === true,
  });
  const settingsService = createSettingsService(createSettingsRegistry([...RUNTIME_SETTINGS, guarded]));
  const view = async (web: Awaited<ReturnType<typeof dashboard>>) => (await web.get(TEAMS_CHANNEL, THREAD, "", { scope: "thread" })).body.settings.find((item: Loose) => item.key === "test.guarded");

  // An organization admin on Slack whose Teams account is an ordinary member.
  await fixture({ slackAdmin: true, teamsAdmin: false });
  let web = await dashboard(t, { settingsService });
  const asMember = await view(web);
  assert.equal(asMember.editable, false);
  assert.match(asMember.reason, WHY_ADMIN);
  const refused = await web.post(TEAMS_CHANNEL, THREAD, { scope: "thread", changes: [{ key: "test.guarded", value: true }] });
  assert.deepEqual([refused.status, refused.body.ok, refused.body.refusal.code], [403, false, "authority"]);

  // An ordinary member on Slack whose Teams account is an organization admin.
  await setUser(SLACK, { isAdmin: false });
  await setUser(TEAMS, { isAdmin: true });
  forgetListMemberships();
  web = await dashboard(t, { settingsService });
  assert.equal((await view(web)).editable, true);
});

test("the page's own checks are made again, from nothing, when the service asks before it writes", async (t) => {
  await fixture();
  const seen: Loose = {};
  // A service that asks for admission the way the layer does: when it prepares, and again at the write.
  const settingsService = {
    describeSettings: async () => [], settingOptions: async () => [],
    async changeSettings(_request: unknown, door: Loose) {
      seen.actor = door.actor; seen.door = [door.door, door.source, door.surface, door.announce, door.lane ?? null];
      const before = rosterReads;
      await door.admission();
      seen.firstReads = rosterReads - before;
      await seen.between?.();
      try { await door.admission(); seen.second = "passed"; } catch (error) { seen.second = (error as Error).message; return { ok: false, refusal: { code: "authority", text: (error as Error).message } }; }
      seen.secondReads = rosterReads - before;
      return { ok: true, changed: [], notes: [] };
    },
  };
  const web = await dashboard(t, { settingsService });
  const body = { scope: "thread", changes: [{ key: RUNTIME_EFFORT, value: "high" }] };

  assert.equal((await web.post(TEAMS_CHANNEL, THREAD, body)).status, 200);
  assert.deepEqual(seen.actor, { accountId: TEAMS, principal: "person", trusted: true });
  // Private, announced, and no lane: a change is accepted while the thread works.
  assert.deepEqual(seen.door, ["activity", "activity", "private", true, null]);
  assert.equal(seen.firstReads, 0, "the request's own proof, made a moment ago, is not made twice");
  assert.ok(seen.secondReads > 0, "the check before the write reads the roster again");

  // Removed from the conversation between the two.
  seen.between = () => { roster = [TEAMS_OTHER]; forgetListMemberships(); };
  const removed = await web.post(TEAMS_CHANNEL, THREAD, body);
  assert.deepEqual([removed.status, removed.body], [403, { ok: false, refusal: { code: "authority", text: "You no longer have access to this thread." } }]);
  // The link to the Teams account removed between the two.
  roster = [TEAMS, TEAMS_OTHER]; forgetListMemberships();
  seen.between = async () => { await setActivityIdentities(SLACK, []); };
  assert.equal((await web.post(TEAMS_CHANNEL, THREAD, body)).body.refusal.text, "You no longer have access to this thread.");
  // The session ended between the two.
  await setActivityIdentities(SLACK, [TEAMS]);
  seen.between = () => { resetActivityStateForTests(); };
  assert.equal((await web.post(TEAMS_CHANNEL, THREAD, body)).body.refusal.text, "You no longer have access to this thread.");
});

// ── The panel in the page ─────────────────────────────────────────────────────────────────────
class Node {
  tag: string; children: Node[] = []; listeners: Record<string, (event?: unknown) => void> = {}; attrs: Record<string, string> = {};
  className = ""; id = ""; text = ""; value = ""; disabled = false; open = false;
  constructor(tag: string) { this.tag = tag; }
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
  append(...items: Node[]) { this.children.push(...items); }
  replaceChildren(...items: Node[]) { this.children = [...items]; }
  setAttribute(name: string, value: string) { this.attrs[name] = String(value); }
  addEventListener(type: string, listener: (event?: unknown) => void) { this.listeners[type] = listener; }
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.close?.(); }
}
const settle = async () => { for (let turn = 0; turn < 12; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const view = (key: string, label: string, value: unknown, effective: unknown, options: Loose[] | null, extra: Loose = {}) =>
  ({ key, scope: "thread", label, value, effective, inheritedFrom: (Array.isArray(value) ? value.length : value) ? null : "channel", options, editable: true, reason: "", ...extra });
const CLAUDE_MODELS = [{ value: "sonnet", label: "Sonnet" }, { value: "opus", label: "Opus" }], CODEX_MODELS = [{ value: "gpt-6.1-terra", label: "GPT-6 Sol" }];
const HARNESSES = [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }];
const LEVELS = ["low", "medium", "high"].map((value) => ({ value, label: value }));

/** The panel over a scripted server: `server` answers each request the panel makes. */
function panel(server: (request: { method: string; path: string; query: Loose; body: Loose | null }) => { status?: number; data: unknown }) {
  const ids = ["thread-settings-dialog", "thread-settings-form", "thread-settings-thread", "thread-settings-status", "thread-settings-error", "thread-settings-save", "thread-settings-cancel", "thread-settings-scope", "thread-settings-copy"];
  const elements = Object.fromEntries(ids.map((id) => [id, new Node(id.endsWith("dialog") ? "dialog" : "div")]));
  const requests: { method: string; path: string; query: Loose; body: Loose | null; headers: Loose }[] = [];
  const browser = {
    document: { getElementById: (id: string) => elements[id], createElement: (tag: string) => new Node(tag) },
    fetch: async (url: string, options: Loose = {}) => {
      const parsed = new URL(url, "https://gateway.example");
      const request = { method: options.method || "GET", path: parsed.pathname, query: Object.fromEntries(parsed.searchParams), body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} };
      requests.push(request);
      const answer = server(request);
      return { status: answer.status || 200, json: async () => answer.data };
    },
  };
  const ui = threadSettingsBrowser({ base: "/activity/session", csrf: "token-1" }, browser)!;
  const rows = () => elements["thread-settings-form"].children.map((row) => {
    const select = row.children.find((child) => child.tag === "select")!;
    return { label: row.children[0].textContent, select, options: select.children.map((option) => [option.value, option.textContent]), hint: row.children.find((child) => child.tag === "p")?.textContent || "" };
  });
  const row = (label: string) => rows().find((item) => item.label === label)!;
  const pick = async (label: string, value: string) => { const { select } = row(label); select.value = value; select.listeners.change(); await settle(); };
  return { ui, elements, requests, rows, row, pick, save: elements["thread-settings-save"], status: () => elements["thread-settings-status"].textContent, problem: () => elements["thread-settings-error"].textContent };
}
const BASE = `/activity/session/api/conversations/${encodeURIComponent(TEAMS_CHANNEL)}/settings`;

test("the panel shows what the thread runs on, where an inherited value comes from, and no license row for a single license", async () => {
  const p = panel(({ path }) => (path.endsWith("/shown") ? { data: { expected: NO_ROWS } } : { data: { settings: [
    view(RUNTIME_HARNESS, "Harness", "", "claude", HARNESSES), view(RUNTIME_LICENSE, "License", [], ["claude"], []),
    view(RUNTIME_MODEL, "Model", "opus", "opus", CLAUDE_MODELS), view(RUNTIME_EFFORT, "Effort", "", "", LEVELS, { editable: false, reason: "Only a person in this thread can change it." }),
  ] } }));
  await p.ui.open({ channelId: TEAMS_CHANNEL, threadTs: THREAD, title: "Budget" });
  assert.equal(p.elements["thread-settings-dialog"].open, true);
  assert.equal(p.elements["thread-settings-thread"].textContent, "Budget");
  // The stored rows are read before the views, and both name the thread.
  assert.deepEqual(p.requests.map((request) => [request.method, request.path, request.query]), [["GET", `${BASE}/shown`, { thread: THREAD, scope: "thread" }], ["GET", BASE, { thread: THREAD, scope: "thread" }]]);
  assert.deepEqual(p.rows().map((item) => item.label), ["Harness", "Model", "Effort"]);
  assert.deepEqual(p.row("Harness").options, [["", "Default: Claude Code (from the conversation)"], ["claude", "Claude Code"], ["codex", "Codex"]]);
  assert.deepEqual([p.row("Model").select.value, p.row("Model").hint, p.row("Model").options[0]], ["opus", "This thread's own choice.", ["", "Default (follow the conversation)"]]);
  assert.deepEqual([p.row("Effort").select.disabled, p.row("Effort").hint], [true, "Only a person in this thread can change it."]);
  assert.equal(p.save.disabled, true, "nothing was moved yet");
});

test("the panel's Change choice shows the conversation's default: read, offered and saved at conversation scope, in its own words", async () => {
  const channelView = (key: string, label: string, value: unknown, effective: unknown, options: Loose[] | null) => ({ ...view(key, label, value, effective, options), scope: "channel", inheritedFrom: value ? null : "gateway" });
  const p = panel(({ method, path, query, body }) => {
    if (path.endsWith("/shown")) return { data: { expected: query.scope === "channel" ? { ...NO_ROWS, effort: "low" } : NO_ROWS } };
    if (method === "POST") return { data: { ok: true, changed: [{ said: "Effort: high" }], notes: [`asked at ${body!.scope}`] } };
    return { data: { settings: query.scope === "channel"
      ? [channelView(RUNTIME_HARNESS, "Harness", "", "claude", HARNESSES), channelView(RUNTIME_EFFORT, "Effort", "low", "low", LEVELS)]
      : [view(RUNTIME_HARNESS, "Harness", "", "claude", HARNESSES), view(RUNTIME_EFFORT, "Effort", "", "low", LEVELS)] } };
  });
  await p.ui.open({ channelId: TEAMS_CHANNEL, threadTs: THREAD, title: "Budget" });
  assert.match(p.elements["thread-settings-copy"].textContent, /^What this thread runs on\./);
  assert.equal(p.elements["thread-settings-scope"].value, "thread");

  const scope = p.elements["thread-settings-scope"];
  scope.value = "channel"; scope.listeners.change(); await settle();
  assert.match(p.elements["thread-settings-copy"].textContent, /^What every thread of this conversation runs on unless it has a choice of its own\./);
  assert.deepEqual(p.requests.slice(2).map((request) => [request.method, request.path, request.query]), [["GET", `${BASE}/shown`, { thread: THREAD, scope: "channel" }], ["GET", BASE, { thread: THREAD, scope: "channel" }]]);
  assert.deepEqual(p.row("Harness").options[0], ["", "Default: Claude Code (from the gateway default)"]);
  assert.deepEqual([p.row("Effort").select.value, p.row("Effort").hint], ["low", "This conversation's own default."]);

  await p.pick("Effort", "high");
  p.save.listeners.click(); await settle();
  const sent = p.requests.find((request) => request.method === "POST")!;
  assert.deepEqual([sent.query, sent.body], [{ thread: THREAD }, { scope: "channel", changes: [{ key: RUNTIME_EFFORT, value: "high" }], expected: { ...NO_ROWS, effort: "low" } }]);
  assert.equal(p.status(), "Saved. Effort: high. asked at channel It applies from the next message. Another thread with a choice of its own keeps it.");
  // Back to the thread: its own values, nothing carried over.
  scope.value = "thread"; scope.listeners.change(); await settle();
  assert.deepEqual([p.row("Effort").select.value, p.row("Effort").options[0], p.save.disabled], ["", ["", "Default: low (from the conversation)"], true]);
});

test("choosing another harness loads the license, model and effort choices again and drops what no longer fits", async () => {
  const licenses = [{ value: "any", label: "Any license" }, { value: "codex-lic-00000001", label: "Work" }, { value: "codex-lic-00000002", label: "Spare" }];
  const p = panel(({ method, path, query, body }) => {
    if (path.endsWith("/shown")) return { data: { expected: { ...NO_ROWS, model: "opus", effort: "high" } } };
    if (path.endsWith("/options")) return { data: { options: query.key === RUNTIME_LICENSE ? licenses : query.key === RUNTIME_MODEL ? CODEX_MODELS : [{ value: "low", label: "low" }] } };
    if (method === "POST") return { data: { ok: true, changed: [{ said: "Harness: codex" }, { said: "Model: default" }, { said: "Effort: default" }], notes: [], sent: body } };
    return { data: { settings: [view(RUNTIME_HARNESS, "Harness", "", "claude", HARNESSES), view(RUNTIME_LICENSE, "License", [], ["claude"], []),
      view(RUNTIME_MODEL, "Model", "opus", "opus", CLAUDE_MODELS), view(RUNTIME_EFFORT, "Effort", "high", "high", LEVELS)] } };
  });
  await p.ui.open({ channelId: TEAMS_CHANNEL, threadTs: THREAD });
  p.requests.length = 0;
  await p.pick("Harness", "codex");
  // Three reads, each with the form's values so far.
  assert.deepEqual(p.requests.map((request) => [request.path, request.query.key, request.query.scope, request.query.thread, JSON.parse(request.query.draft)]).sort(), [RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT].map((key) =>
    [`${BASE}/options`, key, "thread", THREAD, { [RUNTIME_HARNESS]: "codex", [RUNTIME_MODEL]: "opus", [RUNTIME_EFFORT]: "high" }]).sort());
  assert.deepEqual(p.rows().map((item) => item.label), ["Harness", "License", "Model", "Effort"]);
  assert.deepEqual(p.row("License").options, [["", "The harness's usual license"], ...licenses.map((item) => [item.value, item.label])]);
  assert.deepEqual(p.row("Model").options.slice(1), [["gpt-6.1-terra", "GPT-6 Sol"]]);
  // The Claude model and an effort the new list does not offer went back to the default.
  assert.deepEqual([p.row("Model").select.value, p.row("Effort").select.value, p.save.disabled], ["", "", false]);

  // A license of the new harness loads the model and effort lists again, under that license.
  p.requests.length = 0;
  await p.pick("License", "codex-lic-00000002");
  assert.deepEqual(p.requests.map((request) => [request.query.key, JSON.parse(request.query.draft)]).sort(), [RUNTIME_MODEL, RUNTIME_EFFORT].map((key) =>
    [key, { [RUNTIME_HARNESS]: "codex", [RUNTIME_LICENSE]: ["codex-lic-00000002"] }]).sort());

  // Save sends exactly what was moved, with the rows the form was filled from and the session's token.
  p.requests.length = 0;
  p.save.listeners.click();
  await settle();
  const write = p.requests[0];
  assert.deepEqual([write.method, write.path, write.query, write.headers["X-CG-CSRF"]], ["POST", BASE, { thread: THREAD }, "token-1"]);
  assert.deepEqual(write.body, { scope: "thread", expected: { ...NO_ROWS, model: "opus", effort: "high" }, changes: [
    { key: RUNTIME_HARNESS, value: "codex" }, { key: RUNTIME_LICENSE, value: ["codex-lic-00000002"] }, { key: RUNTIME_MODEL, value: "" }, { key: RUNTIME_EFFORT, value: "" }] });
  assert.equal(p.status(), "Saved. Harness: codex; Model: default; Effort: default. It applies from the next message in this thread.");
  // The form is filled again from the server after a save.
  assert.deepEqual(p.requests.slice(1).map((request) => request.path), [`${BASE}/shown`, BASE]);
});

test("back on the thread's own harness its own license is selected again, and an inherited value is named only under the harness it belongs to", async () => {
  const licenses = [{ value: "any", label: "Any license" }, { value: "codex-lic-00000001", label: "Work" }, { value: "codex-lic-00000002", label: "Spare" }];
  const own = ["codex-lic-00000001", "codex-lic-00000002"];
  const sent: Loose[] = [];
  const p = panel(({ method, path, query, body }) => {
    if (path.endsWith("/shown")) return { data: { expected: { engine: own[0], licensePool: own.join(","), model: "gpt-6.1-terra", effort: "" } } };
    if (path.endsWith("/options")) {
      const codex = JSON.parse(query.draft)[RUNTIME_HARNESS] === "codex";
      return { data: { options: query.key === RUNTIME_LICENSE ? (codex ? licenses : []) : query.key === RUNTIME_MODEL ? (codex ? CODEX_MODELS : CLAUDE_MODELS) : LEVELS } };
    }
    if (method === "POST") { sent.push(body!); return { data: { ok: true, changed: [{ said: "Model: default" }], notes: [] } }; }
    return { data: { settings: [view(RUNTIME_HARNESS, "Harness", "codex", "codex", HARNESSES), view(RUNTIME_LICENSE, "License", own, own, licenses),
      view(RUNTIME_MODEL, "Model", "gpt-6.1-terra", "gpt-6.1-terra", CODEX_MODELS), view(RUNTIME_EFFORT, "Effort", "", "high", LEVELS)] } };
  });
  /** Every select shows one of its own options: none is left showing nothing. */
  const allShown = () => p.rows().every((item) => item.options.some(([value]) => value === item.select.value));
  await p.ui.open({ channelId: TEAMS_CHANNEL, threadTs: THREAD });
  // A license with others to move to is not one option of the list: it stays selectable as the current one.
  assert.deepEqual([p.row("License").select.value, p.row("License").options.at(-1)], [own.join(","), [own.join(","), "Work, Spare (current)"]]);
  assert.equal(p.row("Effort").options[0][1], "Default: high (from the conversation)");
  assert.equal(allShown(), true);

  await p.pick("Harness", "claude");
  assert.deepEqual(p.rows().map((item) => item.label), ["Harness", "Model", "Effort"], "one Claude Code license: no license to choose");
  // The conversation's effort was the Codex thread's: under Claude Code the default is not named as it.
  assert.deepEqual([p.row("Model").options[0], p.row("Effort").options[0]], [["", "Default for Claude Code"], ["", "Default for Claude Code"]]);
  assert.equal(allShown(), true);

  p.requests.length = 0;
  await p.pick("Harness", "codex");
  // The model and effort lists were read under the thread's own license.
  assert.deepEqual(p.requests.map((request) => JSON.parse(request.query.draft)[RUNTIME_LICENSE]), [own, own, own]);
  const license = p.row("License");
  assert.equal(license.select.value, own.join(","));
  assert.equal(allShown(), true, JSON.stringify(p.rows().map((item) => [item.label, item.select.value, item.options])));
  assert.equal(p.row("Effort").options[0][1], "Default: high (from the conversation)");
  // What leaving the harness dropped stays dropped (the model); the license is no change at all.
  p.save.listeners.click();
  await settle();
  assert.deepEqual(sent[0].changes, [{ key: RUNTIME_MODEL, value: "" }]);
});

test("a thread taken off its own harness sends no license and locks what depends on the harness", async () => {
  const sent: Loose[] = [];
  const p = panel(({ method, path, body }) => {
    if (path.endsWith("/shown")) return { data: { expected: { engine: "codex", licensePool: "", model: "gpt-6.1-terra", effort: "" } } };
    if (method === "POST") { sent.push(body!); return { data: { ok: true, changed: [{ said: "Harness: default" }], notes: [] } }; }
    return { data: { settings: [view(RUNTIME_HARNESS, "Harness", "codex", "codex", HARNESSES), view(RUNTIME_LICENSE, "License", ["codex"], ["codex"], []),
      view(RUNTIME_MODEL, "Model", "gpt-6.1-terra", "gpt-6.1-terra", CODEX_MODELS), view(RUNTIME_EFFORT, "Effort", "", "", LEVELS)] } };
  });
  await p.ui.open({ channelId: TEAMS_CHANNEL, threadTs: THREAD });
  p.requests.length = 0;
  await p.pick("Harness", "");
  assert.deepEqual(p.requests, [], "which harness the conversation runs on is not asked: it is known once saved");
  assert.deepEqual([p.row("Model").select.value, p.row("Model").select.disabled, p.row("Model").hint], ["", true, "Follows the conversation once saved. Choose one for this thread after saving."]);
  p.save.listeners.click();
  await settle();
  assert.deepEqual(sent[0].changes, [{ key: RUNTIME_HARNESS, value: "" }, { key: RUNTIME_MODEL, value: "" }]);
});

test("a stale save fills the form again and says so; a refusal is shown in the server's words; lost access says how to get back", async () => {
  let answer: { status: number; data: unknown } = { status: 409, data: { ok: false, refusal: { code: "stale", text: "Thread settings changed. Reopen General before applying your changes." } } };
  let effort = "";
  const p = panel(({ method, path }) => {
    if (path.endsWith("/shown")) return { data: { expected: { ...NO_ROWS, effort } } };
    if (method === "POST") return answer;
    return { data: { settings: [view(RUNTIME_HARNESS, "Harness", "", "claude", HARNESSES), view(RUNTIME_MODEL, "Model", "", "sonnet", CLAUDE_MODELS), view(RUNTIME_EFFORT, "Effort", effort, effort, LEVELS)] } };
  });
  await p.ui.open({ channelId: TEAMS_CHANNEL, threadTs: THREAD });
  await p.pick("Effort", "high");
  effort = "low"; // changed in chat meanwhile
  p.save.listeners.click();
  await settle();
  assert.equal(p.problem(), "This thread's settings were changed somewhere else while you were choosing. The form now shows the current ones: choose again.");
  assert.deepEqual([p.row("Effort").select.value, p.save.disabled], ["low", true], "the form shows what is stored now");

  answer = { status: 400, data: { ok: false, refusal: { code: "invalid", text: "That effort is not one this model offers." } } };
  await p.pick("Effort", "medium");
  p.save.listeners.click();
  await settle();
  assert.equal(p.problem(), "That effort is not one this model offers.");
  assert.equal(p.row("Effort").select.value, "medium", "what was chosen stays for another try");

  answer = { status: 403, data: UNAVAILABLE };
  p.save.listeners.click();
  await settle();
  assert.match(p.problem(), /^You no longer have access to this thread\. Reload the page/);
});

test("the Activity page carries the panel: its dialog, its styles after the layout's, and a Settings action on a thread's row", () => {
  const page = activityPage({ sessionId: "s", csrf: "c" });
  assert.ok(page.html.includes(THREAD_SETTINGS_HTML));
  assert.ok(page.html.indexOf(THREAD_SETTINGS_CSS) > page.html.indexOf("--col-actions:192px"), "the wider Actions column wins over the layout's own");
  assert.match(page.html, /"threadSettings":\{"label":"Settings","state":"settings","operation":"settings"\}/);
  assert.match(page.html, /button\[data-settings-thread\]/);
  // Type annotations never reach the browser.
  assert.doesNotMatch(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(page.html)![1], /: Open\b|Record<string/);
  // One more button per row: the column's floor grew with it, and a width saved under the old
  // floor is raised instead of costing the viewer every saved width.
  assert.equal(ACTIVITY_COLUMN_MIN_WIDTHS.actions, 7 * 28 + 6 * 4);
  assert.deepEqual(activityColumns({ widths: { conversation: 300, actions: 188 } }).widths, { conversation: 300, actions: 220 });
  assert.deepEqual(activityColumns({ widths: { conversation: 300, actions: 260 } }).widths, { conversation: 300, actions: 260 });
  assert.deepEqual(activityColumns({ widths: { conversation: 300, actions: 100 } }).widths, {}, "a width that was never valid is still a damaged record");
  assert.equal(validActivityColumnWidths({ actions: 219 }), false);
  // The other dashboard pages have no thread rows and no dialog.
  for (const other of ["settings", "skills", "automations", "calls"]) assert.ok(!activityPage({ sessionId: "s", csrf: "c", view: other }).html.includes('id="thread-settings-dialog"'), other);
});
