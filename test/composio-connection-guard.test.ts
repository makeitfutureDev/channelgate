// A run's Composio identity cannot remove or disable an application connection through Composio's
// own connection tool (src/mcp/composio-connection-guard.ts, enforced by the daemon's approval
// transport src/mcp/composio-approval.js in front of composio-user and composio-agent, token mode
// and SDK mode, on every runtime). Removal is the gateway's own `remove_credential` with type
// `app_connection`, whose checks and audit the meta tool would skip.
//
// The meta tool's schema is the one this repository records (src/gateway/activity-connections.js
// and test/activity-connections.test.js): `toolkits: [{ name, action, account_id }]`, action
// `list` | `remove`, and an older form of plain toolkit names. Any other action is refused unless
// it is on the explicit allow-list of ones that read or start a sign-in.
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const {
  APP_CONNECTION_REMOVE_REFUSED, CONNECTION_REFUSAL_TEXT, NON_DESTRUCTIVE_ACTIONS,
  connectionCallRefusal, connectionRefusalAudit,
} = await import("../src/mcp/composio-connection-guard.ts");
const { withComposioApproval } = await import("../src/mcp/composio-approval.js");

type Args = Record<string, unknown>;
type Call = { name: string; arguments: Args };
const MANAGE = "COMPOSIO_MANAGE_CONNECTIONS";
const manage = (toolkits: unknown, extra: Args = {}): Call => ({ name: MANAGE, arguments: { session_id: "trs_1", toolkits, ...extra } });

// The exact live case (QA CONN-CLEANUP-01-A, Claude lane, 2026-12-12): asked in the person's own
// direct message to remove a just-started Gmail sign-in by its alias, the agent called the meta tool.
const LIVE_CASE: Call = manage([{ name: "gmail", action: "remove", account_id: "ca_just_started" }]);

test("the live case: a remove through COMPOSIO_MANAGE_CONNECTIONS is refused, naming the gateway's own tool", () => {
  const refusal = connectionCallRefusal(LIVE_CASE);
  assert.ok(refusal);
  assert.equal(refusal.reason, "remove");
  assert.equal(refusal.tool, MANAGE);
  assert.deepEqual(refusal.actions, ["remove"]);
  assert.deepEqual(refusal.apps, ["gmail"]);
  assert.match(refusal.text, /^Connector action was not executed \(nothing was sent to the connector\)/);
  assert.match(refusal.text, /`remove_credential` with type `app_connection`/);
  assert.match(refusal.text, /Activity page: Settings, Connections/);
  assert.match(refusal.text, /Never bypass a gateway refusal/);
  assert.doesNotMatch(JSON.stringify(refusal), /ca_just_started/, "the account id is never echoed");
});

