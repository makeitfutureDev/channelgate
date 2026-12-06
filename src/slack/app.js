import { assertChannelEngineApproved, harnessPolicyEntry, isChannelEngineApproved, licenseFitsConversation } from "../gateway/channel-engines.js";
import { assertEngineSelectable } from "../engines/selection.js";
import { randomUUID } from "node:crypto";
// Slack Socket Mode gateway. Receives message events across DM / group DM / public & private
// channels, applies the gating rules (DM → no mention needed; everywhere else → require an
// explicit @bot mention), authorizes the author against the channel's allowedUsers, then runs
// the message through the gateway orchestrator and posts the reply in the thread.
import { hasComposioSdkEntitlement } from "../ee/composio-entitlement.js";
import { createFileFormNavigation } from "./file-form-navigation.js";
import pkg from "@slack/bolt";
const { App, LogLevel, webApi } = pkg;

import { upsertChannelEntry, getChannelEntry, getChannelMeta, saveChannelMeta, patchChannelMeta, defaultChannelMeta, getUsers, getUser, isAdmin, isApproved, listChannels, getComposioToken } from "../config/store.js";
import { ensureChannelFolder, effectiveWorkDir } from "../gateway/folders.js";
import { channelFileRoot } from "../gateway/channel-file-root.js";
import { effectiveMeta } from "../gateway/run.js";
import { modeLabel, isAuthorized, canManage } from "../gateway/modes.js";
import { ApiTokenError, conversationTokensFor, createApiToken, curlExample, revokeConversationToken } from "../gateway/api-tokens.js";
// Re-exported: the authorization contract moved to gateway/modes.js (beside canManage).
export { isAuthorized };
import { handleApprovalClick, handleApprovalCommentSubmit, APPROVAL_ACTIONS, setApprovalClient } from "./approvals.js";
import { MODEL_WIZARD_SCOPE_CHANNEL_ACTION, MODEL_WIZARD_SCOPE_THREAD_ACTION, MODEL_WIZARD_ENGINE_CLAUDE_ACTION, MODEL_WIZARD_ENGINE_CODEX_ACTION, MODEL_WIZARD_ENGINE_RESET_ACTION, MODEL_WIZARD_BACK_ACTION_PATTERN, MODEL_WIZARD_LICENSE_ACTION_PATTERN, MODEL_WIZARD_ALSO_ACTION, MODEL_WIZARD_LICENSE_DONE_ACTION, MODEL_PICKER_ACTION_PATTERN, EFFORT_PICKER_ACTION_PATTERN, ENGINE_PICKER_ACTION, handleModelWizard, modelOptionsForEngine } from "./model-wizard.js";
// Re-exported for existing importers (tests) — moved to slack/model-wizard.js.
export { modelOptionsForEngine };
import { getSessionMap } from "../gateway/sessions.js";
import { getThreadEffort, getThreadEngine, getThreadLicensePool, getThreadModel, resolveThreadEngine } from "../gateway/thread-engine.js";

import { logEvent } from "../util/logger.js";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, nextRuntimeTriple, runtimeSettingsPatch } from "../gateway/settings/runtime.ts";
export { nextRuntimeTriple, runtimeSettingsPatch } from "../gateway/settings/runtime.ts";
import { slackRuntimeDoor, storeSlackRuntime } from "./runtime-door.ts";

import { clearUpdateMarker, formatUpdateResult, readTerminalUpdateMarker } from "../gateway/updater.js";

import { recordActivity, markDone, clearDone, applyDigestDoneReaction, removeDigestDoneReaction } from "../gateway/followups.js";
import { findAckByMessage, deleteAck } from "../config/acks.js";
import { closeReminderCards } from "../gateway/reminder-acks.ts";

import { resolveSlackConfig, getContextWindow, getEngine, getEnginePool, getDefaultModel, getMentionReactions, getDefaultChannelAccess, applyChannelTemplate, userNudgesEnabled, getFollowupDoneReactions, getFollowupRemindersEnabled, getComposioMode, getComposioSdkApiKey, getOrgAccessGrants, getPublicUrl, getScheduleMaxPerChannel } from "../config/settings.js";
import { listForChannel, deleteSchedule, updateSchedule, countEnabledForChannel } from "../config/schedules.js";
import { resolveAccessGrants } from "../gateway/access-grants.js";
import { assignTemplateToChannel, channelSkillGrants, listTemplateSummaries, templateOfMeta } from "../gateway/skills/templates.js";
import { canSeeSkill, grantSkillsToChannel, grantSkillsToUser, revokeSkillsFromChannel, revokeSkillsFromUser } from "../gateway/skills/authoring.js";
import { sanitizeSkillGrantNames, sharedSkillGrants } from "../gateway/access-grants.js";
import { listSkills, getSkill } from "../gateway/skills/catalog.js";
import { applyChannelSkillSelection, channelSkillRows, skillSelectionDiff } from "../gateway/skills/channel-picker.js";
import { detachDmTemplateForSkills } from "../gateway/skills-view.js";
import { personalSkillPicker } from "../gateway/user-settings.js";
import { changePersonalSettings } from "../gateway/personal-settings.ts";
import { slackSettingsYouDoor } from "./home-settings-door.ts";
import { skillModelPreference } from "../gateway/skill-runtime.js";
import { ENGINE_IDS, engineLabel, effortBelongsToModel, harnessOf, isRemovedLicense, licenseLabel, modelBelongsToEngine, modelsForEngine } from "../engines/registry.js";
import { MODEL_REFRESH_BUDGET_MS } from "../engines/model-refresh.ts";
import { HARNESS_IDS, harnessLabel, isHarnessId } from "../engines/license-state.js";
import { choosable, harnessChoices, licenseChoices, namedSelection, nextLicenseSelection, samePool, selectionLabel } from "./license-controls.js";
import { assertNewConnectionSelections, connectionListChoice, connectionListChoices, connectionListRows, listAfterToggle, oneConnectionList, selectedNames } from "../gateway/connection-selection.ts";
import { channelCodexLoginStatus } from "../gateway/channel-codex-login.js";
import { resolveMakeToolboxUpdate } from "../gateway/make-toolbox.js";
import { assertCanManageChannelConnections, canManageChannelConnections } from "../gateway/channel-connections.ts";
import { channelVpnConfigured, getChannelVpnStatus, setChannelVpnEnabled, unconfiguredChannelVpnStatus } from "../gateway/channel-vpn-control.js";
import { commitChannelSettingsChange } from "../config/channel-settings-service.ts";
import { namedMembersNote, seedNamedMembers } from "../config/named-members.ts";
import { channelAccessOf, manageAccessOf } from "../config/channel-settings.ts";
import { settingsComposioCache } from "./composio-inventory-cache.js";
import { COMPOSIO_INVENTORY_ACTION_ID } from "./composio-inventory-view.js";

import { createTtlSet } from "./util.js";
import { refreshDirectory } from "./directory.js";
import { readBotMemberships } from "./bot-membership.js";
import { handleBotJoinedChannel, handleMemberLeftChannel, invalidateConversationMembers, listConversationMemberIds, filterConversationHumanMemberIds, withChannelMembershipLock } from "./members.js";
import { checkBotScopes, formatScopeWarning, shouldNotify } from "./scope-check.js";
import { buildFileEditView, buildFilePreviewView, buildFilesLoadingView, buildFilesView, buildNewFileView, buildNewFolderView, canEditChannelFiles, createVisibleDirectory, createVisibleFile, FILES_ACTION_PATTERN, FILES_NEW_FILE_CONTENT_BLOCK_ID, FILES_NEW_FILE_CONTENT_INPUT_ACTION_ID, FILES_NEW_FILE_NAME_BLOCK_ID, FILES_NEW_FILE_NAME_INPUT_ACTION_ID, FILES_NEW_FOLDER_BLOCK_ID, FILES_NEW_FOLDER_INPUT_ACTION_ID, FILES_SHORTCUT_ID, normalizeNewFileName, normalizeNewFolderName, normalizeRelativePath, parseActionValue as parseFileActionValue, parseExplorerMetadata, resolveVisiblePath, writeEditableFile } from "./file-explorer.js";
import {
  buildSecretFormView, buildSecretsErrorView, buildSecretsView, parseActionValue as parseSecretActionValue,
  parseSecretsMetadata, readSecretForm, SECRETS_ACTION_PATTERN, SECRETS_ADD_ACTION_ID,
  SECRETS_ADD_ORG_ACTION_ID, SECRETS_ADD_PERSONAL_ACTION_ID, normalizeSecretScope, scopeFromActionId,
  SECRETS_FORM_CALLBACK_ID, SECRETS_MODE_ACTION_PREFIX, SECRETS_NAME_BLOCK_ID, SECRETS_REMOVE_ACTION_PREFIX, SECRETS_SHORTCUT_ID,
  SECRETS_VALUE_BLOCK_ID,
  SECRETS_DOMAINS_BLOCK_ID,
} from "./secret-explorer.js";
import {
  buildCatalogManagerView, buildChannelSettingsErrorView, buildChannelSettingsView,
  buildConnectionsEditorView, maskedCredential,
  parseActionValue as parseChannelSettingsActionValue, editorMetadata, parseEditorMetadata, parseSettingsMetadata,
  readConnectionsForm, readTemplateForm, assertVpnActionBinding, runtimeSelectTarget, RUNTIME_LICENSE_FIELDS, readHarnessSelection,
  normalizeTab as normalizeSettingsTab, settingsCommand,
  CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_VPN_REFRESH_ACTION_ID,
  CHANNEL_SETTINGS_MODE_PREFIX, CHANNEL_SETTINGS_OPTION_PREFIX,
  CHANNEL_SETTINGS_ACTION_PATTERN, CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID,
  CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID, CHANNEL_SETTINGS_API_TOKEN_REVOKE_ACTION_ID, escapeMrkdwn,
  CHANNEL_SETTINGS_CLEAR_MAKE_ACTION_ID,
  CHANNEL_SETTINGS_CLOUD_ENGINE_PREFIX, CHANNEL_SETTINGS_CLOUD_MANAGE_ACTION_ID,
  CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_CALLBACK_ID,
  CUSTOM_MCP_NAME_BLOCK_ID, CUSTOM_MCP_URL_BLOCK_ID, CUSTOM_MCP_TOKEN_BLOCK_ID, CUSTOM_MCP_AUTH_BLOCK_ID, CUSTOM_MCP_HEADERS_BLOCK_ID, CUSTOM_MCP_QUERY_BLOCK_ID, parseCustomMcpPairs,
  buildCustomMcpEditorView, buildCustomMcpStatusView, readCustomMcpForm, customMcpScope,
  CHANNEL_SETTINGS_ROOT_CALLBACK_ID, CHANNEL_SETTINGS_FORM_OPEN_ACTION_ID, CHANNEL_SETTINGS_FORM_CANCEL_ACTION_ID,
  CHANNEL_SETTINGS_FORM_REMOVE_ACTION_ID, CHANNEL_SETTINGS_VAR_MENU_ACTION_ID, CHANNEL_SETTINGS_SCHEDULE_MENU_ACTION_ID,
  CHANNEL_SETTINGS_CONFIRM_ACTION_ID, CHANNEL_SETTINGS_CONFIRM_CANCEL_ACTION_ID, CHANNEL_SETTINGS_MEMBER_ACTION_ID,
  ACCESS_MEMBER_BLOCK_PREFIX, CHANNEL_SETTINGS_MEMBER_CLEAR_ACTION_ID, CHANNEL_SETTINGS_MEMBER_FIND_ACTION_ID, CHANNEL_SETTINGS_CLOUD_SELECT_PREFIX,
  CHANNEL_SETTINGS_SKILLS_SELECT_ACTION_ID, CHANNEL_SETTINGS_MY_SKILLS_SELECT_ACTION_ID, CHANNEL_SETTINGS_DM_MODE_ACTION_ID,
  CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID, offeredModeFlags, readSettingsForm, settingsFieldBlockId, SETTINGS_DRAFT_FIELDS,
  CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX, CHANNEL_SETTINGS_CLOUD_TOGGLE_PREFIX,
  CHANNEL_SETTINGS_CONNECTIONS_CALLBACK_ID, CHANNEL_SETTINGS_CONNECTIONS_EDIT_ACTION_ID,
  CHANNEL_SETTINGS_THREAD_RESET_ACTION_ID,
  CHANNEL_SETTINGS_HARNESSES_ACTION_ID, CHANNEL_SETTINGS_RUNTIME_EDIT_ACTION_ID, CHANNEL_SETTINGS_SECRETS_MANAGE_ACTION_ID,
  CHANNEL_SETTINGS_SKILLS_MANAGE_ACTION_ID, CHANNEL_SETTINGS_SKILL_PAGE_PREFIX,
  CHANNEL_SETTINGS_SKILL_TOGGLE_PREFIX, CHANNEL_SETTINGS_TEMPLATE_CALLBACK_ID,
  CHANNEL_SETTINGS_TEMPLATE_EDIT_ACTION_ID, CHANNEL_SETTINGS_TEMPLATE_SELECT_ACTION_ID,
  SETTINGS_DEFAULT_VALUE, SETTINGS_NONE_VALUE,
  CONNECTION_COMPOSIO_BLOCK_ID, CONNECTION_MAKE_KEY_BLOCK_ID, CONNECTION_MAKE_URL_BLOCK_ID,
  TEMPLATE_BLOCK_ID,
} from "./channel-settings.js";
import { listCustomMcps, normalizeCustomMcpName, normalizeCustomMcpToken, normalizeCustomMcpUrl, patchCustomMcps } from "../gateway/custom-mcps.js";
import { listUserCustomMcps, removeChannelCustomMcp, removeUserCustomMcp, saveChannelCustomMcp, saveUserCustomMcp } from "../gateway/custom-mcp-store.js";
import { listEmailAccounts, normalizeEmailAccountInput } from "../gateway/email-accounts.js";
import { listUserEmailAccounts, removeChannelEmailAccount, removeUserEmailAccount, saveChannelEmailAccount, saveUserEmailAccount } from "../gateway/email-account-store.js";
import { ACCESS_EDIT_ACTION_ID, ACCESS_CALLBACK_ID, accessFieldForm, accessFieldTarget, accessFormChanges, accessSettingsPatch, assertAccessManager, memberAccessForm, memberCanUse } from "./access-settings.js";
import { ACCESS_MANAGER_REFUSAL, namedMembersChange } from "../gateway/settings/access.ts";
import { changeSettings, describeSettings, settingOptions } from "../gateway/settings/service.ts";
import { SETTINGS } from "../gateway/settings/registry.ts";
import { POLICY_APPROVED_HARNESSES } from "../gateway/settings/policy.ts";
import { POSTURE_AUTO, POSTURE_LEAN, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP } from "../gateway/settings/posture.ts";
import { assertValidEnvName, assertValidEnvValue, listChannelEnv, patchChannelEnv } from "../config/channel-env.js";
import { assertValidSwapRuleFields } from "../gateway/egress/catalog-rules.js";
// The two scopes that are not the channel's (config/scoped-env.js).
import { listOrgEnv, listUserEnv, patchOrgEnv, patchSecretEntry, patchUserEnv } from "../config/scoped-env.js";
import { cliEnvKeys, cliIntegrationIds } from "../config/cli-catalog.js";

import { uploadLocalFile } from "./upload.js";
import { BROWSER_EDIT_MAX_BYTES, BROWSER_EDIT_MAX_CHARS, createFileEditorGrantUrl } from "../web/file-editor.js";
import { createFileDownloadGrantUrl } from "../web/file-download.js";
import { createFileUploadGrantUrl } from "../web/file-upload.js";
import path from "node:path";

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerSlackUiActions } from "./ui-actions.ts";

import { buildResumeCommand, filesButton, secretsButton, settingsButton, menuButtons, menuBlocks, footerButtons, footerText, footerBlocks } from "./footer.js";
import { setAssistantStatus, startProgress } from "./progress.js";
// Re-exported for existing importers (moved to slack/footer.js + slack/progress.js in the
// 2026-08 restructure split).
export { buildResumeCommand, filesButton, secretsButton, settingsButton, menuButtons, menuBlocks, footerButtons, footerText, footerBlocks };
export { setAssistantStatus, startProgress };
import { isOwnSlackPost, rememberSlackBot } from "../gateway/slack-own-posts.ts";
import { answerRuntimeSlashCommand } from "./runtime-slash.ts";
import { processMessageEvent, runQueue, stopRunsInChannel, abortRunsInChannel, mentionsBot, stripMentions, isIgnorable, fetchThreadContext, deleteThreadMessages, ensureRegistered, ensureUserKnown, syncAllowedFromMembers, resolveConversation } from "./message-pipeline.js";
import { registerQuestionActions } from "./questions.js";
import { appContextForMessage, appContextObservedAt, appContextUserId, createAppContextStore } from "./app-context.js";
import { registerBusyThreadChoiceActions } from "./busy-thread-choice.js";
import { registerAgentInterfaceHandlers } from "./agent-interface.js";
import { isCodeChannelMeta } from "../gateway/code-channels.js";
import { HOME_CONVERSATION_LIST_MAX, usableConversations, visibleConversations } from "../gateway/home-conversations.ts";
import { registerEngineSwitchChoiceActions, slackHarnessTransport } from "./engine-switch-choice.js";
import { composioHomeButtons } from "./home-composio.js";
import { nudgeHomeBlocks } from "./home-nudges.js";
import { replyMentionsHomeBlocks } from "./home-reply-mentions.js";
import { voiceAutoStartHomeBlocks } from "./home-voice-auto-start.js";
import { userReplyMentionsEnabled, userVoiceAutoStartEnabled } from "../config/user-preferences.js";
import { homeThreadsSnapshot, homeThreadBlocks, homeThreadsRefreshKey } from "./home-threads.js";
import { createHomeThreadReader } from "./home-thread-reader.js";
import { buildHomeTabView, createHomePublisher, normalizeHomeTab, registerHomeActions } from "./home-tabs.js";
import { getSlackThread, eligibleSlackThreadsForUser } from "../gateway/slack-threads.js";
import { observeSlackThreadMessage } from "./thread-activity.js";
import { activityHomeActions } from "./home-activity.js";
import { registerReplyDashboardActions } from "./reply-dashboard.js";
import { registerReplyCallActions } from "./call-button.js";
import { registerSudoOffAction } from "./sudo-button.js";
import { isCompletionReaction } from "../gateway/completion-reactions.js";
import { postponeThreadFromFeedback, completeThreadFromFeedback, syncThreadCompletionReaction } from "./thread-completion.js";
import { buildMenuCard, buildMenuResumeView, MENU_RESUME_ACTION_ID } from "./menu.js";
import { resolveResumeSession } from "./resume-session.js";
import { buildStatusReport } from "./status-controller.js";
// Re-exported for existing importers (tests) — moved to slack/message-pipeline.js.
export { stripMentions, isIgnorable, fetchThreadContext, deleteThreadMessages };

// Repo root (this file is src/slack/app.js).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// Gateway version for the App Home footer — read once from package.json (never throws).
const GATEWAY_VERSION = (() => {
  try { return JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version || "?"; }
  catch { return "?"; }
})();

// Processed Slack event ids. Socket Mode can redeliver an envelope (delayed ack, connection
// blip); without this the whole pipeline runs twice — double tokens, double cost, duplicate
// replies. The TTL comfortably covers Slack's retry window.
const seenEvents = createTtlSet(5 * 60 * 1000);

// Emoji reactions that cancel an in-flight run (works in the assistant DM where the composer is
// locked while the bot is responding — you can still react to a message).
const STOP_REACTIONS = new Set([
  "octagonal_sign", "stop_sign", "x", "no_entry", "no_entry_sign",
  "raised_hand", "hand", "raised_back_of_hand", "palm_up_hand", "no_good",
]);

// A 🤖 reaction needs the thread-ownership check below only when it lands on a REPLY inside a
// thread. A thread's root message carries `thread_ts === ts` once it has replies, but it is still
// the message that starts the conversation, so a reaction on it always engages — exactly like a
// top-level message with no replies yet. DMs are always this bot's own surface. Pure — exported for
// tests.
export function reactionNeedsThreadOwnership(channelId, message) {
  if (String(channelId || "").startsWith("D")) return false;
  const threadTs = message?.thread_ts;
  return Boolean(threadTs) && threadTs !== message?.ts;
}

// Decide whether a 🤖 reaction may engage this gateway inside an existing thread. A live session
// is the cheap ownership proof. Threads can also be ours WITHOUT ever minting a session — a
// reminder/daemon root, or a thread whose only turns so far were daemon-side commands (`/model`,
// `/help`, `/mode`, …), which answer in-thread without ever spawning an engine. So when there is
// no session, the fallback is "has this bot actually spoken in this thread": its own root, or any
// reply it posted. Anything else (another agent's thread, an unreadable thread, a lookup failure)
// stays fail-closed — an explicit @mention is still the way in.
const ENGAGE_SCAN_PAGE = 200; // Slack's recommended conversations.replies page size
const ENGAGE_SCAN_MAX_PAGES = 5; // bounded walk — a thread this long almost always has a session
export async function canEngageThreadByReaction(
  client,
  { channelId, threadTs, botUserId, hasSession = false },
) {
  if (hasSession) return true;
  if (!channelId || !threadTs || !botUserId) return false;
  try {
    let cursor = "";
    for (let page = 0; page < ENGAGE_SCAN_MAX_PAGES; page += 1) {
      const response = await client.conversations.replies({
        channel: channelId,
        ts: threadTs,
        limit: ENGAGE_SCAN_PAGE,
        ...(cursor ? { cursor } : {}),
      });
      const messages = response?.messages || [];
      // `user === botUserId` is what our own chat.postMessage calls carry, and a request posted
      // under a person's name carries our own bot id instead; a different app's bot_message has
      // its own bot_id and no user, so it can never satisfy this.
      if (messages.some((message) => isOwnSlackPost(message, botUserId))) return true;
      cursor = response?.response_metadata?.next_cursor || "";
      if (!cursor) break;
    }
    return false;
  } catch (error) {
    console.error(
      "[slack] thread ownership check failed:",
      String(error?.message || error).slice(0, 300),
    );
    return false;
  }
}

// Who does a follow-up observation belong to? Only the gateway's OWN posts map to botUserId —
// any other integration keeps its real identity (its `user`, or its `bot_id` when Slack sends
// no user). Collapsing every bot into botUserId made a foreign bot posting last read as "the
// gateway spoke last", minting false "the bot is waiting for you" reminders. The gateway's own
// post under a person's name arrives without a user too, and is still its own (isOwnSlackPost).
// Exported for tests. (This is only follow-up ATTRIBUTION; whether a bot's post TRIGGERS a run is
// a separate decision made by isIgnorable/trustedBotApps in message-normalize.js, which this does
// not touch.)
export function followupIdentity(event, botUserId) {
  const isSelf = isOwnSlackPost(event, botUserId);
  const isBot = Boolean(event.bot_id) || isSelf;
  const userId = isSelf ? botUserId : event.user || event.bot_id || "";
  return { userId, isBot, isSelf };
}

// Passive follow-up observation. Record every real message in a managed public/private channel
// (whether or not it mentions the bot) into the per-thread state used to build each person's
// "awaiting your reply" digest. Bot/automation posts (incl. our own) count only as "who spoke
// last", never as a participant — a thread the bot answered last owes nobody. Never touches DMs.
async function observeForFollowups(event, botUserId) {
  try {
    const sub = event.subtype;
    if (sub && !["file_share", "thread_broadcast", "bot_message", "me_message"].includes(sub)) return;
    if (!getFollowupRemindersEnabled()) return;
    const type = event.channel_type;
    if (type !== "channel" && type !== "group") return; // public/private channels only — not DMs
    const channelId = event.channel;
    if (!channelId) return;
    const entry = await getChannelEntry(channelId);
    if (!entry) return; // only channels the gateway already manages
    const { userId, isBot, isSelf } = followupIdentity(event, botUserId);
    if (!userId) return;
    // Mark this as an "AI turn" when the gateway itself posted (its own message → user===botUserId)
    // or when someone @mentioned the bot. Only threads with at least one AI turn ever get reminders.
    const aiTurn = isSelf || mentionsBot(event.text, botUserId);
    const threadTs = event.thread_ts ?? event.ts;
    const tsMs = Math.floor(Number(event.ts) * 1000);
    recordActivity({
      channelId,
      slug: entry.slug,
      channelName: entry.name,
      threadTs,
      userId,
      isBot,
      aiTurn,
      text: event.text,
      tsMs: Number.isFinite(tsMs) ? tsMs : undefined,
    });
  } catch {
    /* observation is best-effort — never let it disrupt message handling */
  }
}

// Slack spells a conversation's kind two ways: message events use channel/group/mpim/im, while
// membership events (member_joined_channel) use the single letters C/G. Only these two mean
// "public channel"; everything else — including a legacy entry whose type was never recorded — is
// treated as private so it can never leak by accident. store.upsertChannelEntry now agrees: it
// records "" for an unknown kind (never a manufactured "channel") and never overwrites a type it
// already knows, so a synthetic event can't relabel a private channel into this set.
const PUBLIC_CHANNEL_TYPES = new Set(["channel", "C"]);

// Synthetic events (a slash command, a 🤖 reaction, the App Home, a join backfill) are built by
// US, not delivered by Slack, so they carry no authoritative channel_type. Only the DM case is
// unambiguous from the id; for everything else return undefined and let resolveConversation read
// the real kind from conversations.info. Guessing "channel" here is what let one /model in a
// private channel relabel it public.
function syntheticChannelType(channelId) {
  return String(channelId || "").startsWith("D") ? "im" : undefined;
}

// App Home channel list: authorization decides who may USE a channel, but a PRIVATE channel's
// NAME is itself confidential — Slack only shows it to members. Mirror that: private entries stay
// in the list only when the viewing user is actually a member, and a failed lookup fails closed
// (the entry is hidden). Membership is cached briefly — App Home opens are low-frequency, but one
// open shouldn't re-page conversations.members for every channel the gateway manages.
const HOME_MEMBERS_TTL_MS = 60 * 1000;
// How many channel lines the App Home section renders. Also the probe budget (see below).
const HOME_CHANNEL_LIST_MAX = HOME_CONVERSATION_LIST_MAX;
const homeMembersCache = new Map(); // channelId -> { at, ids }
// `limit` caps the number of VISIBLE entries collected, and the loop stops as soon as it is
// reached. Without it, a gateway managing hundreds of private channels probed membership for
// every single one on every Home open just to throw all but the first 25 away — a self-inflicted
// conversations.members rate-limit storm.
// The bounded, fail-closed pass itself is shared with the other chat systems' `/home`
// (src/gateway/home-conversations.ts); Slack hands in its own membership proof.
export async function homeVisibleChannels(client, channels, userId, { now = Date.now, cache = homeMembersCache, limit = Infinity } = {}) {
  const { visible } = await visibleConversations(channels, async (c) => {
    if (PUBLIC_CHANNEL_TYPES.has(c.type)) return true;
    let entry = cache.get(c.channelId);
    if (!entry || now() - entry.at > HOME_MEMBERS_TTL_MS) {
      // A failed lookup throws: the shared pass hides the entry (the private name is not leaked).
      entry = { at: now(), ids: await listConversationMemberIds(client, c.channelId) };
      cache.set(c.channelId, entry);
    }
    return entry.ids.includes(userId);
  }, { limit });
  return visible;
}

