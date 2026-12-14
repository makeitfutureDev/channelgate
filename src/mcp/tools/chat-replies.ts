// Chat-system tools of the gateway control MCP server that post as the app into the current
// conversation. Split out of gateway-server.js — registered via register(server, ctx):
//   • chat_list, a native List of this conversation (./chat-lists.ts), offered by the chat
//     system's declared `lists` capability and its connector's `lists` provider;
//   • the rich replies post_table, post_chart, upload_snippet and compose_reply, offered by the
//     chat system's declared capability and its connector's method (registerRichReplies below).
// This channel's history, its earlier files and sharing a workspace file are the neutral
// conversation_history, conversation_download_file and share_file (conversation-history.js,
// teams-native.js), answered on Slack by the Slack connector (src/platforms/slack.js).
import { z } from "zod";
import { composeReplyInputSchema, describeReplyBlocks, chartFieldsSchema, tableFieldsSchema } from "../../platforms/reply-blocks.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformFor } from "../../platforms/registry.js";
import { effectiveCapabilities } from "../../platforms/contract.js";
import { audience } from "../tool-audience.ts";
import { conversationConnector } from "./conversation-history.js";
import { registerChatList } from "./chat-lists.ts";

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; [key: string]: unknown };
interface ServerLike {
  // The SDK validates the arguments against the tool's input schema before the handler runs.
  registerTool: (name: string, definition: object, handler: (args: any, extra?: unknown) => Promise<ToolResult>) => unknown;
}
interface RichRepliesConnector {
  ready?: () => boolean;
  uploadSnippet?: (args: { conversationId: string; threadKey?: string; content: string; title: string; filename: string; comment: string }) => Promise<{ permalink?: string }>;
  postTable?: (args: Record<string, unknown>) => Promise<unknown>;
  postChart?: (args: Record<string, unknown>) => Promise<unknown>;
  composeReply?: (sections: unknown) => Promise<{ blocks: number }>;
  [method: string]: unknown;
}
interface AdapterLike { label: string; questionFormThread?: (key: string, conversationId: string) => boolean; [fact: string]: unknown }
export interface ChatRepliesContext {
  channelId: string;
  threadKey?: string;
  origin?: string;
  questionThreadKey?: string;
  admissionThreadKey?: string;
  progressReport?: boolean;
  text: (value: string) => ToolResult;
}

// The thread a posting tool (a table, chart, snippet or shared file) targets, as a key the chat
// system's connector resolves natively. Normally the thread of the run's session key: a person's
// thread, or the launching thread of a background agent's `<thread>::agent-<id>` (the suffix is
// dropped, so every chat system's connector sees the thread itself).
// A scheduled run's per-fire key is synthetic (`sched-<id>-<ts>`) and names no thread, yet the run
// HAS one: the "Running" announcement, the daily thread or the delivery thread its result goes to.
// The scheduler signs that thread into the run's capability (`questionThreadKey`), checked at mint
// and at verify as a thread of the run's OWN conversation by its adapter (`questionFormThread`);
// the continuation of a scheduled run's question form carries the form's thread in the same claim.
// A background agent launched from a scheduled run keeps the launching run's signed admission
// thread (`admissionThreadKey`, the scheduler's delivery thread). Each is checked again here, so
// the posts land beside the run's answer instead of at the conversation's top level. Anything
// else (a run delivered straight to the conversation, a key the adapter does not own) keeps the
// session key, which the connector posts top-level. A real thread of the session key always wins
// (a loop tick, a person's turn), and no tool argument can choose the thread.
export function postThreadKey(ctx: Pick<ChatRepliesContext, "channelId" | "threadKey" | "origin" | "questionThreadKey" | "admissionThreadKey">, adapter: Pick<AdapterLike, "questionFormThread"> | null | undefined): string {
  const key = String(ctx.threadKey || "");
  const own = (value: string) => {
    try { return typeof adapter?.questionFormThread === "function" && adapter.questionFormThread(value, ctx.channelId) === true; } catch { return false; }
  };
  const base = key.split("::")[0];
  if (base && own(base)) return base;
  const signed = (value: unknown) => (typeof value === "string" && value && value.length <= 512 && own(value) ? value : "");
  return signed(ctx.questionThreadKey) || (ctx.origin === "background_agent" ? signed(ctx.admissionThreadKey) : "") || key;
}