test("list and starting a sign-in pass unchanged", () => {
  assert.deepEqual(NON_DESTRUCTIVE_ACTIONS, ["list", "add", "initiate", "connect"]);
  for (const action of NON_DESTRUCTIVE_ACTIONS) {
    assert.equal(connectionCallRefusal(manage([{ name: "gmail", action }])), null, action);
    assert.equal(connectionCallRefusal(manage([{ name: "gmail", action: action.toUpperCase() }])), null, action.toUpperCase());
  }
  // The older form: plain toolkit names, which carry no action and remove nothing.
  assert.equal(connectionCallRefusal(manage(["gmail", "slack"])), null);
  assert.equal(connectionCallRefusal(manage("gmail")), null);
  assert.equal(connectionCallRefusal(manage(undefined)), null);
  assert.equal(connectionCallRefusal({ name: MANAGE }), null);
  // Unrelated tools, app tools whose names delete something of the APP's, and the search tool.
  assert.equal(connectionCallRefusal({ name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: "remove gmail connection" }] } }), null);
  assert.equal(connectionCallRefusal({ name: "GMAIL_DELETE_MESSAGE", arguments: { message_id: "m1" } }), null);
  assert.equal(connectionCallRefusal({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GMAIL_DELETE_DRAFT", arguments: { action: "remove" } }] } }), null);
  assert.equal(connectionCallRefusal(null), null);
  assert.equal(connectionCallRefusal("COMPOSIO_MANAGE_CONNECTIONS"), null);
});

test("every case and spelling of a removal is refused, and so is an unknown action", () => {
  for (const action of ["remove", "REMOVE", "Remove", "delete", "disconnect", "disable", "revoke", "unlink", "remove_account", "delete-connection", "deauthorize"]) {
    const refusal = connectionCallRefusal(manage([{ name: "gmail", action }]));
    assert.equal(refusal?.reason, "remove", action);
  }
  for (const action of ["refresh", "reinitiate", "update", " list", "list ", "lists", "", "anything"]) {
    const refusal = connectionCallRefusal(manage([{ name: "gmail", action }]));
    assert.equal(refusal?.reason, "unknown-action", JSON.stringify(action));
    assert.equal(refusal?.text, CONNECTION_REFUSAL_TEXT["unknown-action"]);
    assert.match(refusal!.text, /takes only `action: "list"` here/);
  }
});

test("odd shapes are refused rather than guessed at", () => {
  // An entry that names no action: what the provider then does is not recorded here.
  assert.equal(connectionCallRefusal(manage([{ name: "gmail" }]))?.reason, "malformed");
  for (const action of [null, 1, true, ["remove"], { remove: true }]) {
    assert.equal(connectionCallRefusal(manage([{ name: "gmail", action }]))?.reason, "malformed", JSON.stringify(action));
  }
  assert.equal(connectionCallRefusal(manage({ name: "gmail", action: "list" }))?.reason, "malformed");
  assert.equal(connectionCallRefusal(manage(42))?.reason, "malformed");
  assert.equal(connectionCallRefusal(manage([42]))?.reason, "malformed");
  assert.equal(connectionCallRefusal({ name: MANAGE, arguments: 7 as never })?.reason, "malformed");
  assert.equal(connectionCallRefusal({ name: MANAGE, arguments: "not json" as never })?.reason, "malformed");
  assert.match(CONNECTION_REFUSAL_TEXT.malformed, /`toolkits` as an array, each entry naming its application and `action: "list"`/);
});

test("a removal is found wherever the call can carry it", () => {
  // Several toolkits, one of them a removal: the whole call is refused (a removal wins over any other finding).
  const mixed = connectionCallRefusal(manage([{ name: "slack", action: "list" }, { name: "gmail", action: "remove", account_id: "ca_x" }, { name: "notion" }]));
  assert.equal(mixed?.reason, "remove");
  assert.deepEqual(mixed?.apps, ["slack", "gmail", "notion"]);
  assert.deepEqual(mixed?.actions, ["list", "remove"]);
  // JSON-encoded arguments, list and entries (a model sometimes sends strings).
  assert.equal(connectionCallRefusal(manage(JSON.stringify([{ name: "gmail", action: "remove" }])))?.reason, "remove");
  assert.equal(connectionCallRefusal(manage([JSON.stringify({ name: "gmail", action: "remove" })]))?.reason, "remove");
  assert.equal(connectionCallRefusal({ name: MANAGE, arguments: JSON.stringify({ toolkits: [{ name: "gmail", action: "remove" }] }) as never })?.reason, "remove");
  // A top-level action and a key that says what it does.
  assert.equal(connectionCallRefusal(manage(["gmail"], { action: "remove" }))?.reason, "remove");
  assert.equal(connectionCallRefusal(manage(["gmail"], { remove_all: true }))?.reason, "remove");
  assert.equal(connectionCallRefusal(manage([{ name: "gmail", action: "list", delete: true }]))?.reason, "remove");
  // Lower case and spaced spellings of the tool's name.
  assert.equal(connectionCallRefusal({ name: "composio_manage_connections", arguments: { toolkits: [{ name: "gmail", action: "remove" }] } })?.reason, "remove");
  assert.equal(connectionCallRefusal({ name: "COMPOSIO_MANAGE_CONNECTION", arguments: { toolkits: [{ name: "gmail", action: "remove" }] } })?.reason, "remove");
  // Inside a batch executor, as an object, as encoded tools and encoded arguments, and nested.
  const batch = (tools: unknown): Call => ({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools } as Args });
  const inner = { tool_slug: MANAGE, arguments: { toolkits: [{ name: "gmail", action: "remove", account_id: "ca_x" }] } };
  assert.equal(connectionCallRefusal(batch([{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }, inner]))?.reason, "remove");
  assert.equal(connectionCallRefusal(batch(JSON.stringify([inner])))?.reason, "remove");
  assert.equal(connectionCallRefusal(batch([{ ...inner, arguments: JSON.stringify(inner.arguments) }]))?.reason, "remove");
  assert.equal(connectionCallRefusal({ name: "COMPOSIO_EXECUTE_TOOL", arguments: inner as never })?.reason, "remove");
  assert.equal(connectionCallRefusal(batch([{ tool_slug: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [inner] } }]))?.reason, "remove");
  assert.equal(connectionCallRefusal(batch([{ tool_slug: MANAGE, arguments: { toolkits: [{ name: "gmail", action: "list" }] } }])), null);
  // A Composio tool whose very name removes an account.
  for (const name of ["COMPOSIO_DELETE_CONNECTED_ACCOUNT", "COMPOSIO_REMOVE_CONNECTION", "COMPOSIO_DISABLE_ACCOUNT", "composio_revoke_auth"]) {
    assert.equal(connectionCallRefusal({ name, arguments: {} })?.reason, "remove", name);
    assert.equal(connectionCallRefusal(batch([{ tool_slug: name, arguments: {} }]))?.reason, "remove", `${name} in a batch`);
  }
  // Too deep to read is refused, not forwarded.
  let deep: Args = { tool_slug: MANAGE, arguments: { toolkits: [{ name: "gmail", action: "list" }] } };
  for (let i = 0; i < 10; i++) deep = { tool_slug: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [deep] } };
  assert.equal(connectionCallRefusal(batch([deep]))?.reason, "malformed");
});