// Stopping or inspecting runs controls OTHER users' work, so /stop, /status, and the 🛑 reaction
// must pass the same authorization gate as messages (admin or approved, within the channel's access setting). Returns the
// channel entry when the user may act here, null otherwise (unregistered or unauthorized).
export async function authorizedControlEntry(channelId, userId) {
  const entry = await getChannelEntry(channelId);
  if (!entry) return null;
  const meta = await getChannelMeta(entry.slug);
  if (!meta) return null;
  const [adminUser, approvedUser] = await Promise.all([isAdmin(userId), isApproved(userId)]);
  if (!isAuthorized(meta, userId, Boolean(meta.isDM), { isAdminUser: adminUser, isApprovedUser: approvedUser })) return null;
  return entry;
}

// Shared by the file explorer and the secrets manager: same channel resolution, same
// authorization gate, same "are you still a member" re-check on a modal click. `purpose` only
// shapes the message a user reads — never the checks.
export async function fileExplorerContext(client, { channelId, userId, expectedSlug = "", verifyMembership = false, purpose = { expired: "This channel file explorer expired. Open it again with the 📂 button on a reply.", denied: "You're not authorized to browse files in this channel." } } = {}) {
  const entry = await getChannelEntry(channelId);
  if (!entry || (expectedSlug && entry.slug !== expectedSlug)) throw new Error(purpose.expired);
  const meta = await getChannelMeta(entry.slug);
  if (!meta) throw new Error("This channel isn't registered with the gateway yet.");
  const userIsAdmin = await isAdmin(userId);
  const userIsApproved = await isApproved(userId);
  if (!isAuthorized(meta, userId, Boolean(meta.isDM), { isAdminUser: userIsAdmin, isApprovedUser: userIsApproved })) {
    throw new Error(purpose.denied);
  }
  // A slash command / shortcut proves membership when the modal opens. Re-check modal clicks so a
  // user who has since left the channel cannot keep browsing through a stale open view.
  if (verifyMembership && !meta.isDM) {
    const members = await listConversationMemberIds(client, channelId);
    if (!members.includes(userId)) throw new Error("You are no longer a member of this channel.");
  }
  // The working folder plus the channel's additional folders as named mounts (channel-file-root.js).
  return { entry, meta, userIsAdmin, userIsApproved, root: channelFileRoot(entry.slug, meta) };
}

export async function handleMenuCommand({ command, ack, respond, client }) {
  await ack();
  try {
    if (!(await getChannelEntry(command.channel_id))) {
      await ensureRegistered(client, { channel: command.channel_id, user: command.user_id, channel_type: syntheticChannelType(command.channel_id) });
    }
    await ensureUserKnown(client, command.user_id);
    await fileExplorerContext(client, { channelId: command.channel_id, userId: command.user_id });
    await respond({ response_type: "ephemeral", ...buildMenuCard(command.channel_id, command.thread_ts || "", command.user_id) });
  } catch (error) {
    await respond({ response_type: "ephemeral", text: error.message || "Couldn't open the channel menu." });
  }
}

export async function handleMenuResumeAction({ ack, body, action, client }) {
  await ack();
  const channelId = body?.channel?.id || body?.container?.channel_id;
  const userId = body?.user?.id;
  try {
    const value = JSON.parse(action?.value || "{}");
    if (!canOpenMenuButton({ ownerId: value.u, clickerId: userId, clickerIsAdmin: userId ? await isAdmin(userId) : false })
      || value.c !== channelId || typeof value.t !== "string") {
      throw new Error("This menu isn't yours. Open your own with `/menu`.");
    }
    const context = await fileExplorerContext(client, { channelId, userId, verifyMembership: true });
    const view = await buildMenuResumeView({ ...context, meta: effectiveMeta(context.meta), userIsAdmin: await isAdmin(userId) }, value.t);
    await client.views.open({ trigger_id: body.trigger_id, view });
  } catch (error) {
    if (channelId && userId) await client.chat.postEphemeral({ channel: channelId, user: userId, text: error.message || "Couldn't open Resume." });
  }
}

async function openFileExplorer(client, triggerId, { channelId, userId, threadTs = "", file = "", verifyMembership = false } = {}) {
  if (!(await getChannelEntry(channelId))) {
    await ensureRegistered(client, {
      channel: channelId,
      user: userId,
      channel_type: syntheticChannelType(channelId),
    });
  }
  await ensureUserKnown(client, userId);
  const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, { channelId, userId, verifyMembership });
  const relativeFile = normalizeRelativePath(file || "");
  const parent = relativeFile ? path.posix.dirname(relativeFile) : "";
  const state = { channelId, slug: entry.slug, threadTs, ownerId: userId, relative: parent === "." ? "" : parent, page: 0 };
  const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
  // Consume Slack's short-lived trigger immediately; a very large host directory may take longer
  // to stat than the trigger window. Fill the already-open modal once the confined listing is ready.
  const opened = await client.views.open({ trigger_id: triggerId, view: buildFilesLoadingView(state, { channelName: entry.name }) });
  if (!opened?.view?.id) throw new Error("Slack opened the file explorer without returning a view id.");
  try {
    await client.views.update({
      view_id: opened.view.id,
      ...(opened.view.hash ? { hash: opened.view.hash } : {}),
      view: relativeFile
        ? await buildFilePreviewView(root, state, relativeFile, filePreviewOptions({ state, entry, mayEdit }))
        : await buildFilesView(root, state, fileExplorerViewOptions({ state, entry, mayEdit })),
    });
  } catch (e) {
    await client.views.update({ view_id: opened.view.id, view: fileExplorerErrorView(e.message) }).catch(() => {});
    throw e;
  }
  await logEvent("channel_files_opened", { channel: channelId, author: userId, slug: entry.slug });
}

// ── Channel secrets manager ─────────────────────────────────────────────────
// The Slack half of config/channel-env.js. It can list (masked) and write; it cannot read a
// value, and neither can anything else — see that module's header for why that is the whole
// design rather than a limitation of this view.
const SECRETS_PURPOSE = {
  expired: "This secrets manager expired. Open it again with `/secrets`.",
  denied: "You're not authorized to see this channel's secrets.",
};

export async function secretsContext(client, { channelId, userId, expectedSlug = "", verifyMembership = false } = {}) {
  const ctx = await fileExplorerContext(client, { channelId, userId, expectedSlug, verifyMembership, purpose: SECRETS_PURPOSE });
  // Authorized users can manage write-only credentials in every channel mode.
  return { ...ctx, mayEdit: true };
}

// The three masked lists one viewer may see: the organization's, THEIR OWN, and this channel's.
// `personal` is always the viewer's — the modal is bound to one owner and refuses a different
// clicker, so another person's secrets have no path into this view.
export async function secretScopeLists(meta, viewerId) {
  return {
    organization: listOrgEnv(),
    personal: await listUserEnv(viewerId),
    channel: listChannelEnv(meta),
  };
}

async function openSecretsManager(client, triggerId, { channelId, userId, threadTs = "", verifyMembership = false } = {}) {
  await ensureUserKnown(client, userId);
  const { entry, meta, mayEdit, userIsAdmin } = await secretsContext(client, { channelId, userId, verifyMembership });
  const state = { channelId, slug: entry.slug, threadTs, ownerId: userId };
  await client.views.open({
    trigger_id: triggerId,
    view: buildSecretsView(await secretScopeLists(meta, userId), state, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin }),
  });
  // The names are worth an audit line; there is no value to omit, because we never had one.
  await logEvent("channel_secrets_opened", { channel: channelId, author: userId, slug: entry.slug });
}

// Who may change WHICH scope. The channel's is the existing rule; the organization's is
// admin-only because it reaches every conversation; a person's own is always theirs to change —
// the modal already refuses any clicker who is not its owner, so "personal" here IS the clicker.
function assertMaySecretScope(scope, { mayEdit = false, userIsAdmin = false } = {}) {
  const where = normalizeSecretScope(scope);
  if (where === "organization" && !userIsAdmin) throw new Error("Only organization admins can change the organization's secrets.");
  if (where === "channel" && !mayEdit) throw new Error("You can't change this channel's secrets.");
  return where;
}

export async function handleSecretsAction({ ack, body, action, client }, { context = secretsContext, rootView = settingsRootView } = {}) {
  await ack();
  const clicker = body?.user?.id;
  const command = parseSecretActionValue(action?.value);
  try {
    if (command.o === "open") {
      await openChannelMenuControl({ body, command, client, kind: "variables" });
      return;
    }
    const state = parseSecretsMetadata(body?.view?.private_metadata);
    if (body?.view?.callback_id === "cg_channel_settings_modal") state.returnTo = "settings";
    if (!clicker || state.ownerId !== clicker) throw new Error("This secrets manager isn't yours. Open your own with `/secrets`.");
    const { entry, mayEdit, userIsAdmin } = await context(client, {
      channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
    });
    // No blanket gate: the three scopes have different authority, so each branch asserts its own
    // (assertMaySecretScope). Reaching here only means the clicker owns this modal and is
    // authorized in this conversation at all.
    const addScope = action?.action_id === SECRETS_ADD_ORG_ACTION_ID ? "organization"
      : action?.action_id === SECRETS_ADD_PERSONAL_ACTION_ID ? "personal"
        : action?.action_id === SECRETS_ADD_ACTION_ID ? "channel" : "";
    if (addScope) {
      assertMaySecretScope(addScope, { mayEdit, userIsAdmin });
      await client.views.push({
        trigger_id: body.trigger_id,
        view: buildSecretFormView(state, { channelName: entry.name, suggested: cliEnvKeys(cliIntegrationIds()), scope: addScope }),
      });
      return;
    }
    if (String(action?.action_id || "").startsWith(SECRETS_MODE_ACTION_PREFIX)) {
      const name = String(command.n || "");
      // Scope from the action_id (as for Remove); the clicked value only says which way to switch.
      const scope = scopeFromActionId(action.action_id);
      assertMaySecretScope(scope, { mayEdit, userIsAdmin });
      const exposure = command.x === "readable" ? "readable" : "hidden";
      const row = await patchSecretEntry({ scope, slug: entry.slug, userId: clicker, name, exposure });
      await logEvent("secret_mode_set", { scope, slug: entry.slug, name, exposure, actor: clicker });
      const notice = exposure === "readable"
        ? `👁 *${name}* is readable: the next run receives the real value.`
        : row?.protected
          ? `🔒 *${name}* is secret again: the next run receives a stand-in.`
          : `*${name}* stays readable: it ${row?.exposureReason?.replace(/^auto: it |^kept readable although hidden was chosen: it /, "") || "is used outside HTTPS"}. Add allowed servers to hide it.`;
      const meta = await getChannelMeta(entry.slug);
      const nextView = state.returnTo === "settings"
        ? await rootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin, { notice })
        : buildSecretsView(await secretScopeLists(meta, clicker), state, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin, notice });
      await updateFileExplorerView(client, body, nextView);
      return;
    }
    if (String(action?.action_id || "").startsWith(SECRETS_REMOVE_ACTION_PREFIX)) {
      const name = String(command.n || "");
      // The scope comes from the action_id, not from the clicked value: a value is attacker-shaped
      // input on a surface where the three scopes carry different authority.
      const scope = scopeFromActionId(action.action_id);
      assertMaySecretScope(scope, { mayEdit, userIsAdmin });
      let saved = null;
      if (scope === "organization") {
        patchOrgEnv({ remove: name, actor: clicker });
        await logEvent("org_env_removed", { name, actor: clicker });
      } else if (scope === "personal") {
        await patchUserEnv(clicker, { remove: name });
        await logEvent("user_env_removed", { user: clicker, name, actor: clicker });
      } else {
        // Runs resolve env at spawn; no folder/skill provisioning is needed for an env-only edit.
        saved = await patchChannelMeta(entry.slug, (existing) => ({ env: patchChannelEnv(existing?.env, { remove: name }) }));
        await logEvent("channel_env_removed", { slug: entry.slug, name, actor: clicker });
      }
      const meta = saved || await getChannelMeta(entry.slug);
      const notice = scope === "organization"
        ? `🗑️ Removed *${name}*. No conversation receives it any more.`
        : scope === "personal"
          ? `🗑️ Removed *${name}*. Runs you author no longer receive it.`
          : `🗑️ Removed *${name}*. New runs in this channel no longer receive it.`;
      const nextView = state.returnTo === "settings"
        ? await rootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin, { notice })
        : buildSecretsView(await secretScopeLists(meta, clicker), state, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin, notice });
      await updateFileExplorerView(client, body, nextView);
    }
  } catch (e) {
    if (body?.view?.id) {
      await client.views.update({ view_id: body.view.id, view: buildSecretsErrorView(e.message) }).catch(() => {});
    } else if (body?.channel?.id && clicker) {
      await client.chat.postEphemeral({ channel: body.channel.id, user: clicker, text: e.message }).catch(() => {});
    }
  }
}

export async function handleSecretFormSubmission({ ack, body, view, client }, { context = secretsContext, rootView = settingsRootView } = {}) {
  const navigation = createFileFormNavigation({ ack, client, view });
  const clicker = body?.user?.id;
  let state;
  try {
    state = parseSecretsMetadata(view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This secrets manager isn't yours. Open your own with `/secrets`.");
  } catch (e) {
    await ack({ response_action: "errors", errors: { [SECRETS_NAME_BLOCK_ID]: e.message.slice(0, 150) } });
    return;
  }
  const { name: typedName, value, ...rule } = readSecretForm(view);
  // Validate each field against its own input so the error lands on the box that is wrong.
  // assertValidEnvName returns the CANONICAL (uppercase) name — use that from here on so the
  // stored key, the "added vs updated" check, the audit line and the confirmation all agree.
  const errors = {};
  let name = String(typedName || "").trim();
  try { name = assertValidEnvName(typedName); } catch (e) { errors[SECRETS_NAME_BLOCK_ID] = e.message.slice(0, 150); }
  try { assertValidEnvValue(value); } catch (e) { errors[SECRETS_VALUE_BLOCK_ID] = e.message.slice(0, 150); }
  try { if (rule.hosts !== undefined) assertValidSwapRuleFields({ hosts: rule.hosts }); } catch (e) { errors[SECRETS_DOMAINS_BLOCK_ID] = e.message.slice(0, 150); }
  if (Object.keys(errors).length > 0) {
    await ack({ response_action: "errors", errors });
    return;
  }
  try {
    const { entry, mayEdit, userIsAdmin } = await context(client, {
      channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
    });
    // The scope was fixed when the form was opened and rides in its metadata — re-authorize it
    // here anyway: a submission is a separate request, and the clicker's admin status may have
    // been revoked between opening the form and pressing Save.
    const scope = assertMaySecretScope(state.scope, { mayEdit, userIsAdmin });
    let saved = null;
    let existed = false;
    if (scope === "organization") {
      existed = listOrgEnv().some((v) => v.name === name);
      patchOrgEnv({ set: { name, value, ...rule }, actor: clicker });
      await logEvent("org_env_set", { name, actor: clicker });
    } else if (scope === "personal") {
      existed = (await listUserEnv(clicker)).some((v) => v.name === name);
      await patchUserEnv(clicker, { set: { name, value, ...rule } });
      await logEvent("user_env_set", { user: clicker, name, actor: clicker });
    } else {
      existed = listChannelEnv(await getChannelMeta(entry.slug)).some((v) => v.name === name);
      saved = await patchChannelMeta(entry.slug, (existing) => ({
        env: patchChannelEnv(existing?.env, { set: { name, value, ...rule }, actor: clicker }),
      }));
      await logEvent("channel_env_set", { slug: entry.slug, name, actor: clicker });
    }
    const meta = saved || await getChannelMeta(entry.slug);
    const reach = scope === "organization"
      ? "Every conversation's next run receives it."
      : scope === "personal"
        ? "It reaches the next run you author, in any conversation."
        : "It reaches the next run in this channel.";
    const notice = `✅ ${existed ? "Updated" : "Added"} *${name}*. ${reach}`;
    const nextView = state.returnTo === "settings"
      ? await rootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin, { notice })
      : buildSecretsView(await secretScopeLists(meta, clicker), { ...state, editName: "" }, { channelName: entry.name, mayEdit, canEditOrg: userIsAdmin, notice });
    // Pop the temporary form and refresh its existing parent, preserving Settings navigation
    // and Slack's three-view stack budget across repeated saves.
    await navigation.show(nextView);
  } catch (e) {
    if (navigation.acknowledged) {
      await client.views.update({ view_id: view.previous_view_id || view.id, view: buildSecretsErrorView(e.message) });
    } else {
      await ack({ response_action: "errors", errors: { [SECRETS_NAME_BLOCK_ID]: e.message.slice(0, 150) } });
    }
  }
}

// ── Settings for authorized channel users ──────────────────────────────────
// Re-check access and membership on every interaction; Cloud MCP additionally requires admin.
const SETTINGS_PURPOSE = {
  expired: "This channel settings view expired. Open it again from a recent reply.",
  denied: "You're not authorized to view this channel's settings.",
};

export async function channelSettingsContext(client, { channelId, userId, expectedSlug = "", verifyMembership = false, cloudMcp = false, accessSettings = false } = {}) {
  const ctx = await fileExplorerContext(client, {
    channelId,
    userId,
    expectedSlug,
    verifyMembership,
    purpose: SETTINGS_PURPOSE,
  });
  if (accessSettings) assertAccessManager(ctx.meta, {
    authorId: userId, isAdminUser: ctx.userIsAdmin, isApprovedUser: ctx.userIsApproved,
  });
  if (cloudMcp && !ctx.userIsAdmin) throw new Error("Only administrators can manage Cloud MCP.");
  return ctx;
}

// A conversation's custom MCP servers reach every run in it: only its managers and admins change
// them (the same authority as its access settings). A person's own need no check beyond owning the
// modal, which channelSettingsContext and the owner match already did.
function assertCustomMcpManager(meta, who) {
  if (!canManage(meta, who)) throw new Error("Only this channel's managers or an admin can change its custom MCP servers.");
}

// Which form field a custom MCP refusal belongs under (src/gateway/custom-mcps.js messages).
export function customMcpErrorBlock(message = "") {
  const text = String(message);
  if (/^Headers|^Header/i.test(text)) return CUSTOM_MCP_HEADERS_BLOCK_ID;
  if (/^Query/i.test(text)) return CUSTOM_MCP_QUERY_BLOCK_ID;
  if (/^Authentication/.test(text)) return CUSTOM_MCP_AUTH_BLOCK_ID;
  if (/^Token|token is required|Bearer token|consumer key/i.test(text)) return CUSTOM_MCP_TOKEN_BLOCK_ID;
  if (/^URL/.test(text)) return CUSTOM_MCP_URL_BLOCK_ID;
  return CUSTOM_MCP_NAME_BLOCK_ID;
}

function inlineMcpName(name) {
  return `\`${String(name || "").replaceAll("`", "'")}\``;
}

// One MCPs-page custom MCP button, after channelSettingsContext admitted the clicker: "Add or
// update" answers the form to push; "Remove" removes and answers the page notice plus fresh meta.
export async function applyCustomMcpAction({ actionId, command = {}, entry, meta, state, clicker, userIsAdmin = false, userIsApproved = false }) {
  const scope = customMcpScope(command.s);
  if (!scope || ![CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID].includes(actionId)) throw new Error("This custom MCP control expired. Open Settings again.");
  if (scope === "channel") assertCustomMcpManager(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  if (actionId === CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID) {
    return {
      view: buildCustomMcpEditorView(state, {
        scope,
        channelName: entry.name,
        existing: scope === "channel" ? listCustomMcps(meta.customMcps, "channel") : await listUserCustomMcps(clicker),
      }),
    };
  }
  const name = String(command.n || "");
  if (scope === "channel") await removeChannelCustomMcp(entry.slug, name, { actor: `<@${clicker}>` });
  else await removeUserCustomMcp(clicker, name, { actor: clicker });
  return {
    meta: (await getChannelMeta(entry.slug)) || meta,
    notice: `🗑️ Removed ${inlineMcpName(`${scope === "channel" ? "custom" : "my"}-${name}`)}. Runs stop receiving it, including any in progress.`,
  };
}

// Consume Add's short-lived trigger before calling Slack for current membership. Only a safe,
// owner-bound placeholder is pushed until both membership and fresh local authority admit it.
export async function handleCustomMcpSettingsAction({ ack, body, action, client }, {
  context = channelSettingsContext, rootView = settingsRootView,
} = {}) {
  await ack();
  const clicker = body?.user?.id;
  const actionId = action?.action_id;
  const command = settingsCommand(action);
  let target = body?.view;
  try {
    const state = parseSettingsMetadata(body?.view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
    if (![CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID].includes(actionId)) throw new Error("This custom MCP control expired. Open Settings again.");
    const scope = customMcpScope(command.s);
    if (!scope) throw new Error("This custom MCP control expired. Open Settings again.");
    const request = { channelId: state.channelId, userId: clicker, expectedSlug: state.slug };
    if (actionId === CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID) {
      const local = await context(client, request);
      if (scope === "channel") assertCustomMcpManager(local.meta, { authorId: clicker, isAdminUser: local.userIsAdmin, isApprovedUser: local.userIsApproved });
      if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for this editor. Reopen Settings and try again.");
      const opened = await client.views.push({ trigger_id: body.trigger_id, view: buildCustomMcpStatusView(state, { scope }) });
      if (!opened?.view?.id) throw new Error("Slack did not return the editor identity. Reopen Settings and try again.");
      target = opened.view;
    }
    await context(client, { ...request, verifyMembership: true });
    const fresh = await context(client, { ...request, verifyMembership: false });
    const result = await applyCustomMcpAction({ actionId, command, ...fresh, state, clicker });
    await client.views.update({
      view_id: target.id,
      ...(result.view && target.hash ? { hash: target.hash } : {}),
      view: result.view || await rootView(fresh.entry, result.meta, { ...state, tab: "mcp" }, fresh.userIsAdmin, { tab: "mcp", notice: result.notice }),
    });
  } catch (error) {
    if (target?.id) await client.views.update({ view_id: target.id, view: buildChannelSettingsErrorView(error.message || "Couldn't update this server. Reopen Settings to check it.") });
  }
}

// Validate local fields inline, then pop the secret-bearing form before remote membership/DNS
// work. The existing parent receives progress/result/error, never another retained stack layer.
export async function handleCustomMcpFormSubmission({ ack, body, view, client }, {
  context = channelSettingsContext, rootView = settingsRootView, lookup, timeoutMs = 15_000,
} = {}) {
  const navigation = createFileFormNavigation({ ack, client, view });
  const clicker = body?.user?.id;
  let state, scope, saved = false, timer;
  try {
    state = parseEditorMetadata(view?.private_metadata);
    scope = state.view === "custom_mcp_c" ? "channel" : state.view === "custom_mcp_p" ? "user" : "";
    if (!clicker || state.ownerId !== clicker || !scope) throw new Error("This form expired. Open Settings again.");
    const request = { channelId: state.channelId, userId: clicker, expectedSlug: state.slug };
    const admit = ({ meta, userIsAdmin, userIsApproved }) => {
      if (scope === "channel") assertCustomMcpManager(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
    };
    // No remote roster lookup yet: this checks current local admission, scope and field syntax.
    let current = await context(client, { ...request, verifyMembership: false });
    admit(current);
    // Generic fields contain secrets too: remove the submitted native view before parsing.
    if (view?.state?.values?.[CUSTOM_MCP_HEADERS_BLOCK_ID] || view?.state?.values?.[CUSTOM_MCP_QUERY_BLOCK_ID]) await navigation.show(buildCustomMcpStatusView(state, { scope }));
    const form = readCustomMcpForm(view);
    patchCustomMcps(scope === "channel" ? current.meta.customMcps : (await getUser(clicker))?.customMcps, { set: form });

    await navigation.show(buildCustomMcpStatusView(state, { scope }));
    let expired = false;
    const timeoutError = () => new Error("The access or address check timed out. No server was saved; try again.");
    const assertTimely = () => { if (expired) throw timeoutError(); };
    const authorize = async () => {
      assertTimely();
      // DNS and roster calls can be slow. Re-read local authority after BOTH have finished so a
      // removed manager or revoked user cannot use an already-open form to commit a late write.
      await context(client, { ...request, verifyMembership: true });
      assertTimely();
      current = await context(client, { ...request, verifyMembership: false });
      admit(current);
      assertTimely();
    };
    const options = { actor: scope === "channel" ? `<@${clicker}>` : clicker, lookup, authorize };
    const operation = scope === "channel"
      ? saveChannelCustomMcp(current.entry.slug, form, options)
      : saveUserCustomMcp(clicker, form, options);
    const servers = await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => { expired = true; reject(timeoutError()); }, timeoutMs);
    })]);
    clearTimeout(timer);
    saved = true;
    const server = servers.find((entry) => entry.name === String(form.name).trim().toLowerCase());
    const fresh = (await getChannelMeta(current.entry.slug)) || current.meta;
    await navigation.show(await rootView(current.entry, fresh, { ...state, tab: "mcp" }, current.userIsAdmin, {
      tab: "mcp",
      notice: `✅ Saved ${inlineMcpName(server?.serverName || form.name)}. Its tools reach the next run.`,
    }));
  } catch (error) {
    const message = String(error.message || "Couldn't save that server.").slice(0, 300);
    if (navigation.acknowledged) {
      await navigation.show(buildCustomMcpStatusView(state, {
        scope, retry: !saved,
        message: saved ? "The server was saved, but Settings could not refresh. Reopen Settings to check it."
          : `${message} Reopen the form to retry; the credential drafts have been cleared.`,
      }));
      return;
    }
    await ack({ response_action: "errors", errors: { [customMcpErrorBlock(message)]: message.slice(0, 150) } });
  } finally {
    clearTimeout(timer);
  }
}

// ── Settings redesign (2026-10): the snapshot extras each page needs, the inline forms' save and
// remove paths, and the per-row menus. Everything below runs only after channelSettingsContext
// admitted the clicker, who must also own the modal; each mutation then asserts its own scope's
// authority, because the pages mix scopes with different rules on one screen.
let settingsClient = null;
// Trigger-bound opens get their own Web API client. @slack/web-api pauses a client's WHOLE request
// queue for a 429's retry-after (10 s for conversations.replies), and every Bolt listener shares one
// pooled client with App Home thread inspection and run streaming — so one rate-limited background
// read parked a menu button's membership check and views.open past Slack's 3-second trigger
// lifetime (expired_trigger_id, no modal). This client's queue is never paused by that traffic, and
// a 429 of its own fails at once instead of waiting out a trigger that can't be retried anyway.
// Transient 5xx/network failures still get two quick retries (well inside the trigger's lifetime),
// so the post-open repaints that also run here are no less reliable than on the listener client.
let interactiveClient = null;
export function createInteractiveSlackClient(botToken, { WebClient = webApi.WebClient } = {}) {
  return new WebClient(botToken, {
    logLevel: LogLevel.INFO,
    rejectRateLimitedCalls: true,
    retryConfig: { retries: 2, factor: 1, minTimeout: 250, maxTimeout: 500 },
  });
}

const withTimeout = (promise, ms, fallback) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(fallback), ms).unref?.())]);

