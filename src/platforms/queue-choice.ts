// The busy-thread choice on every chat system: a message that has to wait behind running work in its
// session is already queued and runs on its own; one card (queuedCard, drawn by each chat system's
// renderer of the card model) offers Slack's three answers: Added to queue (closes the card, changes
// nothing), Steer Conversation and Cancel Request. This module is the card and the platform-neutral
// decision every chat system shares (answerQueueChoice); each chat system only posts the card, hands
// the decision its queued-message intake (a "lane": Teams' and Google Chat's durable inbox rows,
// Slack's waiting run) and shows the answer.
//
// The card carries no authority. Its data names one waiting row (a closed lane word plus the row's
// id); every click re-reads that row and checks it is still waiting, that it belongs to the clicked
// conversation (taken from the surface's verified envelope, never the card data), and that the
// clicker sent it, or is a current admin the conversation admits who is a live member of it now.
// Because the row IS the record, the buttons keep working across a restart.
//
// Slack's waiting runs also have a durable "choice" record (active_runs, kind busy_thread): the
// store below. It is shared because the admin Approvals page and the signed thread_choice links
// resolve the same records; the chat system that owns them registers how a choice is applied
// (setThreadChoiceApplier).
import { randomUUID } from "node:crypto";
import { getChannelEntry, getChannelMeta, isAdmin } from "../config/store.js";
import { isAuthorized } from "../gateway/modes.js";
import { acceptPendingRunChoice, clearPendingRunChoice, getPendingRunChoice, listPendingRunChoices, recordPendingRunChoice } from "../gateway/active-runs.js";
import { logEvent } from "../util/logger.js";
import { liveConnector } from "./live.js";
import { conversationGuestIds } from "./member-roster.ts";
import { platformSupports } from "./registry.js";
import { uiActionButton, uiCard, uiNotice, type UiCard } from "./ui-intent.ts";
import type { CardActionResult } from "../gateway/card-actions.ts";

export const QUEUE_QUEUE_ACTION = "queue.queue";
export const QUEUE_MERGE_ACTION = "queue.merge";
export const QUEUE_STEER_ACTION = "queue.steer";
export const QUEUE_CANCEL_ACTION = "queue.cancel";
// The card's three answers, in Slack's button order.
export const QUEUE_ACTIONS: readonly string[] = Object.freeze([QUEUE_QUEUE_ACTION, QUEUE_MERGE_ACTION, QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION]);
export const isQueueAction = (action: unknown): boolean => QUEUE_ACTIONS.includes(action as string);
// The same answers as words: what the admin approvals API and the signed thread_choice links accept.
export const BUSY_THREAD_CHOICES = ["steer", "queue", "merge", "cancel"];
export type QueueChoice = "steer" | "queue" | "merge" | "cancel";
const CHOICE_OF: Record<string, QueueChoice> = { [QUEUE_MERGE_ACTION]: "merge", [QUEUE_QUEUE_ACTION]: "queue", [QUEUE_STEER_ACTION]: "steer", [QUEUE_CANCEL_ACTION]: "cancel" };
export const queueChoiceOf = (action: unknown): QueueChoice | "" => CHOICE_OF[action as string] || "";
export const queueActionOf = (choice: unknown): string => Object.keys(CHOICE_OF).find((action) => CHOICE_OF[action] === choice) || "";

export const QUEUE_EVENT_ID = /^[A-Za-z0-9:_.=+/-]{1,512}$/;
export const QUEUE_DONE_TEXT = "This message has already started, finished or been cancelled.";
export const QUEUE_STARTED_TEXT = "▶️ Your queued message has started.";
export const queuedNoticeText = (position: number) => `Queued in this session (position ${position}).`;
export const queuedCardTitle = (position: number) => `⏳ Your message is queued (position ${position}).`;
export const QUEUED_CARD_LINE = "I’ll pick it up automatically — no action needed. “Added to queue” closes this card. You can also steer the conversation or cancel this queued message while it waits.";
export const STILL_QUEUED_TITLE = "⏳ Your message is still queued.";
// What a card closed by Added to queue reads as, where closing it leaves a message behind.
export const QUEUE_ADDED_TEXT = "Added to queue — it runs automatically when the work ahead of it finishes.";
export const QUEUE_SETTLED_TITLE = "Queued message";
const QUEUE_BUTTONS = Object.freeze([
  { action: QUEUE_QUEUE_ACTION, label: "Added to queue", style: "primary" as const },
  { action: QUEUE_MERGE_ACTION, label: "Merge to previous queue" },
  { action: QUEUE_STEER_ACTION, label: "Steer Conversation" },
  // Cancel discards ONLY the waiting message. The turn already running keeps going — stopping that
  // is what `stop` is for.
  { action: QUEUE_CANCEL_ACTION, label: "Cancel Request", style: "danger" as const },
]);
// The two answers a private link may take (src/platforms/ui-plan.ts): Added to queue needs none.
export const QUEUE_LINK_ACTIONS: readonly string[] = Object.freeze([QUEUE_MERGE_ACTION, QUEUE_STEER_ACTION, QUEUE_CANCEL_ACTION]);

