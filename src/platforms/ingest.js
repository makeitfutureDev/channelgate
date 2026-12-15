import { foregroundAudience, foregroundRunFacts } from "../gateway/foreground-audience.ts";
import { getThreadSudo } from "../gateway/thread-engine.js";
import { applyEngineDirective, parseEngineDirective } from "../gateway/engine-directive.ts";
import { replyMenuSentence } from "../gateway/reply-menu.ts";
import { assertEngineSelectable } from "../engines/selection.js";
import { channelEngineRefusal } from "../gateway/channel-engines.js";
import { describeSelectionText } from "../gateway/license-pool.js";
// Teams and Google Chat bindings for the shared incoming-message flow.
import { isStopActiveCommand } from "./stop-active-command.ts";
import { stopActiveTurn } from "../gateway/stop-active-turn.ts";
import { conversationTurn } from "./conversation-turn.ts";
import { QUESTION_AMBIGUOUS_REPLY_TEXT, retireQuestionFormsForReply, submittedQuestionFor, verifyQuestionContinuation } from "./question-forms.ts";
import { AUTOMATED_ORIGINS as AUTOMATED_ORIGIN_LIST } from "../gateway/origins.ts";
import { eligiblePendingMessage } from "./pending-activity.ts";
import { dispatchIncomingMessage } from "../gateway/message-flow.ts";
import { accessRequestReply, authorizationDenialReason } from "../gateway/modes.js";
import { requestAccessOnRefusal } from "../gateway/access-requests.ts";
import { markAgentPresent } from "../gateway/conversation-presence.ts";
import { autoApproveUser } from "../gateway/user-auto-approval.js";
import { reportPreTurnFailure } from "../gateway/preturn-failure.ts";
import { isForceStopping } from "../gateway/shutdown.js";
import { upsertChannelEntry, getChannelEntry, getChannelMeta, saveChannelMeta, defaultChannelMeta, getUser, setUser } from "../config/store.js";
import { getDefaultChannelAccess, applyChannelTemplate, getDefaultNudges, getEngineFallbackMode, voiceCallsAvailable } from "../config/settings.js";
import { effectiveWorkDir, ensureChannelFolder } from "../gateway/folders.js";
import { adoptConversationName } from "../gateway/conversation-name.ts";
import { runMessage, effectiveMeta } from "../gateway/run.js";
import { referencedWorkspaceFiles } from "../gateway/reply-files.js";
import { logEvent } from "../util/logger.js";
import { logUnauthorizedMessage } from "../gateway/turn-hooks.ts";
import { platformOr, platformSupports } from "./registry.js";
import { deliverConversationAnswer as deliver } from "./answer-delivery.js";
import { sessionKeyForMessage, rememberReplySession, recordedReplySession } from "./reply-sessions.js";
import { rememberOwnMessage } from "./own-messages-delete.ts";
import { acknowledgeReaction, reopenReaction } from "./reaction-controls.js";
import { admitsOwnPostReply, adoptOwnPostSession } from "./own-posts.ts";
import { admitsVoiceAutoStart } from "./voice-auto-start.ts";
import { noteThreadSpeaker } from "../gateway/thread-speaker-store.ts";
import { observePlatformFollowupMessage } from "../gateway/platform-followups.ts";
import { noteUserActivity } from "../gateway/nudges.js";
import { CODE_CHANNEL_SESSION_KEY, isCodeChannelMeta, syncCodeChannelMeta } from "../gateway/code-channels.js";
import { dispatchMessageText } from "../gateway/chat-feature.ts";
import { privateReplyFor } from "./private-reply.ts";
import { COMMANDS } from "../gateway/commands.ts";
import { PERSONAL_COMMAND } from "../gateway/personal-commands.ts";
import { prepareVoiceAttachments } from "./voice.js";
import { createConversationControls } from "./conversation-controls.js";
import { pinHarnessChoice } from "./harness-switch-choice.ts";
import { currentInboundRerun } from "../gateway/turn-answer.ts";
export { createConversationProgress } from "./conversation-progress.js";

