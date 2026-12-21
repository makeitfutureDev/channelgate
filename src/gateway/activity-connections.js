// Activity self-service connections. A browser supplies an app/alias, never a Composio
// owner, project key, session URL, auth-config ID, callback, or shared-account ACL.
import { Composio } from "@composio/core";
import { getComposioMode, getComposioSdkApiKey, getComposioSdkPolicy } from "../config/settings.js";
import { getUser } from "../config/store.js";
import { requireComposioSdkEntitlement } from "../ee/composio-entitlement.js";
import { composioIdentity } from "../ee/composio-sessions.js";
import { composioSubject } from "./composio-workspace.js";
import { resolveSdkSession } from "../ee/composio-sdk.js";
import { loadComposioInventory } from "./composio-inventory.js";
import { connectRemoteClient } from "../mcp/remote-relay.js";
import { publicPinnedFetch } from "../mcp/public-fetch.js";
import { composioUrl } from "./mcp-catalog.js";
import { cleanupRefusal, isReconnectable, offersReconnect, planReconnects, reconnectAlias, replacedAccountId, unfinishedAttempts } from "./connection-reconnect.ts";

const API = "https://backend.composio.dev/api/v3.1/toolkits";
const ACCOUNTS_API = "https://backend.composio.dev/api/v3.1/connected_accounts";
const SLUG = /^[a-z0-9_][a-z0-9_-]{0,127}$/;
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,160}$/;
const CATALOG_PAGE_SIZE = 24;
const creating = new Set();
const deleting = new Set();
const settling = new Set();
// Control characters, zero-width characters and the marks that reorder text.
const UNSEEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
// People (by id alone) an agent's tool is removing a dead account for: Activity knows a person by
// its session's workspace and the tool by none, so this lock goes by the person.
const cleaning = new Set();
// A person's create, reconnect or settle in progress, whichever workspace id the caller knew them by.
const changing = (ownerId) => [...creating, ...settling].some((key) => key.endsWith(`:${ownerId}`));
const clean = (v, max = 256) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";
export class ActivityConnectionsError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new ActivityConnectionsError(message, status); };
const currentConfig = () => ({ mode: getComposioMode(), sdkApiKey: getComposioSdkApiKey(), policy: getComposioSdkPolicy() });
const fingerprint = (config) => JSON.stringify([config.mode, config.sdkApiKey, config.policy]);
function sdkConfig(options) {
  const config = (options.getConfig || currentConfig)();
  if (config.mode !== "sdk") fail("Adding connections here requires Composio SDK mode. Manage personal-token apps in Composio.", 409);
  try { (options.requireEntitlement || requireComposioSdkEntitlement)(); }
  catch { fail("Composio SDK connections require an active Enterprise license.", 409); }
  if (!config.sdkApiKey) fail("The organization Composio SDK key is not configured.", 409);
  return config;
}
function checkCurrent(config, options) {
  if (fingerprint(config) !== fingerprint(sdkConfig(options))) fail("Connection settings changed. Refresh and try again.", 409);
}
// The signed-in person's Composio user identity: the Activity session's Slack team for a Slack
// owner, and the surface's own workspace and subject for a Teams or Google Chat owner (a Google
// Chat owner's recorded `users/<id>`, never their e-mail). Unknown → a named refusal, no guess.
async function ownerIdentity({ ownerId, teamId }, options) {
  const subject = await composioSubject({ kind: "user", id: ownerId, slackTeamId: teamId }, { loadUser: options.getUser || getUser });
  if (subject.missing) fail(subject.missing, 409);
  return subject;
}

