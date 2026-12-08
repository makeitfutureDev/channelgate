---
title: Account and secret controls
description: Controls for connected accounts, email, and scoped environment credentials.
---

Credential tools change saved account or environment state. Prefer the private UI fields so secrets never enter chat history. No tool on this page reveals a stored secret value. Process environment availability and connected-account identity are separate concepts. A person's reply mentions, voice auto-start and personal Composio key are settings: see [`change_setting`](/docs/controls/conversation-settings#change_setting).

## Email account tools

An email account is a mailbox's IMAP and SMTP settings entered once on one form — in the admin UI (a conversation's Connections, or a person under Users), in Slack's ⚙️ Settings (the **MCP** page for the conversation's account, the **You** page for your own), in Teams' Settings → MCPs, or through Google Chat's private settings form. Both logins are tested before the account is stored, passwords are write-only, and the mail clients run in the gateway. There is no tool that connects an account: a password typed into chat would stay in the conversation's history.

| Tool | Purpose |
| --- | --- |
| `list_email_accounts` | The accounts this turn may use: the conversation's (`channel/<name>`) and the requester's own (`personal/<name>`), with address and whether sending is enabled. |
| `email_mailboxes` | Folders and their roles. |
| `email_search` | Newest-first listing with `query`, `from`, `to`, `subject`, `since`, `before`, `unseen`, `flagged` and `limit` (≤ 50). |
| `email_read` | One message by uid: headers, text body (HTML converted), attachments with part ids. |
| `email_download_attachment` | Saves one attachment under `uploads/email/<account>/` in the working folder (≤ 50 MB). |
| `email_move` / `email_set_flag` | File a message elsewhere; mark seen, unseen, flagged, unflagged or answered. |
| `email_send` | Send as the account, with attachments from the working folder (10 files, 25 MB total) and `in_reply_to` threading; a copy goes to the Sent folder when the server has one. |

**Authority and scope:** channel accounts are usable by anyone authorized in the conversation; personal accounts exist only in runs their owner authored — never in another person's turn, a scheduled run or an HTTP run-API turn. `account` takes a name, `personal/<name>`, `channel/<name>` or the address, and a bare name present in both scopes is refused until qualified.

**Restrictions:** sending is refused on an account whose *allow sending* is off. Replies, streams and job output are redacted of every stored password.

## list_email_accounts

**Arguments:** none.

**Scope and result:** Lists available channel and verified requester's personal accounts, their names, addresses, scopes, mail servers and whether sending is enabled. Never returns passwords. Connect accounts through the private settings forms described above.

**Limits:** Personal results in a shared channel are visible to that thread's audience; explain this before reading personal mail. HTTP run-API attribution does not grant access to personal accounts.

## email_mailboxes

**Optional:** `account` (account selector described above; optional only when exactly one account is available).

**Scope and result:** Lists selectable folders and their special roles for the chosen account.

## email_search

**Optional:** `account`, `mailbox` (defaults to `INBOX`), `query`, `from`, `to`, `subject`, `since` (inclusive ISO date), `before` (exclusive ISO date), `unseen`, `flagged`, and `limit` (integer 1–50; default 20).

**Scope and result:** Returns matching message UIDs, dates, senders, subjects, unread/flag marks and attachment counts, newest first. Filters combine with AND; omit filters to list recent messages. Use the UID with the same account and mailbox in subsequent controls.

## email_read

**Required:** `uid` (positive integer from search). **Optional:** `account`, `mailbox` (default `INBOX`), `max_chars` (integer 500–100,000; default 20,000).

**Scope and result:** Returns headers, text body (plain text preferred, HTML converted), and attachment part IDs. Reports truncated bodies; raw body reads are bounded to 2 MiB.

## email_download_attachment

**Required:** `uid` (positive integer), `part` (part ID from `email_read`, such as `2` or `1.2`). **Optional:** `account`, `mailbox` (default `INBOX`).

**Scope and result:** Saves one attachment under `uploads/email/<account>/` in the current working folder and returns its relative path, size and content type.

**Limits:** 50 MiB per attachment; confined no-follow writes. Read the returned file or share it through the current conversation's file tool.

## email_move

**Required:** `uid` (positive integer), `to` (destination mailbox path from `email_mailboxes`). **Optional:** `account`, `mailbox` (source; default `INBOX`).