// ── The card's reference to its waiting row ────────────────────────────────────────────────────
// `lane:eventId` names the row. A card's ref (ui-intent.ts) and a card link's id are closed to
// [A-Za-z0-9._:-], so an id outside it (a Google Chat message name has slashes) travels base64url
// encoded under the lane word with `.b64`.
const CARD_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ENCODED = ".b64";
export const QUEUE_REF = /^[a-z]{1,16}(?:\.b64)?:[A-Za-z0-9:_.=+/-]{1,512}$/;
export interface QueuedEventRef { kind: string; eventId: string }

/** The ref a card or a link names this waiting row by, or undefined when none fits. */
export function queueRef(event: QueuedEventRef): string | undefined {
  const raw = `${event.kind}:${event.eventId}`;
  if (CARD_REF.test(raw)) return raw;
  const encoded = `${event.kind}${ENCODED}:${Buffer.from(String(event.eventId)).toString("base64url")}`;
  return CARD_REF.test(encoded) ? encoded : undefined;
}

/** The waiting row a ref (or a raw `lane:eventId`) names, or null. */
export function parseQueueRef(ref: unknown): QueuedEventRef | null {
  if (typeof ref !== "string") return null;
  const split = ref.indexOf(":");
  if (split < 1) return null;
  const kind = ref.slice(0, split), id = ref.slice(split + 1);
  if (!kind.endsWith(ENCODED)) return { kind, eventId: id };
  return { kind: kind.slice(0, -ENCODED.length), eventId: Buffer.from(id, "base64url").toString("utf8") };
}

const buttons = (acknowledge: boolean, merge: boolean) => QUEUE_BUTTONS.filter((item) => (acknowledge || item.action !== QUEUE_QUEUE_ACTION) && (merge || item.action !== QUEUE_MERGE_ACTION))
  .map((item) => uiActionButton(item));

/** The queued-message card: Slack's wording and buttons, on every chat system. `acknowledge: false` leaves Added to queue out (the link rung). */
export function queuedCard(position: number, ref?: string, { acknowledge = true, merge = false }: { acknowledge?: boolean; merge?: boolean } = {}): UiCard {
  const title = queuedCardTitle(position);
  return uiCard({ ...(ref ? { ref } : {}), title, text: `${title} ${QUEUED_CARD_LINE}`, body: [{ kind: "text", md: QUEUED_CARD_LINE }], actions: buttons(acknowledge, merge) });
}

/** The sender's answer while the message still waits: why, and the three buttons again. */
export function stillQueuedCard(text: string, ref?: string, merge = false): UiCard {
  return uiCard({ ...(ref ? { ref } : {}), title: STILL_QUEUED_TITLE, text, body: [{ kind: "text", md: text }], actions: buttons(true, merge) });
}

// ── Who may answer ─────────────────────────────────────────────────────────────────────────────
// Whether a person is a live member of the conversation right now.
export type ConversationMember = (conversationId: string, userId: string) => Promise<boolean>;

/** Live membership read from the conversation's own roster (./member-roster.ts); null where the chat system cannot list one. */
export function rosterMembership(platform: string, connector?: unknown): ConversationMember | null {
  if (!platform || !platformSupports(platform, "memberRoster")) return null;
  return async (conversationId, userId) => {
    const ids = await conversationGuestIds(conversationId, [userId], { platform, connector: (connector ?? liveConnector(platform)) as never });
    return ids.includes(userId);
  };
}

