// The Composio script relay (src/mcp/composio-exec.js): container scripts call Composio in SDK mode
// with no key, as exactly the identity the run's capability signs; any user id only for a current
// admin in an Admin-mode channel. Also the composio-exec capability scope, the per-turn grant file
// and the bundled client over a real unix socket.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { ensureTestEnv, trackTempDir } from "./helpers.js";

ensureTestEnv();
process.env.CG_APPROVAL_SECRET = "composio-exec-signing-secret";
const SECRET = "composio-exec-signing-secret";
const { mintGatewayCapability, verifyGatewayCapability } = await import("../src/gateway/mcp-capability.js");
const { createComposioExecHandler, safeAccount } = await import("../src/mcp/composio-exec.js");
const { serveMcpConnection } = await import("../src/mcp/socket-server.js");
const { writeComposioExecGrant, composioExecGrants } = await import("../src/gateway/composio-exec-grant.js");
const { markLive } = await import("../src/gateway/egress/liveness.js");
const { connectComposio } = await import("../src/gateway/gateway-usage/scripts/composio.mjs");

const CHANNEL = "C_EXEC";
const USER_ID = "slack:T1:user:U_AUTHOR";
const AGENT_ID = "slack:T1:channel:C_EXEC";
const sessions = [
  { kind: "user", url: "https://backend.composio.dev/tool_router/u/mcp", id: USER_ID },
  { kind: "channel", url: "https://backend.composio.dev/tool_router/c/mcp", id: AGENT_ID },
];
const claims = (over = {}) => ({ channelId: CHANNEL, slug: "exec", authorId: "U_AUTHOR", threadKey: "1.1", principalTrusted: true, composioSessions: sessions, ...over });

// Tool definitions carry the hint tags the live connector returned on 2026-12-12 (read tools
// `readOnlyHint`, writes `createHint` / `destructiveHint`); a slug missing from `tags` has none.
const TAGS = {
  GMAIL_FETCH_EMAILS: ["readOnlyHint", "openWorldHint"],
  GMAIL_SEND_EMAIL: ["createHint", "openWorldHint"],
  GMAIL_DELETE_MESSAGE: ["destructiveHint"],
  GMAIL_ADD_LABEL_TO_EMAIL: ["readOnlyHint"],
  SLACK_OPEN_CONVERSATION: ["readOnlyHint"],
  SLACK_JOIN_CONVERSATION: ["readOnlyHint"],
};
function fakeSdk({ accounts = {}, toolkits = { GMAIL_FETCH_EMAILS: "gmail", GMAIL_SEND_EMAIL: "gmail", GMAIL_DELETE_MESSAGE: "gmail", GMAIL_ADD_LABEL_TO_EMAIL: "gmail", GMAIL_LIST_DRAFTS: "gmail", SLACK_JOIN_CONVERSATION: "slack", SLACK_OPEN_CONVERSATION: "slack", NOTION_SEARCH: "notion" }, tags = TAGS } = {}) {
  const calls = [];
  return {
    calls,
    tools: {
      async getRawComposioToolBySlug(slug) {
        if (!toolkits[slug]) throw new Error("not found");
        return { slug, name: slug, toolkit: { slug: toolkits[slug] }, inputParameters: { type: "object" }, ...(tags[slug] ? { tags: tags[slug] } : {}) };
      },
      async execute(slug, body) { calls.push({ slug, body }); return { successful: true, data: { ok: slug }, error: null }; },
    },
    connectedAccounts: {
      async list(query) {
        const users = query.userIds || Object.keys(accounts);
        const items = users.flatMap((u) => (accounts[u] || []).map((a) => ({ ...a, user_id: u, state: { access_token: "SECRET-TOKEN" }, data: { refresh: "SECRET" } })))
          .filter((a) => !query.toolkitSlugs || query.toolkitSlugs.includes(a.toolkit.slug));
        return { items, nextCursor: null };
      },
    },
  };
}

function handler({ sdk = fakeSdk(), claimsOver = {}, admin = false, adminMode = false, other = false, allowedApps = null, mode = "sdk", ok = true, approval = { allow: false }, logs = null, seams = {}, verify = null } = {}) {
  const approvals = [];
  const handle = createComposioExecHandler({
    verify: verify || (() => (ok ? { ok: true, claims: claims(claimsOver) } : { ok: false, reason: "idle" })),
    client: () => sdk,
    requestApproval: async (body) => { approvals.push(body); return approval; },
    mode: () => mode,
    policy: () => ({ allowedApps }),
    entitlement: () => {},
    loadMeta: async () => ({ adminMode }),
    loadIsAdmin: async () => admin,
    otherPersonActive: typeof other === "function" ? other : () => other,
    log: logs ? (event, fields) => { logs.push({ event, ...fields }); } : () => {},
    ...seams,
  });
  return { handle, sdk, approvals };
}

const gmail = (id, alias) => ({ id, alias, status: "ACTIVE", isDisabled: false, toolkit: { slug: "gmail" } });

test("capability scopes are disjoint: an exec grant opens only the relay", () => {
  const base = { secret: SECRET, channelId: CHANNEL, slug: "exec", authorId: "U_AUTHOR", threadKey: "1.1", origin: "slack_foreground", engine: "claude", composioSessions: sessions };
  const exec = mintGatewayCapability({ ...base, scope: "composio-exec" });
  const tools = mintGatewayCapability(base);
  assert.equal(verifyGatewayCapability(exec, { secret: SECRET }).ok, false, "exec token is not a gateway-tools token");
  assert.equal(verifyGatewayCapability(exec, { secret: SECRET, scope: "composio-exec" }).ok, true);
  assert.equal(verifyGatewayCapability(tools, { secret: SECRET, scope: "composio-exec" }).ok, false, "a run token does not open the relay");
  assert.throws(() => mintGatewayCapability({ ...base, scope: "anything" }), /scope/);
  assert.throws(() => mintGatewayCapability({ ...base, composioSessions: [{ kind: "user", url: "https://x", id: 5 }] }), /Composio/);
});

