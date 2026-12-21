// An agent cleaning up a person's application connections (0.7.3): `list_credentials` and
// `remove_credential` with type `app_connection`. The rule (which accounts are of no use), the
// two provider operations (activity-connections.js), the daemon handler
// (app-connection-tools.ts), the tool's wording and who may ask (mcp/tools/app-connections.ts),
// on Slack, Microsoft Teams and Google Chat conversations. No provider is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { isUnusable, cleanupRefusal, ABANDONED_AFTER_MS } = await import("../src/gateway/connection-reconnect.ts");
const { ownConnectionsForTool, removeUnusableConnection } = await import("../src/gateway/activity-connections.js");
const { APP_CONNECTIONS_IPC, handleAppConnections } = await import("../src/gateway/app-connection-tools.ts");
const { appConnectionHandlers } = await import("../src/mcp/tools/app-connections.ts");
const load = (name: string) => import(name);
const { DAEMON_IPC_KINDS, ctxFromClaims, createDirectDaemonIpc } = await load("../src/mcp/gateway-server.js");
const { CREDENTIAL_TYPES, register: registerCredentialTools } = await import("../src/mcp/tools/credentials.ts");
const store = await load("../src/config/store.js");
const { qualifyConversationId } = await import("../src/platforms/ids.js");

type Loose = Record<string, any>;
const IDENTITY = "slack:TTEAM:user:UOWNER";
const config = (mode = "sdk") => ({ mode, sdkApiKey: "ak_private_fixture", policy: { multiAccount: true, maxAccountsPerToolkit: 3, allowedApps: null } });
const NOW = Date.parse("2026-12-08T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
// Started a day ago unless a test says otherwise.
const raw = (id: string, status: string, alias = "", extra: Loose = {}) => ({ id, status, alias, user_id: IDENTITY, toolkit: { slug: "gmail" }, experimental: { account_type: "PRIVATE" }, created_at: ago(24 * 60), ...extra });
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
  const options: Loose = { getConfig: () => config(), getUser: async () => ({}), fetch, requireEntitlement: () => {}, now: () => NOW };
  return { options, calls, deleted: () => calls.filter((call) => call.method === "DELETE").map((call) => call.url.split("/").pop()) };
}

test("the rule: an expired, failed, revoked or never finished sign-in is of no use; a working or disabled account is not", () => {
  for (const status of ["EXPIRED", "FAILED", "INACTIVE", "REVOKED", "INITIATED", "INITIALIZING", "expired"]) assert.equal(isUnusable(status), true, status);
  for (const status of ["ACTIVE", "DISABLED", "UNKNOWN", "", null, undefined]) assert.equal(isUnusable(status), false, String(status));
});

test("the cleanup rule: a sign-in that may still be in progress and an account a Reconnect is replacing are left alone", () => {
  const account = (id: string, status: string, alias = "", startedAt: number | null = NOW - 24 * 3_600_000) => ({ id, app: "gmail", status, alias, startedAt });
  const why = (one: Loose, others: Loose[] = []) => cleanupRefusal(one as never, [one, ...others] as never, NOW);
  assert.equal(why(account("ca_ok", "ACTIVE")), "working");
  assert.equal(why(account("ca_off", "DISABLED")), "disabled");
  assert.equal(why(account("ca_odd", "SOMETHING_NEW")), "other");
  for (const status of ["EXPIRED", "FAILED", "INACTIVE", "REVOKED"]) assert.equal(why(account("ca_old", status, "old", null)), "", `${status} needs no age`);
  // A started sign-in counts as abandoned only after an hour, and never when its age is unknown.
  assert.equal(ABANDONED_AFTER_MS, 3_600_000);
  for (const status of ["INITIATED", "INITIALIZING"]) {
    assert.equal(why(account("ca_try", status, "", NOW - ABANDONED_AFTER_MS)), "");
    assert.equal(why(account("ca_try", status, "", NOW - ABANDONED_AFTER_MS + 1)), "recent");
    assert.equal(why(account("ca_try", status, "", NOW + 5_000)), "recent", "a clock ahead of ours");
    assert.equal(why(account("ca_try", status, "", null)), "recent");
  }
  // Reconnect on ca_old started ca_new under the marker: ca_old keeps its alias for the new sign-in.
  const fresh = account("ca_new", "INITIATED", "reconnect-ca_old", NOW - 60_000), stale = account("ca_new", "INITIATED", "reconnect-ca_old");
  assert.equal(why(account("ca_old", "EXPIRED", "work"), [fresh]), "reconnecting");
  assert.equal(why(account("ca_old", "EXPIRED", "work"), [stale]), "reconnecting", "until the unfinished sign-in is gone");
  assert.equal(why(fresh, [account("ca_old", "EXPIRED", "work")]), "recent", "the new sign-in itself is in progress");
  assert.equal(why(stale, [account("ca_old", "EXPIRED", "work")]), "", "an abandoned reconnect attempt can go, and then the old account");
  assert.equal(why(account("ca_old", "EXPIRED", "work"), [account("ca_other", "ACTIVE", "reconnect-ca_else")]), "");
});

