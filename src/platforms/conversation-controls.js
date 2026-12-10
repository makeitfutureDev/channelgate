import { runQueue, sessionOwnerKey } from '../gateway/thread-turn-owner.ts';
import { claimStop } from '../gateway/thread-turn-queue.ts';
import { clearSession } from '../gateway/sessions.js';
import { COMMANDS } from '../gateway/commands.ts';
import { sessionCommandReplyText } from './command-replies.ts';
import { stopSessionLoops } from './session-controls.ts';
import { harnessSwitchChoices } from './harness-switch-choice.ts';
import { cancelPendingQuestions } from '../gateway/questions.js';
import { forgetStoppedTurn, rememberStoppedWork } from '../gateway/stopped-turn-context.ts';

// How a saved /model reply starts (its wording lives with the other answers, command-replies.ts).
export { SESSION_RUNTIME_SAVED } from './command-replies.ts';

// The abort reason of a turn interrupted so the same author's queued message can run next. A stop
// says "Stopped."; a steered turn says why it ended instead, and its successor is already queued.
export const STEERED = Object.freeze({ code: 'steered' });
export const wasSteered = signal => signal?.aborted === true && signal.reason === STEERED;

export function createConversationControls() {
  const keyFor = (message, sessionKey) => sessionOwnerKey(message.conversationId, sessionKey);
  // The live work of one session, as far as steering needs to know: nothing running, only the
  // requester's own work, or someone else's (which a steer never interrupts).
  const steerState = (conversationId, sessionKey, authorId) => {
    const key = sessionOwnerKey(conversationId, sessionKey);
    if (runQueue.isClearing(key)) return 'clearing';
    const handles = runQueue.handles(key);
    if (!handles.length) return 'idle';
    return handles.every(handle => handle.authorId === authorId) ? 'own' : 'other-author';
  };
  // One session's work as the registry's commands (gateway/commands.ts) reach it. Slack's rule
  // (stopRunsInChannel): any participant the conversation admits — the `isAuthorized()` gate
  // ingest ran before any command — may stop or clear the session's running and queued work.
  const sessionLane = ({ message, sessionKey, slug, pendingForSession, cancelPendingForSession, settleQuestions }) => {
    const key = keyFor(message, sessionKey);
    const scope = { conversationId: message.conversationId, sessionKey };
    return {
      async workCount() { return runQueue.count(key) + ((await pendingForSession?.(scope))?.count || 0); },
      isClearing: () => runQueue.isClearing(key),
      beginClear: () => runQueue.beginClear(key),
      endClear: () => runQueue.endClear(key),
      async cancelWaiting() {
        const cancelled = await cancelPendingForSession?.(scope);
        // A message waiting on its harness-switch card is this session's work too: its card
        // answers "already used, stopped, or expired" from here on.
        const waiting = harnessSwitchChoices.discardSession(message.conversationId, sessionKey);
        return Boolean(cancelled?.cancelled || waiting);
      },
      stopLoops: () => stopSessionLoops(message.conversationId, sessionKey),
      abort() {
        const stopped = runQueue.abort(key);
        // What the stopped turn was asked is carried into the session's next message, as on
        // Slack (gateway/stopped-turn-context.ts). Saved before the engine is interrupted.
        // `active` is null when the running request had already finished and only work waiting
        // behind it was stopped (thread-turn-queue.ts `finished`).
        if (stopped?.active) rememberStoppedWork(stopped.active, { channelId: message.conversationId, slug, sessionKey, stoppedBy: message.userId });
        stopped?.active?.controller?.abort();
        // `finished`: the running request's answer was already going out (thread-turn-queue.ts
        // claimStop); it is not stopped, and the reply says so instead of "stopped".
        const work = Boolean(stopped?.active || stopped?.queued.length);
        // An unanswered question form of this session is cancelled with its work, here and only
        // here, as Slack's lane does at the same step: from now on its card answers "already
        // submitted or cancelled". The cancel is durable and synchronous; replacing each card
        // with "Questions cancelled" (the chat system's settleQuestions) is best effort.
        const questions = cancelPendingQuestions({ channelId: message.conversationId, threadKey: sessionKey });
        if (questions.length) void Promise.resolve().then(() => settleQuestions?.(questions)).catch(() => {});
        return { work, questions: questions.length > 0, finished: Boolean(stopped?.finished) };
      },
      async reset() {
        // Bump before waiting as well as after: a late engine result must not resurrect it.
        await clearSession(slug, sessionKey);
        await runQueue.waitForIdle(key);
        await clearSession(slug, sessionKey);
        // A cleared session starts fresh: the request its stop interrupted is not replayed.
        forgetStoppedTurn(slug, sessionKey);
      },
      work: () => controls.sessionWork(message.conversationId, sessionKey),
      async waiting() { return (await pendingForSession?.(scope)) || { count: 0, authors: [] }; },
      // `/loop stop`: the pending ticks, and a tick in the lane; a person's request keeps running.
      stopLoopTicks: () => stopSessionLoops(message.conversationId, sessionKey, controls),
    };
  };
  const controls = {
    // Synchronous on purpose: a caller checks, reorders its durable queue and steers with no await
    // in between, so the run it inspected is the run it interrupts.
    steerState,
    // What runs or waits in one session right now (author and kind of each), for the pending-work view.
    sessionWork(conversationId, sessionKey) {
      const key = sessionOwnerKey(conversationId, sessionKey);
      return { active: runQueue.handles(key).map(handle => ({ author: handle.authorId, kind: handle.kind || 'turn' })), clearing: runQueue.isClearing(key) };
    },
    // Abort only one kind of work in a session (a loop tick for `/loop stop`), never a person's turn.
    // A waiting tick is marked so it never starts; a running one is interrupted through its signal.
    abortKind(conversationId, sessionKey, kind) {
      let aborted = 0;
      for (const handle of runQueue.handles(sessionOwnerKey(conversationId, sessionKey))) {
        if (handle.kind !== kind) continue;
        if (claimStop(handle) !== "stopped") continue;
        handle.controller?.abort();
        aborted += 1;
      }
      return aborted;
    },
    steer({ conversationId, sessionKey, authorId }) {
      const state = steerState(conversationId, sessionKey, authorId);
      if (state !== 'own') return state;
      const stopped = runQueue.abort(sessionOwnerKey(conversationId, sessionKey));
      stopped?.active?.controller?.abort(STEERED);
      return 'steered';
    },
    // `picked` is the license step a native picker already ran for the harness its /model names
    // ({ license: "any" | id, also: [ids] }); typed text has no such step.
    // `replyWithMenu()`: post this session's reply menu with the sentence that names its buttons
    // (`/menu`); without it the reply says the connection cannot show one.
    // `deletion`: what `/delete` reaches for this message (gateway/delete-command.ts).
    async command({ message, sessionKey, slug, meta, authorIsAdmin, reply, replyWithMenu = null, deletion = null, pendingForSession = null, cancelPendingForSession = null, settleQuestions = null, picked = null }) {
      // Reaction target text is content, never a second user's administrative command.
      const reactionStop = message.trigger === 'reaction' && message.reactionAction === 'stop';
      if (message.trigger === 'reaction' && !reactionStop) return false;
      // Every typed command of the registry (gateway/commands.ts) the shared ingest serves: this
      // path hands over the session's lane and words the answers (command-replies.ts). Text the
      // registry does not answer (`/loop 5m <task>`, `/compact` on a harness that compacts
      // natively) returns false and carries on as an ordinary message.
      const invocation = reactionStop ? { name: 'stop', arg: '' } : COMMANDS.parse(message.text, 'platform-ingest');
      if (!invocation) return false;
      return COMMANDS.dispatch(invocation, { intake: 'platform-ingest', channelId: message.conversationId, slug, sessionKey,
        actor: message.userId, isAdmin: Boolean(authorIsAdmin), meta, picked, deletion,
        lane: sessionLane({ message, sessionKey, slug, pendingForSession, cancelPendingForSession, settleQuestions }) },
      async (described) => {
        if (described.kind === 'menu' && replyWithMenu) { await replyWithMenu(); return; }
        const text = sessionCommandReplyText(described);
        if (text) await reply(text);
      });
    },
    // A message-stage command of the registry (`/clean [off|message]`), read from what a person
    // typed after the message's own directives. Null: the text does not start with one, or it
    // was answered (`answered`); otherwise `text` is the request this message runs.
    async messageCommand({ message, sessionKey, slug, meta, authorIsAdmin, reply }) {
      if (message.trigger === 'reaction') return null;
      const invocation = COMMANDS.readMessage(message.text, 'platform-ingest');
      if (!invocation) return null;
      const answered = await COMMANDS.dispatchMessage(invocation, { intake: 'platform-ingest', channelId: message.conversationId, slug, sessionKey,
        actor: message.userId, isAdmin: Boolean(authorIsAdmin), meta, withAttachments: message.attachments.length > 0 },
      async (described) => { const text = sessionCommandReplyText(described); if (text) await reply(text); });
      return { answered, text: invocation.arg };
    },
    // `kind` labels the work ('turn' for a person's request, 'loop' for a scheduled loop tick).
    // `stoppable`: what a stop of this work saves for the session's next message (the fields of
    // gateway/stopped-turn-context.ts StoppableWork). `work` may refine it once it knows more.
    async execute({ message, sessionKey, queued, work, requestId = "", origin = "", durable = Boolean(requestId), kind = 'turn', recovery = false, stoppable = /** @type {object | null} */ (null) }) {
      const key = keyFor(message, sessionKey);
      if (runQueue.isClearing(key)) { await queued('This session is being cleared; send the message again after it finishes.'); return { skipped: 'clearing' }; }
      const controller = new AbortController();
      // `recovery`: the one re-run of a request a restart interrupted. It reclaims its own
      // receipt instead of being refused as a duplicate; a receipt the person stopped still refuses.
      const handle = { authorId: message.userId, controller, runId: requestId, durable, origin, kind, recovery,
        channelId: message.conversationId, threadKey: message.threadKey || sessionKey, aborted: false, ...(stoppable || {}) };
      const position = runQueue.count(key);
      const acquired = runQueue.acquire(key, handle).then(() => null, error => error);
      try {
        if (position && runQueue.handles(key).includes(handle)) await queued(`Queued in this session (position ${position}).`);
        const error = await acquired;
        if (error?.name === 'DuplicateTurnRequest') return { skipped: 'duplicate' };
        if (error?.name === 'RunQueueFull') { await queued(error.message); return { skipped: 'queue-full' }; }
        if (error) throw error;
        if (handle.aborted || controller.signal.aborted) { await queued('Cancelled before starting.'); return { skipped: 'cancelled' }; }
        // `handle`: the work's own queue handle, which its answer's delivery claims
        // (thread-turn-queue.ts claimFinish) so a stop and the answer can never both win.
        return await work(controller.signal, fields => { Object.assign(handle, fields); }, handle);
      } finally { runQueue.release(key, handle); }
    },
  };
  return controls;
}