// The Access page's people: everyone with a setting of their own in this channel — a named
// member, an exclusion, a named manager — read from the channel record and the user store alone,
// so drawing the page costs no Slack API call whatever the channel's size. `focusId` (the person a
// search picked) adds that one row, with whether they are in the channel (one membership read).
export async function accessPeople(meta, channelId, focusId = "") {
  if (meta.isDM) return { people: [], focus: null };
  const users = await getUsers();
  const guests = new Set(meta.allowedUsers || []);
  const excluded = new Set(meta.excludedUsers || []);
  const managers = new Set(meta.managers || []);
  const row = (id) => {
    const record = users[id] || {};
    const who = { isAdminUser: Boolean(record.isAdmin), isApprovedUser: Boolean(record.approved) };
    return {
      id, name: record.name || id,
      isAdmin: who.isAdminUser, approved: who.isApprovedUser,
      guest: guests.has(id), excluded: excluded.has(id) && !who.isAdminUser,
      use: memberCanUse(meta, id, who), manage: managers.has(id),
    };
  };
  const people = [...new Set([...guests, ...excluded, ...managers])].map(row)
    .sort((a, b) => Number(b.excluded) - Number(a.excluded) || Number(b.guest) - Number(a.guest) || a.name.localeCompare(b.name));
  let focus = null;
  if (focusId) {
    let inChannel = null;
    if (settingsClient) {
      try { inChannel = (await filterConversationHumanMemberIds(settingsClient, channelId, [focusId])).includes(focusId); } catch { inChannel = null; }
    }
    focus = { ...row(focusId), inChannel };
  }
  return { people, focus };
}

// The Cloud MCP pickers: the conversation's ONE list of selected connections (and the own list of
// a license signing in as the channel's account, where it has one), the live catalog as options,
// this channel's own selection as the picked ones, and what the organization adds on top. Each
// option carries its per-harness availability (gateway/connection-selection.ts). The catalog probe
// is slow on a cold cache, so a page render waits at most `waitMs` and otherwise says it is loading.
async function cloudPickerData(meta, waitMs) {
  const out = {};
  const inherited = getOrgAccessGrants();
  for (const choice of connectionListChoices(meta)) {
    const items = await withTimeout(cloudManagerItems(meta, choice.id).catch(() => null), waitMs, null);
    if (!items) { out[choice.id] = { ready: false, label: choice.label }; continue; }
    out[choice.id] = {
      ready: true,
      label: choice.label,
      options: items.filter((item) => item.selectable || item.direct).map((item) => ({ key: item.key, label: item.name, note: item.note || "" })),
      selected: items.filter((item) => item.direct).map((item) => item.key),
      inherited: selectedNames(inherited[choice.field]),
    };
  }
  return out;
}

// The channel's own skill grants as a picker: every catalog skill this viewer may grant here that
// the organization does not already give every conversation.
function channelSkillPicker(meta, { userId, userIsAdmin }) {
  const rows = skillManagerItems(meta, { userId, userIsAdmin }).filter((row) => row.direct || !row.inherited);
  return {
    options: rows.map((row) => ({ key: row.key, label: row.key, description: row.description })),
    selected: rows.filter((row) => row.direct).map((row) => row.key),
  };
}

// The viewer's own skill grants: every catalog skill they can see, their personal ones included.
// One picker for every surface (Slack Settings → You and the Activity Settings page).
const mySkillPicker = (userId, userIsAdmin) => personalSkillPicker(userId, userIsAdmin);

// Who may open or save a form, by its key's kind and scope letter (c = this conversation,
// o = organization, p = the viewer's own).
function assertSettingsFormAllowed(key, { meta, clicker, userIsAdmin, userIsApproved }) {
  const [kind, scope] = String(key || "").split(":");
  if (!["c", "o", "p"].includes(scope)) throw new Error("This form expired. Open Settings again.");
  if (scope === "o" && !userIsAdmin) throw new Error("Only admins change organization variables.");
  if (scope === "c" && (kind === "cm" || kind === "cm-add")) assertCustomMcpManager(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  // The conversation's shared Composio account and Make toolbox act for every run here, so
  // setting, replacing or removing one is a manager's call (gateway/channel-connections.ts). A
  // person's own account (scope p) stays theirs.
  if (scope === "c" && (kind === "composio" || kind === "make")) assertCanManageChannelConnections(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  // An email account connected here reads and sends mail for every run, so it is a manager's call.
  if (scope === "c" && isEmailForm(kind) && !canManage(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved })) {
    throw new Error("Only this channel's managers or an admin can change its email accounts.");
  }
  if (scope === "o" && !kind.startsWith("var")) throw new Error("This form expired. Open Settings again.");
  return { kind, scope };
}

const isEmailForm = (kind) => kind === "em" || kind === "em-add";

// Which form field an email account refusal belongs under (src/gateway/email-accounts.js and the
// store's "IMAP/SMTP login failed" messages). A login failure lands under the password.
const EMAIL_FIELD_ERROR_PATTERNS = [
  [/IMAP login/i, "imapPassword"], [/SMTP login/i, "smtpPassword"],
  [/IMAP server/i, "imapHost"], [/IMAP port/i, "imapPort"], [/IMAP user/i, "imapUser"], [/IMAP password/i, "imapPassword"],
  [/SMTP server/i, "smtpHost"], [/SMTP port/i, "smtpPort"], [/SMTP user/i, "smtpUser"], [/SMTP password/i, "smtpPassword"],
  [/Email address/i, "address"], [/Display name/i, "displayName"], [/Account name|email accounts here/i, "name"],
];
export function fieldForEmailError(message, fallback = "name") {
  const text = String(message || "");
  for (const [pattern, field] of EMAIL_FIELD_ERROR_PATTERNS) if (pattern.test(text)) return field;
  return fallback;
}

// The flat input the email account store takes, from a form's values and the key's name on an update.
function emailAccountFormInput(name, values = {}) {
  return {
    name, address: values.address, displayName: values.displayName,
    imapHost: values.imapHost, imapPort: values.imapPort, imapUser: values.imapUser, imapPassword: values.imapPassword,
    smtpHost: values.smtpHost, smtpPort: values.smtpPort, smtpUser: values.smtpUser, smtpPassword: values.smtpPassword,
  };
}

const SECRET_SCOPE_BY_LETTER = Object.freeze({ c: "channel", o: "organization", p: "personal" });

// One variable write in the scope that owns it; the audit row carries the name only.
async function writeVariable(letter, { slug, clicker }, { set = null, remove = "" }) {
  const scope = SECRET_SCOPE_BY_LETTER[letter];
  if (scope === "organization") {
    patchOrgEnv({ ...(set ? { set } : { remove }), actor: clicker });
    await logEvent(set ? "org_env_set" : "org_env_removed", { name: set?.name || remove, actor: clicker });
  } else if (scope === "personal") {
    await patchUserEnv(clicker, { ...(set ? { set } : { remove }) });
    await logEvent(set ? "user_env_set" : "user_env_removed", { user: clicker, name: set?.name || remove, actor: clicker });
  } else {
    await patchChannelMeta(slug, (existing) => ({ env: patchChannelEnv(existing?.env, { ...(set ? { set } : { remove }), actor: clicker }) }));
    await logEvent(set ? "channel_env_set" : "channel_env_removed", { slug, name: set?.name || remove, actor: clicker });
  }
}

async function variableRow(letter, { slug, clicker }, name) {
  const scope = SECRET_SCOPE_BY_LETTER[letter];
  const list = scope === "organization" ? listOrgEnv() : scope === "personal" ? await listUserEnv(clicker) : listChannelEnv(await getChannelMeta(slug));
  return list.find((entry) => entry.name === name) || null;
}

const FIELD_ERROR_PATTERNS = [[/^Token|Bearer token|token is required|Key|key/i, "token"], [/^URL|url/i, "url"], [/^Name|name/i, "name"]];
function fieldForError(message, fields, fallback) {
  for (const [pattern, field] of FIELD_ERROR_PATTERNS) if (fields.includes(field) && pattern.test(message)) return field;
  return fallback;
}

// The checks a form can fail without asking anyone: field syntax only. Run before Slack is
// answered, so these refusals still land under their field with Slack's own error styling.
export function localSettingsFormProblem(key, values = {}) {
  const [kind, , ...rest] = String(key || "").split(":");
  const refuse = (field, error) => ({ field, error: String(error).slice(0, 150) });
  if (values.token && values.token.length < 6) return refuse("token", "That doesn't look like a valid token.");
  if (isEmailForm(kind)) {
    // Syntax only. On an update a blank password keeps the stored one, which this check cannot
    // see, so a stand-in fills it; the store merges the real one before the connection test.
    const input = emailAccountFormInput(kind === "em" ? rest.join(":") : values.name, values);
    if (kind === "em" && !input.imapPassword) input.imapPassword = "stand-in";
    try { normalizeEmailAccountInput(input); } catch (error) { return refuse(fieldForEmailError(error.message, kind === "em" ? "imapHost" : "name"), error.message); }
    return null;
  }
  try {
    if (kind === "var-add") {
      try { assertValidEnvName(values.name); } catch (error) { return refuse("name", error.message); }
      try { assertValidEnvValue(values.value); } catch (error) { return refuse("value", error.message); }
      if (values.hosts) assertValidSwapRuleFields({ hosts: values.hosts });
    }
    if (kind === "var-val") assertValidEnvValue(values.value);
    if (kind === "var-hosts" && values.hosts) assertValidSwapRuleFields({ hosts: values.hosts });
    if (kind === "cm-add") {
      try { normalizeCustomMcpName(values.name); } catch (error) { return refuse("name", error.message); }
    }
    if ((kind === "cm-add" || kind === "cm") && values.url) {
      try { normalizeCustomMcpUrl(values.url); } catch (error) { return refuse("url", error.message); }
    }
    if (kind === "cm-add" && values.token) normalizeCustomMcpToken(values.token);
  } catch (error) {
    return refuse(kind === "var-val" ? "value" : kind.startsWith("var") ? "hosts" : "token", error.message);
  }
  return null;
}

export const SETTINGS_FORM_TIMEOUT_MS = 15_000;
// An email save logs in to the IMAP and SMTP servers first, which can take tens of seconds.
export const EMAIL_SETTINGS_FORM_TIMEOUT_MS = 45_000;

// The root view's submission: save the open inline form and return to the page. Slack expects an
// answer within three seconds, and a save can need a Slack membership lookup and a DNS check, so:
// field syntax and the editor's local authority are checked first (refusals land under their
// field); then Slack is answered with the page saying "Saving…"; then membership, the write and
// its DNS check run under a 15-second budget that can never save late, with the editor's current
// authority re-checked after the slow parts and right before the write. The outcome repaints the
// same view — a remote refusal reopens the form with the error under its field and the token box
// cleared. A submission with no form open just closes the modal.
export async function handleSettingsFormSubmission({ ack, body, view, client }, {
  context = channelSettingsContext, rootView = settingsRootView, save = saveSettingsForm, timeoutMs,
} = {}) {
  const clicker = body?.user?.id;
  const firstField = (view?.blocks || []).find((block) => block.type === "input")?.block_id;
  const refuseOnForm = (message) => ack(firstField ? { response_action: "errors", errors: { [firstField]: String(message).slice(0, 150) } } : undefined).catch(() => {});
  let state;
  try {
    state = parseSettingsMetadata(view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This settings view isn't yours. Open your own from a recent reply.");
  } catch (error) {
    await refuseOnForm(error.message);
    return;
  }
  if (!state.form) {
    await ack();
    return;
  }
  const values = readSettingsForm(view, state.form, state.formSecretId);
  const request = { channelId: state.channelId, userId: clicker, expectedSlug: state.slug };
  let local;
  try {
    local = await context(client, { ...request, verifyMembership: false });
    assertSettingsFormAllowed(state.form, { ...local, clicker });
    const problem = localSettingsFormProblem(state.form, values);
    if (problem) {
      // Slack is answered first, with nothing awaited: building the page (the You page above all)
      // takes store reads and a Slack lookup that can outlast Slack's three-second window, and a
      // late answer is a "trouble connecting" error with no field message and the secret kept.
      await ack({ response_action: "errors", errors: { [settingsFieldBlockId(state.form, problem.field, state.formSecretId)]: problem.error } });
      // A custom MCP form carries write-only inputs (token, headers, query parameters) that a
      // refusal must clear: repaint the same form with them rotated, the error under its field
      // and the non-secret fields refilled.
      if (values.headers !== undefined || values.queryParams !== undefined) {
        const draft = Object.fromEntries(Object.entries(values).filter(([field]) => SETTINGS_DRAFT_FIELDS.includes(field)));
        try {
          await client.views.update({ view_id: view.id, view: await rootView(local.entry, local.meta, { ...state, formSecretId: randomUUID(), formError: problem, formDraft: draft }, local.userIsAdmin, {}) });
        } catch { /* the field error is already shown; the next submission re-validates */ }
      }
      return;
    }
  } catch (error) {
    await refuseOnForm(error.message || "Couldn't save.");
    return;
  }
  await ack({ response_action: "update", view: await rootView(local.entry, local.meta, { ...state, form: "", confirm: "" }, local.userIsAdmin, { notice: "⏳ Saving…", quick: true }) });

  // Only the non-secret fields survive into a reopened form; a token or password is always typed again.
  const draft = Object.fromEntries(Object.entries(values).filter(([field]) => SETTINGS_DRAFT_FIELDS.includes(field)));
  const emailForm = isEmailForm(String(state.form).split(":")[0]);
  const budgetMs = timeoutMs ?? (emailForm ? EMAIL_SETTINGS_FORM_TIMEOUT_MS : SETTINGS_FORM_TIMEOUT_MS);
  let expired = false;
  let timer;
  const timedOut = () => new Error(`The ${emailForm ? "mailbox login" : "access or address check"} timed out. Nothing was saved; try again.`);
  const authorize = async () => {
    if (expired) throw timedOut();
    await context(client, { ...request, verifyMembership: true });
    if (expired) throw timedOut();
    const fresh = await context(client, { ...request, verifyMembership: false });
    assertSettingsFormAllowed(state.form, { ...fresh, clicker });
    if (expired) throw timedOut();
    return fresh;
  };
  let fresh = local;
  let saved = false;
  try {
    const work = (async () => {
      fresh = await authorize();
      return save(state.form, values, { ...fresh, clicker, authorize });
    })();
    const result = await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => { expired = true; reject(timedOut()); }, budgetMs); })]);
    clearTimeout(timer);
    const meta = (await getChannelMeta(fresh.entry.slug)) || fresh.meta;
    if (result.error) {
      await client.views.update({ view_id: view.id, view: await rootView(fresh.entry, meta, { ...state, formSecretId: randomUUID(), formError: result, formDraft: draft }, fresh.userIsAdmin, {}) });
      return;
    }
    saved = true;
    const nextState = { ...state, form: "", confirm: "", composioPage: 0 };
    const updated = await client.views.update({ view_id: view.id, view: await rootView(fresh.entry, meta, nextState, fresh.userIsAdmin, { notice: result.notice }) });
    await hydrateComposioSettings(client, updated?.view, nextState);
  } catch (error) {
    clearTimeout(timer);
    const meta = (await getChannelMeta(local.entry.slug).catch(() => null)) || local.meta;
    const notice = saved
      ? "✅ Saved, but Settings couldn't refresh. Reopen it to check."
      : `⚠️ ${String(error.message || "Couldn't save.").slice(0, 200)} Nothing was saved.`;
    await client.views.update({ view_id: view.id, view: await rootView(local.entry, meta, { ...state, form: "", confirm: "" }, local.userIsAdmin, { notice }) }).catch(() => {});
  }
}

// Settings → API tokens. The modal's context already admitted the clicker as authorized in this
// conversation (channelSettingsContext → isAuthorized) and as the modal's owner; a token is then
// theirs, bound to this conversation. The value appears only in the returned notice, painted once
// into the clicker's own modal; it is never logged, stored or rebuilt into a later view.
async function createSettingsApiToken(values, { entry, meta, clicker }) {
  let minted;
  try {
    minted = createApiToken({ name: values.name, channelId: meta.channelId || entry.channelId, slug: entry.slug, createdBy: clicker });
  } catch (error) {
    if (error instanceof ApiTokenError) return { field: "name", error: error.message.slice(0, 150) };
    throw error;
  }
  await logEvent("api_token_created", { channel: minted.record.channelId, slug: entry.slug, id: minted.record.id, name: minted.record.name, author: clicker, via: "slack-settings" });
  return { notice: `✅ Token ${inlineMcpName(minted.record.name)} created. *Copy it now* — it is shown only this once and the gateway keeps no copy:\n\`${minted.token}\`\n`
    + "```" + curlExample(getPublicUrl(), minted.token) + "```" };
}