test("identity user/agent executes as the signed user id, with the single active account", async () => {
  const sdk = fakeSdk({ accounts: { [USER_ID]: [gmail("ca_1")], [AGENT_ID]: [gmail("ca_2")] } });
  const { handle } = handler({ sdk });
  const who = await handle({ op: "whoami" });
  assert.deepEqual(who, { mode: "sdk", user: USER_ID, agent: AGENT_ID, adminWide: false });
  const r = await handle({ op: "execute", identity: "user", tool: "GMAIL_FETCH_EMAILS", arguments: { max_results: 2 } });
  assert.equal(r.successful, true);
  assert.deepEqual(sdk.calls[0], { slug: "GMAIL_FETCH_EMAILS", body: { userId: USER_ID, connectedAccountId: "ca_1", arguments: { max_results: 2 }, dangerouslySkipVersionCheck: true } });
  await handle({ op: "execute", identity: "agent", tool: "GMAIL_FETCH_EMAILS", version: "20250909_00" });
  assert.equal(sdk.calls[1].body.userId, AGENT_ID);
  assert.equal(sdk.calls[1].body.version, "20250909_00");
});

test("account listing never carries connection credentials", async () => {
  const sdk = fakeSdk({ accounts: { [USER_ID]: [gmail("ca_1", "work")] } });
  const { handle } = handler({ sdk });
  const { accounts } = await handle({ op: "accounts", identity: "user", toolkit: "gmail" });
  assert.equal(accounts.length, 1);
  assert.doesNotMatch(JSON.stringify(accounts), /SECRET/);
  assert.deepEqual(Object.keys(safeAccount({ id: "x", state: { a: 1 }, data: {}, params: {} })).sort(), ["id", "status", "toolkit", "userId"]);
});

test("refusals: no identity, unknown identity, missing grant, meta tools, apps policy, accounts", async () => {
  const sdk = fakeSdk({ accounts: { [USER_ID]: [gmail("ca_1"), gmail("ca_9", "home")], [AGENT_ID]: [] } });
  const { handle } = handler({ sdk, allowedApps: ["gmail", "slack"] });
  await assert.rejects(handle({ op: "execute", tool: "GMAIL_FETCH_EMAILS" }), /Choose the identity/);
  await assert.rejects(handle({ op: "execute", identity: "boss", tool: "GMAIL_FETCH_EMAILS" }), /identity must be/);
  await assert.rejects(handle({ op: "execute", identity: "user", tool: "COMPOSIO_REMOTE_WORKBENCH" }), /meta tools/);
  await assert.rejects(handle({ op: "execute", identity: "user", tool: "NOTION_SEARCH" }), /not enabled/);
  await assert.rejects(handle({ op: "execute", identity: "user", tool: "GMAIL_FETCH_EMAILS" }), /2 active gmail accounts: pass "account"/);
  await assert.rejects(handle({ op: "execute", identity: "user", tool: "GMAIL_FETCH_EMAILS", account: "ca_other" }), /not an active gmail account of this identity/);
  await handle({ op: "execute", identity: "user", tool: "GMAIL_FETCH_EMAILS", account: "home" });
  assert.equal(sdk.calls.at(-1).body.connectedAccountId, "ca_9");
  await assert.rejects(handle({ op: "execute", identity: "agent", tool: "GMAIL_FETCH_EMAILS" }), /no active gmail connection/);
  await assert.rejects(handle({ op: "nope" }), /Unknown op/);
  const untrusted = handler({ claimsOver: { principalTrusted: false } }).handle;
  await assert.rejects(untrusted({ op: "execute", identity: "user", tool: "GMAIL_FETCH_EMAILS" }), /no personal Composio identity/);
});

test("mode, entitlement and liveness are re-checked on every request", async () => {
  await assert.rejects(handler({ mode: "personal" }).handle({ op: "whoami" }), /only when the gateway runs Composio in SDK mode/);
  await assert.rejects(handler({ ok: false }).handle({ op: "whoami" }), /no longer active/);
});