test("the list is the person's own private accounts only, each with whether it may be removed", async () => {
  const p = provider([raw("ca_ok", "ACTIVE", "work"), raw("ca_old", "EXPIRED", "old"), raw("ca_try", "INITIATED"),
    raw("ca_off", "ACTIVE", "off", { is_disabled: true }), raw("ca_theirs", "EXPIRED", "theirs", { user_id: "slack:TTEAM:user:UOTHER" }),
    raw("ca_shared", "EXPIRED", "team", { experimental: { account_type: "SHARED" } }),
    raw("ca_now", "INITIATED", "", { created_at: ago(5) }), raw("ca_undated", "INITIATED", "", { created_at: undefined }),
    raw("ca_was", "EXPIRED", "mail"), raw("ca_next", "INITIATED", "reconnect-ca_was", { created_at: ago(2) })]);
  const list = await ownConnectionsForTool(who(), p.options);
  assert.deepEqual(list, [
    { id: "ca_ok", app: "gmail", status: "ACTIVE", alias: "work", removable: false, held: "" }, { id: "ca_old", app: "gmail", status: "EXPIRED", alias: "old", removable: true, held: "" },
    { id: "ca_try", app: "gmail", status: "INITIATED", alias: "", removable: true, held: "" }, { id: "ca_off", app: "gmail", status: "DISABLED", alias: "off", removable: false, held: "" },
    // A sign-in started minutes ago or of unknown age, and both halves of a Reconnect in progress:
    // each carries why it is not removable yet, so a listing can say so.
    { id: "ca_now", app: "gmail", status: "INITIATED", alias: "", removable: false, held: "recent" }, { id: "ca_undated", app: "gmail", status: "INITIATED", alias: "", removable: false, held: "recent" },
    { id: "ca_was", app: "gmail", status: "EXPIRED", alias: "mail", removable: false, held: "reconnecting" }, { id: "ca_next", app: "gmail", status: "INITIATED", alias: "reconnect-ca_was", removable: false, held: "recent" },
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
    const at = p.calls.findIndex((call) => call.method === "DELETE");
    assert.deepEqual([p.calls[at - 1].method, p.calls[at - 1].url.endsWith("/ca_dead")], ["GET", true], "the account is read by id right before it is removed");
  }
  // A working account and a disabled one are refused, whoever asks and however.
  const working = provider([raw("ca_ok", "ACTIVE", "work"), raw("ca_off", "EXPIRED", "off", { is_disabled: true }), raw("ca_odd", "SOMETHING_NEW")]);
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_ok" }), working.options), refused(409, /This connection works/));
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_off" }), working.options), refused(409, /An administrator disabled this connection/));
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_odd" }), working.options), refused(409, /neither expired/));
  // Another person's, a shared one and a missing one answer alike: nothing is said about them.
  const foreign = provider([raw("ca_theirs", "EXPIRED", "theirs", { user_id: "slack:TTEAM:user:UOTHER" }), raw("ca_shared", "EXPIRED", "team", { experimental: { account_type: "SHARED" } })]);
  for (const connectionId of ["ca_theirs", "ca_shared", "ca_missing"]) {
    await assert.rejects(removeUnusableConnection(who({ connectionId }), foreign.options), refused(404, /No private connection of yours has this id|is not your private account/), connectionId);
  }
  for (const connectionId of ["../ca_dead", "", 7, null]) await assert.rejects(removeUnusableConnection(who({ connectionId }), foreign.options), refused(400, /id as the list shows it/));
  // A sign-in that may still be in progress, and a Reconnect in progress: neither half is removed.
  const busy = provider([raw("ca_now", "INITIATED", "", { created_at: ago(5) }), raw("ca_undated", "INITIATED", "", { created_at: "soon" }),
    raw("ca_was", "EXPIRED", "mail"), raw("ca_next", "INITIATED", "reconnect-ca_was", { created_at: ago(2) })]);
  for (const connectionId of ["ca_now", "ca_undated", "ca_next"]) await assert.rejects(removeUnusableConnection(who({ connectionId }), busy.options), refused(409, /started less than an hour ago and may still be in progress/), connectionId);
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_was" }), busy.options), refused(409, /A new sign-in for this connection was started with Reconnect/));
  // An abandoned reconnect attempt can go, and after it the account it was to replace.
  const stale = provider([raw("ca_was", "EXPIRED", "mail"), raw("ca_next", "INITIATED", "reconnect-ca_was")]);
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_was" }), stale.options), refused(409, /Reconnect/));
  assert.equal((await removeUnusableConnection(who({ connectionId: "ca_next" }), stale.options) as Loose).id, "ca_next");
  assert.equal((await removeUnusableConnection(who({ connectionId: "ca_was" }), stale.options) as Loose).alias, "mail");
  assert.deepEqual([...working.deleted(), ...foreign.deleted(), ...busy.deleted()], []);
  // A removal the provider does not confirm, and a provider error, are said in words.
  const unsure = provider([raw("ca_dead", "EXPIRED", "old")]);
  const read = unsure.options.fetch;
  unsure.options.fetch = async (input: URL | string, init: Loose = {}) => (init.method === "DELETE" ? api({ success: false }) : read(input, init));
  await assert.rejects(removeUnusableConnection(who({ connectionId: "ca_dead" }), unsure.options), refused(503, /could not be removed/));
});

// What the tool's transport stamps on a request from the signed capability, for a Slack conversation.
const TURN = { createdBy: "UOWNER", principalTrusted: true, channelId: "C_CONN", threadKey: "thread-1", origin: "slack_foreground", toolset: "full" };

test("the daemon handler: an approved person in SDK mode, their own accounts, and an audit event without the alias", async () => {
  const events: Loose[] = [];
  const deps = (extra: Loose = {}) => ({ loadUser: async () => ({ approved: true }), mode: () => "sdk", log: (name: string, data: Loose) => { events.push({ name, ...data }); },
    list: async (input: Loose) => { assert.deepEqual(input, { ownerId: "UOWNER" }); return [{ id: "ca_old", app: "gmail", alias: "old", status: "EXPIRED", removable: true, extra: "never leaves" }]; },
    remove: async (input: Loose) => { assert.deepEqual(input, { ownerId: "UOWNER", connectionId: "ca_old" }); return { deleted: true, id: "ca_old", app: "gmail", alias: "my private alias", status: "EXPIRED" }; }, ...extra }) as any;
  assert.ok(DAEMON_IPC_KINDS.includes(APP_CONNECTIONS_IPC));
  assert.deepEqual(await handleAppConnections({ ...TURN, action: "list" }, deps()),
    { ok: true, connections: [{ id: "ca_old", app: "gmail", alias: "old", status: "EXPIRED", removable: true, held: "" }] });
  assert.deepEqual(await handleAppConnections({ ...TURN, action: "remove", id: "ca_old" }, deps()),
    { ok: true, removed: { id: "ca_old", app: "gmail", alias: "my private alias", status: "EXPIRED" } });
  assert.deepEqual(events, [{ name: "app_connection_removed", author: "UOWNER", channel: "C_CONN", app: "gmail", status: "EXPIRED", via: "tool" }]);
  // Refusals: nobody, a run nobody vouched for, an unapproved or unknown person, personal-token mode, an unknown request.
  assert.deepEqual(await handleAppConnections({ ...TURN, action: "list", createdBy: "" }, deps()), { ok: false, error: "No user context." });
  for (const principalTrusted of [false, undefined, "true", 1]) assert.deepEqual(await handleAppConnections({ ...TURN, action: "list", principalTrusted }, deps()), { ok: false, error: "No user context." });
  for (const loadUser of [async () => null, async () => ({ approved: false, isAdmin: false }), async () => { throw new Error("db"); }]) {
    assert.match((await handleAppConnections({ ...TURN, action: "remove", id: "ca_old" }, deps({ loadUser })) as Loose).error, /Only an approved user/);
  }
  assert.deepEqual(await handleAppConnections({ ...TURN, action: "list" }, deps({ mode: () => "personal" })),
    { ok: false, error: "This gateway does not manage application connections itself (Composio SDK mode is off): they are managed in Composio.", unavailable: true });
  assert.deepEqual(await handleAppConnections({ ...TURN, action: "rename" }, deps()), { ok: false, error: "Unknown request." });
  // The daemon asks again whether the person started this turn by writing in the conversation,
  // from the signed facts on the request: listing still answers, a removal does not.
  const never = deps({ remove: async () => { throw new Error("must not be reached"); } });
  for (const turn of [{ origin: "schedule" }, { origin: "background_agent" }, { origin: "dm_request" }, { origin: "voice_call" }, { origin: "ssh_session" }, { origin: "" }, { origin: undefined },
    { origin: "msteams_foreground" }, { threadKey: "" }, { channelId: "" }, { toolset: "memory-review" }, { toolset: "ssh" }]) {
    assert.match((await handleAppConnections({ ...TURN, ...turn, action: "remove", id: "ca_old" }, never) as Loose).error, /removed only in a turn its owner started by writing in this conversation/, JSON.stringify(turn));
    assert.equal((await handleAppConnections({ ...TURN, ...turn, action: "list" }, deps()) as Loose).ok, true);
  }
  for (const [channelId, origin] of [[qualifyConversationId("msteams", "19:conn@thread.tacv2"), "msteams_foreground"], [qualifyConversationId("googlechat", "spaces/CONN"), "googlechat_foreground"]]) {
    assert.equal((await handleAppConnections({ ...TURN, channelId, origin, action: "remove", id: "ca_old" }, deps()) as Loose).ok, true, origin);
  }
  // A refusal in words passes through; anything else becomes one fixed sentence.
  const { ActivityConnectionsError } = await import("../src/gateway/activity-connections.js");
  const refusing = deps({ remove: async () => { throw new ActivityConnectionsError("This connection works, so it is not removed here.", 409); } });
  assert.match((await handleAppConnections({ ...TURN, action: "remove", id: "ca_ok" }, refusing) as Loose).error, /This connection works/);
  const broken = deps({ remove: async () => { throw new Error("stack with ak_private_fixture"); } });
  assert.deepEqual(await handleAppConnections({ ...TURN, action: "remove", id: "ca_old" }, broken), { ok: false, error: "The connection could not be removed. Try again in a moment." });
  assert.equal(events.length, 3, "a refused removal writes no event");
});

// The tool's own handlers, with a daemon that answers from a list: a conversation of each chat
// system, the person's own turn there.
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
  { id: "ca_try", app: "hubspot", alias: "", status: "INITIATED", removable: true }, { id: "ca_now", app: "notion", alias: "", status: "INITIATED", removable: false, held: "recent" },
  { id: "ca_was", app: "slack", alias: "team", status: "EXPIRED", removable: false, held: "reconnecting" },
];

