import type { ForkBoundary } from "../../gateway/fork-replay.ts";
// The Slack turn's place in its thread's queue: the accepted message's durable `active_runs` row,
// the re-entries of a question form's answers and a harness-switch pick, the queued-message card
// and its private links, the position notice, a full queue, and the lane the shared lifecycle
// runs the turn in; and the other end of the queue, the abort a `stop` and `/clear` share and the
// thread's lane as the command registry reaches it. Moved out of src/slack/message-pipeline.js
// (slackMessages.withQueue, abortRunsInChannel, threadLane), which still assembles the stages and
// posts the stop notices.
//
// What it must keep (the rule that a run must look alive): a message is durable from the moment
// it is accepted, before it waits; it owns its queue slot before any Slack write, so a stop can
// discard it; a message arriving behind a running turn is queued automatically with the 'Added
// to queue' / 'Steer Conversation' / 'Cancel Request' card (Slack's behaviour, the target on every
// chat system); a full queue says so; and the slot is released on every exit.
import { foregroundRunFacts } from "../../gateway/foreground-audience.ts";
import { getSessionMap, clearSession } from "../../gateway/sessions.js";
import { noteUserActivity } from "../../gateway/nudges.js";
import { recordActiveRun, clearActiveRun, finishActiveRun, shouldClearActiveRun, clearActiveRunHandles, clearPendingRunChoices as clearPendingRunChoicesJs } from "../../gateway/active-runs.js";
import { cancelPendingQuestions, getQuestion } from "../../gateway/questions.js";
import { cancelSecretHostContinuations as cancelSecretHostContinuationsJs } from "../../gateway/secret-host-approvals.js";
import { forgetStoppedTurn as clearStoppedTurn, rememberStoppedWork } from "../../gateway/stopped-turn-context.ts";
import { stopThreadLoops } from "../../gateway/loops.js";
import { isForceStopping } from "../../gateway/shutdown.js";
import { slackTurnRequestId, turnReceipt } from "../../gateway/thread-turn-owner.ts";
import { claimStop, type TurnHandle } from "../../gateway/thread-turn-queue.ts";
import { abortPooled } from "../../engines/session-pool.js";
import { renameAgentSession as renameAgentSessionJs } from "../agent-sessions.js";
import { getDirectory } from "../directory.js";
import { hasCompletedMessage } from "../../gateway/message-receipts.ts";
import { runQueue } from "../message-lifecycle.js";
import { QUEUE_FULL } from "../util.js";
import { postQueuedMessageControls, retireQueuedMessageControls } from "../busy-thread-choice.js";
import { retireQuestionCards } from "./prepare-run.ts";
import type { ShortcutRuntimeOverrides } from "./runtime-selection.ts";
import type { SlackHistoryClient } from "./thread-context.ts";
import type { AttachmentNoteFile } from "../../gateway/attachment-note.ts";

type SlackMessage = { channel: string; thread_ts?: string; text?: string; [key: string]: unknown };
/** The Slack Web API calls a turn makes (the pipeline's Bolt client); the rest go through JavaScript helpers. */
export type SlackTurnClient = SlackHistoryClient & {
  chat: { postMessage: (message: SlackMessage) => Promise<unknown>; [key: string]: unknown };
  [key: string]: unknown;
};
export type SlackTurnEvent = { type?: string; channel: string; channel_type?: string; user: string; ts: string; thread_ts?: string; event_ts?: string; team?: string; text?: string; [key: string]: unknown };
/** A fork's first message re-entering the pipeline (src/slack/thread-fork-batch.js). */
type SyntheticFork = {
  forkBoundary?: ForkBoundary;
  threadContext?: string;
  sourceSessionId?: string;
  sourceRunKey?: string;
  fallbackHistory?: { sourceThreadTs?: string; [key: string]: unknown } | null;
  onAccepted?: () => void;
  onSourceForked?: () => void;
};
type Acceptance = (accepted: { runId: string; rec: Record<string, unknown> }) => unknown;
/** What a caller of processMessageEvent hands in: the bot's identity and the card handlers' re-entries. */
export type SlackTurnOptions = {
  botUserId?: string;
  teamId?: string;
  bypassMention?: boolean;
  dedupeTrigger?: boolean;
  activeViewContext?: unknown;
  reactionId?: string;
  questionSubmissionId?: string;
  onQuestionSubmissionAccepted?: Acceptance;
  // A question form's answers ("queue"): they wait behind the running turn without a queued card.
  busyChoice?: string;
  engineChoiceId?: string;
  onEngineChoiceAccepted?: Acceptance;
  onHeldTurnAccepted?: () => void;
  syntheticFork?: SyntheticFork;
  queuedForkHandle?: unknown;
  [key: string]: unknown;
};

