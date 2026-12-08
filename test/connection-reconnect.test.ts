// Reconnecting an application account whose sign-in lapsed (0.7.3): the rule (connection-reconnect.ts),
// the two provider operations (activity-connections.js), their routes, and the link from Slack's
// Settings → You. No provider is contacted: every call is an injected fake.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { isReconnectable, offersReconnect, planReconnects, reconnectAlias, replacedAccountId, unfinishedAttempts } = await import("../src/gateway/connection-reconnect.ts");
const { activityConnectionInventory, createActivityConnection, reconnectActivityConnection, settleActivityReconnects, ActivityConnectionsError } = await import("../src/gateway/activity-connections.js");
const { registerActivityConnectionRoutes } = await import("../src/web/activity-connections.js");
const { composioInventoryBlocks, lapsedComposioAccounts } = await import("../src/slack/composio-inventory-view.js");
const { ACTIVITY_CONNECTIONS_PATH, validActivityNext } = await import("../src/web/activity-launch.ts");

type Loose = Record<string, any>;
const IDENTITY = "slack:TTEAM:user:UOWNER";
const config = (allowedApps: string[] | null = null) => ({ mode: "sdk", sdkApiKey: "ak_private_fixture", policy: { multiAccount: true, maxAccountsPerToolkit: 3, allowedApps } });
const raw = (id: string, status: string, alias = "", extra: Loose = {}) => ({ id, status, alias, user_id: IDENTITY, toolkit: { slug: "gmail" }, experimental: { account_type: "PRIVATE" }, ...extra });
const api = (data: unknown, status = 200) => Response.json(data, { status });
const CALLBACK = "https://gateway.example/activity/session/settings/connections";
const who = (extra: Loose = {}): any => ({ ownerId: "UOWNER", teamId: "TTEAM", authorize: async () => {}, ...extra });

// A provider with the given accounts: lists them, reads one by id, deletes one, and records it all.
function provider(accounts: Loose[]) {
  const calls: { method: string; url: string }[] = [];
  const authorized: Loose[] = [];
  const renamed: Loose[] = [];
  let live = [...accounts];
  const fetch = async (input: URL | string, init: Loose = {}) => {
    const url = new URL(String(input));
    const method = init.method || "GET";
    calls.push({ method, url: url.pathname + url.search });
    const id = decodeURIComponent(url.pathname.split("/connected_accounts/")[1] || "");
    if (!id) return api({ items: live });
    const found = live.find((account) => account.id === id);
    if (!found) return api({}, 404);
    if (method === "DELETE") { live = live.filter((account) => account.id !== id); return api({ success: true }); }
    return api(found);
  };
  const sdkClient = {
    sessions: { use: async () => ({ authorize: async (app: string, opts: Loose) => { authorized.push({ app, opts }); return { redirectUrl: "https://connect.composio.dev/link/new" }; } }) },
    connectedAccounts: { update: async (id: string, params: Loose) => { renamed.push({ id, ...params }); return { success: true }; } },
  };
  const options = { getConfig: () => config(), getUser: async () => ({}), fetch, sdkClient, resolveSession: async () => ({ sessionId: "trs_owned" }) };
  return { options, calls, authorized, renamed, deleted: () => calls.filter((call) => call.method === "DELETE").map((call) => call.url.split("/").pop()), set(next: Loose[]) { live = [...next]; } };
}

test("the rule: which accounts can be reconnected and how one names the account it replaces", () => {
  for (const status of ["EXPIRED", "expired", "FAILED", "INACTIVE", "REVOKED"]) assert.equal(isReconnectable(status), true, status);
  for (const status of ["ACTIVE", "INITIATED", "INITIALIZING", "DISABLED", "", null, undefined]) assert.equal(isReconnectable(status), false, String(status));
  assert.equal(reconnectAlias("ca_TsBcyYGBuFj"), "reconnect-ca_TsBcyYGBuFj");
  assert.equal(replacedAccountId("reconnect-ca_TsBcyYGBuFj"), "ca_TsBcyYGBuFj");
  assert.ok(reconnectAlias("a".repeat(70)).length <= 80, "the marker stays inside the 80-character alias");
  for (const id of ["", "a".repeat(71), "has space", "x/y", null]) assert.equal(reconnectAlias(id), "", String(id));
  for (const alias of ["work", "reconnect-", "reconnect-has space", "Reconnect-ca_1", "my-reconnect-ca_1", null]) assert.equal(replacedAccountId(alias), "", String(alias));
});

