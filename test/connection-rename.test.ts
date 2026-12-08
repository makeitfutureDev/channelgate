// Changing the alias of an application account from the Activity page (0.7.3): the provider
// operation (activity-connections.js), what the inventory offers it on, and its route. No
// provider is contacted: every call is an injected fake.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { activityConnectionInventory, renameActivityConnection } = await import("../src/gateway/activity-connections.js");
const { registerActivityConnectionRoutes } = await import("../src/web/activity-connections.js");

type Loose = Record<string, any>;
const IDENTITY = "slack:TTEAM:user:UOWNER";
const config = (mode = "sdk") => ({ mode, sdkApiKey: "ak_private_fixture", policy: { multiAccount: true, maxAccountsPerToolkit: 3, allowedApps: null } });
const raw = (id: string, status: string, alias = "", extra: Loose = {}) => ({ id, status, alias, user_id: IDENTITY, toolkit: { slug: "gmail" }, experimental: { account_type: "PRIVATE" }, ...extra });
const api = (data: unknown, status = 200) => Response.json(data, { status });
const who = (extra: Loose = {}): any => ({ ownerId: "UOWNER", teamId: "TTEAM", authorize: async () => {}, ...extra });

// A provider with the given accounts: lists them, reads one by id, renames one, and records it all.
function provider(accounts: Loose[]) {
  const calls: { method: string; url: string }[] = [];
  const renamed: Loose[] = [];
  const fetch = async (input: URL | string, init: Loose = {}) => {
    const url = new URL(String(input));
    calls.push({ method: init.method || "GET", url: url.pathname + url.search });
    const id = decodeURIComponent(url.pathname.split("/connected_accounts/")[1] || "");
    if (!id) return api({ items: accounts });
    const found = accounts.find((account) => account.id === id);
    return found ? api(found) : api({}, 404);
  };
  const sdkClient = { connectedAccounts: { update: async (id: string, params: Loose) => { renamed.push({ id, ...params }); return { success: true }; } } };
  const options: Loose = { getConfig: () => config(), getUser: async () => ({}), fetch, sdkClient };
  return { options, calls, renamed, changes: () => calls.filter((call) => call.method !== "GET") };
}
const refused = (status: number, words: RegExp) => (error: Loose) => error.status === status && words.test(error.message);

test("rename changes the alias of the person's own account and nothing else", async () => {
  const p = provider([raw("ca_work", "ACTIVE", "work"), raw("ca_home", "ACTIVE", "home"), raw("ca_crm", "ACTIVE", "work", { toolkit: { slug: "hubspot" } })]);
  assert.deepEqual(await renameActivityConnection(who({ connectionId: "ca_work", alias: "  Work mail  " }), p.options), { alias: "Work mail" });
  assert.deepEqual(p.renamed, [{ id: "ca_work", alias: "Work mail" }]);
  assert.deepEqual(p.changes(), [], "no account is removed or re-created; only the alias is sent");
  // An expired account can be renamed too, and an alias another APPLICATION uses is free.
  const lapsed = provider([raw("ca_old", "EXPIRED", "old"), raw("ca_crm", "ACTIVE", "crm", { toolkit: { slug: "hubspot" } })]);
  assert.deepEqual(await renameActivityConnection(who({ connectionId: "ca_old", alias: "crm" }), lapsed.options), { alias: "crm" });
  assert.deepEqual(lapsed.renamed, [{ id: "ca_old", alias: "crm" }]);
  // The alias it already has: nothing is sent.
  const same = provider([raw("ca_work", "ACTIVE", "work")]);
  assert.deepEqual(await renameActivityConnection(who({ connectionId: "ca_work", alias: "work" }), same.options), { alias: "work" });
  assert.deepEqual(same.renamed, []);
  // A change of case only is a change of this account's own alias, never a clash with itself.
  const cased = provider([raw("ca_work", "ACTIVE", "work"), raw("ca_home", "ACTIVE", "home")]);
  assert.deepEqual(await renameActivityConnection(who({ connectionId: "ca_work", alias: "Work" }), cased.options), { alias: "Work" });
  assert.deepEqual(cased.renamed, [{ id: "ca_work", alias: "Work" }]);
});