**Scope and result:** Moves the message, returning source, destination and the new UID when the server provides one. Use for archiving, trash or filing only within the selected account.

## email_set_flag

**Required:** `uid` (positive integer), `flag` (`seen`, `unseen`, `flagged`, `unflagged`, `answered`). **Optional:** `account`, `mailbox` (default `INBOX`).

**Scope and result:** Changes the selected message's flag and returns a confirmation identifying account, mailbox and UID.

## email_send

**Required:** `to` (nonempty array of recipient strings), `subject`, `text` (plain-text body). **Optional:** `account`, `cc`, `bcc` (recipient arrays), `html` (HTML alternative), `attachments` (up to 10 working-folder-relative paths), `in_reply_to` (original Message-ID for threading), `reply_to` (Reply-To header).

**Scope and result:** Sends from the connected account's address, returns accepted and rejected recipients and Message-ID when available, and reports whether a Sent copy was saved. Names such as `Name <person@example.com>` are accepted as recipient strings.

**Limits:** Sending must be enabled for the selected account. Attachments must be confined to the working folder and total at most 25 MiB. Confirm recipients and content unless the user already supplied them; personal accounts send as that person. A Sent copy depends on the server exposing a Sent mailbox.

## Related guides

[Accounts](/docs/features/connected-accounts), [environment configuration](/docs/configuration/environment-variables), [secrets](/docs/features/secrets), [Composio SDK](/docs/features/composio-sdk), and [Make connections](/docs/features/make-mcp).

## list_credentials

List credentials: one tool with an optional `type` (`api_token`, `skill_token`, `ssh_key`, `public_link`, `secret` or `app_connection`). Without a `type` it lists every type. Older tool names no longer work: a call by one runs nothing and is answered with the tool, type and fields to use now. A list never shows a token's, a key's, a link's or a secret's value.

### `api_token`

**Scope and result:** Lists this requester's HTTP run API tokens in the current conversation. A channel manager or administrator can list all tokens here. Returns IDs, labels, status, and last four characters, never token values. Requires a trusted human requester.

### `skill_token`

**Scope and result:** Lists the approved requester's personal skill catalog token IDs, names, prefixes, creation/last-use dates, and revoked status. Never returns token values.

### `ssh_key`

**Scope and result:** Lists the requesting user's registered SSH key IDs, fingerprints, types, labels, added time, and last-use time. It never lists another person's keys. No user selector is accepted.

### `public_link`

**Arguments:** none besides `type`.

**Scope and result:** Read-only listing of live public links belonging to the current conversation. Returns IDs, file paths, purpose, expiry, and fetch counts; empty state is explicit.

**Limits:** The actual token URLs are not recoverable from the listing. Other conversations’ links are not returned. Use the returned ID with `remove_credential`.

### `secret`

| Argument | Required | Meaning and default |
| --- | --- | --- |
| `scope` | No | `all` (default), `organization`, `personal`, `conversation`; aliases `org`, `my`, `channel`. |

**Authority and scope:** Admitted current conversation; personal details require a verified author, organization masked tails/setter details require admin.

**Result:** Names, providers, protection/exposure/host state, resolvability and authorized masked metadata by scope, ending with a **Finding** for each automatically readable secret with no rule.

**Restrictions:** Never returns raw values. Effective precedence is conversation over personal over organization. Listings are live; an already-running process retains its start environment. Strict runtime guard can withhold readable/unprotected secrets.

### `app_connection`

**Arguments:** none besides `type`.

**Scope and result:** Lists the requesting person's own private application connections (Composio SDK mode): application, alias, status in words, the connection ID, and whether this tool may remove it. Another person's account and a shared account are never listed. It is for cleaning up; what an agent can use is still answered by the connection discovery tool.

**Limits:** Requires an approved, verified requester. In personal-token mode connections are managed in Composio and the list says so; a list of every type leaves this one out there. `add_credential` has no such type: a sign-in is given by its owner on their Activity page.

## add_credential

Create or register a credential: one tool with a `type` (`api_token`, `skill_token`, `ssh_key`, `public_link` or `secret`). Older tool names no longer work: a call by one runs nothing and is answered with the tool, type and fields to use now. A field of another type is refused in words and nothing is created.

### `api_token`

**Required:** `name` (string label).

