// Slack Socket Mode gateway. Receives message events across DM / group DM / public & private
// channels, applies the gating rules (DM → no mention needed; everywhere else → require an
// explicit @bot mention), authorizes the author against the channel's allowedUsers, then runs
// the message through the gateway orchestrator and posts the reply in the thread.
import { hasComposioSdkEntitlement } from "../ee/composio-entitlement.js";
import pkg from "@slack/bolt";
const { App, LogLevel, webApi } = pkg;

import { upsertChannelEntry, getChannelEntry, getChannelMeta, saveChannelMeta, patchChannelMeta, defaultChannelMeta, getUsers, getUser, isAdmin, isApproved, listChannels, getComposioToken } from "../config/store.js";
import { ensureChannelFolder, effectiveWorkDir } from "../gateway/folders.js";
import { effectiveMeta } from "../gateway/run.js";
import { modeLabel, isAuthorized } from "../gateway/modes.js";
import { ApiTokenError } from "../gateway/api-tokens.js";
// Re-exported: the authorization contract moved to gateway/modes.js (beside canManage).
export { isAuthorized };
import { handleApprovalClick, handleApprovalCommentSubmit, APPROVAL_ACTIONS, setApprovalClient } from "./approvals.js";
import { MODEL_WIZARD_SCOPE_CHANNEL_ACTION, MODEL_WIZARD_SCOPE_THREAD_ACTION, MODEL_WIZARD_ENGINE_CLAUDE_ACTION, MODEL_WIZARD_ENGINE_CODEX_ACTION, MODEL_WIZARD_ENGINE_RESET_ACTION, MODEL_WIZARD_BACK_ACTION_PATTERN, MODEL_WIZARD_LICENSE_ACTION_PATTERN, MODEL_WIZARD_ALSO_ACTION, MODEL_WIZARD_LICENSE_DONE_ACTION, MODEL_PICKER_ACTION_PATTERN, EFFORT_PICKER_ACTION_PATTERN, ENGINE_PICKER_ACTION, handleModelWizard, modelOptionsForEngine } from "./model-wizard.js";
// Re-exported for existing importers (tests) — moved to slack/model-wizard.js.
export { modelOptionsForEngine };
import { getSessionMap } from "../gateway/sessions.js";

import { logEvent } from "../util/logger.js";
export { nextRuntimeTriple, runtimeSettingsPatch } from "../gateway/settings/runtime.ts";

import { clearUpdateMarker, formatUpdateResult, readTerminalUpdateMarker } from "../gateway/updater.js";

import { recordActivity, markDone, clearDone, applyDigestDoneReaction, removeDigestDoneReaction } from "../gateway/followups.js";
import { findAckByMessage, deleteAck } from "../config/acks.js";
import { closeReminderCards } from "../gateway/reminder-acks.ts";

import { resolveSlackConfig, getContextWindow, getEngine, getMentionReactions, getDefaultChannelAccess, applyChannelTemplate, userNudgesEnabled, getFollowupDoneReactions, getFollowupRemindersEnabled, getComposioMode, getComposioSdkApiKey, getOrgAccessGrants, getPublicUrl } from "../config/settings.js";
import { assignTemplateToChannel, channelSkillGrants } from "../gateway/skills/templates.js";
import { canSeeSkill, grantSkillsToChannel, grantSkillsToUser, revokeSkillsFromChannel, revokeSkillsFromUser } from "../gateway/skills/authoring.js";
import { sanitizeSkillGrantNames } from "../gateway/access-grants.js";
import { listSkills } from "../gateway/skills/catalog.js";
import { applyChannelSkillSelection } from "../gateway/skills/channel-picker.js";
import { detachDmTemplateForSkills } from "../gateway/skills-view.js";
import { assertNewConnectionSelections, connectionListChoice, connectionListChoices, listAfterToggle, oneConnectionList } from "../gateway/connection-selection.ts";
import { assertCanManageChannelConnections } from "../gateway/channel-connections.ts";
import { channelVpnConfigured } from "../gateway/channel-vpn-control.js";
import { seedNamedMembers } from "../config/named-members.ts";
import { channelAccessOf, manageAccessOf } from "../config/channel-settings.ts";
import { COMPOSIO_INVENTORY_ACTION_ID } from "./composio-inventory-view.js";

