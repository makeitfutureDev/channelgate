# Slack-to-Teams parity audit

An implementation audit of Microsoft Teams (Beta) against the Slack surface, re-derived from the
code of release 0.7.3, in the same shape as `docs/GOOGLE-CHAT-PARITY.md`. It is not a release
claim: a row marked shared or implemented has automated fixture coverage; live Claude/Codex
acceptance in a Microsoft tenant lives in `TEST-PLAN.md` and is recorded there, not here.
Microsoft capability declarations describe what a surface can support; they do not prove that
ChannelGate has implemented the corresponding connector or UI. Implementation anchors are
relative to `src/` unless a path names `docs/`, `public/` or `TEST-PLAN.md`.

## Shared with every chat system

These run once in the core for Slack, Teams and Google Chat alike, through the shared turn
lifecycle (`gateway/turn-lifecycle.ts`, driven by `gateway/message-flow.ts`), the card model
(`platforms/ui-intent.ts`) and the one card action router (`gateway/card-actions.ts`; Teams clicks
arrive through `platforms/msteams/ui-actions.ts`).

| Behaviour | Teams state | Anchor |
| --- | --- | --- |
| Run audit events and the background memory review | the run audit events of the Audit feed (start, done, error, automatic resume, harness-switch ask) are written for every Teams turn; a delivered answer can queue the memory review, which posts "🧠 Memory updated — …" in the thread | `gateway/turn-hooks.ts`, `gateway/memory-review.js` |
| Self-diagnosis | With a diagnosis channel set, a failed request opens the 🩺 root-cause thread under Slack's rules (one per half hour; never for a usage limit, a sign-in problem, an outage or a stopped request; proposes, never applies). The card names Teams and the conversation; its failed-thread link is Slack-only (gap below) | `gateway/diagnosis.js`, `gateway/turn-hooks.ts` |
| Ask before switching harness | With Settings → *How a failover happens* = Ask, a failure the other harness could cover posts the one shared card ("⚠️ Nothing ran for your message": switch to the other harness, or try this one again) instead of switching; the sender or an admitted admin answers it, Switch pins the thread | `platforms/harness-switch-choice.ts`, `platforms/msteams/harness-switch-controls.ts` |
| Automatic resume after a process death | A harness process that dies mid-turn is resumed once, announced in the thread ("resuming automatically where it left off…"); a second death is the error | `gateway/turn-resume.ts` |
| Stopped-turn replay | The request you stopped is carried once into your next message in that session; `/clear` forgets it | `gateway/stopped-turns.js` |
| Empty result | A turn with no output and zero tokens is an error naming the harness that ran ("Codex returned an empty result …") with what to do next | `gateway/turn-lifecycle.ts` |
| Restart re-run | A turn a restart interrupted is re-run once in its session, announced where its working message was. Interrupted again, or not a turn: its working message becomes the notice and **Run again** replays it on the author's click (24-hour window; every replay passes every message gate again). Never for a stopped turn or a fork's opening request | `platforms/durable-inbox.js`, `platforms/msteams/recovery-controls.js` |
| Pinned-runtime failures | A pinned thread that failover cannot cover ends with the harness's own error and the manual-switch hint | `gateway/runtime-switch-hint.ts` |
| Questions and forms (`ask_questions`) | One Adaptive Card holds every question (pick one, pick several, write an answer) with Submit answers and Cancel; only the requester or an organization admin in the conversation answers (an admin's answer names who answered); a reply in the thread also counts; `/stop` and `/clear` close it. A scheduled task asks its creator the same way where the schedule delivers; in a group chat a typed answer must quote the card | `platforms/question-forms.ts`, `platforms/msteams/question-controls.ts`, `gateway/questions.js` |
| Approval cards | The one approval card (`gateway/approval-card.ts`): the requester named, who may approve, one **Approve** button per scope the decider may give (once, for this thread, forever), **Deny**, and on a plan or action sign-off a **Comment** button with its comment box (a comment refuses and passes the feedback on; Approve and Deny ignore the box). The decided card names who decided. An organization admin decides any card. Native cards in the source conversation, no supplemental decision links | `gateway/approval-card.ts`, `gateway/approvals.ts`, `platforms/approval-delivery.js` |
| One kind of user and its approval cards | Only admins and approved users talk. A person who is not approved gets the admin-only "Approve … as a ChannelGate user?" card; an approved user the conversation's policy does not admit gets the conversation's own card for its managers. A refusal in a shared conversation never names a direct message's owner | `gateway/access-requests.ts`, `gateway/user-approval-requests.ts`, `gateway/turn-refusal.ts` |
| Admin standing | An organization admin's own turn in an Admin-mode conversation runs with the permission bypass, as on Slack. Recorded limit: the sender an activity names is taken as delivered (`docs/PLATFORMS.md`, *What works where*) | `gateway/run-stages/escalation.ts`, `gateway/origins.ts` |
| Composio membership card | Adding a member to a team, channel or chat, or creating one, through either Composio identity waits for a one-use **Approve once** in the conversation the run is in; nothing reaches Composio before the click | `mcp/composio-chat-toolkits.ts` |
| Dashboard and Call | `/dashboard`, `/home`, `/call` and the reply menu's **📊 Dashboard** and **📞 Call** give the clicker a private ten-minute link for their own account (in their personal chat, or a window only they see) when that account may talk in the conversation; anyone else gets a private refusal. A Call link opens the Activity dashboard with the call bound to that thread. An automation's posts carry **⏰ Automation** (first in an Acknowledge reminder's own row) and `/automation [id]` gives the same private link to that automation's page | `gateway/dashboard-launch.ts`, `web/activity-launch.ts`, `gateway/reply-menu.ts` |
| Typed settings commands | `/mode`, `/auto`, `/lean channel`, `/network`, `/vpn`, `/workdir`, `/folders`, `/drive`, `/agent-description`, `/agent-examples`, `/agent-hidden`, `/my`, `/model`, `/license`, `/effort`, `/harnesses` show or change a setting through the settings layer, with the same authority and audit as Settings | `gateway/command-names.ts`, `gateway/settings/setting-commands.ts`, `gateway/commands.ts` |
| Reminder acknowledgements | Reminder and 2nd-notice cards with **Acknowledge** (Slack carries the same button since 0.7.3); ✅ where reactions are delivered; every notice is edited to "Acknowledged by …" | `gateway/reminder-acks.ts`, `platforms/msteams/reminder-ack-controls.ts` |
| Background job status | A job's started notice carries **Check status** (answered privately, Refresh while it runs); `/jobs` lists the conversation's running work | `gateway/background-status.js`, `platforms/msteams/background-controls.js` |
| Busy-thread message | A message sent while the session is working is queued automatically and gets the one shared queued-message card (Slack's wording): **Added to queue** (closes the card, changes nothing), **Steer Conversation** (runs it next and interrupts the sender's own running request) and **Cancel Request** (drops only that message). The sender or an admitted admin answers it; a sender whose message still waits keeps the three buttons; the card names only the durable queue row, so it survives a restart and never passes another person's work | `platforms/queue-choice.ts`, `platforms/msteams/queue-controls.js` |
| Admin alerts by direct message | The hourly sign-in watch (the gateway's Claude login and every added license's sign-in expiring or missing) and the Google Drive sync alert (a channel's sync stopped) reach every organization admin by direct message on their own chat system, an admin known only by a Teams account included. A person whose accounts are linked is told once, on the first connected chat system in link order (main account first); a chat system that is not connected or cannot open the direct message is skipped and logged, never replaced by a post in a shared conversation | `gateway/admin-alerts.ts`, `gateway/login-watch.js`, `gateway/drivesync.js` |

## Already shared or available in the baseline

| Slack feature | Teams state and practical limits | Implementation anchor |
| --- | --- | --- |
| DM, group and channel conversations | Supported; DM is continuous, group messages get separate sessions, quotes resume, channels retain native threads | `platforms/ingest.js`, `platforms/reply-sessions.js`, `platforms/msteams/activity.js` |
| Mention and user approval gates | Shared authorization, registration, channel access and namespaced Teams identity; Slack approval does not approve a different Teams identity | `platforms/ingest.js`, `gateway/modes.js` |
| Claude/Codex sessions, model settings and fallback | Shared runner and stores; `/model` card and typed `/model`, `/license`, `/effort` | `gateway/run.js`, `engines/registry.js` |
| Containers, modes, network policy and secrets | Shared runtime boundary and per-conversation settings | `runtimes/`, `gateway/modes.js` |
| Channel memory, instructions and skill grants | Same stores and managed instruction materialization | `gateway/folders.js`, `gateway/channel-memory.js` |
| Personal/shared MCP routing | Shared standard MCP configuration; enterprise Composio SDK identities cover Teams authors and conversations as `msteams:<tenant>:…` (Google Chat ones as `googlechat:<project>:…`) | `gateway/mcp.js`, `ee/` |
| Usage, engine health, event logs and admin pages | Shared backend and browser administration | `gateway/usage.js`, `web/`, `config/` |
| Single and approved multi-fork | Available in channel reply chains. Flat personal and group chats refuse | `platforms/channel-forks.ts`, `platforms/msteams/thread-forks.ts` |
| Formatted replies and long-answer splitting | Supported with Teams Markdown degradation and matched mention entities | `platforms/format/teams.js` |
| User name mentions | Conversation-roster lookup; unavailable roster degrades to literal text rather than invented pings | `platforms/msteams/connector.js` |
| Edit/delete bot messages | Connector methods exist; this does not mean deletion of other users' messages or Slack's whole-thread delete flow. A delete leaves "This message has been deleted.", so cleanup edits instead (`deleteTombstone`) | `platforms/msteams/api.js` |
| Inbound images/files | Partial: direct downloadable attachments, Microsoft-host restrictions, bounded streaming into channel folder; not general SharePoint history retrieval | `platforms/msteams/activity.js`, `platforms/attachments.js` |
| Reminders/schedules and background results | Destination-based connector routing independent of Slack (`postNotice` takes a neutral card each connector draws) | `platforms/notify.js`, `gateway/scheduler.js`, `gateway/background.js` |
| Private notices | Proactive DM primitive; `postPrivately` refuses public fallback for sensitive links. Installation and available conversation identity can prevent DM delivery | `platforms/notify.js`, `platforms/msteams/connector.js` |
| Admin UI member roster (**Named members**) | The Bot Framework conversation roster of the chat or channel (`29:` ids, bots dropped, guest and other-tenant accounts marked external, people who are not approved users shown but not selectable); names validated server-side against the same roster; a 401/403 names the resource-specific consent remedy instead of a Slack error (`DASH-ROSTER-TEAMS-01`) | `platforms/msteams/member-roster.ts`, `platforms/member-roster.ts`, `web/routes/channels.js` |
| Configured public URL and live connection controls | Shared settings with Teams endpoint generation, masked credentials, health and connect/disconnect | `config/settings.js`, `platforms/boot.js`, `web/` |

## Native Teams implementations

| Feature | Implemented behavior | Boundary |
| --- | --- | --- |
| Edit trigger | An actual mention in the current edited content triggers the edited message's session, with duplicate delivery suppressed | Removed mentions and duplicate events do not run |
| Robot reaction | The activation reaction asks the agent to handle the target message; reacting to its answer resumes that answer's session | Actor authorization, target scope, cached/fetched target, correct session and no duplicate execution |
| Events for user messages as well as bot replies | Explicitly installed/consented conversations only; Bot Framework coverage and Graph subscriptions are separate paths | An event subscription makes an event observable; it never authorizes an agent run. The requester is the person editing or reacting, not the target message's author |
| Visible long-run progress | Typing indicator and one working message edited into a ticking heartbeat (bounded edits), explicit queue/wait state, replaced by the final answer; an HTTP API run into a Teams conversation shows the same working message | No Slack progress card or progress plan; see the gap below |
| Conversation settings | `/settings` posts a compact launcher for a private, full-width native Teams popup with General, Variables, MCPs, Skills, Automations, Resume in two-column navigation; edits stay pending per section until one Apply to channel / Apply to thread / Discard at the end of the section. Mode, options, harness lock, access and the runtime rows list what the settings layer offers this person | Apply saves the open section only and validates it whole; stale baselines reject overwrites; access and templates are channel-only; thread scope writes thread override stores (variables as thread placeholders, connection replacements, skill/Cloud MCP additions); thread automations only for loops bound to that thread. Slack's modal keeps immediate saves |
| Settings and secrets | `/secrets` opens Variables in the private popup; conversation/personal scopes and admin organization scopes use current permissions | Stored values never prefill inputs; chat launchers never contain form contents or private metadata |
| Workspace browser | `/files [folder]` provides private pagination and browser download/upload/text-edit links | Source workspace and current Teams membership are rechecked; no public fallback |
| Native file sending | `/sendfile <relative-path>` asks for personal-chat Accept/Decline and sends the approved file snapshot | Nonempty files up to 10 MB; ten-minute consent; bounded pending pool; manifest `supportsFiles: true` |
| Group/channel file reading | Optional Graph resolution of canonical SharePoint paths inside explicitly allowed drives | External selected-site read grants; no `/shares` route or shortlinks; redirects blocked and token isolated |
| Voice | Local Whisper transcription, cancellable work, text fallback with explicit failure notes | No Slack transcript service; unavailable downloads/Whisper do not become raw-audio engine requests |
| Concurrent attachments | A unique intake directory preserves each message/revision's bytes | Storage IDs do not change reply/session identity |
| Reply menu | Every answer, error and stop carries 📂 Files, 🔑 Variables, ⚙️ Settings, 📊 Dashboard, 📞 Call (while voice calls are on) and up to three 📄 file buttons, sealed under the gateway's one card key | Files, Variables, Settings and file buttons answer only the requester; Dashboard and Call answer whoever may talk in the conversation |
| Personal follow-up dismissal | ✅ on a message without a tracked reminder marks the session done in the starter's Activity or dismisses it from another participant's list (and from their digest); removing the ✅ reopens it | Ordinary reaction gates; reminders first, then a digest; a new message brings it back |
| Follow-up digests, done/reopen and nudges | `followupDigests: "turns"`: participants and "who spoke last" from admitted channel turns, the bot's delivered answers and, with all-message delivery, unaddressed channel replies; the twice-daily digest in the personal chat (per-surface slot markers, catch-up), a newer digest replaces the previous; ✅ on it dismisses its threads, removing it (Bot Framework `reactionsRemoved`, Graph pure `reactionRemoved`) reopens; quiet-thread nudges in the thread with a native mention | Channels only (no personal/group chats, as Slack); Activity Done suppresses for everyone; robot reactions never acknowledge; without all-message delivery an unmentioned human reply is unseen (✅ or a mention clears it) |
| Reminder and schedule pings | notify `user`: the person is mentioned natively — the `<at>` tag and its entity in the Acknowledge card (`msteams.entities`), or beside the text of a plain reminder, a "Running" announcement or a direct-in-channel result; the 2nd notice pings again (`platforms/notify-mentions.ts`) | notify `channel` posts with no ping: Microsoft documents that bots cannot mention a channel, team or everyone (`broadcast: false`). Slack's `<!channel>`/`<@U…>` never reaches Teams (saved markup becomes the plain word) |
| Leftover working message | `deleteTombstone: true`: a working message left beside a freshly posted answer is edited into "Finished — the answer is below" instead of deleted, because Teams keeps "This message has been deleted." for any deleted message | Deleted only if that edit fails. No other Teams cleanup deletes a bot message: queue cards and the progress message are edited |
| Replies to the bot's own posts | `ownPostReplies`: an unmentioned reply in a thread the bot's unattended post started (schedule announcement/result, reminder, top-level notice) or quoting one in a group chat passes the mention gate; a reply under a schedule result by its creator continues the fire's engine session | Needs Teams to deliver unmentioned messages (RSC all-message setup); per-person `isAuthorized`; ids bounded (200 per conversation, 30 days); a nudge or report inside someone's thread does not open it |
| History reads | `conversation_history` reads the channel, channel thread or group chat the run answers in through Microsoft Graph | Only with all-message events (same Graph grants) and the conversation's own subscription resource; personal chats have none; nextLinks only on Graph |
| Thread hydration on a fresh session | A channel reply that starts its reply chain's first session, or a group-chat mention that starts a new session, gets the last 20 earlier messages of that reply chain / of the chat (each shortened, 8,000 characters total, untrusted framing, apps labelled `(app)`, unnamed Graph senders named from the gateway user or roster) through the same Graph reader as `conversation_history` (`platforms/thread-hydration.js`, `platforms/msteams/thread-hydration.ts`) | Same gate as history reads; a personal (1:1) chat has no Graph history scope and is never hydrated (it already delivers every message); a fork's opening and a meeting-transcript turn are not hydrated; no subscription, a Graph refusal, a failure or the 5 s timeout leaves the turn unchanged (one log line per cause) |
| Earlier-file download | `conversation_download_file` fetches a SharePoint file posted on a message of this conversation into the thread's uploads | Only with file access on; canonical URL through the drive allowlist; bounded no-follow writer |
| Onboarding welcome | A personal-scope install (installationUpdate add, or the bot joining a personal chat) sends one welcome per person: approved people and admins get what to do here and in channels, everyone else how to get approved | Reads `isAdmin`/`isApproved`, grants nothing; once per person per bot through a durable claim released on a failed send; no welcome in team or group scope |
| Membership and install events | `conversationUpdate` (bot or people added/removed, channel/team renamed or deleted) and `installationUpdate` are recorded, refresh a known conversation's name, record the installer as a known unapproved user, and retire Graph subscriptions when the bot loses a conversation or a channel/team is deleted | Same JWKS verification and durable de-duplication as messages; never registers a conversation, never approves anyone or names a member; kind stays write-once |
| Graph reliability | One Graph request helper (Retry-After on 429, 503 only for repeat-safe methods, one 401 token refresh, graph.microsoft.com only); Bot Framework sends follow the same rule | A send or subscription create is never repeated after an uncertain failure |
| Graph subscription reconcile | Compared with Graph's list on connect, hourly and on demand; missing recreated, own orphaned message subscriptions deleted, others reported | Never deletes a subscription for another URL, another app or another resource kind |
| Teams doctor | Admin-only checks of bot and Graph tokens, public endpoints, granted Graph roles against enabled features, subscriptions, and the installer list with an explicit Approve | No secret or token in responses; approving is the ordinary Users approval |
| Meeting transcript summaries | Opt-in, admin-only: a per-organizer Graph subscription on `users/{id}/onlineMeetings/getAllTranscripts` (shared `/api/teams/notifications` callback, lifecycle events handled) queues each transcript durably; the bot runs one turn in the meeting chat or an admin-chosen conversation, attributed to the organizer, origin `msteams_meeting_transcript` | Needs `OnlineMeetingTranscript.Read.All` + `OnlineMeetings.Read.All` consent and an application access policy per organizer; fails closed when not granted; the organizer must be a member and an authorized gateway user in the destination; untrusted principal; transcript fenced, capped, never logged. No Slack equivalent; recording + speech-to-text fallback not implemented |
| Message actions (Slack message shortcuts) | Action-based message extension: **Ask ChannelGate** queues the invoker's question about the selected message as their own request in that message's session; **Browse files** and **Variables** open the `/files` and `/secrets` windows privately (`platforms/msteams/message-actions.ts`) | JWT-verified `composeExtension/fetchTask`/`submitAction`; invoker is the actor, `isAuthorized()` on open and on submit, sudo threads admin-only; the selected message is fenced quoted content (12,000 characters, no attachments); windows are private and single-use; the tenant must add the manifest `composeExtensions` block and re-upload the app |
| In-session loops, pending tasks and context | A delivered turn's native `/loop` pacing is armed for its session and announced; `/loop [status\|stop]`, `/tasks` (running, queued, loop), `/context`, `/compact` (Codex refused with the reason); `/stop` and `/clear` end the session's loop; ticks run in the session lane (`platforms/session-controls.ts`, shared with Google Chat; Slack answers the same commands) | Synthetic `group:`/conversation session keys; any admitted participant stops a loop (Slack parity); context figures are in-memory per session as on Slack; Codex cannot pace a loop |
| Stopping another person's request | `/stop`, `/cancel`, `/clear` and 🛑 stop the session's running and queued requests whoever sent them, as Slack's `stop`, 🛑 and `/stop` do (`platforms/conversation-controls.js`, the durable queue in `platforms/msteams/transport.js`) | The `isAuthorized()` admission gate is the whole check, exactly as on Slack. `stop active` stops only your own running turn (admins: any); a queued message's own Cancel request button is its sender's or an admitted admin's |
| App Home channel visibility (`/home`) | `/home` (`gateway/chat-home.ts`) sends the asker, in their personal chat, the conversations they can talk in (Slack App Home's rule, shared in `gateway/home-conversations.ts`), their open conversations with links (the Activity list) and a 10-minute Activity sign-in link; the room gets only a pointer. Slack answers the same `/home` (same builder) ephemerally, beside its App Home | `privateReplies: "direct-message"`; every Teams channel and group chat needs the live roster proof (no public exemption), at most 25 listed and 60 roster reads; open list and Activity link for approved users only; no personal chat → refused in the room without content. A personal tab is not built |
| Cross-thread `/pending` | `/pending` sends the scheduled digest's content (`platformPendingFor`, links, previews) on demand to the personal chat; it is recorded like the digest (✅ dismisses, a newer list replaces it); `/tasks` stays the in-session view | Approved users and admins, follow-up reminders on; asking in a waiting thread does not count as answering it |

## Remaining gaps

None of these is a Microsoft capability limit; each is a slice not built yet. The typed commands
only Slack has are listed separately below.

| Slack feature | Teams gap | Next slice |
| --- | --- | --- |
| Self-diagnosis failed-thread link | The 🩺 card names the Teams conversation but links the failed thread only on Slack: the Teams connector offers no `threadLink()` | A `threadLink()` on the Teams connector (the conversation links it already derives) |
| Progress card and `report_progress` | Slack's run shows a timeline card and the agent's progress report (its plan). A Teams turn, an agent-mail hop and an HTTP API run into a Teams conversation run with the progress report off (`platforms/conversation-turn.ts`, `gateway/api-runs.js`) and show the one-line heartbeat on the working message instead | Render the report on the working message |
| Ask ChannelGate privately | An Ask answer is posted in the conversation like any request there; the action's own windows are private | Offer an answer-in-my-personal-chat option if wanted (product decision; it would be a separate session) |

## Typed commands only Slack has

Checked against Slack's own commands (`slack/message-normalize.js` `SLACK_OWN_COMMANDS`, run by
`slack/turn/in-thread-commands.ts`, `slack/turn/runtime-selection.ts` and
`slack/message-pipeline.js`) and the commands Teams answers (`gateway/command-names.ts`,
`platforms/msteams/help.js`). Typed on Teams, these words are not commands: the text goes to the
agent as an ordinary request.

| Slack command | On Teams | Status |
| --- | --- | --- |
| `/sudo` (`on`, `off`, `status`, `/sudo <message>`) | A Teams conversation cannot be made a direct-host thread. An admin who needs the host uses a Slack thread or the server's own terminal | Only on Slack by design: the non-negotiable rules (`AGENTS.md`) define the one host escape hatch as typed Slack `/sudo`, scoped to one Slack thread |
| `/update` | No typed command. An admin asks the agent to update the gateway (the `update_gateway` tool, admins only) or uses the admin UI. Started from Teams, the final result is not posted back in the thread (the result marker carries a Slack thread only, `gateway/updater.js`): read it in `~/.channelgate/logs/update.log` or `/api/health` | Not built on Teams yet |
| `/resume <id or command>` (adopt an existing local session into this thread) | Not available. The settings window's **Resume** page shows the terminal command that resumes this thread's session (what Slack's bare `/resume` prints) | Not built on Teams yet |
| `/clean` (`/clean off`) | Not available: a thread cannot be switched to a bare session with no connections, skills or gateway context. Lean for the whole conversation (`/lean channel`, organization admins) is the nearest setting | Not built on Teams yet; FEATURES.md records it as an owner decision owed, not an approved limit |
| `/delete` (admin: wipe this thread) | Not available. The bot can remove only its own messages, and Teams leaves "This message has been deleted." for each; Slack wipes people's messages with an admin user token | Not built on Teams yet (it would need a separate Microsoft permission for other people's messages) |
| `/next <message>` | Not needed: any message sent while the session works is queued automatically, with the queued-message card | Not built on Teams (no gap in effect) |
| `/menu` | No typed command. Every answer carries the reply menu (Files, Variables, Settings, Dashboard, Call); `/settings`, `/files`, `/secrets`, `/dashboard` open the same windows | Not built on Teams yet |
| `/followups`, and the plain words `pending` / `my followups` | Type `/pending` (same list, sent to the personal chat) | Slack's extra names for `/pending`; not built on Teams |
| `@agent :shortcut [:effort] <message>` and `@agent :low\|:mid\|:high <message>` (pick an admin's model shortcut, or only the effort, for this thread inside the message) | Not parsed: the selector goes to the agent as part of the request, which runs on the thread's current runtime and effort. Change the runtime first with `/model` or `/effort` (or the settings window), then send the request. `/fork :shortcut <message>` is refused with the `/model` hint (Teams does not declare `forkShortcuts`, `platforms/channel-forks.ts`): fork with `/fork <message>`, then change the new thread's runtime there | Not built on Teams yet (Google Chat accepts `/fork :shortcut`) |

## Microsoft integration constraints and separate permission work

| Capability | Boundary to preserve |
| --- | --- |
| Meeting transcripts | Graph announces a transcript only if the subscription predates transcription; private-channel meetings and ad hoc calls are not covered; `missed` lifecycle events are reported, not replayed |
| All-message observation | Default bot delivery is not equivalent to Slack history/reaction coverage. Declare exact installation/RSC/Graph permission prerequisites and subscription scope. No tenant-wide feed by default |
| Group/channel files | Files may live in SharePoint/OneDrive and require a distinct Graph permission path; a bot message credential is not proof of file access |
| Native file sending | The personal-chat consent path requires manifest `supportsFiles: true`; it does not provide direct arbitrary group/channel uploads |
| Proactive DMs | Conversation creation can fail when installation, identity or tenant policy prevents it. Private links (Dashboard, Call, `/home`) must never fall back into the group |
| Reaction shape/coverage | Validate the robot reaction's real payload and availability on desktop/mobile and user/bot messages. Unknown reactions are ignored; reaction removal is not an implicit new request |
| External/federated chats | Acceptance must include a group containing external members; successful same-tenant tests alone do not prove this works |
| Cards and dialogs | Adaptive Cards render the shared card model (`platforms/msteams/ui-render.ts`); a routed card click does not open a dialog yet, so a sign-off card's comment box rides the card |
| Streaming | Native token streaming exists only in 1:1 chats, at one request per second, for two minutes (`nativeStreaming: false`); the strategy is bounded message editing |

Microsoft API availability and consent requirements should be verified against the current official
references linked from `docs/PLATFORMS.md`; this source-code audit is not an independent API
compatibility certification.

## Slack-specific features and useful substitutes

| Slack feature | Teams treatment |
| --- | --- |
| Ephemeral channel messages | No equivalent (`ephemeral: false`); private replies go to the person's personal chat (`privateReplies: "direct-message"`) or a window only they see, with explicit failure, never a public fallback |
| Native Slack charts and sortable data tables | No port of Slack payloads; use generated artifacts, browser views or purpose-built cards |
| Slack Lists and canvas documents | Different Microsoft products/data models; require an explicit integration, permission and ownership decision rather than reusing Slack tools |
| Slack CSV/TSV snippet grid | Offer a downloadable artifact or separately authorized Microsoft file; not a fake native snippet |
| Slack assistant shimmering status/App Home/Block Kit modal stack | Typing indicator and edit-based status, text commands, `/home`, task-module dialogs and authenticated browser flows |
| Slack broadcasts (`@here`, `@channel`, `@everyone`) | Microsoft does not let bots mention a channel, team or everyone; no broadcast entity is built (`broadcast: false`) |
| Delete entire Slack thread | Teams connector can delete bot activities; do not generalize to deleting arbitrary users' messages |
| Code channels (`code_channel`) | Not available: Teams declares `codeChannels: "none"`, so the tool does not register. A Teams equivalent (a channel or group chat per task, as Google Chat's code spaces do) needs Graph application permissions (`Channel.Create` + `ChannelMember.ReadWrite.All`, or `Chat.Create`) and tenant-wide admin consent the bot does not request; adding them is a tenant decision. The shared seams (`gateway/code-channels.js`, the capability, `platforms/ingest.js` one-session handling) would carry it |

## Capability descriptor accuracy checks

Teams declares native buttons/cards, question forms and file sending only alongside their
implemented handlers. `modals: true` reflects native settings task-module dialogs; other cards stay
inline. `broadcast: false` remains intentional: no broad mention entity builder exists. Reaction
trigger support is separate from general reaction capability, and observing an event never
substitutes for gateway authorization. Validate capability changes against guide materialization
and the actual connector, not Microsoft platform possibilities alone.

`supportsThreads()` recognizes channel ID suffixes without treating flat `@thread.v2` group chats as
native threads. Inbound normalization still uses conversation kind.

## Live acceptance

Teams stays Beta until live tenant acceptance passes. Live cases use both Claude and Codex in a
personal chat, a channel and an external-member group: new message, quote, edit with a newly added
real mention, robot reaction on a user message and on a bot answer, a repeated notification, a
quiet long run, an approval card, a question form and the harness-switch card. Record the exact
observed reply/session identity and event source; a fixture pass is not a live pass.
