import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { setUser } = await import("../src/config/store.js");
const { configDir } = await import("../src/config/paths.js");
const { beginDirectOAuth, completeDirectOAuth, directInventory, directAccessToken, removeDirectConnection, managedDirectMcps, directCallbackSession } = await import("../src/gateway/direct-connections.ts");
const { directRows, directRow } = await import("../src/gateway/direct-connections-store.ts");
const { openDirect } = await import("../src/gateway/direct-oauth-crypto.ts");
const { directProvider, directServerName } = await import("../src/gateway/direct-providers.ts");
const { planMcpServers } = await import("../src/gateway/mcp-plan.ts");
const { registerRemoteMcps, lookupRemoteMcp, clearRemoteMcps } = await import("../src/mcp/remote-mcp-registry.js");
const register = registerRemoteMcps as unknown as (input: { jti: string; exp: number; servers: unknown; meta: { authorId: string } }) => unknown;
const { waitDirectApproval, listDirectApprovals, answerDirectApproval, cancelDirectApprovals } = await import("../src/gateway/direct-elicitation.ts");
const settings = () => ({ googleWorkspaceOAuthClientId: "fixture-client", googleWorkspaceOAuthClientSecret: "fixture-client-secret" });
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
async function fixture(options: { expires?: number; permissions?: string; subject?: string; scope?: string } = {}) {
  const ownerId = `fixture:${randomUUID()}`, sessionId = randomUUID(), origin = "https://gateway.example";
  await setUser(ownerId, { approved: true });
  const calls: { url: string; init?: RequestInit }[] = [];
  const services = { settings, fetch: (async (url, init) => {
    calls.push({ url: String(url), init });
    return String(url).includes("userinfo") ? reply({ sub: options.subject ?? "google-fixture", email: "fixture@example.test", email_verified: true })
      : reply({ access_token: "fixture-access-secret", refresh_token: "fixture-refresh-secret", expires_in: options.expires ?? 3600,
        scope: options.scope ?? directProvider("gmail").scopes(options.permissions === "write" ? "write" : "read").join(" ") });
  }) as typeof fetch };
  const begun = await beginDirectOAuth({ ownerId, sessionId, origin, provider: "gmail", alias: "Fixture", permissions: options.permissions }, services);
  const state = new URL(begun.authorizationUrl).searchParams.get("state")!;
  const complete = { ownerId, sessionId, origin, state, code: "fixture-code", authorize: async () => {} };
  return { ownerId, sessionId, origin, services, begun, state, complete, calls };
}
test("Gmail OAuth requests offline PKCE, read scope, fixed callback and keeps ciphertext in SQL", async () => {
  const f = await fixture(), url = new URL(f.begun.authorizationUrl);
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("redirect_uri"), f.origin + "/activity/direct-connections/callback");
  assert.ok(url.searchParams.get("scope")!.includes("gmail.readonly"));
  assert.equal(directCallbackSession(f.state), f.sessionId);
  await completeDirectOAuth(f.complete, f.services);
  assert.equal(directCallbackSession(f.state), null);
  const [row] = directRows(f.ownerId);
  assert.ok(!row.data.includes("fixture-access-secret") && !row.data.includes("fixture-refresh-secret"));
  const inventory = await directInventory(f.ownerId, f.origin, f.services);
  assert.equal(inventory.connections[0].account, "fixture@example.test");
  assert.equal(inventory.connections[0].status, "connected");
  assert.ok(!JSON.stringify(inventory).includes("fixture-access-secret"));
  assert.equal(statSync(path.join(configDir(), "direct-oauth.key")).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(configDir(), "direct-oauth.key")).length, 32);
  assert.throws(() => openDirect(row.data, JSON.stringify(["connection", row.id, "another-owner", "gmail"])), /credentials are unavailable/);
  const posted = new URLSearchParams(String(f.calls[0].init?.body));
  assert.equal(createHash("sha256").update(posted.get("code_verifier")!).digest("base64url"), url.searchParams.get("code_challenge"));
  await assert.rejects(completeDirectOAuth(f.complete, f.services), /expired|different session/);
});
test("callback cannot be completed by another owner, session, or origin", async () => {
  const f = await fixture();
  for (const patch of [{ ownerId: "other" }, { sessionId: "other" }, { origin: "https://other.example" }]) {
    await assert.rejects(completeDirectOAuth({ ...f.complete, ...patch }, f.services), /different session/);
  }
  assert.equal(f.calls.length, 0);
  await completeDirectOAuth(f.complete, f.services);
});
test("session revoked during code exchange cannot save a credential", async () => {
  const f = await fixture(); let checks = 0;
  await assert.rejects(completeDirectOAuth({ ...f.complete, authorize: async () => { if (++checks > 1) throw new Error("fixture expired"); } }, f.services), /fixture expired/);
  assert.equal(directRows(f.ownerId).length, 0);
});
test("missing offline token or requested Gmail scope fails closed", async () => {
  const f = await fixture({ scope: "openid email" });
  await assert.rejects(completeDirectOAuth(f.complete, f.services), /did not grant/);
  assert.equal(directRows(f.ownerId).length, 0);
  const g = await fixture();
  const noRefresh = { ...g.services, fetch: (async () => reply({ access_token: "fixture-access", expires_in: 3600 })) as typeof fetch };
  // Identity fetch must still succeed to reach the offline-token check.
  noRefresh.fetch = (async url => String(url).includes("userinfo") ? reply({ sub: "fixture", email: "fixture@example.test", email_verified: true }) : reply({ access_token: "fixture-access", expires_in: 3600 })) as typeof fetch;
  await assert.rejects(completeDirectOAuth(g.complete, noRefresh), /offline access/);
});
test("parallel refreshes are serialized, rotate tokens, and disconnect revokes a registered relay", async () => {
  const f = await fixture({ expires: 1 }); await completeDirectOAuth(f.complete, f.services);
  const row = directRows(f.ownerId)[0], ref = { id: row.id, ownerId: f.ownerId, provider: "gmail" };
  let count = 0;
  const services = { settings, fetch: (async (_url, init) => {
    count++; assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), "fixture-refresh-secret");
    await new Promise(resolve => setImmediate(resolve));
    return reply({ access_token: "fixture-rotated-access", refresh_token: "fixture-rotated-refresh", expires_in: 3600 });
  }) as typeof fetch };
  assert.deepEqual(await Promise.all([directAccessToken(ref, services), directAccessToken(ref, services)]), ["fixture-rotated-access", "fixture-rotated-access"]);
  assert.equal(count, 1);
  const remote = planMcpServers({ customMcps: managedDirectMcps(f.ownerId) }).relayed;
  const name = directServerName(row.id), jti = randomUUID();
  register({ jti, exp: Date.now() + 60_000, servers: remote, meta: { authorId: f.ownerId } });
  assert.deepEqual(lookupRemoteMcp(jti, name)?.managedConnection, ref);
  await removeDirectConnection(f.ownerId, row.id);
  assert.equal(lookupRemoteMcp(jti, name), null);
  await assert.rejects(directAccessToken(ref, services), /unavailable/);
  clearRemoteMcps(jti);
});
test("disconnect or changed owner during refresh cannot resurrect credentials", async () => {
  const f = await fixture({ expires: 1 }); await completeDirectOAuth(f.complete, f.services);
  const row = directRows(f.ownerId)[0], ref = { id: row.id, ownerId: f.ownerId, provider: "gmail" };
  await assert.rejects(directAccessToken(ref, { settings, fetch: (async () => {
    await removeDirectConnection(f.ownerId, row.id);
    return reply({ access_token: "fixture-rotated", expires_in: 3600 });
  }) as typeof fetch }), /connection changed/);
  assert.equal(directRow(f.ownerId, row.id), null);
});
test("refresh invalid_grant marks reconnect without leaking provider error bodies", async () => {
  const f = await fixture({ expires: 1 }); await completeDirectOAuth(f.complete, f.services);
  const row = directRows(f.ownerId)[0];
  await assert.rejects(directAccessToken({ id: row.id, ownerId: f.ownerId, provider: "gmail" }, {
    settings, fetch: (async () => reply({ error: "invalid_grant", error_description: "fixture-secret-must-not-leak" }, 400)) as typeof fetch,
  }), error => /Reconnect/.test(String(error)) && !String(error).includes("must-not-leak"));
  assert.equal(directRow(f.ownerId, row.id)?.status, "reconnect");
});
test("managed connections are always relayed, withheld from untrusted runs, and registered only to their owner", async () => {
  const f = await fixture(); await completeDirectOAuth(f.complete, f.services);
  const customMcps = managedDirectMcps(f.ownerId), [name] = Object.keys(customMcps);
  for (const isolated of [false, true]) assert.ok(planMcpServers({ isolated, customMcps }).entries.some(entry => entry.name === name && entry.kind === "relay"));
  assert.ok(!planMcpServers({ principalTrusted: false, customMcps }).entries.some(entry => entry.name === name));
  assert.deepEqual(planMcpServers({ clean: true, customMcps }).entries, []);
  assert.throws(() => register({ jti: randomUUID(), exp: Date.now() + 60_000, servers: planMcpServers({ customMcps }).relayed, meta: { authorId: "another" } }), /another author/);
  await setUser(f.ownerId, { approved: false });
  await assert.rejects(directAccessToken({ id: customMcps[name].managedConnection.id, ownerId: f.ownerId, provider: "gmail" }, f.services), /can no longer use/);
});
test("provider approvals require an exact owner and actual schema-valid choices", async () => {
  const owner = randomUUID(), connectionId = randomUUID();
  const form = { message: "Allow this action?", requestedSchema: { type: "object", properties: { choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"] } }, required: ["choice"] } };
  const waiting = waitDirectApproval(owner, connectionId, form);
  const [approval] = listDirectApprovals(owner);
  assert.equal(listDirectApprovals("other-admin").length, 0);
  assert.throws(() => answerDirectApproval("other-admin", approval.id, { action: "accept", content: { choice: "ALLOW_ONCE" } }), /no longer available/);
  assert.throws(() => answerDirectApproval(owner, approval.id, { action: "accept", content: {} }), /Complete the form/);
  assert.throws(() => answerDirectApproval(owner, approval.id, { action: "accept", content: { choice: "MADE_UP" } }), /Complete the form/);
  answerDirectApproval(owner, approval.id, { action: "accept", content: { choice: "DENY_ONCE" } });
  assert.deepEqual(await waiting, { action: "accept", content: { choice: "DENY_ONCE" } });
  assert.equal(listDirectApprovals(owner).length, 0);
});
test("unsupported approval schemas cannot be accepted, disconnect/cancellation clears pending forms", async () => {
  const owner = randomUUID(), id = randomUUID(), signal = new AbortController();
  const waiting = waitDirectApproval(owner, id, { message: "Fixture", requestedSchema: { type: "object", properties: { password: { type: "object" } } } }, signal.signal);
  const approval = listDirectApprovals(owner)[0];
  assert.throws(() => answerDirectApproval(owner, approval.id, { action: "accept", content: { password: "no" } }), /cannot be submitted/);
  cancelDirectApprovals(owner, id); assert.deepEqual(await waiting, { action: "cancel" });
  const next = waitDirectApproval(owner, id, { message: "Fixture", requestedSchema: {} }, signal.signal);
  signal.abort(); assert.deepEqual(await next, { action: "cancel" });
});