/** One admitted Slack turn (slackMessages.admitted in src/slack/message-pipeline.js). */
export type SlackTurn = {
  client: SlackTurnClient;
  event: SlackTurnEvent;
  entry: { slug: string; name?: string; type?: string; [key: string]: unknown };
  meta: { isDM?: boolean; codeChannel?: { originChannelId?: string; originThreadTs?: string } | null; [key: string]: unknown };
  threadKey: string;
  replyTs?: string;
  threadOpts: Record<string, unknown>;
  runKey: string;
  codeChannel: boolean;
  isDM: boolean;
  prompt: string;
  files: unknown[];
  slackTables: unknown[];
  compactPassthrough: boolean;
  threadClean: boolean;
  engineSwitched: boolean;
  shortcutRuntimeOverrides: ShortcutRuntimeOverrides | null;
  activityParticipantId: string;
  contextCurrentTs: string | number;
  privateAccess?: boolean;
  messageTimeMs?: number;
  options: SlackTurnOptions;
};

/** The attachment stage's output (./attachments.ts) the queue and the run read. */
/**
 * `earlierAttachments`: files earlier thread messages already saved (slack/turn/attachments.ts),
 * named only to a session that starts fresh.
 */
export type SlackQueueInput = { promptForClaude: string; attachmentPaths: string[]; provenance: string; earlierAttachments?: AttachmentNoteFile[] };

/** This turn's queue handle: the run queue's own fields plus what Slack's stop and steer read. */
export type SlackTurnHandle = TurnHandle & {
  aborted: boolean;
  controller: AbortController;
  authorId: string;
  steered?: boolean;
  replayStoppedTurn: boolean;
  projectWork: boolean;
  stoppedPrompt: string;
  attachments: string[];
};

/** The progress surface (src/slack/progress.js startProgress) as the turn uses it. */
export type SlackProgress = {
  stop: () => Promise<unknown>;
  onDelta: (...args: unknown[]) => unknown;
  onEvent: (event: unknown) => unknown;
  onRuntimeResolved?: (runtime: unknown) => unknown;
  finalize: (result: unknown) => Promise<unknown>;
  ownsFinal?: boolean;
  answerPreviewStarted?: boolean;
};

/** The queue lane one turn runs in: its handle, durable row and progress surface. */
export type SlackLane = {
  handle: SlackTurnHandle;
  runId: string;
  acceptedRun: Record<string, unknown> & { reactionThreadTs: string; slackMessageTs?: string };
  dir: unknown;
  markTerminal: () => void;
  status: SlackProgress | null;
  stopProgressOnAbort: (() => void) | null;
};

// The parts of JavaScript modules this stage uses. The types TypeScript infers from their
// destructuring defaults are narrower than what they accept.
type PendingChoice = { threadKey: string; kind?: string; [key: string]: unknown };
const clearPendingRunChoices = clearPendingRunChoicesJs as unknown as (filter: { channelId: string; threadKey: string | null }) => PendingChoice[];
const cancelSecretHostContinuations = cancelSecretHostContinuationsJs as unknown as (channelId: string, threadKey: string | null) => string[];
const renameAgentSession = renameAgentSessionJs as unknown as (client: unknown, request: { channel: string; threadTs: string; title: string }) => Promise<unknown>;
const sessionMap = getSessionMap as unknown as (slug: string) => Promise<Record<string, unknown>>;
// A queue handle as the stop path reads it: what a stop leaves for the next message, and a loop tick.
type QueuedWork = TurnHandle & { replayStoppedTurn?: boolean; stoppedPrompt?: string; attachments?: string[]; loop?: boolean; stopAccounted?: boolean };

