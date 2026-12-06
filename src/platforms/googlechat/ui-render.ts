// Google Chat's renderer of the neutral card model (../ui-intent.ts): a UiCard as ONE Cards v2
// card, a settled notice as a card with nothing to click, and a click decoded back into
// `{ action, ref, values }` against the card that was rendered.
//
// - The title is the card header; an optional error line, the card's blocks, then its inputs (each
//   question a paragraph above its input: Chat cuts a long input label short). A card with no blocks
//   shows its plain-text fallback in place of inputs no click could answer (and when it has none), as
//   the text rung (../ui-text.ts) does. Every piece of text is escaped before Chat reads it as HTML
//   (cards.js chatText); a text block or fallback over TEXT_CHARS characters is cut there and says
//   how many characters it hid, never silently.
// - An action button is cards.js chatAction: its parameters are `cgAction`, `stateId` and
//   `{ r: ref, ...sealed }` and the button's own data (which of several answers of one action it
//   is), nothing else, so a click names the card's durable record and never an identity, session
//   or harness. On a card holding an input the click reader copies into the parameters
//   (READER_FORMS), a button that submits no inputs carries the reader's `cgInputs: "none"`. A button that opens a dialog is chatDialogAction where the
//   connection has dialogs (`capabilities.modals`). A link is chatLink. Chat buttons carry no style
//   here, as no card before this renderer gave them one.
// - A preview is model-written text the card model shows fenced: escaped in a monospace block, cut
//   at its `max` characters, then the truncation notice saying how many it hid. A person is the
//   Chat mention `<users/ID>` for a Chat user resource name (never `users/all`); anyone else is
//   their display name when the caller knows it, otherwise "someone". The raw id never shows as text:
//   a gateway record usually keeps a Chat person by e-mail, so a caller passes the record's resource
//   name (`users/N`) as the block's userId, or `personName`.
// - It always ends with card-controls.ts finalizeChatCard for THIS connection: without click
//   delivery (Pub/Sub, `buttons: false`) the action buttons and the inputs (with the question above
//   each) disappear and links remain; a card left with nothing is `null`, and the caller sends the
//   text rung instead.
// - A card over Chat's size limit (cards.js validateChatCard: escaping can grow model-written text
//   several times over) THROWS, as the Teams renderer does: a caller showing model-controlled text
//   catches it and sends the text rung (../ui-text.ts renderUiText) instead.
//
// Who may click, and what a click does, is the feature's; this module renders and decodes only.
import {
  readUiSubmission, uiCardOfForm, uiPreviewCut, UiSubmissionError,
  type UiActionButton, type UiBlock, type UiCard, type UiField, type UiForm, type UiNotice, type UiRawSubmission, type UiSubmission,
} from "../ui-intent.ts";
import { chatAction, chatButtons, chatCard, chatDialogAction, chatLink, chatText, escapeCardText, validateChatCard } from "./cards.js";
import { finalizeChatCard } from "./card-controls.ts";

type Json = Record<string, any>;
export interface ChatUiRenderOptions {
  /** The live connection's capabilities: `buttons` (clicks arrive) and `modals` (dialogs open). */
  capabilities: { buttons?: unknown; modals?: unknown } | null | undefined;
  /** A refusal shown under the title (a form re-rendered after a refused submission). */
  error?: string;
  /** Fixed scalars added to every action's parameters beside the ref (a seal, a revision). */
  sealed?: Record<string, string | number | boolean>;
  /** The parameter that carries the ref. Cards posted before this renderer name theirs differently (questions: `q`). */
  refKey?: string;
  /** A person's display name, for one who is not a Chat user resource (`users/N`, which is mentioned):
   *  an e-mail or any other id is never shown, so without a name such a person shows as "someone". */
  personName?: (userId: string) => string | null | undefined;
}
export interface ChatUiClick { action: string; ref: string; values: UiSubmission }