export function register(server: ServerLike, ctx: ChatRepliesContext): void {
  registerChatList(server, ctx);
  registerRichReplies(server, ctx);
}

// ── Rich replies: a native table, a chart, a file snippet, blocks under the final answer ──────
// Offered on any chat system whose adapter declares the capability AND whose connector has the
// method, never by comparing the chat system's name: post_table (nativeTables, postTable),
// post_chart (nativeCharts, postChart), upload_snippet (snippets, uploadSnippet), compose_reply
// (composedReplies, composeReply). Today that is Slack, where the connector's methods are the
// bot-token code of src/slack/ (tables.js, charts.js, upload.js, reply-blocks.js). Each posts as the
// app into THIS conversation, the signed run's, never an argument, and the thread postThreadKey
// names: a background agent's `<ts>::agent-<id>` reaches the launching thread, a scheduled run (its
// question continuation and its background agents included) its signed delivery thread, and a run
// without one the conversation's top level.
//
// What the reply after a posted chart or table may say: the same rule as the manual's charts.md,
// tables.md and composed-replies.md, here for the agent that reads only the tool. A model told to
// add "a short takeaway" restated the chart's values ("Sunday was the highest at 16").
export const AFTER_VISUAL = Object.freeze({
  chart: "After it is posted, the reply says what the chart shows and anything it cannot show (a caveat, a next step) and does not restate its values; one takeaway sentence only when the person asked for a conclusion.",
  table: "After it is posted, the reply says what the table holds and anything it cannot show (a caveat, a next step) and does not restate its values or paste it again; one takeaway sentence only when the person asked for a conclusion.",
});