**Scope and result:** Creates a personal HTTP run API token bound to this conversation. Runs act as the token owner with their current role, conversation authorization, and personal connections. Returns the token value once with an example request; subsequent listings never reveal it. Runs appear as threads in this conversation.

**Restrictions:** Works only in a turn the person started by writing in this conversation. A schedule, a loop, a background agent, a follow-up the gateway started, a run started through the HTTP run API, a voice or relayed request and an SSH session are refused with the reason, and nothing is created; listing and revoking still work there. Every creation is announced in the thread: who created the token, its name and id, never its value. The token stops working when revoked or when its owner loses access. Store the returned value securely.

### `skill_token`

**Required:** `name` (string label, such as `work laptop`).

**Scope and result:** Creates a personal token for the skill catalog's MCP endpoint and returns its value once with client connection instructions. It acts as the requester: organization skills, skills of channels that admit them, and their personal skills. Read, proposal, and edit rights follow the same access rules; library export is unavailable.

**Restrictions:** Requires an approved person, and works only in a turn they started by writing in the conversation, with the same refusals and thread announcement as `api_token`. At most five active tokens per person. Copy the value securely; it cannot be shown again.

### `ssh_key`

**Required:** `public_key` (the single public-key line). **Optional:** `label` (string).

```json
{
  "type": "ssh_key",
  "public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA example-laptop",
  "label": "Work laptop"
}
```

**Scope and result:** Registers a key only for the trusted requester already authorized in this conversation (an administrator or an approved user the conversation admits). Returns key fingerprint, family, label, and whether host export succeeded. Registration alone does not grant access to any conversation; see [SSH access controls](/docs/controls/ssh).

**Limits:** Only public keys; never private key material. Accepted families include ED25519, supported ECDSA and security-key forms, and RSA of at least 2,048 bits. DSA, malformed blobs, and multiline input are refused. The example demonstrates argument shape; replace it with your actual `.pub` line.

### `public_link`

**Required:** `path` (workspace-relative string), `purpose` (`upload` or `share`). **Optional:** `minutes` (positive integer): a `share` link defaults to 1,440 (24 hours), an `upload` link to 5.

```json
{
  "type": "public_link",
  "path": "deliverables/report.pdf",
  "purpose": "share",
  "minutes": 120
}
```

**Scope and result:** Creates a temporary unauthenticated download URL for one confined file and returns the URL and expiry. An administrator must enable Public file links and configure Public URL. Human `share` requires an approval decision naming the file/duration, answered within the same turn; channel Auto does not supply that human decision. An `upload` link needs no approval.

**Limits:** `share` lasts at most 2,880 minutes (48 hours), with no configured fetch-count cap. `upload` lasts at most 15 minutes and permits 5 fetches; send it to the authorized ingest API, not the chat. Hidden files, the managed `.claude` tree and credential-shaped names are refused. The file is re-confined on each fetch. Turning the global switch off, revocation, or expiry stops future downloads. Public bytes already fetched cannot be recalled.

### `secret`

Write a personal or organization environment secret.

| Argument | Required | Meaning and default |
| --- | --- | --- |
| `name` | Yes | Environment-variable name; validated and normalized by storage. |
| `value` | Yes | Secret value; never returned, shown in progress, or saved on an approval. |
| `scope` | No | `personal` (default), `organization`; aliases `my`, `org`. |
| `hosts` | No | Up to 16 declared destination patterns; omitted preserves existing rule choice. |
| `mode` | No | `auto`, `hidden`, `readable`; new entries default auto, omitted on updates preserves choice. |
| `headers` | No | Up to 8 supported credential header names; optional. |
| `format` | No | `bearer`, `raw`, `basic-password`, `basic-user`; optional credential-format rule. |

**Authority and scope:** Verified self for personal; administrator for organization. No approval card is posted.

**Result:** Saved name and protection state, without value.

**Restrictions:** Conversation values use its Variables/Secrets form or admin UI. Never paste into a shared channel. Built-in and declared HTTPS rules determine placeholder use; broad multi-tenant destination suffixes are refused. Delete a chat credential source message after saving.

## remove_credential

Revoke or remove a credential: one tool with a `type` (`api_token`, `skill_token`, `ssh_key`, `public_link`, `secret` or `app_connection`) and an `id` (a `name` for a secret). Older tool names no longer work: a call by one runs nothing and is answered with the tool, type and fields to use now.