test("the tool's wording: the person's own connections with a state in words, and a dead one removed, in a conversation of each chat system", async () => {
  for (const place of PLACES) {
    const { handlers, asked } = toolFor(place, {}, ACCOUNTS);
    const listed = said(await handlers.list());
    assert.match(listed, /• gmail “work” — works — id `ca_ok`\n/, place[0]);
    assert.match(listed, /• gmail “old U1” — expired, needs a new sign-in — id `ca_old` — can be removed here/, "an alias is plain text, never markup or a mention");
    assert.match(listed, /• hubspot \(no alias\) — sign-in not finished — id `ca_try` — can be removed here/);
    // A sign-in that may still be in progress is not offered, and the listing says why: an agent
    // that answers from the listing alone (it need not call the removal) can then tell the person.
    assert.match(listed, /• notion \(no alias\) — sign-in not finished — id `ca_now` — not removed yet: it was started less than an hour ago and may still be in progress\n/);
    assert.match(listed, /• slack “team” — expired, needs a new sign-in — id `ca_was` — not removed: a new sign-in started with Reconnect is taking its place\n/);
    assert.match(listed, /When you answer about a sign-in marked as not removed, say why, in those words, and that its owner can finish it or ask again later\.$/);
    assert.match(listed, /2 of these are of no use as they are: remove_credential \(type app_connection, `id`\) removes one/);
    const removed = said(await handlers.remove({ id: "ca_old" }));
    assert.match(removed, /^✅ Removed your gmail “old U1” connection \(it was: expired, needs a new sign-in\)\. Nothing was revoked at the application itself/);
    // A harness that summarizes hard drops what a result only states, so both results ask for the facts a person needs.
    assert.match(listed, /say for each of them that it can be removed here as well as signed in again/);
    assert.match(removed, /Say both in your answer: that the connection was removed here, and that nothing was revoked at the application\.$/);
    assert.match(said(await handlers.remove({ id: "ca_ok" })), /^❌ This connection works, so it is not removed here\. Nothing was removed\./);
    assert.match(said(await handlers.remove({ id: "ca_nobody" })), /^❌ No private connection of yours has this id\. Nothing was removed\./);
    // The author and the conversation are the run's own, whatever the model sends.
    for (const call of asked) assert.deepEqual([call.kind, call.createdBy, call.channelId], [APP_CONNECTIONS_IPC, "UOWNER", place[1]]);
  }
  const empty = toolFor(PLACES[0], {}, []);
  assert.match(said(await empty.handlers.list()), /You have no application connections of your own/);
  const clean = toolFor(PLACES[0], {}, ACCOUNTS.slice(0, 1));
  const cleanList = said(await clean.handlers.list());
  assert.match(cleanList, /None of these can be cleaned up here\.$/, "nothing held, nothing more to say");
  // Only a sign-in that is held: nothing can be cleaned up, and the reason is still passed on.
  const onlyHeld = said(await toolFor(PLACES[0], {}, [ACCOUNTS[0], ACCOUNTS[3]]).handlers.list());
  assert.match(onlyHeld, /None of these can be cleaned up here\. When you answer about a sign-in marked as not removed, say why/);
  // A held reason this build does not know is never printed.
  const odd = said(await toolFor(PLACES[0], {}, [{ ...ACCOUNTS[3], held: "<@U1> something" }]).handlers.list());
  assert.match(odd, /• notion \(no alias\) — sign-in not finished — id `ca_now`\n\nNone of these can be cleaned up here\.$/);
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
      assert.equal(said(await handlers.overview()), "", "and nothing at all in a list of every type");
      assert.deepEqual(asked, []);
    }
  }
  // No daemon service in this run, or one that throws: one sentence, nothing removed.
  const none = toolFor(PLACES[0], { daemon: { available: () => false, call: async () => ({}) } }, ACCOUNTS);
  assert.match(said(await none.handlers.remove({ id: "ca_old" })), /cannot be reached from this run right now\. Nothing was removed\./);
  const throwing = toolFor(PLACES[0], { daemon: { available: () => true, call: async () => { throw new Error("socket closed"); } } }, ACCOUNTS);
  assert.match(said(await throwing.handlers.list()), /cannot be reached from this run right now/);
});

