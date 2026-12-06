// Native Slack tools (workspace bot token, hard-scoped to the current channel) for the gateway
// control MCP server: Slack Lists, file snippets, Block Kit tables and charts. Split out of
// gateway-server.js — registered via register(server, ctx). This channel's history, its earlier
// files and sharing a workspace file are the neutral conversation_history,
// conversation_download_file and share_file (conversation-history.js, teams-native.js), answered
// on Slack by the Slack connector (src/platforms/slack.js).
import { z } from "zod";
import { parseListId, createList, addItem, updateItem, listItems, describeSchema } from "../../slack/lists.js";
import { uploadSnippet } from "../../slack/upload.js";
import { postTable } from "../../slack/tables.js";
import { postChart } from "../../slack/charts.js";
import { buildReplyBlocks } from "../../slack/reply-blocks.js";
import { composeReplyInputSchema, describeReplyBlocks, chartFieldsSchema, tableFieldsSchema } from "../../platforms/reply-blocks.ts";
import { slackThreadFor } from "../../platforms/thread-keys.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { audience } from "../tool-audience.ts";

// ctx.threadKey is the RUN's session key, not necessarily a Slack thread_ts: a scheduled run uses
// `sched-<id>-<ts>` and a background agent `<realTs>::agent-<id>`. Passing one straight to Slack
// returned invalid_thread_ts, so every table/chart/snippet from a scheduled or background run
// failed. Resolve it to the launching thread when there is one, or "" to post top-level.