interface QueuedTarget { status?: string; conversationId: string; sessionKey?: string; authorId?: string; [key: string]: unknown }
type Authority = { ok: true; admin: boolean } | { ok: false; reason: "conversation" | "owner" | "access" };

// The sender, or a current organization admin the conversation admits who is a live member of it
// (their rank read again after the membership lookup). A roster that cannot be read refuses.
async function authority({ conversationId, actorId, isMember }: { conversationId: string; actorId: string; isMember?: ConversationMember | null },
  target: QueuedTarget): Promise<Authority> {
  if (target.conversationId !== conversationId) return { ok: false, reason: "conversation" };
  if (actorId && actorId === target.authorId) return { ok: true, admin: false };
  if (!actorId || !await isAdmin(actorId)) return { ok: false, reason: "owner" };
  const entry = await getChannelEntry(conversationId);
  const meta = entry ? await getChannelMeta(entry.slug) : null;
  if (!meta) return { ok: false, reason: "access" };
  if (typeof isMember !== "function" || !await isMember(conversationId, actorId).catch(() => false) || !await isAdmin(actorId)) {
    return { ok: false, reason: "access" };
  }
  if (!isAuthorized(meta, actorId, Boolean(entry.isDM), { isAdminUser: true })) return { ok: false, reason: "access" };
  return { ok: true, admin: true };
}

// ── The decision ───────────────────────────────────────────────────────────────────────────────
// A lane's operations on its waiting rows (platforms/queued-events.js for the durable inboxes).
export interface QueueLaneStore {
  queuedEvent?: (event: QueuedEventRef) => QueuedTarget | null;
  canMergeQueuedEvent?: (event: QueuedEventRef) => boolean;
  mergeQueuedEvent?: (event: QueuedEventRef) => boolean;
  cancelQueuedEvent: (event: QueuedEventRef) => boolean;
  queuedAhead: (event: QueuedEventRef) => { authorId?: string }[] | null;
  prioritizeQueuedEvent: (event: QueuedEventRef) => boolean;
  // Told once a row's card is settled, with the card's outcome line and whether Added to queue closed
  // it (Slack retires its choice record and its links, and the shared card when the answer came from
  // somewhere else, such as a private "still queued" copy). Best effort: it never fails the answer.
  settleQueuedEvent?: (event: QueuedEventRef, settled: { text: string; close: boolean }) => void | Promise<void>;
  // A steer waits while another person's message is queued ahead of this one (Teams and Google
  // Chat). Slack's lane says false: there a steer moves the message to the front of the queue
  // whoever is waiting, as it always has. Default true.
  othersAheadKeepPlace?: boolean;
}
export interface QueueLaneConversation {
  // "idle" | "own" | "other-author" | "clearing" | "changed" (the run the card was posted behind is gone)
  steerState: (conversationId: string, sessionKey: string, authorId: string, target?: QueuedTarget) => string;
  steer: (args: { conversationId: string; sessionKey: string; authorId: string; target?: QueuedTarget }) => string;
}
export interface QueueChoiceAnswer {
  text: string;
  // The card's question is settled: the shared card should lose its buttons.
  final: boolean;
  merge?: boolean;
  // The clicker may not answer it at all.
  denied?: boolean;
  // Added to queue: the card closes (deleted where that leaves nothing behind).
  close?: boolean;
  // What happened, as the audit row says it.
  outcome: string;
}
export const QUEUE_OWNER_TEXT = "This choice belongs to the person who sent that message.";
const QUEUE_ACCESS_TEXT = "Only a current organization admin with access to this conversation can answer another person's choice.";
const QUEUE_ELSEWHERE_TEXT = "This control belongs to a different conversation.";
export const QUEUE_CANCELLED_TEXT = "🚫 Queued message cancelled. The run already in progress is still going.";
export const QUEUE_STEERING_TEXT = "↪️ Steering — interrupting the current run to pick up your queued message next…";
const QUEUE_PRIORITIZED_TEXT = "↪️ Moved to the front of this session's queue. It starts as soon as a slot is free.";
const QUEUE_KEPT_TEXT = "⏳ The active run changed or belongs to another person. Your message remains queued and will run automatically.";
const QUEUE_CLEARING_TEXT = "This session is being cleared. Your message stays queued.";
const QUEUE_AHEAD_TEXT = "Another person's message is waiting ahead of this one, so it keeps its place. It still runs automatically.";

