// Teams' renderer of the neutral card model (../ui-intent.ts): a UiCard as ONE Adaptive Card 1.4,
// a settled notice as a card with nothing to click, and a click decoded back into
// `{ action, ref, values }` against the card that was rendered.
//
// - Title in bold, an optional error line, the card's blocks, then its inputs. A card with no
//   blocks and no inputs shows its plain-text fallback, as the text rung (../ui-text.ts) does.
// - An action button is an Action.Execute with an Action.Submit fallback for clients without
//   Universal Actions; its data is `{ cgAction, r: ref, ...sealed }` and nothing else, so a click
//   names the card's durable record and never an identity, session or harness; a button's own data
//   (which of several answers of one action it is) rides beside them. A button that does not
//   submit the inputs carries `associatedInputs: "none"`. A link is an Action.OpenUrl.
// - A preview is model-written text the card model shows fenced, so it is a literal monospace
//   TextRun in a RichTextBlock (a TextBlock would read its Markdown: live links, bold), cut at its
//   `max` characters, then the truncation notice of cards.js boundedText saying how many it hid. A person is a Teams mention: the
//   `<at>` tag in a TextBlock and its entity in the card's `msteams.entities`; the entities are
//   also returned, since they must travel with the card.
// - What is posted stays under adaptiveCardAttachment's size limit (cards.js), checked here.
//
// Who may click, and what a click does, is the feature's; this module renders and decodes only.
import {
  readUiSubmission, uiCardOfForm, uiPreviewCut, UiSubmissionError,
  type UiActionButton, type UiBlock, type UiCard, type UiField, type UiForm, type UiNotice, type UiRawSubmission, type UiSubmission,
} from "../ui-intent.ts";
import { adaptiveCardAttachment } from "./cards.js";

export interface TeamsMention { type: "mention"; text: string; mentioned: { id: string; name: string } }
export interface TeamsTextBlock { type: "TextBlock"; text: string; wrap: true; [key: string]: unknown }
export interface AdaptiveCard {
  type: "AdaptiveCard";
  version: "1.4";
  fallbackText?: string;
  body: Record<string, unknown>[];
  actions?: Record<string, unknown>[];
  msteams?: { entities: TeamsMention[] };
}
export interface TeamsUiRender { card: AdaptiveCard; mentions: TeamsMention[] }
export interface TeamsUiRenderOptions {
  /** A refusal shown under the title (a form re-rendered after a refused submission). */
  error?: string;
  /** Fixed scalars added to every action's data beside the ref (a seal, a revision). */
  sealed?: Record<string, string | number | boolean>;
  /** The data key that carries the ref. Cards posted before this renderer name theirs differently (questions: `q`). */
  refKey?: string;
  /** A person's display name, for the mention. Without one the person shows as "someone" and is not mentioned. */
  personName?: (userId: string) => string | null | undefined;
  /** false: skip the size check (a card answered in an invoke response that was never checked before). */
  checkSize?: boolean;
}
export interface TeamsUiClick { action: string; ref: string; values: UiSubmission }

const block = (text: string, extra: Record<string, unknown> = {}): TeamsTextBlock => ({ type: "TextBlock", text, wrap: true, ...extra });
const titleBlock = (title: string) => block(title, { weight: "Bolder", size: "Medium" });
const STYLE = { primary: "positive", danger: "destructive" } as const;
// The key names the click normalizer drops or owns (interactions.js); a sealed field must not use
// one. `scope` is an approval card's own input, checked there against a closed set.
const RESERVED = new Set(["__proto__", "prototype", "constructor", "actorId", "userId", "senderId", "conversationId", "tenantId", "serviceUrl", "aadObjectId", "cgAction", "msteams", "scope"]);
// The longest string the click normalizer accepts back (interactions.js): a longer sealed value
// would render a card whose every click is refused.
const SEALED_CHARS = 8000;
const DATA_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
// A Bot Framework user id ("29:…", "8:orgid:…"): the only kind a mention entity can address.
const TEAMS_USER = /^\d{1,2}:[A-Za-z0-9:@\-_.]{1,256}$/;

