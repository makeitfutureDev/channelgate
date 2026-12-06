import { engineLabel } from "../engines/registry.js";
import { acceptPendingRunChoice } from "../gateway/active-runs.js";
import { isHarnessSwitchAction } from "../platforms/harness-switch-choice.ts";
import { createBusyThreadChoiceStore, takeSlackRunChoice, auditRunChoiceAdmin } from "./busy-thread-choice.js";
import { listConversationMemberIds } from "./members.js";

// Slack's part of "ask before switching harness" (Settings → engineFallbackMode = "ask"). The card,
// its durable record, who may answer and what an answer does are the shared decision in
// ../platforms/harness-switch-choice.ts, the same on every chat system: the message pipeline posts
// harnessSwitchCard with Slack's renderer, and its buttons (`cgui:harness.switch` /
// `cgui:harness.retry`) reach that decision through the card action router (./ui-actions.ts).
//
// What stays here is the one thing only Slack can do: the REPLAY of the waiting message. A click
// re-enters the message pipeline with the ORIGINAL Slack event (same message, same attachments, same
// thread) on the harness the person chose; "Switch" also makes the thread continue on that harness
// (the pipeline writes the same per-thread pin the `claude` / `codex` directive sets), "Try again"
// re-runs it where it failed.
export const SLACK_HARNESS_RERUN_BUSY = "This choice is already being handled.";
const inFlight = new Set();

// The transport hook (`rerunTurn`) of one click. It answers once the pipeline has ACCEPTED the
// message: the waiting record is then replaced by the turn's own durable row in one step
// (acceptPendingRunChoice), so a restart either finds the card still waiting or the turn accepted,
// never neither. `{ accepted: false }` when the pipeline answered the message without running it
// (a refused harness pick, a closed gate: it says why in the thread); a throw leaves the card as it
// is for another click (a second click while the first is being handled, a pipeline failure).
export function slackHarnessRerun({ processMessage, client, pending = inFlight }) {
  return ({ choiceId, replay, choice }) => {
    const event = replay?.event;
    if (!event?.channel || !event?.user) throw new Error("This message cannot be run again.");
    if (pending.has(choiceId)) throw new Error(SLACK_HARNESS_RERUN_BUSY);
    pending.add(choiceId);
    return new Promise((resolve, reject) => {
      let answered = false;
      const answer = (settle) => { if (!answered) { answered = true; settle(); } };
      Promise.resolve().then(() => processMessage(event, client, {
        ...(replay.options || {}),
        engineChoice: choice.engine,
        engineChoiceSwitch: choice.switch === true,
        engineChoiceId: choiceId,
        onEngineChoiceAccepted: ({ runId, rec }) => {
          const accepted = acceptPendingRunChoice(choiceId, runId, rec);
          if (accepted) answer(() => resolve({ accepted: true }));
          return accepted;
        },
      })).then(() => answer(() => resolve({ accepted: false })), (error) => answer(() => reject(error)))
        .finally(() => pending.delete(choiceId));
    });
  };
}

// What a Slack click on a harness-switch card hands the router: the replay above, and Slack's live
// membership check (an admin answering another person's choice must be in the conversation).
export function slackHarnessTransport(processMessage) {
  return (action, _envelope, client) => (isHarnessSwitchAction(action) ? {
    rerunTurn: slackHarnessRerun({ processMessage, client }),
    isMember: async (conversationId, userId) => (await listConversationMemberIds(client, conversationId)).includes(userId),
  } : {});
}

// ── Cards posted before the shared card (0.7.2 and earlier) ─────────────────────────────────────
// Their buttons (`cg_engine_switch` / `cg_engine_retry`) name a record of kind `engine_switch` in the
// busy-thread store. Both expire 15 minutes after the card was posted, so these handlers only serve
// the cards still in flight across the upgrade; remove them in the release after 0.7.3.
export const ENGINE_SWITCH_ACTION = "cg_engine_switch";
export const ENGINE_RETRY_ACTION = "cg_engine_retry";
export const ENGINE_SWITCH_CHOICE_KIND = "engine_switch";

export function createEngineSwitchChoiceStore(options = {}) {
  return createBusyThreadChoiceStore({ ttlMs: 15 * 60 * 1000, ...options, kind: ENGINE_SWITCH_CHOICE_KIND });
}
export const engineSwitchChoices = createEngineSwitchChoiceStore();

export async function handleEngineSwitchChoice({ ack, body, action, client }, { processMessage }) {
  await ack();
  const userId = body?.user?.id || "";
  const channel = body?.channel?.id || body?.container?.channel_id || "";
  const threadTs = body?.message?.thread_ts || "";
  const choice = action?.action_id === ENGINE_SWITCH_ACTION ? "switch" : action?.action_id === ENGINE_RETRY_ACTION ? "retry" : "";
  if (!choice) return { ok: false, reason: "action" };

  const choiceId = String(action?.value || "");
  const outcome = await takeSlackRunChoice(engineSwitchChoices, choiceId, userId, channel, client);
  if (!outcome.ok) {
    const text = outcome.reason === "owner"
      ? "This choice belongs to the person who sent that message."
      : outcome.reason === "access"
        ? "Only a current organization admin with access to this conversation can answer another person's choice."
      : outcome.reason === "claimed"
        ? SLACK_HARNESS_RERUN_BUSY
        : "This choice has already been used, stopped, or expired. Send the message again if it still needs attention.";
    if (channel && userId) {
      await client.chat.postEphemeral({ channel, user: userId, ...(threadTs ? { thread_ts: threadTs } : {}), text }).catch(() => {});
    }
    return outcome;
  }

  const ask = outcome.record.ask || {};
  // "Switch" runs on the other harness and pins the thread to it; "Try again" re-runs where it failed.
  const engine = choice === "switch" ? ask.otherEngine : ask.failedEngine;
  const messageTs = body?.message?.ts;
  if (channel && messageTs) {
    await client.chat.update({
      channel,
      ts: messageTs,
      text: choice === "switch" ? `↪️ Switching this thread to ${engineLabel(engine)}…` : `🔁 Trying ${engineLabel(engine)} again…`,
      blocks: [],
    }).catch(() => {});
  }

  let accepted = false;
  try {
    await processMessage(outcome.record.event, client, {
      ...(outcome.record.options || {}),
      engineChoice: engine,
      engineChoiceSwitch: choice === "switch",
      engineChoiceId: choiceId,
      onEngineChoiceAccepted: ({ runId, rec }) => {
        accepted = engineSwitchChoices.accept(choiceId, runId, rec);
        if (accepted) void auditRunChoiceAdmin(outcome.record, userId, choiceId, choice);
        // The original message stays visible in Slack; once the choice is accepted the card has
        // done its job — remove it instead of leaving a second persistent bot message.
        if (accepted && channel && messageTs) client.chat.delete({ channel, ts: messageTs }).catch(() => {});
        return accepted;
      },
    });
    return { ok: true, choice, engine, accepted };
  } finally {
    engineSwitchChoices.release(choiceId);
  }
}

export function registerEngineSwitchChoiceActions(app, processMessage) {
  const handler = (payload) => handleEngineSwitchChoice(payload, { processMessage });
  app.action(ENGINE_SWITCH_ACTION, handler);
  app.action(ENGINE_RETRY_ACTION, handler);
}