### `api_token`

**Required:** `id` (integer token ID from `list_credentials`).

**Scope and result:** Revokes a token in the current conversation. Its next API request is refused with HTTP 401. Repeated revocation reports that it is already revoked.

**Restrictions:** Requires a trusted human requester who owns the token, manages this channel, or is an administrator. Cannot revoke a token belonging to another conversation.

### `skill_token`

**Required:** `id` (integer from `list_credentials`).

**Scope and result:** Revokes one of the approved requester's own personal skill catalog tokens. Revocation takes effect on the token's next request. Cannot revoke another person's token.

### `ssh_key`

**Required:** `id` (your key fingerprint such as `SHA256:…`, or registered key ID).

**Scope and result:** Removes a matching key belonging to the requesting person and refreshes host authorized-key export. Returns the removed fingerprint or a no-match notice.

**Limits:** New connections using that key are refused at once across every conversation grant; open sessions using it are closed on the next refresh.

### `public_link`

**Required:** `id` (string, from the live-link listing).

**Scope and result:** Revokes the named link in the current conversation and returns its file path and completed fetch count, or a no-such-link/already-expired notice. No approval card is posted.

**Limits:** An ID learned from another conversation cannot be revoked here. Revocation does not recall completed downloads.

### `secret`

| Argument | Required | Meaning and default |
| --- | --- | --- |
| `name` | Yes | Variable name. |
| `scope` | No | `personal` (default), `organization`; aliases `my`, `org`. |

**Authority and scope:** Verified self for personal; administrator for organization.

**Result:** Removed-name confirmation.

**Restrictions:** Conversation entries are managed through their private form. Other scopes remain; in-flight processes retain their existing environment.

### `app_connection`

**Required:** `id` (the connection ID from `list_credentials`).

**Scope and result:** Removes one of the requesting person's own private application connections, only when it is of no use as it is: its sign-in expired, failed or was revoked, or was started more than an hour ago and never finished. Returns the application, alias and the state it was in. Only the connection is removed; nothing is revoked at the application.

**Restrictions:** Only in a turn the person started by writing in the conversation; a schedule, background agent, follow-up, API run or relayed request is refused. A working connection, one an administrator disabled, a shared one and another person's are refused: a working connection is deleted by its owner on their Activity page (Settings, Connections). A sign-in started less than an hour ago and the expired connection a Reconnect is replacing are left alone, and nothing is removed while the person's own connect or reconnect is running. Removing an expired connection gives up reconnecting it under its alias. Every removal is audited (`app_connection_removed`) without the alias.

## change_credential

Change a stored credential without changing its value: one tool with a `type` (today only `secret`) and exactly one change per call, `mode` or `allow_host`. Older tool names no longer work: a call by one runs nothing and is answered with the tool, type and fields to use now, and an approval card saved under one before the upgrade is carried over to the new call by the update.

### `secret`

| Argument | Required | Meaning and default |
| --- | --- | --- |
| `name` | Yes | Existing secret name. |
| `scope` | No | `personal` (default), `organization`, `conversation`; aliases `my`, `org`, `channel`. |
| `mode` | One of the two | `hidden`, `readable`, or `auto`: the hidden/readable exposure. |
| `allow_host` | One of the two | One exact hostname, no wildcard, to approve for a hidden secret awaiting destination approval. |

**Authority and scope:** `mode`: verified self for personal, administrator for organization, conversation manager/admin for conversation; `readable` posts a durable approval card at the scope's tier (the owner for personal, an administrator for organization, anyone working in the conversation for its own), `hidden`/`auto` post none. `allow_host`: posts an approval card naming the secret and the server, approved at the scope's tier; asking for an organization secret needs an administrator, and the handler checks scope access too.

**Result:** Resolved exposure and destination metadata (next-process effect), or the approved-host confirmation, or a note that known/declared rules still govern this entry. Both or neither of `mode` and `allow_host` is refused before any card, and nothing is changed.

**Restrictions:** Hidden requests carry placeholders; readable is for non-HTTPS use, subject to the strict runtime guard. Model API hosts are refused. Approving a host does not enable arbitrary network access or override known destination restrictions; it is useful when a background job/SSH request posted no approval card. Existing process env is unchanged.
