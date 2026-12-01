// The last pass every Google Chat card takes before it is sent (connector.renderCard): what its
// buttons may be on THIS connection, and how their labels fit.
//
// • Without click delivery (the Pub/Sub connection, `buttons: false`) an action button is dead
//   weight: Google never sends its click. Those are removed; link buttons (`openLink`, opened by the
//   Chat client itself) and every text widget stay. A card left with nothing to show is no card.
// • Google Chat cuts a long button label without saying so. When any label of a button row is wider
//   than LONG_LABEL_COLUMNS, the row's options are listed as numbered text above it and its buttons
//   become the numbers, so the whole label stays readable and the buttons still line up.
export const LONG_LABEL_COLUMNS = 48;
type Json = Record<string, any>;
// Google's own cap on a button label; nothing shorter than this is ever cut by us.
const MAX_LABEL_CHARS = 80;

// Terminal-style width: East Asian wide characters and emoji take two columns, combining marks and
// variation selectors none.
export function displayColumns(value: unknown): number {
  let width = 0;
  for (const char of String(value ?? "")) {
    const code = char.codePointAt(0) ?? 0;
    if (/\p{Mn}|\p{Me}|\p{Cf}/u.test(char) || (code >= 0xfe00 && code <= 0xfe0f)) continue;
    if (/\p{Extended_Pictographic}/u.test(char) || (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf)
      || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f)
      || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x20000 && code <= 0x3fffd)) width += 2;
    else width += 1;
  }
  return width;
}

export const isLongLabel = (label: unknown): boolean => displayColumns(label) > LONG_LABEL_COLUMNS;

const escapeText = (value: unknown): string => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// A text list of options, for surfaces that show choices as words ("Reply with one of: …").
export function optionListText(labels: readonly string[]): string {
  if (!labels.some(isLongLabel)) return labels.join(" · ");
  return labels.map((label, index) => `${index + 1}. ${label}`).join("\n");
}

const isActionButton = (button: Json): boolean => Boolean(button?.onClick?.action) && !button?.onClick?.openLink;

function stripWidget(widget: Json): Json | null {
  if (widget?.buttonList) {
    const buttons = (widget.buttonList.buttons || []).filter((button: Json) => !isActionButton(button));
    return buttons.length ? { ...widget, buttonList: { ...widget.buttonList, buttons } } : null;
  }
  // A selector that acts on change, or a form input, only matters to a click that never arrives.
  if (widget?.selectionInput || widget?.textInput || widget?.dateTimePicker) return null;
  if (widget?.decoratedText?.button && isActionButton(widget.decoratedText.button)) {
    const { button, ...rest } = widget.decoratedText;
    return { ...widget, decoratedText: rest };
  }
  if (widget?.columns) {
    const columnItems = (widget.columns.columnItems || []).map((column: Json) => ({ ...column,
      widgets: (column.widgets || []).map(stripWidget).filter(Boolean) })).filter((column: Json) => column.widgets.length);
    return columnItems.length ? { ...widget, columns: { ...widget.columns, columnItems } } : null;
  }
  return widget;
}

// The card without the buttons whose clicks cannot reach the gateway, or null when nothing is left.
export function stripActionButtons(card: Json | null | undefined): Json | null {
  if (!card) return null;
  const sections = (card.sections || []).map((section: Json) => ({ ...section,
    widgets: (section.widgets || []).map(stripWidget).filter(Boolean) })).filter((section: Json) => section.widgets.length);
  if (!sections.length) return null;
  return { ...card, sections: sections.map((section: Json) => section.collapsible && (section.uncollapsibleWidgetsCount ?? 0) > section.widgets.length
    ? { ...section, uncollapsibleWidgetsCount: section.widgets.length } : section) };
}

// Numbered options for every button row holding a label wider than LONG_LABEL_COLUMNS. Numbers run
// across the whole card so two numbered rows never share a number.
export function numberLongButtonLabels(card: Json | null | undefined): Json | null {
  if (!card) return card ?? null;
  let next = 1;
  const sections = (card.sections || []).map((section: Json) => {
    const widgets: Json[] = [];
    for (const widget of section.widgets || []) {
      const buttons: Json[] = widget?.buttonList?.buttons || [];
      if (!buttons.some(button => isLongLabel(button?.text))) {
        widgets.push(buttons.length ? { ...widget, buttonList: { ...widget.buttonList,
          buttons: buttons.map(button => ({ ...button, text: String(button?.text ?? "").slice(0, MAX_LABEL_CHARS) })) } } : widget);
        continue;
      }
      const numbered = buttons.map(button => ({ number: next++, button }));
      widgets.push({ textParagraph: { text: numbered.map(({ number, button }) => `${number}. ${escapeText(button?.text)}`).join("<br>") } });
      widgets.push({ ...widget, buttonList: { ...widget.buttonList, buttons: numbered.map(({ number, button }) => ({ ...button, text: String(number) })) } });
    }
    return { ...section, widgets };
  });
  return { ...card, sections };
}

// The connection-aware final form: dead buttons removed, long labels numbered.
export function finalizeChatCard(card: Json | null | undefined, { buttons = true }: { buttons?: boolean } = {}): Json | null {
  return numberLongButtonLabels(buttons ? card ?? null : stripActionButtons(card));
}
