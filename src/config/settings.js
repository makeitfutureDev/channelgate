// Daemon settings managed from the admin UI, persisted to ~/.channelgate/config/settings.json
// (gitignored runtime dir). These override .env: at boot and after every save we copy them into
// process.env so the existing env-based readers (Slack tokens, keepalive, Composio URL) pick
// them up. Tokens are write-only via the API (masked on read), never logged.
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { settingsFile } from "./paths.js";
import { writeSecretFile } from "./harden.js";
import { getDb } from "../db/index.js";
import { stripDeadSettings } from "./dead-fields.js";
import { withOneConnectionList } from "./connection-list.ts";
import { ENGINE_IDS, adapterOr, gatewayDefaultHarnessRefusal, harnessOf, isGatewayWideLicense, isLicenseTemplate, isRemovedLicense, modelsForEngine, syncLicenseAdapters, utilityTurnOf } from "../engines/registry.js";
// Value-only (read at call time); the registry above has already loaded it.
import { AGY_UTILITY_TURN } from "../engines/utility-turn.ts";
import { currentModel } from "../engines/retired-models.ts";
import { builtinLicenseName, licenseChannelOf, licenseRecords, setBuiltinLicenseState } from "../engines/license-state.js";
// Value-only import (the default endpoint constant). qwen.js reads settings LAZILY, so this
// direction carries no cycle.
import { QWEN_PROVIDERS, qwenProvider } from "../engines/qwen.js";
import { readLicensePool } from "../engines/license-state.js";
import { terminalHarnessSetup } from "../engines/terminal-setup.js";
// The default container image ref lives with the image module (a dependency-free leaf) so the
// transactional updater can name the same image without importing this file's database layer.
import { CONTAINER_DEFAULT_IMAGE } from "../runtimes/container/image.js";
import { CONTAINER_DEFAULT_PIDS_LIMIT, CONTAINER_LEGACY_PIDS_LIMIT } from "../runtimes/container/pids-pressure.js";
import { logoColor } from "./appearance.js";
import { CHATGPT_VOICE_MODELS, DEFAULT_CHATGPT_VOICE_LOGIN, isChatgptVoiceLogin, isVoiceProvider } from "../gateway/voice/providers.ts";
import { MAX_ALLOWANCE_MINUTES, chatgptVoiceMeter, describeVoiceMeter } from "../gateway/voice/voice-minutes.ts";
import { readPrivateMcpHosts } from "./private-mcp-hosts.js";
import { modelShortcutsFromSettings } from "./model-shortcuts.js";
import { CHANNEL_ACCESS_MODES } from "./channel-settings.ts";
import { normalizeComposioSdkPolicy } from "./composio-sdk-policy.js";
import { enterpriseFeatureEnabled, requireEnterpriseFeature } from "../ee/feature-entitlements.js";
// The chat systems' configuration shapes (dependency-free): the Teams activation fingerprint, the
// Google Chat connection, Teams meeting transcripts and each chat system's activation-reaction rule.
import { teamsActivationFingerprint } from "./chat-config/teams-reactions.ts";
import { googleChatConnection, googleChatConfigured, googleChatConfigProblem, googleChatInteractive, googleChatConnectionSummary } from "./chat-config/googlechat-connection.ts";
import { readMeetingTranscriptSettings } from "./chat-config/teams-meeting-transcripts.ts";
import { mentionReactionsFromSettings } from "./mention-reactions.ts";
import { threadStatusReactionsFromSettings } from "./status-reactions.ts";
// The settings table (dependency-free): the environment map and the pure validation patterns.
import { AI_TESTING_USER_ID_RE, GATEWAY_SETTINGS_FIELDS, GATEWAY_SETTINGS_LISTING_ORDER, gatewaySettingListing, gatewaySettingsEnvMap } from "./gateway-settings.ts";
export { AI_TESTING_USER_ID_RE, CONTAINER_CPUS_RE, CONTAINER_IMAGE_RE, CONTAINER_MEMORY_RE } from "./gateway-settings.ts";

// settings.json key → environment variable it feeds (each key's `env` in the settings table).
const ENV_MAP = gatewaySettingsEnvMap();

// ── Values the settings table declares ──
// A simple getter (the stored value, else the environment variable the table names, else the
// table's `default`, kept only inside the table's bounds or choices) reads all three from its
// declaration in ./gateway-settings.ts instead of carrying a copy. The bounds and choices are the
// key's `write` rule, the ones PUT /api/settings applies; `read` names where this reader keeps a
// hand-edited value the form would refuse or reshape, so no getter answers differently than before:
//   boolean — unset reads as the default, anything else as Boolean(value) (`strict`: only `true`);
//   choice  — one of `values`, else the default;
//   string  — text (trimmed, empty → the default, when the rule trims), else the default;
//   number  — read with Number(); finite and inside min / above / max, then capped and floored as
//             declared, else the default;
//   integer — a JSON integer from min to max, else the `envFallback` variable read with parseInt
//             and held to the minimum only, else the default.
// Not table-driven, each because its reading is more than that shape:
//   - the Slack, Google Chat and Teams connection settings (resolveSlackConfig,
//     resolveGoogleChatConfig, resolveTeamsConfig): several keys and variables resolved together;
//   - the container runtime block (getContainerRuntime): parseInt clamping and boot-time pins;
//   - the voice and iPhone call settings (getVoiceCallConfig, getIosCallConfig): providers, models
//     and keys checked together;
//   - the engines and licenses (getEngine, getEnginePool, isEngineEnabled, getDefaultModel,
//     getDefaultEffort, getModelShortcuts, getEngineFallback with its legacy key);
//   - the templates (getChannelTemplate, getDmTemplates) and the organization grants;
//   - the keys whose form rule is custom, so the table declares no rule to share: the reaction
//     lists, getFollowupDigestHours, getFollowupTimeZone, getFollowupDoneReactions,
//     getEngineFallbackMode, getTrustProxy, the rate tables (getCodexModelRates,
//     getClaudeModelRates, getAssumedModels), getLogoColor, getPrivateMcpHosts, getComposioSdkPolicy;
//   - getPublicUrl, getAppleAppIds and getErrorDiagnosisChannel: any falsy stored value falls back
//     to the environment, then is normalised; getAiTestingUsers and getTrustedBotApps: lists;
//   - the credentials (getAdminPassword, getApiKey, getLicenseKey, the tokens, the Perplexity
//     session): their precedence stays with each credential's rule.
function declaredField(name) {
  const field = GATEWAY_SETTINGS_FIELDS.find((entry) => !entry.family && entry.name === name);
  if (!field) throw new Error(`settings: ${name} is not declared in the settings table`);
  return field;
}
function declaredValue(name, settings, read = {}) {
  const field = declaredField(name);
  const rule = { ...field.write, ...read };
  const raw = settings[name];
  if (field.envFallback && rule.kind !== "integer") throw new Error(`settings: ${name} has an environment fallback declaredValue does not read`);
  switch (rule.kind) {
    case "boolean":
      return raw === undefined ? field.default : rule.strict ? raw === true : Boolean(raw);
    case "choice":
      return rule.values.includes(raw) ? raw : field.default;
    case "string":
      if (typeof raw !== "string") return field.default;
      return rule.trim ? raw.trim() || field.default : raw;
    case "number": {
      const n = Number(raw);
      if (!Number.isFinite(n) || (rule.min !== undefined && n < rule.min) || (rule.above !== undefined && n <= rule.above)
        || (rule.max !== undefined && n > rule.max)) return field.default;
      const kept = rule.cap === undefined ? n : Math.min(n, rule.cap);
      return rule.floor ? Math.floor(kept) : kept;
    }
    case "integer": {
      if (Number.isInteger(raw) && raw >= rule.min && raw <= rule.max) return raw;
      const env = field.envFallback ? Number.parseInt(process.env[field.envFallback] ?? "", 10) : Number.NaN;
      return Number.isFinite(env) && env >= rule.min ? env : field.default;
    }
    default:
      throw new Error(`settings: ${name} has no ${rule.kind} rule declaredValue reads`);
  }
}

export function getSettings() {
  let settings;
  try {
    settings = stripDeadSettings(JSON.parse(readFileSync(settingsFile(), "utf8")));
  } catch {
    return {};
  }
  syncEngineLicenses(settings);
  return settings;
}

// The licenses an administrator added (`engineLicenses`) are engine adapters, registered live
// (engines/registry.js syncLicenseAdapters). The daemon and the stdio MCP child both read this
// file and either may write it, so the registry follows what was READ rather than what this
// process last saved: every successful read compares the stored list with the one last applied and
// re-registers only on a difference. A failed read (above) changes nothing — a half-written file
// must never unregister a license mid-turn. The key is recorded BEFORE the sync because building
// an adapter may itself read a setting.
let syncedLicenseKey = "null";
let syncedBuiltinKey = "";
function syncEngineLicenses(settings) {
  // What an administrator did to the licenses the gateway SHIPS with — the name of a harness's own
  // sign-in, and the shipped licenses they removed — follows the same read, for the same reason.
  const builtinKey = JSON.stringify([settings?.licenseNames ?? null, settings?.removedLicenses ?? null]);
  if (builtinKey !== syncedBuiltinKey) {
    syncedBuiltinKey = builtinKey;
    setBuiltinLicenseState({ names: settings?.licenseNames, removed: settings?.removedLicenses });
  }
  const stored = settings?.engineLicenses;
  const key = JSON.stringify(stored ?? null);
  if (key === syncedLicenseKey) return;
  syncedLicenseKey = key;
  try {
    syncLicenseAdapters(Array.isArray(stored) ? stored : []);
  } catch (error) {
    console.warn(`[licenses] the stored license list could not be applied; keeping the previous one: ${error?.message || error}`);
  }
}
export function refreshEngineLicenses() { getSettings(); }