export async function revokeSettingsApiToken(id, { entry, meta, clicker, userIsAdmin, userIsApproved }) {
  const manager = canManage(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
  const token = revokeConversationToken({ id, channelId: meta.channelId || entry.channelId, userId: clicker, manager });
  await logEvent("api_token_revoked", { channel: token.channelId, slug: entry.slug, id: token.id, name: token.name, owner: token.createdBy, author: clicker, via: "slack-settings" });
  return `🗑️ Revoked ${inlineMcpName(token.name)}. The next request with it is refused.`;
}

// Save the inline form `key`. → { notice } on success, { field, error } on a refusal.
export async function saveSettingsForm(key, values, ctx) {
  const { entry, meta, clicker } = ctx;
  const { kind, scope } = assertSettingsFormAllowed(key, ctx);
  const name = String(key).split(":").slice(2).join(":");
  const refuse = (field, error) => ({ field, error: String(error).slice(0, 150) });
  const token = values.token || "";
  if (token && token.length < 6) return refuse("token", "That doesn't look like a valid token.");
  if (kind === "composio") {
    if (scope === "c") {
      const form = { composioToken: token, composioTokenLabel: values.label ?? undefined };
      if (!token && !meta.composioToken) return refuse("token", "Enter the token.");
      const resolved = connectionSettingsPatch(meta, form);
      if (Object.keys(resolved.errors).length) return refuse("token", Object.values(resolved.errors)[0]);
      await patchAuditedChannelSettings(entry, clicker, resolved.patch);
      await logEvent("channel_connections_updated", { channel: meta.channelId, slug: entry.slug, connections: resolved.changed, author: clicker });
      return { notice: `✅ Saved the channel's Composio account.` };
    }
    const user = (await getUser(clicker)) || {};
    if (!token && !user.composioToken) return refuse("token", "Enter the token.");
    // The settings layer's one writer (src/gateway/settings/personal.ts); this window is private.
    const result = await changePersonalSettings(slackSettingsYouDoor(clicker, ctx), { "personal.composioToken": token || undefined, "personal.composioLabel": values.label ?? undefined });
    if (!result.ok) return refuse(result.refusal.key === "personal.composioLabel" ? "label" : "token", result.refusal.text);
    return { notice: `✅ Saved your Composio account.` };
  }
  if (kind === "make") {
    if (!values.url) return refuse("url", "Enter the Make MCP server URL.");
    if (!token && !meta.makeToolboxKey) return refuse("token", "Enter the key.");
    const resolved = connectionSettingsPatch(meta, { makeToolboxUrl: values.url, makeToolboxKey: token });
    if (Object.keys(resolved.errors).length) {
      const [block, error] = Object.entries(resolved.errors)[0];
      return refuse(block === CONNECTION_MAKE_URL_BLOCK_ID ? "url" : "token", error);
    }
    await patchAuditedChannelSettings(entry, clicker, resolved.patch);
    await logEvent("channel_connections_updated", { channel: meta.channelId, slug: entry.slug, connections: resolved.changed, author: clicker });
    return { notice: "✅ Saved the Make toolbox." };
  }
  if (kind === "cm-add" || kind === "cm") {
    let input;
    try {
      input = { name: kind === "cm" ? name : values.name, url: values.url, token, ...(values.authType !== undefined ? { authType: values.authType } : {}) };
      for (const field of ["headers", "queryParams"]) {
        const pairs = parseCustomMcpPairs(values[field], field === "headers" ? "Headers" : "Query parameters");
        if (pairs !== undefined) input[field] = pairs;
      }
    } catch (error) { return refuse(/^Headers/.test(error.message) ? "headers" : "queryParams", error.message); }
    try {
      // `authorize` re-checks the editor's current authority after the DNS check, right before the write.
      const options = { actor: scope === "c" ? `<@${clicker}>` : clicker, ...(ctx.authorize ? { authorize: ctx.authorize } : {}) };
      const servers = scope === "c"
        ? await saveChannelCustomMcp(entry.slug, input, options)
        : await saveUserCustomMcp(clicker, input, options);
      const saved = servers.find((item) => item.name === String(input.name).trim().toLowerCase());
      return { notice: `✅ Saved ${inlineMcpName(saved?.serverName || input.name)}. Its tools reach the next run.` };
    } catch (error) {
      return refuse(/^Headers?|^Header/i.test(error.message) ? "headers" : /^Query/i.test(error.message) ? "queryParams" : /^Authentication/.test(error.message) ? "authType" : fieldForError(error.message, kind === "cm" ? ["url", "token"] : ["name", "url", "token"], kind === "cm" ? "url" : "name"), error.message);
    }
  }
  if (isEmailForm(kind)) {
    const input = emailAccountFormInput(kind === "em" ? name : values.name, values);
    try {
      // The store logs in to both servers first; `authorize` re-checks the editor's authority after
      // that slow part, right before the write.
      const options = { actor: scope === "c" ? `<@${clicker}>` : clicker, ...(ctx.authorize ? { authorize: ctx.authorize } : {}) };
      const accounts = scope === "c"
        ? await saveChannelEmailAccount(entry.slug, input, options)
        : await saveUserEmailAccount(clicker, input, options);
      const saved = accounts.find((item) => item.name === String(input.name || "").trim().toLowerCase());
      return { notice: `✅ Email account ${inlineMcpName(saved?.name || input.name)} ${kind === "em" ? "updated" : "connected"} (IMAP and SMTP logins verified).` };
    } catch (error) {
      return refuse(fieldForEmailError(error.message, kind === "em" ? "imapHost" : "name"), error.message);
    }
  }
  if (kind === "tok-add") return createSettingsApiToken(values, ctx);
  if (kind === "var-add") {
    let varName;
    try { varName = assertValidEnvName(values.name); } catch (error) { return refuse("name", error.message); }
    try { assertValidEnvValue(values.value); } catch (error) { return refuse("value", error.message); }
    let hosts;
    try { if (values.hosts) hosts = assertValidSwapRuleFields({ hosts: values.hosts }).hosts; } catch (error) { return refuse("hosts", error.message); }
    if (await variableRow(scope, { slug: entry.slug, clicker }, varName)) return refuse("name", `${varName} already exists — use its ⋯ menu → Replace value.`);
    const exposure = hosts?.length || values.secret !== false ? "hidden" : "readable";
    try {
      await writeVariable(scope, { slug: entry.slug, clicker }, { set: { name: varName, value: values.value, exposure, ...(hosts?.length ? { hosts } : {}) } });
    } catch (error) { return refuse("name", error.message); }
    return { notice: `✅ Added *${varName}*.` };
  }
  if (kind === "var-val") {
    try { assertValidEnvValue(values.value); } catch (error) { return refuse("value", error.message); }
    if (!(await variableRow(scope, { slug: entry.slug, clicker }, name))) return refuse("value", `${name} no longer exists.`);
    // No hosts and no exposure: a replaced value keeps its type and allowed servers.
    await writeVariable(scope, { slug: entry.slug, clicker }, { set: { name, value: values.value } });
    return { notice: `✅ Replaced *${name}*. Same type and allowed servers; the old value stops working now.` };
  }
  if (kind === "var-hosts") {
    let row;
    try {
      row = await patchSecretEntry({ scope: SECRET_SCOPE_BY_LETTER[scope], slug: entry.slug, userId: clicker, name, hosts: values.hosts || "" });
    } catch (error) { return refuse("hosts", error.message); }
    await logEvent("secret_hosts_changed", { scope: SECRET_SCOPE_BY_LETTER[scope], slug: entry.slug, name, actor: clicker, count: row?.hosts?.length || 0 });
    return { notice: values.hosts ? `🔒 *${name}* is sent only to ${(row?.hosts || []).join(", ")}.` : `🔒 *${name}* has no allowed servers of its own any more${row?.protected && !row?.approval ? ` — its built-in servers apply: ${(row.hosts || []).join(", ")}` : row?.protected ? "; an admin approves each new server" : ""}.` };
  }
  throw new Error("This form expired. Open Settings again.");
}

// The Remove button inside a connection's form.
export async function removeSettingsForm(key, ctx) {
  const { entry, meta, clicker } = ctx;
  const { kind, scope } = assertSettingsFormAllowed(key, ctx);
  const name = String(key).split(":").slice(2).join(":");
  if (scope === "c" && ["composio", "make"].includes(kind)) {
    const patch = kind === "composio" ? { composioToken: "" } : { makeToolboxUrl: "", makeToolboxKey: "" };
    await patchAuditedChannelSettings(entry, clicker, patch);
    const connection = { composio: "Composio token", make: "Make MCP connection" }[kind];
    await logEvent("channel_connection_removed", { channel: meta.channelId, slug: entry.slug, connection, author: clicker });
    return `🗑️ Removed the channel's ${connection}.`;
  }
  if (scope === "p" && kind === "composio") {
    // The settings layer's one writer: the label goes with the key and the live relays are dropped.
    const result = await changePersonalSettings(slackSettingsYouDoor(clicker, ctx), { "personal.composioToken": "" });
    if (!result.ok) throw new Error(result.refusal.text);
    return `🗑️ Removed your Composio account.`;
  }
  if (kind === "cm") {
    if (scope === "c") await removeChannelCustomMcp(entry.slug, name, { actor: `<@${clicker}>` });
    else await removeUserCustomMcp(clicker, name, { actor: clicker });
    return `🗑️ Removed ${inlineMcpName(`${scope === "c" ? "custom" : "my"}-${name}`)}. Runs stop receiving it, including any in progress.`;
  }
  if (kind === "em") {
    if (scope === "c") await removeChannelEmailAccount(entry.slug, name, { actor: `<@${clicker}>` });
    else await removeUserEmailAccount(clicker, name, { actor: clicker });
    return `🗑️ Removed email account ${inlineMcpName(name)}. Runs stop reading and sending mail with it, including any in progress.`;
  }
  throw new Error("This form expired. Open Settings again.");
}

// A variable's ⋯ menu choice. Replace value / Allowed servers open their form; Make secret applies
// at once; Make readable and Remove ask in place first. → { form } | { confirm } | { notice }.
export async function applyVariableMenu(choice = {}, ctx) {
  const letter = String(choice.s || "");
  const name = String(choice.n || "");
  assertSettingsFormAllowed(`var:${letter}`, ctx);
  if (!(await variableRow(letter, { slug: ctx.entry.slug, clicker: ctx.clicker }, name))) throw new Error(`${name || "That variable"} no longer exists. Reopen Settings.`);
  if (choice.a === "value") return { form: `var-val:${letter}:${name}` };
  if (choice.a === "hosts") return { form: `var-hosts:${letter}:${name}` };
  if (choice.a === "readable") return { confirm: `var-read:${letter}:${name}` };
  if (choice.a === "remove") return { confirm: `var-rm:${letter}:${name}` };
  if (choice.a === "secret") {
    const row = await patchSecretEntry({ scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, userId: ctx.clicker, name, exposure: "hidden" });
    await logEvent("secret_mode_set", { scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, name, exposure: "hidden", actor: ctx.clicker });
    return { notice: row?.protected ? `🔒 *${name}* is secret again.` : `*${name}* stays readable: it ${row?.exposureReason?.replace(/^auto: it |^kept readable although hidden was chosen: it /, "") || "is used outside HTTPS"}. Add allowed servers to hide it.` };
  }
  throw new Error("Unknown variable action.");
}

// An in-place confirmation's Confirm button.
export async function applySettingsConfirm(key, ctx) {
  const [kind, letter, ...rest] = String(key || "").split(":");
  if (kind === "sched-rm") {
    return applyAutomationAction({ channelId: ctx.meta.channelId, slug: ctx.entry.slug, actorId: ctx.clicker, actionId: CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID, command: { id: [letter, ...rest].join(":") } });
  }
  const name = rest.join(":");
  assertSettingsFormAllowed(`var:${letter}`, ctx);
  if (kind === "var-rm") {
    await writeVariable(letter, { slug: ctx.entry.slug, clicker: ctx.clicker }, { remove: name });
    return `🗑️ Removed *${name}*. Runs stop receiving it.`;
  }
  if (kind === "var-read") {
    await patchSecretEntry({ scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, userId: ctx.clicker, name, exposure: "readable" });
    await logEvent("secret_mode_set", { scope: SECRET_SCOPE_BY_LETTER[letter], slug: ctx.entry.slug, name, exposure: "readable", actor: ctx.clicker });
    return `👁 *${name}* is readable: programs here see the real value.`;
  }
  throw new Error("This confirmation expired. Open Settings again.");
}

// Picked set → added and removed, case-insensitively, against the current one.
const pickerDiff = skillSelectionDiff;

// The lists the Cloud MCP pages offer: the one list, then a channel account's own (gateway/connection-selection.ts).
const cloudEngineChoices = meta => connectionListChoices(meta).map((choice) => choice.id);

function channelSettingsSnapshot(meta = {}) {
  const effective = effectiveMeta(meta);
  const channelLogin = effective.codexAuthSource === "channel";
  const effectiveEngine = effective.engine || getEngine();
  const gatewayEngine = getEngine();
  const organization = getOrgAccessGrants();
  const channelTier = { ...effective, skills: channelSkillGrants(effective) };
  const shared = resolveAccessGrants({ organization, channel: channelTier });
  const template = templateOfMeta(effective);
  return {
    isDM: Boolean(meta.isDM),
    workspaceLink: meta.workspaceLink,
    access: meta,
    mode: { adminMode: effective.adminMode, allowBash: effective.allowBash, autoMode: effective.autoMode, cleanMode: effective.cleanMode, allowNetwork: effective.allowNetwork, skillRuntimeSwap: Boolean(effective.skillRuntimeSwap) },
    runtime: {
      approvedEngines: meta.approvedEngines ?? null,
      // What a channel can be locked to: a whole harness (every license of it, including ones
      // added later) or single licenses (channel-engines.js).
      harnessOptions: [
        ...HARNESS_IDS.map((harness) => ({ value: harnessPolicyEntry(harness), label: `${harnessLabel(harness)} (any license)` })),
        // A single license is named with its harness: "Codex · Default sign-in" beside "Codex (any license)".
        // A removed license is offered only while the stored lock still names it (so it can be read
        // and unticked), never as something new to approve.
        // The same goes for a license limited to another conversation: it can never run here.
        ...ENGINE_IDS.filter((id) => (!isRemovedLicense(id) && licenseFitsConversation(meta, id)) || (Array.isArray(meta.approvedEngines) && meta.approvedEngines.includes(id)))
          .map((id) => ({ value: id, label: `${harnessLabel(harnessOf(id))} · ${licenseLabel(id)}` })),
      ],
      channelLogin,
      configuredEngineId: effective.engine || "",
      configuredEngine: effective.engine ? engineLabel(effective.engine) : "",
      effectiveEngineId: effectiveEngine,
      effectiveEngine: engineLabel(effectiveEngine),
      gatewayEngineId: gatewayEngine,
      gatewayEngineLabel: engineLabel(gatewayEngine),
      configuredModel: effective.model || "",
      gatewayModel: getDefaultModel(effectiveEngine),
      configuredEffort: effective.effort || "",
    },
    connections: {
      composioMode: getComposioMode(),
      composioSdkReady: hasComposioSdkEntitlement() && Boolean(getComposioSdkApiKey()),
      composioChannel: maskedCredential(meta.composioToken),
      composioTokenLabel: String(meta.composioTokenLabel || ""),
      makeToolboxUrl: String(meta.makeToolboxUrl || ""),
      makeToolboxKey: maskedCredential(meta.makeToolboxKey),
    },
    // One list of selected connections, and the own list of a channel account where it has one.
    cloudMcp: Object.fromEntries(connectionListChoices(meta).map((choice) => [choice.id, {
      label: choice.label, channel: effective[choice.field] || [], organization: organization[choice.field] || [],
    }])),
    skills: {
      template: template?.name || effective.skillTemplate || "",
      // The slug the picker selects by, and the catalog it picks from — the page edits the
      // template in place, so the options have to travel with the snapshot.
      templateSlug: template?.slug || effective.skillTemplate || "",
      templates: listTemplateSummaries(),
      additional: effective.skills || [],
      channel: channelTier.skills || [],
      organization: organization.skills || [],
      effective: shared.skills || [],
      // Personal skills granted to this conversation or the organization: never loaded here
      // (access-grants.js sharedSkillGrants), so the page names them for removal.
      notLoaded: sharedSkillGrants({ organization: organization.skills || [], channel: channelTier.skills || [], lookupSkill: getSkill }).skipped,
      // Skill slug → preferred model, for the Skills page (only skills that declare one).
      models: Object.fromEntries((shared.skills || []).map((name) => [String(name).toLowerCase(), skillModelPreference(getSkill(name))?.model || ""]).filter(([, model]) => model)),
    },
    // listChannelEnv is the write-only subsystem's public shape: no value/ref can cross this line.
    secrets: listChannelEnv(meta),
  };
}

// What the page lets this person change beyond the settings layer's own settings. The mode, its
// options, the approved harnesses and who may use and manage the conversation are drawn from the
// layer's views instead (settingsModalViews).
export function channelSettingsEditOptions(meta, userIsAdmin, { authorId = "", isApprovedUser = false } = {}) {
  return {
    canEditSecrets: true,
    // The shared Composio account and the Make toolbox: managers, an admin, or a direct message's
    // owner (gateway/channel-connections.ts). The handlers ask the same rule again before writing.
    canManageConnections: canManageChannelConnections(meta, { authorId, isAdminUser: userIsAdmin, isApprovedUser }),
    // Reaches every conversation, so admin-only even for someone who may edit this channel's own.
    canEditOrgSecrets: Boolean(userIsAdmin),
    canManageCloudMcp: Boolean(userIsAdmin),
    canManageVpn: canManage(meta, { authorId, isAdminUser: userIsAdmin, isApprovedUser }),
    // The conversation's custom MCP servers reach every run here, so they are a manager's call;
    // a person's own (`my-<name>`) are always theirs to edit. The conversation's email accounts
    // follow the same gate (they read and send mail for every run here).
    canManageCustomMcp: canManage(meta, { authorId, isAdminUser: userIsAdmin, isApprovedUser }),
  };
}

// The settings the page draws from the settings layer: a conversation's mode and options, who may
// use and manage it, and its approved harnesses.
const MODAL_SETTING_KEYS = Object.freeze(SETTINGS.all().filter((definition) => ["posture", "access", "policy"].includes(definition.group)).map((definition) => definition.key));

/**
 * The settings layer's answer for one person's Settings page (src/gateway/settings/service.ts
 * describeSettings): which of those settings they may change here, and to which values. Asked
 * through the very door the page's controls write through (settingsRuntimeDoor, the same person),
 * so the page offers exactly what a click is accepted for. One call per page build: Slack gives a
 * modal three seconds to open. Its caller has just admitted the viewer (channelSettingsContext);
 * a read only decides what is shown, and every write admits the clicker again.
 */
export async function settingsModalViews(entry, meta, viewerId) {
  return describeSettings({ channelId: String(meta?.channelId || entry.channelId || ""), slug: entry.slug, ...(meta ? { meta } : {}) },
    settingsRuntimeDoor(viewerId, admittedByCaller), { scope: "channel", keys: MODAL_SETTING_KEYS });
}

// What a channel field falls back to once its own value is cleared: a DM following an org template
// inherits from the template, every other conversation from the gateway default. Asked of
// effectiveMeta with that one field blank, so the dropdown's "inherited" label and the validation
// that accepts the next pick can never disagree about what an unset field means.
function inheritedChannelRuntime(meta = {}) {
  const blank = effectiveMeta({ ...meta, engine: "", licensePool: "" });
  const engine = blank.engine || getEngine();
  return {
    engine,
    // The further licenses travel with the license that names them: the template's, else the gateway's.
    licensePool: blank.engine ? blank.licensePool || "" : getEnginePool(),
    model: effectiveMeta({ ...meta, model: "" }).model || getDefaultModel(engine) || "",
    effort: effectiveMeta({ ...meta, effort: "" }).effort || "",
  };
}

// The effort dropdown's entries for the settings layer's runtime.effort list.
function effortChoices(listed) {
  return choosable(listed).map(({ value }) => ({ label: value === "xhigh" ? "XHigh" : value[0].toUpperCase() + value.slice(1), value }));
}

// Which harness this thread's next turn actually starts on: its own pin, else the engine that
// MINTED its live session (a channel default never displaces a session id that cannot resume
// cross-engine), else the channel. The tab offers that engine's model and effort catalogs, so the
// write path has to resolve it the SAME way — validating a pick against the channel's engine
// instead would silently discard a model the user was just offered.
async function threadRuntimeEngine(slug, threadKey, meta) {
  return resolveThreadEngine(slug, threadKey, effectiveMeta(meta));
}

// The settings-layer draft that says which license a scope's row is on: its model and effort lists
// are that license's (settings/runtime.ts draftEngine), and the effort list is under `model` when
// the row has one of its own.
const onLicense = (engine, model = "") => ({ [RUNTIME_HARNESS]: harnessOf(engine), [RUNTIME_LICENSE]: [engine], ...(model ? { [RUNTIME_MODEL]: model } : {}) });

/**
 * A model list the settings layer answers within what is left of the page's budget, else null.
 * Its model list is the provider's current one (settings/runtime.ts refreshes it); this view is
 * built inside the three seconds Slack gives a click's trigger_id, so the answer is waited for
 * only until `deadline` (engines/model-refresh.ts: one budget shared by both scopes). A provider
 * that answers later goes on refreshing behind the page; its answer is what the next open offers.
 */
async function modelsWithin(deadline, asked) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); timer.unref?.(); });
  // A late answer that then fails changes nothing: the page was built without it.
  asked.catch(() => {});
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

// The two runtime scopes the Engine & model tab edits in place: the channel default, and — when
// Settings was opened from a reply inside a thread — that thread's own pins (thread-engine.js).
// Each scope's model/effort catalogs follow the engine THAT scope resolves to, so a Codex-pinned
// thread inside a Claude channel offers Codex models rather than the channel's.
// Every list the rows offer — harness, license, model, effort — is the settings layer's answer
// (settingOptions) for `viewerId` on the door the page's runtime controls write through
// (settingsRuntimeDoor), so the page offers what a pick is accepted for. A stored value the list
// no longer holds is still shown by the row (channel-settings.js runtimeRow).
export async function runtimeScopes(slug, meta, snapshot, threadKey, viewerId = "") {
  const runtime = snapshot.runtime;
  const effective = effectiveMeta(meta);
  // Its caller has admitted the viewer (channelSettingsContext); a read only decides what is shown.
  const door = settingsRuntimeDoor(viewerId, admittedByCaller);
  const channelId = String(meta?.channelId || "");
  // A thread is read against what its conversation runs on, as its write is (runtime-door.ts).
  const listed = (key, scope, draft = {}) => settingOptions(key, scope, scope === "thread"
    ? { channelId, slug, sessionKey: threadKey, meta: effective } : { channelId, slug, meta }, door, draft);
  // The license step of a row: the layer's license list for its stored harness, none without one.
  const licenseOf = async (scope, engine, pool) => licenseChoices({
    engine, pool, meta: effective, listed: engine && isHarnessId(harnessOf(engine)) ? await listed(RUNTIME_LICENSE, scope, onLicense(engine)) : [],
  });
  const deadline = Date.now() + MODEL_REFRESH_BUDGET_MS;
  // What the registry holds for the license: the layer's own list before its refresh is in. The
  // layer's entries are offered as the other rows' are: only those a pick here is accepted for.
  const modelsOf = async (scope, engine) => {
    const models = await modelsWithin(deadline, listed(RUNTIME_MODEL, scope, onLicense(engine)));
    return models ? choosable(models).map(({ label, value }) => ({ label, value })) : modelsForEngine(engine);
  };
  const channelPool = runtime.configuredEngineId ? effective.licensePool || "" : "";
  const channelEngine = runtime.effectiveEngineId;
  const channelModel = runtime.configuredModel || getDefaultModel(channelEngine) || "";
  const channelModels = await modelsOf("channel", channelEngine);
  const parent = inheritedChannelRuntime(meta);
  // An unset MODEL falls back to what the harness that actually runs this channel would use: its
  // template's model when that belongs to it, else THAT harness's gateway default. `parent.model`
  // falls back to the GATEWAY engine's default, so under a channel pinned to the non-default
  // harness it named the other harness's default ("Inherited default (gpt-6-sol)" on a Claude
  // channel) — misleading, though the run itself used the right one. Effort follows the same rule.
  const parentModel = [parent.model, getDefaultModel(channelEngine)].find((m) => m && modelBelongsToEngine(m, channelEngine)) || "";
  const parentEffort = parent.effort && effortBelongsToModel(parent.effort, channelEngine, runtime.configuredModel || parentModel) ? parent.effort : "";
  const channel = {
    values: { engine: runtime.configuredEngineId, model: runtime.configuredModel, effort: runtime.configuredEffort },
    license: await licenseOf("channel", runtime.configuredEngineId, channelPool),
    selection: runtime.configuredEngineId ? selectionLabel({ engine: runtime.configuredEngineId, pool: channelPool, meta: effective }) : "",
    inherited: {
      engine: `Inherited default (${selectionLabel({ engine: parent.engine, pool: parent.licensePool, meta: effective })})`,
      model: parentModel ? `Inherited default (${parentModel})` : "Engine default",
      effort: parentEffort ? `Inherited default (${parentEffort})` : "Engine default",
    },
    // Clearing the channel default hands the channel to what it inherits. When Approved harnesses
    // leaves that out, the save is refused (assertChannelEngineApproved), so the row must not
    // offer it as a choice either (QA LICENSE-30: "Inherited default (Claude Code)" offered under
    // a Codex-only policy).
    inheritedApproved: isChannelEngineApproved(meta, parent.engine),
    options: {
      engines: harnessChoices(effective, await listed(RUNTIME_HARNESS, "channel")),
      models: channelModels,
      efforts: effortChoices(await listed(RUNTIME_EFFORT, "channel", onLicense(channelEngine, channelModel))),
    },
  };
  if (!slug || !threadKey) return { channel, thread: null };
  const [engine, licensePool, model, effort, activeEngine] = await Promise.all([
    getThreadEngine(slug, threadKey),
    getThreadLicensePool(slug, threadKey),
    getThreadModel(slug, threadKey),
    getThreadEffort(slug, threadKey),
    threadRuntimeEngine(slug, threadKey, meta),
  ]);
  // A pinned harness cannot inherit the channel's model: the stored value becomes that engine's
  // --model flag, and run.js drops one that belongs to the other harness.
  const threadModels = activeEngine === channelEngine ? channelModels : await modelsOf("thread", activeEngine);
  const inheritedModel = modelBelongsToEngine(channelModel, activeEngine) ? channelModel : getDefaultModel(activeEngine) || "";
  const inheritedEffort = effortBelongsToModel(runtime.configuredEffort, activeEngine, model || inheritedModel) ? runtime.configuredEffort : "";
  return {
    channel,
    thread: {
      values: { engine, model, effort },
      license: await licenseOf("thread", engine, licensePool),
      selection: engine ? selectionLabel({ engine, pool: licensePool, meta: effective }) : "",
      pinned: Boolean(engine || model || effort),
      // Named only when it is the reason this thread differs from the channel, so the tab explains
      // a surprising engine instead of repeating what the dropdown already says.
      sessionEngineLabel: !engine && activeEngine !== channelEngine ? engineLabel(activeEngine) : "",
      inherited: {
        engine: `Follow channel (${selectionLabel({ engine: channelEngine, pool: runtime.configuredEngineId ? channelPool : parent.licensePool, meta: effective })})`,
        model: inheritedModel ? `Follow channel (${inheritedModel})` : "Follow channel (engine default)",
        effort: inheritedEffort ? `Follow channel (${inheritedEffort})` : "Follow channel (engine default)",
      },
      options: {
        engines: harnessChoices(effective, await listed(RUNTIME_HARNESS, "thread")),
        models: threadModels,
        efforts: effortChoices(await listed(RUNTIME_EFFORT, "thread", onLicense(activeEngine, model || inheritedModel))),
      },
    },
  };
}

// A thread-scope pick must never silently widen to the channel because the thread id was lost.
function requireThread(state) {
  const threadTs = String(state?.threadTs || "");
  if (!threadTs) throw new Error("Open Settings from a reply inside the thread you want to pin.");
  return threadTs;
}

// The Settings page's runtime controls are a door of the settings layer (runtime-door.ts). The
// page works out what a control stores, as it always did, and hands that over as resolved; the
// layer checks who is asking — the handler's own check of the clicker (`admission`), made again
// right before the write — stores it and writes its audit row.
const settingsRuntimeDoor = (actorId, admission) => slackRuntimeDoor("settings", { actor: actorId, admission });
// A Settings write names who admitted the clicker: the conversation's default and the thread
// reset have no caller but the handler, so they refuse to run without its check.
function requireAdmission(admission, what) {
  if (typeof admission !== "function") throw new TypeError(`${what} needs the caller's own admission of the acting person.`);
  return admission;
}
/**
 * The admission a Settings click hands the layer, for a handler that has just made `recheck`
 * itself for this very click. The layer asks twice — when it starts on a change and again right
 * before it stores — and the first of those is the handler's own check moments ago, so only what
 * follows it lists the conversation's members again: a click costs one more listing, not two,
 * and the check at the write is always made.
 */
export function settingsClickAdmission(recheck) {
  let justChecked = true;
  return async () => {
    if (justChecked) { justChecked = false; return; }
    await recheck();
  };
}
// applyThreadRuntimeSelection predates the door and is also called directly, with no Slack
// client to ask, by callers that vouch for the actor themselves (the handler below never does:
// it always hands its check over).
const admittedByCaller = async () => {};
const EXPIRED_SETTINGS_VIEW = "This channel settings view expired. Open it again from a recent reply.";

// Thread pins live in the thread-override store, never in the channel record, so they are not a
// channel policy change and are not audited as one (the /model wizard draws the same line). The
// pin is all that is written: gateway/run.js notices the harness moved, starts a fresh session on
// it and replays the thread, exactly as it does for an in-thread `claude` / `codex` directive.
// A dispatched Harness / License / "also use" control → the selection (`engine` + `licensePool`)
// to store, or null for a model or effort control. `current` is the selection stored at that scope.
function runtimeSelectionPick({ field, value, also, current, meta }) {
  const effective = effectiveMeta(meta);
  if (field === "engine") return !value || value === SETTINGS_DEFAULT_VALUE ? { engine: "", licensePool: "" } : namedSelection(value, effective);
  if (RUNTIME_LICENSE_FIELDS.includes(field)) return nextLicenseSelection({ field, value, also, current, meta: effective });
  return null;
}

export async function applyThreadRuntimeSelection({ entry, meta, state, actorId, field, value, also = [], admission }) {
  const threadKey = requireThread(state);
  // A cleared thread field falls back to what this thread would run with no pin at all — the same
  // engine whose catalogs the dropdown just offered, not the channel's when a live session differs.
  const inheritedEngine = await threadRuntimeEngine(entry.slug, threadKey, meta);
  const current = {
    engine: await getThreadEngine(entry.slug, threadKey),
    model: await getThreadModel(entry.slug, threadKey),
    effort: await getThreadEffort(entry.slug, threadKey),
  };
  const currentPool = await getThreadLicensePool(entry.slug, threadKey);
  // A harness or license pick is an engine change for the model and effort beside it.
  const picked = runtimeSelectionPick({ field, value, also, current: { engine: current.engine, licensePool: currentPool }, meta });
  const next = picked ? nextRuntimeTriple(current, "engine", picked.engine, inheritedEngine) : nextRuntimeTriple(current, field, value, inheritedEngine);
  const { patch, actualEngine } = runtimeSettingsPatch(next, { gatewayEngine: inheritedEngine });
  assertChannelEngineApproved(meta, actualEngine);
  if (picked && patch.engine) await assertEngineSelectable(patch.engine, { meta });
  // The pool is stored beside the pin and rewritten with it; a model or effort pick leaves both.
  const licensePool = picked ? picked.licensePool : currentPool;
  const moved = patch.engine !== current.engine || !samePool(licensePool, currentPool);
  await storeSlackRuntime(settingsRuntimeDoor(actorId, admission || admittedByCaller), { scope: "thread", channelId: state.channelId, slug: entry.slug, threadKey, meta }, {
    ...(moved ? { selection: { engine: patch.engine, licensePool } } : {}), model: patch.model, effort: patch.effort,
  });
  // The settings layer wrote the audit row (`thread_setting_changed`), as for every door.
  return runtimeNotice("thread", { ...patch, licensePool }, actualEngine, meta);
}

function runtimeNotice(scope, { engine, model, effort, licensePool = "" }, resolvedEngine, meta = {}) {
  const where = scope === "thread" ? "This thread" : "Channel default";
  const engineText = engine
    ? selectionLabel({ engine, pool: licensePool, meta: effectiveMeta(meta) })
    : `${harnessLabel(harnessOf(resolvedEngine)) || engineLabel(resolvedEngine)} (inherited)`;
  return `✅ ${where}: *${engineText}* · \`${model || "inherited model"}\` · \`${effort || "inherited effort"}\`.`;
}

// One channel-default runtime control of the Settings page, after channelSettingsContext admitted
// the clicker. Returns the stored record and the page notice.
export async function applyChannelRuntimeSelection({ entry, meta, state, actorId, field, value, also = [], admission }) {
  const door = settingsRuntimeDoor(actorId, requireAdmission(admission, "A conversation's runtime default"));
  // The channel's OWN stored triple, so a pick never materializes an inherited value into
  // the record — but validated against the engine an unset field really falls back to.
  const inheritedEngine = inheritedChannelRuntime(meta).engine;
  const stored = { engine: meta.engine, model: meta.model, effort: meta.effort };
  const effective = effectiveMeta(meta);
  // A harness or license pick is an engine change for the model and effort beside it.
  const picked = runtimeSelectionPick({ field, value, also, current: { engine: effective.engine || "", licensePool: effective.licensePool || "" }, meta });
  const next = picked ? nextRuntimeTriple(stored, "engine", picked.engine, inheritedEngine) : nextRuntimeTriple(stored, field, value, inheritedEngine);
  const { patch, actualEngine } = runtimeSettingsPatch(next, { gatewayEngine: inheritedEngine });
  assertChannelEngineApproved(meta, actualEngine);
  if (picked && patch.engine) await assertEngineSelectable(patch.engine, { meta });
  // The store keeps a pool beside whatever engine is saved, so a pick that names the
  // license always writes the pool that belongs to it — "" when there is none.
  try {
    await storeSlackRuntime(door, { scope: "channel", channelId: state.channelId, slug: entry.slug, meta }, {
      ...(picked ? { selection: { engine: patch.engine, licensePool: picked.licensePool } } : {}), model: patch.model, effort: patch.effort,
    });
  } catch (error) {
    // The conversation's record is gone: the page it was opened on no longer exists.
    if (error?.refusal?.code === "not-applicable") throw new Error(EXPIRED_SETTINGS_VIEW);
    throw error;
  }
  const saved = await getChannelMeta(entry.slug);
  if (!saved) throw new Error(EXPIRED_SETTINGS_VIEW);
  await ensureChannelFolder(entry.slug, effectiveMeta(saved));
  // The store wrote the audit row of the record (`channel_meta_changed`), as for every door.
  return { meta: saved, notice: runtimeNotice("channel", { ...patch, licensePool: picked ? picked.licensePool : effective.licensePool || "" }, actualEngine, saved) };
}

// "Clear this thread's pins" on the Settings page: the thread follows the channel default again.
export async function clearThreadRuntimeSelection({ entry, meta = {}, state, actorId, admission }) {
  const door = settingsRuntimeDoor(actorId, requireAdmission(admission, "A thread's runtime reset"));
  await storeSlackRuntime(door, { scope: "thread", channelId: state.channelId, slug: entry.slug, threadKey: requireThread(state), meta }, {
    selection: { engine: "", licensePool: "" }, model: "", effort: "",
  });
}

export function connectionSettingsPatch(current = {}, form = {}) {
  const errors = {};
  if (form.composioToken && form.composioToken.length < 6) errors[CONNECTION_COMPOSIO_BLOCK_ID] = "That doesn't look like a valid Composio token.";
  if (form.makeToolboxKey && form.makeToolboxKey.length < 6) errors[CONNECTION_MAKE_KEY_BLOCK_ID] = "That doesn't look like a valid Make MCP token.";
  if (Object.keys(errors).length) return { errors, patch: null, changed: [] };
  let make;
  try {
    make = resolveMakeToolboxUpdate(current, {
      makeToolboxUrl: form.makeToolboxUrl,
      makeToolboxKey: form.makeToolboxKey,
    });
  } catch (error) {
    return { errors: { [CONNECTION_MAKE_URL_BLOCK_ID]: String(error.message).slice(0, 150) }, patch: null, changed: [] };
  }
  const patch = { ...make };
  if (form.composioToken) patch.composioToken = form.composioToken;
  if (typeof form.composioTokenLabel === "string") patch.composioTokenLabel = form.composioTokenLabel.trim();
  const changed = [
    form.composioToken ? "Composio" : "",
    typeof patch.composioTokenLabel === "string" && patch.composioTokenLabel !== String(current.composioTokenLabel || "") ? "Composio label" : "",
    form.makeToolboxKey || form.makeToolboxUrl !== String(current.makeToolboxUrl || "") ? "Make MCP" : "",
  ].filter(Boolean);
  return { errors: {}, patch, changed };
}

// `list` is a list id of gateway/connection-selection.ts (the one list, or a channel account's own);
// a retired per-harness id on a stale view reads as the one list.
export function cloudSelectionsAfterToggle(current = [], list, key, { activate = false, selection = null } = {}) {
  return listAfterToggle(current, connectionListChoice(null, list) || oneConnectionList(), key, { activate, selection });
}

