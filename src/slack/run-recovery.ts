import { checkRecoveredReplay, type ForkBoundary } from "../gateway/fork-replay.ts";
// Slack's restart recovery: the turns a gateway restart interrupted are run again from their
// durable `active_runs` rows (gateway/active-runs.js is the store and the boot snapshot; this file
// is the replay). Slack Socket Mode never redelivers a message it already handed over, so the row
// is the only record of an accepted turn, and startup re-runs every survivor, resuming the same
// thread and session when possible and posting the answer into the thread.
//
// A replayed turn is an ordinary Slack turn from the moment it owns its thread: it enters the ONE
// turn lifecycle every chat system shares (gateway/turn-lifecycle.ts, through
// `resumeAdmittedTurn`) with Slack's ports, so the automatic resume after a harness process death,
// what a failed run or an empty result becomes, usage, the durable delivery of the answer and
// what a delivered answer starts are the lifecycle's and cannot drift from a live turn's. What is
// inherently about a RECOVERY stays here, each as a named fact of the replay:
//
//  - the request is the stored one (`rec.text`, the prompt exactly as the interrupted run was
//    given it), never a fresh event: nothing is downloaded, hydrated or parsed a second time;
//  - the thread is told once that the turn is being picked up again, and a failure says it was a
//    resume that failed;
//  - the queue slot was reserved at boot, before Slack connected, so a message arriving after
//    the reconnect waits behind the older turn instead of overtaking it;
//  - a turn is replayed a bounded number of times (the attempt counter in its row), and its row is
//    retired only at an end the person saw;
//  - an answer that becomes ready while the daemon is exiting again is left to the outbox.
//
// What is NOT repeated, and why:
//  - the mention gate, registration and the admission gate (`dispatchIncomingMessage`): the
//    message passed them when it was accepted. What IS asked again, right before the run, is
//    whether the stored author may still talk in the conversation (`storedAuthorRefused`, the
//    typed door's own rule: a person un-approved or taken off the conversation's list while the
//    daemon was down is not run as, and the thread is told once), a question form's requester
//    (`assertQuestionAccess`) and a delegated request's account (`canResumeDelegated`); and the
//    author's CURRENT rank inside the run (a sudo thread refuses a non-admin, an Admin channel
//    escalates only for a current admin), because the run resolves the author itself;
//  - `run_start`: it was audited when the message was accepted; the replay is `run_recover`;
//  - the membership hold: the coordinator below waits for the channel's verification BEFORE a
//    survivor is replayed, so the turn itself never holds;
//  - the "ask before switching harness" card: a replay runs with the automatic policy, and the
//    card's click re-runs the original Slack event, which the row does not keep.
import { clearActiveRun, finishActiveRun, pendingRecoveryRuns, recordActiveRun, recoveryForkSessionId, reserveRecoveryRuns, shouldClearActiveRun, updateActiveRunRuntime } from "../gateway/active-runs.js";
import { assertChannelMembership } from "../gateway/channel-membership.js";
import { beginDelegatedExecution, canResumeDelegated, delegatedKind, isDelegatedOrigin, reportDelegatedResult, type DelegatedRequest } from "../gateway/delegated-turn.ts";
import { DELEGATED_SUDO_REFUSAL, isSudoThread } from "../gateway/delegated-sudo.ts";
import { NO_DELEGATED_CONTEXT } from "../gateway/delegated-thread-context.ts";
import { handledMessage, resumeAdmittedTurn, type MessageTurn } from "../gateway/message-flow.ts";
import { assertQuestionAccess } from "../gateway/question-access.js";
import { footerText } from "../gateway/reply-stats.js";
import { foregroundRunFacts, slackMessageTime } from "../gateway/foreground-audience.ts";
import { runMessage, isEmptyResult } from "../gateway/run.js";
import { runAdmissionRefusalKind } from "../gateway/run-admission-result.js";
import { getSessionMap } from "../gateway/sessions.js";
import { storedAuthorRefused } from "../gateway/stored-author.ts";
import { isForceStopping } from "../gateway/shutdown.js";
import { recordSlackThreadOutcome } from "../gateway/slack-threads.js";
import type { StoppableWork } from "../gateway/stopped-turn-context.ts";
import { runQueue } from "../gateway/thread-turn-owner.ts";
import type { TurnHandle } from "../gateway/thread-turn-queue.ts";
import { answerSavedBefore, hasSavedTurnAnswer, slackAnswer, slackDeliveryIdentity } from "../gateway/turn-answer.ts";
import type { TurnAnswer, TurnSurface } from "../gateway/turn-lifecycle.ts";
import { resumedTurnRequest } from "../gateway/turn-resume.ts";
import { recordUsage } from "../gateway/usage.js";
import { getChannelMeta } from "../config/store.js";
import { deliverResult, postNoticeWithMenu } from "../platforms/deliver.ts";
import { getDirectory } from "../platforms/mention-directory.ts";
import { postNotice } from "../platforms/notify.js";
import { slackThreadFor } from "../platforms/thread-keys.ts";
import { logEvent } from "../util/logger.js";
import { startProgress } from "./progress.js";
import { startRunningReaction } from "./thread-running-reaction.ts";

