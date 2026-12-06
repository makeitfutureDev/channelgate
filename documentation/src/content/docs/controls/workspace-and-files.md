---
title: Workspace and file controls
description: Reference for confined file listing, reading, search, Composio staging, and public links.
---

Paths are relative to the current conversation’s effective workspace. A signed run capability is checked on each call; effective Clean runs omit these tools. The three workspace reads (`workspace_list`, `workspace_read`, `workspace_search`) are offered only to a harness without file tools of its own: Claude Code and Codex read the work folder and its additional folders with their own tools, in Read-only mode too, and are not offered them. Where they are offered, they are also available to the permitted interactive SSH toolset. Files cannot escape the workspace through traversal or symlinks. See [files and editor](/docs/features/files-and-editor), [file sharing](/docs/features/file-sharing), and [public links](/docs/features/public-file-links).

## workspace_list

**Optional:** `path` (string; default workspace root, `""`), `recursive` (boolean; default false).

```json
{
  "path": "deliverables",
  "recursive": true
}
```

**Scope and result:** Read-only listing in the current workspace. Nonrecursive results identify `dir`, `file`, or `unavailable` plus relative path. Recursive results contain relative file paths, or an empty-folder notice.

**Limits:** Recursive traversal is bounded to 500 files and 500 visited real directories, with cycle detection. Inaccessible or escaping entries are not opened. This is a listing tool, not shell permission or a write operation.

## workspace_read

**Required:** `path` (string).

```json
{
  "path": "deliverables/plan.md"
}
```

**Scope and result:** Returns the UTF-8 contents of one confined regular text file. Available without granting a shell, including the read-only engine workspace path.

**Limits:** File size must be at most 65,536 bytes (64 KiB). Binary files containing NUL and invalid UTF-8 are refused. A size refusal is not a partial read; use an appropriate permitted tool for larger files.

## workspace_search

**Required:** `query` (nonempty string). **Optional:** `path` (string; default workspace root).

```json
{
  "query": "migration",
  "path": "docs"
}
```

**Scope and result:** Read-only literal, case-sensitive search of UTF-8 files under the supplied directory. Returns `relative/path:line:matching text`, or “No matches.” It does not interpret regular expressions.

**Limits:** At most 500 files, 2 MiB total scanned content, and 100 matching lines. Files above 64 KiB, invalid UTF-8, and binary files are skipped. Matching text is clipped to 500 characters per line. A bounded no-match result is not a proof that every workspace byte was scanned.

## share_file

**Required:** `path` (workspace-relative string). **Optional on Slack:** `comment` (string, maximum 3,000 characters; default empty).

```json
{
  "path": "deliverables/report.docx"
}
```

**Scope and result:** Available on every chat system; the answer depends on what the chat system declares.
On Slack it sends the unchanged bytes of a confined workspace file into the current thread with the
bot (top level when the run has no real thread) and returns the filename and a permalink when
available; no personal account selection is needed. On Microsoft Teams and Google Chat it posts
**Open file** in the current conversation for the requester to open a private file window. Current
gateway access and membership are checked before delivery and again when opening/downloading.
Text/Markdown has a literal preview of up to 2,600 bytes; the download returns the complete original file.

**Limits:** On Slack at most 25 MiB; files outside the current working folder and symlink file
routes are refused, and after success the agent does not paste the content or re-upload it through
Composio. On Teams and Google Chat a connected transport and the gateway Public URL are required for
authenticated browser downloads; binary documents such as DOCX/PDF download for opening in their
application. This does not upload to OneDrive, create a public link or send a proactive DM. Editing
remains limited to eligible text and current write access. The older `slack_share_file` name no
longer works: a call by it runs nothing and is answered with the tool and fields to use now.

## stage_file_for_composio

**Required:** `path` (workspace-relative string), `tool` (target Composio tool slug), `identity` (`user` or `agent`, matching the identity that will execute that tool). **Optional:** `filename` (defaults to source name), `mimetype` (detected when absent).

```json
{
  "path": "deliverables/report.pdf",
  "tool": "GOOGLEDRIVE_UPLOAD_FILE",
  "identity": "user"
}
```

**Scope and result:** Stages actual file bytes into the selected Composio identity’s storage and returns the `{name, mimetype, s3key}` object inside its acknowledgement. Pass that object unchanged to the selected identity’s file-taking tool. Nothing becomes publicly downloadable.

**Limits:** The selected identity must have a usable token-mode key; Enterprise SDK sessions do not supply this staging key. The consumer/MCP-key limit is 25 MiB, project API-key limit 100 MiB. Staging on one identity does not allow the other identity to use its file. This does not itself authorize a subsequent upload or email send.

A temporary public download URL for a file is a credential type since 0.7.3: create, list and revoke one with [`add_credential`, `list_credentials` and `remove_credential`](/docs/controls/accounts-and-secrets#add_credential) and type `public_link` (the older `create_public_file_link`, `list_public_file_links` and `revoke_public_file_link` names no longer work: a call by one runs nothing and is answered with the tool, type and fields to use now).

## conversation_history

Read messages from the current conversation on any chat system whose connector supports history: Slack (through the bot token), Microsoft Teams and Google Chat. Pass `{"thread":"current","limit":30}` to read the current thread, use a thread ID from an earlier result (on Slack the parent's `thread_ts`), or omit `thread` to read across the conversation. The default limit is 30 messages and the maximum is 200 (a whole Slack channel returns at most 100).

Messages appear oldest first, with author, time, and safe attachment metadata (on Slack also each file's ID, MIME type and size; never a private download URL). Conversation-wide results identify each message's thread (on Slack with its reply count). When the connector downloads attachments by message, the result includes the message ID needed to retrieve a file. No other conversation can be named; search beyond it uses the chat system's toolkit in Composio. The older `slack_channel_history` and `slack_thread_replies` names no longer work: a call by one runs nothing and is answered with the tool and fields to use now.

## conversation_download_file

Retrieve an earlier attachment in this conversation into the current thread's uploads folder and get its local path. On Slack pass the `file` ID shown in a history result (or a pasted Slack file link); Slack must confirm that the file is shared in this conversation, files over 500 MB are refused and an already downloaded file is reused. On Teams and Google Chat pass the `message` ID from a history result, the returned `thread` ID for a reply and the `file` name to select among multiple attachments. The older `slack_download_file` name no longer works: a call by it runs nothing and is answered with the tool to use now and `file` in place of `file_id`.

The connector checks current conversation access and the platform's file permissions. A Google Drive share in Google Chat or a Teams file outside the allowed SharePoint drives returns a reason the download could not proceed.
