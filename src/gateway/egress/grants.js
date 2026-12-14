import { enterpriseFeatureEnabled } from "../../ee/feature-entitlements.js";
// Placeholder grants: what a channel container holds instead of a secret, and how the proxy gets
// back to the real value.
//
// Why: a container is a shared trust domain (every admitted member runs as the same uid and can
// read every process's environment), so a credential it holds is only safe if it is worthless
// outside. A grant row maps the placeholder the container holds to WHERE the value lives — the
// scope, the channel, the owner and the secret's NAME — never to the value: that is resolved LIVE
// at swap time from the store that owns it (the organization's settings, the channel's meta, the
// person's user row, the Claude relay). So a rotation is live with no re-issue, and a removal
// REVOKES the row, so a placeholder copied out before the removal dies with the secret; re-adding
// the secret mints a new placeholder.
//
// Placeholders are stable per key — (scope, channel, owner, name) — so a warm engine process, a
// background job and the next turn all hold the same string, and the pool fingerprint does not
// churn on a rotation. Scopes (DB spelling → placeholder letter): organization → o (channel ''),
// channel → c, personal → p (per channel AND author: another author's turn never receives it),
// thread → c (a thread's own variable, gateway/thread-settings.js: per channel AND thread key —
// the owner column holds the thread key — so no other thread or channel resolves it),
// relay → r (an engine login relay, per channel: the Claude access token `CLAUDE_CODE_OAUTH_TOKEN`,
// and its Codex twin `CODEX_ACCESS_TOKEN` — codex-token-relay.js — keyed by secret name).
import { getDb } from "../../db/index.js";
import { getChannelEntry, getChannelMeta, getChannelsIndex } from "../../config/store.js";
import { platformOr } from "../../platforms/registry.js";
import { normalizeChannelEnv, resolveChannelEnv, safeSpawnEnv } from "../../config/channel-env.js";
import { getOrgEnv, getUserEnv, mergeRunEnv, resolveOrgEnv, resolveUserEnv } from "../../config/scoped-env.js";
import { getContainerRuntime, getPerplexityResearchConfig, isEngineEnabled, refreshEngineLicenses } from "../../config/settings.js";
import { LICENSE_KINDS, isProviderKind, licenseCredentialStored, licenseLoginHome, licenseOfRelaySecret, licenseRecord, licenseRelaySecretName } from "../../engines/license-state.js";
import { PERPLEXITY_RELAY_SECRET_NAME } from "../perplexity-research-contract.js";
import { resolveContainerClaudeToken } from "../claude-token-relay.js";
import { renderContainerCodexApiAuth, renderContainerCodexAuth, resolveContainerCodexToken } from "../codex-token-relay.js";
import { codexLoginCandidatesFor } from "../channel-codex-auth.js";
import { codexEuLoginHome, dedicatedCodexLogin, isChannelCodex } from "../channel-codex-paths.js";
import path from "node:path";
import { egressActive } from "../../runtimes/container/egress-hook.js";
import { coreFitsShape, corePlaceholder, HEX_SHAPES, mintPlaceholder, PLACEHOLDER_SHAPES, wrapPlaceholder } from "./placeholders.js";
import { isCanonicalAnthropicEndpoint } from "../../runtimes/container/engine-key-env.ts";
import { CLAUDE_API_RELAY_NAMES, CLAUDE_EXTRA_RELAY_SECRET_NAME, CODEX_CHANNEL_API_RELAY_SECRET_NAME, CODEX_CHANNEL_RELAY_SECRET_NAME, CODEX_API_RELAY_SECRET_NAME, CODEX_EU_RELAY_SECRET_NAME, CODEX_RELAY_SECRET_NAME, RELAY_SECRET_NAME, relayLicenseOf, relayRuleFor, rulesFor } from "./catalog-rules.js";
import { engineHostsFor } from "./engine-hosts.js";

export const GRANT_SCOPES = Object.freeze(["organization", "channel", "thread", "personal", "relay"]);
// A thread placeholder carries the channel letter: the grant ROW is what decides its scope, never
// the string's spelling.
const MINT_SCOPE = { organization: "org", channel: "channel", thread: "channel", personal: "personal", relay: "relay" };
const OWNED_SCOPES = new Set(["personal", "thread"]);
export const RELAY_CACHE_MS = 60_000;
export const MATERIAL_CACHE_MS = 5_000;

// A key configured for a custom Anthropic-compatible gateway must never be repurposed for the
// real Anthropic API. Its ordinary main-process environment keeps that custom destination.
function hasCanonicalClaudeApiEndpoint(env) {
  return isCanonicalAnthropicEndpoint(env?.ANTHROPIC_BASE_URL);
}

function keyFor({ scope, channelId = "", ownerId = "", secretName }) {
  if (!GRANT_SCOPES.includes(scope)) throw new Error(`unknown egress grant scope: ${scope}`);
  const name = String(secretName || "");
  if (!name) throw new Error("an egress grant needs a secret name");
  return {
    scope,
    // The organization's placeholder is shared by every channel; everything else is bound to one.
    channelId: scope === "organization" ? "" : String(channelId || ""),
    ownerId: OWNED_SCOPES.has(scope) ? String(ownerId || "") : "",
    secretName: name,
  };
}

function rowOut(row) {
  if (!row) return null;
  return {
    placeholder: row.placeholder,
    scope: row.scope,
    channelId: row.channel_id,
    ownerId: row.owner_id,
    secretName: row.secret_name,
    createdMs: row.created_ms,
    revokedMs: row.revoked_ms,
  };
}

