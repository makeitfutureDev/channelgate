import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
process.env.CG_BIND_HOST = "127.0.0.1";
const { runTeamsDoctor, decodeTokenClaims, evaluatePermissions, tokenRemedy } = await import("../src/platforms/msteams/doctor.ts");
const { recentTeamsInstallers } = await import("../src/platforms/msteams/doctor-route.ts");
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { logEvent } = await import("../src/util/logger.js");
const { createWebApp } = await import("../src/web/app.js");

const SECRET = "doctor-fixture-client-secret";
const jwt = claims => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;
const config = (extra = {}) => ({ appId: "11111111-1111-1111-1111-111111111111", appPassword: SECRET, tenantId: "22222222-2222-2222-2222-222222222222",
  publicUrl: "https://gateway.example", allMessageEvents: false, filesEnabled: false, fileDriveIds: [], ...extra });
const authWith = ({ bot = async () => "fixture-bot-access-value", graph = async () => jwt({ roles: [] }) } = {}) => options => ({
  token: options.scope.includes("botframework") ? bot : graph,
});
const endpoints = (statuses = {}) => {
  const calls = [];
  return { calls, fetchImpl: async (url, init) => {
    calls.push({ url, init });
    const status = statuses[new URL(url).pathname];
    if (status instanceof Error) throw status;
    return { status: status ?? 401, headers: new Headers(), body: null };
  } };
};

test("token claims are decoded for roles only, and permissions are compared with enabled features", () => {
  assert.deepEqual(decodeTokenClaims(jwt({ roles: ["Sites.Selected", "ChannelMessage.Read.All", "Sites.Selected"], tid: "t" })).roles, ["ChannelMessage.Read.All", "Sites.Selected"]);
  assert.deepEqual(decodeTokenClaims("not-a-jwt").roles, []);
  const checks = Object.fromEntries(evaluatePermissions(["ChannelMessage.Read.All", "OnlineMeetings.Read.All"],
    config({ allMessageEvents: true, filesEnabled: true, meetingTranscripts: true })).map(check => [check.id, check]));
  assert.equal(checks["graph-channel-messages"].status, "ok");
  assert.equal(checks["graph-chat-messages"].status, "warn");
  assert.match(checks["graph-chat-messages"].remedy, /ChatMessage\.Read\.Chat/);
  assert.equal(checks["graph-files"].status, "fail");
  assert.equal(checks["graph-transcripts"].status, "fail");
  assert.match(checks["graph-transcripts"].detail, /OnlineMeetingTranscript\.Read\.All/);
  assert.doesNotMatch(checks["graph-transcripts"].detail, /OnlineMeetings\.Read\.All,/);
  const off = Object.fromEntries(evaluatePermissions([], config()).map(check => [check.id, check.status]));
  assert.deepEqual(Object.values(off), ["skip", "skip", "skip", "skip"]);
  assert.match(tokenRemedy("Teams token request failed (401): AADSTS7000215: Invalid client secret"), /client secret is wrong/);
  assert.match(tokenRemedy("AADSTS700016: Application not found"), /not registered in this tenant/);
});

test("a healthy deployment passes, and no report carries a secret or a token", async () => {
  const e = endpoints({ "/api/teams/notifications": 400 });
  const graphToken = jwt({ roles: ["ChannelMessage.Read.All", "ChatMessage.Read.All", "Sites.Selected"], tid: "t" });
  const report = await runTeamsDoctor({
    config: config({ allMessageEvents: true, filesEnabled: true, fileDriveIds: ["b!drive"] }),
    connection: { connected: true }, createAuth: authWith({ graph: async () => graphToken }), fetchImpl: e.fetchImpl,
    graphSubscriptions: { status: async () => ({ subscriptions: [{ conversationId: "teams:a", active: true, lastErrorStatus: null }], lastReconcile: { ok: true, at: "now", missing: [], orphaned: [] } }), reconcile: async () => ({}) },
  });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const byId = Object.fromEntries(report.checks.map(check => [check.id, check.status]));
  assert.equal(byId.endpoint, "ok");
  assert.equal(byId.notifications, "ok");
  assert.equal(byId.subscriptions, "ok");
  assert.equal(byId["graph-transcripts"], "skip");
  assert.deepEqual(e.calls.map(call => [call.url, call.init.redirect, call.init.headers.authorization]), [
    ["https://gateway.example/api/teams/messages", "manual", undefined],
    ["https://gateway.example/api/teams/notifications", "manual", undefined],
  ]);
  const serialized = JSON.stringify(report);
  for (const secret of [SECRET, "fixture-bot-access-value", graphToken]) assert.ok(!serialized.includes(secret));
});

