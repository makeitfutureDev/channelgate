// The gateway's note on the requester's own COMPOSIO_SEARCH_TOOLS answer: an expired sign-in is
// named as expired (Reconnect on the Activity page), a toolkit without an active connection points
// to list_credentials (type app_connection), and a fully connected answer is left untouched.
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { connectionHint, isComposioSearch } from "../src/mcp/composio-connection-hint.ts";

const load = (name: string) => import(name);
const { withComposioApproval } = await load("../src/mcp/composio-approval.js");

const answer = (statuses: unknown[], envelope: "text" | "structured" = "text") => envelope === "text"
  ? { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { results: [], toolkit_connection_statuses: statuses } }) }] }
  : { content: [{ type: "text", text: "ok" }], structuredContent: { data: { toolkit_connection_statuses: statuses } } };

test("an expired account is named as expired with the Reconnect path, never as a new connection", () => {
  for (const envelope of ["text", "structured"] as const) {
    const hint = connectionHint(answer([{ toolkit: "gmail", has_active_connection: false, accounts: [{ id: "ca_1", alias: "personal", status: "EXPIRED" }] }], envelope));
    assert.ok(hint);
    assert.match(hint, /your gmail connection exists but its sign-in expired/);
    assert.match(hint, /not "not connected"/);
    assert.match(hint, /Reconnect on their Activity page → Settings → Connections → the application/);
    assert.match(hint, /never start a new connection/);
    assert.doesNotMatch(hint, /list_credentials/);
  }
});

test("a toolkit with no active connection and no account state points to list_credentials app_connection", () => {
  const hint = connectionHint(answer([
    { toolkit: "gmail", has_active_connection: false, accounts: [] },
    { toolkit: "slack", has_active_connection: true, accounts: [{ id: "ca_2", status: "ACTIVE" }] },
  ]));
  assert.ok(hint);
  assert.match(hint, /no active connection for gmail\./);
  assert.doesNotMatch(hint, /slack/);
  assert.match(hint, /call list_credentials with type app_connection before answering/);
  assert.match(hint, /Reconnect on their Activity page → Settings → Connections/);
});

test("connected, failed, unparseable and status-less answers get no note", () => {
  assert.equal(connectionHint(answer([{ toolkit: "gmail", has_active_connection: true, accounts: [{ status: "ACTIVE" }] }])), null);
  assert.equal(connectionHint({ isError: true, content: [{ type: "text", text: JSON.stringify({ toolkit_connection_statuses: [{ toolkit: "gmail" }] }) }] }), null);
  assert.equal(connectionHint({ content: [{ type: "text", text: "toolkit_connection_statuses: not json" }] }), null);
  assert.equal(connectionHint({ content: [{ type: "text", text: "{\"results\":[]}" }] }), null);
  assert.equal(connectionHint(null), null);
});

test("toolkit names are plain slugs and a long list is bounded", () => {
  const many = Array.from({ length: 12 }, (_, index) => ({ toolkit: `app${index}<@U1>`, has_active_connection: false }));
  const hint = connectionHint(answer(many));
  assert.ok(hint);
  assert.doesNotMatch(hint, /[<@>]/);
  assert.match(hint, /app7u1 and 4 more/);
});

test("the search tool is recognised under either server prefix", () => {
  for (const name of ["COMPOSIO_SEARCH_TOOLS", "composio_search_tools", "mcp__composio-user__COMPOSIO_SEARCH_TOOLS"]) assert.equal(isComposioSearch(name), true, name);
  for (const name of ["COMPOSIO_MULTI_EXECUTE_TOOL", "GMAIL_SEARCH_TOOLS_X", ""]) assert.equal(isComposioSearch(name), false, name);
});

async function relay(t: { after: (fn: () => void) => void }, connectionHints: boolean, reply: Record<string, unknown>) {
  const server = new Server({ name: "upstream", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, () => reply as never);
  const [engineSide, serverSide] = InMemoryTransport.createLinkedPair();
  const claims = { channelId: "C1", slug: "c1", authorId: "U1", threadKey: "1.0" };
  await server.connect(withComposioApproval(serverSide, { identity: "composio-user", authorize: () => claims, requestApproval: async () => ({ allow: false }), connectionHints }));
  const client = new Client({ name: "engine", version: "1" }, { capabilities: {} });
  await client.connect(engineSide);
  t.after(() => { void client.close(); void server.close(); });
  return client;
}

const texts = (result: { content?: unknown }) => (result.content as { text?: string }[]).map((part) => part.text || "");

test("the approval transport adds the note to a search answer only when asked to", async (t) => {
  const expired = answer([{ toolkit: "gmail", has_active_connection: false, accounts: [{ id: "ca_1", status: "EXPIRED" }] }]);
  const hinted = await relay(t, true, expired);
  const search = texts(await hinted.callTool({ name: "COMPOSIO_SEARCH_TOOLS", arguments: { queries: [{ use_case: "read my gmail" }] } }) as never);
  assert.equal(search.length, 2);
  assert.match(search[1], /gmail connection exists but its sign-in expired/);
  // Another tool's answer is passed on as it came, even when it carries the same statuses.
  const other = texts(await hinted.callTool({ name: "GMAIL_FETCH_EMAILS", arguments: {} }) as never);
  assert.equal(other.length, 1);

  const plain = await relay(t, false, expired);
  assert.equal(texts(await plain.callTool({ name: "COMPOSIO_SEARCH_TOOLS", arguments: {} }) as never).length, 1);
});