type Awaitable<T> = T | Promise<T>;
type Loose = Record<string, any>;

// The durable row of one accepted Slack turn, as far as the replay reads it.
export interface StoredRun {
  id?: string;
  channelId: string;
  slug: string;
  authorId: string;
  threadKey: string;
  // The prompt exactly as the run was given it (provenance, replayed context, attachment notes).
  text?: string;
  // A delegated request keeps what the harness was to receive beside what the thread shows.
  engineText?: string;
  // The request as the person made it, without replayed context. Absent for a `/compact`
  // passthrough, a delegated request and a row written before this field existed.
  request?: string;
  workspaceId?: string;
  botUserId?: string;
  slackThreadTs?: string;
  reactionThreadTs?: string;
  isDM?: boolean;
  privateAccess?: boolean;
  messageTimeMs?: number;
  slackMessageTs?: string;
  origin?: string;
  attempts?: number;
  attachments?: string[];
  questionSubmissionId?: string;
  runtimeOverrides?: unknown;
  forkSourceSessionId?: string;
  forkBoundary?: ForkBoundary;
  forkFallback?: { sourceThreadTs?: string };
  queuedFork?: { event: unknown; botUserId?: string; teamId?: string };
  replySaved?: boolean;
  voiceExecutionStarted?: boolean;
  reportTo?: DelegatedRequest["reportTo"];
  requestedBy?: DelegatedRequest["requestedBy"];
  // When the request was accepted: a delegated request's earlier thread messages are the ones before it.
  startedAt?: string | number;
}
// The queue handle `reserveRecoveryRuns` claimed the thread with at boot.
type RecoveryHandle = TurnHandle & StoppableWork & { aborted: boolean; controller: AbortController; steered?: boolean };
export interface Reservation {
  rec: StoredRun;
  id: string;
  runKey: string;
  handle: RecoveryHandle;
  // Resolves to null once the turn owns its thread, or to the queue's refusal.
  acquired: Promise<unknown>;
}
type SlackClient = Loose;
interface SlackManager {
  snapshot?: () => { connected?: boolean; teamId?: string; botUserId?: string };
  getClient?: () => SlackClient | null;
  onConnected?: (listener: () => unknown) => (() => unknown) | undefined;
}
// Slack's progress surface, as far as a replay drives it (slack/progress.js).
interface Progress {
  ownsFinal?: boolean;
  answerPreviewStarted?: boolean;
  onDelta?: (...args: unknown[]) => unknown;
  onEvent?: (event: Loose) => unknown;
  onRuntimeResolved?: (runtime: Loose) => unknown;
  stop?: () => unknown;
  finalize?: (result: unknown) => unknown;
}
type Answer = TurnAnswer & { interrupted?: boolean; engineError?: unknown };
type Request = Loose & { text?: unknown; attachments?: unknown };
export interface RecoveryOptions {
  slack?: SlackManager;
  // Tests replace the run, the plain delivery, the usage ledger's write, Slack's progress
  // surface, the mention directory and the daemon's exit phase.
  runner?: (request: Request) => Awaitable<Answer>;
  deliver?: (client: SlackClient, args: { channel: string; threadKey: string; result: Answer }) => Awaitable<unknown>;
  usageRecorder?: (row: Record<string, unknown>) => unknown;
  progressFactory?: ((...args: any[]) => Progress | null | undefined) | null;
  directoryResolver?: (client: SlackClient) => Awaitable<{ map?: Map<string, unknown>; maxWords?: number } | null | undefined>;
  forceStopping?: () => boolean;
  reservations?: Reservation[];
  // The coordinator's own: whether a survivor's channel may run yet, and how long it waits.
  admit?: (rec: StoredRun) => Awaitable<boolean>;
  maxHoldMs?: number;
  // Tests replace the stored-author rule (gateway/stored-author.ts) to make the lookup fail.
  authorRefused?: typeof storedAuthorRefused;
}

const reserve = reserveRecoveryRuns as (stale: StoredRun[]) => Reservation[];
const pending = pendingRecoveryRuns as () => StoredRun[];
const record = recordActiveRun as (id: string, rec: Loose) => void;
const notice = postNotice as (client: SlackClient, message: { conversationId: string; threadKey: string; text: string }) => Promise<unknown>;
const threadOutcome = recordSlackThreadOutcome as (channelId: string, threadKey: string, outcome: { error: boolean }) => void;
const messageOf = (error: unknown) => String(error && typeof error === "object" && "message" in error ? error.message : error);

