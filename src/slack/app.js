// Slack Socket Mode gateway. Receives message events across DM / group DM / public & private
// channels, applies the gating rules (DM → no mention needed; everywhere else → require an
// explicit @bot mention), authorizes the author against the channel's allowedUsers, then runs
// the message through the gateway orchestrator and posts the reply in the thread.
import pkg from "@slack/bolt";
const { App, LogLevel, webApi } = pkg;

import { getChannelEntry, getChannelMeta, saveChannelMeta, getUsers, isAdmin, isApproved } from "../config/store.js";
import { effectiveWorkDir } from "../gateway/folders.js";
import { effectiveMeta } from "../gateway/run.js";
import { isAuthorized } from "../gateway/modes.js";
// Re-exported: the authorization contract moved to gateway/modes.js (beside canManage).
export { isAuthorized };
import { handleApprovalClick, handleApprovalCommentSubmit, APPROVAL_ACTIONS, setApprovalClient } from "./approvals.js";
import { MODEL_WIZARD_ENGINE_CLAUDE_ACTION, MODEL_WIZARD_ENGINE_CODEX_ACTION, modelOptionsForEngine } from "./model-wizard.js";
// Re-exported for existing importers (tests) — moved to slack/model-wizard.js.
export { modelOptionsForEngine };

import { logEvent } from "../util/logger.js";
export { nextRuntimeTriple, runtimeSettingsPatch } from "../gateway/settings/runtime.ts";

import { clearUpdateMarker, formatUpdateResult, readTerminalUpdateMarker } from "../gateway/updater.js";

import { resolveSlackConfig } from "../config/settings.js";
import { channelVpnConfigured } from "../gateway/channel-vpn-control.js";

import { createTtlSet } from "./util.js";
import { refreshDirectory } from "./directory.js";
import { checkBotScopes, formatScopeWarning, shouldNotify } from "./scope-check.js";
import { alertAdmins } from "../gateway/admin-alerts.ts";
import { buildChannelSettingsErrorView, buildChannelSettingsLoadingView, editorMetadata } from "./channel-settings.js";

import { registerSlackUiActions } from "./ui-actions.ts";
import * as explorerHandlers from "./handlers/file-explorer.ts";
import * as secretHandlers from "./handlers/secrets.ts";
import { fileButtonNoticePayload, fileExplorerContext, openFileExplorer } from "./handlers/file-explorer.ts";
import { openSecretsManager, secretScopeLists, secretsContext } from "./handlers/secrets.ts";
export { fileButtonNoticePayload, fileExplorerContext, secretScopeLists, secretsContext };
// The message events, slash commands, reactions, App Home and membership events (./handlers/),
// each registered from connectAndWire below. The names this module exported before the move are
// still exported from here.
import * as messageHandlers from "./handlers/messages.ts";
import * as commandHandlers from "./handlers/commands.ts";
import * as reactionHandlers from "./handlers/reactions.ts";
import * as homeHandlers from "./handlers/home.ts";
import * as membershipHandlers from "./handlers/membership.ts";
import * as conversationLifecycleHandlers from "./handlers/conversation-lifecycle.ts";
export { followupIdentity } from "./handlers/messages.ts";
export { canEngageThreadByReaction, reactionNeedsThreadOwnership } from "./handlers/reactions.ts";
export { homeVisibleChannels } from "./handlers/home.ts";
// The Settings modal's snapshot, saves and sub-page handlers (./settings-modal/). Every name this
// module exported before the move is still exported from here.
import { channelSettingsContext, setSettingsClient } from "./settings-modal/access.ts";
import { settingsRootView } from "./settings-modal/snapshot.ts";
import { hydrateComposioSettings } from "./settings-modal/composio.ts";
import { hydrateChannelVpnSettings } from "./settings-modal/vpn-automation.ts";
// The Settings controls and view submissions (bf-app-settings-actions); slackErrorText moved with them.
import * as settingsActions from "./settings-modal/actions.ts";
import * as settingsViews from "./settings-modal/views.ts";
export { slackErrorText } from "./settings-modal/actions.ts";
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
import { rememberSlackBot } from "../gateway/slack-own-posts.ts";
import { processMessageEvent, runQueue, stopRunsInChannel, stripMentions, isIgnorable, fetchThreadContext, deleteThreadMessages, ensureRegistered, ensureUserKnown } from "./message-pipeline.js";
import { registerQuestionActions } from "./questions.js";
import { createAppContextStore } from "./app-context.js";
import { registerBusyThreadChoiceActions, slackQueueTransport } from "./busy-thread-choice.js";
import { registerAgentInterfaceHandlers } from "./agent-interface.js";
import { isCodeChannelMeta } from "../gateway/code-channels.js";
import { registerEngineSwitchChoiceActions, slackHarnessTransport } from "./engine-switch-choice.js";
import { threadFeedbackOutcome } from "./thread-completion.js";
import { buildMenuCard, buildMenuResumeView } from "./menu.js";
// Re-exported for existing importers (tests) — moved to slack/message-pipeline.js.
export { stripMentions, isIgnorable, fetchThreadContext, deleteThreadMessages };