// `adapter` and `connector` are for tests (a chat system with the capability that ships none).
export function registerRichReplies(
  server: ServerLike,
  ctx: ChatRepliesContext,
  { adapter = null, connector = null }: { adapter?: AdapterLike | null; connector?: RichRepliesConnector | null } = {},
): void {
  const { channelId, text } = ctx;
  const platform = platformOfConversation(channelId);
  const surface = (adapter || platformFor(platform)) as AdapterLike | null;
  if (!surface) return;
  const threadKey = postThreadKey(ctx, surface);
  const reach = (): RichRepliesConnector | null => connector || conversationConnector(platform);
  const offered = reach();
  if (!offered) return;
  const caps = effectiveCapabilities(surface) as Record<string, unknown>;
  const label = surface.label;
  const has = (capability: string, method: string) => caps[capability] === true && typeof offered[method] === "function";
  // The connector a call uses, re-read at the call: a transport may have gone away since listing.
  const live = (method: string): RichRepliesConnector | null => {
    const now = reach();
    return typeof now?.[method] === "function" && now.ready?.() !== false ? now : null;
  };
  const notConnected = `${label} is not connected right now; try again later.`;
  const snippets = has("snippets", "uploadSnippet");
  // Where a bigger or editable table goes instead of a native one, as far as this chat system has one.
  const instead = [snippets ? "`upload_snippet` instead for a big/wide export" : "", caps.lists ? `a ${label} List for an editable tracker` : ""].filter(Boolean).join(", or ");
  const lighterThanList = caps.lists
    ? `, and lighter than a 100-row ${label} List (use a List only for a tracker people edit; use THIS for a read-only table/export)`
    : "";
  const message = (e: unknown) => String((e as { message?: unknown } | null)?.message || e);

  // A file snippet: a big or wide table as CSV/TSV, which the chat system renders as a scrollable
  // spreadsheet grid — the right shape for a large/wide table that a message code block would cram
  // or a List would bloat.
  if (snippets) server.registerTool(
    "upload_snippet",
    audience("everyone", {
      description:
        "Post TEXT YOU GENERATE as a file/snippet into THIS thread — above all a big or wide TABLE as " +
        `CSV or TSV, which ${label} renders as a scrollable spreadsheet grid (header row + a 'see it in full' ` +
        "expander) — far better than a " +
        `cramped message code block${lighterThanList}. The filename EXTENSION drives ` +
        "rendering: `.csv`/`.tsv` → spreadsheet preview; `.md`/`.txt`/a code extension → a text " +
        "snippet. To send a file that already EXISTS in the working folder (any type, PDF included), use " +
        "`share_file` instead — don't re-type it into `content`. `title` names the file; `filename` overrides the name/extension (default derived " +
        "from the title, `.csv`); `comment` is an optional message posted with it. It's uploaded to " +
        "the current channel/thread by the bot — no Bash or network needed. For a large export, " +
        "prefer TSV (tab-separated) so values containing commas stay clean.",
      inputSchema: {
        content: z.string(),
        title: z.string().optional(),
        filename: z.string().optional(),
        comment: z.string().optional(),
      },
    }),
    async ({ content, title, filename, comment }: { content: string; title?: string; filename?: string; comment?: string }) => {
      if (!channelId) return text("No channel context — can't upload a snippet here.");
      if (!String(content || "").trim()) return text("Nothing to upload — pass the table/text as `content`.");
      const connection = live("uploadSnippet");
      if (!connection?.uploadSnippet) return text(notConnected);
      try {
        const { permalink } = await connection.uploadSnippet({
          conversationId: channelId,
          threadKey,
          content,
          title: title || "",
          filename: filename || "",
          comment: comment || "",
        });
        return text(`✅ Posted the snippet to this thread${permalink ? ` (${permalink})` : ""}. It's a ${label} file — don't also paste the table into a message.`);
      } catch (e) {
        return text(`Couldn't upload the snippet: ${message(e)}`);
      }
    }
  );

  // A native data table in THIS thread: the chat system renders the structured rows with
  // headers, pagination, sorting, and filtering; file snippets take exports over its limits.
  if (has("nativeTables", "postTable")) server.registerTool(
    "post_table",
    audience("everyone", {
      description:
        `Post a native ${label} DATA TABLE into THIS thread. Use for a compact read-only result that ` +
        `should stay inline and scan cleanly; ${label} renders headers, pagination, sorting, and ` +
        "filtering. Pass a `caption`, 1–20 `headers`, and 1–200 `rows`; every row must have exactly " +
        "one cell per header. A cell is a string, a number (kept numeric for correct sorting), or an " +
        "object: `{text, url}` for a clickable link, `{text, bold|italic|strike|code:true}` for " +
        "formatting, `{user:\"U…\"}` for a mention, `{button:{label, url}}` for a row button that " +
        "opens a URL. Plain strings may also carry `[label](url)`, bare https URLs, `**bold**`, " +
        "`code`, `~~strike~~` and `<@U…>` — they render as rich cells. Header cells are plain text. " +
        "`page_size` is 1–100 (default up to 10 visible rows), and `row_header_column` identifies the " +
        "row-label column for screen readers (default 0). All cells together are capped at " +
        `${label}'s 20,000-character limit.` +
        (instead ? ` Use ${instead}.` : "") +
        " `summary` is optional notification/accessibility fallback text." +
        (has("composedReplies", "composeReply") && ctx.progressReport ? " To put the table INSIDE your final answer instead of a separate message, use `compose_reply`." : "") +
        ` ${AFTER_VISUAL.table}`,
      inputSchema: {
        ...tableFieldsSchema,
        summary: z.string().max(3000).optional(),
      },
    }),
    async ({ caption, headers, rows, page_size, row_header_column, summary }: Record<string, unknown>) => {
      if (!channelId) return text("No channel context — can't post a table here.");
      const connection = live("postTable");
      if (!connection?.postTable) return text(notConnected);
      try {
        await connection.postTable({
          conversationId: channelId,
          threadKey,
          caption,
          headers,
          rows,
          pageSize: page_size,
          rowHeaderColumn: row_header_column,
          summary,
        });
        return text(`✅ Posted the native ${label} table to this thread. ${AFTER_VISUAL.table}`);
      } catch (e) {
        return text(`Couldn't post the table: ${message(e)}`);
      }
    }
  );

  // A native chart in THIS thread: the chat system renders the structured data itself
  // (line/bar/area/pie), so there is no image renderer, public URL, or external chart service.
  if (has("nativeCharts", "postChart")) server.registerTool(
    "post_chart",
    audience("everyone", {
      description:
        `Post a native ${label} CHART into THIS thread. Use for a compact visual comparison or trend, ` +
        "not as decoration and not instead of a large exact table. `chart_type` is line, bar, area, " +
        "or pie. For line/bar/area pass 1–12 `series`, each with a unique `name` and 1–20 `{label, " +
        "value}` data points; every series must use the same labels (the first series defines axis " +
        "order). For pie pass 1–12 positive `{label,value}` `segments`. Titles/axis labels are short. " +
        "`summary` is optional accessible fallback text; when omitted it is generated from the data. " +
        `${label} renders the chart as a native data visualization posted by the app with the permission ` +
        "it already has to post messages — no new scope, image renderer or public URL. " +
        AFTER_VISUAL.chart,
      inputSchema: {
        ...chartFieldsSchema,
        summary: z.string().max(3000).optional(),
      },
    }),
    async ({ chart_type, title, series, segments, x_label, y_label, summary }: Record<string, unknown>) => {
      if (!channelId) return text("No channel context — can't post a chart here.");
      const connection = live("postChart");
      if (!connection?.postChart) return text(notConnected);
      try {
        await connection.postChart({
          conversationId: channelId,
          threadKey,
          chartType: chart_type,
          title,
          series,
          segments,
          xLabel: x_label,
          yLabel: y_label,
          summary,
        });
        return text(`✅ Posted the native ${chart_type} chart to this thread. ${AFTER_VISUAL.chart}`);
      } catch (e) {
        return text(`Couldn't post the chart: ${message(e)}`);
      }
    }
  );

  // Composed replies: native blocks attached to the FINAL answer. The handler only checks the
  // sections and acknowledges; the daemon reads the call from the engine stream (engines/stream.js,
  // engines/codex-events.ts → platforms/reply-blocks.ts and the adapter's normalizeReplyBlocks) and
  // the progress writer appends the blocks under the answer text (on Slack, chat.stopStream). Same
  // ack-only posture as report_progress — and the same gate: only a run with a live progress
  // writer (a foreground turn, a visible API run) is offered the tool, so a scheduled, background
  // or clean run never stages blocks that nothing would render.
  if (ctx.progressReport && has("composedReplies", "composeReply")) server.registerTool(
    "compose_reply",
    audience("everyone", {
      description:
        `Attach native ${label} blocks to YOUR FINAL ANSWER so one polished message carries the ` +
        "takeaway and its visuals (instead of a separate post per chart/table). Pass 1–12 ordered " +
        "`sections`: `{type:\"chart\", chart_type, title, series|segments, x_label?, y_label?}` (same " +
        "rules as post_chart), `{type:\"table\", caption, headers, rows, page_size?, " +
        "row_header_column?}` (same rules as post_table, incl. link/formatted/button cells), " +
        "`{type:\"text\", markdown}` (≤3000 chars), `{type:\"collapsible\", title, markdown, " +
        "collapsed?}` for sources/details/long explanations, `{type:\"card\", title, subtitle?, body?, " +
        "subtext?, image_url?, buttons?:[{label,url}]≤3}` for a product/result/file card, " +
        "`{type:\"links\", buttons:[{label,url}]≤5}` for action links, `{type:\"divider\"}`. The blocks " +
        "render under your streamed answer text and above the run footer, in this order. Call it " +
        "once with every section (a later call replaces the earlier snapshot), then write the short " +
        "answer text as usual — don't repeat the chart/table data in prose. The call is refused with " +
        `the reason when a section breaks a ${label} limit; fix and retry.`,
      inputSchema: { sections: composeReplyInputSchema.shape.sections },
    }),
    async ({ sections }: { sections: { type: string }[] }) => {
      if (!channelId) return text("No channel context — can't compose a reply here.");
      const connection = reach();
      if (typeof connection?.composeReply !== "function") return text(notConnected);
      try {
        const { blocks } = await connection.composeReply(sections);
        return text(
          `✅ Staged ${blocks} block${blocks === 1 ? "" : "s"} (${describeReplyBlocks(sections)}) for the final ` +
          "answer: they render under your reply text automatically. Now write the short answer — " +
          "don't restate the chart/table values in prose.",
        );
      } catch (e) {
        const issues = (e as { issues?: { path?: unknown[]; message: string }[] } | null)?.issues;
        const reason = issues?.length
          ? issues.map((issue) => `${issue.path?.join(".") || "sections"}: ${issue.message}`).join("; ")
          : message(e);
        return text(`Couldn't compose the reply: ${reason}`);
      }
    }
  );
}
