import { renderInboundMentions, type MentionDirectory } from "./inbound-mentions.ts";
import { currentInboundRequestId, currentInboundRerun, markInboundTurnStarted, settleInboundTurn } from "../gateway/turn-answer.ts";
import { turnReplyCallbacks } from "../gateway/turn-replies.ts";
import { runAdmissionRefusalKind } from "../gateway/run-admission-result.js";
import { recordPlatformThreadMessage, recordPlatformThreadOutcome } from "../gateway/platform-threads.js";
import { footerText } from "../gateway/reply-stats.js";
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
import { recordPlatformFollowupAnswer } from "../gateway/platform-followups.ts";
import { isMemorySaveTool } from "../gateway/channel-memory.js";
import { isCodeChannelMeta } from "../gateway/code-channels.js";
import { getThreadClean } from "../gateway/thread-engine.js";
import { requireForegroundOrigin, type AutomatedOrigin } from "../gateway/origins.ts";
import type { TurnRequest } from "../gateway/turn-request.ts";
import type { TurnHandle } from "../gateway/thread-turn-queue.ts";
import { harnessSwitchChoices, offerHarnessSwitch, type HarnessSwitchAsk } from "./harness-switch-choice.ts";
import type { TurnEvent } from "../engines/events.ts";
import { settleStoppedTurnContext, stoppedTurnContext, type StoppableWork } from "../gateway/stopped-turn-context.ts";
import { resumedTurnRequest } from "../gateway/turn-resume.ts";
import { getSessionMap } from "../gateway/sessions.js";
import { runtimeSwitchHint } from "../gateway/runtime-switch-hint.ts";

type Message = ReturnType<typeof makeInbound>;
type Posted = { messageId: string; threadKey?: string; conversationId?: string };
type Answer = { content?: string; engine?: string; cwd?: string; engineError?: unknown; isError?: boolean; error?: unknown; loopWakeup?: unknown; costUSD?: unknown; durationMs?: unknown };
type VoicePrompt = Awaited<ReturnType<typeof prepareVoiceAttachments>>;
type Prepared = { voicePrompt: VoicePrompt; skipped: string[]; stoppedContext: string; threadContext: string; threadClean: boolean; filesNote: string; files: number; savedMemory: () => boolean; noteEvent: (event: TurnEvent) => void };
type Outcome = { result: Answer } | { skipped: string } | { error: unknown };
// `stoppable`: tell the queue what a stop of this turn saves for the session's next message.
// `handle`: the turn's queue handle, on which its answer is claimed (gateway/thread-turn-queue.ts).
type Lane = { signal: AbortSignal; handle: TurnHandle; progress: ReturnType<typeof createConversationProgress>; placeholder: Posted | null; stoppable: (work: StoppableWork) => void };
type Turn = MessageTurn<undefined, Lane, Prepared, Answer, Outcome>;
type Connector = {
  post: (payload: { conversationId: string; threadKey: string; text: string; signal: AbortSignal }) => Promise<Posted>;
  edit?: (payload: { conversationId: string; messageId: string; text: string }) => Promise<unknown>;
  directory?: (conversationId: string) => Promise<MentionDirectory>;
  remove?: (payload: { conversationId: string; messageId: string }) => Promise<unknown>;
  workingText?: string;
  turnWorkingText?: string;
  turnWorkingVoiceText?: string;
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
  privateAccess?: boolean;
  messageTimeMs?: number;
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
  // What an open question form was asking when this typed reply retired it (ingest.js). Kept
  // apart from the person's own words, which are all a stop saves for the next message.
  questionContext?: string;
};
const earlierMessages = threadExcerpt as (options: { connector: Connector; message: Message; log: Console }) => Promise<string>;
// Slack's wording for the same moment (gateway/active-runs.js).
const RERUN_TEXT = "🔁 I was interrupted by a gateway restart while working on your last message — picking it back up now…";
const STEERED_TEXT = "↪️ Interrupted to answer your newer message, which runs next in this session.";
const detail = (error: unknown) => String(error && typeof error === "object" && "message" in error ? error.message || error : error);
const sessionsOf = getSessionMap as (slug: string) => Promise<Record<string, string>>;

// The usage ledger's task kind of a turn. A turn the daemon started is named after its own
// origin, minus the chat system's prefix ("msteams_meeting_transcript" → "meeting-transcript"), so
// a second automated origin is never recorded under the first one's name.
export function turnTaskKind(automation: { origin: string } | null | undefined, platformId: string): string {
  if (!automation) return "interactive";
  const origin = String(automation.origin || "");
  const own = origin.startsWith(`${platformId}_`) ? origin.slice(platformId.length + 1) : origin;
  return own.replaceAll("_", "-") || "automated";
}