test("the rule: Reconnect is never offered on a new sign-in that was itself started for another account", () => {
  assert.equal(offersReconnect({ id: "ca_old", status: "EXPIRED", alias: "work" }), true);
  assert.equal(offersReconnect({ id: "ca_old", status: "FAILED", alias: "" }), true);
  assert.equal(offersReconnect({ id: "ca_new", status: "FAILED", alias: "reconnect-ca_old" }), false, "an abandoned or failed new sign-in is started again from the account it was for");
  assert.equal(offersReconnect({ id: "ca_new", status: "EXPIRED", alias: "reconnect-ca_old" }), false);
  assert.equal(offersReconnect({ id: "ca_ok", status: "ACTIVE", alias: "work" }), false);
  assert.equal(offersReconnect({ id: "not an id", status: "EXPIRED", alias: "" }), false);
});

test("the rule: only an active new sign-in replaces, and only a lapsed account of the same application", () => {
  const lapsed = { id: "ca_old", app: "gmail", status: "EXPIRED", alias: "work" };
  const fresh = { id: "ca_new", app: "gmail", status: "ACTIVE", alias: "reconnect-ca_old" };
  assert.deepEqual(planReconnects([lapsed, fresh]), [{ fresh, old: lapsed, alias: "work" }]);
  // Not finished yet: nothing is replaced.
  assert.deepEqual(planReconnects([lapsed, { ...fresh, status: "INITIATED" }]), []);
  // The account it names belongs to another application, or is in a state that is neither lapsed
  // nor working (disabled, still being set up): no plan, so nothing asks for a settle.
  assert.deepEqual(planReconnects([{ ...lapsed, app: "slack" }, fresh]), []);
  for (const status of ["INITIALIZING", "INITIATED", "DISABLED", "UNKNOWN", ""]) assert.deepEqual(planReconnects([{ ...lapsed, status }, fresh]), [], status);
  // The lapsed account is already gone, or works again: nothing is replaced and the new one only
  // gives up its marker, so a working account is never left under a marker that could replace
  // its target later without a click.
  assert.deepEqual(planReconnects([fresh]), [{ fresh, old: null, alias: "" }]);
  assert.deepEqual(planReconnects([{ ...lapsed, status: "ACTIVE" }, fresh]), [{ fresh, old: null, alias: "" }]);
  // A marker is never carried over as the kept alias, and an account never replaces itself.
  assert.equal(planReconnects([{ ...lapsed, alias: "reconnect-ca_gone" }, fresh])[0].alias, "");
  assert.deepEqual(planReconnects([{ id: "ca_self", app: "gmail", status: "ACTIVE", alias: "reconnect-ca_self" }]), []);
  assert.deepEqual(unfinishedAttempts([lapsed, { ...fresh, status: "INITIATED" }, { ...fresh, id: "ca_done" }], "ca_old").map((account) => account.id), ["ca_new"]);
});

test("inventory: Reconnect is offered only on the person's own lapsed account, and a finished sign-in is announced", async () => {
  const visible = [
    { id: "ca_old", app: "gmail", alias: "work", status: "EXPIRED" }, { id: "ca_ok", app: "gmail", alias: "", status: "ACTIVE" },
    { id: "ca_shared", app: "gmail", alias: "team", status: "EXPIRED" }, { id: "ca_new", app: "gmail", alias: "reconnect-ca_old", status: "ACTIVE" },
  ];
  const p = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_ok", "ACTIVE"), raw("ca_shared", "EXPIRED", "team", { experimental: { account_type: "SHARED" } }), raw("ca_new", "ACTIVE", "reconnect-ca_old")]);
  const result = await activityConnectionInventory({ ownerId: "UOWNER", teamId: "TTEAM" }, { ...p.options, inventory: async () => ({ mode: "sdk", state: "ready", accounts: visible }) });
  assert.deepEqual(result.accounts.map((account: Loose) => account.canReconnect), [true, false, false, false]);
  assert.deepEqual(result.accounts.map((account: Loose) => account.replaces), [undefined, undefined, undefined, "ca_old"]);
  assert.equal(result.reconnectPending, true);
  // An application the organization's policy leaves out is not offered a new sign-in.
  const restricted = await activityConnectionInventory({ ownerId: "UOWNER", teamId: "TTEAM" }, { ...p.options, getConfig: () => config(["slack"]), inventory: async () => ({ mode: "sdk", state: "ready", accounts: visible }) });
  assert.ok(restricted.accounts.every((account: Loose) => account.canReconnect === false));
  p.set([raw("ca_old", "EXPIRED", "work")]);
  const idle = await activityConnectionInventory({ ownerId: "UOWNER", teamId: "TTEAM" }, { ...p.options, inventory: async () => ({ mode: "sdk", state: "ready", accounts: visible.slice(0, 1) }) });
  assert.equal(idle.reconnectPending, false);
  assert.doesNotMatch(JSON.stringify(result), /ak_private_fixture|user_id/);
});

