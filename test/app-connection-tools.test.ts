// An agent cleaning up a person's application connections (0.7.3): `list_credentials` and
// `remove_credential` with type `app_connection`. The rule (which accounts are of no use), the
// two provider operations (activity-connections.js), the daemon handler
// (app-connection-tools.ts), the tool's wording and who may ask (mcp/tools/app-connections.ts),
// on Slack, Microsoft Teams and Google Chat conversations. No provider is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { isUnusable } = await import("../src/gateway/connection-reconnect.ts");
const { ownConnectionsForTool, removeUnusableConnection } = await import("../src/gateway/activity-connections.js");
const { APP_CONNECTIONS_IPC, handleAppConnections } = await import("../src/gateway/app-connection-tools.ts");
const { appConnectionHandlers } = await import("../src/mcp/tools/app-connections.ts");
const { DAEMON_IPC_KINDS } = await import("../src/mcp/gateway-server.js");
const { CREDENTIAL_TYPES } = await import("../src/mcp/tools/credentials.ts");
const { qualifyConversationId } = await import("../src/platforms/ids.js");

type Loose = Record<string, any>;
const IDENTITY = "slack:TTEAM:user:UOWNER";
const config = (mode = "sdk") => ({ mode, sdkApiKey: "ak_private_fixture", policy: { multiAccount: true, maxAccountsPerToolkit: 3, allowedApps: null } });
const raw = (id: string, status: string, alias = "", extra: Loose = {}) => ({ id, status, alias, user_id: IDENTITY, toolkit: { slug: "gmail" }, experimental: { account_type: "PRIVATE" }, ...extra });
const api = (data: unknown, status = 200) => Response.json(data, { status });
const who = (extra: Loose = {}): any => ({ ownerId: "UOWNER", teamId: "TTEAM", ...extra });
const refused = (status: number, words: RegExp) => (error: Loose) => error.status === status && words.test(error.message);

function provider(accounts: Loose[]) {
  const calls: { method: string; url: string }[] = [];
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
  const options: Loose = { getConfig: () => config(), getUser: async () => ({}), fetch, requireEntitlement: () => {} };
  return { options, calls, deleted: () => calls.filter((call) => call.method === "DELETE").map((call) => call.url.split("/").pop()) };
}

test("the rule: an expired, failed, revoked or never finished sign-in is of no use; a working or disabled account is not", () => {
  for (const status of ["EXPIRED", "FAILED", "INACTIVE", "REVOKED", "INITIATED", "INITIALIZING", "expired"]) assert.equal(isUnusable(status), true, status);
  for (const status of ["ACTIVE", "DISABLED", "UNKNOWN", "", null, undefined]) assert.equal(isUnusable(status), false, String(status));
});

test("the list is the person's own private accounts only, each with whether it may be removed", async () => {
  const p = provider([raw("ca_ok", "ACTIVE", "work"), raw("ca_old", "EXPIRED", "old"), raw("ca_try", "INITIATED"),
    raw("ca_off", "ACTIVE", "off", { is_disabled: true }), raw("ca_theirs", "EXPIRED", "theirs", { user_id: "slack:TTEAM:user:UOTHER" }),
    raw("ca_shared", "EXPIRED", "team", { experimental: { account_type: "SHARED" } })]);
  const list = await ownConnectionsForTool(who(), p.options);
  assert.deepEqual(list, [
    { id: "ca_ok", app: "gmail", status: "ACTIVE", alias: "work", removable: false }, { id: "ca_old", app: "gmail", status: "EXPIRED", alias: "old", removable: true },
    { id: "ca_try", app: "gmail", status: "INITIATED", alias: "", removable: true }, { id: "ca_off", app: "gmail", status: "DISABLED", alias: "off", removable: false },
  ]);
  await assert.rejects(ownConnectionsForTool(who(), { ...p.options, getConfig: () => config("personal") }), refused(409, /SDK mode/));
  const down = { ...p.options, fetch: async () => { throw new Error("provider said ak_private_fixture"); } };
  await assert.rejects(ownConnectionsForTool(who(), down), (error: Loose) => error.status === 503 && !/ak_private_fixture/.test(error.message));
});