// Operators commonly enter a tunnel hostname without a scheme. Browser-facing capabilities need
// an absolute URL, so make that convenient spelling canonical at the settings boundary. Preserve
// an explicitly selected scheme (notably http:// for local development) and remove trailing `/`.
export function normalizePublicUrl(value) {
  const trimmed = String(value || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
}

// Invalid hand-edited settings fall back to the original public branding.
export function getLogoColor() { return logoColor(getSettings().logoColor); }

// Admin-approved private destinations for custom MCP connections (src/config/private-mcp-hosts.js):
// exact `host:port` entries, invalid ones dropped. Read live — the relay calls this on every dial.
export function getPrivateMcpHosts() { return readPrivateMcpHosts(getSettings().privateMcpHosts); }

// The stored settings' VERSION: a counter bumped by every saveSettings, so a reader can tell
// whether the values it is holding are still the ones on disk. It lives in settings.json itself
// rather than a table because settings.json is the record — a hand-edited file plus a stale
// counter is the operator's own doing, but a version in a different store could disagree with the
// file after a restore. Any caller may echo it back to get compare-and-swap semantics; a caller
// that does not is merged in unconditionally (see saveSettings).
export function getSettingsVersion() {
  const raw = Number(getSettings().settingsRev);
  return String(Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0);
}

// Thrown when a caller's expectVersion no longer matches the stored one, i.e. somebody else wrote
// settings between that caller's read and its write. Tagged with a `code` so the HTTP layer can
// answer 409 without matching on prose.
export class SettingsVersionConflict extends Error {
  constructor(currentVersion) {
    super("These settings changed elsewhere since this page loaded — nothing was saved.");
    this.name = "SettingsVersionConflict";
    this.code = "settings_version_conflict";
    this.currentVersion = String(currentVersion);
  }
}

// Merge a partial patch into settings.json (only supplied, non-undefined keys change). The file's
// read-modify-write is serialized across BOTH processes (daemon + spawned MCP server) by holding
// the shared SQLite write lock (BEGIN IMMEDIATE) for its duration — two concurrent saves would
// otherwise each read the same base and silently drop the other's keys.
//
// `expectVersion` (optional) makes the write a compare-and-swap: the version is checked INSIDE the
// same lock as the merge, so a writer that slipped in between the caller's read and this call
// cannot be overwritten by a check that happened earlier. Omitting it keeps the historical
// behavior — merge whatever is supplied — which is what every non-UI caller and every older API
// client does.
export function saveSettings(patch, { expectVersion = "" } = {}) {
  const db = getDb();
  mkdirSync(path.dirname(settingsFile()), { recursive: true }); // doesn't need the lock
  // The BEGIN IMMEDIATE lock intentionally spans the read-merge-write of settings.json: it is the
  // only cross-process mutex we have (daemon + MCP server), and the held work is a tiny sync
  // read+write (~ms, far under busy_timeout) on rare admin saves — bounded by design.
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getSettings();
    // A FUNCTION patch is computed from the settings read under this same lock, so a
    // read-modify-write of one key (the license list) can never lose a concurrent save.
    if (typeof patch === "function") patch = patch(current) || {};
    // Retain existing governance on downgrade: never silently strip instructions or mandatory
    // grants. New policies require Enterprise; explicit removal remains available to admins.
    if (typeof patch.agentsInstructions === "string" && patch.agentsInstructions.trim()
      && patch.agentsInstructions.trim() !== (typeof current.agentsInstructions === "string" ? current.agentsInstructions.trim() : "")) requireEnterpriseFeature("organizationInstructions");
    if (Array.isArray(patch.accessGrants?.skills)) {
      const existing = new Set((Array.isArray(current.accessGrants?.skills) ? current.accessGrants.skills : []).map(value => String(value).trim().toLowerCase()));
      if (patch.accessGrants.skills.some(value => !existing.has(String(value).trim().toLowerCase()))) requireEnterpriseFeature("mandatoryOrgSkills");
    }
    if (patch.userAutoApprovalEnabled === true && current.userAutoApprovalEnabled !== true) requireEnterpriseFeature("companyDomainApproval");
    for (const [key, value] of Object.entries(patch)) {
      if (key.startsWith("driveSync") && value && JSON.stringify(value) !== JSON.stringify(current[key])) requireEnterpriseFeature("driveSync");
    }
    for (const [scope, template] of Object.entries(patch.dmTemplates || {})) {
      if (template?.skillTemplate && template.skillTemplate !== current.dmTemplates?.[scope]?.skillTemplate) requireEnterpriseFeature("skillTemplates");
    }
    if (patch.channelTemplate?.skillTemplate && patch.channelTemplate.skillTemplate !== current.channelTemplate?.skillTemplate) requireEnterpriseFeature("skillTemplates");
    const currentVersion = String(Number.isFinite(Number(current.settingsRev)) && Number(current.settingsRev) >= 0 ? Math.floor(Number(current.settingsRev)) : 0);
    if (expectVersion !== "" && String(expectVersion) !== currentVersion) throw new SettingsVersionConflict(currentVersion);
    const next = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      next[k] = k === "publicUrl" ? normalizePublicUrl(v)
        : k === "composioSdkPolicy" ? normalizeComposioSdkPolicy(v)
        // One list of selected catalog connections per tier: a caller that still sends the
        // retired per-harness twin has it folded into that list (./connection-list.ts).
        : k === "accessGrants" || k === "channelTemplate" ? withOneConnectionList(v)
        : k === "dmTemplates" && v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([name, template]) => [name, withOneConnectionList(template)]))
        : v;
    }
    // A disable/re-enable or password rotation must never resurrect alternate-login proofs.
    if (next.adminPasswordSlackEnabled !== current.adminPasswordSlackEnabled || next.adminPassword !== current.adminPassword) {
      next.adminPasswordSlackVersion = (Number(current.adminPasswordSlackVersion) || 0) + 1;
    }
    // Persist every effective Teams activation change, even A → B → A between Graph
    // refreshes. The comparison and monotonic stamp share the settings write lock.
    if (Object.hasOwn(patch, "teamsMentionReactions") && patch.teamsMentionReactions !== undefined
      && teamsActivationFingerprint(mentionReactionsFromSettings(current, "msteams")) !== teamsActivationFingerprint(mentionReactionsFromSettings(next, "msteams"))) {
      const previous = validTeamsReactionTimestamp(current.teamsMentionReactionsUpdatedAt);
      next.teamsMentionReactionsUpdatedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous) + 1 : 0)).toISOString();
    }
    // Bumped LAST, so a patch can never set (or freeze) the version it is being checked against.
    next.settingsRev = Number(currentVersion) + 1;
    // 0600: this file holds the Slack tokens, the org Composio tokens, the run-API
    // key and the admin password.
    writeSecretFile(settingsFile(), JSON.stringify(stripDeadSettings(next), null, 2) + "\n");
    db.exec("COMMIT");
    // The writer sees its own license change at once: the caller that just added a license asks
    // the registry about it on the next line, before anything has read the file again.
    syncEngineLicenses(next);
    return stripDeadSettings(next);
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* transaction already gone */
    }
    throw e;
  }
}

// Ambient (pre-override) value of each managed env var, captured the first time we touch it.
// Without this, clearing a UI setting would leave the previously-applied value live in
// process.env until the next restart (the old code only ever assigned, never removed).
const ambientEnv = new Map(); // envName → original process.env value (undefined = was unset)

// Push stored settings into process.env (UI-managed values win over .env). Cleared settings
// restore the ambient value from boot — or delete the variable if it never had one.
export function applySettingsToEnv() {
  // Boot also removes retired credentials from the settings file itself. Read failures retain
  // the existing getSettings() fallback; a cleanup write failure must remain visible.
  let stored;
  try { stored = JSON.parse(readFileSync(settingsFile(), "utf8")); } catch { /* no readable settings */ }
  if (stored && stripDeadSettings(stored) !== stored) saveSettings({});
  const s = getSettings();
  for (const [key, envName] of Object.entries(ENV_MAP)) {
    if (!ambientEnv.has(envName)) ambientEnv.set(envName, process.env[envName]);
    if (typeof s[key] === "string" && s[key] !== "") {
      process.env[envName] = s[key];
    } else {
      const original = ambientEnv.get(envName);
      if (original === undefined) delete process.env[envName];
      else process.env[envName] = original;
    }
  }
}

// Effective Slack config from settings.json, falling back to the ambient environment.
export function resolveSlackConfig() {
  const s = getSettings();
  return {
    botToken: s.slackBotToken || process.env.SLACK_BOT_TOKEN || "",
    appToken: s.slackAppToken || process.env.SLACK_APP_TOKEN || "",
    signingSecret: s.slackSigningSecret || process.env.SLACK_SIGNING_SECRET || "",
  };
}

export function hasSlackConfig() {
  const c = resolveSlackConfig();
  return Boolean(c.botToken && c.appToken && c.signingSecret);
}

// ── Google Chat ─────────────────────────────────────────────────────────────
// A Chat app's ONE connection setting is either a Cloud Pub/Sub topic (the daemon PULLS events
// through a subscription — no inbound endpoint, no buttons, no dialogs) or the HTTP endpoint URL
// (Google POSTs every event, clicks included, to `<publicUrl>/api/googlechat/events`; buttons and
// dialogs work, and a subscription stays optional for reaction and edit events). The operator
// states which (`googleChatConnection`; src/config/chat-config/googlechat-connection.ts). Always needed: the
// service-account key (the Chat REST calls, and the pull when there is one). Optional: the app's
// own users/NNN id, which the transport learns by itself.
export function resolveGoogleChatConfig() {
  const s = getSettings();
  const subscription = String(s.googleChatSubscription || process.env.GOOGLE_CHAT_SUBSCRIPTION || "").trim();
  return {
    connection: googleChatConnection({ connection: String(s.googleChatConnection || process.env.GOOGLE_CHAT_CONNECTION || "").trim().toLowerCase(), subscription }),
    serviceAccountJson: s.googleChatServiceAccountJson || process.env.GOOGLE_CHAT_SERVICE_ACCOUNT_JSON || "",
    subscription,
    botUserId: String(s.googleChatBotUserId || process.env.GOOGLE_CHAT_BOT_USER_ID || "").trim(),
    // Optional. Reaction controls need Google Workspace Events subscriptions publishing to this
    // topic — the one the subscription above is attached to. Empty = no reaction controls.
    reactionTopic: String(s.googleChatReactionTopic || process.env.GOOGLE_CHAT_REACTION_TOPIC || "").trim(),
    // Plain-text words that address the app in a space ("@atlas, #atlas"); empty = "@<app name>"
    // and "#<app name>" from the app's learned display name. Read live by the transport.
    textTriggers: String(s.googleChatTextTriggers || process.env.GOOGLE_CHAT_TEXT_TRIGGERS || "").trim(),
    // The HTTP endpoint connection (the one that carries card and button clicks). The endpoint URL
    // derives from the Public URL; the add-on's per-project sender address and the standalone
    // app's project-number audience are what the endpoint's bearer check pins requests to.
    appServiceAccount: String(s.googleChatAppServiceAccount || process.env.GOOGLE_CHAT_APP_SERVICE_ACCOUNT || "").trim().toLowerCase(),
    projectNumber: String(s.googleChatProjectNumber || process.env.GOOGLE_CHAT_PROJECT_NUMBER || "").trim(),
    endpointUrl: googleChatEventsEndpoint(),
    // Code spaces (`code_channel` `open` on Google Chat) create spaces with app authentication, which
    // needs a Workspace administrator's approval of extra scopes. Off until the operator says that
    // approval exists; off refuses the request with the remedy (platforms/googlechat/code-spaces.ts).
    codeSpaces: typeof s.googleChatCodeSpaces === "boolean" ? s.googleChatCodeSpaces : /^(1|true|yes|on)$/i.test(String(process.env.GOOGLE_CHAT_CODE_SPACES || "").trim()),
  };
}

// The URL to enter as the Chat app's "HTTP endpoint URL" connection setting; empty until the
// gateway has a Public URL. Mounted in src/web/app.js ahead of the admin auth stack.
export function googleChatEventsEndpoint() {
  const base = getPublicUrl();
  return base ? `${base}/api/googlechat/events` : "";
}

// The service account's own address, parsed out of the stored key. Shown in the admin UI because
// it is the value a Workspace admin needs (the Chat app is configured to publish to a topic this
// identity may pull from) — and because it is the one part of a key file that is not a secret.
export function googleChatServiceAccountEmail() {
  const raw = resolveGoogleChatConfig().serviceAccountJson;
  if (!raw) return "";
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return String(parsed?.client_email || "");
  } catch {
    return "";
  }
}

// The Google Cloud project the Chat app's service account belongs to (`project_id` in the stored
// key; not a secret). Composio SDK mode names Google Chat identities under it: a Chat app is
// configured in exactly one project, the key is required for every Google Chat connection, and a
// project ID never changes — rotating the key inside the project keeps it.
export function googleChatProjectId() {
  const raw = resolveGoogleChatConfig().serviceAccountJson;
  if (!raw) return "";
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return typeof parsed?.project_id === "string" ? parsed.project_id.trim() : "";
  } catch {
    return "";
  }
}

// Configured = the key plus what the chosen connection needs: the subscription for Pub/Sub, an
// endpoint address (Public URL or project number) for the HTTP endpoint.
export function hasGoogleChatConfig() {
  return googleChatConfigured(resolveGoogleChatConfig());
}
export function googleChatConfigMissing() {
  return googleChatConfigProblem(resolveGoogleChatConfig());
}

