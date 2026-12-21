// Slack's side of the one card action router (src/gateway/card-actions.ts). Every button the Slack
// renderer of the card model writes (./ui-render.ts, action_id `cgui:<action>:<index>`) and every
// dialog it opens (callback_id `cgui:<action>:<index>`) lands in ONE Bolt action handler and ONE
// view handler here; the click becomes the router's CardClick and the router's answer is applied:
//
//   replace (settled)  chat.update of the clicked card for everyone (an ephemeral card: its response_url;
//                      in a thread: delete_original, then chat.postEphemeral with the thread)
//   remove (settled)   chat.delete of the clicked card (an ephemeral card: its response_url)
//   reply (privately)  chat.postEphemeral to the clicker (from an ephemeral card: that card is replaced;
//                      in a thread it is deleted and the answer posted in the thread, see answerPrivately)
//   open               views.open of the dialog, remembered by its view id
//   form               the form again with its error: views.update of the dialog, or privately
//   replace + reply    both: the card for everyone, then the line to the clicker (a card replaced
//                      by a newer one, CardActionResult.gone)
//
// Slack refuses chat.update, chat.delete and chat.postEphemeral in a conversation the app is no
// longer in, but still delivers a click on a message it posted there. Where one of those calls on a
// non-ephemeral card fails and the click carried a response_url, the answer goes through it instead
// (valid 30 minutes, membership or not): the repaint as replace_original, the removal as
// delete_original, the private reply as an ephemeral with replace_original false. Once, and only
// after the first choice failed; ephemeral cards keep their own path below.
//
// - Every click is acked first, inside Slack's 3 s, and only then decided.
// - Identity is Bolt's signed body only: the clicker is body.user.id, the conversation
//   body.channel.id (or container.channel_id), the message container.message_ts and the thread
//   container.thread_ts. A button's value names its record (`r`) and nothing else; the router drops
//   any identity key a card's data might carry. A dialog's submission carries no channel at all, so
//   the conversation it answers for is the one the opening click came from, kept here by the view
//   id Slack signs, and only for the person it was opened for. The dialog's private_metadata carries
//   the same origin under the card key's seal (../platforms/ui-plan.ts sealCardDialog): a dialog
//   left open across a restart is answered from it, after the same checks, instead of expiring.
// - Who may click, and what a click does, is the feature's handler's; nothing here decides it.
//
// The `cg_bgjob_status` button of a background job's started message (posted before the card model)
// stays registered and is answered by the router's `bgjob.status`, so posted messages keep working.
//
// A feature may give its action a Slack look (setSlackCardLook): Slack's own words for a click it
// refuses before the router is asked, its dialog's own checks, and what the clicker is told after
// the decision. A look decides nothing: the router's handler re-checks everything. The approval card
// (./approvals.js) has one; its buttons posted before the card model enter the same pipeline
// (decideSlackClick).
import {
  routeCardAction, type CardActionResult, type CardActionTransport, type CardClick,
} from "../gateway/card-actions.ts";
import { BACKGROUND_STATUS_ACTION } from "../gateway/background-status.js";
import { UiSubmissionError, type UiCard, type UiNotice } from "../platforms/ui-intent.ts";
import { CARD_DIALOG_TTL_MS, openCardDialog, sealCardDialog, withoutCardDialogSeal } from "../platforms/ui-plan.ts";
import { mdToMrkdwn } from "./format.js";
import {
  SLACK_UI_ACTION_PREFIX, decodeSlackUiAction, renderUiBlocks, renderUiDialog, renderUiNoticeBlocks,
  type SlackBlock, type SlackUiRender,
} from "./ui-render.ts";

// Slack's conversation ids are stored bare (platforms/ids.js): every click routed here is Slack's.
const PLATFORM = "slack";
/** The action_id of the "Check status" button background jobs posted before the card model. */
export const LEGACY_BGJOB_STATUS_ACTION_ID = "cg_bgjob_status";
const UNREADABLE = "That card could not be read. Use the latest card.";
const DIALOG_EXPIRED = "This dialog expired. Open it again from the card.";
// A click whose answer could not be worked out or shown still gets a reply: never silence.
const CLICK_FAILED = "That didn’t go through. Try the card again in a moment.";
const VIEW_TITLE_MAX = 24;
// A dialog is answered within minutes; one held longer than this is opened again (past a restart
// too: its sealed origin expires at the same time).
const DIALOG_TTL_MS = CARD_DIALOG_TTL_MS;
const DIALOG_MAX = 500;

