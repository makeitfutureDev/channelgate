// Native Google Chat dialogs for conversation settings and variables (HTTP endpoint connection).
//
// Where Slack opens a modal, Google Chat opens a dialog: a button whose action carries
// `interaction: "OPEN_DIALOG"` makes Chat send a REQUEST_DIALOG event, and the card in the
// SYNCHRONOUS answer to that event becomes the dialog. Every click inside it is a SUBMIT_DIALOG
// event answered the same way, with the updated card; closing it is CANCEL_DIALOG. Google documents
// two answer shapes (developers.google.com/workspace/chat/dialogs and …/add-ons/chat/dialogs):
//   standalone Chat app  { actionResponse: { type: "DIALOG", dialogAction: { dialog: { body } } } }
//                        close: dialogAction.actionStatus { statusCode, userFacingMessage }
//   Workspace add-on     { action: { navigations: [{ pushCard: card }] } }
//                        close: navigations [{ endNavigation: { action: "CLOSE_DIALOG" } }] (+ notification)
//
// A dialog is visible only to the person who opened it, so it is the PRIVATE settings window, as
// Teams' task module is: personal and organization variables and the requester's own connections
// appear, and a credential may be typed into it. Values stay write-only — no input is ever
// prefilled with one, and a submitted value is never echoed, logged or queued: dialog events are
// handled inside the HTTP request (transport.js) and never enter the durable inbox.
//
// Authority: the opening button is a sealed reply-menu action (reply-menu.js) bound to the space,
// the session and the requester; Google's verified envelope names the clicker and the space. Each
// later click names an opaque dialog state that only its opener, in its own space, may use, and the
// shared settings policy re-authorizes the clicker on every action.
import { randomUUID } from "node:crypto";
import { getChannelEntry, getChannelMeta } from "../../config/store.js";
import { acquireKeyedLock } from "../../util/keyed-lock.js";
import { redactSecretValues } from "../../util/redact.js";
import { verifyMenuAction } from "./reply-menu.js";
import { isSpaceName, isMessageName, isThreadName } from "./api.js";
import { chatAction, chatButtons, chatCard, chatText, controlError } from "./cards.js";
import { buildGoogleChatSettings, handleGoogleChatSettings } from "./settings.js";

type Json = Record<string, any>;
export type DialogEventType = "REQUEST_DIALOG" | "SUBMIT_DIALOG" | "CANCEL_DIALOG" | string;

// Google waits about 30 seconds for the synchronous answer; leave room for the network.
export const DIALOG_DEADLINE_MS = 25_000;
export const DIALOG_TTL_MS = 15 * 60_000;
// The reply-menu kinds that open the settings window, and the page each opens on.
const DIALOG_KINDS: Record<string, string> = { settings: "general", secrets: "secrets" };
// Input names whose submitted strings are credentials: redacted out of any message we show.
const SECRET_INPUTS = ["variableValue", "composioToken", "makeToolboxKey", "personalComposioToken", "imapPassword", "smtpPassword"];

export function dialogResponse({ addOn = false, card }: { addOn?: boolean; card: Json }): Json {
  return addOn ? { action: { navigations: [{ pushCard: card }] } }
    : { actionResponse: { type: "DIALOG", dialogAction: { dialog: { body: card } } } };
}

export function closeDialogResponse({ addOn = false, text = "", ok = true }: { addOn?: boolean; text?: string; ok?: boolean } = {}): Json {
  const message = String(text || "").slice(0, 300);
  if (addOn) return { action: { navigations: [{ endNavigation: { action: "CLOSE_DIALOG" } }], ...(message ? { notification: { text: message } } : {}) } };
  return { actionResponse: { type: "DIALOG", dialogAction: { actionStatus: { statusCode: ok ? "OK" : "INVALID_ARGUMENT", ...(message ? { userFacingMessage: message } : {}) } } } };
}

interface DialogState {
  message: Json;
  entry: Json;
  meta: Json;
  sessionKey: string;
  tab: string;
  dialog: true;
  expires: number;
  [key: string]: unknown;
}

export interface GoogleChatDialogOptions {
  connector: Json;
  authorize: (grant: Json, options: Json) => Promise<Json>;
  actionData: (event: Json, options: { dialog: boolean }) => { action: string; data: Json };
  controlMessage: (error: unknown) => string;
  now?: () => number;
  deadlineMs?: number;
  log?: { warn?: (message: string) => void };
}

// The verified, normalized dialog event names a real space, an optional message and thread in it,
// and a person. Anything else is refused before any state is read.
function verifiedEvent(event: Json): boolean {
  const space = String(event?.rawConversationId || "");
  return isSpaceName(space) && event.conversationId === `gchat:${space}` && Boolean(event.userId)
    && (!event.messageId || (isMessageName(event.messageId) && String(event.messageId).startsWith(`${space}/messages/`)))
    && (!event.threadKey || (isThreadName(event.threadKey) && String(event.threadKey).startsWith(`${space}/threads/`)));
}

