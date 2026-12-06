// Slack's part of the busy-thread choice. The card, its three answers and the decision (who may
// answer, what Added to queue / Steer Conversation / Cancel Request do) are the shared ones in
// ../platforms/queue-choice.ts, the same on every chat system: a message sent to a working thread is
// queued automatically and gets queuedCard drawn by Slack's renderer of the card model, whose
// buttons (`cgui:queue.*`) reach the decision through the card action router (./ui-actions.ts).
//
// What stays here is what only Slack has: its lane of waiting messages (the shared run queue, the
// durable choice record that names a waiting run, the warm-session interrupt a steer uses), the
// card's posting and retirement, the signed thread_choice links, and the buttons of cards posted
// before 0.7.3 (`cg_busy_thread_*`), which reach the same decision.
import { runQueue } from "./message-lifecycle.js";
import { pooledBusy, interruptPooled } from "../engines/session-pool.js";
import { retireApprovalLinkTokens } from "../gateway/approval-link-tokens.js";
import { approvalLinkBase, approvalLinksMessage, buildApprovalLinks } from "../web/approval-links.js";
import { slackAdapter } from "../platforms/slack.js";
import { postPrivately } from "../platforms/notify.js";
import { getChannelEntry, getChannelMeta, isAdmin } from "../config/store.js";
import { isAuthorized } from "../gateway/modes.js";
import { listConversationMemberIds } from "./members.js";
import { logEvent } from "../util/logger.js";
import { finishActiveRun, getPendingRunChoice, listPendingRunChoices, prioritizeActiveRun } from "../gateway/active-runs.js";
import {
  BUSY_THREAD_CHOICE_KIND, BUSY_THREAD_CHOICES, QUEUE_SETTLED_TITLE, answerQueueChoice, busyThreadChoices, closesByDeleting,
  createBusyThreadChoiceStore, isQueueAction, queueActionOf, queueChoiceResult, queueChoiceTaken, queueRef, queuedCard,
  setThreadChoiceApplier, stillQueuedCard,
} from "../platforms/queue-choice.ts";
import { uiNotice } from "../platforms/ui-intent.ts";
import { applySlackCardResult, slackClickEnvelope } from "./ui-actions.ts";
import { renderUiBlocks, renderUiNoticeBlocks } from "./ui-render.ts";

// The buttons of cards posted before 0.7.3; new cards carry `cgui:queue.*` (./ui-render.ts).
export const BUSY_THREAD_STEER_ACTION = "cg_busy_thread_steer";
export const BUSY_THREAD_QUEUE_ACTION = "cg_busy_thread_queue";
export const BUSY_THREAD_CANCEL_ACTION = "cg_busy_thread_cancel";
// The store, the record kind and the answers as words are the shared module's.
export { BUSY_THREAD_CHOICES, BUSY_THREAD_CHOICE_KIND, busyThreadChoices, createBusyThreadChoiceStore };
const kindOf = (record) => record?.kind || BUSY_THREAD_CHOICE_KIND;

