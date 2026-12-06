// The text rung of a card (./ui-intent.ts): the whole card as words, for a surface that shows no
// card, a notification, or a connection whose clicks never arrive. Every chat system can show it.
//
// What it writes: the title; the card's blocks (or, for a card with no blocks and no inputs, its
// plain-text fallback); each input with its options; every link with its address written out; and
// the action buttons as words. A person is written with the caller's `mention` (the chat system's
// own syntax), never as a raw id. A preview stays fenced, an embedded fence is broken so the rest
// cannot render as prose, and a cut preview always says how much it hid.
import { uiPreviewCut, type UiBlock, type UiCard, type UiField } from "./ui-intent.ts";

export interface UiTextOptions {
  /** A person as the chat system writes a mention of them. */
  mention: (userId: string) => string;
}

// The same rule as Google Chat's optionListText (googlechat/card-controls.ts, which a module
// outside that folder may not import; test/ui-card-model.test.ts holds the two together): a label
// wider than LONG_LABEL_COLUMNS turns the list into numbered lines, otherwise one line.
const LONG_LABEL_COLUMNS = 48;

function displayColumns(value: string): number {
  let width = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (/\p{Mn}|\p{Me}|\p{Cf}/u.test(char) || (code >= 0xfe00 && code <= 0xfe0f)) continue;
    if (/\p{Extended_Pictographic}/u.test(char) || (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf)
      || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f)
      || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x20000 && code <= 0x3fffd)) width += 2;
    else width += 1;
  }
  return width;
}

export function uiOptionListText(labels: readonly string[]): string {
  if (!labels.some((label) => displayColumns(label) > LONG_LABEL_COLUMNS)) return labels.join(" · ");
  return labels.map((label, index) => `${index + 1}. ${label}`).join("\n");
}

// "Label: a · b", or the label over numbered lines when the list is numbered.
const listed = (label: string, labels: readonly string[]): string => {
  const list = uiOptionListText(labels);
  return list.includes("\n") ? `${label}:\n${list}` : `${label}: ${list}`;
};

function blockText(block: UiBlock, mention: UiTextOptions["mention"]): string {
  switch (block.kind) {
    case "text": return block.md;
    case "preview": {
      const { shown, hidden } = uiPreviewCut(block);
      // Every run of three or more backticks is broken, whatever its length: no "```" survives.
      const fenced = `\`\`\`\n${shown.replace(/`{3,}/g, (run) => run.split("").join("\u200b"))}\n\`\`\``;
      return hidden > 0 ? `${fenced}\n+${hidden} more characters not shown above.` : fenced;
    }
    case "person": return `${block.prefix ?? ""}${mention(block.userId) || "someone"}${block.suffix ?? ""}`;
    case "facts": return block.items.map(([label, value]) => `${label}: ${value}`).join("\n");
  }
}

function fieldText(field: UiField): string {
  if (field.kind === "text") return `${field.label} (written answer)`;
  return listed(field.label, field.options.map((option) => option.label));
}

export function renderUiText(card: UiCard, { mention }: UiTextOptions): string {
  const fields = card.fields || [];
  const parts = [card.title];
  if (card.body.length) parts.push(...card.body.map((block) => blockText(block, mention)));
  else if (!fields.length) parts.push(card.text);
  parts.push(...fields.map(fieldText));
  const links = card.actions.flatMap((button) => button.kind === "link" ? [`${button.label}: ${button.url}`] : []);
  if (links.length) parts.push(links.join("\n"));
  const choices = card.actions.flatMap((button) => button.kind === "action" ? [button.label] : []);
  if (choices.length) parts.push(listed("Choices", choices));
  return parts.join("\n\n");
}