test("reconnect starts a new sign-in under the marker alias and changes nothing on the lapsed account", async () => {
  const p = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_ok", "ACTIVE")]);
  let checks = 0;
  const result = await reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK, authorize: async () => { checks++; } }), p.options);
  assert.deepEqual(result, { redirectUrl: "https://connect.composio.dev/link/new" });
  assert.deepEqual(p.authorized, [{ app: "gmail", opts: { alias: "reconnect-ca_old", callbackUrl: CALLBACK } }]);
  assert.deepEqual(p.deleted(), []); assert.deepEqual(p.renamed, []);
  assert.ok(checks >= 3, "access is checked before, during and after the provider call");
});

test("reconnect removes an earlier sign-in that was never finished before it starts a new one", async () => {
  const p = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_stale", "INITIATED", "reconnect-ca_old"), raw("ca_other", "INITIATED", "reconnect-ca_else")]);
  await reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK }), p.options);
  assert.deepEqual(p.deleted(), ["ca_stale"]);
  assert.equal(p.authorized.length, 1);
});

test("reconnect: an earlier sign-in that finished in the meantime is never removed, and a failed new sign-in is not itself reconnected", async () => {
  // Listed as unfinished, active by the time it is read again by id: left for the settle.
  const p = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_stale", "INITIATED", "reconnect-ca_old")]);
  const fetch = p.options.fetch;
  p.options.fetch = async (input: URL | string, init: Loose = {}) =>
    String(input).endsWith("/ca_stale") && !init.method ? api(raw("ca_stale", "ACTIVE", "reconnect-ca_old")) : fetch(input, init);
  await assert.rejects(reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK }), p.options),
    (error: Loose) => error.status === 409 && /just finished/.test(error.message));
  assert.deepEqual(p.deleted(), []); assert.equal(p.authorized.length, 0);
  // Read again as another person's, or under another alias: skipped, never removed.
  for (const changed of [raw("ca_stale", "INITIATED", "reconnect-ca_old", { user_id: "slack:TTEAM:user:UOTHER" }), raw("ca_stale", "INITIATED", "renamed")]) {
    const q = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_stale", "INITIATED", "reconnect-ca_old")]);
    const read = q.options.fetch;
    q.options.fetch = async (input: URL | string, init: Loose = {}) => String(input).endsWith("/ca_stale") && !init.method ? api(changed) : read(input, init);
    await reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK }), q.options);
    assert.deepEqual(q.deleted(), []);
  }
  // The failed new sign-in has no Reconnect of its own; the account it was for still has.
  const failed = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_try", "FAILED", "reconnect-ca_old")]);
  const inventory = await activityConnectionInventory(who(), { ...failed.options, inventory: async () => ({ mode: "sdk", state: "ready", accounts: [
    { id: "ca_old", app: "gmail", alias: "work", status: "EXPIRED" }, { id: "ca_try", app: "gmail", alias: "reconnect-ca_old", status: "FAILED" }] }) });
  assert.deepEqual(inventory.accounts.map((account: Loose) => [account.id, account.canReconnect]), [["ca_old", true], ["ca_try", false]]);
  await assert.rejects(reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_try", callbackUrl: CALLBACK }), failed.options), (error: Loose) => error.status === 404);
  assert.equal(failed.authorized.length, 0);
});