// Can this survivor's conversation run YET? After a restart or a reconnect every Slack channel is
// unverified until the membership pass has read the bot's complete channel list, and the runtime
// resolver refuses a turn there. A replay started in that window used to fail with "membership
// has not been verified" and ask the person to send the message again — the opposite of
// recovering it. Anything else the resolver would refuse (an archived channel, a missing record)
// is admitted, so the replay's own failure path names the real reason.
export async function membershipAdmitsRecovery(rec: StoredRun): Promise<boolean> {
  let meta: Loose | null = null;
  try { meta = await getChannelMeta(rec.slug); } catch { /* the replay reports it */ }
  if (!meta || meta.archived) return true;
  try {
    assertChannelMembership({ ...meta, channelId: meta.channelId || rec.channelId });
    return true;
  } catch (error) {
    return (error as { code?: string } | null)?.code !== "channel_membership_unverified";
  }
}

// How long a survivor waits for its channel's membership check before it is replayed anyway and
// fails with the reason in its thread. Verification normally takes seconds and retries every 30.
const RECOVERY_MEMBERSHIP_HOLD_MS = 2 * 60_000;
const RECOVERY_MEMBERSHIP_FRESH_WINDOWS = 5;

// Arm before Slack connects; reconnect callbacks are idempotent and never block connection setup.
// Survivors whose channel is not admitted yet (`options.admit`, default membershipAdmitsRecovery)
// keep their reserved place in the thread queue and are replayed by a later start(): the daemon
// calls it when a membership verification completes, and a bounded timer calls it when none does.
export function createRunRecovery(stale: StoredRun[], options: RecoveryOptions) {
  let reservations = reserve(stale);
  let running: Promise<void> | null = null;
  let requested = true;
  let heldSince = 0;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let freshWindows = RECOVERY_MEMBERSHIP_FRESH_WINDOWS;
  const admit = options.admit || membershipAdmitsRecovery;
  const maxHoldMs = Number.isFinite(options.maxHoldMs) ? Number(options.maxHoldMs) : RECOVERY_MEMBERSHIP_HOLD_MS;
  const stopTimer = () => { if (holdTimer) clearTimeout(holdTimer); holdTimer = null; };
  const retry = () => start().catch((error) => console.error("[gateway] reconnect recovery failed:", error.message));
  const start = (): Promise<void> => {
    if (running) return running;
    if ((!requested && !reservations.length) || !options.slack?.snapshot?.().connected || !options.slack.getClient?.()) return Promise.resolve();
    // Only a connection asks for the durable rows again; a verification or the hold timer replays
    // just the survivors already waiting here.
    const rescan = requested;
    requested = false;
    running = (async () => {
      const candidates = [...reservations, ...(rescan ? reserve(pending()) : [])];
      reservations = [];
      const expired = heldSince > 0 && Date.now() - heldSince >= maxHoldMs;
      const batch: Reservation[] = [];
      for (const entry of candidates) {
        const ready = expired || entry.handle.aborted || await Promise.resolve().then(() => admit(entry.rec)).catch(() => true);
        (ready ? batch : reservations).push(entry);
      }
      stopTimer();
      if (reservations.length) {
        if (!heldSince) {
          heldSince = Date.now();
          await logEvent("run_recover_wait", { count: reservations.length, reason: "slack channel membership not verified yet" });
        }
        holdTimer = setTimeout(retry, Math.max(0, heldSince + maxHoldMs - Date.now()) + 5);
        holdTimer.unref?.();
      } else {
        heldSince = 0;
      }
      await recoverRuns([], { ...options, reservations: batch });
    })().finally(() => {
      running = null;
      if (requested) queueMicrotask(retry);
    });
    return running;
  };
  // A new connection starts a new verification, so survivors still waiting get a fresh window —
  // a bounded number of times, or a socket that keeps reconnecting would hold them silently.
  const unsubscribeConnected = options.slack?.onConnected?.(() => {
    requested = true;
    if (heldSince && freshWindows > 0) { heldSince = 0; freshWindows -= 1; }
    return start();
  });
  const unsubscribe = () => { stopTimer(); return unsubscribeConnected?.(); };
  return { start, unsubscribe };
}

// How many boot-recovery attempts one turn gets before we give up loudly. Attempt-capped
// re-tracking replaced the old "never re-track replays" policy: that policy silently LOST a turn
// whenever a restart interrupted the replay itself (the next boot had no row for it). The cap
// keeps the original crash-loop protection: a turn that keeps killing the daemon stops after
// MAX_RECOVER_ATTEMPTS boots instead of looping forever.
const MAX_RECOVER_ATTEMPTS = 2;

