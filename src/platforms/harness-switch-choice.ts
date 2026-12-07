// "Ask before switching harness" (Settings → engineFallbackMode = "ask") on every chat system: when
// a turn dies on a replay-safe provider failure that automatic failover WOULD have covered, the run
// throws it back with `details.askFallback` (src/gateway/run.js) and the thread gets a card with two
// buttons instead of a silent switch. Nothing runs until someone clicks: "Switch" re-runs the
// message on the other harness and makes the thread continue there (the same per-thread pin the
// `claude` / `codex` directive sets), "Try again" re-runs it where it failed.
//
// This module is the one decision Slack, Teams and Google Chat share: the card (a neutral UiCard,
// harnessSwitchCard), the durable record of the waiting message, who may answer, and what an answer
// does. Each chat system draws the card with its own renderer and routes the clicks through the
// card action router (harness.switch / harness.retry); the only thing it supplies is the replay of
// the waiting message (`rerunTurn`): Teams and Google Chat accept it into their durable inbox,
// Slack re-enters its message pipeline with the original event (src/slack/engine-switch-choice.js).
//
// The card carries no authority. Its data names one durable record (`active_runs`, flagged
// `awaitingChoice` like the busy-thread cards and filtered by kind, so neither sees the other's rows);
// every click re-reads it and checks that it is still waiting, that it belongs to the clicked
// conversation (taken from the surface's verified envelope, never the card data), and that the
// clicker sent the message (or is a current admin admitted to the conversation). The record is
// consumed by the first accepted click and expires on its own, so the buttons survive a restart
// and a stale click is answered in words.
//
// The record does not hold the message: it holds the transport's own REPLAY of it (the payload of
// the durable-inbox row the message arrived on). An accepted click hands that back to the
// transport (`connector.rerunTurn`), which accepts it into its durable inbox as a new event — so
// the re-run rebuilds its attachment downloads the way the first delivery did, waits its turn in
// the session queue, and follows the restart rule of any turn (durable-inbox.js): interrupted by a
// restart it is re-run once, still with the chosen harness, and reported the second time.
//
// A turn that ended on the card is finished, not interrupted: its durable row is closed when the
// card is up (conversation-turn.ts), so a restart re-runs nothing and the card keeps working. Only
// a daemon killed while the card was being posted leaves the row running; its one re-run then
// drops the record it may have left (`discardRequest`), so that card cannot run the message again.
import { randomUUID } from "node:crypto";
import { getChannelEntry, getChannelMeta, isAdmin } from "../config/store.js";
import { isAuthorized } from "../gateway/modes.js";
import { clearPendingRunChoice, getPendingRunChoice, listPendingRunChoices, recordPendingRunChoice } from "../gateway/active-runs.js";
import { impliedLicensePool } from "../gateway/license-pool.js";
import { changeSessionPin, resolvedChanges } from "../gateway/runtime-pick.ts";
import { engineLabel } from "../engines/registry.js";
import { plainFailureText } from "../util/process-outcome.js";
import { logEvent } from "../util/logger.js";
import { currentInboundRequestId, inboundRequestOpen } from "../gateway/turn-answer.ts";
import { uiActionButton, uiCard, type UiCard } from "./ui-intent.ts";

export const HARNESS_SWITCH_ACTION = "harness.switch";
export const HARNESS_RETRY_ACTION = "harness.retry";
export const isHarnessSwitchAction = (action: unknown) => action === HARNESS_SWITCH_ACTION || action === HARNESS_RETRY_ACTION;
export const HARNESS_SWITCH_CHOICE_KIND = "harness_switch";
export const HARNESS_CHOICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const HARNESS_SWITCH_CARD_TITLE = "⚠️ Nothing ran for your message";
export const HARNESS_CHOICE_GONE_TEXT = "This choice has already been used, stopped, or expired. Send the message again if it still needs attention.";