test("reconnect refuses an account that works, is not the person's own, or an application the policy leaves out", async () => {
  const accounts = [raw("ca_active", "ACTIVE"), raw("ca_shared", "EXPIRED", "", { experimental: { account_type: "SHARED" } }), raw("ca_foreign", "EXPIRED", "", { user_id: "someone-else" }), raw("ca_old", "EXPIRED")];
  for (const connectionId of ["ca_active", "ca_shared", "ca_foreign", "ca_missing"]) {
    const p = provider(accounts);
    await assert.rejects(reconnectActivityConnection(who({ sessionId: "session", connectionId, callbackUrl: CALLBACK }), p.options),
      (error: Loose) => error instanceof ActivityConnectionsError && error.status === 404, connectionId);
    assert.equal(p.authorized.length, 0); assert.deepEqual(p.deleted(), []);
  }
  for (const connectionId of ["", "has space", "a".repeat(200), "a".repeat(75)]) {
    await assert.rejects(reconnectActivityConnection(who({ sessionId: "session", connectionId, callbackUrl: CALLBACK }), provider(accounts).options), /valid connection/);
  }
  const restricted = provider(accounts);
  await assert.rejects(reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK }), { ...restricted.options, getConfig: () => config(["slack"]) }), /connection policy/);
  assert.equal(restricted.authorized.length, 0);
  await assert.rejects(reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK }), { ...provider(accounts).options, getConfig: () => ({ ...config(), mode: "personal" }) }), /SDK mode/);
});

test("reconnect answers a provider failure in words, never with the provider's text or the key", async () => {
  const p = provider([raw("ca_old", "EXPIRED")]);
  const failing = { ...p.options, sdkClient: { ...p.options.sdkClient, sessions: { use: async () => ({ authorize: async () => { throw new Error("limit reached for ak_private_fixture"); } }) } } };
  await assert.rejects(reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK }), failing),
    (error: Loose) => error instanceof ActivityConnectionsError && error.status === 503 && /delete this connection and connect the application again/.test(error.message) && !/ak_private_fixture|limit reached/.test(error.message));
  // The lock is released: a second try runs.
  await reconnectActivityConnection(who({ sessionId: "session", connectionId: "ca_old", callbackUrl: CALLBACK }), p.options);
});

test("settle: the active new sign-in replaces the lapsed account and takes its alias", async () => {
  const p = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_new", "ACTIVE", "reconnect-ca_old"), raw("ca_ok", "ACTIVE", "personal")]);
  assert.deepEqual(await settleActivityReconnects(who(), p.options), { replaced: 1 });
  assert.deepEqual(p.deleted(), ["ca_old"]);
  assert.deepEqual(p.renamed, [{ id: "ca_new", alias: "work" }]);
  assert.ok(!p.calls.some((call) => /revoke/.test(call.url)), "the connection alone is removed, nothing is revoked upstream");
});

test("settle: nothing is touched while the sign-in is unfinished, and an account that works again is never removed", async () => {
  const waiting = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_new", "INITIATED", "reconnect-ca_old")]);
  assert.deepEqual(await settleActivityReconnects(who(), waiting.options), { replaced: 0 });
  assert.deepEqual(waiting.deleted(), []); assert.deepEqual(waiting.renamed, []);
  // Listed as expired, active by the time it is read again by id.
  const revived = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_new", "ACTIVE", "reconnect-ca_old")]);
  const fetch = revived.options.fetch;
  revived.options.fetch = async (input: URL | string, init: Loose = {}) => {
    const url = String(input);
    return url.endsWith("/ca_old") && !init.method ? api(raw("ca_old", "ACTIVE", "work")) : fetch(input, init);
  };
  assert.deepEqual(await settleActivityReconnects(who(), revived.options), { replaced: 0 });
  assert.deepEqual(revived.deleted(), []); assert.deepEqual(revived.renamed, []);
});

