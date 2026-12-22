import { normalizeMeetingTranscriptSettings } from "../../config/chat-config/teams-meeting-transcripts.ts";
import { whisperStatus } from "../../gateway/whisper-status.ts";
import { normalizePrivateMcpHosts } from "../../config/private-mcp-hosts.js";
import { DEFAULT_CHATGPT_VOICE_LOGIN, isChatgptVoiceLogin } from "../../gateway/voice/providers.ts";
import { licenseRecord } from "../../engines/license-state.js";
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
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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
  normalizePublicUrl,
  parseAppleAppIds,
  resolveSlackConfig,
  hasSlackConfig,
  ENGINES,
  getEngine,
  isEngineEnabled,
  getDmTemplates,
  getOrgAccessGrants,
  getChannelTemplate,
  normalizeTrustProxy,
  ENGINE_FALLBACK_MODES,
  DEFAULT_CODEX_RATES,
  hasGoogleChatConfig,
  googleChatConfigMissing,
  resolveGoogleChatConfig,
  hasTeamsConfig,
  resolveTeamsConfig,
  validateTeamsFileDriveIds,
  validateMentionReactions,
  mentionReactionsFromSettings,
  CONTAINER_CLIS,
  CONTAINER_IMAGE_RE,
  CONTAINER_MEMORY_RE,
  CONTAINER_CPUS_RE,
  getSettingsVersion,
} from "../../config/settings.js";
import { platformUiManifest } from "../../platforms/registry.js";
import { syncAllNow, driveSyncStatusAll } from "../../gateway/drivesync.js";
import { parseServiceAccount, isSubscriptionName, isTopicName } from "../../config/chat-config/googlechat-names.ts";
import { parseTextTriggers } from "../../platforms/text-triggers.js";
import { logEvent } from "../../util/logger.js";
import { checkForUpdate, startUpdate } from "../../gateway/updater.js";
import { isValidModel } from "../../engines/model-shape.ts";
import { transcriptionOverride } from "../../config/transcription.ts";
import { MODEL_SHORTCUT_NAME_RE, MAX_MODEL_SHORTCUTS, effortShortcut } from "../../config/model-shortcuts.js";
// Organization-wide environment secrets. WRITE-ONLY, exactly like the per-channel ones:
// listOrgEnv is the only shape that may leave the process (config/scoped-env.js).
import { listOrgEnv, patchOrgEnv, patchSecretEntry } from "../../config/scoped-env.js";
import { normalizeEnvName, parseExposureChange, swapRuleFieldsFrom } from "../../config/channel-env.js";
import { detectServiceManager, requestShutdown, restartExitCode } from "../../gateway/shutdown.js";
import { authEnabled, adminSession, requireRecentAdminAuth, passkeysConfigured } from "../auth.js";
import { readSecret } from "../secrets.js";
// The shared admin principal — one password, no personal identity behind an admin-UI action.
import { ADMIN_UI_ACTOR } from "../../config/channel-audit.js";
import { invalidModelOrEffort, cleanConversationTemplate, cleanDmTemplate, cleanAccessGrants } from "./helpers.js";
// The plain keys of a save, read as the gateway settings table declares them, and what a save does
// afterwards (the effects the changed keys declare, the settings that need a restart).
import { changedSettingKeys, connectionSettingsChanged, planPlainWrite, restartNeededOf, runSettingsEffects, secretShapeChecks, settingsEffectsOf, slackReconnectWanted } from "../settings-write.ts";
import { gatewaySettingsSchema } from "../gateway-settings-schema.ts";
import { engineLabel, engineUiManifest, gatewayDefaultHarnessRefusal, isGatewayWideLicense, isLicenseTemplate, isRemovedLicense, refreshEngineModels } from "../../engines/registry.js";
// The Anthropic-compatible provider table — one settings card, one credential pair, per entry.
import { QWEN_PROVIDERS } from "../../engines/qwen.js";
import { gatewayCodexLoginStatus, startGatewayCodexLogin, cancelGatewayCodexLogin } from "../../gateway/channel-codex-login.js";
import { normalizeLicensePool } from "../../gateway/license-pool.js";
import { threadStatusReactionConflict, threadStatusReactionsFromSettings, validateThreadStatusReactions } from "../../config/status-reactions.ts";

// Caller-supplied labels that go into an audit row (a rejected reveal's scope/field/id). Names,
// never values — and bounded, so a padded request body cannot inflate the events table.
const clipLabel = (v) => String(v ?? "").slice(0, 120);

