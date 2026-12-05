import { normalizeMeetingTranscriptSettings } from "../../platforms/msteams/meeting-transcript-settings.ts";
import { whisperStatus } from "../../gateway/whisper-status.ts";
import { normalizePrivateMcpHosts } from "../../config/private-mcp-hosts.js";
import { parsePushKey } from "../../gateway/voice/apns.ts";
import { CHATGPT_VOICE_MODELS, DEFAULT_CHATGPT_VOICE_LOGIN, VOICE_PROVIDERS, isChatgptVoiceLogin, isVoiceProvider } from "../../gateway/voice/providers.ts";
import { licenseRecord } from "../../engines/license-state.js";
import { MAX_ALLOWANCE_MINUTES } from "../../gateway/voice/voice-minutes.ts";
import { normalizeLogoColor } from "../../config/appearance.js";
import { assertEngineSelectable } from "../../engines/selection.js";
import { assertNewConnectionSelections, CONNECTION_LIST_ID, oneConnectionList } from "../../gateway/connection-selection.ts";
import { connectionCatalog } from "../../gateway/connection-availability.ts";
// Settings + lifecycle admin routes: daemon settings (Slack tokens + options), on-demand
// secret reveal, gateway self-update, daemon restart/stop, Slack reconnect/disconnect, the
// filesystem browser, and UI reference data (/skills, /mcp/available). Split from admin.js;
// mounted by createAdminRouter so every URL is unchanged.
import { hasComposioSdkEntitlement } from "../../ee/composio-entitlement.js";
import { normalizeComposioSdkPolicy } from "../../config/composio-sdk-policy.js";
import { hasAutomaticUpdateEntitlement, MANUAL_UPDATE_MESSAGE } from "../../ee/update-entitlement.js";
import { Router } from "express";
import { syncWorkspaceSkillsOrThrow } from "../../gateway/skills/workspace-sync.js";
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { forbiddenWorkDirReason } from "../../gateway/workdir-boundary.js";
import { allowedFsRoot, allowedFsRoots, allowedRootFor, listSubfolderNames, resolveWithinRoots, resolveWithinRoot, pathWithin, hashPassword, verifyPassword } from "../security.js";
import { listAvailableSkills } from "../../gateway/folders.js";
import { getSkill, listSkills as listCatalogSkills } from "../../gateway/skills/catalog.js";
import { foreignPersonalSkillError, newForeignPersonalSkillGrants } from "../../gateway/access-grants.js";
import { workspaceAssignmentsAtPath } from "../../gateway/workspace-assignments.js";
import { listChannels, getChannelsIndex } from "../../config/store.js";
import { requireAdapter, modelBelongsToEngine, effortBelongsToModel, isLicenseListedModel } from "../../engines/registry.js";
import {
  getAdminPassword,
  getSettings,
  getRunConcurrency,
  settingsForApi,
  saveSettings,
  isPerplexitySessionToken,
  isGeminiApiKey, VOICE_CALL_MODELS, VOICE_CALL_VOICES,
  normalizePublicUrl,
  parseAppleAppIds,
  applySettingsToEnv,
  resolveSlackConfig,
  hasSlackConfig,
  ENGINES,
  getEngine,
  isEngineEnabled,
  getDmTemplates,
  getOrgAccessGrants,
  getChannelTemplate,
  APPROVAL_LINK_MODES,
  normalizeTrustProxy,
  AI_TESTING_USER_ID_RE,
  CHANNEL_ACCESS_MODES,
  ENGINE_FALLBACK_MODES,
  DEFAULT_CODEX_RATES,
  DRIVE_SYNC_CONFLICTS,
  COMPOSIO_MODES,
  hasGoogleChatConfig,
  googleChatConfigMissing,
  resolveGoogleChatConfig,
  hasTeamsConfig,
  resolveTeamsConfig,
  validateTeamsFileDriveIds,
  validateMentionReactions,
  CONTAINER_CLIS,
  CONTAINER_IMAGE_RE,
  CONTAINER_MEMORY_RE,
  CONTAINER_CPUS_RE,
  getSettingsVersion,
} from "../../config/settings.js";
import { platformUiManifest } from "../../platforms/registry.js";
import { isServiceAccountJson, syncAllNow, driveSyncStatusAll } from "../../gateway/drivesync.js";
import { parseServiceAccount } from "../../platforms/googlechat/auth.js";
import { isSubscriptionName } from "../../platforms/googlechat/pubsub.js";
import { isTopicName } from "../../platforms/googlechat/workspace-events.js";
import { parseTextTriggers } from "../../platforms/text-triggers.js";
import { logEvent } from "../../util/logger.js";
import { checkForUpdate, startUpdate } from "../../gateway/updater.js";
import { isValidModel } from "../../engines/model-shape.ts";
import { MODEL_SHORTCUT_NAME_RE, MAX_MODEL_SHORTCUTS, effortShortcut } from "../../config/model-shortcuts.js";
// Organization-wide environment secrets. WRITE-ONLY, exactly like the per-channel ones:
// listOrgEnv is the only shape that may leave the process (config/scoped-env.js).
import { listOrgEnv, patchOrgEnv, patchSecretEntry } from "../../config/scoped-env.js";
import { normalizeEnvName, parseExposureChange, swapRuleFieldsFrom } from "../../config/channel-env.js";
import { detectServiceManager, requestShutdown, restartExitCode } from "../../gateway/shutdown.js";
import { invalidateAllSessions, authEnabled, adminSession, requireRecentAdminAuth, passkeysConfigured } from "../auth.js";
import { readSecret } from "../secrets.js";
// The shared admin principal — one password, no personal identity behind an admin-UI action.
import { ADMIN_UI_ACTOR } from "../../config/channel-audit.js";
import { DefaultLicenseError, makeDefaultLicense } from "../../gateway/default-license.ts";
import { invalidModelOrEffort, cleanConversationTemplate, cleanDmTemplate, cleanAccessGrants } from "./helpers.js";
import { engineLabel, engineUiManifest, isGatewayWideLicense, isRemovedLicense, refreshEngineModels } from "../../engines/registry.js";
// The Anthropic-compatible provider table — one settings card, one credential pair, per entry.
import { QWEN_PROVIDERS } from "../../engines/qwen.js";
import { gatewayCodexLoginStatus, startGatewayCodexLogin, cancelGatewayCodexLogin } from "../../gateway/channel-codex-login.js";
import { normalizeLicensePool } from "../../gateway/license-pool.js";

// Caller-supplied labels that go into an audit row (a rejected reveal's scope/field/id). Names,
// never values — and bounded, so a padded request body cannot inflate the events table.
const clipLabel = (v) => String(v ?? "").slice(0, 120);

const ORG_SECRET_ACTOR = "admin UI";

