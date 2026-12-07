// The Activity dashboard from every chat system. A dashboard session belongs to ONE account of
// ONE chat system; the person's other accounts come only from an administrator's link. Proven
// here against the real Microsoft Teams and Google Chat conversation surfaces with scripted
// rosters: the sign-in link (minted for the right account only, redeemed, expired, refused for the
// wrong account, never posted where others read), a session while Slack is disconnected, what an
// unlinked and a linked person see, an admin action by a non-admin account, the `/dashboard` and
// `/call` commands and the reply buttons of Teams and Google Chat, and a voice call bound to a
// Teams thread for a member and a non-member.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { beforeEach } from "node:test";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { createActivityRouter, createActivityGrantUrl, createAccountActivityUrl, resetActivityStateForTests, ACTIVITY_GRANT_TTL_MS } = await load("../src/web/activity.js");
const { accountBinding, bindingPlatform, callTarget, activityCallPath, validActivityNext } = await import("../src/web/activity-launch.ts");
const { activityLaunch, replyButtonAccess, replyButtonLaunch, LAUNCH_CALL_DENIED, LAUNCH_DASHBOARD_DENIED, LAUNCH_NOT_APPROVED, LAUNCH_NO_CALLS, LAUNCH_NO_ACTIVITY, LAUNCH_AUTOMATION_DENIED, LAUNCH_AUTOMATION_GONE, LAUNCH_AUTOMATION_UNAVAILABLE } = await import("../src/gateway/dashboard-launch.ts");
const { dispatchPersonalCommand } = await import("../src/gateway/chat-home.ts");
const { PERSONAL_COMMAND } = await import("../src/gateway/personal-commands.ts");
const { CONTROL_COMMAND } = await import("../src/gateway/command-names.ts");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { createCallManager } = await load("../src/gateway/voice/calls.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { automationBoard } = await load("../src/gateway/automations-view.js");
const { addSchedule, getSchedules } = await load("../src/config/schedules.js");
const teamsMenu = await load("../src/platforms/msteams/reply-menu.js");
const chatMenu = await load("../src/platforms/googlechat/reply-menu.js");
const { createTeamsControls } = await load("../src/platforms/msteams/controls.js");

const SLACK = "U_PERSON", TEAMS = "29:person", TEAMS_OTHER = "29:other", GCHAT = "ana@example.com", GCHAT_NAME = "users/1234";
const SLACK_CHANNEL = "CWORK1", TEAMS_RAW = "19:work@thread.tacv2", TEAMS_CHANNEL = `teams:${TEAMS_RAW}`, SPACE = "gchat:spaces/AAA";
const THREAD = "1700000000000", SPACE_THREAD = "spaces/AAA/threads/T1";

let teamsRoster: string[] = [], spaceMembers: Array<{ id: string }> = [];
const teamsConnector = { platform: "msteams", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => teamsRoster.map((id) => ({ id })) } };
const chatConnector = { platform: "googlechat", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => spaceMembers } };
const connectTeams = () => registerTransport("msteams", { getConnector: () => teamsConnector });
const connectChat = () => registerTransport("googlechat", { getConnector: () => chatConnector });

async function people({ link = false } = {}) {
  await setUser(SLACK, { approved: true, isAdmin: false, name: "Ana Pop", email: "ana@example.com" });
  await setUser(TEAMS, { approved: true, isAdmin: false, name: "Ana Pop", email: "ana@example.com", platform: "msteams" });
  await setUser(TEAMS_OTHER, { approved: true, isAdmin: false, name: "Other", platform: "msteams" });
  await setUser(GCHAT, { approved: true, isAdmin: false, name: "Ana Pop", platform: "googlechat", googleChatUserName: GCHAT_NAME });
  if (link) await setActivityIdentities(SLACK, [TEAMS]);
  await upsertChannelEntry(SLACK_CHANNEL, { name: "general", type: "channel" });
  await upsertChannelEntry(TEAMS_CHANNEL, { name: "finance", type: "channel" });
  await upsertChannelEntry(SPACE, { name: "launch", type: "channel" });
  const entries = { slack: await getChannelEntry(SLACK_CHANNEL), teams: await getChannelEntry(TEAMS_CHANNEL), space: await getChannelEntry(SPACE) };
  for (const entry of Object.values(entries)) await saveChannelMeta((entry as any).slug, { access: "approved" });
  assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: entries.teams.slug, threadKey: THREAD, messageId: THREAD, userId: TEAMS, title: "Budget", opened: true, threaded: true }));
  assert.ok(recordPlatformThreadRequest({ channelId: SPACE, slug: entries.space.slug, threadKey: SPACE_THREAD, messageId: "spaces/AAA/messages/M1", userId: GCHAT, title: "Launch plan", opened: true, threaded: true }));
  return entries;
}

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "schedules", "schedule_runs", "platform_thread_messages", "platform_thread_participants", "platform_threads", "slack_threads", "voice_calls", "activity_sessions"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports(); forgetListMemberships(); resetActivityStateForTests();
  teamsRoster = [TEAMS, TEAMS_OTHER]; spaceMembers = [{ id: GCHAT_NAME }];
});