// The registered tools, from a signed capability to the daemon handler: the context a real run
// gets (ctxFromClaims), the strict per-type argument check, and the daemon's own decision.
const CHANNEL = "C_CONN_TOOLS", MEMBER = "UCONNOWNER";
const channel = await store.upsertChannelEntry(CHANNEL, { name: "conn-tools", type: "channel", isDM: false });
await store.saveChannelMeta(channel.slug, { ...store.defaultChannelMeta({ channelId: CHANNEL, name: "conn-tools", type: "channel", isDM: false }), access: "approved", platform: "slack" });
await store.setUser(MEMBER, { name: "Owner", approved: true, isAdmin: false });

function registered(claims: Loose = {}, mode = "sdk") {
  const p = provider([raw("ca_ok", "ACTIVE", "work", { user_id: `slack:TTEAM:user:${MEMBER}` }), raw("ca_dead", "EXPIRED", "old", { user_id: `slack:TTEAM:user:${MEMBER}` }),
    raw("ca_theirs", "EXPIRED", "theirs", { user_id: "slack:TTEAM:user:UOTHER" })]);
  const seen: Loose[] = [], events: Loose[] = [];
  const deps = { mode: () => mode, log: (name: string, data: Loose) => { events.push({ name, ...data }); },
    list: (input: Loose) => ownConnectionsForTool({ ...input, teamId: "TTEAM" } as never, p.options),
    remove: (input: Loose) => removeUnusableConnection({ ...input, teamId: "TTEAM" } as never, p.options) };
  const daemon = createDirectDaemonIpc({ [APP_CONNECTIONS_IPC]: (body: Loose) => { seen.push(body); return handleAppConnections(body, deps as never); } });
  const ctx = ctxFromClaims({ channelId: CHANNEL, slug: channel.slug, authorId: MEMBER, threadKey: "1700000000.000100", engine: "claude", principalTrusted: true, origin: "slack_foreground", toolset: "full", ...claims }, { daemon });
  const tools = new Map<string, (...args: any[]) => Promise<Loose>>();
  registerCredentialTools({ registerTool: (name: string, _definition: unknown, handler: (...args: any[]) => Promise<Loose>) => { tools.set(name, handler); } }, ctx);
  const call = async (tool: string, args: Loose) => said(await tools.get(tool)!(args));
  return { call, seen, events, deleted: p.deleted };
}

