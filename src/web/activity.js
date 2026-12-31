import { incomingCalls, getIncomingCallList } from "../gateway/voice/incoming.ts";
// A private user dashboard: ten-minute launch grant from the person's chat system -> path-scoped
// browser session. A session belongs to ONE account of ONE chat system (activity-launch.ts); the
// person's other accounts come only from an administrator's link (gateway/person-identities.ts).
// Ordinary routes use Activity cookies only. The explicit admin shortcut can mint the owner's
// Activity session from a verified, linked administrator browser session; API keys never qualify.
import crypto from "node:crypto";
import { channelGateLogo, normalizeLogoColor } from "../config/appearance.js";
import { activityIcon } from "./activity-icons.js";
import express from "express";
import { getPublicUrl, getLogoColor } from "../config/settings.js";
import { getChannelEntry, getUser, setUser } from "../config/store.js";
import { licenseDefaultFacts, makeDefaultLicense, previewDefaultLicense } from "../gateway/default-license.ts";
import { onConfigChange } from "../config/change-events.js";
import { getSlackThread, slackThreadRootOwner, isSlackThreadEligible, isSlackThreadParticipant } from "../gateway/slack-threads.js";
import { pendingActivityTurns } from "../platforms/pending-activity.ts";
import { activityTurnProjection } from "../gateway/thread-turn-view.ts";
import { onThreadChanged } from "../gateway/thread-changes.js";
import { onActiveRunsChanged } from "../gateway/active-runs.js";
import { activityChannelName } from "../gateway/activity-names.ts";
import { conversationSurface, hasConversationSurface } from "../platforms/conversation-surface.ts";
import { isSlackTs } from "../platforms/thread-keys.ts";
import { isLoopbackHost, timingSafeEqualStr } from "./security.js";
import { readSubscriptionUsage } from "../gateway/subscription-usage.js";
import { activityPage } from "./activity-page.js";
import { callsViewAssets } from "./calls-view-assets.ts";
import { activityGroupOrder, activityGroupOrderVersion, validActivityGroupOrder, ACTIVITY_THEMES, activityTheme, ACTIVITY_GROUPINGS, activityGrouping,
  activityColumns, completeActivityColumnOrder, olderActivityColumns, validActivityColumnWidths, validActivityColumnHidden, activityColumnDevice, activityComments, normalizeActivityComment, ACTIVITY_COMMENT_LIMIT } from "./activity-order.js";
import { activityAccessPage } from "./activity-access-page.js";
import { installActivityPasskeys } from "./activity-passkeys.js";
import { createActivitySessionStore, ACTIVITY_SESSION_TTL_MS, ACTIVITY_PASSKEY_SESSION_TTL_MS } from "./activity-sessions.js";
import { ACTIVITY_APP_ICONS, activityAppCookie, activityAppSessionId, activityManifest } from "./activity-app.js";
import { activityPasskey } from "../config/activity-passkeys.js";
import { adminAccount, adminPasskeyById } from "../config/admin-accounts.js";
import { adminSession } from "./auth.js";
import { applyUserSettingsChange, userSettingsSnapshot, UserSettingsError } from "../gateway/user-settings.js";
import { registerActivityConnectionRoutes } from "./activity-connections.js";
import { registerActivityDirectConnectionRoutes } from "./activity-direct-connections.ts";
import { CALL_WORKLET_PATH, CALL_WORKLET_SOURCE } from "./call-overlay.js";
import { callManager as defaultCallManager } from "../gateway/voice/calls.js";
import { clearAttentionCounts } from "../gateway/automation-attention.ts";
import { automationAttention, automationChannels, checkedConversation, channelAutomations, automationRuns, deleteAutomation, automationBoard, updateAutomation, runAutomationNow, acknowledgeAutomation, setAutomationRoi, automationPreferences, automationPreferencesPatch, saveAutomationPreferences } from "../gateway/automations-view.js";
import { roiOverview, setSkillRoi, setDefaultRate } from "../gateway/roi-view.js";
import { PERSONAL_SKILLS_ID, channelSkillsView, personalSkillsView, saveSkillSelection, skillChannels, skillsConversation } from "../gateway/skills-view.js";
import { listCallHistory, readCallHistory } from "../gateway/voice/history.js";
import { linkedCallThreadUrl } from "../gateway/call-thread-links.ts";
import { conversationViewers } from "../gateway/dashboard-viewers.ts";
import { apiTokenChannels, apiTokenChannelView, createDashboardApiToken, revokeDashboardApiToken } from "../gateway/api-tokens-view.js";
import { ApiTokenError } from "../gateway/api-tokens.js";
import { getEmailAccountsEnabled, voiceCallsAvailable } from "../config/settings.js";
import { activityBoot, activityNav, activityPlatforms, admittedPages, feedPlatformFacts, legacyView, LEGACY_VIEWS, movedPagePath } from "./activity-boot.ts";
import { activityShell } from "./activity-shell.ts";
import { uiAssets } from "./ui-assets.ts";
import { epochGate, releaseEvents, releaseHeaders } from "./ui-headers.ts";
import { reservedPagePath } from "./ui-contract.ts";

import { platformOfConversation } from '../platforms/ids.js';
import { postDirectMessage } from '../platforms/notify.js';
import { DEFAULT_PLATFORM, capabilitiesFor, isPlatformId, platformLabel } from '../platforms/registry.js';
import { accountPlatform, personIdentities } from '../gateway/person-identities.ts';
import { accountBinding, activityAutomationPath, activityCallPath, bindingPlatform, callTarget as parseCallTarget, validActivityNext, ACTIVITY_CONNECTIONS_PATH } from './activity-launch.ts';
import { logEvent } from "../util/logger.js";
import { gatewayIndexesThreads, platformActivityThread, platformActivitySnapshot } from './activity-platforms.js';
import { activityThreadSettings } from './activity-thread-settings.ts';
import { activityChannels } from './activity-channels.ts';
import { activityDepartments } from './activity-departments.ts';
import { activityAttention } from "./activity-attention.ts";
import { activityConnectionInventory } from "../gateway/activity-connections.js";
import { loadComposioInventory } from "../gateway/composio-inventory.js";
import { listPlatformThreadsForUser, isPlatformThreadParticipant, platformThreadUrl, platformThreadIsLive } from '../gateway/platform-threads.js';
import { addConversationCounts, beyondCounts, countConversation, countedTotal, emptyConversationCounts, MAX_THREAD_INDEX_BOUND, threadIndexBound } from "../gateway/conversation-counts.ts";

// The list of a person's own conversations is the one a voice call and the direct-message
// conversation tools use (src/gateway/conversations.ts): one registered surface. Resolved per
// call: this module is loaded while the surface registry is still being built.
const activityThreadSnapshot = (...args) => conversationSurface(DEFAULT_PLATFORM).snapshot(...args);
// A chat system's conversation surface, or null when it has none.
const surfaceOf = (platform) => (hasConversationSurface(platform) ? conversationSurface(platform) : null);
// The default chat system's refresh key for its own per-account thread index; "" without one.
const nativeRefreshKey = (userId) => { const surface = surfaceOf(DEFAULT_PLATFORM); return typeof surface?.refreshKey === "function" ? surface.refreshKey(userId) : ""; };

export const ACTIVITY_GRANT_TTL_MS = 10 * 60_000;
export { ACTIVITY_SESSION_TTL_MS, ACTIVITY_PASSKEY_SESSION_TTL_MS } from "./activity-sessions.js";
const grants = new Map();
// Sessions persist in SQLite (activity-sessions.js) so a gateway restart signs nobody out.
const sessions = createActivitySessionStore();
const streams = new Set();
let configVersion = 0;
onConfigChange(() => {
  configVersion++;
  for (const stream of streams) stream.changed();
});
const token = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const hash = (value) => crypto.createHash("sha256").update(String(value || "")).digest("hex");
const cookieName = (id) => `cg_activity_${id}`;
const validToken = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
function baseFor(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password || !["", "/"].includes(url.pathname) || url.search || url.hash) return null;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) return null;
    return url;
  } catch { return null; }
}
// A refused private link is audited as `activity_link_refused` (reason, account once known, the
// kind of destination it carried; never the secret). Anyone can POST guesses, so each reason
// writes at most one row a minute and the next row counts the refusals it stood for.
export const ACTIVITY_LINK_REFUSAL_WINDOW_MS = 60_000;
const linkRefusals = new Map();
function noteLinkRefused(reason, fields, at) {
  const seen = linkRefusals.get(reason);
  if (seen && at - seen.at < ACTIVITY_LINK_REFUSAL_WINDOW_MS) { seen.suppressed++; return; }
  linkRefusals.set(reason, { at, suppressed: 0 });
  void logEvent("activity_link_refused", { reason, ...fields, ...(seen?.suppressed ? { suppressed: seen.suppressed } : {}) });
}
function destinationKind(next) {
  if (next === ACTIVITY_CONNECTIONS_PATH) return "connections";
  if (next.startsWith("/automations")) return "automation";
  return next.startsWith("?call=") ? "call" : "other";
}
function cap(map, max) { while (map.size >= max) map.delete(map.keys().next().value); }
function capOwner(map, ownerId, max) {
  const owned = [...map].filter(([, row]) => row.ownerId === ownerId);
  while (owned.length >= max) map.delete(owned.shift()[0]);
}
function prune(now) {
  for (const [key, row] of grants) if (row.expiresAt <= now) grants.delete(key);
  sessions.prune(now);
}

// A launch may carry ONE in-app destination, opened after the exchange: the dashboard with the
// voice-call overlay bound to a conversation (and optionally its thread) of any chat system, or one
// automation's tab on the Automations page (activity-launch.ts). Anything else is refused at mint
// time, so a grant can never redirect outside the session's own path.
export { activityAutomationPath, activityCallPath };

// The Slack web client's own thread route, which opens the thread pane in the browser without
// the workspace permalink's launch page. Every id is shape-checked; anything else yields null.
export function slackWebThreadUrl(teamId, channelId, threadTs) {
  if (!/^[TE][A-Z0-9_]{1,31}$/.test(String(teamId || "")) || !/^[CDG][A-Z0-9_]{1,31}$/.test(String(channelId || "")) || !isSlackTs(String(threadTs || ""))) return null;
  return `https://app.slack.com/client/${teamId}/${channelId}/thread/${channelId}-${threadTs}`;
}
/** @param {{baseUrl?: string, ownerId: string, teamId: string, now?: number, next?: string}} options */
export function createActivityGrantUrl({ baseUrl = getPublicUrl(), ownerId, teamId, now = Date.now(), next = "" } = {}) {
  const base = baseFor(baseUrl);
  if (!base || !ownerId || !teamId) return "";
  if (next && !validActivityNext(next)) return "";
  prune(now); capOwner(grants, String(ownerId), 20); cap(grants, 2000);
  const secret = token();
  grants.set(hash(secret), { ownerId: String(ownerId), teamId: String(teamId), origin: base.origin, expiresAt: now + ACTIVITY_GRANT_TTL_MS, ...(next ? { next } : {}) });
  // The fragment never travels in HTTP requests, proxy logs or a chat system's link-unfurl requests.
  return `${base.origin}/activity/open#${secret}`;
}

// What the running Activity router binds an account of a chat system to (set when it is created),
// so a private answer on any chat system (`/home`, `/dashboard`, `/call`, a reply's own buttons)
// can carry the person's sign-in link. "" while no router is mounted or that chat system is not
// connected: the caller then says Activity is unavailable.
let activityBindingFor = (_platform) => "";
/**
 * The sign-in link of ONE account: `userId` on `platform`. Refused ("") unless that account is on
 * record as an approved user (or an administrator) of exactly that chat system. Whoever asks must
 * already have verified that the person receiving the link IS this account, and must deliver it
 * where only they can read it.
 * @param {{ platform: string, userId: string, baseUrl?: string, now?: number, next?: string }} options
 */
export async function createAccountActivityUrl({ platform, userId, baseUrl = getPublicUrl(), now = Date.now(), next = "" } = {}) {
  if (!userId || typeof userId !== "string" || !isPlatformId(platform)) return "";
  const user = await getUser(userId).catch(() => null);
  if (!user || (!user.approved && !user.isAdmin) || accountPlatform(userId, user) !== platform) return "";
  let teamId = "";
  try { teamId = String(activityBindingFor(platform) || ""); } catch { teamId = ""; }
  return teamId ? createActivityGrantUrl({ baseUrl, ownerId: userId, teamId, now, next }) : "";
}

