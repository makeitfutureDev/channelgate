# Slack-to-Teams parity audit

This is an implementation audit for the unmerged `teams-ms` development branch. It is not a
release claim or evidence that Xavier has been deployed. Baseline means the code before this
branch's event/control work; branch work requires the tests and live acceptance in `TEST-PLAN.md`.
Microsoft capability declarations describe what a surface can support; they do not prove that
ChannelGate has implemented the corresponding connector or UI.

## Already shared or available in the baseline

| Slack feature | Teams state and practical limits | Implementation anchor |
| --- | --- | --- |
| DM, group and channel conversations | Supported; DM is continuous, group messages get separate sessions, quotes resume, channels retain native threads | `platforms/ingest.js`, `platforms/reply-sessions.js`, `platforms/msteams/activity.js` |
| Mention and user approval gates | Shared authorization, registration, channel access and namespaced Teams identity; Slack approval does not approve a different Teams identity | `platforms/ingest.js`, `gateway/modes.js` |
| Claude/Codex sessions, model settings and fallback | Shared runner and stores; chat controls and interactive escalation have separate surface integration requirements | `gateway/run.js`, `engines/registry.js` |
| Containers, modes, network policy and secrets | Shared runtime boundary and per-conversation settings; an admin's own turn in an Admin-mode conversation gets the same permission bypass as on Slack (recorded limit in `docs/PLATFORMS.md`) | `runtimes/`, `gateway/modes.js` |
| Channel memory, instructions and skill grants | Same stores and managed instruction materialization; mutations requiring explicit approval still depend on an approval delivery path | `gateway/folders.js`, `gateway/channel-memory.js` |
| Personal/shared MCP routing | Shared standard MCP configuration; enterprise Composio SDK identities cover Teams authors and conversations as `msteams:<tenant>:…` (Google Chat ones as `googlechat:<project>:…`) | `gateway/mcp.js`, `ee/` |
| Usage, engine health, event logs and admin pages | Shared backend and browser administration | `gateway/usage.js`, `web/`, `config/` |
| Single and approved multi-fork | Available in channel reply chains. Flat personal and group chats refuse. Live tenant acceptance pending on both engines. | `platforms/channel-forks.ts`, `platforms/msteams/thread-forks.ts` |
| Formatted replies and long-answer splitting | Supported with Teams Markdown degradation and matched mention entities | `platforms/format/teams.js` |
| User name mentions | Conversation-roster lookup; unavailable roster degrades to literal text rather than invented pings | `platforms/msteams/connector.js` |
| Edit/delete bot messages | Connector methods exist; this does not mean deletion of other users' messages or Slack's whole-thread delete flow. A delete leaves "This message has been deleted.", so cleanup edits instead (`deleteTombstone`) | `platforms/msteams/api.js` |
| Inbound images/files | Partial: direct downloadable attachments, Microsoft-host restrictions, bounded streaming into channel folder; not general SharePoint history retrieval | `platforms/msteams/activity.js`, `platforms/attachments.js` |
| Reminders/schedules and background results | Destination-based connector routing exists independently of Slack; actual per-surface live delivery still needs validation | `platforms/notify.js`, `gateway/scheduler.js`, `gateway/background.js` |
| Private notices | Proactive DM primitive exists; `postPrivately` refuses public fallback for sensitive links. Installation and available conversation identity can prevent DM delivery | `platforms/notify.js`, `platforms/msteams/connector.js` |
| Admin UI member roster (**Named members**) | The Bot Framework conversation roster of the chat or channel (`29:` ids, bots dropped, guest and other-tenant accounts marked external, people who are not approved users shown but not selectable); names validated server-side against the same roster; a 401/403 names the resource-specific consent remedy instead of a Slack error. Live tenant acceptance pending (`DASH-ROSTER-TEAMS-01`) | `platforms/msteams/member-roster.ts`, `platforms/member-roster.ts`, `web/routes/channels.js` |
| Configured public URL and live connection controls | Shared settings with Teams endpoint generation, masked credentials, health and connect/disconnect | `config/settings.js`, `platforms/boot.js`, `web/` |

All implementation anchors in this audit are relative to `src/` unless a path explicitly names
`docs/`, `public/` or `TEST-PLAN.md`.

## This branch's requested scope

These entries describe the requested work, not a blanket assertion that every item has passed.
Consult the implementation and recorded checks before treating a row as complete.