// Every thread receives progress immediately. Independent threads use the existing global engine
// admission limit; turns in one thread keep their reserved queue order. No slow recovery can hide
// the other interrupted threads for an entire model turn.
export async function recoverRuns(stale: StoredRun[] | null | undefined, options: RecoveryOptions = {}) {
  const { slack, reservations } = options;
  if (!stale?.length && !reservations?.length) return;
  const client = slack?.snapshot?.().connected ? slack.getClient?.() ?? null : null;
  if (!client) {
    // No Slack client → we can't deliver the answer, so re-running would just burn a turn silently.
    // The boot coordinator retains queue ownership and retries when Slack reconnects.
    await logEvent("run_recover_skip", { count: reservations?.length || stale?.length || 0, reason: "slack not connected" });
    return;
  }
  const batch = reservations || reserve(stale || []);
  await logEvent("run_recover_begin", { count: batch.length });
  await Promise.all(batch.map((entry) => recoverRun(entry, client, options)));
  await logEvent("run_recover_done", { count: batch.length });
}

// One survivor: the ends that need no turn (another workspace's request, a saved answer, a stop
// while it waited, an author who may no longer talk here, the attempt cap), then the replay.
async function recoverRun(entry: Reservation, client: SlackClient, options: RecoveryOptions) {
  const { rec, id, runKey, handle } = entry;
  const connection = options.slack?.snapshot?.() || {};
  if (isDelegatedOrigin(rec.origin) && ((rec.workspaceId && rec.workspaceId !== connection.teamId)
    || (rec.botUserId && rec.botUserId !== connection.botUserId))) {
    runQueue.release(runKey, handle);
    await logEvent("run_recover_skip", { slug: rec.slug, threadKey: rec.threadKey, reason: "delegated request workspace unavailable" });
    return;
  }
  if (rec.replySaved || hasSavedTurnAnswer(id) || handle.aborted || handle.controller.signal.aborted) {
    finishActiveRun(id);
    runQueue.release(runKey, handle);
    return;
  }
  // The message was admitted before the restart; its author may have stopped being allowed to talk
  // here since (un-approved, taken off the conversation's named members, excluded). The replay is
  // an engine turn as that stored author, so the typed door's own rule is asked again
  // (gateway/stored-author.ts) and a refused replay ends here, before anything is announced, with
  // one plain notice. A delegated request re-checks its acting account by its own rule
  // (`canResumeDelegated`), and a queued /fork re-enters the command path, which asks the door.
  //
  // The rule reads the user and conversation records. If that read FAILS, nothing was decided: it
  // is not a refusal (no audit row, no "no longer allowed"), and it must not reject this whole
  // recovery with the thread's reservation still held, which blocked the thread until the next
  // restart. Unanswered is not allowed either, so the turn ends here like any replay that cannot
  // go on: its reservation released, its row retired, the thread told to send the message again,
  // and the other survivors carry on.
  let authorRefused = false, authorUnknown = false;
  if (!isDelegatedOrigin(rec.origin) && !rec.queuedFork) {
    try {
      authorRefused = await (options.authorRefused || storedAuthorRefused)({ channelId: rec.channelId, authorId: rec.authorId, origin: "recovery", threadKey: rec.threadKey });
    } catch (error) {
      authorUnknown = true;
      await logEvent("run_recover_skip", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, reason: "author check failed", error: messageOf(error).slice(0, 200) }).catch(() => {});
    }
  }
  if (authorRefused || authorUnknown) {
    // A terminal end of this turn, recorded on its thread as the attempt cap below records its own.
    threadOutcome(rec.channelId, rec.slackThreadTs || rec.threadKey, { error: true });
    finishActiveRun(id);
    runQueue.release(runKey, handle);
    try {
      await notice(client, { conversationId: rec.channelId, threadKey: rec.threadKey,
        text: authorRefused
          ? "The message that a gateway restart interrupted was not resumed: its author is no longer allowed to use the agent in this conversation."
          : "⚠️ The message that a gateway restart interrupted could not be resumed: the gateway could not confirm that its author may still use the agent in this conversation. Please send it again." });
    } catch {
      /* the refusal is audited; the notice is best-effort */
    }
    return;
  }
  const attempts = (rec.attempts || 0) + 1;
  if (attempts > MAX_RECOVER_ATTEMPTS) {
    // The attempt cap is this turn's explicit terminal failure — only now is its row deleted.
    threadOutcome(rec.channelId, rec.slackThreadTs || rec.threadKey, { error: true });
    finishActiveRun(id);
    runQueue.release(runKey, handle);
    await logEvent("run_recover_giveup", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, attempts });
    try {
      await notice(client, {
        conversationId: rec.channelId,
        threadKey: rec.threadKey,
        text: "⚠️ I was interrupted repeatedly while working on your last message and have stopped retrying — please resend it (or `continue`) when you're ready.",
      });
    } catch {
      /* ignore */
    }
    return;
  }
  await logEvent("run_recover_queued", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey });
  // Heads-up so the dangling "Working…" placeholder above it is explained and the thread shows
  // the turn is being picked up again before the (possibly slow) re-run finishes.
  try {
    if (!isDelegatedOrigin(rec.origin)) await notice(client, {
      conversationId: rec.channelId,
      threadKey: rec.threadKey,
      text: "🔁 I was interrupted by a gateway restart while working on your last message — picking it back up now…",
    });
  } catch {
    /* non-fatal */
  }
  // Re-track the replay with the bumped attempt counter, so a restart landing mid-replay
  // retries on the next boot (up to the cap) instead of silently dropping the turn.
  // …and drop the boot stamp: from here on this row IS a live run again.
  record(id, { ...rec, id, recoveryPending: undefined });
  await resumeAdmittedTurn(recoveredTurn(entry, attempts, client, options));
}