// ── Slack's lane of waiting messages ────────────────────────────────────────────────────────────
// A waiting Slack message is a run queued in the shared run queue behind the thread's active run,
// named on its card by its durable choice record (`run:<record id>`).
export const RUN_CHOICE_LANE = "run";
const LANES = new Set([RUN_CHOICE_LANE]);
const queuedRecord = (eventId) => {
  const record = getPendingRunChoice(String(eventId || ""));
  return record && kindOf(record) === BUSY_THREAD_CHOICE_KIND && record.queuedRunId ? record : null;
};
const slackQueueStore = {
  queuedEvent({ eventId }) {
    const record = queuedRecord(eventId);
    if (!record) return null;
    return { kind: RUN_CHOICE_LANE, eventId, status: runQueue.isQueued(record.runKey, record.queuedRunId) ? "queued" : "started",
      conversationId: record.channelId || record.event?.channel || "", sessionKey: record.runKey,
      authorId: record.authorId || record.event?.user || "", targetRunId: record.targetRunId || "" };
  },
  cancelQueuedEvent({ eventId }) {
    const record = queuedRecord(eventId);
    if (!record) return false;
    const changed = runQueue.cancelQueued(record.runKey, record.queuedRunId);
    if (changed) finishActiveRun(record.queuedRunId);
    return changed;
  },
  // The waiting runs ahead of this one, oldest first; null once it is no longer waiting.
  queuedAhead({ eventId }) {
    const record = queuedRecord(eventId);
    if (!record || !runQueue.isQueued(record.runKey, record.queuedRunId)) return null;
    const { queued } = runQueue.snapshot(record.runKey);
    const index = queued.findIndex((item) => item.requestId === record.queuedRunId);
    return index < 0 ? null : queued.slice(0, index).map((item) => ({ authorId: item.authorId }));
  },
  prioritizeQueuedEvent({ eventId }) {
    const record = queuedRecord(eventId);
    if (!record) return false;
    const changed = runQueue.prioritizeQueued(record.runKey, record.queuedRunId);
    if (changed) prioritizeActiveRun(record.queuedRunId);
    return changed;
  },
  // A settled card's record and every unused link for it die with it.
  settleQueuedEvent({ eventId }) {
    busyThreadChoices.discard(eventId);
    try { retireApprovalLinkTokens(eventId); } catch { /* best-effort */ }
  },
  // A Slack steer moves the message to the front whoever else is waiting (Slack's behaviour).
  othersAheadKeepPlace: false,
};
// The lane for one answer given through `client`. `answeredTs` is the shared card the answer was
// given on, which the answering surface repaints itself; when the answer came from anywhere else (a
// private "still queued" copy, the admin API without a stored card), settling also retires the
// shared card the record names, so it never keeps live buttons for a settled message.
function slackQueueStoreFor(client, answeredTs = "") {
  return {
    ...slackQueueStore,
    async settleQueuedEvent(event, { text = "", close = false } = {}) {
      const record = getPendingRunChoice(String(event?.eventId || ""));
      slackQueueStore.settleQueuedEvent(event);
      const shared = record && kindOf(record) === BUSY_THREAD_CHOICE_KIND ? record.choiceMessageTs || "" : "";
      const channel = record?.channelId || record?.event?.channel || "";
      if (!shared || shared === answeredTs || !channel || !client?.chat) return;
      if (close && closesByDeleting(slackAdapter.id)) await client.chat.delete?.({ channel, ts: shared }).catch(() => {});
      else await client.chat.update?.({ channel, ts: shared, ...renderUiNoticeBlocks(uiNotice(QUEUE_SETTLED_TITLE, text)) }).catch(() => {});
    },
  };
}
const slackQueueConversation = {
  // Synchronous, like every lane's: the run inspected is the run a steer interrupts.
  steerState(_conversationId, key, authorId, target) {
    if (runQueue.isClearing(key)) return "clearing";
    const active = runQueue.activeHandle(key);
    if (!active) return "idle";
    // A newer run took over since the card was posted: it is not the one the sender meant.
    if (target?.targetRunId && active.runId !== target.targetRunId) return "changed";
    return active.authorId && active.authorId !== authorId ? "other-author" : "own";
  },
  steer({ sessionKey: key, authorId, target }) {
    const outcome = steerActiveRun(runQueue, key, { expectedRunId: target?.targetRunId || "", requesterAuthorId: authorId,
      interruptWarm: () => pooledBusy(key) && interruptPooled(key) });
    return outcome === "interrupted" || outcome === "aborted" ? "steered" : outcome;
  },
};
export const slackQueuePort = Object.freeze({ lanes: LANES, store: slackQueueStore, conversation: slackQueueConversation, auditEvent: "slack_queue_choice" });
const slackQueuePortFor = (client, answeredTs = "") => Object.freeze({ ...slackQueuePort, store: slackQueueStoreFor(client, answeredTs) });
const slackMembership = (client) => async (conversationId, userId) => (await listConversationMemberIds(client, conversationId)).includes(userId);

// What a Slack click on a queued-message card hands the router: this lane, and Slack's live
// membership check (an admin answering another person's card must be in the conversation). Any
// other action goes to `next`.
export function slackQueueTransport(next = () => ({})) {
  return (action, envelope, client) => (isQueueAction(action)
    ? { queue: slackQueuePortFor(client, envelope?.ephemeral ? "" : envelope?.messageTs), isMember: slackMembership(client) }
    : next(action, envelope, client));
}