// One Activity router over HTTP. `slack.client` is the default chat system's connection (null =
// disconnected); `snapshot` stands in for its thread list and records who it was asked for.
async function web(t: any, options: Record<string, unknown> = {}) {
  let base = "", clock = Date.now();
  const slack = { client: { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async () => ({ members: [SLACK] }) } } as any };
  const asked: string[] = [];
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => slack.client, getTeamId: () => "T_WORK", getBaseUrl: () => base, voiceAvailable: () => true, now: () => clock,
    incoming: { start() {}, stop() {} } as any, readSubscriptions: async () => ({ subscriptions: [] }),
    snapshot: async (_client: unknown, userId: string) => { asked.push(userId); return { rows: [{ channel_id: SLACK_CHANNEL, thread_ts: "100.000001", title: "Slack thread", channelName: "#general", status: "idle", last_message_ms: 5, starter_id: userId }], total: 1 }; },
    ...options }));
  const server: any = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { resetActivityStateForTests(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const exchange = (launch: string) => fetch(`${base}/activity/exchange`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
  async function signIn(launch: string) {
    const exchanged = await exchange(launch);
    assert.equal(exchanged.status, 200);
    const { url } = await exchanged.json() as { url: string };
    const cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
    const page = await fetch(`${base}${url}`, { headers: { cookie } });
    const html = await page.text();
    const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(html)?.[1] || "";
    return { url, html, status: page.status, cookie, csrf,
      get: (path: string) => fetch(`${base}${url.split("?")[0]}${path}`, { headers: { cookie }, redirect: "manual" }),
      post: (path: string, body: unknown = {}) => fetch(`${base}${url.split("?")[0]}${path}`, { method: "POST", redirect: "manual",
        headers: { cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": csrf }, body: JSON.stringify(body) }) };
  }
  return { get base() { return base; }, slack, asked, exchange, signIn, advance: (ms: number) => { clock += ms; },
    link: (platform: string, userId: string, next = "") => createAccountActivityUrl({ platform, userId, baseUrl: base, now: clock, next }) as Promise<string> };
}
const rows = async (session: any) => (await (await session.get("/api/threads")).json()) as { rows: any[]; unavailable: boolean };

test("a binding names one chat system; the default system's stays its workspace id", () => {
  assert.equal(accountBinding("slack", "T_WORK"), "T_WORK");
  assert.equal(accountBinding("msteams", "ignored"), "@msteams");
  assert.equal(accountBinding("nope"), "");
  assert.equal(bindingPlatform("T_WORK"), "slack");
  assert.equal(bindingPlatform("@msteams"), "msteams");
  assert.equal(bindingPlatform("@googlechat"), "googlechat");
  for (const bad of ["", "@slack", "@nope", "@", undefined, null, 7]) assert.equal(bindingPlatform(bad), "", String(bad));
});

test("a call target is validated through its chat system: Slack's shape as before, another system's thread only when that system indexes it", async () => {
  await people();
  assert.deepEqual(callTarget("C_WORK", "100.000001"), { channelId: "C_WORK", threadTs: "100.000001" });
  assert.deepEqual(callTarget("", ""), { channelId: "", threadTs: "" });
  assert.deepEqual(callTarget(TEAMS_CHANNEL, THREAD), { channelId: TEAMS_CHANNEL, threadTs: THREAD });
  assert.deepEqual(callTarget(SPACE, SPACE_THREAD), { channelId: SPACE, threadTs: SPACE_THREAD });
  assert.deepEqual(callTarget(TEAMS_CHANNEL), { channelId: TEAMS_CHANNEL, threadTs: "" });
  for (const [channel, thread] of [["bad!", ""], ["../etc", "1.1"], ["", "1.1"], ["C_WORK", "not-a-ts"], [TEAMS_CHANNEL, "1700000000999"], ["teams:", ""], ["teams:19:a b", ""], ["nope:x", "1.1"], ["x".repeat(401), ""]]) {
    assert.equal(callTarget(channel, thread), null, `${channel} ${thread}`);
  }
  assert.equal(activityCallPath("C_WORK", "100.000001"), "?call=C_WORK&thread=100.000001");
  const path = activityCallPath(TEAMS_CHANNEL, THREAD);
  assert.equal(path, `?call=${encodeURIComponent(TEAMS_CHANNEL)}&thread=${THREAD}`);
  assert.equal(validActivityNext(path), true);
  for (const next of ["", "?call=", `${path}&x=1`, `?thread=${THREAD}`, "?call=C_WORK&call=C_OTHER", "//evil.example", "?call=C_WORK#x", `?call=${TEAMS_CHANNEL}`, "/activity/other"]) assert.equal(validActivityNext(next), false, next);
  // A grant never carries a destination that is not a valid call target.
  assert.equal(createActivityGrantUrl({ baseUrl: "https://gw.example.com", ownerId: TEAMS, teamId: "@msteams", next: "?call=bad!" }), "");
});

test("a sign-in link is minted only for an approved account of exactly the chat system it was asked from, while that system is connected", async (t) => {
  await people();
  const w = await web(t);
  assert.equal(await w.link("msteams", TEAMS), "", "Teams is not connected");
  connectTeams(); connectChat();
  assert.match(await w.link("msteams", TEAMS), /\/activity\/open#[A-Za-z0-9_-]{43}$/);
  assert.match(await w.link("googlechat", GCHAT), /\/activity\/open#[A-Za-z0-9_-]{43}$/);
  assert.match(await w.link("slack", SLACK), /\/activity\/open#[A-Za-z0-9_-]{43}$/);
  assert.notEqual(await w.link("msteams", TEAMS), await w.link("msteams", TEAMS), "every link is a fresh grant");
  // The wrong account: another chat system's id, an unknown one, an unapproved one, no chat system.
  assert.equal(await w.link("msteams", SLACK), "");
  assert.equal(await w.link("slack", TEAMS), "");
  assert.equal(await w.link("googlechat", TEAMS), "");
  assert.equal(await w.link("msteams", "29:nobody"), "");
  assert.equal(await w.link("nope", TEAMS), "");
  assert.equal(await w.link("msteams", ""), "");
  await setUser(TEAMS, { approved: false });
  assert.equal(await w.link("msteams", TEAMS), "");
  assert.equal(await createAccountActivityUrl({ platform: "msteams", userId: TEAMS_OTHER, baseUrl: "http://gw.example.com" }), "", "never over plain HTTP to a public host");
  w.slack.client = null;
  assert.equal(await w.link("slack", SLACK), "", "the default chat system is not connected");
  assert.match(await w.link("msteams", TEAMS_OTHER), /\/activity\/open#/, "another chat system's link does not need it");
});

test("a Teams and a Google Chat person redeem their link into a session of their own account; it expires, and a grant for the wrong account is refused", async (t) => {
  await people();
  connectTeams(); connectChat();
  const w = await web(t);
  for (const [platform, userId, channel, title] of [["msteams", TEAMS, TEAMS_CHANNEL, "Budget"], ["googlechat", GCHAT, SPACE, "Launch plan"]]) {
    const launch = await w.link(platform, userId);
    const session = await w.signIn(launch);
    assert.equal(session.status, 200);
    const listed = await rows(session);
    assert.deepEqual(listed.rows.map((row) => [row.channelId, row.title]), [[channel, title]], platform);
    assert.equal(listed.unavailable, false);
    // Slack's own rule, unchanged: a link may be reopened during its original ten minutes, then never.
    assert.equal((await w.exchange(launch)).status, 200);
    w.advance(ACTIVITY_GRANT_TTL_MS + 1);
    assert.equal((await w.exchange(launch)).status, 410);
  }
  assert.deepEqual(w.asked, [], "the default chat system's threads were never read for an unlinked account of another one");
  // A grant bound to a chat system its account is not on mints nothing, whoever built it.
  for (const [ownerId, teamId] of [[TEAMS, "T_WORK"], [SLACK, "@msteams"], [TEAMS, "@googlechat"], [GCHAT, "@msteams"], [TEAMS, "@nope"], [TEAMS, "@slack"]]) {
    const forged = createActivityGrantUrl({ baseUrl: w.base, ownerId, teamId, now: Date.now() + 2 * ACTIVITY_GRANT_TTL_MS });
    assert.equal((await w.exchange(forged)).status, 403, `${ownerId} as ${teamId}`);
  }
  // Losing approval ends the session at once; so does the account's chat system disconnecting.
  const session = await w.signIn(await w.link("msteams", TEAMS));
  resetTransports(); connectChat();
  assert.equal((await session.get("/api/threads")).status, 403, "Teams disconnected");
  connectTeams();
  assert.equal((await session.get("/api/threads")).status, 200);
  await setUser(TEAMS, { approved: false });
  assert.equal((await session.get("/api/threads")).status, 403);
});

test("with Slack disconnected a Teams person still gets their Teams conversations, and a Slack session is refused", async (t) => {
  await people({ link: true });
  connectTeams();
  const w = await web(t);
  const slackSession = await w.signIn(await w.link("slack", SLACK));
  const teamsSession = await w.signIn(await w.link("msteams", TEAMS));
  // Both connected: the linked person sees both systems from either side, each row through its own account.
  assert.deepEqual((await rows(teamsSession)).rows.map((row) => row.channelId).sort(), [SLACK_CHANNEL, TEAMS_CHANNEL].sort());
  assert.deepEqual((await rows(slackSession)).rows.map((row) => row.channelId).sort(), [SLACK_CHANNEL, TEAMS_CHANNEL].sort());
  assert.deepEqual([...new Set(w.asked)], [SLACK], "Slack's threads are always read for the Slack account, never for a Teams id");
  w.asked.length = 0;
  w.slack.client = null;
  assert.equal((await slackSession.get("/api/threads")).status, 403);
  const listed = await rows(teamsSession);
  assert.deepEqual(listed.rows.map((row) => row.channelId), [TEAMS_CHANNEL]);
  assert.equal(listed.unavailable, true, "the linked Slack account could not be checked, and the page says so");
  assert.deepEqual(w.asked, []);
  // Nothing on the default chat system can be acted on while it is down.
  assert.equal((await teamsSession.post("/api/hide", { channelId: SLACK_CHANNEL, threadTs: "100.000001", hidden: true })).status, 403);
  assert.equal((await teamsSession.get(`/open/${SLACK_CHANNEL}/100.000001`)).status, 403);
  // The Teams thread opens through its own stored link.
  const opened = await teamsSession.get(`/open/${encodeURIComponent(TEAMS_CHANNEL)}/${THREAD}`);
  assert.equal(opened.status, 303);
  assert.match(opened.headers.get("location") || "", /^https:\/\/teams\.microsoft\.com\//);
  // A membership that cannot be proved lists nothing.
  teamsRoster = [TEAMS_OTHER];
  assert.deepEqual((await rows(teamsSession)).rows, []);
});

test("a person with no linked accounts sees only their own chat system; an unlinked account with the same name and e-mail gains nothing", async (t) => {
  await people();
  connectTeams(); connectChat();
  const w = await web(t);
  const teamsSession = await w.signIn(await w.link("msteams", TEAMS));
  assert.deepEqual((await rows(teamsSession)).rows.map((row) => row.channelId), [TEAMS_CHANNEL]);
  assert.deepEqual(w.asked, [], "a same-name Slack account is never consulted");
  for (const path of ["/api/skills", "/api/automations", "/api/api-tokens"]) {
    const answer = await teamsSession.get(path);
    assert.equal(answer.status, 200, path);
    const listed = ((await answer.json()) as { channels: any[] }).channels.map((row) => row.channelId).filter((id) => String(id).includes(":") || /^C/.test(String(id)));
    assert.ok(!listed.includes(SLACK_CHANNEL) && !listed.includes(SPACE), `${path}: ${listed}`);
  }
  // Another person's Teams thread, a Slack thread and a Google Chat thread are all refused.
  assert.equal((await teamsSession.post("/api/hide", { channelId: SPACE, threadTs: SPACE_THREAD, hidden: true })).status, 403);
  assert.equal((await teamsSession.get(`/open/${encodeURIComponent(SPACE)}/${encodeURIComponent(SPACE_THREAD)}`)).status, 403);
  assert.equal((await teamsSession.post("/api/pin", { channelId: SLACK_CHANNEL, threadTs: "100.000001", pinned: true })).status, 403);
  const other = await w.signIn(await w.link("msteams", TEAMS_OTHER));
  assert.deepEqual((await rows(other)).rows, [], "a member who never wrote in the thread does not own it");
  assert.equal((await other.post("/api/completion", { channelId: TEAMS_CHANNEL, threadTs: THREAD, done: true })).status, 403);
  // The Slack page of the same-name person shows no Teams thread either.
  const slackSession = await w.signIn(await w.link("slack", SLACK));
  assert.deepEqual((await rows(slackSession)).rows.map((row) => row.channelId), [SLACK_CHANNEL]);
});

test("a Teams and a Google Chat session open, save and read runs of their own conversation on Skills, Automations and API tokens; a non-member is refused", async (t) => {
  const entries = await people();
  connectTeams(); connectChat();
  const w = await web(t);
  for (const [platform, userId, channel, slug] of [["msteams", TEAMS, TEAMS_CHANNEL, entries.teams.slug], ["googlechat", GCHAT, SPACE, entries.space.slug]]) {
    const schedule = addSchedule({ channelId: channel, slug, cron: "0 9 * * *", prompt: "Summarize", description: "Morning summary", createdBy: userId });
    const session = await w.signIn(await w.link(platform, userId));
    const at = encodeURIComponent(channel);
    for (const path of [`/api/skills/${at}`, `/api/api-tokens/${at}`]) assert.equal((await session.get(path)).status, 200, `${platform} ${path}`);
    const opened = await session.get(`/api/automations/${at}`);
    assert.equal(opened.status, 200, platform);
    assert.deepEqual(((await opened.json()) as { automations: any[] }).automations.map((item) => [item.id, item.mine]), [[schedule.id, true]], platform);
    const runs = await session.get(`/api/automations/${at}/${schedule.id}/runs`);
    assert.equal(runs.status, 200, platform);
    assert.deepEqual(((await runs.json()) as { runs: unknown[] }).runs, []);
    const saved = await session.post(`/api/skills/${at}`, { selected: [] });
    assert.equal(saved.status, 200, platform);
    assert.match(((await saved.json()) as { notice: string }).notice, /skill/i);
    assert.equal((await session.post(`/api/automations/${at}/${schedule.id}/update`, { enabled: false })).status, 200, platform);
    assert.equal(getSchedules().find((item: any) => item.id === schedule.id).enabled, false, platform);
    // An id of the session's own chat system that names nothing stored, or is only a prefix, opens nothing.
    for (const bad of [`${channel}x`, channel.slice(0, channel.indexOf(":") + 1), "nope:x"]) assert.equal((await session.get(`/api/automations/${encodeURIComponent(bad)}`)).status, 403, `${platform} ${bad}`);
    // Another chat system's conversation stays closed to an unlinked account.
    assert.equal((await session.get(`/api/automations/${SLACK_CHANNEL}`)).status, 403, platform);
    assert.equal((await session.get(`/api/automations/${encodeURIComponent(platform === "msteams" ? SPACE : TEAMS_CHANNEL)}`)).status, 403, platform);
    // No longer a member: every route through the same check refuses, reads and writes alike.
    teamsRoster = [TEAMS_OTHER]; spaceMembers = [];
    for (const path of [`/api/skills/${at}`, `/api/api-tokens/${at}`, `/api/automations/${at}`, `/api/automations/${at}/${schedule.id}/runs`]) assert.equal((await session.get(path)).status, 403, `${platform} ${path} as a non-member`);
    assert.equal((await session.post(`/api/skills/${at}`, { selected: [] })).status, 403, platform);
    assert.equal((await session.post(`/api/automations/${at}/${schedule.id}/update`, { enabled: true })).status, 403, platform);
    assert.equal(getSchedules().find((item: any) => item.id === schedule.id).enabled, false, platform);
    teamsRoster = [TEAMS, TEAMS_OTHER]; spaceMembers = [{ id: GCHAT_NAME }];
  }
});

test("an admin action uses the session account's own current role on every chat system; a link carries none", async (t) => {
  await people({ link: true });
  connectTeams(); connectChat();
  await setUser(SLACK, { isAdmin: true }); // the linked Slack account is an administrator
  const w = await web(t);
  for (const [platform, userId] of [["msteams", TEAMS], ["googlechat", GCHAT]]) {
    const session = await w.signIn(await w.link(platform, userId));
    const refused = await session.post("/api/subscriptions/claude/default");
    assert.equal(refused.status, 403, platform);
    assert.match(((await refused.json()) as { error: string }).error, /administrator/);
    assert.equal(((await (await session.get("/api/subscriptions")).json()) as any).canManageDefaults, undefined);
    const roi = await session.post("/api/automations/roi/default", { rate: 50 });
    assert.ok(roi.status === 403 || roi.status === 400, `roi ${roi.status}`);
    assert.notEqual(roi.status, 200);
    // Without the header token nothing is changed, as on Slack: the session's own cookie and
    // Origin are not enough, and a token in the body is not read.
    const theme = (headers: Record<string, string>, body: unknown = { theme: "dark" }) => fetch(`${w.base}${session.url.split("?")[0]}/api/theme`, { method: "POST",
      headers: { cookie: session.cookie, Origin: w.base, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    assert.equal((await theme({})).status, 403, platform);
    assert.equal((await theme({}, { theme: "dark", csrf: session.csrf })).status, 403, platform);
    assert.equal((await theme({ "X-CG-CSRF": "wrong" })).status, 403, platform);
    assert.equal((await theme({ "X-CG-CSRF": session.csrf })).status, 200, platform);
  }
  // The role is re-read per request: promoted, the same session may; demoted, it may not again.
  const session = await w.signIn(await w.link("msteams", TEAMS));
  await setUser(TEAMS, { isAdmin: true });
  assert.equal(((await (await session.get("/api/subscriptions")).json()) as any).canManageDefaults, true);
  await setUser(TEAMS, { isAdmin: false });
  assert.equal((await session.post("/api/subscriptions/claude/default")).status, 403);
});

// ── the typed commands and the reply buttons ─────────────────────────────────────────────────
const GRANT = /\/activity\/open#/;
test("/dashboard and /call are answered only privately on every chat system; the shared conversation never sees a link", async () => {
  for (const text of ["/dashboard", "/call", "/DASHBOARD "]) { assert.ok(PERSONAL_COMMAND.test(text.trim()), text); assert.ok(CONTROL_COMMAND.test(text.trim()), text); }
  assert.equal(PERSONAL_COMMAND.test("/call me maybe"), false);
  const launched: any[] = [];
  const deps: any = { launch: async (request: any) => { launched.push(request); return { ok: true, kind: request.kind, url: "https://gw.example.com/activity/open#secret", text: `link https://gw.example.com/activity/open#secret` }; } };
  for (const platform of ["slack", "msteams", "googlechat"]) {
    for (const where of ["here", "in-place", "direct-message", "none", "failed"]) {
      const shared: string[] = [], priv: string[] = [];
      const privately = where === "none" ? { where: "none", send: async () => null }
        : { where: where === "failed" ? "direct-message" : where, send: async (markdown: string) => { if (where === "failed") return null; priv.push(markdown); return { where, conversationId: "dm", messageId: "1", text: markdown }; } };
      for (const text of ["/dashboard", "/call"]) {
        assert.equal(await dispatchPersonalCommand({ platform, actor: "29:asker", text, privately: privately as any, conversationId: TEAMS_CHANNEL, threadKey: THREAD }, async (said: string) => { shared.push(said); }, deps), true);
      }
      assert.ok(shared.every((said) => !GRANT.test(said)), `${platform} ${where}: ${shared}`);
      assert.equal(priv.length, ["none", "failed"].includes(where) ? 0 : 2, `${platform} ${where}`);
      if (where === "none" || where === "failed") assert.equal(shared.length, 2, "told where to ask instead");
    }
  }
  // The link is asked for the verified author and the conversation the message was typed in.
  assert.deepEqual([launched[0].userId, launched[0].kind, launched[1].kind, launched[1].conversationId, launched[1].threadKey], ["29:asker", "dashboard", "call", TEAMS_CHANNEL, THREAD]);
  // No private path at all (no `privately`): refused in words, nothing minted.
  const before = launched.length, said: string[] = [];
  await dispatchPersonalCommand({ platform: "msteams", actor: "29:asker", text: "/dashboard" }, async (text: string) => { said.push(text); }, deps);
  assert.equal(launched.length, before);
  assert.doesNotMatch(said.join(" "), GRANT);
});

test("the launch rule: approved accounts only, a call only for a conversation that account itself may open, and a refusal never carries a link", async () => {
  await people({ link: true });
  connectTeams();
  const minted: any[] = [];
  const grantUrl = async (args: any) => { minted.push(args); return "https://gw.example.com/activity/open#" + "a".repeat(43); };
  const ask = (request: any, extra: any = {}) => activityLaunch({ platform: "msteams", connector: teamsConnector, ...request }, { grantUrl, voiceAvailable: () => true, ...extra });

  const dash = await ask({ kind: "dashboard", userId: TEAMS });
  assert.equal(dash.ok, true);
  assert.deepEqual(minted.at(-1), { platform: "msteams", userId: TEAMS });
  const call = await ask({ kind: "call", userId: TEAMS, conversationId: TEAMS_CHANNEL, threadKey: THREAD });
  assert.equal(call.ok, true);
  assert.equal(minted.at(-1).next, activityCallPath(TEAMS_CHANNEL, THREAD));
  // A thread the gateway does not index binds the call to the conversation itself.
  assert.equal((await ask({ kind: "call", userId: TEAMS, conversationId: TEAMS_CHANNEL, threadKey: "1700000000999" })).ok, true);
  assert.equal(minted.at(-1).next, activityCallPath(TEAMS_CHANNEL));

  const count = minted.length;
  const refusals: Array<[any, any, string]> = [
    [{ kind: "call", userId: TEAMS, conversationId: TEAMS_CHANNEL }, { voiceAvailable: () => false }, LAUNCH_NO_CALLS],
    [{ kind: "call", userId: TEAMS, conversationId: "teams:19:gone@thread.tacv2" }, {}, LAUNCH_CALL_DENIED],
    [{ kind: "call", userId: TEAMS }, {}, LAUNCH_CALL_DENIED],
    // The linked Slack account may open the Slack channel; the asking Teams account may not stand in for it.
    [{ kind: "call", userId: TEAMS, conversationId: SLACK_CHANNEL }, { admit: async () => ({ actor: { userId: SLACK } }) }, LAUNCH_CALL_DENIED],
  ];
  await setUser("29:guest", { approved: false, platform: "msteams" });
  refusals.push([{ kind: "dashboard", userId: "29:guest" }, {}, LAUNCH_NOT_APPROVED], [{ kind: "dashboard", userId: "29:unknown" }, {}, LAUNCH_NOT_APPROVED]);
  for (const [request, extra, text] of refusals) {
    const refused = await ask(request, extra);
    assert.deepEqual([refused.ok, refused.text], [false, text], JSON.stringify(request));
    assert.doesNotMatch(JSON.stringify(refused), GRANT);
  }
  // A member no longer on the roster cannot get a call link.
  teamsRoster = [TEAMS_OTHER];
  assert.equal((await ask({ kind: "call", userId: TEAMS, conversationId: TEAMS_CHANNEL, threadKey: THREAD })).ok, false);
  assert.equal(minted.length, count, "no refused request minted a link");
  // Activity cannot issue one (no Public URL, the chat system down): said in words.
  assert.deepEqual(await ask({ kind: "dashboard", userId: TEAMS }, { grantUrl: async () => "" }), { ok: false, kind: "dashboard", text: LAUNCH_NO_ACTIVITY });
  assert.equal((await ask({ kind: "dashboard", userId: TEAMS }, { grantUrl: async () => "javascript:alert(1)" })).ok, false);
});

test("Teams and Google Chat replies offer Dashboard and Call only when the turn asks, as sealed buttons that carry no link", async () => {
  const menu = { conversationId: TEAMS_RAW, sessionKey: THREAD, authorId: TEAMS };
  // Every set of buttons on the card, in order: the Dashboard/Call row of the body, then the card's own.
  const sets = (card: any) => [...card.body.filter((item: any) => item.type === "ActionSet").map((item: any) => item.actions), card.actions || []];
  const titles = (card: any) => sets(card).map((set: any[]) => set.map((item) => item.title));
  assert.deepEqual(titles(teamsMenu.replyMenuCard({ menu })), [["📂 Files", "🔑 Variables", "⚙️ Settings"]]);
  assert.deepEqual(titles(teamsMenu.replyMenuCard({ menu: { ...menu, dashboard: true } })), [["📊 Dashboard"], ["📂 Files", "🔑 Variables", "⚙️ Settings"]]);
  // Teams renders at most six actions in one set: with Dashboard, Call and every file button
  // the answer may carry, no set passes six and no file button is lost.
  const files = Array.from({ length: 5 }, (_, i) => ({ name: `f${i}.md`, relative: `f${i}.md` }));
  const full = teamsMenu.replyMenuCard({ menu: { ...menu, dashboard: true, call: true, files } });
  assert.deepEqual(titles(full), [["📊 Dashboard", "📞 Call"], ["📂 Files", "🔑 Variables", "⚙️ Settings", "📄 f0.md", "📄 f1.md", "📄 f2.md"]]);
  assert.ok(sets(full).every((set: any[]) => set.length <= 6));
  assert.doesNotMatch(JSON.stringify(full), GRANT);
  const call = sets(full).flat().find((item: any) => item.title === "📞 Call").data;
  assert.deepEqual(teamsMenu.verifyMenuAction(call.cgAction, call), { kind: "call", conversationId: TEAMS_RAW, sessionKey: THREAD, authorId: TEAMS, relative: "" });
  assert.equal(teamsMenu.verifyMenuAction("menu.dashboard", call), null, "a seal is for one kind");
  assert.equal(teamsMenu.verifyMenuAction(call.cgAction, { ...call, u: TEAMS_OTHER }), null);

  const chat = { conversationId: "spaces/AAA", sessionKey: SPACE_THREAD, authorId: GCHAT };
  const text = (card: any) => JSON.stringify(card);
  assert.doesNotMatch(text(chatMenu.replyMenuCard({ menu: chat, capabilities: { buttons: true } })), /Dashboard|Call/);
  const buttons = text(chatMenu.replyMenuCard({ menu: { ...chat, dashboard: true, call: true }, capabilities: { buttons: true, modals: true } }));
  assert.match(buttons, /📊 Dashboard/); assert.match(buttons, /📞 Call/); assert.match(buttons, /menu\.dashboard/); assert.match(buttons, /menu\.call/);
  assert.doesNotMatch(buttons, GRANT);
  // Without click delivery the menu is the typed commands.
  const typed = text(chatMenu.replyMenuCard({ menu: { ...chat, dashboard: true, call: true }, capabilities: { buttons: false } }));
  assert.match(typed, /Dashboard: \/dashboard · Call: \/call/);
  assert.doesNotMatch(text(chatMenu.replyMenuCard({ menu: { ...chat, dashboard: true }, capabilities: { buttons: false } })), /\/call/);
  const sealed = chatMenu.menuActionData({ kind: "dashboard", ...chat });
  assert.equal(chatMenu.verifyMenuAction("menu.dashboard", sealed)?.kind, "dashboard");
  assert.equal(chatMenu.verifyMenuAction("menu.call", sealed), null);
});

// ── a reply's Dashboard and Call buttons: for anyone who has access ─────────────────────────
// One rule for every chat system (replyButtonAccess): the link is for whoever the chat system
// says clicked, when that account may talk in the conversation right now. Each test below runs
// the real rule against a scripted roster; only the mint is recorded instead of performed.
function minting() {
  const minted: Array<{ platform: string; userId: string; next?: string }> = [];
  const grantUrl = async (args: any) => { minted.push(args); return `https://gw.example.com/activity/open#${String(minted.length).padStart(43, "m")}`; };
  return { minted, launch: (request: any) => replyButtonLaunch(request, { grantUrl, voiceAvailable: () => true }) };
}

test("the reply-button rule: the clicker's own account, admitted like a message it would type; a linked account never stands in", async () => {
  const entries = await people({ link: true });
  connectTeams();
  const click = { kind: "dashboard" as const, platform: "msteams", conversationId: TEAMS_CHANNEL, threadKey: THREAD, connector: teamsConnector };
  assert.deepEqual(await replyButtonAccess({ ...click, userId: TEAMS }), { ok: true });
  assert.deepEqual(await replyButtonAccess({ ...click, userId: TEAMS_OTHER }), { ok: true }, "a member who did not ask");
  assert.deepEqual(await replyButtonAccess({ ...click, kind: "call", userId: TEAMS_OTHER }), { ok: true });
  // Not on the roster, not approved, unknown, no conversation: each a plain sentence.
  await setUser("29:stranger", { approved: true, platform: "msteams" });
  await setUser("29:guest", { approved: false, platform: "msteams" });
  teamsRoster = [TEAMS, TEAMS_OTHER, "29:guest"];
  for (const userId of ["29:stranger", "29:guest", "29:unknown", ""]) {
    assert.deepEqual(await replyButtonAccess({ ...click, userId }), { ok: false, text: LAUNCH_DASHBOARD_DENIED }, userId);
    assert.deepEqual(await replyButtonAccess({ ...click, kind: "call", userId }), { ok: false, text: LAUNCH_CALL_DENIED }, userId);
  }
  assert.deepEqual(await replyButtonAccess({ ...click, userId: TEAMS, conversationId: "teams:19:gone@thread.tacv2" }), { ok: false, text: LAUNCH_DASHBOARD_DENIED });
  // The channel's access policy counts at the click, not when the reply was posted.
  await saveChannelMeta(entries.teams.slug, { access: "admins" });
  assert.equal((await replyButtonAccess({ ...click, userId: TEAMS })).ok, false);
  await setUser(TEAMS, { isAdmin: true });
  assert.equal((await replyButtonAccess({ ...click, userId: TEAMS })).ok, true);
  await setUser(TEAMS, { isAdmin: false });
  await saveChannelMeta(entries.teams.slug, { access: "approved" });
  // A person's linked account may open the conversation; the account that clicked may not use it.
  assert.deepEqual(await replyButtonAccess({ ...click, userId: SLACK }, { admit: async () => ({ actor: { userId: TEAMS }, entry: entries.teams, isDM: false }) as any }), { ok: false, text: LAUNCH_DASHBOARD_DENIED });
  // A message that account typed in this thread would be turned away (an admin-only thread).
  assert.equal((await replyButtonAccess({ ...click, userId: TEAMS }, { talkDenial: async () => "sudo-admin-only" })).ok, false);
  // A roster that could not be read is not a refusal of the person.
  const unsure = await replyButtonAccess({ ...click, userId: TEAMS }, { admit: async () => { throw Object.assign(new Error("offline"), { status: 503 }); } });
  assert.equal(unsure.ok, false);
  assert.match((unsure as { text: string }).text, /could not be confirmed right now/);
  // A refused click mints nothing.
  const m = minting();
  const refused = await m.launch({ ...click, userId: "29:stranger" });
  assert.deepEqual([refused.ok, refused.text, m.minted.length], [false, LAUNCH_DASHBOARD_DENIED, 0]);
});

test("a Slack reply's Dashboard and Call click is for whoever clicked: their own link, privately; a person without access is refused and nothing is public", async (t) => {
  const { handleReplyDashboardAction } = await load("../src/slack/reply-dashboard.js");
  const { handleReplyCallAction } = await load("../src/slack/call-button.js");
  await people();
  await setUser("U_MEMBER", { approved: true, isAdmin: false, name: "Member" });
  await setUser("U_GUEST", { approved: false, name: "Guest" });
  await setUser("U_OUTSIDE", { approved: true, name: "Outside" });
  await upsertChannelEntry("GPRIVATE1", { name: "private", type: "private" });
  await saveChannelMeta((await getChannelEntry("GPRIVATE1")).slug, { access: "approved" });
  const w = await web(t);
  const sent: any[] = [];
  const client = { ...w.slack.client, conversations: { members: async () => ({ members: [SLACK, "U_MEMBER", "U_GUEST"] }) },
    chat: { postEphemeral: async (payload: any) => { sent.push(payload); }, postMessage: async () => assert.fail("a sign-in link or a refusal is never posted into the conversation") } };
  // The button is the asker's (`u`); a forged value naming another person changes nothing.
  const click = (handler: any, user: string, channel = SLACK_CHANNEL, value: Record<string, unknown> = {}) => handler({ ack: async () => {}, client,
    body: { user: { id: user }, channel: { id: channel }, team: { id: "T_WORK" } }, action: { value: JSON.stringify({ o: "open", c: channel, t: "100.000001", u: SLACK, ...value }) } },
    { teamId: "T_WORK", baseUrl: w.base, available: () => true });
  const owner = async () => { const session = await w.signIn(sent.at(-1).blocks[1].elements[0].url); await rows(session); return [sent.at(-1).user, w.asked.at(-1), session.url]; };
  for (const handler of [handleReplyDashboardAction, handleReplyCallAction]) {
    const calling = handler === handleReplyCallAction;
    for (const [user, channel] of [[SLACK, SLACK_CHANNEL], ["U_MEMBER", SLACK_CHANNEL], ["U_MEMBER", "GPRIVATE1"]]) {
      await click(handler, user, channel);
      const [viewer, account, url] = await owner();
      assert.deepEqual([viewer, account], [user, user], "the link is the clicker's own, shown to the clicker only");
      assert.equal(/\?call=/.test(String(url)), calling);
    }
    await click(handler, "U_MEMBER", SLACK_CHANNEL, { u: SLACK, userId: SLACK, user: SLACK });
    assert.deepEqual((await owner()).slice(0, 2), ["U_MEMBER", "U_MEMBER"], "what the card names is ignored");
    // Unapproved, unknown, and approved but not a member of the private conversation.
    for (const [user, channel] of [["U_GUEST", SLACK_CHANNEL], ["U_NOBODY", SLACK_CHANNEL], ["U_OUTSIDE", "GPRIVATE1"], ["U_GUEST", "GPRIVATE1"]]) {
      await click(handler, user, channel);
      const post = sent.at(-1);
      assert.deepEqual([post.user, post.text, post.blocks], [user, calling ? LAUNCH_CALL_DENIED : LAUNCH_DASHBOARD_DENIED, undefined], `${user} in ${channel}`);
      assert.doesNotMatch(JSON.stringify(post), GRANT);
    }
  }
});

test("a Teams reply's Dashboard and Call click is for whoever clicked: their own link in a window only they see; a person without access is refused and nothing is posted", async () => {
  await people();
  connectTeams();
  await setUser("29:stranger", { approved: true, platform: "msteams" });
  await setUser("29:guest", { approved: false, platform: "msteams" });
  teamsRoster = [TEAMS, TEAMS_OTHER, "29:guest"];
  const posted: unknown[] = [], m = minting();
  const connector = { ...teamsConnector, botId: "28:bot", api: { ...teamsConnector.api, sendActivity: async (message: unknown) => { posted.push(message); return { messageId: "x" }; } }, post: async (message: unknown) => { posted.push(message); return {}; }, postCard: async (message: unknown) => { posted.push(message); return {}; } };
  const controls = createTeamsControls({ connector, log: { warn() {} }, authorize: async () => { throw new Error("no workspace is opened for a link"); }, launch: m.launch });
  const invoke = (actor: string, data: unknown) => controls.onInvoke({ type: "invoke", name: "task/fetch", id: "invoke-1", replyToId: "reply-1", from: { id: actor },
    conversation: { id: `${TEAMS_RAW};messageid=${THREAD}`, conversationType: "channel" }, channelData: { tenant: { id: "tenant-1" } },
    serviceUrl: "https://smba.trafficmanager.net/teams/", value: { data } });
  // Every button below is on the ASKER's reply unless said otherwise.
  const click = (kind: string, actor: string, authorId = TEAMS) => invoke(actor, teamsMenu.menuActionData({ kind, conversationId: TEAMS_RAW, sessionKey: THREAD, authorId }));
  for (const actor of [TEAMS, TEAMS_OTHER]) {
    for (const kind of ["dashboard", "call"]) {
      const count = m.minted.length;
      const answer: any = await click(kind, actor);
      assert.equal(answer.status, 200, `${kind} ${actor}`);
      assert.equal(answer.body.task.type, "continue");
      const card = answer.body.task.value.card.content;
      assert.equal(card.actions[0].type, "Action.OpenUrl");
      assert.match(card.actions[0].url, GRANT);
      // Their OWN link: minted for the account Teams says clicked, never for the asker.
      assert.equal(m.minted.length, count + 1);
      assert.deepEqual([m.minted.at(-1)!.platform, m.minted.at(-1)!.userId], ["msteams", actor]);
      assert.equal(Boolean(m.minted.at(-1)!.next?.startsWith(`?call=${encodeURIComponent(TEAMS_CHANNEL)}`)), kind === "call");
    }
  }
  // An automation's reply names no requester: the same rule.
  assert.match(JSON.stringify(await click("dashboard", TEAMS_OTHER, "")), GRANT);
  assert.equal(m.minted.at(-1)!.userId, TEAMS_OTHER);
  const count = m.minted.length;
  // Not on the roster, not approved, unknown: a plain sentence in the private window, no link.
  for (const actor of ["29:stranger", "29:guest", "29:unknown"]) {
    for (const [kind, text] of [["dashboard", LAUNCH_DASHBOARD_DENIED], ["call", LAUNCH_CALL_DENIED]]) {
      const refused: any = await click(kind, actor);
      assert.equal(refused.body.task.value.card.content.body.some((item: any) => item.text === text), true, `${kind} ${actor}`);
      assert.doesNotMatch(JSON.stringify(refused), GRANT);
    }
  }
  // Forged card data: a button re-labelled to name another requester, and one that was never sealed.
  const sealed = teamsMenu.menuActionData({ kind: "dashboard", conversationId: TEAMS_RAW, sessionKey: THREAD, authorId: "29:stranger" });
  for (const data of [{ ...sealed, u: TEAMS }, { cgAction: "menu.dashboard", k: "dashboard", c: TEAMS_RAW, t: THREAD, u: TEAMS, s: "forged" }]) {
    const forged: any = await invoke("29:stranger", data);
    assert.match(JSON.stringify(forged), /belongs to a different conversation/);
    assert.doesNotMatch(JSON.stringify(forged), GRANT);
  }
  assert.equal(m.minted.length, count, "no refused click minted a link");
  // Files, Variables and Settings stay the requester's.
  assert.match(JSON.stringify(await click("files", TEAMS_OTHER)), /belong to the person who asked/);
  assert.deepEqual(posted, [], "neither a sign-in link nor a refusal is posted into the conversation");
});

test("a Google Chat reply's Dashboard and Call click is for whoever clicked: their own link in a card only they see; a person without access is refused privately", async () => {
  const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
  await people();
  connectChat();
  const MEMBER = "bob@example.com", MEMBER_NAME = "users/5678";
  await setUser(MEMBER, { approved: true, isAdmin: false, name: "Bob", platform: "googlechat", googleChatUserName: MEMBER_NAME });
  await setUser("eve@example.com", { approved: true, name: "Eve", platform: "googlechat", googleChatUserName: "users/eve" });
  await setUser("guest@example.com", { approved: false, name: "Guest", platform: "googlechat", googleChatUserName: "users/guest" });
  spaceMembers = [{ id: GCHAT_NAME }, { id: MEMBER_NAME }, { id: "users/guest" }];
  const posts: any[] = [], m = minting();
  const connector = { platform: "googlechat", botUserId: "users/bot", capabilities: { buttons: true, modals: false }, api: { listMembers: async () => spaceMembers },
    post: async () => assert.fail("nothing is posted into the conversation"), postCard: async (payload: any) => { posts.push(payload); return { ...payload, messageId: "spaces/AAA/messages/p" }; }, updateCard: async () => {} };
  const controls = createGoogleChatControls({ connector, log: { warn() {} }, authorize: async () => { throw new Error("no workspace is opened for a link"); }, launch: m.launch });
  // The reply is the asker's: its buttons name GCHAT as the requester.
  const menu = chatMenu.replyMenuCard({ menu: { conversationId: "spaces/AAA", sessionKey: SPACE_THREAD, authorId: GCHAT, dashboard: true, call: true }, capabilities: { buttons: true, modals: false } });
  const button = (name: string) => menu.sections.flatMap((section: any) => section.widgets).flatMap((widget: any) => widget.buttonList?.buttons || []).find((item: any) => item.onClick?.action?.function === name);
  const click = (name: string, userId: string, senderName: string, action = button(name).onClick.action) => controls.onCard({ conversationId: SPACE, rawConversationId: "spaces/AAA", userId, threadKey: SPACE_THREAD,
    raw: { senderName }, messageId: "spaces/AAA/messages/answer", action, formInputs: {} });
  for (const [userId, name] of [[GCHAT, GCHAT_NAME], [MEMBER, MEMBER_NAME]]) {
    for (const kind of ["dashboard", "call"]) {
      const count = m.minted.length, before = posts.length;
      await click(`menu.${kind}`, userId, name);
      assert.equal(m.minted.length, count + 1, `${kind} ${userId}`);
      assert.deepEqual([m.minted.at(-1)!.platform, m.minted.at(-1)!.userId], ["googlechat", userId], "their own link, not the asker's");
      assert.equal(Boolean(m.minted.at(-1)!.next?.startsWith(`?call=${encodeURIComponent(SPACE)}`)), kind === "call");
      assert.equal(posts.length, before + 1);
      assert.equal(posts.at(-1).privateTo, name, "a card only the clicker can see");
      assert.match(JSON.stringify(posts.at(-1).card), GRANT);
      assert.doesNotMatch(String(posts.at(-1).text), GRANT);
    }
  }
  const count = m.minted.length;
  // Approved but not in the space, in the space but not approved, unknown.
  for (const [userId, name] of [["eve@example.com", "users/eve"], ["guest@example.com", "users/guest"], ["nobody@example.com", "users/nobody"]]) {
    for (const [kind, text] of [["dashboard", LAUNCH_DASHBOARD_DENIED], ["call", LAUNCH_CALL_DENIED]]) {
      const before = posts.length;
      await click(`menu.${kind}`, userId, name);
      assert.equal(posts.length, before + 1);
      assert.equal(posts.at(-1).privateTo, name);
      assert.match(JSON.stringify(posts.at(-1).card), new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.doesNotMatch(JSON.stringify(posts.at(-1)), GRANT);
    }
  }
  // Forged card data naming another requester breaks the seal: refused privately, nothing minted.
  const real = button("menu.dashboard").onClick.action;
  const forged = { ...real, parameters: real.parameters.map((item: any) => item.key === "u" ? { ...item, value: "eve@example.com" } : item) };
  assert.notDeepEqual(forged, real, "the button's requester was rewritten");
  const before = posts.length;
  await click("menu.dashboard", "eve@example.com", "users/eve", forged);
  for (const post of posts.slice(before)) { assert.equal(post.privateTo, "users/eve"); assert.doesNotMatch(JSON.stringify(post), GRANT); }
  assert.equal(m.minted.length, count, "no refused click minted a link");
  assert.ok(posts.every((post) => post.privateTo), "every card of this flow names its one viewer");
});

// ── ⏰ Automation: the button an automation's post carries ──────────────────────────────────
// The same rule as Dashboard (whoever clicked, their own account, admitted like a message), plus:
// the automation must still live in the conversation the button was clicked in, and a host-access
// one opens for administrators only. The link lands on that automation's Settings tab.
const automationKey = (channelId: string, id: string) => `/automations#automation=${encodeURIComponent(`${channelId}/${id}`)}&tab=settings`;

test("the Automation rule: its conversation's automation only, host access for administrators, the Settings tab as the landing", async () => {
  await people();
  connectTeams();
  const mine = addSchedule({ channelId: TEAMS_CHANNEL, slug: "finance", cron: "0 9 * * *", prompt: "report", createdBy: TEAMS });
  const host = addSchedule({ channelId: TEAMS_CHANNEL, slug: "finance", cron: "0 9 * * *", prompt: "host", createdBy: TEAMS, sudo: true });
  const other = addSchedule({ channelId: SPACE, slug: "launch", cron: "0 9 * * *", prompt: "elsewhere", createdBy: GCHAT });
  const m = minting();
  const click = { kind: "automation" as const, platform: "msteams", conversationId: TEAMS_CHANNEL, threadKey: THREAD, connector: teamsConnector };
  const opened: any = await m.launch({ ...click, userId: TEAMS_OTHER, automationId: mine.id });
  assert.equal(opened.ok, true);
  assert.match(opened.text, /Open automation settings/);
  assert.deepEqual([m.minted.at(-1)!.platform, m.minted.at(-1)!.userId, m.minted.at(-1)!.next], ["msteams", TEAMS_OTHER, automationKey(TEAMS_CHANNEL, mine.id)]);
  assert.equal(validActivityNext(m.minted.at(-1)!.next), true);
  const count = m.minted.length;
  for (const [request, text] of [
    [{ ...click, userId: TEAMS_OTHER, automationId: other.id }, LAUNCH_AUTOMATION_GONE],
    [{ ...click, userId: TEAMS_OTHER, automationId: "deadbeef" }, LAUNCH_AUTOMATION_GONE],
    [{ ...click, userId: TEAMS_OTHER, automationId: host.id }, LAUNCH_AUTOMATION_DENIED],
    [{ ...click, userId: "29:unknown", automationId: mine.id }, LAUNCH_AUTOMATION_DENIED],
    [{ ...click, userId: TEAMS_OTHER, automationId: "" }, LAUNCH_AUTOMATION_UNAVAILABLE],
  ] as const) {
    const refused: any = await m.launch(request);
    assert.deepEqual([refused.ok, refused.text], [false, text], JSON.stringify(request.automationId));
    assert.doesNotMatch(refused.text, GRANT);
  }
  assert.equal(m.minted.length, count, "no refused click minted a link");
  await setUser(TEAMS_OTHER, { isAdmin: true });
  assert.equal((await m.launch({ ...click, userId: TEAMS_OTHER, automationId: host.id })).ok, true, "an administrator opens a host-access automation");
  await setUser(TEAMS_OTHER, { isAdmin: false });
});

test("Teams and Google Chat: ⏰ Automation leads an automation post's menu and a click opens that automation for whoever clicked, privately", async () => {
  const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
  await people();
  connectTeams(); connectChat();
  const teamsTask = addSchedule({ channelId: TEAMS_CHANNEL, slug: "finance", cron: "0 9 * * *", prompt: "report", createdBy: TEAMS });
  const spaceTask = addSchedule({ channelId: SPACE, slug: "launch", cron: "0 9 * * *", prompt: "report", createdBy: GCHAT });
  // Teams: the window only the clicker sees.
  const m = minting(), posted: unknown[] = [];
  const connector = { ...teamsConnector, botId: "28:bot", api: { ...teamsConnector.api, sendActivity: async (message: unknown) => { posted.push(message); return { messageId: "x" }; } }, post: async (message: unknown) => { posted.push(message); return {}; }, postCard: async (message: unknown) => { posted.push(message); return {}; } };
  const controls = createTeamsControls({ connector, log: { warn() {} }, authorize: async () => { throw new Error("no workspace is opened for a link"); }, launch: m.launch });
  const card = teamsMenu.replyMenuCard({ menu: { conversationId: TEAMS_RAW, sessionKey: THREAD, authorId: "", dashboard: true, automationId: teamsTask.id } });
  const automation = card.body.find((item: any) => item.type === "ActionSet").actions[0];
  assert.equal(automation.title, "⏰ Automation");
  const answer: any = await controls.onInvoke({ type: "invoke", name: "task/fetch", id: "invoke-1", replyToId: "reply-1", from: { id: TEAMS_OTHER },
    conversation: { id: `${TEAMS_RAW};messageid=${THREAD}`, conversationType: "channel" }, channelData: { tenant: { id: "tenant-1" } },
    serviceUrl: "https://smba.trafficmanager.net/teams/", value: { data: automation.data } });
  const window = answer.body.task.value;
  assert.equal(window.title, "Automation settings");
  assert.equal(window.card.content.actions[0].title, "Open automation settings");
  assert.match(window.card.content.actions[0].url, GRANT);
  assert.deepEqual([m.minted.at(-1)!.userId, m.minted.at(-1)!.next], [TEAMS_OTHER, automationKey(TEAMS_CHANNEL, teamsTask.id)]);
  assert.deepEqual(posted, [], "nothing is posted into the conversation");
  // A seal naming another automation, or the same button in another conversation, is refused.
  const forged: any = await controls.onInvoke({ type: "invoke", name: "task/fetch", id: "invoke-2", replyToId: "reply-1", from: { id: TEAMS_OTHER },
    conversation: { id: `${TEAMS_RAW};messageid=${THREAD}`, conversationType: "channel" }, channelData: { tenant: { id: "tenant-1" } },
    serviceUrl: "https://smba.trafficmanager.net/teams/", value: { data: { ...automation.data, p: spaceTask.id } } });
  assert.match(JSON.stringify(forged), /belongs to a different conversation/);

  // Google Chat: a card only the clicker can see.
  const chat = { conversationId: "spaces/AAA", sessionKey: SPACE_THREAD, authorId: "" };
  assert.match(JSON.stringify(chatMenu.replyMenuCard({ menu: { ...chat, dashboard: true, automationId: spaceTask.id }, capabilities: { buttons: true } })), /⏰ Automation[\s\S]*📂 Files[\s\S]*📊 Dashboard/);
  // Without click delivery the typed menu names its command, with the automation's id.
  assert.match(JSON.stringify(chatMenu.replyMenuCard({ menu: { ...chat, automationId: spaceTask.id }, capabilities: { buttons: false } })), new RegExp(`Automation: /automation ${spaceTask.id} · Files: /files`));
  const posts: any[] = [], g = minting();
  const chatConn = { platform: "googlechat", botUserId: "users/bot", capabilities: { buttons: true, modals: false }, api: { listMembers: async () => spaceMembers },
    post: async () => assert.fail("nothing is posted into the conversation"), postCard: async (payload: any) => { posts.push(payload); return { ...payload, messageId: "spaces/AAA/messages/p" }; }, updateCard: async () => {} };
  const chatControls = createGoogleChatControls({ connector: chatConn, log: { warn() {} }, authorize: async () => { throw new Error("no workspace is opened for a link"); }, launch: g.launch });
  const menu = chatMenu.replyMenuCard({ menu: { ...chat, automationId: spaceTask.id, automationOnly: true }, capabilities: { buttons: true, modals: false } });
  const buttons = menu.sections.flatMap((section: any) => section.widgets).flatMap((widget: any) => widget.buttonList?.buttons || []);
  assert.deepEqual(buttons.map((item: any) => item.text), ["⏰ Automation"]);
  await chatControls.onCard({ conversationId: SPACE, rawConversationId: "spaces/AAA", userId: GCHAT, threadKey: SPACE_THREAD,
    raw: { senderName: GCHAT_NAME }, messageId: "spaces/AAA/messages/answer", action: buttons[0].onClick.action, formInputs: {} });
  assert.equal(posts.at(-1).privateTo, GCHAT_NAME);
  assert.equal(posts.at(-1).text, "Automation settings");
  assert.match(JSON.stringify(posts.at(-1).card), /Open automation settings/);
  assert.deepEqual([g.minted.at(-1)!.platform, g.minted.at(-1)!.userId, g.minted.at(-1)!.next], ["googlechat", GCHAT, automationKey(SPACE, spaceTask.id)]);
});

// The member list is how the gateway knows who may see a conversation. When the chat system does
// not answer that read, the click handler cannot tell a member from a stranger: it says so (this
// is not a refusal of the person), privately, and no sign-in link is made for anyone.
const UNSURE = "Your access to this conversation could not be confirmed right now. Try again in a moment.";

test("Slack: when the member list cannot be read, a Dashboard or Call click is told its access could not be confirmed, privately, and gets no link", async (t) => {
  const { handleReplyDashboardAction } = await load("../src/slack/reply-dashboard.js");
  const { handleReplyCallAction } = await load("../src/slack/call-button.js");
  await people();
  await setUser("U_MEMBER", { approved: true, isAdmin: false, name: "Member" });
  await upsertChannelEntry("GPRIVATE2", { name: "private-two", type: "private" });
  await saveChannelMeta((await getChannelEntry("GPRIVATE2")).slug, { access: "approved" });
  const w = await web(t);
  const sent: any[] = [];
  let roster: () => Promise<{ members: string[] }> = async () => { throw Object.assign(new Error("An API error occurred: ratelimited"), { data: { ok: false, error: "ratelimited" } }); };
  const client = { ...w.slack.client, conversations: { members: () => roster() },
    chat: { postEphemeral: async (payload: any) => { sent.push(payload); }, postMessage: async () => assert.fail("nothing is posted into the conversation") } };
  const click = (handler: any, user: string) => handler({ ack: async () => {}, client,
    body: { user: { id: user }, channel: { id: "GPRIVATE2" }, team: { id: "T_WORK" } }, action: { value: JSON.stringify({ o: "open", c: "GPRIVATE2", t: "100.000001", u: SLACK }) } },
    { teamId: "T_WORK", baseUrl: w.base, available: () => true });
  for (const handler of [handleReplyDashboardAction, handleReplyCallAction]) {
    for (const user of [SLACK, "U_MEMBER"]) {
      const before = sent.length;
      await click(handler, user);
      assert.equal(sent.length, before + 1);
      assert.deepEqual([sent.at(-1).user, sent.at(-1).text, sent.at(-1).blocks], [user, UNSURE, undefined]);
      assert.doesNotMatch(JSON.stringify(sent.at(-1)), GRANT);
    }
  }
  // The same clicks once the member list answers: the person was never refused.
  roster = async () => ({ members: [SLACK, "U_MEMBER"] });
  forgetListMemberships();
  for (const handler of [handleReplyDashboardAction, handleReplyCallAction]) {
    await click(handler, "U_MEMBER");
    assert.match(JSON.stringify(sent.at(-1)), GRANT);
  }
});

test("Google Chat: when the member list cannot be read, a Dashboard or Call click is told its access could not be confirmed, in a card only the clicker sees, and no link is minted", async () => {
  const { createGoogleChatControls } = await load("../src/platforms/googlechat/controls.js");
  await people();
  let members: () => Promise<Array<{ id: string }>> = async () => { throw Object.assign(new Error("Google Chat 503"), { status: 503 }); };
  const failing = { platform: "googlechat", botUserId: "users/bot", ready: () => true, capabilities: { buttons: true, modals: false }, api: { listMembers: () => members() },
    post: async () => assert.fail("nothing is posted into the conversation"), postCard: async (payload: any) => { posts.push(payload); return { ...payload, messageId: "spaces/AAA/messages/p" }; }, updateCard: async () => {} };
  registerTransport("googlechat", { getConnector: () => failing });
  const posts: any[] = [], m = minting();
  const controls = createGoogleChatControls({ connector: failing, log: { warn() {} }, authorize: async () => { throw new Error("no workspace is opened for a link"); }, launch: m.launch });
  const menu = chatMenu.replyMenuCard({ menu: { conversationId: "spaces/AAA", sessionKey: SPACE_THREAD, authorId: GCHAT, dashboard: true, call: true }, capabilities: { buttons: true, modals: false } });
  const button = (name: string) => menu.sections.flatMap((section: any) => section.widgets).flatMap((widget: any) => widget.buttonList?.buttons || []).find((item: any) => item.onClick?.action?.function === name);
  const click = (name: string) => controls.onCard({ conversationId: SPACE, rawConversationId: "spaces/AAA", userId: GCHAT, threadKey: SPACE_THREAD,
    raw: { senderName: GCHAT_NAME }, messageId: "spaces/AAA/messages/answer", action: button(name).onClick.action, formInputs: {} });
  for (const kind of ["dashboard", "call"]) {
    const before = posts.length;
    await click(`menu.${kind}`);
    assert.equal(posts.length, before + 1, kind);
    assert.equal(posts.at(-1).privateTo, GCHAT_NAME, "a card only the clicker can see");
    assert.ok(JSON.stringify(posts.at(-1).card).includes(UNSURE), JSON.stringify(posts.at(-1).card));
    assert.doesNotMatch(JSON.stringify(posts.at(-1)), GRANT);
  }
  assert.deepEqual(m.minted, [], "no link was minted");
  // The same clicks once the member list answers.
  members = async () => [{ id: GCHAT_NAME }];
  forgetListMemberships();
  for (const kind of ["dashboard", "call"]) await click(`menu.${kind}`);
  assert.equal(m.minted.length, 2);
});

// ── voice calls bound to another chat system's thread ────────────────────────────────────────
class FakeSession extends EventEmitter {
  ready = false; texts: string[] = []; options: unknown;
  constructor(options: unknown) { super(); this.options = options; }
  sendAudio() { return this.ready; }
  sendText(text: string) { this.texts.push(text); return true; }
  sendToolResponse() { return true; }
  close() {}
}
function callManager() {
  const posted: any[] = [];
  const manager = createCallManager({
    getConfig: () => ({ enabled: true, apiKey: "AIzaTestKey_0123456789abc", model: "gemini-3.8-live", voice: "Kore" }),
    createSession: (options: unknown) => new FakeSession(options),
    runner: async () => ({ content: "Done.", engine: "claude", usage: {} }), queue: createRunQueue(), progress: () => null,
    deliver: async () => {}, record: async () => {}, log: async () => {}, directory: async () => null,
    post: async (_client: unknown, args: any) => { posted.push(args); return { messageId: `${posted.length}00` }; },
    directMessage: async (_client: unknown, args: any) => { posted.push(args); return { messageId: "900", conversationId: "teams:dm" }; },
    readThread: async () => [], saveMemory: async () => ({ saved: false }), loadHistory: async () => [], saveHistory: async () => {},
    endCallGraceMs: 5, idleMs: 60_000,
  });
  return { manager, posted };
}

test("the call manager binds a Teams thread for a member of the conversation and refuses a non-member, a stranger's thread and a disconnected Teams", async (t) => {
  await people();
  connectTeams();
  const { manager } = callManager();
  t.after(() => manager.endAll());
  // Admitted by the real conversation service and Teams surface: approval, policy, live roster.
  const call = await manager.start({ ownerId: TEAMS, channelId: TEAMS_CHANNEL, threadTs: THREAD, client: teamsConnector, teamId: "@msteams" });
  assert.equal(call.bound.channelId, TEAMS_CHANNEL);
  assert.equal(call.bound.threadTs, THREAD);
  await manager.end(call.id, TEAMS, "test");
  // A member who is not in the thread still reaches an agent thread of a conversation they can see.
  const other = await manager.start({ ownerId: TEAMS_OTHER, channelId: TEAMS_CHANNEL, threadTs: THREAD, client: teamsConnector, teamId: "@msteams" });
  assert.equal(other.bound.threadTs, THREAD);
  await manager.end(other.id, TEAMS_OTHER, "test");
  // Not a member right now: refused, and no call is left behind.
  teamsRoster = [TEAMS_OTHER];
  await assert.rejects(manager.start({ ownerId: TEAMS, channelId: TEAMS_CHANNEL, threadTs: THREAD, client: teamsConnector, teamId: "@msteams" }), (error: any) => error.status === 403);
  await assert.rejects(manager.start({ ownerId: TEAMS, channelId: TEAMS_CHANNEL, client: teamsConnector, teamId: "@msteams" }), (error: any) => error.status === 403);
  assert.equal(manager.size(), 0);
  // An unlinked Teams account cannot bind a Slack or a Google Chat conversation.
  teamsRoster = [TEAMS, TEAMS_OTHER];
  await assert.rejects(manager.start({ ownerId: TEAMS, channelId: SPACE, threadTs: SPACE_THREAD, client: teamsConnector, teamId: "@msteams" }), (error: any) => error.status === 403 || error.status === 503);
  await assert.rejects(manager.start({ ownerId: TEAMS, channelId: SLACK_CHANNEL, client: teamsConnector, teamId: "@msteams" }), (error: any) => error.status === 403 || error.status === 503);
  assert.equal(manager.size(), 0);
});

test("the dashboard starts a call on a Teams thread for a member's session and refuses a non-member; a ?call= link opens it bound", async (t) => {
  await people();
  connectTeams();
  const { manager } = callManager();
  t.after(() => manager.endAll());
  const w = await web(t, { calls: manager });
  // The private link a `/call` answer carries: redeemed, it opens the dashboard bound to the thread.
  const launch = await w.link("msteams", TEAMS, activityCallPath(TEAMS_CHANNEL, THREAD));
  const session = await w.signIn(launch);
  assert.match(session.url, /\?call=teams%3A19%3Awork%40thread\.tacv2&thread=1700000000000$/);
  assert.ok(session.html.includes(`"callTarget":{"channelId":"${TEAMS_CHANNEL}","threadTs":"${THREAD}"}`));
  // The thread's row offers Call, by the server's own mark.
  assert.equal((await rows(session)).rows[0].call, true);
  const started = await session.post("/call/start", { channelId: TEAMS_CHANNEL, threadTs: THREAD });
  assert.equal(started.status, 200);
  const call = (await started.json()) as { id: string; bound: { channelId: string; threadTs: string } };
  assert.deepEqual([call.bound.channelId, call.bound.threadTs], [TEAMS_CHANNEL, THREAD]);
  assert.equal(manager.get(call.id).ownerId, TEAMS, "the caller is the session account");
  assert.equal(manager.get(call.id).client, teamsConnector, "reached through its own chat system");
  assert.equal((await session.post(`/call/${call.id}/end`)).status, 200);
  // Malformed and unknown targets.
  assert.equal((await session.post("/call/start", { channelId: "bad!", threadTs: "" })).status, 400);
  assert.equal((await session.post("/call/start", { channelId: TEAMS_CHANNEL, threadTs: "1700000000999" })).status, 400);
  assert.ok((await (await session.get("?call=bad!")).text()).includes('"callTarget":null'));
  // Another person's session cannot touch this account's call; a non-member cannot start one.
  const other = await w.signIn(await w.link("msteams", TEAMS_OTHER));
  teamsRoster = [TEAMS];
  const refused = await other.post("/call/start", { channelId: TEAMS_CHANNEL, threadTs: THREAD });
  assert.equal(refused.status, 403);
  assert.equal(manager.size(), 0);
  // A Slack conversation is not this unlinked Teams account's to call from.
  teamsRoster = [TEAMS, TEAMS_OTHER];
  const slackCall = await session.post("/call/start", { channelId: SLACK_CHANNEL, threadTs: "100.000001" });
  assert.ok(slackCall.status === 403 || slackCall.status === 503, String(slackCall.status));
  assert.equal(manager.size(), 0);
});

test("the Automations board carries a run's stored thread link for another chat system, and none where there is none", async () => {
  const entries = await people();
  connectTeams();
  const { addSchedule } = await load("../src/config/schedules.js");
  const { createScheduleRun, updateScheduleRun } = await load("../src/gateway/schedule-runs.js");
  const schedule = addSchedule({ channelId: TEAMS_CHANNEL, slug: entries.teams.slug, cron: "0 9 * * *", prompt: "p", description: "Daily numbers", createdBy: TEAMS });
  const access = { user: { approved: true, isAdmin: false }, allows: async () => true };
  const board = await automationBoard(access, TEAMS, { teamId: "@msteams" });
  assert.equal(board.teamId, "", "a binding is never handed to the page as a Slack workspace");
  const item = board.automations.find((row: any) => row.id === schedule.id);
  assert.ok(item);
  assert.equal(item.lastRun?.url, undefined, "no run, no link");
  // A run delivered into a thread the gateway indexes carries that thread's own stored link.
  const run = createScheduleRun(schedule);
  updateScheduleRun(run.id, { status: "succeeded", engineStatus: "succeeded", thread: THREAD, endedMs: Date.now() });
  const withRun = (await automationBoard(access, TEAMS, {})).automations.find((row: any) => row.id === schedule.id);
  assert.match(withRun.lastRun.url, /^https:\/\/teams\.microsoft\.com\//);
  const { automationRuns } = await load("../src/gateway/automations-view.js");
  assert.match((await automationRuns(access, { ...entries.teams, channelId: TEAMS_CHANNEL }, schedule.id, TEAMS))[0].url, /^https:\/\/teams\.microsoft\.com\//);
  // A run whose thread the gateway holds no link for shows none, and never a Slack-shaped one.
  updateScheduleRun(run.id, { thread: "1700000000999" });
  const unlinked = await automationBoard(access, TEAMS, { teamId: "T_WORK" });
  assert.equal(unlinked.automations.find((row: any) => row.id === schedule.id).lastRun.url, undefined);
  assert.doesNotMatch(JSON.stringify(unlinked.automations), /slack:\/\/|app\.slack\.com/);
});