// Upsert-or-return the LIVE placeholder (the CORE) for this key. Concurrent callers converge on one
// row: the partial unique index refuses a second live row, and the loser re-reads the winner's.
// `shape`: a token shape the core must be able to wear (a hex shape constrains the core itself,
// placeholders.js). A live core minted before its name had that shape is revoked and replaced once —
// it never worked with the CLI that needs the shape.
export function placeholderFor({ scope, channelId = "", ownerId = "", secretName, shape = "", now = Date.now() }) {
  const key = keyFor({ scope, channelId, ownerId, secretName });
  if (key.scope !== "organization" && !key.channelId) throw new Error(`a ${key.scope} egress grant needs a channel`);
  if (OWNED_SCOPES.has(key.scope) && !key.ownerId) throw new Error(`a ${key.scope} egress grant needs an owner`);
  const db = getDb();
  const find = () => db.prepare(
    "SELECT placeholder FROM egress_grants WHERE scope = ? AND channel_id = ? AND owner_id = ? AND secret_name = ? AND revoked_ms = 0",
  ).get(key.scope, key.channelId, key.ownerId, key.secretName);
  const existing = find();
  if (existing && coreFitsShape(existing.placeholder, shape)) return existing.placeholder;
  if (existing) {
    db.prepare("UPDATE egress_grants SET revoked_ms = ? WHERE placeholder = ? AND revoked_ms = 0").run(Number(now) || Date.now(), existing.placeholder);
    materialCache.delete(existing.placeholder);
  }
  const placeholder = mintPlaceholder({ scope: MINT_SCOPE[key.scope], shape });
  try {
    db.prepare(
      "INSERT INTO egress_grants(placeholder, scope, channel_id, owner_id, secret_name, created_ms) VALUES(?, ?, ?, ?, ?, ?)",
    ).run(placeholder, key.scope, key.channelId, key.ownerId, key.secretName, Number(now) || Date.now());
    return placeholder;
  } catch (error) {
    const raced = find();
    if (raced && coreFitsShape(raced.placeholder, shape)) return raced.placeholder;
    throw error;
  }
}

// The token a container holds for a placeholder core: the core itself, or the core wearing the
// rule's shape when the CLI reading this variable insists on one (catalog-rules.js `shape`).
export function placeholderToken(core, shape = "") {
  return shape && Object.hasOwn(HEX_SHAPES, shape) ? wrapPlaceholder(core, { shape }) : core;
}

// The row a CORE placeholder names, or null (unknown, or revoked).
export function lookupGrant(placeholder) {
  const core = corePlaceholder(placeholder);
  if (!core) return null;
  const row = getDb().prepare("SELECT * FROM egress_grants WHERE placeholder = ?").get(core);
  return row && !row.revoked_ms ? rowOut(row) : null;
}

// Every live grant matching the filter (tests, reconcile, the status surface).
export function listGrants({ scope = "", channelId = null, ownerId = null } = {}) {
  const where = ["revoked_ms = 0"];
  const args = [];
  if (scope) { where.push("scope = ?"); args.push(scope); }
  if (channelId !== null && channelId !== undefined) { where.push("channel_id = ?"); args.push(String(channelId)); }
  if (ownerId !== null && ownerId !== undefined) { where.push("owner_id = ?"); args.push(String(ownerId)); }
  return getDb().prepare(`SELECT * FROM egress_grants WHERE ${where.join(" AND ")} ORDER BY created_ms`).all(...args).map(rowOut);
}

const materialCache = new Map(); // placeholder → { at, value, entry }

// Revoke every live grant matching the filter. Returns how many were revoked.
export function revokeGrants({ scope, channelId, ownerId, secretName, now = Date.now() } = {}) {
  if (!GRANT_SCOPES.includes(scope)) throw new Error(`unknown egress grant scope: ${scope}`);
  const where = ["scope = ?", "revoked_ms = 0"];
  const args = [scope];
  if (channelId !== undefined && channelId !== null) { where.push("channel_id = ?"); args.push(String(channelId)); }
  if (ownerId !== undefined && ownerId !== null) { where.push("owner_id = ?"); args.push(String(ownerId)); }
  if (secretName !== undefined && secretName !== null) { where.push("secret_name = ?"); args.push(String(secretName)); }
  const rows = getDb().prepare(`SELECT placeholder FROM egress_grants WHERE ${where.join(" AND ")}`).all(...args);
  if (!rows.length) return 0;
  const update = getDb().prepare("UPDATE egress_grants SET revoked_ms = ? WHERE placeholder = ? AND revoked_ms = 0");
  for (const { placeholder } of rows) {
    update.run(Number(now) || Date.now(), placeholder);
    materialCache.delete(placeholder);
  }
  return rows.length;
}

// Revoke the live grants of one scope whose secret NAME is no longer in `present`. The reconcile
// half of "removing a secret revokes its placeholder": called from the config-change listener
// (every in-process write) and at every run's own resolve.
export function revokeMissing({ scope, channelId, ownerId, present, now = Date.now() }) {
  const keep = present instanceof Set ? present : new Set(present || []);
  let revoked = 0;
  for (const grant of listGrants({ scope, channelId, ownerId })) {
    if (keep.has(grant.secretName)) continue;
    revoked += revokeGrants({ scope, channelId: grant.channelId, ownerId: grant.ownerId, secretName: grant.secretName, now });
  }
  return revoked;
}

// ── Live values ───────────────────────────────────────────────────────────────────────────────

// One cache per relay (secret name): the live token behind the channel placeholders, resolved —
// and refreshed when it is about to expire — at most once a minute.
const relayCaches = new Map(); // secret name → { at, promise }
// One generation per relay name: a rotated sign-in must not grow an unbounded cache.
function relayCacheFor(secretName, key, load) {
  let cache = relayCaches.get(key);
  if (!cache || Date.now() - cache.at > RELAY_CACHE_MS) {
    for (const old of relayCaches.keys()) if (old.startsWith(`${secretName}:`)) relayCaches.delete(old);
    cache = { at: Date.now(), promise: Promise.resolve().then(load) };
    relayCaches.set(key, cache);
    cache.promise.catch(() => { if (relayCaches.get(key) === cache) relayCaches.delete(key); });
  }
  return cache.promise;
}

