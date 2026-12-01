# Slack-to-Google Chat parity audit

An implementation audit of Google Chat (Beta) against the Slack surface, in the shape of
`docs/TEAMS-PARITY.md`. It is not a release claim: a row marked shared has automated coverage;
live Claude/Codex acceptance lives in `TEST-PLAN.md`. Paths are relative to `src/`.

## Shared or implemented

| Slack feature | Google Chat state | Anchor |
| --- | --- | --- |
| DM, group chat and space conversations, mention gating | Supported; DMs need no mention, spaces need the app mentioned (annotation, not `argumentText`) | `platforms/googlechat/events.js`, `platforms/ingest.js` |
| Authorization, access policy, guest grants | Shared `isAuthorized()`; the Chat identity is the email/`users/…` id | `platforms/ingest.js`, `gateway/modes.js` |
| Engines, models, licenses, failover | Shared runner; `/model`, `/license`, `/effort` answer in Chat | `gateway/run.js`, `platforms/googlechat/events.js` |
| Containers, modes, network, secrets | Shared runtime; secrets in the private settings dialog (HTTP endpoint) or the private browser form (Pub/Sub), write-only either way | `runtimes/`, `platforms/googlechat/settings.js`, `platforms/googlechat/dialogs.ts` |
| Reply formatting | Standard Markdown, sent with `markupSyntax: MARKUP_SYNTAX_MARKDOWN` on every text write (older apps default to Chat syntax); pipe tables and `#`–`###` headings native (deeper clamped, a split table repeats its header); prose newlines sent as hard breaks because CommonMark joins them (live probe 2026-11-28) | `platforms/format/gchat.js`, `platforms/format/degrade.js`, `platforms/googlechat/api.js` |
| Delivery pacing and retries | Writes paced to 1/s per space (the shared per-space quota), 429/5xx retried with jitter and `Retry-After` (above 30 s refused, naming the wait), creates idempotent through `requestId` | `platforms/googlechat/api.js`, `platforms/googlechat/write-pacer.ts` |
| DM side threads | "Reply in thread" under a person's message or under the app's own answer is a side thread; the app learns the thread each of its posts opens and remembers the last 1,000 DM threads across restarts | `platforms/googlechat/seen-threads.ts`, `platforms/googlechat/events.js` |
| Mentions and broadcast defang | `@Name` → `<chat-user data-user="users/…">`; model-written `<users/…>` and every `<chat-*>` tag defanged in any case with a visible full-width `＜` (probe: no mention created) | `platforms/format/gchat.js` |
| Long-run progress | One working placeholder, edited into a ticking heartbeat (1 edit/s/space); a leftover one is edited into a closing line (`deleteTombstone`), never deleted unless that edit fails | `platforms/conversation-progress.js`, `platforms/answer-delivery.js` |
| Stop, status, queue position | `/stop`, `/cancel`, `/status`; queued requests are told their position | `platforms/googlechat/controls.js`, `platforms/ingest.js` |
| Busy-thread Steer / Cancel choice | A request queued behind busy work gets a shared Cards v2 card with Steer conversation and Cancel request (sender or admitted admin; refusals private; restart-safe from the durable row; never passes another person's work) | `platforms/googlechat/queue-controls.js`, `platforms/queue-choice.js`, `platforms/queued-events.js` |
| Background job status button | The started notice carries Check status (answered privately, Refresh in place); `/jobs` lists the conversation's running jobs privately | `platforms/googlechat/background-controls.js`, `gateway/background-status.js` |
| Settings, files, secrets, help | Cards v2 (requester-only private messages) and private browser forms; over the Pub/Sub connection typed commands and link-only cards, never dead buttons | `platforms/googlechat/controls.js`, `platforms/googlechat/help.js`, `platforms/googlechat/card-controls.ts` |
| Modals (Settings, Variables, Files, `/model`) | Native Cards v2 dialogs over the HTTP endpoint connection: `/settings`, `/secrets`, `/files`, `/model` and the reply menu (Files, Variables, Settings, named files) open private windows (synchronous `actionResponse` DIALOG / add-on `pushCard`, never queued): the settings window, the file browser (folders, preview, back, download/edit/upload links) and the model → effort → scope picker saving through the shared runtime policy; `modals` and `buttons` are live capabilities confirmed by the running connection | `platforms/googlechat/dialogs.ts`, `platforms/googlechat/model-dialog.ts`, `platforms/googlechat/controls.js`, `platforms/googlechat/connection.ts` |
| Socket-Mode-like connection without a public endpoint | Pub/Sub pull; or the HTTP endpoint alone, with Pub/Sub optional for reactions and edits | `platforms/googlechat/transport.js`, `platforms/googlechat/connection.ts` |
| Approvals | Native cards in the source conversation; signed browser links | `platforms/approval-delivery.js` |
| Reactions (🤖 start, 🛑 stop, ✅ acknowledge, ✅ removed reopens) | Through Workspace Events with the admin-approved app scope | `platforms/googlechat/reactions.js` |
| Edited-message trigger | An edit that adds a mention of this app runs the message once as its sender, through Workspace Events `message.v1.updated` on the reaction subscriptions; already-handled messages, removed mentions, other apps' mentions, app and DM edits do nothing | `platforms/googlechat/edits.js`, `platforms/googlechat/transport.js` |
| Attachments in, voice notes | Direct uploads download; Drive-picker shares are named as unreadable; Whisper transcription | `platforms/googlechat/events.js`, `platforms/ingest.js` |
| File sending | `share_file` / `/sendfile` private preview and download controls; not a Chat attachment (`fileUpload: false`, see the gap below) | `mcp/tools/teams-native.js` |
| Schedules, background results, notices | Shared `postNotice` / `postDirectMessage` | `platforms/notify.js` |
| Follow-up digests, done/reopen, nudges | `followupDigests: "turns"`: tracked from the app's own admitted turns and answers in spaces (Chat delivers only addressed messages, so an unaddressed human reply is not seen — ✅ or a mention clears it), Activity Done and personal ✅ dismissals; the digest goes to the person's DM with the app, a newer one replaces the previous, ✅ on it dismisses and removing it (Workspace Events `reaction.deleted`) reopens; nudges post in the thread with a native mention | `gateway/platform-followups.ts`, `platforms/reaction-controls.js`, `platforms/googlechat/transport.js` |
| Reminder and schedule pings | notify `channel` mentions the whole space (`<chat-user data-user="users/all">`), notify `user` the person by Chat user id (a stored email mapped through the space roster), in front of the reminder, 2nd notice, "Running" announcement or direct-in-channel result text; the reminder text is run through the Chat formatter (defanged) and Slack's `<!channel>`/`<@U…>` never reaches Chat | `platforms/notify-mentions.ts`, `gateway/scheduler.js` |
| Reminder acknowledgement | Reminder and 2nd-notice Cards v2 with Acknowledge (admitted clicker, one of the reminder's own notices; refusal private; every notice edited), ✅ where reaction events are on; Slack's escalation chain unchanged | `gateway/reminder-acks.ts`, `platforms/googlechat/reminder-ack-controls.ts` |
| Replies to the app's own posts | `ownPostReplies`: a reply in the thread a schedule result/reminder/notice opened continues it (the schedule's creator continues the run's session). Chat delivers only addressed space messages, so the mention is still needed in spaces; the binding applies to mentioned replies | `platforms/own-posts.ts`, `platforms/ingest.js` |
| Conversation history reads | `conversation_history` (current thread or whole space, public messages only) on the admin-approved `chat.app.messages.readonly` app scope | `mcp/tools/conversation-history.js`, `platforms/googlechat/connector.js` |
| Re-download a historical file | `conversation_download_file`: the named message of this space (bot client, then the app scope), its upload fetched by `attachmentDataRef.resourceName` through `media.download` into this thread's `uploads/` under the intake cap; Drive-picker shares refused | `mcp/tools/conversation-history.js`, `platforms/googlechat/connector.js` |
| Thread hydration on a fresh session | A reply that starts a thread's first session gets the last 20 earlier public messages (each shortened, 8,000 characters total, untrusted framing) when the app scope is approved; a refusal, failure or 5 s timeout leaves the turn unchanged | `platforms/thread-hydration.js`, `platforms/ingest.js` |
| Activity dashboard | Listed with completion saved in Activity | `web/activity.js` |
| Composio SDK identities (Enterprise) | An author is `googlechat:<project>:user:users/<id>` (the immutable account resource the transport records, never the e-mail) and a space `googlechat:<project>:channel:spaces/<id>`, the project being the service-account key's `project_id`; both identities in spaces, only the author's in DMs, none for an author whose `users/<id>` is not yet recorded; inventory, admin pages and Activity connections use the same identity | `ee/composio-sessions.js`, `gateway/composio-workspace.js`, `gateway/run-integrations.js` |
| Agent directory | `search_agents` lists Google Chat spaces (never DMs or group chats, never another platform's channels) from `spaces.get` metadata and the complete `spaces.members.list` roster; `users/NNN` maps to the recorded gateway user; a Google Group member or a truncated roster fails closed | `platforms/googlechat/agent-directory.js`, `gateway/agent-directory.js` |
| Agent mail (`send_agent_message`, `continue_agent_conversation`, `ask #space …`) | Chat ↔ Chat only (a person's identity differs per platform, so cross-platform targets are refused); Cards v2 confirmation in the asking thread; the opener opens a new thread in the target space; each hop runs in that thread's ingest lane with the working-message heartbeat; `/stop` there stops it; sends from a space thread or the DM with the app | `gateway/agent-mail.js`, `platforms/answer-delivery.js`, `platforms/ingest.js` |
| In-session loops, pending tasks and context (`/loop`, `/tasks`, `/context`, `/compact`) | Shared with Teams: a delivered turn's native `/loop` pacing is armed for its session and announced; `/loop [status\|stop]`, `/tasks` (running, queued, loop), `/context`, `/compact` (Codex refused with the reason); `/stop` and `/clear` end the session's loop; ticks run in the session lane. Any admitted participant stops a loop (Slack parity); another person's request still needs its author or an admin. In unthreaded spaces quote the request to reach its session | `platforms/session-controls.ts`, `platforms/conversation-controls.js`, `gateway/scheduler.js` |
| App Home channel visibility (`/home`) and cross-thread `/pending` | Shared with Teams (`gateway/chat-home.ts`): `/home` lists the spaces and group chats the asker can talk in (Slack App Home's rule with the live roster proof, `gateway/home-conversations.ts`), their open conversations with links and a 10-minute Activity sign-in link; `/pending` is the follow-up digest on demand. In a space both are a private message (`privateMessageViewer`) in the same thread; in the personal chat `/pending` is recorded like the digest (✅ dismisses). Both are control commands, so the registered slash commands work without a mention. `privateReplies: "viewer"`, `homeOverview: "command"`; the open list, Activity link and `/pending` are for approved users and admins; at most 25 conversations and 60 roster reads; the private message carries no ✅ instruction | `platforms/private-reply.ts`, `gateway/chat-home.ts`, `gateway/platform-followups.ts` |
| Code channels (`open_code_channel`, `update_code_channel`, `archive_code_channel`) | `codeChannels: "space"`: after the requester approves the card, a NEW named space created with app authentication (`spaces.create`, `customers/my_customer`, idempotent request id, name suffix on `ALREADY_EXISTS`), the requester added (manager when accepted), registered as a child of the origin space through the shared core (folder, policy, secrets, skills re-projected), task branch worktree, first turn as the requester in the opening thread; one session for the whole space, replies in the person's thread; rename / PR link / change summary; archive posts the wrap-up here and in the origin thread, renames the space and refuses further work. Needs Workspace admin approval of `chat.app.spaces` + `chat.app.memberships` and the operator switch (off → refused before any card) | `platforms/googlechat/code-spaces.ts`, `mcp/tools/code-spaces.ts`, `gateway/code-channels.js`, `platforms/ingest.js` |
| Thread forks (`propose_thread_forks`, `/fork`) | Named threaded spaces only: each fork is a new top-level message (a new Chat thread) posted by the app, its opening request runs there as the requester from a native copy of the source session; one durable Cards v2 card (Create N forks / Cancel, requester or admin, Auto mode included) per batch; the copy waits for the source turn and holds later source messages in the durable queue until every child copied it; index of thread links in the source thread; partial failures keep created links, restarts never recreate. DMs, group chats and unthreaded spaces are refused with the reason. `/fork :shortcut` on the source license is the native copy with the shortcut's model; onto another license or harness the source thread is replayed (history app scope, untrusted framing, hydration bounds) into a fresh session, refused with the reason when the scope is not approved | `platforms/googlechat/thread-forks.js`, `platforms/channel-forks.ts`, `gateway/fork-settings.ts`, `gateway/thread-fork-approvals.js`, `platforms/googlechat/transport.js` |

## Remaining gaps

| Slack feature | Google Chat gap | Next slice |
| --- | --- | --- |
| Native file attachment | `media.upload` accepts user authentication only; the app's service account cannot attach a file, so files go out as private download controls | Open decision: a per-user OAuth grant (below) |
| Code channels: artifact tabs, context bar, automatic diff tab, un-mentioned replies | Chat has none of these; a code space posts the PR link and a change summary on request, and replies need a mention | None planned; a Chat-native preview would be a Cards v2 message |
| Code channels: archive | A space is marked `Archived: …` and refused by the gateway, never deleted (`chat.app.delete` destroys history) | Optional delete behind its own scope, if wanted |
| Dialogs and buttons on the Pub/Sub connection | Google delivers no clicks and documents no dialogs there; controls degrade to typed commands, browser forms and private approval links (`/files` a text listing, `/model` the typed runtime commands) | Use the HTTP endpoint connection |
| `/sendfile` and `share_file` previews | Still a requester-only posted card on both connections: `share_file` is model-initiated, and a dialog opens only from a person's click | None planned |
| Message shortcuts (act on a selected message from its menu) | Not available: Google Chat apps have no per-message menu (`messageActions: false`). Mentioning the app in the message's thread, or the configured start reaction, covers the need | None unless Google adds message actions for Chat apps |

## Platform boundaries

- An app sees only messages addressed to it; the history read needs Workspace administrator
  approval of the app scope and never returns private messages.
- Google documents no escape for a literal `<`. In Markdown mode a backslash or `&lt;` does
  prevent a mention (probe 2026-11-28) but would not in Chat syntax, the fallback when a client
  refuses `markupSyntax`; the defang therefore uses the full-width `＜`, inert in both.
- How a client draws a table, a heading or an invisible character is not observable through the
  API; the visual check is the live case `GCHAT-FORMAT-RENDER-01` in `TEST-PLAN.md`.

## Open decision: native file upload

Google's `media.upload` (`POST /upload/v1/{parent=spaces/*}/attachments:upload`, then
`messages.create` with the returned `attachmentDataRef`) requires USER authentication with
`chat.messages.create` or `chat.messages`; app authentication is not listed (reference updated
2025-05-07, upload guide 2026-11-02). A native attachment therefore needs, per person, an OAuth
consent the gateway does not have today. A design to decide before building:

- A Google OAuth client (web application) in the same Cloud project, redirect
  `<publicUrl>/oauth/google/callback`, scope `chat.messages.create` only, offline access.
- The person starts consent from a private settings card (`/settings` → *Connect Google Chat
  uploads*), never from model text; the state parameter is a signed single-use grant bound to the
  person and conversation, like the existing browser grants.
- The refresh token is a per-user write-only secret (never listed, revocable from `/settings` and
  the admin UI); access tokens are minted in the daemon only.
- `share_file` then uploads as that person (the message shows the person as sender with the app
  attributed) with a size cap and the existing no-follow workspace read; without a grant it keeps
  the private download controls. `fileUpload` would stay false for the surface and become a
  per-person fact, or a new capability value.
- Workspace administrators may need to allow the OAuth client; the gateway cannot do that.
- Drive-picker shares need a Drive scope the app deliberately does not request.