/**
 * One answer → { text, final, denied, close }. `store` and `conversation` are the lane's operations
 * (the transport's queued-message intake and its live session lanes); `isMember` the conversation's
 * live membership (an admin answering another person's card must be a member). `preauthorized`: the
 * caller has already established admin authority (the admin approvals API's session), so only the
 * row's own state decides.
 */
export async function answerQueueChoice({ action, data, conversationId, actorId, lanes, store, conversation, auditEvent, isMember = null, preauthorized = false }: {
  action: string; data: { q?: unknown; e?: unknown } | null | undefined; conversationId: string; actorId: string; lanes: ReadonlySet<string>;
  store: QueueLaneStore; conversation: QueueLaneConversation; auditEvent: string; isMember?: ConversationMember | null; preauthorized?: boolean;
}): Promise<QueueChoiceAnswer> {
  const choice = queueChoiceOf(action);
  const kind = data?.q, eventId = data?.e;
  if (!choice || typeof kind !== "string" || !lanes.has(kind) || typeof eventId !== "string" || !QUEUE_EVENT_ID.test(eventId)) throw new Error("Invalid queue control.");
  const event = { kind, eventId };
  // A lane whose settling is synchronous answers in the same step (no extra turn of the event loop).
  const settled = (text: string, outcome: string, extra: Partial<QueueChoiceAnswer> = {}): QueueChoiceAnswer | Promise<QueueChoiceAnswer> => {
    const answer: QueueChoiceAnswer = { text, final: true, outcome, ...extra };
    let pending: void | Promise<void> = undefined;
    try { pending = store.settleQueuedEvent?.(event, { text, close: extra.close === true }); } catch { /* best effort */ }
    return pending instanceof Promise ? pending.catch(() => {}).then(() => answer) : answer;
  };
  const target = store.queuedEvent?.(event);
  if (!target || target.status !== "queued") return settled(QUEUE_DONE_TEXT, "not-queued");
  // A preauthorized answer is an admin's only when someone other than the sender gave it (a signed
  // link is spent by the sender it was minted for).
  const allowed: Authority = preauthorized ? { ok: true, admin: actorId !== target.authorId } : await authority({ conversationId, actorId, isMember }, target);
  if (!allowed.ok) {
    return { text: allowed.reason === "owner" ? QUEUE_OWNER_TEXT : allowed.reason === "access" ? QUEUE_ACCESS_TEXT : QUEUE_ELSEWHERE_TEXT,
      final: false, denied: true, outcome: "denied" };
  }
  const audit = (outcome: string) => logEvent(auditEvent, { channel: target.conversationId, author: actorId,
    requesterId: target.authorId, choice, outcome, admin: allowed.admin });
  const waiting = (text: string, outcome: string): QueueChoiceAnswer => ({ text, final: false, outcome, merge: store.canMergeQueuedEvent?.(event) === true });
  const sessionKey = String(target.sessionKey || ""), authorId = String(target.authorId || "");
  if (choice === "queue") {
    // An acknowledgement of a message already queued: the queue and its durable row stay exactly as
    // they are, and only the card closes. Read again after the authority check's awaits.
    const now = store.queuedEvent?.(event);
    if (!now || now.status !== "queued") { await audit("not-queued"); return settled(QUEUE_DONE_TEXT, "not-queued"); }
    await audit("acknowledged");
    return settled(QUEUE_ADDED_TEXT, "acknowledged", { close: true });
  }
  if (choice === "merge") {
    // The lane rechecks adjacency, author and waiting state synchronously with its commit.
    const merged = store.mergeQueuedEvent?.(event) === true;
    if (!merged) {
      const now = store.queuedEvent?.(event);
      if (!now || now.status !== "queued") { await audit("not-queued"); return settled(QUEUE_DONE_TEXT, "not-queued"); }
      await audit("merge-unavailable");
      return waiting("There is no compatible previous queued message from you to merge into. Your message stays queued.", "merge-unavailable");
    }
    // Retire controls before yielding: consuming the source wakes its runner, which also retires
    // controls on exit. This keeps the merge confirmation visible instead of deleting it there.
    const answer = settled("Merged into your previous queued request. It will run as one message when its turn comes.", "merged");
    await audit("merged");
    return answer;
  }
  if (choice === "cancel") {
    // Re-read inside the same synchronous step as the write: a row that started meanwhile is
    // not "queued" any more and the update changes nothing.
    const cancelled = store.cancelQueuedEvent(event);
    await audit(cancelled ? "cancelled" : "not-queued");
    return settled(cancelled ? QUEUE_CANCELLED_TEXT : QUEUE_DONE_TEXT, cancelled ? "cancelled" : "not-queued");
  }
  // Steer. Everything from the check to the interrupt is synchronous, so the run it inspected is
  // the run it interrupts and no other message can start in between.
  const ahead = store.queuedAhead(event);
  if (!ahead) { await audit("not-queued"); return settled(QUEUE_DONE_TEXT, "not-queued"); }
  if (store.othersAheadKeepPlace !== false && ahead.some((row) => row.authorId !== target.authorId)) {
    await audit("other-author-queued");
    return waiting(QUEUE_AHEAD_TEXT, "other-author-queued");
  }
  const state = conversation.steerState(target.conversationId, sessionKey, authorId, target);
  if (state === "other-author" || state === "clearing" || state === "changed") {
    await audit(state);
    return waiting(state === "clearing" ? QUEUE_CLEARING_TEXT : QUEUE_KEPT_TEXT, state);
  }
  if (!store.prioritizeQueuedEvent(event)) { await audit("not-queued"); return settled(QUEUE_DONE_TEXT, "not-queued"); }
  const steered = conversation.steer({ conversationId: target.conversationId, sessionKey, authorId, target });
  await audit(steered === "steered" ? "steered" : "prioritized");
  return settled(steered === "steered" ? QUEUE_STEERING_TEXT : QUEUE_PRIORITIZED_TEXT, steered === "steered" ? "steered" : "prioritized");
}