// What failed and what could answer instead: the facts of `error.details` a card needs.
export interface HarnessSwitchAsk {
  failedEngine: string;
  otherEngine: string;
  kind: string;
  transientRetries: number;
  bothFailed: boolean;
  fallbackError: string;
  // The other licenses of the selection the gateway already tried on its own.
  alsoFailed: string[];
}
type Message = { conversationId: string; userId: string; [key: string]: unknown };
export interface HarnessSwitchRecord {
  id: string;
  kind: string;
  platform: string;
  channelId: string;
  threadKey: string;
  authorId: string;
  // The durable intake request the card was asked for ("" outside an inbox).
  requestId: string;
  // The transport's JSON description of the message, opaque here (ingest.js `replay`).
  replay: unknown;
  ask: HarnessSwitchAsk;
  choiceCreatedAt: number;
  // Activity stops counting the thread as waiting from here on (gateway/platform-threads.js).
  expiresAt: number;
}
// What a turn is re-run with after a click (ingest.js `harnessChoice`).
export interface HarnessChoice { engine: string; switch: boolean }
// An accepted click, handed to the transport that owns the replay. It answers like a durable
// inbox's `accept`: `{ accepted: true }`, or `{ duplicate: true }` when this choice already ran; a
// throw (or a rejected promise) means nothing was accepted. Slack's replay answers once its message
// pipeline has turned the waiting record into the turn's own durable row.
export interface HarnessRerun { choiceId: string; replay: unknown; choice: HarnessChoice }
type HarnessRerunOutcome = { accepted?: boolean; duplicate?: boolean } | null | undefined;
export type AcceptHarnessRerun = (run: HarnessRerun) => HarnessRerunOutcome | Promise<HarnessRerunOutcome>;
// Whether a person is a live member of the conversation, where the chat system can say (Slack).
export type ConversationMember = (conversationId: string, userId: string) => Promise<boolean>;

// The run's failure when it is one the orchestrator left to the person, else null.
export function harnessSwitchAsk(error: unknown): HarnessSwitchAsk | null {
  const details = (error as { details?: Record<string, unknown> } | null)?.details;
  const ask = details?.askFallback as { to?: unknown; kind?: unknown; bothFailed?: unknown } | undefined;
  if (!details || typeof ask?.to !== "string" || !ask.to) return null;
  return {
    failedEngine: String(details.engine || ""),
    otherEngine: ask.to,
    kind: String(ask.kind || ""),
    transientRetries: Number(details.transientRetries) || 0,
    bothFailed: Boolean(ask.bothFailed),
    fallbackError: String(details.fallbackError || "").slice(0, 300),
    alsoFailed: (Array.isArray(details.alsoFailed) ? details.alsoFailed : []).filter((id): id is string => typeof id === "string").slice(0, 16),
  };
}

const labelList = (labels: string[]) => labels.length <= 1 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
// The licenses tried after the first one that failed too, as labels; with both harnesses failed
// the other harness was part of the walk and is named last, once.
function alsoFailedLabels(ask: HarnessSwitchAsk) {
  const ids = [...new Set(ask.alsoFailed.filter(id => id && id !== ask.failedEngine))];
  const tried = ask.bothFailed ? [...ids.filter(id => id !== ask.otherEngine), ask.otherEngine] : ids.filter(id => id !== ask.otherEngine);
  return tried.slice(0, 12).map(id => engineLabel(id) as string);
}

// What happened, in one plain sentence (the wording of Slack's card).
export function harnessSwitchText(ask: HarnessSwitchAsk): string {
  const failed = engineLabel(ask.failedEngine), other = engineLabel(ask.otherEngine);
  const what = ask.kind === "authentication" ? `${failed} could not authenticate`
    : ask.kind === "usage_limit" ? `${failed} hit its usage limit`
      : ask.transientRetries ? `${failed} hit a temporary provider error — retried ${ask.transientRetries}× before giving up`
        : `${failed} hit a temporary provider error`;
  const also = alsoFailedLabels(ask);
  if (ask.bothFailed) {
    const why = String(plainFailureText(ask.fallbackError, 300) || "").slice(0, 300);
    return `⚠️ ${what}, and ${labelList(also)} could not answer either${why ? ` (${why})` : ""}. Nothing ran for your message. Try again on either harness?`;
  }
  return `⚠️ ${what}${also.length ? `, and ${labelList(also)} could not answer either` : ""}. Nothing ran for your message. Switch this thread to ${other}, or try ${failed} again?`;
}