export function register(server, ctx) {
  const { channelId, text, threadKey } = ctx;
  // A Teams/Chat conversation id must never reach a Slack API, even when the gateway
  // also has a connected Slack bot. The signed context fixes the destination surface.
  if (platformOfConversation(channelId) !== "slack") return;
  const currentThreadTs = () => slackThreadFor(threadKey) || "";

  // ── Slack Lists (any allowed user) ──────────────────────────────────────────────
  // Create and edit Slack "Lists" (the native table/tracker in a channel) via the workspace bot
  // token — Composio has no Lists tools. `list_id` accepts a raw F-id or a pasted List URL.
  server.registerTool(
    "slack_list_create",
    audience("everyone", {
      description:
        "Create a new Slack List (the native table/tracker). By default makes a tasklist with a " +
        "'Name' text column + a 'Status' select (New / In progress / Done). Pass `todo_mode:true` for " +
        "Slack's built-in to-do fields instead, or a custom `columns` schema (each: {key, name, type, " +
        "is_primary_column?, options?}). Returns the new list_id — save it to add/update items. The " +
        "current conversation receives write access automatically so members can see the tracker.",
      inputSchema: {
        name: z.string(),
        description: z.string().optional(),
        todo_mode: z.boolean().optional(),
        columns: z.array(z.any()).optional(),
      },
    }),
    async ({ name, description, todo_mode, columns }) => {
      try {
        const { listId, schema } = await createList({ name, description, todoMode: todo_mode, columns, channelId });
        const cols = (schema || []).map((c) => `${c.name} (${c.type})`).join(", ");
        return text(`✅ Created List "${name}" — list_id \`${listId}\`.${cols ? `\nColumns: ${cols}` : ""}\nThe current conversation has write access. Add rows now with slack_list_add_item / slack_list_update_item.`);
      } catch (e) {
        return text(`Couldn't create the List: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "slack_list_add_item",
    audience("everyone", {
      description:
        "Add a row (item) to a Slack List. `list_id` is the List's F-id or a pasted List URL. `name` " +
        "sets the primary/title column. `fields` is an optional map of other columns keyed by column " +
        "name, key, or id → value (e.g. {\"Status\":\"In progress\"}; select values accept the option " +
        "label). Message fields take Slack message URLs; attachment fields take existing Slack file IDs; " +
        "link fields take URLs or {original_url, display_name?, display_as_url?} objects. Scalars and arrays " +
        "are accepted; [] clears these fields. Use slack_list_info first if you're unsure of the columns.",
      inputSchema: {
        list_id: z.string(),
        name: z.string().optional(),
        fields: z.record(z.string(), z.any()).optional(),
      },
    }),
    async ({ list_id, name, fields }) => {
      try {
        const listId = parseListId(list_id);
        const { itemId } = await addItem({ listId, name, fields, channelId });
        return text(`✅ Added item${name ? ` "${name}"` : ""}${itemId ? ` (id \`${itemId}\`)` : ""} to List \`${listId}\`.`);
      } catch (e) {
        return text(`Couldn't add the item: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "slack_list_update_item",
    audience("everyone", {
      description:
        "Update an existing row in a Slack List. Needs `list_id` and the item's `item_id` (the Rec-id " +
        "from slack_list_items). Pass `name` to change the title and/or `fields` (map of column " +
        "name/key/id → value, e.g. {\"Status\":\"Done\"}) to change other cells. Message fields take Slack " +
        "message URLs; attachments take existing Slack file IDs; links take URLs or {original_url, " +
        "display_name?, display_as_url?} objects. Scalars and arrays are accepted; [] clears these fields.",
      inputSchema: {
        list_id: z.string(),
        item_id: z.string(),
        name: z.string().optional(),
        fields: z.record(z.string(), z.any()).optional(),
      },
    }),
    async ({ list_id, item_id, name, fields }) => {
      try {
        const listId = parseListId(list_id);
        await updateItem({ listId, itemId: item_id, name, fields, channelId });
        return text(`✅ Updated item \`${item_id}\` in List \`${listId}\`.`);
      } catch (e) {
        return text(`Couldn't update the item: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "slack_list_items",
    audience("everyone", {
      description:
        "Read the rows of a Slack List. `list_id` is the F-id or a pasted List URL. Returns each item's " +
        "id (needed to update it), its title, and its other column values.",
      inputSchema: { list_id: z.string(), limit: z.number().optional() },
    }),
    async ({ list_id, limit }) => {
      try {
        const listId = parseListId(list_id);
        const { items } = await listItems({ listId, limit: limit || 100, channelId });
        if (!items.length) return text(`List \`${listId}\` has no items yet.`);
        const lines = items.map((it) => {
          const extra = Object.entries(it.cols).map(([k, v]) => `${k}: ${v}`).join(" · ");
          return `• \`${it.id}\` — ${it.title || "(untitled)"}${extra ? `  [${extra}]` : ""}`;
        });
        return text(`List \`${listId}\` (${items.length} item${items.length === 1 ? "" : "s"}):\n${lines.join("\n")}`);
      } catch (e) {
        return text(`Couldn't read the List: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "slack_list_info",
    audience("everyone", {
      description:
        "Show a Slack List's columns — name, key, id, type, and (for select columns) the available " +
        "choices. Use this to learn the exact fields before adding/updating items on a List you didn't " +
        "create.",
      inputSchema: { list_id: z.string() },
    }),
    async ({ list_id }) => {
      try {
        const listId = parseListId(list_id);
        const cols = await describeSchema(listId, channelId);
        if (!cols.length) return text(`Couldn't read columns for List \`${listId}\` — check the id and that the List is shared with the bot.`);
        return text(`List \`${listId}\` columns:\n${cols.map((c) => `• ${c}`).join("\n")}`);
      } catch (e) {
        return text(`Couldn't read the List: ${e.message}`);
      }
    }
  );

  // ── Slack file snippets — post a big table as a file (any allowed user, bot token) ──
  // Upload text (CSV/TSV/markdown/code) as a FILE into THIS channel + thread. Slack renders a
  // CSV/TSV file as a scrollable spreadsheet grid — the right shape for a large/wide table that a
  // message code block would cram or a Slack List would bloat. Hard-scoped to the current channel.
  server.registerTool(
    "slack_upload_snippet",
    audience("everyone", {
      description:
        "Post TEXT YOU GENERATE as a file/snippet into THIS thread — above all a big or wide TABLE as " +
        "CSV or TSV, which Slack renders as a scrollable spreadsheet grid (header row + a 'see it in full' " +
        "expander) — far better than a " +
        "cramped message code block, and lighter than a 100-row Slack List (use a List only for a " +
        "tracker people edit; use THIS for a read-only table/export). The filename EXTENSION drives " +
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
    async ({ content, title, filename, comment }) => {
      if (!channelId) return text("No channel context — can't upload a snippet here.");
      if (!String(content || "").trim()) return text("Nothing to upload — pass the table/text as `content`.");
      try {
        const { permalink } = await uploadSnippet({
          content,
          title: title || "",
          filename: filename || "",
          channelId,
          threadTs: currentThreadTs(),
          comment: comment || "",
        });
        return text(`✅ Posted the snippet to this thread${permalink ? ` (${permalink})` : ""}. It's a Slack file — don't also paste the table into a message.`);
      } catch (e) {
        return text(`Couldn't upload the snippet: ${e.message}`);
      }
    }
  );

  // ── Native Slack tables — post a Block Kit data table in THIS thread ──────────
  // Slack renders the structured rows with headers, pagination, sorting, and filtering. The table is
  // hard-scoped to the current channel + thread; use file snippets for exports over Slack's limits.
  server.registerTool(
    "slack_post_table",
    audience("everyone", {
      description:
        "Post a native Slack DATA TABLE into THIS thread. Use for a compact read-only result that " +
        "should stay inline and scan cleanly; Slack renders headers, pagination, sorting, and " +
        "filtering. Pass a `caption`, 1–20 `headers`, and 1–200 `rows`; every row must have exactly " +
        "one cell per header. A cell is a string, a number (kept numeric for correct sorting), or an " +
        "object: `{text, url}` for a clickable link, `{text, bold|italic|strike|code:true}` for " +
        "formatting, `{user:\"U…\"}` for a mention, `{button:{label, url}}` for a row button that " +
        "opens a URL. Plain strings may also carry `[label](url)`, bare https URLs, `**bold**`, " +
        "`code`, `~~strike~~` and `<@U…>` — they render as rich cells. Header cells are plain text. " +
        "`page_size` is 1–100 (default up to 10 visible rows), and `row_header_column` identifies the " +
        "row-label column for screen readers (default 0). All cells together are capped at Slack's " +
        "20,000-character limit. Use `slack_upload_snippet` instead for a big/wide export, or a Slack " +
        "List for an editable tracker. `summary` is optional notification/accessibility fallback text. " +
        "To put the table INSIDE your final answer instead of a separate message, use " +
        "`slack_compose_reply`. After this succeeds, reply with only a short takeaway — don't paste " +
        "the table again.",
      inputSchema: {
        ...tableFieldsSchema,
        summary: z.string().max(3000).optional(),
      },
    }),
    async ({ caption, headers, rows, page_size, row_header_column, summary }) => {
      if (!channelId) return text("No channel context — can't post a table here.");
      try {
        await postTable({
          channelId,
          threadTs: currentThreadTs(),
          caption,
          headers,
          rows,
          pageSize: page_size,
          rowHeaderColumn: row_header_column,
          summary,
        });
        return text("✅ Posted the native Slack table to this thread. Don't also paste the table into the reply.");
      } catch (e) {
        return text(`Couldn't post the table: ${e.message}`);
      }
    }
  );

  // ── Native Slack charts — post a Block Kit data visualization in THIS thread ──
  // Slack renders the structured data itself (line/bar/area/pie), so there is no image renderer,
  // public URL, or external chart service. Hard-scoped to the current channel + thread.
  server.registerTool(
    "slack_post_chart",
    audience("everyone", {
      description:
        "Post a native Slack CHART into THIS thread. Use for a compact visual comparison or trend, " +
        "not as decoration and not instead of a large exact table. `chart_type` is line, bar, area, " +
        "or pie. For line/bar/area pass 1–12 `series`, each with a unique `name` and 1–20 `{label, " +
        "value}` data points; every series must use the same labels (the first series defines axis " +
        "order). For pie pass 1–12 positive `{label,value}` `segments`. Titles/axis labels are short. " +
        "`summary` is optional accessible fallback text; when omitted it is generated from the data. " +
        "Slack renders the chart as a Block Kit data visualization using the bot's existing " +
        "`chat:write` scope. After this succeeds, reply with only a short takeaway — don't redraw or " +
        "paste the chart data unless the user asked for it.",
      inputSchema: {
        ...chartFieldsSchema,
        summary: z.string().max(3000).optional(),
      },
    }),
    async ({ chart_type, title, series, segments, x_label, y_label, summary }) => {
      if (!channelId) return text("No channel context — can't post a chart here.");
      try {
        await postChart({
          channelId,
          threadTs: currentThreadTs(),
          chartType: chart_type,
          title,
          series,
          segments,
          xLabel: x_label,
          yLabel: y_label,
          summary,
        });
        return text(`✅ Posted the native ${chart_type} chart to this thread. Don't also redraw or paste the chart data in the reply.`);
      } catch (e) {
        return text(`Couldn't post the chart: ${e.message}`);
      }
    }
  );

  // ── Composed replies — Block Kit attached to the FINAL answer ──────────────────
  // The handler validates and acknowledges; the daemon reads the call from the engine stream
  // (engines/stream.js, engines/codex.js → platforms/reply-blocks.ts, slack/reply-blocks.js) and progress.js appends the
  // blocks under the answer text on chat.stopStream. Same ack-only posture as report_progress —
  // and the same gate: only a run with a live Slack progress writer (a foreground turn, a visible
  // API run) is offered the tool, so a scheduled, background or clean run never stages blocks
  // that nothing would render.
  if (ctx.progressReport) server.registerTool(
    "slack_compose_reply",
    audience("everyone", {
      description:
        "Attach native Slack Block Kit to YOUR FINAL ANSWER so one polished message carries the " +
        "takeaway and its visuals (instead of a separate post per chart/table). Pass 1–12 ordered " +
        "`sections`: `{type:\"chart\", chart_type, title, series|segments, x_label?, y_label?}` (same " +
        "rules as slack_post_chart), `{type:\"table\", caption, headers, rows, page_size?, " +
        "row_header_column?}` (same rules as slack_post_table, incl. link/formatted/button cells), " +
        "`{type:\"text\", markdown}` (≤3000 chars), `{type:\"collapsible\", title, markdown, " +
        "collapsed?}` for sources/details/long explanations, `{type:\"card\", title, subtitle?, body?, " +
        "subtext?, image_url?, buttons?:[{label,url}]≤3}` for a product/result/file card, " +
        "`{type:\"links\", buttons:[{label,url}]≤5}` for action links, `{type:\"divider\"}`. The blocks " +
        "render under your streamed answer text and above the run footer, in this order. Call it " +
        "once with every section (a later call replaces the earlier snapshot), then write the short " +
        "answer text as usual — don't repeat the chart/table data in prose. The call is refused with " +
        "the reason when a section breaks a Slack limit; fix and retry.",
      inputSchema: { sections: composeReplyInputSchema.shape.sections },
    }),
    async ({ sections }) => {
      if (!channelId) return text("No channel context — can't compose a reply here.");
      try {
        const blocks = buildReplyBlocks(sections);
        return text(
          `✅ Staged ${blocks.length} block${blocks.length === 1 ? "" : "s"} (${describeReplyBlocks(sections)}) for the final ` +
          "answer: they render under your reply text automatically. Now write the short takeaway — " +
          "don't paste the same chart/table data again.",
        );
      } catch (e) {
        const reason = e?.issues?.length
          ? e.issues.map((issue) => `${issue.path?.join(".") || "sections"}: ${issue.message}`).join("; ")
          : String(e?.message || e);
        return text(`Couldn't compose the reply: ${reason}`);
      }
    }
  );
}