function input(field: UiField) {
  const required = field.required ? { isRequired: true, errorMessage: field.kind === "text" ? "Write an answer." : "Choose an option." } : {};
  if (field.kind === "text") {
    return { type: "Input.Text", id: field.id, label: field.label, isMultiline: field.multiline, maxLength: field.maxLength,
      ...(field.value ? { value: field.value } : {}), ...required };
  }
  return { type: "Input.ChoiceSet", id: field.id, label: field.label, style: "expanded", isMultiSelect: field.kind === "multi-choice",
    choices: field.options.map((item) => ({ title: item.label, value: item.value })),
    ...(field.selected.length ? { value: field.selected.join(",") } : {}), ...required };
}

// One entity per distinct tag. Teams binds a mention to its entity by the tag's text, so two
// different people with the same name get distinct tags.
function mentionOf(userId: string, name: string, mentions: TeamsMention[]): string {
  // Cut by code point, so a name never ends in half a character.
  const label = Array.from(name.replace(/[\r\n]+/g, " ")).slice(0, 80).join("").trim();
  const escaped = label.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let tag = `<at>${escaped}</at>`;
  for (let suffix = 2; mentions.some((item) => item.text === tag && item.mentioned.id !== userId); suffix += 1) tag = `<at>${escaped} (${suffix})</at>`;
  if (!mentions.some((item) => item.text === tag)) mentions.push({ type: "mention", text: tag, mentioned: { id: userId, name: label } });
  return tag;
}

function blockOf(item: UiBlock, mentions: TeamsMention[], personName: TeamsUiRenderOptions["personName"]): Record<string, unknown>[] {
  switch (item.kind) {
    case "text": return [block(item.md)];
    case "preview": {
      const { shown, hidden } = uiPreviewCut(item);
      const literal = { type: "RichTextBlock", inlines: [{ type: "TextRun", text: shown, fontType: "Monospace" }] };
      // boundedText's notice (cards.js), with the count the model asks every renderer to give.
      return hidden > 0 ? [literal, block(`[Preview truncated — ${hidden} more characters not shown]`)] : [literal];
    }
    case "person": {
      const name = String(personName?.(item.userId) ?? "").trim();
      const who = name && TEAMS_USER.test(item.userId) ? mentionOf(item.userId, name, mentions) : "someone";
      return [block(`${item.prefix ?? ""}${who}${item.suffix ?? ""}`)];
    }
    case "facts": return [{ type: "FactSet", facts: item.items.map(([title, value]) => ({ title, value })) }];
  }
}

function sealedData(card: UiCard, refKey: string, sealed: TeamsUiRenderOptions["sealed"]): Record<string, unknown> {
  const inputs = new Set((card.fields || []).map((field) => field.id));
  const data: Record<string, unknown> = {};
  if (!DATA_KEY.test(refKey) || RESERVED.has(refKey) || inputs.has(refKey)) throw new TypeError(`A card cannot carry its ref as ${refKey}.`);
  if (card.ref !== undefined) data[refKey] = card.ref;
  for (const [key, value] of Object.entries(sealed || {})) {
    if (!DATA_KEY.test(key) || RESERVED.has(key) || key === refKey || inputs.has(key)) throw new TypeError(`A card cannot seal the field ${key}.`);
    if (!["string", "number", "boolean"].includes(typeof value)) throw new TypeError(`A sealed card field must be a scalar (${key}).`);
    if (typeof value === "string" && value.length > SEALED_CHARS) throw new TypeError(`A sealed card field is too long (${key}).`);
    data[key] = value;
  }
  return data;
}

// A button's own data (ui-intent.ts `data`) beside the card's: never a key the click normalizer
// owns, the ref, an input's or a sealed field's. `scope` (reserved for sealed fields: the legacy
// approval card's input carries it) may be named by a button that submits no inputs.
function buttonData(button: UiActionButton, card: UiCard, refKey: string, extra: Record<string, unknown>): Record<string, string> {
  const inputs = new Set((card.fields || []).map((field) => field.id));
  for (const key of Object.keys(button.data || {})) {
    if (!DATA_KEY.test(key) || (RESERVED.has(key) && !(key === "scope" && !button.submitsInputs)) || key === refKey || inputs.has(key) || Object.hasOwn(extra, key)) {
      throw new TypeError(`Card action ${button.action} cannot carry the field ${key}.`);
    }
  }
  return { ...button.data };
}