| Feature | Intended Teams behavior | Required evidence |
| --- | --- | --- |
| Edit trigger | An actual mention in the current edited content triggers the edited message's session, with duplicate delivery suppressed | Add-first-mention and edit-existing-mention live tests; removed mentions and duplicate events do not run |
| Robot reaction | Robot reaction asks Xavier to handle the target message; reacting to its answer resumes that answer's session | Actor authorization, target scope, cached/fetched target, correct session and no duplicate execution |
| Events for user messages as well as bot replies | Explicitly installed/consented conversations only; Bot Framework coverage and Graph subscriptions are separate paths | User-authored message reaction and edit fixtures; subscription setup/renewal/failure visibility; real tenant acceptance |
| Core chat commands | Bring useful command behavior to Teams through shared stores and authority checks | Exact supported command list and regression/live tests; unsupported commands must not imply completed changes |
| Visible long-run progress | Ticking, bounded edit-based status and explicit queue/wait state | Slow and quiet Claude/Codex cases, rate-limited edits, failure/final replacement and no orphan heartbeat |

A Teams event subscription can make an event observable; it does not authorize an agent run.
The requester remains the person editing or reacting, not the target message's original author.
The current channel policy, bot installation scope and selected-account permissions still apply.

## Native additions implemented on this branch

These paths have automated fixture coverage; Microsoft tenant/client and both-engine live
acceptance remain unexecuted. They are not deployed by keeping work on `teams-ms`.