import { createTtlSet } from "./util.js";
import { refreshDirectory } from "./directory.js";
import { readBotMemberships } from "./bot-membership.js";
import { handleBotJoinedChannel, handleMemberLeftChannel, invalidateConversationMembers, listConversationMemberIds } from "./members.js";
import { checkBotScopes, formatScopeWarning, shouldNotify } from "./scope-check.js";
import {
  buildCatalogManagerView, buildChannelSettingsErrorView,
  buildConnectionsEditorView,
  parseActionValue as parseChannelSettingsActionValue, editorMetadata, parseEditorMetadata, parseSettingsMetadata,
  readConnectionsForm, readTemplateForm, runtimeSelectTarget, readHarnessSelection,
  normalizeTab as normalizeSettingsTab, settingsCommand,
  CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_VPN_REFRESH_ACTION_ID,
  CHANNEL_SETTINGS_MODE_PREFIX, CHANNEL_SETTINGS_OPTION_PREFIX,
  CHANNEL_SETTINGS_ACTION_PATTERN, CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID,
  CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID, CHANNEL_SETTINGS_API_TOKEN_REVOKE_ACTION_ID,
  CHANNEL_SETTINGS_CLEAR_MAKE_ACTION_ID,
  CHANNEL_SETTINGS_CLOUD_ENGINE_PREFIX, CHANNEL_SETTINGS_CLOUD_MANAGE_ACTION_ID,
  CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_CALLBACK_ID,
  CHANNEL_SETTINGS_ROOT_CALLBACK_ID, CHANNEL_SETTINGS_FORM_OPEN_ACTION_ID, CHANNEL_SETTINGS_FORM_CANCEL_ACTION_ID,
  CHANNEL_SETTINGS_FORM_REMOVE_ACTION_ID, CHANNEL_SETTINGS_VAR_MENU_ACTION_ID, CHANNEL_SETTINGS_SCHEDULE_MENU_ACTION_ID,
  CHANNEL_SETTINGS_CONFIRM_ACTION_ID, CHANNEL_SETTINGS_CONFIRM_CANCEL_ACTION_ID, CHANNEL_SETTINGS_MEMBER_ACTION_ID,
  ACCESS_MEMBER_BLOCK_PREFIX, CHANNEL_SETTINGS_MEMBER_CLEAR_ACTION_ID, CHANNEL_SETTINGS_MEMBER_FIND_ACTION_ID, CHANNEL_SETTINGS_CLOUD_SELECT_PREFIX,
  CHANNEL_SETTINGS_SKILLS_SELECT_ACTION_ID, CHANNEL_SETTINGS_MY_SKILLS_SELECT_ACTION_ID, CHANNEL_SETTINGS_DM_MODE_ACTION_ID,
  CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID, offeredModeFlags,
  CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX, CHANNEL_SETTINGS_CLOUD_TOGGLE_PREFIX,
  CHANNEL_SETTINGS_CONNECTIONS_CALLBACK_ID, CHANNEL_SETTINGS_CONNECTIONS_EDIT_ACTION_ID,
  CHANNEL_SETTINGS_THREAD_RESET_ACTION_ID,
  CHANNEL_SETTINGS_HARNESSES_ACTION_ID, CHANNEL_SETTINGS_RUNTIME_EDIT_ACTION_ID, CHANNEL_SETTINGS_SECRETS_MANAGE_ACTION_ID,
  CHANNEL_SETTINGS_SKILLS_MANAGE_ACTION_ID, CHANNEL_SETTINGS_SKILL_PAGE_PREFIX,
  CHANNEL_SETTINGS_SKILL_TOGGLE_PREFIX, CHANNEL_SETTINGS_TEMPLATE_CALLBACK_ID,
  CHANNEL_SETTINGS_TEMPLATE_EDIT_ACTION_ID, CHANNEL_SETTINGS_TEMPLATE_SELECT_ACTION_ID,
  SETTINGS_DEFAULT_VALUE, SETTINGS_NONE_VALUE,
  CONNECTION_COMPOSIO_BLOCK_ID,
  TEMPLATE_BLOCK_ID,
} from "./channel-settings.js";
import { ACCESS_EDIT_ACTION_ID, ACCESS_CALLBACK_ID, accessFieldForm, accessFieldTarget, memberAccessForm } from "./access-settings.js";
import { POLICY_APPROVED_HARNESSES } from "../gateway/settings/policy.ts";
import { POSTURE_AUTO, POSTURE_LEAN, POSTURE_MODE } from "../gateway/settings/posture.ts";