// Exactly two moves, primary first: the other harness, or the license that failed first.
export function harnessSwitchButtons(ask: HarnessSwitchAsk): { action: string; label: string }[] {
  const failed = engineLabel(ask.failedEngine), other = engineLabel(ask.otherEngine);
  return ask.bothFailed
    ? [{ action: HARNESS_RETRY_ACTION, label: `Try ${failed} again` }, { action: HARNESS_SWITCH_ACTION, label: `Try ${other} again` }]
    : [{ action: HARNESS_SWITCH_ACTION, label: `Switch to ${other}` }, { action: HARNESS_RETRY_ACTION, label: `Try ${failed} again` }];
}

// The card every chat system draws: the sentence, and the two moves with the first one primary. Its
// actions name the waiting record only (`ref`); never an identity, a session or a harness.
export function harnessSwitchCard(choiceId: string, ask: HarnessSwitchAsk): UiCard {
  return uiCard({ ref: choiceId, title: HARNESS_SWITCH_CARD_TITLE, text: harnessSwitchText(ask),
    actions: harnessSwitchButtons(ask).map((item, index) => uiActionButton({ ...item, ...(index === 0 ? { style: "primary" as const } : {}) })) });
}

// The durable, expiring, single-shot store of waiting messages. `replay` is what a click hands
// back to the transport; the message it rebuilds passes every ordinary message gate again.
export function createHarnessSwitchChoices({ ttlMs = 15 * 60 * 1000, maxEntries = 1000, now = Date.now }: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
  const mine = () => (listPendingRunChoices() as HarnessSwitchRecord[]).filter(record => record?.kind === HARNESS_SWITCH_CHOICE_KIND);
  const sweep = () => {
    const cutoff = now() - ttlMs;
    for (const record of mine()) if (!((record.choiceCreatedAt || 0) > cutoff)) clearPendingRunChoice(record.id);
  };
  return {
    create({ platform, message, sessionKey, ask, replay, requestId = "" }: { platform: string; message: Message; sessionKey: string; ask: HarnessSwitchAsk; replay: unknown; requestId?: string }): string {
      sweep();
      const pending = mine();
      for (let index = 0; index <= pending.length - Math.max(1, maxEntries); index++) clearPendingRunChoice(pending[index].id);
      const id = randomUUID();
      const saved = { kind: HARNESS_SWITCH_CHOICE_KIND, platform, channelId: message.conversationId, threadKey: sessionKey,
        authorId: message.userId, requestId, replay, ask, choiceCreatedAt: now(), expiresAt: now() + ttlMs };
      if (!recordPendingRunChoice(id, saved)) throw new Error("Could not save the harness choice.");
      // An unanswered card's record (and the replay it holds) goes when it expires, not at the
      // next ask anywhere on the gateway.
      setTimeout(sweep, ttlMs + 1000).unref?.();
      return id;
    },
    get(id: unknown): HarnessSwitchRecord | null {
      sweep();
      if (typeof id !== "string" || !HARNESS_CHOICE_ID.test(id)) return null;
      const record = getPendingRunChoice(id) as HarnessSwitchRecord | null;
      return record?.kind === HARNESS_SWITCH_CHOICE_KIND ? record : null;
    },
    // True for exactly one caller: the record is gone once it has been answered.
    consume(id: string): boolean {
      const record = getPendingRunChoice(id) as HarnessSwitchRecord | null;
      return record?.kind === HARNESS_SWITCH_CHOICE_KIND && Boolean(clearPendingRunChoice(id));
    },
    discard: (id: string) => Boolean(clearPendingRunChoice(id)),
    // `/stop`, `/cancel` and `/clear` drop a session's waiting cards with its queued work
    // (conversation-controls.js), as Slack's stop clears a thread's pending choices.
    discardSession(channelId: string, threadKey: string): number {
      let dropped = 0;
      for (const record of mine()) if (record.channelId === channelId && record.threadKey === threadKey) dropped += Number(clearPendingRunChoice(record.id));
      return dropped;
    },
    // The restart re-run of an intake request drops the card that request may have left waiting.
    discardRequest(requestId: string | undefined): number {
      let dropped = 0;
      if (requestId) for (const record of mine()) if (record.requestId === requestId) dropped += Number(clearPendingRunChoice(record.id));
      return dropped;
    },
    // Called at transport start: records that expired while the daemon was down.
    sweep,
    size: () => { sweep(); return mine().length; },
  };
}
export type HarnessSwitchChoices = ReturnType<typeof createHarnessSwitchChoices>;
export const harnessSwitchChoices = createHarnessSwitchChoices();