// Processed Slack event ids. Socket Mode can redeliver an envelope (delayed ack, connection
// blip); without this the whole pipeline runs twice — double tokens, double cost, duplicate
// replies. The TTL comfortably covers Slack's retry window.
const seenEvents = createTtlSet(5 * 60 * 1000);

// Synthetic events (a slash command, a 🤖 reaction, the App Home, a join backfill) are built by
// US, not delivered by Slack, so they carry no authoritative channel_type. Only the DM case is
// unambiguous from the id; for everything else return undefined and let resolveConversation read
// the real kind from conversations.info. Guessing "channel" here is what let one /model in a
// private channel relabel it public.
function syntheticChannelType(channelId) {
  return String(channelId || "").startsWith("D") ? "im" : undefined;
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

// What the file explorer's, the secrets manager's and the Settings controls' handlers (./handlers/,
// ./settings-modal/) need from this module. They are passed in, never imported, so a handler
// module does not import app.js.
const fileExplorerDeps = { openMenuControl: openChannelMenuControl, channelTypeOf: syntheticChannelType };
const secretsDeps = { openMenuControl: openChannelMenuControl, rootView: settingsRootView };
const settingsActionDeps = { openMenuControl: openChannelMenuControl };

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
// The Web API client has no request timeout of its own, so a request Slack never answers left a
// click with no window and no words for as long as the connection stayed up; each attempt here
// gives up after INTERACTIVE_REQUEST_TIMEOUT_MS and the click is answered with what failed.
export const INTERACTIVE_REQUEST_TIMEOUT_MS = 5_000;
let interactiveClient = null;
let homeReadClient = null;
export function createInteractiveSlackClient(botToken, { WebClient = webApi.WebClient, timeout = INTERACTIVE_REQUEST_TIMEOUT_MS } = {}) {
  return new WebClient(botToken, {
    logLevel: LogLevel.INFO,
    rejectRateLimitedCalls: true,
    retryConfig: { retries: 2, factor: 1, minTimeout: 250, maxTimeout: 500 },
    timeout,
  });
}

// Open the Settings modal for an admitted clicker. The page and its helpers are ./settings-modal/.
// The trigger is consumed FIRST, with a window that shows nothing of the conversation: the
// membership read (a Slack call) and the page build (the thread's runtime and resume session
// included) used to run before views.open and could outlast Slack's three seconds, leaving the
// click with no window. The admitted page then replaces the loading window; a refusal found after
// it opened is shown in that window, and the error is marked so the caller does not say it twice.
async function openChannelSettings(client, triggerId, { channelId, userId, threadTs = "", tab = "agent" } = {}) {
  const opened = await client.views.open({ trigger_id: triggerId, view: buildChannelSettingsLoadingView() });
  const viewId = opened?.view?.id;
  if (!viewId) throw new Error("Slack opened Settings without returning a view id. Click Settings again.");
  let entry, meta, state, shown;
  try {
    const context = await channelSettingsContext(client, { channelId, userId, verifyMembership: true });
    ({ entry, meta } = context);
    state = { channelId, slug: entry.slug, threadTs, ownerId: userId, tab };
    shown = await client.views.update({
      view_id: viewId,
      ...(opened.view.hash ? { hash: opened.view.hash } : {}),
      view: await settingsRootView(entry, meta, state, context.userIsAdmin, { tab }),
    });
  } catch (error) {
    await client.views.update({ view_id: viewId, view: buildChannelSettingsErrorView(error?.message || "Couldn't open Settings.") })
      .then(() => { if (error && typeof error === "object") error.shownInView = true; }, () => {});
    throw error;
  }
  // The repaints below need the page's own hash; without one they address the view by id alone.
  const view = shown?.view?.id ? shown.view : { id: viewId };
  // Only a provisioned service needs the status helper; every other conversation already rendered
  // its final "Not configured" row, so opening Settings costs no subprocess and no second update.
  if (tab === "agent" && channelVpnConfigured(meta)) await hydrateChannelVpnSettings(client, view, state);
  await hydrateComposioSettings(client, view, state);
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
  // App Home's own reads (thread inspections, history roots, permalinks, membership) get a client
  // of their own, made the same way: they are background reads that could fill the listener
  // client's queue, and on that client one 429 paused every queued call — card clicks included —
  // for its retry-after, then retried up to ten times over about thirty minutes. Here a 429 fails
  // the read at once; Home already shows such a thread as "could not be verified" and retries.
  homeReadClient = createInteractiveSlackClient(botToken);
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

// DM every admin the "add these scopes + reinstall" message, each on their own chat system
// (src/gateway/admin-alerts.ts): a Slack admin through this connection's client, which is the
// only Slack connection while the connect is still running; an admin who works on Microsoft Teams
// or Google Chat through that system's live connection, so a missing `im:write` (no Slack DM can
// be opened) still reaches them there. Unreached admins are logged by the helper.
// Exported for test/admin-alerts.test.ts.
export async function notifyAdminsScopes(client, missing) {
  const text = ({ platform }) => formatScopeWarning(missing, { slackLinks: platform === "slack" });
  const result = await alertAdmins(text, { tag: "slack-scopes", via: [client] });
  await logEvent("scope_check_notified", { admins: result.sent, missing: missing.join(",") });
  return result;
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

  // The Settings modal's controls, then its view submissions (./settings-modal/actions.ts, views.ts).
  settingsActions.register(app, settingsActionDeps);
  settingsViews.register(app);

  // The secrets manager's add/update form, then the file explorer's three forms (./handlers/).
  secretHandlers.registerForm(app, secretsDeps);
  explorerHandlers.registerForms(app);
  for (const a of APPROVAL_ACTIONS) app.action(a, handleApprovalClick);
  registerBusyThreadChoiceActions(app);
  registerQuestionActions(app, processMessageEvent, { botUserId, teamId });
  // Harness-switch cards posted before the shared card (their 15-minute life spans the upgrade).
  registerEngineSwitchChoiceActions(app, processMessageEvent);
  // Slack's native Stop button, session renames, 👍/👎 answer feedback and the ack-only URL
  // buttons in composed replies / data-table rows.
  registerAgentInterfaceHandlers(app, {
    botUserId, seenEvents, authorizedControlEntry, stopRunsInChannel, setAssistantStatus,
    onPositiveFeedback: threadFeedbackOutcome,
    onNegativeFeedback: threadFeedbackOutcome,
    // A thread-less Stop names a code channel's one session (everything running there).
    isCodeChannel: async (channelId) => {
      const entry = await getChannelEntry(channelId);
      return Boolean(entry) && isCodeChannelMeta(await getChannelMeta(entry.slug));
    },
  });
  // The /model wizard's controls and the retired /engine picker (./handlers/commands.ts).
  commandHandlers.registerModelWizard(app);
  app.view("cg_approval_comment_modal", handleApprovalCommentSubmit);
  // The 💻 "Resume in terminal" button (./handlers/commands.ts).
  commandHandlers.registerResumeAction(app);

  // Every neutral card button (`cgui:`) and dialog goes through the one card action router, and so
  // does the "Check status" button of a background job's started message (cg_bgjob_status). A
  // harness choice's click re-runs the waiting message through the pipeline it came from.
  registerSlackUiActions(app, { transport: slackQueueTransport(slackHarnessTransport(processMessageEvent)) });

  // What the event, command, reaction, Home and membership handlers (./handlers/) need from this
  // connection and module. They are passed in, never imported, so a handler module does not
  // import app.js.
  const deps = {
    botUserId, teamId, seenEvents, activeAppContexts, authorizedControlEntry,
    channelTypeOf: syntheticChannelType, handleMenuCommand, handleMenuResumeAction,
  };
  // app_context_changed, message and app_mention (./handlers/messages.ts).
  messageHandlers.register(app, deps);
  // The slash commands and the reply menu's message buttons (./handlers/commands.ts).
  commandHandlers.register(app, deps);
  // Reactions: ✅ acknowledgments and follow-ups, stop emoji, mention-by-reaction (./handlers/reactions.ts).
  reactionHandlers.registerAdded(app, deps);
  // The App Home and its controls (./handlers/home.ts), then reaction_removed: the order Bolt
  // matched these in before the move (test/slack-app-registrations.test.ts).
  homeHandlers.register(app, { ...deps, ...(homeReadClient ? { homeReadClient } : {}) });
  reactionHandlers.registerRemoved(app, deps);
  // member_left_channel and member_joined_channel (./handlers/membership.ts).
  membershipHandlers.register(app, deps);
  // Renamed, archived, unarchived and deleted conversations (./handlers/conversation-lifecycle.ts).
  conversationLifecycleHandlers.register(app);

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