test("rename refuses an empty, long, control-character or marker alias, and one another account of the application has", async () => {
  const p = provider([raw("ca_work", "ACTIVE", "work"), raw("ca_home", "ACTIVE", "Home")]);
  for (const alias of ["", "   ", "x".repeat(81), "two\nlines", 7, null, undefined]) {
    await assert.rejects(renameActivityConnection(who({ connectionId: "ca_work", alias }), p.options), refused(400, /1 to 80 characters/), JSON.stringify(alias));
  }
  // Characters nobody sees, or that reorder the text: a lookalike of another alias.
  for (const alias of ["wo\u200brk", "work\u202e", "work\u0085", "\ufeffwork", "wo\u00adrk", "work\u2066x"]) {
    await assert.rejects(renameActivityConnection(who({ connectionId: "ca_work", alias }), p.options), refused(400, /without control or invisible characters/), JSON.stringify(alias));
  }
  await assert.rejects(renameActivityConnection(who({ connectionId: "ca_work", alias: "reconnect-ca_home" }), p.options), refused(400, /reconnect-/));
  await assert.rejects(renameActivityConnection(who({ connectionId: "ca_work", alias: "home" }), p.options), refused(409, /already has this alias/));
  await assert.rejects(renameActivityConnection(who({ connectionId: "../ca_work", alias: "x" }), p.options), refused(400, /valid connection/));
  assert.deepEqual(p.renamed, []);
});

test("rename refuses an account that is not the person's own private one, a new sign-in under its marker, and personal-token mode", async () => {
  // Not in the person's verified private list: another person's, a shared one, a missing one.
  const foreign = provider([raw("ca_mine", "ACTIVE", "mine"), raw("ca_theirs", "ACTIVE", "theirs", { user_id: "slack:TTEAM:user:UOTHER" }),
    raw("ca_shared", "ACTIVE", "team", { experimental: { account_type: "SHARED" } })]);
  for (const connectionId of ["ca_theirs", "ca_shared", "ca_missing"]) {
    await assert.rejects(renameActivityConnection(who({ connectionId, alias: "taken over" }), foreign.options), refused(404, /not your private account/), connectionId);
  }
  // Listed as the person's, another person's or shared by the time it is read again by id.
  for (const changed of [raw("ca_mine", "ACTIVE", "mine", { user_id: "slack:TTEAM:user:UOTHER" }), raw("ca_mine", "ACTIVE", "mine", { experimental: { account_type: "SHARED" } }), raw("ca_mine", "ACTIVE", "reconnect-ca_x")]) {
    const moved = provider([raw("ca_mine", "ACTIVE", "mine")]);
    const read = moved.options.fetch;
    moved.options.fetch = async (input: URL | string, init: Loose = {}) => String(input).endsWith("/ca_mine") ? api(changed) : read(input, init);
    await assert.rejects(renameActivityConnection(who({ connectionId: "ca_mine", alias: "new" }), moved.options), refused(404, /not your private account/));
    assert.deepEqual(moved.renamed, []);
  }
  // A new sign-in that still carries the marker of the account it replaces is not renamed by hand.
  const marker = provider([raw("ca_old", "EXPIRED", "work"), raw("ca_new", "INITIATED", "reconnect-ca_old")]);
  await assert.rejects(renameActivityConnection(who({ connectionId: "ca_new", alias: "work 2" }), marker.options), refused(404, /not your private account/));
  const personal = provider([raw("ca_mine", "ACTIVE", "mine")]);
  await assert.rejects(renameActivityConnection(who({ connectionId: "ca_mine", alias: "new" }), { ...personal.options, getConfig: () => config("personal") }), refused(409, /SDK mode/));
  assert.deepEqual([...foreign.renamed, ...marker.renamed, ...personal.renamed], []);
});

test("rename stops on an ended session or a changed configuration, and answers a provider failure in words", async () => {
  const ended = provider([raw("ca_mine", "ACTIVE", "mine")]);
  await assert.rejects(renameActivityConnection(who({ connectionId: "ca_mine", alias: "new", authorize: async () => { throw Object.assign(new Error("gone"), { status: 401 }); } }), ended.options), refused(401, /session has ended/));
  const changed = provider([raw("ca_mine", "ACTIVE", "mine")]);
  let reads = 0;
  changed.options.getConfig = () => (++reads > 1 ? { ...config(), sdkApiKey: "ak_other_fixture" } : config());
  await assert.rejects(renameActivityConnection(who({ connectionId: "ca_mine", alias: "new" }), changed.options), refused(409, /settings changed/));
  const failing = provider([raw("ca_mine", "ACTIVE", "mine")]);
  failing.options.sdkClient = { connectedAccounts: { update: async () => { throw new Error("upstream said ak_private_fixture is invalid"); } } };
  await assert.rejects(renameActivityConnection(who({ connectionId: "ca_mine", alias: "new" }), failing.options),
    (error: Loose) => error.status === 503 && /could not be changed/.test(error.message) && !/ak_private_fixture|upstream/.test(error.message));
  assert.deepEqual([...ended.renamed, ...changed.renamed], []);
});