export function createSettingsRouter({
  slack,
  transports = null,
  instanceId = "",
  startGatewayUpdate = startUpdate,
  restartCoordinator,
} = {}) {
  const router = Router();

  // The shared login is the gateway service account's own CODEX_HOME. The CLI receives a key
  // only on stdin, and these admin-session routes return status or a device code, never auth.json.
  router.get("/gateway/codex-login", async (_req, res, next) => {
    try { res.json(await gatewayCodexLoginStatus()); } catch (error) { next(error); }
  });
  router.post("/gateway/codex-login", async (req, res, next) => {
    try {
      res.status(202).json(await startGatewayCodexLogin(req.body?.method, { key: req.body?.key }));
    } catch (error) {
      if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
      next(error);
    }
  });
  router.delete("/gateway/codex-login", (_req, res) => res.json({ cancelled: cancelGatewayCodexLogin() }));

  // The ONE settings representation. The admin UI repaints from whatever a request returns —
  // the initial GET, the response to a successful save, or the 409 that refuses a stale one — so
  // all three must carry the same shape, or a repaint would blank the fields the other two omit.
  // What a save made from a stale page gets back: the reason, and the CURRENT settings so the
  // page can show what it now has instead of guessing.
  const staleSettingsResponse = () => ({
    error: "These settings changed elsewhere since this page loaded — nothing was saved. The latest values are shown; re-apply your change and save again.",
    code: "settings_version_conflict",
    stale: true,
    ...settingsPayload(),
  });
  const settingsPayload = (slackSnap = null) => ({
    ...settingsForApi(),
    engines: engineUiManifest(),
    composioSdk: { tier: "enterprise", status: "beta", entitled: hasComposioSdkEntitlement() },
    // "Voice notes" on is not "installed": the card names what is missing on this host.
    whisperStatus: whisperStatus(),
    // Live connection state per non-Slack surface, next to its stored credentials. The manifest
    // comes from the platform registry so a newly added adapter appears here without another
    // edit in this file.
    platforms: platformUiManifest().map((manifest) => ({
      ...manifest,
      connection: transports?.[manifest.id]?.snapshot?.() ?? { status: "disconnected", connected: false },
    })),
    slack: slackSnap ?? slack?.snapshot?.() ?? { status: "disconnected", connected: false },
  });

  // ── Settings (Slack tokens + daemon options) ─────────────────────────────────
  // Settings → Google Drive sync → "Sync all now": start one sweep over every linked channel now.
  // Returns at once; the page polls /drive-sync/status for per-channel outcomes.
  router.post("/drive-sync/sync-all", async (_req, res, next) => {
    try {
      const result = await syncAllNow();
      if (result.started) await logEvent("drivesync_manual", { scope: "all", channels: result.channels, source: "admin-ui" });
      res.json(result);
    } catch (e) {
      next(e);
    }
  });

  router.get("/drive-sync/status", async (_req, res, next) => {
    try {
      res.json(await driveSyncStatusAll());
    } catch (e) {
      next(e);
    }
  });

  router.get("/settings", async (_req, res, next) => {
    try {
      await refreshEngineModels();
      res.json(settingsPayload());
    } catch (e) {
      next(e);
    }
  });

  // Reveal ONE stored secret, on demand. Listing endpoints return has*/last4 only; this is the
  // single way to see a value. Full individual sessions require recent authentication;
  // before first enrollment the bootstrap password remains the reauthentication credential.
  // Audit the account and requested names, never the secret value or password.
  router.post("/secrets/reveal", async (req, res, next) => {
    // Destructured OUTSIDE the try: the catch below audits the REFUSED request, and it can only
    // name what was asked for if these are in scope there.
    const { scope = "", field = "", id = "", password = "" } = req.body ?? {};
    const session = adminSession(req);
    const accountId = session?.accountId;
    const actor = accountId ? `admin:${accountId}` : ADMIN_UI_ACTOR;
    const identity = session?.account?.userId ? { userId: session.account.userId } : {};
    try {
      // Re-authenticate even though a valid session got here: a borrowed session should not be
      // able to drain every credential silently. Skipped only when no password is configured at
      // all, in which case there is nothing to re-enter.
      let enrolled = passkeysConfigured() || adminSession(req)?.method === 'password-slack';
      let authorized = enrolled ? requireRecentAdminAuth(req) : !authEnabled() || await verifyPassword(String(password), getAdminPassword());
      // The first enrollment may finish while scrypt yields. Its permanent mode change and
      // session revocation apply to this request too, before any secret is returned.
      if (passkeysConfigured() || adminSession(req)?.method === 'password-slack') { enrolled = true; authorized = requireRecentAdminAuth(req); }
      if (!authorized) {
        await logEvent("secret_reveal_denied", { scope: clipLabel(scope), field: clipLabel(field), id: clipLabel(id), actor, author: actor, ...identity });
        return res.status(enrolled ? 403 : 401).json({ error: enrolled ? "Verify your sign-in again before revealing a secret." : "Wrong password", ...(enrolled ? { code: "reauth_required" } : {}) });
      }
      const value = await readSecret({ scope, field, id: String(id) });
      if (enrolled && !requireRecentAdminAuth(req)) return res.status(403).json({ error: "Verify your sign-in again before revealing a secret.", code: "reauth_required" });
      await logEvent("secret_revealed", { scope, field, id, actor, author: actor, ...identity });
      res.json({ value });
    } catch (e) {
      // A REFUSED reveal is audited too. readSecret throws for anything off the allowlist, and
      // this handler used to answer 400 before any logEvent ran — so someone holding a stolen
      // session could sweep the endpoint for revealable field names and leave no trace at all
      // (only a wrong password logged anything). Names only: the requested scope/field/id are
      // caller-supplied labels, never a stored value, and they are clipped so a padded request
      // body can't inflate the audit row.
      if (/unknown scope|not revealable|unknown user/.test(e.message)) {
        await logEvent("secret_reveal_rejected", { scope: clipLabel(scope), field: clipLabel(field), id: clipLabel(id), actor, author: actor, ...identity, reason: e.message });
        return res.status(400).json({ error: e.message });
      }
      next(e);
    }
  });

  router.put("/settings", async (req, res, next) => {
    try {
      await refreshEngineModels();
      const body = req.body ?? {};
      // A page painted from older settings is told so BEFORE its values are judged: it may name a
      // license deleted since, and "unknown engine" (400) would hide that the page is simply stale
      // and can repaint itself. The save itself re-checks the version atomically below.
      const pageVersion = typeof body.settingsVersion === "string" || typeof body.settingsVersion === "number" ? String(body.settingsVersion).trim() : "";
      if (pageVersion !== "" && pageVersion !== getSettingsVersion()) return res.status(409).json(staleSettingsResponse());
      const patch = {};
      // Tokens are write-only: only overwrite when a non-empty value is provided.
      if (typeof body.slackBotToken === "string" && body.slackBotToken) patch.slackBotToken = body.slackBotToken.trim();
      if (typeof body.slackAppToken === "string" && body.slackAppToken) patch.slackAppToken = body.slackAppToken.trim();
      if (typeof body.slackSigningSecret === "string" && body.slackSigningSecret) patch.slackSigningSecret = body.slackSigningSecret.trim();
      // Optional admin USER token (xoxp) for /delete — lets it remove non-bot messages too. Must
      // look like a user token: an xoxb here would silently degrade /delete back to bot-only.
      if (typeof body.slackAdminUserToken === "string" && body.slackAdminUserToken) {
        const v = body.slackAdminUserToken.trim();
        if (!v.startsWith("xoxp-")) return res.status(400).json({ error: "the admin user token must be a user token (xoxp-…)" });
        patch.slackAdminUserToken = v;
      }
      if (body.clearSlackAdminUserToken === true) patch.slackAdminUserToken = "";
      // Subscription research is optional and independent of the main engine. An empty
      // password box keeps the existing session; only an explicit clear removes it.
      if (Object.hasOwn(body, "perplexityResearchEnabled")) {
        if (typeof body.perplexityResearchEnabled !== "boolean") return res.status(400).json({ error: "perplexityResearchEnabled must be a boolean" });
        patch.perplexityResearchEnabled = body.perplexityResearchEnabled;
      }
      if (Object.hasOwn(body, "perplexitySessionToken")) {
        if (typeof body.perplexitySessionToken !== "string") return res.status(400).json({ error: "perplexitySessionToken must be a string" });
        if (body.perplexitySessionToken !== "") {
          if (!isPerplexitySessionToken(body.perplexitySessionToken)) return res.status(400).json({ error: "Paste only the Perplexity session token value: at most 16384 printable ASCII characters, without whitespace, quotes, commas, semicolons or backslashes" });
          patch.perplexitySessionToken = body.perplexitySessionToken;
        }
      }
      if (Object.hasOwn(body, "clearPerplexitySessionToken")) {
        if (typeof body.clearPerplexitySessionToken !== "boolean") return res.status(400).json({ error: "clearPerplexitySessionToken must be a boolean" });
        if (body.clearPerplexitySessionToken) patch.perplexitySessionToken = "";
      }
      if (Object.hasOwn(body, "iosCallsEnabled")) {
        if (typeof body.iosCallsEnabled !== "boolean") return res.status(400).json({ error: "iosCallsEnabled must be a boolean" });
        patch.iosCallsEnabled = body.iosCallsEnabled;
      }
      for (const field of ["apnsTeamId", "apnsKeyId"]) {
        if (!Object.hasOwn(body, field)) continue;
        if (typeof body[field] !== "string" || !/^[A-Z0-9]{10}$/.test(body[field])) return res.status(400).json({ error: `${field} must be a 10-character Apple identifier` });
        patch[field] = body[field];
      }
      if (Object.hasOwn(body, "apnsBundleId")) {
        if (typeof body.apnsBundleId !== "string" || body.apnsBundleId.length > 200 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(body.apnsBundleId)) return res.status(400).json({ error: "Invalid APNs bundle ID" });
        patch.apnsBundleId = body.apnsBundleId;
      }
      if (Object.hasOwn(body, "apnsPrivateKey")) {
        if (typeof body.apnsPrivateKey !== "string") return res.status(400).json({ error: "APNs key must be text" });
        if (body.apnsPrivateKey.trim()) {
          try { parsePushKey(body.apnsPrivateKey.trim()); } catch { return res.status(400).json({ error: "Use a valid APNs P-256 .p8 key" }); }
          patch.apnsPrivateKey = body.apnsPrivateKey.trim();
        }
      }
      if (body.clearApnsPrivateKey === true) patch.apnsPrivateKey = "";
      // ── Voice calls ──────────────────────────────────────────────────────────
      // Optional and independent of the engines. An empty key box keeps the stored key; only an
      // explicit clear removes it. Model and voice are validated against the closed lists.
      if (Object.hasOwn(body, "voiceCallsEnabled")) {
        if (typeof body.voiceCallsEnabled !== "boolean") return res.status(400).json({ error: "voiceCallsEnabled must be a boolean" });
        patch.voiceCallsEnabled = body.voiceCallsEnabled;
      }
      if (Object.hasOwn(body, "geminiApiKey")) {
        if (typeof body.geminiApiKey !== "string") return res.status(400).json({ error: "geminiApiKey must be a string" });
        const key = body.geminiApiKey.trim();
        if (key !== "") {
          if (!isGeminiApiKey(key)) return res.status(400).json({ error: "Paste only the Gemini API key value (letters, digits, dots, - and _; 20 to 256 characters)" });
          patch.geminiApiKey = key;
        }
      }
      if (body.clearGeminiApiKey === true) patch.geminiApiKey = "";
      if (Object.hasOwn(body, "voiceCallModel")) {
        if (!VOICE_CALL_MODELS.includes(body.voiceCallModel)) return res.status(400).json({ error: `voiceCallModel must be one of: ${VOICE_CALL_MODELS.join(", ")}` });
        patch.voiceCallModel = body.voiceCallModel;
      }
      if (Object.hasOwn(body, "voiceChatgptEnabled")) {
        if (typeof body.voiceChatgptEnabled !== "boolean") return res.status(400).json({ error: "voiceChatgptEnabled must be a boolean" });
        patch.voiceChatgptEnabled = body.voiceChatgptEnabled;
      }
      if (Object.hasOwn(body, "voiceChatgptLogin")) {
        const id = String(body.voiceChatgptLogin || "");
        const record = id === DEFAULT_CHATGPT_VOICE_LOGIN ? null : licenseRecord(id);
        if (!isChatgptVoiceLogin(id) || (id !== DEFAULT_CHATGPT_VOICE_LOGIN && record?.kind !== "codex-login")) return res.status(400).json({ error: "voiceChatgptLogin must be the default Codex sign-in or a ChatGPT sign-in license" });
        patch.voiceChatgptLogin = id;
      }
      if (Object.hasOwn(body, "voiceChatgptModel")) {
        if (!CHATGPT_VOICE_MODELS.includes(body.voiceChatgptModel)) return res.status(400).json({ error: `voiceChatgptModel must be one of: ${CHATGPT_VOICE_MODELS.join(", ")}` });
        patch.voiceChatgptModel = body.voiceChatgptModel;
      }
      if (Object.hasOwn(body, "voiceChatgptAllowanceMinutes")) {
        const minutes = body.voiceChatgptAllowanceMinutes;
        if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_ALLOWANCE_MINUTES) return res.status(400).json({ error: `voiceChatgptAllowanceMinutes must be a whole number from 0 (unknown) to ${MAX_ALLOWANCE_MINUTES}` });
        patch.voiceChatgptAllowanceMinutes = minutes;
      }
      if (Object.hasOwn(body, "voiceDefaultProvider")) {
        if (!isVoiceProvider(body.voiceDefaultProvider)) return res.status(400).json({ error: `voiceDefaultProvider must be one of: ${VOICE_PROVIDERS.join(", ")}` });
        patch.voiceDefaultProvider = body.voiceDefaultProvider;
      }
      if (Object.hasOwn(body, "voiceCallVoice")) {
        if (!VOICE_CALL_VOICES.includes(body.voiceCallVoice)) return res.status(400).json({ error: `voiceCallVoice must be one of: ${VOICE_CALL_VOICES.join(", ")}` });
        patch.voiceCallVoice = body.voiceCallVoice;
      }
      // ── Google Chat ──────────────────────────────────────────────────────────
      // The key is validated BEFORE it is stored: a pasted OAuth-client JSON or a truncated file
      // otherwise fails much later, inside a pull loop, as an opaque 400.
      if (typeof body.googleChatServiceAccountJson === "string" && body.googleChatServiceAccountJson.trim()) {
        const raw = body.googleChatServiceAccountJson.trim();
        try {
          parseServiceAccount(raw);
        } catch (e) {
          return res.status(400).json({ error: e.message });
        }
        patch.googleChatServiceAccountJson = raw;
      }
      if (body.clearGoogleChatServiceAccountJson === true) patch.googleChatServiceAccountJson = "";
      // Which connection the Chat app's own Connection settings use (connection.ts): it decides
      // whether buttons and dialogs exist, so it is stated, never guessed from a Public URL.
      if (Object.hasOwn(body, "googleChatConnection")) {
        if (!["pubsub", "http"].includes(body.googleChatConnection)) return res.status(400).json({ error: 'googleChatConnection must be "pubsub" or "http"' });
        patch.googleChatConnection = body.googleChatConnection;
      }
      if (typeof body.googleChatSubscription === "string") {
        const value = body.googleChatSubscription.trim();
        if (value && !isSubscriptionName(value)) {
          return res.status(400).json({ error: 'the subscription must look like "projects/<project>/subscriptions/<name>"' });
        }
        patch.googleChatSubscription = value;
      }
      if (typeof body.googleChatReactionTopic === "string") {
        const value = body.googleChatReactionTopic.trim();
        if (value && !isTopicName(value)) {
          return res.status(400).json({ error: 'the reaction events topic must look like "projects/<project>/topics/<name>"' });
        }
        patch.googleChatReactionTopic = value;
      }
      if (typeof body.googleChatTextTriggers === "string") {
        const raw = body.googleChatTextTriggers.trim();
        const words = parseTextTriggers(raw);
        const given = raw ? raw.split(/[,\n]/).map((w) => w.trim()).filter(Boolean) : [];
        if (given.length !== words.length || given.length > 10) {
          return res.status(400).json({ error: 'text triggers are up to 10 comma-separated words, each starting with @ or # (for example "@atlas, #atlas")' });
        }
        patch.googleChatTextTriggers = words.join(", ");
      }
      if (typeof body.googleChatAppServiceAccount === "string") {
        const value = body.googleChatAppServiceAccount.trim().toLowerCase();
        if (value && !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(value)) {
          return res.status(400).json({ error: 'the Chat app service account must be a Google service-account address such as "service-<project-number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com"' });
        }
        patch.googleChatAppServiceAccount = value;
      }
      if (Object.hasOwn(body, "googleChatCodeSpaces")) {
        if (typeof body.googleChatCodeSpaces !== "boolean") return res.status(400).json({ error: "googleChatCodeSpaces must be a boolean" });
        patch.googleChatCodeSpaces = body.googleChatCodeSpaces;
      }
      if (typeof body.googleChatProjectNumber === "string") {
        const value = body.googleChatProjectNumber.trim();
        if (value && !/^\d{6,20}$/.test(value)) return res.status(400).json({ error: "the Google Cloud project number must be numeric" });
        patch.googleChatProjectNumber = value;
      }
      if (typeof body.googleChatBotUserId === "string") {
        const value = body.googleChatBotUserId.trim();
        if (value && !/^users\/[A-Za-z0-9_-]+$/.test(value)) {
          return res.status(400).json({ error: 'the bot user id must look like "users/1234567890"' });
        }
        patch.googleChatBotUserId = value;
      }
      // ── Microsoft Teams ──────────────────────────────────────────────────────
      if (typeof body.teamsAppId === "string") {
        const value = body.teamsAppId.trim();
        if (value && !/^[A-Za-z0-9-]{8,64}$/.test(value)) return res.status(400).json({ error: "the Teams app id must be the Azure application (client) id" });
        patch.teamsAppId = value;
      }
      if (typeof body.teamsAppPassword === "string" && body.teamsAppPassword) patch.teamsAppPassword = body.teamsAppPassword.trim();
      if (body.clearTeamsAppPassword === true) patch.teamsAppPassword = "";
      if (typeof body.teamsTenantId === "string") patch.teamsTenantId = body.teamsTenantId.trim();
      if (typeof body.teamsAllMessageEvents === "boolean") patch.teamsAllMessageEvents = body.teamsAllMessageEvents;
      // Meeting transcript summaries: admin-only like every setting here, validated as a whole.
      if (Object.hasOwn(body, "teamsMeetingTranscripts")) {
        try { patch.teamsMeetingTranscripts = normalizeMeetingTranscriptSettings(body.teamsMeetingTranscripts); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      if (Object.hasOwn(body, "teamsFilesEnabled")) {
        if (typeof body.teamsFilesEnabled !== "boolean") return res.status(400).json({ error: "teamsFilesEnabled must be a boolean" });
        patch.teamsFilesEnabled = body.teamsFilesEnabled;
      }
      if (Object.hasOwn(body, "teamsFileDriveIds")) {
        try { patch.teamsFileDriveIds = validateTeamsFileDriveIds(body.teamsFileDriveIds); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      if (typeof body.sessionKeepalive === "string") patch.sessionKeepalive = body.sessionKeepalive.trim();
      // Mode selection and credentials are deliberately independent: changing the mode never
      // clears either the existing personal/channel tokens or this organization SDK key.
      if ((body.composioMode === "sdk" || (typeof body.composioSdkApiKey === "string" && body.composioSdkApiKey.trim())) && !hasComposioSdkEntitlement()) {
        return res.status(403).json({ error: "Composio SDK (Beta) requires an active Enterprise license" });
      }
      if (typeof body.composioMode === "string" && COMPOSIO_MODES.includes(body.composioMode)) patch.composioMode = body.composioMode;
      if (typeof body.composioSdkApiKey === "string" && body.composioSdkApiKey.trim()) patch.composioSdkApiKey = body.composioSdkApiKey.trim();
      if (body.clearComposioSdkApiKey === true) patch.composioSdkApiKey = "";
      if (Object.hasOwn(body, "composioSdkPolicy")) {
        try { patch.composioSdkPolicy = normalizeComposioSdkPolicy(body.composioSdkPolicy); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      if (typeof body.composioMcpUrl === "string") patch.composioMcpUrl = body.composioMcpUrl.trim();
      if (Object.hasOwn(body, "logoColor")) {
        const color = normalizeLogoColor(body.logoColor);
        if (!color) return res.status(400).json({ error: "Logo color must be a six-digit hex color, such as #ff642f" });
        patch.logoColor = color;
      }
      if (typeof body.publicUrl === "string") patch.publicUrl = normalizePublicUrl(body.publicUrl);
      if (typeof body.appleAppIds === "string") {
        const ids = parseAppleAppIds(body.appleAppIds);
        if (!ids) return res.status(400).json({ error: "Each Apple app identifier must be <Team ID>.<bundle id>, such as ABCDE12345.com.example.app" });
        patch.appleAppIds = ids.join(", ");
      }
      // Which proxy header the login/approval backoff may believe: "" / cloudflare / xff.
      if (typeof body.trustProxy === "string") {
        const mode = normalizeTrustProxy(body.trustProxy);
        if (mode === null) return res.status(400).json({ error: "Behind a reverse proxy must be one of: none, cloudflare, xff" });
        patch.trustProxy = mode;
      }
      // Link-based approvals: auto (default) / always / off. See src/web/approval-links.js.
      if (typeof body.approvalLinks === "string" && APPROVAL_LINK_MODES.includes(body.approvalLinks)) patch.approvalLinks = body.approvalLinks;
      if (body.aiTestingUsers !== undefined) {
        if (!Array.isArray(body.aiTestingUsers) || body.aiTestingUsers.some((id) => typeof id !== "string" || !AI_TESTING_USER_ID_RE.test(id.trim()))) {
          return res.status(400).json({ error: "Testing with AI must be a list of Slack user IDs" });
        }
        patch.aiTestingUsers = [...new Set(body.aiTestingUsers.map((id) => id.trim()))];
      }
      // Self-diagnosis target channel slug ("" turns the feature off).
      if (typeof body.errorDiagnosisChannel === "string") patch.errorDiagnosisChannel = body.errorDiagnosisChannel.trim();
      // Org-default access policy applied to each channel the bot newly joins.
      if (typeof body.defaultChannelAccess === "string" && CHANNEL_ACCESS_MODES.includes(body.defaultChannelAccess)) patch.defaultChannelAccess = body.defaultChannelAccess;
      // Validate every supplied platform before the single save: malformed input cannot
      // partially persist another surface's reaction list or an unrelated setting.
      for (const [field, platform] of [["mentionReactions", "slack"], ["teamsMentionReactions", "msteams"], ["googleChatMentionReactions", "googlechat"]]) {
        if (!Object.hasOwn(body, field)) continue;
        try { patch[field] = validateMentionReactions(body[field], platform); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      // Trusted bot apps: Slack app/bot IDs allowed to drive runs despite carrying a bot_id.
      if (body.trustedBotApps !== undefined) {
        const arr = Array.isArray(body.trustedBotApps) ? body.trustedBotApps : String(body.trustedBotApps).split(/[\s,]+/);
        patch.trustedBotApps = arr.map((s) => String(s).trim()).filter(Boolean);
      }
      // Legacy shared GitHub credential stays readable for rollback compatibility, but source
      // sync no longer consumes it. New source credentials live on each source row.
      if (typeof body.skillsGithubToken === "string" && body.skillsGithubToken.trim()) patch.skillsGithubToken = body.skillsGithubToken.trim();
      if (body.clearSkillsGithubToken === true) patch.skillsGithubToken = "";
      if (body.skillsSyncIntervalMinutes !== undefined && body.skillsSyncIntervalMinutes !== "") {
        const n = Number(body.skillsSyncIntervalMinutes);
        if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: "skillsSyncIntervalMinutes must be a number of minutes (0 = off)" });
        patch.skillsSyncIntervalMinutes = Math.min(Math.floor(n), 24 * 60);
      }
      if (body.skillsContextWarnTokens !== undefined && body.skillsContextWarnTokens !== "") {
        const n = Number(body.skillsContextWarnTokens);
        if (!Number.isFinite(n) || n <= 0) return res.status(400).json({ error: "skillsContextWarnTokens must be a positive number" });
        patch.skillsContextWarnTokens = Math.floor(n);
      }
      // Git publishing target and its independent write credential, plus the webhook secret.
      if (typeof body.skillsPublishRepo === "string") {
        const repo = body.skillsPublishRepo.trim();
        if (repo && !/^(https?:\/\/(www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.test(repo)) return res.status(400).json({ error: "skillsPublishRepo must be a GitHub repository (owner/repo or its URL)" });
        patch.skillsPublishRepo = repo;
      }
      if (typeof body.skillsPublishBranch === "string") patch.skillsPublishBranch = body.skillsPublishBranch.trim();
      if (typeof body.skillsPublishSubpath === "string") patch.skillsPublishSubpath = body.skillsPublishSubpath.trim().replace(/^\/+|\/+$/g, "");
      if (typeof body.skillsPublishMode === "string" && ["commit", "off"].includes(body.skillsPublishMode)) patch.skillsPublishMode = body.skillsPublishMode;
      if (typeof body.skillsPublishGithubToken === "string" && body.skillsPublishGithubToken.trim()) patch.skillsPublishGithubToken = body.skillsPublishGithubToken.trim();
      if (body.clearSkillsPublishGithubToken === true) patch.skillsPublishGithubToken = "";
      if (typeof body.skillsWebhookSecret === "string" && body.skillsWebhookSecret.trim()) patch.skillsWebhookSecret = body.skillsWebhookSecret.trim();
      if (body.clearSkillsWebhookSecret === true) patch.skillsWebhookSecret = "";
      if (body.accessGrants && typeof body.accessGrants === "object" && !Array.isArray(body.accessGrants))
        patch.accessGrants = cleanAccessGrants(body.accessGrants);
      // Per-harness on/off. Normalized to an explicit boolean per KNOWN engine (an unknown key is
      // dropped, not stored), and refused outright if it would leave the gateway with no engine to
      // run — that state has no valid interpretation, so it fails loudly here rather than silently
      // failing open at read time.
      if (body.engineEnabled && typeof body.engineEnabled === "object" && !Array.isArray(body.engineEnabled)) {
        // A license an administrator removed stays off: only Restore (routes/licenses.js) brings it
        // back, never a switch in a stale or hand-written save.
        const next = Object.fromEntries(ENGINES.map((id) => [
          id,
          isRemovedLicense(id) ? false : typeof body.engineEnabled[id] === "boolean" ? body.engineEnabled[id] : isEngineEnabled(id),
        ]));
        // Something every conversation can run on: a license limited to one conversation is not that.
        if (!ENGINES.some((id) => isGatewayWideLicense(id) && next[id])) return res.status(400).json({ error: "at least one engine must stay enabled" });
        patch.engineEnabled = next;
      }
      if (typeof body.engine === "string" && ENGINES.includes(body.engine)) {
        // The default engine and the enable switches are saved in the SAME request, so validate the
        // engine against the state being written, not the state on disk.
        const enabledAfter = patch.engineEnabled ? patch.engineEnabled[body.engine] : isEngineEnabled(body.engine);
        if (!enabledAfter) return res.status(400).json({ error: `engine "${body.engine}" is disabled — enable it or pick another default` });
        // The gateway default is what every conversation without a pick of its own runs on.
        if (!isGatewayWideLicense(body.engine)) return res.status(400).json({ error: `${engineLabel(body.engine)} is limited to one conversation and cannot be the gateway default — pick it in that conversation's settings instead` });
        patch.engine = body.engine;
      }
      // The gateway default's license pool: validated beside the default license being written,
      // and dropped when that license changes without a new pool (it was chosen for the old one).
      if (Object.hasOwn(body, "enginePool")) {
        try { patch.enginePool = normalizeLicensePool(body.enginePool, patch.engine || getEngine()); }
        catch (error) { return res.status(400).json({ error: error.message }); }
        const limited = Array.isArray(patch.enginePool) ? patch.enginePool.find((id) => !isGatewayWideLicense(id)) : "";
        if (limited) return res.status(400).json({ error: `${engineLabel(limited)} is limited to one conversation and cannot be part of the gateway default` });
      } else if (patch.engine && patch.engine !== getEngine()) patch.enginePool = "";
      if (body.modelShortcuts !== undefined) {
        const entries = body.modelShortcuts && typeof body.modelShortcuts === "object" && !Array.isArray(body.modelShortcuts)
          ? Object.entries(body.modelShortcuts) : null;
        if (!entries || entries.length > MAX_MODEL_SHORTCUTS) return res.status(400).json({ error: `modelShortcuts must contain at most ${MAX_MODEL_SHORTCUTS} names` });
        const shortcuts = {};
        for (const [rawName, target] of entries) {
          const name = rawName.toLowerCase();
          if (!MODEL_SHORTCUT_NAME_RE.test(name) || Object.hasOwn(shortcuts, name)) return res.status(400).json({ error: `invalid or duplicate model shortcut "${rawName}"` });
          if (effortShortcut(name)) return res.status(400).json({ error: `model shortcut "${rawName}" is reserved for effort (:low, :mid, :medium, :high)` });
          if (!target || !ENGINES.includes(target.engine) || typeof target.model !== "string" || !(isValidModel(target.model) || isLicenseListedModel(target.model, target.engine)) || !modelBelongsToEngine(target.model, target.engine))
            return res.status(400).json({ error: `invalid model target for shortcut "${rawName}"` });
          shortcuts[name] = { engine: target.engine, model: target.model };
        }
        patch.modelShortcuts = shortcuts;
      }
      // Gateway default model per engine (blank clears → CLI default). Same isValidModel guard as
      // /model and the channel-meta routes — a typo'd id here would break EVERY defaulted run.
      // Keys come from the ADAPTERS, not a literal pair: a harness added later (Qwen) would
      // otherwise have a default-model control in the UI that silently never saved.
      for (const id of ENGINES) {
        const key = requireAdapter(id).defaultModelKey;
        if (typeof body[key] !== "string") continue;
        const v = body[key].trim();
        // A license's own listed model (a custom server's vocabulary) is admitted by its list.
        if (v && !isValidModel(v) && !isLicenseListedModel(v, id)) return res.status(400).json({ error: `unrecognized model "${v}"` });
        // …and that it belongs to THIS harness. The shape check alone would accept a QwenCloud
        // image/audio model as a Qwen default, or a Codex id as Claude's — either one breaks every
        // defaulted run in the deployment.
        if (v && !modelBelongsToEngine(v, id)) return res.status(400).json({ error: `model "${v}" is not a ${requireAdapter(id).label} model` });
        patch[key] = v;
      }
      // Validate the resulting model/effort pair together before any settings are written.
      const currentSettings = getSettings();
      for (const id of ENGINES) {
        const adapter = requireAdapter(id);
        const key = adapter.defaultEffortKey;
        if (body[key] !== undefined) {
          if (typeof body[key] !== "string") return res.status(400).json({ error: `${key} must be a string` });
          patch[key] = body[key].trim().toLowerCase();
        }
        if (patch[key] === undefined && patch[adapter.defaultModelKey] === undefined) continue;
        const effort = patch[key] ?? currentSettings[key] ?? "";
        const model = patch[adapter.defaultModelKey] ?? currentSettings[adapter.defaultModelKey] ?? "";
        if (effort && !effortBelongsToModel(effort, id, model)) {
          return res.status(400).json({ error: `effort "${effort}" is not supported by the selected ${adapter.label} model` });
        }
      }
      // Cross-engine failover. `codexFallback` is the pre-rename key an older UI still sends; both
      // write the canonical one so the two can never disagree on disk.
      if (typeof body.engineFallback === "boolean") patch.engineFallback = body.engineFallback;
      else if (typeof body.codexFallback === "boolean") patch.engineFallback = body.codexFallback;
      if (typeof body.engineFallbackMode === "string" && ENGINE_FALLBACK_MODES.includes(body.engineFallbackMode)) patch.engineFallbackMode = body.engineFallbackMode;
      if (typeof body.showMessageCost === "boolean") patch.showMessageCost = body.showMessageCost;
      if (typeof body.whisperEnabled === "boolean") patch.whisperEnabled = body.whisperEnabled;
      // Strict integer inputs: blank, boolean and null must never silently change admission.
      for (const [key, min, max] of [["maxConcurrentRuns", 1, 500], ["reservedInteractiveRuns", 0, 499]]) {
        if (body[key] === undefined) continue;
        const n = body[key];
        if (!Number.isInteger(n) || n < min || n > max) return res.status(400).json({ error: `${key} must be an integer between ${min} and ${max}` });
        patch[key] = n;
      }
      if (patch.reservedInteractiveRuns !== undefined && patch.reservedInteractiveRuns >= (patch.maxConcurrentRuns ?? getRunConcurrency().maxConcurrentRuns)) {
        return res.status(400).json({ error: "reservedInteractiveRuns must be less than maxConcurrentRuns so background work can run" });
      }
      if (patch.maxConcurrentRuns !== undefined && patch.reservedInteractiveRuns === undefined) {
        patch.reservedInteractiveRuns = Math.min(getRunConcurrency().reservedInteractiveRuns, patch.maxConcurrentRuns - 1);
      }
      // ── Container runtime ───────────────────────────────────────────────────
      // The three free-text values (image, memory, cpus) are argv tokens for the container CLI, so
      // they are pattern-checked here rather than sanitized later — a rejected save is the only
      // honest answer for a value that would otherwise reach a command line.
      if (body.containerCli !== undefined) {
        if (!CONTAINER_CLIS.includes(body.containerCli)) return res.status(400).json({ error: `containerCli must be one of ${CONTAINER_CLIS.join(", ")}` });
        patch.containerCli = body.containerCli;
      }
      if (typeof body.containerImage === "string") {
        const image = body.containerImage.trim();
        if (image && !CONTAINER_IMAGE_RE.test(image)) return res.status(400).json({ error: "containerImage must be a plain image reference (e.g. channelgate/runtime:latest)" });
        patch.containerImage = image;
      }
      for (const [key, min, max] of [["containerIdleMinutes", 1, 1440], ["containerMaxRunning", 1, 500], ["containerPidsLimit", 64, 65536]]) {
        if (body[key] === undefined) continue;
        const n = Number(body[key]);
        if (!Number.isFinite(n) || n < min || n > max) return res.status(400).json({ error: `${key} must be a number between ${min} and ${max}` });
        patch[key] = Math.floor(n);
      }
      if (typeof body.containerMemory === "string") {
        const v = body.containerMemory.trim();
        if (v && !CONTAINER_MEMORY_RE.test(v)) return res.status(400).json({ error: "containerMemory must look like 2g, 512m, or a byte count (blank = no limit)" });
        patch.containerMemory = v;
      }
      if (typeof body.containerCpus === "string") {
        const v = body.containerCpus.trim();
        if (v && !CONTAINER_CPUS_RE.test(v)) return res.status(400).json({ error: "containerCpus must be a number like 1 or 1.5 (blank = no limit)" });
        patch.containerCpus = v;
      }
      // The operator-home grant for Full-access channels. A boolean only — there is no path to
      // configure, because the grant is the daemon user's own home and nothing else; an admin
      // API caller cannot turn this into "mount an arbitrary host path".
      if (typeof body.containerFullAccessHome === "boolean") patch.containerFullAccessHome = body.containerFullAccessHome;
      // Additional allowed roots for working and additional folders (src/web/security.js
      // allowedFsRoots): absolute, existing directories only, none of the daemon's own trees. A
      // bad entry refuses the whole save rather than being silently dropped.
      if (body.fsRoots !== undefined) {
        if (!Array.isArray(body.fsRoots)) return res.status(400).json({ error: "fsRoots must be an array of absolute directory paths" });
        const roots = [];
        for (const raw of body.fsRoots) {
          const value = String(raw || "").trim();
          if (!value) continue;
          if (!path.isAbsolute(value)) return res.status(400).json({ error: `fsRoots: ${value} is not an absolute path` });
          let real;
          try {
            real = realpathSync(value);
            if (!statSync(real).isDirectory()) throw new Error("not a directory");
          } catch {
            return res.status(400).json({ error: `fsRoots: ${value} is not an existing directory` });
          }
          const forbidden = forbiddenWorkDirReason(real, { channels: [] });
          if (forbidden && !/another conversation|workspace root|platform folder/.test(forbidden)) return res.status(400).json({ error: `fsRoots refused: ${real} is ${forbidden}` });
          if (!roots.includes(real)) roots.push(real);
        }
        patch.fsRoots = roots;
      }
      // Approved PRIVATE destinations for custom MCP connections (src/config/private-mcp-hosts.js):
      // exact host:port entries whose address is a private LAN one. A bad entry refuses the whole
      // save rather than being silently dropped.
      if (body.privateMcpHosts !== undefined) {
        try {
          patch.privateMcpHosts = normalizePrivateMcpHosts(body.privateMcpHosts);
        } catch (error) {
          return res.status(400).json({ error: `privateMcpHosts: ${error.message}` });
        }
      }
      // Container egress: the proxy (default) or the legacy open bridge. A closed set — anything
      // else is refused rather than stored and read back as "proxy".
      if (body.containerEgressMode !== undefined) {
        if (!["proxy", "bridge"].includes(body.containerEgressMode)) return res.status(400).json({ error: "containerEgressMode must be \"proxy\" or \"bridge\"" });
        patch.containerEgressMode = body.containerEgressMode;
      }
      if (typeof body.containerEgressSecretsStrict === "boolean") patch.containerEgressSecretsStrict = body.containerEgressSecretsStrict;
      // The Claude subscription token for container runs (`claude setup-token` on the host). Same
      // write-only rule as every other credential: set on a value, cleared by an empty string or
      // the explicit flag, never echoed back by any listing.
      // ── Anthropic-compatible providers (the opt-in Qwen harnesses) ──────────
      // Write-only, exactly like the tokens above: the value is never echoed back on a listing,
      // and `clear<Key>` is how the UI removes one it cannot read. Driven off the provider TABLE,
      // not a literal pair — a provider added there would otherwise get a settings card in the UI
      // whose key and endpoint silently never saved.
      for (const entry of QWEN_PROVIDERS) {
        // A removed provider stores nothing: a page loaded before the removal must not put a key
        // back under a license nobody can see or switch on.
        if (isRemovedLicense(entry.id)) continue;
        const { apiKey: keyField, baseUrl: urlField } = entry.settings;
        if (typeof body[keyField] === "string") patch[keyField] = body[keyField].trim();
        if (body[`clear${keyField[0].toUpperCase()}${keyField.slice(1)}`] === true) patch[keyField] = "";
        if (typeof body[urlField] !== "string") continue;
        const url = body[urlField].trim();
        // An endpoint the daemon will send a credential to: https only, and shape-checked here
        // rather than at spawn time, where a bad value would fail every turn in the channel.
        if (url && !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./-]*)?$/i.test(url)) {
          return res.status(400).json({ error: `${entry.label} base URL must be an https:// endpoint` });
        }
        patch[urlField] = url;
      }
      if (typeof body.containerClaudeOauthToken === "string") patch.containerClaudeOauthToken = body.containerClaudeOauthToken.trim();
      if (body.clearContainerClaudeOauthToken === true) patch.containerClaudeOauthToken = "";
      if (typeof body.agentsFile === "boolean") patch.agentsFile = body.agentsFile;
      if (typeof body.agentsInstructions === "string") patch.agentsInstructions = body.agentsInstructions;
      if (typeof body.agentMemory === "boolean") patch.agentMemory = body.agentMemory;
      // Background memory review: interval is a non-negative integer (0 = off), each harness's
      // model a short alias/id string (never a shell-relevant value — it rides argv as one token;
      // blank returns to the harness's own default), notify a bool.
      if (body.memoryReviewEvery !== undefined && Number.isFinite(Number(body.memoryReviewEvery)) && Number(body.memoryReviewEvery) >= 0) patch.memoryReviewEvery = Math.floor(Number(body.memoryReviewEvery));
      if (typeof body.memoryReviewModel === "string" && /^[A-Za-z0-9._:-]{0,80}$/.test(body.memoryReviewModel.trim())) patch.memoryReviewModel = body.memoryReviewModel.trim();
      if (typeof body.memoryReviewCodexModel === "string" && /^[A-Za-z0-9._:-]{0,80}$/.test(body.memoryReviewCodexModel.trim())) patch.memoryReviewCodexModel = body.memoryReviewCodexModel.trim();
      if (typeof body.memoryReviewNotify === "boolean") patch.memoryReviewNotify = body.memoryReviewNotify;
      // Scheduled Google Drive sync. Key file / subject are plain strings (a path + an email, not
      // secrets); interval floors at 1 minute; conflict policy is an enum.
      if (typeof body.emailAccountsEnabled === "boolean") patch.emailAccountsEnabled = body.emailAccountsEnabled;
      if (typeof body.publicFileLinksEnabled === "boolean") patch.publicFileLinksEnabled = body.publicFileLinksEnabled;
      if (typeof body.driveSyncEnabled === "boolean") patch.driveSyncEnabled = body.driveSyncEnabled;
      if (typeof body.driveSyncKeyFile === "string") patch.driveSyncKeyFile = body.driveSyncKeyFile.trim();
      // Pasted service-account key JSON (write-only). Validate it's a real SA key before storing; a
      // bad paste 400s before any save. Never echoed back — only has-key + client_email are exposed.
      if (typeof body.driveSyncKeyJson === "string" && body.driveSyncKeyJson.trim()) {
        const check = isServiceAccountJson(body.driveSyncKeyJson);
        if (!check.ok) return res.status(400).json({ error: `Drive service-account key: ${check.error}` });
        patch.driveSyncKeyJson = body.driveSyncKeyJson.trim();
      }
      if (body.clearDriveSyncKeyJson === true) patch.driveSyncKeyJson = "";
      if (typeof body.driveSyncSubject === "string") patch.driveSyncSubject = body.driveSyncSubject.trim();
      if (typeof body.driveSyncRclonePath === "string") patch.driveSyncRclonePath = body.driveSyncRclonePath.trim();
      if (body.driveSyncIntervalMinutes !== undefined && Number.isFinite(Number(body.driveSyncIntervalMinutes)) && Number(body.driveSyncIntervalMinutes) >= 1) patch.driveSyncIntervalMinutes = Math.floor(Number(body.driveSyncIntervalMinutes));
      if (typeof body.driveSyncConflict === "string" && DRIVE_SYNC_CONFLICTS.includes(body.driveSyncConflict)) patch.driveSyncConflict = body.driveSyncConflict;
      if (body.codexRatePer1MTokens !== undefined && Number.isFinite(Number(body.codexRatePer1MTokens)) && Number(body.codexRatePer1MTokens) >= 0) patch.codexRatePer1MTokens = Number(body.codexRatePer1MTokens);
      // Per-model Codex $/1M rates (input/cachedInput/output). Shape-checked; only known models
      // are kept (the list is fixed — see DEFAULT_CODEX_RATES), negatives/garbage dropped to 0.
      if (body.codexModelRates && typeof body.codexModelRates === "object" && !Array.isArray(body.codexModelRates)) {
        const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
        const cleanRates = {};
        for (const model of Object.keys(DEFAULT_CODEX_RATES)) {
          const r = body.codexModelRates[model];
          if (r && typeof r === "object") cleanRates[model] = { input: num(r.input), cachedInput: num(r.cachedInput), output: num(r.output) };
        }
        patch.codexModelRates = cleanRates;
      }
      // Per-model Claude $/1M rates (input / 5m + 1h cache write / cache read / output). Unlike the
      // Codex table the model list is OPEN, because these only price usage the gateway did not
      // launch and Anthropic ships models between gateway releases — but a row is kept only when
      // every column is a real number, so a half-filled entry can never zero out a price.
      if (body.claudeModelRates && typeof body.claudeModelRates === "object" && !Array.isArray(body.claudeModelRates)) {
        const keys = ["input", "cacheWrite5m", "cacheWrite1h", "cacheRead", "output"];
        const cleanRates = {};
        for (const [model, r] of Object.entries(body.claudeModelRates)) {
          if (!model || !r || typeof r !== "object") continue;
          if (!keys.every((key) => Number.isFinite(Number(r[key])) && Number(r[key]) >= 0)) continue;
          cleanRates[model] = Object.fromEntries(keys.map((key) => [key, Number(r[key])]));
        }
        patch.claudeModelRates = cleanRates;
      }
      // Which model a run with none recorded is CHARTED under, per engine. "" is a deliberate
      // "leave those unknown"; anything else is taken as a model id.
      if (body.assumedModels && typeof body.assumedModels === "object" && !Array.isArray(body.assumedModels)) {
        const clean = {};
        for (const [engine, model] of Object.entries(body.assumedModels)) {
          if (!engine.trim() || typeof model !== "string") continue;
          clean[engine.trim()] = model.trim();
        }
        patch.assumedModels = clean;
      }
      // Org DM templates (User/Admin) from Conversations → Templates.
      // Validate model/effort exactly like the per-channel/DM routes (bad values 400 before any save),
      // then shape-clean. Only a present side is replaced; a missing side keeps its stored value.
      if (body.dmTemplates && typeof body.dmTemplates === "object" && !Array.isArray(body.dmTemplates)) {
        for (const t of [body.dmTemplates.user, body.dmTemplates.admin]) {
          const bad = t && invalidModelOrEffort(t);
          if (bad) return res.status(400).json({ error: bad });
        }
        const cur = getDmTemplates();
        patch.dmTemplates = {
          user: body.dmTemplates.user ? cleanDmTemplate(body.dmTemplates.user) : cur.user,
          admin: body.dmTemplates.admin ? cleanDmTemplate(body.dmTemplates.admin) : cur.admin,
        };
      }
      if (body.channelTemplate && typeof body.channelTemplate === "object" && !Array.isArray(body.channelTemplate)) {
        const bad = invalidModelOrEffort(body.channelTemplate);
        if (bad) return res.status(400).json({ error: bad });
        patch.channelTemplate = cleanConversationTemplate(body.channelTemplate);
      }
      if (body.contextWindow !== undefined && Number.isFinite(Number(body.contextWindow)) && Number(body.contextWindow) > 0) patch.contextWindow = Number(body.contextWindow);
      if (body.scheduleMinIntervalMinutes !== undefined && Number.isFinite(Number(body.scheduleMinIntervalMinutes)) && Number(body.scheduleMinIntervalMinutes) >= 1) patch.scheduleMinIntervalMinutes = Math.floor(Number(body.scheduleMinIntervalMinutes));
      if (body.scheduleMaxPerChannel !== undefined && Number.isFinite(Number(body.scheduleMaxPerChannel)) && Number(body.scheduleMaxPerChannel) >= 1) patch.scheduleMaxPerChannel = Math.floor(Number(body.scheduleMaxPerChannel));
      if (body.noResponseReminderHours !== undefined && Number.isFinite(Number(body.noResponseReminderHours)) && Number(body.noResponseReminderHours) >= 1) patch.noResponseReminderHours = Number(body.noResponseReminderHours);
      // Org-default no-response nudge (on/off), captured onto newly seen users.
      if (typeof body.defaultNudges === "boolean") patch.defaultNudges = body.defaultNudges;
      // Personal pending-response follow-up digests.
      if (typeof body.followupRemindersEnabled === "boolean") patch.followupRemindersEnabled = body.followupRemindersEnabled;
      if (body.followupDigestHours !== undefined) {
        const arr = Array.isArray(body.followupDigestHours) ? body.followupDigestHours : String(body.followupDigestHours).split(/[\s,]+/);
        const clean = [...new Set(arr.map((h) => Math.floor(Number(h))).filter((h) => Number.isInteger(h) && h >= 0 && h <= 23))];
        if (clean.length) patch.followupDigestHours = clean;
      }
      if (typeof body.followupTimeZone === "string" && body.followupTimeZone.trim()) patch.followupTimeZone = body.followupTimeZone.trim();
      if (body.followupDoneReactions !== undefined) {
        const arr = Array.isArray(body.followupDoneReactions) ? body.followupDoneReactions : String(body.followupDoneReactions).split(/[\s,]+/);
        patch.followupDoneReactions = arr.map((s) => String(s).trim().replace(/^:|:$/g, "").toLowerCase()).filter(Boolean);
      }
      // Session possession alone cannot authorize replacing the password used by secret reveal.
      const setPassword = typeof body.adminPassword === "string" && body.adminPassword.length > 0;
      const clearPassword = body.clearAdminPassword === true;
      const passwordChanged = setPassword || clearPassword;
      if (passwordChanged && passkeysConfigured()) return res.status(409).json({ error: "Password login is disabled. Manage individual accounts and passkeys in Admin access." });
      const passwordBefore = getAdminPassword();
      if (setPassword && clearPassword) return res.status(400).json({ error: "Choose either a new password or password removal." });
      if (passwordChanged) {
        if (passwordBefore && !(await verifyPassword(body.currentAdminPassword, passwordBefore))) {
          logEvent("admin_password_change_denied", { actor: ADMIN_UI_ACTOR, author: ADMIN_UI_ACTOR });
          return res.status(403).json({ error: "The current admin password is required to change or remove it." });
        }
        patch.adminPassword = setPassword ? await hashPassword(body.adminPassword) : "";
      }
      // HTTP run API key (write-only): the bearer credential for POST /api/runs. Set when non-empty,
      // or explicitly clear to disable header-key auth for the run API.
      if (typeof body.apiKey === "string" && body.apiKey.length > 0) patch.apiKey = body.apiKey.trim();
      if (body.clearApiKey === true) patch.apiKey = "";
      // ChannelGate license key (write-only, same shape as every other secret here) and the
      // platform base URL. A key that CHANGES invalidates the cached verification below: the cache
      // is bound to a key hash, and serving the previous tier under a new key is exactly the key
      // pooling LICENSE.md §3.2 forbids.
      let licenseKeyChanged = false;
      if (typeof body.licenseKey === "string" && body.licenseKey.trim()) {
        patch.licenseKey = body.licenseKey.trim();
        licenseKeyChanged = true;
      }
      if (body.clearLicenseKey === true) {
        patch.licenseKey = "";
        licenseKeyChanged = true;
      }
      // Empty = the compiled-in default (src/ee/tiers.js). Staging points it elsewhere, but only
      // over https (or http to a loopback address): the license key is sent to it.
      if (typeof body.platformUrl === "string") {
        patch.platformUrl = body.platformUrl.trim().replace(/\/+$/, "");
        const { platformUrlProblem } = await import("../../ee/tiers.js");
        const problem = platformUrlProblem(patch.platformUrl);
        if (problem) return res.status(400).json({ error: problem });
      }

      // Validate against the complete candidate, so key + endpoint + default may be saved
      // together. An unchanged default stays explicit when its credential is removed.
      if (patch.engine && patch.engine !== getEngine()) {
        try { await assertEngineSelectable(patch.engine, { settingsPatch: patch }); }
        catch (error) { return res.status(400).json({ error: error.message }); }
      }
      try {
        // Each tier holds ONE list of selected connections (config/connection-list.ts).
        if (patch.accessGrants) await assertNewConnectionSelections(oneConnectionList(), patch.accessGrants.allowedMcps, getOrgAccessGrants().allowedMcps);
        if (patch.channelTemplate) await assertNewConnectionSelections(oneConnectionList(), patch.channelTemplate.allowedMcps, getChannelTemplate().allowedMcps);
        if (patch.dmTemplates) for (const name of ["user", "admin"])
          await assertNewConnectionSelections(oneConnectionList(), patch.dmTemplates[name].allowedMcps, getDmTemplates()[name].allowedMcps);
      } catch (error) { return res.status(400).json({ error: error.message }); }
      // A personal skill belongs to its author's own tier: none of these shared tiers may newly
      // grant one (grants stored before this check are left alone).
      {
        const foreign = [
          ...(patch.accessGrants ? newForeignPersonalSkillGrants(patch.accessGrants.skills, getOrgAccessGrants().skills, { lookupSkill: getSkill }) : []),
          ...(patch.channelTemplate ? newForeignPersonalSkillGrants(patch.channelTemplate.skills, getChannelTemplate().skills, { lookupSkill: getSkill }) : []),
          ...(patch.dmTemplates ? ["user", "admin"].flatMap((name) => newForeignPersonalSkillGrants(patch.dmTemplates[name].skills, getDmTemplates()[name].skills, { lookupSkill: getSkill })) : []),
        ];
        if (foreign.length) return res.status(400).json({ error: foreignPersonalSkillError([...new Set(foreign)], { tier: "shared" }) });
      }
      // Compare-and-swap when the client echoed the version it loaded: a save that would otherwise
      // revert somebody else's change (another admin, the skills sync, a license write, the
      // first-boot password upgrade) is refused rather than applied. A client that sends no
      // version — an older UI, a script, an integration — is merged in as before.
      const expectVersion =
        typeof body.settingsVersion === "string" || typeof body.settingsVersion === "number" ? String(body.settingsVersion).trim() : "";
      if (passwordChanged && (passkeysConfigured() || getAdminPassword() !== passwordBefore)) return res.status(409).json({ error: "Admin authentication changed. Authenticate again before retrying." });
      if (patch.publicUrl !== undefined && normalizePublicUrl(patch.publicUrl) !== normalizePublicUrl(getSettings().publicUrl) && passkeysConfigured() && !requireRecentAdminAuth(req)) {
        return res.status(403).json({ error: "Verify your passkey before changing the gateway URL.", code: "reauth_required" });
      }
      const defaultBefore = getEngine();
      try {
        saveSettings(patch, { expectVersion });
      } catch (e) {
        if (e?.code !== "settings_version_conflict") throw e;
        // Hand back the CURRENT settings so the page can show what it now has instead of guessing.
        return res.status(409).json(staleSettingsResponse());
      }
      applySettingsToEnv();
      // A new gateway default moves everything that follows it, as "Make default" does
      // (gateway/default-license.ts): every unpinned thread of a conversation without a license
      // of its own moves on its next turn, and the change is logged. The default itself was
      // stored above, with the rest of this form, so this runs at once after that write — before
      // the Slack reconnect below, which takes seconds — and writes no setting: a default somebody
      // else changed in between is left as they set it. The save is stored either way, so a move
      // that cannot be made is reported in the answer and never fails the save or skips the rest.
      let defaultLicense;
      if (patch.engine && patch.engine !== defaultBefore) {
        try {
          const moved = await makeDefaultLicense(patch.engine, { author: ADMIN_UI_ACTOR, replaced: defaultBefore });
          defaultLicense = { previous: defaultBefore, threadsMoving: moved.threadsMoving, ...(moved.superseded ? { notMoved: "The default license was changed again before this save finished." } : {}) };
        } catch (error) {
          if (!(error instanceof DefaultLicenseError)) console.warn(`[settings] threads not moved to the new default license: ${error?.message || error}`);
          defaultLicense = { previous: defaultBefore, threadsMoving: 0, notMoved: error instanceof DefaultLicenseError ? error.message : "The threads that follow the default could not be moved." };
        }
      }
      if (patch.maxConcurrentRuns !== undefined || patch.reservedInteractiveRuns !== undefined) {
        const { refreshRunSlots } = await import("../../gateway/run.js");
        refreshRunSlots();
      }
      if (passwordChanged) invalidateAllSessions();
      if (licenseKeyChanged) {
        const { onLicenseKeyChanged } = await import("../../ee/license.js");
        onLicenseKeyChanged();
      }

      // Reconnect Slack live if asked (or whenever tokens are now complete).
      let slackSnap = slack?.snapshot?.() ?? { status: "disconnected", connected: false };
      const wantConnect = body.connectSlack !== false; // default: try to (re)connect
      if (slack && wantConnect && hasSlackConfig()) {
        slackSnap = await slack.connect(resolveSlackConfig());
      }

      const workspaceSync = patch.accessGrants
        ? await syncWorkspaceSkillsOrThrow()
        : undefined;
      res.json({ ok: true, ...settingsPayload(slackSnap), ...(workspaceSync ? { workspaceSync } : {}), ...(defaultLicense ? { defaultLicense } : {}) });
    } catch (e) {
      if (e?.code === "workspace_sync_failed") return res.status(503).json({ error: e.message, code: e.code, saved: true, workspaceSync: e.workspaceSync });
      next(e);
    }
  });

  // ── License (src/ee/) ─────────────────────────────────────────────────────────────────────
  // Status for the admin License card. Carries no secret: the key itself is reachable only
  // through /api/secrets/reveal, and this returns hasLicenseKey + last4 like every listing.
  router.get("/license", async (_req, res, next) => {
    try {
      const { getLicenseStatus, utcMonth } = await import("../../ee/license.js");
      const { conversationUsage, licenseNow, usageReportStatus, usageTotals } = await import("../../ee/limits.js");
      const status = getLicenseStatus();
      // One month for the totals and the rows: the ledger's own (UTC, on the license clock, so a
      // clock set back shows the month the runs actually went into).
      const month = utcMonth(licenseNow());
      res.json({ ...status, usageReport: usageReportStatus(), usage: { ...usageTotals({ month }), conversations: conversationUsage({ month, limit: 20 }) } });
    } catch (e) {
      next(e);
    }
  });

  // "Verify now". Bounded by the platform timeout in src/ee/tiers.js, so a dead platform makes
  // this button slow-but-finite rather than a hung request.
  router.post("/license/verify", async (_req, res, next) => {
    try {
      const { verifyLicense, getLicenseStatus } = await import("../../ee/license.js");
      const result = await verifyLicense();
      await logEvent("license_verify", { outcome: result.outcome, state: result.state });
      res.json({ ok: true, outcome: result.outcome, detail: result.detail || "", ...getLicenseStatus() });
    } catch (e) {
      next(e);
    }
  });

  // Gateway self-update. `check` reports the running version + how many commits origin is ahead
  // (git fetch, bounded timeout — the UI calls it on load, not on a poll). `run` kicks the same
  // detached scripts/update.sh flow as the Slack update_gateway tool (see src/gateway/updater.js).
  // `run` returns this process's instance id so the UI can identify the replacement process even
  // when the restart is too quick to produce an observable failed health request.
  router.get("/update/check", async (_req, res, next) => {
    try {
      res.json({ ...await checkForUpdate(), automaticUpdates: hasAutomaticUpdateEntitlement() });
    } catch (e) {
      next(e);
    }
  });

  router.post("/update/run", async (_req, res, next) => {
    try {
      if (!hasAutomaticUpdateEntitlement()) return res.status(403).json({ ok: false, error: MANUAL_UPDATE_MESSAGE });
      const started = startGatewayUpdate({ source: "admin-ui" });
      if (!started.ok) {
        const status = started.forbidden ? 403 : started.conflict ? 409 : 500;
        return res.status(status).json({
          ok: false,
          error: started.conflict
            ? "An update is already active."
            : started.error || started.transaction?.reason || "The update runner could not be started.",
          transaction: started.transaction || null,
        });
      }
      await logEvent("gateway_update_started", { via: "admin-ui" });
      res.status(202).json({
        ok: true,
        instanceId,
        transaction: started.transaction,
        message: "Update transaction started. Preflight checks run before any repository change.",
      });
    } catch (e) {
      next(e);
    }
  });

  // Default to waiting for idle. An explicit admin force choice skips the activity wait
  // and interrupts ongoing work through the normal shutdown cleanup. The unit's
  // Restart=on-failure relaunches after the nonzero restart exit (only when installed as the
  // systemd service — see shutdown.js restartExitCode).
  router.post("/daemon/restart", (req, res) => {
    if (!restartCoordinator) {
      return res.status(503).json({ ok: false, error: "Safe restart is unavailable." });
    }
    if (Object.hasOwn(req.body || {}, "force") && typeof req.body.force !== "boolean") {
      return res.status(400).json({ ok: false, error: "force must be a boolean." });
    }
    const force = req.body?.force === true;
    const result = restartCoordinator.request({ reason: force ? "admin force restart" : "admin restart", force });
    res.status(result.conflict ? 409 : 202).json(result);
  });

  router.get("/daemon/restart/status", (req, res) => {
    if (!restartCoordinator) {
      return res.status(503).json({ ok: false, error: "Safe restart is unavailable." });
    }
    const result = restartCoordinator.status(String(req.query.id || ""));
    res.status(result.ok ? 200 : 404).json(result);

  });

  // Stop the daemon: exit CLEANLY, which the unit's Restart=on-failure does not respawn. After this
  // the admin UI is offline; start it again from a terminal (systemctl start channelgate / npm start).
  router.post("/daemon/stop", (_req, res) => {
    res.json({ ok: true, message: "Stopping. Start again from a terminal (sudo systemctl start channelgate, or npm start)." });
    setTimeout(() => {
      requestShutdown({ slack, code: 0, reason: "admin stop" });
    }, 300);
  });

  // Connect / disconnect a non-Slack surface at runtime, exactly like the Slack pair above: saving
  // credentials should not need a daemon restart. Resolved through the registry rather than an
  // if/else per platform — an unknown id is a 404, never a silent no-op.
  const PLATFORM_CONFIG = {
    googlechat: { has: hasGoogleChatConfig, resolve: resolveGoogleChatConfig, missing: () => googleChatConfigMissing() || "Google Chat is not configured" },
    msteams: { has: hasTeamsConfig, resolve: resolveTeamsConfig, missing: "Teams is not configured (Azure app id + client secret)" },
  };

  router.post("/platforms/:id/connect", async (req, res, next) => {
    try {
      const id = String(req.params.id || "");
      const manager = transports?.[id];
      const config = PLATFORM_CONFIG[id];
      if (!manager || !config) return res.status(404).json({ error: `unknown platform "${id}"` });
      if (!config.has()) return res.status(400).json({ error: typeof config.missing === "function" ? config.missing() : config.missing });
      const snapshot = await manager.connect(config.resolve());
      await logEvent("platform_connect", { platform: id, status: snapshot.status });
      res.json({ ok: snapshot.connected, connection: snapshot });
    } catch (e) {
      next(e);
    }
  });

  router.post("/platforms/:id/disconnect", async (req, res, next) => {
    try {
      const id = String(req.params.id || "");
      const manager = transports?.[id];
      if (!manager) return res.status(404).json({ error: `unknown platform "${id}"` });
      const snapshot = await manager.disconnect();
      await logEvent("platform_disconnect", { platform: id, status: snapshot.status });
      res.json({ ok: true, connection: snapshot });
    } catch (e) {
      next(e);
    }
  });

  router.post("/slack/reconnect", async (_req, res, next) => {
    try {
      if (!slack) return res.status(400).json({ error: "slack manager unavailable" });
      if (!hasSlackConfig()) return res.status(400).json({ error: "Slack tokens not set" });
      const snap = await slack.connect(resolveSlackConfig());
      await logEvent("platform_connect", { platform: "slack", status: snap.status });
      res.json({ ok: true, slack: snap });
    } catch (e) {
      next(e);
    }
  });

  router.post("/slack/disconnect", async (_req, res, next) => {
    try {
      if (slack) await slack.disconnect();
      const snap = slack?.snapshot?.() ?? { status: "disconnected", connected: false };
      await logEvent("platform_disconnect", { platform: "slack", status: snap.status });
      res.json({ ok: true, slack: snap });
    } catch (e) {
      next(e);
    }
  });

  // ── Filesystem browser (for the per-channel working-folder picker) ───────────
  // Local admin tool: lists subdirectories of a path so the UI can navigate the machine's
  // filesystem and pick a folder. Confined to the allowlisted root (the home dir by default;
  // settings `fsRoot` / CG_FS_ROOT to change) — paths are realpath-resolved first so `..` and
  // symlinks can't step outside it.
  router.get("/fs/list", async (req, res) => {
    try {
      const roots = allowedFsRoots();
      const dir = resolveWithinRoots(req.query.path ? String(req.query.path) : roots[0], roots);
      if (!dir) return res.status(400).json({ error: `path is outside the allowed root${roots.length > 1 ? "s" : ""} (${roots.join(", ")})` });
      const root = allowedRootFor(dir, roots);
      const dirs = (await listSubfolderNames(dir)).map((name) => ({ name, path: path.join(dir, name) }));
      const parent = path.dirname(dir);
      const parentOk = parent !== dir && pathWithin(root, parent);
      const assignedConversations = workspaceAssignmentsAtPath(await listChannels(), dir);
      // The other allowed roots are offered at the primary root so the picker can reach them.
      const otherRoots = dir === roots[0] ? roots.slice(1) : [];
      res.json({ path: dir, parent: parentOk ? parent : null, dirs, home: os.homedir(), roots, otherRoots, assignedConversations });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });

  // ── Reference data for the UI ───────────────────────────────────────────────
  router.get("/skills", async (_req, res, next) => {
    try {
      // `skills` stays the list every shared picker offers (organization grants, conversation and
      // DM templates, channel skills); personal skills are listed apart with their author, so the
      // Users editor offers a person only their OWN personal skills and can flag a stored grant of
      // someone else's (src/gateway/access-grants.js skips those at run time).
      const personal = listCatalogSkills().filter((skill) => skill.visibility === "personal" && !skill.deleted)
        .map((skill) => ({ slug: skill.slug, createdBy: skill.createdBy || "" }));
      const personalKeys = new Set(personal.map((skill) => skill.slug.toLowerCase()));
      res.json({ skills: (await listAvailableSkills()).filter((name) => !personalKeys.has(name.toLowerCase())), personalSkills: personal });
    } catch (e) {
      next(e);
    }
  });

  // Optional capabilities available to the requested engine. Claude uses `claude mcp list`;
  // Codex uses its active app-server inventory so product-injected app families are included.
  // Gateway/Composio/Make built-ins are excluded from this per-channel picker.
  //
  // `engine=connections` is the ONE list of selected connections every harness reads
  // (config/connection-list.ts): one row per connection across the harness catalogs, `id` its
  // key, `selection` what selecting it stores, `note` the harnesses that cannot open it.
  router.get("/mcp/available", async (req, res, next) => {
    try {
      if (req.query.engine === CONNECTION_LIST_ID) {
        const rows = await connectionCatalog();
        return res.json({ engine: CONNECTION_LIST_ID, servers: rows.map((row) => ({
          id: row.key, name: row.name, connected: row.connected, selectable: row.selectable,
          ...(row.selectable ? {} : { admissionReason: row.admissionReason }), note: row.note, selection: row.selection,
        })) });
      }
      const engine = ENGINES.includes(req.query.engine) ? req.query.engine : getEngine();
      let channelId = "";
      if (requireAdapter(engine).channelScoped && req.query.channelId) {
        const id = String(req.query.channelId);
        const entry = (await getChannelsIndex())[id];
        if (!entry) return res.status(404).json({ error: "Channel not found" });
        channelId = id;
      }
      res.json({ engine, servers: await requireAdapter(engine).discoverMcps({ channelId }) });
    } catch (e) {
      next(e);
    }
  });

  // ── Organization-wide environment secrets ───────────────────────────────────
  // One credential the whole deployment shares, injected into EVERY conversation's runs. The same
  // write-only contract as a channel's: names + last4 leave here and nothing else, there is no
  // reveal route, and these are deliberately NOT in web/secrets.js — its named-getter shape is
  // what stops it becoming "read any config key", and a dynamic bag behind it would end that.
  // The admin UI authenticates one shared password, so the actor is the UI, not a person.
  router.get("/org-secrets", (req, res, next) => {
    try {
      res.json({ vars: listOrgEnv() });
    } catch (e) {
      next(e);
    }
  });

  // Add or update one variable — one blind write, so nothing can leak back out of an update.
  router.put("/org-secrets/:name", (req, res, next) => {
    try {
      const value = typeof req.body?.value === "string" ? req.body.value : "";
      // The stored key is the canonical (uppercase) spelling, so the audit line names THAT; the
      // mutation still gets the raw name so a refusal quotes what the caller actually sent.
      const name = normalizeEnvName(req.params.name);
      let vars;
      try {
        vars = patchOrgEnv({ set: { name: req.params.name, value, ...swapRuleFieldsFrom(req.body) }, actor: ORG_SECRET_ACTOR });
      } catch (e) {
        return res.status(e.statusCode || 400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      }
      // Name only. The audit trail must never carry what was set.
      logEvent("org_env_set", { name, actor: ORG_SECRET_ACTOR });
      res.json({ ok: true, vars });
    } catch (e) {
      next(e);
    }
  });

  // Switch one variable between secret (a proxy placeholder) and readable (the raw value) without
  // re-entering it. The value is never read or returned; the audit line carries the name and mode.
  router.patch("/org-secrets/:name", async (req, res, next) => {
    try {
      const name = normalizeEnvName(req.params.name);
      try {
        const exposure = parseExposureChange(req.body);
        await patchSecretEntry({ scope: "organization", name: req.params.name, exposure });
        logEvent("secret_mode_set", { scope: "organization", name, exposure, actor: ORG_SECRET_ACTOR });
      } catch (e) {
        return res.status(e.statusCode || 400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      }
      res.json({ ok: true, vars: listOrgEnv() });
    } catch (e) {
      next(e);
    }
  });

  router.delete("/org-secrets/:name", (req, res, next) => {
    try {
      const name = normalizeEnvName(req.params.name);
      let vars;
      try {
        vars = patchOrgEnv({ remove: name, actor: ORG_SECRET_ACTOR });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      logEvent("org_env_removed", { name, actor: ORG_SECRET_ACTOR });
      res.json({ ok: true, vars });
    } catch (e) {
      next(e);
    }
  });

  return router;
}