export async function activityConnectionInventory({ ownerId, teamId }, options = {}) {
  const selected = (options.getConfig || currentConfig)();
  const record = await (options.getUser || getUser)(ownerId);
  const inventory = await (options.inventory || loadComposioInventory)({ kind: "user", id: ownerId, record }, {
    ...(options.inventoryOptions || {}),
    // The authenticated Activity session supplies the workspace, exactly as SDK runs do.
    ...(selected.mode === "sdk" ? { config: { mode: "sdk", sdkApiKey: selected.sdkApiKey, workspaceId: teamId } } : {}),
  });
  let config;
  try { config = sdkConfig(options); } catch { /* A read remains useful without SDK creation. */ }
  // Visibility is not ownership: SDK list() drops user_id in some versions, and shared
  // accounts may be visible. Join a bounded raw PRIVATE-owner inventory before offering Delete.
  let owned = new Map();
  // The same verified list says which of them a new sign-in can replace, and whether one is waiting
  // to take a lapsed account's place (connection-reconnect.ts).
  let details = new Map();
  if (config && inventory.mode === "sdk" && inventory.accounts?.length) {
    try {
      details = await ownedSdkAccountDetails(config, { ownerId, teamId }, options); checkCurrent(config, options);
      owned = new Map([...details].map(([id, account]) => [id, account.app]));
    } catch { owned = new Map(); details = new Map(); /* The read still works; an unverified account must never offer deletion. */ }
  } else if (inventory.mode === "personal" && record?.composioToken && inventory.accounts?.length) {
    try {
      await personalClient(record.composioToken, options, async () => {});
      const current = await (options.getUser || getUser)(ownerId);
      if ((options.getConfig || currentConfig)().mode === "personal" && current?.composioToken === record.composioToken) {
        for (const account of inventory.accounts) if (account.accountType === "PRIVATE") owned.set(account.id, account.app);
      }
    } catch { /* Consumer endpoints without exact-ID removal remain read-only. */ }
  }
  const policyAllows = app => !config || config.policy.allowedApps === null || config.policy.allowedApps.includes(app);
  return { ...inventory, accounts: (inventory.accounts || []).map(account => ({ ...account,
    canDelete: owned.get(account.id) === account.app,
    canReconnect: owned.get(account.id) === account.app && Boolean(details.get(account.id)) && offersReconnect(details.get(account.id))
      && policyAllows(account.app),
    // The alias can be changed: the person's own verified private account (SDK mode), and not a
    // new sign-in that still carries the marker of the account it replaces.
    canRename: owned.get(account.id) === account.app && details.has(account.id) && !replacedAccountId(details.get(account.id).alias),
    ...(replacedAccountId(account.alias) && owned.get(account.id) === account.app ? { replaces: replacedAccountId(account.alias) } : {}) })),
    reconnectPending: planReconnects([...details.values()]).length > 0,
    deleteMessage: inventory.mode === "personal"
      ? "Only your verified private accounts can be deleted. Other accounts can be managed in Composio."
      : "Only your verified private accounts can be deleted.",
    canAdd: Boolean(config) && inventory.mode === "sdk" && inventory.state === "ready",
    ...(config ? { policy: { multiAccount: config.policy.multiAccount, maxAccountsPerToolkit: config.policy.maxAccountsPerToolkit } } : {}) };
}