test("inventory: Rename is offered only on the person's own private account, never on a new sign-in under its marker", async () => {
  const visible = [
    { id: "ca_work", app: "gmail", alias: "work", status: "ACTIVE" }, { id: "ca_old", app: "gmail", alias: "old", status: "EXPIRED" },
    { id: "ca_shared", app: "gmail", alias: "team", status: "ACTIVE" }, { id: "ca_new", app: "gmail", alias: "reconnect-ca_old", status: "INITIATED" },
  ];
  const p = provider([raw("ca_work", "ACTIVE", "work"), raw("ca_old", "EXPIRED", "old"), raw("ca_shared", "ACTIVE", "team", { experimental: { account_type: "SHARED" } }), raw("ca_new", "INITIATED", "reconnect-ca_old")]);
  const result = await activityConnectionInventory({ ownerId: "UOWNER", teamId: "TTEAM" }, { ...p.options, inventory: async () => ({ mode: "sdk", state: "ready", accounts: visible }) });
  assert.deepEqual(result.accounts.map((account: Loose) => [account.id, account.canRename]), [["ca_work", true], ["ca_old", true], ["ca_shared", false], ["ca_new", false]]);
  // Personal-token mode has no rename: the alias is the provider's to manage there.
  const personal = await activityConnectionInventory({ ownerId: "UOWNER", teamId: "TTEAM" }, { ...p.options, getConfig: () => config("personal"),
    getUser: async () => ({}), inventory: async () => ({ mode: "personal", state: "ready", accounts: visible.map((account) => ({ ...account, accountType: "PRIVATE" })) }) });
  assert.deepEqual(personal.accounts.map((account: Loose) => account.canRename), [false, false, false, false]);
});

test("route: the alias comes from the body and the account from the path; the CSRF token is required and nothing else is accepted", async (t) => {
  const session = { ownerId: "viewer", teamId: "workspace", csrf: "csrf", origin: "https://activity.example" };
  const seen: Loose[] = [];
  const app = express(); app.use(express.json());
  registerActivityConnectionRoutes(app, {
    context: async () => ({ session }),
    csrfOk: (req: Loose, selected: Loose) => req.get("Origin") === selected.origin && req.get("X-CG-CSRF") === selected.csrf,
    services: { rename: async (input: Loose) => { seen.push(input); await input.authorize(); return { alias: input.alias.trim() }; } },
  });
  const server: Loose = await new Promise((resolve) => { const value = app.listen(0, "127.0.0.1", () => resolve(value)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const put = (path: string, body: unknown, csrf: string | null = "csrf") => fetch(`http://127.0.0.1:${server.address().port}/session-1/api/connections/${path}`, {
    method: "PUT", headers: { Origin: session.origin, "Content-Type": "application/json", ...(csrf === null ? {} : { "X-CG-CSRF": csrf }) }, body: JSON.stringify(body) });
  const ok = await put("ca_work/alias", { alias: "Work mail" });
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { alias: "Work mail" });
  assert.deepEqual([seen[0].connectionId, seen[0].alias, seen[0].ownerId, seen[0].teamId], ["ca_work", "Work mail", "viewer", "workspace"]);
  assert.equal((await put("ca_work/alias", { alias: "x" }, null)).status, 403);
  assert.equal((await put("ca_work/alias", { alias: "x" }, "wrong")).status, 403);
  for (const body of [{}, { alias: 7 }, { alias: "x", ownerId: "someone-else" }, { name: "x" }, ["x"]]) assert.equal((await put("ca_work/alias", body)).status, 400, JSON.stringify(body));
  assert.equal((await put("ca_work/alias?teamId=foreign", { alias: "x" })).status, 400);
  assert.equal(seen.length, 1, "a refused request reaches no service");
});