// One row per connection of the list, with its per-harness availability as `note`.
async function cloudManagerItems(meta, list) {
  const choice = connectionListChoice(meta, list) || oneConnectionList();
  return connectionListRows(meta, choice, { organization: getOrgAccessGrants(), channelId: meta?.channelId || "" });
}

// Rows are computed on the EFFECTIVE record: a template-managed DM loads its template's skills.
const skillManagerItems = (meta, opts) => channelSkillRows(meta ? effectiveMeta(meta) : meta, opts);

// The audited write is the shared one (config/channel-settings-service.ts); this door adds its own
// expired-view message and the folder re-provisioning.
async function patchAuditedChannelSettings(entry, actor, patch) {
  return (await commitAuditedChannelSettings(entry, actor, patch)).settings;
}

// The same write for a caller that also reports what a narrowing took off the named members.
async function commitAuditedChannelSettings(entry, actor, patch) {
  const committed = await commitChannelSettingsChange({ channelId: entry.channelId, slug: entry.slug, actor, source: "slack-settings", patch });
  if (!committed) throw new Error(EXPIRED_SETTINGS_VIEW);
  await committed.audit();
  await ensureChannelFolder(entry.slug, effectiveMeta(committed.settings));
  return committed;
}

// A direct message's mode and options and a channel's approved harnesses, changed from the Settings
// page through the settings layer. Returns the stored record; a refusal is thrown in its words.
async function changePostureFromSettings(entry, clicker, admission, changes) {
  const result = await changeSettings({ target: { channelId: entry.channelId, slug: entry.slug }, scope: "channel", changes }, settingsRuntimeDoor(clicker, admission));
  if (!result.ok) {
    const { refusal } = result;
    throw new Error(refusal.code === "authority" && refusal.key === POSTURE_MODE && refusal.needs === "admin" ? "Only administrators can enable Admin mode." : refusal.text);
  }
  const saved = await getChannelMeta(entry.slug);
  if (!saved) throw new Error(EXPIRED_SETTINGS_VIEW);
  await ensureChannelFolder(entry.slug, effectiveMeta(saved));
  return saved;
}

// The direct message's switches each checkbox changes, in the order a save submits them.
const DM_FLAG_SETTINGS = Object.freeze([["autoMode", POSTURE_AUTO], ["cleanMode", POSTURE_LEAN], ["allowNetwork", POSTURE_NETWORK], ["skillRuntimeSwap", POSTURE_SKILL_SWAP]]);
// The boxes a direct message's page offered before it drew them from the settings layer.
const DM_FLAGS_BEFORE_VIEWS = Object.freeze(["autoMode", "cleanMode", "skillRuntimeSwap"]);

/**
 * A direct message's mode dropdown or option checkboxes, after channelSettingsContext admitted the
 * clicker. The checkbox group reports its whole selection, so each box the clicked view offered
 * (offeredModeFlags) is submitted as ticked or not, and a switch it did not offer is left alone.
 * Returns the stored record.
 */
export async function applyDmPostureControl({ entry, meta, clicker, admission, actionId, action, view }) {
  if (!meta.isDM) throw new Error("This control belongs to a direct message. Reopen Settings.");
  let changes;
  if (actionId === CHANNEL_SETTINGS_DM_MODE_ACTION_ID) {
    const mode = String(action?.selected_option?.value || "");
    if (!["read", "worker", "admin"].includes(mode)) throw new Error("Unknown mode.");
    changes = [{ key: POSTURE_MODE, value: mode }];
  } else {
    const offered = offeredModeFlags(view) || DM_FLAGS_BEFORE_VIEWS;
    const ticked = new Set((action?.selected_options || []).map((entry) => entry.value));
    changes = DM_FLAG_SETTINGS.filter(([field]) => offered.includes(field)).map(([field, key]) => ({ key, value: ticked.has(field) }));
  }
  // Through the settings layer: the one mode function, the direct message made custom when it
  // followed a template, and who may change each setting (src/gateway/settings/posture.ts).
  return changePostureFromSettings(entry, clicker, admission, changes);
}

// The access form was a pushed modal until its controls moved onto General Settings itself. One
// left open across that deploy still submits here: answer it with where the controls went rather
// than saving a form nothing builds any more, or leaving the submit unhandled.
export async function handleAccessSettingsSubmission({ ack }) {
  await ack({ response_action: "update", view: buildChannelSettingsErrorView(
    "Channel access settings now live on the Settings page itself. Reopen ⚙️ Settings → General Settings to change them — each control there saves on its own.",
  ) });
}

// Serialize with member-left cleanup, verify selected humans, then re-read authorization and
// policy at the write boundary. Never accept arbitrary fields from a Slack submission.
export async function saveAccessSettings(client, state, userId, form) {
  if (state.ownerId !== userId) throw new Error("This access editor isn't yours.");
  return withChannelMembershipLock(state.channelId, async () => {
    const args = { channelId: state.channelId, userId, expectedSlug: state.slug, verifyMembership: true, accessSettings: true };
    const first = await channelSettingsContext(client, args);
    // The early answer, in the page's words: Slack's own id shape and the definitions' rules.
    accessSettingsPatch(first.meta, form, { authorId: userId, isAdminUser: first.userIsAdmin, isApprovedUser: first.userIsApproved });
    const { entry, meta: before } = first;
    // The write is the settings layer's (src/gateway/settings/): the one mode function, the
    // definitions' rules judged again on the record being replaced, every named person checked
    // against the channel's current human members (read here, inside the membership lock), and
    // the shared audited write that narrows the named members when the policy is tightened.
    const door = {
      ...slackRuntimeDoor("settings", { actor: userId, admission: async () => { await channelSettingsContext(client, args); } }),
      members: (ids) => filterConversationHumanMemberIds(client, state.channelId, ids),
    };
    const result = await changeSettings({ target: { channelId: state.channelId, slug: entry.slug }, scope: "channel", changes: accessFormChanges(form) }, door);
    if (!result.ok) {
      const { refusal } = result;
      throw new Error(refusal.code === "authority" && (refusal.needs === "manager" || refusal.needs === "owner-or-manager") ? ACCESS_MANAGER_REFUSAL
        : refusal.code === "authority" && refusal.key === POSTURE_MODE && refusal.needs === "admin" ? "Only administrators can enable Admin mode." : refusal.text);
    }
    const saved = await getChannelMeta(entry.slug);
    if (!saved) throw new Error(EXPIRED_SETTINGS_VIEW);
    await ensureChannelFolder(entry.slug, effectiveMeta(saved));
    const { evicted, actorNamed } = namedMembersChange(before, saved, [...new Set(form.allowedUsers)], userId);
    return { entry, saved, userIsAdmin: await isAdmin(userId), dropped: evicted, actorNamed, note: namedMembersNote({ evicted, actorNamed, settings: saved }) };
  });
}

// The one builder for the Settings modal's root view. Thread pins and this thread's session are
// store reads, so General Settings' two runtime scopes and the Diagnostics page's command are
// resolved here rather than inside the synchronous snapshot. A resume lookup that fails must not
// take the other pages down with it — it then reads as "no session" instead of an error card.
// The VPN row is the one fact a subprocess owns: a conversation with no provisioned service is
// answered here and now, and only a provisioned one is left saying "Checking status…" for the
// hydration pass to fill in.
async function settingsRootView(entry, meta, state, userIsAdmin, { tab = state.tab, notice = "", vpn, quick = false } = {}) {
  const snapshot = channelSettingsSnapshot(meta);
  const threadTs = state.threadTs || "";
  const [scopes, resume, secretScopes, settings] = await Promise.all([
    runtimeScopes(entry.slug, meta, snapshot, threadTs, state.ownerId),
    resolveResumeSession({ entry, meta: effectiveMeta(meta), isAdminAuthor: userIsAdmin }, threadTs)
      .catch(() => ({ inThread: Boolean(threadTs), sessionId: "", engine: "", workDir: "", command: "" })),
    // The other two credential scopes, so the Secrets tab shows what a run will ACTUALLY receive.
    // `personal` is the VIEWER's own — state.ownerId is the only person this modal answers to.
    secretScopeLists(meta, state.ownerId).catch(() => ({ organization: [], personal: [], channel: [] })),
    // What the mode, option, approved-harness and access controls offer this person. A read that
    // fails leaves those settings shown read-only rather than taking the page down.
    settingsModalViews({ ...entry, channelId: state.channelId }, meta, state.ownerId).catch((error) => {
      console.warn(`[slack] settings views for ${entry.slug}: ${error?.message || error}`);
      return null;
    }),
  ]);
  snapshot.runtime.scopes = scopes;
  if (snapshot.runtime.channelLogin) {
    const login = await channelCodexLoginStatus(meta.channelId).catch(error => {
      if (error.code === "enterprise_required") return { enterpriseRequired: true };
      throw error;
    });
    snapshot.runtime.channelLoginStatus = login.enterpriseRequired ? "Dedicated sign-in requires Enterprise; switch to the gateway login in admin Settings to resume runs" : login.authenticated
      ? `Signed in with ${login.method === "chatgpt" ? "ChatGPT" : "an API key"}`
      : login.phase === "pending" ? "ChatGPT sign-in in progress" : "No channel login yet";
  }
  snapshot.resume = resume;
  snapshot.automations = listForChannel(state.channelId);
  snapshot.orgSecrets = secretScopes.organization;
  snapshot.personalSecrets = secretScopes.personal;
  // Masked only (name, server name, URL, last4). `personal` is the VIEWER's own, like the secrets.
  snapshot.customMcps = {
    channel: listCustomMcps(meta.customMcps, "channel"),
    personal: await listUserCustomMcps(state.ownerId).catch(() => []),
  };
  // Email accounts, masked (no password ever): the conversation's and the VIEWER's own.
  snapshot.emailAccounts = {
    channel: listEmailAccounts(meta.emailAccounts, "channel"),
    personal: await listUserEmailAccounts(state.ownerId).catch(() => []),
  };
  // The viewer's own connection tokens, masked, for the You page.
  const viewer = (await getUser(state.ownerId).catch(() => null)) || {};
  snapshot.my = {
    composio: maskedCredential(viewer.composioToken),
    composioLabel: String(viewer.composioTokenLabel || ""),
  };
  // What only one page needs is resolved only for that page: the member roster costs Slack API
  // calls, the Cloud MCP catalog a slow probe on a cold cache.
  const page = normalizeSettingsTab(tab);
  const inventoryInput = page === "you" || page === "mcp"
    ? await settingsComposioRequest(entry, meta, { ...state, tab: page }) : null;
  const inventoryIdentity = inventoryInput ? settingsComposioCache.key(inventoryInput) : "";
  if (inventoryInput) snapshot.composioInventory = settingsComposioCache.peek(inventoryInput);
  if (page === "access") {
    const { people, focus } = await accessPeople(meta, state.channelId, state.memberFocus || "");
    snapshot.people = people;
    snapshot.focusMember = focus;
  }
  if (page === "mcp" && userIsAdmin) snapshot.cloudMcp = await cloudPickerData(meta, quick ? 600 : 2500);
  if (page === "skills") snapshot.skillPicker = channelSkillPicker(meta, { userId: state.ownerId, userIsAdmin });
  if (page === "you") snapshot.mySkillPicker = await mySkillPicker(state.ownerId, userIsAdmin);
  const viewerApproved = await isApproved(state.ownerId);
  if (page === "api") {
    const manager = canManage(meta, { authorId: state.ownerId, isAdminUser: userIsAdmin, isApprovedUser: viewerApproved });
    snapshot.apiTokens = { manager, tokens: conversationTokensFor({ channelId: state.channelId, userId: state.ownerId, manager, includeRevoked: false }) };
  }
  const editOptions = channelSettingsEditOptions(meta, userIsAdmin, { authorId: state.ownerId, isApprovedUser: viewerApproved });
  // A cached list is private too. Recheck local authority after other async page work and omit
  // it if the credential/scope changed during rendering. Membership was checked by the caller.
  if (inventoryInput && settingsClient) {
    const fresh = await channelSettingsContext(settingsClient, { channelId: state.channelId,
      userId: state.ownerId, expectedSlug: entry.slug });
    const current = await settingsComposioRequest(fresh.entry, fresh.meta, { ...state, tab: page });
    if (settingsComposioCache.key(current) !== inventoryIdentity) snapshot.composioInventory = undefined;
  }
  return buildChannelSettingsView({ ...snapshot, vpn: vpn ?? unconfiguredChannelVpnStatus(meta) }, { ...state, tab }, {
    channelName: entry.name,
    tab,
    notice,
    settings,
    ...editOptions,
  });
}

// Scope comes only from the admitted modal and its owner, never a browser-supplied account id.
export async function settingsComposioRequest(entry, meta, state, { user = getUser } = {}) {
  if (state.tab === "you") return { kind: "user", id: state.ownerId, record: (await user(state.ownerId)) || {} };
  if (state.tab !== "mcp") throw new Error("Open You or MCP to view Composio connections.");
  return { kind: "channel", id: state.channelId,
    record: { ...entry, ...meta, isDM: Boolean(entry?.isDM || meta?.isDM || entry?.type === "im" || meta?.type === "im") } };
}

export async function channelComposioSettingsContext(client, state, userId) {
  if (!userId || state.ownerId !== userId) throw new Error("This settings view isn't yours. Open your own from a recent reply.");
  if (!["you", "mcp"].includes(state.tab)) throw new Error("Open You or MCP to view Composio connections.");
  const args = { channelId: state.channelId, userId, expectedSlug: state.slug };
  await channelSettingsContext(client, { ...args, verifyMembership: true });
  return channelSettingsContext(client, args);
}

// The native page opens immediately. Account discovery runs afterward, guarded by the exact
// view hash so a slow response cannot replace a newer page, form, or selection.
export async function hydrateComposioSettings(client, view, state, {
  context = channelComposioSettingsContext, request = settingsComposioRequest,
  cache = settingsComposioCache, rootView = settingsRootView,
} = {}) {
  if (!view?.id || !["you", "mcp"].includes(state.tab) || state.form) return;
  try {
    const first = await context(client, state, state.ownerId);
    const input = await request(first.entry, first.meta, state);
    if (cache.peek(input)) return;
    const identity = cache.key(input);
    await cache.load(input);
    const fresh = await context(client, state, state.ownerId);
    if (cache.key(await request(fresh.entry, fresh.meta, state)) !== identity) return;
    const rendered = await rootView(fresh.entry, fresh.meta, state, fresh.userIsAdmin);
    const final = await context(client, state, state.ownerId);
    if (cache.key(await request(final.entry, final.meta, state)) !== identity) return;
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}), view: rendered });
  } catch (error) {
    if (error?.data?.error === "hash_conflict") return;
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}),
      view: buildChannelSettingsErrorView("Couldn't load connections, or access changed. Reopen Settings and try again."),
    }).catch(() => {});
  }
}

export async function handleComposioSettingsAction({ ack, body, action, client }, {
  context = channelComposioSettingsContext, request = settingsComposioRequest,
  cache = settingsComposioCache, rootView = settingsRootView, hydrate = hydrateComposioSettings,
} = {}) {
  await ack();
  try {
    if (body?.view?.callback_id !== "cg_channel_settings_modal" || action?.action_id !== COMPOSIO_INVENTORY_ACTION_ID) throw new Error("Expired settings control.");
    const state = parseSettingsMetadata(body.view.private_metadata);
    const command = settingsCommand(action);
    if (state.form) return; // An inventory click must never replace an open credential form.
    if (state.ownerId !== body?.user?.id || command.c !== state.channelId || command.s !== state.slug || command.u !== state.ownerId
      || !["you", "mcp"].includes(state.tab) || !["composio_refresh", "composio_page"].includes(command.o)) throw new Error("Expired settings control.");
    const current = await context(client, state, body.user.id);
    const input = await request(current.entry, current.meta, state);
    if (command.o === "composio_refresh") cache.invalidate(input);
    const page = command.o === "composio_refresh" ? 0 : command.page;
    if (!Number.isSafeInteger(page) || page < 0 || page > 10_000) throw new Error("Expired settings page.");
    const next = { ...state, composioPage: page };
    const identity = cache.key(input);
    const rendered = await rootView(current.entry, current.meta, next, current.userIsAdmin);
    const fresh = await context(client, next, body.user.id);
    if (cache.key(await request(fresh.entry, fresh.meta, next)) !== identity) return;
    const updated = await client.views.update({ view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: rendered,
    });
    await hydrate(client, updated?.view, next, { context, request, cache, rootView });
  } catch (error) {
    if (body?.view?.id && error?.data?.error !== "hash_conflict") await client.views.update({
      view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: buildChannelSettingsErrorView("Couldn't refresh connections, or this settings view expired. Reopen Settings and try again."),
    }).catch(() => {});
  }
}

// One Automations-page control, applied by the caller only after channelSettingsContext admitted
// the clicker. The authority is the one the agent's own schedule tools give any authorized user.
// The row is looked up among THIS channel's schedules, so an id from another channel (or a row
// deleted since the page was drawn) is refused rather than touched. Returns the page notice.
export async function applyAutomationAction({ channelId, slug, actorId, actionId, command = {} }) {
  const id = String(command.id || "");
  const sched = listForChannel(channelId).find((row) => row.id === id);
  if (!sched) throw new Error("That automation no longer exists in this channel. Reopen Settings to see the current list.");
  const title = escapeMrkdwn(String(sched.description || sched.loopReason || sched.prompt || id).slice(0, 80));
  if (actionId === CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID) {
    deleteSchedule(id, channelId);
    await logEvent("schedule_deleted", { channel: channelId, slug, schedule: id, author: actorId, via: "slack_settings" });
    return `🗑️ Removed *${title}*.`;
  }
  if (actionId !== CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID) throw new Error("This channel settings control expired. Open Settings again from a recent reply.");
  if (sched.loop || sched.once || sched.runAt) throw new Error("Only recurring schedules can be paused. Delete this one instead.");
  const enable = command.enabled === true;
  if (enable && !sched.enabled) {
    const max = getScheduleMaxPerChannel();
    if (countEnabledForChannel(channelId) >= max) throw new Error(`This channel already has ${max} enabled schedules (the limit). Pause or delete one first.`);
  }
  updateSchedule(id, { enabled: enable });
  await logEvent("schedule_updated", { channel: channelId, slug, schedule: id, enabled: enable, author: actorId, via: "slack_settings" });
  return `${enable ? "▶️ Resumed" : "⏸️ Paused"} *${title}*.`;
}

// Membership is a live Slack request. Re-read both channel policy and global roles AFTER it
// resolves, so revocation during that request cannot authorize a VPN mutation.
export async function channelVpnSettingsContext(client, state, userId, { manage = false } = {}) {
  if (!userId || state.ownerId !== userId) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
  await channelSettingsContext(client, { channelId: state.channelId, userId, expectedSlug: state.slug, verifyMembership: true });
  const fresh = await channelSettingsContext(client, { channelId: state.channelId, userId, expectedSlug: state.slug });
  if (manage && !canManage(fresh.meta, { authorId: userId, isAdminUser: fresh.userIsAdmin, isApprovedUser: fresh.userIsApproved })) {
    throw new Error("Only admins and current channel managers can turn the VPN on or off.");
  }
  return fresh;
}

// Never spend a Slack trigger's lifetime on service subprocesses. Render first, then hydrate;
// the returned view hash prevents a slow status response overwriting a newer tab selection.
export async function hydrateChannelVpnSettings(client, view, state, {
  status = getChannelVpnStatus, context = channelVpnSettingsContext, rootView = settingsRootView,
} = {}) {
  try {
    await context(client, state, state.ownerId);
    const vpn = await status(state.channelId);
    const { entry, meta, userIsAdmin } = await context(client, state, state.ownerId);
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}),
      view: await rootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { vpn }),
    });
  } catch (error) {
    // Hash conflicts mean the user already moved on; do not replace that newer view.
    if (error?.data?.error === "hash_conflict") return;
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}),
      view: buildChannelSettingsErrorView(error.message || "Couldn't read VPN status. Reopen Settings and try again."),
    }).catch(() => {});
  }
}

export async function handleChannelVpnSettingsAction({ ack, body, action, client }, {
  status = getChannelVpnStatus, setEnabled = setChannelVpnEnabled,
  context = channelVpnSettingsContext, rootView = settingsRootView,
} = {}) {
  await ack();
  try {
    if (body?.view?.callback_id !== "cg_channel_settings_modal") throw new Error(SETTINGS_PURPOSE.expired);
    const state = parseSettingsMetadata(body.view.private_metadata);
    const userId = body?.user?.id;
    if (!userId || state.ownerId !== userId) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
    const command = parseChannelSettingsActionValue(action?.value);
    assertVpnActionBinding(state, command, action?.action_id);
    const manage = action.action_id === CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID;
    await context(client, state, userId, { manage });
    const vpn = manage
      ? await setEnabled(state.channelId, command.enabled, { actor: userId, source: "slack_settings", authorize: async () => {
        await context(client, state, userId, { manage: true });
        return true;
      } })
      : await status(state.channelId);
    const { entry, meta, userIsAdmin } = await context(client, state, userId);
    await client.views.update({ view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: await rootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { vpn }),
    });
  } catch (error) {
    if (body?.view?.id && error?.data?.error !== "hash_conflict") await client.views.update({
      view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: buildChannelSettingsErrorView(error.message || "Couldn't change the VPN. Reopen Settings to check its status."),
    }).catch(() => {});
  }
}

async function openChannelSettings(client, triggerId, { channelId, userId, threadTs = "", tab = "agent" } = {}) {
  const { entry, meta, userIsAdmin } = await channelSettingsContext(client, {
    channelId,
    userId,
    verifyMembership: true,
  });
  const state = { channelId, slug: entry.slug, threadTs, ownerId: userId, tab };
  const opened = await client.views.open({
    trigger_id: triggerId,
    view: await settingsRootView(entry, meta, state, userIsAdmin, { tab }),
  });
  // Only a provisioned service needs the status helper; every other conversation already rendered
  // its final "Not configured" row, so opening Settings costs no subprocess and no second update.
  if (tab === "agent" && channelVpnConfigured(meta) && opened.view?.id) await hydrateChannelVpnSettings(client, opened.view, state);
  await hydrateComposioSettings(client, opened.view, state);
  await logEvent("channel_settings_opened", { channel: channelId, author: userId, slug: entry.slug });
}

async function updateFileExplorerView(client, body, view) {
  await client.views.update({ view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}), view });
}

function fileExplorerViewOptions({ state, entry, mayEdit, notice = "" }) {
  const baseUrl = getPublicUrl();
  return {
    channelName: entry.name,
    notice,
    canUpload: mayEdit,
    ...(mayEdit && baseUrl
      ? {
          browserUploadUrl: createFileUploadGrantUrl({
            baseUrl,
            channelId: state.channelId,
            slug: entry.slug,
            ownerId: state.ownerId,
            relative: state.relative,
            threadTs: state.threadTs,
          }),
        }
      : {}),
  };
}

function filePreviewOptions({ state, entry, mayEdit, notice = "" }) {
  const baseUrl = getPublicUrl();
  return {
    notice,
    canEdit: mayEdit,
    ...(baseUrl
      ? {
          createDownloadUrl: ({ relative }) => createFileDownloadGrantUrl({
            baseUrl,
            channelId: state.channelId,
            slug: entry.slug,
            ownerId: state.ownerId,
            relative,
            threadTs: state.threadTs,
          }),
        }
      : {}),
    ...(mayEdit && baseUrl
      ? {
          browserEditLimits: { maxChars: BROWSER_EDIT_MAX_CHARS, maxBytes: BROWSER_EDIT_MAX_BYTES, label: "Browser editing" },
          createEditUrl: ({ relative, expectedHash }) => createFileEditorGrantUrl({
            baseUrl,
            channelId: state.channelId,
            slug: entry.slug,
            ownerId: state.ownerId,
            relative,
            expectedHash,
            threadTs: state.threadTs,
          }),
        }
      : {}),
  };
}

function fileExplorerErrorView(message) {
  return {
    type: "modal",
    callback_id: "cg_channel_files_modal",
    title: { type: "plain_text", text: "Channel files" },
    close: { type: "plain_text", text: "Close" },
    blocks: [{ type: "section", text: { type: "mrkdwn", text: `⚠️ ${String(message || "Couldn't browse files.").slice(0, 2800)}` } }],
  };
}

// Create + start a Socket Mode app with the given config. Returns { app, botUserId, user, team }.
// Throws if tokens are missing or auth fails (the caller/manager surfaces the error).
export async function startSlack({ botToken, appToken, signingSecret } = {}) {
  if (!botToken || !appToken || !signingSecret) {
    throw new Error("missing Slack tokens (bot, app-level, signing secret all required)");
  }

  const app = new App({
    token: botToken,
    appToken,
    signingSecret,
    socketMode: true,
    logLevel: LogLevel.INFO,
  });

  settingsClient = app.client;
  interactiveClient = createInteractiveSlackClient(botToken);
  // Swallow async Bolt/socket errors into a log line instead of an unhandled rejection.
  app.error(async (err) => {
    console.error("[slack] app error:", err?.message || err);
  });

  // From here, any failure must tear the app down so no lingering socket client emits an
  // unhandled error later (a bad token must never crash the daemon).
  const finish = await connectAndWire(app).catch(async (err) => {
    try {
      await app.stop();
    } catch {
      /* never started / already stopped */
    }
    throw err;
  });
  return finish;
}

// Compare the installed app's live bot scopes to the manifest; on a newly-appeared gap, warn in
// the log and DM every admin the exact scopes to add. Best-effort and self-throttling.
async function verifyScopes(client) {
  const { botToken } = resolveSlackConfig();
  const { ok, missing, required, error } = await checkBotScopes(botToken);
  if (!ok) {
    console.warn(`[slack] scope check skipped: ${error}`);
    return;
  }
  const notify = shouldNotify(missing); // always records the current set (incl. the "all present" state)
  if (!missing.length) {
    console.log(`[slack] scope check: all ${required.length} bot scopes granted`);
    return;
  }
  console.warn(`[slack] ⚠️ missing bot scopes: ${missing.join(", ")} — add them to the app and reinstall`);
  await logEvent("scope_check_missing", { missing: missing.join(",") });
  if (notify) await notifyAdminsScopes(client, missing);
}

// DM every admin the "add these scopes + reinstall" message. Needs `im:write` to open the DM;
// if that itself is the missing scope the DM just fails (logged) and the console warning stands.
async function notifyAdminsScopes(client, missing) {
  const text = formatScopeWarning(missing);
  const users = await getUsers();
  const admins = Object.entries(users)
    .filter(([, u]) => u?.isAdmin)
    .map(([id]) => id);
  let sent = 0;
  for (const id of admins) {
    try {
      const open = await client.conversations.open({ users: id });
      const dm = open?.channel?.id;
      if (dm) {
        await client.chat.postMessage({ channel: dm, text });
        sent++;
      }
    } catch (e) {
      console.warn(`[slack] couldn't DM admin ${id} about missing scopes: ${e.message}`);
    }
  }
  await logEvent("scope_check_notified", { admins: sent, missing: missing.join(",") });
}

// A reply footer belongs to the requester who caused that reply, but current gateway admins
// can open every shared menu control. Everyone else remains bound to their own controls.
// An automation post's menu is unbound (no owner): it opens for whoever clicks, under that
// clicker's own live authorization (footer.js explains the binding).
export function canOpenMenuButton({ ownerId = "", clickerId = "", clickerIsAdmin = false } = {}) {
  return Boolean(clickerId && (!ownerId || clickerId === ownerId || clickerIsAdmin));
}