// The live credential behind an admin-added license's placeholders. The license and its sign-in
// are re-read BEFORE any cached token is consulted: a deleted license, a sign-out, a rotation or a
// replaced key must take effect at the next request, even inside the cache window.
async function licenseRelayToken(license, secretName, deps) {
  const record = (deps.licenseRecord || licenseRecord)(license.id);
  if (!record) return "";
  if (isProviderKind(license.kind)) return (await licenseCredentialValue(record, deps)).value;
  const home = licenseLoginHome(license.id);
  if (license.kind === "claude-login") {
    const extra = await import("../../engines/bedrock.js");
    const auth = (deps.licenseClaudeState || extra.extraClaudeCredentialState)({ configDir: home });
    if (!auth.authenticated || auth.method !== "claude-subscription") return "";
    const relay = await relayCacheFor(secretName, `${secretName}:${auth.fingerprint}`, () => (deps.licenseClaudeRelayToken || extra.resolveExtraClaudeToken)({ configDir: home }));
    return String(relay?.token || "");
  }
  const auth = await (deps.licenseCodexState || (await import("../../engines/codex-eu.js")).dedicatedCodexCredentialState)({ home, label: record.label });
  if (!auth.authenticated) return "";
  const relay = await relayCacheFor(secretName, `${secretName}:${auth.fingerprint}`, async () => {
    const token = await (deps.codexRelayToken || resolveContainerCodexToken)({ candidates: [path.join(home, "auth.json")] });
    return token?.source === "chatgpt" ? token : { token: "" };
  });
  return String(relay?.token || "");
}

// May this channel's placeholder for a license still be swapped? A placeholder outlives the turn
// that minted it (it sits in the channel's HOME volume and in any process still running there), so
// what an administrator decided SINCE is asked at every swap: a license switched off in Settings,
// or taken off the channel's approved list, stops answering on its server at the next request —
// the same moment a removed license does. Nothing is revoked: switching it back on restores it.
async function licenseUsableIn(licenseId, channelId, deps) {
  if (deps.licenseUsable) return Boolean(await deps.licenseUsable(licenseId, channelId));
  if (!isEngineEnabled(licenseId)) return false;
  const meta = channelId ? await channelMetaFor(channelId, deps) : null;
  // The grant's own channel is the conversation asked about: a license limited to one conversation
  // (engines/license-state.js) is swapped there and in the code channels opened from it, never in
  // a container of any other channel that still holds its placeholder.
  return (await import("../channel-engines.js")).isChannelEngineApproved({ ...(meta || {}), channelId: meta?.channelId || channelId || "" }, licenseId);
}

// The gateway's own Claude login is the license `claude`, and its placeholder is in every channel
// container whatever that channel runs on (gateway/nested-claude-login.js, the editor token file,
// an SSH session's login file). So the channel's approved list is asked at every swap, exactly as
// for an added license: a channel whose administrator approved other harnesses or licenses only
// gets no answer from Anthropic on this login — from a turn's tool, a terminal or a file an
// earlier session left behind. Switching the engine off in Settings is not asked: the gateway's
// own helpers (the memory reviewer) follow the approved list alone.
async function gatewayClaudeApprovedIn(channelId, deps) {
  if (deps.gatewayClaudeApproved) return Boolean(await deps.gatewayClaudeApproved(channelId));
  const meta = channelId ? await channelMetaFor(channelId, deps) : null;
  return (await import("../channel-engines.js")).isChannelEngineApproved(meta || {}, "claude");
}

// May this conversation still use the LICENSE a relay carries (catalog-rules.js relayLicenseOf)?
// The ONE swap-time approval gate for every engine login and provider key a container holds a
// placeholder for: an admin-added license (switched on and approved), the gateway's own Claude
// login (approved, as above), and the gateway's other built-in logins — its Codex sign-in and
// API-key relay, the channel's own Codex account, Codex EU and the Bedrock/extra Claude login —
// approved alike. A relay that is no engine login (the research session) is not governed by it.
async function relayApprovedIn(secretName, channelId, deps) {
  const licenseId = relayLicenseOf(secretName);
  if (!licenseId) return true;
  if (licenseOfRelaySecret(secretName)) return licenseUsableIn(licenseId, channelId, deps);
  if (secretName === RELAY_SECRET_NAME || CLAUDE_API_RELAY_NAMES.includes(secretName)) return gatewayClaudeApprovedIn(channelId, deps);
  if (deps.builtinLicenseApproved) return Boolean(await deps.builtinLicenseApproved(licenseId, channelId));
  const meta = channelId ? await channelMetaFor(channelId, deps) : null;
  return (await import("../channel-engines.js")).isChannelEngineApproved(meta || {}, licenseId);
}