// What the replay holds for one turn between its stages.
interface Lane {
  // Slack's progress surface; null where the client cannot stream (older SDKs, test clients).
  status: Progress | null;
  stopStatus: () => Promise<void>;
  // A final the progress surface wrote itself has already closed it.
  closeStatus: () => void;
  // The turn reached an end the person saw (or one that must never replay): retire the row.
  markTerminal: () => void;
  isTerminal: () => boolean;
  // Neither the answer nor the failure notice reached Slack: the row must outlive this replay.
  keepRow: () => void;
  runningReaction: (stop: () => unknown) => void;
  // The replay's answer was saved: the durable outbox owns it (gateway/turn-answer.ts).
  answerSaved: boolean;
}
interface Prepared { request: Request }

// The replay of one interrupted turn as the shared lifecycle runs it (gateway/message-flow.ts).
function recoveredTurn(entry: Reservation, attempts: number, client: SlackClient, options: RecoveryOptions): MessageTurn<undefined, Lane, Prepared, Answer, void> {
  const { rec, id, runKey, handle, acquired } = entry;
  const {
    slack, runner = runMessage as (request: Request) => Promise<Answer>, deliver = deliverResult, usageRecorder = recordUsage as (row: Record<string, unknown>) => unknown,
    progressFactory = startProgress as (...args: any[]) => Progress, directoryResolver = getDirectory, forceStopping = isForceStopping,
  } = options;
  const delegated = delegatedKind(rec.origin);
  const teamId = rec.workspaceId || process.env.CG_SLACK_TEAM_ID || "";
  const aborted = () => handle.aborted || handle.controller.signal.aborted;
  // A stop ended the turn (a steer hands the thread on instead, and the daemon's exit is neither).
  const stopped = () => handle.aborted || (handle.controller.signal.aborted && !handle.steered && !forceStopping());
  // The request as the person made it: what a stop of this replay saves for the thread's next
  // message, and what makes the turn one the automatic resume may continue.
  let request = !delegated && typeof rec.request === "string" ? rec.request : "";
  const retireControls = async () => {
    const { retireQueuedMessageControls } = await import("./busy-thread-choice.js");
    await retireQueuedMessageControls(id, client);
  };

  return {
    facts: { channelId: rec.channelId, authorId: rec.authorId, slug: rec.slug, sessionKey: rec.threadKey, taskKind: delegated ? delegated.taskKind : "interactive" },
    // No `start`: the turn's `run_start` was audited when its message was accepted.

    // The thread was claimed at boot (`reserveRecoveryRuns`); this stage owns that reservation
    // for the whole turn and decides, when the turn is over, whether its row survives.
    async withQueue(_before, start) {
      let status: Progress | null = null;
      let statusClosed = false;
      let stopRunningReaction: (() => unknown) | undefined;
      let terminal = false;
      let keepRow = false;
      const lane: Lane = {
        get status() { return status; },
        set status(value) { status = value; },
        async stopStatus() {
          if (!status || statusClosed) return;
          statusClosed = true;
          await Promise.resolve(status.stop?.()).catch(() => {});
        },
        closeStatus() { statusClosed = true; },
        markTerminal() { terminal = true; finishActiveRun(id); },
        isTerminal: () => terminal,
        keepRow() { keepRow = true; },
        runningReaction(stop) { stopRunningReaction = stop; },
        answerSaved: false,
      };
      try {
        await start(lane);
      } catch (error) {
        // Whatever the lifecycle decides about a failed run it has already done. What still
        // escapes is a step after the answer went out, or a failure of the reporting itself.
        await lane.stopStatus();
        if (handle.aborted || (handle.steered && handle.controller.signal.aborted)) lane.markTerminal();
        else if (!forceStopping()) {
          // A saved answer is delivered, or still will be, by the outbox: never a failed replay.
          const answerSaved = lane.answerSaved || answerSavedBefore(error);
          await logEvent("run_recover_error", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, error: messageOf(error), ...(answerSaved ? { answerSaved: true } : {}) }).catch(() => {});
          if (answerSaved) lane.markTerminal();
        }
      } finally {
        stopRunningReaction?.();
        await lane.stopStatus();
        if (!forceStopping() || handle.aborted || terminal) await retireControls();
        runQueue.release(runKey, handle);
        if (!terminal && !keepRow && shouldClearActiveRun({ forceStopping: forceStopping() })) clearActiveRun(id);
      }
    },

    // Everything between the reserved slot and the run. A throw here is a failed replay like a
    // failed run (the queue's own refusal included), reported by the lifecycle.
    async prepareForRun(_before, lane) {
      if (handle.aborted) { lane.markTerminal(); return handledMessage(); }
      if (forceStopping()) return handledMessage();
      // A queued /fork is a gateway command, not an engine prompt. Re-enter the Slack
      // command path only after its source reservation is acquired, so it snapshots the
      // completed source turn and rechecks the author's current access before forking.
      if (rec.queuedFork) {
        const queueError = await acquired;
        if (queueError) throw queueError;
        if (aborted()) { lane.markTerminal(); return handledMessage(); }
        if (forceStopping()) return handledMessage();
        record(id, { ...rec, id, attempts, recoveryPending: undefined });
        await logEvent("run_recover", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, attempts });
        const { processMessageEvent } = await import("./message-pipeline.js");
        if (aborted()) { lane.markTerminal(); return handledMessage(); }
        if (forceStopping()) return handledMessage();
        await processMessageEvent(rec.queuedFork.event, client, {
          botUserId: rec.queuedFork.botUserId || "",
          teamId: rec.queuedFork.teamId || teamId,
          bypassMention: true,
          queuedForkHandle: handle,
        });
        if (forceStopping()) return handledMessage();
        lane.markTerminal();
        return handledMessage();
      }
      // A recovered turn is still an interactive Slack turn. Reconnect it to the same two native
      // surfaces as a foreground run whenever the Slack SDK supports native streaming. Older SDKs
      // and test clients retain the safe final-only delivery path instead of losing the recovery.
      // Progress starts without waiting for directory hydration: the mutable object is shared
      // with the formatter, so later name resolution applies to subsequent streamed deltas.
      if (typeof client.chatStream === "function" && typeof client.apiCall === "function") {
        const liveDirectory: { map: Map<string, unknown>; maxWords: number } = { map: new Map(), maxWords: 5 };
        Promise.resolve()
          .then(() => directoryResolver(client))
          .then((directory) => {
            if (!directory?.map) return;
            liveDirectory.map = directory.map;
            liveDirectory.maxWords = Math.max(1, Math.min(5, Number(directory.maxWords) || 1));
          })
          .catch(() => {});
        try {
          lane.status = progressFactory?.("stream", client, rec.channelId, rec.threadKey, {
            authorId: rec.authorId,
            teamId,
            isDM: rec.isDM ?? String(rec.channelId).startsWith("D"),
            dir: liveDirectory,
            reactionThreadTs: null, // Queue ownership below starts the running marker.
          }) || null;
        } catch (error) {
          await logEvent("run_recover_progress_unavailable", { slug: rec.slug, error: messageOf(error) }).catch(() => {});
          lane.status = null;
        }
      }
      const status = lane.status;
      status?.onEvent?.({ kind: "engine_note", text: "waiting to resume after gateway restart" });
      const queueError = await acquired;
      if (!delegated && typeof rec.request === "string") request = rec.request;
      if (!forceStopping() || handle.aborted || lane.isTerminal()) await retireControls();
      if (queueError) throw queueError;
      // A stop of this replay saves the person's request for the thread's next message, as a
      // stop of the live turn would have (gateway/stopped-turn-context.ts): only a turn that
      // resumes an existing session is replayed that way.
      if (request) {
        const sessions = await Promise.resolve(getSessionMap(rec.slug) as Promise<Record<string, unknown>>).catch(() => ({} as Record<string, unknown>));
        Object.assign(handle, { projectWork: rec.privateAccess === false, replayStoppedTurn: rec.privateAccess !== true && !rec.questionSubmissionId && Boolean(sessions[rec.threadKey]), stoppedPrompt: request,
          attachments: Array.isArray(rec.attachments) ? rec.attachments : [] } satisfies StoppableWork);
      }
      // Submitting a form authenticates the requester at that instant. A restart (or its queue
      // wait) can outlive that grant, so never replay their answers under stale access rights.
      if (rec.questionSubmissionId) {
        try {
          await assertQuestionAccess(rec, client);
        } catch {
          lane.markTerminal();
          await notice(client, {
            conversationId: rec.channelId,
            threadKey: rec.threadKey,
            text: "The submitted answers were not resumed because the requester no longer has access or access could not be verified.",
          }).catch(() => {});
          return handledMessage();
        }
      }
      if (aborted()) { lane.markTerminal(); return handledMessage(); }
      if (forceStopping()) return handledMessage();
      record(id, { ...rec, id, attempts, recoveryPending: undefined });
      await logEvent("run_recover", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, attempts });
      lane.runningReaction(startRunningReaction(client, rec.channelId, rec.reactionThreadTs || rec.slackThreadTs || rec.threadKey));
      let context = NO_DELEGATED_CONTEXT;
      if (delegated) {
        // The thread became a `/sudo` thread while the request waited across the restart: refused
        // here, with nothing posted in that thread; the run core would refuse it as well.
        if (!rec.voiceExecutionStarted && await isSudoThread(rec.slug, rec.threadKey).catch(() => true)) {
          await reportDelegatedResult(client, rec, { failure: DELEGATED_SUDO_REFUSAL });
          lane.markTerminal();
          return handledMessage();
        }
        const canRun = !rec.voiceExecutionStarted && await canResumeDelegated(client, rec);
        // The thread's earlier messages, as the live run would have had them
        // (gateway/delegated-thread-context.ts), read as the account just re-admitted.
        const requestedAt = new Date(rec.startedAt ?? "").getTime();
        if (canRun && requestedAt > 0) {
          context = await (await import("../gateway/conversations.ts")).conversationService().threadContext(
            { client, userId: rec.authorId, workspaceId: teamId, botUserId: rec.botUserId || "" },
            { channelId: rec.channelId, slug: rec.slug, threadKey: rec.threadKey, cut: { atMs: requestedAt } }).catch(() => NO_DELEGATED_CONTEXT);
        }
        if (aborted()) { lane.markTerminal(); return handledMessage(); }
        if (forceStopping()) return handledMessage();
        if (!canRun || !beginDelegatedExecution(id)) {
          const text = rec.voiceExecutionStarted ? delegated.unknownOutcome : delegated.accessLost;
          await notice(client, { conversationId: rec.channelId, threadKey: rec.threadKey, text });
          await reportDelegatedResult(client, rec, { failure: text });
          lane.markTerminal();
          return handledMessage();
        }
      }
      checkRecoveredReplay(rec);
      return { request: {
        ...foregroundRunFacts(rec.privateAccess, rec.messageTimeMs ?? slackMessageTime(rec.slackMessageTs)),
        channelId: rec.channelId,
        authorId: rec.authorId,
        workspaceId: teamId,
        // A delegated request keeps what the engine was to receive beside what the thread shows.
        text: context.text + (rec.engineText || rec.text),
        ...(context.fallback ? { getFallbackContext: context.fallback } : {}),
        threadKey: rec.threadKey,
        forkSourceSessionId: await recoveryForkSessionId(rec),
        getForkFallbackContext: rec.forkFallback?.sourceThreadTs
          ? (await import("./message-pipeline.js")).forkFallbackContextGetter(client, { channelId: rec.channelId, botUserId: "", fallback: rec.forkFallback })
          : null,
        overrides: rec.runtimeOverrides || null,
        attachments: Array.isArray(rec.attachments) ? rec.attachments : [],
        ...(rec.questionSubmissionId ? { questionSubmissionId: rec.questionSubmissionId,
          verifyQuestionAccess: () => assertQuestionAccess(rec, client) } : {}),
        origin: delegated ? rec.origin : "recovery",
        signal: handle.controller.signal,
        onDelta: status?.onDelta,
        onEvent: status?.onEvent,
        // Match the live Slack launch fingerprint, including the progress-report MCP capability,
        // across the restart boundary.
        progressReport: true,
        onRuntimeResolved: (runtime: Loose) => {
          updateActiveRunRuntime(id, runtime);
          status?.onRuntimeResolved?.(runtime);
        },
      } };
    },

    // `resumed`: the shared lifecycle's one automatic resume after a recoverable process death
    // (gateway/turn-resume.ts) — the same run again, continuing the work or resending the request.
    run: (prepared, _lane, _before, resumed) => runner(resumedTurnRequest(prepared.request, resumed)),

    surface(lane): TurnSurface<Prepared, Answer, void> {
      // The failure notice reached the thread.
      let told = false;
      return {
        client,
        progress: { stop: lane.stopStatus },
        // Every end the lifecycle reaches retires the row, except a failure nobody could be told
        // about: "terminal" means the PERSON saw something. The answer never landed there, so
        // deleting the row would silently drop the turn. It is kept; the attempt cap is the
        // terminal bound, and the next start retries.
        record: { settle: (end) => { if (end === "failed" && !told) lane.keepRow(); else lane.markTerminal(); } },
        // A live message explicitly steered this recovered turn: its successor owns the thread.
        // An explicit stop already told the thread. Neither is a failed restart recovery.
        interruption: () => handle.steered && handle.controller.signal.aborted ? "steered" : handle.aborted ? "stopped" : null,
        interrupted() {},
        // The final sweep interrupted the replay too; the row stays for the next start.
        forcedExit() {},
        // The run refused the turn in words (gateway/turn-refusal.ts): said once, like an answer.
        async refused(refusal) {
          await notice(client, { conversationId: rec.channelId, threadKey: rec.threadKey, text: refusal.message }).catch(() => {});
        },
        // The replay's own audit line beside the lifecycle's `run_error`, and the Activity row.
        failed(error) {
          void logEvent("run_recover_error", { slug: rec.slug, error: messageOf(error) });
          threadOutcome(rec.channelId, rec.slackThreadTs || rec.threadKey, { error: true });
        },
        // No `hold` and no `askHarnessSwitch` (see the head of this file).
        async reportFailure(error) {
          try {
            await postNoticeWithMenu(client, {
              channel: rec.channelId,
              threadKey: rec.threadKey,
              text: `⚠️ I tried to resume your last message after a restart, but it failed: ${messageOf(error).replace(/\.$/, "")}. Send it again and I'll retry.`,
            });
            told = true;
          } catch {
            /* the row is kept instead (record.settle) */
          }
          // A request sent from a direct message is told there too, once the thread itself was told.
          if (told && isDelegatedOrigin(rec.origin)) await reportDelegatedResult(client, rec, { failure: `it failed after a gateway restart: ${messageOf(error)}` });
        },
        end() {},
        // A stopped or steered turn is never resumed. Neither is a turn whose request the row does
        // not carry: a `/compact` passthrough is not a turn to continue, and a delegated request
        // is run at most once (gateway/delegated-turn.ts). Nor is a replay the daemon's next exit
        // killed: its row stays for the next start (the shared step refuses that for every turn).
        resume: {
          eligible: () => !handle.aborted && Boolean(request) && !forceStopping(),
          async notice(text, error, mode) {
            console.warn(`[slack] recovered run died in ${rec.slug} (${messageOf(error)}) — auto-${mode === "continue" ? "resuming" : "retrying"}`);
            await notice(client, { conversationId: rec.channelId, threadKey: rec.threadKey, text });
          },
        },
        recordUsage: usageRecorder,
        async answer(result, _prepared, bankUsage) {
          const status = lane.status;
          if (stopped() || (handle.steered && (result.interrupted || isEmptyResult(result)))) {
            await bankUsage(result);
            lane.markTerminal();
            await lane.stopStatus();
            return handledMessage();
          }
          return {
            saved: slackAnswer({ channelId: rec.channelId, authorId: rec.authorId, slug: rec.slug, isDM: rec.isDM,
              access: delegated ? delegated.answerAccess : rec.questionSubmissionId ? "question" : undefined,
              threadKey: rec.slackThreadTs ?? slackThreadFor(rec.threadKey) ?? "", sessionKey: rec.threadKey,
              identity: slackDeliveryIdentity(rec.workspaceId || slack?.snapshot?.().teamId, slack?.snapshot?.().botUserId),
              preview: status?.answerPreviewStarted, text: String(result.content || ""), footer: footerText(result) }),
            requestId: id,
            options: { signal: handle.controller.signal, cancelled: stopped },
            handle,
            cancelled: stopped,
            defer: () => forceStopping(),
            // The first step after the save. A failure beside a saved answer (here, or in a step
            // after the send) is not a failed replay: saying "it failed, send it again" next to
            // an answer that arrives would make the person run the work twice. Audited, never
            // announced — the rule every turn follows (turn-lifecycle.ts deliverTurn).
            async closeProgress() {
              lane.answerSaved = true;
              if (status?.ownsFinal) return;
              // Reachable: stopStatus swallows a REJECTED stop, not a stop that throws on the call
              // itself (test/durable-delivery.test.js "failed beside its saved answer").
              try {
                await lane.stopStatus();
              } catch (error) {
                await logEvent("run_recover_error", { slug: rec.slug, channel: rec.channelId, threadKey: rec.threadKey, error: messageOf(error), answerSaved: true }).catch(() => {});
                throw error;
              }
            },
            async send() {
              if (status?.ownsFinal) { await status.finalize?.(result); lane.closeStatus(); }
              else await deliver(client, { channel: rec.channelId, threadKey: rec.threadKey, result });
            },
            undelivered() {},
            async delivered() {
              if (delegated) await reportDelegatedResult(client, rec, { result: result as { content?: string } });
              threadOutcome(rec.channelId, rec.slackThreadTs || rec.threadKey, { error: Boolean(runAdmissionRefusalKind(result) || result.engineError) });
            },
            result() {},
            // No follow-up digest record, memory review or loop arming: a replayed answer has
            // never started them, and the row does not keep what they read (the channel's name,
            // the bare request, the transcript's cut-off).
          };
        },
      };
    },
  };
}