test("only an unusable account of the person's own is removed: the connection alone, read again by id first", async () => {
  for (const status of ["EXPIRED", "FAILED", "REVOKED", "INACTIVE", "INITIATED"]) {
    const p = provider([raw("ca_dead", status, "old"), raw("ca_ok", "ACTIVE", "work")]);
    assert.deepEqual(await removeUnusableConnection(who({ connectionId: "ca_dead" }), p.options), { deleted: true, id: "ca_dead", app: "gmail", status, alias: "old" });
    assert.deepEqual(p.deleted(), ["ca_dead"], status);
    assert.ok(!p.calls.some((call) => /revoke/.test(call.url)), "nothing is revoked at the application");
    assert.equal(p.calls[0].method, "GET", "the account is read by id before it is removed");
  }
  // A working account and a disabled one are refused, whoever asks and however.
  const working = provider([raw("ca_ok", "ACTIVE", "work"), raw("ca_off", "EXPIRED", "off", { is_disabled: true }), raw("ca_odd", "SOMETHING_NEW")]);
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_ok" }), working.options), refused(409, /This connection works/));
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_off" }), working.options), refused(409, /neither expired nor an unfinished sign-in/));
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_odd" }), working.options), refused(409, /neither expired/));
  // Another person's, a shared one and a missing one answer alike: nothing is said about them.
  const foreign = provider([raw("ca_theirs", "EXPIRED", "theirs", { user_id: "slack:TTEAM:user:UOTHER" }), raw("ca_shared", "EXPIRED", "team", { experimental: { account_type: "SHARED" } })]);
  for (const connectionId of ["ca_theirs", "ca_shared", "ca_missing"]) {
    await assert.rejects(removeUnusableConnection(who({ connectionId }), foreign.options), refused(404, /No private connection of yours has this id|is not your private account/), connectionId);
  }
  for (const connectionId of ["../ca_dead", "", 7, null]) await assert.rejects(removeUnusableConnection(who({ connectionId }), foreign.options), refused(400, /id as the list shows it/));
  assert.deepEqual([...working.deleted(), ...foreign.deleted()], []);
  // A removal the provider does not confirm, and a provider error, are said in words.
  const unsure = provider([raw("ca_dead", "EXPIRED", "old")]);
  const read = unsure.options.fetch;
  unsure.options.fetch = async (input: URL | string, init: Loose = {}) => (init.method === "DELETE" ? api({ success: false }) : read(input, init));
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_dead" }), unsure.options), refused(503, /could not be removed/));
});

