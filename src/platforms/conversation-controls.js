import { assertEngineSelectable } from "../engines/selection.js";
import { runQueue, sessionOwnerKey } from '../gateway/thread-turn-owner.ts';
import { clearSession, getSessionEngine } from '../gateway/sessions.js';
import { setThreadRuntimeOverrides, setThreadEffort } from '../gateway/thread-engine.js';
import { harnessOf, isEngineId, modelBelongsToEngine, effortBelongsToModel, effortsForModel, modelsForEngine } from '../engines/registry.js';
import { harnessLabel, isHarnessId } from '../engines/license-state.js';
import { getDefaultModel, getEngine } from '../config/settings.js';
import { describeLicenseSelection, harnessSelection, licensePicker, resolveLicensePick, selectableHarnesses, selectableLicenses } from '../gateway/license-pool.js';
import { licenseListText, readLicenseChoice } from './license-choice.js';
import { dispatchChatFeature } from '../gateway/chat-feature.ts';
import { COMMANDS } from '../gateway/commands.ts';
import { sessionSelection } from '../gateway/session-selection.ts';
import { sessionCommandReplyText } from './command-replies.ts';
import { stopSessionLoops } from './session-controls.ts';
import { harnessSwitchChoices } from './harness-switch-choice.ts';
import { cancelPendingQuestions } from '../gateway/questions.js';
import { forgetStoppedTurn, rememberStoppedWork } from '../gateway/stopped-turn-context.ts';