// In-flight runs by "<slug>::<threadKey>". The queue serializes turns per thread — a second
// message in the same thread waits FIFO behind the running one instead of racing it in the same
// cwd/session — and tracks every handle, so a "stop" can abort the running turn AND discard the
// queued ones, and a finishing run only ever clears its own entry.

// Terminalize every matching in-flight run synchronously — no awaits, including progress cleanup
// started by abort listeners. The shared
// core of the `stop` command (stopRunsInChannel in the pipeline, which adds the user-facing
// messaging) and `/clear` (which must kill the thread's live run through this exact path BEFORE
// dropping its session: the abort marks handle.aborted, which suppresses the late answer post, the
// auto-continue, and — via the clear-generation guard in sessions.js — a late saveSession that
// would resurrect the session the user just cleared). Returns the aborted thread keys and the
// discarded pending busy-thread choices.
export function abortRunsInChannel(channelId: string, slug: string, byUser: string, threadKey: string | null = null) {
  const prefix = `${slug}::`;
  // A message waiting on the steer/queue card is accepted user intent too. Stop invalidates it
  // durably, so an old button cannot resurrect that message after the active turn was cancelled.
  const pendingChoices = clearPendingRunChoices({ channelId, threadKey });
  const pendingQuestions = cancelPendingQuestions({ channelId, threadKey });
  const stoppedRuns = cancelSecretHostContinuations(channelId, threadKey);
  const stoppedTurns: Array<{ threadKey: string; runId: string | null; state: string }> = [];
  // Threads whose running request had already finished when the stop arrived: its answer is on
  // its way, so the stop answers "already finished" there instead of "Stopped"
  // (thread-turn-queue.ts claimStop).
  const finishedRuns: string[] = [];

  // Stop every matching engine and terminalize its durable work before the first awaited Slack
  // or config call. A rate-limited acknowledgement must never let the agent keep making changes.
  for (const key of runQueue.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (threadKey && key.slice(prefix.length) !== threadKey) continue;
    // Abort the running turn AND discard any turns queued behind it (they bail before starting).
    const res = runQueue.abort(key);
    if (!res) continue;
    // Stop is a durable terminal action, not merely an in-memory abort signal. Clear every
    // accepted row synchronously before acknowledging the stop so a concurrent daemon exit can
    // never replay either the active turn or anything queued behind it.
    // `active` is null when the thread's running request had already finished and only work
    // waiting behind it was stopped (thread-turn-queue.ts `finished`).
    const stoppedHandles = [res.active, ...res.queued].filter(Boolean) as QueuedWork[];
    clearActiveRunHandles(stoppedHandles);
    // What the stopped turn was asked is carried into the thread's next message
    // (gateway/stopped-turn-context.ts).
    if (res.active) rememberStoppedWork(res.active as QueuedWork, { channelId, slug, sessionKey: key.slice(prefix.length), stoppedBy: byUser });
    for (const handle of stoppedHandles) handle?.controller?.abort();
    if (res.active) abortPooled(key); // terminates a warm (Claude) session
    const thread = key.slice(prefix.length);
    if (res.finished && !finishedRuns.includes(thread)) finishedRuns.push(thread);
    if (stoppedHandles.length && !stoppedRuns.includes(thread)) stoppedRuns.push(thread);
    for (const [state, handles] of [["active", [res.active]], ["queued", res.queued || []]] as Array<[string, Array<QueuedWork | null>]>) {
      for (const handle of handles) {
        if (!handle || handle.stopAccounted) continue;
        handle.stopAccounted = true;
        stoppedTurns.push({ threadKey: key.slice(prefix.length), runId: handle.runId || null, state });
      }
    }
  }
  return { pendingChoices, pendingQuestions, stoppedRuns, stoppedTurns, finishedRuns };
}