// `worklet` admits the call page's same-origin AudioWorklet module: a nonce cannot cover a
// worklet fetch, so that one page (and only it) also allows 'self' scripts.
function headers(res, nonce = "", { worklet = false } = {}) {
  res.set({ "Cache-Control": "no-store, max-age=0", Pragma: "no-cache", "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'${worklet ? " 'self'" : ""}; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data: https://logos.composio.dev https://assets.composio.dev; font-src 'self';` : ""} manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
}
// Outside /activity/ so installed Chrome opens a regular browser tab. This page
// grants nothing: the existing same-origin WebAuthn endpoints verify the passkey.
export function createActivityBrowserLoginHandler({ getBaseUrl = getPublicUrl } = {}) {
  return (req, res) => {
    headers(res);
    const base = baseFor(getBaseUrl());
    if (!base || String(req.headers.host || '').toLowerCase() !== base.host.toLowerCase()
      || (req.headers.origin && req.headers.origin !== base.origin)) return unavailable(res, 403);
    const page = activityAccessPage({ mode: 'browser-login' });
    headers(res, page.nonce);
    return res.type('html').send(page.html);
  };
}
function unavailable(res, status = 401) {
  return res.status(status).json({ error: "Activity is unavailable. Open a new dashboard link from your chat with the agent." });
}

async function latestMessageTs(client, channelId, root) {
  if (root.latest_reply) {
    if (typeof root.latest_reply !== "string" || !isSlackTs(root.latest_reply) || Number(root.latest_reply) < Number(root.ts)) throw new Error("Invalid latest reply");
    return root.latest_reply;
  }
  if (!(root.reply_count > 0)) return root.ts;
  // latest_reply is optional in Slack's documented response. Only that fallback needs a
  // transcript walk; require complete pagination before claiming to have the newest reply.
  let latest = root.ts, cursor;
  const seen = new Set();
  do {
    const page = await client.conversations.replies({ channel: channelId, ts: root.ts, limit: 100, ...(cursor ? { cursor } : {}) });
    if (page?.ok === false || !Array.isArray(page?.messages) || !page.messages.length) throw new Error("Thread messages unavailable");
    for (const message of page.messages) {
      if (typeof message.ts !== "string" || !isSlackTs(message.ts) || (message.thread_ts && message.thread_ts !== root.ts)) throw new Error("Invalid thread message");
      if (Number(message.ts) > Number(latest)) latest = message.ts;
    }
    cursor = page.response_metadata?.next_cursor?.trim();
    if ((page.has_more && !cursor) || (cursor && seen.has(cursor))) throw new Error("Incomplete thread pagination");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return latest;
}
function launchPage() {
  return activityAccessPage({ mode: "open" });
}

export function resetActivityStateForTests() {
  for (const stream of streams) stream.end();
  streams.clear(); grants.clear(); sessions.clear(); linkRefusals.clear();
}
// What a restart does to the router: the rows stay, the cache is gone.
export function forgetActivitySessionCacheForTests() {
  sessions.forgetCache();
}

// Dashboard timing: a Server-Timing header on every list response (visible in the browser's
// network panel) and one log line when a load is slow, so a slow deployment shows WHERE.
const SLOW_DASHBOARD_MS = 1000;
function timed(res, name, started, rows) {
  const ms = Math.round(performance.now() - started);
  res.set("Server-Timing", `${name};dur=${ms}`);
  if (ms >= SLOW_DASHBOARD_MS) console.warn(`[activity] slow ${name} load: ${ms} ms, ${rows ?? 0} rows`);
}

// The feed sends a window, not every thread a person ever had. Working/waiting threads,
// pinned threads and threads of pinned channels always come; the rest is grouped (open,
// completed, hidden), newest activity first, ACTIVITY_PAGE_SIZE per page. "Load more" raises a
// group's limit for this session; live pushes keep the same window. Counts cover everything.
export const ACTIVITY_PAGE_SIZE = 100;
// The feed's server search answers at most this many matches of each group.
export const ACTIVITY_SEARCH_LIMIT = 200;
const FEED_GROUPS = ["open", "done", "hidden"];
export const feedGroup = (row) => row.hidden ? "hidden" : row.status === "done" ? "done" : "open";
export function activityFeedWindow(all, limits = {}) {
  const lim = Object.fromEntries(FEED_GROUPS.map((g) => [g, Number.isSafeInteger(limits?.[g]) && limits[g] > 0 ? limits[g] : ACTIVITY_PAGE_SIZE]));
  // The one count the conversation service's lists also give the agent (gateway/conversation-counts.ts).
  const counts = emptyConversationCounts();
  const groups = { open: [], done: [], hidden: [] };
  for (const row of all) {
    countConversation(counts, row);
    groups[feedGroup(row)].push(row);
  }
  const always = (row) => !row.hidden && (row.status === "working" || row.status === "waiting" || row.pinned || row.channelPinned);
  const recent = (a, b) => (Number(b.lastMessageMs) || 0) - (Number(a.lastMessageMs) || 0);
  const completed = (a, b) => (Number(b.completedMs) || 0) - (Number(a.completedMs) || 0) || recent(a, b);
  const rows = [], more = {};
  for (const g of FEED_GROUPS) {
    const sorted = groups[g].sort(g === "done" ? completed : recent);
    let taken = 0;
    for (const row of sorted) {
      if (always(row)) rows.push(row);
      else if (taken < lim[g]) { rows.push(row); taken++; }
    }
    more[g] = sorted.filter((row) => !always(row)).length > lim[g];
  }
  return { rows, counts, more, limits: lim };
}

export function createActivityRouter({
  // The default chat system's live client and workspace; absent (or null) while it is not connected.
  getClient = /** @type {() => any} */ (() => null), getTeamId = /** @type {() => any} */ (() => ""), getBaseUrl = getPublicUrl, getBotIdentity = /** @type {() => any} */ (() => null),
  // The gateway's live connection to a chat system other than the default one, or null while it is down.
  connectionFor = /** @type {(platform: string) => any} */ ((platform) => { try { return conversationSurface(platform).connection(); } catch { return null; } }),
  identities = personIdentities,
  snapshot = activityThreadSnapshot, refreshKey = nativeRefreshKey, readSubscriptions = readSubscriptionUsage,
  now = Date.now, pollMs = 1000, accessRefreshMs = 15_000, maxStreams = 100, drainTimeoutMs = 30_000,
  calls = /** @type {object | null} */ (null), voiceAvailable = voiceCallsAvailable, incoming = /** @type {ReturnType<typeof incomingCalls> | null} */ (null),
  connectionServices = {},
  // The settings service the thread Settings panel is served by (a test hands over its own).
  settingsService = /** @type {any} */ (undefined),
  // The versioned dashboard release store (ui-assets.ts): the web app hands over its own.
  ui = /** @type {import("./ui-assets.ts").UiStore | null} */ (null),
  // The chat systems' declared capability facts (src/platforms/registry.js); a test hands over its own.
  capabilities = /** @type {(platform: string) => Record<string, any>} */ (capabilitiesFor),
} = {}) {
  const releases = ui || uiAssets();
  // The served release, or null when the anchor has none or it is refused: every view then falls
  // back to its legacy page.
  const releaseNow = () => { try { return releases.current(); } catch { return null; } };
  const callsFor = () => calls || defaultCallManager();
  const incomingFor = () => incoming || incomingCalls();
  if (!incoming) incomingFor().start();
  // Per signed-in account, as its last snapshot resolved the person: every account an
  // administrator linked (`ids`) and the one whose threads the default chat system indexes (`nativeId`).
  const people = new Map();
  const combinedRefreshKey = (ownerId) => JSON.stringify([refreshKey(people.get(ownerId)?.nativeId ?? ownerId), configVersion,
    ...(people.get(ownerId)?.ids || []).map(id => listPlatformThreadsForUser(id))]);
  // The gateway's live connection to one chat system, or null while it is down. The default
  // system's is this router's own client and workspace; every other one's is its conversation surface's.
  const live = (platform) => {
    if (platform === DEFAULT_PLATFORM) {
      const client = getClient(), teamId = client ? String(getTeamId() || "") : "", bot = getBotIdentity() || {};
      return client && teamId ? { client, workspaceId: teamId, botUserId: typeof bot.userId === "string" ? bot.userId : "" } : null;
    }
    if (!isPlatformId(platform)) return null;
    let connection = null;
    try { connection = connectionFor(platform); } catch { connection = null; }
    return connection?.client ? { client: connection.client, workspaceId: String(connection.workspaceId || ""), botUserId: String(connection.botUserId || "") } : null;
  };
  activityBindingFor = (platform) => { const connection = live(platform); return connection ? accountBinding(platform, connection.workspaceId) : ""; };
  const sessionPlatform = (session) => bindingPlatform(session?.teamId);
  const isNative = (session) => sessionPlatform(session) === DEFAULT_PLATFORM;
  // What a session is bound to when it is minted for an account without a launch grant (an admin
  // hand-off, an administrator passkey): that account's own chat system.
  const bindingOf = async (userId) => {
    const platform = accountPlatform(userId, await getUser(userId));
    return platform === DEFAULT_PLATFORM ? getTeamId() : accountBinding(platform);
  };
  const router = express.Router({ caseSensitive: true });
  // The default chat system's cached thread evidence (message links) for this router; null when
  // its surface keeps none.
  const reader = surfaceOf(DEFAULT_PLATFORM)?.threadReader?.() ?? null;
  router.use((req, res, next) => {
    // /activity itself is the existing administrator history page; it retains admin auth.
    if (req.path === "/") return next("router");
    headers(res);
    const base = baseFor(getBaseUrl());
    if (!base || String(req.headers.host || "").toLowerCase() !== base.host.toLowerCase()
      || (req.headers.origin && req.headers.origin !== base.origin)) return unavailable(res, 403);
    req.activityOrigin = base.origin;
    next();
  });
  // Settings carries a variable value (up to 16 KB) or an email account; everything else is tiny.
  // A ChatGPT call's WebRTC offer (SDP) is a few kilobytes and can pass 8 KB with many candidates.
  const smallJson = express.json({ limit: "8kb" }), settingsJson = express.json({ limit: "48kb" }), offerJson = express.json({ limit: "96kb" });
  router.use((req, res, next) => (req.method === "POST" && /^\/[^/]+\/api\/(?:settings|channels\/[^/]+|automations\/[^/]+\/[^/]+\/update)$/.test(req.path) ? settingsJson
    : req.method === "POST" && /^\/[^/]+\/call\/[^/]+\/offer$/.test(req.path) ? offerJson : smallJson)(req, res, next));
  // The release headers go only on a JSON answer to a request context() authorized (ui-headers.ts);
  // a tab running a revoked release is refused before any route runs. Its stream is told so by
  // the stream itself.
  router.use("/:id/api", releaseHeaders(releases, (req) => req.cgAuthorized === true));
  const gate = epochGate(releases);
  router.use("/:id", (req, res, next) => (req.path === "/stream" ? next() : gate(req, res, next)));
  const authorize = async (session) => {
    if (!session || session.expiresAt <= now() || session.origin !== baseFor(getBaseUrl())?.origin) throw Object.assign(new Error("Activity expired"), { status: 401 });
    const user = await getUser(session.ownerId);
    // The account must still be an approved user of the chat system the session names; a session
    // of the default system also still belongs to the connected workspace.
    const platform = sessionPlatform(session);
    if (!user || (!user.approved && !user.isAdmin) || !platform || accountPlatform(session.ownerId, user) !== platform
      || (platform === DEFAULT_PLATFORM && session.teamId !== getTeamId())) throw Object.assign(new Error("Activity access ended"), { status: 403 });
    if (session.credentialId) {
      const key = activityPasskey(session.credentialId);
      if (!key || key.owner_id !== session.ownerId || key.team_id !== session.teamId || key.origin !== session.origin) throw Object.assign(new Error("Activity passkey removed"), { status: 401 });
    }
    if (session.adminAuth) {
      const account = adminAccount(session.adminAuth.accountId);
      const key = session.adminAuth.credentialId ? adminPasskeyById(session.adminAuth.credentialId) : null;
      if (!account?.enabled || !account.userId || account.userId !== session.ownerId || account.authVersion !== session.adminAuth.authVersion
        || (session.adminAuth.credentialId && key?.accountId !== account.id)) throw Object.assign(new Error("Administrator access changed"), { status: 401 });
    }
    // A session needs its OWN chat system connected: nothing about the account can be proved
    // without it. Another chat system being down only hides that system's conversations.
    if (!live(platform)) throw Object.assign(new Error(`${platformLabel(platform)} disconnected`), { status: 403 });
    // The default chat system's client, for the thread index it serves: null while it is down.
    return getClient() || null;
  };
  // The session account's own chat system, as the conversation service and a call reach it.
  const homeOf = (session) => live(sessionPlatform(session));
  const personOf = (session) => { const home = homeOf(session); return { client: home?.client || null, userId: session.ownerId, workspaceId: session.teamId, botUserId: home?.botUserId || "" }; };
  // The Activity access rule of the session account on its own chat system.
  const homeAccess = (session, client) => conversationSurface(sessionPlatform(session))
    .access(isNative(session) ? client : homeOf(session)?.client ?? null, session.ownerId);
  // The person's account on the default chat system (the one whose threads slack-threads.js
  // indexes), with its live client: the session's own account, or — signed in from another chat
  // system — the account an administrator linked. Null when the person has none; `client` is
  // null while that system is down, and everything that needs it then fails closed.
  const nativeSide = async (session, client) => {
    if (isNative(session)) return { userId: session.ownerId, client, teamId: session.teamId };
    const linked = (await identities(session.ownerId)).find((identity) => identity.userId !== session.ownerId && identity.platform === DEFAULT_PLATFORM);
    if (!linked) return null;
    const teamId = client ? String(getTeamId() || "") : "";
    return client && teamId ? { userId: linked.userId, client, teamId } : { userId: linked.userId, client: null, teamId: "" };
  };
  // May the person open this conversation (and, given, that thread) right now? The one Activity
  // access rule, asked of the conversation's own chat system (its surface's `activityAccess`): on
  // the default chat system as the person's account there, through this router's client (`own`,
  // resolved by nativeSide unless the caller already holds it); on any other as whichever of
  // their accounts the surface finds linked. { allowed, ... }: the admitted account's facts, or a
  // refusal (`unavailable` when the chat system could not be asked).
  const conversationAccess = async (session, client, channelId, threadKey = "", own = undefined) => {
    const platform = platformOfConversation(channelId);
    const surface = hasConversationSurface(platform) ? conversationSurface(platform) : null;
    if (typeof surface?.activityAccess !== "function") return { allowed: false };
    const side = platform === DEFAULT_PLATFORM ? (own === undefined ? await nativeSide(session, client) : own) : null;
    return surface.activityAccess({ ownerId: session.ownerId, ...(side?.client ? { accountId: side.userId, client: side.client } : {}) }, channelId, threadKey);
  };
  // The default chat system's workspace id for the page's own conversation links; "" without one.
  const nativeTeam = (session) => isNative(session) ? session.teamId : (getClient() ? String(getTeamId() || "") : "");
  const denied = () => Object.assign(new Error("Thread denied"), { status: 403 });
  const sessionFor = (req) => {
    const session = sessions.get(req.params.id);
    const pair = String(req.headers.cookie || "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${cookieName(req.params.id)}=`));
    const secret = pair?.slice(pair.indexOf("=") + 1);
    return session && validToken(secret) && timingSafeEqualStr(hash(secret), session.cookieHash) ? session : null;
  };
  // Marks the request authorized while its latest check holds, for the release headers.
  const context = async (req) => {
    req.cgAuthorized = false;
    const session = sessionFor(req);
    if (!session || sessions.get(req.params.id) !== session) throw Object.assign(new Error("Activity session missing"), { status: 401 });
    const client = await authorize(session);
    req.cgAuthorized = true;
    return { session, client };
  };
  const issueSession = (res, identity, { redirect = false } = {}) => {
    const id = token(12), secret = token(); prune(now());
    sessions.capOwner(identity.ownerId, 10); sessions.capTotal(1000);
    // A passkey sign-in, or a hand-off from an admin dashboard session (itself earned by a passkey
    // or password plus Slack code), proved the person on this device: it lasts 30 days. A
    // launch from a chat link keeps the 12-hour life.
    const ttl = identity.credentialId || identity.adminAuth ? ACTIVITY_PASSKEY_SESSION_TTL_MS : ACTIVITY_SESSION_TTL_MS;
    const session = { ownerId: identity.ownerId, teamId: identity.teamId, origin: identity.origin,
      ...(identity.credentialId ? { credentialId: identity.credentialId } : {}),
      ...(identity.adminAuth ? { adminAuth: { ...identity.adminAuth } } : {}),
      cookieHash: hash(secret), csrf: token(), expiresAt: now() + ttl, createdAt: now() };
    sessions.set(id, session);
    const secure = new URL(identity.origin).protocol === "https:";
    res.append("Set-Cookie", `${cookieName(id)}=${secret}; HttpOnly; SameSite=Lax; Path=/activity/${id}; Max-Age=${ttl / 1000}${secure ? "; Secure" : ""}`);
    // The installed app's launcher resumes this session; it learns the id only, never the secret.
    res.append("Set-Cookie", activityAppCookie(id, { maxAgeSeconds: ttl / 1000, secure }));
    const next = validActivityNext(identity.next || "") ? identity.next : "";
    return redirect ? res.redirect(303, `/activity/${id}${next}`) : res.json({ url: `/activity/${id}${next}` });
  };
  const sendPage = (res, page) => { headers(res, page.nonce); return res.type("html").send(page.html); };
  router.get("/from-admin", async (req, res) => {
    // Strict cookies still travel between same-site sibling origins. Only a same-origin
    // navigation (or direct bookmark) may create a session and consume an owner's slot.
    const site = req.headers["sec-fetch-site"];
    if (site && !["same-origin", "none"].includes(site)) return unavailable(res, 403);
    if (req.headers.referer) {
      try { if (new URL(req.headers.referer).origin !== req.activityOrigin) return unavailable(res, 403); }
      catch { return unavailable(res, 403); }
    }
    const signedIn = adminSession(req);
    if (!signedIn || signedIn.bootstrap || !signedIn.account.userId) return res.redirect(303, "/activity/login");
    const identity = { ownerId: signedIn.account.userId, teamId: await bindingOf(signedIn.account.userId), origin: req.activityOrigin,
      expiresAt: now() + ACTIVITY_SESSION_TTL_MS, adminAuth: { accountId: signedIn.accountId, authVersion: signedIn.authVersion } };
    const before = configVersion;
    try {
      await authorize(identity);
      if (before !== configVersion || adminSession(req)?.token !== signedIn.token) return unavailable(res, 403);
      return issueSession(res, identity, { redirect: true });
    } catch (error) { return unavailable(res, error.status || 403); }
  });
  // A passkey added or removed is told to the owner in a direct message on the session account's
  // own chat system, addressed by the id the gateway knows them by (the chat system's connector
  // resolves an e-mail key to the resource name it recorded for them).
  const passkeyNotice = async (session, text) => postDirectMessage(homeOf(session)?.client ?? null, { userId: session.ownerId, text });
  installActivityPasskeys(router, { context, authorize, issueSession, sendPage, getTeamId, bindingOf, version: () => configVersion, now, notify: passkeyNotice });
  // A thread the person took part in and may open right now, from the index that holds its chat
  // system's threads: the gateway's own (any linked account) or the default system's (per account).
  const participatingThread = async (client, session, channelId, threadTs) => {
    if (gatewayIndexesThreads(platformOfConversation(channelId))) {
      const row = await platformActivityThread(session.ownerId, channelId, threadTs);
      if (!row) throw denied();
      return row;
    }
    const row = getSlackThread(channelId, threadTs);
    const own = await nativeSide(session, client);
    if (!own?.client || !row || !isSlackThreadParticipant(channelId, threadTs, own.userId) || !isSlackThreadEligible(row)) throw denied();
    if (!(await conversationAccess(session, client, channelId, threadTs, own)).allowed) throw denied();
    return row;
  };
  const recheckParticipant = async (req, client, session, channelId, threadTs) => {
    const version = configVersion;
    const row = await participatingThread(client, session, channelId, threadTs);
    await context(req);
    if (version !== configVersion) throw Object.assign(new Error("Thread access changed"), { status: 403 });
    return row;
  };
  // Write one Activity mark through the thread's chat system (its surface's setThreadState), for
  // the account the checks above admitted; false when that chat system keeps no marks.
  const writeThreadState = (userId, channelId, threadTs, state, value) => {
    const surface = surfaceOf(platformOfConversation(channelId));
    return typeof surface?.setThreadState === "function" && surface.setThreadState(userId, channelId, threadTs, state, value);
  };
  // A link to the conversation itself, built by its chat system's conversation surface where that
  // system declares conversation links; "" when it has none or cannot derive one. `browser` asks
  // for the web client where the system declares an app link and a web one.
  const conversationLink = async (channelId, { browser = false, workspaceId = "" } = {}) => {
    const platform = platformOfConversation(channelId), links = capabilities(platform).conversationLinks;
    if (!links || links === "none" || !hasConversationSurface(platform)) return "";
    const surface = conversationSurface(platform);
    if (typeof surface.channelLink !== "function") return "";
    try { return String(await surface.channelLink(live(platform)?.client ?? null, channelId, { browser: browser && links === "app-and-web", workspaceId }) || ""); }
    catch { return ""; }
  };
  // The conversation's open redirect (GET /:id/open-channel/:channelId) where a link exists, one
  // check per conversation per snapshot.
  const channelHrefs = (session, id) => {
    const known = new Map();
    return (channelId) => {
      if (!known.has(channelId)) known.set(channelId, conversationLink(channelId, { workspaceId: nativeTeam(session) })
        .then((link) => (link ? { channelHref: `/activity/${id}/open-channel/${encodeURIComponent(channelId)}` } : {})));
      return known.get(channelId);
    };
  };
  // A layout as the page that draws the feed reads it: the release's page knows every column,
  // the older server-rendered one (served while no release provides the feed) its own six.
  const pageColumns = (layout) => (releaseNow()?.manifest.activity.pages.some((page) => page.view === "activity") ? layout : olderActivityColumns(layout));
  // `search`: the feed's server search (GET /api/threads/search) — the same snapshot with the words
  // applied to every thread of the indexes before their bound, so a thread past it is found.
  const browserSnapshot = async (client, session, id, { search = "" } = {}) => {
    // Each index lists at least THREAD_INDEX_BOUND threads; "Load more" past that raises it.
    const bound = threadIndexBound(Math.max(0, ...FEED_GROUPS.map((g) => Number(session.feedLimits?.[g]) || 0)));
    const user = await getUser(session.ownerId);
    const pins = new Set(Array.isArray(user?.activityPinnedThreads) ? user.activityPinnedThreads : []);
    const channelPins = new Set(Array.isArray(user?.activityPinnedChannels) ? user.activityPinnedChannels : []);
    const comments = activityComments(user?.activityComments);
    const own = await nativeSide(session, client);
    const pinnedChannels = [];
    const channelHref = channelHrefs(session, id);
    let pinsUnavailable = false;
    for (const channelId of channelPins) {
      if (typeof channelId !== "string") continue;
      const checked = await conversationAccess(session, client, channelId, "", own);
      if (!checked.allowed) { pinsUnavailable ||= Boolean(checked.unavailable); continue; }
      const entry = checked.entry ?? await getChannelEntry(channelId);
      if (entry) pinnedChannels.push({ channelId, channelName: await activityChannelName({ ...entry, channelId }),
        platformLabel: platformLabel(platformOfConversation(channelId)), ...(await channelHref(channelId)) });
    }
    // The default chat system's threads are listed for the person's account there, only while
    // that system is connected: an account that cannot be checked right now lists nothing and
    // the snapshot says so. A person with no account there has none to list.
    const data = own?.client ? await snapshot(own.client, own.userId, { filter: "all-statuses", pageSize: bound, bound, includeHidden: true,
      ...(search ? { search } : {}), pinnedThreads: [...pins], pinnedChannels: pinnedChannels.map((entry) => entry.channelId) }, { backgroundRootReads: true })
      : { rows: [], total: 0, unavailable: Boolean(own), truncated: false };
    people.set(session.ownerId, { nativeId: own?.userId || "", ids: (await identities(session.ownerId)).map((identity) => identity.userId) });
    const external = await platformActivitySnapshot(session.ownerId, { bound, search });
    data.rows.push(...external.rows);
    const turnProjection = activityTurnProjection(await pendingActivityTurns(external.rows));
    const all = data.rows.map((row) => ({ platform: row.platform || DEFAULT_PLATFORM, channelId: row.channel_id, threadTs: row.thread_ts,
        hidden: row.hidden_ms > 0, dismissed: row.dismissed_ms > 0, canComplete: row.canComplete ?? row.starter_id === own?.userId,
        pinned: pins.has(JSON.stringify([row.channel_id, row.thread_ts])), channelPinned: channelPins.has(row.channel_id),
        comment: Object.hasOwn(comments, JSON.stringify([row.channel_id, row.thread_ts])) ? comments[JSON.stringify([row.channel_id, row.thread_ts])] : "",
        title: row.title, lastUserMessage: typeof row.last_user_text === "string" ? row.last_user_text : "",
        channelName: row.channelName, status: row.status, lastMessageMs: row.last_message_ms,
        completedMs: row.status === "done" ? Math.max(0, row.done_ms || 0, row.root_done ? row.root_reaction_ms || 0 : 0) : 0,
        ...(Number.isSafeInteger(row.working_since_ms) ? { workingSinceMs: row.working_since_ms } : {}),
        ...turnProjection(row.channel_id, row.thread_ts, row.activityUserId || own?.userId || session.ownerId, row.status),
        // Only a conversation and thread a call can be bound to offers the row's Call link.
        ...(parseCallTarget(row.channel_id, row.thread_ts)?.threadTs ? { call: true } : {}),
        url: `/activity/${id}/open/${encodeURIComponent(row.channel_id)}/${encodeURIComponent(row.thread_ts)}` }));
    const page = activityFeedWindow(all, search ? { open: ACTIVITY_SEARCH_LIMIT, done: ACTIVITY_SEARCH_LIMIT, hidden: ACTIVITY_SEARCH_LIMIT } : session.feedLimits);
    // The threads past an index's bound: counted into the true totals, and the feed says how many
    // each group has that are not loaded (`beyond`), so the page can say the list was cut.
    const left = addConversationCounts(beyondCounts(data.beyond), beyondCounts(external.beyond));
    const counts = addConversationCounts(page.counts, left);
    const beyond = { open: left.open, done: left.done, hidden: left.hidden };
    const more = Object.fromEntries(FEED_GROUPS.map((g) => [g, Boolean(page.more[g] || beyond[g] > 0)]));
    // API v2: each row says what its chat system offers (activity-boot.ts feedPlatformFacts).
    for (const row of page.rows) Object.assign(row, feedPlatformFacts(row.platform, capabilities), await channelHref(row.channelId));
    return {
      rows: page.rows, counts, more, limits: page.limits, beyond, ...(search ? { search } : {}),
      pinnedChannels, unavailable: Boolean(data.unavailable || pinsUnavailable || external.unavailable), truncated: Boolean(data.truncated || external.truncated),
      total: countedTotal(counts), updatedAt: now(),
      groupBy: activityGrouping(user?.activityGroupBy), groupByVersion: activityGroupOrderVersion(user?.activityGroupByVersion),
      groupOrder: activityGroupOrder(user?.activityGroupOrder), groupOrderVersion: activityGroupOrderVersion(user?.activityGroupOrderVersion),
      columns: pageColumns(activityColumns(user?.activityColumns)), columnsVersion: activityGroupOrderVersion(user?.activityColumnsVersion),
      // Touch screens keep their own layout; until one is saved they start from the desktop one.
      columnsTouch: user?.activityColumnsTouch ? pageColumns(activityColumns(user.activityColumnsTouch)) : null,
      columnsTouchVersion: activityGroupOrderVersion(user?.activityColumnsTouchVersion),
    };
  };
  router.get("/open", (_req, res) => {
    const page = launchPage(); headers(res, page.nonce); res.type("html").send(page.html);
  });
  router.post("/exchange", async (req, res) => {
    // Every refusal leaves one audit row naming the reason (and the account, once the link is
    // known), never the link's secret or its hash, so a "link expired" report can be diagnosed.
    const refuse = (status, reason, grant = null, extra = {}) => {
      noteLinkRefused(reason, { author: grant?.ownerId || "", status, ...(grant?.next ? { destination: destinationKind(grant.next) } : {}), ...extra }, now());
      return unavailable(res, status);
    };
    if (req.headers.origin !== req.activityOrigin || !validToken(req.body?.token)) return refuse(403, "request");
    const key = hash(req.body.token), known = grants.get(key);
    prune(now());
    const grant = grants.get(key);
    // Unknown: never minted here, evicted by newer links, or minted before a gateway restart
    // (links live in memory only).
    if (!grant) return refuse(410, known ? "expired" : "unknown", known);
    if (grant.origin !== req.activityOrigin) return refuse(403, "origin", grant);
    const version = configVersion;
    try {
      await authorize(grant);
      // A link may be reopened during its ORIGINAL ten-minute lifetime. Recheck after the
      // asynchronous admission check so expiry, pruning or eviction cannot mint a session.
      if (grants.get(key) !== grant || grant.expiresAt <= now()) return refuse(410, "expired", grant);
      if (version !== configVersion) return refuse(403, "changed", grant);
      return issueSession(res, grant);
    } catch (error) { return refuse(error.status || 403, "access", grant, { detail: String(error?.message || "").slice(0, 80) }); }
  });
  // The agent's display name comes from the bot's own Slack profile, so every install shows
  // its own name. Cached per bot user; a slow or failing lookup never delays the page.
  let agentCache = { key: "", name: "", at: 0 };
  const agentName = async (client) => {
    const identity = getBotIdentity() || {};
    const userId = typeof identity.userId === "string" ? identity.userId : "";
    const handle = typeof identity.handle === "string" ? identity.handle : "";
    const key = `${userId}:${handle}`;
    if (agentCache.key === key && agentCache.name && now() - agentCache.at < 60 * 60_000) return agentCache.name;
    let name = handle;
    if (userId && typeof client?.users?.info === "function") {
      let timer;
      try {
        const info = await Promise.race([client.users.info({ user: userId }),
          new Promise((resolve) => { timer = setTimeout(() => resolve(null), 1500); })]);
        const profile = info?.user?.profile || {};
        name = profile.display_name || profile.real_name || info?.user?.real_name || handle;
      } catch { /* fall back to the handle */ } finally { clearTimeout(timer); }
    }
    name = String(name || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
    if (name) agentCache = { key, name, at: now() };
    return name;
  };
  // The server feature gates of this session, evaluated now (ui-contract.ts PAGE_REQUIREMENTS).
  const featuresOf = async (session) => ({ voiceCalls: voiceAvailable() === true, emailAccounts: getEmailAccountsEnabled() === true,
    admin: (await getUser(session.ownerId))?.isAdmin === true });
  // A page's path below /activity/<id>/ ("" for the dashboard's home).
  const pagePathOf = (req) => req.path.split("/").slice(2).join("/").replace(/\/$/, "");
  const notFound = (res) => res.status(404).json({ error: "There is no such page." });
  const bootFor = async (req, { session, client, release, view, features, pagePath = "", callTarget = null }) => {
    const user = await getUser(session.ownerId);
    return activityBoot({
      release, base: `/activity/${encodeURIComponent(req.params.id)}`, view, features,
      theme: activityTheme(user?.activityTheme), agent: await agentName(client).catch(() => ""), logoColor: getLogoColor(),
      sub: { connections: pagePath.startsWith("settings/connections"), connectionsNew: pagePath === "settings/connections/new", emailPage: pagePath === "settings/email" },
      platforms: activityPlatforms((await identities(session.ownerId)).map((identity) => identity.platform), capabilities),
      callTarget, prefs: automationPreferences(user),
    });
  };
  // `?call=<channel>[&thread=<ts>]` opens the voice-call overlay bound to that conversation.
  const launchTarget = (req, view, voiceCalls) => {
    const launch = view === "activity" && voiceCalls && typeof req.query?.call === "string" ? callTarget({ query: { channel: req.query.call, thread: req.query.thread } }) : null;
    return launch?.channelId ? launch : null;
  };
  // Every dashboard page. A path a page of the served release claims, and this session is
  // admitted to (its `requires` gates, re-evaluated on every request), gets the release shell;
  // a legacy view the release does not provide gets its server-rendered page, with the same
  // navigation; a reserved or unknown path is a 404.
  const serveDashboard = async (req, res) => {
    const pagePath = pagePathOf(req);
    if (reservedPagePath(pagePath)) return notFound(res);
    const release = releaseNow();
    const claimed = release?.manifest.activity.pages.find((page) => page.paths.includes(pagePath));
    const view = legacyView(pagePath);
    if (!claimed && !view) return notFound(res);
    try {
      const { session, client } = await context(req);
      const features = await featuresOf(session);
      const admitted = admittedPages(release, features);
      const page = claimed && admitted.includes(claimed) ? claimed : null;
      // A page that moved inside the release: the link's own `#…` travels with the redirect.
      const moved = movedPagePath(pagePath, admitted);
      if (moved !== undefined) return res.redirect(302, `/activity/${encodeURIComponent(req.params.id)}/${moved}`);
      if (!page && !view) return notFound(res);
      if (page) {
        const boot = await bootFor(req, { session, client, release, view: page.view, features, pagePath, callTarget: launchTarget(req, page.view, features.voiceCalls) });
        await context(req);
        const shell = activityShell({ origin: req.activityOrigin, release, page, boot: { ...boot, base: `/activity/${encodeURIComponent(req.params.id)}`, csrf: session.csrf } });
        headers(res);
        res.set("Content-Security-Policy", shell.csp);
        return res.type("html").send(shell.html);
      }
      const agent = await agentName(client).catch(() => "");
      const theme = activityTheme((await getUser(session.ownerId))?.activityTheme);
      const voiceCalls = features.voiceCalls;
      const launch = launchTarget(req, view, voiceCalls);
      const base = `/activity/${encodeURIComponent(req.params.id)}`;
      const legacyPage = activityPage({ sessionId: req.params.id, csrf: session.csrf, agent, theme, teamId: nativeTeam(session), view, voiceCalls,
        emailPage: pagePath === "settings/email", connectionsPage: pagePath.startsWith("settings/connections"), connectionsNew: pagePath === "settings/connections/new", callTarget: launch,
        nav: activityNav(base, admitted, view) });
      headers(res, legacyPage.nonce, { worklet: voiceCalls && view === "activity" }); return res.type("html").send(legacyPage.html);
    } catch (error) { return sendPage(res.status(error.status || 401), activityAccessPage({ mode: "login" })); }
  };
  // ── Voice calls (gateway/voice/calls.js) ─────────────────────────────────────
  // The page and every call route live under the session path so its cookie travels. A call is
  // admitted by the same rule as the Dashboard button (channel authorization + membership), and
  // the manager re-checks the caller on every audio chunk and on hang-up.
  // A call may start unbound (the voice then offers the caller's conversations); a thread needs
  // its conversation. Anything malformed is refused rather than guessed.
  // The conversation may be on any chat system a call can be bound to (activity-launch.ts).
  const callTarget = (req) => parseCallTarget(String(req.query?.channel || req.body?.channelId || ""), String(req.query?.thread || req.body?.threadTs || ""));
  // The token is read from the X-CG-CSRF header and nowhere else. A query string lands in access
  // logs, browser history and Referer headers, and a header is also something a cross-site form
  // or link can never set. The call panel's page-hide notice — once a sendBeacon, which cannot
  // carry a header — is a keepalive fetch for that reason (src/web/call-overlay.js).
  const csrfOk = (req, session) => req.headers.origin === req.activityOrigin
    && timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf);
  // Settings' red badges (activity-attention.ts) keep the counts these pages' own reads find.
  const attention = activityAttention({ context, access: homeAccess, unavailable });
  const ownInventory = connectionServices.inventory || activityConnectionInventory;
  registerActivityConnectionRoutes(router, { context, csrfOk, services: { ...connectionServices,
    inventory: async (input) => attention.noteOwn(input, await ownInventory(input)) } });
  registerActivityDirectConnectionRoutes(router, { context, csrfOk });
  // Older links to the standalone call page land on the dashboard with the overlay instead.
  router.get("/:id/call", async (req, res) => {
    try {
      await context(req);
      const target = callTarget(req);
      if (!target) return unavailable(res, 400);
      return res.redirect(303, `/activity/${encodeURIComponent(req.params.id)}${activityCallPath(target.channelId, target.threadTs)}`);
    } catch (error) { return sendPage(res.status(error.status || 401), activityAccessPage({ mode: "login" })); }
  });
  router.get("/:id/api/devices", async (req, res) => {
    try { const { session } = await context(req); return res.json({ devices: incomingFor().listDevices(session.ownerId) }); }
    catch (e) { return unavailable(res, e.status || 403); }
  });
  router.post("/:id/api/devices", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      return res.json(incomingFor().registerDevice(session.ownerId, req.body || {}));
    } catch (e) { return res.status(e.status || 400).json({ error: e.status === 401 || e.status === 403 ? "Activity is unavailable." : e.message }); }
  });
  router.delete("/:id/api/devices/:deviceId", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      return res.json(incomingFor().removeDevice(session.ownerId, req.params.deviceId));
    } catch (e) { return unavailable(res, e.status || 403); }
  });
  router.get("/:id/api/incoming-calls", async (req, res) => {
    try {
      const { session } = await context(req);
      const rows = getIncomingCallList(session.ownerId);
      return res.json({ calls: rows });
    } catch (e) { return unavailable(res, e.status || 403); }
  });
  router.delete("/:id/api/incoming-calls/:invitationId", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      return res.json(incomingFor().cancel(session.ownerId, req.params.invitationId));
    } catch (e) { return unavailable(res, e.status || 403); }
  });
  router.post("/:id/call/accept", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      // The caller is the session account, reached through its own chat system.
      const caller = personOf(session);
      const call = await incomingFor().accept(session.ownerId, req.body?.token, (target, reason) => callsFor().start({
        ownerId: session.ownerId, channelId: target.channelId, threadTs: target.threadTs, openingReason: reason, client: caller.client,
        teamId: session.teamId, botUserId: caller.botUserId }));
      return res.json(call);
    } catch (e) { return res.status(e.status || 503).json({ error: "The call invitation is unavailable or could not connect." }); }
  });
  router.post("/:id/call/decline", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      return res.json(await incomingFor().decline(session.ownerId, req.body?.token));
    } catch (e) { return res.status(e.status || 404).json({ error: "The call invitation is unavailable." }); }
  });
  router.post("/:id/call/start", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      const target = callTarget(req);
      if (!target) return res.status(400).json({ error: "That conversation reference is malformed." });
      // The caller is the session account, reached through its own chat system; the manager admits
      // the conversation through the conversation service for that account (or the one an
      // administrator linked on the conversation's chat system).
      const caller = personOf(session);
      // `webrtc: true` = this browser can carry a ChatGPT (GPT-Live) call; the manager picks the
      // caller's provider and, for ChatGPT, waits for the offer below.
      const call = await callsFor().start({ ownerId: session.ownerId, channelId: target.channelId, threadTs: target.threadTs, client: caller.client, teamId: session.teamId, botUserId: caller.botUserId, webrtc: req.body?.webrtc === true });
      await context(req);
      return res.json(call);
    } catch (error) {
      if (error.status === 401 || error.status === 403) return unavailable(res, error.status);
      return res.status(error.status || 503).json({ error: error.message || "The call could not start." });
    }
  });
  router.get("/:id/call/:callId/events", async (req, res) => {
    let session;
    try { ({ session } = await context(req)); } catch (error) { return unavailable(res, error.status || 403); }
    // Subscribe before the headers go out: an unknown or foreign call is a plain 404, and the
    // snapshot the subscription delivers synchronously waits until the stream is open.
    let unsubscribe, open = false;
    const pending = [];
    const write = (event) => {
      if (res.destroyed) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      if (event.type === "ended") res.end();
    };
    try {
      unsubscribe = callsFor().subscribe(req.params.callId, session.ownerId, (event) => { if (open) write(event); else pending.push(event); });
    } catch (error) { return unavailable(res, error.status || 404); }
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
    res.flushHeaders(); res.write("retry: 1000\n\n");
    open = true;
    for (const event of pending.splice(0)) write(event);
    const keepalive = setInterval(() => { if (!res.destroyed) res.write(": ping\n\n"); }, 15_000);
    res.on("close", () => { clearInterval(keepalive); unsubscribe?.(); });
  });
  router.post("/:id/call/:callId/audio", express.raw({ type: "application/octet-stream", limit: "64kb" }), async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "audio body missing" });
      const accepted = callsFor().audio(req.params.callId, session.ownerId, req.body);
      return res.json({ ok: true, accepted });
    } catch (error) { return unavailable(res, error.status || 404); }
  });
  // ChatGPT calls: the browser's WebRTC offer in, OpenAI's answer out. The gateway creates the call
  // with its ChatGPT sign-in, so no credential ever reaches the browser.
  router.post("/:id/call/:callId/offer", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      const sdp = typeof req.body?.sdp === "string" ? req.body.sdp : "";
      if (!sdp) return res.status(400).json({ error: "The call offer is missing." });
      return res.json(await callsFor().offer(req.params.callId, session.ownerId, sdp));
    } catch (error) {
      if (error.status === 401 || error.status === 403) return unavailable(res, error.status);
      return res.status(error.status || 502).json({ error: error.message || "The call could not connect." });
    }
  });
  // ChatGPT calls send no audio through the gateway; the browser says it is still there.
  router.post("/:id/call/:callId/alive", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      const calls = callsFor();
      return res.json({ ok: typeof calls.heartbeat === "function" ? calls.heartbeat(req.params.callId, session.ownerId) : false });
    } catch (error) { return unavailable(res, error.status || 404); }
  });
  // The panel's Unmute button on a call the caller muted by voice (gateway/voice/mute-words.ts).
  router.post("/:id/call/:callId/unmute", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      const calls = callsFor();
      if (typeof calls.unmute !== "function") return res.status(404).json({ error: "This gateway cannot unmute calls." });
      return res.json({ ok: true, ...calls.unmute(req.params.callId, session.ownerId) });
    } catch (error) { return unavailable(res, error.status || 404); }
  });
  router.post("/:id/call/:callId/switch", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      const target = callTarget(req);
      if (!target?.channelId) return res.status(400).json({ error: "Choose a valid conversation for the call." });
      return res.json(await callsFor().switchConversation(req.params.callId, session.ownerId, target));
    } catch (error) {
      return res.status(error.status || 503).json({ error: error.message || "The call could not switch conversations." });
    }
  });
  router.post("/:id/call/:callId/end", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      // `grace=1` is the browser's pagehide beacon: a phone locking its screen or an app going to
      // the background fires it like a closing tab, so the call is only ended if nothing resumes.
      const calls = callsFor();
      if (req.query?.grace === "1" && typeof calls.suspend === "function") return res.json({ ok: calls.suspend(req.params.callId, session.ownerId) });
      const ended = await calls.end(req.params.callId, session.ownerId, "the caller hung up");
      return res.json({ ok: ended });
    } catch (error) { return unavailable(res, error.status || 404); }
  });
  // One installable app: a stable manifest, icons and launcher under /activity/. Registered
  // ahead of "/:id" so these names are never read as session ids.
  router.get("/manifest.webmanifest", async (_req, res) => {
    const agent = await agentName(getClient()).catch(() => "");
    res.set("Cache-Control", "no-store");
    res.type("application/manifest+json").send(JSON.stringify(activityManifest({ agent, color: getLogoColor() })));
  });
  for (const [route, file] of Object.entries(ACTIVITY_APP_ICONS)) router.get(`/${route}`, (req, res) => {
    const color = req.query.color === undefined ? getLogoColor() : (typeof req.query.color === "string" ? normalizeLogoColor("#" + req.query.color) : null);
    if (!color) return res.status(400).end();
    res.set("Cache-Control", req.query.color === undefined ? "no-cache" : "public, max-age=31536000, immutable");
    res.type("png").send(activityIcon(file, color));
  });
  router.get("/icon.svg", (req, res) => {
    const color = req.query.color === undefined ? getLogoColor() : (typeof req.query.color === "string" ? normalizeLogoColor("#" + req.query.color) : null);
    if (!color) return res.status(400).end();
    res.set("Cache-Control", req.query.color === undefined ? "no-cache" : "public, max-age=31536000, immutable");
    res.type("svg").send(channelGateLogo(color));
  });
  router.get("/assets/calls/:revision.js", (req, res) => {
    const script = callsViewAssets.script(req.params.revision);
    if (script === undefined) return res.status(404).end();
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.type("application/javascript").send(script);
  });
  router.get(CALL_WORKLET_PATH.replace(/^\/activity/, ""), (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600");
    res.type("application/javascript").send(CALL_WORKLET_SOURCE);
  });
  router.get('/app/session', async (req, res) => {
    const id = activityAppSessionId(req.headers.cookie), session = id && sessions.get(id);
    const before = configVersion;
    try {
      await authorize(session);
      if (before !== configVersion || sessions.get(id) !== session) return unavailable(res);
      // This reveals only a destination. Its path-scoped HttpOnly session cookie is
      // still mandatory on the dashboard; the launcher cookie alone grants no access.
      return res.json({ url: `/activity/${id}` });
    } catch { return unavailable(res); }
  });
  router.get("/app", (req, res) => {
    const id = activityAppSessionId(req.headers.cookie), session = id && sessions.get(id);
    if (session && session.expiresAt > now() && session.origin === req.activityOrigin) return res.redirect(303, `/activity/${id}`);
    return res.redirect(303, "/activity/login");
  });
  // The legacy views' own paths; every other page path reaches the same resolver through the
  // generic route registered last.
  for (const path of new Set(LEGACY_VIEWS.flatMap((entry) => entry.paths))) router.get(path ? `/:id/${path}` : "/:id", serveDashboard);
  // What a release page is told about its session (activity-boot.ts), re-read between two checks of
  // the session. The CSRF token is only ever in the shell's own data block.
  router.get("/:id/api/boot", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const release = releaseNow(), features = await featuresOf(session);
      const requested = typeof req.query.view === "string" ? req.query.view : "";
      const known = new Set([...LEGACY_VIEWS.map((entry) => entry.view), ...admittedPages(release, features).map((page) => page.view)]);
      const boot = await bootFor(req, { session, client, release, view: known.has(requested) ? requested : "", features });
      await context(req);
      return res.json(boot);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // One thread's Settings panel: what the thread runs on, through the settings layer. The page
  // supplies its own checks and nothing else (activity-thread-settings.ts): this session, the
  // conversation as the account the person holds on its chat system, their part in the thread.
  router.use("/:id/api/conversations/:channelId", activityThreadSettings({
    context, csrfOk, unavailable, thread: recheckParticipant,
    conversation: async (session, client, channelId) => checkedConversation(await homeAccess(session, client), session.ownerId, channelId),
  }, settingsService));
  // Channels: one conversation's setup (activity-channels.ts). The page supplies its own checks
  // and nothing else: this session, and the conversation as the account the person holds on its
  // chat system. Every rule about who may change what is the settings layer's and the stores'.
  router.use("/:id/api/channels", activityChannels({
    context, csrfOk, unavailable, access: homeAccess,
    conversation: (access, ownerId, channelId) => checkedConversation(access, ownerId, channelId),
  }, { service: settingsService, inventory: async (input) => attention.noteChannel(input.id, await loadComposioInventory(input)) }));
  // Departments the person manages: their skills (activity-departments.ts). The page supplies its
  // session checks; who may choose a department's skills is src/gateway/departments.ts's rule.
  router.use("/:id/api/departments", activityDepartments({ context, csrfOk, unavailable }));
  // Settings' red badges: what needs the person in their own settings and in the conversations
  // they may set up (activity-attention.ts), counted only from what those pages already show them.
  router.use("/:id/api/settings/attention", attention.router);
  // Skills: the same access rule as Automations, re-derived from the session owner on every
  // request; a channel id from the browser only narrows what that access already allows.
  router.get("/:id/api/skills", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const channels = await skillChannels(await homeAccess(session, client), session.ownerId);
      await context(req);
      return res.json({ channels });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.get("/:id/api/skills/:channelId", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const access = await homeAccess(session, client);
      // A conversation is read as the account that opened it (the viewer's own on another chat system).
      const opened = req.params.channelId === PERSONAL_SKILLS_ID ? null : await skillsConversation(access, session.ownerId, req.params.channelId);
      const data = opened ? await channelSkillsView(opened.access, opened.userId, opened.entry)
        : await personalSkillsView(session.ownerId, access.user?.isAdmin === true);
      await context(req);
      return res.json(data);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/skills/:channelId", async (req, res) => {
    let session, client;
    try {
      ({ session, client } = await context(req));
      if (!csrfOk(req, session)) return unavailable(res, 403);
    } catch (error) { return unavailable(res, error.status || 403); }
    try {
      const access = await homeAccess(session, client);
      const result = await saveSkillSelection(access, session.ownerId, req.params.channelId, req.body?.selected, {
        authorize: async () => { const current = await context(req); if (current.session !== session) throw Object.assign(new Error("Activity session changed"), { status: 401 }); },
      });
      const changed = result.added.length + result.removed.length;
      return res.json({ added: result.added, removed: result.removed, notice: changed ? "Skills saved. They apply to the next run." : "No skill changes." });
    } catch (error) {
      if (error.userFacing) return res.status(error.status || 400).json({ error: error.message });
      return unavailable(res, error.status === 401 || error.status === 403 ? error.status : 503);
    }
  });
  // Automations: every request re-derives access from the session owner; channel and schedule
  // ids from the browser only ever narrow what that access already allows.
  router.get("/:id/api/automations", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const started = performance.now();
      const data = await automationChannels(await homeAccess(session, client), session.ownerId);
      await context(req);
      timed(res, "automations", started, data.length);
      return res.json({ channels: data });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // The health board: every automation the viewer may see, with its verdict and fix steps.
  router.get("/:id/api/automations/board", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const access = await homeAccess(session, client);
      const board = await automationBoard(access, session.ownerId, { days: Number(req.query.days) || 7, botName: await agentName(client).catch(() => ""), teamId: nativeTeam(session) });
      await context(req);
      return res.json(board);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // The menu's red badge: how many automations need this viewer's attention (the board's own
  // count, cached a minute). Registered before /api/automations/:channelId, which would take it.
  router.get("/:id/api/automations/attention", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const attention = await automationAttention(await homeAccess(session, client), session.ownerId);
      await context(req);
      return res.json({ attention });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // The ROI page: automations, API sources and skills in the same scope as the board.
  router.get("/:id/api/automations/roi", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const access = await homeAccess(session, client);
      const overview = await roiOverview(access, session.ownerId, { days: Number(req.query.days) || 30 });
      await context(req);
      return res.json(overview);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // The viewer's own Automations and ROI day ranges, kept on their user record (boot `prefs`).
  // Only the session owner's record is written, and only the two validated fields.
  router.post("/:id/api/automations/preferences", async (req, res) => {
    try {
      const { session } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      automationPreferencesPatch(req.body);
      await context(req);
      return res.json(await saveAutomationPreferences(session.ownerId, req.body));
    } catch (error) {
      if (error.userFacing) return res.status(error.status || 400).json({ error: error.message });
      return unavailable(res, error.status || 503);
    }
  });
  // Organization-wide ROI inputs (a skill's, the default hourly rate): admins only.
  for (const [name, handler] of [["skill", setSkillRoi], ["default", setDefaultRate]]) {
    router.post(`/:id/api/automations/roi/${name}`, async (req, res) => {
      try {
        const { session, client } = await context(req);
        if (!csrfOk(req, session)) return unavailable(res, 403);
        const access = await homeAccess(session, client);
        await context(req);
        return res.json(await handler(access, session.ownerId, req.body || {}));
      } catch (error) {
        if (error.userFacing) return res.status(error.status || 400).json({ error: error.message });
        return unavailable(res, error.status || 503);
      }
    });
  }
  router.get("/:id/api/automations/:channelId", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const access = await homeAccess(session, client);
      const opened = await checkedConversation(access, session.ownerId, req.params.channelId);
      const automations = channelAutomations(opened.access, opened.userId, opened.entry);
      await context(req);
      return res.json({ automations });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.get("/:id/api/automations/:channelId/:scheduleId/runs", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const access = await homeAccess(session, client);
      const opened = await checkedConversation(access, session.ownerId, req.params.channelId);
      const runs = automationRuns(opened.access, opened.entry, String(req.params.scheduleId).slice(0, 64), opened.userId);
      await context(req);
      return res.json({ runs });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // Edit / pause / resume, and Run now: only the creator, an admin, or the DM's owner (an
  // automation runs as its creator). Validation errors are shown to the person; access errors are not.
  for (const [action, handler] of [
    ["update", (access, ownerId, entry, id, req) => updateAutomation(access, ownerId, entry, id, req.body || {}).then((schedule) => ({ ok: true, enabled: schedule.enabled !== false }))],
    ["run", (access, ownerId, entry, id) => runAutomationNow(access, ownerId, entry, id)],
    ["acknowledge", (access, ownerId, entry, id, req) => acknowledgeAutomation(access, ownerId, entry, id, req.body || {})],
    ["roi", (access, ownerId, entry, id, req) => setAutomationRoi(access, ownerId, entry, id, req.body || {})],
  ]) {
    router.post(`/:id/api/automations/:channelId/:scheduleId/${action}`, async (req, res) => {
      try {
        const { session, client } = await context(req);
        if (!csrfOk(req, session)) return unavailable(res, 403);
        const access = await homeAccess(session, client);
        const opened = await checkedConversation(access, session.ownerId, req.params.channelId);
        await context(req);
        const result = await handler(opened.access, opened.userId, opened.entry, String(req.params.scheduleId).slice(0, 64), req);
        clearAttentionCounts(); // the menu's badge follows the change at once
        return res.json(result);
      } catch (error) {
        if (error.userFacing) return res.status(error.status || 400).json({ error: error.message });
        return unavailable(res, error.status || 503);
      }
    });
  }
  router.post("/:id/api/automations/:channelId/:scheduleId/delete", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      const access = await homeAccess(session, client);
      const opened = await checkedConversation(access, session.ownerId, req.params.channelId);
      await context(req);
      const ok = deleteAutomation(opened.access, opened.userId, opened.entry, String(req.params.scheduleId).slice(0, 64));
      clearAttentionCounts();
      return res.json({ ok });
    } catch (error) { return unavailable(res, error.status || 503); }
  });

  // Settings → API tokens: the same access rule as Automations, re-derived from the session owner
  // on every request. A minted value is in exactly one response body (no-store) and nowhere else.
  router.get("/:id/api/api-tokens", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const channels = await apiTokenChannels(await homeAccess(session, client), session.ownerId);
      await context(req);
      return res.json({ channels });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.get("/:id/api/api-tokens/:channelId", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const data = await apiTokenChannelView(await homeAccess(session, client), session.ownerId, req.params.channelId);
      await context(req);
      return res.json(data);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/api-tokens/:channelId", async (req, res) => {
    let session, client;
    try {
      ({ session, client } = await context(req));
      if (!csrfOk(req, session)) return unavailable(res, 403);
    } catch (error) { return unavailable(res, error.status || 403); }
    try {
      const minted = await createDashboardApiToken(await homeAccess(session, client), session.ownerId, req.params.channelId, req.body?.name, {
        authorize: async () => { const current = await context(req); if (current.session !== session) throw Object.assign(new Error("Activity session changed"), { status: 401 }); },
      });
      res.set("Cache-Control", "no-store");
      return res.json(minted);
    } catch (error) {
      if (error instanceof ApiTokenError) return res.status(error.status).json({ error: error.message });
      return unavailable(res, error.status === 401 || error.status === 403 ? error.status : 503);
    }
  });
  router.post("/:id/api/api-tokens/:channelId/:tokenId/revoke", async (req, res) => {
    let session, client;
    try {
      ({ session, client } = await context(req));
      if (!csrfOk(req, session)) return unavailable(res, 403);
    } catch (error) { return unavailable(res, error.status || 403); }
    try {
      const token = await revokeDashboardApiToken(await homeAccess(session, client), session.ownerId, req.params.channelId, req.params.tokenId, {
        authorize: async () => { const current = await context(req); if (current.session !== session) throw Object.assign(new Error("Activity session changed"), { status: 401 }); },
      });
      return res.json({ token });
    } catch (error) {
      if (error instanceof ApiTokenError) return res.status(error.status).json({ error: error.message });
      return unavailable(res, error.status === 401 || error.status === 403 ? error.status : 503);
    }
  });

  router.get("/:id/api/calls", async (req, res) => {
    try {
      const { session } = await context(req);
      let before = null;
      if (req.query.before !== undefined) {
        if (typeof req.query.before !== "string" || req.query.before.length > 512) return unavailable(res, 400);
        try { before = JSON.parse(Buffer.from(req.query.before, "base64url").toString("utf8")); } catch { return unavailable(res, 400); }
        if (!before || !Number.isSafeInteger(before.startedMs) || before.startedMs < 0 || typeof before.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(before.id)) return unavailable(res, 400);
      }
      return res.json(listCallHistory(session.ownerId, session.teamId, { before }));
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.get("/:id/api/calls/:callId", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const call = readCallHistory(req.params.callId, session.ownerId, session.teamId);
      if (!call) return unavailable(res, 404);
      // The receipt proves the caller visited each thread, not that they may open it today:
      // project current channel access so a thread they lost is shown, but never as a link.
      // A thread on another chat system is opened as the account the caller holds there
      // (gateway/call-thread-links.ts); without one, or while it cannot be checked, it is no link.
      // A session of another chat system decides every thread that way, its own system's included.
      const access = isNative(session) ? await homeAccess(session, client) : null;
      const who = access ? await conversationViewers(access, session.ownerId) : null;
      const threads = await Promise.all(call.threads.map(async (thread) => {
        let accessible = false;
        try {
          const entry = await getChannelEntry(thread.channelId);
          accessible = who?.own(thread) ? Boolean(entry && await access.allows({ ...entry, channelId: thread.channelId }, thread.threadTs))
            : Boolean(await linkedCallThreadUrl(personOf(session), thread));
        } catch { accessible = false; }
        return { ...thread, accessible };
      }));
      await context(req); // the session may have ended during the access lookups
      return res.json({ ...call, threads });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // Calls can visit threads started by the bot or another member. The receipt proves the
  // caller visited it; current channel access is checked again before resolving any permalink.
  // The link opens the Slack web client's thread route (a new browser tab), not the workspace
  // permalink, which stops on Slack's "Redirecting… / Launching" page. The permalink lookup and
  // its validation stay as the proof that Slack still serves this message to the bot.
  router.get("/:id/calls/:callId/thread/:index", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const call = readCallHistory(req.params.callId, session.ownerId, session.teamId);
      const index = Number(req.params.index);
      const thread = Number.isSafeInteger(index) && index >= 0 ? call?.threads[index] : null;
      if (!thread) return unavailable(res, 404);
      if (!isNative(session) || !(await conversationViewers(await homeAccess(session, client), session.ownerId)).own(thread)) {
        // Another chat system (or a session of one): the thread's own stored link, for the account
        // the caller holds on the thread's chat system.
        const version = configVersion;
        const target = await linkedCallThreadUrl(personOf(session), thread);
        if (!target) return unavailable(res, 403);
        await context(req);
        if (version !== configVersion) return unavailable(res, 403);
        return res.redirect(303, target);
      }
      const check = async () => {
        const entry = await getChannelEntry(thread.channelId);
        const access = await homeAccess(session, client);
        if (!entry || !await access.allows({ ...entry, channelId: thread.channelId }, thread.threadTs)) throw Object.assign(new Error("Thread denied"), { status: 403 });
      };
      const version = configVersion;
      await check();
      if (!reader) return unavailable(res, 404);
      const link = await reader.permalink(client, thread.channelId, thread.messageTs || thread.threadTs);
      const target = new URL(link.permalink);
      if (target.protocol !== "https:" || target.username || target.password || !target.hostname.endsWith(".slack.com") || !target.pathname.startsWith("/archives/")) return unavailable(res, 403);
      const web = slackWebThreadUrl(session.teamId, thread.channelId, thread.threadTs);
      if (!web) return unavailable(res, 403);
      await check(); await context(req);
      if (version !== configVersion) return unavailable(res, 403);
      return res.redirect(303, web);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // The viewer's OWN settings, masked. Secret values never leave the process (write-only).
  router.get("/:id/api/settings", async (req, res) => {
    try {
      const { session } = await context(req);
      const data = await userSettingsSnapshot(session.ownerId);
      await context(req); // Revocation while the snapshot awaited cannot publish it.
      return res.json(data);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/settings", async (req, res) => {
    let session;
    try {
      ({ session } = await context(req));
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
    } catch (error) { return unavailable(res, error.status || 403); }
    try {
      // Only the authenticated owner is ever changed; caller-supplied owners or roles are ignored.
      // `authorize` re-checks this exact session after slow work (DNS, mail logins), before writing.
      const result = await applyUserSettingsChange(session.ownerId, req.body || {}, {
        authorize: async () => { const current = await context(req); if (current.session !== session) throw Object.assign(new Error("Activity session changed"), { status: 401 }); },
      });
      return res.json({ notice: result.notice, settings: await userSettingsSnapshot(session.ownerId) });
    } catch (error) {
      if (error instanceof UserSettingsError) return res.status(error.status).json({ error: error.message, field: error.field });
      return unavailable(res, error.status === 401 || error.status === 403 ? error.status : 503);
    }
  });
  router.get("/:id/api/subscriptions", async (req, res) => {
    try {
      const { session } = await context(req);
      const version = configVersion;
      const data = await readSubscriptions();
      // Usage is organization-wide, intentionally visible to admitted dashboard viewers. Keep
      // login material inside the canonical reader, and recheck access after provider latency.
      const current = await context(req);
      if (current.session !== session || version !== configVersion) return unavailable(res, 503);
      // An organization administrator also sees which license is the default and where each one is
      // hard-coded, and may change the default. Re-read live: a demoted admin loses both at once.
      if ((await getUser(session.ownerId))?.isAdmin !== true) return res.json(data);
      const defaults = await licenseDefaultFacts();
      return res.json({ ...data, canManageDefaults: true, subscriptions: data.subscriptions.map((row) => ({ ...row, defaults: defaults.licenses[row.provider] || null })) });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // What Make default would move, for the confirmation before it. The same administrator check as
  // the change itself, re-read live; the count is published only while this session still holds.
  router.get("/:id/api/subscriptions/:engine/default-preview", async (req, res) => {
    let session;
    try {
      ({ session } = await context(req));
      if ((await getUser(session.ownerId))?.isAdmin !== true) return res.status(403).json({ error: "Only an organization administrator can change the default license." });
    } catch (error) { return unavailable(res, error.status || 403); }
    try {
      const preview = await previewDefaultLicense(String(req.params.engine || ""));
      const current = await context(req);
      if (current.session !== session) return unavailable(res, 401);
      if ((await getUser(session.ownerId))?.isAdmin !== true) return res.status(403).json({ error: "Only an organization administrator can change the default license." });
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, ...preview });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/subscriptions/:engine/default", async (req, res) => {
    let session;
    try {
      ({ session } = await context(req));
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      if ((await getUser(session.ownerId))?.isAdmin !== true) return res.status(403).json({ error: "Only an organization administrator can change the default license." });
    } catch (error) { return unavailable(res, error.status || 403); }
    try {
      const result = await makeDefaultLicense(String(req.params.engine || ""), { author: session.ownerId });
      return res.json({ ok: true, engine: result.engine, previous: result.previous, threadsMoving: result.threadsMoving });
    } catch (error) {
      if (error?.statusCode >= 400 && error.statusCode < 500) return res.status(error.statusCode).json({ error: error.message });
      return unavailable(res, 503);
    }
  });
  router.get("/:id/api/threads", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const version = configVersion, started = performance.now();
      const data = await browserSnapshot(client, session, req.params.id);
      await context(req); // A disable/expiry while the snapshot awaited membership cannot publish it.
      if (version !== configVersion) return unavailable(res, 503);
      timed(res, "threads", started, data.rows?.length);
      return res.json(data);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // The feed's search over EVERY thread of the person's indexes, not only the loaded window: the
  // newest ACTIVITY_SEARCH_LIMIT matches of each group, with the counts of all matches.
  router.get("/:id/api/threads/search", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const search = String(req.query?.q ?? "").trim().slice(0, 200);
      if (!search) return res.status(400).json({ error: "Say what to search for." });
      const version = configVersion, started = performance.now();
      const data = await browserSnapshot(client, session, req.params.id, { search });
      await context(req);
      if (version !== configVersion) return unavailable(res, 503);
      timed(res, "threads-search", started, data.rows?.length);
      return res.json(data);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/threads/more", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const group = req.body?.group;
      if (!FEED_GROUPS.includes(group)) return res.status(400).json({ error: "Unknown group" });
      const current = session.feedLimits?.[group] || ACTIVITY_PAGE_SIZE;
      // Past the indexes' bound "Load more" raises the bound too (browserSnapshot), up to its maximum.
      session.feedLimits = { ...session.feedLimits, [group]: Math.min(current + ACTIVITY_PAGE_SIZE, MAX_THREAD_INDEX_BOUND) };
      const version = configVersion;
      const data = await browserSnapshot(client, session, req.params.id);
      await context(req);
      if (version !== configVersion) return unavailable(res, 503);
      for (const stream of streams) if (stream.id === req.params.id) stream.changed(); // keep live pushes on the new window
      return res.json(data);
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/history", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      // Only the default chat system can keep history beyond the gateway's own index (its
      // surface's discoverHistory), read for the person's account there while it is connected.
      const own = await nativeSide(session, client);
      const discover = surfaceOf(DEFAULT_PLATFORM)?.discoverHistory;
      const history = typeof discover !== "function" ? { scanned: 0, moreHistory: false, incomplete: false }
        : own?.client ? await discover(own.client, own.userId, { beforeWrite: async () => { await context(req); } })
        : { scanned: 0, moreHistory: false, incomplete: Boolean(own) };
      await context(req);
      const version = configVersion;
      const data = await browserSnapshot(client, session, req.params.id);
      await context(req);
      if (version !== configVersion) return unavailable(res, 503);
      return res.json({ ...data, history: { scanned: history.scanned, moreHistory: history.moreHistory, unavailable: history.incomplete } });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.get("/:id/open/:channelId/:threadTs", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const row = await participatingThread(client, session, req.params.channelId, req.params.threadTs);
      if (gatewayIndexesThreads(platformOfConversation(req.params.channelId))) {
        const target = platformThreadUrl(row);
        if (!target) return unavailable(res, 404);
        await recheckParticipant(req, client, session, req.params.channelId, req.params.threadTs);
        return res.redirect(303, target);
      }
      // Resolve the latest reply at click time. The index's millisecond activity date loses
      // Slack's microsecond precision and is not a message identifier. Root metadata usually
      // supplies latest_reply; only its absence on a nonempty thread requires pagination.
      // participatingThread admitted the person's account there, through its live client.
      const own = await nativeSide(session, client);
      if (!own?.client) return unavailable(res, 403);
      const page = await own.client.conversations.replies({ channel: req.params.channelId, ts: req.params.threadTs, limit: 1 });
      const root = page?.ok !== false && page?.messages?.find((message) => message.ts === req.params.threadTs);
      if (slackThreadRootOwner(req.params.channelId, root) !== getSlackThread(req.params.channelId, req.params.threadTs)?.starter_id) return unavailable(res, 403);
      const latest = await latestMessageTs(own.client, req.params.channelId, root);
      if (!reader) return unavailable(res, 404);
      const link = await reader.permalink(own.client, req.params.channelId, latest);
      const target = new URL(link.permalink);
      if (target.protocol !== "https:" || target.username || target.password || !target.hostname.endsWith(".slack.com") || !target.pathname.startsWith("/archives/")) return unavailable(res, 403);
      const app = new URL("slack://channel");
      app.searchParams.set("team", own.teamId);
      app.searchParams.set("id", req.params.channelId);
      app.searchParams.set("message", latest);
      app.searchParams.set("thread_ts", req.params.threadTs);
      // The browser alternative opens the Slack web client's thread route directly. The
      // workspace permalink validated above stops on Slack's "Redirecting… / Launching" page
      // with one more "open this link in your browser" step.
      const web = req.query.browser === "1" ? slackWebThreadUrl(own.teamId, req.params.channelId, req.params.threadTs) : null;
      if (req.query.browser === "1" && !web) return unavailable(res, 403);
      await recheckParticipant(req, client, session, req.params.channelId, req.params.threadTs);
      return res.redirect(303, web || app.toString());
    } catch (error) { return unavailable(res, error.status || 403); }
  });
  // A conversation itself, opened in its chat system: the person may open it right now, its chat
  // system's surface builds the link (?browser=1 asks for the web client where the system has an
  // app link too), and the session is checked again before the redirect. 404 when the person may
  // not open the conversation or its chat system gives no link to it.
  router.get("/:id/open-channel/:channelId", async (req, res) => {
    try {
      const { session, client } = await context(req);
      const version = configVersion, channelId = req.params.channelId;
      if (!(await conversationAccess(session, client, channelId)).allowed) return unavailable(res, 404);
      const link = await conversationLink(channelId, { browser: req.query.browser === "1", workspaceId: nativeTeam(session) });
      if (!link) return unavailable(res, 404);
      await context(req);
      if (version !== configVersion) return unavailable(res, 403);
      return res.redirect(303, link);
    } catch (error) { return unavailable(res, error.status || 403); }
  });
  // Hide changes only the authenticated viewer's membership; it never completes work.
  router.post("/:id/api/hide", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (!csrfOk(req, session)) return unavailable(res, 403);
      const { channelId, threadTs, hidden } = req.body || {};
      if (typeof channelId !== "string" || typeof threadTs !== 'string' || !threadTs || typeof hidden !== "boolean") return unavailable(res, 400);
      const row = await recheckParticipant(req, client, session, channelId, threadTs);
      // The viewer's account the mark belongs to: the one the gateway's index admitted, or the
      // person's account on a chat system that indexes its threads per account.
      const account = gatewayIndexesThreads(platformOfConversation(channelId)) ? row.activityUserId : (await nativeSide(session, client))?.userId || "";
      if (!writeThreadState(account, channelId, threadTs, "hidden", hidden)) return unavailable(res, 403);
      return res.json({ ok: true });
    } catch (error) { return unavailable(res, error.status || 403); }
  });
  router.post("/:id/api/pin", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const { channelId, threadTs, pinned } = req.body || {};
      if (typeof channelId !== "string" || typeof threadTs !== "string" || typeof pinned !== "boolean") return unavailable(res, 400);
      await recheckParticipant(req, client, session, channelId, threadTs);
      const key = JSON.stringify([channelId, threadTs]);
      await setUser(session.ownerId, (current) => {
        const pins = new Set(Array.isArray(current?.activityPinnedThreads) ? current.activityPinnedThreads : []);
        if (pinned) pins.add(key); else pins.delete(key);
        return { activityPinnedThreads: [...pins] };
      });
      return res.json({ ok: true });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // A private note on one of the viewer's own conversations. Only the owner can read or write it;
  // an empty comment removes it, and the oldest notes give way past the per-viewer limit.
  router.post("/:id/api/comment", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const { channelId, threadTs } = req.body || {};
      const comment = normalizeActivityComment(req.body?.comment);
      if (typeof channelId !== "string" || typeof threadTs !== "string" || comment === null) return unavailable(res, 400);
      await recheckParticipant(req, client, session, channelId, threadTs);
      const key = JSON.stringify([channelId, threadTs]);
      await setUser(session.ownerId, (current) => {
        const comments = activityComments(current?.activityComments);
        delete comments[key];
        if (comment) comments[key] = comment; // Re-inserted last: the most recently edited survive.
        const keys = Object.keys(comments);
        for (const old of keys.slice(0, Math.max(0, keys.length - ACTIVITY_COMMENT_LIMIT))) delete comments[old];
        return { activityComments: comments };
      });
      return res.json({ comment });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/channel-pin", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const { channelId, pinned } = req.body || {};
      if (typeof channelId !== "string" || !/^(?:[A-Z0-9_]{1,32}|gchat:spaces\/[A-Za-z0-9_-]+|teams:[^\s]{1,2000})$/.test(channelId) || typeof pinned !== "boolean") return unavailable(res, 400);
      const version = configVersion;
      if (!(await conversationAccess(session, client, channelId)).allowed) return unavailable(res, 403);
      await context(req);
      if (version !== configVersion) return unavailable(res, 403);
      await setUser(session.ownerId, (current) => {
        const pins = new Set(Array.isArray(current?.activityPinnedChannels) ? current.activityPinnedChannels : []);
        if (pinned) pins.add(channelId); else pins.delete(channelId);
        return { activityPinnedChannels: [...pins] };
      });
      return res.json({ ok: true });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/group-order", async (req, res) => {
    try {
      const { session } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const order = req.body?.groupOrder;
      if (!validActivityGroupOrder(order)) return unavailable(res, 400);
      await context(req);
      // Only the authenticated viewer's display preference can be changed. Never accept a
      // caller-supplied owner or merge arbitrary request fields into the user record.
      const user = await setUser(session.ownerId, (current) => ({ activityGroupOrder: [...order],
        activityGroupOrderVersion: activityGroupOrderVersion(current?.activityGroupOrderVersion) + 1 }));
      return res.json({ groupOrder: user.activityGroupOrder, groupOrderVersion: user.activityGroupOrderVersion });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/columns", async (req, res) => {
    try {
      const { session } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const { order, widths, hidden = [], device: requested } = req.body || {};
      // The older page (and a tab opened before a column was added) posts its own six columns: the
      // stored order is completed with the ones it lacks, and the answer is in the set it posted.
      const complete = completeActivityColumnOrder(order);
      if (!complete || !validActivityColumnWidths(widths) || !validActivityColumnHidden(hidden)
        || (requested !== undefined && activityColumnDevice(requested) !== requested)) return unavailable(res, 400);
      await context(req);
      const device = activityColumnDevice(requested);
      const field = device === "touch" ? "activityColumnsTouch" : "activityColumns", versionField = field + "Version";
      // The viewer's own display preference only; copied field by field, never merged from the body.
      const user = await setUser(session.ownerId, (current) => ({
        [field]: { order: completeActivityColumnOrder(order, activityColumns(current?.[field]).order), widths: Object.fromEntries(Object.entries(widths)), hidden: [...hidden] },
        [versionField]: activityGroupOrderVersion(current?.[versionField]) + 1 }));
      const saved = activityColumns(user[field]);
      return res.json({ device, columns: order.length === complete.length ? saved : olderActivityColumns(saved), columnsVersion: user[versionField] });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/group-by", async (req, res) => {
    try {
      const { session } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const groupBy = req.body?.groupBy;
      if (!ACTIVITY_GROUPINGS.includes(groupBy)) return unavailable(res, 400);
      await context(req);
      const user = await setUser(session.ownerId, (current) => ({ activityGroupBy: groupBy,
        activityGroupByVersion: activityGroupOrderVersion(current?.activityGroupByVersion) + 1 }));
      return res.json({ groupBy: user.activityGroupBy, groupByVersion: user.activityGroupByVersion });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  router.post("/:id/api/theme", async (req, res) => {
    try {
      const { session } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const theme = req.body?.theme;
      if (!ACTIVITY_THEMES.includes(theme)) return unavailable(res, 400);
      await context(req);
      // The viewer's own display preference only; never a caller-supplied owner or field.
      const user = await setUser(session.ownerId, () => ({ activityTheme: theme }));
      return res.json({ theme: activityTheme(user?.activityTheme) });
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // Bulk completion over the viewer's own open threads, gateway-wide or in one channel. The
  // target set is always derived on the server; a supplied owner or thread list is ignored.
  const externalCompletable = (row) => row.canComplete && !row.hidden_ms && !(row.status === 'done' && row.dismissed_ms > 0);
  // A channel card's Close all never closes what the viewer pinned: a pinned thread, or every
  // thread of a pinned channel, sits in the Pinned section and stays open. Pins are re-read here,
  // so a pin made after the confirmation opened is honored.
  const pinnedKeep = async (ownerId) => {
    const user = await getUser(ownerId);
    const pins = new Set(Array.isArray(user?.activityPinnedThreads) ? user.activityPinnedThreads : []);
    const channelPins = new Set(Array.isArray(user?.activityPinnedChannels) ? user.activityPinnedChannels : []);
    return (row) => channelPins.has(row.channel_id) || pins.has(JSON.stringify([row.channel_id, row.thread_ts]));
  };
  const completeOwnedThreads = async (req, client, session, channelId) => {
    const keep = channelId === undefined ? undefined : await pinnedKeep(session.ownerId);
    // Every write revalidates this exact session and the current owned-thread policy after
    // asynchronous Slack root/membership reads.
    const own = await nativeSide(session, client);
    const native = surfaceOf(DEFAULT_PLATFORM);
    const result = own?.client && typeof native?.markAllDone === "function" ? await native.markAllDone(own.client, own.userId, {
      beforeWrite: async () => { await context(req); }, channelId, keep,
    }) : { marked: 0, skipped: 0, failed: 0 };
    const external = await platformActivitySnapshot(session.ownerId);
    for (const row of external.rows) {
      if (channelId !== undefined && row.channel_id !== channelId || keep?.(row)) continue;
      if (!externalCompletable(row)) { result.skipped++; continue; }
      try {
        const checked = await recheckParticipant(req, client, session, row.channel_id, row.thread_ts);
        if (!checked.canComplete) { result.skipped++; continue; }
        if (writeThreadState(checked.activityUserId, row.channel_id, row.thread_ts, "done", true)) result.marked++;
        else result.skipped++;
      } catch (error) {
        if (error.status === 401 || error.status === 403) throw error;
        result.failed++;
      }
    }
    return result;
  };
  router.post("/:id/api/completion-all", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      if (req.body?.confirmed !== true) return unavailable(res, 400);
      return res.json(await completeOwnedThreads(req, client, session));
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  // One channel card's "Close all": `preview` counts the threads it would mark done so the
  // confirmation can name the number; `confirmed` marks them, through the same checks as above.
  router.post("/:id/api/completion-channel", async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const { channelId, preview, confirmed } = req.body || {};
      if (typeof channelId !== "string" || !channelId || channelId.length > 256 || (preview === true) === (confirmed === true)) return unavailable(res, 400);
      if (preview === true) {
        const keep = await pinnedKeep(session.ownerId);
        const external = await platformActivitySnapshot(session.ownerId);
        const own = await nativeSide(session, client);
        const native = surfaceOf(DEFAULT_PLATFORM);
        const count = (own?.client && typeof native?.openOwnedCount === "function" ? native.openOwnedCount(own.userId, { channelId, keep }) : 0)
          + external.rows.filter((row) => row.channel_id === channelId && externalCompletable(row) && !keep(row)).length;
        return res.json({ count });
      }
      return res.json(await completeOwnedThreads(req, client, session, channelId));
    } catch (error) { return unavailable(res, error.status || 503); }
  });
  for (const operation of ["completion", "later"]) router.post(`/:id/api/${operation}`, async (req, res) => {
    try {
      const { session, client } = await context(req);
      if (req.headers.origin !== req.activityOrigin || !timingSafeEqualStr(String(req.headers["x-cg-csrf"] || ""), session.csrf)) return unavailable(res, 403);
      const { channelId, threadTs } = req.body || {};
      const value = req.body?.[operation === "later" ? "later" : "done"];
      if (typeof channelId !== "string" || typeof threadTs !== "string" || typeof value !== "boolean") return unavailable(res, 400);
      const row = await participatingThread(client, session, channelId, threadTs);
      // A running thread cannot be done; the person marks it done after the work stops.
      // Whether it runs is its chat system's answer (the surface's isLive), else the gateway's index.
      const platform = platformOfConversation(channelId), surface = surfaceOf(platform);
      if (operation === "completion" && value && (typeof surface?.isLive === "function" ? surface.isLive(channelId, threadTs) : platformThreadIsLive(channelId, threadTs))) {
        return res.status(409).json({ error: "still running", running: true });
      }
      const state = operation === "later" ? "later" : "done";
      // The gateway's own index says whether the admitted account started the thread.
      if (gatewayIndexesThreads(platform)) {
        if (!row.canComplete) return unavailable(res, 403);
        const checked = await recheckParticipant(req, client, session, channelId, threadTs);
        if (!checked.canComplete) return unavailable(res, 403);
        if (!writeThreadState(checked.activityUserId, channelId, threadTs, state, value)) return unavailable(res, 403);
        return res.json({ ok: true });
      }
      // participatingThread admitted the person's account on this thread's chat system, which
      // indexes threads per account: the chat system itself confirms that account started it.
      const own = await nativeSide(session, client);
      if (!own?.client || typeof surface?.threadStarter !== "function") return unavailable(res, 403);
      if (await surface.threadStarter(own.client, channelId, threadTs) !== own.userId) return unavailable(res, 403);
      await recheckParticipant(req, client, session, channelId, threadTs);
      if (!writeThreadState(own.userId, channelId, threadTs, state, value)) return unavailable(res, 403);
      // The decision is durable; what the chat system shows for it (Slack's ✅/🕒 reaction) is
      // decoration. Answer now and let it catch up (it serializes and retries on its own).
      surface.afterDone?.(own.client, channelId, threadTs).catch(() => {});
      return res.json({ ok: true });
    } catch (error) { return unavailable(res, error.status || 403); }
  });
  router.get("/:id/stream", async (req, res) => {
    let initial;
    try { initial = await context(req); } catch (error) { return unavailable(res, error.status || 403); }
    if (streams.size >= maxStreams || [...streams].filter((stream) => stream.id === req.params.id).length >= 2
      || [...streams].filter((stream) => stream.ownerId === initial.session.ownerId).length >= 3) return unavailable(res, 429);
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
    res.flushHeaders(); res.write("retry: 2000\n\n");
    let closed = false, sending = false, dirty = false, lastKey, lastAccess = 0, queued, timer, unthread, unruns, release, grace, stopRelease;
    const queue = () => { if (!closed && !queued) queued = setTimeout(() => { queued = null; void send(); }, 25); };
    // Every way a stream stops (client gone, drain timeout, access ended, test reset) goes through
    // here once: a stalled client never fires 'close' after res.end(), so the poll timer, the
    // subscriptions and the stream slot must be released now, not when the socket finally dies.
    // A client that stopped reading can never take the end either, so a drain timeout destroys the
    // socket, and any other end gets drainTimeoutMs to complete before the socket is destroyed.
    const finish = (last = "", { destroy = false } = {}) => {
      if (closed) return;
      closed = true;
      clearInterval(timer); clearTimeout(queued); queued = null;
      unthread?.(); unruns?.(); stopRelease?.(); streams.delete(stream); release?.();
      if (res.destroyed) return;
      if (destroy) { res.destroy(); return; }
      if (!res.writableEnded) { if (last) res.write(last); res.end(); }
      if (!res.writableFinished) {
        grace = setTimeout(() => { if (!res.writableFinished) res.destroy(); }, drainTimeoutMs);
        grace.unref?.();
      }
    };
    const stream = { id: req.params.id, ownerId: initial.session.ownerId, end: () => finish(), changed: queue };
    streams.add(stream);
    const endAccess = () => finish('event: access-ended\ndata: {}\n\n');
    // A false `write` only means the socket buffer is full (any snapshot above the stream's
    // high-water mark trips it on a healthy connection): wait for the buffer to drain rather
    // than closing, which would make the browser reconnect and refetch the same snapshot forever.
    const drained = () => new Promise((resolve) => {
      if (closed || res.destroyed) return resolve(false);
      const settle = (ok) => { release = null; clearTimeout(limit); res.off("drain", onDrain); res.off("close", onClose); resolve(ok); };
      const onDrain = () => settle(true), onClose = () => settle(false);
      const limit = setTimeout(() => settle(false), drainTimeoutMs);
      release = () => settle(false);
      res.on("drain", onDrain); res.on("close", onClose);
    });
    const send = async () => {
      dirty = true;
      if (sending || closed) return;
      sending = true;
      try {
        while (dirty && !closed) {
          dirty = false;
          const current = await context(req), version = configVersion, key = combinedRefreshKey(initial.session.ownerId);
          const data = await browserSnapshot(current.client, current.session, req.params.id);
          await context(req);
          if (closed) break;
          if (version !== configVersion) { dirty = true; continue; }
          lastKey = key; lastAccess = now();
          if (key !== combinedRefreshKey(initial.session.ownerId)) dirty = true;
          if (!res.write(`event: threads\ndata: ${JSON.stringify(data)}\n\n`) && !(await drained())) { finish("", { destroy: true }); break; }
        }
      } catch (error) {
        if (error.status === 401 || error.status === 403) endAccess();
        else if (!closed) res.write('event: threads-unavailable\ndata: {}\n\n');
      } finally { sending = false; }
    };
    unthread = onThreadChanged(({ channelId, threadTs }) => {
      const person = people.get(initial.session.ownerId);
      if (isSlackThreadParticipant(channelId, threadTs, person ? person.nativeId : initial.session.ownerId)
        || (person?.ids || []).some(id => isPlatformThreadParticipant(channelId, threadTs, id))) queue();
    });
    unruns = onActiveRunsChanged(queue);
    let checking = false;
    timer = setInterval(async () => {
      if (checking || closed) return;
      checking = true;
      try {
        await context(req);
        if (combinedRefreshKey(initial.session.ownerId) !== lastKey || now() - lastAccess >= accessRefreshMs) await send();
        else if (!closed) res.write(": keepalive\n\n");
      } catch { endAccess(); }
      finally { checking = false; }
    }, pollMs);
    timer.unref?.();
    res.on("close", () => { clearTimeout(grace); finish(); });
    // The served release, now and whenever it changes; a tab on a revoked one must reload.
    if (!res.destroyed) stopRelease = releaseEvents(releases, (chunk) => { if (!closed && !res.destroyed) res.write(chunk); },
      { client: req.query.ui, onStale: () => finish(), pollMs });
    if (res.destroyed || closed) finish(); else void send();
  });
  // Any other page path, after every route of the server's own: the release's pages and a 404.
  router.get("/:id/*rest", serveDashboard);
  router.use((_error, _req, res, _next) => unavailable(res, 400));
  return router;
}