async function cachedRelayToken(secretName, deps, channelId = "") {
  const license = licenseOfRelaySecret(secretName);
  if (license) return licenseRelayToken(license, secretName, deps);
  if (secretName === CLAUDE_EXTRA_RELAY_SECRET_NAME) {
    const extra = await import("../../engines/bedrock.js");
    // Recheck the dedicated file/provider before consulting a cached token: deletion, expiry,
    // rotation or a switch to AWS must take effect immediately, even within the cache window.
    const auth = (deps.extraClaudeState || extra.extraClaudeCredentialState)();
    if (!auth.authenticated || auth.method !== "claude-subscription") return "";
    const key = `${secretName}:${auth.fingerprint}`;
    let cache = relayCaches.get(key);
    if (!cache || Date.now() - cache.at > RELAY_CACHE_MS) {
      // Keep only one generation; token rotations must not grow an unbounded cache.
      for (const old of relayCaches.keys()) if (old.startsWith(`${secretName}:`)) relayCaches.delete(old);
      cache = { at: Date.now(), promise: Promise.resolve().then(() => (deps.extraClaudeRelayToken || extra.resolveExtraClaudeToken)()) };
      relayCaches.set(key, cache);
      cache.promise.catch(() => { if (relayCaches.get(key) === cache) relayCaches.delete(key); });
    }
    return String((await cache.promise)?.token || "");
  }
  const euSecret = secretName === CODEX_EU_RELAY_SECRET_NAME;
  const channelSecret = [CODEX_CHANNEL_RELAY_SECRET_NAME, CODEX_CHANNEL_API_RELAY_SECRET_NAME].includes(secretName);
  const apiSecret = [CODEX_API_RELAY_SECRET_NAME, CODEX_CHANNEL_API_RELAY_SECRET_NAME].includes(secretName);
  const codexSecret = euSecret || channelSecret || secretName === CODEX_RELAY_SECRET_NAME || secretName === CODEX_API_RELAY_SECRET_NAME;
  const euAuth = euSecret ? await (await import("../../engines/codex-eu.js")).codexEuCredentialState() : null;
  if (euSecret && !euAuth?.authenticated) return "";
  const resolve = codexSecret
    ? (deps.codexRelayToken || resolveContainerCodexToken)
    : (deps.relayToken || resolveContainerClaudeToken);
  const now = Date.now();
  const meta = codexSecret && !euSecret ? await channelMetaFor(channelId, deps) : null;
  // An existing dedicated-login relay must pause immediately, including warm cached tokens.
  if (channelSecret && (meta?.codexAuthSource !== "channel" || !enterpriseFeatureEnabled("channelCodexLogin"))) return "";
  const cacheKey = codexSecret ? `${secretName}:${channelId}:${euAuth?.fingerprint || (channelSecret ? "channel" : "gateway")}` : secretName;
  let cache = relayCaches.get(cacheKey);
  if (!cache || now - cache.at > RELAY_CACHE_MS) {
    cache = { at: now, promise: Promise.resolve().then(async () => {
      if (!codexSecret) return resolve();
      const token = await resolve({ candidates: euSecret ? [path.join(codexEuLoginHome(), "auth.json")] : codexLoginCandidatesFor({ ...meta, channelId, engine: channelSecret ? "codex-channel" : "codex", codexHarness: "" }) });
      return token?.source === (apiSecret ? "api-key" : "chatgpt") ? token : { token: "" };
    }) };
    relayCaches.set(cacheKey, cache);
    cache.promise.catch(() => { if (relayCaches.get(cacheKey) === cache) relayCaches.delete(cacheKey); });
  }
  const relay = await cache.promise;
  return String(relay?.token || "");
}

export function __resetGrantCaches() {
  relayCaches.clear();
  materialCache.clear();
}

async function channelMetaFor(channelId, deps) {
  if (deps.metaFor) return (await deps.metaFor(channelId)) || null;
  const entry = await getChannelEntry(channelId);
  return entry?.slug ? (await getChannelMeta(entry.slug)) || null : null;
}

// → { value, entry, exists } for one grant row: the CURRENT real value and the stored entry its
// rules come from. `exists` false means the secret itself is gone (the caller revokes).
export async function resolveGrantMaterial(row, deps = {}) {
  const name = row.secretName;
  if (row.scope === "relay") {
    // The license list lives in settings.json, which the stdio MCP child can also write: read it
    // now, so a license removed there is gone here before its rule is asked for.
    if (licenseOfRelaySecret(name) && !deps.licenseRecord) refreshEngineLicenses();
    if (!relayRuleFor(name)) return { value: "", entry: null, exists: false };
    // Paused, not revoked, while the conversation does not approve the license this relay is:
    // approving it again makes the same placeholder work on the next request.
    if (!(await relayApprovedIn(name, row.channelId, deps))) return { value: "", entry: null, exists: true, notApproved: true };
    if (name === "AWS_BEARER_TOKEN_BEDROCK") {
      const provider = (deps.bedrockProvider || (await import("../../engines/bedrock.js")).resolveBedrockProvider)();
      return { value: provider.configured ? String(provider.bearerToken || "") : "", entry: null, exists: Boolean(provider.configured) };
    }
    if (name === PERPLEXITY_RELAY_SECRET_NAME) {
      const config = (deps.perplexityConfig || getPerplexityResearchConfig)();
      const value = config.enabled ? String(config.sessionToken || "") : "";
      // Selected MCP destinations may remain reachable with general network off. Research is
      // optional public internet use, so its login must stay paused even if another connector
      // happens to allow www.perplexity.ai. Read the CURRENT channel policy at every swap.
      const meta = await channelMetaFor(row.channelId, deps);
      if (meta?.allowNetwork !== true) return { value: "", entry: null, exists: Boolean(value) };
      return { value, entry: null, exists: Boolean(value) };
    }
    if (CLAUDE_API_RELAY_NAMES.includes(name)) {
      const env = deps.env || process.env;
      const value = hasCanonicalClaudeApiEndpoint(env) ? String(env[name] || "") : "";
      // The same login in its API-key form (paused above while the channel excludes it).
      return { value, entry: null, exists: Boolean(value) };
    }
    return { value: await cachedRelayToken(name, deps, row.channelId), entry: null, exists: true };
  }
  if (row.scope === "organization") {
    if (!enterpriseFeatureEnabled("organizationVariables")) return { value: "", entry: null, exists: false };
    const entry = (deps.orgEntries ? deps.orgEntries() : getOrgEnv())[name] || null;
    const values = await (deps.resolveOrgEnv || resolveOrgEnv)();
    return { value: String(values[name] || ""), entry, exists: Boolean(entry) };
  }
  if (row.scope === "channel") {
    const meta = await channelMetaFor(row.channelId, deps);
    const entry = normalizeChannelEnv(meta?.env)[name] || null;
    const values = meta ? await (deps.resolveChannelEnv || resolveChannelEnv)(meta) : {};
    return { value: String(values[name] || ""), entry, exists: Boolean(entry) };
  }
  if (row.scope === "thread") {
    // Resolved LIVE from the thread's own store, through the channel the grant was issued in, so
    // a removed variable, a deleted thread row or a moved channel resolves to nothing.
    const entry = await threadEntryFor(row.channelId, row.ownerId, name, deps);
    if (!entry) return { value: "", entry: null, exists: false };
    const values = await (deps.resolveChannelEnv || resolveChannelEnv)({ env: { [name]: entry } });
    return { value: String(values[name] || ""), entry, exists: true };
  }
  if (row.scope === "personal") {
    const entry = (await (deps.userEntries || getUserEnv)(row.ownerId))[name] || null;
    const values = await (deps.resolveUserEnv || resolveUserEnv)(row.ownerId);
    return { value: String(values[name] || ""), entry, exists: Boolean(entry) };
  }
  return { value: "", entry: null, exists: false };
}