// The original Slack event remains the execution identity. An admin click only resolves the
// waiting decision; it never lends the admin's personal connections or runtime permissions.
export async function takeSlackRunChoice(store, id, userId, channelId, client) {
  const outcome = store.take(id, userId, channelId);
  if (outcome.ok || outcome.reason !== "owner" || !await isAdmin(userId)) return outcome;
  try {
    const record = getPendingRunChoice(id);
    if (!channelId || record?.event?.channel !== channelId) return { ok: false, reason: "channel" };
    const entry = await getChannelEntry(channelId);
    if (!entry) return { ok: false, reason: "access" };
    const meta = await getChannelMeta(entry.slug);
    const members = await listConversationMemberIds(client, channelId);
    // Membership lookup is asynchronous: rank is checked again immediately before claiming.
    const admin = await isAdmin(userId);
    if (!admin || !members.includes(userId) || !isAuthorized(meta, userId, Boolean(entry.isDM), { isAdminUser: admin })) return { ok: false, reason: "access" };
    return store.takeAsAdmin(id);
  } catch {
    return { ok: false, reason: "access" };
  }
}

export function auditRunChoiceAdmin(record, responderId, choiceId, choice) {
  if (!responderId || responderId === record.event?.user) return;
  return logEvent("run_choice_admin_action", { channel: record.channelId,
    author: responderId, requesterId: record.event?.user, choiceId, kind: kindOf(record), choice });
}

// The same three answers as signed, single-use links, delivered privately to the person whose
// message is waiting. Same rationale as the approval card's links (src/web/approval-links.js): a
// surface without working buttons has no other way to answer, and automation cannot click. The
// card's own ownership rule ("only the sender of THAT message may choose") is preserved by
// construction — the links are minted for, and delivered only to, that sender.
export async function deliverBusyThreadChoiceLinks(client, choiceId, { channelId, threadTs = "", userId, queued = false } = {}) {
  try {
    const baseUrl = approvalLinkBase({ capabilities: slackAdapter.capabilities, requester: userId });
    if (!baseUrl || !client || !userId) return [];
    const links = buildApprovalLinks({
      baseUrl,
      id: choiceId,
      kind: "thread_choice",
      requester: userId,
      choices: [
        { action: "steer", scope: "", label: "Steer Conversation" },
        ...(!queued ? [{ action: "queue", scope: "", label: "Add to Queue" }] : []),
        { action: "cancel", scope: "", label: "Cancel Request" },
      ],
    });
    if (!links.length) return [];
    await postPrivately(client, {
      conversationId: channelId,
      threadKey: threadTs,
      userId,
      text: approvalLinksMessage({ toolName: "This thread is already running", links, expiresAt: links[0].expiresAt }),
    });
    return links;
  } catch {
    return []; // the buttons still work
  }
}

// A click on a card posted before 0.7.3 (`cg_busy_thread_*`, the record's id as its value). A card
// of a queued message reaches the shared decision exactly as a `cgui:queue.*` click does; a record
// from before queued cards (ask first, never run) keeps its own path until it expires.
export async function handleBusyThreadChoice({ ack, body, action, client, respond }, { processMessage }) {
  await ack();
  const userId = body?.user?.id || "";
  const channel = body?.channel?.id || body?.container?.channel_id || "";
  const threadTs = body?.message?.thread_ts || "";
  const choice = action?.action_id === BUSY_THREAD_STEER_ACTION
    ? "steer"
    : action?.action_id === BUSY_THREAD_QUEUE_ACTION
      ? "queue"
      : action?.action_id === BUSY_THREAD_CANCEL_ACTION
        ? "cancel"
        : "";
  if (!choice) return { ok: false, reason: "action" };

  const choiceId = String(action?.value || "");
  const envelope = slackClickEnvelope(body);
  if (envelope && queuedRecord(choiceId)) {
    const answer = await answerQueueChoice({ action: queueActionOf(choice), data: { q: RUN_CHOICE_LANE, e: choiceId },
      conversationId: envelope.channel, actorId: envelope.userId, ...slackQueuePortFor(client, envelope.ephemeral ? "" : envelope.messageTs),
      isMember: slackMembership(client) });
    await applySlackCardResult(client, envelope, queueChoiceResult(answer, { platform: slackAdapter.id, event: { kind: RUN_CHOICE_LANE, eventId: choiceId } }), { respond });
    return queueChoiceSummary(answer, choice);
  }
  const outcome = await takeSlackRunChoice(busyThreadChoices, choiceId, userId, channel, client);
  if (!outcome.ok) {
    const text = outcome.reason === "owner"
      ? "This choice belongs to the person who sent that message."
      : outcome.reason === "access"
        ? "Only a current organization admin with access to this conversation can answer another person's choice."
      : outcome.reason === "claimed"
        ? "This message choice is already being handled."
        : "This choice has already been used, stopped, or expired. Send the message again if it still needs attention.";
    if (channel && userId) {
      await client.chat.postEphemeral({
        channel,
        user: userId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text,
      }).catch(() => {});
    }
    return outcome;
  }

  const messageTs = body?.message?.ts || outcome.record?.choiceMessageTs || "";
  return applyBusyThreadChoice({ choiceId, record: outcome.record, choice, client, channel, messageTs, processMessage, responderId: userId });
}

