import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { registerActivityDirectConnectionRoutes } = await import("../src/web/activity-direct-connections.ts");
const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { insertDirect, directRow, oauthFlow } = await import("../src/gateway/direct-connections-store.ts");
const { sealDirect } = await import("../src/gateway/direct-oauth-crypto.ts");
const { beginDirectOAuth } = await import("../src/gateway/direct-connections.ts");
const { waitDirectApproval, listDirectApprovals, cancelDirectApprovals } = await import("../src/gateway/direct-elicitation.ts");

const origin = "https://activity.example";
const appId = "fixture.apps.googleusercontent.com", appSecret = "fixture-client-secret";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function fixture(t: TestContext) {
  const ownerId = `DIRECT_ROUTE_${randomUUID()}`;
  await setUser(ownerId, { approved: true, isAdmin: false });
  saveSettings({ googleWorkspaceOAuthClientId: appId, googleWorkspaceOAuthClientSecret: appSecret });
  const session = { ownerId, origin, csrf: "route-csrf" };
  let live = true;
  const app = express(), router = express.Router();
  app.use(express.json());
  registerActivityDirectConnectionRoutes(router, {
    context: async req => {
      if (!live || req.params.id !== "session" || req.headers.cookie !== "fixture=valid") throw Object.assign(new Error("expired"), { status: 401 });
      return { session };
    },
    csrfOk: (req, selected) => req.headers.origin === selected.origin && req.headers["x-cg-csrf"] === session.csrf,
  });
  app.use("/activity", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/activity`;
  const request = (path = "/session/api/direct-connections", method = "GET", body?: unknown, headers: Record<string, string> = {}) => fetch(root + path, {
    method, redirect: "manual", headers: { Cookie: "fixture=valid", Origin: origin, "X-CG-CSRF": session.csrf,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { ownerId, request, revoke: () => { live = false; } };
}

function connection(ownerId: string): string {
  const id = randomUUID();
  const data = { alias: "Work", account: "fixture@example.invalid", subject: "fixture-subject", permissions: "read",
    accessToken: "fixture-access-token", refreshToken: "fixture-refresh-token", expiresAt: Date.now() + 3_600_000,
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"], clientFingerprint: digest(JSON.stringify([appId, appSecret])) };
  insertDirect({ id, owner_id: ownerId, provider: "gmail", status: "connected", revision: 0,
    data: sealDirect(data, JSON.stringify(["connection", id, ownerId, "gmail"])) });
  return id;
}

test("direct inventory is personal, masked and independent of Composio", async t => {
  const f = await fixture(t), own = connection(f.ownerId);
  connection("OTHER_DIRECT_ROUTE_OWNER");
  const response = await f.request();
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.providers[0].configured, true);
  assert.equal(result.providers[0].callbackUrl, origin + "/activity/direct-connections/callback");
  assert.deepEqual(result.connections.map((item: { id: string }) => item.id), [own]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-access-token|fixture-refresh-token|fixture-client-secret|clientFingerprint/);
});

test("direct create refuses identity selectors, query injection, foreign origins and missing CSRF", async t => {
  const f = await fixture(t);
  const body = { provider: "gmail", permissions: "read" };
  for (const [path, value, headers, status] of [
    ["/session/api/direct-connections", { ...body, ownerId: "OTHER" }, {}, 400],
    ["/session/api/direct-connections?ownerId=OTHER", body, {}, 400],
    ["/session/api/direct-connections", body, { Origin: "https://foreign.example" }, 403],
    ["/session/api/direct-connections", body, { "X-CG-CSRF": "" }, 403],
  ] as const) assert.equal((await f.request(path, "POST", value, headers)).status, status);
});

test("direct create pins the authenticated owner and fixed callback while keeping verifier secret", async t => {
  const f = await fixture(t);
  const response = await f.request(undefined, "POST", { provider: "gmail", alias: "Work", permissions: "read" });
  assert.equal(response.status, 200);
  const result = await response.json(), url = new URL(result.authorizationUrl);
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("redirect_uri"), origin + "/activity/direct-connections/callback");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_verifier"), null);
  assert.doesNotMatch(JSON.stringify(result), /fixture-client-secret/);
  const flow = oauthFlow(digest(url.searchParams.get("state")!));
  assert.equal(flow?.owner_id, f.ownerId); assert.equal(flow?.session_id, "session");
});

test("fixed callback only redirects to the original session cookie path and never accepts a caller-selected session", async t => {
  const f = await fixture(t);
  const result = await beginDirectOAuth({ ownerId: f.ownerId, sessionId: "session", origin, provider: "gmail" });
  const state = new URL(result.authorizationUrl).searchParams.get("state")!;
  const response = await f.request(`/direct-connections/callback?state=${state}&code=fixture-code&sessionId=attacker`);
  assert.equal(response.status, 303);
  const target = new URL(response.headers.get("location")!, origin);
  assert.equal(target.pathname, "/activity/session/api/direct-connections/callback");
  assert.equal(target.searchParams.get("state"), state);
  assert.equal(target.searchParams.get("code"), "fixture-code");
  assert.equal(target.searchParams.has("sessionId"), false);
  assert.ok(oauthFlow(digest(state)), "redirect does not exchange or consume authorization");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
});

test("callback preserves authentication refusal and keeps an unauthenticated code unconsumed", async t => {
  const f = await fixture(t);
  const result = await beginDirectOAuth({ ownerId: f.ownerId, sessionId: "session", origin, provider: "gmail" });
  const state = new URL(result.authorizationUrl).searchParams.get("state")!;
  f.revoke();
  const response = await f.request(`/session/api/direct-connections/callback?state=${state}&code=fixture-code`);
  assert.equal(response.status, 401);
  assert.ok(oauthFlow(digest(state)));
  assert.doesNotMatch(await response.text(), /fixture-code|fixture-client-secret/);
});

test("another user's direct connection cannot be reconnected or deleted", async t => {
  const f = await fixture(t), id = connection("FOREIGN_DIRECT_ROUTE_OWNER");
  for (const [method, suffix] of [["POST", "/reconnect"], ["DELETE", ""]]) {
    const response = await f.request(`/session/api/direct-connections/${id}${suffix}`, method, {});
    assert.equal(response.status, 404);
    assert.ok(directRow("FOREIGN_DIRECT_ROUTE_OWNER", id));
  }
});

test("only an approval's exact account owner can submit provider consent", async t => {
  const f = await fixture(t), ownerId = "OTHER_APPROVAL_ROUTE_OWNER", id = randomUUID();
  const waiting = waitDirectApproval(ownerId, id, { message: "Allow exact operation?", requestedSchema: {
    type: "object", properties: { decision: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } }, required: ["decision"],
  } });
  t.after(() => cancelDirectApprovals(ownerId, id));
  const approval = listDirectApprovals(ownerId)[0];
  const response = await f.request(`/session/api/direct-connections/approvals/${approval.id}`, "POST", { action: "accept", content: { decision: "ALLOW_ONCE" } });
  assert.equal(response.status, 404);
  assert.equal(listDirectApprovals(ownerId).length, 1);
  cancelDirectApprovals(ownerId, id); assert.deepEqual(await waiting, { action: "cancel" });
});

test("owned approval rejects forged choices and disconnect cancels its pending response", async t => {
  const f = await fixture(t), id = connection(f.ownerId);
  const waiting = waitDirectApproval(f.ownerId, id, { message: "Allow exact operation?", requestedSchema: {
    type: "object", properties: { decision: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } }, required: ["decision"],
  } });
  const approval = listDirectApprovals(f.ownerId)[0];
  const rejected = await f.request(`/session/api/direct-connections/approvals/${approval.id}`, "POST", { action: "accept", content: { decision: "FORGED" } });
  assert.equal(rejected.status, 400);
  assert.equal(listDirectApprovals(f.ownerId).length, 1);
  assert.equal((await f.request(`/session/api/direct-connections/${id}`, "DELETE", {})).status, 200);
  assert.deepEqual(await waiting, { action: "cancel" });
  assert.equal(listDirectApprovals(f.ownerId).length, 0); assert.equal(directRow(f.ownerId, id), null);
});