/** Did the answer change or acknowledge the waiting message (as a chat system's own callers report it)? */
export const queueChoiceTaken = (answer: QueueChoiceAnswer) => ["acknowledged", "merged", "cancelled", "steered", "prioritized"].includes(answer.outcome);

/** Does closing a card on this chat system delete it without a trace (its capabilities, never its name)? */
export const closesByDeleting = (platform: string): boolean =>
  platformSupports(platform, "deleteMessage") === true && platformSupports(platform, "deleteTombstone") !== true;

/**
 * The answer as the card action router returns it (gateway/card-actions.ts): settled answers replace
 * the shared card with their line, and Added to queue removes it where a delete leaves nothing
 * behind; a refusal is the clicker's own line; "still queued" is the clicker's card with the three
 * buttons again.
 */
export function queueChoiceResult(answer: QueueChoiceAnswer, { platform, event }: { platform: string; event: QueuedEventRef }): CardActionResult {
  const { text } = answer;
  if (answer.final) {
    return { final: true, text, replace: uiNotice(QUEUE_SETTLED_TITLE, text), ...(answer.close && closesByDeleting(platform) ? { remove: true as const } : {}) };
  }
  if (answer.denied) return { final: false, denied: true, text, reply: { text, privately: true } };
  return { final: false, text, reply: { text, privately: true, card: stillQueuedCard(text, queueRef(event), answer.merge === true) } };
}

// ── Slack's waiting-run choice records ─────────────────────────────────────────────────────────
// One durable, expiring store of "a message is waiting on a button" records, keyed by the KIND of
// question asked: the busy-thread card and the pre-0.7.3 harness-switch card (src/slack/
// engine-switch-choice.js) share the table and the TTL but never see each other's rows. A record
// with no kind is a busy-thread one (rows written before kinds existed). A record of a queued
// message (`queuedRunId`) never expires: its card stays usable while the message waits.
export const BUSY_THREAD_CHOICE_KIND = "busy_thread";
type ChoiceRecord = Record<string, any>;
const kindOf = (record: ChoiceRecord | null | undefined) => record?.kind || BUSY_THREAD_CHOICE_KIND;
// Is this busy-thread record a queued message's card? Every card since 0.7.0 is; a record without a
// queued run asked first and never ran its message (before 0.7.0), and only ever answers that it expired.
export const isQueuedMessageChoice = (record: ChoiceRecord | null | undefined): boolean => Boolean(record?.queuedRunId);