// The parameter names the click reader (controls.js googleChatActionData) drops or owns, and the
// form-input names it fills from a card's inputs or a dialog's (controls.js FORMS and DIALOG_FORMS,
// mirrored here; test/googlechat-ui-render.test.ts checks them against the reader): a sealed field
// must not use one, or its click would not read it back.
const RESERVED = new Set(["__proto__", "prototype", "constructor", "actorId", "userId", "ownerId", "channelId", "conversationId", "threadKey",
  "cgAction", "stateId", "cgInputs"]);
const READER_FORMS = /^(?:(?:channel|thread)_(?:engine|license|also|model|effort)|access_(?:mode|access|manageAccess|autoMode|cleanMode|allowNetwork|skillRuntimeSwap|approvedEngines|allowedUsers|managers)|config_(?:workDir|extraFolders|driveFolder|agentDescription|agentExamples|agentHidden)|skillTemplate|resumeCommand|scope|comment|settingsPage)$/;
const READER_DIALOG_FORMS = /^(?:variable(?:Scope|Name|Value|HostsMode|Hosts)|composioToken(?:Label)?|makeToolbox(?:Url|Key)|personalComposioToken|emailScope|name|address|displayName|(?:imap|smtp)(?:Host|Port|User|Password))$/;
const readerOwns = (key: string): boolean => RESERVED.has(key) || READER_FORMS.test(key) || READER_DIALOG_FORMS.test(key);
// The click reader refuses a parameter value over 8000 characters and parameters over 16 KiB
// (JSON): a card holding either would render a button whose every click is refused.
const PARAMETER_CHARS = 8000;
const PARAMETERS_BYTES = 16_384;
const DATA_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
// A Chat user resource name, the only id a `<users/…>` mention addresses; `all` and `app` are not people.
const CHAT_USER = /^users\/([A-Za-z0-9_-]{1,128})$/;
// cards.js chatText's own cut: a longer text block says what it hid instead.
const TEXT_CHARS = 2400;

function fieldWidgets(field: UiField): Json[] {
  if (field.kind === "text") {
    return [chatText(field.label), { textInput: { name: field.id, label: "Your answer", type: field.multiline ? "MULTIPLE_LINE" : "SINGLE_LINE",
      ...(field.value ? { value: field.value } : {}) } }];
  }
  return [chatText(field.label), { selectionInput: { name: field.id, label: field.kind === "multi-choice" ? "Choose any" : "Choose one",
    type: field.kind === "multi-choice" ? "CHECK_BOX" : "RADIO_BUTTON",
    items: field.options.map((item) => ({ text: item.label, value: item.value, selected: field.selected.includes(item.value) })) } }];
}

const paragraph = (html: string): Json => ({ textParagraph: { text: html } });

// chatText, except that text over TEXT_CHARS characters is cut on a character and says how many it hid.
function textWidgets(value: string): Json[] {
  if (value.length <= TEXT_CHARS) return [chatText(value)];
  const { shown, hidden } = uiPreviewCut({ kind: "preview", text: value, max: TEXT_CHARS });
  const kept = paragraph(escapeCardText(shown).replace(/\r?\n/g, "<br>"));
  return hidden > 0 ? [kept, chatText(`[Text truncated — ${hidden} more characters not shown]`)] : [kept];
}

function personText(userId: string, personName: ChatUiRenderOptions["personName"]): string {
  const resource = CHAT_USER.exec(userId);
  if (resource && !/^(?:all|app)$/i.test(resource[1])) return `<users/${resource[1]}>`;
  const name = String(personName?.(userId) ?? "").replace(/[\r\n]+/g, " ").trim();
  return name ? escapeCardText(Array.from(name).slice(0, 80).join("")) : "someone";
}