async function threadEntryFor(channelId, threadKey, name, deps) {
  if (!channelId || !threadKey) return null;
  if (deps.threadEntries) return (await deps.threadEntries(channelId, threadKey))?.[name] || null;
  const entry = await getChannelEntry(channelId);
  if (!entry?.slug) return null;
  const { getThreadSettings } = await import("../thread-settings.js");
  return normalizeChannelEnv(getThreadSettings(entry.slug, threadKey, "secrets").env)[name] || null;
}

// The spec's name for the value half: "" when the secret no longer exists.
export async function resolveGrantValue(row, deps = {}) {
  return (await resolveGrantMaterial(row, deps)).value;
}

// The proxy's resolveGrant callback: a CORE placeholder → the grant object the swap rules read
// ({ placeholder, value, secretName, scope, owner, channelId, hosts, headers, format }), or null.
// A secret whose entry is gone is revoked here too (a write the change listener did not see —
// the host-backend MCP child writes through its own database connection).
export async function resolveEgressGrant(core, deps = {}) {
  const row = lookupGrant(core);
  if (!row) return null;
  // Check entitlement before the material cache: downgrade must stop existing placeholders too.
  if (row.scope === "organization" && !enterpriseFeatureEnabled("organizationVariables")) return null;
  const now = Date.now();
  let material = materialCache.get(row.placeholder);
  // A thread variable is re-read on every swap (one indexed row): its removal, a deleted thread
  // row or a thread-settings write from another connection takes effect on the next request.
  if (row.scope === "relay" || row.scope === "thread" || !material || now - material.at > MATERIAL_CACHE_MS) {
    material = { at: now, ...(await resolveGrantMaterial(row, deps)) };
    materialCache.set(row.placeholder, material);
  }
  if (!material.exists) {
    revokeGrants({ scope: row.scope, channelId: row.channelId, ownerId: row.ownerId, secretName: row.secretName });
    return null;
  }
  // A removal can commit while a provider resolves: never hand out a row revoked meanwhile.
  if (row.scope === "thread" && !lookupGrant(row.placeholder)) return null;
  const rule = row.scope === "relay" ? relayRuleFor(row.secretName)
    : row.scope === "thread" ? (await import("../thread-settings.js")).threadVariableRule(row.secretName, material.entry, { value: material.value })
      : rulesFor(row.secretName, material.entry, { value: material.value });
  if (!rule || !material.value) return null;
  return {
    ...(rule.approval ? { approval: true, neverHosts: engineHostsFor() } : {}),
    ...(rule.credentialFields ? { credentialFields: true, neverHosts: engineHostsFor() } : {}),
    ...(Array.isArray(rule.query) ? { query: [...rule.query] } : {}),
    ...(Array.isArray(rule.cookies) ? { cookies: [...rule.cookies] } : {}),
    placeholder: row.placeholder,
    value: material.value,
    secretName: row.secretName,
    scope: row.scope,
    owner: row.ownerId || null,
    channelId: row.channelId,
    hosts: [...rule.hosts],
    headers: [...rule.headers],
    format: Array.isArray(rule.format) ? [...rule.format] : rule.format,
  };
}

// ── The spawn-site wrapper ────────────────────────────────────────────────────────────────────

function strictSetting(target) {
  if (typeof target?.settings?.egressSecretsStrict === "boolean") return target.settings.egressSecretsStrict;
  // Unreadable settings fail closed (strict): withholding a secret is recoverable, leaking it is not.
  try { return getContainerRuntime().egressSecretsStrict !== false; } catch { return true; }
}