test("through the registered tools: the signed author and turn reach the daemon, whatever the arguments say", async () => {
  const own = registered();
  assert.match(await own.call("list_credentials", { type: "app_connection" }), /• gmail “old” — expired, needs a new sign-in — id `ca_dead` — can be removed here/);
  assert.match(await own.call("remove_credential", { type: "app_connection", id: "ca_ok" }), /^❌ This connection works/);
  assert.match(await own.call("remove_credential", { type: "app_connection", id: "ca_theirs" }), /^❌ No private connection of yours has this id/);
  assert.match(await own.call("remove_credential", { type: "app_connection", id: "ca_dead" }), /^✅ Removed your gmail “old” connection/);
  assert.deepEqual(own.deleted(), ["ca_dead"]);
  assert.deepEqual(own.events, [{ name: "app_connection_removed", author: MEMBER, channel: CHANNEL, app: "gmail", status: "EXPIRED", via: "tool" }]);
  for (const body of own.seen) {
    assert.deepEqual([body.createdBy, body.channelId, body.threadKey, body.origin, body.toolset, body.principalTrusted], [MEMBER, CHANNEL, "1700000000.000100", "slack_foreground", "full", true]);
  }
  // The strict argument check: a number for the id, a field of another type, a name instead of an id.
  assert.match(await own.call("remove_credential", { type: "app_connection", id: 7 }), /`remove_credential` with type `app_connection`: `id`[\s\S]*Nothing was changed\./);
  assert.match(await own.call("remove_credential", { type: "app_connection", id: "ca_dead", scope: "personal" }), /`scope` is not an argument of this type\. It takes `id`\. Nothing was changed\./);
  assert.match(await own.call("list_credentials", { type: "app_connection", scope: "all" }), /`scope` is not an argument of this type/);
  // add_credential has no such type: refused by name, and its own types do not list it.
  const add = await own.call("add_credential", { type: "app_connection", name: "gmail" });
  assert.match(add, /`add_credential` has no type `app_connection`\. Its types: `api_token`, `skill_token`, `ssh_key`, `public_link`, `secret`\. Nothing was changed\./);
  assert.ok((CREDENTIAL_TYPES as readonly string[]).includes("app_connection"));
  assert.equal(own.seen.length, 4, "a refused call never reaches the daemon");
});