// One thread's work as the registry's commands (gateway/commands.ts) reach it. `/clear` kills
// the thread's LIVE run first, through the same terminal path as `stop` — otherwise a
// late-finishing run would post its answer after the clear, auto-continue a warm death, or
// saveSession its id right back over the tombstone clearSession writes (clearSession also bumps
// the thread's clear-generation, so even a run that unwinds AFTER it cannot re-save over it).
// Exported for Slack's native slash commands, which reach the same registry for the thread they
// were typed in (runtime-slash.ts).
export function threadLane(client: unknown, { channelId, slug, threadKey, actor }: { channelId: string; slug: string; threadKey: string; actor: string }) {
  const runKey = `${slug}::${threadKey}`;
  // The first handle holds the thread; the rest wait behind it in the same queue.
  const view = (handle: QueuedWork) => ({ author: handle.authorId || "", kind: handle.loop ? "loop" : "turn" });
  return {
    workCount: async () => runQueue.count(runKey),
    // A thread is cleared without waiting for its work to end, so it has no clearing state, and
    // a message waiting on a steer/queue card is discarded by abort() itself.
    isClearing: () => false,
    beginClear: () => true,
    endClear() {},
    cancelWaiting: async () => false,
    stopLoops: () => stopThreadLoops(channelId, threadKey),
    abort() {
      const halted = abortRunsInChannel(channelId, slug, actor, threadKey);
      retireQuestionCards(client, halted.pendingQuestions);
      return { work: Boolean(halted.stoppedRuns.length || halted.pendingChoices.length), questions: halted.pendingQuestions.length > 0, finished: halted.finishedRuns.length > 0 };
    },
    async reset() {
      await clearSession(slug, threadKey);
      clearStoppedTurn(slug, threadKey);
      abortPooled(runKey); // evict an IDLE warm session too (no active run)
    },
    work: () => ({ active: runQueue.handles(runKey).slice(0, 1).map(view), clearing: false }),
    async waiting() {
      const queued = runQueue.handles(runKey).slice(1).map(view);
      return { count: queued.length, authors: queued.map((job) => job.author) };
    },
    // `/loop stop`: the pending ticks durably, then a tick running or waiting in the thread's
    // queue (the scheduler marks it skipped); a person's request keeps running.
    stopLoopTicks() {
      const dropped = stopThreadLoops(channelId, threadKey);
      for (const handle of runQueue.handles(runKey) as QueuedWork[]) {
        if (!handle.loop) continue;
        if (claimStop(handle) === "stopped") handle.controller?.abort();
      }
      return dropped;
    },
  };
}

// Name a thread in the Agent messaging experience (agents.sessions.rename, with the legacy
// assistant.threads.setTitle as the bridge — see slack/agent-sessions.js). In agent_view the app's
// DM threads are shown as a timeline above the composer, so a meaningful title per thread makes
// the conversation list scannable. No-ops gracefully outside an agent/assistant thread or without
// assistant:write (same fallback posture as setAssistantStatus).
function setAssistantTitle(client: SlackTurnClient, channel: string, threadTs: string, title: string) {
  if (!threadTs || !title) return;
  renameAgentSession(client, { channel, threadTs, title }).catch(() => {
    /* not an agent/assistant thread / missing assistant:write — ignore */
  });
}

// Derive a short, human thread title from the user's first message. Collapses whitespace and
// truncates; falls back to a generic label for file-only or empty prompts.
function threadTitleFrom(text: string, fileCount = 0) {
  const t = (text || "").replace(/\s+/g, " ").trim();
  if (t) return t.length > 60 ? `${t.slice(0, 57)}…` : t;
  return fileCount ? "Shared a file" : "New conversation";
}