test("each broken dependency fails with its remedy", async () => {
  const badSecret = await runTeamsDoctor({ config: config(), createAuth: authWith({ bot: async () => { throw new Error("Teams token request failed (401): AADSTS7000215: Invalid client secret provided."); } }), fetchImpl: endpoints().fetchImpl });
  const bot = badSecret.checks.find(check => check.id === "bot-token");
  assert.equal(bot.status, "fail");
  assert.match(bot.remedy, /client secret is wrong/);
  assert.equal(badSecret.ok, false);
  const unreachable = await runTeamsDoctor({ config: config(), createAuth: authWith(), fetchImpl: endpoints({ "/api/teams/messages": Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }) }).fetchImpl });
  const endpoint = unreachable.checks.find(check => check.id === "endpoint");
  assert.equal(endpoint.status, "fail");
  assert.match(endpoint.detail, /ENOTFOUND/);
  assert.match(endpoint.remedy, /hairpin/);
  const redirect = await runTeamsDoctor({ config: config(), createAuth: authWith(), fetchImpl: endpoints({ "/api/teams/messages": 302 }).fetchImpl });
  assert.match(redirect.checks.find(check => check.id === "endpoint").detail, /redirect/);
  const http = await runTeamsDoctor({ config: config({ publicUrl: "http://gateway.example" }), createAuth: authWith(), fetchImpl: endpoints().fetchImpl });
  assert.match(http.checks.find(check => check.id === "endpoint").detail, /not HTTPS/);
  const multi = await runTeamsDoctor({ config: config({ tenantId: "", allMessageEvents: true }), createAuth: authWith(), fetchImpl: endpoints().fetchImpl });
  assert.equal(multi.checks.find(check => check.id === "config").status, "fail");
  assert.equal(multi.checks.find(check => check.id === "graph-token").status, "fail");
  const missing = await runTeamsDoctor({ config: { ...config(), appPassword: "" }, createAuth: () => { throw new Error("must not be called"); }, fetchImpl: endpoints().fetchImpl });
  assert.equal(missing.checks.find(check => check.id === "config").status, "fail");
  assert.equal(missing.checks.find(check => check.id === "bot-token").status, "skip");
  const refused = await runTeamsDoctor({ config: config({ allMessageEvents: true }), createAuth: authWith({ graph: async () => jwt({ roles: ["ChannelMessage.Read.All"] }) }), fetchImpl: endpoints({ "/api/teams/notifications": 400 }).fetchImpl,
    graphSubscriptions: { status: async () => ({ subscriptions: [{ conversationId: "teams:a", active: false, lastErrorStatus: 403 }], lastReconcile: null }), reconcile: async () => ({}) } });
  const subs = refused.checks.find(check => check.id === "subscriptions");
  assert.equal(subs.status, "warn");
  assert.match(subs.detail, /1 refused/);
  assert.match(subs.detail, /Not reconciled/);
});

