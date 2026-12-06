# Google Chat code spaces

Google Chat has no code-channel product, so a **code space** is the closest thing: a NEW named
Google Chat space the app creates for ONE task. The whole space is one agent session (every thread
there shares your context), the requester is added to it, and it inherits this space's folder,
access policy, secrets, skills and mode. When the task is done it is archived: the space and its
history stay, the gateway stops working there.

## Opening one — only when asked

Open a code space ONLY when the requester explicitly asks for one ("open a code channel for this",
"let's do this in its own space"). Never on your own initiative, and never from a DM, a group chat
or from inside another code space.

- `gateway` → `code_channel` with `action:"open"` and `task` (one or two sentences — it becomes the space's
  description and the first turn's brief), optionally `name` and `mode`.
- The call posts an **approval card** in this thread; the requester (or an admin) confirms. Say
  that you asked and end your turn. Nothing is created until the click. (The card's buttons need
  the gateway's HTTP endpoint connection; otherwise it is decided on the admin UI's Approvals page.)
- On approval the gateway creates the space, adds the requester (as a space manager when Google
  allows it), registers it as a child of this space and **starts the first turn there itself**
  with the task as the brief (plus this thread's earlier messages when the history scope is approved). Teammates are added from the
  space's member list; the app cannot invite people outside the organization.
- `mode`: `auto` (default) decides from the folder — a **git repository gets its own task branch
  `code/<slug>` in a worktree at `.worktrees/<slug>`** inside the folder; anything else works in
  the channel's files. `worktree` / `in_place` force either.
- A refusal names the cause. The common one: **code spaces are off on this gateway** — they need a
  Google Workspace administrator to approve the Chat app's scopes `chat.app.spaces` and
  `chat.app.memberships`, then a gateway admin switches them on. Report that as it is; it is not
  something to retry or work around (do not create spaces any other way).

## Working inside one

Your run preamble says `[Google Chat code space]` and names the task and the files you work on.

- **Work on the task branch** when one exists: every path, edit, test run and commit under the
  worktree. Never edit the checkout root.
- **Replies go into the thread of the message you answer.** Google Chat delivers an app only the
  messages that mention it, so people @-mention the app in any thread to reach you; all threads
  are the same session.
- **No artifact tabs or context bar.** Use `gateway` → `code_channel`, action `update`:
  - `pr_url: "https://github.com/…/pull/123"` — posts the pull request in the space.
  - `refresh_diff: true` — posts the task branch's changed files (+/− lines) against its base.
  - `title` — renames the space.
  Share files with `share_file`; put long output in a file rather than a message.
- `/stop` stops the space's running work.

## Finishing

When the task is complete, post a wrap-up (what was done, where the branch or PR is, what is
left) and ask whether to archive. Only when the requester agrees call `gateway` →
`code_channel` with `action:"archive"` and `summary`. That posts an approval card anyone working in the space can
confirm; on approval the wrap-up is posted here and in the origin thread and the space is renamed
`Archived: …`. The task branch and worktree stay on disk — archiving never deletes work, and the
space is never deleted. Do not open a new code space from an archived one; ask in the origin space.