test("the daemon handler: an approved person in SDK mode, their own accounts, and an audit event without the alias", async () => {
  const events: Loose[] = [];
  const deps = (extra: Loose = {}) => ({ loadUser: async () => ({ approved: true }), mode: () => "sdk", log: (name: string, data: Loose) => { events.push({ name, ...data }); },
    list: async (input: Loose) => { assert.deepEqual(input, { ownerId: "UOWNER" }); return [{ id: "ca_old", app: "gmail", alias: "old", status: "EXPIRED", removable: true, extra: "never leaves" }]; },
    remove: async (input: Loose) => { assert.deepEqual(input, { ownerId: "UOWNER", connectionId: "ca_old" }); return { deleted: true, id: "ca_old", app: "gmail", alias: "my private alias", status: "EXPIRED" }; }, ...extra }) as any;
  assert.ok(DAEMON_IPC_KINDS.includes(APP_CONNECTIONS_IPC));
  assert.deepEqual(await handleAppConnections({ action: "list", createdBy: "UOWNER" }, deps()),
    { ok: true, connections: [{ id: "ca_old", app: "gmail", alias: "old", status: "EXPIRED", removable: true }] });
  assert.deepEqual(await handleAppConnections({ action: "remove", createdBy: "UOWNER", id: "ca_old", channelId: "C1" }, deps()),
    { ok: true, removed: { id: "ca_old", app: "gmail", alias: "my private alias", status: "EXPIRED" } });
  assert.deepEqual(events, [{ name: "app_connection_removed", author: "UOWNER", channel: "C1", app: "gmail", status: "EXPIRED", via: "tool" }]);
  // Refusals: nobody, an unapproved or unknown person, personal-token mode, an unknown request.
  assert.deepEqual(await handleAppConnections({ action: "list" }, deps()), { ok: false, error: "No user context." });
  for (const loadUser of [async () => null, async () => ({ approved: false, isAdmin: false }), async () => { throw new Error("db"); }]) {
    assert.match((await handleAppConnections({ action: "remove", createdBy: "UOWNER", id: "ca_old" }, deps({ loadUser })) as Loose).error, /Only an approved user/);
  }
  assert.match((await handleAppConnections({ action: "list", createdBy: "UOWNER" }, deps({ mode: () => "personal" })) as Loose).error, /managed in Composio/);
  assert.deepEqual(await handleAppConnections({ action: "rename", createdBy: "UOWNER" }, deps()), { ok: false, error: "Unknown request." });
  // A refusal in words passes through; anything else becomes one fixed sentence.
  const { ActivityConnectionsError } = await import("../src/gateway/activity-connections.js");
  const refusing = deps({ remove: async () => { throw new ActivityConnectionsError("This connection works, so it is not removed here.", 409); } });
  assert.match((await handleAppConnections({ action: "remove", createdBy: "UOWNER", id: "ca_ok" }, refusing) as Loose).error, /This connection works/);
  const broken = deps({ remove: async () => { throw new Error("stack with ak_private_fixture"); } });
  assert.deepEqual(await handleAppConnections({ action: "remove", createdBy: "UOWNER", id: "ca_old" }, broken), { ok: false, error: "The connection could not be removed. Try again in a moment." });
  assert.equal(events.length, 1, "a refused removal writes no event");
});

// The tool, as an agent calls it: a conversation of each chat system, the person's own turn there.
const PLACES: [string, string, string][] = [["slack", "C_CONN", "slack_foreground"], ["msteams", qualifyConversationId("msteams", "19:conn@thread.tacv2"), "msteams_foreground"],
  ["googlechat", qualifyConversationId("googlechat", "spaces/CONN"), "googlechat_foreground"]];
const text = (message: string) => ({ content: [{ type: "text", text: message }] });
const said = (reply: Loose): string => reply.content.map((part: Loose) => part.text).join("\n");
function toolFor(place: [string, string, string], extra: Loose = {}, connections: Loose[] = []) {
  const asked: Loose[] = [];
  const daemon = { available: (kind: string) => kind === APP_CONNECTIONS_IPC, call: async (kind: string, body: Loose) => {
    asked.push({ kind, ...body });
    if (body.action === "list") return { ok: true, connections };
    const found = connections.find((connection) => connection.id === body.id);
    return found?.removable ? { ok: true, removed: found } : { ok: false, error: found ? "This connection works, so it is not removed here." : "No private connection of yours has this id." };
  } };
  const ctx = { principalTrusted: true, createdBy: "UOWNER", channelId: place[1], slug: "conn", threadKey: "thread-1", origin: place[2], toolset: "full", text, daemon, ...extra };
  return { handlers: appConnectionHandlers(ctx as never), asked };
}
const ACCOUNTS = [
  { id: "ca_ok", app: "gmail", alias: "work", status: "ACTIVE", removable: false }, { id: "ca_old", app: "gmail", alias: "*old* <@U1>", status: "EXPIRED", removable: true },
  { id: "ca_try", app: "hubspot", alias: "", status: "INITIATED", removable: true },
];