type Notice = (card: { choiceId: string; ask: HarnessSwitchAsk; text: string; buttons: { action: string; label: string }[] }) => Promise<unknown>;
// Puts the question in the thread: saves the waiting message, then has the surface post its card.
// → true when the card is up (the turn ends here, waiting on a click; the turn lifecycle audits
// it as `run_ask_switch`). A card that could not be posted leaves no record behind, and the caller
// shows the failure itself.
export async function offerHarnessSwitch({ platform, message, sessionKey, ask, replay, notice, choices = harnessSwitchChoices }: {
  platform: string; message: Message; sessionKey: string; ask: HarnessSwitchAsk; replay: unknown; notice: Notice; choices?: HarnessSwitchChoices;
}): Promise<boolean> {
  const choiceId = choices.create({ platform, message, sessionKey, ask, replay, requestId: currentInboundRequestId() || "" });
  try {
    await notice({ choiceId, ask, text: harnessSwitchText(ask), buttons: harnessSwitchButtons(ask) });
  } catch (failure) {
    choices.discard(choiceId);
    throw failure;
  }
  return true;
}

// Who may answer: the sender, or a current organization admin the conversation admits. Where the
// chat system can tell live membership (`isMember`, Slack), the admin must also be a member, and
// their rank is read again after that lookup.
async function authority(conversationId: string, actorId: string, record: HarnessSwitchRecord, isMember?: ConversationMember | null) {
  if (record.channelId !== conversationId) return { ok: false as const, reason: "conversation" };
  if (actorId && actorId === record.authorId) return { ok: true as const, admin: false };
  if (!actorId || !await isAdmin(actorId)) return { ok: false as const, reason: "owner" };
  const entry = await getChannelEntry(conversationId);
  const meta = entry ? await getChannelMeta(entry.slug) : null;
  if (!meta) return { ok: false as const, reason: "access" };
  if (typeof isMember === "function" && (!await isMember(conversationId, actorId).catch(() => false) || !await isAdmin(actorId))) {
    return { ok: false as const, reason: "access" };
  }
  if (!isAuthorized(meta, actorId, Boolean(entry.isDM), { isAdminUser: true })) return { ok: false as const, reason: "access" };
  return { ok: true as const, admin: true };
}