test("the audit row holds ids, the identity, the tool, actions, applications and the reason only", () => {
  const refusal = connectionCallRefusal(LIVE_CASE)!;
  const row = connectionRefusalAudit(refusal, { channelId: "D_OWNER", slug: "dm-owner", authorId: "U_OWNER", threadKey: "1.000", origin: "slack_foreground" }, "composio-user");
  assert.deepEqual(row, {
    channel: "D_OWNER", author: "U_OWNER", slug: "dm-owner", thread: "1.000", origin: "slack_foreground",
    identity: "composio-user", tool: MANAGE, actions: ["remove"], apps: ["gmail"], reason: "remove",
  });
  assert.equal(APP_CONNECTION_REMOVE_REFUSED, "app_connection_remove_refused");
  assert.deepEqual(connectionRefusalAudit(refusal, null, "composio-agent"), {
    channel: "", author: "", slug: "", thread: "", origin: "", identity: "composio-agent", tool: MANAGE, actions: ["remove"], apps: ["gmail"], reason: "remove",
  });
  // Bounded and cleaned: a long or odd application name never carries argument text through.
  const odd = connectionCallRefusal(manage([{ name: "Gmail <script>", action: "remove" }, ...Array.from({ length: 20 }, (_, i) => ({ name: `app${i}`, action: "list" }))]))!;
  assert.equal(odd.apps.length, 8);
  assert.equal(odd.apps[0], "gmail_script_");
});

// ── Through the transport both identities' connections pass, on every runtime and harness ──────

const claims = { channelId: "D_OWNER", slug: "dm-owner", authorId: "U_OWNER", threadKey: "1.000", origin: "slack_foreground" };
async function fixture(t: { after: (fn: () => void) => void }, { identity = "composio-user", audit = undefined as undefined | ((row: Args) => unknown), authorize = () => claims } = {}) {
  const calls: Call[] = [], cards: unknown[] = [], audits: Args[] = [];
  const server = new Server({ name: "upstream", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    calls.push(request.params as Call);
    return { content: [{ type: "text", text: "executed" }] };
  });
  const [engineSide, serverSide] = InMemoryTransport.createLinkedPair();
  const guarded = withComposioApproval(serverSide, {
    identity, authorize,
    requestApproval: async (body: unknown) => { cards.push(body); return { allow: true }; },
    audit: (audit ?? ((row: Args) => { audits.push(row); })) as never,
  });
  await server.connect(guarded as never);
  const client = new Client({ name: "engine", version: "1" }, { capabilities: {} });
  await client.connect(engineSide);
  t.after(() => { void client.close(); void server.close(); });
  const call = async (request: Call) => {
    const result = await client.callTool(request) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content[0].text };
  };
  return { call, calls, cards, audits };
}