// The working placeholder a turn posts first: the connector's turn-only wording where it declares
// one (`turnWorkingText`, and `turnWorkingVoiceText` while a voice clip is transcribed), else its
// `workingText` (also what a delegated request and an agent-mail hop post), else the shared text.
export function workingPlaceholderText(connector: Pick<Connector, "workingText" | "turnWorkingText" | "turnWorkingVoiceText">, message: Pick<Message, "attachments">): string {
  return hasVoiceAttachments(message)
    ? connector.turnWorkingVoiceText || "_Preparing voice transcription…_"
    : connector.turnWorkingText || connector.workingText || "_Working on it…_";
}

// Teams and Google Chat share queue controls, attachment preparation and editable final replies.
export function conversationTurn({
  connector, adapter, message, entry, meta, sessionKey, controls, log, run, voice, fork, automation = null,
  onWorking, interruptedWorking = null, rememberReply, replyMenu, reply, queueMemoryReview, diagnoseRunError, askHarnessSwitch = null, harnessReplay = null,
  privateAccess, messageTimeMs, questionSubmissionId = "", scheduledQuestion = false, verifyQuestionAccess = null, questionContext = "",
}: TurnOptions): Turn {
  const origin = automation ? automation.origin : requireForegroundOrigin(adapter.id);
  // The one re-run of a person's turn a restart interrupted (set in withQueue) runs as the daemon's
  // `recovery`, as Slack's restart replay does (slack/run-recovery.ts): nobody is watching the
  // prompt it resends, so it never escalates; an admin author keeps the admin tier (gateway/run.js).
  // A provider-started turn keeps its own origin, which never escalates either.
  let rerunTurn = false;
  // What this turn's audit events, usage row and post-delivery hooks are filed under.
  const facts = { channelId: message.conversationId, authorId: message.userId, slug: entry.slug, sessionKey,
    taskKind: turnTaskKind(automation, adapter.id), automated: Boolean(automation) };
  function noteWorking(placeholder: Posted) {
    try { onWorking?.(placeholder); }
    catch (error) { log.warn?.(`[${adapter.id}] working message not recorded: ${detail(error)}`); }
  }
  return {
    facts,
    // Attachments are saved behind the session queue, so the start is audited just before the run.
    start: { when: "running", files: (_before, prepared) => ({ files: prepared?.files ?? 0 }) },
    withQueue(_before, start) {
      // The one re-run of a turn a restart interrupted (durable-inbox.js) says so in the thread,
      // above a new working message: the old one was left behind by the process that died, and
      // becomes the notice where the transport remembered it instead of spinning forever.
      const rerun = currentInboundRerun();
      rerunTurn = rerun;
      // A daemon killed while this request's harness-switch card was being posted left the row
      // running, so it is re-run here; a card that did get out must not run it a second time.
      if (rerun) harnessSwitchChoices.discardRequest(currentInboundRequestId());
      markInboundTurnStarted();
      // A stopped turn leaves its request for the session's next message, as on Slack: only a
      // request a person made, and only when the session existed before this message was
      // accepted (gateway/stopped-turn-context.ts). Read now, before the queue.
      const hadSession = automation ? Promise.resolve(false)
        : sessionsOf(entry.slug).then(sessions => Boolean(sessions[sessionKey]), () => false);
      const stoppable = automation ? null : { projectWork: privateAccess === false, replayStoppedTurn: false, stoppedPrompt: String(message.promptText ?? message.text ?? ""), attachments: [] };
      const requestId = currentInboundRequestId();
      return controls.execute({ message, sessionKey, requestId, origin, queued: reply, recovery: rerun, stoppable, work: async (signal: AbortSignal, noteStoppable: ((work: StoppableWork) => void) | undefined, handle: TurnHandle) => {
        if (!automation) noteStoppable?.({ replayStoppedTurn: privateAccess !== true && !questionSubmissionId && await hadSession });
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
            text: workingPlaceholderText(connector, message),
            signal,
          });
          rememberReply(placeholder);
          noteWorking(placeholder);
        } catch (err) {
          log.warn?.(`[${adapter.id}] placeholder post failed: ${detail(err)}`);
        }

        const progress = createConversationProgress({ connector, message, placeholder, adapter, log });
        const outcome = await start({ signal, handle, placeholder, progress, stoppable: work => { if (!automation) noteStoppable?.(work); } });
        // The turn ended here, so the stopped request it took is spent. A turn that throws is
        // the one a restart re-runs (the durable row stays open): its request stays with it.
        settleStoppedTurnContext(entry.slug, sessionKey, requestId);
        return outcome;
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
        root: effectiveWorkDir(entry.slug, meta),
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
      // A `/clean` session replays nothing: it is the base model and the message (as on Slack).
      const threadClean = Boolean(await getThreadClean(entry.slug, sessionKey));
      const threadContext = threadClean ? ""
        : typeof fork?.replayContext === "string" ? fork.replayContext
        : scheduledQuestion ? ""
        : await hydrateFreshThread({ connector, message, slug: entry.slug, sessionKey, log });
      signal.throwIfAborted();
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
      // From here a stop saves the request as the engine was about to receive it.
      lane.stoppable({ stoppedPrompt: voicePrompt.text + filesNote, attachments: voicePrompt.paths });
      // The request a person stopped in this session, once, ahead of this message (as on Slack).
      // Nobody typed an automated turn, so it never takes a person's stopped request. It stays
      // this turn's until the turn ends (withQueue), so the one re-run after a restart carries
      // it again, as Slack's replay does from its saved prompt.
      const stoppedContext = automation || privateAccess === true || questionSubmissionId || questionContext ? "" : stoppedTurnContext(entry.slug, sessionKey, adapter.id, currentInboundRequestId(), privateAccess === false);
      return { voicePrompt, skipped: saved.skipped, stoppedContext, threadContext, threadClean, filesNote, files: saved.paths.length, savedMemory: () => memorySaves > 0, noteEvent };
    },

    // `resumed`: the shared lifecycle's one automatic resume after a recoverable process death
    // (gateway/turn-resume.ts): the same request again, continuing the work or resent.
    run({ voicePrompt, stoppedContext, threadContext, threadClean, filesNote, noteEvent }, { signal, progress }, _before, resumed) {
      signal.throwIfAborted();
      return run(resumedTurnRequest({
        channelId: message.conversationId,
        authorId: message.userId,
        ...(privateAccess === undefined ? {} : { privateAccess }),
        ...(messageTimeMs === undefined ? {} : { messageTimeMs }),
        // The question context of a typed reply to an open form (ingest.js) goes ahead of the
        // person's words, behind the replayed context, as on Slack.
        text: stoppedContext + threadContext + questionContext + voicePrompt.text + filesNote,
        // A session healed, switched or failed over mid-turn replays the thread the same way,
        // unless this turn already carries it.
        getFallbackContext: threadContext || threadClean ? null : threadContextFetcher({ connector, message, slug: entry.slug, sessionKey, log }),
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
        // Permission escalation is bound to the authenticated surface, and never to a re-run.
        origin: rerunTurn && !automation ? "recovery" : origin,
        // Nobody typed an automated turn's text: its author's rank and personal scope never apply.
        ...(automation ? { untrustedPrincipal: true } : {}),
      }, resumed));
    },

    // What this surface supplies to the shared lifecycle (gateway/turn-lifecycle.ts) for the
    // turn's queue lane. The lane's working message and progress change while the turn prepares
    // (a voice transcript takes the first one over), so every port reads them when it is called.
    surface(lane) {
      const { signal } = lane;
      const noteOutcome = (status: "idle" | "error") => {
        try { recordPlatformThreadOutcome(message.conversationId, sessionKey, { status }); } catch { /* Activity cannot replace the answer */ }
      };
      const noteFailure = (err: unknown) => log.error?.(`[${adapter.id}] run failed in ${entry.slug}: ${detail(err)}`);
      const say = (text: string) => deliver(connector, message, lane.placeholder, text, rememberReply, "", replyMenu());
      return {
        client: connector,
        progress: { stop: () => lane.progress.stop() },
        // The durable inbox closes this turn's row when it returns (durable-inbox.js). A turn that
        // ends on the harness-switch card is finished the moment the card is up, so that row
        // closes right then: a restart leaves the card waiting and re-runs nothing.
        record: { settle: end => { if (end === "asked") settleInboundTurn(); } },
        interruption: () => signal.aborted ? wasSteered(signal) ? "steered" : "stopped" : null,
        async interrupted(kind, err) {
          noteOutcome("idle");
          noteFailure(err);
          await say(kind === "steered" ? STEERED_TEXT : "Stopped.");
          return kind === "steered" ? { skipped: "steered" } : { error: err };
        },
        // The durable row decides what the next start does with this turn: it stays `running`
        // only if the turn rethrows.
        forcedExit(err) { throw err; },
        // The refusal's sentence replaces the working line, as an ordinary reply: the thread is
        // idle, not failed (a schedule's form whose requester lost access, question-forms.ts).
        async refused(refusal) {
          noteOutcome("idle");
          await deliver(connector, message, lane.placeholder, refusal.message, rememberReply).catch(() => {});
          return { skipped: refusal.kind };
        },
        failed(err) {
          noteOutcome("error");
          noteFailure(err);
        },
        ...(askHarnessSwitch ? {
          async askHarnessSwitch(ask) {
            try {
              return await offerHarnessSwitch({ platform: adapter.id, message, sessionKey, ask, replay: harnessReplay,
                notice: card => askHarnessSwitch({ message, ...card }) });
            } catch (error) {
              // The question could not be asked: the failure is shown as it always was.
              log.warn?.(`[${adapter.id}] harness choice could not be posted: ${detail(error)}`);
              return false;
            }
          },
        } : {}),
        auditPlatform: adapter.id,
        // The error, and how to move the session by hand when failover could not (a pinned
        // harness or model, or nothing left to switch to): gateway/runtime-switch-hint.ts.
        reportFailure: (err) => {
          const hint = runtimeSwitchHint(err);
          return say(`⚠️ ${detail(err)}${hint ? `\n\n_${hint}_` : ""}`);
        },
        async end(end, err) {
          if (end !== "asked") return { error: err };
          // The card is the answer now; the working line must not sit beside it.
          const placeholder = lane.placeholder;
          if (placeholder?.messageId) {
            const cleared = await connector.remove?.({ conversationId: placeholder.conversationId || message.rawConversationId, messageId: placeholder.messageId })
              .then(() => true, () => false);
            if (!cleared) await deliver(connector, message, placeholder, "Waiting for your choice below.", rememberReply).catch(() => {});
          }
          return { skipped: "harness-switch-ask" };
        },
        // A stopped or steered turn is never resumed. The notice is a new message in the
        // thread, above the working line; a notice that cannot be posted does not cost the resume.
        resume: {
          eligible: () => !signal.aborted,
          async notice(text) {
            try { await connector.post({ conversationId: message.rawConversationId, threadKey: message.threadKey, text, signal }); }
            catch (error) { log.warn?.(`[${adapter.id}] resume notice failed: ${detail(error)}`); }
          },
        },
        warn: (what, error) => log.warn?.(`[${adapter.id}] ${what}: ${detail(error)}`),
        queueMemoryReview,
        diagnoseRunError,

        answer(result, { voicePrompt, skipped, savedMemory }) {
          const placeholder = lane.placeholder;
          try { recordPlatformThreadOutcome(message.conversationId, sessionKey, { status: runAdmissionRefusalKind(result) || result?.engineError || result?.isError || result?.error ? "error" : "idle" }); } catch { /* best effort */ }
          let text = String(result.content || "").trim() || "_(no output)_";
          if (voicePrompt.failureNotice) text += `\n\n${voicePrompt.failureNotice}`;
          if (skipped.length) {
            text += `\n\n_Couldn't read ${skipped.length} attachment(s): ${skipped.join(", ")} — this surface only hands the bot files it uploaded directly._`;
          }
          const footer = footerText(result);
          const menu = replyMenu(result);
          return {
            saved: {
              platform: adapter.id, channelId: message.conversationId, rawChannelId: message.rawConversationId,
              threadKey: message.threadKey, sessionKey, authorId: message.userId, slug: entry.slug, isDM: message.isDM,
              text, footer, menu, placeholder, identity: connector.deliveryIdentity,
            },
            requestId: currentInboundRequestId(),
            options: { signal, propagateError: true },
            handle: lane.handle,
            cancelled: () => signal.aborted,
            closeProgress: () => lane.progress.stop(),
            send: () => deliver(connector, message, placeholder, text, rememberReply, footer, menu),
            async undelivered(outcome) {
              if (outcome !== "cancelled") return { result };
              const steered = wasSteered(signal);
              await deliver(connector, message, placeholder, steered ? STEERED_TEXT : "Stopped.", rememberReply, "", replyMenu());
              return { skipped: steered ? "steered" : "cancelled" };
            },
            result: () => ({ result }),
            nudge: { replyThreadKey: message.threadKey, userName: message.userName },
            followUp() {
              try { recordPlatformFollowupAnswer({ connector, message, slug: entry.slug, channelName: entry.name }); }
              catch (error) { log.warn?.(`[${adapter.id}] follow-up tracking failed: ${detail(error)}`); }
            },
            async memoryReview() {
              const userText = String(voicePrompt.text || "");
              return {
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
              };
            },
            armLoop: (wakeup, privateAccess) => armSessionLoop({ privateAccess, connector, message, slug: entry.slug, sessionKey, wakeup, log }),
          };
        },
      };
    },
  };
}