// How a saved /model reply starts. The native pickers that drive /model and then /effort read it
// to tell a saved selection from a refusal, so the wording lives in one place.
export const SESSION_RUNTIME_SAVED = 'Session harness:';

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
        rememberStoppedWork(stopped?.active, { channelId: message.conversationId, slug, sessionKey, stoppedBy: message.userId });
        stopped?.active.controller?.abort();
        // An unanswered question form of this session is cancelled with its work, here and only
        // here, as Slack's lane does at the same step: from now on its card answers "already
        // submitted or cancelled". The cancel is durable and synchronous; replacing each card
        // with "Questions cancelled" (the chat system's settleQuestions) is best effort.
        const questions = cancelPendingQuestions({ channelId: message.conversationId, threadKey: sessionKey });
        if (questions.length) void Promise.resolve().then(() => settleQuestions?.(questions)).catch(() => {});
        return { work: Boolean(stopped), questions: questions.length > 0 };
      },
      async reset() {
        // Bump before waiting as well as after: a late engine result must not resurrect it.
        await clearSession(slug, sessionKey);
        await runQueue.waitForIdle(key);
        await clearSession(slug, sessionKey);
        // A cleared session starts fresh: the request its stop interrupted is not replayed.
        forgetStoppedTurn(slug, sessionKey);
      },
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
        handle.aborted = true;
        handle.controller?.abort();
        aborted += 1;
      }
      return aborted;
    },
    steer({ conversationId, sessionKey, authorId }) {
      const state = steerState(conversationId, sessionKey, authorId);
      if (state !== 'own') return state;
      const stopped = runQueue.abort(sessionOwnerKey(conversationId, sessionKey));
      stopped?.active.controller?.abort(STEERED);
      return 'steered';
    },
    // `picked` is the license step a native picker already ran for the harness its /model names
    // ({ license: "any" | id, also: [ids] }); typed text has no such step.
    async command({ message, sessionKey, slug, meta, authorIsAdmin, reply, pendingForSession = null, cancelPendingForSession = null, settleQuestions = null, picked = null }) {
      // Reaction target text is content, never a second user's administrative command.
      const reactionStop = message.trigger === 'reaction' && message.reactionAction === 'stop';
      if (message.trigger === 'reaction' && !reactionStop) return false;
      // The commands declared once in the registry (gateway/commands.ts): /stop, /cancel, /clear,
      // /status and /context. This path hands over the session's lane and words the answers.
      const invocation = reactionStop ? { name: 'stop', arg: '' } : COMMANDS.parse(message.text, 'platform-ingest');
      if (invocation) {
        return COMMANDS.dispatch(invocation, { intake: 'platform-ingest', channelId: message.conversationId, slug, sessionKey,
          actor: message.userId, isAdmin: Boolean(authorIsAdmin), meta,
          lane: sessionLane({ message, sessionKey, slug, pendingForSession, cancelPendingForSession, settleQuestions }) },
        async (described) => { const text = sessionCommandReplyText(described); if (text) await reply(text); });
      }
      const match = /^\/(help|model|license|effort|harnesses)(?:\s+(.*))?$/is.exec(message.text.trim());
      if (!match) return false;
      const [, name, raw = ''] = match;
      const command = name.toLowerCase();
      const arg = raw.trim();
      if (command === 'harnesses') {
        return dispatchChatFeature({ kind: 'harnesses', arg, meta, slug, channelId: meta.channelId || message.conversationId,
          actor: message.userId, source: 'chat-command', isAdmin: Boolean(authorIsAdmin) }, reply);
      }
      const key = keyFor(message, sessionKey);
      const pending = await pendingForSession?.({ conversationId: message.conversationId, sessionKey }) || { count: 0, authors: [] };
      const respond = async (text) => { await reply(text); return true; };
      {
        if (command === 'help') return await respond('Commands: /help, /home, /pending, /dashboard, /call, /status, /tasks, /context, /compact, /loop [stop], /stop (or /cancel), /clear, /model [harness] [model|default], /license [any|name[, name…]|default], /effort [level|default], /harnesses [all|entry[, entry…]] (what this conversation may run on; admins change it). In a group chat, quote the message or bot reply to control its session and include the bot mention. A new unquoted group message starts a new session.');
        const { rawEngine, rawModel, rawEffort, rawPool, engine, inheritedPool, pool, model, effort, compatibleModel, described } = await sessionSelection(slug, sessionKey, meta);
        const expected = { engine: rawEngine, model: rawModel, effort: rawEffort };
        const harness = harnessOf(engine);
        const admit = async (selectedEngine) => assertEngineSelectable(selectedEngine, { channelId: meta.channelId || message.conversationId, meta });
        const busy = 'Wait for this session’s work to finish, or stop it, before changing its runtime.';
        const jobCount = runQueue.count(key) + pending.count;
        // The license step exists only when this harness has several licenses usable here.
        const picker = licensePicker({ harness, meta, engine, pool });
        const nothingToChoose = `${harnessLabel(harness)} has a single license here, so there is nothing to choose.`;
        const licenseList = `${harnessLabel(harness)} licenses here: ${licenseListText(picker.licenses)}.`;
        if (!arg) {
          if (command === 'model') return await respond(`Harness: ${described()}; model: ${model || 'engine default'}. Harnesses: ${selectableHarnesses(meta).map(id => `${harnessLabel(id)} (${id})`).join(', ')}. Models: ${modelsForEngine(engine).map((item) => item.value).join(', ')}.${picker.show ? ' Licenses: /license.' : ''}`);
          if (command === 'license') return await respond(picker.show
            ? `License selection: ${described()}. ${licenseList} Use /license any, /license <name, id or number>[, <more to move to when it fails>…], or /license default. When a license cannot answer, the turn moves to the next one.`
            : `License selection: ${described()}. ${nothingToChoose}`);
          return await respond(`Effort: ${effort || 'engine default'}. Available: ${effortsForModel(engine, model).join(', ')}.`);
        }
        if (jobCount || runQueue.isClearing(key)) return await respond(busy);
        if (command === 'effort') {
          const selected = arg === 'default' ? '' : arg.toLowerCase();
          if (!effortBelongsToModel(selected, engine, model)) return await respond(`Choose an effort from: ${effortsForModel(engine, model).join(', ')}, default.`);
          await setThreadEffort(slug, sessionKey, selected);
          return await respond(`Session effort: ${selected || 'inherited default'}.`);
        }
        const stillIdle = async () => {
          const currentPending = await pendingForSession?.({ conversationId: message.conversationId, sessionKey });
          return !(runQueue.count(key) || runQueue.isClearing(key) || currentPending?.count);
        };
        if (command === 'license') {
          // `default` drops the session's pin: it follows the conversation again. Anything else
          // names licenses of the harness the session is on.
          const clearing = arg.toLowerCase() === 'default';
          let next = { engine: '', licensePool: '' };
          if (!clearing) {
            if (!picker.show) return await respond(nothingToChoose);
            const choice = readLicenseChoice(arg, picker.licenses);
            if (choice.error) return await respond(`${choice.error} ${licenseList}`);
            try { next = resolveLicensePick({ harness, meta, license: choice.license, also: choice.also }); } catch (error) { return await respond(error.message); }
            try { await admit(next.engine); } catch (error) { return await respond(error.message); }
          }
          // Without a pin the session keeps the engine its live session was born under, else the
          // conversation's (resolveThreadEngine's order below the pin).
          const minted = clearing ? await getSessionEngine(slug, sessionKey).catch(() => '') : '';
          const runs = next.engine || (isEngineId(minted) ? minted : isEngineId(meta.engine) ? meta.engine : getEngine());
          if (!await stillIdle()) return await respond(busy);
          // Model and effort stay only while they still belong to the license that will run.
          const keptModel = rawModel && modelBelongsToEngine(rawModel, runs) ? rawModel : '';
          const actualModel = compatibleModel([keptModel, meta.model, getDefaultModel(runs)], runs);
          const keptEffort = rawEffort && effortBelongsToModel(rawEffort, runs, actualModel) ? rawEffort : '';
          try { setThreadRuntimeOverrides(slug, sessionKey, { engine: next.engine, model: keptModel, effort: keptEffort, licensePool: next.licensePool }, { expected }); }
          catch (error) { return await respond(error.message); }
          return await respond(clearing ? `Session license: inherited default (${described(runs, inheritedPool)}).` : `Session license: ${described(next.engine, next.licensePool)}.`);
        }
        const parts = arg.split(/\s+/);
        // No harness word: the session stays on its selection and only the model changes. A harness
        // word is a bare harness pick: the conversation's own licenses for it, or — where the
        // conversation runs on the other harness — the harness's own license with its other
        // sign-ins to move to, because a typed word is never asked which license. A license id
        // pins that one license.
        let selected = { engine, licensePool: describeLicenseSelection({ engine, pool }).pool };
        if (isHarnessId(parts[0])) {
          const wanted = parts.shift();
          if (!selectableLicenses(wanted, meta).length) {
            // No license of that harness can run here. Its own sign-in says why when it is the reason.
            try { await admit(wanted); } catch (error) { return await respond(error.message); }
            return await respond(`${harnessLabel(wanted)} has no license this conversation can use.`);
          }
          // A session somebody already pinned to a usable license of that harness keeps it: the
          // harness word names where it already is, not a request to trade its license for the
          // conversation's default one.
          const keepsPin = !picked && rawEngine && harnessOf(rawEngine) === wanted && selectableLicenses(wanted, meta).includes(rawEngine);
          try { selected = picked ? resolveLicensePick({ harness: wanted, meta, license: picked.license, also: picked.also }) : keepsPin ? { engine: rawEngine, licensePool: describeLicenseSelection({ engine: rawEngine, pool: rawPool }).pool } : harnessSelection(wanted, meta, { noLicenseStep: true }); }
          catch (error) { return await respond(error.message); }
        } else if (isEngineId(parts[0])) selected = { engine: parts.shift(), licensePool: '' };
        const selectedEngine = selected.engine;
        const selectedModel = parts.join(' ') === 'default' ? '' : parts.join(' ');
        if (parts.length > 1 || !modelBelongsToEngine(selectedModel, selectedEngine)) return await respond('Use /model [harness] [model|default] with a model belonging to that harness.');
        try { await admit(selectedEngine); } catch (error) { return await respond(error.message); }
        if (!await stillIdle()) return await respond(busy);
        const actualModel = compatibleModel([selectedModel, meta.model, getDefaultModel(selectedEngine)], selectedEngine);
        const selectedEffort = selectedEngine === engine && effortBelongsToModel(rawEffort, selectedEngine, actualModel) ? rawEffort : '';
        try { setThreadRuntimeOverrides(slug, sessionKey, { engine: selectedEngine, model: selectedModel, effort: selectedEffort, licensePool: selected.licensePool }, { expected }); }
        catch (error) { return await respond(error.message); }
        return await respond(`${SESSION_RUNTIME_SAVED} ${described(selectedEngine, selected.licensePool)}; model: ${selectedModel || 'inherited default'}.`);
      }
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
        return await work(controller.signal, fields => { Object.assign(handle, fields); });
      } finally { runQueue.release(key, handle); }
    },
  };
  return controls;
}
