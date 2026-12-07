// Slack's renderer of the neutral card model (../platforms/ui-intent.ts): a UiCard (or a UiForm)
// as Block Kit message blocks, its inputs as a modal view when a button opens a dialog, a settled
// notice as blocks with nothing to click, and a click (block_actions) or a dialog submission
// (view_submission) decoded back into `{ action, ref, values }`.
//
// - The title is a header block. A text block is the feature's Markdown through format.js
//   mdToMrkdwn (which escapes Slack's control characters), split under the section limit. Plain
//   text (a card's fallback, a notice, an error line) is a plain_text section: never markup.
// - A preview is model-written text shown fenced with approvals' fencedPreview rule (an embedded
//   fence is broken, a cut always says how many characters it hid), its `&`, `<` and `>` escaped
//   so a mention or a broadcast in it stays literal, and cut to fit one section.
// - A person is `<@ID>`, or requesterLabel's words for the HTTP API and agent principals (neither
//   is a Slack user); anything else shows as "someone", never as raw markup.
// - An action button's action_id is `cgui:<action>:<index>` and its value is the JSON
//   `{ r: ref, ...sealed, ...button data }` and nothing else, so a click names the card's durable record and never
//   an identity, session or harness. A link is a url button whose action_id `cgui::<index>` names
//   no action: its click only needs an ack.
// - Inputs are input blocks: inline in the message, or (when a button opens a dialog) in the modal
//   view renderUiDialog builds, whose callback_id and private_metadata carry what that button would.
// - Slack's 50-block cap of a message (100 in a modal) is enforced: overflow throws.
//
// Who may click, and what a click does, is the feature's; this module renders and decodes only.
import { isAgentPrincipal, isApiPrincipal, agentPrincipalSlug } from "../config/api-principal.js";
import {
  readUiSubmission, uiCardOfForm, uiPreviewCut, UiSubmissionError,
  type UiBlock, type UiCard, type UiField, type UiForm, type UiNotice, type UiSubmission,
} from "../platforms/ui-intent.ts";
import { chunkMrkdwn, mdToMrkdwn } from "./format.js";

// The preview is model-controlled text inside a mrkdwn fence: a ``` in the content would close
// the fence early and let the remainder render as styled prose (disguising what's approved), and
// silent clipping would let a long command's tail execute unseen. Break embedded fences with a
// zero-width space and always SAY when content was cut.
const PREVIEW_MAX = 2800;
const fenced = (shown: string, hidden: number): string =>
  `\`\`\`${shown.replaceAll("```", "`​`​`")}\`\`\`${hidden > 0 ? `\n⚠️ _+${hidden} more characters NOT shown above._` : ""}`;

export function fencedPreview(raw: unknown): string {
  if (!raw) return "";
  const text = String(raw);
  return `\n${fenced(text.slice(0, PREVIEW_MAX), text.length - PREVIEW_MAX)}`;
}

// Who a card credits with the request. The HTTP run API principal is not a Slack user, so a raw
// `<@api>` would render as broken markup; name the API instead.
// A delivered agent message's turn (gateway/agent-mail.js) is another channel's agent — also no
// Slack user; name the channel it came from.
export function requesterLabel(authorId: string): string {
  if (isApiPrincipal(authorId)) return "An HTTP API run";
  if (isAgentPrincipal(authorId)) return `The agent from #${agentPrincipalSlug(authorId)}`;
  return `<@${authorId}>`;
}

