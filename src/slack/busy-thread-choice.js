// Slack's part of the busy-thread choice. The card, its three answers and the decision (who may
// answer, what Added to queue / Steer Conversation / Cancel Request do) are the shared ones in
// ../platforms/queue-choice.ts, the same on every chat system: a message sent to a working thread is
// queued automatically and gets queuedCard drawn by Slack's renderer of the card model, whose
// buttons (`cgui:queue.*`) reach the decision through the card action router (./ui-actions.ts).
//
// What stays here is what only Slack has: its lane of waiting messages (the shared run queue, the
// durable choice record that names a waiting run, the warm-session interrupt a steer uses), the
// card's posting and retirement, the signed thread_choice links, and the buttons of cards posted
// before 0.7.3 (`cg_busy_thread_*`), which reach the same decision. A record from before queued
// cards (0.7.0: "ask first", the message never ran) re-enters nothing: it answers that it expired.
import { canMergeQueuedRun, mergeQueuedRun } from "../gateway/queued-run-merge.ts";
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
  createBusyThreadChoiceStore, isQueueAction, isQueuedMessageChoice, queueActionOf, queueChoiceResult, queueChoiceTaken, queueRef, queuedCard,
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
  return record && kindOf(record) === BUSY_THREAD_CHOICE_KIND && isQueuedMessageChoice(record) ? record : null;
};
// What a click, a link or the admin API meets on a record that is gone or was never a queued
// message's: the record and every unused link for it are dropped, and nothing runs.
export const BUSY_THREAD_EXPIRED_TEXT = "This choice has already been used, stopped, or expired. Send the message again if it still needs attention.";
function retireExpiredChoice(choiceId) {
  const record = getPendingRunChoice(String(choiceId || ""));
  if (!record || kindOf(record) !== BUSY_THREAD_CHOICE_KIND || isQueuedMessageChoice(record)) return void busyThreadChoices.release(choiceId);
  busyThreadChoices.discard(choiceId);
  try { retireApprovalLinkTokens(choiceId); } catch { /* best-effort */ }
}
const slackQueueStore = {
  queuedEvent({ eventId }) {
    const record = queuedRecord(eventId);
    if (!record) return null;
    return { kind: RUN_CHOICE_LANE, eventId, status: runQueue.isQueued(record.runKey, record.queuedRunId) ? "queued" : "started",
      conversationId: record.channelId || record.event?.channel || "", sessionKey: record.runKey,
      authorId: record.authorId || record.event?.user || "", targetRunId: record.targetRunId || "" };
  },
  canMergeQueuedEvent({ eventId }) {
    const record = queuedRecord(eventId);
    return Boolean(record && canMergeQueuedRun(record.runKey, record.queuedRunId));
  },
  mergeQueuedEvent({ eventId }) {
    const record = queuedRecord(eventId);
    return Boolean(record && mergeQueuedRun(record.runKey, record.queuedRunId));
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

// Steer and Cancel as signed, single-use links, delivered privately to the person whose
// message is waiting. Same rationale as the approval card's links (src/web/approval-links.js): a
// surface without working buttons has no other way to answer, and automation cannot click. The
// card's own ownership rule ("only the sender of THAT message may choose") is preserved by
// construction — the links are minted for, and delivered only to, that sender.
export async function deliverBusyThreadChoiceLinks(client, choiceId, { channelId, threadTs = "", userId, merge = false } = {}) {
  try {
    const baseUrl = approvalLinkBase({ capabilities: slackAdapter.capabilities, requester: userId });
    if (!baseUrl || !client || !userId) return [];
    const links = buildApprovalLinks({
      baseUrl,
      id: choiceId,
      kind: "thread_choice",
      requester: userId,
      // Added to queue needs no link: the message is already queued.
      choices: [
        ...(merge ? [{ action: "merge", scope: "", label: "Merge to previous queue" }] : []),
        { action: "steer", scope: "", label: "Steer Conversation" },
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
// of a queued message reaches the shared decision exactly as a `cgui:queue.*` click does; any other
// record (gone, or one from before queued cards) answers that it expired and re-enters nothing.
export async function handleBusyThreadChoice({ ack, body, action, client, respond }) {
  await ack();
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
  if (!envelope) return { ok: false, reason: "owner" };
  if (queuedRecord(choiceId)) {
    const answer = await answerQueueChoice({ action: queueActionOf(choice), data: { q: RUN_CHOICE_LANE, e: choiceId },
      conversationId: envelope.channel, actorId: envelope.userId, ...slackQueuePortFor(client, envelope.ephemeral ? "" : envelope.messageTs),
      isMember: slackMembership(client) });
    await applySlackCardResult(client, envelope, queueChoiceResult(answer, { platform: slackAdapter.id, event: { kind: RUN_CHOICE_LANE, eventId: choiceId } }), { respond });
    return queueChoiceSummary(answer, choice);
  }
  retireExpiredChoice(choiceId);
  await client.chat.postEphemeral({
    channel: envelope.channel,
    user: envelope.userId,
    ...(envelope.threadTs ? { thread_ts: envelope.threadTs } : {}),
    text: BUSY_THREAD_EXPIRED_TEXT,
  }).catch(() => {});
  return { ok: false, reason: "expired" };
}

// `final`, `outcome` and `text` are the shared answer's own: a caller that is not the card itself (a
// signed link, the admin API) tells "kept waiting" (not final) from "no longer waiting" (final,
// `not-queued`) by them, and words the result with the answer's sentence.
const queueChoiceSummary = (answer, choice) => {
  const taken = queueChoiceTaken(answer);
  return { ok: taken, choice, accepted: taken, cancelled: answer.outcome === "cancelled", final: answer.final === true,
    outcome: String(answer.outcome || ""), text: String(answer.text || ""), ...(answer.denied ? { reason: "denied" } : {}) };
};

// A claimed choice, applied for the admin approvals API and the signed thread_choice links (through
// the shared applyThreadChoice): a queued message's choice is the shared decision, its authority
// already established by the caller (the admin session, or the link minted for the sender). Any
// other record answers `expired` and is dropped with its links. Whoever calls this has already
// claimed the card through the store (takeAsAdmin), which is what makes a double resolution impossible.
export async function applyBusyThreadChoice({ choiceId, record, choice, client, channel = "", messageTs = "", responderId = "", decidedBy = "" }) {
  if (isQueuedMessageChoice(record)) {
    return applyQueuedMessageChoice({ choiceId, record, choice, client, channel, messageTs, actorId: responderId || decidedBy });
  }
  retireExpiredChoice(choiceId);
  return { ok: false, choice, expired: true };
}

setThreadChoiceApplier(applyBusyThreadChoice);

// Cards posted before 0.7.3 stay clickable while their message waits; remove in the release after 0.7.3.
export function registerBusyThreadChoiceActions(app) {
  const handler = (payload) => handleBusyThreadChoice(payload);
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
    const merge = canMergeQueuedRun(runKey, runId);
    const card = await client.chat.postMessage({
      channel: event.channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...renderUiBlocks(queuedCard(runQueue.count(runKey) - 1, queueRef({ kind: RUN_CHOICE_LANE, eventId: id }), { merge })),
    });
    // Stop may have retired the record during the Slack write. Do not resurrect its controls.
    if (!busyThreadChoices.noteCard(id, card.ts) || !runQueue.isQueued(runKey, runId)) {
      busyThreadChoices.discard(id);
      await client.chat.delete?.({ channel: event.channel, ts: card.ts }).catch(() => {});
    } else {
      await deliverBusyThreadChoiceLinks(client, id, { channelId: event.channel, threadTs, userId: event.user, merge });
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
          : renderUiBlocks(stillQueuedCard(answer.text, queueRef(event), answer.merge === true))) }).catch(() => {});
      }
    }
    return queueChoiceSummary(answer, choice);
  } finally {
    busyThreadChoices.release(choiceId);
  }
}