// ── Microsoft Teams ─────────────────────────────────────────────────────────
// An Azure Bot registration. Outbound needs the app id + secret (+ tenant for a single-tenant app);
// INBOUND needs a publicly reachable HTTPS endpoint, which is why `publicUrl` matters here — the
// messaging endpoint an operator registers in Azure is `<publicUrl>/api/teams/messages`.
export function validateTeamsFileDriveIds(value) {
  if (!Array.isArray(value) || value.length > 32 || value.some(id => typeof id !== "string" || !/^[A-Za-z0-9!_-]{1,512}$/.test(id))) throw new TypeError("Teams file drives must be an array of at most 32 valid drive IDs");
  return [...new Set(value)];
}

export function resolveTeamsConfig() {
  const s = getSettings();
  return {
    appId: String(s.teamsAppId || process.env.TEAMS_APP_ID || "").trim(),
    appPassword: s.teamsAppPassword || process.env.TEAMS_APP_PASSWORD || "",
    tenantId: String(s.teamsTenantId || process.env.TEAMS_TENANT_ID || "").trim(),
    allMessageEvents: s.teamsAllMessageEvents === true,
    meetingTranscripts: readMeetingTranscriptSettings(s.teamsMeetingTranscripts),
    filesEnabled: s.teamsFilesEnabled === true,
    fileDriveIds: (() => { try { return validateTeamsFileDriveIds(s.teamsFileDriveIds || []); } catch { return []; } })(),
    publicUrl: getPublicUrl(),
  };
}

export function hasTeamsConfig() {
  const c = resolveTeamsConfig();
  return Boolean(c.appId && c.appPassword);
}

// The endpoint an operator pastes into the Azure bot registration. Empty when no public URL is
// configured — which is exactly the state in which Teams cannot receive anything, so the admin UI
// says so rather than showing a URL that will never be called.
export function teamsMessagingEndpoint() {
  const base = getPublicUrl();
  return base ? `${base}/api/teams/messages` : "";
}

// Public base URL the daemon is reachable at (e.g. https://gateway.makeitfuture.com). General
// daemon setting (not Slack-specific).
export function getPublicUrl() {
  const s = getSettings();
  return normalizePublicUrl(s.publicUrl || process.env.GATEWAY_PUBLIC_URL || "");
}

// Apple app identifiers (`<Team ID>.<bundle id>`) published at
// `/.well-known/apple-app-site-association` so an iPhone app with the matching
// `webcredentials:<public host>` entitlement may use this gateway's Activity passkeys. A list,
// comma or newline separated, in settings (`appleAppIds`) or `GATEWAY_APPLE_APP_IDS`. Nothing
// here is secret: Apple's CDN republishes the file. Unset → the endpoint answers 404.
export const APPLE_APP_ID_PATTERN = /^[A-Z0-9]{10}\.[A-Za-z0-9][A-Za-z0-9.-]{1,200}$/;
export function parseAppleAppIds(value) {
  const seen = new Set(), ids = [];
  for (const raw of String(value || "").split(/[\s,]+/)) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    if (!APPLE_APP_ID_PATTERN.test(id)) return null;
    seen.add(id); ids.push(id);
  }
  return ids;
}
export function getAppleAppIds() {
  const s = getSettings();
  const configured = typeof s.appleAppIds === "string" && s.appleAppIds.trim() ? s.appleAppIds : process.env.GATEWAY_APPLE_APP_IDS || "";
  return parseAppleAppIds(configured) || [];
}

// Link-based approvals: whether an approval card is ALSO delivered as signed, single-use URLs in
// an ephemeral message to the person who raised it (src/web/approval-links.js).
//   "auto"   (default) — links on a surface whose buttons the gateway does not drive (Teams,
//                        Google Chat), and for selected Slack testers once `publicUrl` is set
//   "always"           — links for eligible recipients, falling back to loopback when no public
//                        URL is configured (useful for local automation and QA)
//   "off"              — native controls only
export const APPROVAL_LINK_MODES = ["auto", "always", "off"];
export function getApprovalLinks() {
  return declaredValue("approvalLinks", getSettings());
}

// Which forwarded-client header the login and approval-link backoff may believe. "" trusts
// nothing (the socket address is the client); "cloudflare" reads `CF-Connecting-IP`, which
// cloudflared overwrites on every request; "xff" reads the LAST hop of `X-Forwarded-For` — the one
// the trusted proxy appended — never the first, which the client typed. The legacy truthy
// CG_TRUST_PROXY=1 meant "there is a proxy" and maps onto "xff". Settings win over the env.
export const TRUST_PROXY_MODES = ["", "cloudflare", "xff"];
export function normalizeTrustProxy(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "" || v === "0" || v === "false" || v === "no" || v === "off" || v === "none") return "";
  if (v === "cloudflare" || v === "cf") return "cloudflare";
  if (v === "xff" || v === "x-forwarded-for" || v === "1" || v === "true" || v === "yes" || v === "on") return "xff";
  return null; // not a mode
}
export function getTrustProxy() {
  const s = getSettings();
  if (typeof s.trustProxy === "string") return normalizeTrustProxy(s.trustProxy) ?? "";
  return normalizeTrustProxy(process.env.CG_TRUST_PROXY) ?? "";
}

// Opt-in recipients of supplemental Slack button links. Missing/invalid legacy values fail closed
// (AI_TESTING_USER_ID_RE lives in ./gateway-settings.ts).
export function getAiTestingUsers() {
  const ids = getSettings().aiTestingUsers;
  return Array.isArray(ids)
    ? [...new Set(ids.filter((id) => typeof id === "string" && AI_TESTING_USER_ID_RE.test(id)))]
    : [];
}

// Native Slack text streaming is the only in-progress display mode. Keep the exported shape for
// admin/API compatibility, but ignore legacy stored values from older installs.
export const PROGRESS_VIEWS = ["stream"];
export function getProgressView() {
  return "stream";
}

// Which CLI engine to drive: "claude" (default, full features) or "codex" (OpenAI Codex CLI;
// cold-resume only, no warm sessions / skills / exact-$ cost).
// Re-exported from the engine registry so there is ONE list of engines, not a copy per module.
export const ENGINES = ENGINE_IDS;

// Per-harness on/off switch. An admin turns off an engine they don't have set up (or don't want
// used) and it disappears from every selector AND from the failover graph. Stored as a sparse map
// keyed by engine id; a MISSING key means enabled, so an existing install (and any engine added
// later) keeps working without a migration.
// Fails OPEN: a stored map that disables everything would brick the gateway, so the getter treats
// "all engines off" as "all engines on" (the API route also refuses to save that state).
// An OPT-IN harness (adapter fact `optIn`) inverts the default: it is available only where the
// admin explicitly switched it on. Qwen is the first — it needs a QwenCloud key nobody has by
// default, so inheriting "missing key means enabled" would put a harness in every picker whose
// every turn fails, and would make `git pull` change which provider a deployment can reach.
// A shipped license an administrator REMOVED (engine-licenses.js) is off whatever the map says,
// and no fallback below can switch it back on. So is a license-only TEMPLATE (registry
// isLicenseTemplate, Antigravity's own id): it has no credential, and only a license an
// administrator added of its harness runs — it is never "something the gateway can run".
const engineIsOptIn = (id) => Boolean(adapterOr(id).optIn);
export function isEngineEnabled(engine) {
  const id = String(engine || "");
  if (!ENGINES.includes(id)) return false;
  if (isRemovedLicense(id) || isLicenseTemplate(id)) return false;
  const map = getSettings().engineEnabled;
  if (!map || typeof map !== "object") return !engineIsOptIn(id);
  const on = (e) => {
    if (isRemovedLicense(e) || isLicenseTemplate(e)) return false;
    if (engineIsOptIn(e)) return map[e] === true;
    const inherited = adapterOr(e).enabledWith;
    return map[e] === undefined && inherited ? map[inherited] !== false : map[e] !== false;
  };
  // Never lock every harness out — but the rescue restores the DEFAULT harnesses only. An opt-in
  // engine must never be switched on by a fallback, and a deployment that deliberately runs ONLY
  // an opt-in harness must not have the others silently restored underneath it.
  // A license limited to one conversation is not "something the gateway can run", so it neither
  // prevents the rescue nor is touched by it: it stays exactly as its own switch says.
  if (!ENGINES.some(e => isGatewayWideLicense(e) && on(e))) return licenseChannelOf(id) ? on(id) : !engineIsOptIn(id);
  return on(id);
}
export function getEnabledEngines() {
  return ENGINES.filter(isEngineEnabled);
}
// The stored map, normalized to an explicit boolean per known engine (what the admin UI renders).
export function getEngineEnabledMap() {
  return Object.fromEntries(ENGINES.map((id) => [id, isEngineEnabled(id)]));
}

export function getEngine() {
  const v = getSettings().engine;
  // A license limited to one conversation is never the gateway default, whatever is stored; nor is
  // a license-only template or a license of a Beta harness (registry gatewayDefaultHarnessRefusal).
  const configured = ENGINES.includes(v) && isGatewayWideLicense(v) && !gatewayDefaultHarnessRefusal(v) ? v : "claude";
  // A disabled harness must not stay the gateway default just because it's the stored value —
  // resolve to the first enabled one instead of spawning a CLI the admin turned off.
  return isEngineEnabled(configured) ? configured : getEnabledEngines().find((id) => isGatewayWideLicense(id) && !gatewayDefaultHarnessRefusal(id)) || configured;
}

// The licenses the gateway default may move to when the default license fails: "" (none), "any",
// or a list of ids of the default's own harness (src/gateway/license-pool.js filters it live).
export function getEnginePool() {
  return readLicensePool(getSettings().enginePool);
}

// Gateway-wide default model, per engine. Used when a channel/DM/thread sets no model of its own,
// so every spawn gets an explicit --model / -m and NEVER inherits the admin's terminal-level model
// (what `/model` in an interactive Claude Code session writes to ~/.claude/settings.json). Empty =
// no flag, i.e. the CLI's own default — the pre-existing (leaky) behavior, kept as the fallback.
export function getDefaultModel(engine) {
  // A default naming a model the gateway retired reads as its successor (engines/retired-models.ts).
  return currentModel(storedDefaultModel(engine), engine);
}
// The gateway default as stored, before a retired id is read as its successor.
export function storedDefaultModel(engine) {
  const s = getSettings();
  // Per-engine default model, looked up by the adapter's settings key rather than a binary
  // ternary that would silently hand a third engine Claude's default. A license with no default
  // of its own inherits its harness's (Settings → Agent defaults), so a default is always a value.
  const own = s[adapterOr(engine).defaultModelKey];
  if (typeof own === "string" && own.trim()) return own.trim();
  const harness = harnessOf(engine);
  const inherited = harness && harness !== engine ? s[adapterOr(harness).defaultModelKey] : "";
  return typeof inherited === "string" ? inherited.trim() : "";
}

// Stale or hand-edited values never reach a runner. A license without its own default effort
// inherits its harness's, like the default model above.
export function getDefaultEffort(engine) {
  const adapter = adapterOr(engine);
  const read = (key) => {
    const raw = getSettings()[key];
    const effort = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    return adapter.efforts.includes(effort) ? effort : "";
  };
  const harness = harnessOf(engine);
  return read(adapter.defaultEffortKey) || (harness && harness !== engine ? read(adapterOr(harness).defaultEffortKey) : "");
}

export function getModelShortcuts() {
  // A saved shortcut naming a model the gateway retired points at its successor.
  const shortcuts = modelShortcutsFromSettings(getSettings(), { claude: modelsForEngine("claude"), codex: modelsForEngine("codex") });
  return Object.fromEntries(Object.entries(shortcuts).map(([name, target]) => [name, { ...target, model: currentModel(target.model, target.engine) }]));
}