test("installers are listed with their current approval; membership events never approve them", async () => {
  await setUser("29:doctor-installer", { platform: "msteams", name: "Installer" });
  await logEvent("teams_conversation_lifecycle", { channel: "teams:a:1", author: "29:doctor-installer", platform: "msteams", kind: "installed", scope: "personal" });
  await logEvent("teams_conversation_lifecycle", { channel: "teams:19:g", author: "29:doctor-member", platform: "msteams", kind: "members-added", scope: "group" });
  const list = await recentTeamsInstallers();
  const installer = list.find(item => item.userId === "29:doctor-installer");
  assert.equal(installer.approved, false);
  assert.equal(installer.scope, "personal");
  assert.ok(!list.some(item => item.userId === "29:doctor-member"));
});

const transport = { graphSubscriptions: { status: async () => ({ subscriptions: [], lastReconcile: { ok: true } }), reconcile: async () => ({ ok: true, recreated: 0 }) } };
const app = createWebApp({ slack: { snapshot: () => ({ connected: false }), getClient: () => null },
  transports: { msteams: { snapshot: () => ({ connected: false }), getTransport: () => transport } } });
const server = await new Promise(resolve => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

test("the doctor is admin-only, and reconcile needs the admin request guard", async () => {
  saveSettings({ adminPassword: "doctor-test-password", teamsAppId: "", teamsAppPassword: "" });
  assert.equal((await fetch(`${base}/api/teams/doctor`)).status, 401);
  assert.equal((await fetch(`${base}/api/teams/doctor/reconcile`, { method: "POST" })).status, 401);
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "doctor-test-password" }) });
  const cookie = login.headers.get("set-cookie").split(";", 1)[0];
  const response = await fetch(`${base}/api/teams/doctor`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const report = await response.json();
  assert.equal(report.checks.find(check => check.id === "config").status, "fail");
  assert.equal((await fetch(`${base}/api/teams/doctor/reconcile`, { method: "POST", headers: { cookie } })).status, 403);
  const reconciled = await fetch(`${base}/api/teams/doctor/reconcile`, { method: "POST", headers: { cookie, "x-cg-request": "1" } });
  assert.equal(reconciled.status, 200);
  assert.equal((await reconciled.json()).ok, true);
});

test("the doctor page renders server text as text and approves only through the Users API on a click", async () => {
  const { readFile } = await import("node:fs/promises");
  const { settingsShellSections } = await import("./settings-release.js");
  const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  // The doctor is the admin shell's, or the dashboard release Settings page's once it renders the
  // chat connections (ui/admin-pages/settings/doctor.ts; the shell declares the Teams card's doctor).
  if (!settingsShellSections()) {
    const doctor = await readFile(new URL("../ui/admin-pages/settings/doctor.ts", import.meta.url), "utf8");
    assert.doesNotMatch(doctor, /innerHTML|insertAdjacentHTML|outerHTML/);
    assert.match(doctor, /`\/api\/users\/\$\{encodeURIComponent\(String\(person\.userId\)\)\}`, \{ approved: true \}/);
    assert.match(doctor, /if \(!confirmed\) return;/);
    assert.match(doctor, /addEventListener\("click", \(\) => onApprove!\(person, approve\)\)/);
    for (const id of ["teams-doctor-run", "teams-doctor-reconcile", "teams-doctor-result"]) assert.match(app, new RegExp(`"${id}"`));
    assert.match(app, /path: "\/api\/teams\/doctor"/);
    const connections = await readFile(new URL("../ui/admin-pages/settings/connections.ts", import.meta.url), "utf8");
    assert.match(connections, /doctorBlock\(part\.doctor, ctx\)/);
    return;
  }
  const source = await readFile(new URL("../public/admin-teams-doctor.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.match(source, /\/api\/users\/\$\{encodeURIComponent\(person\.userId\)\}/);
  assert.match(source, /approved: true/);
  assert.match(source, /addEventListener\("click", \(\) => onApprove/);
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  for (const id of ["teams-doctor-run", "teams-doctor-reconcile", "teams-doctor-result"]) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(app, /mountTeamsDoctor\(\)/);
});