// Turns the daemon starts on a person's behalf from a provider event (no typed message): the
// origin each may carry. Such a turn never runs commands or directives from its text, never
// registers or auto-approves its author, and runs as an untrusted principal.
export const AUTOMATED_ORIGINS = new Set(AUTOMATED_ORIGIN_LIST); // a view of gateway/origins.ts

// Store visibility controls where a conversation name may be shown. Map platform kinds explicitly.
const STORE_TYPE = { dm: "im", group: "mpim", channel: "channel" };

// What the refusal sentence needs to know of its author (modes.js authorizationDenialReason).
async function authorFacts(userId) {
  const user = (await getUser(userId).catch(() => null)) || {};
  return { authorId: userId, isAdminUser: user.isAdmin === true, isApprovedUser: user.approved === true };
}

// A delivered message the gateway was not addressed in: only for a conversation it already
// manages, and only as follow-up evidence (a person answered in this thread).
async function observeUnaddressed(message) {
  if (message.trigger !== "message" || message.kind !== "channel" || !message.threadKey || !message.userId) return;
  const entry = await getChannelEntry(message.conversationId);
  if (!entry) return;
  observePlatformFollowupMessage({ message, slug: entry.slug, channelName: entry.name, addressed: false });
  noteUserActivity(entry.slug, message.threadKey);
}

// Register (or refresh) the conversation and make sure its gated folder exists. The platform is
// stamped explicitly: reading a missing platform falls back to Slack, and a Google Chat space that
// silently claimed to be a Slack channel would be handed Slack's reply modes and Slack's guide.
export async function ensureConversation(message, connector = null) {
  // Directory failures must not block a turn or replace an already resolved name with an ID.
  const resolvedName = await connector?.conversationName?.(message).catch(() => "");
  const info = {
    name: resolvedName || message.conversationName || undefined,
    type: STORE_TYPE[message.kind] || "channel",
    isDM: message.isDM,
    platform: message.platform,
  };
  const entry = await upsertChannelEntry(message.conversationId, info);
  let meta = await getChannelMeta(entry.slug);
  if (!meta) {
    meta = applyChannelTemplate(defaultChannelMeta({ channelId: message.conversationId, ...info, name: entry.name }));
    if (!info.isDM) meta.access = getDefaultChannelAccess();
    if (info.isDM) meta.dmUserId = message.userId;
    await saveChannelMeta(entry.slug, meta);
  }
  // The stored name follows the platform's current one (the shared rule Slack uses too).
  const adopted = await adoptConversationName(entry.slug, meta, entry.name);
  meta = adopted.meta;
  await ensureChannelFolder(entry.slug, meta, { renamedFrom: adopted.renamedFrom });
  return { entry, meta };
}

// First sighting of an author: record them so an admin has someone to approve in the Users page.
// Unlike Slack there is no directory call to make — the display name rides the message.
async function ensureUserKnown(message) {
  const existing = await getUser(message.userId);
  if (existing) {
    if (existing.platform !== message.platform) await setUser(message.userId, { platform: message.platform });
    if (typeof existing.nudges !== "boolean") await setUser(message.userId, { nudges: getDefaultNudges() });
    return;
  }
  await setUser(message.userId, {
    platform: message.platform,
    name: message.userName || message.userEmail || message.userId,
    nudges: getDefaultNudges(),
  });
}

