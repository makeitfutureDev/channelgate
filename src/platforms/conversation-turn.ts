import { renderInboundMentions, type MentionDirectory } from "./inbound-mentions.ts";
import { currentInboundRequestId, currentInboundRerun, deliverTurnAnswer, markInboundTurnStarted, settleInboundTurn } from "../gateway/turn-answer.ts";
import { isForceStopping } from "../gateway/shutdown.js";
import { turnReplyCallbacks } from "../gateway/turn-replies.ts";
import { runAdmissionRefusalKind } from "../gateway/run-admission-result.js";
import { recordPlatformThreadMessage, recordPlatformThreadOutcome } from "../gateway/platform-threads.js";
import { footerText } from "../gateway/reply-stats.js";
import { createUsageBank } from "../gateway/usage.js";
import { saveInboundAttachments } from "./attachments.js";
import { attachmentNote } from "../gateway/attachment-note.ts";
import path from "node:path";
import { removeRegularFileWithin } from "../gateway/safe-fs.js";
import { hydrateFreshThread, threadContextFetcher, threadExcerpt } from "./thread-hydration.js";
import { voiceTranscriptReplies } from "../gateway/voice-transcript-replies.js";
import { createConversationProgress } from "./conversation-progress.js";
import { hasVoiceAttachments, type prepareVoiceAttachments } from "./voice.js";
import { wasSteered } from "./conversation-controls.js";
import { deliverConversationAnswer as deliver } from "./answer-delivery.js";
import { logEvent } from "../util/logger.js";
import { effectiveWorkDir } from "../gateway/folders.js";
import { handledMessage, type MessageTurn } from "../gateway/message-flow.ts";
import type { makeInbound } from "./inbound.js";
import type { createConversationControls } from "./conversation-controls.js";
import { armSessionLoop } from "./session-controls.ts";
import { recordSessionContext } from "../gateway/session-context.ts";
import { recordPlatformFollowupAnswer } from "../gateway/platform-followups.ts";
import { noteBotReply } from "../gateway/nudges.js";
import { diagnoseTurnRunError, logRunDone, logRunError, logRunStart, queueTurnMemoryReview } from "../gateway/turn-hooks.ts";
import { isMemorySaveTool } from "../gateway/channel-memory.js";
import { isCodeChannelMeta } from "../gateway/code-channels.js";
import { getThreadClean } from "../gateway/thread-engine.js";
import { requireForegroundOrigin, type AutomatedOrigin } from "../gateway/origins.ts";
import type { TurnRequest } from "../gateway/turn-request.ts";
import { harnessSwitchAsk, harnessSwitchChoices, offerHarnessSwitch, type HarnessSwitchAsk } from "./harness-switch-choice.ts";
import type { TurnEvent } from "../engines/events.ts";
import { QuestionAccessLost } from "./question-forms.ts";