// Resolve a spawn's environment secrets for its runtime target. Not isolated, or egress not
// active → exactly resolveRunEnv()'s answer (real values), with empty egress facts. Active → every
// name WITH a swap rule becomes its placeholder; a name WITHOUT one keeps its real value and is
// listed `unprotected` — unless the gateway's egressSecretsStrict is on, when it is dropped and
// listed `withheld`. An explicit stored `exposure: "readable"` opts that entry into raw injection
// even under strict mode; automatic classification never grants this exception.
// `realValues` inventories all real values; `redactionValues` is the output redaction set: every
// hidden real value plus, when the proxy is active, every placeholder this run holds (token and
// core). Readable variables have no placeholder and may appear in replies and job output.
// `personalPaused` is true when the author holds personal PLACEHOLDERS that the proxy will refuse
// right now because work that is not theirs is live in the channel — another person's SSH session,
// turn or job, or a run nobody owns (liveness.js) — the
// per-attempt credential note says so instead of letting the agent chase a 403. A snapshot at
// resolve time: the proxy re-checks on every request.
//
// `thread` ({ key, env, removed }, gateway/thread-settings.js) is the SIGNED settings thread of this
// spawn: its variables win over every other scope for their names, but only ever as `thread`
// placeholders bound to fixed destination hosts, and only when the proxy is this target's egress.
// Anywhere else (legacy bridge mode, the `/sudo` host lane, a variable without a fixed
// destination) a thread variable is WITHHELD — listed in `threadWithheld` — and its name is not
// filled from another scope either: that would silently act as a different account. `removed`
// hides inherited CHANNEL variables in this thread only.
export async function resolveEgressRunEnv({ meta = {}, channelId = "", authorId = "", untrustedPrincipal = false, clean = false, target = null, thread = null, deps = {} } = {}) {
  const empty = { env: {}, scopes: {}, placeholders: {}, hosts: {}, unprotected: [], withheld: [], approval: [], exposureChoices: {}, realValues: [],redactionValues: [], personalPaused: false, threadWithheld: [], threadPaused: false };
  if (clean) return empty;
  const threadKey = String(thread?.key || "");
  const threadEntries = threadKey ? normalizeChannelEnv(thread?.env) : {};
  const threadNames = Object.keys(threadEntries).sort();
  const threadRemoved = threadKey && Array.isArray(thread?.removed) ? thread.removed.map(String) : [];
  const [org, user, channelResolved, threadValues] = await Promise.all([
    enterpriseFeatureEnabled("organizationVariables") ? (deps.resolveOrgEnv || resolveOrgEnv)() : {},
    (deps.resolveUserEnv || resolveUserEnv)(authorId, { untrustedPrincipal }),
    (deps.resolveChannelEnv || resolveChannelEnv)(meta),
    threadNames.length ? (deps.resolveChannelEnv || resolveChannelEnv)({ env: threadEntries }) : {},
  ]);
  if (thread?.unreadable) throw new Error("This thread's own variables could not be read.");
  const channel = channelResolved;
  const merged = mergeRunEnv({ org, user, channel });
  // A thread's names are decided below, never by the scopes it overrides; a name the thread HID is
  // not injected from any scope there (no personal or organization value stands in for it).
  for (const name of [...threadNames, ...threadRemoved]) { delete merged.env[name]; delete merged.scopes[name]; }
  const threadReal = safeSpawnEnv(threadValues);
  const real = safeSpawnEnv(merged.env);
  const realValues = [...new Set([...Object.values(safeSpawnEnv(org)), ...Object.values(safeSpawnEnv(user)), ...Object.values(safeSpawnEnv(channel)), ...Object.values(threadReal)])];
  const personalOwner = untrustedPrincipal ? "" : String(authorId || "");
  const entries = {
    organization: enterpriseFeatureEnabled("organizationVariables") ? (deps.orgEntries ? deps.orgEntries() : getOrgEnv()) : {},
    personal: personalOwner ? await (deps.userEntries || getUserEnv)(personalOwner) : {},
    channel: normalizeChannelEnv(meta?.env),
  };
  // Visibility applies to output as well as injection. Classify every scope separately so a
  // readable override cannot unmask a hidden value from another scope with the same bytes.
  // Every thread value is hidden by construction (thread-settings.js), so all of them redact.
  const redactionValues = [...new Set([...Object.entries({ organization: org, personal: user, channel })
    .flatMap(([scope, values]) => Object.entries(safeSpawnEnv(values))
      .filter(([name, value]) => rulesFor(name, entries[scope]?.[name] || null, { value }))
      .map(([, value]) => value)), ...Object.values(threadReal)])];
  if (!egressActive(target)) {
    return { env: merged.env, scopes: merged.scopes, placeholders: {}, hosts: {}, unprotected: [], withheld: [], approval: [], exposureChoices: {}, realValues, redactionValues, personalPaused: false, threadWithheld: threadNames, threadPaused: false };
  }
  const channelKey = String(channelId || meta?.channelId || "");
  // Reconcile first: a secret REMOVED since the last run loses its placeholder now, even if the
  // change listener never saw the write. Keyed by the STORED entry names, never by what resolved: a
  // secret that briefly resolves empty (a provider hiccup) is still a secret, and revoking it would
  // mint a new placeholder while warm processes hold the old, now dead, one.
  revokeMissing({ scope: "organization", present: Object.keys(entries.organization) });
  if (channelKey) revokeMissing({ scope: "channel", channelId: channelKey, present: Object.keys(entries.channel) });
  if (channelKey && personalOwner) revokeMissing({ scope: "personal", channelId: channelKey, ownerId: personalOwner, present: Object.keys(entries.personal) });
  if (channelKey && threadKey) revokeMissing({ scope: "thread", channelId: channelKey, ownerId: threadKey, present: threadNames });

  const strict = strictSetting(target);
  const env = {};
  const scopes = {};
  const placeholders = {};
  const hosts = {};
  const unprotected = [];
  const withheld = [];
  // Hidden secrets with no known destination (catalog-rules.js approval rules): placeholders whose
  // first use on each new server needs an admin's approval. Named in the per-attempt note.
  const approval = [];
  // The stored hidden/readable choice of each name that has one (the entry's `exposure`): what the
  // note's pinned-or-by-kind label is read from, as list_credentials reads it (exposure-label.ts).
  const exposureChoices = {};
  for (const name of Object.keys(real).sort()) {
    const scope = merged.scopes[name];
    const entry = entries[scope]?.[name] || null;
    if (entry?.exposure) exposureChoices[name] = String(entry.exposure);
    const rule = rulesFor(name, entry, { value: real[name] });
    const bindable = scope === "organization" || (channelKey && (scope !== "personal" || personalOwner));
    if (rule && bindable) {
      const placeholder = placeholderToken(placeholderFor({ scope, channelId: channelKey, ownerId: personalOwner, secretName: name, shape: rule.shape }), rule.shape);
      env[name] = placeholder;
      scopes[name] = scope;
      placeholders[name] = placeholder;
      hosts[name] = [...rule.hosts];
      if (rule.approval) approval.push(name);
      continue;
    }
    if (strict && entry?.exposure !== "readable") {
      withheld.push(name);
      continue;
    }
    env[name] = real[name];
    scopes[name] = scope;
    unprotected.push(name);
  }
  // The thread's own variables: placeholders on their fixed hosts, or withheld.
  const threadWithheld = [];
  const { threadVariableRule } = threadNames.length ? await import("../thread-settings.js") : {};
  for (const name of threadNames) {
    const rule = threadReal[name] && channelKey ? threadVariableRule(name, threadEntries[name], { value: threadReal[name] }) : null;
    if (!rule) { threadWithheld.push(name); continue; }
    const placeholder = placeholderToken(placeholderFor({ scope: "thread", channelId: channelKey, ownerId: threadKey, secretName: name, shape: rule.shape }), rule.shape);
    env[name] = placeholder;
    scopes[name] = "thread";
    placeholders[name] = placeholder;
    hosts[name] = [...rule.hosts];
  }
  let threadPaused = false;
  if (Object.values(scopes).includes("thread")) {
    const liveness = await import("./liveness.js");
    threadPaused = Boolean((deps.otherThreadActive || liveness.otherThreadActive)(channelKey, threadKey));
  }
  let personalPaused = false;
  if (channelKey && personalOwner && Object.keys(placeholders).some((name) => scopes[name] === "personal")) {
    // Imported lazily: liveness.js reads the SSH broker, whose import graph reaches back here.
    // Paused for the reasons the proxy refuses (service.js canUseGrant): another person's SSH
    // session, another author's live turn or job in this channel, or a run nobody owns. The memory
    // review of another person's reply pauses a swap too, but it is over in moments, so it is not
    // worth telling a run that starts now that its secrets are paused: the proxy's 403 says "retry".
    const liveness = await import("./liveness.js");
    const otherSshOpen = deps.otherSshOpen || liveness.otherSshOpen;
    const foreign = (deps.foreignWorkIn || liveness.foreignWorkIn)(channelKey, personalOwner);
    personalPaused = Boolean(otherSshOpen(channelKey, personalOwner) || (foreign && foreign !== "review"));
  }
  // Every placeholder this run holds is redacted from its output like the hidden value behind it
  // (owner decision, QA CTR-08): the token as injected AND its core, so a shaped token without the
  // `cgph_` text (`sbp_<hex>`) is covered too. What the process RECEIVES is unchanged — `env` still
  // carries the placeholders the proxy swaps; only what a person reads says [REDACTED].
  const placeholderValues = Object.values(placeholders).flatMap((token) => [token, corePlaceholder(token)]).filter(Boolean);
  return { env, scopes, placeholders, hosts, unprotected, withheld, approval, exposureChoices, realValues, redactionValues: [...new Set([...redactionValues, ...placeholderValues])], personalPaused, threadWithheld, threadPaused };
}