// Always open a new view as the actual clicker. Admin access to someone else's shared button
// must never turn its original requester into the owner of personal settings or credentials.
export async function openChannelMenuControl({ body, command, client, kind, interactive = interactiveClient }) {
  const clicker = body?.user?.id;
  const channelId = body?.channel?.id || body?.container?.channel_id;
  const open = { files: openFileExplorer, variables: openSecretsManager, settings: openChannelSettings }[kind];
  const clickerIsAdmin = clicker && command.u && command.u !== clicker ? await isAdmin(clicker) : false;
  if (!open || !command.c || (channelId && command.c !== channelId) || !body?.trigger_id
    || !canOpenMenuButton({ ownerId: command.u, clickerId: clicker, clickerIsAdmin })) {
    throw new Error("This menu button isn't for you. Open your own with `/menu`.");
  }
  // Recheck membership on every shared message button, just as on later modal interactions. The
  // check and the open both run on the interactive client (see createInteractiveSlackClient).
  await open(interactive || client, body.trigger_id, { channelId: command.c, userId: clicker, threadTs: command.t || "",
    file: command.o === "open_file" ? command.p || "" : "", verifyMembership: true });
}

// Slack does not infer the source thread for an ephemeral posted from a Block Kit action. Carry
// the thread encoded into the button (falling back to the action's message envelope) explicitly.
// A Slack Web API error's message is only its code ("An API error occurred: invalid_arguments");
// the schema path and reason ride in response_metadata.messages. One line with both.
export function slackErrorText(error, fallback = "Something went wrong.") {
  const base = String(error?.message || fallback);
  const messages = error?.data?.response_metadata?.messages;
  if (!Array.isArray(messages) || !messages.length) return base;
  return `${base} — ${messages.map((m) => String(m)).join("; ")}`.slice(0, 1500);
}

export function fileButtonNoticePayload(body, command, clicker, text) {
  const channel = body?.channel?.id || command?.c || "";
  const threadTs = command?.t || body?.message?.thread_ts || body?.message?.ts || "";
  return {
    channel,
    user: clicker,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text,
  };
}