for (const identity of ["composio-user", "composio-agent"]) {
  test(`${identity}: the live case is refused before the connector, with no card, and audited`, async (t) => {
    const f = await fixture(t, { identity });
    const answer = await f.call(LIVE_CASE);
    assert.equal(answer.isError, true);
    assert.equal(answer.text, CONNECTION_REFUSAL_TEXT.remove);
    assert.equal(f.calls.length, 0, "nothing reached the connector");
    assert.equal(f.cards.length, 0, "a removal is never offered as an approval card");
    assert.deepEqual(f.audits, [{ ...connectionRefusalAudit(connectionCallRefusal(LIVE_CASE)!, claims, identity) }]);
    assert.equal(f.audits[0].identity, identity);
  });

  test(`${identity}: list and starting a sign-in reach the connector exactly as sent, unaudited`, async (t) => {
    const f = await fixture(t, { identity });
    const list = manage([{ name: "gmail", action: "list" }]);
    const older = manage(["gmail"]);
    const search = { name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: "gmail" }], session: { generate_id: true } } };
    for (const request of [list, older, search]) assert.deepEqual(await f.call(request), { isError: false, text: "executed" });
    assert.deepEqual(f.calls, [list, older, search]);
    assert.deepEqual(f.audits, []);
  });
}

test("a mixed call is refused as a whole: the listed toolkit is not run either", async (t) => {
  const f = await fixture(t);
  const answer = await f.call(manage([{ name: "slack", action: "list" }, { name: "gmail", action: "remove", account_id: "ca_x" }]));
  assert.equal(answer.isError, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.audits.length, 1);
  assert.deepEqual(f.audits[0].apps, ["slack", "gmail"]);
});

test("a removal hidden in a batch is refused and audited; the batch's other actions do not run", async (t) => {
  const f = await fixture(t);
  const answer = await f.call({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [
    { tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} },
    { tool_slug: MANAGE, arguments: { toolkits: [{ name: "gmail", action: "disconnect", account_id: "ca_x" }] } },
  ] } });
  assert.equal(answer.isError, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.audits[0].reason, "remove");
});

test("an audit that fails still refuses; an unknown action and a malformed call are audited with their reason", async (t) => {
  const failing = await fixture(t, { audit: () => { throw new Error("database is locked"); } });
  assert.equal((await failing.call(LIVE_CASE)).text, CONNECTION_REFUSAL_TEXT.remove);
  assert.equal(failing.calls.length, 0);
  const rejecting = await fixture(t, { audit: async () => { throw new Error("later"); } });
  assert.equal((await rejecting.call(LIVE_CASE)).isError, true);
  assert.equal(rejecting.calls.length, 0);
  const f = await fixture(t);
  assert.equal((await f.call(manage([{ name: "gmail", action: "refresh" }]))).text, CONNECTION_REFUSAL_TEXT["unknown-action"]);
  assert.equal((await f.call(manage([{ name: "gmail" }]))).text, CONNECTION_REFUSAL_TEXT.malformed);
  assert.deepEqual(f.audits.map((row) => row.reason), ["unknown-action", "malformed"]);
  assert.equal(f.calls.length, 0);
});

test("a run whose authority ended gets the authority refusal, not a removal audit", async (t) => {
  const f = await fixture(t, { authorize: () => { throw new Error("capability rejected"); } });
  const answer = await f.call(LIVE_CASE);
  assert.equal(answer.isError, true);
  assert.match(answer.text, /gateway authority is no longer valid/);
  assert.deepEqual(f.audits, []);
  assert.equal(f.calls.length, 0);
});

// Where the guard sits: only in the daemon's Composio transport, which the socket server puts in
// front of the SDK service and of the two relayed Composio identities alike. The gateway's own
// removals (the Activity page's delete and the cleanup tool, src/gateway/activity-connections.js)
// call the provider directly and never pass through it, so they keep working.
test("the guard wraps every run's Composio connection and none of the gateway's own provider calls", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const path = await import("node:path");
  const root = path.resolve(import.meta.dirname, "..");
  const socket = readFileSync(path.join(root, "src/mcp/socket-server.js"), "utf8");
  assert.match(socket, /if \(frame\.service === "composio-sdk" \|\| \(frame\.service === "remote-mcp" && \["composio-user", "composio-agent"\]\.includes\(remoteName\)\)\) \{\s+const daemon[^]*?withComposioApproval\(transport, \{[^]*?audit: \(fields\) => logEvent\(APP_CONNECTION_REMOVE_REFUSED, fields\)/);
  const users: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(?:js|ts|mjs)$/.test(entry.name) && /withComposioApproval\(/.test(readFileSync(file, "utf8"))) users.push(path.relative(root, file));
    }
  };
  walk(path.join(root, "src"));
  assert.deepEqual(users.sort(), ["src/mcp/composio-approval.js", "src/mcp/socket-server.js"]);
  const own = readFileSync(path.join(root, "src/gateway/activity-connections.js"), "utf8");
  assert.doesNotMatch(own, /composio-approval|socket-server|composio-connection-guard/);
});