test("settle: a lapsed account that is already gone only frees the marker, and a failed rename is said", async () => {
  // Nothing to replace (the lapsed account is gone, as after a settle that removed it and then
  // could not rename; or it works again): no "replaced", the marker goes, and the person is told
  // the account has no alias.
  for (const accounts of [[raw("ca_new", "ACTIVE", "reconnect-ca_old")], [raw("ca_old", "ACTIVE", "work"), raw("ca_new", "ACTIVE", "reconnect-ca_old")]]) {
    const gone = provider(accounts);
    const answer = await settleActivityReconnects(who(), gone.options);
    assert.equal(answer?.replaced, 0); assert.match(String(answer?.notice), /without an alias/);
    assert.deepEqual(gone.deleted(), [], "a working account is never removed"); assert.deepEqual(gone.renamed, [{ id: "ca_new", alias: "" }]);
  }
  // A lapsed account that is neither lapsed nor working when listed: nothing is planned, so the
  // inventory does not announce a settle either (no request the page would repeat for nothing).
  const disabled = provider([raw("ca_old", "INITIALIZING", "work"), raw("ca_new", "ACTIVE", "reconnect-ca_old")]);
  assert.equal((await activityConnectionInventory(who(), { ...disabled.options, inventory: async () => ({ mode: "sdk", state: "ready", accounts: [
    { id: "ca_old", app: "gmail", alias: "work", status: "INITIALIZING" }, { id: "ca_new", app: "gmail", alias: "reconnect-ca_old", status: "ACTIVE" }] }) })).reconnectPending, false);
  assert.deepEqual(await settleActivityReconnects(who(), disabled.options), { replaced: 0 });
  assert.deepEqual(disabled.deleted(), []); assert.deepEqual(disabled.renamed, []);
  // Read again by id as another person's or a shared account: never removed.
  for (const changed of [raw("ca_old", "EXPIRED", "work", { user_id: "slack:TTEAM:user:UOTHER" }), raw("ca_old", "EXPIRED", "work", { experimental: { account_type: "SHARED" } })]) {
    const q = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_new", "ACTIVE", "reconnect-ca_old")]);
    const read = q.options.fetch;
    q.options.fetch = async (input: URL | string, init: Loose = {}) => String(input).endsWith("/ca_old") && !init.method ? api(changed) : read(input, init);
    assert.deepEqual(await settleActivityReconnects(who(), q.options), { replaced: 0 });
    assert.deepEqual(q.deleted(), []); assert.deepEqual(q.renamed, []);
  }
  const p = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_new", "ACTIVE", "reconnect-ca_old")]);
  const noRename = { ...p.options, sdkClient: { ...p.options.sdkClient, connectedAccounts: { update: async () => { throw new Error("alias taken"); } } } };
  const result = await settleActivityReconnects(who(), noRename);
  assert.equal(result?.replaced, 1); assert.match(String(result?.notice), /alias could not be restored/);
  assert.deepEqual(p.deleted(), ["ca_old"]);
});

test("settle: an ended session or a changed configuration stops before anything is removed", async () => {
  const p = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_new", "ACTIVE", "reconnect-ca_old")]);
  await assert.rejects(settleActivityReconnects(who({ authorize: async () => { throw Object.assign(new Error("gone"), { status: 401 }); } }), p.options),
    (error: Loose) => error instanceof ActivityConnectionsError && error.status === 401);
  let current: Loose = config();
  const changing = { ...p.options, getConfig: () => current, fetch: async (input: URL | string, init: Loose = {}) => { const answer = await p.options.fetch(input, init); current = config(["slack"]); return answer; } };
  await assert.rejects(settleActivityReconnects(who(), changing), /settings changed/);
  assert.deepEqual(p.deleted(), []); assert.deepEqual(p.renamed, []);
});

test("a new connection cannot be given a marker alias by hand", async () => {
  const p = provider([]);
  await assert.rejects(createActivityConnection({ ...who(), sessionId: "session", callbackUrl: CALLBACK, app: "gmail", alias: "reconnect-ca_victim" }, p.options), /Choose another alias/);
  assert.equal(p.authorized.length, 0);
});