// Slack's behaviour on every chat system: a click shows its outcome at once, and a second click
// while the first is being handled is told so.
export const HARNESS_CHOICE_BUSY_TEXT = "This choice is already being handled.";
export const HARNESS_NOT_RUN_TEXT = "Nothing ran from this card; the reply in the thread says why.";
const answering = new Set<string>();
export const HARNESS_RERUN_REFUSED_TEXT = "⚠️ That message could not be queued to run again right now. Try the button again in a moment.";
export interface HarnessChoiceAnswer {
  text: string;
  // The card's question is settled: the shared card should lose its buttons.
  final: boolean;
  // The clicker may not answer it at all; the shared card stays for whoever may.
  denied?: boolean;
  // The waiting message is in the transport's durable inbox, to run on this harness.
  accepted?: HarnessChoice;
}
// One click → what to say and, when it may answer, the waiting message accepted to run again. The
// original author stays the turn's author: an admin's click only resolves the waiting decision.
// `accept` is the transport's durable intake (`connector.rerunTurn`). It runs before the record is
// consumed, intake first: a process that dies between the two leaves a queued turn and a stale card
// (whose click finds the intake's own id used), never a consumed card with no turn. Slack's intake
// replaces the waiting record with the turn's own row in one step, so there is no gap to die in.
// `showing` repaints the clicked card while the answer is being handled: the outcome line as soon as
// the click is admitted, the card again if nothing could be accepted. It is best effort and decides
// nothing.
export async function answerHarnessSwitchChoice({ action, data, conversationId, actorId, platform, accept, isMember = null, choices = harnessSwitchChoices, showing = null }: {
  action: string; data: { h?: unknown } | null | undefined; conversationId: string; actorId: string; platform: string;
  accept: AcceptHarnessRerun | null | undefined; isMember?: ConversationMember | null; choices?: HarnessSwitchChoices;
  showing?: ((ui: UiCard | string) => Promise<unknown>) | null;
}): Promise<HarnessChoiceAnswer> {
  if (!isHarnessSwitchAction(action)) throw new Error("Invalid harness choice.");
  const record = choices.get(data?.h);
  if (!record || record.platform !== platform) return { text: HARNESS_CHOICE_GONE_TEXT, final: true };
  const allowed = await authority(conversationId, actorId, record, isMember);
  if (!allowed.ok) {
    return { text: allowed.reason === "owner" ? "This choice belongs to the person who sent that message."
      : allowed.reason === "access" ? "Only a current organization admin with access to this conversation can answer another person's choice."
        : "This control belongs to a different conversation.", final: false, denied: true };
  }
  // The authority check awaited; whoever still finds the record is the one answer.
  if (!choices.get(record.id)) return { text: HARNESS_CHOICE_GONE_TEXT, final: true };
  // The request this card was asked for never closed: the process died after the card went out and
  // before its row was settled, so the restart rule runs that message (conversation-turn.ts drops
  // the card when the re-run starts its turn). A click that gets here first must not run it too.
  if (inboundRequestOpen(record.requestId)) {
    choices.discard(record.id);
    await logEvent("run_choice_switch_superseded", { channel: record.channelId, author: actorId, platform, choiceId: record.id });
    return { text: HARNESS_CHOICE_GONE_TEXT, final: true };
  }
  if (answering.has(record.id)) return { text: HARNESS_CHOICE_BUSY_TEXT, final: false };
  answering.add(record.id);
  try {
    const change = action === HARNESS_SWITCH_ACTION;
    const engine = change ? record.ask.otherEngine : record.ask.failedEngine;
    const choice = { engine, switch: change };
    const shown = change ? `↪️ Switching this thread to ${engineLabel(engine)}…` : `🔁 Trying ${engineLabel(engine)} again…`;
    const show = async (ui: UiCard | string) => { try { await showing?.(ui); } catch { /* the outcome is still answered */ } };
    await show(shown);
    let outcome;
    try {
      if (typeof accept !== "function") throw new Error("this connection cannot run a message again");
      outcome = await accept({ choiceId: record.id, replay: record.replay, choice });
    } catch (error) {
      // Nothing was accepted (a full or stopped intake): the card gets its buttons back.
      await show(harnessSwitchCard(record.id, record.ask));
      await logEvent("run_choice_switch_refused", { channel: record.channelId, author: actorId, platform, choiceId: record.id,
        error: String((error as Error)?.message || error).slice(0, 300) });
      return { text: HARNESS_RERUN_REFUSED_TEXT, final: false };
    }
    choices.consume(record.id);
    // The intake already held this answer (a click after a crash): the choice was used. Otherwise
    // the transport answered the message without running it (a refused pick, a closed gate).
    if (!outcome?.accepted) return { text: (outcome as { duplicate?: boolean } | null)?.duplicate ? HARNESS_CHOICE_GONE_TEXT : HARNESS_NOT_RUN_TEXT, final: true };
    await logEvent("run_choice_switch", { channel: record.channelId, author: actorId, requesterId: record.authorId, platform,
      choiceId: record.id, choice: change ? "switch" : "retry", engine, admin: allowed.admin });
    return { text: shown, final: true, accepted: choice };
  } finally {
    answering.delete(record.id);
  }
}

// "Switch": the thread continues on the chosen harness, with that harness's other sign-ins
// (license-pool.js); a model or effort picked for the harness it leaves follows it only while it
// still fits there (the settings layer's rule).
// The pin is a change through the settings layer (src/gateway/settings/), which stores it and
// writes its audit row. `actor` is the person whose message is re-run (the intake handling that
// re-run admitted them) and `channelId` its conversation; the intake's own engine checks ran
// before this is called. Throws the layer's refusal, in its own words.
export async function pinHarnessChoice({ slug, threadKey, engine, meta, actor, channelId }: { slug: string; threadKey: string; engine: string; meta: Record<string, unknown>; actor: string; channelId: string }) {
  await changeSessionPin({ channelId, slug, threadKey, meta, actor }, resolvedChanges({ selection: { engine, licensePool: impliedLicensePool(engine, meta) } }), { door: "menu", source: "harness-switch-card" });
}