// Cross-engine failover: when the engine driving a turn fails with an authentication or
// usage/spend-limit error BEFORE doing any work, transparently answer with the other enabled
// harness (a fresh turn on that engine) until the failed one recovers. Direction-agnostic —
// Claude→Codex and Codex→Claude are the same mechanism.
// `codexFallback` is the pre-rename key: honored when the generic one was never written, so an
// existing install keeps whatever the admin chose. Default on.
export function getEngineFallback() {
  const s = getSettings();
  const v = s.engineFallback === undefined ? s.codexFallback : s.engineFallback;
  return v === undefined ? true : Boolean(v);
}
// Deprecated alias — kept so nothing outside this module has to know about the rename.
export const getCodexFallback = getEngineFallback;
// HOW a replay-safe failure switches harness: "auto" — the turn is answered by the other harness
// without asking (today's behaviour); "ask" — the thread gets a message with buttons (switch / try
// again) and nothing runs until someone clicks. Only a turn a person is watching can be asked: a
// live Slack turn, and a Teams or Google Chat message where the connection delivers button clicks
// (src/platforms/harness-switch-choice.ts). Every other origin (schedules, background agents,
// continuations, the API, Google Chat over Pub/Sub) behaves as "auto".
export const ENGINE_FALLBACK_MODES = ["auto", "ask"];
export function getEngineFallbackMode() {
  const v = getSettings().engineFallbackMode;
  return ENGINE_FALLBACK_MODES.includes(v) ? v : "auto";
}

// Dollar cost is still recorded in the usage ledger and exposed through reporting APIs when this
// display preference is off. Missing stays enabled so existing installations keep today's footer.
export function getShowMessageCost() {
  return declaredValue("showMessageCost", getSettings());
}

// Local voice transcription is optional for lightweight/server installs. Missing stays enabled so
// every existing gateway keeps its pre-setting behavior until an admin explicitly turns it off.
export function getWhisperEnabled() {
  return declaredValue("whisperEnabled", getSettings());
}

export function getMediaTranscriptionConfig() {
  const s = getSettings();
  return {
    provider: declaredValue("transcriptionProvider", s),
    model: declaredValue("transcriptionGeminiModel", s),
    apiKey: isGeminiApiKey(s.transcriptionGeminiApiKey) ? s.transcriptionGeminiApiKey : "",
  };
}

// Global agent-run admission is independent of the number of running containers.
export function getRunConcurrency() {
  const s = getSettings();
  const maxConcurrentRuns = declaredValue("maxConcurrentRuns", s);
  const configuredReserve = declaredValue("reservedInteractiveRuns", s);
  // Always leave a background slot, including when the total is lowered on its own.
  const reservedInteractiveRuns = Math.min(configuredReserve, maxConcurrentRuns - 1);
  return { maxConcurrentRuns, reservedInteractiveRuns };
}

// ── Container runtime (v0.8) ──────────────────────────────────────────────────────────────────
// Flat keys like every other setting (the secrets allowlist resolves top-level names). Read as one
// snapshot by resolveRuntime() and carried on the RuntimeTarget — backend modules never import
// this file (they sit below src/engines/ in the import graph).
export const CONTAINER_CLIS = Object.freeze(["auto", "podman", "docker"]);
export { CONTAINER_DEFAULT_IMAGE };
function settingInt(v, { min, max, fallback }) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
export function getContainerRuntime() {
  const s = getSettings();
  return {
    cli: CONTAINER_CLIS.includes(s.containerCli) ? s.containerCli : "auto",
    image: typeof s.containerImage === "string" && s.containerImage.trim() ? s.containerImage.trim() : CONTAINER_DEFAULT_IMAGE,
    idleMinutes: settingInt(s.containerIdleMinutes, { min: 1, max: 1440, fallback: 10 }),
    maxRunning: settingInt(s.containerMaxRunning, { min: 1, max: 500, fallback: 8 }),
    pidsLimit: settingInt(s.containerPidsLimit, { min: 64, max: 65536, fallback: CONTAINER_DEFAULT_PIDS_LIMIT }),
    memory: typeof s.containerMemory === "string" ? s.containerMemory.trim() : "",
    cpus: typeof s.containerCpus === "string" ? s.containerCpus.trim() : "",
    // Presence only — the value goes through getContainerClaudeOauthToken() at spawn time.
    hasClaudeOauthToken: Boolean(s.containerClaudeOauthToken),
    // Full-access (adminMode) channels get the gateway user's whole home directory mounted
    // read-write at its identical path (src/runtimes/container/lifecycle.js operatorHomeMounts).
    // Off by default: the confined work-folder-only admin channel is the product's posture; an
    // operator who wants an overseer channel that sees every agent and every repo switches it on.
    fullAccessHome: s.containerFullAccessHome === true,
    // Additional allowlisted roots for working/additional folders (src/web/security.js
    // allowedFsRoots validates each at read time; this is the stored list for the UI).
    fsRoots: Array.isArray(s.fsRoots) ? s.fsRoots.map((v) => String(v || "").trim()).filter(Boolean) : [],
    // Container egress (src/gateway/egress/). "proxy" (the default): every channel container runs
    // with `--network none` and reaches the internet only through the daemon's per-channel egress
    // proxy, which swaps placeholder credentials for real ones on their declared hosts. "bridge" is
    // the documented LEGACY escape: the open bridge network and raw secret values, as before.
    egressMode: s.containerEgressMode === "bridge" ? "bridge" : "proxy",
    // Strict (container-secrets P4): a secret with no egress rule is WITHHELD from proxy-mode
    // containers instead of being injected raw. On unless stored off: a NEW install has no stored
    // value and is strict; an install that existed before this default is pinned to its old
    // behavior (off) once at boot by pinEgressSecretsStrictDefault below, so an upgrade never
    // silently withholds a secret a working channel relies on.
    egressSecretsStrict: s.containerEgressSecretsStrict !== false,
  };
}
// Boot (server.js): store the strict default explicitly so it never depends on "is the key absent?"
// again. `configured` is whether the operator had already written settings when this boot started
// (harden.js isOperatorConfigured, read before the first-boot password is saved) — an existing install
// keeps the pre-P4 behavior (unruled secrets raw, flagged unprotected); a brand-new one is strict.
// A stored value — either way — is never touched. → the value now in force.
export function pinEgressSecretsStrictDefault({ configured, save = saveSettings, read = getSettings } = {}) {
  const stored = read().containerEgressSecretsStrict;
  if (typeof stored === "boolean") return stored;
  const value = !configured;
  save({ containerEgressSecretsStrict: value });
  return value;
}
// Boot (server.js), once per install: move a STORED old default process limit to the new one. The
// admin Settings page saves every container field together, so any install that ever saved that
// page has `containerPidsLimit: 1024` on disk without anybody having chosen it — and a stored
// value beats the code default, which would leave exactly the installs that hit the limit on it.
// Only the old default is touched (a deliberate 512 or 2048 stays), and only once: the revision
// marker means an operator who sets 1,024 afterwards keeps it. → the new value, or null.
export function raiseLegacyPidsLimitDefault({ save = saveSettings, read = getSettings } = {}) {
  const s = read();
  if (Number(s.containerPidsLimitRev) >= 2) return null;
  const raise = Number.parseInt(s.containerPidsLimit, 10) === CONTAINER_LEGACY_PIDS_LIMIT;
  save({ ...(raise ? { containerPidsLimit: CONTAINER_DEFAULT_PIDS_LIMIT } : {}), containerPidsLimitRev: 2 });
  return raise ? CONTAINER_DEFAULT_PIDS_LIMIT : null;
}
// ── Anthropic-compatible providers (the Qwen harnesses — src/engines/qwen.js) ─────────────────
// Gateway-level credentials, deliberately NOT per-channel environment secrets: `ANTHROPIC_*` is a
// reserved prefix in channel-env.js because redirecting a run's provider is identity hijack.
// Write-only from the API like every other token here — has*/last4 on listings, the value only
// through POST /api/secrets/reveal. Keyed by PROVIDER so a second endpoint (a different region, a
// different account) is a table row rather than a second copy of this accessor.
export function getQwenConfig(providerId, { settingsPatch = {} } = {}) {
  const entry = qwenProvider(providerId);
  const s = { ...getSettings(), ...settingsPatch };
  const stored = (key) => (typeof s[key] === "string" ? s[key].trim() : "");
  return {
    id: entry.id,
    apiKey: stored(entry.settings.apiKey),
    // The shipped endpoint is a DEFAULT, not a guarantee: a provider whose endpoint is
    // account-specific ships none, and stays unconfigured until the operator saves theirs.
    baseUrl: stored(entry.settings.baseUrl) || entry.defaultBaseUrl,
  };
}

// Perplexity's subscription session is a cookie value, never an API key. Accept only
// RFC 6265 cookie-octets so it cannot inject a second cookie or a request header.
export function isPerplexitySessionToken(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 16384 &&
    /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(value);
}

// Settings only: clearing this login must not revive an ambient credential. Invalid
// hand-edited values fail closed, just as invalid values supplied through the API do.
export function getPerplexityResearchConfig() {
  const s = getSettings();
  return {
    enabled: s.perplexityResearchEnabled === true,
    sessionToken: isPerplexitySessionToken(s.perplexitySessionToken) ? s.perplexitySessionToken : "",
  };
}
export function hasQwenApiKey(providerId) {
  return Boolean(getQwenConfig(providerId).apiKey);
}