function blockWidgets(item: UiBlock, personName: ChatUiRenderOptions["personName"]): Json[] {
  switch (item.kind) {
    case "text": return textWidgets(item.md);
    case "preview": {
      const { shown, hidden } = uiPreviewCut(item);
      const literal = paragraph(`<pre><code>${escapeCardText(shown).replace(/\r?\n/g, "<br>")}</code></pre>`);
      return hidden > 0 ? [literal, chatText(`[Preview truncated — ${hidden} more characters not shown]`)] : [literal];
    }
    case "person":
      return [paragraph(`${escapeCardText(item.prefix ?? "")}${personText(item.userId, personName)}${escapeCardText(item.suffix ?? "")}`)];
    case "facts":
      return [paragraph(item.items.map(([label, value]) => `<b>${escapeCardText(label)}</b>: ${escapeCardText(value)}`.replace(/\r?\n/g, "<br>")).join("<br>"))];
  }
}

function sealedData(card: UiCard, refKey: string, sealed: ChatUiRenderOptions["sealed"]): Record<string, string | number | boolean> {
  const inputs = new Set((card.fields || []).map((field) => field.id));
  const data: Record<string, string | number | boolean> = {};
  if (!DATA_KEY.test(refKey) || readerOwns(refKey) || inputs.has(refKey)) throw new TypeError(`A card cannot carry its ref as ${refKey}.`);
  if (card.ref !== undefined) data[refKey] = card.ref;
  for (const [key, value] of Object.entries(sealed || {})) {
    if (!DATA_KEY.test(key) || readerOwns(key) || key === refKey || inputs.has(key)) throw new TypeError(`A card cannot seal the field ${key}.`);
    // A number that is not finite would travel as JSON `null` and be read back as one.
    if (!["string", "number", "boolean"].includes(typeof value) || (typeof value === "number" && !Number.isFinite(value))) {
      throw new TypeError(`A sealed card field must be a scalar (${key}).`);
    }
    if (JSON.stringify(value).length > PARAMETER_CHARS) throw new TypeError(`A sealed card field is too long (${key}).`);
    data[key] = value;
  }
  return data;
}

// A button's own data (ui-intent.ts `data`) beside the card's: never a key the click reader owns
// outright, the ref, an input's or a sealed field's. A key the reader fills from a form input of that
// name (`scope`) is named only by a button that submits no inputs, whose click then says so.
function buttonData(button: UiActionButton, card: UiCard, refKey: string, data: Record<string, unknown>): Record<string, string> {
  const inputs = new Set((card.fields || []).map((field) => field.id));
  for (const key of Object.keys(button.data || {})) {
    const formNamed = READER_FORMS.test(key) || READER_DIALOG_FORMS.test(key);
    if (!DATA_KEY.test(key) || RESERVED.has(key) || (formNamed && button.submitsInputs) || key === refKey || inputs.has(key) || Object.hasOwn(data, key)) {
      throw new TypeError(`Card action ${button.action} cannot carry the field ${key}.`);
    }
  }
  return { ...button.data };
}

// `mergesInputs`: the card holds an input the click reader copies into a click's parameters
// (READER_FORMS). A button that does not submit the inputs then says so (`cgInputs: "none"`, the
// reader's own marker), as Teams' `associatedInputs: "none"` does; a card without one is unchanged.
function buttonOf(button: UiCard["actions"][number], data: Record<string, string | number | boolean>, dialogs: boolean,
  { card, refKey, mergesInputs }: { card: UiCard; refKey: string; mergesInputs: boolean }): Json {
  if (button.kind === "link") return chatLink(button.label, button.url);
  const own = buttonData(button, card, refKey, data);
  const formNamed = Object.keys(own).some((key) => READER_FORMS.test(key) || READER_DIALOG_FORMS.test(key));
  const parametersOf = { ...data, ...own, ...(!button.submitsInputs && (mergesInputs || formNamed) ? { cgInputs: "none" } : {}) };
  const made = button.opens === "dialog" && dialogs ? chatDialogAction(button.label, button.action, "", parametersOf) : chatAction(button.label, button.action, "", parametersOf);
  const parameters = Object.fromEntries(made.onClick.action.parameters.map(({ key, value }: Json) => [key, value]));
  if (Buffer.byteLength(JSON.stringify(parameters)) > PARAMETERS_BYTES) throw new TypeError(`Card action ${button.action} carries too much to be read back.`);
  return made;
}