test("the tool lists the person's own connections in words and removes a dead one, in the person's own turn on every chat system", async () => {
  for (const place of PLACES) {
    const { handlers, asked } = toolFor(place, {}, ACCOUNTS);
    const listed = said(await handlers.list());
    assert.match(listed, /• gmail “work” — works — id `ca_ok`\n/, place[0]);
    assert.match(listed, /• gmail “old U1” — expired, needs a new sign-in — id `ca_old` — can be removed here/, "an alias is plain text, never markup or a mention");
    assert.match(listed, /• hubspot \(no alias\) — sign-in never finished — id `ca_try` — can be removed here/);
    assert.match(listed, /2 of these are of no use as they are: remove_credential \(type app_connection, `id`\) removes one/);
    const removed = said(await handlers.remove({ id: "ca_old" }));
    assert.match(removed, /^✅ Removed your gmail “old U1” connection \(it was: expired, needs a new sign-in\)\. Nothing was revoked at the application itself/);
    assert.match(said(await handlers.remove({ id: "ca_ok" })), /^❌ This connection works, so it is not removed here\. Nothing was removed\./);
    assert.match(said(await handlers.remove({ id: "ca_nobody" })), /^❌ No private connection of yours has this id\. Nothing was removed\./);
    // The author and the conversation are the run's own, whatever the model sends.
    for (const call of asked) assert.deepEqual([call.kind, call.createdBy, call.channelId], [APP_CONNECTIONS_IPC, "UOWNER", place[1]]);
    assert.match(said(await handlers.add()), /a sign-in only its owner can give/);
  }
  const empty = toolFor(PLACES[0], {}, []);
  assert.match(said(await empty.handlers.list()), /You have no application connections of your own/);
  const clean = toolFor(PLACES[0], {}, ACCOUNTS.slice(0, 1));
  assert.match(said(await clean.handlers.list()), /None of these needs cleaning up\./);
});

test("the tool removes nothing from a turn nobody is watching, and answers nothing for a run without a vouched person", async () => {
  for (const place of PLACES) {
    for (const origin of ["schedule", "loop_tick", "background_agent", "continuation", "recovery", "dm_request", "voice_call", "ssh_session", "memory_review", ""]) {
      const { handlers, asked } = toolFor(place, { origin }, ACCOUNTS);
      assert.match(said(await handlers.remove({ id: "ca_old" })), /^🚫 A connection is removed only in a turn its owner started by writing in this conversation[\s\S]*Nothing was removed\./, `${place[0]} ${origin}`);
      assert.deepEqual(asked, [], "the daemon is not asked");
      // Listing only reads: it works from an unattended run of a vouched person.
      assert.match(said(await handlers.list()), /can be removed here/);
    }
    // Another chat system's foreground origin is not this conversation's own turn.
    const other = PLACES.find((each) => each[0] !== place[0])!;
    assert.match(said(await toolFor(place, { origin: other[2] }, ACCOUNTS).handlers.remove({ id: "ca_old" })), /^🚫/);
    assert.match(said(await toolFor(place, { toolset: "memory-review" }, ACCOUNTS).handlers.remove({ id: "ca_old" })), /^🚫/);
    for (const extra of [{ principalTrusted: false }, { unvouchedPrincipal: true }, { apiPrincipal: true }, { agentPrincipal: true }, { createdBy: "" }]) {
      const { handlers, asked } = toolFor(place, extra, ACCOUNTS);
      assert.match(said(await handlers.list()), /belong to the authenticated person chatting here/, JSON.stringify(extra));
      assert.match(said(await handlers.remove({ id: "ca_old" })), /belong to the authenticated person chatting here/);
      assert.deepEqual(asked, []);
    }
  }
  // No daemon service in this run, or one that throws: one sentence, nothing removed.
  const none = toolFor(PLACES[0], { daemon: { available: () => false, call: async () => ({}) } }, ACCOUNTS);
  assert.match(said(await none.handlers.remove({ id: "ca_old" })), /cannot be reached from this run right now\. Nothing was removed\./);
  const throwing = toolFor(PLACES[0], { daemon: { available: () => true, call: async () => { throw new Error("socket closed"); } } }, ACCOUNTS);
  assert.match(said(await throwing.handlers.list()), /cannot be reached from this run right now/);
});

test("app_connection is a type of list_credentials and remove_credential, never of add_credential", () => {
  assert.ok((CREDENTIAL_TYPES as readonly string[]).includes("app_connection"));
});