const ORG_SECRET_ACTOR = "admin UI";

// The shape checks the settings table's secret boxes name. The Google Chat key is validated BEFORE
// it is stored: a pasted OAuth-client JSON or a truncated file otherwise fails much later, inside
// a pull loop, as an opaque 400.
const SECRET_SHAPES = secretShapeChecks(parseServiceAccount);

/** What a refused save answers: the HTTP status the admin route sends, and the words. */
const refuseSave = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

/**
 * Read one gateway settings save: every key the body names is judged by its rule, and the result
 * is the patch to store or the first refusal. The ONE reading every door shares: the admin
 * dashboard (PUT /api/settings below), the operator's terminal and setup file
 * (src/gateway/setup-file.ts) and the agent's `gateway_settings` tool. Nothing is stored here.
 *   operator — the caller is the gateway's own OS account (the terminal door): the admin password
 *              is set without the current one, as that account can already replace the file.
 */
export async function planSettingsSave(body, { operator = false } = {}) {
  await refreshEngineModels();
  // Every key with a plain declaration in the gateway settings table (booleans, numbers,
  // choices, text, lists, and every secret's write-only box) is read by the plan, in table
  // order; what follows is the keys whose rule needs code, then the checks that look at the
  // whole save. A removed Qwen provider stores nothing: a page loaded before the removal must
  // not put a key back under a license nobody can see or switch on.
  const plain = planPlainWrite(body, undefined, {
    shapes: SECRET_SHAPES,
    familyKeys: () => QWEN_PROVIDERS.filter((entry) => !isRemovedLicense(entry.id)).map((entry) => entry.settings.apiKey),
  });
  if ("error" in plain) return refuseSave(plain.status, plain.error);
  const patch = plain.patch;
  // ── Voice calls ──────────────────────────────────────────────────────────
  // The ChatGPT sign-in must be one the gateway holds; model and voice are closed lists (the
  // table's choices).
  if (Object.hasOwn(body, "voiceChatgptLogin")) {
    const id = String(body.voiceChatgptLogin || "");
    const record = id === DEFAULT_CHATGPT_VOICE_LOGIN ? null : licenseRecord(id);
    if (!isChatgptVoiceLogin(id) || (id !== DEFAULT_CHATGPT_VOICE_LOGIN && record?.kind !== "codex-login")) return refuseSave(400, "voiceChatgptLogin must be the default Codex sign-in or a ChatGPT sign-in license");
    patch.voiceChatgptLogin = id;
  }
  // ── Google Chat ──────────────────────────────────────────────────────────
  if (typeof body.googleChatSubscription === "string") {
    const value = body.googleChatSubscription.trim();
    if (value && !isSubscriptionName(value)) {
      return refuseSave(400, 'the subscription must look like "projects/<project>/subscriptions/<name>"');
    }
    patch.googleChatSubscription = value;
  }
  if (typeof body.googleChatReactionTopic === "string") {
    const value = body.googleChatReactionTopic.trim();
    if (value && !isTopicName(value)) {
      return refuseSave(400, 'the reaction events topic must look like "projects/<project>/topics/<name>"');
    }
    patch.googleChatReactionTopic = value;
  }
  if (typeof body.googleChatTextTriggers === "string") {
    const raw = body.googleChatTextTriggers.trim();
    const words = parseTextTriggers(raw);
    const given = raw ? raw.split(/[,\n]/).map((w) => w.trim()).filter(Boolean) : [];
    if (given.length !== words.length || given.length > 10) {
      return refuseSave(400, 'text triggers are up to 10 comma-separated words, each starting with @ or # (for example "@atlas, #atlas")');
    }
    patch.googleChatTextTriggers = words.join(", ");
  }
  // ── Microsoft Teams ──────────────────────────────────────────────────────
  // Meeting transcript summaries: admin-only like every setting here, validated as a whole.
  if (Object.hasOwn(body, "teamsMeetingTranscripts")) {
    try { patch.teamsMeetingTranscripts = normalizeMeetingTranscriptSettings(body.teamsMeetingTranscripts); }
    catch (error) { return refuseSave(400, error.message); }
  }
  if (Object.hasOwn(body, "teamsFileDriveIds")) {
    try { patch.teamsFileDriveIds = validateTeamsFileDriveIds(body.teamsFileDriveIds); }
    catch (error) { return refuseSave(400, error.message); }
  }
  // Mode selection and credentials are deliberately independent: changing the mode never
  // clears either the existing personal/channel tokens or this organization SDK key.
  if ((body.composioMode === "sdk" || (typeof body.composioSdkApiKey === "string" && body.composioSdkApiKey.trim())) && !hasComposioSdkEntitlement()) {
    return refuseSave(403, "Composio SDK (Beta) requires an active Enterprise license");
  }
  if (Object.hasOwn(body, "composioSdkPolicy")) {
    try { patch.composioSdkPolicy = normalizeComposioSdkPolicy(body.composioSdkPolicy); }
    catch (error) { return refuseSave(400, error.message); }
  }
  if (Object.hasOwn(body, "logoColor")) {
    const color = normalizeLogoColor(body.logoColor);
    if (!color) return refuseSave(400, "Logo color must be a six-digit hex color, such as #ff642f");
    patch.logoColor = color;
  }
  if (typeof body.publicUrl === "string") patch.publicUrl = normalizePublicUrl(body.publicUrl);
  if (typeof body.appleAppIds === "string") {
    const ids = parseAppleAppIds(body.appleAppIds);
    if (!ids) return refuseSave(400, "Each Apple app identifier must be <Team ID>.<bundle id>, such as ABCDE12345.com.example.app");
    patch.appleAppIds = ids.join(", ");
  }
  // Which proxy header the login/approval backoff may believe: "" / cloudflare / xff.
  if (typeof body.trustProxy === "string") {
    const mode = normalizeTrustProxy(body.trustProxy);
    if (mode === null) return refuseSave(400, "Behind a reverse proxy must be one of: none, cloudflare, xff");
    patch.trustProxy = mode;
  }
  // Validate every supplied platform before the single save: malformed input cannot
  // partially persist another surface's reaction list or an unrelated setting.
  for (const [field, platform] of [["mentionReactions", "slack"], ["teamsMentionReactions", "msteams"], ["googleChatMentionReactions", "googlechat"]]) {
    if (!Object.hasOwn(body, field)) continue;
    try { patch[field] = validateMentionReactions(body[field], platform); }
    catch (error) { return refuseSave(400, error.message); }
  }
  if (Object.hasOwn(body, "threadStatusReactions")) {
    try { patch.threadStatusReactions = validateThreadStatusReactions(body.threadStatusReactions, getSettings()); }
    catch (error) { return refuseSave(400, error.message); }
  }
  // The skills publishing folder, without leading or trailing slashes.
  if (typeof body.skillsPublishSubpath === "string") patch.skillsPublishSubpath = body.skillsPublishSubpath.trim().replace(/^\/+|\/+$/g, "");
  if (body.accessGrants && typeof body.accessGrants === "object" && !Array.isArray(body.accessGrants))
    patch.accessGrants = cleanAccessGrants(body.accessGrants);
  // Per-harness on/off. Normalized to an explicit boolean per KNOWN engine (an unknown key is
  // dropped, not stored), and refused outright if it would leave the gateway with no engine to
  // run — that state has no valid interpretation, so it fails loudly here rather than silently
  // failing open at read time.
  if (body.engineEnabled && typeof body.engineEnabled === "object" && !Array.isArray(body.engineEnabled)) {
    // A license an administrator removed stays off: only Restore (routes/licenses.js) brings it
    // back, never a switch in a stale or hand-written save. A license-only template (registry
    // isLicenseTemplate) is never on: only a license an administrator added of it runs.
    const next = Object.fromEntries(ENGINES.map((id) => [
      id,
      isRemovedLicense(id) || isLicenseTemplate(id) ? false : typeof body.engineEnabled[id] === "boolean" ? body.engineEnabled[id] : isEngineEnabled(id),
    ]));
    // Something every conversation can run on: a license limited to one conversation is not that.
    if (!ENGINES.some((id) => isGatewayWideLicense(id) && next[id])) return refuseSave(400, "at least one engine must stay enabled");
    patch.engineEnabled = next;
  }
  if (typeof body.engine === "string" && ENGINES.includes(body.engine)) {
    // A license-only template, or a license of a Beta harness, is never everyone's default.
    const harnessRefusal = gatewayDefaultHarnessRefusal(body.engine);
    if (harnessRefusal) return refuseSave(400, harnessRefusal);
    // The default engine and the enable switches are saved in the SAME request, so validate the
    // engine against the state being written, not the state on disk.
    const enabledAfter = patch.engineEnabled ? patch.engineEnabled[body.engine] : isEngineEnabled(body.engine);
    if (!enabledAfter) return refuseSave(400, `engine "${body.engine}" is disabled — enable it or pick another default`);
    // The gateway default is what every conversation without a pick of its own runs on.
    if (!isGatewayWideLicense(body.engine)) return refuseSave(400, `${engineLabel(body.engine)} is limited to one conversation and cannot be the gateway default — pick it in that conversation's settings instead`);
    patch.engine = body.engine;
  }
  // The gateway default's license pool: validated beside the default license being written,
  // and dropped when that license changes without a new pool (it was chosen for the old one).
  if (Object.hasOwn(body, "enginePool")) {
    try { patch.enginePool = normalizeLicensePool(body.enginePool, patch.engine || getEngine()); }
    catch (error) { return refuseSave(400, error.message); }
    const limited = Array.isArray(patch.enginePool) ? patch.enginePool.find((id) => !isGatewayWideLicense(id)) : "";
    if (limited) return refuseSave(400, `${engineLabel(limited)} is limited to one conversation and cannot be part of the gateway default`);
  } else if (patch.engine && patch.engine !== getEngine()) patch.enginePool = "";
  if (body.modelShortcuts !== undefined) {
    const entries = body.modelShortcuts && typeof body.modelShortcuts === "object" && !Array.isArray(body.modelShortcuts)
      ? Object.entries(body.modelShortcuts) : null;
    if (!entries || entries.length > MAX_MODEL_SHORTCUTS) return refuseSave(400, `modelShortcuts must contain at most ${MAX_MODEL_SHORTCUTS} names`);
    const shortcuts = {};
    for (const [rawName, target] of entries) {
      const name = rawName.toLowerCase();
      if (!MODEL_SHORTCUT_NAME_RE.test(name) || Object.hasOwn(shortcuts, name)) return refuseSave(400, `invalid or duplicate model shortcut "${rawName}"`);
      if (effortShortcut(name)) return refuseSave(400, `model shortcut "${rawName}" is reserved for effort (:low, :mid, :medium, :high)`);
      if (transcriptionOverride(name)) return refuseSave(400, `model shortcut "${rawName}" is reserved for transcription (:tlocal, :tcloud)`);
      if (!target || !ENGINES.includes(target.engine) || typeof target.model !== "string" || !(isValidModel(target.model) || isLicenseListedModel(target.model, target.engine)) || !modelBelongsToEngine(target.model, target.engine))
        return refuseSave(400, `invalid model target for shortcut "${rawName}"`);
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
    if (v && !isValidModel(v) && !isLicenseListedModel(v, id)) return refuseSave(400, `unrecognized model "${v}"`);
    // …and that it belongs to THIS harness. The shape check alone would accept a QwenCloud
    // image/audio model as a Qwen default, or a Codex id as Claude's — either one breaks every
    // defaulted run in the deployment.
    if (v && !modelBelongsToEngine(v, id)) return refuseSave(400, `model "${v}" is not a ${requireAdapter(id).label} model`);
    patch[key] = v;
  }
  // Validate the resulting model/effort pair together before any settings are written.
  const currentSettings = getSettings();
  for (const id of ENGINES) {
    const adapter = requireAdapter(id);
    const key = adapter.defaultEffortKey;
    if (body[key] !== undefined) {
      if (typeof body[key] !== "string") return refuseSave(400, `${key} must be a string`);
      patch[key] = body[key].trim().toLowerCase();
    }
    if (patch[key] === undefined && patch[adapter.defaultModelKey] === undefined) continue;
    const effort = patch[key] ?? currentSettings[key] ?? "";
    const model = patch[adapter.defaultModelKey] ?? currentSettings[adapter.defaultModelKey] ?? "";
    if (effort && !effortBelongsToModel(effort, id, model)) {
      return refuseSave(400, `effort "${effort}" is not supported by the selected ${adapter.label} model`);
    }
  }
  // Cross-engine failover. `codexFallback` is the pre-rename key an older UI still sends; both
  // write the canonical one so the two can never disagree on disk.
  if (typeof body.engineFallback === "boolean") patch.engineFallback = body.engineFallback;
  else if (typeof body.codexFallback === "boolean") patch.engineFallback = body.codexFallback;
  if (typeof body.engineFallbackMode === "string" && ENGINE_FALLBACK_MODES.includes(body.engineFallbackMode)) patch.engineFallbackMode = body.engineFallbackMode;
  // The run slots (strict integers in the table: blank, boolean and null never silently change
  // admission) are judged together: some must stay free for background work.
  if (patch.reservedInteractiveRuns !== undefined && patch.reservedInteractiveRuns >= (patch.maxConcurrentRuns ?? getRunConcurrency().maxConcurrentRuns)) {
    return refuseSave(400, "reservedInteractiveRuns must be less than maxConcurrentRuns so background work can run");
  }
  if (patch.maxConcurrentRuns !== undefined && patch.reservedInteractiveRuns === undefined) {
    patch.reservedInteractiveRuns = Math.min(getRunConcurrency().reservedInteractiveRuns, patch.maxConcurrentRuns - 1);
  }
  // ── Container runtime ───────────────────────────────────────────────────
  // The three free-text values (image, memory, cpus) are argv tokens for the container CLI, so
  // they are pattern-checked here rather than sanitized later — a rejected save is the only
  // honest answer for a value that would otherwise reach a command line.
  if (body.containerCli !== undefined) {
    if (!CONTAINER_CLIS.includes(body.containerCli)) return refuseSave(400, `containerCli must be one of ${CONTAINER_CLIS.join(", ")}`);
    patch.containerCli = body.containerCli;
  }
  if (typeof body.containerImage === "string") {
    const image = body.containerImage.trim();
    if (image && !CONTAINER_IMAGE_RE.test(image)) return refuseSave(400, "containerImage must be a plain image reference (e.g. channelgate/runtime:latest)");
    patch.containerImage = image;
  }
  if (typeof body.containerMemory === "string") {
    const v = body.containerMemory.trim();
    if (v && !CONTAINER_MEMORY_RE.test(v)) return refuseSave(400, "containerMemory must look like 2g, 512m, or a byte count (blank = no limit)");
    patch.containerMemory = v;
  }
  if (typeof body.containerCpus === "string") {
    const v = body.containerCpus.trim();
    if (v && !CONTAINER_CPUS_RE.test(v)) return refuseSave(400, "containerCpus must be a number like 1 or 1.5 (blank = no limit)");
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
    if (!Array.isArray(body.fsRoots)) return refuseSave(400, "fsRoots must be an array of absolute directory paths");
    const roots = [];
    for (const raw of body.fsRoots) {
      const value = String(raw || "").trim();
      if (!value) continue;
      if (!path.isAbsolute(value)) return refuseSave(400, `fsRoots: ${value} is not an absolute path`);
      let real;
      try {
        real = realpathSync(value);
        if (!statSync(real).isDirectory()) throw new Error("not a directory");
      } catch {
        return refuseSave(400, `fsRoots: ${value} is not an existing directory`);
      }
      const forbidden = forbiddenWorkDirReason(real, { channels: [] });
      if (forbidden && !/another conversation|workspace root|platform folder/.test(forbidden)) return refuseSave(400, `fsRoots refused: ${real} is ${forbidden}`);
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
      return refuseSave(400, `privateMcpHosts: ${error.message}`);
    }
  }
  // Container egress: the proxy (default) or the legacy open bridge. A closed set — anything
  // else is refused rather than stored and read back as "proxy".
  if (body.containerEgressMode !== undefined) {
    if (!["proxy", "bridge"].includes(body.containerEgressMode)) return refuseSave(400, "containerEgressMode must be \"proxy\" or \"bridge\"");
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
    // A removed provider stores nothing (its key is left out of the plan above, too).
    if (isRemovedLicense(entry.id)) continue;
    const { baseUrl: urlField } = entry.settings;
    if (typeof body[urlField] !== "string") continue;
    const url = body[urlField].trim();
    // An endpoint the daemon will send a credential to: https only, and shape-checked here
    // rather than at spawn time, where a bad value would fail every turn in the channel.
    if (url && !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./-]*)?$/i.test(url)) {
      return refuseSave(400, `${entry.label} base URL must be an https:// endpoint`);
    }
    patch[urlField] = url;
  }
  if (typeof body.containerClaudeOauthToken === "string") patch.containerClaudeOauthToken = body.containerClaudeOauthToken.trim();
  if (body.clearContainerClaudeOauthToken === true) patch.containerClaudeOauthToken = "";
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
      if (bad) return refuseSave(400, bad);
    }
    const cur = getDmTemplates();
    patch.dmTemplates = {
      user: body.dmTemplates.user ? cleanDmTemplate(body.dmTemplates.user) : cur.user,
      admin: body.dmTemplates.admin ? cleanDmTemplate(body.dmTemplates.admin) : cur.admin,
    };
  }
  if (body.channelTemplate && typeof body.channelTemplate === "object" && !Array.isArray(body.channelTemplate)) {
    const bad = invalidModelOrEffort(body.channelTemplate);
    if (bad) return refuseSave(400, bad);
    patch.channelTemplate = cleanConversationTemplate(body.channelTemplate);
  }
  // Personal pending-response follow-up digests.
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
  // A thread status reaction is never an emoji that gives the bot an order when a person
  // adds it. Asked on the settings as they would be stored, whichever of the three moved.
  if (["threadStatusReactions", "mentionReactions", "followupDoneReactions"].some((key) => Object.hasOwn(patch, key))) {
    const next = { ...getSettings(), ...patch };
    const followupDone = Array.isArray(next.followupDoneReactions) ? next.followupDoneReactions : [];
    const conflict = threadStatusReactionConflict(threadStatusReactionsFromSettings(next), { activation: mentionReactionsFromSettings(next, "slack"), followupDone });
    if (conflict) return refuseSave(400, conflict);
  }
  // Session possession alone cannot authorize replacing the password used by secret reveal.
  const setPassword = typeof body.adminPassword === "string" && body.adminPassword.length > 0;
  const clearPassword = body.clearAdminPassword === true;
  const passwordChanged = setPassword || clearPassword;
  if (passwordChanged && passkeysConfigured()) return refuseSave(409, "Password login is disabled. Manage individual accounts and passkeys in Admin access.");
  const passwordBefore = getAdminPassword();
  if (setPassword && clearPassword) return refuseSave(400, "Choose either a new password or password removal.");
  if (passwordChanged) {
    if (!operator && passwordBefore && !(await verifyPassword(body.currentAdminPassword, passwordBefore))) {
      logEvent("admin_password_change_denied", { actor: ADMIN_UI_ACTOR, author: ADMIN_UI_ACTOR });
      return refuseSave(403, "The current admin password is required to change or remove it.");
    }
    patch.adminPassword = setPassword ? await hashPassword(body.adminPassword) : "";
  }
  // HTTP run API key (write-only): the bearer credential for POST /api/runs. Set when non-empty,
  // or explicitly clear to disable header-key auth for the run API.
  if (typeof body.apiKey === "string" && body.apiKey.length > 0) patch.apiKey = body.apiKey.trim();
  if (body.clearApiKey === true) patch.apiKey = "";
  // ChannelGate license key (write-only, same shape as every other secret here) and the
  // platform base URL. A key that CHANGES invalidates the cached verification after the save
  // (the `license-key` effect): the cache is bound to a key hash, and serving the previous
  // tier under a new key is exactly the key pooling LICENSE.md §3.2 forbids.
  if (typeof body.licenseKey === "string" && body.licenseKey.trim()) patch.licenseKey = body.licenseKey.trim();
  if (body.clearLicenseKey === true) patch.licenseKey = "";
  // Empty = the compiled-in default (src/ee/tiers.js). Staging points it elsewhere, but only
  // over https (or http to a loopback address): the license key is sent to it.
  if (typeof body.platformUrl === "string") {
    patch.platformUrl = body.platformUrl.trim().replace(/\/+$/, "");
    const { platformUrlProblem } = await import("../../ee/tiers.js");
    const problem = platformUrlProblem(patch.platformUrl);
    if (problem) return refuseSave(400, problem);
  }

  // Validate against the complete candidate, so key + endpoint + default may be saved
  // together. An unchanged default stays explicit when its credential is removed.
  if (patch.engine && patch.engine !== getEngine()) {
    try { await assertEngineSelectable(patch.engine, { settingsPatch: patch }); }
    catch (error) { return refuseSave(400, error.message); }
  }
  try {
    // Each tier holds ONE list of selected connections (config/connection-list.ts).
    if (patch.accessGrants) await assertNewConnectionSelections(oneConnectionList(), patch.accessGrants.allowedMcps, getOrgAccessGrants().allowedMcps);
    if (patch.channelTemplate) await assertNewConnectionSelections(oneConnectionList(), patch.channelTemplate.allowedMcps, getChannelTemplate().allowedMcps);
    if (patch.dmTemplates) for (const name of ["user", "admin"])
      await assertNewConnectionSelections(oneConnectionList(), patch.dmTemplates[name].allowedMcps, getDmTemplates()[name].allowedMcps);
  } catch (error) { return refuseSave(400, error.message); }
  // A personal skill belongs to its author's own tier: none of these shared tiers may newly
  // grant one (grants stored before this check are left alone).
  {
    const foreign = [
      ...(patch.accessGrants ? newForeignPersonalSkillGrants(patch.accessGrants.skills, getOrgAccessGrants().skills, { lookupSkill: getSkill }) : []),
      ...(patch.channelTemplate ? newForeignPersonalSkillGrants(patch.channelTemplate.skills, getChannelTemplate().skills, { lookupSkill: getSkill }) : []),
      ...(patch.dmTemplates ? ["user", "admin"].flatMap((name) => newForeignPersonalSkillGrants(patch.dmTemplates[name].skills, getDmTemplates()[name].skills, { lookupSkill: getSkill })) : []),
    ];
    if (foreign.length) return refuseSave(400, foreignPersonalSkillError([...new Set(foreign)], { tier: "shared" }));
  }
  return { ok: true, patch, passwordChanged, passwordBefore };
}