// A consumer credential selects its owner in the provider; never use the organization token.
// A PRIVATE account from that token-scoped API is owned by that consumer. The linked mailbox
// email is not the consumer identity and must not be used as an ownership check.
async function personalClient(token, options, work) {
  const controller = new AbortController();
  const timeout = Math.max(10, Math.min(20_000, options.timeoutMs || 20_000));
  let client, timer, expired = false;
  const pending = Promise.resolve().then(async () => {
    client = await (options.connect || connectRemoteClient)({ url: composioUrl(), headers: { "x-consumer-api-key": token }, publicOnly: true, retryDelaysMs: [],
      fetch: (input, init = {}) => publicPinnedFetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal }),
    });
    if (expired) { await client.close().catch(() => {}); throw new Error("consumer timeout"); }
    let cursor; const seen = new Set(); let manage, search;
    for (let page = 0; page < 50; page++) {
      const result = await client.listTools(cursor ? { cursor } : {}, { signal: controller.signal, timeout });
      controller.signal.throwIfAborted();
      if (!Array.isArray(result?.tools)) throw new Error("invalid consumer tools");
      manage ||= result.tools.find(tool => tool.name === "COMPOSIO_MANAGE_CONNECTIONS");
      search ||= result.tools.find(tool => tool.name === "COMPOSIO_SEARCH_TOOLS");
      cursor = result.nextCursor;
      if (!cursor) break;
      if (typeof cursor !== "string" || seen.has(cursor) || page === 49) throw new Error("invalid tools cursor"); seen.add(cursor);
    }
    const fields = manage?.inputSchema?.properties?.toolkits?.items?.properties;
    if (!search || !fields?.action?.enum?.includes("remove") || !fields.action.enum.includes("list") || fields.account_id?.type !== "string") {
      fail("This Composio connection does not support account deletion here. Manage it in Composio.", 409);
    }
    controller.signal.throwIfAborted();
    return work((name, args) => { controller.signal.throwIfAborted(); return client.callTool({ name, arguments: args }, undefined, { signal: controller.signal, timeout }); });
  });
  try {
    return await Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => { expired = true; controller.abort(); reject(new Error("consumer timeout")); }, timeout); })]);
  } finally { clearTimeout(timer); controller.abort(); if (client) await Promise.race([Promise.resolve(client.close()).catch(() => {}), new Promise(resolve => setTimeout(resolve, 100))]); }
}
function consumerPayload(response, accepts = value => value.results && typeof value.results === "object") {
  const queue = [response];
  for (let i = 0; i < queue.length && i < 30; i++) {
    const value = queue[i]; if (!value || typeof value !== "object") continue;
    if (value.isError === true || value.successful === false || value.success === false) throw new Error("consumer request failed");
    if (accepts(value)) return value;
    for (const key of ["structuredContent", "data", "result", "response"]) if (value[key]) queue.push(value[key]);
    for (const block of value.content || []) if (block.type === "text" && typeof block.text === "string" && block.text.length <= 2_000_000) {
      try { queue.push(JSON.parse(block.text)); } catch { /* Non-JSON tool text is not proof. */ }
    }
  }
  throw new Error("missing consumer result");
}
async function deletePersonalConnection({ ownerId, connectionId, authorize }, options) {
  const deadline = Date.now() + Math.max(10, Math.min(20_000, options.timeoutMs || 20_000));
  const record = await (options.getUser || getUser)(ownerId), token = record?.composioToken;
  if (!token) fail("No personal Composio connection is configured.", 409);
  const check = async () => {
    await authorize();
    const current = await (options.getUser || getUser)(ownerId);
    if ((options.getConfig || currentConfig)().mode !== "personal" || current?.composioToken !== token) fail("Connection settings changed. Refresh and try again.", 409);
  };
  await check();
  const inventory = await (options.inventory || loadComposioInventory)({ kind: "user", id: ownerId, record }, {
    ...options.inventoryOptions, timeoutMs: Math.max(10, deadline - Date.now()), totalTimeoutMs: Math.max(10, deadline - Date.now()),
  });
  if (Date.now() >= deadline) throw new Error("consumer timeout");
  const matches = (inventory.accounts || []).filter(account => account.id === connectionId && account.accountType === "PRIVATE" && SLUG.test(account.app));
  if (inventory.mode !== "personal" || !["ready", "partial"].includes(inventory.state) || matches.length !== 1) fail("This connection is unavailable or is not your private account.", 404);
  const app = matches[0].app;
  return personalClient(token, { ...options, timeoutMs: deadline - Date.now() }, async call => {
    await check();
    const search = consumerPayload(await call("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: `Inspect ${app} connected account status and aliases` }], search_strategy: "tool_search", session: { generate_id: true } }), value => typeof value.session?.id === "string");
    const sessionId = search.session.id;
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) throw new Error("invalid consumer session");
    const listed = consumerPayload(await call("COMPOSIO_MANAGE_CONNECTIONS", { session_id: sessionId, toolkits: [{ name: app, action: "list" }] }));
    const result = listed.results[app];
    const own = result?.accounts?.filter(account => account.id === connectionId && account.account_type === "PRIVATE");
    if (result?.toolkit !== app || !Array.isArray(own) || own.length !== 1) fail("This connection is unavailable or is not your private account.", 404);
    await check();
    const removed = consumerPayload(await call("COMPOSIO_MANAGE_CONNECTIONS", { session_id: sessionId, toolkits: [{ name: app, action: "remove", account_id: connectionId }] }));
    const outcome = removed.results[app];
    if (outcome?.toolkit !== app || outcome.error || ["failed", "error"].includes(outcome.status)) throw new Error("consumer deletion failed");
    await check();
    // Provider remove statuses vary. Confirm the exact ID disappeared from the same token's
    // fresh account list instead of inferring success from a message or alias.
    const confirmed = consumerPayload(await call("COMPOSIO_MANAGE_CONNECTIONS", { session_id: sessionId, toolkits: [{ name: app, action: "list" }] })).results[app];
    if (confirmed?.toolkit !== app || !Array.isArray(confirmed.accounts) || confirmed.accounts.some(account => account.id === connectionId)) throw new Error("consumer deletion not confirmed");
    await check();
    return { deleted: true };
  });
}

async function accountRequest(config, path, init, options, signal) {
  const response = await (options.fetch || globalThis.fetch)(path, {
    ...init, redirect: "error", signal, headers: { "x-api-key": config.sdkApiKey },
  });
  if (response.status === 404) fail("This connection is unavailable or is not your private account.", 404);
  if (!response.ok) throw new Error("account request failed");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("missing account response");
  const chunks = []; let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      total += value.byteLength; if (total > 2_000_000) throw new Error("account response too large"); chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
const privateOwner = (account, identity) => account?.user_id === identity
  && account?.experimental?.account_type === "PRIVATE";
const statusOf = (item) => item?.is_disabled === true ? "DISABLED" : clean(item?.status, 40).toUpperCase() || "UNKNOWN";
const accountFacts = (item) => ({ id: item.id, app: item.toolkit.slug, status: statusOf(item), alias: clean(item.alias, 512) });
// The same, with when the sign-in was started (the provider's `created_at`; null when it gives none).
const startedAt = (item) => { const at = typeof item.created_at === "string" ? Date.parse(item.created_at) : NaN; return Number.isFinite(at) ? at : null; };
const cleanupFacts = (item) => ({ ...accountFacts(item), startedAt: startedAt(item) });
async function ownedSdkAccounts(config, who, options) {
  return new Map([...await ownedSdkAccountDetails(config, who, options)].map(([id, account]) => [id, account.app]));
}
// id → { id, app, status, alias } of the person's verified PRIVATE accounts.
async function ownedSdkAccountDetails(config, { ownerId, teamId }, options, facts = accountFacts) {
  const owner = await ownerIdentity({ ownerId, teamId }, options);
  const identity = composioIdentity({ workspaceId: owner.workspaceId, kind: "user", id: owner.id });
  const signal = AbortSignal.timeout(Math.max(10, Math.min(20_000, options.timeoutMs || 20_000)));
  const owned = new Map(), seen = new Set(); let cursor = "";
  for (let page = 0; page < 50; page++) {
    const url = new URL(ACCOUNTS_API);
    url.searchParams.set("user_ids", identity); url.searchParams.set("account_type", "PRIVATE"); url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const result = await accountRequest(config, url, {}, options, signal);
    if (!Array.isArray(result?.items) || result.items.length > 200) throw new Error("invalid account page");
    for (const item of result.items) {
      if (privateOwner(item, identity) && typeof item.id === "string" && ACCOUNT_ID.test(item.id)
        && typeof item.toolkit?.slug === "string" && SLUG.test(item.toolkit.slug)) owned.set(item.id, facts(item));
      if (owned.size > 10_000) throw new Error("account limit");
    }
    cursor = result.next_cursor;
    if (!cursor) return owned;
    if (typeof cursor !== "string" || cursor.length > 2048 || seen.has(cursor)) throw new Error("invalid account cursor");
    seen.add(cursor);
  }
  throw new Error("account page limit");
}

/** Deletes only a current user's verified PRIVATE account; never a visible shared account. */
export async function deleteActivityConnection({ ownerId, teamId, connectionId, authorize }, options = {}) {
  if (typeof connectionId !== "string" || !ACCOUNT_ID.test(connectionId)) fail("Choose a valid connection.");
  const mode = (options.getConfig || currentConfig)().mode;
  const config = mode === "sdk" ? sdkConfig(options) : null;
  const key = `${teamId}:${ownerId}:${connectionId}`;
  if (deleting.has(key)) fail("This connection is already being deleted. Refresh when it finishes.", 409);
  deleting.add(key);
  const checkAccess = async () => {
    try { await authorize(); }
    catch (error) { fail("Your Activity session has ended.", error.status === 401 ? 401 : 403); }
  };
  try {
    await checkAccess();
    if (!config) return await deletePersonalConnection({ ownerId, connectionId, authorize: checkAccess }, options);
    const owner = await ownerIdentity({ ownerId, teamId }, options);
    const identity = composioIdentity({ workspaceId: owner.workspaceId, kind: "user", id: owner.id });
    const signal = AbortSignal.timeout(Math.max(10, Math.min(20_000, options.timeoutMs || 20_000)));
    const url = `${ACCOUNTS_API}/${encodeURIComponent(connectionId)}`;
    const account = await accountRequest(config, url, {}, options, signal);
    if (account?.id !== connectionId || !privateOwner(account, identity)) fail("This connection is unavailable or is not your private account.", 404);
    await checkAccess(); checkCurrent(config, options);
    // The connection alone is removed. Do not request upstream credential revocation, which
    // can affect other connections sharing the provider's grant.
    const result = await accountRequest(config, url, { method: "DELETE" }, options, signal);
    if (result?.success !== true) throw new Error("delete not confirmed");
    await checkAccess(); checkCurrent(config, options);
    return { deleted: true };
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("The connection could not be deleted. Refresh your connections and try again.", 503);
  } finally { deleting.delete(key); }
}

/**
 * The person's own private accounts for an agent's cleanup tool: id, application, status, alias
 * and whether the tool may remove each (connection-reconnect.ts `cleanupRefusal`). For an agent's
 * tool: there is no Activity session here, the caller is the daemon acting for a verified author.
 */
export async function ownConnectionsForTool({ ownerId, teamId = "" }, options = {}) {
  const config = sdkConfig(options);
  try {
    const accounts = [...(await ownedSdkAccountDetails(config, { ownerId, teamId }, options, cleanupFacts)).values()];
    checkCurrent(config, options);
    const now = (options.now || Date.now)();
    // `held` says why a sign-in of no use is not removable yet, so a listing can tell the person
    // (a working, disabled or unknown account carries no reason: nothing about it is pending).
    return accounts.map(({ startedAt: _started, ...account }) => {
      const refusal = cleanupRefusal({ ...account, startedAt: _started }, accounts, now);
      return { ...account, removable: refusal === "", held: refusal === "recent" || refusal === "reconnecting" ? refusal : "" };
    });
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("The connections could not be read. Try again in a moment.", 503);
  }
}

const MANAGED_ON = "Its owner manages it on their Activity page: Settings, Connections.";
const CLEANUP_REFUSALS = Object.freeze({
  working: "This connection works, so it is not removed here. Its owner deletes a working connection on their Activity page: Settings, Connections.",
  disabled: `An administrator disabled this connection, so it is not removed here. ${MANAGED_ON}`,
  other: `This connection is neither expired nor an unfinished sign-in, so it is not removed here. ${MANAGED_ON}`,
  reconnecting: "A new sign-in for this connection was started with Reconnect and is taking its place. Finish that sign-in, or remove the unfinished one first.",
  recent: "This sign-in was started less than an hour ago and may still be in progress, so it is not removed yet. Finish it, or ask again later.",
});

/**
 * Removes one of the person's own private accounts that is of no use as it is: its sign-in
 * lapsed, or was started long ago and never finished (connection-reconnect.ts `cleanupRefusal`).
 * The account is read by id right before the removal and must then still be the person's own
 * private account and still removable; a working account, a disabled one, anyone else's, a
 * sign-in that may still be in progress and the account a Reconnect is replacing are refused,
 * and so is everything while the person's own create, reconnect or settle is running. The
 * connection alone is removed, never an upstream revocation. For an agent's tool: there is no
 * Activity session here, the caller is the daemon acting for a verified author.
 */
export async function removeUnusableConnection({ ownerId, teamId = "", connectionId }, options = {}) {
  if (typeof connectionId !== "string" || !ACCOUNT_ID.test(connectionId)) fail("Give the connection's id as the list shows it.");
  const config = sdkConfig(options);
  const person = String(ownerId);
  if (changing(person)) fail("A sign-in for one of your connections is being set up right now. Ask again in a moment.", 409);
  if (cleaning.has(person) || [...deleting].some((key) => key.endsWith(`:${person}:${connectionId}`))) fail("A connection of yours is already being removed. Ask again in a moment.", 409);
  cleaning.add(person);
  try {
    const owner = await ownerIdentity({ ownerId, teamId }, options);
    const identity = composioIdentity({ workspaceId: owner.workspaceId, kind: "user", id: owner.id });
    const signal = AbortSignal.timeout(Math.max(10, Math.min(20_000, options.timeoutMs || 20_000)));
    // The person's other accounts say whether a Reconnect is replacing this one.
    const accounts = [...(await ownedSdkAccountDetails(config, { ownerId, teamId }, options)).values()];
    const url = `${ACCOUNTS_API}/${encodeURIComponent(connectionId)}`;
    const account = await accountRequest(config, url, {}, options, signal);
    if (account?.id !== connectionId || !privateOwner(account, identity) || typeof account.toolkit?.slug !== "string" || !SLUG.test(account.toolkit.slug)) fail("No private connection of yours has this id.", 404);
    const facts = accountFacts(account);
    const refusal = cleanupRefusal({ ...facts, startedAt: startedAt(account) }, accounts, (options.now || Date.now)());
    if (refusal) fail(CLEANUP_REFUSALS[refusal], 409);
    checkCurrent(config, options);
    const result = await accountRequest(config, url, { method: "DELETE" }, options, signal);
    if (result?.success !== true) throw new Error("delete not confirmed");
    return { deleted: true, ...facts };
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("The connection could not be removed. Try again in a moment.", 503);
  } finally { cleaning.delete(person); }
}

function catalogLogo(value, credential) {
  // Logos are passive browser images from the provider's fixed asset hosts. Reject URL
  // normalization tricks, credentials, ports and parameters rather than broadening CSP.
  if (typeof value !== "string" || value.length > 1024 || value !== value.trim() || value.includes(credential)
    || !/^https:\/\/(?:logos|assets)\.composio\.dev\/[A-Za-z0-9_/-][A-Za-z0-9_./-]*$/.test(value)
    || value.split("/").some(segment => segment === "." || segment === "..")) return "";
  return value;
}

async function catalogRequest(config, { query = "", cursor = "", ownerId, teamId }, options) {
  if (typeof query !== "string" || query.length > 120 || typeof cursor !== "string" || cursor.length > 2048) fail("Invalid app search or page.");
  const owner = await ownerIdentity({ ownerId, teamId }, options);
  const identity = composioIdentity({ workspaceId: owner.workspaceId, kind: "user", id: owner.id });
  const allowed = config.policy.allowedApps;
  if (Array.isArray(allowed) && !allowed.length) return { apps: [], nextCursor: null };
  const selected = Array.isArray(allowed), signal = AbortSignal.timeout(20_000);
  const seen = new Set(), apps = new Map(); let next = cursor;
  // SDK 0.28's toolkits.get() drops next_cursor. The raw API retains pagination and its
  // user_id filter includes custom toolkits registered for this exact user, not other users.
  for (let page = 0; page < 50; page++) {
    const url = new URL(API);
    const search = query.trim() || (selected && allowed.length === 1 ? allowed[0] : "");
    for (const [key, value] of Object.entries({ limit: CATALOG_PAGE_SIZE, type: "all", sort_by: "alphabetically", include_deprecated: false, user_id: identity,
      ...(next ? { cursor: next } : {}), ...(search ? { search } : {}) })) url.searchParams.set(key, String(value));
    if (seen.has(next)) throw new Error("repeated page"); seen.add(next);
    const response = await (options.fetch || globalThis.fetch)(url, {
      redirect: "error", signal, headers: { "x-api-key": config.sdkApiKey },
    });
    if (!response.ok) throw new Error("catalog failed");
    const reader = response.body.getReader(); let total = 0; const chunks = [];
    try {
      while (true) { const { done, value } = await reader.read(); if (done) break; total += value.byteLength; if (total > 2_000_000) throw new Error("catalog too large"); chunks.push(value); }
    } finally { await reader.cancel().catch(() => {}); }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    // Do not truncate an oversized page: its cursor would skip undisplayed applications.
    if (!Array.isArray(result?.items) || result.items.length > CATALOG_PAGE_SIZE) throw new Error("invalid catalog");
    const previous = next; next = result.next_cursor;
    if (next != null && (typeof next !== "string" || next.length > 2048 || next === previous || next.includes(config.sdkApiKey))) throw new Error("invalid page");
    for (const item of result.items) {
      const slug = clean(item?.slug, 128).toLowerCase();
      if (!SLUG.test(slug) || slug.includes(config.sdkApiKey.toLowerCase())) throw new Error("invalid toolkit");
      if (selected && !allowed.includes(slug)) continue;
      const safe = value => clean(typeof value === "string" ? value.split(config.sdkApiKey).join("[redacted]") : "", 500);
      const name = safe(item.name).slice(0, 160) || slug, description = safe(item.meta?.description);
      const logo = catalogLogo(item.meta?.logo, config.sdkApiKey);
      // The API also calls its legacy metadata object `deprecated`; that object is not
      // evidence that an app is retired (ordinary Gmail has deprecated.toolkitId).
      const deprecated = item.deprecated === true;
      apps.set(slug, { slug, name, description, ...(logo ? { logo } : {}), canConnect: item.no_auth !== true && !deprecated,
        reason: item.no_auth === true ? "Available without a connection" : deprecated ? "No longer supported" : "" });
    }
    // Skip pages containing only apps excluded by the gateway policy. Keep the provider's
    // cursor so every allowed result can still be reached; never treat page one as all apps.
    if (apps.size || !next) return { apps: [...apps.values()], nextCursor: next || null };
  }
  throw new Error("catalog page limit");
}

export async function activityConnectionApps(input, options = {}) {
  const config = sdkConfig(options);
  try {
    const result = await catalogRequest(config, input, options);
    checkCurrent(config, options);
    return result;
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("Available apps could not be loaded. Try again.", 503);
  }
}

const sdkClientFor = (config, options) => options.sdkClient
  || new Composio({ apiKey: config.sdkApiKey, userApiKey: null, orgApiKey: null, allowTracking: false });
// The provider's hosted sign-in page for one new PRIVATE account of the signed-in person.
async function authorizationLink(config, { ownerId, teamId, sessionId, app, alias, callbackUrl, checkAccess }, options) {
  const client = sdkClientFor(config, options);
  const requestOptions = { signal: AbortSignal.timeout(Math.max(10, Math.min(30_000, options.timeoutMs || 30_000))), maxRetries: 0 };
  const boundedClient = { sessions: {
    create: (id, policy) => client.sessions.create(id, policy, requestOptions),
    use: async (id, opts) => {
      const remote = await client.sessions.use(id, opts, requestOptions);
      return { sessionId: remote.sessionId, mcp: remote.mcp, update: policy => remote.update(policy, requestOptions) };
    },
  } };
  const owner = await ownerIdentity({ ownerId, teamId }, options);
  const endpoint = await (options.resolveSession || resolveSdkSession)({ workspaceId: owner.workspaceId, kind: "user", id: owner.id,
    threadKey: `activity-connections:${sessionId}`, accessKind: "owner", manageConnections: true, client: boundedClient });
  const session = await client.sessions.use(endpoint.sessionId, undefined, requestOptions);
  await checkAccess(); checkCurrent(config, options);
  // The provider enforces the session's multi-account limits and alias uniqueness. Omit
  // experimental account/ACL options: self-service connections are PRIVATE by default.
  const request = await session.authorize(app, { ...(alias ? { alias } : {}), callbackUrl }, requestOptions);
  await checkAccess(); checkCurrent(config, options);
  const redirect = new URL(request.redirectUrl);
  if (redirect.protocol !== "https:" || redirect.hostname !== "connect.composio.dev" || redirect.port || redirect.username || redirect.password) throw new Error("invalid authorization link");
  return redirect.href;
}

export async function createActivityConnection({ ownerId, teamId, sessionId, callbackUrl, app, alias = "", authorize }, options = {}) {
  if (typeof app !== "string" || !SLUG.test(app) || typeof alias !== "string" || alias.length > 80 || /[\u0000-\u001f\u007f]/.test(alias)) fail("Choose an app and an alias of up to 80 characters.");
  // That name is how an account being reconnected is told from the one it replaces.
  if (replacedAccountId(alias.trim())) fail("Choose another alias: names that start with \"reconnect-\" are used while an account is being reconnected.");
  const config = sdkConfig(options);
  if (config.policy.allowedApps !== null && !config.policy.allowedApps.includes(app)) fail("This app is not available under the gateway's connection policy.", 409);
  const key = `${teamId}:${ownerId}`;
  if (creating.has(key) || cleaning.has(String(ownerId))) fail("A connection request is already in progress. Wait for it to finish.", 409);
  creating.add(key);
  try {
    const checkAccess = async () => {
      try { await authorize(); }
      catch (error) { fail("Your Activity session has ended.", error.status === 401 ? 401 : 403); }
    };
    await checkAccess();
    return { redirectUrl: await authorizationLink(config, { ownerId, teamId, sessionId, app, alias: alias.trim(), callbackUrl, checkAccess }, options) };
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("The connection link could not be created. Check the alias and account limit, refresh your connections, then try again.", 503);
  } finally { creating.delete(key); }
}

const RENAME_UNAVAILABLE = "This connection is unavailable or is not your private account.";
/**
 * Changes the alias of one of the person's own private accounts (Composio SDK mode). The account,
 * its sign-in and its id stay as they are; only the name an agent and the person choose it by
 * changes. Ownership is read again by id before the change, as for a deletion; an alias another
 * account of the same application already has is refused here, before the provider is asked.
 */
export async function renameActivityConnection({ ownerId, teamId, connectionId, alias, authorize }, options = {}) {
  if (typeof connectionId !== "string" || !ACCOUNT_ID.test(connectionId)) fail("Choose a valid connection.");
  if (typeof alias !== "string" || !alias.trim() || alias.trim().length > 80) fail("Enter an alias of 1 to 80 characters.");
  // An agent picks an account by this name: nothing in it may be invisible or change how it reads.
  if (UNSEEN.test(alias)) fail("Enter an alias of 1 to 80 characters, without control or invisible characters.");
  const next = alias.trim();
  if (replacedAccountId(next)) fail("Choose another alias: names that start with \"reconnect-\" are used while an account is being reconnected.");
  const config = sdkConfig(options);
  const key = `${teamId}:${ownerId}`;
  // One change to the person's accounts at a time (a new connection, a reconnect, a settle).
  if (creating.has(key) || settling.has(key) || cleaning.has(String(ownerId))) fail("A connection request is already in progress. Wait for it to finish.", 409);
  creating.add(key);
  try {
    const checkAccess = async () => {
      try { await authorize(); }
      catch (error) { fail("Your Activity session has ended.", error.status === 401 ? 401 : 403); }
    };
    await checkAccess();
    const accounts = await ownedSdkAccountDetails(config, { ownerId, teamId }, options);
    const account = accounts.get(connectionId);
    if (!account || replacedAccountId(account.alias)) fail(RENAME_UNAVAILABLE, 404);
    if (account.alias === next) return { alias: next };
    // Aliases are unique per person and application at the provider; say so in words first.
    const taken = [...accounts.values()].some((other) => other.id !== connectionId && other.app === account.app && other.alias.toLowerCase() === next.toLowerCase());
    if (taken) fail("Another of your accounts of this application already has this alias. Choose a different one.", 409);
    const owner = await ownerIdentity({ ownerId, teamId }, options);
    const identity = composioIdentity({ workspaceId: owner.workspaceId, kind: "user", id: owner.id });
    const signal = AbortSignal.timeout(Math.max(10, Math.min(20_000, options.timeoutMs || 20_000)));
    const current = await accountRequest(config, `${ACCOUNTS_API}/${encodeURIComponent(connectionId)}`, {}, options, signal);
    if (current?.id !== connectionId || !privateOwner(current, identity) || replacedAccountId(clean(current.alias, 512))) fail(RENAME_UNAVAILABLE, 404);
    await checkAccess(); checkCurrent(config, options);
    await sdkClientFor(config, options).connectedAccounts.update(connectionId, { alias: next }, { signal, maxRetries: 0 });
    await checkAccess(); checkCurrent(config, options);
    return { alias: next };
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("The alias could not be changed. Refresh your connections and try again.", 503);
  } finally { creating.delete(key); }
}

const RECONNECT_UNAVAILABLE = "This connection is unavailable, is not your private account, or does not need a new sign-in.";

/**
 * Starts a new sign-in that will take a lapsed account's place. Nothing changes on the lapsed
 * account here: the new account is created under a marker alias that names it, and
 * settleActivityReconnects() swaps the two once the new one is active.
 */
export async function reconnectActivityConnection({ ownerId, teamId, sessionId, connectionId, callbackUrl, authorize }, options = {}) {
  if (typeof connectionId !== "string" || !ACCOUNT_ID.test(connectionId) || !reconnectAlias(connectionId)) fail("Choose a valid connection.");
  const config = sdkConfig(options);
  const key = `${teamId}:${ownerId}`;
  // One change to the person's accounts at a time: a settle in another tab finishes first.
  if (creating.has(key) || settling.has(key) || cleaning.has(String(ownerId))) fail("A connection request is already in progress. Wait for it to finish.", 409);
  creating.add(key);
  try {
    const checkAccess = async () => {
      try { await authorize(); }
      catch (error) { fail("Your Activity session has ended.", error.status === 401 ? 401 : 403); }
    };
    await checkAccess();
    const accounts = await ownedSdkAccountDetails(config, { ownerId, teamId }, options);
    const owner = await ownerIdentity({ ownerId, teamId }, options);
    const identity = composioIdentity({ workspaceId: owner.workspaceId, kind: "user", id: owner.id });
    const lapsed = accounts.get(connectionId);
    if (!lapsed || !offersReconnect(lapsed)) fail(RECONNECT_UNAVAILABLE, 404);
    if (config.policy.allowedApps !== null && !config.policy.allowedApps.includes(lapsed.app)) fail("This app is not available under the gateway's connection policy.", 409);
    await checkAccess(); checkCurrent(config, options);
    // A sign-in for this account that was started earlier and never finished still holds the
    // marker alias, and aliases are unique: remove it first. Each is read again by id, exactly as
    // a deletion is: removed only while it is still the person's own private account, still
    // under the marker and still not active (the person may have just finished it elsewhere, in
    // which case it is left for the settle and this request is refused).
    const signal = AbortSignal.timeout(Math.max(10, Math.min(20_000, options.timeoutMs || 20_000)));
    for (const attempt of unfinishedAttempts([...accounts.values()], connectionId)) {
      const url = `${ACCOUNTS_API}/${encodeURIComponent(attempt.id)}`;
      const current = await accountRequest(config, url, {}, options, signal);
      if (current?.id !== attempt.id || !privateOwner(current, identity) || clean(current.alias, 512) !== reconnectAlias(connectionId)) continue;
      if (statusOf(current) === "ACTIVE") fail("A new sign-in for this connection has just finished. Refresh your connections.", 409);
      await checkAccess(); checkCurrent(config, options);
      const removed = await accountRequest(config, url, { method: "DELETE" }, options, signal);
      if (removed?.success !== true) throw new Error("unfinished sign-in not removed");
      await checkAccess(); checkCurrent(config, options);
    }
    return { redirectUrl: await authorizationLink(config, { ownerId, teamId, sessionId, app: lapsed.app, alias: reconnectAlias(connectionId), callbackUrl, checkAccess }, options) };
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("The sign-in link could not be created. If your organization limits the accounts per application, delete this connection and connect the application again.", 503);
  } finally { creating.delete(key); }
}

/**
 * Completes the person's reconnects whose new account is active (planReconnects): the lapsed
 * account is removed (the connection only, never an upstream revocation) and the new one takes
 * its alias; a new account whose lapsed account is gone or works again only gives up its marker.
 * An account that is active is never removed. Safe to call at any time; with nothing to complete
 * it changes nothing.
 */
export async function settleActivityReconnects({ ownerId, teamId, authorize }, options = {}) {
  const config = sdkConfig(options);
  const key = `${teamId}:${ownerId}`;
  if (settling.has(key) || creating.has(key) || cleaning.has(String(ownerId))) return { replaced: 0 };
  settling.add(key);
  try {
    const checkAccess = async () => {
      try { await authorize(); }
      catch (error) { fail("Your Activity session has ended.", error.status === 401 ? 401 : 403); }
    };
    await checkAccess();
    const accounts = await ownedSdkAccountDetails(config, { ownerId, teamId }, options);
    const owner = await ownerIdentity({ ownerId, teamId }, options);
    const identity = composioIdentity({ workspaceId: owner.workspaceId, kind: "user", id: owner.id });
    const signal = AbortSignal.timeout(Math.max(10, Math.min(30_000, options.timeoutMs || 30_000)));
    const client = sdkClientFor(config, options);
    let replaced = 0, unnamed = 0, aliasKept = true;
    for (const plan of planReconnects([...accounts.values()])) {
      await checkAccess(); checkCurrent(config, options);
      if (plan.old) {
        // Read the lapsed account again by id: it is removed only while it is still the person's
        // own private account and still not active.
        const url = `${ACCOUNTS_API}/${encodeURIComponent(plan.old.id)}`;
        const current = await accountRequest(config, url, {}, options, signal);
        if (current?.id !== plan.old.id || !privateOwner(current, identity) || !isReconnectable(statusOf(current))) continue;
        const removed = await accountRequest(config, url, { method: "DELETE" }, options, signal);
        if (removed?.success !== true) throw new Error("lapsed account not removed");
        replaced += 1;
      } else unnamed += 1;
      // The alias is free now. A failure here leaves a working account under its marker alias,
      // which the next settle clears (the alias it should have had is then no longer known).
      try { await client.connectedAccounts.update(plan.fresh.id, { alias: plan.alias }, { signal, maxRetries: 0 }); }
      catch { aliasKept = false; }
    }
    const notice = !aliasKept ? "Reconnected. The account's alias could not be restored yet; it works, and you can refresh to finish."
      : unnamed ? "A new sign-in is in place without an alias: the connection it was started for is no longer there to replace, or works again. Give it an alias with Rename." : "";
    return { replaced, ...(notice ? { notice } : {}) };
  } catch (error) {
    if (error instanceof ActivityConnectionsError) throw error;
    fail("The reconnected account could not be put in place. Refresh your connections and try again.", 503);
  } finally { settling.delete(key); }
}