const queueChoiceSummary = (answer, choice) => {
  const taken = queueChoiceTaken(answer);
  return { ok: taken, choice, accepted: taken, cancelled: answer.outcome === "cancelled", ...(answer.denied ? { reason: "denied" } : {}) };
};

// A claimed choice, applied for the admin approvals API and the signed thread_choice links (through
// the shared applyThreadChoice) and for a pre-0.7.3 card's click. A queued message's choice is the
// shared decision, its authority already established by the caller (the admin session, or the link
// minted for the sender); a record from before queued cards re-enters the pipeline with the exact
// stored event (steer/queue) or drops it (cancel). Whoever calls this has already claimed the card
// through the store (take / takeAsAdmin), which is what makes a double resolution impossible.
export async function applyBusyThreadChoice({ choiceId, record, choice, client, channel = "", messageTs = "", processMessage, responderId = "", decidedBy = "" }) {
  if (record.queuedRunId) {
    return applyQueuedMessageChoice({ choiceId, record, choice, client, channel, messageTs, actorId: responderId || decidedBy });
  }
  // The card is being answered, so every unused LINK for it dies with it — whichever surface
  // answered (a button, the admin API, or one of the links themselves).
  try {
    retireApprovalLinkTokens(choiceId);
  } catch {
    /* best-effort: a choice must never fail because the link ledger is unavailable */
  }
  // Cancel never re-enters the pipeline: the pending message is dropped durably (so no restart or
  // stale click can resurrect it) and the run in progress is deliberately left untouched.
  if (choice === "cancel") {
    busyThreadChoices.discard(choiceId);
    await auditRunChoiceAdmin(record, responderId, choiceId, choice);
    if (client?.chat?.update && channel && messageTs) {
      await client.chat.update({
        channel,
        ts: messageTs,
        text: "🚫 Request cancelled — your new message was dropped. The run already in progress is still going.",
        blocks: [],
      }).catch(() => {});
    }
    return { ok: true, choice, cancelled: true };
  }

  let accepted = false;
  try {
    await processMessage(record.event, client, {
      ...(record.options || {}),
      busyChoice: choice,
      busyChoiceId: choiceId,
      onBusyChoiceAccepted: ({ runId, rec }) => {
        accepted = busyThreadChoices.accept(choiceId, runId, rec);
        if (accepted) void auditRunChoiceAdmin(record, responderId, choiceId, choice);
        if (accepted && client?.chat?.delete && channel && messageTs) {
          // The user's follow-up already remains visible in Slack. Once its choice is accepted,
          // remove the temporary bot card instead of turning it into a second persistent message.
          client.chat.delete({ channel, ts: messageTs }).catch(() => {});
        }
        return accepted;
      },
    });
    return { ok: true, choice, accepted };
  } finally {
    busyThreadChoices.release(choiceId);
  }
}

setThreadChoiceApplier(applyBusyThreadChoice);

// Cards posted before 0.7.3 stay clickable while their message waits; remove in the release after 0.7.3.
export function registerBusyThreadChoiceActions(app, processMessage) {
  const handler = (payload) => handleBusyThreadChoice(payload, { processMessage });
  app.action(BUSY_THREAD_STEER_ACTION, handler);
  app.action(BUSY_THREAD_QUEUE_ACTION, handler);
  app.action(BUSY_THREAD_CANCEL_ACTION, handler);
}