/**
 * Store a planned save and do what a save does afterwards, for whichever door planned it: the
 * compare-and-swap on `expectVersion`, the audit rows (which keys moved, never a value), the
 * effects the changed keys declare and the Slack reconnect. `effects: false` stores and audits
 * only: a save made while no gateway is running (the setup file before the first start), whose
 * effects the next boot performs anyway.
 *   actor / source — who the audit rows name and through which door;
 *   recentAuth     — the admin route's own answer to "was this admin's sign-in just verified",
 *                    asked only when a change needs it;
 *   slack          — the live Slack manager, when the caller has one to reconnect.
 */
export async function commitSettingsSave(plan, { expectVersion = "", actor = ADMIN_UI_ACTOR, source = "admin-ui", effectAuthor = ADMIN_UI_ACTOR, operator = false, recentAuth = () => false, connectSlack = undefined, slack = null, effects = true } = {}) {
  const { patch, passwordChanged, passwordBefore } = plan;
  if (passwordChanged && (passkeysConfigured() || getAdminPassword() !== passwordBefore)) return refuseSave(409, "Admin authentication changed. Authenticate again before retrying.");
  if (!operator && patch.publicUrl !== undefined && normalizePublicUrl(patch.publicUrl) !== normalizePublicUrl(getSettings().publicUrl) && passkeysConfigured() && !recentAuth()) {
    return refuseSave(403, "Verify your passkey before changing the gateway URL.", { code: "reauth_required" });
  }
  const defaultBefore = getEngine();
  const storedBefore = structuredClone(getSettings());
  const templateChanges = [];
  try {
    saveSettings(() => {
      // Compare effective templates under the settings write lock. The cleaner supplies the
      // field allowlist: audit field names only, never template values or request-body keys.
      const before = { channel: getChannelTemplate(), ...getDmTemplates() };
      const after = { channel: patch.channelTemplate, ...patch.dmTemplates };
      for (const [template, value] of Object.entries(after)) {
        if (!value) continue;
        const previous = cleanConversationTemplate(before[template]);
        const next = cleanConversationTemplate(value);
        const keys = Object.keys(next).filter((key) => !isDeepStrictEqual(previous[key], next[key]));
        if (keys.length) templateChanges.push({ template, keys });
      }
      return patch;
    }, { expectVersion });
  } catch (e) {
    if (e?.code !== "settings_version_conflict") throw e;
    return refuseSave(409, "These settings changed elsewhere since they were read — nothing was saved.", { code: "settings_version_conflict", stale: true });
  }
  // The write has committed. Record it before reconnecting or syncing projections, which
  // can fail independently of the already-persisted template change.
  for (const change of templateChanges) {
    await logEvent("conversation_template_changed", { ...change, actor, author: actor, source });
  }
  // What the save changed decides what happens next: each changed key's declared effects
  // (src/config/gateway-settings.ts `effects`; the default-license move follows the effective
  // default, getEngine, rather than the stored key), run by src/web/settings-write.ts in one pinned
  // order: the environment, the default-license move, run slots, sessions, the license
  // hand-off, then the Slack reconnect below, then the workspace skill sync) and the settings
  // the answer names as counting only after a restart.
  const changed = changedSettingKeys(patch, storedBefore, getSettings());
  // Which keys moved and through which door: names only, never a value.
  if (changed.length) await logEvent("gateway_settings_changed", { keys: changed, actor, author: actor, source });
  const restartNeeded = restartNeededOf(changed);
  if (!effects) return { ok: true, changed, restartNeeded, slackSnap: null };
  const effectContext = { patch, defaultBefore, author: effectAuthor };
  const wanted = settingsEffectsOf(changed, effectContext);
  const { defaultLicense } = await runSettingsEffects(wanted, "before-reconnect", effectContext);

  // Reconnect Slack live when asked (`connectSlack: true`), never when refused (`false`), and,
  // when the caller says nothing, only when this save changed a Slack connection key or Slack is
  // configured but not connected (settings-write.ts slackReconnectWanted). A reconnect pauses
  // every Slack conversation's runs while membership is verified again, so a save of an
  // unrelated key must not cause one.
  let slackSnap = slack?.snapshot?.() ?? { status: "disconnected", connected: false };
  const wantConnect = slackReconnectWanted(connectSlack, connectionSettingsChanged(changed, "slack"), slackSnap);
  if (slack && wantConnect && hasSlackConfig()) {
    slackSnap = await slack.connect(resolveSlackConfig());
  }

  const { workspaceSync } = await runSettingsEffects(wanted, "after-reconnect", effectContext);
  return { ok: true, changed, restartNeeded, slackSnap, ...(workspaceSync ? { workspaceSync } : {}), ...(defaultLicense ? { defaultLicense } : {}) };
}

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
  // `restartNeeded` names the settings a save changed that count only after the daemon restarts
  // (src/config/gateway-settings.ts `applies: "restart"`); a GET and a refused save carry it empty.
  const settingsPayload = (slackSnap = null, restartNeeded = []) => ({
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
    restartNeeded,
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

  // What each key the settings form writes IS (type, section, secret kind, listing paths, parser
  // facts), from the gateway settings table — never a value. A route of its own, so the settings
  // payload, its save answers and the 409 keep their shape; behind the same admin auth stack.
  router.get("/settings/schema", (_req, res, next) => {
    try {
      res.json(gatewaySettingsSchema());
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
      if (/unknown scope|not revealable|unknown user|unknown conversation/.test(e.message)) {
        await logEvent("secret_reveal_rejected", { scope: clipLabel(scope), field: clipLabel(field), id: clipLabel(id), actor, author: actor, ...identity, reason: e.message });
        return res.status(400).json({ error: e.message });
      }
      next(e);
    }
  });

  router.put("/settings", async (req, res, next) => {
    try {
      const body = req.body ?? {};
      // A page painted from older settings is told so BEFORE its values are judged: it may name a
      // license deleted since, and "unknown engine" (400) would hide that the page is simply stale
      // and can repaint itself. The save itself re-checks the version atomically below.
      const pageVersion = typeof body.settingsVersion === "string" || typeof body.settingsVersion === "number" ? String(body.settingsVersion).trim() : "";
      if (pageVersion !== "" && pageVersion !== getSettingsVersion()) return res.status(409).json(staleSettingsResponse());
      // The reading of the save and what happens after it are the two functions above, shared by
      // every door; this route adds what only a browser session has: the page's version, the
      // session's account for the audit rows and the recent sign-in check.
      const plan = await planSettingsSave(body);
      if (!plan.ok) return res.status(plan.status).json({ error: plan.error });
      // Compare-and-swap when the client echoed the version it loaded: a save that would otherwise
      // revert somebody else's change (another admin, the skills sync, a license write, the
      // first-boot password upgrade) is refused rather than applied. A client that sends no
      // version — an older UI, a script, an integration — is merged in as before.
      const session = adminSession(req);
      const saved = await commitSettingsSave(plan, {
        expectVersion: pageVersion,
        actor: session?.accountId ? `admin:${session.accountId}` : ADMIN_UI_ACTOR,
        recentAuth: () => Boolean(requireRecentAdminAuth(req)),
        connectSlack: body.connectSlack,
        slack,
      });
      if (!saved.ok) {
        // Hand back the CURRENT settings so the page can show what it now has instead of guessing.
        if (saved.stale) return res.status(409).json(staleSettingsResponse());
        return res.status(saved.status).json({ error: saved.error, ...(saved.code ? { code: saved.code } : {}) });
      }
      res.json({ ok: true, ...settingsPayload(saved.slackSnap, saved.restartNeeded), ...(saved.workspaceSync ? { workspaceSync: saved.workspaceSync } : {}), ...(saved.defaultLicense ? { defaultLicense: saved.defaultLicense } : {}) });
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