export async function withSlackQueue<Result>(
  turn: SlackTurn, input: SlackQueueInput, start: (lane: SlackLane) => Promise<Result>,
): Promise<Result | undefined> {
  const { promptForClaude, attachmentPaths, provenance } = input;
  const { client, event, entry, meta, threadKey, replyTs, threadOpts, runKey, prompt, compactPassthrough, shortcutRuntimeOverrides } = turn;
  const {
    teamId = "", dedupeTrigger,
    questionSubmissionId, onQuestionSubmissionAccepted, busyChoice, engineChoiceId, onEngineChoiceAccepted, syntheticFork,
  } = turn.options;
  // Agent UX: title each NEW DM/agent thread from its first message so the Messages-tab timeline
  // reads well. Only on the thread's root turn (no thread_ts) and only in a DM — the agent
  // surface is the bot's DM; setTitle no-ops elsewhere anyway.
  if (meta.isDM && !event.thread_ts) {
    setAssistantTitle(client, event.channel, threadKey, threadTitleFrom(promptForClaude, attachmentPaths.length));
  }
  // A user message answers any pending "no-response" nudge for this thread.
  noteUserActivity(entry.slug, threadKey);
  // Serialize turns per thread: a second message in the same thread waits FIFO behind the
  // running one — two concurrent runs would resume the same session in the same cwd. If the
  // wait is more than a beat, say so; a stop while queued wakes us aborted and we bail (the
  // stop handler already replied).
  const sessionBeforeRun = Boolean((await sessionMap(entry.slug).catch(() => ({} as Record<string, unknown>)))[threadKey]);
  const handle: SlackTurnHandle = {
    aborted: false,
    controller: new AbortController(),
    authorId: event.user,
    origin: "slack_foreground", channelId: event.channel, threadKey: replyTs || event.ts, durable: true,
    projectWork: turn.privateAccess === false,
    replayStoppedTurn: turn.privateAccess !== true && !questionSubmissionId && !compactPassthrough && sessionBeforeRun,
    stoppedPrompt: compactPassthrough ? "" : promptForClaude,
    attachments: attachmentPaths,
  };
  // Durable from the moment the message is ACCEPTED — Bolt already acked the envelope, so a
  // turn parked in the queue must survive a daemon restart too (boot recovery replays every
  // persisted row). Unique per message: the plain runKey would clobber the in-flight turn's
  // row. Updated below with the full prompt (incl. thread context) once the turn is promoted.
  const runId = slackTurnRequestId(runKey, event.ts, {
    choiceId: engineChoiceId, retry: dedupeTrigger === false, reactionId: turn.options.reactionId,
  });
  handle.runId = runId;
  const acceptedRun = {
    ...foregroundRunFacts(turn.privateAccess, turn.messageTimeMs, Boolean(questionSubmissionId && getQuestion(questionSubmissionId)?.privateAccess !== false)),
    ...(dedupeTrigger ? { slackMessageTs: event.ts || event.event_ts } : {}),
    channelId: event.channel,
    slug: entry.slug,
    workspaceId: teamId,
    authorId: event.user,
    slackThreadTs: replyTs || "",
    reactionThreadTs: replyTs || event.ts,
    threadKey,
    isDM: Boolean(meta.isDM),
    ...(questionSubmissionId ? { questionSubmissionId } : {}),
    text: compactPassthrough ? prompt : provenance + (syntheticFork?.threadContext || "") + promptForClaude,
    // The request as the person made it: what a stop of the REPLAYED turn saves for the next
    // message and what lets a replay be resumed after a process death (slack/run-recovery.ts).
    ...(compactPassthrough ? {} : { request: promptForClaude }),
    ...(syntheticFork?.sourceSessionId ? { forkSourceSessionId: syntheticFork.sourceSessionId } : {}),
    ...(syntheticFork?.forkBoundary ? { forkBoundary: syntheticFork.forkBoundary } : {}),
    ...(syntheticFork?.fallbackHistory ? { forkFallback: syntheticFork.fallbackHistory } : {}),
    ...(shortcutRuntimeOverrides ? { runtimeOverrides: shortcutRuntimeOverrides } : {}),
    attachments: attachmentPaths,
    mergeable: !compactPassthrough && !questionSubmissionId && !engineChoiceId && !syntheticFork
      && !shortcutRuntimeOverrides && !turn.engineSwitched && !turn.options.reactionId && !turn.options.queuedForkHandle,
    startedAt: Date.now(),
  };
  if (acceptedRun.mergeable) handle.queuedInput = acceptedRun;
  if (questionSubmissionId) {
    const accepted = onQuestionSubmissionAccepted?.({ runId, rec: acceptedRun });
    if (!accepted) throw new Error("These answers have already been submitted or the questions were cancelled.");
  } else if (engineChoiceId) {
    const accepted = onEngineChoiceAccepted?.({ runId, rec: acceptedRun });
    if (!accepted) throw new Error("This harness choice is no longer available. Send the message again if it still needs attention.");
  } else {
    // Hydration can yield long enough for a duplicate event to overtake this one.
    if (runQueue.hasRun(runKey, runId) || turnReceipt(runKey, runId) || (dedupeTrigger && hasCompletedMessage(event.channel, event.ts || event.event_ts))) return;
    recordActiveRun(runId, acceptedRun);
    // A message replayed from the membership hold is durable from here; boot recovery owns it.
    turn.options.onHeldTurnAccepted?.();
  }

  syntheticFork?.onAccepted?.();

  try {
    // Claim queue ownership synchronously before any Slack write. A concurrent stop can now see
    // and discard this accepted successor; there is no durable-row-only gap while we post the
    // queued card.
    const queueTarget = !busyChoice ? runQueue.activeHandle(runKey) : null;
    const acquisition = runQueue.acquire(runKey, handle, queueTarget ? undefined : ({ position }) => {
      // Position, not just "queued": a number that falls is what shows the line is moving.
      const ahead = position > 1 ? ` (${position} ahead of it)` : "";
      client.chat
        .postMessage({ channel: event.channel, ...threadOpts, text: `⏳ Queued behind the previous message in this thread${ahead} — I'll take it up as soon as that finishes.` })
        .catch(() => {});
    }).then((waited) => ({ waited, error: null }), (error: unknown) => ({ error }));
    // The run is already durable and owns a queue slot before publishing optional controls.
    // Slack delivery failure never loses the accepted turn or prevents automatic pickup.
    if (queueTarget && runQueue.isQueued(runKey, runId)) {
      await postQueuedMessageControls(client, { event, runKey, runId, targetRunId: queueTarget.runId || "", threadTs: replyTs });
    }
    const acquired = await acquisition;
    if (!isForceStopping() || handle.aborted) await retireQueuedMessageControls(runId, client);
    if (acquired.error) throw acquired.error;
  } catch (e) {
    // The thread's queue is full. Every queued turn eventually spawns a real engine run, so
    // refusing loudly beats silently banking dozens of paid runs from a burst of messages.
    const error = e as { name?: string; message?: string } | null;
    if (error?.name !== QUEUE_FULL) throw e;
    clearActiveRun(runId);
    await client.chat
      .postMessage({ channel: event.channel, ...threadOpts, text: `🚦 ${error.message} Let the current ones finish, then send this again.` })
      .catch(() => {});
    return;
  }
  if (handle.aborted || isForceStopping()) {
    runQueue.release(runKey, handle); // bail-out is a no-op if the stop already dequeued us
    // Deliberate user stop is terminal. A forced daemon exit keeps the accepted turn's durable
    // row so boot recovery can replay it instead of losing a queued message at the drain edge.
    if (handle.aborted) finishActiveRun(runId);
    return;
  }

  // A merge updates the producer payload while this runner waits. Read it only after promotion.
  if (acceptedRun.mergeable) {
    input.promptForClaude = acceptedRun.request || promptForClaude;
    input.attachmentPaths = acceptedRun.attachments;
    handle.stoppedPrompt = input.promptForClaude;
    handle.attachments = input.attachmentPaths;
  }

  // Workspace user directory (name → id), so "@Display Name" in the reply becomes a real mention.
  // Cached; only awaits on a cold/stale snapshot, so steady-state it returns instantly.
  const dir = await getDirectory(client).catch(() => null);
  // From here EVERYTHING runs inside the try so the finally always releases this turn's queue
  // slot — a throw anywhere (even starting the progress indicator) must not jam the thread.
  let terminal = false;
  const markTerminal = () => {
    terminal = true;
    finishActiveRun(runId);
  };
  const lane: SlackLane = { handle, runId, acceptedRun, dir, markTerminal, status: null, stopProgressOnAbort: null };
  try {
    // What a failed run becomes (a steer, a stop, a forced exit, a held message, the harness
    // card, a reported error) is decided by the shared lifecycle through `surface` below; an
    // error that still escapes is a failure of that reporting itself.
    return await start(lane);
  } finally {
    // A saved or deferred final may skip finalize(). Close its native stream and running marker.
    if (lane.status?.ownsFinal) await lane.status.stop().catch(() => {});
    if (lane.stopProgressOnAbort) handle.controller.signal.removeEventListener("abort", lane.stopProgressOnAbort);
    // Per-turn terminal state wins over the global shutdown phase: a delivered answer, reported
    // error, steering completion, or explicit stop must never replay merely because force-stop
    // flipped before this finally ran. Only genuinely interrupted work remains recoverable.
    if (!terminal && shouldClearActiveRun({ forceStopping: isForceStopping() })) clearActiveRun(runId);
    runQueue.release(runKey, handle); // clears ONLY this turn's entry; promotes the next queued one
  }
}