test("a personal identity pauses while another person works here; the channel identity does not", async () => {
  const sdk = fakeSdk({ accounts: { [USER_ID]: [gmail("ca_1")], [AGENT_ID]: [gmail("ca_2")] } });
  const { handle } = handler({ sdk, other: true });
  await assert.rejects(handle({ op: "execute", identity: "user", tool: "GMAIL_FETCH_EMAILS" }), /Someone else's work is running in this conversation right now/);
  assert.equal((await handle({ op: "execute", identity: "agent", tool: "GMAIL_FETCH_EMAILS" })).successful, true);
});

test("any user id only for a current admin in an Admin-mode channel", async () => {
  const OTHER = "slack:T1:user:U_COLLEAGUE";
  const sdk = fakeSdk({ accounts: { [OTHER]: [gmail("ca_c")] } });
  await assert.rejects(handler({ sdk }).handle({ op: "execute", userId: OTHER, tool: "GMAIL_FETCH_EMAILS" }), /only be used by an admin, in a channel with Admin mode on/);
  await assert.rejects(handler({ sdk, admin: true }).handle({ op: "execute", userId: OTHER, tool: "GMAIL_FETCH_EMAILS" }), /Admin mode on/);
  await assert.rejects(handler({ sdk, adminMode: true }).handle({ op: "execute", userId: OTHER, tool: "GMAIL_FETCH_EMAILS" }), /Admin mode on/);
  await assert.rejects(handler({ sdk, admin: true, adminMode: true, claimsOver: { principalTrusted: false } }).handle({ op: "execute", userId: OTHER, tool: "GMAIL_FETCH_EMAILS" }), /Admin mode on/);
  await assert.rejects(handler({ sdk, admin: true, adminMode: true, other: true }).handle({ op: "execute", userId: OTHER, tool: "GMAIL_FETCH_EMAILS" }), /Someone else's work is running in this conversation right now/);
  const { handle } = handler({ sdk, admin: true, adminMode: true });
  assert.equal((await handle({ op: "whoami" })).adminWide, true);
  const r = await handle({ op: "execute", userId: OTHER, tool: "GMAIL_FETCH_EMAILS" });
  assert.equal(r.userId, OTHER);
  assert.equal(sdk.calls.at(-1).body.connectedAccountId, "ca_c");
  assert.ok((await handle({ op: "users", toolkit: "gmail" })).accounts.length >= 1);
  await assert.rejects(handler({ sdk }).handle({ op: "users" }), /only for an admin/);
  await assert.rejects(handle({ op: "execute", identity: "user", userId: OTHER, tool: "GMAIL_FETCH_EMAILS" }), /either identity or userId/);
});

// The real `@composio/core` client against a local API fixture: its typed `connectedAccounts.list`
// drops `user_id`, so the listing must name each account's owner through the raw API client — the
// `userId` an admin then passes to reach that person's account, with no project API key of their own.
test("an organization-wide listing names each account's Composio user id (real SDK client)", async (t) => {
  const http = await import("node:http");
  const { Composio } = await import("@composio/core");
  const OWNER = "slack:T1:user:U_OWNER";
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader("content-type", "application/json");
    if (!req.url.startsWith("/api/v3.1/connected_accounts")) { res.statusCode = 404; return res.end("{}"); }
    res.end(JSON.stringify({
      items: [{
        id: "ca_owner", user_id: OWNER, word_id: null, alias: "Work", status: "ACTIVE", status_reason: null, is_disabled: false,
        created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", toolkit: { slug: "gmail" },
        auth_config: { id: "ac_1", auth_scheme: "OAUTH2", is_composio_managed: true, is_disabled: false },
        state: { authScheme: "OAUTH2", val: { status: "ACTIVE", access_token: "SECRET-TOKEN" } }, data: { refresh_token: "SECRET" },
      }],
      next_cursor: null, total_pages: 1, current_page: 1, total_items: 1,
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const sdk = new Composio({ apiKey: "fixture-key", baseURL: `http://127.0.0.1:${server.address().port}`, disableVersionCheck: true, allowTracking: false });
  assert.equal((await sdk.connectedAccounts.list({ toolkitSlugs: ["gmail"] })).items[0].userId, undefined, "the typed SDK list drops the owner (why the raw client is used)");
  const { handle } = handler({ sdk, admin: true, adminMode: true });
  const { accounts } = await handle({ op: "users", toolkit: "gmail" });
  assert.deepEqual(accounts, [{ id: "ca_owner", toolkit: "gmail", status: "ACTIVE", userId: OWNER, alias: "Work", createdAt: "2026-12-01T00:00:00Z" }]);
  assert.ok(!JSON.stringify(accounts).includes("SECRET"), "no auth state leaves the daemon");
  assert.equal((await handle({ op: "accounts", identity: "user", toolkit: "gmail" })).accounts[0].userId, OWNER, "an owned listing keeps the id the API returned");
  assert.ok(requests.some((url) => url.includes("user_ids=")), "a per-identity listing filters by that user id");
});

test("Slack membership changes need the one-use approval card", async () => {
  const sdk = fakeSdk({ accounts: { [USER_ID]: [{ id: "ca_s", status: "ACTIVE", toolkit: { slug: "slack" } }] } });
  const denied = handler({ sdk });
  await assert.rejects(denied.handle({ op: "execute", identity: "user", tool: "SLACK_JOIN_CONVERSATION", arguments: { channel: "C9" } }), /one-use human approval/);
  assert.equal(denied.approvals.length, 1);
  assert.equal(sdk.calls.length, 0);
  const allowed = handler({ sdk, approval: { allow: true } });
  assert.equal((await allowed.handle({ op: "execute", identity: "user", tool: "SLACK_JOIN_CONVERSATION", arguments: { channel: "C9" } })).successful, true);
});

test("grant file: SDK-only, 0600, scoped, and the bundled client works end to end over the socket", async (t) => {
  assert.deepEqual(composioExecGrants({ composioUserEndpoint: { mode: "personal", url: "x" } }), []);
  assert.deepEqual(composioExecGrants({ principalTrusted: false, composioUserEndpoint: { mode: "sdk", url: sessions[0].url, identityId: USER_ID } }), []);
  const dir = trackTempDir(mkdtempSync("/tmp/cgexec-"));
  const none = await writeComposioExecGrant({ artifactRoot: dir, channelId: CHANNEL, slug: "exec", authorId: "U_AUTHOR", threadKey: "1.1", origin: "slack_foreground", engine: "claude" });
  assert.equal(none, null);
  const grant = await writeComposioExecGrant({
    artifactRoot: dir, cwd: "/work", channelId: CHANNEL, slug: "exec", authorId: "U_AUTHOR", threadKey: "1.1", origin: "slack_foreground", engine: "claude",
    composioUserEndpoint: { mode: "sdk", url: sessions[0].url, identityId: USER_ID },
    composioEndpoint: { mode: "sdk", url: sessions[1].url, identityId: AGENT_ID },
  });
  assert.equal(statSync(grant.file).mode & 0o777, 0o600);
  assert.match(grant.prefix, /Composio script relay for THIS turn/);
  assert.match(grant.prefix, /\/work\/\.claude\/skills\/gateway-usage\/scripts\/composio\.mjs/);
  const body = JSON.parse(readFileSync(grant.file, "utf8"));
  assert.equal(verifyGatewayCapability(body.capability, { secret: SECRET }).ok, false);
  assert.equal(verifyGatewayCapability(body.capability, { secret: SECRET, scope: "composio-exec" }).claims.composioSessions[0].id, USER_ID);

  // Point the grant at a test socket served by the real connection handler.
  const socketPath = path.join(dir, "mcp.sock");
  const sdk = fakeSdk({ accounts: { [USER_ID]: [gmail("ca_1")] } });
  const { saveSettings } = await import("../src/config/settings.js");
  saveSettings({ composioMode: "sdk" });
  markLive({ channelId: CHANNEL, ownerId: "U_AUTHOR", kind: "turn", id: "exec-turn" });
  const server = net.createServer((socket) => serveMcpConnection(socket, { secret: () => SECRET, log: null, composioExec: { client: () => sdk, entitlement: () => {} } }));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => server.close());
  const { writeFileSync } = await import("node:fs");
  const grantFile = path.join(dir, "grant.json");
  writeFileSync(grantFile, JSON.stringify({ ...body, socket: socketPath }), { mode: 0o600 });
  const composio = await connectComposio({ grant: grantFile });
  try {
    assert.equal((await composio.whoami()).user, USER_ID);
    const r = await composio.execute({ identity: "user", tool: "GMAIL_FETCH_EMAILS", arguments: { max_results: 1 } });
    assert.equal(r.successful, true);
    await assert.rejects(composio.execute({ identity: "user", tool: "COMPOSIO_SEARCH_TOOLS" }), /meta tools/);
  } finally {
    composio.close();
  }
  // A run (gateway-tools) token is refused by the relay at the hello.
  const runToken = mintGatewayCapability({ secret: SECRET, channelId: CHANNEL, slug: "exec", authorId: "U_AUTHOR", threadKey: "1.1", origin: "slack_foreground", engine: "claude" });
  writeFileSync(grantFile, JSON.stringify({ v: 1, socket: socketPath, capability: runToken }), { mode: 0o600 });
  await assert.rejects(connectComposio({ grant: grantFile }), /capability rejected/);
});

// ── A department's manager reads its people's connected accounts (owner decision 2026-12-12) ──
// `member: "<gateway user id>"` acts as that person's Composio identity, READ ONLY, while the
// run's author is a trusted principal who manages a department the person is in — read live from
// the real departments on every request. Uses and refused attempts are audited; arguments and
// results never are.
const departments = await import("../src/gateway/departments.ts");
const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const BY = { actor: "admin:test", source: "admin-ui" };
const TENANT = "11111111-2222-3333-4444-555555555555";
const MANAGER = "UMANAGER";
const MEMBER = "UMEMBER";
const TEAMS_MEMBER = "29:member-teams";
const CHAT_MEMBER = "gina@example.com";
const MEMBER_ID = "slack:T1:user:UMEMBER";
const TEAMS_MEMBER_ID = `msteams:${TENANT}:user:29:member-teams`;
await setUser(MANAGER, { name: "Mona Manager", approved: true });
await setUser("29:manager-teams", { name: "Mona on Teams", approved: true, platform: "msteams" });
await setUser(MANAGER, { activityIdentities: ["29:manager-teams"] });
await setUser(MEMBER, { name: "Max Member", approved: true });
await setUser("UOTHER", { name: "Olga Outside", approved: true });
await setUser("UMGRTWO", { name: "Mick Manager", approved: true });
await setUser(TEAMS_MEMBER, { name: "Tia on Teams", approved: true, platform: "msteams" });
await setUser(CHAT_MEMBER, { name: "Gina on Chat", approved: true, platform: "googlechat" });
saveSettings({ teamsTenantId: TENANT });
const sales = await departments.createDepartment({ name: "Relay Sales" }, BY);
const fullTeam = { managers: [MANAGER, "UMGRTWO"], members: [MEMBER, TEAMS_MEMBER, CHAT_MEMBER] };
await departments.setDepartmentPeople(sales.id, fullTeam, BY);

const managerClaims = (over = {}) => ({ authorId: MANAGER, composioWorkspace: "T1", ...over });
const deptHandler = (options = {}) => {
  const logs = [];
  const sdk = options.sdk || fakeSdk({ accounts: { [MEMBER_ID]: [gmail("ca_m")], [TEAMS_MEMBER_ID]: [gmail("ca_t")] } });
  return { ...handler({ sdk, logs, ...options, claimsOver: managerClaims(options.claimsOver) }), logs };
};
const refusedRows = (logs) => logs.filter((row) => row.event === "department_account_refused");
const noSecretsIn = (rows) => assert.doesNotMatch(JSON.stringify(rows), /max_results|SECRET|"data"|ok: GMAIL|arguments/);

test("a manager reads a member's account with a read-only tool; the call is audited without arguments or results", async () => {
  const { handle, sdk, logs } = deptHandler();
  const listed = await handle({ op: "accounts", member: MEMBER, toolkit: "gmail" });
  assert.equal(listed.userId, MEMBER_ID);
  assert.deepEqual(listed.accounts.map((a) => a.id), ["ca_m"]);
  assert.doesNotMatch(JSON.stringify(listed), /SECRET/);
  const r = await handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS", arguments: { max_results: 3 } });
  assert.equal(r.successful, true);
  assert.equal(r.userId, MEMBER_ID);
  assert.deepEqual(sdk.calls.at(-1), { slug: "GMAIL_FETCH_EMAILS", body: { userId: MEMBER_ID, connectedAccountId: "ca_m", arguments: { max_results: 3 }, dangerouslySkipVersionCheck: true } });
  const exec = logs.find((row) => row.event === "composio_exec");
  assert.deepEqual(exec, { event: "composio_exec", channel: CHANNEL, slug: "exec", author: MANAGER, identity: "department", member: MEMBER, department: sales.id, tool: "GMAIL_FETCH_EMAILS", ok: true });
  const reads = logs.filter((row) => row.event === "department_account_read");
  assert.deepEqual(reads.map((row) => [row.op, row.author, row.member, row.department, row.ok]), [["accounts", MANAGER, MEMBER, sales.id, true], ["execute", MANAGER, MEMBER, sales.id, true]]);
  assert.equal(reads[1].tool, "GMAIL_FETCH_EMAILS");
  assert.equal(reads[1].account, "ca_m");
  noSecretsIn(logs);
  // A manager over another manager of the same department (a manager is one of its people).
  const other = deptHandler({ sdk: fakeSdk({ accounts: { "slack:T1:user:UMGRTWO": [gmail("ca_2")] } }) });
  assert.equal((await other.handle({ op: "execute", member: "UMGRTWO", tool: "GMAIL_FETCH_EMAILS" })).successful, true);
});

test("write tools, untagged tools, a chosen version, meta tools and membership changes are refused on a member's account", async () => {
  const { handle, sdk, logs, approvals } = deptHandler();
  const cases = [
    [{ tool: "GMAIL_SEND_EMAIL", arguments: { to: "x@example.com", body: "secret body" } }, /changes data \(create\).*read only/, "write-hint"],
    [{ tool: "GMAIL_DELETE_MESSAGE" }, /changes data \(destructive\)/, "write-hint"],
    [{ tool: "GMAIL_ADD_LABEL_TO_EMAIL" }, /names an action that changes data \(ADD, LABEL\)/, "write-verb"],
    [{ tool: "GMAIL_LIST_DRAFTS" }, /no hint tags.*read only/, "no-tags"],
    [{ tool: "GMAIL_FETCH_EMAILS", version: "20250909_00" }, /version cannot be chosen on a department member's account/, "version"],
    [{ tool: "COMPOSIO_REMOTE_WORKBENCH" }, /meta tools/, "meta-tool"],
    [{ tool: "COMPOSIO_MANAGE_CONNECTIONS" }, /meta tools/, "meta-tool"],
    [{ tool: "SLACK_JOIN_CONVERSATION", arguments: { channel: "C9" } }, /JOIN/, "write-verb"],
    // Read-tagged and verb-free, but the chat-membership table flags it: refused, never carded.
    [{ tool: "SLACK_OPEN_CONVERSATION", arguments: { users: "U9" } }, /chat membership change never runs on a department member's account/, "membership"],
    [{ tool: "GMAIL_FETCH_EMAILS", arguments: [1] }, /arguments must be a JSON object/, "invalid-request"],
  ];
  const slackSdk = fakeSdk({ accounts: { [MEMBER_ID]: [gmail("ca_m"), { id: "ca_s", status: "ACTIVE", toolkit: { slug: "slack" } }] } });
  const withSlack = deptHandler({ sdk: slackSdk });
  for (const [request, words, reason] of cases) {
    const target = request.tool.startsWith("SLACK_") ? withSlack : { handle, logs };
    await assert.rejects(target.handle({ op: "execute", member: MEMBER, ...request }), words, request.tool);
    const row = refusedRows(target.logs).at(-1);
    assert.equal(row.reason, reason, request.tool);
    assert.equal(row.member, MEMBER);
    assert.equal(row.author, MANAGER);
    assert.equal(row.tool, request.tool);
  }
  assert.equal(sdk.calls.length, 0, "nothing ran");
  assert.equal(slackSdk.calls.length, 0, "nothing ran");
  assert.equal(approvals.length + withSlack.approvals.length, 0, "no approval card is ever posted for a member's account");
  noSecretsIn([...logs, ...withSlack.logs]);
  assert.doesNotMatch(JSON.stringify([...logs, ...withSlack.logs]), /secret body|x@example\.com/);
  // The allowed-apps policy and the account rules still hold.
  const narrow = deptHandler({ allowedApps: ["notion"] });
  await assert.rejects(narrow.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /not enabled/);
  assert.equal(refusedRows(narrow.logs).at(-1).reason, "app-not-allowed");
  await assert.rejects(handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS", account: "ca_someone_else" }), /not an active gmail account of this identity/);
  assert.equal(refusedRows(logs).at(-1).reason, "account");
  // The schema says whether a tool could run here, under the same authority.
  assert.equal((await handle({ op: "schema", tool: "GMAIL_FETCH_EMAILS", member: MEMBER })).departmentReadable, true);
  const send = await handle({ op: "schema", tool: "GMAIL_SEND_EMAIL", member: MEMBER });
  assert.equal(send.departmentReadable, false);
  assert.match(send.departmentRefusal, /read only/);
});

test("who may: not a manager, same person, untrusted principal, two selectors, someone else live here", async () => {
  // Someone outside the department, asked by its manager.
  const outside = deptHandler();
  await assert.rejects(outside.handle({ op: "execute", member: "UOTHER", tool: "GMAIL_FETCH_EMAILS" }), /You do not manage a department that UOTHER is in right now/);
  assert.equal(refusedRows(outside.logs).at(-1).reason, "not-manager");
  // A member who is not a manager asking about a colleague.
  const peer = deptHandler({ claimsOver: { authorId: MEMBER } });
  await assert.rejects(peer.handle({ op: "accounts", member: TEAMS_MEMBER }), /You do not manage a department/);
  assert.deepEqual(await peer.handle({ op: "departments" }), { departments: [], message: "You do not manage any department right now, so no one else's connected accounts are available to you." });
  // The requester, by either of their own accounts.
  for (const self of [MANAGER, "29:manager-teams"]) {
    const own = deptHandler();
    await assert.rejects(own.handle({ op: "execute", member: self, tool: "GMAIL_FETCH_EMAILS" }), /That is your own account: use identity "user"/);
    assert.equal(refusedRows(own.logs).at(-1).reason, "same-person");
  }
  // An unverified author (the run API, agent mail, an automated chat-system turn).
  const untrusted = deptHandler({ claimsOver: { principalTrusted: false, composioSessions: [sessions[1]] } });
  await assert.rejects(untrusted.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /available only to a run its manager started/);
  await assert.rejects(untrusted.handle({ op: "departments" }), /available only to a run its manager started/);
  assert.deepEqual(refusedRows(untrusted.logs).map((row) => row.reason), ["untrusted", "untrusted"]);
  // Two selectors at once.
  const both = deptHandler();
  for (const extra of [{ identity: "user" }, { userId: MEMBER_ID }, { identity: "agent" }]) {
    await assert.rejects(both.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS", ...extra }), /Pass only one of identity, userId or member/);
  }
  assert.ok(refusedRows(both.logs).every((row) => row.reason === "two-selectors"));
  await assert.rejects(both.handle({ op: "execute", member: { id: MEMBER }, tool: "GMAIL_FETCH_EMAILS" }), /member must be a person's gateway user id/);
  await assert.rejects(both.handle({ op: "execute", member: "", tool: "GMAIL_FETCH_EMAILS" }), /member must be a person's gateway user id/);
  // Another person's work live in this conversation: the container is shared.
  const busy = deptHandler({ other: true });
  await assert.rejects(busy.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /Someone else's work is running in this conversation right now/);
  await assert.rejects(busy.handle({ op: "accounts", member: MEMBER }), /Someone else's work is running/);
  assert.deepEqual(refusedRows(busy.logs).map((row) => [row.reason, row.department]), [["other-active", sales.id], ["other-active", sales.id]]);
  // Personal (token) mode refuses the relay as today, and the attempt is audited.
  const personal = deptHandler({ mode: "personal" });
  await assert.rejects(personal.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /only when the gateway runs Composio in SDK mode/);
  assert.equal(refusedRows(personal.logs).at(-1).reason, "not-sdk-mode");
  // An inactive grant has no verified author: refused, and nothing is attributed to anyone.
  const dead = deptHandler({ ok: false });
  await assert.rejects(dead.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /no longer active/);
  assert.equal(dead.logs.length, 0);
  // The admin-wide userId path is unchanged by any of this.
  const admin = handler({ sdk: fakeSdk({ accounts: { [MEMBER_ID]: [gmail("ca_m")] } }), admin: true, adminMode: true, claimsOver: { authorId: "UOTHER" } });
  assert.equal((await admin.handle({ op: "execute", userId: MEMBER_ID, tool: "GMAIL_SEND_EMAIL" })).successful, true, "an admin in an Admin-mode channel still writes as any user id");
});

test("authority is read live: a former manager, a member who left and a person who lost approval are refused on the next request", async () => {
  const { handle, logs } = deptHandler();
  const call = () => handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" });
  assert.equal((await call()).successful, true);
  try {
    await departments.setDepartmentPeople(sales.id, { managers: ["UMGRTWO"], members: [MANAGER, MEMBER, TEAMS_MEMBER, CHAT_MEMBER] }, BY);
    await assert.rejects(call(), /You do not manage a department/, "the manager became a member");
    await departments.setDepartmentPeople(sales.id, fullTeam, BY);
    assert.equal((await call()).successful, true);
    await departments.setDepartmentPeople(sales.id, { managers: fullTeam.managers, members: [TEAMS_MEMBER, CHAT_MEMBER] }, BY);
    await assert.rejects(call(), /You do not manage a department that UMEMBER is in/, "the member left");
    await departments.setDepartmentPeople(sales.id, fullTeam, BY);
    await setUser(MEMBER, { approved: false });
    await assert.rejects(call(), /one of you is no longer an approved user/, "the member lost approval");
    await setUser(MEMBER, { approved: true });
    await setUser(MANAGER, { approved: false });
    await assert.rejects(call(), /You do not manage a department/, "the manager lost approval");
    await assert.deepEqual((await handle({ op: "departments" })).departments, []);
  } finally {
    await setUser(MANAGER, { approved: true });
    await setUser(MEMBER, { approved: true });
    await departments.setDepartmentPeople(sales.id, fullTeam, BY);
  }
  assert.equal((await call()).successful, true);
  assert.equal(refusedRows(logs).filter((row) => row.reason === "not-manager").length, 4);
});

test("the role is read again right before the call: losing it while the call is prepared stops it", async () => {
  const base = fakeSdk({ accounts: { [MEMBER_ID]: [gmail("ca_m")] } });
  // The account listing (after the first check, before the call) is where the role is taken away.
  const sdk = { ...base, connectedAccounts: { async list(query) {
    await departments.setDepartmentPeople(sales.id, { managers: ["UMGRTWO"], members: [MANAGER, MEMBER] }, BY);
    return base.connectedAccounts.list(query);
  } } };
  const { handle, logs } = deptHandler({ sdk });
  try {
    await assert.rejects(handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /You do not manage a department/);
  } finally {
    await departments.setDepartmentPeople(sales.id, fullTeam, BY);
  }
  assert.equal(base.calls.length, 0, "the call never ran");
  assert.equal(refusedRows(logs).at(-1).reason, "not-manager");
  // Liveness the same way: someone else starts working while the call is prepared.
  let busy = false;
  const racing = { ...base, connectedAccounts: { async list(query) { busy = true; return base.connectedAccounts.list(query); } } };
  const second = deptHandler({ sdk: racing, other: () => busy });
  await assert.rejects(second.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /Someone else's work is running/);
  assert.equal(base.calls.length, 0);
});

test("a member's identity follows their own chat system: formed when it can be, refused in words when it cannot", async () => {
  // A Teams member read from a Slack conversation: the tenant is the gateway's setting.
  const fromSlack = deptHandler();
  assert.equal((await fromSlack.handle({ op: "execute", member: TEAMS_MEMBER, tool: "GMAIL_FETCH_EMAILS" })).userId, TEAMS_MEMBER_ID);
  // A Slack member read from a Teams conversation: the Slack team is only a Slack conversation's.
  const fromTeams = deptHandler({ claimsOver: { channelId: "teams:19:room@thread.v2", composioWorkspace: TENANT } });
  await assert.rejects(fromTeams.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /UMEMBER's Composio identity cannot be formed in this conversation: their account is on a chat system workspace this run does not know/);
  assert.equal(refusedRows(fromTeams.logs).at(-1).reason, "no-identity");
  assert.equal((await fromTeams.handle({ op: "execute", member: TEAMS_MEMBER, tool: "GMAIL_FETCH_EMAILS" })).userId, TEAMS_MEMBER_ID);
  // A Slack conversation whose capability carries no workspace (an older grant): never the deployment default.
  process.env.CG_SLACK_TEAM_ID = "TDEFAULT";
  try {
    const unsigned = deptHandler({ claimsOver: { composioWorkspace: undefined } });
    await assert.rejects(unsigned.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /cannot be formed in this conversation/);
  } finally {
    delete process.env.CG_SLACK_TEAM_ID;
  }
  // A Google Chat member whose `users/<id>` was never recorded (and no Chat project configured).
  const chat = deptHandler();
  await assert.rejects(chat.handle({ op: "execute", member: CHAT_MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /This person's Composio identity cannot be formed/);
  assert.equal(refusedRows(chat.logs).at(-1).reason, "no-identity");
});

test("the departments op lists what the manager manages, each person's accounts and whether each can be read; no account data", async () => {
  const { handle, sdk, logs } = deptHandler();
  const { departments: list } = await handle({ op: "departments" });
  const mine = list.find((entry) => entry.id === sales.id);
  assert.equal(mine.name, "Relay Sales");
  const byId = Object.fromEntries(mine.people.map((person) => [person.id, person]));
  assert.deepEqual(Object.keys(byId).sort(), [MEMBER, TEAMS_MEMBER, "UMANAGER", "UMGRTWO", CHAT_MEMBER].sort());
  assert.deepEqual(byId[MEMBER], { id: MEMBER, name: "Max Member", role: "member", accounts: [{ id: MEMBER, readable: true }] });
  assert.equal(byId.UMGRTWO.role, "manager");
  assert.deepEqual(byId[TEAMS_MEMBER].accounts, [{ id: TEAMS_MEMBER, readable: true }]);
  assert.equal(byId[CHAT_MEMBER].accounts[0].readable, false);
  assert.match(byId[CHAT_MEMBER].accounts[0].why, /cannot be formed/);
  assert.deepEqual(byId.UMANAGER.accounts.map((account) => [account.id, account.readable]), [[MANAGER, false], ["29:manager-teams", false]]);
  assert.match(byId.UMANAGER.accounts[0].why, /This is you/);
  assert.equal(sdk.calls.length, 0);
  assert.equal(logs.length, 0, "listing people reads no account and writes no audit row");
});

test("schedules and background agents a manager owns get the path; untrusted origins do not (real grants)", async (t) => {
  const dir = trackTempDir(mkdtempSync("/tmp/cgexec-dept-"));
  const userSession = { mode: "sdk", url: sessions[0].url, identityId: "slack:T1:user:UMANAGER" };
  const agentSession = { mode: "sdk", url: sessions[1].url, identityId: AGENT_ID };
  const live = [];
  t.after(() => { for (const release of live) release(); });
  for (const origin of ["schedule", "background_agent", "slack_foreground"]) {
    const grant = await writeComposioExecGrant({
      artifactRoot: dir, channelId: CHANNEL, slug: "exec", authorId: MANAGER, threadKey: "1.1", origin, engine: "codex", workspaceId: "T1",
      composioUserEndpoint: userSession, composioEndpoint: agentSession,
    });
    const capability = JSON.parse(readFileSync(grant.file, "utf8")).capability;
    const checked = verifyGatewayCapability(capability, { secret: SECRET, scope: "composio-exec" });
    assert.equal(checked.claims.composioWorkspace, "T1", "the run's workspace is signed into the grant");
    assert.equal(checked.claims.principalTrusted, true);
    assert.match(grant.prefix, /The requester manages a department: .*READ \(never write\).*`member`/, origin);
    const sdk = fakeSdk({ accounts: { [MEMBER_ID]: [gmail("ca_m")] } });
    const { handle } = handler({ sdk, verify: () => verifyGatewayCapability(capability, { secret: SECRET, scope: "composio-exec" }) });
    assert.equal((await handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" })).successful, true, origin);
  }
  // A run whose author the gateway did not verify: the run API's principal, another channel's
  // agent (agent mail), an automated chat-system turn. Only the channel identity is granted.
  for (const origin of ["api_foreground", "agent_message", "msteams_meeting_transcript"]) {
    const grant = await writeComposioExecGrant({
      artifactRoot: dir, channelId: CHANNEL, slug: "exec", authorId: MANAGER, threadKey: "1.1", origin, engine: "claude", workspaceId: "T1",
      principalTrusted: false, composioUserEndpoint: userSession, composioEndpoint: agentSession,
    });
    assert.doesNotMatch(grant.prefix, /manages a department/, origin);
    const capability = JSON.parse(readFileSync(grant.file, "utf8")).capability;
    const { handle } = handler({ sdk: fakeSdk({ accounts: { [MEMBER_ID]: [gmail("ca_m")] } }), verify: () => verifyGatewayCapability(capability, { secret: SECRET, scope: "composio-exec" }) });
    await assert.rejects(handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /available only to a run its manager started/, origin);
  }
  // A requester who manages nothing hears nothing of the path.
  const plain = await writeComposioExecGrant({
    artifactRoot: dir, channelId: CHANNEL, slug: "exec", authorId: MEMBER, threadKey: "1.1", origin: "slack_foreground", engine: "claude", workspaceId: "T1",
    composioUserEndpoint: { ...userSession, identityId: MEMBER_ID }, composioEndpoint: agentSession,
  });
  assert.doesNotMatch(plain.prefix, /department/);
  // The run API principal is an untrusted principal at the principal stage itself.
  const { resolvePrincipal } = await import("../src/gateway/run-stages/origin.ts");
  const { upsertChannelEntry } = await import("../src/config/store.js");
  await upsertChannelEntry(CHANNEL, { name: "exec", type: "channel" });
  const principal = await resolvePrincipal({ authorId: "api", channelId: CHANNEL, text: "", untrustedPrincipal: false, seams: { assertRuntimeCanStart: async () => {} } });
  assert.equal(principal.untrustedPrincipal, true);
});

test("a workspace claim is optional, bounded and signed", () => {
  const base = { secret: SECRET, channelId: CHANNEL, slug: "exec", authorId: MANAGER, threadKey: "1.1", origin: "slack_foreground", engine: "claude", composioSessions: sessions, scope: "composio-exec" };
  assert.equal(verifyGatewayCapability(mintGatewayCapability({ ...base, composioWorkspace: "T1" }), { secret: SECRET, scope: "composio-exec" }).claims.composioWorkspace, "T1");
  assert.equal("composioWorkspace" in verifyGatewayCapability(mintGatewayCapability({ ...base, composioWorkspace: "" }), { secret: SECRET, scope: "composio-exec" }).claims, false);
  assert.throws(() => mintGatewayCapability({ ...base, composioWorkspace: "T\n1" }), /workspace/);
  assert.throws(() => mintGatewayCapability({ ...base, composioWorkspace: "x".repeat(257) }), /workspace/);
  assert.throws(() => mintGatewayCapability({ ...base, composioWorkspace: 7 }), /workspace/);
});

test("file staging never takes a department identity", async () => {
  const { createSdkStagingResolver } = await import("../src/mcp/composio-staging.ts");
  const resolve = createSdkStagingResolver({ mode: () => "sdk", apiKey: () => "key", policy: () => ({}), entitlement: () => {}, otherPersonActive: () => false,
    client: () => ({ tools: { getRawComposioToolBySlug: async () => ({ toolkit: { slug: "googledrive" } }) } }) });
  const ctx = { verifyCapability: () => ({ ok: true, claims: claims(managerClaims()) }) };
  for (const identity of ["department", "member", MEMBER]) {
    await assert.rejects(resolve({ identity, tool: "GOOGLEDRIVE_UPLOAD_FILE", ctx }), /no authorized composio-/, identity);
  }
  // The tool's own schema takes identity "user" | "agent" only, and no member argument.
  const source = readFileSync(new URL("../src/mcp/tools/file-sharing.js", import.meta.url), "utf8");
  const staging = source.slice(source.indexOf('"stage_file_for_composio"'));
  assert.match(staging, /identity: z\.enum\(\["user", "agent"\]\)/);
  assert.doesNotMatch(staging.slice(0, staging.indexOf("async (")), /member/);
});

test("department attempts that fail elsewhere are audited by class: entitlement, unknown tool, identity, upstream error", async () => {
  const unlicensed = deptHandler({ seams: { entitlement: () => { throw new Error("Composio SDK connections require an active Enterprise license."); } } });
  await assert.rejects(unlicensed.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /Enterprise license/);
  assert.equal(refusedRows(unlicensed.logs).at(-1).reason, "no-entitlement");
  const { handle, logs } = deptHandler();
  await assert.rejects(handle({ op: "execute", member: MEMBER, tool: "GMAIL_NO_SUCH_TOOL" }), /Unknown Composio tool/);
  assert.equal(refusedRows(logs).at(-1).reason, "unknown-tool");
  // A subject lookup that throws, and an id no Composio identity can be written for.
  const broken = deptHandler({ seams: { loadSubject: async () => { throw new Error("store down"); } } });
  await assert.rejects(broken.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /This person's Composio identity cannot be formed/);
  const odd = deptHandler({ seams: { loadSubject: async () => ({ workspaceId: "T1", id: "U_NOT_AN_ID", missing: "" }) } });
  await assert.rejects(odd.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /This person's Composio identity cannot be formed/);
  assert.equal(refusedRows(odd.logs).at(-1).reason, "no-identity");
  // Composio itself failing: audited as such, the words are not.
  const base = fakeSdk({ accounts: { [MEMBER_ID]: [gmail("ca_m")] } });
  const failing = deptHandler({ sdk: { ...base, tools: { ...base.tools, async execute() { throw new Error("upstream 500 with private detail"); } } } });
  await assert.rejects(failing.handle({ op: "execute", member: MEMBER, tool: "GMAIL_FETCH_EMAILS" }), /upstream 500/);
  const row = refusedRows(failing.logs).at(-1);
  assert.equal(row.reason, "composio-error");
  assert.doesNotMatch(JSON.stringify(row), /private detail/);
});