export function renderUiCard(card: UiCard, { error = "", sealed, refKey = "r", personName, checkSize = true }: TeamsUiRenderOptions = {}): TeamsUiRender {
  const mentions: TeamsMention[] = [];
  const fields = card.fields || [];
  const shown = card.body.length ? card.body.flatMap((item) => blockOf(item, mentions, personName)) : fields.length ? [] : [block(card.text)];
  const extra = sealedData(card, refKey, sealed);
  const actions = card.actions.map((button) => {
    if (button.kind === "link") return { type: "Action.OpenUrl", title: button.label, url: button.url };
    const verb = button.action, data = { cgAction: verb, ...extra, ...buttonData(button, card, refKey, extra) };
    const inputs = button.submitsInputs ? {} : { associatedInputs: "none" };
    // A dialog opens through Teams' task module: Action.Submit with the task/fetch marker.
    if (button.opens === "dialog") return { type: "Action.Submit", title: button.label, data: { ...data, msteams: { type: "task/fetch" } }, ...inputs };
    return { type: "Action.Execute", title: button.label, verb, data, ...inputs, ...(button.style ? { style: STYLE[button.style] } : {}),
      fallback: { type: "Action.Submit", title: button.label, data, ...inputs } };
  });
  // `fallbackText` is what a client that cannot render the card shows instead: the whole card.
  const rendered: AdaptiveCard = { type: "AdaptiveCard", version: "1.4", fallbackText: card.text,
    body: [titleBlock(card.title), ...(error ? [block(error, { color: "Attention" })] : []), ...shown, ...fields.map(input)],
    ...(actions.length ? { actions } : {}), ...(mentions.length ? { msteams: { entities: mentions } } : {}) };
  if (checkSize) adaptiveCardAttachment(rendered);
  return { card: rendered, mentions };
}

/** A settled card: its title and its text, nothing to click. */
export function renderUiNotice(notice: UiNotice): AdaptiveCard & { body: TeamsTextBlock[] } {
  return { type: "AdaptiveCard", version: "1.4", body: [titleBlock(notice.title), block(notice.text)] };
}

// Teams hands every input back as one string beside the action's own data; several chosen values
// of a multi-select arrive comma-separated (option values are plain tokens, ui-intent.ts).
export function teamsUiSubmission(fields: readonly UiField[], data: Record<string, unknown> | null | undefined): UiRawSubmission {
  const out: UiRawSubmission = {};
  for (const field of fields) {
    const value = data && Object.hasOwn(data, field.id) ? data[field.id] : undefined;
    if (value === undefined || value === null || value === "") continue;
    out[field.id] = field.kind === "text" || typeof value !== "string" ? value : value.split(",").filter(Boolean);
  }
  return out;
}

const isForm = (value: UiCard | UiForm): value is UiForm => value.actions.some((item) => !("kind" in item));

// A normalized click (interactions.js) read against the card it claims to answer: an action the
// card does not offer, or another record's ref, is refused; inputs come through readUiSubmission
// (the declared inputs and options only), and only for an action that submits them.
export function decodeTeamsUiClick(interaction: { action: string; data: Record<string, unknown> }, rendered: UiCard | UiForm, { refKey = "r" }: { refKey?: string } = {}): TeamsUiClick {
  const card = isForm(rendered) ? uiCardOfForm(rendered) : rendered;
  // Of several buttons of one action, the one whose own data the click carries.
  const button = card.actions.find((item) => item.kind === "action" && item.action === interaction.action
    && Object.entries(item.data || {}).every(([key, value]) => interaction.data && Object.hasOwn(interaction.data, key) && interaction.data[key] === value));
  if (!button || button.kind !== "action") throw new UiSubmissionError("That card does not offer this action. Use the latest card.");
  const supplied = interaction.data && Object.hasOwn(interaction.data, refKey) ? interaction.data[refKey] : undefined;
  const ref = typeof supplied === "string" ? supplied : "";
  if ((card.ref ?? "") !== ref) throw new UiSubmissionError("That card belongs to another request. Use the latest card.");
  const fields = card.fields || [];
  const form: UiForm = { ref, title: card.title, text: card.text, fields, actions: [] };
  return { action: button.action, ref, values: button.submitsInputs ? readUiSubmission(form, teamsUiSubmission(fields, interaction.data)) : {} };
}
