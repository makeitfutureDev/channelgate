// Composed replies, the part every layer shares: which tool call carries one, the section model the
// agent writes (a chart, a sortable table, a collapsible details panel, a card, link buttons) and
// its limits, and the one-line description of a staged reply. The engines recognize the tool call
// in their own stream and the control tool validates its input against this model, so it lives in
// the chat-surface layer; turning sections into Block Kit is Slack's renderer
// (src/slack/reply-blocks.js). The limits are the ones Slack's blocks impose, the only surface
// that renders a composed reply today (the `composedReplies` capability).
import { z } from "zod";

// `compose_reply` as Claude Code names it (mcp__gateway__…) and as Codex may (the bare tool, or
// gateway.<tool>). The retired `slack_compose_reply` is not one: a call by it runs nothing
// (src/mcp/tool-names.ts), so it never stages blocks either.
const TOOL_NAMES = new Set<unknown>(["compose_reply", "mcp__gateway__compose_reply", "gateway.compose_reply"]);

export function isReplyBlocksTool(name: unknown): boolean {
  return TOOL_NAMES.has(name);
}

// Slack caps a stopStream at 50 blocks; the footer (stats, menu, feedback) needs a few of its own.
export const MAX_REPLY_BLOCKS = 40;
const MAX_SECTIONS = 12;
export const MAX_SECTION_CHARS = 3000;
export const MAX_CARD_TEXT = 150;
export const MAX_CARD_BODY = 200;
const MAX_LINK_BUTTONS = 5;

const trimmed = (max: number) => z.string().trim().min(1).max(max);
// No zod .url(): since zod 4 it normalizes before later checks. The refine sees the raw value.
const urlSchema = z.string().max(3000).refine((value) => {
  if (value !== value.trim() || /[\s\x00-\x1f\x7f]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    return Boolean(parsed.hostname) && (parsed.protocol === "http:" || parsed.protocol === "https:");
  } catch {
    return false;
  }
}, "must be an absolute http or https URL");

const linkButtonSchema = z.object({ label: trimmed(75), url: urlSchema });

// One table cell: text, a number, or an explicit cell object (see slack/tables.js).
export const tableCellSchema = z.union([
  z.string().max(MAX_SECTION_CHARS),
  z.number().finite(),
  z.object({
    text: z.string().max(MAX_SECTION_CHARS).optional(),
    url: urlSchema.optional(),
    user: z.string().max(40).optional(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    strike: z.boolean().optional(),
    code: z.boolean().optional(),
    button: linkButtonSchema.optional(),
  }),
]);

export const chartFieldsSchema = {
  chart_type: z.enum(["line", "bar", "area", "pie"]),
  title: trimmed(50),
  series: z.array(z.object({
    name: trimmed(20),
    data: z.array(z.object({ label: trimmed(20), value: z.number() })).min(1).max(20),
  })).min(1).max(12).optional(),
  segments: z.array(z.object({ label: trimmed(20), value: z.number().positive() })).min(1).max(12).optional(),
  x_label: z.string().max(50).optional(),
  y_label: z.string().max(50).optional(),
};

// A cell that shows nothing: no value, blank text, or the "deliberately empty" dash the manual
// suggests ("—", also "–" and "-"). A number, a link, a mention and a button always show something.
const EMPTY_MARKS = new Set(["", "—", "–", "-"]);
function emptyCell(cell: unknown): boolean {
  if (cell === null || cell === undefined) return true;
  if (typeof cell === "string") return EMPTY_MARKS.has(cell.trim());
  if (typeof cell === "object" && !Array.isArray(cell)) {
    const { text, url, user, button } = cell as Record<string, unknown>;
    return !url && !user && !button && (typeof text !== "string" || EMPTY_MARKS.has(text.trim()));
  }
  return false;
}

/**
 * The rows without the run of rows at the END in which every cell is empty. A live table ended
 * with a row of nothing but placeholders (QA RICH-REPLY-01); a trailing empty row carries no data
 * on any chat system, so it is dropped before any renderer sees the rows. An empty row in the
 * middle is the sender's and is kept.
 */
export function withoutTrailingEmptyRows<T>(rows: readonly (readonly T[])[]): T[][] {
  let end = rows.length;
  while (end > 0 && Array.isArray(rows[end - 1]) && rows[end - 1].every(emptyCell)) end -= 1;
  return rows.slice(0, end).map((row) => [...row]);
}

export const tableFieldsSchema = {
  caption: trimmed(300),
  headers: z.array(trimmed(200)).min(1).max(20),
  // Trimmed here, the one schema post_table and every composed reply's table are read through.
  rows: z.array(z.array(tableCellSchema).min(1).max(20)).min(1).max(200)
    .transform((rows) => withoutTrailingEmptyRows(rows))
    .refine((rows) => rows.length > 0, "every row is empty: a table needs at least one row with a value"),
  page_size: z.number().int().min(1).max(100).optional(),
  row_header_column: z.number().int().min(0).max(19).optional(),
};

const sectionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), markdown: trimmed(MAX_SECTION_CHARS) }),
  z.object({ type: z.literal("chart"), ...chartFieldsSchema }),
  z.object({ type: z.literal("table"), ...tableFieldsSchema }),
  z.object({
    type: z.literal("collapsible"),
    title: trimmed(MAX_CARD_TEXT),
    markdown: trimmed(MAX_SECTION_CHARS),
    collapsed: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("card"),
    title: trimmed(MAX_CARD_TEXT),
    subtitle: z.string().trim().max(MAX_CARD_TEXT).optional(),
    body: z.string().trim().max(MAX_CARD_BODY).optional(),
    subtext: z.string().trim().max(MAX_CARD_BODY).optional(),
    image_url: urlSchema.optional(),
    buttons: z.array(linkButtonSchema).max(3).optional(),
  }),
  z.object({ type: z.literal("links"), buttons: z.array(linkButtonSchema).min(1).max(MAX_LINK_BUTTONS) }),
  z.object({ type: z.literal("divider") }),
]);

export const composeReplyInputSchema = z.object({
  sections: z.array(sectionSchema).min(1).max(MAX_SECTIONS),
});

// A one-line description for the notification/accessibility fallback and the progress card.
export function describeReplyBlocks(sections: ReadonlyArray<{ type: string }> = []): string {
  const counts = new Map<string, number>();
  for (const section of sections) counts.set(section.type, (counts.get(section.type) || 0) + 1);
  return [...counts].map(([type, count]) => `${count} ${type}${count === 1 ? "" : "s"}`).join(", ");
}