// ── The Claude relay ──────────────────────────────────────────────────────────────────────────

export function relayPlaceholderFor({ channelId }) {
  return placeholderFor({ scope: "relay", channelId, secretName: RELAY_SECRET_NAME });
}

// What a containerized Claude receives in CLAUDE_CODE_OAUTH_TOKEN. Egress active and a relay token
// to stand for → the channel's relay placeholder, in the Anthropic OAuth token SHAPE (the grant is
// keyed by the core `cgph_…`; the proxy matches the shaped token as one), with the relay's source
// and expiry kept so the warm-pool fingerprint still retires a process when the login refreshes.
// Otherwise the real relay, unchanged.
export function containerClaudeCredential({ target, relay, channelId = "" }) {
  if (!relay || !relay.token || !egressActive(target)) return relay;
  const key = String(channelId || target?.meta?.channelId || "");
  if (!key) return relay;
  const placeholder = relayPlaceholderFor({ channelId: key });
  return { ...relay, token: `${PLACEHOLDER_SHAPES["anthropic-oauth"]}${placeholder}`, placeholder: true };
}

// The additional subscription gets its own live resolver and placeholder, never the regular
// Claude relay. A raw token is admitted only to an explicitly resolved direct-host run.
// `secretName` / `label` name WHICH isolated sign-in: the built-in extra subscription by default,
// or one admin-added Claude license (its own relay name, so its own placeholder and grant).
export function containerExtraClaudeCredential({ target, relay, secretName = CLAUDE_EXTRA_RELAY_SECRET_NAME, label = "The extra Claude subscription" } = {}) {
  if (!relay?.token) return { token: "", error: relay?.error || `${label} is not signed in` };
  if (target?.backend === "host") return relay;
  if (!egressActive(target)) return { token: "", error: `${label} requires the egress proxy to relay its isolated login` };
  const channelId = String(target?.meta?.channelId || "");
  if (!channelId) return { token: "", error: `the run has no channel to bind ${label}'s sign-in to` };
  return { ...relay, token: `${PLACEHOLDER_SHAPES["anthropic-oauth"]}${placeholderFor({ scope: "relay", channelId, secretName })}`, placeholder: true };
}

// The LIVE credential of a provider license (engines/license-state.js): the stored key, or — for a
// Vertex license — an access token the daemon mints from the stored service-account key
// (gateway/vertex-token.js). → `{ value, error }`; `error` is value-free and names the remedy.
export async function licenseCredentialValue(record, deps = {}) {
  if (!licenseCredentialStored(record)) return { value: "", error: "no credential is stored" };
  if (LICENSE_KINDS[record.kind].credential !== "service-account") return { value: String(record.apiKey || "") };
  try {
    const mintToken = deps.vertexAccessToken || (await import("../vertex-token.js")).vertexAccessToken;
    const minted = await mintToken(record.serviceAccount, { ...(deps.vertexFetch ? { fetchImpl: deps.vertexFetch } : {}), ...(deps.minRemainingMs ? { minRemainingMs: deps.minRemainingMs } : {}) });
    return { value: String(minted?.token || ""), expiresAt: minted?.expiresAt || 0 };
  } catch (error) {
    return { value: "", error: String(error?.message || "the service-account key could not be exchanged for a token"), rejected: error?.rejected === true };
  }
}

// A provider license's credential for one run (engines/license-adapters.js). A container receives
// only the channel's placeholder for THAT license, which the proxy swaps on the license's own
// hosts; the live value (`hostValue`, resolved by the caller) is admitted only to an explicitly
// resolved direct-host run, which holds every credential anyway.
export function containerLicenseApiCredential({ target, record, hostValue = "" } = {}) {
  if (!licenseCredentialStored(record)) return { token: "", error: `${record?.label || "This license"} has no credential stored` };
  if (target?.backend === "host") {
    const value = String(hostValue || record.apiKey || "");
    return value ? { token: value } : { token: "", error: `${record.label}'s credential could not be resolved` };
  }
  if (!egressActive(target)) return { token: "", error: `${record.label} requires the egress proxy to relay its credential` };
  const channelId = String(target?.meta?.channelId || "");
  if (!channelId) return { token: "", error: `the run has no channel to bind ${record.label}'s credential to` };
  return { token: placeholderFor({ scope: "relay", channelId, secretName: licenseRelaySecretName(record.id) }), placeholder: true };
}