async function connectAndWire(app) {
  const auth = await app.client.auth.test();
  const botUserId = auth.user_id;
  // The bot id Slack stamps on this bot's posts: the only proof of authorship on a request
  // posted under a person's name, which comes back without a `user`.
  rememberSlackBot(auth);
  const teamId = auth.team_id; // needed as recipient_team_id when streaming outside a DM
  // Agent split-view context is intentionally process-local, expiring, and keyed by BOTH
  // workspace + human user. It is only ever read by that same user's message.im event.
  const activeAppContexts = createAppContextStore();
  process.env.CG_SLACK_TEAM_ID = teamId || "";
  console.log(`[slack] connected as @${auth.user} (${botUserId}) in ${auth.team}`);

  // Verify the installed app still holds every bot scope the current build needs (runs on every
  // boot, so it also fires right after an `update_gateway` restart). Best-effort — never blocks
  // the connection. DMs admins once per change in the missing set so upgrades that add a scope
  // surface a clear "add these + reinstall" nudge without spamming on routine restarts.
  await verifyScopes(app.client).catch((e) => console.warn(`[slack] scope check error: ${e.message}`));

  // Warm the workspace user directory (name → id) so "@Display Name" in a reply becomes a real
  // <@UID> mention with no id lookup at generation time. Background — never blocks the connection.
  refreshDirectory(app.client).catch(() => {});

  // Expose this connection's client to the approval flow + register the approval button handlers.
  setApprovalClient(app.client);
  const handleFileExplorerAction = async ({ ack, body, action, client }) => {
    await ack();
    const clicker = body?.user?.id;
    const command = parseFileActionValue(action?.value);
    try {
      if (command.o === "open" || command.o === "open_file") {
        await openChannelMenuControl({ body, command, client, kind: "files" });
        return;
      }
      const state = parseExplorerMetadata(body?.view?.private_metadata);
      if (!clicker || state.ownerId !== clicker) throw new Error("This file explorer isn't yours. Open your own with the 📂 button on a reply.");
      const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
        channelId: state.channelId,
        userId: clicker,
        expectedSlug: state.slug,
        verifyMembership: true,
      });
      const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
      let view;
      if (command.o === "directory") {
        const nextState = { ...state, relative: command.p || "", page: 0 };
        view = await buildFilesView(root, nextState, fileExplorerViewOptions({ state: nextState, entry, mayEdit }));
      } else if (command.o === "page") {
        const nextState = { ...state, page: Math.max(0, Number(command.g) || 0) };
        view = await buildFilesView(root, nextState, fileExplorerViewOptions({ state: nextState, entry, mayEdit }));
      } else if (command.o === "browser_upload") {
        if (!mayEdit) throw new Error("Uploading is no longer enabled for you in this channel mode.");
        return; // Slack opens the URL; the browser route repeats every authorization check.
      } else if (command.o === "new_file") {
        if (!mayEdit) throw new Error("Creating files is available only in Worker or Auto mode. Full mode requires an admin.");
        if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for file creation. Reopen Files and try again.");
        await client.views.push({ trigger_id: body.trigger_id, view: buildNewFileView(state) });
        return;
      } else if (command.o === "new_folder") {
        if (!mayEdit) throw new Error("Creating folders is available only in Worker or Auto mode. Full mode requires an admin.");
        if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for folder creation. Reopen Files and try again.");
        await client.views.push({ trigger_id: body.trigger_id, view: buildNewFolderView(state) });
        return;
      } else if (command.o === "preview") {
        view = await buildFilePreviewView(root, state, command.p || "", filePreviewOptions({ state, entry, mayEdit }));
      } else if (command.o === "share") {
        const file = await resolveVisiblePath(root, command.p || "", { kind: "file" });
        const name = path.basename(file.relative);
        await uploadLocalFile({
          filePath: file.path,
          rootPath: file.rootReal, // re-proved through /proc/self/fd at open time (symlink-swap race)
          filename: name,
          title: name,
          channelId: state.channelId,
          threadTs: state.threadTs,
          comment: `Shared from this channel's workspace by <@${clicker}>.`,
        });
        await logEvent("channel_file_shared", {
          channel: state.channelId,
          author: clicker,
          slug: entry.slug,
          file: file.relative,
          bytes: file.stat.size,
        });
        view = await buildFilePreviewView(root, state, file.relative, filePreviewOptions({
          state,
          entry,
          mayEdit,
          notice: `✅ Shared ${name} ${state.threadTs ? "in this thread" : "in the channel"}.`,
        }));
      } else if (command.o === "send_dm") {
        const file = await resolveVisiblePath(root, command.p || "", { kind: "file" });
        const name = path.basename(file.relative);
        const opened = await client.conversations.open({ users: clicker });
        const dmChannelId = opened?.channel?.id;
        if (!dmChannelId) throw new Error("Slack couldn't open your DM with the bot.");
        await uploadLocalFile({
          filePath: file.path,
          rootPath: file.rootReal,
          filename: name,
          title: name,
          channelId: dmChannelId,
          comment: `Private copy of ${name} from <#${state.channelId}>.`,
        });
        await logEvent("channel_file_sent_to_user", {
          channel: state.channelId,
          author: clicker,
          slug: entry.slug,
          file: file.relative,
          bytes: file.stat.size,
        });
        view = await buildFilePreviewView(root, state, file.relative, filePreviewOptions({
          state,
          entry,
          mayEdit,
          notice: `✅ Sent the complete ${name} file to your Slack DM.`,
        }));
      } else if (command.o === "browser_download") {
        return; // Slack opens the URL; the browser route repeats every authorization check.
      } else if (command.o === "browser_edit") {
        if (!mayEdit) throw new Error("Editing is no longer enabled for you in this channel mode.");
        return; // Slack opens the button URL; the browser route repeats every security check.
      } else if (command.o === "edit") {
        if (!mayEdit) throw new Error("Editing is available only in Worker or Auto mode. Full mode requires an admin.");
        if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for the editor. Reopen the preview and try again.");
        await client.views.push({
          trigger_id: body.trigger_id,
          view: await buildFileEditView(root, state, command.p || ""),
        });
        return;
      } else {
        throw new Error("This file explorer control expired. Open it again with the 📂 button on a reply.");
      }
      await updateFileExplorerView(client, body, view);
    } catch (e) {
      console.warn(`[slack] file explorer error: ${e.message}`);
      if (body?.view?.id) {
        await updateFileExplorerView(client, body, fileExplorerErrorView(e.message)).catch(() => {});
      } else if ((body?.channel?.id || command?.c) && clicker) {
        await client.chat.postEphemeral(fileButtonNoticePayload(body, command, clicker, e.message)).catch(() => {});
      }
    }
  };
  app.action(FILES_ACTION_PATTERN, handleFileExplorerAction);
  app.shortcut(FILES_SHORTCUT_ID, async ({ ack, body, client }) => {
    await ack();
    const channelId = body?.channel?.id;
    const userId = body?.user?.id;
    const threadTs = body?.message?.thread_ts || body?.message?.ts || "";
    try {
      if (!channelId || !userId || !body?.trigger_id) throw new Error("Slack didn't provide a channel for this shortcut.");
      await openFileExplorer(client, body.trigger_id, { channelId, userId, threadTs });
    } catch (e) {
      console.warn(`[slack] file explorer shortcut error: ${e.message}`);
      if (channelId && userId) await client.chat.postEphemeral({ channel: channelId, user: userId, ...(threadTs ? { thread_ts: threadTs } : {}), text: e.message }).catch(() => {});
    }
  });
  app.action(SECRETS_ACTION_PATTERN, handleSecretsAction);
  app.shortcut(SECRETS_SHORTCUT_ID, async ({ ack, body, client }) => {
    await ack();
    const channelId = body?.channel?.id;
    const userId = body?.user?.id;
    try {
      if (!channelId || !userId || !body?.trigger_id) throw new Error("Slack didn't provide a channel for this shortcut.");
      await openSecretsManager(client, body.trigger_id, { channelId, userId, threadTs: body?.message?.thread_ts || body?.message?.ts || "" });
    } catch (e) {
      console.warn(`[slack] secrets shortcut error: ${e.message}`);
      if (channelId && userId) await client.chat.postEphemeral({ channel: channelId, user: userId, text: e.message }).catch(() => {});
    }
  });

  const handleChannelSettingsAction = async ({ ack, body, action, client }) => {
    if (action?.action_id === COMPOSIO_INVENTORY_ACTION_ID) {
      await handleComposioSettingsAction({ ack, body, action, client });
      return;
    }
    if ([CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_VPN_REFRESH_ACTION_ID].includes(action?.action_id)) {
      await handleChannelVpnSettingsAction({ ack, body, action, client });
      return;
    }
    if ([CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID].includes(action?.action_id)) {
      await handleCustomMcpSettingsAction({ ack, body, action, client });
      return;
    }
    await ack();
    const clicker = body?.user?.id;
    const command = settingsCommand(action);
    const actionId = String(action?.action_id || "");
    try {
      if (command.o === "open") {
        await openChannelMenuControl({ body, command, client, kind: "settings" });
        return;
      }

      const isEditorAction = actionId.startsWith(CHANNEL_SETTINGS_CLOUD_ENGINE_PREFIX)
        || actionId.startsWith(CHANNEL_SETTINGS_CLOUD_TOGGLE_PREFIX)
        || actionId.startsWith(CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX)
        || actionId.startsWith(CHANNEL_SETTINGS_SKILL_TOGGLE_PREFIX)
        || actionId.startsWith(CHANNEL_SETTINGS_SKILL_PAGE_PREFIX);
      const state = isEditorAction
        ? parseEditorMetadata(body?.view?.private_metadata)
        : parseSettingsMetadata(body?.view?.private_metadata);
      if (!clicker || state.ownerId !== clicker) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
      let { entry, meta, userIsAdmin, userIsApproved } = await channelSettingsContext(client, {
        channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
        cloudMcp: actionId.startsWith("cg_channel_settings_cloud_"),
      });
      // The same check for a write the settings layer makes, right before it stores: a clicker
      // who left the conversation while the click was being handled changes nothing.
      const admitClicker = settingsClickAdmission(async () => {
        await channelSettingsContext(client, { channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true });
      });
      // The hash guards against replacing a view the user has already moved past. The runtime
      // dropdowns opt out: picking engine then model in quick succession makes the second click
      // carry the hash from before the first repaint, and each repaint is rebuilt from the store
      // anyway — so honoring the hash there turns an ordinary second pick into an error card.
      const updateCurrent = (view, { guardHash = true } = {}) => client.views.update({
        view_id: body.view.id,
        ...(guardHash && body.view.hash ? { hash: body.view.hash } : {}),
        view,
      });
      const requireTrigger = () => {
        if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for this editor. Reopen Settings and try again.");
        return body.trigger_id;
      };

      if (command.o === "tab") {
        const tab = String(command.p || "agent");
        // A page change closes any open form or pending confirmation.
        const updated = await updateCurrent(await settingsRootView(entry, meta, { ...state, tab, form: "", confirm: "", memberFocus: "", composioPage: 0 }, userIsAdmin), { guardHash: false });
        if (normalizeSettingsTab(tab) === "agent" && channelVpnConfigured(meta) && updated.view?.id) {
          await hydrateChannelVpnSettings(client, updated.view, { ...state, tab });
        }
        await hydrateComposioSettings(client, updated?.view, { ...state, tab: normalizeSettingsTab(tab), form: "", composioPage: 0 });
        return;
      }

      // ── Redesigned pages (2026-10) ──────────────────────────────────────────────────────────
      const ctx = { entry, meta, clicker, userIsAdmin, userIsApproved };
      const repaint = async (next = {}, { notice = "" } = {}) => {
        const nextState = { ...state, ...next.state };
        const updated = await updateCurrent(await settingsRootView(entry, next.meta || meta, nextState, userIsAdmin, { notice }), { guardHash: false });
        await hydrateComposioSettings(client, updated?.view, nextState);
        return updated;
      };

      if (actionId === CHANNEL_SETTINGS_FORM_OPEN_ACTION_ID) {
        assertSettingsFormAllowed(command.f, ctx);
        await repaint({ state: { form: String(command.f), confirm: "" } });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_FORM_CANCEL_ACTION_ID || actionId === CHANNEL_SETTINGS_CONFIRM_CANCEL_ACTION_ID) {
        await repaint({ state: { form: "", confirm: "" } });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_FORM_REMOVE_ACTION_ID) {
        const notice = await removeSettingsForm(String(command.f || ""), ctx);
        await repaint({ meta: await getChannelMeta(entry.slug), state: { form: "", confirm: "" } }, { notice });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_VAR_MENU_ACTION_ID) {
        const result = await applyVariableMenu(parseChannelSettingsActionValue(action?.selected_option?.value), ctx);
        await repaint({ meta: await getChannelMeta(entry.slug), state: { form: result.form || "", confirm: result.confirm || "" } }, { notice: result.notice || "" });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_CONFIRM_ACTION_ID) {
        if (!state.confirm || command.x !== state.confirm) throw new Error("This confirmation expired. Open Settings again.");
        const notice = await applySettingsConfirm(state.confirm, ctx);
        await repaint({ meta: await getChannelMeta(entry.slug), state: { form: "", confirm: "" } }, { notice });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_API_TOKEN_REVOKE_ACTION_ID) {
        const notice = await revokeSettingsApiToken(command.id, ctx)
          .catch((error) => { if (error instanceof ApiTokenError) return `⚠️ ${error.message}`; throw error; });
        await repaint({ state: { tab: "api", form: "", confirm: "" } }, { notice });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_SCHEDULE_MENU_ACTION_ID) {
        const choice = parseChannelSettingsActionValue(action?.selected_option?.value);
        if (choice.a === "delete") {
          await repaint({ state: { confirm: `sched-rm:${String(choice.id || "")}`, form: "" } });
          return;
        }
        const notice = await applyAutomationAction({ channelId: state.channelId, slug: entry.slug, actorId: clicker, actionId: CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID, command: { id: choice.id, enabled: Boolean(choice.e) } });
        await repaint({}, { notice });
        return;
      }
      // Access page navigation: a page of members, or the one member a search picked.
      if (actionId === CHANNEL_SETTINGS_MEMBER_CLEAR_ACTION_ID) {
        await repaint({ state: { tab: "access", memberFocus: "" } });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_MEMBER_FIND_ACTION_ID) {
        const picked = String(action?.selected_user || "");
        await repaint({ state: { tab: "access", memberFocus: /^[UW][A-Z0-9]+$/.test(picked) ? picked : "" } });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_MEMBER_ACTION_ID) {
        const memberId = String(action?.block_id || "").slice(ACCESS_MEMBER_BLOCK_PREFIX.length);
        if (!/^[UW][A-Z0-9]+$/.test(memberId)) throw new Error("This member row expired. Open Settings again.");
        const picked = new Set((action?.selected_options || []).map((entry) => entry.value));
        const [memberIsAdmin, memberIsApproved] = await Promise.all([isAdmin(memberId), isApproved(memberId)]);
        const named = manageAccessOf(meta) === "custom";
        const form = memberAccessForm(meta, memberId, { use: picked.has("use"), ...(named ? { manage: picked.has("manage") } : {}) }, { isAdminUser: memberIsAdmin, isApprovedUser: memberIsApproved });
        const saved = await saveAccessSettings(client, state, clicker, form);
        await updateCurrent(await settingsRootView(saved.entry, saved.saved, { ...state, tab: "access" }, saved.userIsAdmin, {
          notice: `✅ <@${memberId}> ${picked.has("use") ? "can use the agent here" : "can't use the agent here"}${named ? (picked.has("manage") ? " and manages it" : "") : ""}.`,
        }), { guardHash: false });
        return;
      }
      if (actionId.startsWith(CHANNEL_SETTINGS_CLOUD_SELECT_PREFIX)) {
        // Admin-only: channelSettingsContext enforced it for every cg_channel_settings_cloud_ id.
        const choice = connectionListChoice(meta, actionId.slice(CHANNEL_SETTINGS_CLOUD_SELECT_PREFIX.length)) || oneConnectionList();
        const field = choice.field;
        const items = await cloudManagerItems(meta, choice.id);
        const picked = (action?.selected_options || []).map((entry) => String(entry.value));
        const { added, removed } = pickerDiff(items.filter((item) => item.direct).map((item) => item.key), picked);
        let next = Array.isArray(meta[field]) ? meta[field] : [];
        for (const key of removed) next = listAfterToggle(next, choice, key, { activate: false });
        const selections = [];
        for (const key of added) {
          const item = items.find((row) => row.key === key);
          const selection = item?.selectable ? item.selection : null;
          if (!selection) throw new Error(`${item?.name || key} can't be enabled: ${item?.admissionReason || "it is no longer in the host catalog"}.`);
          selections.push(selection);
          next = listAfterToggle(next, choice, key, { activate: true, selection });
        }
        await assertNewConnectionSelections(choice, selections, [], { channelId: choice.engine ? meta.channelId : "" });
        meta = await patchAuditedChannelSettings(entry, clicker, { [field]: next });
        await ensureChannelFolder(entry.slug, effectiveMeta(meta));
        await logEvent("channel_cloud_mcp_updated", { channel: state.channelId, slug: entry.slug, list: choice.id, added, removed, author: clicker });
        await repaint({ meta }, { notice: `✅ ${choice.label} saved.` });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_SKILLS_SELECT_ACTION_ID) {
        const picked = (action?.selected_options || []).map((entry) => String(entry.value));
        meta = (await detachDmTemplateForSkills(entry, clicker, "slack-settings")) || meta;
        const { added, removed } = await applyChannelSkillSelection(entry.slug, meta, picked, { userId: clicker, userIsAdmin });
        meta = await getChannelMeta(entry.slug);
        await ensureChannelFolder(entry.slug, effectiveMeta(meta));
        if (added.length) await logEvent("skill_granted", { channel: state.channelId, slug: entry.slug, skills: added, author: clicker });
        if (removed.length) await logEvent("skill_revoked", { channel: state.channelId, slug: entry.slug, skills: removed, author: clicker });
        await repaint({ meta }, { notice: [added.length ? `✅ Added ${added.map(inlineMcpName).join(", ")}` : "", removed.length ? `🗑️ Removed ${removed.map(inlineMcpName).join(", ")}` : ""].filter(Boolean).join(" · ") || "No change." });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_MY_SKILLS_SELECT_ACTION_ID) {
        const picked = (action?.selected_options || []).map((entry) => String(entry.value));
        const mine = sanitizeSkillGrantNames((await getUser(clicker))?.skills || []);
        const { added, removed } = pickerDiff(mine, picked);
        const allowed = new Set((await mySkillPicker(clicker, userIsAdmin)).options.map((option) => option.key.toLowerCase()));
        const refused = added.find((slug) => !allowed.has(slug.toLowerCase()));
        if (refused) throw new Error(`${refused} is not available to you.`);
        if (added.length) await grantSkillsToUser(clicker, added);
        if (removed.length) await revokeSkillsFromUser(clicker, removed);
        await logEvent("user_skills_updated", { user: clicker, added, removed });
        await repaint({}, { notice: "✅ Your skills are saved. They apply to the next run you start." });
        return;
      }
      if (actionId === CHANNEL_SETTINGS_DM_MODE_ACTION_ID || actionId === CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID) {
        meta = await applyDmPostureControl({ entry, meta, clicker, admission: admitClicker, actionId, action, view: body.view });
        await repaint({ meta }, { notice: "✅ Saved. Applies to the next turn." });
        return;
      }

      if (actionId === ACCESS_EDIT_ACTION_ID) {
        // Compatibility with a Settings view opened before the access controls moved onto the
        // page: repaint it, and the controls are simply there.
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { tab: "agent" }));
        return;
      }

      // One access control changed. Only the field that dispatched is taken from the payload; the
      // rest of the form is read back from the stored record, so a repainted neighbour can never
      // resubmit a stale value. saveAccessSettings still owns the whole guarantee — the membership
      // lock, live human-member validation for named users, and a management re-check at the write
      // boundary — exactly as it did when a submitted form called it.
      const accessField = accessFieldTarget(actionId);
      if (accessField) {
        const form = accessFieldForm(meta, accessField, action, { offered: offeredModeFlags(body.view) });
        const saved = await saveAccessSettings(client, state, clicker, form);
        // Mode and its options live on Agent; who may use and manage the channel on Access.
        const page = ["mode", "flags"].includes(accessField) ? "agent" : normalizeSettingsTab(state.tab) === "access" ? "access" : "agent";
        await updateCurrent(await settingsRootView(saved.entry, saved.saved, { ...state, tab: page }, saved.userIsAdmin, {
          tab: page,
          notice: `✅ Saved.${saved.note}`,
        }), { guardHash: false });
        return;
      }

      if (actionId.startsWith(CHANNEL_SETTINGS_MODE_PREFIX) || actionId.startsWith(CHANNEL_SETTINGS_OPTION_PREFIX)) {
        if (!meta.isDM) throw new Error("Channel mode controls live under Settings → General Settings → Access. Reopen Settings.");
        let change;
        if (actionId.startsWith(CHANNEL_SETTINGS_MODE_PREFIX)) {
          change = { mode: actionId.slice(CHANNEL_SETTINGS_MODE_PREFIX.length) };
        } else {
          const key = { auto: "autoMode", lean: "cleanMode" }[actionId.slice(CHANNEL_SETTINGS_OPTION_PREFIX.length)];
          if (!key || typeof command.enabled !== "boolean") throw new Error("Invalid mode option.");
          change = { [key]: command.enabled };
        }
        meta = await changePostureFromSettings(entry, clicker, admitClicker, change.mode !== undefined ? [{ key: POSTURE_MODE, value: change.mode }]
          : Object.entries(change).map(([field, value]) => ({ key: field === "autoMode" ? POSTURE_AUTO : POSTURE_LEAN, value })));
        await updateCurrent(await settingsRootView(entry, meta, state, userIsAdmin, { notice: "Mode updated. Applies to the next turn." }));
        return;
      }

      if (actionId === CHANNEL_SETTINGS_RUNTIME_EDIT_ACTION_ID) {
        // Compatibility with Settings views opened before the inline engine/model dropdowns shipped.
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { tab: "agent" }));
        return;
      }

      if (actionId === CHANNEL_SETTINGS_HARNESSES_ACTION_ID) {
        if (!(await isAdmin(clicker))) throw new Error("Only organization admins can approve channel harnesses.");
        const value = readHarnessSelection(action, meta);
        meta = await changePostureFromSettings(entry, clicker, admitClicker, [{ key: POLICY_APPROVED_HARNESSES, value: value == null ? "all" : value }]);
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, {
          tab: "agent", notice: "Approved harnesses saved. Applies to future engine launches, including fallback.",
        }), { guardHash: false });
        return;
      }

      const runtimeTarget = runtimeSelectTarget(actionId);
      if (runtimeTarget) {
        const { scope, field } = runtimeTarget;
        const value = String(action?.selected_option?.value || SETTINGS_DEFAULT_VALUE);
        // "If it fails, also use" is a multi-select: every dispatch carries the whole list.
        const also = (action?.selected_options || []).map((entry) => String(entry?.value || "")).filter(Boolean);
        let notice;
        if (scope === "channel") {
          ({ meta, notice } = await applyChannelRuntimeSelection({ entry, meta, state, actorId: clicker, field, value, also, admission: admitClicker }));
        } else {
          notice = await applyThreadRuntimeSelection({ entry, meta, state, actorId: clicker, field, value, also, admission: admitClicker });
        }
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { tab: "agent", notice }), { guardHash: false });
        return;
      }

      if (actionId === CHANNEL_SETTINGS_THREAD_RESET_ACTION_ID) {
        await clearThreadRuntimeSelection({ entry, meta, state, actorId: clicker, admission: admitClicker });
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, {
          tab: "agent",
          notice: "🗑️ Cleared this thread's pins. It follows the channel default again.",
        }), { guardHash: false });
        return;
      }

      // The pre-form connections editor and its clear buttons are no longer rendered; a view left
      // open from before still reaches them, so they ask the same rule as the inline forms.
      if ([CHANNEL_SETTINGS_CONNECTIONS_EDIT_ACTION_ID, CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID, CHANNEL_SETTINGS_CLEAR_MAKE_ACTION_ID].includes(actionId)) {
        assertCanManageChannelConnections(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
      }

      if (actionId === CHANNEL_SETTINGS_CONNECTIONS_EDIT_ACTION_ID) {
        await client.views.push({
          trigger_id: requireTrigger(),
          view: buildConnectionsEditorView(channelSettingsSnapshot(meta).connections, state, { channelName: entry.name }),
        });
        return;
      }

      if ([CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID, CHANNEL_SETTINGS_CLEAR_MAKE_ACTION_ID].includes(actionId)) {
        const patch = actionId === CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID
          ? { composioToken: "" }
          : { makeToolboxUrl: "", makeToolboxKey: "" };
        meta = await patchAuditedChannelSettings(entry, clicker, patch);
        const connection = actionId === CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID ? "Composio token" : "Make MCP connection";
        await logEvent("channel_connection_removed", { channel: state.channelId, slug: entry.slug, connection, author: clicker });
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "mcp" }, userIsAdmin, { tab: "mcp", notice: `🗑️ Removed the channel's ${connection}.` }));
        return;
      }

      if (actionId === CHANNEL_SETTINGS_CLOUD_MANAGE_ACTION_ID) {
        const engine = oneConnectionList().id;
        const engineLabels = Object.fromEntries(connectionListChoices(meta).map((choice) => [choice.id, choice.label]));
        const loading = await client.views.push({
          trigger_id: requireTrigger(),
          view: buildCatalogManagerView([], state, { kind: "cloud", engines: cloudEngineChoices(meta), engineLabels, channelName: entry.name, engine, notice: "Loading the live MCP catalog…" }),
        });
        const loadingViewId = loading?.view?.id;
        if (!loadingViewId) throw new Error("Slack couldn't open the Cloud MCP manager. Reopen Settings and try again.");
        const items = await cloudManagerItems(meta, engine);
        await client.views.update({
          view_id: loadingViewId,
          view: buildCatalogManagerView(items, state, { kind: "cloud", engines: cloudEngineChoices(meta), engineLabels, channelName: entry.name, engine }),
        });
        return;
      }

      if (actionId.startsWith(CHANNEL_SETTINGS_CLOUD_ENGINE_PREFIX) || actionId.startsWith(CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX)) {
        const engine = (connectionListChoice(meta, command.e) || oneConnectionList()).id;
        const engineLabels = Object.fromEntries(connectionListChoices(meta).map((choice) => [choice.id, choice.label]));
        const page = actionId.startsWith(CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX) ? Number(command.p) || 0 : 0;
        const items = await cloudManagerItems(meta, engine);
        await updateCurrent(buildCatalogManagerView(items, state, { kind: "cloud", engines: cloudEngineChoices(meta), engineLabels, channelName: entry.name, engine, page }));
        return;
      }

      if (actionId.startsWith(CHANNEL_SETTINGS_CLOUD_TOGGLE_PREFIX)) {
        const choice = connectionListChoice(meta, command.e) || oneConnectionList();
        const engine = choice.id;
        const field = choice.field;
        const key = String(command.k || "");
        const activate = Boolean(command.a);
        let selection = null;
        if (activate) {
          // What selecting stores is re-read from the live catalog now, never from the button.
          const row = (await cloudManagerItems(meta, engine)).find((item) => item.key === key);
          selection = row?.selectable ? row.selection : null;
          if (!selection) throw new Error(`That MCP capability can't be selected${row?.admissionReason ? `: it ${row.admissionReason}` : ""}. Refresh the catalog or repair its host definition.`);
          await assertNewConnectionSelections(choice, [selection], [], { channelId: choice.engine ? meta.channelId : "" });
        }
        meta = await patchAuditedChannelSettings(entry, clicker, (current) => {
          return { [field]: listAfterToggle(current[field], choice, key, { activate, selection }) };
        });
        const items = await cloudManagerItems(meta, engine);
        const name = items.find((item) => item.key === key)?.name || key;
        const engineLabels = Object.fromEntries(connectionListChoices(meta).map((item) => [item.id, item.label]));
        await updateCurrent(buildCatalogManagerView(items, state, {
          kind: "cloud", engines: cloudEngineChoices(meta), engineLabels, channelName: entry.name, engine, page: state.page,
          notice: `${activate ? "✅ Activated" : "🗑️ Deactivated"} *${name}* in ${choice.label}.`,
        }));
        return;
      }

      if (actionId === CHANNEL_SETTINGS_SKILLS_MANAGE_ACTION_ID || actionId.startsWith(CHANNEL_SETTINGS_SKILL_PAGE_PREFIX)) {
        const page = actionId.startsWith(CHANNEL_SETTINGS_SKILL_PAGE_PREFIX) ? Number(command.p) || 0 : 0;
        const items = skillManagerItems(meta, { userId: clicker, userIsAdmin });
        const view = buildCatalogManagerView(items, state, { kind: "skills", channelName: entry.name, page });
        if (actionId === CHANNEL_SETTINGS_SKILLS_MANAGE_ACTION_ID) await client.views.push({ trigger_id: requireTrigger(), view });
        else await updateCurrent(view);
        return;
      }

      if (actionId.startsWith(CHANNEL_SETTINGS_SKILL_TOGGLE_PREFIX)) {
        const key = String(command.k || "");
        const activate = Boolean(command.a);
        meta = (await detachDmTemplateForSkills(entry, clicker, "slack-settings")) || meta;
        if (activate) {
          const skill = listSkills({ viewer: userIsAdmin ? "*" : clicker }).find((item) => item.slug.toLowerCase() === key.toLowerCase());
          const active = new Set(channelSkillGrants(meta).map((item) => item.toLowerCase()));
          if (!skill || skill.visibility === "personal" || !canSeeSkill(skill, { userId: clicker, isAdmin: userIsAdmin, active: active.has(skill.slug.toLowerCase()) })) {
            throw new Error("That skill is no longer available to this channel.");
          }
          await grantSkillsToChannel(entry.slug, [skill.slug]);
        } else {
          await revokeSkillsFromChannel(entry.slug, [key], { deactivate: true });
        }
        meta = await getChannelMeta(entry.slug);
        await ensureChannelFolder(entry.slug, effectiveMeta(meta));
        await logEvent(activate ? "skill_granted" : "skill_revoked", { channel: state.channelId, slug: entry.slug, skills: [key], author: clicker });
        const items = skillManagerItems(meta, { userId: clicker, userIsAdmin });
        await updateCurrent(buildCatalogManagerView(items, state, {
          kind: "skills", channelName: entry.name, page: state.page,
          notice: `${activate ? "✅ Activated" : "🗑️ Deactivated"} *${key}*.`,
        }));
        return;
      }

      // One template picked in place, exactly like the runtime dropdowns: no second modal, and the
      // pick is saved before the page repaints. The value is read only from the select that
      // dispatched; everything else in the record is left alone.
      if (actionId === CHANNEL_SETTINGS_TEMPLATE_SELECT_ACTION_ID) {
        const picked = String(action?.selected_option?.value || SETTINGS_NONE_VALUE);
        const assigned = await assignTemplateToChannel(entry.slug, picked === SETTINGS_NONE_VALUE ? "" : picked);
        if (!assigned) throw new Error("That skill template is no longer available.");
        meta = await getChannelMeta(entry.slug);
        await ensureChannelFolder(entry.slug, effectiveMeta(meta));
        await logEvent("skill_template_assigned", { channel: state.channelId, slug: entry.slug, template: assigned.template?.slug || "none", author: clicker });
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "skills" }, userIsAdmin, {
          tab: "skills",
          notice: assigned.template
            ? `✅ This channel now follows the *${assigned.template.name}* skill template.`
            : "✅ The channel no longer follows a skill template.",
        }), { guardHash: false });
        return;
      }

      if (actionId === CHANNEL_SETTINGS_TEMPLATE_EDIT_ACTION_ID) {
        // Compatibility with a Settings view opened before the template dropdown moved onto the
        // page: repaint it, and the control is simply there.
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "skills" }, userIsAdmin, { tab: "skills" }));
        return;
      }

      if (actionId === CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID || actionId === CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID) {
        const notice = await applyAutomationAction({ channelId: state.channelId, slug: entry.slug, actorId: clicker, actionId, command });
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "schedules" }, userIsAdmin, { tab: "schedules", notice }), { guardHash: false });
        return;
      }

      if (actionId === CHANNEL_SETTINGS_SECRETS_MANAGE_ACTION_ID) {
        // Compatibility with Settings views opened before the inline Secrets controls shipped.
        await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin));
        return;
      }

      throw new Error("This channel settings control expired. Open Settings again from a recent reply.");
    } catch (e) {
      // A Slack API refusal names the offending block in response_metadata.messages; carry it
      // into the log and the notice, or "invalid_arguments" alone is undiagnosable from chat.
      const detail = slackErrorText(e);
      console.warn(`[slack] channel settings error: ${detail}`);
      if (body?.view?.id) {
        await client.views.update({
          view_id: body.view.id,
          ...(body.view.hash ? { hash: body.view.hash } : {}),
          view: buildChannelSettingsErrorView(detail),
        }).catch(() => {});
      } else if ((body?.channel?.id || command?.c) && clicker) {
        await client.chat.postEphemeral(fileButtonNoticePayload(body, command, clicker, detail)).catch(() => {});
      }
    }
  };
  app.action(CHANNEL_SETTINGS_ACTION_PATTERN, handleChannelSettingsAction);

  app.view(ACCESS_CALLBACK_ID, handleAccessSettingsSubmission);

  app.view(CHANNEL_SETTINGS_CONNECTIONS_CALLBACK_ID, async ({ ack, body, view, client }) => {
    const clicker = body?.user?.id;
    let state;
    let form;
    try {
      state = parseEditorMetadata(view?.private_metadata);
      if (!clicker || state.ownerId !== clicker || state.view !== "connections") throw new Error("This connection editor expired. Open Settings again.");
      form = readConnectionsForm(view);
    } catch (error) {
      await ack({ response_action: "errors", errors: { [CONNECTION_COMPOSIO_BLOCK_ID]: String(error.message).slice(0, 150) } });
      return;
    }
    try {
      const { entry, meta, userIsAdmin, userIsApproved } = await channelSettingsContext(client, {
        channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
      });
      assertCanManageChannelConnections(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
      const resolved = connectionSettingsPatch(meta, form);
      if (Object.keys(resolved.errors).length) {
        await ack({ response_action: "errors", errors: resolved.errors });
        return;
      }
      const { patch, changed } = resolved;
      const saved = await patchAuditedChannelSettings(entry, clicker, patch);
      await logEvent("channel_connections_updated", { channel: state.channelId, slug: entry.slug, connections: changed, author: clicker });
      await ack({
        response_action: "update",
        view: await settingsRootView(entry, saved, { ...state, tab: "mcp" }, userIsAdmin, {
          tab: "mcp",
          notice: changed.length ? `✅ Updated connection settings: ${changed.join(", ")}.` : "No connection settings changed.",
        }),
      });
    } catch (error) {
      await ack({ response_action: "errors", errors: { [CONNECTION_COMPOSIO_BLOCK_ID]: String(error.message || "Couldn't update connection credentials.").slice(0, 150) } });
    }
  });

  app.view(CHANNEL_SETTINGS_CUSTOM_MCP_CALLBACK_ID, (args) => handleCustomMcpFormSubmission(args));
  // The root Settings view's footer is "Save" only while an inline form is open (Slack allows input
  // blocks only in a modal that can submit); saving it is this submission.
  app.view(CHANNEL_SETTINGS_ROOT_CALLBACK_ID, (args) => handleSettingsFormSubmission(args));

  app.view(CHANNEL_SETTINGS_TEMPLATE_CALLBACK_ID, async ({ ack, body, view, client }) => {
    const clicker = body?.user?.id;
    let state;
    try {
      state = parseEditorMetadata(view?.private_metadata);
      if (!clicker || state.ownerId !== clicker || state.view !== "template") throw new Error("This template editor expired. Open Settings again.");
      const { entry, meta, userIsAdmin } = await channelSettingsContext(client, {
        channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
      });
      const picked = readTemplateForm(view);
      const assigned = await assignTemplateToChannel(entry.slug, picked === SETTINGS_NONE_VALUE ? "" : picked);
      if (!assigned) throw new Error("That skill template is no longer available.");
      const saved = await getChannelMeta(entry.slug);
      await ensureChannelFolder(entry.slug, effectiveMeta(saved));
      await logEvent("skill_template_assigned", { channel: state.channelId, slug: entry.slug, template: assigned.template?.slug || "none", author: clicker });
      await ack({
        response_action: "update",
        view: await settingsRootView(entry, saved, { ...state, tab: "skills" }, userIsAdmin, {
          tab: "skills",
          notice: assigned.template ? `✅ This channel now follows the *${assigned.template.name}* skill template.` : "✅ The channel no longer follows a skill template.",
        }),
      });
    } catch (error) {
      await ack({ response_action: "errors", errors: { [TEMPLATE_BLOCK_ID]: String(error.message || "Couldn't update the template.").slice(0, 150) } });
    }
  });

  // Submitting the add/update form is the only moment a value exists in this process outside the
  // store. It is validated, written, and dropped — never put back into a view.
  app.view(SECRETS_FORM_CALLBACK_ID, handleSecretFormSubmission);

  app.view("cg_channel_files_edit_modal", async ({ ack, body, view, client }) => {
    const clicker = body?.user?.id;
    const navigation = createFileFormNavigation({ ack, client, view });
    try {
      const state = parseExplorerMetadata(view?.private_metadata);
      if (!clicker || state.ownerId !== clicker) throw new Error("This file editor isn't yours. Open your own with the 📂 button on a reply.");
      if (!state.editRelative || !state.editHash) throw new Error("This file editor expired. Reopen the file and try again.");
      const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
        channelId: state.channelId,
        userId: clicker,
        expectedSlug: state.slug,
        verifyMembership: true,
      });
      const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
      if (!mayEdit) throw new Error("Editing is no longer enabled in this channel mode.");
      const submittedContent = view?.state?.values?.file_content?.value?.value;
      const content = submittedContent == null ? "" : submittedContent;
      if (typeof content !== "string") throw new Error("Slack didn't return the edited file contents.");
      const saved = await writeEditableFile(root, state.editRelative, state.editHash, content);
      await logEvent("channel_file_edited", {
        channel: state.channelId,
        author: clicker,
        slug: entry.slug,
        file: saved.relative,
        bytes: saved.bytes.length,
      });
      await navigation.show(await buildFilePreviewView(root, state, saved.relative, filePreviewOptions({
        state,
        entry,
        mayEdit: true,
        notice: `✅ Saved ${path.basename(saved.relative)}.`,
      })));
    } catch (e) {
      console.warn(`[slack] file editor error: ${e.message}`);
      if (navigation.acknowledged) {
        await navigation.show(fileExplorerErrorView(e.message)).catch(() => {});
        return;
      }
      await ack({
        response_action: "errors",
        errors: { file_content: String(e.message || "Couldn't save this file.").slice(0, 500) },
      }).catch(() => {});
    }
  });
  app.view("cg_channel_files_new_file_modal", async ({ ack, body, view, client }) => {
    const clicker = body?.user?.id;
    const navigation = createFileFormNavigation({ ack, client, view });
    try {
      const state = parseExplorerMetadata(view?.private_metadata);
      if (!clicker || state.ownerId !== clicker) throw new Error("This file dialog isn't yours. Open your own with the 📂 button on a reply.");
      const submittedName = view?.state?.values?.[FILES_NEW_FILE_NAME_BLOCK_ID]?.[FILES_NEW_FILE_NAME_INPUT_ACTION_ID]?.value;
      const submittedContent = view?.state?.values?.[FILES_NEW_FILE_CONTENT_BLOCK_ID]?.[FILES_NEW_FILE_CONTENT_INPUT_ACTION_ID]?.value;
      const fileName = normalizeNewFileName(submittedName);
      const initialContent = submittedContent == null ? "" : submittedContent;
      if (typeof initialContent !== "string") throw new Error("Slack didn't return the initial file contents.");

      const loadingEntry = await getChannelEntry(state.channelId);
      if (!loadingEntry || loadingEntry.slug !== state.slug) throw new Error("This channel file explorer expired. Open it again with the 📂 button on a reply.");
      await navigation.show(buildFilesLoadingView(state, { channelName: loadingEntry.name }));
      const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
        channelId: state.channelId,
        userId: clicker,
        expectedSlug: state.slug,
        verifyMembership: true,
      });
      const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
      if (!mayEdit) throw new Error("Creating files is no longer enabled in this channel mode.");
      const created = await createVisibleFile(root, state.relative, fileName, initialContent);
      await logEvent("channel_file_created", {
        channel: state.channelId,
        author: clicker,
        slug: entry.slug,
        file: created.relative,
        bytes: created.bytes.length,
      });
      await navigation.show(await buildFilePreviewView(root, state, created.relative, filePreviewOptions({
        state,
        entry,
        mayEdit: true,
        notice: `✅ Created ${created.name}.`,
      })));
    } catch (e) {
      console.warn(`[slack] file creation error: ${e.message}`);
      if (!navigation.acknowledged) {
        await ack({
          response_action: "errors",
          errors: { [FILES_NEW_FILE_NAME_BLOCK_ID]: String(e.message || "Couldn't create this file.").slice(0, 500) },
        }).catch(() => {});
        return;
      }
      await navigation.show(fileExplorerErrorView(e.message)).catch(() => {});
    }
  });
  app.view("cg_channel_files_new_folder_modal", async ({ ack, body, view, client }) => {
    const clicker = body?.user?.id;
    const navigation = createFileFormNavigation({ ack, client, view });
    try {
      const state = parseExplorerMetadata(view?.private_metadata);
      if (!clicker || state.ownerId !== clicker) throw new Error("This folder dialog isn't yours. Open your own with the 📂 button on a reply.");
      const submittedName = view?.state?.values?.[FILES_NEW_FOLDER_BLOCK_ID]?.[FILES_NEW_FOLDER_INPUT_ACTION_ID]?.value;
      const folderName = normalizeNewFolderName(submittedName);

      const loadingEntry = await getChannelEntry(state.channelId);
      if (!loadingEntry || loadingEntry.slug !== state.slug) throw new Error("This channel file explorer expired. Open it again with the 📂 button on a reply.");
      await navigation.show(buildFilesLoadingView(state, { channelName: loadingEntry.name }));
      const { entry, meta, userIsAdmin, root } = await fileExplorerContext(client, {
        channelId: state.channelId,
        userId: clicker,
        expectedSlug: state.slug,
        verifyMembership: true,
      });
      const mayEdit = canEditChannelFiles(effectiveMeta(meta), { isAdminUser: userIsAdmin });
      if (!mayEdit) throw new Error("Creating folders is no longer enabled in this channel mode.");
      const created = await createVisibleDirectory(root, state.relative, folderName);
      await logEvent("channel_folder_created", {
        channel: state.channelId,
        author: clicker,
        slug: entry.slug,
        folder: created.relative,
      });
      await navigation.show(await buildFilesView(root, { ...state, page: 0 }, fileExplorerViewOptions({
        state: { ...state, page: 0 },
        entry,
        mayEdit: true,
        notice: `✅ Created ${created.name}.`,
      })));
    } catch (e) {
      console.warn(`[slack] folder creation error: ${e.message}`);
      if (!navigation.acknowledged) {
        await ack({
          response_action: "errors",
          errors: { [FILES_NEW_FOLDER_BLOCK_ID]: String(e.message || "Couldn't create this folder.").slice(0, 500) },
        }).catch(() => {});
        return;
      }
      await navigation.show(fileExplorerErrorView(e.message)).catch(() => {});
    }
  });
  for (const a of APPROVAL_ACTIONS) app.action(a, handleApprovalClick);
  registerBusyThreadChoiceActions(app, processMessageEvent);
  registerQuestionActions(app, processMessageEvent, { botUserId, teamId });
  // Harness-switch cards posted before the shared card (their 15-minute life spans the upgrade).
  registerEngineSwitchChoiceActions(app, processMessageEvent);
  // Slack's native Stop button, session renames, 👍/👎 answer feedback and the ack-only URL
  // buttons in composed replies / data-table rows.
  registerAgentInterfaceHandlers(app, {
    botUserId, seenEvents, authorizedControlEntry, stopRunsInChannel, setAssistantStatus,
    onPositiveFeedback: completeThreadFromFeedback,
    onNegativeFeedback: postponeThreadFromFeedback,
    // A thread-less Stop names a code channel's one session (everything running there).
    isCodeChannel: async (channelId) => {
      const entry = await getChannelEntry(channelId);
      return Boolean(entry) && isCodeChannelMeta(await getChannelMeta(entry.slug));
    },
  });
  // Indexed ids (`cg_model_pick_2`) are the per-choice buttons; the bare id is the retired
  // static_select, still clickable in Slack history. One pattern covers both.
  app.action(MODEL_PICKER_ACTION_PATTERN, handleModelWizard);
  app.action(EFFORT_PICKER_ACTION_PATTERN, handleModelWizard);
  app.action(MODEL_WIZARD_SCOPE_CHANNEL_ACTION, handleModelWizard);
  app.action(MODEL_WIZARD_SCOPE_THREAD_ACTION, handleModelWizard);
  app.action(/^cg_mw_engine_(?!reset$)[a-z0-9_-]+$/, handleModelWizard);
  app.action(MODEL_WIZARD_ENGINE_RESET_ACTION, handleModelWizard);
  // The license step (shown only for a harness with more than one usable license): one button
  // per license, the "also use" multi-select, and Continue.
  app.action(MODEL_WIZARD_LICENSE_ACTION_PATTERN, handleModelWizard);
  app.action(MODEL_WIZARD_ALSO_ACTION, handleModelWizard);
  app.action(MODEL_WIZARD_LICENSE_DONE_ACTION, handleModelWizard);
  // "← Back" on steps 2–4 and "Change again" on the done card — same handler, which reads the
  // destination step off the action_id.
  app.action(MODEL_WIZARD_BACK_ACTION_PATTERN, handleModelWizard);
  // The retired /engine dropdown may still sit in old Slack messages — ack it with a pointer
  // instead of leaving a dead control that errors in the client.
  app.action(ENGINE_PICKER_ACTION, async ({ ack, body, client }) => {
    await ack();
    const channel = body?.channel?.id || body?.container?.channel_id;
    const threadTs = body?.message?.thread_ts;
    if (!channel || !body?.user?.id) return;
    await client.chat
      .postEphemeral({ channel, user: body.user.id, ...(threadTs ? { thread_ts: threadTs } : {}), text: "This picker is from the retired `/engine` command — use `/model`, which now asks scope → harness → model → effort." })
      .catch(() => {});
  });
  app.view("cg_approval_comment_modal", handleApprovalCommentSubmit);

  // The 💻 "Resume in terminal" button → modal with the copyable command. The command lives in
  // the button's value (not the message text), so replies stay clean until someone needs it.
  app.action("resume_cmd_modal", async ({ ack, body, action, client }) => {
    await ack();
    let v = null;
    try {
      v = JSON.parse(action?.value || "");
    } catch {
      /* stale or foreign value — nothing to show */
    }
    const cmd = buildResumeCommand(v?.cwd, v?.sessionId, v?.engine);
    if (!cmd || !body?.trigger_id) return;
    await client.views
      .open({
        trigger_id: body.trigger_id,
        view: {
          type: "modal",
          title: { type: "plain_text", text: "Resume in terminal" },
          close: { type: "plain_text", text: "Close" },
          blocks: [
            { type: "section", text: { type: "mrkdwn", text: "Run this on the gateway machine to open this thread's session in your terminal:" } },
            { type: "section", text: { type: "mrkdwn", text: "```" + cmd + "```" } },
            { type: "context", elements: [{ type: "mrkdwn", text: "Paste the same line back as `/resume <command>` in this channel to continue that session from a Slack thread." }] },
          ],
        },
      })
      .catch((e) => console.warn("[slack] resume modal failed:", e.message));
  });

  // Every neutral card button (`cgui:`) and dialog goes through the one card action router, and so
  // does the "Check status" button of a background job's started message (cg_bgjob_status). A
  // harness choice's click re-runs the waiting message through the pipeline it came from.
  registerSlackUiActions(app, { transport: slackHarnessTransport(processMessageEvent) });

  // Agent split-pane context changes are metadata only: no registration, authorization, Slack
  // reads, or engine work happens here. The inner event identifies the viewer; installation
  // authorizations are deliberately ignored, while empty/malformed contexts clear the viewer's
  // cached snapshot.
  app.event("app_context_changed", async ({ event, body }) => {
    const userId = appContextUserId(event, body, teamId);
    if (!userId) return;
    activeAppContexts.update({
      teamId,
      userId,
      context: event?.context,
      observedAt: appContextObservedAt(event, body),
    });
  });

  app.event("message", async ({ event: incoming, client, body }) => {
    let event = incoming;

    // Drop redelivered envelopes (Socket Mode retries on a delayed ack/reconnect) BEFORE any side
    // effect — a repeat would run the whole pipeline again: double tokens, duplicate replies.
    const eventKey = body?.event_id || `msg:${incoming.channel}:${incoming.event_ts || incoming.ts}:${incoming.subtype || ""}`;
    if (!seenEvents.add(eventKey)) return;

    // Slack attaches `app_context` to message.im when available; prefer that exact-turn snapshot.
    // The event-driven map is only a bounded fallback. Channel messages can never consume it.
    const activeViewContext = appContextForMessage(activeAppContexts, incoming, {
      teamId,
      observedAt: appContextObservedAt(incoming, body),
    });

    // Passive follow-up tracking: observe the raw inbound message (any author, mention or not)
    // before gating, so we can later tell each person which threads await their reply.
    observeSlackThreadMessage(client, incoming, botUserId).catch(() => {});
    observeForFollowups(incoming, botUserId).catch(() => {});

    // Edit-to-mention: if a message is edited to ADD an @mention it didn't have before, treat the
    // edited message as a fresh prompt. (Channels only — DMs already answer every message.)
    if (incoming.subtype === "message_changed") {
      const m = incoming.message || {};
      const prev = incoming.previous_message || {};
      if (incoming.channel_type === "im") return; // DMs don't need this
      if (m.bot_id || !m.user || m.user === botUserId) return;
      if (!mentionsBot(m.text, botUserId) || mentionsBot(prev.text, botUserId)) return; // only when newly added
      event = {
        channel: incoming.channel,
        channel_type: incoming.channel_type,
        user: m.user,
        text: m.text,
        ts: m.ts,
        thread_ts: m.thread_ts,
        files: m.files,
        blocks: m.blocks,
        attachments: m.attachments,
      };
    }

    await processMessageEvent(event, client, { botUserId, teamId, dedupeTrigger: true, activeViewContext });
  });

  // Some Slack installations deliver the mention envelope before a canonical `message` event, and
  // app_mention.files is optional. Let either envelope win; the message-level TTL above prevents a
  // double turn and canonical hydration supplies the complete file list.
  app.event("app_mention", async ({ event: incoming, client, body }) => {
    const eventKey = body?.event_id || `mention:${incoming.channel}:${incoming.event_ts || incoming.ts}`;
    if (!seenEvents.add(eventKey)) return;
    observeSlackThreadMessage(client, incoming, botUserId).catch(() => {});
    await processMessageEvent(incoming, client, { botUserId, teamId, dedupeTrigger: true });
  });

  // Agent (AI app) surface. The user's messages arrive as message.im and are handled above. We
  // offer top-of-Messages-tab suggested prompts (best-effort — no-ops without the agent feature),
  // derived from the channel's actual capabilities (its allowed MCP servers + enabled skills) so
  // the panel shows relevant starting points instead of two generic lines. Falls back to sensible
  // defaults when the channel has no specific capabilities.
  async function suggestedPromptsFor(channelId) {
    const prompts = [];
    try {
      const entry = channelId ? await getChannelEntry(channelId) : null;
      const meta = entry ? await getChannelMeta(entry.slug) : null;
      for (const m of (meta?.allowedMcps || []).slice(0, 3)) {
        const n = m.name;
        prompts.push({ title: `Use ${n}`, message: `Help me with a task using ${n}.` });
      }
      for (const s of (meta?.skills || []).slice(0, 2)) {
        prompts.push({ title: s.replace(/[-_]/g, " "), message: `Use the ${s} skill to help me.` });
      }
    } catch {
      /* fall through to defaults */
    }
    if (!prompts.length) {
      prompts.push(
        { title: "What can you do here?", message: "What can you help me with in this channel?" },
        { title: "Summarize a thread", message: "Summarize the latest discussion for me." }
      );
    }
    return prompts.slice(0, 4);
  }
  // In the Agent messaging experience the suggested prompts live at the TOP of the app's Messages
  // tab, not inside a thread — so thread_ts is no longer required (and there's no per-thread context
  // to bind to). We seed them from app_home_opened (tab="messages"), the event that replaces the
  // retired assistant_thread_started. thread_ts is kept optional purely so a legacy assistant_view
  // caller could still pass one; today nothing does.
  async function setSuggested(client, { channelId, threadTs } = {}) {
    if (!channelId) return;
    try {
      const params = {
        channel_id: channelId,
        title: "Ask ChannelGate",
        prompts: await suggestedPromptsFor(channelId),
      };
      if (threadTs) params.thread_ts = threadTs;
      await client.apiCall("assistant.threads.setSuggestedPrompts", params);
    } catch {
      /* agent/assistant feature not enabled / missing scope — ignore */
    }
  }
  // Note: assistant_thread_started / assistant_thread_context_changed are retired under agent_view.
  // Opening a DM now surfaces as app_home_opened with tab="messages" (handled below), and suggested
  // prompts are no longer per-thread, so those handlers are gone.

  // /stop slash command — sweeps EVERY in-flight run in this channel/DM. Slack does not include
  // thread_ts in slash-command payloads (Bolt's SlashCommand type has no such field), so /stop can
  // never be scoped to one thread — the in-thread paths are a plain `stop` message or a 🛑 reaction.
  // command.thread_ts is still forwarded defensively should Slack ever start sending it.
  app.command("/stop", async ({ command, ack, respond, client }) => {
    await ack();
    // Native slash payloads omit the thread. Never widen an active-only request to the channel.
    if (/^active$/i.test((command.text || "").trim())) {
      await respond({ response_type: "ephemeral", text: "Send `stop active` as a message in the thread. Mention me unless this is a DM." });
      return;
    }
    try {
      const entry = await authorizedControlEntry(command.channel_id, command.user_id);
      const stopped = entry ? await stopRunsInChannel(client, command.channel_id, entry.slug, command.user_id, command.thread_ts ?? null) : 0;
      await respond({
        response_type: "ephemeral",
        text: stopped
          ? `🛑 Stopped ${stopped} run${stopped === 1 ? "" : "s"} in this channel.${stopped > 1 ? " _(To stop a single thread, send `stop` in that thread — mentioning me, unless it is a DM — or react 🛑.)_" : ""}`
          : "Nothing is running here right now.",
      });
    } catch (e) {
      console.error("[slack] /stop error:", e.message);
      await respond({ response_type: "ephemeral", text: "Couldn't stop — check the gateway logs." });
    }
  });

  // Standalone controls, available even before the first engine session.
  app.command("/menu", handleMenuCommand);
  app.action(MENU_RESUME_ACTION_ID, handleMenuResumeAction);
  registerReplyDashboardActions(app, { teamId });
  registerReplyCallActions(app, { teamId });
  registerSudoOffAction(app);

  // /status slash command — reports what the current channel is working on. Slack treats
  // `/status` as one of its built-in commands and rejects it in some app manifests, so the same
  // handler is also registered as `/status-cg`; a manifest may declare either (or both).
  app.command("/status", handleStatusCommand);
  app.command("/status-cg", handleStatusCommand);
  async function handleStatusCommand({ command, ack, respond, client }) {
    await ack();
    try {
      const entry = await authorizedControlEntry(command.channel_id, command.user_id);
      if (!entry) return respond({ response_type: "ephemeral", text: "This channel isn't registered with the gateway yet." });
      const report = await buildStatusReport(entry.slug, command.channel_id);
      await respond({ response_type: "ephemeral", text: report });
    } catch (e) {
      console.error("[slack] /status error:", e.message);
      await respond({ response_type: "ephemeral", text: "Couldn't build the status — check the gateway logs." });
    }
  }

  // /home — the person's own overview (conversations they may talk in, their open conversations,
  // a 10-minute Activity sign-in link), ephemeral. The typed `@agent /home` in a thread and `/home`
  // in the DM answer the same thing (message-pipeline.js); App Home is unchanged.
  app.command("/home", async ({ command, ack, respond, client }) => {
    await ack();
    try {
      const { answerHomeSlashCommand } = await import("./home-command.ts");
      await answerHomeSlashCommand({ userId: command.user_id, channelId: command.channel_id, client, respond,
        admitted: Boolean(await authorizedControlEntry(command.channel_id, command.user_id)) });
    } catch (e) {
      console.error("[slack] /home error:", e.message);
      await respond({ response_type: "ephemeral", text: "Couldn't build your home overview — check the gateway logs." }).catch(() => {});
    }
  });

  // Per-channel environment secrets. Lists what exists (names + last 4), and lets anyone who can
  // run commands here add or replace one. No path in or out of this modal reveals a value.
  app.command("/secrets", async ({ command, ack, respond, client }) => {
    await ack();
    try {
      await openSecretsManager(client, command.trigger_id, {
        channelId: command.channel_id,
        userId: command.user_id,
        threadTs: command.thread_ts || "",
      });
    } catch (e) {
      console.error("[slack] /secrets error:", e.message);
      await respond({ response_type: "ephemeral", text: e.message || "Couldn't open this channel's secrets." });
    }
  });

  // The registered /model, /license and /effort slash commands: the typed runtime commands of the
  // registry (gateway/commands.ts), answered as an ephemeral (runtime-slash.ts). A bare /model
  // opens the same wizard as before; text after any of the three is the grammar every chat system
  // shares. Where the payload names a thread (thread_ts, which Slack's clients rarely send: see
  // /stop above) the command is about that thread; otherwise about the conversation's default.
  const runtimeSlashCommand = (name) => async ({ command, ack, respond, client }) => {
    await ack();
    try {
      await answerRuntimeSlashCommand(name, { command, client, respond, channelType: syntheticChannelType(command.channel_id) });
    } catch (e) {
      console.error(`[slack] /${name} error:`, e.message);
      await respond({ response_type: "ephemeral", text: name === "model" ? "Couldn't open the model wizard — check the gateway logs." : `Couldn't run \`/${name}\` — check the gateway logs.` }).catch(() => {});
    }
  };
  app.command("/model", runtimeSlashCommand("model"));
  app.command("/license", runtimeSlashCommand("license"));
  app.command("/effort", runtimeSlashCommand("effort"));

  // /engine is retired (folded into /model). The registration stays so a Slack app config that
  // still lists it gets a pointer instead of a dispatch_failed error.
  const retiredCommand = (cmd) => async ({ ack, respond }) => {
    await ack();
    await respond({ response_type: "ephemeral", text: `\`${cmd}\` was removed — \`/model\` now does it all: scope (channel or just this thread) → harness (Claude/Codex) → model → effort.` });
  };
  app.command("/engine", retiredCommand("/engine"));

  // Reactions: a stop emoji (🛑 / ✋ / ❌ …) cancels the in-flight run; a configured "mention"
  // emoji (default 🤖) treats the reacted message as if the bot had been mentioned and runs it.
  app.event("reaction_added", async ({ event, client, body }) => {
    try {
      if (event.user === botUserId) return;
      await syncThreadCompletionReaction(client, event, { added: true }).catch(() => {});
      // Same redelivery guard as the message handler (a repeat would re-run 🤖/stop/ack actions).
      const eventKey = body?.event_id || `rx:${event.event_ts}:${event.user}:${event.reaction}`;
      if (!seenEvents.add(eventKey)) return;
      const channelId = event.item?.channel;
      if (!channelId) return;

      // Reminder acknowledgment: a ✅ on a tracked reminder message resolves its escalation chain.
      // Checked BEFORE the follow-up branch below — both use ✅, but only a tracked reminder message
      // matches here, so this closes the ack first and returns rather than recording a follow-up.
      const ack = findAckByMessage(channelId, event.item?.ts);
      if (ack && event.reaction === ack.ackEmoji) {
        deleteAck(ack.id);
        await logEvent("ack_resolved", { id: ack.id, by: event.user });
        // Every notice of the reminder loses its Acknowledge button, as a click on it does.
        const by = (await getUser(event.user).catch(() => null))?.name || "a participant";
        await closeReminderCards(null, ack, by).catch(() => {});
        try {
          await client.chat.postMessage({ channel: channelId, thread_ts: ack.threadTs || event.item.ts, text: `✅ Acknowledged by <@${event.user}> — reminder closed.` });
        } catch {
          /* ignore */
        }
        return;
      }

      // Core completion reactions close indexed threads through the shared gate above. Preserve
      // legacy per-user digest dismissal for other configured reactions or unindexed threads.
      if ((isCompletionReaction(event.reaction) || getFollowupDoneReactions().includes(event.reaction)) && event.item?.type === "message") {
        // A scheduled DM digest is an aggregate snapshot: its ✅ dismisses every source thread
        // visibly listed in that exact message. Consume it before treating the DM itself as a
        // source thread.
        if (applyDigestDoneReaction(event.user, channelId, event.item.ts)) return;
        const res = await client.reactions.get({ channel: channelId, timestamp: event.item.ts, full: true }).catch(() => null);
        const threadTs = res?.message?.thread_ts ?? event.item.ts;
        if (!isCompletionReaction(event.reaction) || !getSlackThread(channelId, threadTs)) markDone(event.user, channelId, threadTs);
        return;
      }

      if (STOP_REACTIONS.has(event.reaction)) {
        const entry = await authorizedControlEntry(channelId, event.user);
        if (!entry) return;
        // Scope the stop to the thread of the reacted message, not the whole channel. A reaction on
        // any message in a thread (root or reply) resolves to that thread's key; a reaction on a
        // top-level message uses its own ts.
        const res = await client.reactions.get({ channel: channelId, timestamp: event.item.ts, full: true }).catch(() => null);
        const threadKey = res?.message?.thread_ts ?? event.item.ts;
        await stopRunsInChannel(client, channelId, entry.slug, event.user, threadKey);
        return;
      }

      // Mention-by-reaction: react with a configured emoji (default robot_face) to have the bot act
      // on that message's content, as if the reactor had @mentioned it.
      if (getMentionReactions().includes(event.reaction) && event.item?.type === "message") {
        const res = await client.reactions.get({ channel: channelId, timestamp: event.item.ts, full: true }).catch(() => null);
        const msg = res?.message;
        if (!msg) return;
        if (msg.bot_id || msg.user === botUserId) return; // don't act on the bot's own messages

        // Multi-agent hygiene: with several Claude bots in a workspace, a 🤖 reaction must only
        // auto-engage THIS gateway for work it already owns. It acts on (a) DMs (1:1 with this bot),
        // (b) a top-level message — a thread's root starts the conversation whether or not it has
        // replies yet, or (c) a reply in a thread this gateway already manages (a session exists or
        // this bot has posted there). On a reply in a thread another agent manages, the bare
        // reaction is ignored — an explicit @mention is required.
        if (reactionNeedsThreadOwnership(channelId, msg)) {
          const entry = await getChannelEntry(channelId);
          const sess = entry ? await getSessionMap(entry.slug) : {};
          const canEngage = await canEngageThreadByReaction(client, {
            channelId,
            threadTs: msg.thread_ts,
            botUserId,
            hasSession: Boolean(sess[msg.thread_ts]),
          });
          if (!canEngage) {
            console.log(`[slack] 🤖 in a thread this agent doesn't manage (${channelId}/${msg.thread_ts}) — ignoring; mention to engage`);
            return;
          }
        }
        const synthetic = {
          channel: channelId,
          channel_type: syntheticChannelType(channelId),
          user: event.user, // the reactor is the requester (authz + per-user tokens)
          text: msg.text || "",
          ts: msg.ts,
          thread_ts: msg.thread_ts, // reply in the reacted message's thread
          files: msg.files,
          blocks: msg.blocks,
          attachments: msg.attachments,
        };
        await processMessageEvent(synthetic, client, { botUserId, teamId, bypassMention: true,
          reactionId: event.event_ts || `${event.user}:${event.reaction}:${event.item.ts}` });
      }
    } catch (e) {
      console.error("[slack] reaction_added error:", e.message);
    }
  });

  // Each Home section loads only its own data. A connection save returns to Connections;
  // thread controls return to Activity and reminder preferences to Help & settings. Every publication resolves
  // the clicking viewer's current role and content afresh, without shared tab-selection state.
  const homeThreadReader = createHomeThreadReader();
  const publishHomeTab = createHomePublisher(async (client, userId, homeView = {}) => {
    await ensureUserKnown(client, userId);
    const admin = await isAdmin(userId);
    const approved = await isApproved(userId);
    const role = admin ? "an *admin*" : approved ? "an *approved* user" : "*not yet approved* (an admin can approve you)";
    const homeUser = (await getUser(userId)) || {};
    const footer = [`ChannelGate v${GATEWAY_VERSION}`, `engine: ${getEngine()}`];
    if (admin) footer.push(`⚙️ Admin UI: http://localhost:${process.env.PORT || 4747}`);
    let retryActivity = false;
    const sections = {
      activity: async () => {
        let threads;
        try {
          const snapshot = await homeThreadsSnapshot(client, userId, homeView, {
            reader: homeThreadReader,
            discover: homeView.discoverThreads === true || !eligibleSlackThreadsForUser(userId).length,
            reconcile: homeView.forceThreads === true,
            force: homeView.forceThreads === true,
          });
          retryActivity = snapshot.unavailable;
          threads = homeThreadBlocks(snapshot);
        }
        catch {
          retryActivity = true;
          threads = [{ type: "section", text: { type: "mrkdwn", text: "*My threads*\nThreads are temporarily unavailable. Retrying automatically." } }];
        }
        return threads;
      },
      help: async () => [
          { type: "divider" },
          ...nudgeHomeBlocks({ enabled: userNudgesEnabled(homeUser) }),
          ...replyMentionsHomeBlocks({ enabled: userReplyMentionsEnabled(homeUser) }),
          ...voiceAutoStartHomeBlocks({ enabled: userVoiceAutoStartEnabled(homeUser) }),
          { type: "divider" },
          { type: "section", text: { type: "mrkdwn", text: "*DM me* (no mention needed) or *@mention me* in a channel. Use `/status` for current channel work, `/pending` for threads awaiting your reply, or `/help` for all commands." } },
          { type: "section", text: { type: "mrkdwn", text: "*Commands* (type in a thread)\n`/menu` · `/help` · `/status` · `/clear` · `/context` · `/mode` · `/model` · `/compact` · `/stop` · `/sudo` _(admin)_ · `/update` _(admin)_" } },
          { type: "section", text: { type: "mrkdwn", text: `*Engine & models*\n• Default engine: *${getEngine()}* · context window ~${Math.round(getContextWindow() / 1000)}k tokens\n• Switch runtime: \`/model\` — channel or one thread → harness → model → effort` } },
        ],
      connections: async () => {
        const cTok = await getComposioToken(userId);
        const connLine = (label, mine, note) => mine
          ? `✅ *${label}* — your account`
          : `❌ *${label}* — not connected${note ? ` (${note})` : ""}`;
        const mode = getComposioMode();
        const composioLines = mode === "sdk"
          ? (!hasComposioSdkEntitlement()
              ? ["❌ *Composio SDK (Enterprise · Beta)* — an active Enterprise license is required"]
              : getComposioSdkApiKey()
                ? ["✅ *Composio personal (composio-user)* — SDK (Enterprise · Beta) identity created for you at runtime", "✅ *Composio agent (composio-agent)* — SDK (Enterprise · Beta) identity created for each channel at runtime"]
                : ["❌ *Composio SDK (Enterprise · Beta)* — its organization API key is missing"])
          : [
              connLine("Composio personal (composio-user)", cTok, "connect it with the button below"),
              "⚪ *Composio agent (composio-agent)* — set per channel in its Settings → MCP (none in DMs)",
            ];
        const conns = [...composioLines, "🛠 *Gateway control* — always on (schedules, channel admin, workdir)"].join("\n");
        return [
          { type: "divider" },
          { type: "section", text: { type: "mrkdwn", text: `*Your connections* — the MCP tools you get when you run me\n${conns}` } },
          ...composioHomeButtons({ hasToken: Boolean(cTok), enabled: mode !== "sdk" }),
        ];
      },
      skills: async () => {
        const personalSkills = Array.isArray(homeUser.skills) ? homeUser.skills : [];
        const orgSkills = Array.isArray(getOrgAccessGrants().skills) ? getOrgAccessGrants().skills : [];
        let lines = personalSkills.length
          ? personalSkills.slice(0, 8).map((name) => `• *${name}*`).join("\n") + (personalSkills.length > 8 ? `\n_+ ${personalSkills.length - 8} more_` : "")
          : '_No personal skills yet — ask me "add the X skill for me" in any thread, or browse the catalog with "list skills"._';
        if (orgSkills.length) lines += `\n_Organization-wide: ${orgSkills.length} skill(s) every conversation gets._`;
        return [{ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: `*Your skills*\n${lines}` } }];
      },
      channels: async () => {
        const all = await listChannels();
        const authorized = usableConversations(all, userId, { isAdminUser: admin, isApprovedUser: approved });
        const visible = await homeVisibleChannels(client, authorized, userId, { limit: HOME_CHANNEL_LIST_MAX + 1 });
        const count = visible.length > HOME_CHANNEL_LIST_MAX ? `${HOME_CHANNEL_LIST_MAX}+` : String(visible.length);
        const lines = visible.slice(0, HOME_CHANNEL_LIST_MAX).map((c) => {
          const engine = c.meta?.engine ? ` · ${c.meta.engine}` : "";
          return `• *${c.name}* — ${modeLabel(c.meta || {})}${engine}`;
        }).join("\n");
        return [{ type: "divider" }, { type: "section", text: { type: "mrkdwn", text: `*Channels I work in* (${count})\n${lines || "_None yet — add me to a channel and @mention me._"}` } }];
      },
    };
    return buildHomeTabView({ tab: homeView.tab, userId, role, sections, footer,
      activityActions: normalizeHomeTab(homeView.tab) === "activity"
        ? activityHomeActions({ ownerId: userId, teamId, baseUrl: getPublicUrl(), approved: admin || approved })
        : [],
      needsActivityRetry: () => retryActivity });
  }, { refreshKey: homeThreadsRefreshKey, refreshState: ({ forceThreads: _force, discoverThreads: _discover, ...state }) => state });
  const stopSlack = app.stop.bind(app);
  app.action("cg_activity_open", async ({ ack }) => {
    await ack();
    // The same private URL remains reusable until its original ten-minute expiry.
  });
  app.stop = async (...args) => { await publishHomeTab.stop(); return stopSlack(...args); };

  // App Home tab: an orientation dashboard — the viewer's access level, the channels the
  // bot manages, and a link to the admin UI. Never shows tokens or secrets.
  app.event("app_home_opened", async ({ event, client, body }) => {
    try {
      // Agent messaging experience: opening the Messages tab (a DM with the bot) is the signal that
      // replaces assistant_thread_started. Seed the top-of-tab suggested prompts and stop — there's
      // no Home view to publish for the Messages tab.
      if (event.tab === "messages") {
        publishHomeTab.pause(event.user);
        // Slack calls this field `context` on app_home_opened. An omitted/empty value means there is
        // no active split view, so record a tombstone instead of retaining stale channel metadata.
        activeAppContexts.update({
          teamId,
          userId: event.user,
          context: Object.prototype.hasOwnProperty.call(event, "context") ? event.context : {},
          observedAt: appContextObservedAt(event, body),
        });
        await setSuggested(client, { channelId: event.channel });
        return;
      }
      if (event.tab && event.tab !== "home") return;
      await publishHomeTab(client, event.user);
    } catch (e) {
      console.error("[slack] app_home_opened error:", e.message);
    }
  });

  registerHomeActions(app, { publishHome: publishHomeTab });

  // Removing a ✅ re-opens that thread in the reactor's follow-up digest (the inverse of marking
  // it done). Other removed reactions are acknowledged as no-ops.
  app.event("reaction_removed", async ({ event, client }) => {
    try {
      if (event.user === botUserId) return;
      await syncThreadCompletionReaction(client, event).catch(() => {});
      const channelId = event.item?.channel;
      if (!channelId || event.item?.type !== "message") return;
      if (!isCompletionReaction(event.reaction) && !getFollowupDoneReactions().includes(event.reaction)) return;
      // Reopen only done markers still owned by this digest reaction; a newer direct source-thread
      // dismissal survives. Unknown messages fall through to the existing direct-thread behavior.
      if (removeDigestDoneReaction(event.user, channelId, event.item.ts)) return;
      const res = await client.reactions.get({ channel: channelId, timestamp: event.item.ts, full: true }).catch(() => null);
      const threadTs = res?.message?.thread_ts ?? event.item.ts;
      clearDone(event.user, channelId, threadTs);
    } catch (e) {
      console.error("[slack] reaction_removed error:", e.message);
    }
  });
  app.event("member_left_channel", async ({ event }) => {
    invalidateConversationMembers(event.channel);
    try {
      if (await handleMemberLeftChannel(event, { botUserId, getChannelEntry, patchChannelMeta, ensureChannelFolder })) {
        if (event.user === botUserId) {
          const entry = await getChannelEntry(event.channel);
          if (entry) abortRunsInChannel(event.channel, entry.slug, event.user);
        }
        console.log(`[slack] processed departure of ${event.user} from ${event.channel}`);
      }
    } catch (e) {
      console.error("[slack] member_left_channel error:", e.message);
    }
  });

  // Slack's "mention a bot that isn't in the channel → invite it" flow drops the original message:
  // the "@bot alive?" that triggered the invite was posted BEFORE we were a member, so it never
  // arrived as a `message` event and would otherwise go unanswered. On join we scan the channel's
  // very recent history for that pending @mention and answer it (once, the most recent one) so a
  // tag that pulls the bot into a channel gets a reply. Bounded by a short window so a later re-join
  // never resurrects an old mention, and skipped if we already own that thread (a session exists).
  const JOIN_PENDING_MENTION_WINDOW_MS = 15 * 60 * 1000;
  async function answerPendingJoinMention(client, channelId) {
    try {
      const oldest = String((Date.now() - JOIN_PENDING_MENTION_WINDOW_MS) / 1000);
      const r = await client.conversations.history({ channel: channelId, oldest, limit: 20 });
      // history is newest-first — the first real message that @mentions us is the one to answer.
      const target = (r.messages ?? []).find(
        (m) =>
          m.type === "message" &&
          !m.bot_id &&
          m.user &&
          m.user !== botUserId &&
          [undefined, "file_share", "thread_broadcast"].includes(m.subtype) &&
          mentionsBot(m.text, botUserId)
      );
      if (!target) return;
      // Don't re-answer a thread we already engaged (guards a leave/re-join within the window).
      const entry = await getChannelEntry(channelId);
      if (entry) {
        const sess = await getSessionMap(entry.slug).catch(() => ({}));
        if (sess[target.thread_ts ?? target.ts]) return;
      }
      console.log(`[slack] answering pending @mention on join in ${channelId} (ts ${target.ts})`);
      await processMessageEvent(
        {
          channel: channelId,
          channel_type: syntheticChannelType(channelId),
          user: target.user,
          text: target.text || "",
          ts: target.ts,
          thread_ts: target.thread_ts,
          files: target.files,
          blocks: target.blocks,
          attachments: target.attachments,
        },
        client,
        { botUserId, teamId, bypassMention: true }
      );
    } catch (e) {
      console.error("[slack] pending join-mention scan failed:", e.message);
    }
  }

  // When the bot is added to a channel, seed that channel's allowedUsers with its current
  // MakeItFuture members. When a MIF member later joins, add just them. Non-MIF members are
  // never added (only approved users on the MakeItFuture list).
  app.event("member_joined_channel", async ({ event, client }) => {
    invalidateConversationMembers(event.channel);
    try {
      if (event.user === botUserId) {
        const joined = await handleBotJoinedChannel(event, {
          patchChannelMeta,
          initialize: async () => {
            // A delayed/retried join event is historical evidence. Require current membership
            // before restoring configuration, including after snapshot recovery of a missed leave.
            if (!(await readBotMemberships(client)).has(event.channel)) return null;
            const info = await resolveConversation(client, { channel: event.channel, channel_type: event.channel_type });
            const entry = await upsertChannelEntry(event.channel, info);
            const initialMeta = applyChannelTemplate(defaultChannelMeta({ channelId: event.channel, ...info }));
            if (!initialMeta.isDM) initialMeta.access = getDefaultChannelAccess();
            return { entry, initialMeta };
          },
          provision: async (entry, meta) => {
            await ensureChannelFolder(entry.slug, meta);
            await syncAllowedFromMembers(client, event.channel, entry.slug, meta);
          },
        });
        if (joined) await answerPendingJoinMention(client, event.channel);
      } else {
        const entry = await getChannelEntry(event.channel);
        if (!entry) return;
        const users = await getUsers();
        if (!users[event.user]?.approved) return; // only MakeItFuture users
        const meta = await getChannelMeta(entry.slug);
        if (!meta || (meta.allowedUsers || []).includes(event.user)) return;
        if (channelAccessOf(meta) !== "approved") return; // restrictive channel — don't auto-add
        // The shared seed decides again inside the write (config/named-members.ts): the policy and
        // the person's approval as stored at that instant, so a join that races a narrowing or an
        // un-approval adds nobody.
        const seeded = await seedNamedMembers(entry.slug, [event.user]);
        if (!seeded) return;
        await ensureChannelFolder(entry.slug, seeded.meta);
        console.log(`[slack] ${entry.slug}: added joining MakeItFuture member ${event.user}`);
      }
    } catch (e) {
      if (e?.code === "license_registration_limit") {
        await client.chat.postMessage({ channel: event.channel, text: e.message });
        return;
      }
      console.error("[slack] member_joined_channel error:", e.message);
    }
  });

  await app.start();
  console.log("[slack] Socket Mode gateway running.");

  // Candidate and rollback boots are not final outcomes. Keep watching the durable transaction
  // and report only once it reaches a matching terminal result.
  startUpdateConfirmationWatcher(app.client);

  return { app, botUserId, user: auth.user, team: auth.team, teamId };
}

let updateConfirmationTimer = null;
function startUpdateConfirmationWatcher(client) {
  if (updateConfirmationTimer) clearTimeout(updateConfirmationTimer);
  const poll = async () => {
    let delay = 2_000;
    try {
      const ready = readTerminalUpdateMarker();
      if (ready) {
        await client.chat.postMessage({
          channel: ready.marker.channelId,
          thread_ts: ready.marker.threadTs,
          client_msg_id: ready.marker.transactionId,
          text: formatUpdateResult(ready.transaction),
        });
        clearUpdateMarker(ready.marker.transactionId);
      }
    } catch (error) {
      delay = 5_000;
      console.warn(`[slack] update confirmation failed; will retry: ${error.message}`);
    }
    updateConfirmationTimer = setTimeout(poll, delay);
    updateConfirmationTimer.unref?.();
  };
  poll();
}