type Message = ReturnType<typeof makeInbound>;
type Posted = { messageId: string; threadKey?: string; conversationId?: string };
type Answer = { content?: string; engine?: string; cwd?: string; engineError?: unknown; isError?: boolean; error?: unknown; loopWakeup?: unknown; costUSD?: unknown; durationMs?: unknown };
type VoicePrompt = Awaited<ReturnType<typeof prepareVoiceAttachments>>;
type Prepared = { voicePrompt: VoicePrompt; skipped: string[]; threadContext: string; filesNote: string; savedMemory: () => boolean; noteEvent: (event: TurnEvent) => void };
type Outcome = { result: Answer } | { skipped: string } | { error: unknown };
type Lane = { signal: AbortSignal; progress: ReturnType<typeof createConversationProgress>; placeholder: Posted | null };
type Turn = MessageTurn<undefined, Lane, Prepared, Answer, Outcome>;
type Connector = {
  post: (payload: { conversationId: string; threadKey: string; text: string; signal: AbortSignal }) => Promise<Posted>;
  edit?: (payload: { conversationId: string; messageId: string; text: string }) => Promise<unknown>;
  directory?: (conversationId: string) => Promise<MentionDirectory>;
  remove?: (payload: { conversationId: string; messageId: string }) => Promise<unknown>;
  workingText?: string;
  deliveryIdentity?: string;
  platform: string;
  botId?: string;
};
type TurnOptions = {
  connector: Connector;
  adapter: { id: string };
  message: Message;
  entry: { slug: string; name?: string };
  meta: Record<string, unknown>;
  sessionKey: string;
  controls: Pick<ReturnType<typeof createConversationControls>, "execute">;
  log: Console;
  run: (args: TurnRequest) => Promise<Answer>;
  voice: typeof prepareVoiceAttachments;
  // A native fork copies `sourceSessionId`; a fork onto another license or harness has none and
  // starts a fresh session from `replayContext`, the framed source-thread history.
  fork?: { sourceSessionId: string; onSourceForked?: () => void; fallbackContext?: (() => Promise<string>) | null; replayContext?: string };
  // A turn the daemon started for a known person from a provider event (ingest.js validates the origin).
  automation?: { origin: AutomatedOrigin } | null;
  onWorking?: (posted: Posted) => void;
  // The working message of the run a restart interrupted, where the transport remembered it.
  interruptedWorking?: { messageId?: string; conversationId?: string } | null;
  rememberReply: (posted: Posted) => void;
  replyMenu: (result?: Answer) => object | null;
  reply: (text: string) => Promise<unknown>;
  // Tests replace the background memory review's queue (gateway/memory-review.js).
  queueMemoryReview?: ((args: Record<string, unknown>) => unknown) | null;
  // Tests replace the self-diagnosis of a failed run (gateway/diagnosis.js).
  diagnoseRunError?: ((args: Record<string, unknown>) => unknown) | null;
  // The surface's "ask before switching harness" card (harness-switch-choice.ts), set only when
  // the admin setting says to ask and this surface can take the click. With it the run is told to
  // hand a switch of harness back instead of making it; without it failover stays automatic.
  askHarnessSwitch?: ((card: { message: Message; choiceId: string; ask: HarnessSwitchAsk; text: string; buttons: { action: string; label: string }[] }) => Promise<unknown>) | null;
  // The transport's replay of this message, kept with the waiting card (ingest.js `replay`).
  harnessReplay?: unknown;
  // The submitted question form this turn carries the answers of (ingest.js `questionAnswer`).
  questionSubmissionId?: string;
  // That form was a scheduled run's: the turn resumes the run's own session (gateway/run.js), so
  // the thread the card sits in is not replayed into it, and access is re-checked under its lock.
  scheduledQuestion?: boolean;
  verifyQuestionAccess?: (() => unknown) | null;
};
const earlierMessages = threadExcerpt as (options: { connector: Connector; message: Message; log: Console }) => Promise<string>;
// Slack's wording for the same moment (gateway/active-runs.js).
const RERUN_TEXT = "🔁 I was interrupted by a gateway restart while working on your last message — picking it back up now…";
const STEERED_TEXT = "↪️ Interrupted to answer your newer message, which runs next in this session.";
const detail = (error: unknown) => String(error && typeof error === "object" && "message" in error ? error.message || error : error);

// The usage ledger's task kind of a turn. A turn the daemon started is named after its own
// origin, minus the chat system's prefix ("msteams_meeting_transcript" → "meeting-transcript"), so
// a second automated origin is never recorded under the first one's name.
export function turnTaskKind(automation: { origin: string } | null | undefined, platformId: string): string {
  if (!automation) return "interactive";
  const origin = String(automation.origin || "");
  const own = origin.startsWith(`${platformId}_`) ? origin.slice(platformId.length + 1) : origin;
  return own.replaceAll("_", "-") || "automated";
}