// The daemon's own Anthropic API key as a proxy-mode container holds it: per name the daemon's
// environment carries, the channel's relay placeholder, which the proxy swaps for the CURRENT key
// on api.anthropic.com only (resolveGrantMaterial above reads it live). {} when there is nothing
// to stand for: the proxy is not this target's egress, the channel is unknown, or the key belongs
// to a custom endpoint. One definition for the gateway-managed main engine process
// (runtimes/container/engine-key-env.ts, through the egress service's hook) and for the login a
// nested `claude` loads.
export function engineApiKeyRelayEnv({ target, channelId = "", env = process.env } = {}) {
  const key = String(channelId || target?.meta?.channelId || "");
  if (!egressActive(target) || !key || !hasCanonicalClaudeApiEndpoint(env)) return {};
  return Object.fromEntries(CLAUDE_API_RELAY_NAMES.filter((name) => env[name]).map((name) => [name,
    placeholderFor({ scope: "relay", channelId: key, secretName: name }),
  ]));
}

// The durable nested-CLI login holds only channel-bound placeholders. An API-key installation
// gets the same protection as OAuth; never persist a daemon key or a raw legacy-bridge token.
export function nestedClaudeLoginEnv({ target, relay, channelId = "", env = process.env }) {
  const key = String(channelId || target?.meta?.channelId || "");
  if (!egressActive(target) || !key) return {};
  if (relay?.token) {
    return { CLAUDE_CODE_OAUTH_TOKEN: containerClaudeCredential({ target, relay, channelId: key }).token };
  }
  if (relay?.source !== "api-key") return {};
  return engineApiKeyRelayEnv({ target, channelId: key, env });
}

// ── The Codex relay (the twin) ────────────────────────────────────────────────────────────────

// The channel id a target's grants bind to when its meta does not carry one (a legacy meta): the
// channels index, slug + platform → id — the same lookup the egress listener binds with, never a
// guess.
async function channelIdOfTarget(target) {
  const slug = String(target?.slug || "");
  if (!slug) return "";
  const platform = platformOr(target?.platform).id;
  const index = await getChannelsIndex();
  return Object.entries(index).find(([, entry]) => entry?.slug === slug && platformOr(entry?.platform).id === platform)?.[0] || "";
}

export function codexRelayPlaceholderFor({ channelId, eu = false, channel = false, license = "" }) {
  return placeholderFor({ scope: "relay", channelId, secretName: license ? licenseRelaySecretName(license) : eu ? CODEX_EU_RELAY_SECRET_NAME : channel ? CODEX_CHANNEL_RELAY_SECRET_NAME : CODEX_RELAY_SECRET_NAME });
}

export function codexApiRelayPlaceholderFor({ channelId, channel = false }) {
  return placeholderFor({ scope: "relay", channelId, secretName: channel ? CODEX_CHANNEL_API_RELAY_SECRET_NAME : CODEX_API_RELAY_SECRET_NAME });
}

// What a containerized Codex reads as its sign-in: the body of the ACCESS-ONLY auth.json the
// runner writes into the channel's HOME volume (codex-token-relay.js renderContainerCodexAuth).
// Needs the proxy as this target's egress — with no swap, a placeholder cannot authenticate, and
// the legacy bridge mode keeps the shared-file mount instead. → { authJson, expiresAt, placeholder,
// source } or { error } when there is nothing to relay. Never returns a real token.
export async function containerCodexCredential({ target, channelId = "", resolveRelay = resolveContainerCodexToken, now = Date.now } = {}) {
  if (!egressActive(target)) return { error: "the egress proxy is not this container's network, so Codex cannot use a relayed sign-in" };
  const key = String(channelId || target?.meta?.channelId || "") || (await channelIdOfTarget(target));
  if (!key) return { error: "the run has no channel to bind Codex's relayed sign-in to" };
  // A dedicated login — Codex EU or an admin-added Codex license — is one isolated ChatGPT sign-in
  // with its own relay name; nothing of the gateway's or the channel's own login stands in for it.
  const dedicated = dedicatedCodexLogin(target?.meta);
  if (dedicated && !dedicated.exists) return { error: "this Codex license no longer exists" };
  if (dedicated && !(await (await import("../../engines/codex-eu.js")).dedicatedCodexCredentialState({ home: dedicated.home, label: dedicated.label, loginHint: dedicated.loginHint })).authenticated) return { error: `${dedicated.label} requires the dedicated ChatGPT sign-in` };
  const eu = dedicated?.kind === "eu";
  const relay = await resolveRelay({ candidates: codexLoginCandidatesFor(target?.meta) });
  if (!relay?.token) return { error: relay?.error || "the gateway has no Codex sign-in to relay", source: relay?.source || "none" };
  if (dedicated && relay.source !== "chatgpt") return { error: `${dedicated.label} requires a ChatGPT sign-in` };
  if (relay.source === "api-key") {
    return {
      authJson: renderContainerCodexApiAuth({ apiKey: codexApiRelayPlaceholderFor({ channelId: key, channel: isChannelCodex(target?.meta) }) }),
      expiresAt: 0,
      source: "api-key",
      placeholder: true,
    };
  }
  const accessToken = wrapPlaceholder(codexRelayPlaceholderFor({ channelId: key, eu, channel: isChannelCodex(target?.meta), license: dedicated?.kind === "license" ? dedicated.id : "" }), { shape: "jwt", claimsFrom: relay.token });
  return {
    authJson: renderContainerCodexAuth({ accessToken, idToken: relay.idToken, accountId: relay.accountId, now }),
    expiresAt: relay.expiresAt || 0,
    source: relay.source,
    placeholder: true,
  };
}

// Bedrock's bearer login is provider-owned; containers receive only a destination-bound relay.
export function containerBedrockCredential({ target, provider } = {}) {
  if (!provider?.configured || !provider?.bearerToken) return { token: "", error: provider?.error || "Claude Bedrock is not configured" };
  if (target?.backend === "host") return { token: provider.bearerToken };
  if (!egressActive(target)) return { token: "", error: "Claude Bedrock requires the egress proxy to relay its bearer sign-in" };
  const channelId = String(target?.meta?.channelId || "");
  if (!channelId) return { token: "", error: "the run has no channel to bind the Bedrock sign-in to" };
  return { token: placeholderFor({ scope: "relay", channelId, secretName: "AWS_BEARER_TOKEN_BEDROCK" }) };
}