import path from "node:path";

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerSlackUiActions } from "./ui-actions.ts";
import * as explorerHandlers from "./handlers/file-explorer.ts";
import * as secretHandlers from "./handlers/secrets.ts";
import { fileButtonNoticePayload, fileExplorerContext, openFileExplorer } from "./handlers/file-explorer.ts";
import { openSecretsManager, secretScopeLists, secretsContext } from "./handlers/secrets.ts";
export { fileButtonNoticePayload, fileExplorerContext, secretScopeLists, secretsContext };
// The Settings modal's snapshot, saves and sub-page handlers (./settings-modal/). Every name this
// module exported before the move is still exported from here.
import {
  channelSettingsContext, handleAccessSettingsSubmission, saveAccessSettings, setSettingsClient, settingsClickAdmission,
} from "./settings-modal/access.ts";
import {
  channelSettingsSnapshot, cloudEngineChoices, cloudManagerItems, mySkillPicker, pickerDiff, settingsRootView, skillManagerItems,
} from "./settings-modal/snapshot.ts";
import {
  applyChannelRuntimeSelection, applyDmPostureControl, applySettingsConfirm, applyThreadRuntimeSelection, applyVariableMenu,
  assertSettingsFormAllowed, changePostureFromSettings, clearThreadRuntimeSelection, connectionSettingsPatch, handleSettingsFormSubmission,
  patchAuditedChannelSettings, removeSettingsForm, revokeSettingsApiToken,
} from "./settings-modal/save.ts";
import { handleCustomMcpFormSubmission, handleCustomMcpSettingsAction, inlineMcpName } from "./settings-modal/custom-mcp.ts";
import { handleComposioSettingsAction, hydrateComposioSettings } from "./settings-modal/composio.ts";
import { applyAutomationAction, handleChannelVpnSettingsAction, hydrateChannelVpnSettings } from "./settings-modal/vpn-automation.ts";
export { accessPeople, channelSettingsContext, handleAccessSettingsSubmission, saveAccessSettings, settingsClickAdmission } from "./settings-modal/access.ts";
export {
  channelSettingsEditOptions, cloudSelectionsAfterToggle, runtimeScopes, settingsComposioRequest, settingsModalViews, settingsRootView, settingsVpnView,
} from "./settings-modal/snapshot.ts";
export {
  applyChannelRuntimeSelection, applyDmPostureControl, applySettingsConfirm, applyThreadRuntimeSelection, applyVariableMenu,
  clearThreadRuntimeSelection, connectionSettingsPatch, EMAIL_SETTINGS_FORM_TIMEOUT_MS, fieldForEmailError, handleSettingsFormSubmission,
  localSettingsFormProblem, removeSettingsForm, revokeSettingsApiToken, saveSettingsConfig, saveSettingsForm, SETTINGS_CONFIG_SAVE_BUDGET_MS,
  SETTINGS_FORM_TIMEOUT_MS,
} from "./settings-modal/save.ts";
export { applyCustomMcpAction, customMcpErrorBlock, handleCustomMcpFormSubmission, handleCustomMcpSettingsAction } from "./settings-modal/custom-mcp.ts";
export { channelComposioSettingsContext, handleComposioSettingsAction, hydrateComposioSettings } from "./settings-modal/composio.ts";
export { applyAutomationAction, channelVpnSettingsContext, handleChannelVpnSettingsAction, hydrateChannelVpnSettings } from "./settings-modal/vpn-automation.ts";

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
import { registerBusyThreadChoiceActions, slackQueueTransport } from "./busy-thread-choice.js";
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

// What the file explorer's and the secrets manager's handlers (./handlers/) need from this module.
// They are passed in, never imported, so a handler module does not import app.js.
const fileExplorerDeps = { openMenuControl: openChannelMenuControl, channelTypeOf: syntheticChannelType };
const secretsDeps = { openMenuControl: openChannelMenuControl, rootView: settingsRootView };

// The secrets manager's two handlers with this module's Settings page as the return view; a test
// may still pass its own `context` and `rootView`, as before the move.
export function handleSecretsAction(args, options = {}) {
  return secretHandlers.handleSecretsAction(args, { ...secretsDeps, ...options });
}
export function handleSecretFormSubmission(args, options = {}) {
  return secretHandlers.handleSecretFormSubmission(args, { ...secretsDeps, ...options });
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

// Open the Settings modal for an admitted clicker. The page and its helpers are ./settings-modal/.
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

  setSettingsClient(app.client);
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
  const open = {
    files: (openClient, triggerId, options) => openFileExplorer(openClient, triggerId, options, fileExplorerDeps),
    variables: openSecretsManager,
    settings: openChannelSettings,
  }[kind];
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

// A Slack Web API error's message is only its code ("An API error occurred: invalid_arguments");
// the schema path and reason ride in response_metadata.messages. One line with both.
export function slackErrorText(error, fallback = "Something went wrong.") {
  const base = String(error?.message || fallback);
  const messages = error?.data?.response_metadata?.messages;
  if (!Array.isArray(messages) || !messages.length) return base;
  return `${base} — ${messages.map((m) => String(m)).join("; ")}`.slice(0, 1500);
}

// Exported for test/slack-app-registrations.test.ts, which wires a fake Bolt App and pins the
// order and matchers of every listener registered here.
export async function connectAndWire(app) {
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
  // The file explorer's and the secrets manager's controls and message shortcuts (./handlers/).
  explorerHandlers.register(app, fileExplorerDeps);
  secretHandlers.register(app, secretsDeps);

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

  // The secrets manager's add/update form, then the file explorer's three forms (./handlers/).
  secretHandlers.registerForm(app, secretsDeps);
  explorerHandlers.registerForms(app);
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
  registerSlackUiActions(app, { transport: slackQueueTransport(slackHarnessTransport(processMessageEvent)) });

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