export type SlackBlock = Record<string, unknown>;
export interface SlackUiRender { text: string; blocks: SlackBlock[] }
export interface SlackModalView {
  type: "modal";
  callback_id: string;
  private_metadata: string;
  title: { type: "plain_text"; text: string };
  submit: { type: "plain_text"; text: string };
  close: { type: "plain_text"; text: string };
  blocks: SlackBlock[];
}
export type SealedFields = Record<string, string | number | boolean>;
export interface SlackUiRenderOptions {
  /** A refusal shown under the title (a form re-rendered after a refused submission). */
  error?: string;
  /** Fixed scalars added to every action's value beside the ref (a seal, a revision). */
  sealed?: SealedFields;
  /** Where the inputs go: in the message, or only in the dialog a button opens. Default: "dialog" when a button opens one. */
  inputs?: "inline" | "dialog";
  /**
   * The message's own line, already Slack mrkdwn the gateway wrote (a reminder with its live
   * mentions and @channel), shown in place of the card's title and body: Slack hides a message's
   * text once it has blocks, so this keeps that line visible and the card adds only its inputs and
   * buttons. Never model-written text: it is not escaped.
   */
  lead?: string;
}
export interface SlackUiClick {
  action: string;
  /** The button's position on the card, which keeps two buttons of one action distinct. */
  index: number;
  ref: string;
  /** The sealed fields the button carried, for the feature to verify. */
  data: SealedFields;
  /** Checked against the card (readUiSubmission) when one is given; otherwise every input as Slack sent it. */
  values: Record<string, string | string[]> | UiSubmission;
  /** A click on the card, or the submission of the dialog one of its buttons opened. */
  source: "message" | "dialog";
}

/** Every action_id and dialog callback_id this renderer writes starts with this. */
export const SLACK_UI_ACTION_PREFIX = "cgui:";
// Slack's own limits (Block Kit reference).
const LIMITS = Object.freeze({ messageBlocks: 50, viewBlocks: 100, section: 3000, header: 150, button: 75, option: 75, value: 2000,
  url: 3000, viewText: 24, sectionFields: 10, field: 2000, textInput: 3000, inlineChoices: 10 });
const ACTION_ID = /^cgui:([a-z][a-z0-9_.-]{0,79}):(\d{1,2})$/;
const LINK_ID = /^cgui::\d{1,2}$/;
const INPUT_BLOCK = /^cgui:in:([a-z][a-z0-9]{0,15})$/;
const DATA_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const RESERVED = new Set(["r", "prototype", "constructor"]);
// A Slack user id: the only kind `<@…>` mentions.
const SLACK_USER = /^[UW][A-Z0-9]{2,}$/;

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const escapeSlack = (text: string): string => text.replace(/[&<>]/g, (char) => ESCAPES[char]);
// Cut by code point, so a label never ends in half a character, and say it was cut.
function clipChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}
// Escaped, then cut to at most `max` characters between characters of the original, so a cut never
// splits an entity (`&am…`), and said with the same ellipsis.
function escapeClip(text: string, max: number): string {
  const pieces = Array.from(text, (char) => ESCAPES[char] ?? char);
  if (pieces.reduce((sum, piece) => sum + piece.length, 0) <= max) return pieces.join("");
  let out = "", used = 0;
  for (const piece of pieces) {
    if (used + piece.length > max - 1) break;
    out += piece, used += piece.length;
  }
  return `${out}…`;
}
const plain = (text: string) => ({ type: "plain_text", text, emoji: true });
const header = (title: string): SlackBlock => ({ type: "header", text: plain(clipChars(title, LIMITS.header)) });

// Plain text in sections of at most Slack's section length, split at a line break where one is near.
function plainSections(text: string): SlackBlock[] {
  const out: SlackBlock[] = [];
  let rest = Array.from(text);
  while (rest.length > LIMITS.section) {
    const window = rest.slice(0, LIMITS.section).join("");
    const cut = window.lastIndexOf("\n");
    const piece = cut > 0 ? window.slice(0, cut) : window;
    out.push({ type: "section", text: plain(piece) });
    rest = rest.slice(Array.from(piece).length + (cut > 0 ? 1 : 0));
  }
  if (rest.length) out.push({ type: "section", text: plain(rest.join("")) });
  return out;
}
const mrkdwnSection = (text: string): SlackBlock => ({ type: "section", text: { type: "mrkdwn", text } });

// The preview cut to fit one section after its escaping and fence: shown characters are taken
// away until it does, and every one taken away is counted in the notice.
function previewText(item: Extract<UiBlock, { kind: "preview" }>): string {
  let max = Math.min(item.max, PREVIEW_MAX);
  for (;;) {
    const { shown, hidden } = uiPreviewCut({ ...item, max });
    const text = fenced(escapeSlack(shown), hidden);
    if (text.length <= LIMITS.section || max === 0) return text;
    max = Math.max(0, max - Math.max(1, text.length - LIMITS.section));
  }
}