export function createGoogleChatDialogs({ connector, authorize, actionData, controlMessage, now = Date.now, deadlineMs = DIALOG_DEADLINE_MS, log = console }: GoogleChatDialogOptions) {
  const states = new Map<string, DialogState>();
  const prune = () => {
    for (const [id, state] of states) if (state.expires <= now()) states.delete(id);
    while (states.size >= 500) states.delete(states.keys().next().value as string);
  };
  const render = (addOn: boolean, card: Json) => {
    const body = typeof connector.renderCard === "function" ? connector.renderCard(card) : card;
    if (!body) throw new Error("The settings window could not be rendered.");
    return dialogResponse({ addOn, card: body });
  };

  async function open(event: Json, action: string, data: Json): Promise<{ id: string; state: DialogState }> {
    const sealed = verifyMenuAction(action, data);
    if (!sealed || !DIALOG_KINDS[sealed.kind] || sealed.conversationId !== event.rawConversationId
      || (sealed.authorId && sealed.authorId !== event.userId)) throw controlError("These buttons belong to the original requester and conversation.");
    const entry = await getChannelEntry(event.conversationId);
    const meta = entry && await getChannelMeta(entry.slug);
    if (!entry || !meta) throw controlError("Conversation no longer exists.");
    prune();
    const id = randomUUID();
    const state: DialogState = {
      message: { ...event, isDM: Boolean(meta.isDM), raw: { senderName: event.raw?.senderName || event.userResourceName || "" } },
      entry, meta, sessionKey: sealed.sessionKey, tab: DIALOG_KINDS[sealed.kind], dialog: true, expires: now() + DIALOG_TTL_MS,
    };
    return { id, state };
  }

  async function answer(event: Json, { type, addOn }: { type: DialogEventType; addOn: boolean }, scope: { submitted: Json; release: (() => void) | null; stateId: string }): Promise<Json> {
    if (type === "CANCEL_DIALOG") {
      const id = String(event.action?.parameters?.stateId || "");
      const state = states.get(id);
      if (state && state.message.userId === event.userId) states.delete(id);
      return closeDialogResponse({ addOn });
    }
    const { action, data } = actionData(event, { dialog: true });
    scope.submitted = data;
    if (action.startsWith("menu.")) {
      const { id, state } = await open(event, action, data);
      const card = await buildGoogleChatSettings(state, id, { connector, authorize });
      states.set(id, state);
      scope.stateId = id;
      return render(addOn, card);
    }
    if (!action.startsWith("settings.") || action === "settings.private") throw new Error("Unsupported settings action.");
    scope.stateId = String(data.stateId || "");
    scope.release = await acquireKeyedLock("googlechat-dialogs", scope.stateId);
    prune();
    const state = states.get(scope.stateId);
    if (!state || state.message.userId !== event.userId || state.message.conversationId !== event.conversationId) {
      throw controlError("This settings window expired or belongs to another requester. Close it and open settings again.");
    }
    state.expires = now() + DIALOG_TTL_MS;
    return render(addOn, await handleGoogleChatSettings(action, data, state, scope.stateId, { connector, authorize }));
  }

  // Never throws: every outcome is an answer Chat can show inside the dialog.
  async function onDialog(event: Json, { type = "SUBMIT_DIALOG", addOn = false }: { type?: DialogEventType; addOn?: boolean } = {}): Promise<Json> {
    if (!verifiedEvent(event)) return closeDialogResponse({ addOn, text: "This window is unavailable. Open settings again from the conversation.", ok: false });
    const scope = { submitted: {} as Json, release: null as (() => void) | null, stateId: "" };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), deadlineMs); });
    try {
      // The lock is released when the work itself settles, never at the deadline: a late action
      // still finishes before another click on the same window can start.
      const work = answer(event, { type, addOn }, scope).finally(() => scope.release?.());
      work.catch(() => {});
      const outcome = await Promise.race([work, deadline]);
      if (outcome === "timeout") {
        log.warn?.("[googlechat] settings window answer exceeded its deadline");
        return closeDialogResponse({ addOn, ok: false, text: "Settings took too long to answer. Reopen settings and check the current values before trying again." });
      }
      return outcome;
    } catch (error) {
      log.warn?.("[googlechat] settings window action could not be completed");
      const secrets = SECRET_INPUTS.map(name => scope.submitted?.[name]).filter((value): value is string => typeof value === "string");
      const reason = redactSecretValues(controlMessage(error), secrets);
      const state = scope.stateId ? states.get(scope.stateId) : null;
      const widgets: Json[] = [chatText(reason)];
      if (state) widgets.push(chatButtons([chatAction("Back to settings", "settings.page", scope.stateId, { page: String(state.tab || "agent") })]));
      try { return render(addOn, chatCard("Action unavailable", widgets)); }
      catch { return closeDialogResponse({ addOn, ok: false, text: reason }); }
    } finally {
      clearTimeout(timer);
    }
  }

  return { onDialog, stop() { states.clear(); }, get size() { return states.size; } };
}