| Feature | Implemented behavior | Boundary |
| --- | --- | --- |
| Approval cards | Native Approve/Deny/Request changes with optional comment, supported scope choices, Execute and Submit fallback, verified actor identity | A changes comment refuses the current action even with Approve; escalation policy is separate |
| Conversation settings | `/settings` posts a compact launcher for a private, full-width native Teams popup with General, Variables, MCPs, Skills, Automations, Resume in two-column navigation; edits stay pending per section until one Apply to channel / Apply to thread / Discard at the end of the section | Apply saves the open section only and validates it whole; stale baselines reject overwrites; access and templates are channel-only; thread scope writes thread override stores (variables as thread placeholders, connection replacements, skill/Cloud MCP additions); thread automations only for loops bound to that thread; runtime changes match authorized Slack Settings users; access changes require managers. Slack's modal keeps immediate saves |
| Settings and secrets | `/secrets` opens Variables in the private popup; conversation/personal scopes and admin organization scopes use current permissions | Stored values never prefill inputs; chat launchers never contain form contents or private metadata |
| Workspace browser | `/files [folder]` provides private pagination and browser download/upload/text-edit links | Source workspace and current Teams membership are rechecked; no public fallback |
| Native file sending | `/sendfile <relative-path>` asks for personal-chat Accept/Decline and sends the approved file snapshot | Nonempty files up to 10 MB; ten-minute consent; bounded pending pool; manifest `supportsFiles: true` |
| Group/channel file reading | Optional Graph resolution of canonical SharePoint paths inside explicitly allowed drives | External selected-site read grants; no `/shares` route or shortlinks; redirects blocked and token isolated |
| Voice | Local Whisper transcription, cancellable work, text fallback with explicit failure notes | No Slack transcript service; unavailable downloads/Whisper do not become raw-audio engine requests |
| Concurrent attachments | A unique intake directory preserves each message/revision's bytes | Storage IDs do not change reply/session identity |
| Personal follow-up dismissal | ✅ on a message without a tracked reminder marks the session done in the starter's Activity or dismisses it from another participant's list (and from their digest); removing the ✅ reopens it | Ordinary reaction gates; reminders first, then a digest; a new message brings it back |
| Follow-up digests, done/reopen and nudges | `followupDigests: "turns"`: participants and "who spoke last" from admitted channel turns, the bot's delivered answers and, with all-message delivery, unaddressed channel replies; the twice-daily digest in the personal chat (per-surface slot markers, catch-up), a newer digest replaces the previous; ✅ on it dismisses its threads, removing it (Bot Framework `reactionsRemoved`, Graph pure `reactionRemoved`) reopens; quiet-thread nudges in the thread with a native mention | Channels only (no personal/group chats, as Slack); Activity Done suppresses for everyone; robot reactions never acknowledge; without all-message delivery an unmentioned human reply is unseen (✅ or a mention clears it) |
| Reminder and schedule pings | notify `user`: the person is mentioned natively — the `<at>` tag and its entity in the Acknowledge card (`msteams.entities`), or beside the text of a plain reminder, a "Running" announcement or a direct-in-channel result; the 2nd notice pings again (`platforms/notify-mentions.ts`) | notify `channel` posts with no ping: Microsoft documents that bots cannot mention a channel, team or everyone (`broadcast: false`). Slack's `<!channel>`/`<@U…>` never reaches Teams (saved markup becomes the plain word). Live tenant acceptance pending |
| Leftover working message | `deleteTombstone: true`: a working message left beside a freshly posted answer is edited into "Finished — the answer is below" instead of deleted, because Teams keeps "This message has been deleted." for any deleted message | Deleted only if that edit fails. No other Teams cleanup deletes a bot message: queue cards and the progress message are edited |
| Reminder acknowledgements | Reminder and 2nd-notice Adaptive Cards with Acknowledge (`adaptiveCard/action`, Submit fallback); ✅ where reactions are delivered; every notice is edited to "Acknowledged by …" | Clicker admitted with `isAuthorized`; click bound to the conversation and the reminder's own notices; any admitted participant (Slack parity: Slack reminders carry the same Acknowledge button, one card in `gateway/reminder-acks.ts`); escalation unchanged |
| Replies to the bot's own posts | `ownPostReplies`: an unmentioned reply in a thread the bot's unattended post started (schedule announcement/result, reminder, top-level notice) or quoting one in a group chat passes the mention gate; a reply under a schedule result by its creator continues the fire's engine session | Needs Teams to deliver unmentioned messages (RSC all-message setup); per-person `isAuthorized`; ids bounded (200 per conversation, 30 days); a nudge or report inside someone's thread does not open it |
| Restart recovery | A turn a restart interrupted is re-run once in its session, announced in the thread in place of its old working message (Slack's rule). Interrupted again, or not a turn: its working message becomes the notice; Run again replays it on the author's click | One automatic re-run per event, never for a stopped turn or a fork's opening request; Run again: author and conversation only; 24-hour window; every replay passes every message gate again |
| History reads | `conversation_history` reads the channel, channel thread or group chat the run answers in through Microsoft Graph | Only with all-message events (same Graph grants) and the conversation's own subscription resource; personal chats have none; nextLinks only on Graph |
| Thread hydration on a fresh session | A channel reply that starts its reply chain's first session, or a group-chat mention that starts a new session, gets the last 20 earlier messages of that reply chain / of the chat (each shortened, 8,000 characters total, untrusted framing, apps labelled `(app)`, unnamed Graph senders named from the gateway user or roster) through the same Graph reader as `conversation_history` (`platforms/thread-hydration.js`, `platforms/msteams/thread-hydration.ts`) | Same gate as history reads: only with all-message events and the conversation's own subscription resource; a personal (1:1) chat has no Graph history scope and is never hydrated (it already delivers every message); a fork's opening and a meeting-transcript turn are not hydrated; no subscription, a Graph refusal, a failure or the 5 s timeout leaves the turn unchanged (one log line per cause) |
| Earlier-file download | `conversation_download_file` fetches a SharePoint file posted on a message of this conversation into the thread's uploads | Only with file access on; canonical URL through the drive allowlist; bounded no-follow writer |
| Background job status | A job's started notice carries Check status (answered privately to the clicker) and `/jobs` lists the conversation's running work | An admin or approved user the conversation admits; a job is reported only for its own conversation; legacy Submit clients get a private message |
| Onboarding welcome | A personal-scope install (installationUpdate add, or the bot joining a personal chat) sends one welcome per person: approved people and admins get what to do here and in channels, everyone else how to get approved | Reads `isAdmin`/`isApproved`, grants nothing; once per person per bot through a durable claim released on a failed send; no welcome in team or group scope |
| Membership and install events | `conversationUpdate` (bot or people added/removed, channel/team renamed or deleted) and `installationUpdate` are recorded, refresh a known conversation's name, record the installer as a known unapproved user, and retire Graph subscriptions when the bot loses a conversation or a channel/team is deleted | Same JWKS verification and durable de-duplication as messages; never registers a conversation, never approves anyone or names a member; kind stays write-once |
| Graph reliability | One Graph request helper (Retry-After on 429, 503 only for repeat-safe methods, one 401 token refresh, graph.microsoft.com only); Bot Framework sends follow the same rule | A send or subscription create is never repeated after an uncertain failure |
| Graph subscription reconcile | Compared with Graph's list on connect, hourly and on demand; missing recreated, own orphaned message subscriptions deleted, others reported | Never deletes a subscription for another URL, another app or another resource kind |
| Teams doctor | Admin-only checks of bot and Graph tokens, public endpoints, granted Graph roles against enabled features, subscriptions, and the installer list with an explicit Approve | No secret or token in responses; approving is the ordinary Users approval |
| Meeting transcript summaries | Opt-in, admin-only: a per-organizer Graph subscription on `users/{id}/onlineMeetings/getAllTranscripts` (shared `/api/teams/notifications` callback, lifecycle events handled) queues each transcript durably; the bot runs one turn in the meeting chat or an admin-chosen conversation, attributed to the organizer, origin `msteams_meeting_transcript` | Needs `OnlineMeetingTranscript.Read.All` + `OnlineMeetings.Read.All` consent and an application access policy per organizer; fails closed when not granted; the organizer must be a member and an authorized gateway user in the destination; untrusted principal; transcript fenced, capped, never logged. No Slack equivalent; recording + speech-to-text fallback not implemented |
| Queued-message steer/cancel | A message queued behind busy work gets a card with Steer conversation and Cancel request; Steer reorders the durable queue and interrupts the sender's own run, Cancel drops only that message | Card data names only the durable row; sender or admitted admin; never interrupts or passes another person's work; restart-safe because the row is the record |
| Message actions (Slack message shortcuts) | Action-based message extension: **Ask ChannelGate** queues the invoker's question about the selected message as their own request in that message's session; **Browse files** and **Variables** open the `/files` and `/secrets` windows privately (`platforms/msteams/message-actions.ts`) | JWT-verified `composeExtension/fetchTask`/`submitAction`; invoker is the actor, `isAuthorized()` on open and on submit, sudo threads admin-only; the selected message is fenced quoted content (12,000 characters, no attachments); windows are private and single-use; the tenant must add the manifest `composeExtensions` block and re-upload the app |
| In-session loops, pending tasks and context | A delivered turn's native `/loop` pacing is armed for its session and announced; `/loop [status\|stop]`, `/tasks` (running, queued, loop), `/context`, `/compact` (Codex refused with the reason); `/stop` and `/clear` end the session's loop; ticks run in the session lane (`platforms/session-controls.ts`, shared with Google Chat) | Synthetic `group:`/conversation session keys; any admitted participant stops a loop (Slack parity: `stop`, 🛑, `/stop`, `/clear` there drop it for whoever sends them); context figures are in-memory per session as on Slack; Codex cannot pace a loop |
| Stopping another person's request | `/stop`, `/cancel`, `/clear` and 🛑 stop the session's running and queued requests whoever sent them, as Slack's `stop`, 🛑 and `/stop` do (`platforms/conversation-controls.js`, the durable queue in `platforms/msteams/transport.js`) | The `isAuthorized()` admission gate is the whole check, exactly as on Slack: a person who is not approved, or whom the conversation does not admit, is refused before any command. Unchanged and identical to Slack: `stop active` stops only your own running turn (admins: any); a queued message's own Cancel request button is its sender's or an admitted admin's. Live tenant acceptance pending |
| App Home channel visibility (`/home`) | `/home` (`gateway/chat-home.ts`) sends the asker, in their personal chat, the conversations they can talk in (Slack App Home's rule, shared in `gateway/home-conversations.ts`), their open conversations with links (the Activity list) and a 10-minute Activity sign-in link; the room gets only a pointer. Slack answers the same `/home` (same builder) ephemerally, beside its App Home | `privateReplies: "direct-message"`; every Teams channel and group chat needs the live roster proof (no public exemption), at most 25 listed and 60 roster reads; open list and Activity link for approved users only; no personal chat → refused in the room without content. A personal tab is not built |
| Cross-thread `/pending` | `/pending` sends the scheduled digest's content (`platformPendingFor`, links, previews) on demand to the personal chat; it is recorded like the digest (✅ dismisses, a newer list replaces it); `/tasks` stays the in-session view | Approved users and admins, follow-up reminders on; asking in a waiting thread does not count as answering it |

## Remaining feasible adaptations

| Slack feature | Teams gap | Next implementation slice |
| --- | --- | --- |
| Ask ChannelGate privately | An Ask answer is posted in the conversation like any request there; the action's own windows are private | Offer an answer-in-my-personal-chat option if wanted (product decision; it would be a separate session) |

## Microsoft integration constraints and separate permission work

| Capability | Boundary to preserve |
| --- | --- |
| Meeting transcripts | Graph announces a transcript only if the subscription predates transcription; private-channel meetings and ad hoc calls are not covered; `missed` lifecycle events are reported, not replayed. Live tenant acceptance (consent, access-policy propagation, real VTT) is unexecuted |
| All-message observation | Default bot delivery is not equivalent to Slack history/reaction coverage. Declare exact installation/RSC/Graph permission prerequisites and subscription scope. No tenant-wide feed by default |
| Group/channel files | Files may live in SharePoint/OneDrive and require a distinct Graph permission path; a bot message credential is not proof of file access |
| Native file sending | Implemented personal-chat consent path requires manifest `supportsFiles: true`; this does not provide direct arbitrary group/channel uploads |
| Proactive DMs | Conversation creation can fail when installation, identity or tenant policy prevents it. Private approval links must never fall back into the group |
| Reaction shape/coverage | Validate the robot reaction's real payload and availability on desktop/mobile and user/bot messages. Unknown reactions are ignored; reaction removal is not an implicit new request |
| External/federated chats | Acceptance must include a group containing external members; successful same-tenant tests alone do not prove this works |
| Cards and dialogs | Teams supports different primitives from Block Kit; declare native capability separately from implemented dispatch/actions |
| Streaming | Existing strategy is bounded message editing. Do not replace it with a limited native streaming mode without testing long turns and each conversation kind |

Microsoft API availability and consent requirements should be verified against the current official
references linked from `docs/PLATFORMS.md` during implementation; this source-code audit is not an
independent API compatibility certification.

## Slack-specific features and useful substitutes

| Slack feature | Teams treatment |
| --- | --- |
| Ephemeral channel messages | No equivalent in the current adapter; use private DM with explicit failure, or non-sensitive public notice |
| Native Slack charts and sortable data tables | No port of Slack payloads; use generated artifacts, browser views or purpose-built cards |
| Slack Lists and canvas documents | Different Microsoft products/data models; require an explicit integration, permission and ownership decision rather than reusing Slack tools |
| Slack CSV/TSV snippet grid | Offer a downloadable artifact or separately authorized Microsoft file; not a fake native snippet |
| Slack assistant shimmering status/App Home/Block Kit modal stack | Teams-specific presentation work; edit-based status, text commands and authenticated browser flows are useful initial substitutes |
| Slack broadcasts (`@here`, `@channel`, `@everyone`) | Do not promise broad Teams mentions from plain text. No broadcast entity construction exists in the current formatter |
| Delete entire Slack thread | Teams connector can delete bot activities; do not generalize to deleting arbitrary users' messages |
| Code channels (`open_code_channel`) | Not available: Teams declares `codeChannels: "none"`, so the three tools do not register. A Teams equivalent (a channel or group chat per task, as Google Chat's code spaces do) needs Graph application permissions (`Channel.Create` + `ChannelMember.ReadWrite.All`, or `Chat.Create`) and tenant-wide admin consent the bot does not request; adding them is a tenant decision. The shared seams (`gateway/code-channels.js`, the capability, `platforms/ingest.js` one-session handling) would carry it |

## Capability descriptor accuracy checks

The branch declares native buttons/cards and file sending only alongside their implemented
handlers. `modals: true` reflects native settings task-module dialogs; other cards can remain
inline. `broadcast: false` remains intentional: no broad mention entity builder exists.
Reaction trigger support is separate from general reaction capability, and observing an event
never substitutes for gateway authorization. Validate capability changes against guide
materialization and the actual connector, not Microsoft platform possibilities alone.

This branch also corrects `supportsThreads()` to recognize channel ID suffixes without treating
flat `@thread.v2` group chats as native threads. Inbound normalization still uses conversation kind.

## Completion and release evidence

1. Keep this branch isolated; no beta merge, production restart or stable promotion is implied.
2. Automated fixtures must cover unauthorized events, cross-conversation IDs, webhook replay,
   duplicate Bot/Graph delivery, expired subscriptions, malformed targets and unsupported commands.
3. Live acceptance uses both Claude and Codex in personal chat, a channel and an external-member
   group: new message, quote, edit with a newly added real mention, robot reaction on user message,
   robot reaction on bot answer, repeated notification and quiet long run.
4. Record exact observed reply/session identity and event source. A fixture pass is not a live pass.
5. Remaining rows stay gaps until code, documentation and acceptance evidence substantiate them.