function personText(userId: string): string {
  if (isApiPrincipal(userId) || isAgentPrincipal(userId)) return escapeSlack(requesterLabel(userId));
  return SLACK_USER.test(userId) ? requesterLabel(userId) : "someone";
}

function blocksOf(item: UiBlock): SlackBlock[] {
  switch (item.kind) {
    case "text": return chunkMrkdwn(mdToMrkdwn(item.md)).filter((chunk: string) => chunk.trim()).map(mrkdwnSection);
    case "preview": return [mrkdwnSection(previewText(item))];
    case "person": return [mrkdwnSection(`${escapeSlack(item.prefix ?? "")}${personText(item.userId)}${escapeSlack(item.suffix ?? "")}`)];
    case "facts": {
      // `*label*\n` takes three characters of the field; the label gets at most a quarter of it.
      const fields = item.items.map(([label, value]) => {
        const name = escapeClip(label, LIMITS.field / 4);
        return { type: "mrkdwn", text: `*${name}*\n${escapeClip(value, LIMITS.field - 3 - name.length)}` };
      });
      const out: SlackBlock[] = [];
      for (let at = 0; at < fields.length; at += LIMITS.sectionFields) out.push({ type: "section", fields: fields.slice(at, at + LIMITS.sectionFields) });
      return out;
    }
  }
}

function input(field: UiField): SlackBlock {
  const shared = { type: "input", block_id: `${SLACK_UI_ACTION_PREFIX}in:${field.id}`, label: plain(field.label), optional: !field.required };
  if (field.kind === "text") {
    return { ...shared, element: { type: "plain_text_input", action_id: field.id, multiline: field.multiline, max_length: Math.min(field.maxLength, LIMITS.textInput),
      ...(field.value ? { initial_value: Array.from(field.value).slice(0, Math.min(field.maxLength, LIMITS.textInput)).join("") } : {}) } };
  }
  const options = field.options.map((item) => ({ text: plain(clipChars(item.label, LIMITS.option)), value: item.value }));
  const chosen = options.filter((item) => field.selected.includes(item.value));
  const few = options.length <= LIMITS.inlineChoices;
  if (field.kind === "single-choice") {
    return { ...shared, element: { type: few ? "radio_buttons" : "static_select", action_id: field.id, options,
      ...(few ? {} : { placeholder: plain("Choose an option") }), ...(chosen.length ? { initial_option: chosen[0] } : {}) } };
  }
  return { ...shared, element: { type: few ? "checkboxes" : "multi_static_select", action_id: field.id, options,
    ...(few ? {} : { placeholder: plain("Choose options") }), ...(chosen.length ? { initial_options: chosen } : {}) } };
}

// What every action of the card carries back: its ref and the sealed scalars, within Slack's
// value limit (a longer one would be refused when posted).
function actionValue(card: UiCard, sealed: SealedFields | undefined): string {
  const data: Record<string, unknown> = {};
  if (card.ref !== undefined) data.r = card.ref;
  for (const [key, value] of Object.entries(sealed || {})) {
    if (!DATA_KEY.test(key) || RESERVED.has(key)) throw new TypeError(`A card cannot seal the field ${key}.`);
    if (!["string", "number", "boolean"].includes(typeof value)) throw new TypeError(`A sealed card field must be a scalar (${key}).`);
    data[key] = value;
  }
  const value = JSON.stringify(data);
  if (value.length > LIMITS.value) throw new TypeError(`A Slack card's button value is at most ${LIMITS.value} characters.`);
  return value;
}

// One button's value: the card's, plus the button's own data (ui-intent.ts `data`: which of several
// answers of one action it is), never over the ref or a sealed field.
function buttonValue(value: string, button: { action: string; data?: Record<string, string> }): string {
  if (!button.data) return value;
  const data = JSON.parse(value) as Record<string, unknown>;
  for (const key of Object.keys(button.data)) {
    if (!DATA_KEY.test(key) || RESERVED.has(key) || Object.hasOwn(data, key)) throw new TypeError(`Card action ${button.action} cannot carry the field ${key}.`);
  }
  const own = JSON.stringify({ ...data, ...button.data });
  if (own.length > LIMITS.value) throw new TypeError(`A Slack card's button value is at most ${LIMITS.value} characters.`);
  return own;
}

