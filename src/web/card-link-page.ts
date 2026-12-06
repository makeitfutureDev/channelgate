// The page a card link opens (the card link rung, src/platforms/ui-plan.ts): one card of the card
// model (src/platforms/ui-intent.ts) drawn server-side as HTML, with the one action its link may
// take and, when that action submits the card's inputs, the inputs themselves.
//
// It only RENDERS. src/web/routes/approve.js owns the page shell (headers, CSP, no scripts), the
// token, the single-use ledger and the decision; this module never reads a record and never acts.
// Every piece of text is escaped. The form posts back to the token alone (a relative action), as
// the approval page's Confirm does.
import { uiPreviewCut, type UiActionButton, type UiBlock, type UiCard, type UiField } from "../platforms/ui-intent.ts";

/** Extra rules for the inputs a card page draws, on top of the approval page's stylesheet. */
export const CARD_LINK_STYLE = `.txt{margin:0 0 14px;white-space:pre-wrap;word-break:break-word}
fieldset{margin:0 0 16px;padding:12px 14px;border:1px solid #e3ded5;border-radius:10px}
legend{padding:0 4px;font-weight:600}
fieldset label{display:block;margin:4px 0}
textarea,input[type=text]{box-sizing:border-box;width:100%;padding:8px 10px;border:1px solid #ddd8cf;border-radius:8px;font:inherit}
textarea{min-height:90px}
.err{margin:0 0 16px;padding:10px 14px;border-radius:10px;background:#fdf1f1;border:1px solid #f0cccc;color:#b33030}`;

export const escapeHtml = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] as string));

function block(item: UiBlock, personName: (userId: string) => string): string {
  switch (item.kind) {
    case "text": return `<p class="txt">${escapeHtml(item.md)}</p>`;
    case "preview": {
      const { shown, hidden } = uiPreviewCut(item);
      return `<pre>${escapeHtml(shown)}${hidden ? escapeHtml(`\n… (+${hidden} more characters not shown)`) : ""}</pre>`;
    }
    case "person": return `<p class="txt">${escapeHtml(`${item.prefix || ""}${personName(item.userId) || "someone"}${item.suffix || ""}`)}</p>`;
    case "facts": return `<dl>${item.items.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}</dl>`;
    default: return "";
  }
}

function input(field: UiField): string {
  const legend = `<legend>${escapeHtml(field.label)}${field.required ? " *" : ""}</legend>`;
  if (field.kind === "text") {
    const attrs = `name="${escapeHtml(field.id)}" maxlength="${field.maxLength}"${field.required ? " required" : ""}`;
    const box = field.multiline ? `<textarea ${attrs}>${escapeHtml(field.value)}</textarea>` : `<input type="text" ${attrs} value="${escapeHtml(field.value)}">`;
    return `<fieldset>${legend}${box}</fieldset>`;
  }
  const type = field.kind === "multi-choice" ? "checkbox" : "radio";
  const options = field.options.map((option) => `<label><input type="${type}" name="${escapeHtml(field.id)}" value="${escapeHtml(option.value)}"` +
    `${field.selected.includes(option.value) ? " checked" : ""}${type === "radio" && field.required ? " required" : ""}> ${escapeHtml(option.label)}</label>`).join("");
  return `<fieldset>${legend}${options}</fieldset>`;
}

export interface CardLinkPage {
  card: UiCard;
  /** The one action this link takes. */
  button: UiActionButton;
  /** The token the form posts back to (its charset is closed by verification). */
  token: string;
  expiresInMinutes: number;
  /** Rows above the card: where it is and who it is for. */
  facts: [string, string][];
  /** Why the last submission was not taken (the form again). */
  error?: string;
  personName?: (userId: string) => string;
}

/** The confirmation page's body: the card, its inputs when the action submits them, and one button. */
export function cardLinkPageBody({ card, button, token, expiresInMinutes, facts, error = "", personName = () => "" }: CardLinkPage): string {
  const minutes = Math.max(1, Math.round(expiresInMinutes));
  const fields = button.submitsInputs ? card.fields || [] : [];
  // The card's blocks; without any (and without inputs to fill) its plain-text fallback.
  const body = card.body.length ? card.body.map((item) => block(item, personName)).join("")
    : fields.length ? "" : `<p class="txt">${escapeHtml(card.text)}</p>`;
  const danger = button.style === "danger";
  return `<h1>${escapeHtml(card.title)}</h1>` +
    `<p class="sub">Review this, then confirm. Opening this page changed nothing.</p>` +
    `<dl>${facts.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}` +
    `<dt>Link expires</dt><dd>in about ${minutes} minute${minutes === 1 ? "" : "s"}</dd></dl>` +
    (error ? `<p class="err">${escapeHtml(error)}</p>` : "") +
    `<form method="post" action="${escapeHtml(token)}">${body}${fields.map(input).join("")}` +
    `<button class="${danger ? "deny" : ""}" type="submit">${escapeHtml(button.label)}</button></form>` +
    `<p class="note">This link works once, only for you, and only for this card. Nothing happens until you press the button.</p>`;
}

/** The page after a decision was taken: the outcome in the card's own words. */
export function cardLinkDoneBody({ title, text, ok = true }: { title: string; text: string; ok?: boolean }): string {
  return `<h1><span class="${ok ? "ok" : "bad"}">${escapeHtml(title)}</span></h1><p class="sub">${escapeHtml(text)}</p>` +
    `<p class="note">The conversation has been updated. You can close this page.</p>`;
}