test("routes: both need the session's CSRF token and take no input; the account id comes from the path only", async (t) => {
  const session = { ownerId: "viewer", teamId: "workspace", csrf: "csrf", origin: "https://activity.example" };
  const seen: Loose[] = [];
  const app = express(); app.use(express.json());
  registerActivityConnectionRoutes(app, {
    context: async () => ({ session }),
    csrfOk: (req: Loose, selected: Loose) => req.get("Origin") === selected.origin && req.get("X-CG-CSRF") === selected.csrf,
    services: {
      reconnect: async (input: Loose) => { seen.push({ kind: "reconnect", ...input }); await input.authorize(); return { redirectUrl: "https://connect.composio.dev/link/new" }; },
      settle: async (input: Loose) => { seen.push({ kind: "settle", ...input }); return { replaced: 1 }; },
    },
  });
  const server: Loose = await new Promise((resolve) => { const value = app.listen(0, "127.0.0.1", () => resolve(value)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const post = (path: string, { csrf = "csrf" as string | null, body = undefined as unknown } = {}) => fetch(`http://127.0.0.1:${server.address().port}/session-1/api/connections/${path}`, {
    method: "POST", headers: { Origin: session.origin, ...(csrf === null ? {} : { "X-CG-CSRF": csrf }), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const started = await post("ca_old/reconnect");
  assert.equal(started.status, 200); assert.deepEqual(await started.json(), { redirectUrl: "https://connect.composio.dev/link/new" });
  assert.equal(seen[0].connectionId, "ca_old"); assert.equal(seen[0].ownerId, "viewer"); assert.equal(seen[0].teamId, "workspace");
  assert.equal(seen[0].callbackUrl, "https://activity.example/activity/session-1/settings/connections");
  const settled = await post("reconnects");
  assert.equal(settled.status, 200); assert.deepEqual(await settled.json(), { replaced: 1 }); assert.equal(seen[1].kind, "settle");
  for (const path of ["ca_old/reconnect", "reconnects"]) {
    assert.equal((await post(path, { csrf: null })).status, 403, `${path} without the token`);
    assert.equal((await post(path, { csrf: "wrong" })).status, 403);
    assert.equal((await post(path, { body: { ownerId: "someone-else" } })).status, 400, `${path} with input`);
    assert.equal((await post(`${path}?teamId=foreign`)).status, 400);
  }
  assert.equal(seen.length, 2, "a refused request reaches no service");
});

test("Slack Settings → You: an expired account reads as one, and the Reconnect link is the viewer's own list only", () => {
  const account = (id: string, status: string) => ({ app: "gmail", id, alias: `mail-${id}`, account: `${id}@example.test`, status });
  const mine = { mode: "sdk", source: "sdk-user", state: "ready", accounts: [account("a", "ACTIVE"), account("b", "EXPIRED"), account("c", "INITIATED")] };
  const url = "https://gateway.example/activity/open#secret";
  const buttons = (blocks: Loose[]) => blocks.flatMap((block) => [block.accessory, ...(block.elements || [])]).filter((element) => element?.type === "button");
  const text = (blocks: Loose[]) => blocks.map((block) => block.text?.text || "").join("\n");
  const blocks = composioInventoryBlocks(mine, { reconnectUrl: url });
  assert.equal(lapsedComposioAccounts(mine), 1);
  // Counted only where the Activity page offers Reconnect: not a shared account, not a new
  // sign-in that was started for another account, not an application the policy leaves out.
  const wider = { ...mine, accounts: [...mine.accounts, { ...account("s", "EXPIRED"), accountType: "SHARED" }, { ...account("m", "FAILED"), alias: "reconnect-b" }, { ...account("h", "EXPIRED"), app: "hubspot" }] };
  assert.equal(lapsedComposioAccounts(wider), 2);
  assert.equal(lapsedComposioAccounts(wider, { allowedApps: ["gmail"] }), 1);
  assert.equal(lapsedComposioAccounts(wider, { allowedApps: ["slack"] }), 0);
  assert.equal(buttons(composioInventoryBlocks(wider, { reconnectUrl: url, allowedApps: ["slack"] })).some((button) => button.url), false);
  assert.match(text(blocks), /gmail — mail-b · b@example\.test\nExpired · needs a new sign-in/);
  assert.match(text(blocks), /Sign-in not finished/);
  assert.match(text(blocks), /One connection needs a new sign-in\. Your agent cannot use it until you reconnect\./);
  const link = buttons(blocks).find((button) => button.url);
  assert.equal(link.url, url); assert.equal(link.action_id, "cg_activity_open"); assert.equal(link.text.text, "Reconnect");
  // No link: nothing to reconnect, no address, not https, or a list that is not the viewer's own.
  for (const [inventory, options] of [
    [{ ...mine, accounts: [account("a", "ACTIVE")] }, { reconnectUrl: url }], [mine, {}], [mine, { reconnectUrl: "http://gateway.example/x" }],
    [{ ...mine, source: "sdk-channel" }, { reconnectUrl: url }], [{ ...mine, mode: "personal", source: "user" }, { reconnectUrl: url }],
  ] as [Loose, Loose][]) assert.equal(buttons(composioInventoryBlocks(inventory, options)).some((button) => button.url), false);
});

test("an Activity sign-in link may open the connections page, and nothing beside it", () => {
  assert.equal(ACTIVITY_CONNECTIONS_PATH, "/settings/connections");
  assert.equal(validActivityNext(ACTIVITY_CONNECTIONS_PATH), true);
  for (const next of ["/settings/connections/new", "/settings/connections?x=1", "/settings", "/settings/connections/../..", "//evil.example", "https://evil.example/settings/connections"]) {
    assert.equal(validActivityNext(next), false, next);
  }
});