const asCard = (rendered: UiCard | UiForm): UiCard => rendered.actions.some((item) => !("kind" in item)) ? uiCardOfForm(rendered as UiForm) : rendered as UiCard;
const errorBlocks = (error: string): SlackBlock[] => error ? plainSections(`⚠️ ${error}`) : [];

function checkCount(blocks: SlackBlock[], max: number): SlackBlock[] {
  if (blocks.length > max) throw new TypeError(`Slack shows at most ${max} blocks here; this card needs ${blocks.length}.`);
  return blocks;
}

export function renderUiBlocks(rendered: UiCard | UiForm, { error = "", sealed, inputs, lead = "" }: SlackUiRenderOptions = {}): SlackUiRender {
  const card = asCard(rendered);
  const fields = card.fields || [];
  const plan = inputs ?? (card.actions.some((item) => item.kind === "action" && item.opens === "dialog") ? "dialog" : "inline");
  // Inputs that live only in a dialog cannot be submitted by a button of the message.
  const stranded = plan === "dialog" && fields.length ? card.actions.find((item) => item.kind === "action" && item.submitsInputs && item.opens !== "dialog") : undefined;
  if (stranded) throw new TypeError(`Card action ${stranded.label} submits inputs that only its dialog shows.`);
  // With no body, the card's own text explains it, unless its inputs stand in the message instead.
  const shown = card.body.length ? card.body.flatMap(blocksOf) : fields.length && plan === "inline" ? [] : plainSections(card.text);
  const value = actionValue(card, sealed);
  const elements = card.actions.map((button, index) => {
    const text = plain(clipChars(button.label, LIMITS.button));
    if (button.kind === "link") {
      if (button.url.length > LIMITS.url) throw new TypeError(`Card link ${button.label} is too long for Slack.`);
      return { type: "button", action_id: `${SLACK_UI_ACTION_PREFIX}:${index}`, text, url: button.url };
    }
    return { type: "button", action_id: `${SLACK_UI_ACTION_PREFIX}${button.action}:${index}`, text, value: buttonValue(value, button), ...(button.style ? { style: button.style } : {}) };
  });
  // The message's own line, when given, stands for the title and body (see `lead`).
  const leadBlocks: SlackBlock[] = lead.trim() ? chunkMrkdwn(lead).filter((chunk: string) => chunk.trim()).map(mrkdwnSection) : [];
  const top = leadBlocks.length ? [...leadBlocks, ...errorBlocks(error)] : [header(card.title), ...errorBlocks(error), ...shown];
  const blocks = [...top, ...(plan === "inline" ? fields.map(input) : []),
    ...(elements.length ? [{ type: "actions", elements }] : [])];
  return { text: escapeSlack(card.text), blocks: checkCount(blocks, LIMITS.messageBlocks) };
}

/** The dialog an action button with `opens: "dialog"` opens: the card's inputs, submitted as that button's action. */
export function renderUiDialog(rendered: UiCard | UiForm, { action, error = "", sealed }: { action: string; error?: string; sealed?: SealedFields }): SlackModalView {
  const card = asCard(rendered);
  const index = card.actions.findIndex((item) => item.kind === "action" && item.action === action && item.opens === "dialog");
  const button = card.actions[index];
  if (!button || button.kind !== "action") throw new TypeError(`Card action ${action} opens no dialog.`);
  const title = clipChars(card.title, LIMITS.viewText);
  const blocks = [...(title === card.title ? [] : [header(card.title)]), ...errorBlocks(error), ...card.body.flatMap(blocksOf), ...(card.fields || []).map(input)];
  return { type: "modal", callback_id: `${SLACK_UI_ACTION_PREFIX}${action}:${index}`, private_metadata: buttonValue(actionValue(card, sealed), button),
    title: { type: "plain_text", text: title }, submit: { type: "plain_text", text: clipChars(button.label, LIMITS.viewText) },
    close: { type: "plain_text", text: "Cancel" }, blocks: checkCount(blocks, LIMITS.viewBlocks) };
}

/** A settled card: its title and its text, nothing to click. */
export function renderUiNoticeBlocks(notice: UiNotice): SlackUiRender {
  return { text: escapeSlack(notice.text), blocks: checkCount([header(notice.title), ...plainSections(notice.text)], LIMITS.messageBlocks) };
}

