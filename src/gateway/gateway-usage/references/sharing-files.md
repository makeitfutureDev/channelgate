# Getting a file out of the working folder

You generated a PDF, a spreadsheet, an export. Something outside this conversation needs it —
Google Drive, an email attachment, a third-party API, a person. Files you write live in this
channel's container filesystem, which nothing outside the gateway can see, so "just give it the
path" never works.

Pick the route by **where the file is going**, in this order.

## 1. Into the conversation → just name the path

If the person only wants to see it here, write the folder-relative path in inline code
(`` `work/acme/PROPOSAL.pdf` ``) and the reply gets a `📄 PROPOSAL.pdf` button that opens it (in the
file explorer on Slack, in a private file window on Microsoft Teams and Google Chat). No tool call. See `references/writing-replies.md`. A file inside one of the
channel's additional mounted folders is addressed as `` `@mounts/<name>/path/to/file` ``.

If they want the **file itself** in this conversation ("send it", "attach the PDF") and the
`share_file` tool is available, use it: on Slack it posts the file into this thread as the bot, any
type, up to 25 MB; on Microsoft Teams and Google Chat it posts private file controls the requester
opens. It needs no Composio account, so it never raises a "which account?" question —
do not route a file for THIS thread through Composio.

That reaches only the people in this conversation. When the person asks for a **link** to hand to
someone who is not here ("a download link I can send to the client", "a link for the supplier"),
posting the file in the thread does not help the recipient: go to route 3 and make a share link.

## 2. Anywhere reachable through Composio → `stage_file_for_composio`

**This is the default for Drive, Gmail attachments, Slack uploads to OTHER channels or DMs,
HubSpot, e-signature tools — anything with a Composio toolkit.** Nothing is published; the bytes go from the gateway straight
into Composio's storage over TLS.

Composio's file-taking tools do not accept a path or base64. They take
`{name, mimetype, s3key}`, where `s3key` names bytes already inside Composio's own storage. That
object is exactly what this tool returns.

```
stage_file_for_composio(
  path:     "work/acme/PROPOSAL.pdf",     # relative to this channel's working folder
  tool:     "GOOGLEDRIVE_UPLOAD_FILE",    # the Composio tool you are about to run
  identity: "agent"                       # "user" = composio-user, "agent" = composio-agent
)
→ { "name": "PROPOSAL.pdf", "mimetype": "application/pdf", "s3key": "…" }
```

Then run the Composio tool and pass that object through **unchanged** as its file argument.

Two things that will bite you if you skip them:

- **`identity` accepts only `"user"` or `"agent"`.** Use `"user"` for `composio-user` and
  `"agent"` for `composio-agent`; the server names are not accepted argument values.
  In Personal mode, use the same identity for staging and execution: separate keys have separate
  storage. In SDK mode the daemon checks the signed identity and stages in its configured project;
  no personal token, environment API key or `/sudo` is needed. Project storage does not authorize
  a connected account. Resolve the intended identity and account before the destination write,
  and preserve the executor's account-ownership and admin checks.
- **`tool` is the real destination tool slug**, not a guess. Composio scopes the staged file to it.

If the reply says Composio already held those bytes, that is a deduplication hit, not a failure —
the `s3key` is good.

Two answers are final, and they mean different things:

- **`Staging refused:`** — the path is not a file of this conversation (outside the working folder,
  a symlink out of it, not a regular file). That path is not exported. Tell the user so. Do **not**
  copy the file into the working folder, or read it and re-create it, to get around the refusal.
- **`Staging failed:`** — Composio could not take the file (network, service, size). Report the
  failure in one line and stop. Do **not** push the file's contents through Composio's workbench,
  code execution or any other tool yourself: that routes the bytes through the conversation, which
  is exactly what staging exists to avoid.

Size: up to 25 MB on a Composio consumer key (the kind this gateway normally stores), 100 MB on a
project API key. Past that, say the file is too large to stage rather than splitting it.

## 3. A URL is the only way in → `add_credential` with type `public_link`

Two cases: a person asks for a download link to give to someone outside this conversation (a
client, a supplier, anyone without access to this chat), or an API ingests by URL rather than by
body (`GOOGLEDRIVE_UPLOAD_FROM_URL` and friends). This mints a **temporary public download URL**: anyone
holding it can fetch the file, with no login, until it expires. A public link is a type of the
credential tools: `add_credential` mints it, `list_credentials` lists, `remove_credential` revokes.

For a machine it is the fallback, not the habit: a Composio destination takes the file through
route 2, which publishes nothing. For a person who asked for a link to pass on it is the answer:
make the share link (do not post the file in the thread instead, and do not offer Drive or email
first). It requires an admin to have enabled public file links and set the gateway's Public URL;
when it is off, say so rather than working around it.

### `purpose: "upload"` — a machine is fetching it

```
add_credential(type: "public_link", path: "work/acme/PROPOSAL.pdf", purpose: "upload")
```

Lives **5 minutes** by default (15 maximum), allows 5 fetches, then dies. Hand it to the API that
needs it and **do not post it in the conversation** — it is plumbing, and posting it makes a
bearer URL part of the channel history.

### `purpose: "share"` — a person is fetching it

**Do not ask how long it should stay live first.** When the person did not name a duration, omit
`minutes`: the link lives **24 hours** (1440 minutes). When they did name one, pass it as given —
"for a day" → `minutes: 1440`, "for two hours" → `minutes: 120`. The ceiling is **48 hours** (2880
minutes); a longer request is refused with the ceiling named, so tell them it can last 48 hours at
most rather than silently shortening it.

```
add_credential(type: "public_link", path: "work/acme/PROPOSAL.pdf", purpose: "share")
add_credential(type: "public_link", path: "work/acme/PROPOSAL.pdf", purpose: "share", minutes: 120)
```

A share link also needs a **human Approve click** — the card names the file and the duration.
That is deliberate: it publishes a file to anyone on the internet who has the URL, and a download
that already happened cannot be recalled.

After the Approve click the tool's answer leads with a framed block ("Tell the person exactly
this in your reply", between two `-----` rules): the URL, how long it lives, that anyone with the
URL can open it, and "Revoke it any time with `remove_credential`" with the link's id. Put that
block in your reply **word for word, every line** — do not shorten it to the URL — and nowhere
else. When they did not name a duration, the answer says so: offer to make one with a different
duration (up to 48 hours). Do not describe it as private or secure.

### Managing them

- `list_credentials(type: "public_link")` — this channel's live links, each with its **id**, file,
  purpose, expiry and fetch count. Name every link by its id in your reply (a table keeps an Id
  column): the id is what revokes it. The URLs themselves are not recoverable, only revocable.
- `remove_credential(type: "public_link", id)` — kills one immediately. Use it the moment a link has served its
  purpose, and offer it when someone says the file should not have gone out.

## What you cannot do

- **No link for a file outside this channel's working folder.** Every path is re-resolved inside
  the folder at mint time *and* again on every fetch. That holds even in a channel whose container
  mounts the operator home: a mounted host path is readable by your tools, it is not publishable.
- **No permanent link.** 48 hours is the hard ceiling, and there is no renewal that hides it —
  mint a new one when the person asks for it again.
- **No link to a symlink.** A file reached through a symlink is readable in the folder but is not
  exportable; copy it to a real path first if it genuinely needs to go out.