type Ack = (response?: Record<string, unknown>) => Promise<unknown> | unknown;
type Respond = (message: Record<string, unknown>) => Promise<unknown>;
export interface SlackUiClient {
  chat: {
    update: (args: Record<string, unknown>) => Promise<unknown>;
    postEphemeral: (args: Record<string, unknown>) => Promise<unknown>;
    postMessage: (args: Record<string, unknown>) => Promise<unknown>;
    delete?: (args: Record<string, unknown>) => Promise<unknown>;
  };
  views: {
    open: (args: Record<string, unknown>) => Promise<{ view?: { id?: string } } | unknown>;
    update: (args: Record<string, unknown>) => Promise<unknown>;
  };
}

/** Where a click happened, read from Bolt's signed body alone. */
export interface SlackClickEnvelope {
  channel: string;
  userId: string;
  messageTs: string;
  threadTs: string;
  ephemeral: boolean;
}

export interface SlackUiActionOptions {
  route?: (click: CardClick) => Promise<CardActionResult>;
  // The connector hooks a feature's handler needs on Slack, with the client the click came in on
  // (the harness choice's replay of the waiting message, ./engine-switch-choice.js).
  transport?: (action: string, envelope: SlackClickEnvelope, client: SlackUiClient) => CardActionTransport | Promise<CardActionTransport>;
  dialogs?: SlackDialogSessions;
  now?: () => number;
  log?: (message: string) => void;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** One click, as a look sees it before the router is asked. */
export interface SlackLookClick {
  client: SlackUiClient;
  envelope: SlackClickEnvelope;
  // The record the card names (`r`) and the card's own data.
  ref: string;
  data: Record<string, unknown>;
  // Opens this card's dialog for the clicker (renderUiDialog); false when no dialog could open.
  openDialog: (card: UiCard) => Promise<boolean>;
  // Shows an answer the look worked out itself as every routed answer is shown (applySlackCardResult,
  // with the click's response_url as its fallback).
  apply: (result: CardActionResult) => Promise<unknown>;
}
/** A dialog's submission, as a look sees it: it acks the view itself. */
export interface SlackLookSubmission {
  ack: Ack;
  envelope: SlackClickEnvelope;
  ref: string;
  data: Record<string, unknown>;
  values: Record<string, unknown>;
  // The ack that shows `message` under the dialog's input `id`.
  fieldError: (id: string, message: string) => Record<string, unknown>;
  // The ack that replaces the dialog with `message`, with nothing left to submit.
  notice: (message: string) => Record<string, unknown>;
}
export interface SlackCardLook {
  // Slack's own checks, answered in Slack's words. False: the click was answered here, nothing is routed.
  before?: (click: SlackLookClick) => Promise<boolean>;
  // The dialog submission's own checks. The values to route, or null: answered here.
  submit?: (submission: SlackLookSubmission) => Promise<Record<string, unknown> | null>;
  // What follows the decision, in Slack's words (the decision repaints its own card). `apply` shows
  // the router's answer as a click without a look would (a card no longer decidable, say).
  after?: (result: CardActionResult, click: { client: SlackUiClient; envelope: SlackClickEnvelope; apply: () => Promise<unknown> }) => Promise<unknown>;
}
const looks = new Map<string, SlackCardLook>();
/** Registers (or, with null, removes) the Slack look of one card action. */
export function setSlackCardLook(action: string, look: SlackCardLook | null) {
  if (look) looks.set(action, look);
  else looks.delete(action);
}

/** The click's envelope from Bolt's signed body, or null when it names no person or conversation. */
export function slackClickEnvelope(body: unknown): SlackClickEnvelope | null {
  const payload = (body || {}) as Record<string, any>;
  const container = (payload.container || {}) as Record<string, unknown>;
  const userId = text(payload.user?.id);
  const channel = text(payload.channel?.id) || text(container.channel_id);
  if (!userId || !channel) return null;
  return {
    channel, userId,
    messageTs: text(container.message_ts) || text(payload.message?.ts),
    threadTs: text(container.thread_ts) || text(payload.message?.thread_ts),
    ephemeral: container.is_ephemeral === true,
  };
}

// The dialogs this process opened, by Slack's view id: the conversation and person each answers for.
export function createSlackDialogSessions({ now = Date.now, ttlMs = DIALOG_TTL_MS, max = DIALOG_MAX } = {}) {
  const sessions = new Map<string, { envelope: SlackClickEnvelope; action: string; at: number }>();
  const sweep = () => {
    for (const [id, entry] of sessions) if (now() - entry.at > ttlMs) sessions.delete(id);
    while (sessions.size > max) sessions.delete(sessions.keys().next().value as string);
  };
  return {
    remember(viewId: string, envelope: SlackClickEnvelope, action: string) {
      if (!viewId) return;
      sessions.delete(viewId);
      sessions.set(viewId, { envelope, action, at: now() });
      sweep();
    },
    // The dialog's envelope, only for the person it was opened for.
    find(viewId: string, userId: string): { envelope: SlackClickEnvelope; action: string } | null {
      sweep();
      const entry = sessions.get(viewId);
      return entry && entry.envelope.userId === userId ? { envelope: entry.envelope, action: entry.action } : null;
    },
    forget(viewId: string) { sessions.delete(viewId); },
    get size() { return sessions.size; },
  };
}
export type SlackDialogSessions = ReturnType<typeof createSlackDialogSessions>;
const defaultDialogs = createSlackDialogSessions();

const clip = (value: string, max: number): string => {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`;
};
const isCard = (value: UiCard | UiNotice): value is UiCard => Array.isArray((value as UiCard).body) && Array.isArray((value as UiCard).actions);
// A new state with something on it is a card; a title and a line is a notice.
function renderState(state: UiCard | UiNotice): SlackUiRender {
  if (isCard(state) && (state.body.length || state.actions.length || state.fields?.length)) return renderUiBlocks(state);
  return renderUiNoticeBlocks({ title: state.title, text: state.text });
}
// A modal that shows a title and a line (the notice's text sections, under the modal's own title), with nothing to submit.
function noticeView(title: string, line: string): Record<string, unknown> {
  return { type: "modal", title: { type: "plain_text", text: clip(title || "ChannelGate", VIEW_TITLE_MAX) },
    close: { type: "plain_text", text: "Close" }, blocks: renderUiNoticeBlocks({ title: title || "ChannelGate", text: line }).blocks.slice(1) };
}
// The first button of a card that opens a dialog: the action its submission answers as.
const dialogAction = (card: UiCard): string => {
  const button = card.actions.find((item) => item.kind === "action" && item.opens === "dialog");
  return button && button.kind === "action" ? button.action : "";
};
// The dialog `action` opens from this card (renderUiDialog: its first button of that action that
// opens one), with its origin sealed into the view so a restart does not lose it.
function dialogView(card: UiCard, action: string, envelope: SlackClickEnvelope, now: number) {
  const button = card.actions.find((item) => item.kind === "action" && item.action === action && item.opens === "dialog");
  const data = button && button.kind === "action" ? button.data : undefined;
  const sealed = sealCardDialog(action, card.ref ?? "", data, { conversationId: envelope.channel, actorId: envelope.userId,
    messageId: envelope.messageTs, threadKey: envelope.threadTs, ephemeral: envelope.ephemeral }, { now, ttlMs: DIALOG_TTL_MS });
  return renderUiDialog(card, { action, sealed });
}
// The origin a dialog's own data carries, for its submitter, as a click envelope (null: none, forged or expired).
function sealedDialog(decoded: { action: string; ref: string; data: Record<string, unknown> }, userId: string, now: number) {
  const origin = openCardDialog(decoded.action, decoded.ref, decoded.data, userId, { now });
  if (!origin) return null;
  const envelope: SlackClickEnvelope = { channel: origin.conversationId, userId: origin.actorId, messageTs: origin.messageId,
    threadTs: origin.threadKey, ephemeral: origin.ephemeral === true };
  return { envelope, action: decoded.action };
}

// An ephemeral card that lives in a thread is never replaced through its response_url: Slack shows
// the replacement in the channel pane as well as in the thread (recorded live, 2026-12-14: one
// Refresh left two private cards), and its documentation says nothing of a thread for an ephemeral
// replacement. Such a card is deleted through its response_url (`delete_original`, documented) and
// its successor posted with chat.postEphemeral and the card's thread_ts, so one card remains, in
// the thread. A top-level ephemeral card is replaced in place as before.
const replacesInPlace = (envelope: SlackClickEnvelope) => !envelope.threadTs;
async function dropEphemeral(respond: Respond, log: (message: string) => void): Promise<boolean> {
  try { await respond({ delete_original: true }); return true; }
  catch (error) { log(`[slack] card answer (delete) failed: ${(error as any)?.data?.error || (error as Error)?.message}`); return false; }
}

// The click's response_url, as the fallback of a Web API call Slack refused (the app is no longer in
// the conversation: not_in_channel, channel_not_found). It works for 30 minutes after the click
// whether or not the app is still a member. True when Slack accepted it.
async function respondOnce(respond: Respond, message: Record<string, unknown>, what: string, log: (message: string) => void): Promise<boolean> {
  try { await respond(message); return true; }
  catch (error) { log(`[slack] card answer (${what} via response_url) failed: ${(error as any)?.data?.error || (error as Error)?.message}`); return false; }
}

// The clicker's private answer: from an ephemeral card it replaces that card (in a thread: deletes it
// and posts the answer in its place); otherwise an ephemeral message, and where Slack refuses that
// (the app left the conversation) an ephemeral answer through the click's response_url. Ephemeral
// delivery can fail (scope or membership quirks) and a dead-looking button is the bug, so an answer
// that is not a refusal falls back to a visible thread reply naming the clicker.
async function answerPrivately(client: SlackUiClient, envelope: SlackClickEnvelope, message: { text: string; blocks?: SlackBlock[] },
  { respond, denied = false, log }: { respond?: Respond; denied?: boolean; log: (message: string) => void }) {
  if (envelope.ephemeral && respond) {
    if (replacesInPlace(envelope)) {
      try { await respond({ replace_original: true, response_type: "ephemeral", ...message }); return; }
      catch (error) { log(`[slack] card answer (replace) failed: ${(error as any)?.data?.error || (error as Error)?.message}`); }
    } else {
      await dropEphemeral(respond, log);
    }
  }
  try {
    await client.chat.postEphemeral({ channel: envelope.channel, user: envelope.userId,
      ...(envelope.threadTs ? { thread_ts: envelope.threadTs } : {}), ...message });
  } catch (error) {
    log(`[slack] card answer (ephemeral) failed: ${(error as any)?.data?.error || (error as Error)?.message}`);
    // Slack refuses chat.postEphemeral where the app is no longer a member, but still delivers a
    // click on a message it posted there, with a response_url that answers the clicker privately.
    if (respond && !envelope.ephemeral && await respondOnce(respond, { response_type: "ephemeral", replace_original: false, ...message }, "ephemeral", log)) return;
    if (!denied && envelope.threadTs) {
      await client.chat.postMessage({ channel: envelope.channel, thread_ts: envelope.threadTs, text: `<@${envelope.userId}> ${message.text}` }).catch(() => {});
    }
  }
}

const privateMessage = (result: CardActionResult): { text: string; blocks?: SlackBlock[] } => {
  const card = result.reply?.card;
  if (card) {
    try { return renderUiBlocks(card); } catch { /* too big for a message: the line below says the same */ }
  }
  return { text: mdToMrkdwn(result.reply?.text ?? result.text) };
};

/** The router's answer to a click on a message, as Slack shows it. */
export async function applySlackCardResult(client: SlackUiClient, envelope: SlackClickEnvelope, result: CardActionResult,
  { respond, triggerId = "", dialogs = defaultDialogs, log = console.warn, now = Date.now }:
  { respond?: Respond; triggerId?: string; dialogs?: SlackDialogSessions; log?: (message: string) => void; now?: () => number } = {}) {
  if (result.open) {
    const action = dialogAction(result.open);
    if (action && triggerId) {
      try {
        const opened = await client.views.open({ trigger_id: triggerId, view: dialogView(result.open, action, envelope, now()) }) as { view?: { id?: string } };
        dialogs.remember(text(opened?.view?.id), envelope, action);
        return;
      } catch (error) { log(`[slack] card dialog failed: ${(error as any)?.data?.error || (error as Error)?.message}`); }
    }
    // No dialog could open: its card is the clicker's answer.
    return answerPrivately(client, envelope, renderUiBlocks(result.open, { inputs: "inline" }), { respond, log });
  }
  if (result.form) {
    // One clicker's error is theirs alone: the form comes back to them, never onto the shared card.
    return answerPrivately(client, envelope, renderUiBlocks(result.form.form, { error: result.form.error, inputs: "inline" }), { respond, log });
  }
  if (result.final && result.remove) {
    // Closed: Slack's delete leaves nothing behind, so the card goes (the busy-thread card's Added to queue).
    const failed = (error: unknown) => { log(`[slack] card removal failed: ${(error as any)?.data?.error || (error as Error)?.message}`); return false; };
    if (envelope.ephemeral && respond) await respond({ delete_original: true }).catch(failed);
    else if (envelope.messageTs && client.chat.delete) {
      const deleted = await client.chat.delete({ channel: envelope.channel, ts: envelope.messageTs }).then(() => true, failed);
      // Refused where the app is no longer in the conversation: the click's response_url still deletes it.
      if (!deleted && respond) await respondOnce(respond, { delete_original: true }, "delete", log);
    }
    return;
  }
  if (result.final && result.replace) {
    const rendered = renderState(result.replace);
    if (envelope.ephemeral && respond && !replacesInPlace(envelope)) {
      // In a thread: the settled card goes back to the clicker in the thread, never in the channel pane.
      return answerPrivately(client, envelope, rendered, { respond, log });
    } else if (envelope.ephemeral && respond) {
      await respond({ replace_original: true, response_type: "ephemeral", ...rendered })
        .catch((error) => log(`[slack] card repaint failed: ${(error as any)?.data?.error || (error as Error)?.message}`));
      return;
    } else if (envelope.messageTs) {
      const updated = await client.chat.update({ channel: envelope.channel, ts: envelope.messageTs, ...rendered })
        .then(() => true, (error) => { log(`[slack] card repaint failed: ${(error as any)?.data?.error || (error as Error)?.message}`); return false; });
      // Refused where the app is no longer in the conversation: the click's response_url still
      // rewrites the clicked message for everyone.
      if (!updated && respond) await respondOnce(respond, { replace_original: true, ...rendered }, "replace", log);
    }
    // A settled card that also carries a private line (a card replaced by a newer one): the clicker
    // is told as well. An ephemeral card's replacement above is already the clicker's own answer.
    if (result.reply) return answerPrivately(client, envelope, privateMessage(result), { respond, denied: result.denied === true, log });
    return;
  }
  if (result.reply || !result.final) return answerPrivately(client, envelope, privateMessage(result), { respond, denied: result.denied === true, log });
}

async function routeClick(client: SlackUiClient, action: string, envelope: SlackClickEnvelope, data: Record<string, unknown>, values: Record<string, unknown>,
  { route = routeCardAction, transport }: SlackUiActionOptions): Promise<CardActionResult> {
  return route({
    platform: PLATFORM, conversationId: envelope.channel, actorId: envelope.userId, messageId: envelope.messageTs,
    // A Slack session is keyed by its thread: the thread the card sits in, or the card itself at top level.
    threadKey: envelope.threadTs || envelope.messageTs,
    action, data, values, transport: (await transport?.(action, envelope, client)) || {},
  });
}

/** One click on a `cgui:` button. Acked first; a link button needs nothing more. */
export async function handleSlackUiAction({ ack, body, client, respond }: { ack: Ack; body: unknown; client: SlackUiClient; respond?: Respond },
  options: SlackUiActionOptions = {}) {
  await ack();
  const log = options.log || console.warn;
  const envelope = slackClickEnvelope(body);
  if (!envelope) return;
  let decoded;
  try { decoded = decodeSlackUiAction(body); } catch (error) {
    const line = error instanceof UiSubmissionError ? error.message : UNREADABLE;
    return answerPrivately(client, envelope, { text: line }, { respond, denied: true, log });
  }
  if (!decoded) return;
  // The record the button names; without one, the action's own pattern refuses the click.
  const data: Record<string, unknown> = { ...decoded.data, ...(decoded.ref ? { r: decoded.ref } : {}) };
  return decideSlackClick(client, envelope, { action: decoded.action, data, values: decoded.values },
    { respond, triggerId: text((body as any)?.trigger_id) }, options);
}

/**
 * One click on a message, already acked: its action's look first (Slack's own refusals), then the
 * router, then the answer. A button posted before the card model enters here with the action and
 * data its card model twin carries.
 */
export async function decideSlackClick(client: SlackUiClient, envelope: SlackClickEnvelope,
  click: { action: string; data: Record<string, unknown>; values: Record<string, unknown> },
  { respond, triggerId = "" }: { respond?: Respond; triggerId?: string } = {}, options: SlackUiActionOptions = {}) {
  const log = options.log || console.warn;
  const dialogs = options.dialogs || defaultDialogs;
  const look = looks.get(click.action);
  try {
    const openDialog = async (card: UiCard): Promise<boolean> => {
      if (!triggerId) return false;
      const opened = await client.views.open({ trigger_id: triggerId, view: dialogView(card, click.action, envelope, (options.now || Date.now)()) }) as { view?: { id?: string } };
      dialogs.remember(text(opened?.view?.id), envelope, click.action);
      return true;
    };
    const apply = (result: CardActionResult) => applySlackCardResult(client, envelope, result, { respond, triggerId, dialogs, log, now: options.now });
    if (look?.before && !(await look.before({ client, envelope, ref: text(click.data.r), data: click.data, openDialog, apply }))) return;
    const result = await routeClick(client, click.action, envelope, click.data, click.values, options);
    if (look?.after) {
      if (result.failed) return answerPrivately(client, envelope, { text: CLICK_FAILED }, { respond, log });
      return await look.after(result, { client, envelope, apply: () => apply(result) });
    }
    return await apply(result);
  } catch (error) {
    log(`[slack] card click failed: ${(error as Error)?.message || error}`);
    return answerPrivately(client, envelope, { text: CLICK_FAILED }, { respond, log });
  }
}

/** The legacy "Check status" button of a background job: the job id is its value. */
export async function handleLegacyBgjobStatus({ ack, body, action, client, respond }:
  { ack: Ack; body: unknown; action: unknown; client: SlackUiClient; respond?: Respond }, options: SlackUiActionOptions = {}) {
  await ack();
  const envelope = slackClickEnvelope(body);
  if (!envelope) return;
  const log = options.log || console.warn;
  try {
    const result = await routeClick(client, BACKGROUND_STATUS_ACTION, envelope, { id: text((action as any)?.value) }, {}, options);
    return await applySlackCardResult(client, envelope, result, { respond, dialogs: options.dialogs, log });
  } catch (error) {
    log(`[slack] card click failed: ${(error as Error)?.message || error}`);
    return answerPrivately(client, envelope, { text: CLICK_FAILED }, { respond, log });
  }
}

/**
 * The submission of a dialog a card opened. The modal stays open on a "checking" line (the ack),
 * the router decides, and the dialog then shows either the form again with its error or the outcome;
 * a settled outcome also repaints the card the dialog was opened from. A dialog this process did not
 * open (a restart came between) answers for the origin its own sealed data names, after exactly the
 * same checks; without valid, unexpired sealed data for its submitter it has expired.
 */
export async function handleSlackUiView({ ack, body, client }: { ack: Ack; body: unknown; client: SlackUiClient },
  options: SlackUiActionOptions = {}) {
  const log = options.log || console.warn;
  const dialogs = options.dialogs || defaultDialogs;
  const payload = (body || {}) as Record<string, any>;
  const viewId = text(payload.view?.id);
  const title = text(payload.view?.title?.text);
  const userId = text(payload.user?.id);
  let session = viewId ? dialogs.find(viewId, userId) : null;
  let read;
  try { read = decodeSlackUiAction(body); } catch (error) {
    if (session) return ack({ response_action: "update", view: noticeView(title, error instanceof UiSubmissionError ? error.message : UNREADABLE) });
  }
  if (!session && read && userId) session = sealedDialog(read, userId, (options.now || Date.now)());
  if (!session || !read || read.action !== session.action) return ack({ response_action: "update", view: noticeView(title, DIALOG_EXPIRED) });
  // The seal is the dialog's own, never the action's data.
  const decoded = { ...read, data: withoutCardDialogSeal(read.data) };
  const look = looks.get(decoded.action);
  if (look?.submit) {
    // The look checks the submission and acks the dialog itself (its errors, or closing it).
    const data: Record<string, unknown> = { ...decoded.data, ...(decoded.ref ? { r: decoded.ref } : {}) };
    let acked = false;
    const once: Ack = (response) => { acked = true; return ack(response); };
    let values: Record<string, unknown> | null;
    try {
      values = await look.submit({ ack: once, envelope: session.envelope, ref: decoded.ref, data, values: decoded.values as Record<string, unknown>,
        fieldError: (id, message) => ({ response_action: "errors", errors: { [`${SLACK_UI_ACTION_PREFIX}in:${id}`]: message } }),
        notice: (message) => ({ response_action: "update", view: noticeView(title, message) }) });
    } catch (error) {
      log(`[slack] card dialog failed: ${(error as Error)?.message || error}`);
      if (!acked) await ack({ response_action: "update", view: noticeView(title, CLICK_FAILED) });
      return;
    }
    if (!values) return;
    dialogs.forget(viewId);
    return decideSlackSubmission(client, session.envelope, { action: decoded.action, data, values }, options);
  }
  await ack({ response_action: "update", view: noticeView(title, "Checking your answers…") });
  const show = (view: Record<string, unknown>) => client.views.update({ view_id: viewId, view })
    .catch((error) => log(`[slack] card dialog update failed: ${(error as any)?.data?.error || (error as Error)?.message}`));
  try {
    return await decideDialog(client, session, decoded, viewId, title, show, options, dialogs, log);
  } catch (error) {
    // The dialog says "Checking your answers…" until this line replaces it.
    log(`[slack] card dialog failed: ${(error as Error)?.message || error}`);
    return show(noticeView(title, CLICK_FAILED));
  }
}

/**
 * A dialog submission its action's look has already checked and acked: the router decides, and the
 * look says what follows (or, without one, the clicker is told the outcome privately). A dialog
 * opened before the card model enters here too.
 */
export async function decideSlackSubmission(client: SlackUiClient, envelope: SlackClickEnvelope,
  click: { action: string; data: Record<string, unknown>; values: Record<string, unknown> }, options: SlackUiActionOptions = {}) {
  const log = options.log || console.warn;
  const look = looks.get(click.action);
  try {
    const result = await routeClick(client, click.action, envelope, click.data, click.values, options);
    if (result.failed) return answerPrivately(client, envelope, { text: CLICK_FAILED }, { log });
    const apply = () => applySlackCardResult(client, envelope, result, { dialogs: options.dialogs, log, now: options.now });
    if (look?.after) return await look.after(result, { client, envelope, apply });
    return await apply();
  } catch (error) {
    log(`[slack] card dialog failed: ${(error as Error)?.message || error}`);
    return answerPrivately(client, envelope, { text: CLICK_FAILED }, { log });
  }
}

async function decideDialog(client: SlackUiClient, session: any, decoded: any, viewId: string, title: string,
  show: (view: Record<string, unknown>) => Promise<unknown>, options: SlackUiActionOptions, dialogs: SlackDialogSessions,
  log: (message: string) => void) {
  const data: Record<string, unknown> = { ...decoded.data, ...(decoded.ref ? { r: decoded.ref } : {}) };
  const result = await routeClick(client, decoded.action, session.envelope, data, decoded.values, options);
  if (result.form) {
    try { return await show(renderUiDialog(result.form.form, { action: decoded.action, error: result.form.error }) as unknown as Record<string, unknown>); }
    catch { return show(noticeView(title, result.form.error)); }
  }
  // The dialog now shows its outcome, with nothing left to submit.
  dialogs.forget(viewId);
  if (result.final && result.replace) {
    const rendered = renderState(result.replace);
    if (session.envelope.messageTs && !session.envelope.ephemeral) {
      await client.chat.update({ channel: session.envelope.channel, ts: session.envelope.messageTs, ...rendered })
        .catch((error) => log(`[slack] card repaint failed: ${(error as any)?.data?.error || (error as Error)?.message}`));
    }
    return show(noticeView(result.replace.title || title, result.replace.text || result.text));
  }
  return show(noticeView(title, result.reply?.text ?? result.text));
}

/** The one Bolt handler for neutral card buttons and the one for their dialogs (and the legacy job button). */
export function registerSlackUiActions(app: { action: (...args: any[]) => unknown; view: (...args: any[]) => unknown },
  options: SlackUiActionOptions = {}) {
  const prefix = new RegExp(`^${SLACK_UI_ACTION_PREFIX}`);
  app.action(prefix, (args: any) => handleSlackUiAction(args, options));
  app.view(prefix, (args: any) => handleSlackUiView(args, options));
  app.action(LEGACY_BGJOB_STATUS_ACTION_ID, (args: any) => handleLegacyBgjobStatus(args, options));
}