// The inputs of a submitted message or dialog, by input name: a written answer as its string, a
// single choice as its value, several choices as a list. Only this renderer's input blocks count.
function stateValues(state: unknown): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const values = (state as { values?: unknown } | null | undefined)?.values;
  if (!values || typeof values !== "object") return out;
  for (const [blockId, elements] of Object.entries(values)) {
    const id = INPUT_BLOCK.exec(blockId)?.[1];
    if (!id || !elements || typeof elements !== "object" || !Object.hasOwn(elements, id)) continue;
    const element = (elements as Record<string, unknown>)[id] as Record<string, unknown> | null;
    if (!element || typeof element !== "object") continue;
    if (element.type === "plain_text_input" && typeof element.value === "string") out[id] = element.value;
    else if ((element.type === "radio_buttons" || element.type === "static_select") && typeof (element.selected_option as { value?: unknown } | null)?.value === "string") {
      out[id] = (element.selected_option as { value: string }).value;
    } else if ((element.type === "checkboxes" || element.type === "multi_static_select") && Array.isArray(element.selected_options)) {
      out[id] = element.selected_options.map((item: { value?: unknown } | null) => item?.value).filter((item): item is string => typeof item === "string");
    }
  }
  return out;
}

function readValue(raw: unknown): { ref: string; data: SealedFields } {
  let parsed: unknown;
  try { parsed = JSON.parse(String(raw ?? "")); } catch { throw new UiSubmissionError("That card could not be read. Use the latest card."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UiSubmissionError("That card could not be read. Use the latest card.");
  const value = parsed as Record<string, unknown>;
  if (value.r !== undefined && typeof value.r !== "string") throw new UiSubmissionError("That card could not be read. Use the latest card.");
  const data: SealedFields = {};
  for (const [key, item] of Object.entries(value)) {
    if (key !== "r" && DATA_KEY.test(key) && !RESERVED.has(key) && (typeof item === "string" || typeof item === "number" || typeof item === "boolean")) data[key] = item;
  }
  return { ref: typeof value.r === "string" ? value.r : "", data };
}

// A Bolt body read as a click on one of this renderer's cards. null: not one of them, or a link
// (nothing to decide). Given the card that was rendered, an action it does not offer or another
// record's ref is refused and the inputs come through readUiSubmission (the declared inputs and
// options only), for an action that submits them or a dialog's submission.
export function decodeSlackUiAction(body: unknown, rendered?: UiCard | UiForm): SlackUiClick | null {
  const payload = (body || {}) as Record<string, any>;
  let id: string, raw: unknown, state: unknown, source: SlackUiClick["source"];
  if (payload.type === "block_actions") {
    const clicked = Array.isArray(payload.actions) ? payload.actions[0] : null;
    id = String(clicked?.action_id ?? ""), raw = clicked?.value, state = payload.state, source = "message";
  } else if (payload.type === "view_submission") {
    id = String(payload.view?.callback_id ?? ""), raw = payload.view?.private_metadata, state = payload.view?.state, source = "dialog";
  } else return null;
  if (!id.startsWith(SLACK_UI_ACTION_PREFIX) || LINK_ID.test(id)) return null;
  const match = ACTION_ID.exec(id);
  if (!match) throw new UiSubmissionError("That card could not be read. Use the latest card.");
  const [, action, position] = match;
  const { ref, data } = readValue(raw);
  const values = stateValues(state);
  const click: SlackUiClick = { action, index: Number(position), ref, data, values, source };
  if (!rendered) return click;
  const card = asCard(rendered);
  // The very button clicked (two buttons of one action may differ in what they submit), and for a
  // dialog's submission one that opens a dialog.
  const button = card.actions[Number(position)];
  if (!button || button.kind !== "action" || button.action !== action || (source === "dialog" && button.opens !== "dialog")) {
    throw new UiSubmissionError("That card does not offer this action. Use the latest card.");
  }
  if ((card.ref ?? "") !== ref) throw new UiSubmissionError("That card belongs to another request. Use the latest card.");
  const fields = card.fields || [];
  const form: UiForm = { ref, title: card.title, text: card.text, fields, actions: [] };
  return { ...click, values: button.submitsInputs || source === "dialog" ? readUiSubmission(form, values) : {} };
}