// Teams and Google Chat share queue controls, attachment preparation and editable final replies.
export function conversationTurn({
  connector, adapter, message, entry, meta, sessionKey, controls, log, run, voice, fork, automation = null,
  onWorking, interruptedWorking = null, rememberReply, replyMenu, reply, queueMemoryReview, diagnoseRunError, askHarnessSwitch = null, harnessReplay = null,
  questionSubmissionId = "", scheduledQuestion = false, verifyQuestionAccess = null,
}: TurnOptions): Turn {
  const bankUsage = createUsageBank();
  const origin = automation ? automation.origin : requireForegroundOrigin(adapter.id);
  // What the run audit events of this turn are filed under (gateway/turn-hooks.ts).
  const identity = { channelId: message.conversationId, authorId: message.userId, slug: entry.slug };
  function noteWorking(placeholder: Posted) {
    try { onWorking?.(placeholder); }
    catch (error) { log.warn?.(`[${adapter.id}] working message not recorded: ${detail(error)}`); }
  }
  // What a delivered answer starts, on every surface this turn serves. A stopped, steered,
  // deferred or duplicate answer reaches none of it.
  async function afterDelivered(result: Answer, { voicePrompt, savedMemory }: Prepared) {
    recordSessionContext(message.conversationId, sessionKey, result);
    await logRunDone(identity, result);
    // Background memory review, as on Slack: a reviewer pass that saves what the model did not.
    // Fire-and-forget. Nobody typed an automated turn, so it teaches the channel nothing to keep.
    if (!automation) {
      try {
        const userText = String(voicePrompt.text || "");
        queueTurnMemoryReview({
          ...identity,
          client: connector,
          threadKey: sessionKey,
          // The notice lands where the answer did; a session root is not always a reply address.
          noticeThreadKey: message.threadKey || "",
          meta,
          threadClean: Boolean(await getThreadClean(entry.slug, sessionKey)),
          codeChannel: isCodeChannelMeta(meta),
          replyThreadKey: message.threadKey || "",
          userText,
          savedInTurn: savedMemory(),
          // The thread's earlier messages where the connector can read them, then this exchange.
          fetchTranscript: async () => `${await earlierMessages({ connector, message, log })}${message.userName || "User"}: ${userText}\n\nAssistant:\n${result.content || ""}`,
        }, queueMemoryReview);
      } catch (error) { log.warn?.(`[${adapter.id}] memory review not queued: ${detail(error)}`); }
    }
    // Native `/loop`: the harness paced itself with ScheduleWakeup/CronCreate, whose timers died
    // with this turn. Adopt that decision durably for THIS session (or clear its loop when the
    // model stopped).
    if (result.loopWakeup) await armSessionLoop({ connector, message, slug: entry.slug, sessionKey, wakeup: result.loopWakeup, log });
    // The gateway spoke last: the follow-up digest and the requester's quiet-thread nudge start here.
    try {
      recordPlatformFollowupAnswer({ connector, message, slug: entry.slug, channelName: entry.name });
      const note = noteBotReply as (channelId: string, slug: string, threadKey: string, userId: string, options: { replyThreadKey?: string; userName?: string }) => void;
      note(message.conversationId, entry.slug, sessionKey, message.userId, { replyThreadKey: message.threadKey, userName: message.userName });
    } catch (error) { log.warn?.(`[${adapter.id}] follow-up tracking failed: ${detail(error)}`); }
  }
  return {
    withQueue(_before, start) {
      // The one re-run of a turn a restart interrupted (durable-inbox.js) says so in the thread,
      // above a new working message: the old one was left behind by the process that died, and
      // becomes the notice where the transport remembered it instead of spinning forever.
      const rerun = currentInboundRerun();
      // A daemon killed while this request's harness-switch card was being posted left the row
      // running, so it is re-run here; a card that did get out must not run it a second time.
      if (rerun) harnessSwitchChoices.discardRequest(currentInboundRequestId());
      markInboundTurnStarted();
      return controls.execute({ message, sessionKey, requestId: currentInboundRequestId(), origin, queued: reply, recovery: rerun, work: async (signal: AbortSignal) => {
        if (rerun) {
          let told = false;
          if (interruptedWorking?.messageId && connector.edit) {
            try {
              await connector.edit({ conversationId: interruptedWorking.conversationId || message.rawConversationId, messageId: interruptedWorking.messageId, text: RERUN_TEXT });
              told = true;
            } catch { /* the old working message may be gone: post the notice instead */ }
          }
          if (!told) {
            try { await connector.post({ conversationId: message.rawConversationId, threadKey: message.threadKey, text: RERUN_TEXT, signal }); }
            catch (err) { log.warn?.(`[${adapter.id}] restart notice failed: ${detail(err)}`); }
          }
        }
        // Remember the editable working message so the final answer or restart recovery can replace it.
        let placeholder = null;
        try {
          placeholder = await connector.post({
            conversationId: message.rawConversationId,
            threadKey: message.threadKey,
            text: adapter.id === "msteams"
              ? hasVoiceAttachments(message) ? "_⏳ Preparing voice transcription…_" : "_⏳ Agent is working…_"
              : hasVoiceAttachments(message) ? "_Preparing voice transcription…_" : connector.workingText || "_Working on it…_",
            signal,
          });
          rememberReply(placeholder);
          noteWorking(placeholder);
        } catch (err) {
          log.warn?.(`[${adapter.id}] placeholder post failed: ${detail(err)}`);
        }

        const progress = createConversationProgress({ connector, message, placeholder, adapter, log });
        return start({ signal, placeholder, progress });
      } });
    },

    async prepareForRun(_before, lane) {
      const { signal } = lane;
      signal.throwIfAborted();
      const saved = await saveInboundAttachments(message, { slug: entry.slug, meta, log });
      signal.throwIfAborted();
      if (hasVoiceAttachments(message)) lane.progress.phase('Transcribing voice locally');
      const promptText = await renderInboundMentions(message.promptText ?? message.text, message.mentions,
        () => connector.directory?.(message.rawConversationId) ?? Promise.resolve({ map: new Map(), maxWords: 1 }));
      const voicePrompt = await voice({ ...message, text: promptText }, saved.paths, {
        signal,
        removeProcessed: (file: { path: string }) => removeRegularFileWithin(
          path.join(effectiveWorkDir(entry.slug, meta), "uploads"),
          file.path,
        ),
      });
      if (voicePrompt.cleanupFailed?.length) {
        await logEvent("attachment_cleanup_failed", {
          channel: message.conversationId,
          author: message.userId,
          slug: entry.slug,
          platform: adapter.id,
          reasons: voicePrompt.cleanupFailed.map((item: { name: string; reason: string }) => `${item.name}: ${item.reason}`).join("; ").slice(0, 1000),
        });
      }
      if (voicePrompt.hasVoice && !voicePrompt.hasPrompt && !voicePrompt.paths.length) {
        await lane.progress.stop();
        await deliver(connector, message, lane.placeholder, voicePrompt.failureNotice || 'Could not transcribe this audio. Please send text or ask an administrator to check local Whisper.', rememberReply);
        return handledMessage({ skipped: 'voice-unavailable' });
      }
      const transcriptReplies = voiceTranscriptReplies(voicePrompt.transcripts);
      if (transcriptReplies.length) await lane.progress.stop();
      for (const text of transcriptReplies) {
        signal.throwIfAborted();
        // Reuse the original placeholder for the first transcript. Clear our handle before
        // delivery so a later error/final answer can never overwrite a visible transcript.
        const transcriptPlaceholder = lane.placeholder;
        lane.placeholder = null;
        await deliver(connector, message, transcriptPlaceholder, text, rememberReply, '', null, { resolveNames: false });
      }
      if (transcriptReplies.length) {
        signal.throwIfAborted();
        lane.placeholder = await connector.post({ conversationId: message.rawConversationId, threadKey: message.threadKey, text: '_⏳ Agent is working…_', signal });
        rememberReply(lane.placeholder);
        noteWorking(lane.placeholder);
        lane.progress = createConversationProgress({ connector, message, placeholder: lane.placeholder, adapter, log });
      }
      signal.throwIfAborted();
      lane.progress.activity();
      try { recordPlatformThreadMessage({ message, slug: entry.slug, threadKey: sessionKey }); } catch (error) { log.warn?.(`[${adapter.id}] Activity index failed: ${detail(error)}`); }
      // A fresh session inside an existing thread starts with the thread's earlier messages
      // (connectors that declare hydrationScope; bounded, best effort, never an error). Read here,
      // after the session queue and behind the placeholder, like Slack's first-turn replay.
      // A replayed fork's opening turn starts from its source thread instead (channel-forks.ts).
      const threadContext = typeof fork?.replayContext === "string" ? fork.replayContext
        : scheduledQuestion ? ""
        : await hydrateFreshThread({ connector, message, slug: entry.slug, sessionKey, log });
      signal.throwIfAborted();
      await logRunStart(identity, { files: saved.paths.length });
      // A turn in which the model saved memory itself needs no reviewer pass.
      let memorySaves = 0;
      const noteEvent = (event: TurnEvent) => {
        if (event?.kind === "tool_use" && isMemorySaveTool(event.name)) memorySaves += 1;
      };
      // Name the saved files for the engine, exactly as Slack and the run API do (transcribed audio
      // is withheld: its transcript is already in the prompt). Without this only Codex learned of
      // an image (its native -i flag) and no engine learned of any other file.
      const kept = new Set(voicePrompt.paths);
      const filesNote = attachmentNote(saved.files.filter((file) => kept.has(file.path)));
      return { voicePrompt, skipped: saved.skipped, threadContext, filesNote, savedMemory: () => memorySaves > 0, noteEvent };
    },

    run({ voicePrompt, threadContext, filesNote, noteEvent }, { signal, progress }) {
      signal.throwIfAborted();
      return run({
        channelId: message.conversationId,
        authorId: message.userId,
        text: threadContext + voicePrompt.text + filesNote,
        // A session healed, switched or failed over mid-turn replays the thread the same way,
        // unless this turn already carries it.
        getFallbackContext: threadContext ? null : threadContextFetcher({ connector, message, log }),
        // Session roots for flat chats must never become native reply addresses.
        threadKey: sessionKey,
        ...(fork?.sourceSessionId ? {
          forkSourceSessionId: fork.sourceSessionId,
          onForkSessionResolved: () => fork.onSourceForked?.(),
          getForkFallbackContext: typeof fork.fallbackContext === "function" ? fork.fallbackContext : null,
        } : {}),
        attachments: voicePrompt.paths,
        signal,
        ...turnReplyCallbacks(signal, { onDelta: progress.activity, onEvent: (event) => { noteEvent(event); return progress.event(event); }, onRuntimeResolved: progress.runtime }),
        progressReport: false,
        ...(askHarnessSwitch ? { fallbackPolicy: "ask" } : {}),
        // A submitted question form's answers: the run re-checks that they are this author's,
        // for this session (gateway/run.js).
        ...(questionSubmissionId ? { questionSubmissionId, ...(verifyQuestionAccess ? { verifyQuestionAccess } : {}) } : {}),
        // Permission escalation is bound to the authenticated surface.
        origin,
        // Nobody typed an automated turn's text: its author's rank and personal scope never apply.
        ...(automation ? { untrustedPrincipal: true } : {}),
      });
    },

    async onRunError(err, { signal, progress, placeholder }) {
      // The final sweep of a daemon exit ended this turn. Its durable row decides what the next
      // start does with it; a transient shutdown error is not an answer, and neither is a
      // harness-switch card for a failure the exit caused: this branch comes before the ask.
      if (isForceStopping() && !signal.aborted) { await progress.stop(); throw err; }
      // The requester of a schedule's form lost access while the answers waited (as on Slack):
      // an authorization answer in words, not a failed run — nothing is audited or diagnosed.
      if (err instanceof QuestionAccessLost && !signal.aborted) {
        try { recordPlatformThreadOutcome(message.conversationId, sessionKey, { status: "idle" }); } catch { /* Activity cannot replace the answer */ }
        await progress.stop();
        await deliver(connector, message, placeholder, err.message, rememberReply).catch(() => {});
        return { skipped: "question-access" };
      }
      try { recordPlatformThreadOutcome(message.conversationId, sessionKey, { status: signal.aborted ? "idle" : "error" }); } catch { /* Activity cannot replace the answer */ }
      log.error?.(`[${adapter.id}] run failed in ${entry.slug}: ${detail(err)}`);
      await progress.stop();
      // A replay-safe provider failure the run left to the PERSON: the thread gets the choice card
      // instead of the error line. Nothing ran for the message; a click runs it again.
      const ask = signal.aborted ? null : harnessSwitchAsk(err);
      if (ask && askHarnessSwitch) {
        try {
          await offerHarnessSwitch({ platform: adapter.id, message, sessionKey, slug: entry.slug, ask, replay: harnessReplay, error: err,
            // A turn that ends on the card is finished, not interrupted: its durable row closes
            // the moment the card is up, so a restart leaves the card waiting and re-runs nothing.
            notice: async card => { const posted = await askHarnessSwitch({ message, ...card }); settleInboundTurn(); return posted; } });
          // The card is the answer now; the working line must not sit beside it.
          if (placeholder?.messageId) {
            const cleared = await connector.remove?.({ conversationId: placeholder.conversationId || message.rawConversationId, messageId: placeholder.messageId })
              .then(() => true, () => false);
            if (!cleared) await deliver(connector, message, placeholder, "Waiting for your choice below.", rememberReply).catch(() => {});
          }
          return { skipped: "harness-switch-ask" };
        } catch (error) {
          // The question could not be asked: the failure is shown as it always was.
          log.warn?.(`[${adapter.id}] harness choice could not be posted: ${detail(error)}`);
        }
      }
      // A stop or a steer is not a failure: only an error the person is shown is audited as one.
      if (!signal.aborted) await logRunError(identity, err);
      await deliver(connector, message, placeholder, wasSteered(signal) ? STEERED_TEXT : signal.aborted ? "Stopped." : `⚠️ ${detail(err)}`, rememberReply, "", replyMenu());
      // Self-diagnosis, as on Slack: a failure the person was shown may open a root-cause thread
      // in the admin-configured dev channel. Fire-and-forget; the module rate-limits itself and
      // refuses recursion. Nobody typed an automated turn, so its failure never authors a run.
      if (!signal.aborted && !automation) {
        diagnoseTurnRunError({ ...identity, client: connector, err, threadKey: sessionKey }, diagnoseRunError);
      }
      return wasSteered(signal) ? { skipped: "steered" } : { error: err };
    },

    async deliver(result, prepared, { signal, progress, placeholder }) {
      const { voicePrompt, skipped } = prepared;
      try { recordPlatformThreadOutcome(message.conversationId, sessionKey, { status: runAdmissionRefusalKind(result) || result?.engineError || result?.isError || result?.error ? "error" : "idle" }); } catch { /* best effort */ }
      let text = String(result.content || "").trim() || "_(no output)_";
      if (voicePrompt.failureNotice) text += `\n\n${voicePrompt.failureNotice}`;
      if (skipped.length) {
        text += `\n\n_Couldn't read ${skipped.length} attachment(s): ${skipped.join(", ")} — this surface only hands the bot files it uploaded directly._`;
      }
      const footer = footerText(result);
      const menu = replyMenu(result);
      const outcome = await deliverTurnAnswer({
        platform: adapter.id, channelId: message.conversationId, rawChannelId: message.rawConversationId,
        threadKey: message.threadKey, sessionKey, authorId: message.userId, slug: entry.slug, isDM: message.isDM,
        text, footer, menu, placeholder, identity: connector.deliveryIdentity,
      }, currentInboundRequestId(), async () => {
        await bankUsage({ channelId: message.conversationId, slug: entry.slug, authorId: message.userId, engine: result.engine, taskKind: turnTaskKind(automation, adapter.id), result });
        await progress.stop();
        return signal.aborted ? "cancel" : "send";
      }, async () => {
        if (signal.aborted) return false;
        await deliver(connector, message, placeholder, text, rememberReply, footer, menu);
      }, { signal, propagateError: true });
      if (outcome === "cancelled") {
        const steered = wasSteered(signal);
        await deliver(connector, message, placeholder, steered ? STEERED_TEXT : "Stopped.", rememberReply, "", replyMenu());
        return { skipped: steered ? "steered" : "cancelled" };
      }
      if (outcome === "delivered") await afterDelivered(result, prepared);
      return { result };
    },
  };
}
