---
title: Native Slack controls
description: Reference for Slack Lists, file snippets, tables, charts, and composed replies.
---

These tools use the gateway’s Slack bot token and trusted current conversation/thread destination, not a personal Composio connection. A signed current-run capability is required. Effective Clean turns omit them; Teams and Google Chat do not acquire equivalent native Slack surfaces. Unattended artifacts resolve to the launching Slack thread when one exists, otherwise the channel timeline. See [report formats](/docs/features/report-artifacts) and [Slack history](/docs/features/slack-history). Reading this conversation, fetching an earlier file and sharing a workspace file are the neutral [`conversation_history`, `conversation_download_file` and `share_file`](/docs/controls/workspace-and-files#share_file), which Slack answers with the same bot token (the older `slack_channel_history`, `slack_thread_replies`, `slack_download_file` and `slack_share_file` names no longer work: a call by one runs nothing and is answered with the tool and fields to use now). The native table, chart, file snippet and composed-reply tools are `post_table`, `post_chart`, `upload_snippet` and `compose_reply`, offered where the chat system declares the native capability (today Slack only); the older `slack_post_table`, `slack_post_chart`, `slack_upload_snippet` and `slack_compose_reply` names no longer work either: a call by one runs nothing and is answered with the tool to use now.

## chat_list

Create and edit a native Slack List (the editable table/tracker) in the current conversation, as the bot: one tool with an `action` (`create`, `add_item`, `update_item`, `items`, `info`). `list_id` takes the raw List ID or a pasted List URL. It is offered where the chat system declares native Lists (today Slack only); on Microsoft Teams and Google Chat the agent offers a table instead. It replaces `slack_list_create`, `slack_list_add_item`, `slack_list_update_item`, `slack_list_items` and `slack_list_info`. The older names no longer work: a call by one runs nothing and is answered with the tool, action and fields to use now.

**Scope:** every action reaches only a List that belongs to the current conversation: one the bot created here, or one shared with it. Knowing another List's ID or URL does not bypass that check, and no destination channel parameter is accepted.

### `create` (was `slack_list_create`)

**Required:** `name` (string). **Optional:** `description` (string), `todo_mode` (boolean; default false), `columns` (array of custom Slack schema objects).

```json
{"action":"create","name":"Launch actions","description":"Reviewed actions for the next release"}
```

**Scope and result:** Creates a List with the bot and shares write access with the current conversation. Returns the `list_id` and a column summary.

**Limits:** Default columns are primary Name text and Status select (New / In progress / Done). `todo_mode:true` selects built-in to-do fields; custom columns use Slack’s schema (`key`, `name`, `type`, optional `is_primary_column` and `options`). The app needs Lists scopes and Slack service support.

### `add_item` (was `slack_list_add_item`)

**Required:** `list_id` (raw List ID or pasted List URL). **Optional:** `name` (primary/title value), `fields` (map of column name/key/ID to value).

```json
{"action":"add_item","list_id":"FEXAMPLELIST","name":"Review deployment","fields":{"Status":"In progress"}}
```

**Scope and result:** Adds one record to a List of the current conversation. Returns the new record’s item ID when provided by Slack.

**Limits:** Inspect schema first when fields are unknown. Select fields accept visible option labels. This changes a shared tracker; it is not a read-only report export.

### `update_item` (was `slack_list_update_item`)

**Required:** `list_id` (ID or URL), `item_id` (record ID from `items`). **Optional:** `name`, `fields` (column-name/key/ID map).

```json
{"action":"update_item","list_id":"FEXAMPLELIST","item_id":"RecExample","fields":{"Status":"Done"}}
```

**Scope and result:** Updates the identified record on a List of the current conversation. Returns an acknowledgement naming the List and item.

**Limits:** Requires an existing item ID; a title is not an item identifier. The bot must have List access. Verify the target record instead of creating a duplicate when an update is refused.

### `items` (was `slack_list_items`)

**Required:** `list_id` (ID or URL). **Optional:** `limit` (number; handler default 100).

```json
{"action":"items","list_id":"FEXAMPLELIST","limit":50}
```

**Scope and result:** Reads one result page of List rows and returns each item ID, title, and other field values. Empty Lists return an explicit notice.

**Limits:** The MCP schema does not enforce a numeric maximum here; Slack applies its own API limit. This wrapper does not exhaustively paginate a large tracker.

### `info` (was `slack_list_info`)

**Required:** `list_id` (ID or URL).

```json
{"action":"info","list_id":"FEXAMPLELIST"}
```

**Scope and result:** Returns column names, keys, IDs, types, primary-column status, and select choices for a List of the current conversation.

**Limits:** It reads schema, not records. An unreadable schema can return a no-columns/access notice; do not guess field IDs or assume an inaccessible List is empty.

## upload_snippet

**Required:** `content` (nonblank string). **Optional:** `title`, `filename`, `comment` (strings; default empty). Filename defaults to a sanitized title-derived name with `.csv` when no extension is supplied.

```json
{
  "content": "Task\tHours\nReview\t2\nTest\t3\n",
  "title": "Task hours",
  "filename": "task-hours.tsv"
}
```

**Scope and result:** Uploads generated text as a file to the current conversation/thread and returns an acknowledgement with a permalink when available. CSV/TSV extensions produce spreadsheet previews; text/code/Markdown extensions produce snippets.

**Limits:** Use for generated text, not to relay an existing binary file through the prompt. Slack upload/service limits apply; the schema itself has no explicit content-length bound. After success, do not duplicate the complete dataset in another message.

## post_table

**Required:** `caption` (1–300 characters), `headers` (1–20 strings, each 1–200 characters), `rows` (1–100 arrays, with 1–20 string or finite-number cells each). **Optional:** `page_size` (integer 1–100; default up to 10 visible rows), `row_header_column` (integer 0–19; default 0), `summary` (string, maximum 3,000).

```json
{
  "caption": "Task hours",
  "headers": [
    "Task",
    "Hours"
  ],
  "rows": [
    [
      "Review",
      2
    ],
    [
      "Tests",
      3
    ]
  ],
  "page_size": 10
}
```

**Scope and result:** Posts a native Slack table with the current conversation/thread destination. Returns a posted acknowledgement. Numeric cells remain numeric for sorting.

**Limits:** Each row must match the header count; row-header index must identify an actual column. Combined cell content is capped at 10,000 characters. Use CSV/TSV for larger datasets and Lists for editable records.

## post_chart

**Required:** `chart_type` (`line`, `bar`, `area`, `pie`), `title` (1–50 characters). **Required by type:** `series` for line/bar/area (1–12 objects with `name` 1–20 and `data` 1–20 `{label,value}` points); `segments` for pie (1–12 `{label,value}` objects). Labels are 1–20 characters, values finite numbers; pie values must be positive. **Optional:** `x_label`, `y_label` (maximum 50), `summary` (maximum 3,000).

```json
{
  "chart_type": "bar",
  "title": "Tasks completed",
  "series": [
    {
      "name": "Tasks",
      "data": [
        {
          "label": "Mon",
          "value": 3
        },
        {
          "label": "Tue",
          "value": 5
        }
      ]
    }
  ],
  "y_label": "Count"
}
```

**Scope and result:** Posts a native chart using the bot’s `chat:write` scope in the current conversation/thread. Returns a posted acknowledgement. A accessible summary is generated when omitted.

**Limits:** Series names and point labels must be unique. All series must use the same category set; the first series determines display order and subsequent series are normalized to it. Pie segment labels must be unique. No external renderer or public image URL is required.

## compose_reply

**Required:** `sections` (1–12 ordered sections). Each section is a chart, table, text block, collapsible panel, card, link buttons, or divider. Chart and table sections follow the limits of `post_chart` and `post_table`.

```json
{
  "sections": [
    { "type": "text", "markdown": "The deployment is ready for review." },
    { "type": "links", "buttons": [{ "label": "Open deployment", "url": "https://example.com/deployment" }] }
  ]
}
```

**Scope and result:** Stages native Slack Block Kit under the agent's final answer in the current conversation. Call once with the complete section list; a later call replaces the earlier one. The agent then writes a short answer without repeating the staged content.

**Limits:** Available only when the run has a live Slack progress writer. The tool validates Slack section limits and refuses invalid content with a reason. It does not post a separate message.

## code_channel

Open, update and archive a code channel: one tool with an `action` (`open`, `update`, `archive`). It replaces `open_code_channel`, `update_code_channel` and `archive_code_channel`. The older names no longer work: a call by one runs nothing and is answered with the tool, action and fields to use now, and an approval card saved under one before the upgrade is carried over to the new call by the update. On Google Chat the same tool and actions open and manage a code space (a new space per task, after the operator enables code spaces); Teams does not offer it.

### `open` (was `open_code_channel`)

**Required:** `task` (3–2,000 characters). **Optional:** `name` (up to 80 characters), `mode` (`auto`, `worktree`, `in_place`; default `auto`), `private` (boolean; defaults to origin channel visibility).

**Scope and result:** Requests a dedicated Slack code channel for an explicitly requested task. A human must approve the card before creation. It inherits the origin's folder, access, secrets and skills; `auto` uses a task branch in a git worktree when the folder is a repository, otherwise its own files. Returns the channel and work location; starts the first turn when available.

**Limits:** Starts from a live message in a regular channel, never a DM, another code channel, scheduled run or background run. The Code tab shows the task diff; teammates can join the dedicated channel.

### `update` (was `update_code_channel`)

**Optional:** `title` (up to 200 characters), `context_items` (up to five objects with `key` up to 64, `label` up to 128, optional `icon` and `url`), `view`, `refresh_diff` (boolean). Supply at least one change.

**Scope and result:** Updates the current code channel's title, context bar, artifact tab or Code diff. `view.type` is `html`, `block_kit`, `canvas` or `pull_request`; optional `key` (up to 255 characters) identifies a replaceable tab and `name` (up to 80) labels it. Supply `content` for a self-contained HTML preview, `blocks` (up to 50) for Block Kit, `canvas_id` for a canvas, or `pr_url` for an HTTPS pull request. Returns per-change success or error messages.

**Limits:** Only an active code channel. Context items merge with defaults, with up to five items total. HTML renders sandboxed. Diff refresh normally happens after each turn; `refresh_diff:true` forces a refresh.

### `archive` (was `archive_code_channel`)

**Optional:** `summary` (up to 3,900 characters).

**Scope and result:** After the requester agrees and a human approves the card, posts the wrap-up, shares it to the origin thread, closes the session and archives the current code channel.

**Limits:** Only a code channel. History and artifact tabs remain readable and searchable; the task branch remains on disk. An already archived channel returns a notice.

## propose_thread_forks

**Required:** `forks`, an array of 1–10 objects, each with `title` (one line, 1–100 characters) and `prompt` (1–2,000 characters). The whole formatted proposal must fit 2,400 characters; embedded code fences and control characters are refused.

**Scope and result:** Proposes separate discussion threads from the current Slack thread. One durable card shows every title and opening prompt. The requester or an admin must click **Create N forks**, including in Auto mode. The tool returns pending immediately; the daemon waits for the source turn to finish, creates each child from the same context, requests its opening response, and posts an index. Each child has its own session and Activity entry.

**Limits:** A trusted foreground Slack turn with a supported container session is required. Sudo and code-channel sources are refused. Current requester access, session, runtime scope and working folder are rechecked on execution. Pending proposals reuse one card, and a decision executes once. Partial failures retain created links. Uncertain creates and executions interrupted by a restart are not automatically replayed. Pending unapproved cards survive restarts. Child responses follow ordinary access, license and concurrency limits.