// Voice calls (gateway/voice/): a browser call with a channel's agent, spoken through Google's
// Gemini Live API. Off until an admin enables it AND stores a Gemini API key; `GEMINI_API_KEY` in
// the environment is the bootstrap fallback for the key only. The key is write-only on listings
// (has*/last4) and revealable only through /api/secrets/reveal (web/secrets.js).
export const VOICE_CALL_MODELS = Object.freeze(["gemini-4-live", "gemini-3.8-live", "gemini-2.5-flash-native-audio-preview-12-2025"]);
export const VOICE_CALL_VOICES = Object.freeze(["Kore", "Puck", "Charon", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"]);
// Google issues two shapes: the classic `AIza…` key and the newer `AQ.…` key, which carries a dot.
// Accept printable URL-safe characters plus the dot; refuse whitespace, quotes and separators so a
// pasted line can never smuggle a second query parameter into the Live API URL.
export function isGeminiApiKey(value) {
  return typeof value === "string" && value.length >= 20 && value.length <= 256 && /^[A-Za-z0-9._-]+$/.test(value);
}
export function getVoiceCallConfig() {
  const s = getSettings();
  const stored = typeof s.geminiApiKey === "string" ? s.geminiApiKey.trim() : "";
  const env = typeof process.env.GEMINI_API_KEY === "string" ? process.env.GEMINI_API_KEY.trim() : "";
  const apiKey = isGeminiApiKey(stored) ? stored : isGeminiApiKey(env) ? env : "";
  const chatgptEnabled = s.voiceChatgptEnabled === true;
  return {
    enabled: s.voiceCallsEnabled === true,
    apiKey,
    model: VOICE_CALL_MODELS.includes(s.voiceCallModel) ? s.voiceCallModel : VOICE_CALL_MODELS[0],
    voice: VOICE_CALL_VOICES.includes(s.voiceCallVoice) ? s.voiceCallVoice : VOICE_CALL_VOICES[0],
    // GPT-Live on a ChatGPT sign-in the gateway already holds for Codex (gateway/voice/chatgpt-live.ts).
    // Whether that sign-in still works is checked when a call starts, never on a listing.
    chatgpt: {
      enabled: chatgptEnabled,
      login: isChatgptVoiceLogin(s.voiceChatgptLogin) ? s.voiceChatgptLogin : DEFAULT_CHATGPT_VOICE_LOGIN,
      model: CHATGPT_VOICE_MODELS.includes(s.voiceChatgptModel) ? s.voiceChatgptModel : CHATGPT_VOICE_MODELS[0],
      // The admin's estimate of the plan's 5-hour voice allowance, in minutes (0 = unknown); OpenAI
      // does not publish or expose it, so it only turns "used" into "about N left".
      allowanceMinutes: Number.isInteger(s.voiceChatgptAllowanceMinutes) && s.voiceChatgptAllowanceMinutes > 0 && s.voiceChatgptAllowanceMinutes <= MAX_ALLOWANCE_MINUTES ? s.voiceChatgptAllowanceMinutes : 0,
    },
    defaultProvider: isVoiceProvider(s.voiceDefaultProvider) ? s.voiceDefaultProvider : (apiKey || !chatgptEnabled ? "gemini" : "chatgpt"),
  };
}
// The ChatGPT sign-ins a voice call may use: the default Codex sign-in and every "ChatGPT
// sign-in" license. Names only — never a token or a file path.
export function voiceChatgptLoginOptions() {
  return [{ id: DEFAULT_CHATGPT_VOICE_LOGIN, label: builtinLicenseName(DEFAULT_CHATGPT_VOICE_LOGIN) || "Default Codex sign-in" },
    ...licenseRecords().filter((record) => record.kind === "codex-login").map((record) => ({ id: record.id, label: record.label }))];
}
// The voice-minute meter for the configured ChatGPT sign-in (all callers), for the admin card.
export function voiceMinutesView({ ownerId = "" } = {}) {
  const c = getVoiceCallConfig();
  try {
    const meter = chatgptVoiceMeter({ login: c.chatgpt.login, ownerId, allowanceMinutes: c.chatgpt.allowanceMinutes });
    return { ...meter, text: describeVoiceMeter(meter, { own: Boolean(ownerId) }) };
  } catch { return null; }
}
// Which voice providers can take a call right now (enabled and configured).
export function voiceProviderState() {
  const c = getVoiceCallConfig();
  return { gemini: c.enabled && Boolean(c.apiKey), chatgpt: c.enabled && c.chatgpt.enabled, defaultProvider: c.defaultProvider };
}
// iPhone/APNs settings are private; listings expose presence only.
export function getIosCallConfig() {
  const s = getSettings();
  return { enabled: s.iosCallsEnabled === true, teamId: String(s.apnsTeamId || ""),
    keyId: String(s.apnsKeyId || ""), bundleId: String(s.apnsBundleId || "com.makeitfuture.channelgate"),
    privateKey: String(s.apnsPrivateKey || "") };
}
export function voiceCallsAvailable() {
  const state = voiceProviderState();
  return state.gemini || state.chatgpt;
}
// What the admin UI renders one card from, per provider. Presence and endpoint only — the key
// itself is fetched one at a time from POST /api/secrets/reveal, like every other credential.
export function qwenProviderSettings() {
  // A removed provider has no card: there is nothing left to configure until it is restored.
  return QWEN_PROVIDERS.filter((entry) => !isRemovedLicense(entry.id)).map((entry) => {
    const config = getQwenConfig(entry.id);
    return {
      id: entry.id,
      label: entry.label,
      description: entry.description,
      endpointHint: entry.endpointHint,
      defaultBaseUrl: entry.defaultBaseUrl,
      apiKeyField: entry.settings.apiKey,
      baseUrlField: entry.settings.baseUrl,
      defaultModelField: entry.defaultModelKey,
      defaultEffortField: entry.defaultEffortKey,
      hasApiKey: Boolean(config.apiKey),
      apiKeyLast4: last4(config.apiKey),
      // The STORED endpoint, so an empty box means "still on the shipped default" rather than
      // silently re-saving a default the operator never chose.
      baseUrl: typeof getSettings()[entry.settings.baseUrl] === "string" ? getSettings()[entry.settings.baseUrl].trim() : "",
      defaultModel: getDefaultModel(entry.id),
      defaultEffort: getDefaultEffort(entry.id),
    };
  });
}

// The long-lived subscription token from `claude setup-token`, injected as CLAUDE_CODE_OAUTH_TOKEN
// into container runs (plan §11 item 1). Never listed; write-only from the API like the other tokens.
export function getContainerClaudeOauthToken() {
  return String(getSettings().containerClaudeOauthToken || "");
}
// `--memory 2g` / `--cpus 1.5` ride the container CLI's argv as single tokens, and `image` names a
// program to run: CONTAINER_IMAGE_RE, CONTAINER_MEMORY_RE and CONTAINER_CPUS_RE (re-exported above
// from ./gateway-settings.ts) validate them at the ADMIN BOUNDARY (src/web/routes/settings.js).

// Agent instruction files: when on, each channel folder gets a CLAUDE.md (the editable
// instructions, read by Claude) + an AGENTS.md symlink → CLAUDE.md (read by Codex), so the same
// instructions reach both engines and you can edit CLAUDE.md directly.
export function getAgentsFile() {
  return declaredValue("agentsFile", getSettings());
}
export function getAgentsInstructions() {
  return declaredValue("agentsInstructions", getSettings());
}

// Folder-scoped agent memory: when on, each channel folder gets a MEMORY.md the agent reads at
// the start of a task and updates as it learns durable facts about the channel. It lives INSIDE
// the channel folder (no cross-channel bleed) and is the confinement-safe substitute for Claude's
// global autoMemory (which stays off). Default on. Per-channel meta.memory can override.
export function getAgentMemory() {
  return declaredValue("agentMemory", getSettings());
}

// Background memory review (gateway/memory-review.js): after a delivered foreground turn, a small
// reviewer run reads the thread and saves what the model itself did not. `memoryReviewEvery` is
// the per-channel turn interval between reviews (0 = off; a turn that looks like a correction or
// decision reviews regardless); `memoryReviewModel` is the Claude model/alias the reviewer runs
// on (a cheap one — it only extracts facts) and `memoryReviewCodexModel` the Codex model it runs
// on in a conversation that approves Codex and not Claude Code; `memoryReviewNotify` posts
// "🧠 Memory updated" in the thread when the review saved something, so a wrong save is visible
// and correctable.
export const DEFAULT_MEMORY_REVIEW_EVERY = declaredField("memoryReviewEvery").default;
export function getMemoryReviewEvery() {
  const s = getSettings();
  // An empty value reads as unset here, not as 0 (off).
  const v = s.memoryReviewEvery;
  if (v === undefined || v === null || v === "") return DEFAULT_MEMORY_REVIEW_EVERY;
  return declaredValue("memoryReviewEvery", s);
}
// Claude Code's review model. Its default is the one the Claude Code adapter declares for its
// utility turn (getUtilityTurnModel below): one source, so Settings shows the model that runs.
export function getMemoryReviewModel() {
  return getUtilityTurnModel("claude");
}
// The ONE fixed model a license's restricted utility turn (the memory reviewer) runs on: the
// operator's value under the setting the harness names, else the small model the harness's own
// manifest declares (engines/adapters.js `utilityTurn`). Never a thread's or a channel's model.
// "" for a license that declares no such turn. For Claude Code this is getMemoryReviewModel().
// Both review models are shown in Settings through this one reader.
export function getUtilityTurnModel(engine) {
  const turn = utilityTurnOf(engine);
  if (!turn) return "";
  const v = getSettings()[turn.modelKey];
  return typeof v === "string" && v.trim() ? currentModel(v.trim(), engine) : turn.model;
}
// Antigravity's review model: no adapter of the harness itself declares the turn (the template is
// license-only), so the setting is read here, its default from the one declaration every
// Antigravity sign-in license's turn uses (engines/utility-turn.ts AGY_UTILITY_TURN).
export function getMemoryReviewAgyModel() {
  const v = getSettings()[AGY_UTILITY_TURN.modelKey];
  return typeof v === "string" && v.trim() ? v.trim() : AGY_UTILITY_TURN.model;
}
export function getMemoryReviewNotify() {
  return declaredValue("memoryReviewNotify", getSettings());
}

// Temporary public download links for one channel file (see gateway/public-file-links.js). OFF by
// default and deliberately so: it is the only capability that serves channel bytes to a caller
// with no gateway session, so an operator has to turn it on knowingly. Re-read on every fetch, so
// switching it off kills every outstanding link at once rather than at its next expiry. Needs
// `publicUrl` as well — without an address there is nothing to hand out.
export function getPublicFileLinksEnabled() {
  return declaredValue("publicFileLinksEnabled", getSettings());
}

// IMAP/SMTP email accounts (gateway/email-accounts.js). OFF by default: an admin turns it on in
// Settings before anyone sees the Email accounts sections, can connect a mailbox, or a run gets the
// email tools. Stored accounts are kept while it is off and come back when it is switched on.
export function getEmailAccountsEnabled() {
  return declaredValue("emailAccountsEnabled", getSettings(), { strict: true });
}

// Scheduled two-way Google Drive sync (see gateway/drivesync.js). Dormant unless enabled AND a
// service-account key file is set AND rclone is installed. Auth is a Workspace service account; the
// key file is a PATH (not a secret) and the subject is an email — neither is masked.
export const DRIVE_SYNC_CONFLICTS = ["newer", "older", "larger", "path1", "path2"];
export function getDriveSyncEnabled() {
  return declaredValue("driveSyncEnabled", getSettings());
}
export function getDriveSyncKeyFile() {
  return declaredValue("driveSyncKeyFile", getSettings());
}
// The service-account key pasted into the UI (raw JSON). A write-only secret: stored here but never
// returned to the client (see settingsForApi, which exposes only hasKey + the client_email). The
// engine materializes it to a chmod-600 file (drivesync.resolveDriveSyncKeyFile).
export function getDriveSyncKeyJson() {
  const v = getSettings().driveSyncKeyJson;
  return typeof v === "string" ? v : "";
}
// The service account's email, parsed from the pasted key — surfaced to the UI so the admin knows
// which address to share Drive folders with. Empty when no JSON key is stored / it can't be parsed.
export function getDriveSyncKeyEmail() {
  const raw = getDriveSyncKeyJson();
  if (!raw) return "";
  try {
    return String(JSON.parse(raw).client_email || "");
  } catch {
    return "";
  }
}
export function getDriveSyncSubject() {
  return declaredValue("driveSyncSubject", getSettings()); // optional domain-wide-delegation impersonation subject
}
export function getDriveSyncIntervalMinutes() {
  return declaredValue("driveSyncIntervalMinutes", getSettings());
}
export function getDriveSyncConflict() {
  return declaredValue("driveSyncConflict", getSettings());
}
export function getDriveSyncRclonePath() {
  return declaredValue("driveSyncRclonePath", getSettings()); // absolute path sidesteps the service unit's minimal PATH
}

// Codex blended $/1M-token rate used to ESTIMATE Codex run cost in the usage ledger (Codex reports
// no dollar cost). 0/unset → no estimate (cost left null, tokens still recorded). LEGACY fallback —
// the per-model rates below take precedence when a model matches.
export function getCodexRatePer1MTokens() {
  // Only a positive rate estimates anything: a stored 0 (or -0) reads as the default.
  return declaredValue("codexRatePer1MTokens", getSettings(), { above: 0 });
}

// Per-model Codex $/1M-token rates for the cost ESTIMATE (input / cached-input / output).
// Defaults verified against OpenAI's STANDARD API pricing table on 2026-09-13, and the GPT-6 Sol /
// GPT-6 Luna rows on 2026-09-24 (their 2026-09-22 launch prices), and GPT-6.1 Sol on
// 2026-10-22 (its 2026-09-29 launch price), and GPT-6.1 Terra on
// 2026-11-01 (its 2026-10-26 launch price), and GPT-6.2 Astra/Sol on
// 2026-11-18 (their 2026-11-17 launch prices), and GPT-6.3 Astra on
// 2026-12-14 (its 2026-12-11 launch price, unchanged from 6.2 Astra); admins can adjust
// them in Settings → Integrations. `cachedInput` prices the cached_input_tokens subset of input.
// Editable values are merged OVER these defaults, so a pricing change only needs the changed cell;
// the model list itself is fixed and intentionally small.
export const DEFAULT_CODEX_RATES = {
  "gpt-6.3-astra": { input: 8, cachedInput: 0.4, output: 40 },
  "gpt-6.2-astra": { input: 8, cachedInput: 0.4, output: 40 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6-astra": { input: 10, cachedInput: 1, output: 50 },
  "gpt-6.1-sol": { input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, output: 5 },
  "gpt-6-sol": { input: 2, cachedInput: 0.2, output: 10 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-5.6-sol": { input: 4, cachedInput: 0.4, output: 20 },
  "gpt-5.6": { input: 4, cachedInput: 0.4, output: 20 }, // alias for gpt-5.6-sol
  "gpt-5.6-terra": { input: 2, cachedInput: 0.2, output: 12 },
  "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2 },
  "gpt-5.5": { input: 5, cachedInput: 0.5, output: 30 },
  "gpt-5.4": { input: 2.5, cachedInput: 0.25, output: 15 },
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-5.4-nano": { input: 0.2, cachedInput: 0.02, output: 1.25 },
  "gpt-5.3-codex": { input: 1.75, cachedInput: 0.175, output: 14 }, // the Codex CLI's own family
};

// The admin UI historically saved the complete displayed table, including untouched defaults.
// When OpenAI changes a default, an old full snapshot would therefore shadow the corrected code
// forever. Treat only the exact retired defaults as inherited values; genuinely customized
// cells (anything else) remain authoritative. A subsequent Settings save persists the new table.
const RETIRED_CODEX_DEFAULTS = {
  "gpt-5.6-sol": { input: 5, cachedInput: 0.5, output: 30 },
  "gpt-5.6": { input: 5, cachedInput: 0.5, output: 30 },
  "gpt-5.6-terra": { input: 2.5, cachedInput: 0.25, output: 15 },
  "gpt-5.6-luna": { input: 1, cachedInput: 0.1, output: 6 },
};

function isExactRate(value, expected) {
  return value && expected && ["input", "cachedInput", "output"].every((key) => Number(value[key]) === expected[key]);
}

export function getCodexModelRates() {
  const stored = getSettings().codexModelRates || {};
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  const out = {};
  for (const [model, d] of Object.entries(DEFAULT_CODEX_RATES)) {
    const candidate = stored[model] || {};
    const s = isExactRate(candidate, RETIRED_CODEX_DEFAULTS[model]) ? {} : candidate;
    out[model] = { input: num(s.input, d.input), cachedInput: num(s.cachedInput, d.cachedInput), output: num(s.output, d.output) };
  }
  return out;
}

// Per-model Claude $/1M-token rates. Claude Code REPORTS a real dollar cost for every run the
// gateway launches, so these never price a gateway run — they exist for usage the gateway did not
// launch (../gateway/external-usage.js), where the only record is a transcript's token counts.
// Verified against platform.claude.com/docs/en/about-claude/pricing on 2026-09-23. `cacheWrite5m` /
// `cacheWrite1h` are the two cache-write TTLs and `cacheRead` the hit rate; the multipliers differ
// per family (Fable 5.1 reads at 0.025x, Opus/Sonnet 5.5 at 0.05x, others at 0.1x), which is why
// the rate is stored outright instead of derived. The 1M context window carries no premium on
// 4.6-and-later models, so there is no long-context multiplier here.
export const DEFAULT_CLAUDE_RATES = {
  // platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2, verified 2026-11-12.
  "claude-fable-5-2": { input: 8, cacheWrite5m: 10, cacheWrite1h: 16, cacheRead: 0.2, output: 40 },
  "claude-fable-5-1": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 0.25, output: 50 },
  "claude-mythos-5-1": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 0.25, output: 50 },
  "claude-fable-5": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, output: 50 },
  "claude-mythos-5": { input: 10, cacheWrite5m: 12.5, cacheWrite1h: 20, cacheRead: 1, output: 50 },
  // platform.claude.com/docs/en/about-claude/pricing, verified 2026-12-22.
  "claude-opus-5-6": { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
  "claude-opus-5-5": { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
  "claude-opus-5": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  "claude-opus-4-8": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  "claude-opus-4-7": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  "claude-opus-4-6": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  "claude-opus-4-5": { input: 5, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5, output: 25 },
  "claude-opus-4-1": { input: 15, cacheWrite5m: 18.75, cacheWrite1h: 30, cacheRead: 1.5, output: 75 },
  // Sonnet 5.5: platform.claude.com/docs/en/about-claude/pricing, verified 2026-10-21.
  // The Sonnet alias can resolve to 5.6 on Claude Code 2.1.354 and later.
  "claude-sonnet-5-6": { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 },
  "claude-sonnet-5-5": { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 },
  "claude-sonnet-5": { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.2, output: 10 },
  "claude-sonnet-4-6": { input: 3, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3, output: 15 },
  "claude-sonnet-4-5": { input: 3, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3, output: 15 },
  // Haiku 5.5: platform.claude.com/docs/en/about-claude/pricing, verified 2026-12-19 (prompts up
  // to 100K tokens; a longer prompt bills 5x, which this flat table does not model).
  "claude-haiku-5-5": { input: 0.1, cacheWrite5m: 0.125, cacheWrite1h: 0.2, cacheRead: 0.01, output: 0.5 },
  "claude-haiku-4-5": { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 },
  "claude-haiku-3-5": { input: 0.8, cacheWrite5m: 1, cacheWrite1h: 1.6, cacheRead: 0.08, output: 4 },
};

const CLAUDE_RATE_KEYS = ["input", "cacheWrite5m", "cacheWrite1h", "cacheRead", "output"];

export function getClaudeModelRates() {
  const stored = getSettings().claudeModelRates || {};
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  const out = {};
  for (const [model, d] of Object.entries(DEFAULT_CLAUDE_RATES)) {
    const s = stored[model] || {};
    out[model] = Object.fromEntries(CLAUDE_RATE_KEYS.map((key) => [key, num(s[key], d[key])]));
  }
  // An admin may price a model the defaults do not list yet (a launch between releases). Only a
  // fully specified rate is accepted, so a half-filled row can never silently zero a price.
  for (const [model, s] of Object.entries(stored)) {
    if (out[model] || !s || typeof s !== "object") continue;
    if (!CLAUDE_RATE_KEYS.every((key) => Number.isFinite(Number(s[key])) && Number(s[key]) >= 0)) continue;
    out[model] = Object.fromEntries(CLAUDE_RATE_KEYS.map((key) => [key, Number(s[key])]));
  }
  return out;
}

// Which model a run is CHARTED under when nothing recorded one. The gateway only began resolving
// the runtime model partway through its life, so older ledger rows carry no model at all — on the
// development deployment, 387 runs worth $990 and 443M tokens. Left alone they collapse into a
// single "model unknown" band that says nothing; attributed to the family that almost certainly
// answered them, the charts become readable again.
//
// This is ATTRIBUTION ONLY. It decides which band an already-recorded figure sits in; it never
// prices anything, so no spend is invented — and the dashboard still reports how many runs were
// attributed this way, so the assumption stays visible rather than becoming a silent claim. An
// engine with no entry here keeps its runs explicitly unknown.
export const DEFAULT_ASSUMED_MODELS = Object.freeze({
  claude: "claude-opus-5",
  codex: "gpt-5.6-sol",
  agy: "gemini-3.1-pro-low",
});

export function getAssumedModels() {
  const stored = getSettings().assumedModels || {};
  const out = { ...DEFAULT_ASSUMED_MODELS };
  for (const [engine, model] of Object.entries(stored)) {
    if (typeof engine !== "string" || !engine.trim()) continue;
    // An explicit empty string is a deliberate "leave these unknown", not a missing value.
    if (typeof model === "string") out[engine.trim()] = model.trim();
  }
  return out;
}

// Activation reactions, one list per chat system: each chat system's rule (field, default, syntax,
// controls) is declared in ./mention-reactions.ts.
export { validateMentionReactions, mentionReactionsFromSettings } from "./mention-reactions.ts";

export function getMentionReactions(platform = "slack") {
  return mentionReactionsFromSettings(getSettings(), platform);
}

function validTeamsReactionTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return "";
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value ? value : "";
}

export function getTeamsMentionReactionsUpdatedAt() {
  return validTeamsReactionTimestamp(getSettings().teamsMentionReactionsUpdatedAt);
}

// Org-level default access policy applied to each channel when the bot first joins/registers it.
// Captured onto the channel's meta at that moment (so changing this later only affects channels
// joined afterward; existing channels keep their stored value, missing = "approved"):
//   - "approved" → admins + all org-approved members (today's behavior)
//   - "admins"   → gateway admins only
//   - "none"     → locked: nobody until an admin or approved user is named on that channel's
//                  members list (the one way into a restricted channel).
// A stored "everyone" (retired: every member, approved or not) reads as "approved".
export { CHANNEL_ACCESS_MODES };
export function getDefaultChannelAccess() {
  return declaredValue("defaultChannelAccess", getSettings());
}

// Composio can operate in the existing independently supplied personal/shared-token mode, or in
// organization SDK mode. Missing defaults to personal so upgrades never change an installation's
// credential resolution. Switching this enum NEVER mutates either mode's stored credentials.
export const COMPOSIO_MODES = ["personal", "sdk"];
export function getComposioMode() {
  return declaredValue("composioMode", getSettings());
}
export function getComposioSdkApiKey() {
  const v = getSettings().composioSdkApiKey;
  return typeof v === "string" ? v.trim() : "";
}

export function getComposioSdkPolicy() {
  return normalizeComposioSdkPolicy(getSettings().composioSdkPolicy);
}

// Skills platform (src/gateway/skills). A GitHub token for private skill repositories and API
// rate limits — daemon-side only, never in a channel folder or an MCP config; write-only via the
// admin API. The sync interval in minutes (0 = off) and the always-on context estimate above
// which a channel profile is flagged (resolve.js).
export function getSkillsGithubToken() {
  const v = getSettings().skillsGithubToken;
  return typeof v === "string" ? v.trim() : "";
}
// Write credential for the one configured Git publishing destination. Source credentials live
// on their own skill_sources rows; keeping this separate prevents an unrelated private source
// from silently receiving a token with write access to the publishing repository.
export function getSkillsPublishGithubToken() {
  const v = getSettings().skillsPublishGithubToken;
  return typeof v === "string" ? v.trim() : "";
}
export function getSkillsSyncIntervalMinutes() {
  // A hand-edited fraction of a minute is kept as it is (the form rounds it down).
  return declaredValue("skillsSyncIntervalMinutes", getSettings(), { floor: false });
}
export function getSkillsContextWarnTokens() {
  return declaredValue("skillsContextWarnTokens", getSettings());
}
// Git publishing of authored/approved skills (src/gateway/skills/publish.js): the repository,
// branch and folder, and whether publishing is on. Empty repo = off.
export function getSkillsPublish() {
  const s = getSettings();
  return {
    repo: declaredValue("skillsPublishRepo", s),
    branch: declaredValue("skillsPublishBranch", s),
    // Its own rule (the form's is custom): leading and trailing slashes go, and "" stays "".
    subpath: typeof s.skillsPublishSubpath === "string" ? s.skillsPublishSubpath.trim().replace(/^\/+|\/+$/g, "") : declaredField("skillsPublishSubpath").default,
    mode: declaredValue("skillsPublishMode", s),
  };
}
// The shared secret GitHub signs push webhooks with (X-Hub-Signature-256). Write-only.
export function getSkillsWebhookSecret() {
  const v = getSettings().skillsWebhookSecret;
  return typeof v === "string" ? v.trim() : "";
}

// Organization-wide skill/connector grants. Unlike tokens these are not a fallback: they are the
// first tier of a live org + channel + user union resolved on every run (access-grants.js).
// `allowedMcps` is the organization's ONE list of selected catalog connections: a settings file
// that still stores the retired per-harness twin reads as the union of both (./connection-list.ts)
// and is written as one list by the next save of these grants.
export function getOrgAccessGrants() {
  const value = getSettings().accessGrants;
  return value && typeof value === "object" && !Array.isArray(value) ? withOneConnectionList(value) : {};
}

// Optional Slack ADMIN USER token (xoxp-…) for /delete. A bot token can only delete the bot's own
// messages; chat.delete with a workspace admin's user token can also delete other people's
// (workspace preferences permitting). Only ever used by the org-admin-gated /delete command —
// never handed to a run or an MCP config. Write-only via the admin API (masked on read).
export function getSlackAdminUserToken() {
  const v = getSettings().slackAdminUserToken;
  return typeof v === "string" ? v : "";
}

// Apps/integrations allowed to drive runs even though their messages carry a bot_id. Normally
// every bot message is ignored (reply-loop prevention); a message whose Slack app_id OR bot_id is
// on this list is let through — it must STILL contain a real @mention and come from an approved
// `user`, so there's no loop risk (the gateway's own posts use a different app_id). Stored as
// Slack app/bot IDs (e.g. "A07FPU6DA9E" for a Make.com scenario). Default: none.
export function getTrustedBotApps() {
  const v = getSettings().trustedBotApps;
  if (Array.isArray(v)) return v.map((s) => String(s).trim()).filter(Boolean);
  return [];
}

// Slug of the channel that receives an automatic self-diagnosis thread when a run errors
// ("" = feature off). Point it at the dev channel whose work folder is the gateway repo itself
// (e.g. "gateway-slack") so the diagnosis run can read the source it is diagnosing.
export function getErrorDiagnosisChannel() {
  const s = getSettings();
  return String(s.errorDiagnosisChannel || process.env.ERROR_DIAGNOSIS_CHANNEL || "").trim();
}

// Scheduler guardrails. The minimum interval (minutes) a recurring cron may fire at — schedules
// that would fire more often are rejected (default 60, i.e. at most hourly). Plus a ceiling on how
// many enabled schedules one channel may have. Both adjustable from Settings.
export function getScheduleMinIntervalMinutes() {
  return declaredValue("scheduleMinIntervalMinutes", getSettings());
}
export function getScheduleMaxPerChannel() {
  return declaredValue("scheduleMaxPerChannel", getSettings());
}

// Hours of silence before an opted-in user's thread gets a single "no-response" nudge. Default 24.
export function getNoResponseReminderHours() {
  return declaredValue("noResponseReminderHours", getSettings());
}

// Org-level default for the no-response nudge, captured onto a user's record when the bot first
// sees them (so changing this later only affects new users; the "apply to all" button pushes it
// onto existing ones). Default off — nudges stay opt-in unless an admin turns this on.
export function getDefaultNudges() {
  return declaredValue("defaultNudges", getSettings());
}

// Old user rows predate the personal preference. Until first sight/backfill, interpret an absent
// value through the current organization default instead of silently opting somebody in or out.
export function userNudgesEnabled(user) {
  if (!user || typeof user !== "object") return false;
  return typeof user?.nudges === "boolean" ? user.nudges : getDefaultNudges();
}

// Personal "pending-response" follow-up digests. When on (default), each approved user gets a DM
// at the configured hours listing the threads (in channels the bot is in) that are awaiting their
// reply — a thread they took part in where someone else spoke last and they haven't ✅'d it.
export function getFollowupRemindersEnabled() {
  return declaredValue("followupRemindersEnabled", getSettings());
}
// Local hours (in the configured timezone) at which the digest fires. Default 08:00 and 14:00.
export function getFollowupDigestHours() {
  const v = getSettings().followupDigestHours;
  if (Array.isArray(v)) {
    const clean = [...new Set(v.map((h) => Math.floor(Number(h))).filter((h) => Number.isInteger(h) && h >= 0 && h <= 23))];
    if (clean.length) return clean;
  }
  return [8, 14];
}
// IANA timezone the digest hours are interpreted in. Default Europe/Bucharest.
export function getFollowupTimeZone() {
  const v = getSettings().followupTimeZone;
  return typeof v === "string" && v.trim() ? v.trim() : "Europe/Bucharest";
}
// The reaction shown on a thread's first message for each state (working, waiting, done, later).
export function getThreadStatusReactions() {
  return threadStatusReactionsFromSettings(getSettings());
}
// Reactions that mark a thread "done" (clears it from your follow-ups). Default ✅ and ✔️.
export function getFollowupDoneReactions() {
  const v = getSettings().followupDoneReactions;
  if (Array.isArray(v)) {
    const clean = v.map((s) => String(s).trim().replace(/^:|:$/g, "").toLowerCase()).filter(Boolean);
    if (clean.length) return clean;
  }
  return ["white_check_mark", "heavy_check_mark"];
}

// Model context window (tokens) used to show "ctx N%" in replies. Default 200k.
export function getContextWindow() {
  return declaredValue("contextWindow", getSettings());
}

// Org-level conversation templates. The channel template is copied once when a non-DM is first
// registered; DM templates remain live selections that DMs resolve on every run.
// A template holds ONE list of selected catalog connections (`allowedMcps`); a stored template
// that still carries the retired per-harness twin reads as the union of both.
const DM_TEMPLATE_DEFAULT = { skills: [], skillTemplate: "", allowedMcps: [], model: "", effort: "", adminMode: false, allowBash: false, allowNetwork: false, autoMode: false, cleanMode: false, engine: "" };
const CHANNEL_TEMPLATE_DEFAULT = { ...DM_TEMPLATE_DEFAULT, allowBash: true, allowNetwork: true, autoMode: true };
export function getChannelTemplate() {
  const t = getSettings().channelTemplate;
  return withOneConnectionList({ ...CHANNEL_TEMPLATE_DEFAULT, ...(t && typeof t === "object" && !Array.isArray(t) ? t : {}) });
}
export function applyChannelTemplate(meta) {
  if (meta?.isDM) return meta;
  // Templates store canonical flags, not a profile label. Removing the base record's explicit
  // "read" marker lets channelProfile() derive the selected profile from the copied flags.
  const template = getChannelTemplate();
  // Retain the saved default while omitting its inactive Enterprise skill assignment for new
  // Free channels. Otherwise the store would refuse ordinary channel registration on downgrade.
  if (!enterpriseFeatureEnabled("skillTemplates")) template.skillTemplate = "";
  return { ...meta, ...template, profile: undefined };
}
export function getDmTemplates() {
  const t = getSettings().dmTemplates || {};
  return {
    user: withOneConnectionList({ ...DM_TEMPLATE_DEFAULT, ...(t.user || {}) }),
    admin: withOneConnectionList({ ...DM_TEMPLATE_DEFAULT, ...(t.admin || {}) }),
  };
}
export function getDmTemplate(name) {
  return getDmTemplates()[name] || DM_TEMPLATE_DEFAULT;
}

// Admin UI password: a UI-managed value (settings.json) takes precedence over ADMIN_PASSWORD
// from the environment, so it can be changed from Settings without editing .env. Empty = open.
export function getAdminPassword() {
  const s = getSettings();
  if (typeof s.adminPassword === "string" && s.adminPassword) return s.adminPassword;
  return process.env.ADMIN_PASSWORD || "";
}

// HTTP run API key: a bearer credential for POST /api/runs + GET /api/runs/:id, so an automation
// (Make.com, a cron, …) can fire runs without an admin session cookie. UI-managed (settings.json)
// wins over CG_API_KEY in the environment. Empty = the run API accepts only an admin session (and,
// on a loopback bind with no admin password, the usual local-open default).
export function getApiKey() {
  const s = getSettings();
  if (typeof s.apiKey === "string" && s.apiKey) return s.apiKey;
  return process.env.CG_API_KEY || "";
}

// License key (src/ee/license.js). Stored here rather than in src/ee/ so that settingsForApi and
// the secrets allowlist can read it without importing the proprietary directory — the RULE, though,
// has exactly one home: UI-managed settings.json wins, CHANNELGATE_LICENSE_KEY is the bootstrap
// source for a container that has never had an admin session. Never returned by a listing (only
// hasLicenseKey/licenseKeyLast4 below) and revealable one at a time via /api/secrets/reveal.
export function getLicenseKey() {
  const s = getSettings();
  if (typeof s.licenseKey === "string" && s.licenseKey.trim()) return s.licenseKey.trim();
  return String(process.env.CHANNELGATE_LICENSE_KEY || "").trim();
}

function last4(v) {
  return v ? String(v).slice(-4) : "";
}

// The getter whose value GET /api/settings lists for each declared key (./gateway-settings.ts
// `listing`), so the listing applies the same environment fallback and normalisation as every
// other reader. A secret's getter feeds only its has/last4. A declared key without a reader lists
// its stored value (a secret: presence and last four of the stored value).
// Which checks an update runs: "auto" (quick checks for a candidate whose CI passed) or "full".
// The update runner reads the same key straight from settings.json, because it imports only Node
// built-ins; this getter is the daemon-side reading of it. The key is omitted from the listing.
export function getUpdateChecks() {
  return getSettings().updateChecks ?? declaredField("updateChecks").default;
}

export const GATEWAY_SETTING_READERS = Object.freeze({
  slackBotToken: () => resolveSlackConfig().botToken,
  slackAppToken: () => resolveSlackConfig().appToken,
  slackSigningSecret: () => resolveSlackConfig().signingSecret,
  slackAdminUserToken: () => getSlackAdminUserToken(),
  sessionKeepalive: () => getSettings().sessionKeepalive ?? process.env.SESSION_KEEPALIVE ?? declaredField("sessionKeepalive").default,
  contextWindow: () => getContextWindow(),
  engine: () => getEngine(),
  enginePool: () => getEnginePool(),
  engineEnabled: () => getEngineEnabledMap(),
  modelShortcuts: () => getModelShortcuts(),
  engineFallback: () => getEngineFallback(),
  engineFallbackMode: () => getEngineFallbackMode(),
  maxConcurrentRuns: () => getRunConcurrency().maxConcurrentRuns,
  reservedInteractiveRuns: () => getRunConcurrency().reservedInteractiveRuns,
  agentsFile: () => getAgentsFile(),
  agentsInstructions: () => getAgentsInstructions(),
  agentMemory: () => getAgentMemory(),
  memoryReviewEvery: () => getMemoryReviewEvery(),
  memoryReviewModel: () => getMemoryReviewModel(),
  memoryReviewCodexModel: () => getUtilityTurnModel("codex"),
  memoryReviewAgyModel: () => getMemoryReviewAgyModel(),
  memoryReviewNotify: () => getMemoryReviewNotify(),
  composioMcpUrl: () => getSettings().composioMcpUrl ?? process.env.COMPOSIO_MCP_URL ?? declaredField("composioMcpUrl").default,
  composioMode: () => getComposioMode(),
  googleWorkspaceOAuthClientId: () => declaredValue("googleWorkspaceOAuthClientId", getSettings()),
  googleWorkspaceOAuthClientSecret: () => getSettings().googleWorkspaceOAuthClientSecret || "",
  composioSdkApiKey: () => getComposioSdkApiKey(),
  composioSdkPolicy: () => normalizeComposioSdkPolicy(getSettings().composioSdkPolicy),
  perplexityResearchEnabled: () => getPerplexityResearchConfig().enabled,
  perplexitySessionToken: () => getPerplexityResearchConfig().sessionToken,
  emailAccountsEnabled: () => getEmailAccountsEnabled(),
  publicFileLinksEnabled: () => getPublicFileLinksEnabled(),
  driveSyncEnabled: () => getDriveSyncEnabled(),
  driveSyncKeyFile: () => getDriveSyncKeyFile(),
  driveSyncKeyJson: () => getDriveSyncKeyJson(),
  driveSyncSubject: () => getDriveSyncSubject(),
  driveSyncRclonePath: () => getDriveSyncRclonePath(),
  driveSyncIntervalMinutes: () => getDriveSyncIntervalMinutes(),
  driveSyncConflict: () => getDriveSyncConflict(),
  publicUrl: () => getPublicUrl(),
  platformUrl: () => getSettings().platformUrl ?? process.env.CHANNELGATE_PLATFORM_URL ?? "",
  appleAppIds: () => getAppleAppIds().join(", "),
  trustProxy: () => getTrustProxy(),
  mentionReactions: () => getMentionReactions(),
  threadStatusReactions: () => getThreadStatusReactions(),
  teamsMentionReactions: () => getMentionReactions("msteams"),
  googleChatMentionReactions: () => getMentionReactions("googlechat"),
  approvalLinks: () => getApprovalLinks(),
  aiTestingUsers: () => getAiTestingUsers(),
  showMessageCost: () => getShowMessageCost(),
  whisperEnabled: () => getWhisperEnabled(),
  transcriptionProvider: () => getMediaTranscriptionConfig().provider,
  transcriptionGeminiModel: () => getMediaTranscriptionConfig().model,
  transcriptionGeminiApiKey: () => getMediaTranscriptionConfig().apiKey,
  progressView: () => getProgressView(),
  googleChatServiceAccountJson: () => resolveGoogleChatConfig().serviceAccountJson,
  googleChatConnection: () => resolveGoogleChatConfig().connection,
  googleChatSubscription: () => resolveGoogleChatConfig().subscription,
  googleChatReactionTopic: () => resolveGoogleChatConfig().reactionTopic,
  googleChatTextTriggers: () => resolveGoogleChatConfig().textTriggers,
  googleChatAppServiceAccount: () => resolveGoogleChatConfig().appServiceAccount,
  googleChatCodeSpaces: () => resolveGoogleChatConfig().codeSpaces,
  googleChatProjectNumber: () => resolveGoogleChatConfig().projectNumber,
  googleChatBotUserId: () => resolveGoogleChatConfig().botUserId,
  teamsAppId: () => resolveTeamsConfig().appId,
  teamsAppPassword: () => resolveTeamsConfig().appPassword,
  teamsTenantId: () => resolveTeamsConfig().tenantId,
  teamsAllMessageEvents: () => resolveTeamsConfig().allMessageEvents,
  teamsMeetingTranscripts: () => resolveTeamsConfig().meetingTranscripts,
  teamsFilesEnabled: () => resolveTeamsConfig().filesEnabled,
  teamsFileDriveIds: () => resolveTeamsConfig().fileDriveIds,
  voiceCallsEnabled: () => getVoiceCallConfig().enabled,
  geminiApiKey: () => getVoiceCallConfig().apiKey,
  voiceCallModel: () => getVoiceCallConfig().model,
  voiceCallVoice: () => getVoiceCallConfig().voice,
  voiceDefaultProvider: () => getVoiceCallConfig().defaultProvider,
  voiceChatgptEnabled: () => getVoiceCallConfig().chatgpt.enabled,
  voiceChatgptLogin: () => getVoiceCallConfig().chatgpt.login,
  voiceChatgptModel: () => getVoiceCallConfig().chatgpt.model,
  voiceChatgptAllowanceMinutes: () => getVoiceCallConfig().chatgpt.allowanceMinutes,
  iosCallsEnabled: () => getIosCallConfig().enabled,
  apnsTeamId: () => getIosCallConfig().teamId,
  apnsKeyId: () => getIosCallConfig().keyId,
  apnsBundleId: () => getIosCallConfig().bundleId,
  apnsPrivateKey: () => getIosCallConfig().privateKey,
  logoColor: () => getLogoColor(),
  scheduleMinIntervalMinutes: () => getScheduleMinIntervalMinutes(),
  scheduleMaxPerChannel: () => getScheduleMaxPerChannel(),
  noResponseReminderHours: () => getNoResponseReminderHours(),
  defaultNudges: () => getDefaultNudges(),
  followupRemindersEnabled: () => getFollowupRemindersEnabled(),
  followupDigestHours: () => getFollowupDigestHours(),
  followupTimeZone: () => getFollowupTimeZone(),
  followupDoneReactions: () => getFollowupDoneReactions(),
  trustedBotApps: () => getTrustedBotApps(),
  defaultChannelAccess: () => getDefaultChannelAccess(),
  adminPassword: () => getAdminPassword(),
  licenseKey: () => getLicenseKey(),
  codexRatePer1MTokens: () => getCodexRatePer1MTokens(),
  codexModelRates: () => getCodexModelRates(),
  claudeModelRates: () => getClaudeModelRates(),
  assumedModels: () => getAssumedModels(),
  containerCli: () => getContainerRuntime().cli,
  containerImage: () => getContainerRuntime().image,
  containerIdleMinutes: () => getContainerRuntime().idleMinutes,
  containerMaxRunning: () => getContainerRuntime().maxRunning,
  containerPidsLimit: () => getContainerRuntime().pidsLimit,
  containerMemory: () => getContainerRuntime().memory,
  containerCpus: () => getContainerRuntime().cpus,
  containerFullAccessHome: () => getContainerRuntime().fullAccessHome,
  fsRoots: () => getContainerRuntime().fsRoots,
  privateMcpHosts: () => getPrivateMcpHosts(),
  containerEgressMode: () => getContainerRuntime().egressMode,
  containerEgressSecretsStrict: () => getContainerRuntime().egressSecretsStrict,
  containerClaudeOauthToken: () => getContainerClaudeOauthToken(),
  apiKey: () => getApiKey(),
  skillsGithubToken: () => getSkillsGithubToken(),
  skillsSyncIntervalMinutes: () => getSkillsSyncIntervalMinutes(),
  skillsContextWarnTokens: () => getSkillsContextWarnTokens(),
  skillsPublishRepo: () => getSkillsPublish().repo,
  skillsPublishBranch: () => getSkillsPublish().branch,
  skillsPublishSubpath: () => getSkillsPublish().subpath,
  skillsPublishMode: () => getSkillsPublish().mode,
  skillsPublishGithubToken: () => getSkillsPublishGithubToken(),
  skillsWebhookSecret: () => getSkillsWebhookSecret(),
  accessGrants: () => getOrgAccessGrants(),
  dmTemplates: () => getDmTemplates(),
  channelTemplate: () => getChannelTemplate(),
});

// Listing path → value for every declared key the listing carries: a plain key's value at its
// path, a secret's presence (and last four) at its has/last4 paths and NEVER its value.
// `fields` is the table; a test passes its own to prove a new secret is masked by default.
export function listedGatewaySettings(fields = GATEWAY_SETTINGS_FIELDS) {
  const stored = getSettings();
  /** @type {Record<string, unknown>} */
  const values = {};
  for (const field of fields) {
    const listing = gatewaySettingListing(field);
    if (listing === "omitted") continue;
    const read = Object.hasOwn(GATEWAY_SETTING_READERS, field.name) ? GATEWAY_SETTING_READERS[field.name]
      : () => (Object.hasOwn(stored, field.name) ? stored[field.name] : undefined);
    const value = read();
    if ("path" in listing) values[listing.path] = value;
    else {
      values[listing.has] = Boolean(value);
      if (listing.last4) values[listing.last4] = last4(value);
    }
  }
  return values;
}

// The listed values no single declared key holds: computed from several keys, option lists the
// gateway ships, live state, the version stamp and the legacy alias. A `...name` entry is spliced
// into its level (GATEWAY_SETTINGS_LISTING_ORDER).
function derivedListing() {
  const chat = resolveGoogleChatConfig();
  return {
    // Echo this back on a PUT to get compare-and-swap semantics: the save is refused (409) if
    // anything wrote settings in between, instead of silently reverting the other writer.
    settingsVersion: getSettingsVersion(),
    // A service-account key is a private key: only its client_email is echoed, because that is the
    // identity an operator has to share with their Workspace admin.
    "googleChat.serviceAccountEmail": googleChatServiceAccountEmail(),
    "googleChat.eventsEndpoint": googleChatEventsEndpoint(),
    "googleChat.interactive": googleChatInteractive(chat),
    "googleChat.connectionSummary": googleChatConnectionSummary(chat),
    "googleChat.configured": hasGoogleChatConfig(),
    "googleChat.missing": googleChatConfigMissing(),
    "teams.configured": hasTeamsConfig(),
    // What the operator must paste into the Azure bot registration. Empty when no public URL is
    // set, which is exactly when Teams cannot receive anything.
    "teams.messagingEndpoint": teamsMessagingEndpoint(),
    "...engineDefaultModels": Object.fromEntries(ENGINES.map((id) => [adapterOr(id).defaultModelKey, getDefaultModel(id)])),
    "...engineDefaultEfforts": Object.fromEntries(ENGINES.map((id) => [adapterOr(id).defaultEffortKey, getDefaultEffort(id)])),
    // One entry per Anthropic-compatible provider, so the admin UI renders a card per harness
    // instead of carrying a hard-coded copy of the table.
    qwenProviders: qwenProviderSettings(),
    terminalHarnesses: terminalHarnessSetup().filter((card) => !isRemovedLicense(card.id)),
    "voiceCalls.models": [...VOICE_CALL_MODELS],
    "voiceCalls.voices": [...VOICE_CALL_VOICES],
    "voiceCalls.chatgpt.models": [...CHATGPT_VOICE_MODELS],
    "voiceCalls.chatgpt.logins": voiceChatgptLoginOptions(),
    "voiceCalls.chatgpt.meter": voiceMinutesView(),
    codexFallback: getEngineFallback(), // legacy key — same value, kept for older API clients
    driveSyncKeyEmail: getDriveSyncKeyEmail(),
    hasStoredApiKey: Boolean(getSettings().apiKey),
  };
}

// Path → value pairs as one nested object, in GATEWAY_SETTINGS_LISTING_ORDER at every level.
/** @returns {Record<string, any>} */
function assembleListing(values) {
  /** @type {Record<string, any>} */
  const out = {};
  const place = (at, value) => {
    const spread = /^(?:(.+)\.)?\.\.\.[A-Za-z]\w*$/.exec(at);
    const parts = spread ? (spread[1] ? spread[1].split(".") : []) : at.split(".");
    const last = spread ? "" : parts.pop();
    let target = out;
    for (const part of parts) target = Object.hasOwn(target, part) ? target[part] : (target[part] = {});
    if (spread) Object.assign(target, value);
    else target[last] = value;
  };
  for (const at of GATEWAY_SETTINGS_LISTING_ORDER) {
    if (!Object.hasOwn(values, at)) throw new Error(`the settings listing order names ${at}, which nothing lists`);
    place(at, values[at]);
  }
  const ordered = new Set(GATEWAY_SETTINGS_LISTING_ORDER);
  for (const [at, value] of Object.entries(values)) if (!ordered.has(at)) place(at, value);
  return out;
}

// Admin view for the UI. Deliberately carries NO secret values — only has*/last4 for display.
// Returning every token here made the blast radius of any admin-surface weakness the whole
// workspace's credentials at once. The UI fetches one value at a time from POST
// /api/secrets/reveal, which re-prompts for the admin password (see src/web/secrets.js).
// Generated from the table (./gateway-settings.ts `listing`): a secret can only be listed as
// presence and last four, and a new secret with no listing declared is masked the same way.
export function settingsForApi() {
  const listed = listedGatewaySettings();
  const derived = derivedListing();
  // A derived value never replaces a declared one (a secret's presence above all).
  for (const at of Object.keys(derived)) if (Object.hasOwn(listed, at)) throw new Error(`the settings listing derives ${at}, which a declared key lists`);
  return assembleListing({ ...listed, ...derived });
}