test("through the registered tools: a run nobody is watching removes nothing, and a list of every type leaves the type out where it does not apply", async () => {
  for (const claims of [{ origin: "schedule" }, { origin: "background_agent" }, { origin: "dm_request" }, { toolset: "ssh", origin: "ssh_session" }]) {
    const run = registered(claims);
    assert.match(await run.call("remove_credential", { type: "app_connection", id: "ca_dead" }), /^🚫 A connection is removed only in a turn its owner started/, JSON.stringify(claims));
    assert.deepEqual([run.seen.length, run.deleted().length], [0, 0]);
  }
  // A forged body cannot stand in for the signed turn: the transport overwrites what the tool sends.
  const scheduled = registered({ origin: "schedule" });
  const direct = createDirectDaemonIpc({ [APP_CONNECTIONS_IPC]: (body: Loose) => { scheduled.seen.push(body); return { ok: false, error: "x" }; } });
  const ctx = ctxFromClaims({ channelId: CHANNEL, slug: channel.slug, authorId: MEMBER, threadKey: "t", principalTrusted: true, origin: "schedule", toolset: "full" }, { daemon: direct });
  await ctx.daemon.call(APP_CONNECTIONS_IPC, { action: "remove", id: "ca_dead", createdBy: "UOTHER", channelId: "C_ELSE", origin: "slack_foreground", toolset: "full", principalTrusted: true, threadKey: "forged" });
  assert.deepEqual([scheduled.seen[0].createdBy, scheduled.seen[0].channelId, scheduled.seen[0].origin, scheduled.seen[0].threadKey], [MEMBER, CHANNEL, "schedule", "t"]);
  // The run API principal and an unvouched run have no such person.
  const unvouched = registered({ principalTrusted: false, origin: "api_foreground" });
  assert.match(await unvouched.call("list_credentials", { type: "app_connection" }), /belong to the authenticated person chatting here/);
  assert.match(await unvouched.call("remove_credential", { type: "app_connection", id: "ca_dead" }), /belong to the authenticated person chatting here/);
  // Every type at once: listed in SDK mode, left out in personal-token mode and for a run without a person.
  assert.match(await registered().call("list_credentials", {}), /\*\*Your application connections\*\* \(`app_connection`\):\n• gmail/);
  for (const all of [await registered({}, "personal").call("list_credentials", {}), await unvouched.call("list_credentials", {})]) {
    assert.match(all, /\(`ssh_key`\)/);
    assert.ok(!all.includes("app_connection"), "no section and no refusal for it");
  }
  assert.match(await registered({}, "personal").call("list_credentials", { type: "app_connection" }), /managed in Composio/, "asked for by name, it says why");
});