// Warm Claude sessions support an in-protocol interrupt. Cold Claude turns and Codex runs do not,
// but both receive the active handle's AbortSignal, so aborting that process is the engine-neutral
// steering fallback. Do not set `aborted`: that flag means an explicit stop and would discard the
// accepted successor instead of handing the thread to it.
export function steerActiveRun(runQueue, runKey, { expectedRunId = "", requesterAuthorId = "", interruptWarm = () => false } = {}) {
  const active = runQueue.activeHandle(runKey);
  if (!active) return "idle";
  if (expectedRunId && active.runId !== expectedRunId) return "changed";
  if (requesterAuthorId && active.authorId && active.authorId !== requesterAuthorId) return "other-author";
  active.steered = true;
  // Steering intentionally abandons this exact run. Terminalize it before signalling the
  // in-memory process so a daemon crash in the handoff window cannot replay already-attempted
  // work alongside the durable successor.
  if (active.runId) finishActiveRun(active.runId);
  if (interruptWarm()) return "interrupted";
  active.controller?.abort();
  return "aborted";
}

// The card of a message that is ALREADY queued: the shared queuedCard, drawn by Slack's renderer.
export async function postQueuedMessageControls(client, { event, runKey, runId, targetRunId, threadTs }) {
  let id;
  try {
    id = busyThreadChoices.create({ event, runKey, queuedRunId: runId, targetRunId });
    const card = await client.chat.postMessage({
      channel: event.channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...renderUiBlocks(queuedCard(runQueue.count(runKey) - 1, queueRef({ kind: RUN_CHOICE_LANE, eventId: id }))),
    });
    // Stop may have retired the record during the Slack write. Do not resurrect its controls.
    if (!busyThreadChoices.noteCard(id, card.ts) || !runQueue.isQueued(runKey, runId)) {
      busyThreadChoices.discard(id);
      await client.chat.delete?.({ channel: event.channel, ts: card.ts }).catch(() => {});
    } else {
      await deliverBusyThreadChoiceLinks(client, id, { channelId: event.channel, threadTs, userId: event.user, queued: true });
    }
  } catch {
    if (id) busyThreadChoices.discard(id);
  }
}

// Stop already removed these durable records. Use that snapshot to retire their cards rather
// than looking them up again after cancellation, when the records can no longer be found.
export async function retireCancelledMessageControls(records, client) {
  await Promise.all(records.filter((record) => kindOf(record) === BUSY_THREAD_CHOICE_KIND).map(async (record) => {
    busyThreadChoices.discard(record.id);
    try { retireApprovalLinkTokens(record.id); } catch { /* best-effort */ }
    if (!record.choiceMessageTs) return;
    try {
      await client?.chat?.update?.({ channel: record.channelId, ts: record.choiceMessageTs,
        text: "🛑 Message cancelled — this request was discarded by stop.", blocks: [] });
    } catch { /* State is already terminal even when Slack is unavailable. */ }
  }));
}

export async function retireQueuedMessageControls(runId, client) {
  const records = listPendingRunChoices().filter((record) => record.queuedRunId === runId);
  for (const record of records) {
    busyThreadChoices.discard(record.id);
    try { retireApprovalLinkTokens(record.id); } catch { /* best-effort */ }
    if (record.choiceMessageTs) {
      await client?.chat?.delete?.({ channel: record.channelId, ts: record.choiceMessageTs }).catch(() => {});
    }
  }
}

// A queued message's choice decided outside a click (the admin approvals API, a signed link, whose
// authority the caller established): the shared decision, then the stored card shows its outcome.
async function applyQueuedMessageChoice({ choiceId, record, choice, client, channel, messageTs, actorId }) {
  try {
    const event = { kind: RUN_CHOICE_LANE, eventId: choiceId };
    const where = channel || record.channelId || "";
    // The card repainted below is the answered one; settling retires the record's card otherwise.
    const answer = await answerQueueChoice({ action: queueActionOf(choice), data: { q: RUN_CHOICE_LANE, e: choiceId },
      conversationId: record.channelId || channel, actorId, ...slackQueuePortFor(client, where ? messageTs : ""), preauthorized: true });
    if (where && messageTs) {
      const result = queueChoiceResult(answer, { platform: slackAdapter.id, event });
      if (result.remove) await client?.chat?.delete?.({ channel: where, ts: messageTs }).catch(() => {});
      else if (client?.chat?.update) {
        await client.chat.update({ channel: where, ts: messageTs, ...(answer.final
          ? renderUiNoticeBlocks(uiNotice(result.replace.title, result.replace.text))
          : renderUiBlocks(stillQueuedCard(answer.text, queueRef(event)))) }).catch(() => {});
      }
    }
    return queueChoiceSummary(answer, choice);
  } finally {
    busyThreadChoices.release(choiceId);
  }
}
