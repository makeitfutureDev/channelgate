// UI boundary checks: only Google authorization URLs, typed human approval responses, separate
// direct account requests, independent inventory failure and removal of private state on expiry.
import assert from "node:assert/strict";
import test from "node:test";
import { googleAuthorizationLink, readDirectInventory, initialDirectConnections, loadDirectConnections, directConnectionsActions, stopDirectConnections, watchDirectConnections } from "../ui/activity/settings/direct-connections.ts";
import { approvalContent, readDirectApprovals } from "../ui/activity/settings/direct-approvals.ts";
import { ApiError } from "../ui/kit/api.ts";
import type { ActionEvent } from "../ui/kit/actions.ts";
import type { SettingsPage } from "../ui/activity/settings/parts.ts";

const event = (name: string, values: Record<string, string> = {}, data: Record<string, string> = {}): ActionEvent => ({ name, values, data }) as ActionEvent;
const google = "https://accounts.google.com/o/oauth2/v2/auth?state=opaque";
function fixture(request: (method: string, path: string, body?: unknown) => Promise<unknown>) {
  let state = { section: "connections", connections: { direct: initialDirectConnections(), ended: false } };
  const page = {
    state: () => state,
    set: (fields: object | ((s: typeof state) => object)) => { state = { ...state, ...(typeof fields === "function" ? fields(state) : fields) }; },
    api: {
      get: (path: string) => request("GET", path),
      post: (path: string, body: unknown) => request("POST", path, body),
      del: (path: string, body: unknown) => request("DELETE", path, body),
    },
    confirm: () => true,
  } as unknown as SettingsPage;
  const end = () => { state = { section: "connections", connections: { direct: initialDirectConnections(), ended: true } }; stopDirectConnections(); };
  return { page, end, state: () => state };
}

test("Google authorization links reject other hosts, protocols, credentials and non-authorization paths", () => {
  assert.equal(googleAuthorizationLink(google), google);
  for (const url of [null, "javascript:alert(1)", "http://accounts.google.com/o/oauth2/v2/auth", "https://accounts.google.com.evil.test/o/oauth2/v2/auth", "https://someone@accounts.google.com/o/oauth2/v2/auth", "https://accounts.google.com:444/o/oauth2/v2/auth", "https://accounts.google.com/logout", `${google}#fragment`]) assert.throws(() => googleAuthorizationLink(url));
});

test("direct inventory keeps Gmail ownership separate and treats unknown connection states as needing reconnect", () => {
  const inventory = readDirectInventory({ providers: [{ id: "gmail", configured: true }, { id: "unknown", configured: true }], connections: [
    { id: "direct-1", provider: "gmail", account: "person@example.test", alias: "Work", status: "connected", permissions: "write" },
    { id: "direct-2", provider: "gmail", status: "anything" }, { id: "composio-1", app: "gmail" },
  ] });
  assert.deepEqual(inventory.providers.map(item => item.id), ["gmail"]);
  assert.deepEqual(inventory.connections.map(item => [item.id, item.status]), [["direct-1", "connected"], ["direct-2", "reconnect"]]);
});

test("an approval requires an explicit enum selection and preserves numeric, boolean and string response values", () => {
  const [approval] = readDirectApprovals([{ id: "approval", connectionId: "direct-1", message: "Choose", requestedSchema: {
    type: "object", properties: { decision: { enum: ["ALLOW_ONCE", "DENY_ONCE"], enumNames: ["Allow once", "Deny once"] }, count: { type: "integer" }, remember: { type: "boolean" }, note: { type: "string" }, mode: { oneOf: [{ const: 5, title: "Five" }] } }, required: ["decision", "count", "mode"],
  } }]);
  assert.throws(() => approvalContent(approval, event("submit")), /Choose decision/);
  assert.deepEqual({ ...approvalContent(approval, event("submit", { "approval:decision": "1", "approval:count": "3", "approval:remember": "true", "approval:note": "literal text", "approval:mode": "0" })) }, { decision: "DENY_ONCE", count: 3, remember: true, note: "literal text", mode: 5 });
  assert.throws(() => approvalContent(approval, event("submit", { "approval:decision": "0", "approval:count": "2.5", "approval:mode": "0" })), /valid count/);
});

test("unsupported approval schemas cannot produce accepted content", () => {
  for (const properties of [{ files: { type: "array" } }, { record: { type: "object" } }, { choice: { enum: [{ unsafe: true }] } }]) {
    const [approval] = readDirectApprovals([{ id: "a", connectionId: "d", requestedSchema: { type: "object", properties } }]);
    assert.equal(approval.fields, null);
    assert.throws(() => approvalContent(approval, event("submit")), /isn't supported/);
  }
});

test("direct inventory loads without any Composio request and expires private UI state on auth refusal", async () => {
  const paths: string[] = [];
  const f = fixture(async (_method, path) => { paths.push(path); return { providers: [{ id: "gmail", configured: true }], connections: [] }; });
  await loadDirectConnections(f.page, f.end);
  assert.equal(f.state().connections.direct.inventory?.providers[0]?.configured, true);
  assert.deepEqual(paths, ["/api/direct-connections"]);
  const denied = fixture(async () => { throw new ApiError(401, "", {}, "Expired"); });
  await loadDirectConnections(denied.page, denied.end);
  assert.equal(denied.state().connections.ended, true);
  assert.equal(denied.state().connections.direct.inventory, null);
});

test("direct create uses only the direct OAuth endpoint and requires the human to open its returned Google link", async () => {
  const sent: unknown[] = [];
  const f = fixture(async (method, path, body) => { sent.push({ method, path, body }); return { authorizationUrl: google }; });
  const actions = directConnectionsActions(f.end);
  await actions["direct-connections-create"](f.page, event("direct-connections-create", { alias: "Work", permissions: "write" }));
  assert.deepEqual(sent, [{ method: "POST", path: "/api/direct-connections", body: { provider: "gmail", alias: "Work", permissions: "write" } }]);
  assert.equal(f.state().connections.direct.authorizationUrl, google);
  assert.equal(f.state().connections.direct.posting, false);
});


test("leaving Connections clears a pending state and ignores the stale authorization response", async () => {
  let finish: (value: unknown) => void = () => {};
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  watchDirectConnections(f.page, f.end);
  const pending = directConnectionsActions(f.end)["direct-connections-create"](f.page, event("direct-connections-create", { alias: "Work", permissions: "read" }));
  assert.equal(f.state().connections.direct.posting, true);
  stopDirectConnections();
  assert.equal(f.state().connections.direct.posting, false);
  finish({ authorizationUrl: google });
  await pending;
  assert.equal(f.state().connections.direct.authorizationUrl, "");
});