export function createBusyThreadChoiceStore({ ttlMs = 10 * 60 * 1000, maxEntries = 1000, now = Date.now, kind = BUSY_THREAD_CHOICE_KIND }:
  { ttlMs?: number; maxEntries?: number; now?: () => number; kind?: string } = {}) {
  const claimed = new Set<string>();
  const limit = Math.max(1, Number(maxEntries) || 1);
  const mine = (): ChoiceRecord[] => (listPendingRunChoices() as ChoiceRecord[]).filter((record) => kindOf(record) === kind);

  const sweep = () => {
    const cutoff = now() - ttlMs;
    for (const record of mine()) {
      if (record.queuedRunId || (record.choiceCreatedAt || 0) > cutoff) continue;
      clearPendingRunChoice(record.id);
      claimed.delete(record.id);
    }
  };

  return {
    create(record: ChoiceRecord): string {
      sweep();
      const pending = mine();
      for (let index = 0; index <= pending.length - limit; index++) {
        clearPendingRunChoice(pending[index].id);
        claimed.delete(pending[index].id);
      }
      const id = randomUUID();
      const event = record?.event || {};
      const saved = {
        ...record,
        kind,
        channelId: event.channel || "",
        threadKey: event.thread_ts || event.ts || "",
        authorId: event.user || "",
        choiceCreatedAt: now(),
      };
      if (!recordPendingRunChoice(id, saved)) throw new Error("Could not save the busy-thread choice.");
      return id;
    },
    take(id: unknown, userId: string, channelId = ""): { ok: true; record: ChoiceRecord } | { ok: false; reason: string } {
      sweep();
      const key = String(id || "");
      const record = getPendingRunChoice(key) as ChoiceRecord | null;
      if (!record || kindOf(record) !== kind) return { ok: false, reason: "expired" };
      if (!userId || record.event?.user !== userId) return { ok: false, reason: "owner" };
      if (channelId && record.event?.channel !== channelId) return { ok: false, reason: "channel" };
      if (claimed.has(key)) return { ok: false, reason: "claimed" };
      claimed.add(key);
      return { ok: true, record };
    },
    // One record of this kind while it waits (expired ones swept first), else null.
    get(id: unknown): ChoiceRecord | null {
      sweep();
      const record = getPendingRunChoice(String(id || "")) as ChoiceRecord | null;
      return record && kindOf(record) === kind ? record : null;
    },
    // Every card of this kind still waiting on a decision (expired ones swept first). The admin
    // approvals API lists these beside the permission cards.
    list(): ChoiceRecord[] {
      sweep();
      return mine();
    },
    // Claim a card on behalf of the person who raised it. The admin approvals API resolves the
    // same card an authorized user could click. The store's default ownership guard is widened
    // only after the caller verified a current admin, or an admin API session has already
    // established that authority.
    takeAsAdmin(id: unknown) {
      const record = getPendingRunChoice(String(id || "")) as ChoiceRecord | null;
      if (!record || kindOf(record) !== kind) return { ok: false as const, reason: "expired" };
      return this.take(id, record.event?.user || "", "");
    },
    // Remember which message carries this card, so a decision made ANYWHERE (the buttons or the
    // admin API) can retire the card instead of leaving a dead one in the thread.
    noteCard(id: unknown, messageTs: unknown): boolean {
      const key = String(id || "");
      const record = getPendingRunChoice(key) as ChoiceRecord | null;
      if (!record || kindOf(record) !== kind || !messageTs) return false;
      return recordPendingRunChoice(key, { ...record, choiceMessageTs: String(messageTs) });
    },
    accept(id: unknown, runId: string, rec: unknown): boolean {
      const accepted = acceptPendingRunChoice(String(id || ""), runId, rec);
      if (accepted) claimed.delete(String(id || ""));
      return accepted;
    },
    release(id: unknown) {
      claimed.delete(String(id || ""));
    },
    discard(id: unknown) {
      claimed.delete(String(id || ""));
      return clearPendingRunChoice(String(id || ""));
    },
    // Is a card already waiting on THIS message? Slack redelivers unacked envelopes (most visibly
    // after a restart, when the in-memory envelope dedupe is gone), and a second card for the same
    // message reads to the user as the gateway asking a question they never prompted.
    pendingFor(channelId: string, ts: string): ChoiceRecord | null {
      if (!channelId || !ts) return null;
      sweep();
      return mine().find((rec) => rec?.event?.channel === channelId && rec?.event?.ts === ts) || null;
    },
    size(): number {
      sweep();
      return mine().length;
    },
  };
}
export type BusyThreadChoiceStore = ReturnType<typeof createBusyThreadChoiceStore>;