// `controls` may be shared with the surface's native controls (Teams queue cards steer the live
// lanes they own); `queueNotice` lets a surface answer a queued message with its own controls.
// `harnessSwitch` is the surface's "ask before switching harness" card ({ available, notice },
// harness-switch-choice.ts). Without one, or while it cannot take a click, a turn fails over
// automatically whatever the setting says: asking where nobody can answer would strand the thread.
export function createIngest({ connector, log = console, run = runMessage, onCommand = null, voice = prepareVoiceAttachments, controls = createConversationControls(), queueNotice = null, queueMemoryReview = null, diagnoseRunError = null, harnessSwitch = null } = {}) {
  const adapter = platformOr(connector?.platform);

  // `fork` is set only by the daemon's own fork runner (a thread fork's opening request, authored
  // by its requester in the new thread): { sourceSessionId, onSourceForked, fallbackContext }, or
  // { sourceSessionId: "", replayContext } for a fork onto another license or harness. Its text is a
  // request, never a command; the turn starts from a native copy of the source session, or from a
  // fresh session given the replayed source thread.
  // `automation` is set only by daemon-side producers (Teams meeting transcripts): { origin }.
  // `harnessChoice` is set only by an accepted click on the harness-switch card: { engine, switch }
  // beside the replayed message that failed. It was a turn already, so its text is never read as a
  // command or a directive again; it passes every other gate like a new message.
  // `replay` is the transport's own JSON description of this message (the payload of its durable
  // inbox row). A waiting harness-switch card keeps it, and an accepted click hands it back to the
  // transport's `connector.rerunTurn`; a message that arrived without one is never asked about.
  // `questionAnswer` is set only by the transport's intake of a submitted question form
  // (question-forms.ts): { id }. Its text is the form's answers, never a command or a directive,
  // and it runs only as the requester's own answers in the session the form was asked in.
  // A failure before the turn started (registering the conversation, preparing its folder, a
  // command's own step) is said once in the thread and audited (gateway/preturn-failure.ts); the
  // durable inbox then closes the row instead of re-running or re-announcing it. What escaped a
  // turn that had started, or the daemon's exit, is rethrown as it always was.
  return async function ingest(message, options = {}) {
    if (message.platform !== adapter.id) throw new Error(`${adapter.id} ingest received a ${message.platform} message`);
    if (options.automation && !AUTOMATED_ORIGINS.has(options.automation.origin)) throw new Error(`${adapter.id} ingest received an unknown automated origin`);
    try {
      return await ingestMessage(message, options);
    } catch (error) {
      if (isForceStopping()) throw error;
      const handled = await reportPreTurnFailure({
        error, channelId: message.conversationId, authorId: message.userId, isDM: message.isDM, platform: adapter.id,
        automated: Boolean(options.automation), log,
        say: (text) => connector.post({ conversationId: message.rawConversationId, threadKey: message.threadKey, text }),
      });
      if (!handled) throw error;
      return { skipped: "setup-failed" };
    }
  };

  async function ingestMessage(message, { serviceUrl = '', queuedNoticeOnly = false, position = 0, isQueued = null, queuedEvent = null, onWorking = null, interruptedWorking = null, fork = null, automation = null, harnessChoice = null, replay = null, questionAnswer = null } = {}) {
    const automated = Boolean(automation);
    if (serviceUrl) connector.rememberServiceUrl?.(message.rawConversationId, serviceUrl);

    // Nothing to answer. An empty body with attachments is still a turn (a screenshot with no
    // caption is a real request); an empty body with nothing at all is not.
    if (!message.text && !message.attachments.length) return { skipped: "empty" };

    // The mention gate, identical in spirit to Slack's: a DM addresses us by existing, anywhere
    // else must say so. Both surfaces additionally only DELIVER mentioned messages by default
    // (`seesUnmentionedMessages: false`), so this is belt and braces — and it stays correct if an
    // operator grants Teams RSC or Chat's space-wide events later.
    //
    // One more way in, on surfaces that declare `ownPostReplies`: a new message in a thread one of
    // the bot's own unattended posts started (a schedule result, a reminder), or quoting one in a
    // flat chat, is a reply to the bot (own-posts.ts). Admission below still decides whether that
    // person may talk here.
    const ownPostReply = !message.isDM && !message.mentionsBot && message.trigger === "message" && admitsOwnPostReply(message);
    // Another app posting in a thread the surface shows us means this agent no longer spoke last
    // there (voice auto-start below; gateway/thread-speaker-store.ts).
    if (message.fromApp && !message.isDM && message.threadKey && message.trigger === "message") {
      try { noteThreadSpeaker({ conversationId: message.conversationId, threadKey: message.threadKey, self: false }); }
      catch (error) { log.warn?.(`[${adapter.id}] thread speaker not recorded: ${error?.message || error}`); }
    }
    // And the author's own voice auto-start setting (voice-auto-start.ts): a voice clip replied
    // into a thread where this agent answered last, by a person who may talk here, starts a turn
    // as a mention would. A daemon-made turn is never one.
    const voiceAutoStart = !message.isDM && !message.mentionsBot && !ownPostReply && !automation && !fork && !harnessChoice && !questionAnswer
      && message.trigger === "message" && await admitsVoiceAutoStart(message).catch((error) => {
        log.warn?.(`[${adapter.id}] voice auto-start check failed: ${error?.message || error}`);
        return false;
      });
    if (!message.isDM && !message.mentionsBot && !ownPostReply && !voiceAutoStart && !(message.trigger === "reaction" && platformSupports(adapter.id, "reactionTriggers"))) {
      // An unaddressed channel message the surface delivered anyway (Teams all-message delivery)
      // still tells the follow-up digest and the quiet-thread nudge that a person replied.
      await observeUnaddressed(message).catch(() => {});
      return { skipped: "not-mentioned" };
    }
    if (voiceAutoStart && !queuedNoticeOnly) {
      await logEvent("voice_auto_start", { channel: message.conversationId, author: message.userId, platform: adapter.id }).catch(() => {});
    }

    // An automated turn acts for a person the gateway already knows; it never creates or approves one.
    if (automated && !await getUser(message.userId)) {
      await logEvent("automated_turn_refused", { channel: message.conversationId, author: message.userId, origin: automation.origin, reason: "unknown-author", platform: adapter.id });
      return { skipped: "unknown-author" };
    }
    // A message the chat system delivered from this conversation proves the agent is in it. A
    // record archived because the agent was removed is restored before anything is set up: the
    // "added" event that would have restored it can be missed, and the folder provisioner and the
    // run resolver refuse an archived conversation. An automated turn and a fork's opening request
    // are daemon-made and prove nothing; nor does a message sent before the removal and worked
    // through after it (a durable-inbox replay), which its own time tells apart where the
    // transport gives one (gateway/conversation-presence.ts).
    if (!automated && !fork) await markAgentPresent(message.conversationId, { detail: "message", platform: adapter.id, since: message.sentAt });
    let registered;
    try {
      registered = await ensureConversation(message, connector);
      if (!automated) {
        await ensureUserKnown(message);
        await autoApproveUser(message.userId, message.userEmail, message.platform);
      }
    } catch (error) {
      if (error?.code !== "license_registration_limit") throw error;
      await connector.post({ conversationId: message.rawConversationId, threadKey: message.threadKey, text: error.message });
      return { skipped: error.code };
    }
    const { entry } = registered;
    // A code space (gateway/code-channels.js) is a child of the space it was opened from: its
    // policy, secrets and skills are re-projected from the origin before anything is decided here.
    const meta = isCodeChannelMeta(registered.meta) ? await syncCodeChannelMeta(entry.slug, registered.meta) : registered.meta;
    const codeChannel = isCodeChannelMeta(meta);
    // Follow-up tracking is passive, like Slack's channel observer: it records the person's message
    // before access is decided, and grants nothing. Asking for your own overview or pending list
    // (`/home`, `/pending`) is not an answer in the thread it was typed in.
    if (message.trigger === "message" && !queuedNoticeOnly && !harnessChoice && !PERSONAL_COMMAND.test(message.text.trim())) {
      try { observePlatformFollowupMessage({ message, slug: entry.slug, channelName: entry.name, addressed: true }); }
      catch (error) { log.warn?.(`[${adapter.id}] follow-up tracking failed: ${error?.message || error}`); }
    }
    // Trusted platform identity metadata gives the person a name on the Users page and on the
    // card that asks an admin to approve them. Recording it grants no permission to run or use
    // workspace controls.
    if (!automated) await connector.recordUser?.(message);

    return dispatchIncomingMessage({
      actorId: message.userId, isDM: message.isDM, meta, slug: entry.slug,
      // Resolving a quoted reply also persists its session mapping, so defer it until authorized.
      // A code space is ONE session for the whole space; each reply still goes into the thread the
      // person wrote in (message.threadKey), as Slack's code channels do.
      threadKey: () => codeChannel ? CODE_CHANNEL_SESSION_KEY : sessionKeyForMessage(message),
      denied,
      admitted,
    });

    async function denied(reason, { threadKey }) {
      const unauthorized = reason === "unauthorized";
      if (unauthorized) log.info?.(`[${adapter.id}] unapproved author ${message.userId} in ${entry.slug} — ignoring`);
      // Nobody typed an automated turn, so nobody is told it was refused; the event records it.
      if (automated && unauthorized) {
        await logEvent("automated_turn_refused", { channel: message.conversationId, author: message.userId, slug: entry.slug, origin: automation.origin, reason: "unauthorized", platform: adapter.id });
        return { skipped: "unauthorized" };
      }
      // In a channel, the refusal also posts the card that lets this person in: an admin's, to
      // approve them as a user, or the channel managers' for an approved user its policy leaves
      // out (gateway/access-requests.ts). A direct message gets no card.
      const asked = unauthorized && !message.isDM ? await requestAccessOnRefusal({
        channelId: message.conversationId, slug: entry.slug, meta, isDM: message.isDM,
        threadKey: message.threadKey || threadKey || "",
        requesterId: message.userId, requesterName: message.userName || "",
        note: message.raw?.unrecognizedUser ? `Not yet recognized by the gateway (${adapter.label} ${message.raw?.senderName || message.userId}): an outside member, or someone who has not @mentioned the app yet.` : "",
      }) : {};
      await connector.post({
        conversationId: message.rawConversationId,
        threadKey: !unauthorized && message.trigger === "reaction" && message.threadKey ? threadKey : message.threadKey,
        text: unauthorized
          ? accessRequestReply(message.userName || "", asked) || (meta.isDM || message.isDM
            ? `Sorry ${message.userName || "there"}, you're not approved to use ChannelGate yet. An admin can approve you in the Users settings.`
            : `Sorry ${message.userName || "there"}, ${authorizationDenialReason(meta, message.isDM, await authorFacts(message.userId))}`)
          : "⛔ This is a sudo thread. Only organization admins can send messages or run work here.",
      }).catch(() => {});
      if (unauthorized) await logUnauthorizedMessage({ channelId: message.conversationId, authorId: message.userId, slug: entry.slug }, adapter.id);
      else await logEvent("sudo_thread_message_rejected", { channel: message.conversationId, author: message.userId, slug: entry.slug, platform: adapter.id, threadKey });
      return { skipped: reason };
    }

    async function admitted({ authorIsAdmin, threadKey: sessionKey }, processTurn) {
      // An archived code space keeps its history, but the gateway no longer works there.
      if (codeChannel && meta.codeChannel.archivedAt) {
        if (!queuedNoticeOnly) await connector.post({
          conversationId: message.rawConversationId,
          threadKey: message.threadKey,
          text: "This code space is archived, so the agent no longer works here. Continue in the space it was opened from, or ask there for a new code space.",
        }).catch(() => {});
        return { skipped: "code-channel-archived" };
      }
      if (!codeChannel && message.trigger === "reaction" && message.threadKey) message = { ...message, threadKey: sessionKey };
      if (message.trigger === "message" && !queuedNoticeOnly && !harnessChoice) {
        // A person's message answers any pending quiet-thread nudge here, and a reply under a
        // schedule result continues that run's session for the person it ran as.
        noteUserActivity(entry.slug, sessionKey);
        try { adoptOwnPostSession({ slug: entry.slug, message, sessionKey }); }
        catch (error) { log.warn?.(`[${adapter.id}] own-post session not adopted: ${error?.message || error}`); }
      }
      const rememberReply = (sent) => {
        // Every message posted here is the gateway's own in this session: what `/delete` may remove.
        if (sent?.messageId) {
          try { rememberOwnMessage(message.conversationId, sent.messageId, sessionKey); }
          catch (error) { log.warn?.(`[${adapter.id}] own message not recorded: ${error?.message || error}`); }
        }
        if (message.kind !== "dm" && sent?.messageId) {
          rememberReplySession(message.conversationId, sent.messageId, sessionKey);
          // This agent spoke in the thread (what voice auto-start asks).
          if (message.threadKey) {
            try { noteThreadSpeaker({ conversationId: message.conversationId, threadKey: message.threadKey, self: true }); }
            catch (error) { log.warn?.(`[${adapter.id}] thread speaker not recorded: ${error?.message || error}`); }
          }
        }
      };

      const reply = async (text) => deliver(connector, message, null, text, rememberReply);
      // The Files/Variables/Settings menu (plus files the answer named) rides final answers, errors
      // and stops on surfaces whose connector renders it, bound to this requester like Slack's.
      // Dashboard always, Call while the gateway offers voice calls: each click mints the
      // clicker's own private sign-in link (gateway/dashboard-launch.ts); the reply carries none.
      const replyMenu = (result = null) => connector.replyMenu ? {
        conversationId: message.rawConversationId, sessionKey, authorId: message.userId, dashboard: true, call: Boolean(voiceCallsAvailable()),
        files: result ? referencedWorkspaceFiles(result.content, result.cwd || effectiveWorkDir(entry.slug, meta)) : [],
      } : null;
      // A durable queue notice shares every conversation/author/sudo gate with a turn, but cannot
      // run an engine or command. Recheck after authorization so cancelled or started work stays quiet.
      if (queuedNoticeOnly) {
        if (isQueued?.() && Number.isSafeInteger(position) && position > 0) {
          let shown = false;
          if (queueNotice && queuedEvent) {
            try { shown = await queueNotice({ message, sessionKey, position, queuedEvent, isQueued }); }
            catch (error) { log.warn?.(`[${adapter.id}] queue controls could not be posted: ${error?.message || error}`); }
          }
          if (!shown && isQueued()) await reply(`Queued in this session (position ${position}).`);
        }
        return { skipped: 'queue-notice' };
      }
      // Native command replies share the same source conversation and group quote mapping as text.
      const replyCard = platformSupports(adapter.id, 'richCards') !== 'none' && typeof connector.postCard === 'function' ? async ({ card, text = '' }) => {
        const sent = await connector.postCard({ conversationId: message.rawConversationId,
          threadKey: message.threadKey, card, text });
        rememberReply(sent);
        return sent;
      } : null;
      if (message.trigger === "reaction" && message.reactionAction === "ack") {
        await acknowledgeReaction({ message, reply, sessionKey, connector });
        return { command: true };
      }
      if (message.trigger === "reaction" && message.reactionAction === "reopen") {
        await reopenReaction({ message, reply, sessionKey, connector });
        return { command: true };
      }
      // Commands and directives belong to a message a person typed: never to a fork's opening
      // request, and never to a turn the daemon started for someone.
      const typed = !fork && !automated && !harnessChoice && !questionAnswer;
      const choice = automated ? { text: message.text } : foregroundAudience(message.text, {
        isDM: message.isDM, sudo: await getThreadSudo(entry.slug, sessionKey), maySelect: !fork && !questionAnswer && message.trigger !== "reaction",
      });
      if (choice.privateAccess) {
        if (!choice.text && !message.attachments.length) {
          await reply("Use `/private <task>` to work with your personal access in this thread. Your reply is visible here.");
          return { command: true };
        }
        message = { ...message, text: choice.text, promptText: choice.text };
      }
      // The author passed every message gate above; the answers must also be theirs, to a form
      // that was submitted, in this session. Anything else is dropped unrun.
      let question = questionAnswer ? submittedQuestionFor(questionAnswer, { conversationId: message.conversationId, authorId: message.userId, sessionKey }) : null;
      if (questionAnswer && !question) {
        await logEvent("question_continuation_refused", { channel: message.conversationId, author: message.userId, slug: entry.slug, platform: adapter.id, threadKey: sessionKey });
        return { skipped: "question-mismatch" };
      }
      // "Switch" on the harness-switch card: the thread continues on the chosen harness, under the
      // same checks a typed `claude` / `codex` directive passes. "Try again" changes nothing.
      // The one re-run of such a turn after a restart (durable-inbox.js) does not pin again: the
      // interrupted run already made the switch, the thread is still on the chosen harness, and a
      // selection someone made since is theirs to keep.
      if (harnessChoice?.switch && !currentInboundRerun()) {
        try {
          await assertEngineSelectable(harnessChoice.engine, { meta });
          const refusal = channelEngineRefusal(meta, harnessChoice.engine);
          if (refusal) { await reply(refusal); return { command: true }; }
          await pinHarnessChoice({ slug: entry.slug, threadKey: sessionKey, engine: harnessChoice.engine, meta: effectiveMeta(meta), actor: message.userId, channelId: message.conversationId });
        } catch (error) {
          await reply(error.message);
          return { command: true };
        }
      }
      if (typed && !message.attachments.length && message.trigger !== "reaction" && isStopActiveCommand(message.text)) {
        await reply(stopActiveTurn({ slug: entry.slug, channelId: message.conversationId, threadKey: sessionKey,
          actor: message.userId, admin: authorIsAdmin, eventId: message.messageId }));
        return { command: true };
      }
      const pendingAdmission = pending => eligiblePendingMessage(adapter.id, pending, entry.slug, sessionKey);
      const pendingControls = {
        pendingForSession: connector.pendingForSession ? scope => connector.pendingForSession({ ...scope, isEligible: pendingAdmission }) : null,
        cancelPendingForSession: connector.cancelPendingForSession ? scope => connector.cancelPendingForSession(scope) : null,
        // Question forms a stop or clear cancelled: their cards are replaced (question-forms.ts).
        settleQuestions: connector.settleQuestions ? records => connector.settleQuestions(records) : null,
      };
      if (typed && onCommand && await onCommand({ message, sessionKey, entry, meta, authorIsAdmin, reply, replyCard, controls, ...pendingControls })) return { command: true };
      // The registry's typed commands (gateway/commands.ts), /tasks, /loop [status|stop] and the
      // /compact refusal on engines that cannot compact among them.
      // `/menu` posts this session's reply menu, bound to this requester, under the sentence that
      // names exactly its buttons (both from the one menu below).
      const replyWithMenu = connector.replyMenu ? async () => {
        const menu = replyMenu();
        return deliver(connector, message, null, replyMenuSentence(menu), rememberReply, "", menu);
      } : null;
      // `/delete` is about the session this message names: a direct message's one session, a reply
      // inside a thread, or, where the chat has no threads, the session of the message it quotes.
      // A top-level message that opened a session of its own names none (gateway/delete-command.ts).
      const quotedSession = message.replyToId ? recordedReplySession(message.conversationId, message.replyToId)?.thread_key : "";
      const deletion = { connection: connector,
        inThread: message.kind === "dm" || message.threadReply === true || Boolean(quotedSession && quotedSession === sessionKey) };
      if (typed && await controls.command({ message, sessionKey, slug: entry.slug, meta, authorIsAdmin, reply, replyWithMenu, deletion, ...pendingControls })) return { command: true };
      if (typed && message.trigger !== "reaction") {
        let directive;
        try {
          directive = await applyEngineDirective({ text: message.text, slug: entry.slug, threadKey: sessionKey, meta: effectiveMeta(meta),
            actor: message.userId, channelId: message.conversationId,
            validate: async engine => {
              await assertEngineSelectable(engine, { meta });
              const refusal = channelEngineRefusal(meta, engine);
              if (refusal) { await reply(refusal); return false; }
              return true;
            },
          });
        } catch (error) {
          await reply(error.message);
          return { command: true };
        }
        if (directive?.refused) return { command: true };
        if (directive) {
          // Keep provider mention tokens in the engine-only text so normal mention rendering
          // still supplies their identities. Only the bot's address precedes the directive.
          let promptText = message.promptText ?? message.text;
          for (const mention of message.mentions.filter(item => item.bot)) promptText = promptText.replaceAll(mention.token, "");
          promptText = parseEngineDirective(promptText)?.task ?? directive.text;
          message = { ...message, text: directive.text, promptText };
          if (!message.text && !message.attachments.length) {
            await reply(`This thread now uses ${describeSelectionText({ engine: directive.engine, pool: directive.licensePool, meta: effectiveMeta(meta) })}. What would you like me to do?`);
            return { command: true };
          }
        }
      }
      if (typed && !message.attachments.length && message.trigger !== "reaction") {
        if (await dispatchMessageText({ text: message.text, channelId: message.conversationId, slug: entry.slug,
          actor: message.userId, threadKey: sessionKey, platform: adapter.id,
          usage: 'Use `ask #space <your question or request>` (quote a name with spaces: `ask #"Sales Team" …`).',
        }, reply, { connector, actorName: message.userName, privately: privateReplyFor(connector, message, { log }),
          nativeThreadKey: message.threadKey || "", replyToId: message.replyToId || "" })) return { command: true };
      }
      // `/clean [off|message]` (gateway/session-commands.ts), read as on Slack: after the directives
      // and `ask`, with files or without. What follows it is the request, in the now clean session.
      if (typed) {
        const clean = await controls.messageCommand({ message, sessionKey, slug: entry.slug, meta, authorIsAdmin, reply });
        if (clean?.answered) return { command: true };
        if (clean) {
          let promptText = message.promptText ?? message.text;
          for (const mention of message.mentions.filter(item => item.bot)) promptText = promptText.replaceAll(mention.token, "");
          message = { ...message, text: clean.text, promptText: COMMANDS.readMessage(promptText, "platform-ingest")?.arg ?? clean.text };
        }
      }
      // A typed reply from someone whose question form is still up in this session is their answer
      // (as on Slack): the form closes before the turn runs, its card says so, and the turn is
      // told what was being asked. This message's one re-run after a restart retires nothing: a
      // form still up then was asked by the interrupted run itself, and nobody has answered it.
      let questionContext = "";
      let personalForm = Boolean(question && question.privateAccess !== false);
      if (typed && message.trigger !== "reaction") {
        const answered = retireQuestionFormsForReply({ conversationId: message.conversationId, sessionKey, authorId: message.userId,
          replyId: message.messageId || "", rerun: currentInboundRerun() });
        // A schedule's form beside other cards: a typed reply cannot say which task it continues.
        if (answered.ambiguous) { await reply(QUESTION_AMBIGUOUS_REPLY_TEXT); return { command: true }; }
        // The reply to a schedule's form continues that run's own session (gateway/run.js).
        if (answered.continues) question = answered.continues;
        if (answered.retired.length) void Promise.resolve(connector.settleQuestions?.(answered.retired)).catch(() => {});
        // Beside the person's own words, never inside them: a stop saves only what they wrote.
        questionContext = answered.context || "";
        personalForm ||= answered.personalForm === true;
      }
      // Who decides a switch of harness (Settings → engineFallbackMode). Only a message a person
      // sent can be asked about, and only while this surface can show the card and take its click
      // (or reach its sender with a private link: `available` is asked about this message);
      // a fork's opening request and a daemon-started turn fail over on their own.
      const askHarnessSwitch = !fork && !automated && replay && getEngineFallbackMode() === "ask" && harnessSwitch?.available?.(message) === true
        ? harnessSwitch.notice : null;
      return processTurn(conversationTurn({
        connector, adapter, message, entry, meta, sessionKey, controls, log, run, voice, fork, automation, onWorking, interruptedWorking,
        rememberReply, replyMenu, reply, queueMemoryReview, diagnoseRunError, askHarnessSwitch, harnessReplay: replay, questionContext,
        ...foregroundRunFacts(choice.privateAccess, Date.parse(message.sentAt), personalForm),
        // A schedule's form: the run takes that fire's session, so access is checked again once
        // it holds the session, and the display thread's history is not replayed into it.
        ...(question ? { questionSubmissionId: question.id, ...(question.sessionThreadKey
          ? { scheduledQuestion: true, verifyQuestionAccess: () => verifyQuestionContinuation(question, connector) } : {}) } : {}),
      }));
    }
  }
}