/** The card for this connection, or null when nothing on it could be shown (send the text rung). */
export function renderUiCard(card: UiCard, { capabilities, error = "", sealed, refKey = "r", personName }: ChatUiRenderOptions): Json | null {
  const clicks = capabilities?.buttons === true;
  const fields = card.fields || [];
  // Without blocks the plain text stands in for the inputs, unless a click could answer them here.
  const shown = card.body.length ? card.body.flatMap((item) => blockWidgets(item, personName)) : fields.length && clicks ? [] : textWidgets(card.text);
  const data = sealedData(card, refKey, sealed);
  const mergesInputs = fields.some((field) => READER_FORMS.test(field.id));
  const buttons = card.actions.map((button) => buttonOf(button, data, capabilities?.modals === true, { card, refKey, mergesInputs }));
  // An input (and the question above it) only matters to a click; where none arrives it is left out.
  const kept = [...(error ? [chatText(`⚠️ ${error}`)] : []), ...shown, ...(clicks ? fields.flatMap(fieldWidgets) : [])];
  const finished = finalizeChatCard(chatCard(card.title, [...kept, ...(buttons.length ? [chatButtons(buttons)] : [])]), { buttons: clicks });
  return finished ? validateChatCard(finished) : null;
}

/** A settled card: its title and its text, nothing to click. */
export function renderUiNotice(notice: UiNotice): Json {
  return chatCard(notice.title, [chatText(notice.text)]);
}

// Chat hands every input back as a list of strings under its name (`formInputs`).
export function chatUiSubmission(fields: readonly UiField[], formInputs: Json | null | undefined): UiRawSubmission {
  const out: UiRawSubmission = {};
  for (const field of fields) {
    const values = formInputs && Object.hasOwn(formInputs, field.id) ? formInputs[field.id]?.stringInputs?.value : undefined;
    if (Array.isArray(values)) out[field.id] = values;
  }
  return out;
}

const isForm = (value: UiCard | UiForm): value is UiForm => value.actions.some((item) => !("kind" in item));

// A verified click (controls.js: the event's names checked, `action` and `data` read by
// googleChatActionData) read against the card it claims to answer: an action the card does not
// offer, or another record's ref, is refused; inputs come from the event's own `formInputs` through
// readUiSubmission (the declared inputs and options only), and only for an action that submits them.
export function decodeChatUiClick(event: { formInputs?: Json | null; commonEventObject?: { formInputs?: Json | null } | null },
  click: { action: string; data: Record<string, unknown> }, rendered: UiCard | UiForm, { refKey = "r" }: { refKey?: string } = {}): ChatUiClick {
  const card = isForm(rendered) ? uiCardOfForm(rendered) : rendered;
  // Of several buttons of one action, the one whose own data the click carries.
  const button = card.actions.find((item) => item.kind === "action" && item.action === click.action
    && Object.entries(item.data || {}).every(([key, value]) => click.data && Object.hasOwn(click.data, key) && click.data[key] === value));
  if (!button || button.kind !== "action") throw new UiSubmissionError("That card does not offer this action. Use the latest card.");
  const supplied = click.data && Object.hasOwn(click.data, refKey) ? click.data[refKey] : undefined;
  const ref = typeof supplied === "string" ? supplied : "";
  if ((card.ref ?? "") !== ref) throw new UiSubmissionError("That card belongs to another request. Use the latest card.");
  const fields = card.fields || [];
  const form: UiForm = { ref, title: card.title, text: card.text, fields, actions: [] };
  const inputs = event?.formInputs ?? event?.commonEventObject?.formInputs;
  return { action: button.action, ref, values: button.submitsInputs ? readUiSubmission(form, chatUiSubmission(fields, inputs)) : {} };
}