export const busyThreadChoices = createBusyThreadChoiceStore();

// How a waiting-run choice is applied once claimed (the admin approvals API and the signed
// thread_choice links): registered by the chat system that keeps these records (src/slack/
// busy-thread-choice.js). The caller has claimed the record and established its own authority.
export interface ThreadChoiceApplication {
  choiceId: string; record: ChoiceRecord; choice: string; client?: unknown; channel?: string; messageTs?: string;
  responderId?: string;
  // Who decided, for the audit row, when no clicker did: the admin approvals API's principal, or
  // the sender a signed link was minted for.
  decidedBy?: string;
}
// `expired`: the record was not a queued message's (isQueuedMessageChoice), so nothing was decided.
// `final`, `outcome` and `text` are the shared answer's (QueueChoiceAnswer): a choice that was not
// taken (`accepted` false) either kept the message waiting (`final` false: the other choices and the
// card's buttons still work) or found it no longer waiting (`final` true, outcome `not-queued`).
export interface ThreadChoiceResult {
  ok: boolean; choice: string; accepted?: boolean; cancelled?: boolean; expired?: boolean;
  final?: boolean; outcome?: string; text?: string; reason?: string;
}
export type ThreadChoiceApplier = (args: ThreadChoiceApplication) => Promise<ThreadChoiceResult>;
/** A choice that was not taken and left the message waiting: its other choices still apply. */
export const threadChoiceKeptWaiting = (result: ThreadChoiceResult | null | undefined): boolean =>
  Boolean(result && !result.expired && !result.accepted && result.final === false);
const appliers: { current: ThreadChoiceApplier | null } = { current: null };
export function setThreadChoiceApplier(apply: ThreadChoiceApplier | null): void { appliers.current = apply; }
export async function applyThreadChoice(args: ThreadChoiceApplication) {
  if (!appliers.current) throw new Error("No chat system answers this message choice right now.");
  return appliers.current(args);
}

// Process-local memory of which posted card announced which waiting message, so the card can say
// "started" instead of offering buttons for a message that is already running. After a restart the
// card keeps its buttons, and a click answers that the message is no longer waiting.
// `update(posted, text)` repaints one posted card on the surface.
type Posted = { messageId?: string; [key: string]: unknown };
export function createQueuedCardTracker({ update, log = console, platform = "platform" }: {
  update: (posted: Posted, text: string) => unknown; log?: { warn?: (message: string) => void }; platform?: string;
}) {
  const cards = new Map<string, Posted>();
  const keyOf = ({ kind, eventId }: QueuedEventRef) => `${kind}:${eventId}`;
  const retire = async (event: QueuedEventRef, text: string) => {
    const key = keyOf(event), posted = cards.get(key);
    cards.delete(key);
    if (!posted?.messageId) return;
    await Promise.resolve().then(() => update(posted, text))
      .catch((error) => log.warn?.(`[${platform}] queue card could not be updated: ${error?.message || error}`));
  };
  return {
    remember(event: QueuedEventRef, posted: Posted | null | undefined) {
      if (posted?.messageId) cards.set(keyOf(event), posted);
      while (cards.size > 1000) cards.delete(cards.keys().next().value as string);
    },
    forget: (event: QueuedEventRef) => cards.delete(keyOf(event)),
    posted: (event: QueuedEventRef) => cards.get(keyOf(event)) || null,
    retire,
    started(event: QueuedEventRef | null | undefined) {
      if (!event?.eventId || !cards.has(keyOf(event))) return;
      void retire(event, QUEUE_STARTED_TEXT);
    },
  };
}
