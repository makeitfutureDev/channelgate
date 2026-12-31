# Changelog — ChannelGate

## 0.7.3 — in development

- Activity has a **Last message** column: the newest message a person sent the agent in each
  conversation, beside its title. It is searched, and can be moved, resized or hidden like the
  other columns. Conversations show a dash until their next message.

- Renamed Lean to **Clean** across Settings, the dashboards, chat help and diagnostics.
  Use `/clean-mode channel` for the conversation and `/clean` for the current thread.
  Existing settings and the old command keep working.

- Fixed reply footers showing the license name when the model is unknown. They now show the harness name.

- Fixed spoken channel switches after opening a numbered thread. A caller can say a digit or spell
  initials in a channel name to move to its top level.

- Fixed: Automations now tells you when **Run now** cannot start because the conversation’s chat platform is disconnected.

- A resumed conversation now tells the agent when the same author gained or lost organization
  admin access, so it can reassess a request it previously refused or accepted.
- Updated the ChatGPT voice briefing and work-list response to ask for each row’s number, title, channel and status in order.

- Fixed spoken unmute in ChatGPT voice calls. The gateway listener receives microphone audio while the WebRTC sender stays silent.

- Fixed qualified answers to spoken model changes. Both thread harnesses now receive verification only after a complete, plain yes.

- Fixed premature thread posts from spoken runtime changes. GPT-Live holds the request for the caller’s confirmation. Gemini redirects a misrouted task to its settings tool.
- Fixed a rapid mode change in Slack Settings reverting a checkbox saved by the preceding click.

- Fixed Slack Settings refusing a model or effort change on a thread pinned to a license
  that an administrator had switched off.

- Improved contrast for the Waiting and Completed labels in Light and the Activity attention count in both themes.

- Fixed a stale Engine licenses row after renaming or clearing a default sign-in name as soon
  as Settings opened. The row now shows the saved name without a page reload.

- Fixed: “turn shell access off” directs the agent to request Read-only on the first turn.
  Leaving Admin mode requires the existing approval card. A one-task instruction to avoid
  the shell applies only to that task.
- Fixed: voice calls report why a thread could not be marked Done, including when the starter must wait for live work to finish. Repeating the request on a completed thread reports that it was already Done.
- Fixed archiving shared Codex sessions from the native picker over SSH or remote attach. Existing rollouts migrate on first use, and each role keeps its own settings and login files. Regression coverage checks that a second turn can start with the other role still active.

- Updated: channel containers ship Claude Code 2.1.355 with native Claude Opus 5.6 support.
- Changed: a clean turn (a `/clean` thread, or a Lean conversation) offers no skills on Claude
  Code either. Claude Code's own built-in skills and the gateway's operating skills are switched
  off for it, as they already were on Codex.
- Changed: only an organization admin can switch a thread's clean mode, with `/clean`,
  `/clean <message>` or `/clean off`, on Slack, Microsoft Teams and Google Chat and in a direct
  message too. Anyone else is told "Only admins can use `/clean`." and nothing runs: the message
  after `/clean` is not run, clean or otherwise. A thread an admin made clean stays clean for
  everyone's later messages until an admin turns it off.

- Added: Claude Opus 5.6 is selectable in ChannelGate's Claude model pickers, with Anthropic's
  standard rates for usage estimates.

- Added: Claude Sonnet 5.6 is selectable in ChannelGate's Claude model pickers, with Anthropic's
  standard rates for usage estimates.

- Added: the gateway can be configured without opening the admin dashboard. `npm run settings`
  on the gateway machine reads, plans and applies settings (`status`, `schema`, `get`, `export`,
  `plan`, `apply`, `set`, `unset`), on a running gateway and on an install that has never
  started. One JSON setup document holds settings, the first organization admins, approved users
  and API-key engine licenses; a secret is a reference to an environment variable or a file, or
  is piped in, so the document holds no credential. A script or an agent can set up a new
  instance over SSH this way. See `docs/OPERATIONS.md`, *Configuring the gateway from a terminal
  or a file*.

- Added: an organization admin can ask the agent to read and change the gateway's own settings
  (`gateway_settings`). Several settings are changed in one request behind one approval card
  that lists every change. It covers the settings that tune how the gateway behaves (limits,
  reminders, defaults, rates). Secrets, chat connections, people, engine licenses, the
  instructions every conversation is given and everything that decides what a conversation can
  reach or where its content is sent stay in the dashboard and the terminal command.

- Changed: every save of the gateway's settings, from the dashboard too, is recorded as one
  `gateway_settings_changed` event that names the settings changed, who changed them and from
  where, never a value.

- Ask for an HTTP API job by ID in chat to see its status, result or conversation.
  Organization admins can check runs across chat systems on the same gateway.

- Fixed: asked whether the operating manual is customized or whether a page of it is broken, the
  agent on Claude Code looked through the copy of the manual in the conversation's folder and
  answered from it ("not customized", "nothing broken") even when an admin had saved a page that
  names a retired tool. That copy is generated and cannot tell. The manual's short description,
  which the agent sees on every turn, and a note file in that folder now say that the manual's
  state is answered by `gateway_guide`; the agent on Codex already asked it.

- Fixed: a queued message's private **Steer** link, confirmed while the run ahead belonged to
  another person, said "Done … The message was handed back to the conversation." and made the
  same message's **Cancel** link stop working, although the message stayed queued and nothing
  had changed. The page now says the choice was not applied and why, that the message is still
  queued and that the Cancel link and the buttons in the thread still work, and offers the same
  choice again; a link confirmed after the message already started says nothing changed. The
  audit log and the admin approvals API record such a choice as not applied. A link that stopped
  working without ever being pressed (its message started, or the request was decided another
  way) no longer claims only that it "was already used".

- Fixed: a message too long for one command-line argument (about 128 KB, for example a whole
  pasted document sent through the run API) failed with "couldn't start" on Claude Code and
  Codex whenever the turn started a new engine process. Such a prompt now reaches the engine on
  standard input, whole; shorter prompts are passed as before.

- Fixed: after a channel's container was restarted, `agent-browser session list` could still
  name a browser session from before the restart, which no longer existed. The browser's
  leftover session files are now cleared every time a container starts.

- Fixed: asked to remove an app sign-in that was started less than an hour ago, the agent could
  not say why it was kept. The connection list it reads now states the reason on that sign-in's
  line (still possibly in progress, or being replaced by Reconnect), and the agent passes it on
  with what the person can do.

- Fixed: Activity → Settings → Voice calls sometimes stayed empty after the page was reloaded.
  When the conversation list answered after the settings, re-drawing the open voice form failed,
  because the form holds a field named `style` and the dashboard read that field in place of the
  form's own style. Forms with a field of that name are now re-drawn correctly.

- Fixed: the background memory review failed with "couldn't start" in every conversation whose
  `MEMORY.md` was larger than about 128 KB, because its prompt went to the engine as one
  command-line argument and Linux refuses one that long. The prompt now stays within 100,000
  bytes: a large memory index is shown in part (whole lines: the headings, the lines related to
  the conversation and the newest ones), and the reviewer is told so. The saved memory is
  unchanged. A start refused for a too-long command line now says so.

- Changed: `search_channel_memory` finds what a conversation already knows on the first lookup.
  It returns one hit per saved fact or passage with its line, shows near matches (marked with
  the words they lack) instead of requiring every word in one file, folds case and accents,
  matches word beginnings and ignores a question's function words. The same call searches the
  text documents kept in the conversation's work folder (journals, notes, tables) and lists them
  separately. A miss now says what to try next and that an estimate must not be presented as the
  established fact. Agents are told to search before estimating something a conversation may
  have established ("as usual", "like last time"). The SQLite FTS5 search index is retired
  (migration 78): memory is ranked in process and a search writes nothing to the database.

- Added: Settings → Messages can transcribe attached audio and video with local Whisper or
  Google Gemini. Cloud uses a dedicated API key with Gemini 3.5 Flash-Lite, Gemini 3.8 Flash, or
  Gemini Helium. Gemini also analyzes the visuals in attached videos, including silent clips.
  Start a message with `:tlocal` or `:tcloud` to override the default for that message.

- Fixed: every time the agent was removed from a Slack channel, Slack's own notice about it
  ("You have been removed from #…", written into the agent's Slackbot conversation) was treated
  as a message from a person who is not allowed: it left an `unauthorized_message` audit row and
  a failed handler in the log, because the agent cannot post a refusal there. Messages from
  Slack's system account are now ignored, and a refusal Slack will not let the agent post is one
  log line instead of a failed handler.

- Fixed: on Codex, `/doctor instructions`, `/doctor prompt-audit`, `/doctor fix`, `/plan` and
  `/learn` said they could not read the workspace and audited only what was pasted into the
  prompt, missing stale paths and duplicated rules. Read-only attempts on Codex are now told to
  read files with read-only shell commands (its read-only sandbox runs them without approval)
  instead of "not a shell command", and a review is told it may read what it reviews and change
  nothing. Ordinary Read-only Codex conversations get the same correction. Claude Code is
  unchanged.

- Fixed: the self-diagnosis card and the diagnosis turn's prompt carried a failed run's whole
  error message, however long, and the prompt carried it unredacted. Both now keep the last 1,500
  characters of the message (and of stderr), say how many were left out, and hide the secrets
  the failed run could hold (the organization's, its author's own and the failing channel's),
  the gateway's engine keys and every egress placeholder.
- Fixed: an update on a host where git or npm is not installed was recorded as a failed update.
  It is now refused before anything changes, and the reason names the missing tool and says
  nothing was changed. A tool that starts and then fails is still reported as a failure.
- Fixed: after an administrator cleared a Claude model (the gateway default, a conversation
  default or a thread's own pin), threads that had already run kept answering on the old model,
  while the gateway showed no model. Such a thread now runs Claude Code's own default from its
  next message, like a new thread. Codex already behaved this way.
- Fixed: on Slack, clicking a card in a conversation the agent had been removed from gave no
  answer at all, and an approval card replaced by a newer one kept its Approve button. The click
  is now always answered (through the reply address Slack gives every click when the usual
  message calls are refused), and clicking a replaced or closed approval card rewrites it to say
  so, with no buttons left, and tells the clicker why. The second part applies on Slack,
  Microsoft Teams and Google Chat.
- Fixed: asked whether the chat operating manual is customized, out of date or broken, the agent
  could answer from the copy in its own folder, which cannot tell (admin changes are already
  merged in and the chat system's name already filled in), and answer wrongly. The manual and
  its tool now say that only the tool's `get` answers these questions, and that a new page text
  starts from the page `get` returns. Saving a page that lost a placeholder the shipped page has
  (such as the chat system's name) now warns the admin on the approval card and after the save;
  the save is not blocked. Every chat system and harness.

- Fixed: when another harness or license took over a turn and came back with nothing, the
  takeover note ("… — using Claude.") was posted as the answer. The person is now told the run
  failed and which harness returned an empty result, as for any other empty result.

- Added `python` as a Python 3 alias, Pillow and ImageMagick 6 to the standard channel image.
  Rebuild the image to make them available in existing installations.

- Added typed chat commands for one-off goals, persistent effort on GPT-6.3 Astra, read-only
  planning and instruction audits, usage and context diagnostics, isolated side questions and
  text-only conversation rewind. Send `@agent /help` for the shared command list.
- Fixed: the Microsoft Teams help card failed to send after the new commands were added (it
  exceeded the Adaptive Card size limit); it is drawn more compactly with the same words.
- Changed: older Codex and Claude models are retired and replaced by the current model of the
  same family, at the same or a lower price: GPT-6.2 Astra and GPT-6 Astra → GPT-6.3 Astra;
  GPT-6.1 Sol, GPT-6 Sol, GPT-5.6 and GPT-5.5 → GPT-6.2 Sol; GPT-5.6 Luna → GPT-6 Luna; Fable
  5/5.1 → Fable 5.2; Opus 5 and 4.x → Opus 5.5; Sonnet 5 and 4.x → Sonnet 5.5; Haiku 4.5 → Haiku
  5.5. A thread, conversation, gateway default, model shortcut or skill that named a retired model
  runs on its successor from the next message, and the thread is told once. Model pickers no
  longer offer retired models; Haiku 5.5 replaces Haiku 4.5. Provider licenses keep the model ids
  their administrator entered. Every chat system and harness.
- Added: default model shortcuts `:sonnet` (beside the original `:sonet`), `:haiku` and `:luna`.

- Added: personal direct Gmail connections in Activity Settings, with Google OAuth sign-in,
  account aliases, read or manage access, automatic token refresh, reconnect/disconnect, and
  owner-only Google approval forms. Uses the official Google MCP server through the daemon
  relay for every harness. A reusable provider/credential layer supports later integrations.
  Requires an administrator's Google OAuth application setup and each user's consent.

- Added: Slack queued-message cards offer **Merge to previous queue** when the immediately
  preceding waiting request is compatible and from the same sender. It combines text and files
  into that request without interrupting the active turn. **Added to queue** remains the green
  default, followed by Merge when available, Steer Conversation and Cancel Request. Merged work
  survives restart and the consumed message cannot run again separately.

- Fixed: a channel member who asked to restart the gateway was told to ask "someone with access
  to the host" and given a `systemctl` command, or pointed at the admin dashboard, instead of
  being told that restarting needs an organization admin who can ask for it in the conversation.
  The agent of anyone who is not an organization admin is now told that restarting or updating
  the gateway, the product license key and changes to the operating manual are an admin's, and to
  answer that an admin can ask for it here, with no shell or host command; the operating manual
  says the same where it describes restarts and updates. An admin's agent is not told this. Every
  chat system and harness.
- Fixed: "show the skills here" answered from one page of the whole skill catalog (the 60 most
  used) and could leave out a skill active in the conversation. The catalog list without a search
  now starts with the skills active in this conversation (what "show this conversation's skills"
  lists for the same person), and a cut page says how many more there are and how to see them.
  Every chat system and harness.
- Fixed: with Claude Code, "make me a short feedback form with three questions" wrote an HTML file
  and described it instead of posting a question card. The operating manual's short description,
  the part of it Claude Code always sees, now says near its start that a request for a form,
  survey or questionnaire gets a real question card (`ask_questions`), not a file. Only where the
  chat system can answer a question form; every harness.
- Fixed: with Claude Code, asking "which settings does this conversation have?" got an answer
  from the switch list in the agent's instructions instead of the full list with who may change
  each setting, "work in <folder> from now on" ran a `cd` in the container instead of changing the
  conversation's work folder, and "describe this channel's agent as …" filed a channel-instruction
  request instead of setting the agent's directory profile. The instructions every turn receives
  now say that a conversation's, a thread's and a person's own settings are read and changed with
  `list_settings` and `change_setting`, that another work folder is the work-folder setting and
  that describing the agent is its directory profile. Every chat system and harness.
- Fixed: right after a Slack reconnect, a message sent once the connection was back could start
  before an earlier message of the same channel that was still held while the gateway verified
  the channel, and in one thread that reversed the conversation (the later message ran first and
  the earlier one queued behind it). While a channel still has held messages that are not turns
  yet, a new message there now waits behind them and is told so ("I'm still picking up the
  messages sent here while I was reconnecting to Slack. I'll start on this one right after them
  …"), so a channel's turns are accepted in the order its messages arrived; it waits only for the
  messages ahead of it to be picked up, not for their answers. Answers of different threads may
  still finish in any order, as they always could. Slack only (the only chat system with this
  gate); every harness.
- Fixed: a Slack code channel approved at the moment Slack reconnected still answered "Approved
  action could not start" ("Slack channel membership has not been verified"), while the channel,
  its record and its task branch existed and a first turn ran in it. The open now waits for the
  reconnect's membership check to decide the channel it just created (and asks Slack itself when
  that check never saw it), and waits for the origin channel's check before creating anything; an
  origin the check finds gone is refused with nothing created. When an open still fails after
  Slack created the channel, the channel is archived, the answer says so, and nothing runs in it.
  The settled card names the channel and links it with an "Open the code channel" button instead
  of showing raw `<#C…>` markup (the archive card names it too).

- Fixed: the "Approve connector access change" card (a Composio call that changes Slack, Teams or
  Google Chat membership) stayed clickable after the turn that asked for it was stopped, the
  engine cancelled the call or its connection closed, and a late **Approve once** repainted it
  "Approved by …" although nothing ran. The card's wait now ends with the call it serves, so the
  card is closed without a decision ("This request was closed because the conversation moved on
  …") and a late click gets that sentence, as every other approval card already did. The same
  holds for the Composio script relay: a script killed while its card waits closes the card, and
  a click racing the hang-up runs nothing. Every chat system, Claude Code and Codex.
- Fixed: a change to a conversation's additional folders wrote `[object Object]` in its
  `channel_meta_changed` audit row instead of the folders, so which host folders an admin shared
  with a conversation's container, read-write or read-only, was not in the audit trail; and
  replacing one folder with another, or changing only its mode, wrote no row at all. The row now
  lists each folder as `<path> (rw)` or `<path> (ro)`, sorted, and any such change writes one.
  Any other audited value that is an object is recorded as JSON cut to 500 characters, never as
  `[object Object]`. Every chat system and harness.
- Fixed: a Slack channel archived, unarchived or that the bot was removed from left no audit row
  when the gateway learned of it from its five-minute membership sweep, which is the only way an
  install whose Slack app is not subscribed to the archive and unarchive events learns of it. The
  sweep now writes the same `conversation_archived` (reason `conversation_archived` or
  `bot_removed`) and `conversation_restored` events as Slack's own events, with
  `detail: "membership-sweep"`; a pass that only confirms what the gateway already recorded
  writes nothing, so an archive seen by both the event and the sweep is one row. Slack's own
  bot-left and bot-joined events (`channel_left`, `group_left`, `member_left_channel`,
  `member_joined_channel`), which also archived and restored without a row, now write the same
  events. Microsoft Teams and Google Chat already did. Slack only; every harness.
- Fixed: asking the agent to "revoke <name>'s SSH access" could leave that person's access in
  place while the agent reported it gone. The SSH tool (`channel_ssh`) took any word it was given
  as an account id, so a display name, as the SSH listing shows people, matched nobody and the
  answer was "<name> has no SSH access here". A revoke now resolves a display name (any case, a
  leading `@` ignored) against the people who hold SSH access in that conversation: one match is
  revoked and named with its id; a name several holders share is refused with their ids; a name
  nobody there has is refused with the list of who does, and nothing changes. A grant still names
  its person exactly: a value that is neither a mention nor the id of a known account is refused
  with "name the person as a user id or @mention" instead of "not an approved user". The SSH
  listing now shows each person's id beside their name. Every chat system and harness.

- Fixed: the admin dashboard's event list showed `changed: [object Object], [object Object]` for
  a thread's settings change (`thread_setting_changed`, written when a thread's harness, license,
  model or effort changes from any door). The row now reads like a conversation's settings
  change, one `key: before → after` per setting (for example `runtime.effort: low → —`), followed
  by the thread, the door and the source. Any other list of objects in an event (the egress
  row's `swapped` and `refused` secrets, `ssh_session_start`'s `secrets`, `run_mcp_dropped`'s
  `dropped`) now shows each object's fields instead of `[object Object]`. Dashboard only; every
  chat system and harness.
- Fixed: `/resume <id>` for a session that is nowhere said "I looked in this channel's container
  and the gateway's own history" even on a channel with shared conversation history or for a
  project-lane author, where only the container is searched. The refusal now names only the
  places it actually searched, and when that was the container alone it adds that a session
  started on the gateway machine outside the conversation's container can't be resumed here and
  should be started inside the container (the terminal attach or SSH). Which places are searched
  is unchanged. Every chat system, Claude Code and Codex.
- Fixed: the admin API's conversation save (`PUT /api/channels/:id/meta`, `PUT /api/dms/:id`)
  answered 200 to `{"effort": null}`, `{"model": null}` or `{"engine": null}` and kept the stored
  value, so a script believed it had cleared something it had not. An explicit `null` on these
  keys now clears the conversation's own value exactly as `""` does (as `licensePool: null`
  already did, and as every other settings door reads it), and the answer's record shows the
  cleared value. A model, effort or license that is neither text nor `null` (a number, `false`)
  is refused with 400 "That value is not text." instead of being ignored. A key left out is
  unchanged, and the dashboard's own saves (which send `""` to clear) are unchanged. Every chat
  system and harness.
- Fixed: the Reconnect button of Slack's Settings → You opened a page saying "This private link
  expired or is unavailable", every time, even seconds after the view opened. The link itself was
  fine and the person was even signed in; the sign-in page then refused to go on to the
  Connections page because it did not know that destination. It now opens the person's own
  Activity → Settings → Connections page, on the first press and on any later press within the
  link's ten minutes. No other link was affected (the dashboard, call and automation links already
  worked), and the Teams and Google Chat settings cards carry no Reconnect link. A refused
  private link now also leaves one `activity_link_refused` audit row with the reason, never the
  link, at most one a minute per reason.

- Fixed: in a Gemini voice call at a conversation's top level (no thread open), whether the
  voice said "there is no thread here" depended on which scope the model asked for, and once it
  left out the conversation's name. Now every settings answer there starts with the same short
  sentence, "There is no thread here, so a change would apply to the default of #ops.", whichever
  scope was asked, and the voice is told to say it word for word. The read-back and the yes rules
  are unchanged, and nothing changes in a call that is in a thread.
- Fixed: in a Gemini voice call, "check what the last deploy said and tell me" was sometimes
  answered by the voice from the thread's own messages instead of being sent to the agent. The
  voice's instructions no longer disagree about it: a request to check, find out or look
  something up goes to the agent even when the answer seems to be in a message the voice has
  read. And when the caller asked for such a check and the voice reaches for one of its reading
  tools instead, the gateway answers that read once with "this is a request for the agent, send
  it". The gateway still never sends anything on its own. The ChatGPT voice is unchanged.
- Fixed: when an administrator took a harness off a conversation's approved list while a turn on
  it was running on Slack, and the engine had already streamed text (Codex's opening sentence,
  say), the thread kept only that streamed text, sealed as the answer with its footer, and the
  refusal "This turn stopped part-way: … is not approved for this conversation" never appeared.
  Every turn that ends in the gateway's words instead of the engine's answer (a refusal returned
  as the result, an answerless turn's notice) now ends the same way on Slack: the streamed text is
  closed with "Interim text, not the answer: the turn ended as said below." and the gateway's
  sentence is posted under it as the reply, with the footer and the menu. The same fix covers the
  channel's spending limit, or the approved list, checked again before a retry, another license or
  a takeover after text streamed. Microsoft Teams and Google Chat never showed the streamed text
  and already posted the sentence alone. A normal answer, a stopped turn and an error are
  unchanged. Every harness.
- Fixed: pressing Refresh on Slack App Home again and again inside 15 seconds of the last check
  republished the same Home on every press, so the Refresh button was replaced under the next
  click and that click could do nothing. A press whose view is the one already shown now
  publishes nothing: a burst inside one window shows "Refreshed at …" once and "Already refreshed
  at …" once. Changing page, filter or tab, a thread changing, and a press after the window still
  repaint as before. Teams and Google Chat are not affected.
- Fixed: a conversation linked to a Google Drive folder the sync account cannot open (a wrong id,
  or a folder not shared with it) reported after its first sync pass that "This channel's sync
  state is damaged … until an admin runs a one-time Resync", and every organization admin got the
  "Google Drive sync … has stopped: its sync state is damaged" message for it. Nothing had ever
  synced: rclone ends every failed pass with "Must run --resync", and the gateway took those words
  alone for a damaged state. A pass that cannot reach the Drive folder (not found, no access, a
  refused key, a quota, the network) now says so with the remedy ("share the folder (Editor) with
  <the sync account> or correct the folder id") and never mentions a Resync; a first pass that
  fails otherwise is retried from the start, without Resync advice; and neither alerts anyone
  gateway-wide. A real damaged state, on a conversation that has synced, is reported and alerted
  as before. A conversation that HAS synced and then loses access to its folder now tells the
  admins in words of its own, at most once a day. After a failed connection test, the link answer
  no longer says the folder "will sync on the next sweep": it says the link is stored and what to
  fix first; the settings listing does the same after a pass that could not open the folder.
  The same on every chat system and for every harness.
- Fixed: taking Codex off a conversation's approved harnesses while a Codex turn was running there
  on a sign-in license, after its first tool, ended the thread with "Something went wrong running
  that. (Failed to refresh token: 400 Bad Request)" and opened a root-cause diagnosis thread: the
  proxy closed the turn's stream, Codex's reconnect could not refresh its token, and that terminal
  message was not recognized as a sign-in failure, so it was not read as the revocation. It now
  ends like the Claude lane: "This turn stopped part-way: Codex is not approved for this
  conversation. Approved here: …", with no takeover, no cooldown and no diagnosis. Any provider
  failure of a harness the conversation no longer approves now ends that way (a closed stream
  too), on sign-in and API-key licenses. A failed token refresh on a license the conversation
  still approves is now handled as the authentication failure it is: before any tool the other
  harness takes over as for every Codex sign-in failure, after a tool the turn ends with the
  error and no diagnosis thread.
- Fixed: "search everything in this channel" (`my_conversations` or a voice call's search with
  `everything: true`) read only a channel's newest 500 agent threads and gave that as the total,
  without saying the list was cut; a thread older than those 500 could not be found by its title
  or reached as one of the channel's threads. It now searches every thread of the channel, lists
  at most 1,000, counts the rest, and says "showing the newest 1,000 of 1,028; search with a word
  from the title to find older ones". Who sees what is unchanged: only a channel the person may
  open, and no `/sudo` thread for a non-admin, in the rows or in the count. The same on Slack,
  Microsoft Teams and Google Chat, and for Claude Code and Codex.
- Fixed: a Microsoft Teams channel, a Google Chat space or a Slack group whose id holds a dot
  could never have its VPN read or switched: the VPN control refused the id as "Invalid channel."
  on every door, and the admin dashboard's conversation editor logged an error for each. The VPN
  control, its host helper and the service unit now accept the conversation id of every chat
  system (still only a registered conversation's, at most 400 characters, never one with
  whitespace, a quote, a backslash, `%`, `$`, a line break or a leading `-`). The helper's
  installed bundle also lacked a module its code imports since 2026-12-13, so a VPN turned on
  from that revision could not start; turning it off and on again installs the complete bundle.
  Units installed for Slack channels are unchanged.
- Fixed: in a channel container, a Codex reply still began with the sentence Codex says before it
  starts working ("I'll read both files and …"), although the answer that follows replaces it on
  the host. The channel image pinned Codex 0.174.0, whose `codex exec --json` does not say which
  message is commentary and which is the answer; the host runs 0.177.4, which does. The image now
  pins Codex 0.177.4 (equal to the host again), so the reply a person keeps is the final answer
  alone on every chat system. An update REBUILDS the channel image (the image contract, spec
  1.7.0, is unchanged) and recreates each container on its next run. Codex 0.175 and later refuse
  a `-c` override they do not know with "unknown configuration field"; every override the gateway
  passes is accepted by 0.177.4, and the nightly Codex canary now hands the pinned CLI each
  recorded override set so a future pin that drops one fails there first. Codex 0.176 and later
  also list the skills they find on their own (a conversation's shared skills) to the model by
  name only, without their descriptions, so the model could no longer tell when a granted skill
  applies; every Codex turn now passes `-c features.omit_skill_descriptions=false`, and the list
  reads as before (name, description, path). Personal, department and plugin skills were not
  affected: their per-turn catalog carries the descriptions itself. Real streams of the
  pinned CLI are recorded in `test/fixtures/codex-recorded-streams.json` and replayed through the
  runner (`test/codex-recorded-streams.test.ts`).
- Fixed: when a person steered a new message into a turn while its approval card
  (`request_approval`, or a tool permission prompt) waited for a decision, the turn's waiting call
  ended but the card stayed live with nothing waiting for it until its 4-minute expiry, a click on
  it decided nothing, and the agent then said the card "may not have arrived". The gateway now
  closes such a card the moment its call ends without a decision (a steer, a stop, the engine
  process ending): the card says "This request was closed because the conversation moved on before
  anyone decided … Nothing was approved; ask again if it is still needed.", a later click gets the
  same sentence, the closing is recorded in the audit log (`approval_closed`), and the thread's next
  turn is told the card was posted and is closed, so the agent no longer guesses. On Slack,
  Microsoft Teams and Google Chat, with Claude Code and Codex. Durable approvals (saved gateway
  tool calls, background jobs, rule changes, a secret's new server) and question forms are
  unchanged; so is the 4-minute expiry of an unanswered card.
- Fixed: asked "ask me to approve a plan before you rename the file", Codex sometimes asked for
  the approval in plain text, with no approval card, when it had not opened the manual's
  approvals page. The operating manual's main page now says it in its own sign-off row: a
  request to approve, give an OK or confirm before the agent acts, or the agent's own need for a
  yes/no on a plan, is `request_approval` (the approval card), then wait for the decision — never
  a plain-text question and never a question form. A deployment that overrides the main page
  keeps its own text until an admin compares it with the new default.
- Fixed: asked for a table "with one completely empty row at the end", Claude Code and Codex
  wrote it as a Markdown table in the answer, and Slack showed a table of the first data row only,
  followed by the literal text `| Tue | 15 |` and `|  |  |`: Slack's renderer ends a table one
  row before a row whose cells are all blank. Trailing all-blank rows of an inline table are now
  dropped before the reply is sent (as they already were for `post_table`), on Slack, Microsoft
  Teams and Google Chat; a blank row in the middle of a table stays as a visibly empty row instead
  of cutting the table. Tables inside code blocks are unchanged.
- Fixed: pressing Refresh on Slack App Home's Activity tab again and again could slow the whole
  gateway. Every press started a full re-check of the person's threads that was never stopped,
  all on the Slack client that card clicks and replies share, where one rate-limit answer paused
  every queued call and retried it for up to half an hour; about 90 presses left that person's
  Home unpainted for ten minutes and other people's card clicks unanswered for twenty. Presses
  are now merged per person (while one refresh runs, more presses add one follow-up showing the
  last press, never a backlog), a press within 15 seconds of the last check shows that check
  instead of asking Slack again, one press re-checks at most 20 threads (the most recently active
  first) and indexes at most 20 older ones, and Home reads through a Slack client of its own that
  waits out a rate limit without holding up anything else. The view says "Refreshed at …" or
  "Already refreshed at …; showing that check." What Home shows is otherwise unchanged; Teams and
  Google Chat are not affected.
- Fixed: in a voice call at a conversation's top level (no thread open), "set the effort to high"
  changed nothing. The Gemini voice asked for the thread's setting, the gateway answered that
  there was no thread, the voice asked its own question, and the caller's yes then only produced
  the read-back, which did not name the conversation. Now a thread asked for at the top level is
  answered, in one sentence, that there is no thread here, followed by the read-back of the
  conversation's default ("This changes the default of this conversation (#ops), which its
  threads follow unless they have a choice of their own. Change Effort from default to high."),
  and the caller's yes changes it. Every read-back of a conversation's default names the
  conversation, also from inside a thread. The yes rules are unchanged (the caller's own words,
  after the read-back, same conversation, within two minutes, no other tool call between), and
  a member who may not change the default is refused in the settings layer's words.
- Fixed: in a Gemini voice call, a request for the agent was sometimes answered by the voice
  itself and never sent: "check what the last deploy said" was answered from another
  conversation's title in the call's list, "check whether I have any unread mail" from the
  conversation list, and once the voice said "sent" with no task behind it; "deschide mesajele
  directe" listed the direct messages instead of opening them. The voice is now told, early and in
  `run_task`'s own description, that anything to be done, written, sent, changed, checked or looked
  up, or answered by the agent, is a task, that its reading tools only say what a thread or the
  list already says, and to ask "Shall I send that to the agent?" when unsure. The gateway checks
  what the voice says after each turn: a claim that a request was sent with no task started since
  the caller last spoke makes the gateway tell the voice nothing was sent, and the voice corrects
  itself. A read of another conversation now says first which conversation the messages come
  from, and "open my direct messages" in any language moves the call there. The ChatGPT voice
  (GPT-Live, no tools) is unchanged.
- Fixed: a person with more than 1,000 of their own conversations saw exactly 1,000. The Activity
  page's counts, the `my_conversations` list and a voice call's list all said "1,000", nothing said
  the list was cut, and the oldest ones could not be reached, not even by search: every read of a
  person's thread index (Slack's and the gateway's own for Microsoft Teams and Google Chat) listed
  at most 1,000 and stopped counting there, and Slack's searched only what it kept. A read still
  lists at most 1,000, but now counts every match past that, and its search and an exact lookup
  read every thread. The counts everywhere are the real numbers. When the list was cut, the
  Activity page says so in one line ("Showing the newest 100 of 1,028 open conversations. Search
  looks through all of them; Load more shows older ones."), its search box also asks the server,
  which searches every thread, and Load more keeps going past 1,000. `my_conversations` adds
  "Showing the newest 1,000 of 1,028; search with a word from the title, or name the channel, to
  find older ones." and a voice call says the same.
- Fixed: on the admin dashboard's Conversations page, opening a Microsoft Teams or Google Chat
  conversation left the address at `/conversations`, so a reload or a shared link did not reopen
  it (a Slack conversation's address did). Every conversation now gets its own address, the id
  percent-encoded as one segment (`/conversations/dm/teams:a:1xyz`,
  `/conversations/dm/gchat:spaces%2FAAAA`), and a reload reopens the same editor. An id that is
  not of a shape the gateway issues still gets no address.
- Fixed: when several Slack messages with model shortcuts were queued in a busy thread
  (`:sonet :low X`, `:sonet Y`, `:sonet :high Z`), the runtime note of the task that named no
  effort said its effort was set by `failover`, although nothing failed over: it ran on the
  default effort its own shortcut leaves, as documented. The note now says where that effort
  comes from (`gateway default`, `harness default`, `conversation` or `conversation template`),
  whatever a later queued message pinned on the thread meanwhile. Which effort each task runs on
  is unchanged.
- Fixed: the HTTP run API accepted an `effort` the model would not run at (`"ludicrous"`, or
  `"ultra"` for a model without it), answered 202, and the run went ahead on the default effort.
  Such a request is now refused with 400 before any job starts, the way an unservable `model` is:
  `Effort "ludicrous" is not offered by Claude Code's default model. It offers: low, medium, high,
  xhigh. Name an offered effort in `effort`, or omit `effort` to use the default.` A continued
  conversation whose model is only known when its turn starts fails that job with the same
  sentence, and no engine starts.
- Fixed: on Slack, a Codex reply could keep the commentary Codex writes before its answer ("I will
  read the note and summarize it"), so a request for "exactly two bullets" got three. Commentary
  still shows while Codex works; when the final answer starts, it replaces the commentary, and
  the reply is the answer alone. Teams, Google Chat, schedules and Claude Code were not affected.
- Fixed: asked in a voice call "which model is this thread on?", the Gemini voice named only the
  model ("Opus 5.5 model"): its settings answer gave the harness as its id and an effort left to
  the model as "default", and nothing asked for all three. `read_settings` now starts with one
  sentence to say, naming the harness, the model and the effort as the Activity page's Settings
  panel shows them ("This thread runs on harness Codex, model GPT-6-SOL, effort high."), and the
  voice is told to say it whole whether the caller asked about the model, harness, engine or
  effort. Reading still changes nothing, posts nothing and starts no task.
- Fixed: switching a catalog skill's Enabled, Discoverable or Mandatory state left no audit
  record, although it changes what every conversation receives. Each such change, from the admin
  dashboard's Skills page (the switches, Restore, the organization grant and revoke) or from the
  agent's `skill` `set_governance`, `skill_sources` `exclude` and organization-scope
  `skill_grants`, now writes one `skill_governance_changed` event naming the skill, each switch
  that moved with its value before and after (the implied moves included: Mandatory turns
  Enabled and Discoverable on, disabling drops Mandatory), who did it and from where. A request
  that changes nothing writes nothing. The admin Activity page lists it as "Skill governance
  changed".
- Fixed: on a phone-width screen, an Automations board card that needs attention squeezed its
  main action ("Edit instructions", "Run now"…) into a small button beside Acknowledge, the
  switch and the menu. The main action is now a full-width button on its own row, with the other
  controls on the row below, on Activity and the admin dashboard alike.
- Fixed: the red badge on "Automations" always counted the last 7 days, so for someone whose
  Automations board shows 1 or 30 days it disagreed with the board's "Needs attention" count. The
  badge now counts over the range the person chose on the board, on Activity and the admin
  dashboard, and follows a new choice at once.
- Fixed: asked which variables a conversation has and how each is protected, the agent could
  answer from the credential note it receives with every turn, which said hidden or readable but
  not whether someone had pinned that choice or the gateway decided it by the variable's kind. The
  note now gives each variable the same label `list_credentials` gives ("pinned hidden",
  "hidden by kind (not pinned)", "pinned readable", "readable by kind (not pinned)") and says
  to answer with those labels.
- Fixed: after posting a native chart and table, the agent could repeat their numbers in its
  reply ("Sunday was the highest at 16"), because the chart and table pages of its manual and the
  two posting tools asked for "a short takeaway". The pages and the tools now say the reply tells
  what the visual is and anything it cannot show, without restating its values, with a one-line
  conclusion only when one was asked for. A posted table also no longer ends with a row of empty
  cells: trailing rows with nothing in them are dropped before the table is drawn.
- Fixed: on the admin dashboard's Subscriptions page, an administrator whose sign-in was revoked
  while the page was open could still press Make default: the confirmation question opened,
  the change was then refused with "unauthorized", and the cards and buttons stayed. The server
  never changed the default. The page now treats the refused preview as a refusal (nothing is
  asked, nothing is sent) and, when its own list read finds the sign-in gone, stops and says
  "Your sign-in has ended. Sign in again to see subscriptions."
- Fixed: asked to read another conversation's history, Codex went straight to the person's own
  connected Slack account and reported only that result, once blaming the Network switch, without
  saying that the gateway's history tool reads only the conversation it is in. The tool's
  description and the manual's reading page on every chat system now lead with that boundary,
  then ask for an honest report of what the person's own account returned, and never a cause no
  tool reported. Nothing could be read from the other conversation before, and nothing can now.
- Fixed: asked "ask me to approve a plan before you rename the file", Claude Code posted a
  question form with Approve and Reject options and called it an approval card, so the decision
  came back as an answer rather than an approval. The approval tool's description now leads with
  "approve, sign off, confirm before you act", the question tool's leads with "not for
  approvals", and a question form that is only an Approve/Reject choice is refused with the
  remedy, so the agent posts the approval card instead. Plain yes/no questions are unchanged.
- Fixed: asked on a voice call which conversations they have, "including my personal
  messages", a caller heard only their eight newest channel threads: their direct message with
  the agent was left out when its threads were older, and when it was named it was "your direct
  messages" rather than the "Personal conversation with <name>" every dashboard shows. The voice's
  list now names every place with its thread count, the direct message first, and both voice
  providers are told to say that label.
- Fixed: asked what it runs on and where each setting comes from, Codex merged the sources and
  said "all three are inherited from the gateway default" when the harness was the conversation's
  own setting. The runtime facts every attempt carries now also say the sources in one plain
  sentence, the one that differs first ("the harness (codex) is this conversation's own setting;
  the model and the effort are the gateway default"). When a thread keeps the harness its session
  started on, the sentence also names what a new session there would start on. The note is no
  longer than before: the sentence replaces a list of the words' meanings. Claude Code and Codex
  alike.
- Fixed: in a Slack thread, a voice note another person shared just before a request was put
  after the requester's own words in what the agent read. Although it was labelled as that
  person's, Codex could carry it out as if the requester had said it. The other person's
  transcript now comes first, marked as thread context to act on only when the requester asks,
  and the requester's own words come last. A message with only the requester's own voice notes
  is unchanged.
- Fixed: the skill catalog's MCP endpoint (`POST /mcp/skills`) cut every reply at 60,000
  characters, so `library_export` of an ordinary library (a few hundred skills) and
  `library_export_skill` of any package over about 60 KB arrived as invalid JSON, and syncing a
  library from another gateway failed with "peer returned a non-JSON reply". The export tools
  now send their data whole and compact, bounded by the catalog's own limits (a skill holds at
  most 16 MiB of files) with a 32 MiB backstop per reply that is refused in words naming the
  size, never cut. Replies meant for a model keep their 60,000-character limit but are never cut
  into half a JSON document: a long text file is shortened on a line boundary with a closing line
  saying so and naming the `offset` that reads the rest (a new argument of
  `library_get_skill_file`), a search page too long for one reply returns fewer items and the
  next offset, and a binary file comes back whole. A gateway syncing from a peer now says when
  the peer's reply was cut by an older release and that the peer needs this release, and a
  manifest without its list of skills fails the sync instead of being read as an empty library.
- Changed: a schedule or `/loop` whose run is refused because the harness it needs is not
  approved in the conversation (a loop thread's session on a harness since taken off the list)
  posted the same refusal at every fire, every two minutes for a loop, until someone stopped it.
  It is now paused after the first refusal, with one notice where it delivers that gives the
  refusal and says to resume it once that is settled — the rule that already pauses a schedule
  whose creator lost access. A run that started and was stopped part-way is delivered as before.
- Fixed: taking a Codex license off a conversation's approved harnesses did not stop a Codex
  turn already running there: Codex sends a turn's model requests over one WebSocket, and the
  egress proxy checked the login only when the connection opened, so the turn finished on the
  license that was no longer approved. The proxy now checks an open WebSocket's login every few
  seconds and closes it once the login may no longer be used, audited; the turn then ends with
  "This turn stopped part-way: … is not approved for this conversation." The proxy also now asks
  the approved list about the gateway's own Codex login (sign-in and API key), the channel's own
  Codex account, Codex EU and the Bedrock and extra Claude logins, as it already did for the
  gateway's Claude login and every added license. Legacy bridge mode, raw-network channels and
  `/sudo` host threads have no proxy in the way, so there a running turn still finishes.
- Fixed: when a conversation's approved harnesses changed just after a turn was admitted, the
  check at the start of its attempt refused it, but the thread said only "Something went wrong
  running that." and a root-cause diagnosis thread was opened. The turn that stopped part-way
  because its license was taken off the list mid-turn also arrived inside that same "Something
  went wrong" line. Every place a running turn asks the approved list again — the attempt's
  start, a move to another license of the selection, a takeover, the proxy refusing the login
  mid-turn — now ends the turn with the same answer a refused message gets: "<harness> is not
  approved for this conversation. Approved here: …" (with "This turn stopped part-way:" in front
  when it had started), with no diagnosis, no cooldown, no retry and no other harness. Schedules,
  loops and API runs file it as the refusal, not as a failed run. A takeover candidate taken off
  the list is passed over, and the turn's own failure stays the answer. Thread pins and
  defaults alike; Claude Code and Codex; every chat system.
- Fixed: a turn the gateway refused before any engine started (a harness the conversation does
  not approve, a switched-off license, the product license, access, the spending limit) wrote a
  usage row on the refused license: no model, no tokens, no session. A conversation that approved
  only Codex while its threads were on Claude collected one such Claude row per refused message,
  schedule fire, loop tick and API run, and the dashboard counted each as a run. A refusal now
  writes no row. A refusal after an attempt that did start still keeps that attempt's own row, and
  a failed attempt that started keeps its row even with zero tokens.
- Fixed: when an administrator took a license off a conversation's approved harnesses while a
  turn on it was running there, the egress proxy stopped that login for the conversation and the
  engine failed with a 401, which the gateway read as a broken login. When the failure came before
  any tool had run, the license got the gateway-wide authentication cooldown (every other
  conversation on that login was passed over for 15 minutes, with "authentication is unavailable
  right now") and another license took the turn over; otherwise the thread said "authentication
  failed". Such a turn now ends with the approved-harness refusal in words ("This turn stopped
  part-way: <harness> is not approved for this conversation. Approved here: …"), with no cooldown,
  no takeover, no switch hint and no diagnosis thread. The same holds for a license taking a turn
  over. Claude Code and Codex alike; every chat system.
- Fixed: saving a file from the browser editor or Slack's file editor copied the file's
  permission bits from a lookup by path made just before the file was opened. If a parent folder
  was swapped for a link and back in that instant, the lookup could describe another file, and
  the saved file took that file's permissions (seen in the containment stress test as a `0640`
  file saved `0600`). Nothing was ever written outside the folder. The size and permissions now
  come from the file that was actually opened and checked to be inside the folder.
- Fixed: on Slack's Settings → Access, with "Named managers" chosen, ticking only **Manage** on a
  named member's row also took that person off the channel's named members (the audit row named
  both the managers and the named members). Their access did not change under "Approved members",
  but they would have lost it once the channel was narrowed to admins or locked, since the named
  list is what keeps a person in then. Each box of a member row now writes only what it means:
  Manage changes the named managers alone, and Use changes the named and excluded members alone
  without reordering the managers. Microsoft Teams, Google Chat, the admin dashboard and the
  Activity page edit the lists separately and were not affected.
- Fixed: on Slack, when one person posted a file-only reply in a thread and another person then
  mentioned the agent in the next reply, the file was handed to the agent as the second person's
  own attachment ("The user attached 1 file(s)"), so asked who shared the file, the agent could
  name the wrong person. The file is still carried forward, and the note now says who shared it
  and in which message (the one just before the request, or the thread's first) and that the
  requester did not attach it; a voice note of theirs is quoted as their words instead of
  becoming the request. Files the requester attached themself keep the same wording. Claude Code
  and Codex receive the same note; Teams and Google Chat never carried an earlier message's file.

- Fixed: after a person pressed Deny on an approval card the agent had asked for (a gated
  gateway tool such as `change_credential`, a background shell job, a standing-rule change, a
  fork batch or a hidden secret's new server), the agent never learned it: its turn had ended
  with "awaiting approval", and asked again in the same thread it answered that the request was
  still pending instead of asking again. The thread's next turn now starts with one short note
  for each decision made on its cards since it last heard (denied, changes requested with the
  comment, approved and applied with the result, or approved but not applied with the reason),
  once, on every chat system and with Claude Code and Codex alike. A server approval whose
  automatic continuation already told the agent is not repeated. The decisions are kept in the
  approval records, so they are still told after a gateway restart. Calling the tool again after
  a denial posts a new card, as before.
- Fixed: on a host that is not Linux, `npm run setup` (`scripts/install.sh`) printed its banner
  and the repository path before refusing, and marked the refusal with a symbol. It now checks
  the platform before printing anything and answers with the same single plain line as
  `npm start`, on standard error, exit code 2.
- Fixed: asked "which model and effort does this thread use?", the agent answered from its
  per-attempt runtime facts and never said which values were the thread's own and which it
  inherited from the conversation or the gateway default; a first fix that told it to call
  `list_settings` for that was not followed in practice. The facts now say where each value comes
  from (`set_by`: the thread, the conversation, its template, the gateway default, the harness's
  own default, the session that started on it, this run's override, a skill, or a failover), read
  from the same settings read `list_settings` reports, and tell the agent to say for each value
  whether it is the thread's own or inherited. A thread that keeps the harness its session started
  on is never said to inherit it from the conversation. Claude Code and Codex alike.
- Fixed: after "go back to the conversation's default harness for this thread" in a thread whose
  session keeps the other harness, the settings tool's answer put the sentence that matters (the
  next message still runs on the kept harness, and how to move it) after the change and followed
  it with "It applies from the next message", so the agent could report only that the thread
  "follows the conversation default". The answer now leads with that sentence, marked as what to
  tell the person, and no longer says the change applies from the next message.

- Fixed: a thread that keeps the harness its session started on, with no harness of its own, was
  described as inheriting it: after a thread was switched to Codex and then set back to "the
  conversation's default", `list_settings` and the change's answer said "codex (from the gateway
  default)" or "claude (from the conversation)" while the next message still ran on Codex. Every
  settings door now says the value the thread runs on, that its session keeps it, and the
  conversation's default beside it, and a reset that leaves the thread there says its next message
  still runs on the kept harness and how to move it. A model or effort is said to come from the
  conversation only when that value is the one that runs. Which harness the thread runs on is
  unchanged.

- Fixed: a model or license id that begins with a harness word was read as a harness directive.
  "use claude-sonnet-5-5 for this thread" first pinned the thread's harness and license (a
  directive) and only then let the agent change the model, so two changes were recorded for one
  request; "claude-sonnet-5-5 please summarize" and "switch to codex-lic-…" did the same. A
  harness word followed by a hyphen and a letter or digit is now never a directive, on Slack,
  Microsoft Teams and Google Chat; "claude: …", "claude - …", "claude, …" and "use codex for
  this" work as before.
- Fixed: on Slack, **Refresh** on a private ("Only visible to you") status card in a thread left
  two private cards, one in the channel pane and one in the thread. A private answer to a card in a
  thread now deletes that card and posts the new one in the same thread, so exactly one card
  remains, in the thread. Microsoft Teams and Google Chat were not affected.

- Fixed: pasting the reply footer's terminal command back as `/resume <command>` after continuing
  the session in a terminal answered "already continuing" and the thread did not continue what was
  done in the terminal. On Claude Code the thread's warm process kept the session as it was; it is
  now retired on that paste and whenever an operator's terminal or VS Code attach ends, and the
  answer says the next message reads the session's saved history. On Codex the next turns failed
  with "thread already has an active writer" because the terminal's Codex kept a background
  app-server holding the session; the offered command is now `codex resume --no-daemon <id>`.
- Fixed: a Claude Code loop ("check every minute, stop after three checks", or `/loop 5m …`) ran
  as one long turn instead of a gateway loop when the thread ran on a Claude sign-in or provider
  license (those always start a fresh `claude -p` process). Claude Code writes the turn's answer
  and then keeps the process alive to fire its own wake-up, so the gateway waited minutes for it
  to exit: every check ran hidden inside that one turn, no loop was stored, `/loop status` showed
  nothing, and a message sent meanwhile waited behind it. The answer now ends the turn, the
  process is stopped before its own timer can fire, and the gateway stores the next tick as
  before: each check is its own turn in the thread, announced, stoppable and kept across a
  restart. On every chat system; Codex has no loop pacing and is unchanged.
- Fixed: the admin Overview's run and token charts left out runs that recorded no model name (a
  turn refused or failed before a model answered): a day's tooltip totalled less than the day's
  runs. Those runs are now a part of their own, "No model recorded" in the neutral colour, on top
  of the column, in its tooltip and in the legend, so a tooltip's total is the bucket's total.

- Fixed: on the Activity page, a working conversation's status ("Working · Slack (yours)") and its
  clock could run past the status column and over the Last time. A long status is now cut with an
  ellipsis before the clock and stays in its column at every width; the whole status is its
  tooltip.

- Fixed: on the Activity page, Group order opened right after a reload showed the default order,
  even once the conversations had loaded, and saving it replaced the person's saved order. The
  button now waits until the saved order is known, and an open dialog nobody changed follows a
  newer saved order; a changed draft is never replaced. The Columns dialog had the same fault with
  the saved column layout and follows the same rule: both Columns buttons wait for the first
  snapshot, an untouched open dialog follows a newer saved layout, a changed draft is kept.
- Fixed: approving a Slack code channel within about a minute of a Slack reconnect created the
  channel and then answered "Approved action could not start" ("Slack channel membership has not
  been verified"), and the open was not recorded. The bot created the channel, so it is a member:
  the open now records and confirms that, and the code channel no longer takes the origin
  channel's membership state (its "being verified" mark, or a removal) as its own. Any other
  channel still waits for the membership check as before.

- Fixed: answers that went wrong after the right tool calls. A person's own app connection whose
  sign-in expired was reported as "not connected" (the requester's own Composio search answer now
  names the expired sign-in and the Reconnect path); `list_credentials` answers dropped the masked
  prefix and last four (the listing now says to pass them on as shown); a schedule edit was
  reported without a read-back (the update's answer is now the stored task); "list the API
  tokens" and "make this secret readable" were answered from the per-turn credential note
  without a tool call (the note now says what it lists and that such a change is made with
  `change_credential`); a channel thread's request into another thread of the same channel was
  refused (the gateway's instructions now say `my_conversations` works on that channel's
  threads); a Read-only conversation asked for a shell approval to list files (the attempt is
  told to use its own file tools and full paths); and "remind me" pinged the whole channel (it
  now pings the person who asked, with their own words as the reminder).

- Fixed: reading one of a person's threads for them (`my_conversations` `read`, a voice call's
  read) called any app's message "Agent": a person's file posted through an app acting with their
  own token, or another app's message. Only this gateway's own bot is the agent now, on Slack,
  Microsoft Teams and Google Chat; a person's message keeps their name, and another app's message
  is named as `conversation_history` names it. When the gateway cannot tell its own bot, an app's
  message stays the agent's, as before.

- Fixed: asked in their direct message to read one of their threads in a channel and then "send
  this request into that thread", the agent could search and post with the person's own Composio
  chat account instead of `my_conversations`. That post was a plain message: no turn ran in the
  thread and no outcome came back. The gateway's instructions, the `my_conversations` description
  and the guide now say that reading and sending into the person's threads is `my_conversations`,
  and that a post with their own account is not a request to the agent there.

- Fixed: an approved user whom a conversation's Access settings exclude was told "you're not
  approved to use ChannelGate yet". They are now told they are an approved user that this
  conversation's Access settings leave out, and to ask an admin or one of its managers; on Slack,
  Microsoft Teams (messages and message actions) and Google Chat.

- Fixed: ticking or unticking Lean (or another switch) on Slack's Settings page also stored the
  conversation's mode, so a conversation with no stored profile gained `profile: "worker"`. A save
  now writes only the switch it changes, whichever door sends the mode beside it.

- Fixed (privacy): Slack App Home → Channels, the Activity page and `my_conversations` could
  list a private Slack conversation to authorized people who are not in it, when the gateway had
  stored it as a public channel (rows registered before 2026-08-19, or a channel converted to
  private since). A conversation is now shown without a membership check only when Slack confirms
  it is public (one cached listing per page), anything else needs membership, and a stored kind
  Slack contradicts is corrected to private. A question form's answers and a fork's opening turn
  no longer record a guessed public kind.
- Security: the gateway ran `git` on the host in folders a conversation's agent writes, so a
  repository's hooks, `core.fsmonitor` or clean/smudge filters could run as the gateway's own
  user outside the container (code channels creating their worktree and showing its diff; also
  the updater and dashboard release in the gateway's own checkout, which an Admin channel can
  write). Every host-side git now goes through one helper that turns the repository's configured
  programs off and refuses a repository whose git directory lies outside the folder. A code
  channel's new worktree is written without smudge filters (Git LFS files arrive as pointers until
  the agent runs `git lfs pull`); the updater's fetch uses the credential helper and ssh command
  from the operator's own `~/.gitconfig`, not the checkout's `.git/config`.
- Fixed: `change_credential` with `mode: "hidden"` on a secret that is used outside HTTPS (a
  database URL, a mail password, a signing key) answered "✅ … is now readable". The choice is
  stored but such a secret stays readable by design, and the answer now says so: "⚠️ … is NOT
  hidden: your choice is stored, but it stays readable (…add the domains it is used on to hide
  it)".

- Fixed: the admin connection lists (and `GET /api/mcp/available`) showed lines of Claude Code's
  `claude mcp list` diagnostics as servers, such as "└ [Warning] [<server>] …", "For help
  configuring MCP servers, see" and "Location". Only real server rows are listed now; they could
  never be selected, so no stored selection changes.

- Fixed: saving one gateway setting through `PUT /api/settings` without `connectSlack` (an API
  client changing, say, the run API key) reconnected Slack, and for about a minute every run into a
  Slack channel was refused with 503 "membership being verified again". A save now reconnects Slack
  only when asked (`connectSlack: true`), when it changed a Slack token, or when Slack is
  configured but not connected; `connectSlack: false` still never reconnects. The admin pages
  already sent the flag and behave as before.

- Added: GPT-6.3 Astra (`gpt-6.3-astra`) in the Codex model choices, first in the bundled list,
  so the `:astra` shortcut now selects it. Usage estimates price it at OpenAI's launch rate (the
  same as 6.2 Astra), and turns already run on it are priced on the next refresh.

- Fixed: in a Worker channel, Claude Code's built-in Monitor tool (it watches a background
  command) posted an approval card nobody could answer. It now follows the shell's setting
  everywhere: allowed where the shell is allowed, asked where the shell is asked, refused where the
  shell is refused.

- Fixed: asked "what is open" or "what is waiting on me", the agent counted the page of
  conversations it was shown and could state wrong numbers. `my_conversations` `list` now starts
  with the true totals per status of every match ("44 open in total: 3 waiting, 1 working,
  40 idle."), computed the same way as the Activity page's counters.

- Fixed: when the agent was brought into an existing thread, a message that had text and a file
  ("here is the budget" with budget.xlsx) reached it as the text alone, so it could answer that no
  file was shared. Every earlier message's files are now named (names only, never a link), on Slack,
  Microsoft Teams and Google Chat, in a request sent into a thread from a direct message or a voice
  call, and in `my_conversations` `read`; the agent is told to fetch a file with
  `conversation_download_file` before describing it.

- Fixed: a symbolic link planted where a conversation's skill folders go, pointing at another
  conversation or anywhere outside the conversation's folder, was kept in the gateway's skill
  backup folder. It is now removed (the link only, never what it points to) with one log line;
  links inside the conversation's folder and real files are kept in the backup as before. Existing
  backups are left alone; `find ~/.channelgate/skill-backups -maxdepth 2 -type l` lists any old
  links.

- Fixed: an error about a conversation's folder (a skill that could not be synchronized, a memory
  save that failed, the admin page's "workspace skills could not be synchronized" answer) could
  name an internal `/proc/self/fd/…` path. It now names the conversation's own folder.

- Fixed: a message whose conversation folder could not be prepared (or that failed in any other
  way before its turn started) got no reply at all on Slack, and a misleading "this request was
  interrupted" notice on Teams and Google Chat. Every chat system now answers in the thread with one
  plain sentence saying the request did not start and nothing ran, the failure appears in the
  Audit feed as a failed run, and the message is not retried. Schedules, API runs, background
  agents and delegated requests record the same sentence; a schedule is no longer switched off by
  such a failure.

- Fixed: a request sent into a thread from somewhere else (from a person's direct message with
  `my_conversations`, or a voice call's task) did not get the thread's earlier messages when its
  session was new for its author, so it could answer that the thread had no earlier messages with
  the conversation right above it — for example a member's request into a thread an admin started,
  on an added Claude Code license. It now gets them the way a message typed in the thread does: up
  front in a thread that never had a session, otherwise when the gateway starts that author a
  fresh session. Only what the person may read in that conversation is used, at most the last 20
  messages. On Slack, Microsoft Teams and Google Chat, with every harness.
- Fixed: in a Slack direct message, Slack's Stop control disappeared for a moment each time a
  long turn replaced its progress message (about every four and a half minutes), and came back
  only with the next status update. The gateway closed the old message without telling Slack the
  turn was still working, because it only knew that for threads where Slack's newer session
  methods were accepted, and direct messages refuse them. The old message is now closed with the
  turn kept working wherever the thread shows a working status, and the new message goes live
  before the old one is closed, so Stop stays visible for the whole turn in direct messages and
  channels and is cleared only when the answer is delivered.
- Fixed: the ⚙️ Settings button under an answer in Slack could open nothing at all. Settings
  checked channel membership with Slack and built the whole page before opening its window, and
  Slack gives a click only three seconds; a slow check lost the window, and a check Slack never
  answered left the click with no window, no message and no log line. Settings now opens its
  window at once with "Opening Settings…" and fills it when the page is ready; anything that
  stops it is said in that window, and a click that cannot get a window gets one private
  message.
- Security: a conversation's agent could make the gateway write or delete files outside its
  folder. When the gateway saved an attachment, refreshed its own skills in the folder, wrote a
  git exclude file, saved a file edited in the browser, cleaned up a processed voice note or
  removed stale run files, it checked the folders on the way and then wrote by name; an agent that
  swapped one of those folders for a link at that moment redirected the write, and turning memory
  off could delete another conversation's memory skill without any timing at all. Every such write
  now happens inside the folder the gateway opened and checked, and local transcription reads the
  voice note the gateway opened itself, with its scratch files kept outside the conversation's
  folder. A folder moved while the gateway reads it now reads as missing instead of failing with
  an internal path in the error.

- Security: a conversation's agent could read another conversation's memory files. Channel
  memory refused a link in place of a memory file but not a link in place of the memory folder,
  so an agent that replaced that folder with a link got another work folder's Markdown files back
  from the memory tools, search and the session catalog. The gateway now checks where the opened
  folder really is and treats one outside the conversation's work folder as empty. The same fix
  covers the copy of a channel's own Claude agents and generated skills into a run, the
  Antigravity workspace check's card previews, and `.driveignore`, which is no longer read through
  a link.

- Fixed: when the bot was removed from a conversation, the Activity dashboard's Automations board
  hid every scheduled task there, so the person whose task it was could not see that its results
  were no longer posted until someone re-invited the bot. The person who created a task in such a
  conversation now sees it under "Not delivered", read only, with the steps to invite the bot back;
  nobody else sees anything of that conversation, and every change or run stays refused until the
  bot is back. Such a task's card shows no link (its conversation cannot be opened; "Open
  conversation" led to a "not found" page). The admin console is unchanged.

- Fixed: a Claude Code thread kept answering under the instructions its session started with. A
  switch (Mode, Auto, Lean, Network), a hard rule, the admin's instructions or a channel rule
  changed in the middle of a thread never reached it, because Claude Code replays a session's
  first system prompt on every resume. A resumed session is now told, once, that the instructions
  changed, with the current text (or, above 32 KiB, an order to read the file first), and every
  turn on every harness states Mode and Auto for that turn beside Lean and Network. Codex reads its
  instructions every turn and was not affected.

- Fixed: the SSH access description and the session note said Claude and Codex conversation
  files are shared between the admin and project runtimes without exception. Only the built-in
  Claude Code and Codex logins share them; a conversation on an added license keeps its sessions
  in each runtime's own HOME, and the texts now say so.
- Fixed: a Lean turn's instruction file (Claude Code's appended system prompt, Codex's `AGENTS.md`)
  held only the channel's seed text, or a stale copy of the admin's global instructions, and none
  of the gateway's managed block — so in Lean neither engine was told the conversation's switches
  or the hard rules. The Lean workspace's file now carries the block like the default work
  folder's, refreshed when a switch changes and never with the global instructions; an existing
  Lean file is migrated on the next Lean turn, keeping any rule a person added to it.
- Fixed: an agent could remove a person's application connection with Composio's own
  connection tool, skipping every check of the gateway's cleanup (a working connection, a sign-in
  still in progress, someone else's) and its audit. The gateway now refuses a removal asked of
  that tool, in either identity and either Composio mode, points the agent at `remove_credential`
  (type `app_connection`) or the person's Activity page, and records the attempt as
  `app_connection_remove_refused`. Listing and starting a sign-in work as before.
- Fixed: asked in a voice call to change a conversation's work folder, additional folders,
  Google Drive folder, VPN, agent description, Lean, approved harnesses or access, the voice now
  says that these are not changed by voice and where they are changed. It used to pass the request
  on as a task, which the settings layer refuses for a request asked by voice, so nothing changed
  and no refusal was spoken.
- Documented: two Codex limits of a channel's shared session history over SSH (`docs/SSH-ACCESS.md`):
  the other role's session appears in `codex resume`'s picker only after it was opened once by
  id, and archiving a session inside a channel container fails with a cross-device error.
- Fixed: Composio SDK file staging now works in ordinary conversations without `/sudo` or a
  personal token. The daemon uses its SDK project key after checking the live signed identity,
  entitlement, personal-owner pause and allowed-app policy. File confinement remains enforced;
  staging does not grant access to another person's connected account.
- Fixed: the Composio script relay's connected-account listings name each account's owner again.
  `users` (an admin in an Admin-mode channel) returned every account with an empty `userId`,
  because the Composio SDK's typed list drops the API's `user_id`, so an admin could not reach a
  colleague's connection without a project API key of their own. The relay now lists through the
  SDK's own API client, with the same key, filters and safe fields.

0.7.1 and 0.7.2 were never released: this section covers everything integrated since 0.7.0. The
candidate record is [docs/releases/0.7.3.md](docs/releases/0.7.3.md). `package.json` stays at
0.7.0 until the exact candidate is approved for promotion.

**Upgrade notes for operators**

In the order an operator meets them: before updating, during the update, after it, and what a
rollback to 0.7.0 leaves behind.

*Before updating*

1. **Node 24.22.3.** ChannelGate refuses to start below Node 24.22.3 (a security release rated
   High); the installer stops at its first step, and the 0.7.3 updater refuses, before installing
   anything, a version whose Node floor its own Node or the service's Node does not meet. Upgrade
   Node, and point the service at it, BEFORE updating: an updater older than 0.7.3 does not check
   this, so the update would restart into the refusal and roll back.
2. **Microsoft Teams and Google Chat admins get the permission bypass** in Admin-mode
   conversations, as on Slack. The sender a Teams or Google Chat message names is taken as
   delivered (the known limit): restrict publish rights on the Google Chat Pub/Sub topic to
   Google's own service accounts (no person or other workload needs them), keep the Teams
   endpoint's TLS termination under your control, and review which accounts hold the admin role
   on the Users page.
3. **One kind of user: channel guests are removed.** Only organization admins and approved users
   talk to the agent. A person named on a channel's guest list who is not an approved user is
   admitted nowhere (nobody is approved or removed by the upgrade); when they write in a channel,
   the admins get an "Approve <name> as a ChannelGate user?" card. A channel or default stored as
   "Everyone in this channel" behaves as *Approved members*. At the first boot, ids of people who
   are no ChannelGate user are removed once from conversations' named members and managers
   (audited, source `guest-list-cleanup`), and a schedule, reminder or loop created by a former
   guest pauses at its next fire. `docs/OPERATIONS.md` → *Who may use the agent* has the queries
   that list who is affected: approve the people who should keep working first.
4. **Retired gateway tool names.** 0.7.3 merged 111 gateway tools into tools with an `action`,
   `type` or `key`. There are no aliases: a call by an older name runs nothing and is answered
   with the tool and action to use now. Pending approval cards saved under an older name are
   translated by the update (migration 71) or closed with a notice when they cannot be translated
   exactly (a card to leave Admin mode or to turn the shell on, or one whose call already waits on
   another card); "approve forever" entries for older names are dropped, never translated. Custom
   skills, schedules and guide overrides that name an older tool must be updated (the list of
   names is under "older gateway tool names no longer work" below; `node
   scripts/retired-tool-names.mjs` lists the affected texts once 0.7.3 is installed).
5. **Host engine CLIs.** The image keeps Claude Code and Codex equal to the host's: upgrade the
   host's Codex to 0.177.4 (`npm install -g @openai/codex@0.177.4`, or your usual install method)
   so `/sudo` threads and the daemon's own Codex login refresh run the image's version; the host's
   Claude Code is expected at 2.1.337.
6. **Scripts that use the Supabase or Vercel CLI.** The channel image takes Vercel CLI 68,
   Supabase CLI 3 and OpenCV 5.1 (no image major was kept back; TypeScript, a development tool, is
   held at 5.9.3, see docs/COMPATIBILITY.md). Supabase CLI 3 targets a project's LOCAL stack unless
   `--remote` is given, refuses a change to a hosted project from an agent or a script unless it
   carries `--yes`, ignores `link --password`, and cannot load a `supabase/config.toml` that still
   has an `[inbucket]` section (rename it to `[local_smtp]`); `--linked`/`--project-ref` still work
   with a warning until Supabase CLI 4. Vercel CLI 66 and later run only the native binary on Linux;
   its commands, flags and `VERCEL_*` variables are unchanged. Check scripts kept in channel work
   folders.
7. **Product license platform URL.** It must be `https://` (plain `http://` only to `localhost`,
   `127.0.0.1` or `[::1]`), with no user name, password, query or fragment. Change an `http://`
   staging address before updating; one that arrives through `CHANNELGATE_PLATFORM_URL` is refused
   at use and no usage report is sent.

*During the update*

8. **The first update to 0.7.3 is run by the installed (older) update runner.** It runs the full
   test suites (quick checks apply from the next update), does not check the Node floor (step 1),
   and its image check does not yet run `agy --version`: that smoke applies from the update after
   this one. Nor does it check that Microsoft Teams and Google Chat reconnect or that the
   dashboards are served again: those checks also apply from the next update, so check both by
   hand after this one. It also ends with "Daemon updated; container image needs attention: built
   image … does not match the requested toolchain digest … / bundle digest …" although the image
   it built is the right one: the older runner compares the image with its own, older list of
   bundled files. The image is correct when its `cg.image.bundle` label equals what the new code
   expects (`podman image inspect channelgate/runtime:latest --format '{{index .Labels
   "cg.image.bundle"}}'` against `node -e "import('./src/runtimes/container/image-bundle.js').then(m
   => console.log(m.bundleDigest(process.cwd())))"` in the checkout); the daemon itself checks the
   same at every run and names `npm run build:image` if it ever differs.
9. **Database schema 65 → 71** (migrations 66 to 71), applied during the update's *provisioning*
   step, before the restart: `scripts/update-provision.sh` runs `scripts/migrate-workspace.mjs`,
   which opens the live database with the new code while the old daemon still serves. A card or
   grant the old daemon saves between provisioning and the restart is migrated at the first boot;
   a carried-over card clicked on the old daemon in that window fails, so ask again after the
   restart. The copy of the database taken before the update is
   `update-backups/<transaction id>/gateway.db` under the runtime root.
10. **The channel image is rebuilt (spec 1.7.0) and is REQUIRED for Antigravity.** It now carries
    Google's Antigravity CLI 1.5.25 at `/opt/channelgate/bin/agy` (root-owned, self-updater off),
    downloaded from `storage.googleapis.com` and refused if its sha512 differs from the one in
    `containers/versions.json`; the image grows by about 320 MB. The CLIs move to Claude Code
    2.1.337, Codex 0.177.4, Vercel CLI 68.6.0, Supabase CLI 3.5.0, Playwright 1.65.2,
    agent-browser 0.45.0, OpenCV 5.1, `mcp-remote` 0.17.4 and `perplexity-web-mcp-cli` 0.17.1
    (`docs/PERPLEXITY-RESEARCH.md` installs the login client at 0.17.1). Each container is
    recreated on its next run; one still running from the old image keeps the old fixed 5-second
    boot sweep wait until then.
11. **The first boot** translates or closes saved cards (step 4), cleans the named-member lists
    (step 3), logs one `[guide]` line per admin-saved manual page that is older than the shipped
    page or names a retired tool, and prints `[boot] ready in Xs (…)`.

*After updating*

12. **Rebuild the image once without the cache:** `npm run build:image -- --no-cache`, to pick up
    the refreshed base image (Node inside the container); a newer base alone never triggers a
    rebuild.
13. **Slack apps:** re-import `slack-app-manifest.json`, or add `/license` and `/effort` under
    Slash Commands (`INSTALL.md`, section 4). Until then only the typed form after a mention works;
    the gateway cannot detect an app that lacks them. Teams and Google Chat need nothing. The same
    re-import adds the bot events `channel_left` and `group_left` (or add them under Event
    Subscriptions → Subscribe to bot events; no new scope): with them a conversation the agent was
    removed from is archived at once, without them within five minutes as before. It also adds
    `channel_rename`, `group_rename`, `channel_archive`, `group_archive`, `channel_unarchive`,
    `group_unarchive`, `channel_deleted` and `group_deleted` (no new scope): with them a channel
    renamed, archived or deleted in Slack is updated at once, without them by the next membership
    check (five minutes).
14. **Saved texts:** run `node scripts/retired-tool-names.mjs` (`--json` for machines) and update
    every manual page and catalog skill it names. Admin → Settings → Chat operating manual lists
    the admin-saved manual pages that are older than the shipped page or name a retired tool
    (Compare, Keep mine, Reset to shipped); an override of `SKILL.md` or
    `references/administration.md` should be merged with the shipped page or reset.
15. **Antigravity (Beta):** add a "Google sign-in (personal)" license under Settings → Licenses,
    then, as the gateway's service user in its checkout, run `npm run agy-login -- <license id>`.
16. **Backups:** take a fresh `npm run backup` before `npm run restore:drill`: the drill now fails
    unless the restored database's schema version equals the installed release's latest migration.
    docs/OPERATIONS.md lists what a backup contains, leaves out and regenerates.
17. **Voice notes on a system-service install:** if Settings → Voice notes says Whisper, its model
    or `ffmpeg` is missing, run `sudo bash scripts/install-systemd.sh --with-whisper`.
18. **Update checks:** a later update whose exact commit passed CI runs `npm run check:static` and
    a boot smoke instead of the full suites; force the full suites with
    `npm run update -- --full-checks` or `"updateChecks": "full"` in `settings.json`. To have
    updates check the dashboards in a real browser, give the host the pinned Playwright and its
    Chromium (docs/OPERATIONS.md).
19. **What people will notice:** the dashboards are served from commits, so an uncommitted edit of
    the checkout shows only after a dashboard-only update or a restart; adding or removing an
    Activity passkey needs the **Manage passkeys** page and a sign-in less than 10 minutes old; a
    shared conversation's mode, Auto, Lean and network switch are an organization admin's, and
    Lean is an organization admin's in a direct message too; the work folder, additional folders,
    Drive folder, VPN and agent profile are conversation settings (`/workdir`, `/folders`,
    `/drive`, `/vpn`, `/agent-description`, `/agent-examples`, `/agent-hidden`, Settings on every
    chat system, the admin dashboard and Activity) that the agent changes only in a turn a person
    started and an SSH session only reads. `allowedCodexMcps` in an admin API save is deprecated
    (read as part of `allowedMcps`). Slack's typed `/update` is gone: admins ask the agent to
    update the gateway or use the admin console.
20. **Automation failure webhooks:** review every automation that sends its failures to a webhook
    (Activity → Automations or the admin console show the webhook's host on each automation's
    failure setting) and remove any destination nobody chose. Before 0.7.3 the agent could save
    one without a card; an existing webhook keeps working, because nothing records who set it.

*Rolling back to 0.7.0*

A rollback restores the code, not runtime data: the database stays at schema 76, which 0.7.0
opens (it applies only migrations newer than the stored version).

- Migrations 66 to 69 add tables 0.7.0 does not read (Slack running reactions, thread turn owners
  and saved answers, conversation hubs) and a write counter on `channel_meta`: no effect.
- Migration 70: Microsoft Teams and Google Chat people who were signed in to the Activity
  dashboard are signed out and their call history is hidden until 0.7.3 is back, because their
  dashboard sessions, passkeys and call records now name their own chat system, which 0.7.0 does
  not read. A duplicate passkey the migration could not move was deleted.
- Migration 71: a carried-over approval card holds the new tool's call, which 0.7.0 cannot run (a
  click fails: ask again); closed cards stay closed and dropped "approve forever" entries stay
  dropped (grant them again).
- Migration 72 adds `platform_own_messages` (the Microsoft Teams and Google Chat messages the
  gateway posted, which `/delete` may remove), which 0.7.0 does not read: no effect.
- Migration 73 records which status marker a Slack thread's first message carries, which 0.7.0
  does not read. The ▶️ and 🟠 reactions the bot had placed stay on their messages, because
  0.7.0 has neither marker: remove them by hand where they are in the way.
- Migration 74 records the emoji each Slack thread marker was written with, and the
  `threadStatusReactions` setting holds an administrator's choice of them; 0.7.0 reads neither.
  A Done or Later marker written with a chosen emoji stays on its message after a rollback (0.7.0
  takes off only ✅ and 🕒): remove it by hand where it is in the way.
- Migration 75 adds `session_skill_offers` (which skills each engine session was offered, so a
  resumed session can be told which were withdrawn), which 0.7.0 does not read: no effect.
- Migration 76 adds `departments` and `department_members` (the admin Departments page), which
  0.7.0 does not read: the departments stay stored but have no page and no effect until 0.7.3 is
  back.
- Not a migration: department skills live in a department's stored data and a person's
  `departmentSkillGrants` marker on their user record, which 0.7.0 does not read, so on 0.7.0 no
  department skill loads, and a personal grant that had lapsed with its department loads again
  like any personal grant.
- Not a migration, also kept: the named-member cleanup of step 3, and the one list of catalog
  connections a conversation is stored with once 0.7.3 writes it (0.7.0 reads a separate Codex
  list, so such a conversation's Codex turns have no catalog connections on 0.7.0 until they are
  selected again).
- A rollback onto 0.7.0 is verified as 0.7.0 verifies it: Slack and the health endpoint only.
  Check Microsoft Teams, Google Chat and the dashboards by hand afterwards.

- Added: **Departments**, a new admin dashboard page after Users. An organization admin groups
  people into departments, each with managers and members chosen from the user directory (approved
  users and admins, on any chat system; a person may be in several departments), renames and
  deletes them. Every change is audited (`department_created`, `department_renamed`,
  `department_deleted`, `department_people_changed`, ids only). FEATURES.md "Departments".
- Added: **department skills**. A department's managers (or an organization admin) make catalog
  skills Always active (loaded in every run its people start, in any conversation, on every chat
  system and harness; they cannot switch them off) or Available (theirs to switch on, even when
  the skill is not listed for everyone) — on the admin Departments page, on the Activity page
  (Settings → Skills) and through `skill_grants` with scope `department`. Nobody else in a
  conversation gets them, and a department person cannot add a hidden one to a conversation. A
  grant switched on through a department lapses when the department stops offering it, in runs
  and in the catalog alike. Through the agent, a department's skills change only from the
  manager's or admin's own message, never from a schedule, background work or a delegated
  request. Audited as `department_skills_changed`. A department person's Claude turns keep the
  warm session when their department skills are all listed in the catalog.
  FEATURES.md "Department skills".
- Added: **a department's manager reads its people's connected accounts** (owner decision,
  2026-12-12; Composio SDK mode). A script in any conversation of a person who manages a
  department can READ the connected accounts of that department's people through the Composio
  script relay (`member: "<user id>"`, op `departments` to list them), for example a report on
  everyone's email. Read only and fail closed: only tools Composio tags `readOnlyHint` with no
  write hint, then a second filter by name (no write verb or run-together write stem, no query or
  pass-through tool); the classified version is the one executed; no meta tool, Workbench or file
  staging. Only from the manager's own message, its restart rerun, or their own schedule or
  background agent (the origin fact `departmentReads`), while that work is live in the
  conversation; never the run API, agent mail, voice or other delegated requests, continuations
  or automated turns. The manager's standing is checked live on every call; refused while another
  person's work is running in the conversation. **Members are not notified.** Every use is
  recorded before it runs (no row, no read) and refused attempts are recorded, throttled, in the
  admin audit (`department_account_read`, `department_account_refused`, shown in Admin → Activity's
  default view). FEATURES.md "A department's manager reads its people's connected accounts".
- Fixed: a skill whose grant was removed (a person's own, a conversation's, a thread's or the
  organization's) is no longer offered by a thread that resumes its earlier session. Delivery
  already stopped, but Claude Code still listed the skill from the conversation's own history.
  The next turn in such a thread now tells the session, one sentence per skill, that it was
  withdrawn and must not be used or quoted from memory, for Claude Code and Codex alike. Another
  person's personal skills are never named: when skills offered to someone else in the thread
  are not available to the person writing now, the session is told so without names.
  FEATURES.md "A resumed session is told which skills were withdrawn".
- Hardened: an admin API request refused for a missing or invalid session (401, 403) now carries
  `Cache-Control: no-store`, like the answers of the routes behind the session check, so no browser
  or cache in front of the gateway can keep a refusal and show it after sign-in.
- Changed: the scheduling guide tells the agent to write a person in a scheduled task's prompt as
  `@Name`, never as a user id, so the later run's reply pings them instead of showing an id as text.
- Fixed: `/sudo` turns failing with `EACCES` after a restart. On a gateway where Admin channels
  can access the host home, the first such container started after a restart made the daemon's
  direct-host run directory unwritable, and every `/sudo` turn failed until the next restart.
  The daemon now empties that directory at boot instead of removing it.
- Changed: a thread is no longer told "<harness> can't open N of this conversation's selected
  connections". A connection that belongs to one harness's account is known to work only there;
  `/status` and the Cloud MCP settings still show which harness opens what.
- Fixed: on a gateway where Composio runs in SDK mode the agent could still answer "send your
  Composio key in a direct message" without trying to save it, because its tools' descriptions
  said so. They now say no personal key is used there.
- Added (Slack): an approval click that is refused for who clicked (not allowed, below the
  request's tier, "forever" by a non-manager) is an Audit feed row, `approval_click_refused`,
  that also says whether Slack accepted the private answer.
- Fixed: after a conversation's work folder was changed or cleared, a Codex thread that was
  already running kept the old folder, its commands failed and it answered from `/tmp`. A resumed
  Codex thread now starts in the current folder.
- Fixed: asking the agent what is open in a channel named in full (`my_conversations` `list`) no
  longer also lists the channels whose names contain that name.
- Fixed: on a gateway where Composio runs in SDK mode, the agent no longer tells a person who
  pasted a Composio key in a shared conversation to send it in a direct message instead; it says
  that no personal key is used there.
- Fixed (Slack): a private refusal on an approval card that Slack would not deliver is no longer
  dropped without a trace: the gateway log and the Audit feed (`approval_private_answer_failed`)
  now carry Slack's reason.
- Fixed: the "on the gateway machine" command `/resume` and Settings → Diagnostics offer for a
  container session now opens it, for Claude Code and Codex, also when the channel's container was
  stopped. It runs the new operator helper `npm run attach -- <channel> … -- <engine command>`,
  which has the running gateway start the container and hold its relayed logins for as long as the
  command runs; the earlier `podman exec -it …` failed on a stopped container and, behind the egress
  proxy, was refused the login as `channel-idle`. `npm run vscode` goes through the gateway the same
  way. Run both from the gateway's checkout as its user. FEATURES.md "An operator's terminal in a
  channel container (0.7.3)".
- Fixed (Slack): a long code answer no longer shows its "continued below" note as the last line
  of the code block, and an answer Codex hands over in one piece no longer has its first message's
  code shown as plain text (the note was written in front of its opening fence). A full answer
  posted below a narrated message keeps a `~~~` block with inner code fences as one code block.
  FEATURES.md "A streamed Slack answer cut inside a code block keeps its code block".
- Fixed: the message after a request stopped before its session was saved no longer fails with
  "Claude did not finish this turn (error_during_execution)" on a license that keeps a warm Claude
  Code process; it starts a fresh session with the thread's history, as it already did elsewhere.
- Fixed (Slack): the 👍 and 👎 under an answer are the thread owner's Done and Later, and a press
  by anyone else now says so: "Not moved to Later. Only <the person who started the thread> can
  move it to Later." (and the same for Done). Before, a 👎 that moved nothing was answered "Thanks
  for the 👎 — reply in this thread with what was off", as if the button were not Later, and a 👍
  that changed nothing was answered with silence. FEATURES.md "Native 👍/👎 answer feedback".
- Fixed: the terminal command offered for a Codex session is `codex resume <id>`. The earlier
  `codex exec resume <id>` only printed "No prompt provided" when pasted in a terminal.
- Fixed: a stop and a turn that is just finishing no longer both win. Once a stop answers
  "Stopped", no answer from that turn is posted afterwards and an API run is stored as `stopped`,
  even when the stop arrives after the engine finished and before the answer was posted. A stop
  that arrives once the answer is already on its way stops nothing and says so ("That request had
  already finished…"), and the API run stays `completed`. The same on Slack, Microsoft Teams,
  Google Chat, `stop active`, the run API's stop and a voice call's hang-up. An HTTP stop of an
  API run still waiting for its thread now gives its place up at once.
- Fixed: a voice note in a language other than English was transcribed by local Whisper as an
  English paraphrase (whisper.cpp assumes English unless told the language). Local Whisper now
  detects the spoken language, so a Romanian clip reaches the agent in Romanian.
- Fixed: an admin dashboard save of a Slack channel that changes nothing about its access (only
  unrelated or retired keys) no longer adds the `seededUsers` bookkeeping field to the stored record.
- Fixed (Activity): a voice language, instructions or mute phrases pasted longer than the limit in
  Settings → Voice calls are refused with the limit named, and the saved value stays as it was.
  The form cut the paste without a word and saved the cut text. Each field's hint now says its limit.
- Fixed: voice instructions that hold a control character are refused when saved, like the voice
  language and mute phrases. They were stored as sent and read back altered.
- Fixed (voice calls): while a Codex task runs, the call panel's "Agent is …" line and the voice's
  answer to "how is it going?" say "running a command" instead of showing the command line.
- Fixed (voice calls): asked to change one of your own settings, the voice now says that these
  are not changed by voice before it names the Activity page and `/my`. It named only the two places.
- Fixed: in an SSH session, `codex` can run shell commands again. Codex's own sandbox
  (bubblewrap) refused to start while the container's added capabilities were held, so even a
  read-only command failed; the session's `codex` now starts without them whenever Codex enforces a
  sandbox itself, as a chat turn already does, and keeps them when you run it with
  `--dangerously-bypass-approvals-and-sandbox` or `danger-full-access`.
- Fixed: `claude` in an SSH session now has the channel's skills — the organization and channel
  grants, the gateway's own skills and the developer's own personal grants — the same ones a chat
  turn by that developer gets; it listed only Claude Code's built-in skills before.
- Fixed (Activity): a call panel opened from a thread's call link says "Will open in the thread you
  opened this call from" before Start. It said "Not in a conversation yet" although the call went to
  that thread.
- Fixed (Activity): Channels → Variables names who set each of a conversation's variables (the
  person's name, or the stored id or label when the gateway does not know them), as the page
  promised. The row showed the name, kind, last four characters and date only.
- Fixed: running the test suite on a host that serves SSH access no longer empties the gateway's
  exported SSH key list. A test that registered a key in its scratch database rewrote the serving
  gateway's `authorized_keys` from it, and every developer lost SSH access to their containers
  until a key was added or removed or the gateway restarted. The suite now runs with the SSH access
  directory pointed at a path that does not exist, and the test runner fails a run after which
  the host's key list holds none of the keys it held before.
- Fixed: three tool texts that steered agents the wrong way. A bulk fork proposal over the card's
  2,400 characters is refused with its own size and the instruction not to shorten, reword or
  split the person's text without asking (the old refusal said "Shorten the proposal"). The
  standing-instructions tool says it is not a substitute for a setting the requester may not
  change. The agent's manual and the connections list tell the agent to read the person's own
  connections before saying why an expected account is missing, so an expired sign-in is named
  as expired.
- Fixed: after a `claude` / `codex` directive (or the harness-switch card) moves a Slack thread
  to the other harness, the new harness is told where the thread's earlier files are. A file on
  the thread's first message was already saved, so it was not downloaded again — and the new
  session was never given its path, asking which file was meant. It now gets the saved paths once
  (no second download); a follow-up on the same harness is not told again. Microsoft Teams and
  Google Chat do not carry earlier files into a later turn and are unchanged. FEATURES.md "A
  harness new to a thread is told where the thread's earlier files are".
- Fixed (Slack): a person who clicks an approval button they may not use is told why again. The
  private refusal ("You're not allowed to approve actions for this run", "Only this channel's
  managers (or an admin) can approve a tool forever", "This approval needs … to click Approve")
  was addressed to the card's own message. Slack shows a private message in a thread only when it
  is addressed to the thread's first message, so for every card posted inside a thread, which is
  nearly all of them, nobody saw it and the button looked dead. It is now addressed to the thread.
- Fixed: in a Read-only conversation Claude Code can list and search the work folder again. Its
  current CLI leaves the Glob and Grep tools out unless the launch asks for them, so a Read-only
  turn (no shell) had only Read and answered that it could not list files. Every Claude Code
  launch now asks for both; they are read-only and were already allowed, so Read mode still asks
  before the shell and file writes. Codex is unchanged. FEATURES.md "Claude Code lists and
  searches files in Read mode again".

- Added: `/resume [command or session id]`, `/menu` and `/clean [off|message]` work on Microsoft
  Teams and Google Chat as on Slack, from one declaration each in the command registry. `/resume`
  prints this session's terminal command or adopts a local Claude Code or Codex session started in
  the conversation's folder (refused while the session works, in a `/clean` session, or for a
  harness the conversation does not approve); `/clean` runs the session bare (no connections,
  skills, gateway context or thread replay) and `/clean off` restores it; `/menu` posts the reply
  menu for the person who asked. Slack's answers are unchanged; its help now lists `/clean`.
  FEATURES.md "`/resume`, `/menu` and `/clean` on every chat system; the typed `/update` is gone".

- Removed: the typed `/update` on Slack. The text is an ordinary request now; an admin updates the
  gateway by asking the agent (`update_gateway`), from the admin console or with
  `npm run update`. The updater and its result notice are unchanged.
- Added: `/delete` on Microsoft Teams and Google Chat, for organization admins, from one
  declaration in the command registry. There it removes only the messages the gateway itself
  posted in that session (Teams and Google Chat let an app remove nothing else), says how many it
  removed and how many it could not, that other people's messages stay, and that the session was
  reset; Teams and Google Chat may leave a "deleted" marker for each removed message. Messages the
  gateway posted before this version are not known to it and stay. Slack's `/delete` is
  unchanged (the bot's messages and, with the admin user token, everyone's; silent on success).
  It is refused for anyone who is not an organization admin, outside a thread (in a Google Chat
  space without threads or a Teams group chat, quote one of the session's messages), and while
  the session works. A removal of 10 or more messages says so before it starts.
  FEATURES.md "`/delete` on every chat system; the typed `/followups` is gone".
- Removed: the typed `/followups` and the plain words `followups`, `follow-ups`, `my followups`
  and `my follow-ups` on Slack: they are ordinary requests now. Use `/pending` (or the plain word
  `pending` on Slack) for the same list of threads waiting on you; the follow-up digest, nudges
  and ✅ dismissal are unchanged.
- Fixed: a bare `/resume` no longer offers a session that a stopped request never saved. A
  request stopped while its engine was still starting left a session id behind that Claude Code
  or Codex had not written yet, and `/resume` printed it as the session to open in a terminal,
  where it was refused. `/resume` now looks for the session first and, when it is not there, says
  that the stopped request saved no session yet and that the next message starts a fresh one with
  the thread's history. When the gateway cannot look, it answers as before. FEATURES.md
  "`/resume` offers no session a stopped request never saved".
- Fixed: on Microsoft Teams and Google Chat the `/menu` sentence names exactly the buttons the
  menu carries (Call only while voice calls are available), and `/resume <id>` checks once more,
  right before it writes, that no request has started in the session meanwhile.
- Admin alerts reach admins on every chat system. The hourly sign-in watch (the gateway's Claude
  login and the added sign-in licenses), the Google Drive sync alert and the Slack app's
  missing-scope alert went only to admins on the default chat system, so an admin on Microsoft Teams or Google Chat never saw one. They now go to
  every organization admin by direct message on their own chat system, once per person when an
  administrator linked their accounts (main account first, then the next connected one), through
  one core helper (`src/gateway/admin-alerts.ts`). A chat system that is not connected or cannot
  open the direct message is skipped and logged; an alert is never posted into a shared
  conversation. Wording and throttling are unchanged, and Slack admins see no change. FEATURES.md
  "Admin alerts reach each admin on their own chat system".

- Credential answers carry what the person must read. The answer of `add_credential` for an API
  token, a skill token and a share link now leads with the exact text for the reply (between two
  `-----` rules): the token or the URL, the usage example (`curl`, `claude mcp add`), how long a
  link lives and that anyone with it can open it, and "Revoke it any time with
  `remove_credential`", where agents had dropped the revoke line or the example. `list_credentials`
  (type `public_link`) leads each line with the link's id. `list_credentials` (type `secret`) tells
  a secret readable or hidden only by its kind ("by kind (not pinned)") from a pinned one, and
  `change_credential` is always called for a request to make a secret readable or hidden (under
  strict mode only a pinned readable secret reaches a container; making one readable posts its
  card). On Codex a gateway tool's progress line now shows its arguments as on Claude Code
  (`add_credential(api_token QA flow)`; never a value). FEATURES.md "Credential answers carry what
  the person must read".

- Security, Slack: a broadcast or mention quoted inside code no longer goes live. Slack's mrkdwn
  parses `<!channel>`, `<!here>`, `<@U…>`, `<#C…>` and `<!subteam^…>` even between backticks, so
  an agent-mail opener that quoted `<!channel>` in an inline code span reached the target channel
  as a live @channel broadcast (and any other mrkdwn post — a final reply, the run API's kickoff,
  a recovered answer, a card's text — could do the same). Every mrkdwn post now entity-escapes
  code spans, fenced blocks and table grids too; Slack shows `&lt;` inside code as a literal `<`,
  so code still reads exactly as written. The gateway's own mentions (the requester tag, resolved
  `@Name`s) stay live. The native streamed answer (`markdown_text`) is unchanged. FEATURES.md
  "Slack mrkdwn escapes control sequences inside code".

- Security: only a person's own message sends requests into their other conversations. The
  agent's `my_conversations` action `send` posts a request in the person's name with no card, so
  it now works only in a turn the person's own message started (on any chat system, also when
  that message is run again after a restart), in the person's own SSH session (sent from the
  session of their direct message's conversation; the outcome is collected in the destination
  channel's hub thread), and in the automatic continuation of such a turn after a server approval
  for a secret. A schedule, reminder or loop, a background agent, any other automatic
  continuation, a request that was itself sent on the person's behalf (no chains),
  a voice call's task through this tool, and every other kind of turn are refused before anything
  is posted or queued ("Requests to your other conversations are sent only when you ask for them
  yourself in a message. This turn was started by a schedule, so nothing was sent."). `list`,
  `read` and `done` are unchanged, so a scheduled summary of open conversations keeps working. To
  automate: have the schedule post its result in its own thread, or ask in a message. FEATURES.md
  "Only a person's own message sends requests into their other conversations".

- Security: a request sent through an intermediary never runs in a `/sudo` thread. The agent in
  a person's direct message (`my_conversations`, action `send`, including from a schedule or a
  background agent there) and a voice call's task could queue a request into an admin's own
  `/sudo` thread, which then ran on the server with no one typing it. Such a request is now
  refused before anything is posted or queued ("That thread runs directly on the server (/sudo).
  Requests sent from elsewhere are not run there: write in that thread yourself."), a request whose
  thread became a `/sudo` thread before it was posted is refused unposted (also after a restart),
  one already posted and waiting behind a running turn is refused when its turn comes, and the run core refuses every delegated turn in a `/sudo` thread before the runtime
  is chosen — never moving it to the container instead. Reading and listing such a thread are
  unchanged, and so is every typed, queued, scheduled or background `/sudo` path. FEATURES.md
  "A delegated request never runs in a `/sudo` thread".

- **Antigravity (Beta), a third harness.** Google's Antigravity CLI runs turns beside Claude Code
  and Codex, in the channel container only, on a license an organization admin adds. This release
  has one kind, the personal Google sign-in: add a "Google sign-in (personal)" license under
  Settings → Licenses, then, as the gateway's service user in its checkout (with the gateway's
  runtime root), run `npm run agy-login -- <license id>`; nothing is installed on the host. Every
  conversation that selects the license uses that one sign-in, and each turn gets a copy of the
  sign-in file inside its container (redacted from replies); Google's terms for individual
  accounts are shown when the license is added and when it is signed in. With Allow network off,
  Antigravity's Google endpoints are admitted for a channel while an Antigravity attempt is live
  there, to every process in that channel. Antigravity is never the gateway default and never
  switched to another harness automatically; it has no `/sudo` threads, warm pool, steer, fork or
  `/compact`, and records tokens without a cost. Gemini API key and Google Cloud licenses come in a
  later release. FEATURES.md "Antigravity (Beta) harness" lists every limit; TEST-PLAN.md carries
  the live acceptance set (AGY-01 to AGY-38).

- Fixed (Google Chat): direct messages from automations reach the person. Google Chat people are
  known to the gateway by their e-mail, which cannot open a Chat direct message, so a conditional
  schedule's finding, the "failed 3 runs in a row" notice, an unacknowledged reminder's escalation
  and an API run's failure notice to a Google Chat creator were never sent (the conditional
  schedule's run failed with "could not open or deliver the creator DM"). The Google Chat
  connector now opens the direct message with the `users/NNN` it recorded for that person, and
  sends nothing to a person it has none for. The admin sign-in code and the passkey notice reach
  the same people as before. The same holds for every other direct message addressed by the
  gateway's own user id, so a Google Chat person now also receives, for example, the follow-up
  digest.
- Fixed: a pending `update_channel_instructions` approval card no longer dies when the gateway
  rewrites its own part of a default work folder's `CLAUDE.md`. The card was bound to the whole
  file, so a mode, Auto, Lean or network switch, a change to the admin's global instructions or an
  update that rewords a hard rule refused every pending card in that channel with "The channel
  instructions changed while approval was pending". A card is now bound to the channel's own
  section, which still refuses when that section changed. A card saved before this version applies
  while the file is unchanged; after the update rewrote the managed block it is refused, and the
  request has to be made again.
- Fixed: revealing a conversation's secret for a conversation that does not exist is refused
  ("unknown conversation") and audited as a refused reveal. It answered with an empty value and
  wrote a `secret_revealed` audit row, so the audit trail recorded a reveal that revealed nothing.
- Fixed: asked for "a download link I can send to the client", the agent posted the file into the
  thread (`share_file`) instead of creating a public share link, on Claude Code and on Codex. The
  operating manual's file-sharing page and the two tools' descriptions now say that a link for
  someone outside the conversation is the public share link (`add_credential`, type `public_link`,
  24 hours unless a duration is named, one Approve click). An installation that overrides
  `references/sharing-files.md` of the `gateway-usage` skill keeps its own text.
- Fixed: a Composio key typed in a shared conversation could still be stored, as a personal secret
  under a name such as `COMPOSIO_API_KEY`, when the agent used `add_credential` instead of the
  personal Composio key setting. `add_credential` now refuses a personal secret whose name contains
  "COMPOSIO" outside the person's own direct message, saves nothing, writes no event, and says where
  the key belongs and to delete the message.
- Fixed: behind a content network that rewrites HTML (for example one that hides e-mail addresses),
  every dashboard page load reported a Content-Security-Policy violation, because the network added
  a script of its own that the page's policy blocks. Every HTML page now says
  `Cache-Control: no-transform`, which those networks honour.
- Fixed: a dashboard page whose script could not be fetched once (a network blip, a blocked
  request) kept saying "This page could not be loaded" on every later visit until the whole
  dashboard was reloaded. The next visit now fetches the page again.
- Fixed: on the admin console, saving an effort the chosen model does not take for a conversation
  on an added license was refused with that license's own name in place of the harness ("the
  selected Team seat model"). The refusal names the harness, as it does everywhere else.
- Fixed: on Slack, removing the agent from a channel was noticed only by the periodic membership
  check, so the conversation could stay active (settings saved, runs started) for up to five
  minutes. The gateway now handles the two events Slack sends an app about its own removal,
  `channel_left` and `group_left`, and archives the conversation at once. The Slack app must
  subscribe to them: see "After updating".
- Fixed: a Slack channel archived, deleted or renamed in Slack kept its old name and looked live
  in the dashboard. Replacing a public channel with a new private one of the same name (archiving
  and renaming the old one) left two conversations called by the same name, and settings saved on
  the archived one never reached the live one. The gateway now follows Slack: an archived or
  deleted channel is marked "Archived in chat" (work, schedules and configuration refused, saying
  to unarchive it in Slack), unarchiving restores it, and a rename updates the stored name. The
  conversation list shows "private" or "public" and the channel id beside a name more than one
  channel carries, lists the live one first, and finds a channel by its id. The Slack app should
  subscribe to the new events (see "After updating"); without them the membership check applies
  the same changes within five minutes.
- Fixed: on the admin Overview, the hover readout of a channel's or a person's Runs bar could
  total a few runs less than the number beside the bar, because runs that ended before a model
  answered are in no model's part. The readout now shows the row's own total and lists those runs
  as "No model recorded".
- Fixed: an automation's Settings on the Automations page still showed the older layout: a "Silent
  start" checkbox, "Who gets pinged" under its own Notifications heading and a form narrower than
  the card above it. It now shows Delivery as three dropdowns side by side (Where the result
  goes, Announce the start, Who gets pinged) at the card's width. What is saved is unchanged.
- Fixed: when an automation's agent finishes and reports that the task failed, the failure now
  reaches the place chosen under *Post the failure* (a new message in the conversation, an
  existing thread, the owner's direct message or the webhook, with the chosen ping), as a run that
  errored already did. Before, such a failure only appeared as the answer in the run's own thread.
  The answer is still posted as the result; when failures go to the run's own thread that answer
  is the notice and nothing more is posted, and *Don't post* still posts neither. A blocked task
  or a missing report remains a result that follows *Which results post*.
- Fixed: the Automations page has the Owner field again. The settings form of the current page showed a name and no owner, so an organization admin could change who owns an automation only through the API or by asking the agent. The owner is a dropdown of people beside the name (admins only for a host-access automation); members and thread loops see it read-only.
- Fixed: a run caught by a restart or update in its first second is no longer reported as a
  failed engine. The gateway releases its control socket and egress proxy the moment the stop
  signal arrives and then waits up to thirty seconds for running turns; a run that was only just
  starting (or that failed during that wait) met the gateway's own exit, failed on every license
  and harness of its selection with "egress proxy unavailable … set Egress to bridge", and was
  stored as failed: an HTTP API job with no interruption notice, a chat turn with that error as
  its answer. Such a run now waits for the exit and is recovered by the next start like any run
  a restart interrupts: a chat turn is run again, an API job becomes `interrupted` with its
  "not run again" notice, a scheduled run reads "Interrupted by restart" and its schedule is
  paused with the usual notice. A person's Stop still stops it, also while it waits. An admin's
  stop and the safe restart, which keep those services up while they drain, are unchanged.
  FEATURES.md "A run that meets a shutdown waits for the restart".

- Added: **Reconnect** for an application account whose sign-in has expired. Activity → Settings →
  Connections now says in plain words which accounts need a new sign-in ("Expired · Needs a new
  sign-in" instead of the provider's `EXPIRED`) and puts a Reconnect button on each of the
  person's own. One click opens the provider's sign-in page; back on the Connections page the new
  sign-in takes the expired account's place and its alias, so the list shows one account, not two.
  Nothing changes on the expired account until the new sign-in is active, and an abandoned
  sign-in leaves it as it was. Slack's Settings → You shows the same wording and a Reconnect
  button that opens the person's own Connections page. Composio SDK mode; a personal-token
  account is still reconnected in Composio. The agent is told to call such an account expired
  and point to Reconnect instead of reporting it "not connected". FEATURES.md "Reconnecting an
  expired connection".

- Added: **Rename** on an application account in Activity → Settings → Connections. It changes
  the account's alias in place: the account, its sign-in and its id stay as they are, nothing is
  reconnected. Offered on the person's own private accounts (Composio SDK mode); an alias another
  account of the same application already has is refused in words. The form says what a rename
  means for agents, which choose an account by its alias. FEATURES.md "Renaming a connection".
- Added: a **Reconnect required** filter beside Connected and All apps on the same page. It lists
  only the applications that have an account needing a new sign-in, is offered only while there
  is one, and every application card now says how many of its accounts need one.

- Added: an agent can clean up a person's dead application connections. `list_credentials` and
  `remove_credential` take a new type `app_connection`: the list shows the requester's own
  connections with their state in words, and a removal is accepted only for one that is of no use
  as it is (its sign-in expired, failed or was revoked, or was started at least an hour ago and
  never finished), only for the requester's own private account, and only in a turn that person
  started by writing in the conversation. A working connection is refused and stays its owner's
  to delete on their Connections page; a sign-in that may still be in progress and the account a
  Reconnect is replacing are left alone. Composio SDK mode; every chat system and harness. FEATURES.md "An agent
  cleaning up application connections".

- Added: Activity → Settings shows a red count when something needs you: on the top navigation's
  Settings item, on the menu's switch, conversation picker, Connections and Skills. It counts your
  own connections that need a new sign-in, the lapsed shared connections of conversations whose
  connections you may change, and skill requests waiting for your decision there.
- Changed: Activity → Settings is the one settings page. A switch at the top of its menu chooses
  **Your settings** or **Channel settings**; in channel settings you pick the conversation right
  under the switch, from a searchable list that shows each conversation's chat system and puts the
  ones needing attention first, and its sections (Skills, Connections, Email accounts, MCP servers, Variables,
  Models, Access, API tokens) appear in the same menu, the shared ones in the same places as your
  own. Channel settings opens your first conversation (your direct messages when you have them)
  straight away instead of a list of conversations, and reads only the conversation shown, so it
  loads faster. The separate Channels page is gone from the top navigation; its old links open the same
  conversation and section in Settings. Who may change what is unchanged.
- Changed: skills on Activity → Settings → Skills and on a conversation's Skills part are drawn
  like Settings → Connections: a grid of cards (initials, name, source and state, description)
  under the tabs "Active (N)" and "All (N)", with the search on the right. Each card has a switch
  that turns the skill on or off; Save skills keeps the changes as before. Always-on skills keep a
  locked switch. Who may change what is unchanged.
- Added: the Activity dashboard has a **Channels** page. Pick one of your conversations (your
  direct messages first) and set it up in one place: its skills, its connections (catalog
  connections, its own MCP servers, the shared app account, the Make toolbox, mailboxes), its
  default model and mode, who can use and manage it, its variables and its API tokens. Who may
  change what is unchanged; a part you may not change is shown with the reason.
- Changed: the Activity Channels page looks like Activity → Settings: the same grouped
  navigation, cards and rows. Its Connections part is now the conversation's own Composio account,
  one card per application with its logo as in Settings → Connections, with an application's
  accounts on its own page; the catalog's servers, the conversation's own MCP servers and the Make
  toolbox moved to a new MCP servers part, and its mailboxes to an Email accounts part. Old links
  open what they did; who may change what is unchanged.
- Changed: Activity → Settings is grouped. General and Voice calls, then "Your settings"
  (Connections, Email accounts, MCP servers, Variables, Skills, SSH keys: yours alone, in every
  conversation), then a link to Channels. Skills in Settings now holds only your own skills; a
  conversation's skills and API tokens moved to the Channels page. The separate Skills page is
  gone: its address and older links open the matching place.
- Added: on Slack, a thread the agent has finished working in shows 🟠 on its first message in
  place of the ▶️: it is waiting for you. The 🟠 goes when you send the next message (▶️ again),
  mark the thread Done (✅) or move it to Later (🕒), and comes back when you reopen or resume it.
  Only threads a person started get it, from their next finished turn on. While a background
  agent or job started in the thread is still working, the thread keeps the ▶️; the 🟠 follows
  when that work has reported back. Direct messages are marked like any other thread.
- Added: an administrator chooses the reactions Slack threads are marked with. Settings →
  Messages → Slack thread status reactions has a box for Working (▶️), Waiting for a person
  (🟠), Done (✅) and Later (🕒): type any emoji's Slack name, one of your workspace's custom
  emoji included, or leave a box blank for the built-in one. Working and Waiting markers already
  on threads change within a few minutes; a Done or Later marker changes when its thread next
  changes state. A mistyped emoji falls back to the built-in one. People still mark a thread
  Done with ✅.
- Fixed: on the Activity dashboard, a conversation's skills and API tokens could be read and
  changed by an approved person who had not joined it when it was a public Slack channel. They,
  like everything on the Channels page, now need the person to be a member of the conversation
  right now.
- Fixed: `/model <harness>` for a harness the conversation's Approved harnesses list leaves out
  answered "<Harness> has no license this conversation can use." It now gives the sentence every
  other door gives: the harness is not approved here, what is approved, and who can change it.
- Fixed: the HTTP run API's `resumeCommand` names the container the run's session is in. For a run
  started with a member's channel token it named the conversation's admin container, where that
  session does not exist ("No conversation found"); the run itself was in the project container.
  It now follows the token owner's current rank, as the run does.
- Fixed: `remove_credential` with type `api_token` or `skill_token` accepts the token's number
  sent as text. The tool's published arguments allow text for `id` (an SSH key's id is text), so
  Claude Code could send `"74"`, and the per-type check refused it ("expected number, received
  string. Nothing was changed."), every time: a person could not revoke their own token from chat
  on Claude Code, while the same request on Codex worked. `"74"` is now read as 74; anything that
  is not a whole number is still refused before the handler runs, in clearer words ("a token's id
  is its number from list_credentials").
- Fixed: after a restart, a slow recovery reply for one background job no longer delays
  monitoring the other running jobs. Container jobs that finished while the daemon was down keep
  their recorded success or failure instead of being reported as an unknown result.
- Fixed (audit): saving a changed new-channel, user DM or admin DM default under Conversations →
  Templates now records the template, changed field names and signed-in administrator. Restores
  are recorded too; unchanged or refused saves do not create a change event. Template values and
  credentials are never included in these events.
- Fixed (Slack): short answer text written immediately before a tool call is sent before its tool
  row, even when both callbacks arrive together or Slack requests are backlogged.
- Fixed: video analysis transcript timestamps follow the spoken words, correcting speech reported
  tens of seconds early after long silent gaps.
- Contributors: the test runner removes gateway containers a test run left behind under its
  scratch roots and fails the run naming them (`scripts/test-containers.mjs`); the session carry
  resolves the thread's previous side through the turn's own runtime resolver, so a test's fake
  runtime never starts a real container.
- Contributors: the older Activity page and the legacy automation board are frozen in
  `scripts/ui-legacy-baseline.json` (ten files, each naming the release page or view that replaced
  it). Editing one fails `npm run check:static` with a message pointing to its `ui/` replacement;
  build new dashboard behaviour there.

- Automations: `/automation` is now listed in `/help` and the manuals next to `/dashboard` and
  `/call`. Text after it that is not an automation's id (`/automation please`) answers how the
  command is used instead of "This automation no longer exists.". Over Google Chat Pub/Sub a
  reminder's Acknowledge card lists `Automation: /automation <id>` instead of a button that could
  not work. On the rebuilt Automations page, *Who gets pinged* offers the owner and a person chosen
  by name (no more typing a user id), and reminders and thread loops have their "Post a notice in
  the conversation when a run fails" switch back (a reminder's stays on); both Automations pages
  show the same words for these choices.

- Fixed: the voice-call panel of the older Activity page (served when no dashboard release is
  installed) no longer says the call is logged into "the Slack conversation" on Microsoft Teams and
  Google Chat: it says "the conversation the call is in", as the current dashboard does.
- Contributors: `test/xplat-channel-skill-scope.test.ts` covers the admin route that moves a skill
  into a Teams or Google Chat conversation's section (hostile ids refused, nothing stored) and
  checks that no voice-call text names a chat system; the kit browser test's polling checks wait
  for the polls they expect instead of counting after fixed sleeps, which failed under parallel
  load.
- Fixed: what a scheduled task posts besides its answer now lands in the task's own thread (its
  "Running" post, the day's thread or the configured thread), next to the answer: tables, charts
  and file snippets on Slack, and shared files (file controls on Microsoft Teams and Google Chat)
  on every chat system. They used to appear at the top level of the conversation. The same holds
  after someone answers the task's question form and for background agents the task starts. A
  task delivered straight to the conversation still posts them there. A background agent's shared
  file on Microsoft Teams and Google Chat now opens in the thread that launched it.
- Automations: a Microsoft Teams or Google Chat reminder with an Acknowledge card now shows the
  **⏰ Automation** button first in the card's row, as on Slack; its click opens a window or card
  only the clicker sees, and Acknowledge works exactly as before. The new typed command
  **`/automation`**, sent in the thread of an automation's post (or `/automation <id>` anywhere in
  the conversation), privately answers with the same 10-minute link on Slack, Teams and Google
  Chat, under the same checks. Google Chat over Pub/Sub, which has no buttons, lists
  `Automation: /automation <id>` under results, failure notices and reminders.

- Automations: the strip of recent runs now labels its two rows: *Run* is how the run went, and
  *Delivery* (*Sent* on the cards) is whether its result was posted. An automation's detail also
  shows a legend of the colours in its strip.

- Automations: the rebuilt Automations page (Activity, and the admin console with a dashboard
  release) now lets you choose where a failed run is announced, as the older page did: in the
  run's thread, as a new message, in an existing thread, in the owner's direct message, to a
  webhook or nowhere, and whom to ping. A saved webhook shows only its host. The admin console
  without a dashboard release now shows the red Automations badge too.

- Automations: every post an automation makes on Slack, Microsoft Teams and Google Chat now starts
  with a **⏰ Automation** button: a task's result, its failure notice and a reminder. A click
  privately sends a 10-minute link that opens that automation's **Settings** tab in the Activity
  dashboard. It is checked like Dashboard: the clicker must be allowed in the conversation, the
  automation must still be there, and host-access automations open for administrators only.
  **Automations** in the Activity top menu and in the admin sidebar now shows a red badge with
  the number of automations that need attention; it clears as soon as errors are acknowledged. On
  the Settings tab, "Only when it fails" is now "Only when the answer reports a problem", and a note
  explains that **When a run fails** covers runs that could not finish.
- Changed: the gateway starts faster after a restart or an update. Containers that kept running
  are swept side by side (up to 8 at a time) instead of one after another, and a sweep stops
  waiting as soon as the previous daemon's runs are gone instead of always waiting 5 seconds; a
  process that ignores the stop still gets the full 5 seconds and is then killed — now including
  one that had left its run's process group and session. The skills catalog reads several skill
  folders at once (about 3.8 s → 0.9 s for 600 unchanged skills). One journal line now says where
  the start went: `[boot] ready in 9.4s (modules 2.1s, …, containers 2.0s, chat 1.3s)`. The sweep
  helpers live in the channel image, so the update rebuilds it; a container still running from
  the old image keeps the fixed 5-second wait until it is recreated.
- Changed: the skill check of every conversation's folder at boot runs up to 8 folders at a time
  (never two conversations that share a folder) and asks the license, the chat operating manual's
  pages and its feature switches once per check instead of once per conversation and skill. What
  each folder ends up containing is unchanged, and the check still finishes before chat systems
  connect. Measured with 300 conversations: about 7.6-8.5 s → 1.4-2.7 s (60: about 1.5 s →
  0.3 s). The `[skills] catalog ready` line now ends with `N workspaces in X.Xs`.
- Changed: an update of a candidate whose exact commit already passed CI on GitHub runs
  `npm run check:static` and a boot smoke of the new version (a throwaway runtime root, a free
  loopback port, no chat transport, a stub container CLI) instead of the full test and browser
  suites. Any doubt about the CI (still running, failed, a job missing, rate limit, network error,
  a non-GitHub remote) runs the full suites as before; the proof is asked without credentials.
  Force the full suites with `npm run update -- --full-checks` or `"updateChecks": "full"` in
  `settings.json`; `--quick-checks --trust-candidate` skips the proof with a loud warning. The
  level and why are recorded as `checkLevel`/`checkLevelReason` in the update state, on
  `/api/health` and in the update log (docs/OPERATIONS.md).

- Automations: the settings page is reorganized around two plain questions. **Delivery** has
  three dropdowns side by side: where the result goes, whether the start is announced (the
  former "Silent start" checkbox) and who gets pinged — the whole conversation, the owner, a
  person or nobody. A new **When a run fails** section chooses where a failure is posted (the
  run's own thread, a new message, an existing thread, the owner's direct message, a webhook, or
  nowhere) and who is pinged about it. A failure webhook that cannot be reached posts the failure
  in the conversation instead, naming the webhook's host. People are chosen by name from a
  dropdown instead of typing a user ID, and an organization admin can change an automation's
  owner (it then runs as that person). The duplicate "On" checkbox is gone (the switch in the
  header remains) and the settings use the page's full width. The agent's `schedules` tool (`create`
  and `update`) accepts the same options. Existing automations keep their behavior: a
  failure still posts in the run's thread with no ping unless changed.

- Fixed: channel skills work in Microsoft Teams and Google Chat conversations: `skill` create
  there no longer answers "is not a channel id", and moving a skill into such a conversation's
  section and publishing it work as on Slack. A Teams or Google Chat section's repository folder is
  `channels/<prefix>.<base64url of the native id>/` (`docs/SKILLS.md`); Slack sections keep their
  folder. A voice call's briefing names the bound conversation's own chat system instead of Slack.
- Changed: the chat operating manual every turn reads matches 0.7.3 on Slack, Microsoft Teams and
  Google Chat: it describes the reply buttons (Files, Variables, Settings, Dashboard, Call and a
  button per named file) and `/dashboard` / `/call` on every chat system, the queued-message card's
  Added to queue / Steer / Cancel, approval links only where no clickable card is shown, an
  admin's safe restart without an approval card in any mode, each chat system's private forms for
  a personal Composio key and personal MCP servers, Slack Settings' current pages, and the admin
  dashboard's Chat operating manual section; Teams and Google Chat pages no longer carry Slack's
  wording.
- Added: skills written into the skill folders Codex loads from the conversation's container
  (`~/.codex/skills` of every Codex home, `~/.agents/skills`) are moved aside by each turn and
  announced the same way, so they no longer stay active outside the catalog; `from_displaced`
  imports them, from an admin's container only for an admin. The work folder's own `.codex/skills`,
  which Codex also loads, is moved aside like `.claude/skills`. A failed or timed-out move never
  deletes what it moved, and a conversation that can run Claude Code only is not swept. Claude
  Code loads no such HOME folder (`--setting-sources ""`), so `~/.claude/skills` is left alone.
- Added: a skill written straight into a conversation's skill folder no longer vanishes silently.
  The turn after it was moved aside says so ("`<name>` was saved straight into this conversation's
  skill folder, so it was never a real skill and has been moved aside…") and tells the agent, and
  `skill` action `create` takes `from_displaced: "<name>"` instead of `files` to save it to the
  catalog from the gateway's moved copy (this conversation's only; read without following any
  link, symbolic links and nested skill folders skipped and named; the usual scope rules). The same on every chat system and harness; skills still belong in
  the catalog, never on disk.
- Changed: every settings screen offers only what the gateway would accept from the person using
  it, on Slack, Microsoft Teams and Google Chat: Slack's Settings page and `/model`, the Teams and
  Google Chat settings card, the Teams `/model` card and the Google Chat `/model` dialog, the admin
  dashboard's conversation editor, the Activity thread Settings dialog and Activity Settings. A
  setting you cannot change shows its value and the reason; a stored value you could not choose
  again stays shown as current. Values the deployment does not allow are offered to nobody
  (skill model swap and the approved harnesses without Enterprise, a voice provider that is not
  set up, a Drive folder without Enterprise). The work folder, additional folders, Google Drive
  folder, VPN and agent profile are changed the same way from every screen and with `/workdir`,
  `/folders`, `/drive`, `/vpn`, `/agent-description`, `/agent-examples` and `/agent-hidden`. The
  lines below give each screen's details.
- Changed (admin dashboard): saving another *Default license* on the Settings form now asks first,
  "Change the default license?", with the number of threads that follow the default and move with
  their next message (*Change default* or Cancel, which saves nothing), and after the save the
  Save bar says how many moved ("✓ saved · 1 thread moves on its next message"). **Make default**
  on the admin Subscriptions page and on an administrator's Activity Subscriptions tab asks with
  the same count. A license the gateway would refuse as the default says why and nothing is
  saved.
- Changed: an HTTP run API turn in a Microsoft Teams or Google Chat conversation shows its
  progress like any turn there: a working message in the run's thread (with Google Chat's
  heartbeat or Teams' typing indicator) that the answer replaces, instead of only the kickoff and
  the answer. Slack's API runs, agent mail and recovered answers look exactly as before; for
  contributors, they now reach the chat system through its conversation surface
  (`deliveryIdentity()` and `deliverSaved()` are new surface methods).
- Changed: older gateway tool names no longer work. The 111 tool names merged in 0.7.3 are not
  translated any more: a call by one runs nothing and is answered with the tool, action and fields
  to use now ("`add_org_skills` is not a gateway tool any more (renamed in 0.7.3); nothing was
  run. Call `skill_grants` with action `add`, scope `organization`. …"), the same on Slack,
  Microsoft Teams and Google Chat and for Claude Code and Codex. Approval cards still waiting under
  an old name were migrated by the update to the new call, or closed when they could not be
  translated, and "approve forever" entries for old names were dropped (see "approval cards
  waiting under an older tool name" below). The manual's renamed-tools page shows what to call
  instead. Update custom skills or guide overrides that name an old tool. Every old name, by the
  tool to call now:
  - `change_setting`: `set_channel_admin_mode` (key `posture.mode`), `set_channel_bash` (key `posture.mode`), `set_channel_network` (key `posture.network`), `set_channel_auto_mode` (key `posture.auto`), `set_channel_skill_swap` (key `posture.skillSwap`), `set_channel_approved_harnesses` (key `policy.approvedHarnesses`), `set_channel_workdir` (key `workspace.workDir`), `clear_channel_workdir` (key `workspace.workDir`, value `none`), `add_channel_folder` (key `workspace.extraFolders`), `remove_channel_folder` (key `workspace.extraFolders`), `set_channel_drive_folder` (key `workspace.driveFolder`), `clear_channel_drive_folder` (key `workspace.driveFolder`, value `off`), `set_channel_vpn` (key `vpn.enabled`), `set_channel_agent_profile`, `set_my_reply_mentions` (key `personal.replyMentions`), `set_my_voice_auto_start` (key `personal.voiceAutoStart`), `set_my_composio_token` (key `personal.composioToken`), `clear_my_composio_token` (key `personal.composioToken`, an empty `value`)
  - `list_settings`: `get_channel_approved_harnesses`, `get_channel_workdir`, `list_channel_folders`, `get_channel_drive_folder`, `get_channel_vpn_status`
  - `skill_catalog`: `list_skills` (action `list`), `get_skill_info` (action `info`), `get_skill_file` (action `file`), `skill_usage_report` (action `usage`)
  - `skill_grants`: `show_channel_skills` (action `show`), `add_channel_skills` (action `add`, scope `channel`), `remove_channel_skills` (action `remove`, scope `channel`), `add_my_skills` (action `add`, scope `personal`), `remove_my_skills` (action `remove`, scope `personal`), `add_org_skills` (action `add`, scope `organization`), `remove_org_skills` (action `remove`, scope `organization`)
  - `skill`: `create_skill` (action `create`), `update_skill` (action `update`), `delete_skill` (action `delete`), `publish_skill` (action `publish`), `set_skill_scope` (action `set_scope`), `set_skill_governance` (action `set_governance`)
  - `skill_proposals`: `propose_skill_change` (action `propose`), `list_skill_proposals` (action `list`), `decide_skill_proposal` (action `decide`)
  - `skill_templates`: `list_skill_templates` (action `list`), `preview_skill_template` (action `preview`), `set_channel_skill_template` (action `apply`), `update_skill_template` (action `update`)
  - `skill_sources`: `list_skill_sources` (action `list`), `add_skill_source` (action `add`), `set_skill_source` (action `set`), `remove_skill_source` (action `remove`), `sync_skill_sources` (action `sync`), `set_skill_excluded` (action `exclude`)
  - `add_credential`: `create_api_token` (type `api_token`), `create_my_skill_token` (type `skill_token`), `add_my_ssh_key` (type `ssh_key`), `create_public_file_link` (type `public_link`), `set_secret` (type `secret`)
  - `list_credentials`: `list_api_tokens` (type `api_token`), `list_my_skill_tokens` (type `skill_token`), `list_my_ssh_keys` (type `ssh_key`), `list_public_file_links` (type `public_link`), `list_secrets` (type `secret`)
  - `remove_credential`: `revoke_api_token` (type `api_token`), `revoke_my_skill_token` (type `skill_token`), `remove_my_ssh_key` (type `ssh_key`), `revoke_public_file_link` (type `public_link`), `remove_secret` (type `secret`)
  - `change_credential`: `set_secret_mode` (type `secret`), `allow_secret_host` (type `secret`)
  - `channel_hosts`: `allow_channel_ssh_host` (action `allow_ssh`), `allow_channel_private_host` (action `allow_private`), `revoke_channel_private_host` (action `revoke_private`)
  - `channel_ssh`: `show_channel_ssh` (action `show`), `grant_channel_ssh` (action `grant`), `revoke_channel_ssh` (action `revoke`)
  - `schedules`: `create_schedule` (action `create`), `list_schedules` (action `list`), `get_schedule_runs` (action `runs`), `update_schedule` (action `update`), `delete_schedule` (action `delete`)
  - `code_channel`: `open_code_channel` (action `open`), `update_code_channel` (action `update`), `archive_code_channel` (action `archive`)
  - `channel_connections`: `list_available_mcps` (action `available`), `list_channel_mcps` (action `list`), `add_channel_mcps` (action `add`), `remove_channel_mcps` (action `remove`)
  - `gateway_guide`: `get_gateway_guide` (action `get`), `update_gateway_guide` (action `update`), `reset_gateway_guide` (action `reset`)
  - `gateway_license`: `get_license_status` (action `status`), `set_license_key` (action `set`), `clear_license_key` (action `clear`)
  - `conversation_history`: `slack_channel_history`, `slack_thread_replies`
  - `conversation_download_file`: `slack_download_file`
  - `share_file`: `slack_share_file`
  - `compose_reply`: `slack_compose_reply`
  - `post_table`: `slack_post_table`
  - `post_chart`: `slack_post_chart`
  - `upload_snippet`: `slack_upload_snippet`
  - `chat_list`: `slack_list_create` (action `create`), `slack_list_add_item` (action `add_item`), `slack_list_update_item` (action `update_item`), `slack_list_items` (action `items`), `slack_list_info` (action `info`)
  - `my_conversations`: `list_my_conversations` (action `list`), `read_my_conversation` (action `read`), `send_to_my_conversation` (action `send`), `mark_my_conversation_done` (action `done`)
- Added: saved texts that still name a retired tool are flagged, never changed. `gateway_guide`
  `get` marks an admin-saved manual page that names one as BROKEN (an agent following it gets an
  error) with the names and what to call now, and the gateway logs one `[guide]` line per such
  page at startup; saving a page with `gateway_guide` `update`, or a skill with `skill` `create`
  or `update`, answers with one more line naming the retired tools in it (the text is saved as
  given). `node scripts/retired-tool-names.mjs` (`--json` for machines) lists, read-only, every
  admin-saved manual page and catalog skill of the install that names a retired tool: "A call by
  an older name fails now: update them." The same on every chat system and for both harnesses.
- Changed: gateway tool descriptions no longer end with a `Replaces: <older names>` line; the
  manual's renamed-tools page and the refusal of an old name say what to call now, and the server
  instructions point to that page. Contributors: `test/gateway-tool-counts.test.ts` records how
  many gateway tools each kind of caller is offered on each chat system as a budget.
- Changed: approval cards waiting under an older tool name are carried over by the update
  (migration 71). A pending card is changed to the call the old name stands for now, with the
  same arguments, the same requester, the same approver tier and the same card in the
  conversation, and approving it applies the new call with every check a click makes today
  (`add_org_skills` becomes `skill_grants` with action `add` and scope `organization`;
  `add_channel_folder` becomes `change_setting` with the value `add <path> ro` or `add <path> rw`).
  Two kinds of card cannot be carried over without reading the conversation, a card to leave Admin
  mode and one to turn the shell on, and neither can a card whose call is already waiting on another
  card: they are closed, and a click on one answers "This request was made with a tool name
  retired in 0.7.3 and decides nothing any more. Ask the agent again." (on Slack under "Closed by
  the update"). A conversation's "approve forever" entries for older gateway tools
  (`mcp__gateway__<older name>`) are removed, never carried over. Cards already approved, denied
  or failed stay as they were decided. The same on Slack, Microsoft Teams and Google Chat, for
  cards requested by Claude Code or Codex. A card or grant the previous version saves between the
  update's provisioning step and its restart is migrated at the first boot of the new version; a
  carried-over card clicked on the previous version in that window fails, so ask again after the
  restart.
- Changed: the agent reads and changes a conversation's work folder, additional folders, Google
  Drive folder, VPN and agent directory profile with `list_settings` and `change_setting` (keys
  `workspace.workDir`, `workspace.extraFolders`, `workspace.driveFolder`, `vpn.enabled`,
  `directory.description`, `directory.examples`, `directory.hidden`), on every chat system and for
  Claude Code and Codex. They replace twelve tools (`get_channel_workdir`, `set_channel_workdir`,
  `clear_channel_workdir`, `list_channel_folders`, `add_channel_folder`, `remove_channel_folder`,
  `get_channel_drive_folder`, `set_channel_drive_folder`, `clear_channel_drive_folder`,
  `get_channel_vpn_status`, `set_channel_vpn`, `set_channel_agent_profile`), whose names are refused (see above); an approval card saved under
  `add_channel_folder` is carried over (see above). Who may change what is
  unchanged: the folders and the Drive folder are an organization admin's, the VPN and the agent
  profile whoever manages the conversation; adding a folder or widening one to read-write asks
  for an organization admin's approval card again, and the answers keep the older tools' words.
  Two behaviour changes: these settings now change only from a turn a person started (a schedule,
  background work or a loop is refused, while `sync_channel_drive` still runs from a schedule; a
  voice call or a request through your direct message changes none of them and posts no card),
  and an SSH session's `list_settings` now also reads the work folder, the additional folders, the
  Drive folder with its last sync and, with access, the VPN status, and says changes come from a
  chat turn or Settings. Update custom skills, schedules or guide overrides that name the old
  tools or change these settings from a schedule.
- Changed: a channel's raw network destinations and its SSH access are two tools with an
  `action`, on every chat system: `channel_hosts` (`allow_ssh`, `allow_private`,
  `revoke_private`) replaces `allow_channel_ssh_host`, `allow_channel_private_host` and
  `revoke_channel_private_host`; `channel_ssh` (`show`, `grant`, `revoke`) replaces
  `show_channel_ssh`, `grant_channel_ssh` and `revoke_channel_ssh`. The older names are refused
  (see above); an approval card saved under one before the upgrade is carried over (see above). Who may
  do what, the cards and their tiers are unchanged. The egress proxy's refusal of an unapproved
  private destination and `cg-egress-connect`'s hint now name the new tool. Update custom skills
  or guide overrides that name the old tools.
- Changed: a conversation's MCP connection tools are one tool, `channel_connections`, with an
  `action` (`available`, `list`, `add`, `remove`) and the same `names` field, replacing
  `list_available_mcps`, `list_channel_mcps`, `add_channel_mcps` and `remove_channel_mcps`, on
  every chat system. Adding and removing stay the channel's managers' (or an admin's), offered
  only to them. The older names are refused (see above). Update custom skills or guide overrides
  that name them.
- Changed: the gateway-usage guide and the product license tools are two tools with an `action`,
  on every chat system: `gateway_guide` (`get`, `update`, `reset`) replaces `get_gateway_guide`,
  `update_gateway_guide` and `reset_gateway_guide`, and its description calls the guide the chat
  operating manual of each chat system rather than Slack's; `gateway_license` (`status`, `set`,
  `clear`) replaces `get_license_status`, `set_license_key` and `clear_license_key`. Reading is
  everyone's; changing either is an admin's, offered only to admins. Updating a guide file still
  waits for an admin's card; the rest stays automatic, and the license key is never echoed. The
  older names are refused (see above); a guide update card saved under the old name before the
  upgrade is carried over (see above). Update custom skills or guide overrides that name them.
- Added: Admin → Settings → Chat operating manual lists every admin-saved page of the chat
  operating manual with its state (Current, Older than shipped, Same as shipped, New page,
  Unknown) and dates, and the stale count in its heading; Compare shows the difference against
  the shipped page (and what shipped changed since, when known), Keep mine marks a page reviewed,
  and Reset to shipped deletes one page, each asked first and audited (`gateway_guide_kept`,
  `gateway_guide_reset`; file and admin, never content). Admin API: `GET /api/gateway-guide`,
  `GET /api/gateway-guide/compare`, `POST /api/gateway-guide/keep` and `…/reset`. The section is
  not part of the settings form: the global Save is unchanged.
  Both show in the Audit page's default view, as "Chat operating manual page kept" and "Chat
  operating manual page reset".
- Changed: when the agent's `change_setting` refuses a conversation's setting, it says what every
  other door says (the conversation's Settings, the typed commands, the Activity dialog), for
  example "Only an organization admin can change that in this older direct message." or "Only
  organization admins change a shared conversation's mode, Auto and Lean.", instead of "Only admins
  can run `change_setting` for …" or "Only this channel's managers (or an admin) can …". Who may
  ask is unchanged; `list_settings` gives the same reasons.
- Changed: skill model swap in a direct message follows the VPN's rule. Its owner changes it when
  the direct message's stored manager rule admits them ("members", as every direct message created
  today stores, or a named list holding them); in an older one, or one storing "admins", only an
  organization admin does, on every door. An organization admin may now change it in anybody's
  direct message. A channel's managers keep it.
- Added: admins are warned when a saved page of the chat operating manual hides a newer shipped
  one. Each admin-saved page records the shipped page it was based on (pages saved earlier are
  matched once against the gateway's git history, else by file dates); `gateway_guide` `get`
  flags a saved page that is older than the shipped page, the gateway logs one `[guide]` line per
  such page at startup, the new action `compare` (anyone) shows the difference against the
  shipped page or what shipped changed since the saved page's base, and the new action `keep`
  (admins, automatic) marks a saved page as reviewed. Nothing is reset automatically; the same on
  Slack, Microsoft Teams and Google Chat and for Claude Code and Codex.
- Changed: the gateway tools every chat system shares name the conversation's own chat system,
  not Slack, in their descriptions and answers (approval requests and permission prompts, the
  progress plan, background job labels, the update and restart approvals, the pasted-secret
  warning, where email accounts are connected), and the server instructions say "chat posting".
  `report_progress` now answers `Foreground progress plan accepted.`. Tools, fields and gates are
  unchanged. Contributors: `src/mcp/tools/slack-native.js` is now `src/mcp/tools/chat-replies.ts`.
- Changed: the four tools that work with a person's own conversations are one tool,
  `my_conversations`, with an `action` (`list`, `read`, `send`, `done`) and the same fields,
  replacing `list_my_conversations`, `read_my_conversation`, `send_to_my_conversation` and
  `mark_my_conversation_done`, on every chat system and both harnesses. Reach, identity checks and
  "no card: the person's message is the approval" are unchanged; the server instructions and agent
  mail's description now route a direct message's "ask #sales …" to `my_conversations` with action
  `send`. The older names are refused (see above). Update custom skills or guide overrides that
  name them.
- Changed: Slack's five List tools are one tool, `chat_list`, with an `action` (`create`,
  `add_item`, `update_item`, `items`, `info`) and the same fields, replacing `slack_list_create`,
  `slack_list_add_item`, `slack_list_update_item`, `slack_list_items` and `slack_list_info`. It
  works only on Lists of the current conversation, as before, and is offered wherever the chat
  system declares native Lists (today Slack; Microsoft Teams and Google Chat answer with a table).
  The older names are refused (see above). Update custom skills or guide overrides that name them.
- Changed: Slack's native table, chart, file snippet and composed-reply tools are renamed:
  `post_table`, `post_chart`, `upload_snippet` and `compose_reply` replace `slack_post_table`,
  `slack_post_chart`, `slack_upload_snippet` and `slack_compose_reply`, with the same fields and
  limits. They are offered wherever the chat system declares the native capability (today Slack;
  Microsoft Teams and Google Chat keep answering a table in Markdown and no longer ship the
  composed-replies manual page). The older names are refused (see above). Update custom skills
  or guide overrides that name the old tools.
- Changed: schedules and code channels are two tools with an `action`: `schedules` (`create`,
  `list`, `runs`, `update`, `delete`) replaces `create_schedule`, `list_schedules`,
  `get_schedule_runs`, `update_schedule` and `delete_schedule`, on every chat system;
  `code_channel` (`open`, `update`, `archive`) replaces `open_code_channel`,
  `update_code_channel` and `archive_code_channel` on Slack and on Google Chat (code spaces).
  The older names are refused (see above); an approval card saved under one before the upgrade (a
  sudo schedule, a code channel to open or archive) is carried over (see above). Who may do what, the
  cards and their tiers are unchanged. A schedule's `notify_user` now asks for the person's member
  id on the conversation's own chat system, not a Slack user id. Update custom skills or guide
  overrides that name the old tools.
- Changed: the agent reads its work folder and additional folders with its own file tools
  (Claude Code's Read/Glob/Grep, Codex's read commands in its read-only sandbox), in Read-only
  mode too, and is no longer offered the gateway's `workspace_list`, `workspace_read` and
  `workspace_search`, on every chat system. Those three stay for a harness that declares it has no
  file tools of its own (the new required engine fact `nativeFileRead`). Update a custom skill or
  guide override that tells the agent to call them.
- Changed: JSON and manifests arrive as copyable code blocks. The shipped manual tells the agent
  to put a requested JSON or YAML document or manifest directly in the reply as a complete fenced
  code block with its language tag, not an attachment, file link or uploaded snippet, unless the
  person asked for a file or another format; a request for a form still gets a question form card
  where the chat system has one. The same on Slack, Microsoft Teams and Google Chat and for Claude
  Code and Codex. A gateway whose admin saved an override of the manual's `SKILL.md` keeps that
  override until it is reset (`reset_gateway_guide`).
- Fixed (Microsoft Teams, Google Chat): the private settings page opened from *Open private
  settings* saves and removes variables and connections from a real browser again. Every press
  was refused ("Private settings unavailable") because the page asked the browser to send no
  referrer, which also hides the page's own origin from the server; the page now keeps the
  referrer to the gateway itself. The page still opens once, and a post from another site is
  still refused.
- Fixed (Slack): a streamed answer longer than one Slack message that is cut inside a code block
  keeps its code block. The part posted below the streamed message now reopens the block with the
  same fence and language tag (the line the cut fell in continues there), so its code no longer
  reads as prose and the block's closing fence no longer opens a stray code block running to the
  end. A reopened ~~~ block, including one holding a ``` block, is posted as one Slack code block.
  The same for Claude Code and Codex; the length at which the stream stops is unchanged.
- Fixed (Slack): a long answer posted below a streamed message keeps its code block in every
  message. Slack cuts a posted text longer than about 4,000 characters into several messages
  without regard for code fences, so the later pieces showed JSON as plain text. Posted answers
  are now sent in messages of at most 3,800 characters, each closing and reopening the code
  block itself.
- Changed: Teams and Google Chat queued-message cards gain Added to queue and use Slack's wording.
  A message sent to a busy thread shows the same card on Slack, Microsoft Teams and Google Chat
  ("⏳ Your message is queued (position N).", Added to queue, Steer Conversation, Cancel Request);
  Added to queue closes the card without touching the queue. An admin may answer another
  person's card only while a member of the conversation. On Google Chat over Pub/Sub the sender
  gets Steer and Cancel as private single-use links. Steer keeps each chat system's order: on
  Slack it moves the message ahead of other people's queued messages, on Teams and Google Chat
  it waits behind them.
- Changed: a queued message's **Steer** and **Added to queue** answered from the admin Approvals
  page or a private link now work while the chat system is disconnected, like Cancel (the message
  is already queued, so nothing re-enters the message pipeline). A busy-thread choice left from
  before 0.7.0 (asked first, its message never ran) answers that it expired and is dropped
  instead of running the stored message; the Approvals page no longer lists it. For
  contributors: the admin approvals and `/approve` routes no longer import Slack's message
  pipeline, and the pipeline's ask-first steer and choice re-entry are gone.
- Changed: **Make default** on the admin Settings → Licenses card asks with the number of
  existing threads that move, in the same words as the Subscriptions page ("1 existing thread
  that follows the default starts a fresh session on it with its next message, …"). A license
  the gateway would refuse says why and nothing changes; a second click while it asks is ignored.
- Added: on Google Chat connected over Pub/Sub, where Google delivers no button clicks,
  `ask_questions` now works: the thread gets a short notice and the requester gets two private
  links by direct message, one opening the form in a browser and one cancelling it. The
  "ask before switching harness" choice is asked the same way there instead of switching
  silently. Each link is signed, works once, expires after 30 minutes and is decided as the
  person it was sent to, with their access checked again (a harness choice's links expire with
  the choice, after 15 minutes). With browser links turned off (`approvalLinks` = off) the
  harness choice keeps switching automatically there, and `ask_questions` and its manual page
  are not offered on that connection.
- Added: `/vpn [on|off]`, in every chat system: shows a conversation's prepared VPN with its
  status, or turns it on or off through the settings layer (the same control, checks and audit
  events as the VPN buttons). Whoever manages the conversation changes it, in a direct message its
  owner; it is refused with the reason while Network is off, channel secrets are missing or the
  service is changing state, and a conversation without a prepared VPN has no such setting. The
  agent's `list_settings` and `change_setting` show and change it as `vpn.enabled`; the VPN
  buttons and tools are unchanged. As with them, a direct message's owner changes its VPN only when its
  stored manager rule admits them ("members", as every direct message created today stores, or a
  named list holding them); in one created before conversations recorded who may manage them only
  an organization admin does, and its owner is told "Only an organization admin can change that in
  this older direct message." One storing "admins" (for example an older one saved from the admin
  dashboard) or a named list without its owner is an organization admin's too. A workflow or
  custom skill that sends a message starting with `/vpn` now runs the command instead of reaching
  the agent.
- Added: six typed commands, in every chat system: `/workdir [path|none]` (the conversation's work
  folder), `/folders [add <path> [ro|rw]|remove <path>|none]` (its additional folders),
  `/drive [link|off]` (its Google Drive folder), and `/agent-description <text>`,
  `/agent-examples <one; two; three>` and `/agent-hidden [on|off]` (how its agent is described in
  the agent directory). With no value each shows the setting. The folders and the Drive folder
  are an organization admin's, the directory profile whoever manages the conversation; the checks
  on a folder are the same as the agent's tools and the admin dashboard apply, and linking a Drive
  folder still needs Enterprise. The agent's `list_settings` and `change_setting` now show and
  change them too (keys `workspace.workDir`, `workspace.extraFolders`, `workspace.driveFolder`,
  `directory.description`, `directory.examples`, `directory.hidden`); adding a folder or widening
  one to read-write that way asks for an organization admin's approval card. A workflow or custom skill that sends a message starting with one of these six
  words as a slash command now runs the command instead of reaching the agent.
- Changed: on Slack, the shared typed commands (`/loop`, `/harnesses`, `/model`, the six above and
  the others of `/help`) read what follows the command as typed, runs of spaces and line breaks
  included, as Microsoft Teams and Google Chat already did; Slack's own commands (`/fork`, `/sudo`,
  `/resume` and the rest) read their text as before.
- Changed: the agent creates, lists and revokes a person's own HTTP run API tokens, skill
  catalog tokens and SSH keys with three tools: `add_credential`, `list_credentials` and
  `remove_credential`, each with a `type` (`api_token`, `skill_token`, `ssh_key`);
  `list_credentials` without a type lists all three. They replace nine tools (`create_api_token`,
  `list_api_tokens`, `revoke_api_token`, `create_my_skill_token`, `list_my_skill_tokens`,
  `revoke_my_skill_token`, `add_my_ssh_key`, `list_my_ssh_keys`, `remove_my_ssh_key`), whose names are refused (see above). Who may do what, the one-time display of a new
  token, the thread notice and the refusals are unchanged; the answers and the notice now name
  `remove_credential`. Update custom skills or guide overrides that name the old tools.
- Changed: public file links and environment secrets are types of the credential tools:
  `add_credential`, `list_credentials` and `remove_credential` with type `public_link` or
  `secret`, and a new `change_credential` (type `secret`) chooses hidden or readable (`mode`) or
  approves a server (`allow_host`), one change per call. They replace eight tools
  (`create_public_file_link`, `list_public_file_links`, `revoke_public_file_link`, `list_secrets`,
  `set_secret`, `remove_secret`, `set_secret_mode`, `allow_secret_host`), whose names are refused (see above). Approval cards, who may do what and the answers are unchanged; a
  secret's value is never shown, saved or logged. Update custom skills or guide overrides that name the old tools.
- Changed: reading a conversation's history, fetching a file posted earlier and sending a
  workspace file are the same three tools on Slack, Microsoft Teams and Google Chat:
  `conversation_history`, `conversation_download_file` and `share_file`. On Slack they replace
  `slack_channel_history`, `slack_thread_replies`, `slack_download_file` and `slack_share_file`,
  whose names are refused (see above); the bot token, the scope to the current
  conversation, the limits and the upload into the thread are unchanged, and the requester's
  access to the conversation is now re-checked before each read or share, as on Teams and Google
  Chat. Update custom skills or guide overrides that name the old tools.
  Chat. Update custom skills or guide overrides that name the old tools before 0.7.4.
- Fixed: a Slack card's dialog (an approval's **Comment**) left open across a gateway restart
  decides again, as the comment modal of older cards always did, instead of answering "This dialog
  expired". The dialog carries where it was opened from, sealed with the gateway's card key; it is
  honoured only for the person it was opened for and for one hour, and the request, the comment and
  the person's authority are checked as before. A request already decided (or lost with the
  restart) now says so in the dialog.
- Changed: Slack's approval card is drawn from the same definition as on Teams and Google Chat. It
  says the same things (its title is now a header line), its buttons and refusals behave as before,
  and **Comment** opens a dialog showing the request. Cards posted before the update keep working.
  On Microsoft Teams and Google Chat an approval card now follows Slack's rules: an organization
  admin decides it in a conversation restricted to named members that does not name them, and a
  durable card whose message was never recorded (a restart between posting and saving it) is
  decided from its own conversation.
- Changed: Microsoft Teams and Google Chat approval cards name the person who asked, say who may
  approve ("Only a gateway admin can approve this; …"), and offer one button per scope (**Approve
  once**, **Approve for this thread**, **Approve forever** where allowed) plus **Deny**, as on Slack:
  the Teams scope dropdown is gone. Plan and action sign-offs keep their own button words and
  **Comment** (the comment box says only Comment sends it); permission cards no longer carry a
  comment box. The decided card names who decided by name and, on Google Chat, is no longer replaced
  by "Approval recorded". Cards posted before the update keep working. The card is now defined once
  for every chat system.
- Changed: Slack reminders that ask for an acknowledgement carry an **Acknowledge** button, as on
  Teams and Google Chat, under the reminder's usual line (its @channel or @person ping and the
  author's mentions stay live); the ✅ reaction keeps working. A background job's started notice and a
  reminder's cards are now defined once and drawn by each chat system, so on Teams and Google Chat
  they show a title line above the body.
- Changed: the "ask before switching harness" card (Settings → *How a failover happens* = Ask) is
  one card on Slack, Microsoft Teams and Google Chat: the same title ("⚠️ Nothing ran for your
  message"), sentence and two buttons, one waiting record and one decision. On Slack the buttons
  now go through the shared card action router; after a click the card keeps a one-line outcome
  ("↪️ Switching this thread to Claude…") instead of disappearing, and a second click while the
  first is being handled is told privately to try again. Who may answer (the sender, or a current
  admin who is a member the conversation admits), the per-thread pin on *Switch* and the restart
  rules are unchanged. Slack cards posted before the update keep working until they expire
  (15 minutes). An admin's answer is now audited as `run_choice_switch` (with `admin`) on Slack too.
- Changed: on Slack, a background job's **Check status** button is answered by the shared card
  action router, so its status reads as on Teams and Google Chat, carries a **Refresh** button
  while the job runs, and a person the conversation does not admit is told so privately. Every
  neutral card button and dialog on Slack now goes through one handler (`src/slack/ui-actions.ts`).
- Changed: the agent changes a person's own reply mentions, voice auto-start and personal
  Composio key with `change_setting` (keys `personal.replyMentions`, `personal.voiceAutoStart`,
  `personal.composioToken`; an empty value removes the key). They replace four tools
  (`set_my_reply_mentions`, `set_my_voice_auto_start`, `set_my_composio_token`,
  `clear_my_composio_token`), whose names are refused (see above). The
  answers, who may change what and the audit events are unchanged: a key is saved only in the
  person's own direct message, is never said back, and every answer to a pasted key reminds the
  person to delete that message (now worded for every chat system, no longer "Slack message"); an
  API run or another conversation's agent is refused. Update custom skills or guide
  overrides that name the old tools.
- Changed: the agent's skill authoring, proposal, template and source tools are four tools with
  an `action`: `skill` (`create`, `update`, `delete`, `publish`, `set_scope`, `set_governance`),
  `skill_proposals` (`propose`, `list`, `decide`), `skill_templates` (`list`, `preview`, `apply`,
  `update`) and `skill_sources` (`list`, `add`, `set`, `remove`, `sync`, `exclude`; admins only).
  They replace nineteen tools (`create_skill`, `update_skill`, `delete_skill`, `publish_skill`,
  `set_skill_scope`, `set_skill_governance`, `propose_skill_change`, `list_skill_proposals`,
  `decide_skill_proposal`, `list_skill_templates`, `preview_skill_template`,
  `set_channel_skill_template`, `update_skill_template`, `list_skill_sources`,
  `add_skill_source`, `set_skill_source`, `remove_skill_source`, `sync_skill_sources`,
  `set_skill_excluded`), whose names and saved approval cards are refused (see above). Who may do
  what and which calls ask for an admin's approval are unchanged; the token given when adding a
  peer gateway source is still never saved with the card. Update custom skills or guide overrides that name the old tools.
- Changed: the agent's skill tools are two tools with an `action`. `skill_grants` shows what is
  active here (`show`) and adds or removes skills (`add` / `remove`) for this conversation, for
  yourself or, for admins, organization-wide (`scope`); `skill_catalog` searches the catalog, shows
  a skill or one of its files, and reports skill usage. They replace eleven tools
  (`show_channel_skills`, `add_channel_skills`, `remove_channel_skills`, `add_my_skills`,
  `remove_my_skills`, `add_org_skills`, `remove_org_skills`, `list_skills`, `get_skill_info`,
  `get_skill_file`, `skill_usage_report`), whose names are refused (see above); approval cards saved under them are carried over (see above). Who may do what is unchanged: an organization grant is an admin's and
  adding one still asks for an admin's approval; a member is no longer offered the organization
  scope. Update custom skills or guide overrides that name the old tools.
- Changed: the agent changes a conversation's mode, Auto, network switch, skill model swapping and
  approved harnesses with `change_setting` (keys `posture.mode`, `posture.auto`,
  `posture.network`, `posture.skillSwap`, `policy.approvedHarnesses`), and `list_settings` now
  shows them under "Settings of this conversation", with what the requester may choose and, for an
  organization admin, every harness and license that can be approved. They replace seven tools
  (`set_channel_admin_mode`, `set_channel_bash`, `set_channel_network`, `set_channel_auto_mode`,
  `set_channel_skill_swap`, `set_channel_approved_harnesses`, `get_channel_approved_harnesses`),
  whose names are refused (see above); approval cards saved under them are carried over, but for a card to leave Admin mode or to turn the shell on (see above). Who may change what is unchanged (an organization admin for the mode, Auto, network and
  approved harnesses, which still need Enterprise; a channel manager for skill model swapping),
  entering or leaving Admin mode still asks for an organization admin's approval card, and every
  change is audited as before. Asking for the mode a conversation already has now changes nothing
  and posts no card (the older admin-mode tool posted one). Lean stays out of the agent's reach.
  In an SSH session `list_settings` still reads the conversation's approved harnesses, as
  `get_channel_approved_harnesses` did; nothing is changed over SSH.
  Update custom skills or guide overrides that name the old tools.
- Security: an automation failure webhook the agent sets needs a person's approval. The daemon
  posts an automation's failures to its webhook from outside the conversation's egress proxy, so
  through the `schedules` tool a URL the automation does not already hold (`failure_webhook` on
  `create` or `update`) is now saved only after a durable approval card that a member with write
  access clicks (the tier that approves a new public SSH destination with `channel_hosts`). The
  card names the automation and shows the webhook's scheme, host and path; a query string or
  sign-in details are said to exist and are not shown. Before, a prompt-injected agent in a
  conversation whose network switch was off could save any public URL and receive text of its
  choosing there on every failure. Ordinary schedules, failure delivery to a thread, a direct
  message or nowhere, the same URL again, switching away from the webhook, and the Automations
  page and admin console stay as they were. See the upgrade note on reviewing existing webhooks.
- Security: adding or removing an Activity passkey needs the **Manage passkeys** page itself and
  a recent sign-in. The page carries its own token (never handed to dashboard pages or any JSON
  answer, and served only to a real page navigation), and a session older than 10 minutes first
  confirms one of the person's existing passkeys. Every passkey added or removed sends the owner a
  chat message on their own chat system (Slack, Microsoft Teams or Google Chat). Before, the
  session's csrf, which every dashboard page holds, was enough to enrol a passkey and with it a
  thirty-day session.
- Security: the dashboards are served from commits, never from the checkout's working tree. The
  admin dashboard, the Activity layout and the Calls view are read from verified Git objects of
  the commit the gateway booted from, or of a commit a dashboard-only update pinned and verified;
  a rewritten object, a symlink or an executable file is refused. In a channel whose work folder
  is the gateway's checkout, a turn could edit `public/app.js` and the next admin page load
  served it. Sign-in pages and scripts always come from the boot commit, only fonts and images
  are still read from `public/` (never through a symlink), and `/ui/` is reserved. A landing or
  an uncommitted edit now shows only after a dashboard-only update or a restart; the updater
  ships it from the commit the gateway serves, also when the checkout is already current, and
  records why when it takes the full path instead (`dashboardSkipReason`). Authenticated health
  gains `dashboard` (`session`, `anchor`, and `refused`/`error` for a refused pin), open tabs
  keep their module versions for the last four served commits across a restart, and
  `public/admin-teams-doctor.js` now ships on the dashboard path.
- Added: *Start on voice clips in agent threads* works on Microsoft Teams and Google Chat too,
  with Claude Code and Codex: a voice clip you reply with in a thread where the agent answered
  last starts it without a mention. On Teams it needs the app's channel-message permission (the
  all-message setup) and works in channel threads; on Google Chat it needs the Workspace Events
  setup and works in space threads. Never on top-level messages, in direct messages, when the
  clip mentions someone (another app included), for a video, after another agent spoke, or for someone who may not talk there (on
  Teams and Google Chat such a clip is not answered at all). The Activity setting says where it
  works. Slack is unchanged.
- Added: the versioned dashboard release store. A commit's `public/ui` folder is validated as one
  release (manifest, file hashes, imports that stay inside the release, reserved names, known
  feature gates, UTF-8, 4 MiB) and served at `/ui/<revision>/` with immutable headers, no
  redirect and a 404 for anything else. Authenticated health gains `uiView` (`revision`, `api`,
  `epoch`, or `refused`/`error`). The dashboard-only updater ships release files, their typed
  sources, page declarations and their browser tests, refuses a lower security epoch, and
  verifies every published file by fetching it back; `scripts/check-ui-only.mjs <base>` tells
  whether a commit qualifies. No pages ship yet.
- Added: the Activity dashboard mounts pages of the versioned release. A path a release page
  claims opens the Activity shell (an exact path-scoped policy, no nonce, Trusted Types, one
  module from `/ui/<revision>/`) when the person is admitted to it, re-checked on every load;
  every other view is still the server's own page, with the same navigation, and an unknown or
  reserved path is a 404. `GET /activity/<session>/api/boot` returns the page's facts. Authorized
  JSON answers of the Activity and admin APIs carry `X-CG-UI`, `X-CG-API` and `X-CG-UI-Epoch`,
  their live streams send a `release` event, and a tab on a release revoked by a raised security
  epoch gets 409 `ui_reload_required` and `reload-required` on its stream. The admin dashboard's
  import map gains the `cg-ui/` prefix. The Activity theme and layout moved into the release
  (`public/ui/activity/theme.css` and `layout.css`). Needs the full update once; no page ships
  yet, so nothing visible changes.
- Changed: the admin dashboard routes from the release manifest. The server serves the signed-in
  admin shell for any view-shaped path (a lowercase first segment and no dot, outside `/api`,
  `/ui`, `/activity/…`, `/f`, `/approve`, `/file-…`, `/conversation-settings`, `/resume` and the
  sign-in paths), so an admin page a dashboard release adds opens from its own URL, is listed in
  the navigation and is mounted by the release's kit, with no server change. An address no page
  claims now shows a "Page not found" page instead of a bare 404. A release whose admin page claims
  a path the shell does not answer (another router's, a sign-in path, a digit first) is refused.
  When the request's Host is the configured `publicUrl`'s, the shell's `script-src` names the
  gateway's exact admin modules and the served release's path instead of the whole origin, so a
  same-origin script such as a public file link cannot run in it; any other Host (a reverse proxy
  that rewrites it to a loopback address, say) keeps `'self'`. `public/admin-routes.js` now ships on the dashboard-only path. A release's
  computed `import()` is accepted in the kit's loader (`kit/modules.js`) alone, and a template
  literal counts as computed in both the build check and the release validator. Needs the full
  update once.
- Dependencies: `@slack/bolt` 5.1.0 → 5.2.0, `@simplewebauthn/server` 14.0.3 → 14.1.0 (passkey
  checks now refuse a malformed expected origin or RP ID; the gateway passes the URL-normalized
  ones), `mcp-remote` 0.17.2 → 0.17.4 (also the runtime image pin, so the image is rebuilt on
  update), the `qs` override (kept to patch the copy Express and `mcp-remote` pull in) 6.16.1 →
  6.17.1, and `@types/node` 24.19.2 → 24.19.4. TypeScript stays at 5.9.3 (docs/COMPATIBILITY.md
  says why). The documentation site moves to `astro` 7.4.14 and `@astrojs/starlight` 0.42.11.
  `npm audit` reports no vulnerabilities in either.
- Channel image: Claude Code 2.1.318 → 2.1.337 (equal to the host again), Codex 0.170.0 →
  0.174.0, Vercel CLI 65.12.0 → 68.6.0, Supabase CLI 2.122.1 → 3.5.0, Playwright 1.65.0 → 1.65.2
  (Chromium 159), agent-browser 0.41.2 → 0.45.0, `opencv-python-headless` 4.13.0.92 → 5.1.0.95
  and `perplexity-web-mcp-cli` 0.16.1 → 0.17.1, with no source change: the egress swap, the
  placeholder shapes and where each CLI keeps its login are unchanged (docs/COMPATIBILITY.md
  records each check). The manual tells the agent that Supabase CLI 3 needs `--remote` for the
  linked project and `--yes`, after the person's go-ahead, for a change to a hosted project. A new
  smoke test runs the video analyzer on a synthetic clip wherever `python3` has `cv2`.
- Contributors: what a new default license would move can be counted before anyone confirms:
  `previewDefaultLicense` in `src/gateway/default-license.ts`, served at
  `GET /api/engine-licenses/:id/default-preview` and, for an organization-admin Activity owner,
  `GET /activity/:id/api/subscriptions/:engine/default-preview`. It writes and logs nothing, and
  the move reads the same threads (`threadsToFollow`) inside its own transaction, so the count
  and the move agree. The Settings save and every Make default ask with it (see the Changed line
  above).
- Contributors: a Codex provider license (`codex-api`, `-aws`, `-gcp`, `-azure`) now takes the
  Codex connection-selection shape (`mcpSelection: "inventory"`, inherited) like every other Codex
  license, instead of Claude's. No stored selection is converted and nothing a conversation reaches
  changes: such a license opens no catalog connection, and no store asks it for its shape. MCP
  discovery picks the lister by the engine's harness, and an id with no harness now has no listing
  ("<id>: this engine has no MCP listing.") instead of running `claude mcp list`; every shipped
  engine already asks by its harness id, so no listing changes.
- Chat and agent texts that list harnesses name the ones this gateway offers, by their labels:
  the Harness setting's description, the `list_settings` and `change_setting` descriptions and the
  GPT-Live voice's settings rule name Antigravity beside Claude Code and Codex once an
  Antigravity license is added and switched on, and Slack's `/compact` help line and the Teams and Google Chat
  `/context` answer split the harnesses by their adapters' `supports.compact` ("(Claude Code;
  Codex → use `/clear`)"; "including Qwen" is gone, Qwen being a Claude Code license). The Slack
  `/model` wizard cuts a long license pool's "Current:" line at 500 characters, so Slack no longer
  refuses that step. Contributors: `harnessListText`, `harnessesSupporting` and
  `offeredHarnesses` in `src/gateway/settings/runtime.ts`; `CHATGPT_SETTINGS_CONFIRM_RULE` is now
  the function `chatgptSettingsConfirmRule()`.
- Antigravity asks through the same approval cards as Claude: every `agy` tool call (subagents'
  included) passes a PreToolUse hook that asks the gateway, which answers from the same tool
  posture Claude's lockdown file is built from (Read asks before the shell and writes, Allow
  shell/Auto/Admin run them, the operator-home guard refuses them, Lean turns run and refuse
  whatever would ask). Writes to the files that decide what Antigravity starts, its own `schedule` and question
  prompt, unknown tools, and web search with network off are always refused, under the admin
  bypass too. "This thread" and "Always" are offered only for a step Antigravity's own output
  reported, so a request the run makes itself is decided once. Card previews are masked by the
  same rule as Claude's (`src/gateway/permission-input-mask.ts`). Any hook failure is a deny.
  Contributors: `src/gateway/tool-posture.ts` (the one
  posture `buildSettings` now reads, output unchanged), `src/gateway/agy-tool-policy.ts`,
  `src/gateway/hooks/agy-pretool.ts` (image helper `agy-pretool-hook`; the image bundle digest
  changes, so the image is rebuilt on update), the signed toolset `approval-hook` and its only tool
  `tool_permission_decision`, and the security-coverage area `agy-approval-hook`.
- Antigravity is registered as a license-only harness (`agy`, Beta): it never runs on its own id.
  Picking it (the `agy` directive, a run API `harness: "agy"`, a thread pin or the Settings
  default) with no Antigravity license answers "Antigravity runs through an added license. An
  organization admin adds one on the gateway's Licenses page, then picks Antigravity again." It
  appears in no picker or license lock until a license of it exists; the Licenses page shows an
  "Add an Antigravity license" button. It is
  never the gateway default, refuses `/sudo` threads ("runs only in the channel container"), and a
  failure of it is never answered by another harness: the reply carries its own error and the
  manual-switch hint. Settings gain `defaultAgyModel` / `defaultAgyEffort`. Contributors: the
  adapter (`src/engines/adapters.js`, `agy-models.ts`, `agy-mcp.ts`) declares the new contract
  facts `licenseOnly` and `supports.hostRuntime`; model discovery and health never start a process;
  `harnessOutsideFailover` marks a failure for the hint without a takeover; a refusal that carries
  `details.endsTurn` (the Antigravity work-folder check) ends the turn without retry, failover or
  diagnosis; the gateway MCP's engine claims are `HARNESS_IDS`; MCP discovery lists Antigravity
  through Claude's lister (its connections are Claude Code's).
- Contributors: Google's Antigravity CLI is declared as a third harness, as facts only
  (`agy` in `HARNESSES` of `src/engines/license-state.js`, Beta, outside the failover graph) with
  three license kinds (`agy-login`, `agy-api`, `agy-gcp`) that were `available: false` at that
  step (the personal sign-in became available later in this release): no license of them could be added, edited or verified, a stored one gets no adapter and opens no egress
  destination, and the admin form does not offer them. The two-way Claude-or-Codex branches of
  the license facts became kind facts (`loginCommand`, `endpoint`) and harness facts
  (`vendorApiHost`, `planPatterns`), with Claude and Codex answers pinned to the old expressions
  (`test/agy-harness-facts.test.ts`). Harness choices, approved-harness entries and the manual
  switch hint list `offeredHarnessIds()` (a harness whose id is a registered engine), and the
  outside-usage scan reads only harnesses with a usage source, so nothing a person sees changes.
  The harness-name guard rail now also covers `agy`, and the test suite puts an `agy` that refuses
  to run in front of `PATH`.
- Contributors: the Antigravity runner exists (`src/engines/agy.ts` with `agy-args.ts`,
  `agy-stream.ts`, `agy-env.ts`), called by the Antigravity adapter. The prompt rides stdin as one
  stream-json `user` event (a prompt over 180,000 bytes is handed over as a file the model is told
  to read); `--sandbox`, `--mode` and `--dangerously-skip-permissions` are never passed; the
  environment strips every Gemini/Google identity redirector a channel or the daemon could carry,
  then applies the license identity and the egress group last. A stop is SIGINT, then SIGTERM and
  SIGKILL, and the run's process group is swept after the exit; an interactive sign-in prompt on
  stderr ends the turn at once as a replay-safe credential failure. A runner may now declare how
  its session survives a process death (`deathRecovery` in the failure details, read by
  `src/engines/process-death.ts`), the usage ledger reads the `google` token shape (thinking
  tokens counted as output, no cost), and `isSessionNotFound` / `isUsageLimited` know Antigravity's
  missing-conversation and Google's quota wording. Recorded stream shapes:
  `test/fixtures/agy-event-streams.json`; the fake CLI: `test/fixtures/agy`.
- The usage ledger, the Overview's cost split and skill usage are built from the harness list:
  `GET /api/dashboard` answers `totals.harnessCost` with one figure per harness (`claude`,
  `codex`, `agy`), a license's spend in its harness's figure, and still carries `claudeCost` and
  `codexCost` for this release. An Antigravity turn
  records its tokens and no cost (shown as not reported, counted in the unpriced runs); nothing
  prices it with OpenAI's or Anthropic's rates. The voice engine (`gemini-live`) counts in the
  total only. Skill usage `byEngine` has one key per harness and now counts a license's uses under
  its harness. Asking the outside-usage scan for Antigravity answers "Antigravity usage outside
  ChannelGate is not scanned".
- The admin pages show Antigravity (Beta) wherever they list harnesses, drawn from the engine
  manifests instead of two hand-written names. Settings → Agent has a default model and effort
  row per harness (Antigravity's marked Beta); Antigravity is never offered as the gateway
  default, and the reason is shown beside the picker. The Overview's harness filter offers
  "Antigravity (Beta)", and each harness has a cost card (none for a harness with no license and
  no usage). A harness whose runs carry no cost (such as Antigravity) shows "cost not reported"
  with its token count instead of $0. **Behaviour change:**
  the Overview's harness filter (`GET /api/dashboard?harness=`) and the skill-usage engine filter
  now count a harness's licenses under it, the same rule as the cost split. Before, only runs on
  the harness's own id were counted.
- Licenses: adding an Antigravity personal Google sign-in asks only for a name and shows Google's
  notice plainly (also in a conversation's own license form). The notice never blocks saving. Its
  row reads Signed in (since when) or Not signed in, and the `npm run agy-login -- <id>` command
  sits in a code block with a Copy command button. There is no browser sign-in. The API-key
  header option reads "Gemini API key (x-goog-api-key)". A provider address must be https, as the
  admin API already requires, and the form says so before it sends the key. The API
  reference lists `agy` as a harness value, resolved to the conversation's Antigravity license.
- The Subscriptions answer adds `harnesses` (each harness's name and short name), and the pages
  head their groups with them. The dashboard answer adds `totals.harnessTokens`,
  `harnessPricedRuns` and `harnessCostBasis`.
- `npm run agy-login` reads the checkout's `.env` like the daemon. When no `CHANNELGATE_DIR` is
  set, it takes the one the gateway's systemd unit sets. Its first line names the runtime root it
  uses and where that came from.
- Admin containers with the host home now also hide any Antigravity or Google Cloud sign-in the
  operator made on the host, where it exists inside the home: Antigravity's
  `~/.gemini/antigravity-cli/antigravity-oauth-token`, `~/.config/antigravity/` and global
  `~/.gemini/config/mcp_config.json`, and gcloud's `application_default_credentials.json`,
  `legacy_credentials/`, `credentials.db` and `access_tokens.db` (under `CLOUDSDK_CONFIG` when
  set). Antigravity's conversations and gcloud's configurations stay visible. Channel, thread and
  personal variables named `AGY_*` or `ANTIGRAVITY_*` are refused on save (Antigravity reads them
  for its sign-in and configuration) and dropped at every engine spawn; `GEMINI_*` and `GOOGLE_*`
  names stay available. Contributors: the container credential gate refuses an Antigravity
  personal sign-in license before spawn while it is not signed in ("This Antigravity license is
  not signed in: an admin runs `npm run agy-login -- <id>` on the gateway server.").
- Contributors: the groundwork for running Antigravity turns. A third MCP transport, `home-file` (`MCP_TRANSPORTS` in
  `src/engines/contract.js`; an adapter declaring any other value is refused, and
  `mcpTransportOf()` replaces `usesMcpConfigFile()`), gives every attempt its own private HOME
  under the channel's artifact dir (`src/gateway/agy-run-home.ts`). That HOME holds the MCP plan
  as agy's `mcp_config.json`, with the run capability moved into a 0600 secret-bridge bundle and
  SSE-only servers dropped with the reason. It also holds the hooks file, the author's personal
  skill grants, and a project folder's private and channel rules as an `always_on` rule
  (`projectChannelRules()` in `folders.js`). The HOME is swept with the turn (one a dead daemon
  left behind is swept by the channel's next Antigravity attempt after six hours), and the runner
  gets it as `runtime.runHome`. The image launcher `containers/bin/cg-agy` (image helper
  `agy-launcher`) starts the CLI in that home. It links the channel HOME's entries in, never its
  `.gemini`, and keeps the conversation store shared, so a conversation resumes from a later run.
  Before every Antigravity spawn, and in the memory reviewer,
  `src/gateway/agy-workspace-guard.ts` checks the work folder and its parents up to the
  repository root for `.agents`/`.agent`/`_agents`/`_agent` hooks, MCP and plugin files and
  `.gemini/config.json`, and for the Codeium files up to `/`. It refuses the turn unless an
  organization admin approved that exact content for the channel, on an admin-only durable card
  (kind `agy_workspace_config`); a changed file asks again. A link inside a guarded directory, or
  a dangling link that could point at something inside the container, can never be approved.
- SSH sessions now prepare `agy` (Antigravity, Beta) like `claude` and `codex` when the
  conversation is set to an Antigravity personal sign-in license (its selected license or pool,
  or Approved harnesses that explicitly name the license or Antigravity; elsewhere `agy` says the
  conversation does not use Antigravity, with no sign-in copy and no Google endpoints opened): a
  private session home with the session's MCP servers, no approval hook (Antigravity asks in the
  terminal), a copy of the license's sign-in that goes back to the license when the developer's
  last session ends (later expiry, same sign-in only), and the Google identity names of the
  channel's secrets dropped. A license that is not signed in makes `agy` say so with
  `npm run agy-login -- <id>`. At boot the gateway removes every Antigravity run home a previous
  daemon left (a turn's or an SSH session's), whatever its age. The editor attach gets no `agy`
  session. `cg-agy` no longer hands the pinned binary's path to agy as an argument, and in a
  terminal runs agy in the foreground so Ctrl+C reaches it (the channel image's files change;
  containers are recreated).
- Antigravity licenses can now be added with a personal Google sign-in (Beta), signed in by an
  admin from the gateway server's terminal: add a "Google sign-in (personal)" license under
  Settings → Licenses (only a name is asked), then, as the service user in the gateway's checkout,
  run `npm run agy-login -- <license id>`. It shows Google's terms for individual accounts, starts
  the image's pinned Antigravity CLI in a throwaway container (the daemon user's own mapping, every
  capability dropped, no channel mount) whose HOME is the license's own directory, and keeps the
  sign-in file the CLI leaves there; `--status` says whether the license is signed in and
  `--logout` deletes the sign-in. The command refuses without an interactive terminal and never
  prints a token (when no sign-in is found it lists file names and sizes only). Turns on a license
  that is not signed in are refused before anything starts, naming the command; the login watch
  reports such a license to admins with the same command, and the licenses API returns
  `signedIn`, `signedInAt` and `signInCommand`, never anything from the file. Each attempt gets a
  private 0600 copy of the sign-in in its run home and is told never to print or copy it; a copy
  the CLI refreshed is written back to the license by rename under the license's lock, only with a
  later expiry, only for the same sign-in (the same refresh token), never after a sign-out or a
  new sign-in, and the token values are redacted from replies. Leaving the CLI without signing in
  again says nothing changed and keeps the recorded sign-in time. With the channel's network off,
  Antigravity's Google endpoints (`cloudcode-pa`, `daily-cloudcode-pa`, `aicode`, `businessaicode`
  and `oauth2.googleapis.com`, no wildcard and no swap rule) are admitted only while an
  Antigravity sign-in attempt is live in that channel, for every process in it. Gemini API key and Google Cloud licenses remain unavailable ("later release").
  Contributors: `src/gateway/agy-login.ts` is the only reader of the sign-in file; the command is
  `scripts/agy-login.ts`; the kind facts gain `signIn` and `unavailableReason`.
- The background memory review now also runs on an Antigravity personal sign-in license, in a
  conversation that approves Antigravity and neither Claude Code nor Codex. The reviewer is a
  fresh Antigravity conversation on one fixed model (Settings key `memoryReviewAgyModel`, default
  `gemini-3.8-flash-low`) with only the gateway server under the memory-review toolset, the
  license's sign-in copied into its run home as for a turn, and its approval hook armed with the
  reviewer's own rules: reads and the memory save run, every other action (the shell, writes,
  subagents, the web, any other tool, any read in its run home where the sign-in copy sits) is
  refused without a card, whatever the conversation's mode. A review that fails before it starts
  still releases the sign-in copy and the license's endpoints. A license that is not signed in skips the review (`no-container-agy-credential`). Contributors:
  `agyUtilityTurn` in `src/engines/utility-turn.ts`, `agyReviewerDecision` in
  `src/gateway/agy-tool-policy.ts`.
- Contributors: the Activity Subscriptions browser test that left Make default busy under load
  was the test's own route handling, not the page: removing a Playwright route (`page.unroute`)
  while the page's next request is paused by the interception can leave that request unsent in
  the full Chromium, so the change's list read never reached the server. The test now keeps its
  routes for its whole run and switches their answers, its 30 s waits are back to the defaults,
  and a new browser test holds the change's list read to prove Make default stays busy exactly
  until that read answers or fails.
- Contributors: no browser test removes a route while its page runs any more. The Subscriptions
  test's `steadyRoutes` moved to `test/ui-browser-fixture.ts` (an answer may be fulfill options, a
  handler, or null to let the request through), and the 17 other browser tests that called
  `page.unroute` keep their routes and switch the answers instead, every assertion kept;
  `npm run check:static` now refuses `.unroute(` anywhere under `test/`, naming the helper. The
  gateway settings characterization's passkey case that failed about one full run in four was a
  stale kept-alive connection: the file's synchronous children block its event loop past the test
  server's 5-second keep-alive timeout under load, and the next request reused the connection the
  server then closed (ECONNRESET). The test server no longer times out idle connections; the
  gateway itself is unchanged.
- Contributors: the Codex event and failure mapping (what a `codex exec --json` line becomes, and
  how a provider error, a stderr line or a process log is classified) moved out of
  `src/engines/codex.js` into `src/engines/codex-events.ts`, with types for the stream shapes it
  reads; the runner imports it and still re-exports the names other modules use. No event or
  outcome changes: `test/codex-event-streams.test.js` replays recorded streams (the e2e stubs, a
  collaboration/sub-agent stream, credential failures before and after a tool) through the runner
  and compares them with a copy recorded before the move.
- Contributors: the `codex exec` argument builder (`buildCodexArgs`: sandbox mode, approval
  policy, the `-c mcp_servers.*`/`apps.*` overrides, the prompt and image flags) and the per-run
  `http_headers_helper` source moved out of `src/engines/codex.js` into
  `src/engines/codex-args.ts`, with types; the runner still re-exports the names. No argv changes:
  `test/codex-args.test.js` compares the whole argv for a matrix of modes, Auto, network,
  fresh/resumed/forked/ephemeral, Lean, Composio, Make, custom and optional MCPs, on a container
  and on a sudo host, with `test/fixtures/codex-args-argv.json` recorded before the move.
- Contributors: what a running Codex turn's stdout and stderr build up (the session id, answer
  text, usage, tool count, failure evidence, live credential/resource stops and the subagent
  rows) moved out of `runCodex` into `createCodexStreamHandler` in `src/engines/codex-stream.ts`,
  and the closed turn's failure verdict into `codexCloseFailure`. The runner keeps the spawn, the
  stall watchdog (stdout is progress, stderr only liveness), credentials and the result. No event
  or outcome changes: the recorded streams of `test/codex-event-streams.test.js` and the
  watchdog, credential, resource and failover tests run unchanged; `test/codex-stream.test.ts`
  drives the handler directly.
- Contributors: the platform contract declares the optional adapter services the core may call
  (`ADAPTER_SERVICES` in `src/platforms/contract.js`: `workspaceAccess`, `postQuestionForm`,
  `health`), reached through `platformService(platform, name)` in `src/platforms/registry.js`,
  which refuses a chat system without the service with status 501. Slack's conversation access
  moved to `src/slack/workspace-access.ts` and is the Slack adapter's `workspaceAccess`, so the
  browser file links and question forms no longer import Slack's folder (two fewer recorded layer
  crossings). Every access outcome and message is unchanged, except that a Slack roster that
  cannot be read while checking a question form now answers "Conversation membership could not
  be confirmed right now. Try again in a moment.", as on Teams and Google Chat.
- Contributors: the `code_channel` tool reaches Slack's native code channels through the Slack
  adapter's new `codeChannels` service (`ADAPTER_SERVICES`; a service may now name the one
  capability value it serves, here `codeChannels: "native"`), loaded on the first call, so
  `src/mcp/tools/` imports no chat system and the recorded layer crossings are zero. The tool
  names, descriptions, audiences and every Slack Web API call are unchanged (the frozen tool
  listing base runs unchanged), and a Teams or Google Chat conversation never loads Slack's
  code-channel module.
- Contributors: the Teams doctor routes moved from `src/web/routes/teams-doctor.ts` to
  `src/platforms/msteams/doctor-route.ts` and are the Teams adapter's new optional `adminRouter`
  service (`ADAPTER_SERVICES`), which `src/web/routes/admin.js` mounts for every adapter that
  declares one, at the same place behind the same admin auth stack (three fewer recorded layer
  crossings). The URLs, the admin-only access and the responses are unchanged; Slack and Google
  Chat declare no admin routes (`test/admin-adapter-routes.test.ts`).
- Contributors: the shared platform layer no longer compares a chat system's id (seven fewer
  recorded comparisons). The Teams connector declares its turn's working placeholder
  (`TEAMS_TURN_FACTS`: `progressStyle`, `typingIndicator`, `turnWorkingText`,
  `turnWorkingVoiceText`; turn-only, so a delegated request and an agent-mail hop keep "Working on
  it…" there); the Slack mention syntax is the neutral `mentionSyntax: "inline-id"`; and the new
  capability `quotedControlTarget` (Google Chat) says a top-level `/stop` or session control
  follows the message it quotes. `test/platform-literal-equivalence.test.ts` holds each old
  expression and its replacement to one table on the three chat systems and a least-capable one.
  No placeholder text or mention payload changes on any chat system.
- Contributors: whether an approval's decision links may be sent privately to its requester is
  the declared capability `privateDecisionLinks` (Slack and Google Chat; Teams, whose approvals
  are decided in the source thread, and any undeclared chat system read false), read through
  `privateDecisionLinksFor` in `src/platforms/approval-delivery.js` instead of comparing the
  Teams id (one fewer recorded comparison). `test/approval-delivery-capability.test.ts` holds the
  truth table and the approval card each chat system draws, recorded before the change; no card,
  button or decision changes.
- Contributors: the Activity dashboard asks one access rule per conversation
  (`conversationAccess` in `src/web/activity.js`) of the conversation's own chat system: the
  conversation surface's new optional `activityAccess(person, channelId, threadKey)`. The thread
  surface (Google Chat, Teams) holds the linked-account rule that was in
  `src/web/activity-platforms.js` (roster read, `/sudo` threads, the link re-read after the roster
  request); Slack's answers with its existing per-account rule. The new capability `threadIndex`
  (`"native"` on Slack, `"gateway"` otherwise) says which index holds a chat system's threads. Two
  fewer recorded layer crossings and five fewer chat-system comparisons; who may see or act on
  which conversation or thread is unchanged (`test/activity-access-matrix.test.ts`: every chat
  system against the starter, a member, a non-member, a linked and a revoked identity, an admin
  and a `/sudo` thread).
- Contributors: the Activity dashboard's reads ask the conversation surface instead of Slack's
  modules: the optional `refreshKey(userId)` (the live page's change key), `discoverHistory`
  (the older-history pass), `threadReader()` (cached message links) and `isLive(channelId,
  threadKey)` (Done refused while a thread runs). Slack's surface wraps its own functions; the
  thread surface (Google Chat, Teams) answers `isLive` from the gateway's index and has nothing
  to discover or cache. One fewer recorded layer crossing and one fewer chat-system comparison;
  the feed, its paging, the history pass and the stream's refresh are unchanged
  (`test/activity-reads-snapshot.test.ts`, recorded per chat system before the change).
- Contributors: the Activity dashboard's writes (Hide, Later, Done, a channel's Close all and
  Mark all done) go through the conversation surface: the optional `setThreadState(userId,
  channelId, threadKey, "hidden" | "later" | "done", value)` (Slack's also keeps the follow-up
  done marker; the thread surface writes the gateway's index), `threadStarter` (Slack confirms
  the starter from the thread root), `afterDone` (Slack's ✅/🕒 reactions), `markAllDone` and
  `openOwnedCount`. `src/web/activity.js` imports no Slack module and compares no chat-system id
  any more (two fewer recorded layer crossings and two fewer comparisons). The access checks
  before each write, the stored rows, the answers and the Slack markers are unchanged
  (`test/activity-write-matrix.test.ts`: every chat system against the starter, a linked
  account, a participant and an outsider, recorded before the change).
- Contributors: the core no longer compares a chat system's id about thread keys (seven fewer
  recorded comparisons in `background.js`, `platform-threads.js`, `secret-host-continuation.js`
  and `thread-turn-view.ts`). The adapters declare the rules instead: `displayThread(threadKey)`
  (Slack's `slackThreadFor`; absent, the key itself, read through `displayThreadFor` in
  `src/platforms/thread-keys.ts`), `threadRoot(message)` and `indexedThreadLink(message,
  threadKey)` (Google Chat and Teams, for the gateway's own thread index, chosen by `threadIndex:
  "gateway"`), and the new capability `sessionQueue` (`"gateway"` on Slack, `"transport"`
  otherwise) that keeps the secret-host continuation where the gateway's run queue serializes a
  thread. A schedule fire's background job posts into its signed thread where the chat system
  shows no thread for the fire's session key. `test/platform-literal-equivalence.test.ts` holds
  each old expression to the same table first; no thread key, link, starter, delivery thread or
  continuation changes on any chat system.
- Contributors: the layering check and four of the six guard rails are now zero-tolerance. No
  import of a chat system from outside it is recorded any more (104 at adoption):
  `scripts/layer-import-baseline.json` and the `--prune` mode of
  `scripts/static-layer-imports.mjs` are gone, and every crossing fails. Comparisons with a chat
  system's id, `.prepare(` calls in the chat folders and front doors, and chat-system card markup
  outside the chat folders and the card renderers join the harness names: their keys left
  `scripts/guard-rail-baseline.json`, a hand-added record is refused, and every site fails. Only
  the JavaScript file list and the core SQL file list still shrink. The legacy Activity page names
  each row's open link from the row's own chat-system facts (`platformLabel`, `canOpenInBrowser`)
  instead of comparing the platform with three ids; what it shows does not change.
- Contributors: the chat systems' configuration shapes moved out of their folders into
  `src/config/chat-config/` (`teams-reactions.ts`, `teams-meeting-transcripts.ts`,
  `googlechat-connection.ts`, and `googlechat-names.ts` with `parseServiceAccount`,
  `isSubscriptionName` and `isTopicName`), and activation-reaction validation reads one rule per
  chat system from `MENTION_REACTION_RULES` in `src/config/mention-reactions.ts` (field, default,
  separator, case folding, emoji syntax, controls) instead of comparing chat-system ids
  (`config/settings.js` re-exports `validateMentionReactions` and `mentionReactionsFromSettings`).
  Seven fewer recorded layer crossings and eight fewer chat-system comparisons; no accepted or
  refused list, message, default or Teams activation fingerprint changes
  (`test/mention-reactions-equivalence.test.ts` compares the previous code on every chat system).
- Contributors: platform-neutral helpers moved out of the chat folders to the core: the inbound
  duplicate window (`src/platforms/dedupe.ts`), the replay-sentinel defang
  (`src/platforms/format/sentinels.ts`), completed-message receipts
  (`src/gateway/message-receipts.ts`, `hasCompletedMessage`/`recordCompletedMessage`, same stored
  namespace), the resume command and `/resume` reply (`src/gateway/resume-command.ts`,
  `src/gateway/resume-session.ts`) and Activity's conversation names
  (`src/gateway/activity-names.ts`; Slack's `D…` legacy direct-message ids are the Slack adapter's
  `legacyDirectConversationId` fact). Nine fewer recorded layer crossings; no output, stored key
  or text changes (`test/core-moves.test.ts`).
- Contributors: Slack's attachment stage (downloads, voice clips, the attachment notes and the
  provenance line) and its thread-context replay moved out of `src/slack/message-pipeline.js` into
  `src/slack/turn/attachments.ts` and `src/slack/turn/thread-context.ts`; the pipeline delegates
  and re-exports them unchanged. `test/slack-attachment-prompt-characterization.test.ts` pins the
  exact prompt for a message with two saved files and one failed download on Claude and Codex.
- Contributors: Slack's typed in-thread commands (stop words, `pending`, the personal commands,
  the registry's commands, `/fork`, `/menu`, `/delete`, `/resume`, `/update` and `/next`) moved
  out of `slackMessages.admitted` in `src/slack/message-pipeline.js` into
  `src/slack/turn/in-thread-commands.ts` (`handleInThreadCommand`); every answer, where it lands
  and the recognition order are unchanged. `test/slack-in-thread-commands.test.ts` pins each
  typed command's reply and lane through the real pipeline.
- Contributors: how a Slack message selects its thread's runtime (the busy-thread redelivery
  dedupe, `:shortcut [:effort]`, the approved-harness refusal, a harness-switch card's choice,
  the `claude` / `codex` directive, `ask #channel`, `/clean` and the session-stamp switch check)
  moved out of `slackMessages.admitted` into `src/slack/turn/runtime-selection.ts`
  (`selectRuntime`); answers, refusals, pins, step order and the thread-replay trigger are
  unchanged. `test/slack-runtime-selection.test.ts` pins them through the real pipeline.
- Contributors: a Slack turn's queue handling (the durable accepted row, Steer, the queued-message
  card, the position notice, a full queue, the stop/`/clear` abort and the thread's lane), its
  run preparation and its reply surface moved out of `src/slack/message-pipeline.js` into
  `src/slack/turn/queue.ts`, `src/slack/turn/prepare-run.ts` and `src/slack/turn/reply-surface.ts`;
  the pipeline (now 626 lines) assembles them and re-exports the names other modules import.
  `test/slack-queued-card-snapshot.test.js`, written before the move, pins the queued card's text,
  blocks, action ids and position, its private browser links, the queued message's durable row and
  the re-queue position notice.
- Contributors: the Slack file explorer's and secrets manager's Bolt handlers (their buttons,
  message shortcuts and forms) moved out of `src/slack/app.js` into
  `src/slack/handlers/file-explorer.ts` and `src/slack/handlers/secrets.ts`, each with
  `register(app, deps)`; what they need from `app.js` is passed in, and `app.js` still exports the
  names other modules and tests import. No id, check or message changes:
  `test/slack-app-registrations.test.ts` wires `connectAndWire` on a fake Bolt App and compares
  every listener (kind, matcher, order) with a snapshot taken before the move
  (`UPDATE_SLACK_REGISTRATIONS=1` rewrites it after a deliberate wiring change).
- Contributors: the Slack Settings modal's controls and view submissions moved out of
  `connectAndWire` in `src/slack/app.js` into `src/slack/settings-modal/actions.ts` (one ordered
  route table, `SETTINGS_ACTION_ROUTES`, and a small dispatcher) and
  `src/slack/settings-modal/views.ts`, each with `register()`. Every action id reaches the branch it
  reached before (`test/channel-settings-modal.test.js` lists them); listener order, views and
  messages are unchanged.
- Contributors: the rest of Slack's Bolt wiring moved out of `connectAndWire` in
  `src/slack/app.js` into `src/slack/handlers/`: `messages.ts` (message, app_mention,
  app_context_changed), `commands.ts` (the slash commands, the /model wizard's controls, Resume and
  the reply menu's buttons), `reactions.ts` (reaction_added decided by kind in named steps:
  reminder acknowledgment, completion, stop, mention-by-reaction; reaction_removed), `home.ts`
  (App Home) and `membership.ts` (member joined/left, the pending join mention). `connectAndWire`
  is now the connection, one deps object and the ordered register calls (92 lines; `app.js` 429).
  The registration snapshot is unchanged and `app.js` still exports every name it exported.
- Contributors: Google Chat card clicks (approvals, queued messages, harness switch, question
  forms, background job status, reminder Acknowledge) go through the one card action router
  (`routeCardAction`) from `src/platforms/googlechat/controls.js`, applied by
  `src/platforms/googlechat/ui-actions.ts`; each feature module keeps posting its card and hands
  the router its transport hooks and its Chat look. Every card looks and decides as before; a
  forged click now gets the router's sentence or the generic "Action unavailable" advice.
- Contributors: the reply menu (Files, Variables, Settings, Dashboard, Call and the file buttons)
  is defined once in `src/gateway/reply-menu.ts`: its kinds, labels, order and the typed commands
  Google Chat lists over Pub/Sub. Slack's footer takes its labels and kinds from there and keeps
  its action ids; Teams and Google Chat draw the core's menu and seal its buttons under the one
  card key (`card-action-seal.ts`) over the namespaced conversation, so the per-chat-system menu
  keys are no longer created. Buttons on replies posted before the update still open, for the same
  people as before (`test/reply-menu-card.test.ts` replays captured old buttons).
- Contributors: a family of gateway tools can now be one tool chosen by its `action`
  (`actionTool` in `src/mcp/tool-actions.ts`), listed per caller action by action, gated per action
  (`gateByAction`), with older names kept callable for one release through `TOOL_ALIASES`
  (`src/mcp/tool-names.ts`, empty today; since replaced by the retired-name table
  `RETIRED_TOOLS`). No tool changes yet; `test/tool-aliases.test.ts` (now
  `test/retired-tool-names.test.ts`) freezes
  today's gate decisions in `test/fixtures/gate-decisions-base.json` and
  `test/gateway-tool-listing-base.test.ts` the full tool listing. No tool's progress line shows an
  argument named like a credential, in any spelling (`api_key`, `apiKey`, `api-key`).
- Contributors: the skill-swap handler and everything after the turn's own license answers (the
  skill-swap continuation, the empty-resume heal, the returned session id, a usage limit that
  came as the answer, the answerless notice, the leading notes) moved out of `runMessageImpl` in
  `src/gateway/run.js` into `src/gateway/run-attempts/skill-swap.ts` and `after-answer.ts`, in
  the same order; the pending swap is turn state (`state.skillSwap`). No answer, note or audit
  changes: `test/run-failover-paths.test.ts` and the skill-swap, empty-result and answerless
  tests pass unchanged.
- Contributors: every key of the gateway's `settings.json` is declared once in
  `src/config/gateway-settings.ts` (type, literal default, environment variable, secret kind,
  writer, authority, Enterprise feature, when a change applies, admin section).
  `src/config/settings.js` derives its environment map from it, and `GET /api/settings` is generated from
  its `listing` fields; no value, listing or save changes. `test/gateway-settings-table.test.ts` proves it against the
  settings form, every `saveSettings(` caller, every `getSettings()` reader (the hand-edited
  `bindHost` and `fsRoot` included), the installer, the reveal allowlist, saveSettings'
  Enterprise checks and the live engine and provider keys.
- Contributors: each key the Settings form writes also declares how `PUT /api/settings` reads it
  (`write` in `src/config/gateway-settings.ts`): a data-only parser (boolean, integer, number,
  choice, string, list, with today's refuse-or-ignore rule and 400 text) that
  `src/web/settings-write.ts` applies in table order before the handler's `custom` keys. A
  request with several invalid values may now name a different one first, and a voice default
  provider is accepted only as text.
- Contributors: every write-only secret box of the Settings form (Slack, Teams and Google Chat
  credentials, Composio, Gemini, Perplexity, APNs, Drive sync, skills and the Qwen provider keys)
  follows one declared rule, `write: { kind: "secret" }`: a typed value is stored once its shape
  check passes, an empty box keeps the stored value, `clear<Name>: true` removes it. The shape
  checks are one closed map in `src/web/settings-write.ts`. The admin password, run API key,
  license key and container Claude token stay custom. Each value is stored, kept, cleared and
  refused exactly as before; only a request with several invalid values may name a different one
  first.
- Contributors: what a gateway settings save does afterwards is declared per key (`effects` in
  `src/config/gateway-settings.ts`, a closed map in `src/web/settings-write.ts`) and runs only for
  keys whose stored value changed, once each, in the old order; a value re-sent unchanged no longer
  re-verifies the license key, resizes run slots, signs admins out or re-syncs workspace skills.
  Every `/api/settings` answer now carries `restartNeeded` (the changed settings that need a
  restart; empty on a GET and a stale 409).
- Contributors: `GET /api/settings/schema` (admin session, like `/api/settings`) describes each
  key the Settings form writes from the settings table: name, type, section, when a change
  applies, authority, Enterprise feature, secret kind, listing paths and the parser facts a form
  control needs (kind, bounds, choices, length, clear flag), with the engine-default and provider
  families expanded for the current licenses. It never carries a value, default or environment
  variable name (`src/web/gateway-settings-schema.ts`, an allow-list projection). No page reads it
  yet; `/api/settings` is unchanged.
- Contributors: the simple gateway settings getters (schedule limits, the no-response reminder,
  Drive sync, skills sync and context warning, memory review, context window, the legacy Codex
  rate, the display and feature switches, approval links, Composio mode, default channel access,
  skills publishing and the run limits) read their default, bounds and choices from the settings
  table through one helper, `declaredValue` in `src/config/settings.js`, instead of a literal
  copy; the getters with more logic are named there with the reason. No getter answers
  differently (`test/gateway-settings-defaults.test.ts` holds the rows captured before the change).
- Contributors: the settings layer now says which values a person may choose through a door.
  Each choice and toggle view carries `accepts` (the values a change would be accepted for,
  without a card), its options mark the stored value `locked` when that person could not choose
  it again and `card` for a value only an approval card accepts, and a value is left out when
  the deployment withholds it whoever asks (`withheld` on a definition: turning skill model swap
  on, and changing the approved harnesses, without Enterprise). A change to such a value is
  refused with the new code `withheld` before the store's own gate, in the same words; the
  settings API and the admin conversation editor answer it with 403. `settingOptions` applies the
  same filter, and the harness and license lists follow an unsaved approved-harness list in the
  draft (`policy.approvedHarnesses`); `test/settings-acceptable-choices.test.ts` proves them
  against the change path. Every settings screen reads them (the Changed lines below).
- Changed: Slack's Settings page offers only the modes and options the settings layer accepts from
  the person who opened it, and shows each setting they may not change with its value and the
  reason (replacing "🔒 Organization admins change the mode and its options." and "Skill model
  swap requires Enterprise"). An organization admin in a direct message also gets the Internet
  box; a channel manager gets the skill model swap box; without Enterprise a skill model swap
  that is on can only be unticked. The approved-harness picker and the Access page's dropdowns
  follow the same answer and say why when they are read-only.
- Changed: a person can choose only the voice providers an administrator set up (Activity →
  Settings → Voice calls, `/my` and the agent's `change_setting`); choosing another is refused
  with "That voice provider is not set up on this gateway.". A provider chosen before it was turned off stays the person's choice until they
  change it, and the Activity page shows it as their current one. Activity → Settings now takes its
  voice choices and the locks on its switches from the settings layer, with the layer's reason
  beside a switch it holds.
- Changed: Slack's Settings runtime rows and every `/model` wizard step list the harness, license,
  model and effort choices the settings layer lists for the person (`settingOptions`), under the
  picks made so far. The wizard's effort step for a scope with no model of its own now offers the
  efforts of the model it follows rather than the harness's whole list.
- Changed (admin dashboard): a channel's conversation editor offers what the settings layer
  accepts through the admin door. The mode cards are the mode view's options, the skill model
  swap box opens only when the layer accepts the other value (its reason as the tooltip, replacing
  "Requires Enterprise; existing configuration can be cleared" there), and the approved-harness
  lock opens only while the layer says it is editable, with the layer's reason as its help line.
  The harness and license picker asks the layer for its choices under the lock as the card shows
  it, saved or not, and withdraws what the layer does not list; a lock edit asks again. An older
  gateway's answer keeps the editor's own rules. The save request is unchanged.
- Added (Slack): Settings → Agent shows and changes a conversation's work folder, additional
  folders (one `rw /path` or `ro /path` per line), Google Drive folder and, in a shared
  conversation, its agent-directory description, examples and *Hidden* switch through the settings
  layer: an input only where the person may change it, else a line with the value and the layer's
  reason. The modal's *Save* writes the changed ones together or not at all; a refusal appears
  under its field; a Save that cannot finish within Slack's answer window is refused before it
  writes ("That took too long; nothing was saved."), and a value too long for a Slack input is
  shown read-only with its typed command. Changed: the VPN row's switch now goes through the settings layer and is
  offered only when the layer accepts the change, else its reason ("Turn on Network for this
  channel before enabling VPN."); the row shows On or Off with the service's status words. Its
  `channel_vpn_*` audit events now name the source `slack-settings` (was `slack_settings`).
- Changed: the Teams and Google Chat settings card shows and changes a conversation's work
  folder, additional folders (one `rw /path` or `ro /path` per line), Google Drive folder and, in a
  shared conversation, its agent-directory description, examples and *Hidden* switch through the
  settings layer: a control only where the person may change it, else a line with the value and
  the layer's reason. Teams' settings window saves them with *Apply to channel*; a Google Chat card
  has one Apply each. A refusal names the field. The card's VPN button now switches through the
  settings layer too and is offered only when the layer accepts the change, else its reason
  ("Turn on Network for this channel before enabling VPN."); its audit source is unchanged.
- Changed (admin dashboard): a channel's working folder, additional folders, Google Drive folder and
  VPN switch are changed through the settings layer, and a channel's Runtime tab gains an Agent
  directory card (description, example tasks, hidden), saved with the card. Only a value the save
  changes is checked, the folders against the working folder the same save ends up with. Refusals
  now use the layer's words ("That path doesn't exist or is outside the allowed root (…).",
  "Refused: …") instead of "workDir must be an existing directory under …", "workDir refused: …"
  and "extraFolders refused: …"; a Drive link no folder id can be read from is now refused, and
  linking one without Enterprise answers 403 "Google Drive synchronization requires an active
  Enterprise license." The VPN switch answers as before, except that asking for the state it is
  already in runs no helper, what the layer refuses first (Network off, missing secrets, a service
  changing state, no prepared VPN) answers 409 with its sentence, and the VPN audit events name the
  signed-in admin account (`admin:<account>`) instead of `admin-ui`.
- Changed: the Teams and Google Chat settings card's Harness, License, Model and Effort rows list
  the choices the settings layer lists for the person (`settingOptions`), under the row's picks.
  The Effort row offers the efforts of the model shown rather than every effort of the harness (a
  changed model is loaded with *Load models*, as a changed harness is), and a stored effort the
  model does not list stays shown as *Current: …*.
- Changed: the Teams `/model` card and the Google Chat `/model` dialog list the harness, license,
  model and effort choices the settings layer lists for the person (`settingOptions`), under the
  picks made so far. The Teams card's Effort control offers the efforts of the model shown rather
  than every effort of the harness's models (a changed model is loaded with *Load models*).
- Changed: the Teams and Google Chat settings card offers only the modes, options and access
  policies the settings layer accepts from the person it answers to (a direct message's owner who
  is no organization admin is no longer offered "Admin (full access)"), and shows each setting
  they may not change as one line with its value and the layer's reason. A direct message shows
  its network switch, an organization admin's to change; the card gains an Approved harnesses
  control for organization admins with Enterprise, and a read-only line with the reason for
  everyone else.
- Contributors: dashboard pages are built with `npm run build:ui` from TypeScript under `ui/` into
  `public/ui` with a generated `release.json`; `npm run check:types` fails on a stale build and
  `npm run check:static` validates the release and enforces the dashboard boundary
  (CONTRIBUTING.md, "Dashboard pages"). The checkout ships an empty release, so health's
  `uiView.revision` is set; no pages change.
- Added: the Activity dashboard's page API is version 2 (`X-CG-API: 2`). Every feed row says what
  its chat system offers (`platformLabel`, `openLabel`, `openTitle`, `canOpenInBrowser`) and, where
  the chat system gives a link to the conversation itself, `channelHref`; pinned conversations
  gain `platformLabel` and `channelHref`. The new `GET /activity/<session>/open-channel/<channel>`
  checks that the person may open the conversation and redirects to it: Slack's app link (its web
  client with `?browser=1`), Google Chat's space page, or a Microsoft Teams channel or chat once
  one of its threads named the team's group id and tenant; anything else (a personal chat with
  the bot included) is a 404. Boot's `platforms` lists
  the person's chat systems with four new declared facts (`conversationLinks`,
  `voiceClipAutoStart`, `nativePersonalSettings`, `completionMark`). Teams and Google Chat
  conversation names on the dashboard take the chat system's own label. Needs the full update;
  today's pages ignore the new fields.
- Added: the dashboard page API is version 3 (`X-CG-API: 3`). The Automations board's day range
  (1, 7 or 30 days, default 7) and the ROI page's (7, 30 or 90, default 30) are kept on the
  person's user record (`automationBoardDays`, `automationRoiDays`) instead of the browser: boot
  `prefs` carries them, `POST /activity/<session>/api/automations/preferences` saves the session
  owner's own (with the CSRF header), and the admin dashboard reads and saves them on the
  administrator account's linked chat user with `GET`/`PUT /api/automation-board/preferences`
  (an unlinked account gets the admin gate's 403 `identity_link_required` once the gateway has an
  administrator user, and 409 `preference_unlinked` on a gateway with none yet). Any other value
  or field is a 400. Needs the full
  update; today's board still keeps its ranges in the browser until its rebuilt page ships.

- Contributors: the dashboard kit (`ui/kit`) ships in the release: allowlisted `h()`/`svg()` with
  no markup path, an in-place `patch` with a keyed fast path, a per-page store, `definePage` /
  `mountPage` with validated, polled and live resources, delegated `data-action` events, one API
  client per dashboard that names the tab's release (`X-CG-UI-Client`), the Reload notice and the
  revoked-release reload (idle tabs reload, a tab with an open dialog or unsaved input is blocked
  until it closes; a cancelled dialog's input does not count), manifest-checked `loadModule` and `ensureStyles`, the boot readers, formatting
  and chat-system copy from declared facts. A dashboard-only release; no page uses it yet.

- Changed: Activity → Subscriptions is the first page served from the dashboard release
  (`/ui/<revision>/`), built on the kit, so its next changes ship on the dashboard-only path with
  no restart. It looks and works as before (cards per harness, Refresh, Make default for an
  organization administrator with the session's CSRF token), except that a hard-coded
  conversation's chat system is named unless it is the administrator's only one; the header every release page shares
  carries the agent name, logo, live connection badge, navigation, theme switch and mobile menu.
  An ended session now says to open the Dashboard again "from your chat with the agent" on every
  chat system. A dashboard-only release.

- Changed: Activity → Settings (General, Voice calls, Email accounts, MCP servers, Variables, SSH
  keys and API tokens) is served from the dashboard release, built on the kit, so its next changes
  ship on the dashboard-only path with no restart. It works as before, except that the voice-clip
  card says where it works from the person's own chat systems, the custom-header MCP note names
  only chat systems with native personal settings, the Passkeys card no longer names a chat
  system, and Connections (with the Composio sign-in return) shows a placeholder until its own
  page ships, which must ship with or before this one. A dashboard-only release.

- Changed: Activity → Settings → Connections is a full section of the release Settings page:
  Connected and All apps (24 applications a page, logos from Composio's CDN, search), an
  application's accounts with a confirmed Delete, Connect new with a link to Composio's
  authorization page in a new tab, and the personal Composio token card; the Composio sign-in
  returns to it. The placeholder is gone. Activity → Skills is served from the release too, still
  a section of Settings in the navigation. A dashboard-only release, after the full-path change
  that keeps a release Skills page out of the top navigation.

- Changed: Activity → Calls is served from the dashboard release, built on the kit, so its next
  changes ship on the dashboard-only path with no restart. It works as before (30 calls a page,
  Load older calls, Refresh, a call's summary read once with Retry summary, a visited thread
  linked only while the person may open it, otherwise "no longer accessible"); an ended session
  now says to open the Dashboard again "from your chat with the agent" on every chat system. A
  dashboard-only release, after a full-path test change that lets the route tests follow the
  release's Calls page.

- Changed: the Activity dashboard's home is served from the dashboard release, built on the kit
  (`ui/activity/pages/activity.ts`, composing the feed modules below), so its next changes ship on
  the dashboard-only path with no restart. It works as before on Slack, Microsoft Teams and Google
  Chat: columns, comments, Completed, cards, pins, Done, Later, Hide, Mark All Done, live updates,
  the subscription meters, and the Call panel a `/call` link opens. A gateway whose release lacks
  the page (a rollback) serves the server-rendered page again. A dashboard-only release, after a
  full-path test change that keeps the server-rendered page's tests on a release without the page.

- Fixed: Activity → Calls no longer ends the session when the server answers 403, which it also
  does while a chat system is briefly disconnected: the page says call history is unavailable
  right now, keeps the calls it shows, and Refresh or Retry summary tries again. Only an expired
  or missing session (401) ends the page. A dashboard-only release.

- Contributors: the Activity feed's table ships in the release as modules (`ui/activity/feed/`
  table, rows, groups, columns, filters; no page mounts them yet): the filters and search, status
  and conversation groups with the saved group order, the Columns dialog with header drag, edge
  resize and the separate touch layout, all saved through the existing routes. A row names its chat
  system only through the server's facts (`platformLabel`, `openLabel`, `openTitle`); a
  conversation's cell and card heading link to the session's `/open-channel` redirect when the row
  carries `channelHref` (Ctrl/⌘-click asks for `?browser=1` only when `canOpenInBrowser`), and are
  plain text otherwise. A dashboard-only release.

- Contributors: the Activity feed's actions ship in the release as parts of the feed table
  (`ui/activity/feed/` pins, comments, completion, dialogs, paging; no page mounts them yet): Pin
  and Unpin a thread or a conversation, the private comment, Done/Reopen, Later/Resume,
  Hide/Show, a card's Close all, Mark All Done, Load more and Load older threads, over the existing
  routes. Mark All Done says what completion leaves from the person's `completionMark` facts (no ✅
  claim without a chat system that declares a reaction mark). A conversation link no longer
  repeats a chat system's name its conversation name already ends with. A dashboard-only release.

- Contributors: the rest of the Activity feed ships in the release (`ui/activity/feed/` stream,
  quick-meters, compose; no page mounts them yet): live updates through the session's stream with
  the server-rendered page's reconnect behavior ("Reconnecting…", a feed read after a drop, a read
  every minute, "Updates delayed"), `threads-unavailable` and `access-ended` handled, the
  subscription meters in the header from the shared Subscriptions view, and a row's Call (the
  voice-call panel) and Settings (the thread's Settings dialog). A dashboard-only release.

- Added: the voice-call panel and its AudioWorklet are modules of the dashboard release
  (`ui/activity/call-overlay.ts`, `ui/activity/call-worklet.ts`), loaded from `/ui/<revision>/`
  under the release page's policy, with words that fit every chat system ("Everything said is
  logged into the conversation the call is in."). The server-rendered Activity page keeps its own
  panel until the release's Activity page composes this one. A dashboard-only release.

- Changed: the thread's Settings dialog in the dashboard release offers only what the gateway
  would accept from this person: the stored value they could not choose again is shown as
  "(current)" and cannot be picked back, a value that needs an approval says so, and a setting
  they cannot change shows its value and the reason instead of a list. A dashboard-only release.

- Added: the thread's Settings dialog on the Activity dashboard has a "This conversation" section
  for the conversation's work folder, additional folders, Google Drive folder, agent description,
  examples and directory visibility, and its VPN when one is prepared. Who may change each is the
  same as in the chat commands (`/workdir`, `/folders`, `/drive`, `/agent-*`, `/vpn`); anybody
  else sees the value with the reason. Save sends only what was changed, the VPN switch acts at
  once, its status loads on its own so the dialog never waits for it, and a refusal is shown
  under the setting it names. A dashboard-only release.

- Added: a thread's Settings dialog is a shared view of the dashboard release
  (`ui/views/thread-settings.ts`, `openThreadSettings(api, { channelId, threadTs })`) over the
  existing thread settings routes, for threads on every chat system; it decides nothing and shows
  no secret. The server-rendered Activity page keeps its own panel until the release's feed
  composes this one. A dashboard-only release.

- Changed: Activity → Automations and ROI are served from the dashboard release, and the admin
  dashboard's Automations and ROI pages mount the same release view
  (`ui/views/automation-board.ts`), so their next changes ship on the dashboard-only path with no
  restart. They work as before, except that the day ranges are kept on the person's record
  (nothing in the browser), Run now and Delete confirm in a modal dialog, a member whose ROI write
  is refused gets read-only ROI inputs, and conversations open through the session's own redirect
  on every chat system with runs linked through the thread link the server gives them (a Slack
  run opens its thread in Slack's web client, as before). Until a server follow-up, the admin
  board has no conversation link, and "Open conversation" can open the "unavailable" page for a
  conversation its chat system cannot link to yet. An admin shell without a release keeps
  `/automation-board.js`. A dashboard-only release, after the test-only commit that lets the
  shell test follow a release ROI page.

- Changed: Admin → Subscriptions is served from the dashboard release on the same view as
  Activity → Subscriptions, with the admin dashboard's own Renew and Sign in controls on each
  card, so its next changes ship on the dashboard-only path with no restart. It works as before,
  except that its title and Refresh are the shared view's and it reads nothing while another admin
  view is shown (opening it reads afresh). An admin shell whose release lacks the page keeps the
  legacy page. A dashboard-only release.

- Changed: the admin dashboard's System health and Activity are pages of the dashboard release,
  built on the kit, so their next changes ship on the dashboard-only path with no restart. They
  only read (System health's one write is still the hardware scan of a manual Refresh) and work
  as before. The gateway status on System health now lists every chat system the gateway runs
  (Slack, Microsoft Teams, Google Chat) by name, not Slack only, and its anchor is
  `#sh-chat-status` (was `#sh-slack-status`). A run's detail on Activity is a modal dialog that
  Escape or a click outside closes. A dashboard-only release, after the test-only commit that
  lets the events-table check follow the admin release page.

- Changed: the admin dashboard's Variables and HTTP run API views are pages of the dashboard
  release, built on the kit, so their next changes ship on the dashboard-only path with no
  restart. They work as before: organization variables stay write-only (name, last four
  characters, who set them and when), the run API reference, the channel tokens and the
  deprecated organization-wide token card keep their behaviour, and copying or revealing that
  token still asks the shell's password or passkey re-check. Their confirmations are the
  dashboard's own modal dialog, a failed channel-token revoke is reported in that dialog instead
  of a browser alert, and leaving the API view empties the token card. A dashboard-only release,
  after the test-only commit that lets the Variables and API source checks follow the admin
  release pages.

- Changed: the admin Overview is a page of the dashboard release, built on the kit, so its next
  changes ship on the dashboard-only path with no restart. It works as before: the harness,
  source and range filters, the KPIs that drill into Activity, the stacked charts with their
  tooltips, the model, conversation, people and skill lists, the running turns and the pending
  approvals decided in place. The running turns now arrive over the admin stream the tab already
  holds, instead of a second stream of their own. A dashboard-only release, after the test-only
  commit that lets the legacy Overview source checks follow the release page.

- Changed: the admin dashboard's Skills page (catalog, review, sources, sync settings, MCP access
  tokens, templates, organization grants and usage) is a page of the dashboard release, built on
  the kit, so its next changes ship on the dashboard-only path with no restart. It works as
  before, with the same requests and messages. A new MCP access token's value is now shown once:
  it is gone as soon as the MCP tab or the page is left, while Refresh keeps it (before, it stayed
  until revoked or the page reloaded). A skill picked into a template and an organization grant
  not yet saved now count as unsaved, so a revoked dashboard version shows its banner instead of
  reloading over them. A dashboard-only release, after a test-only commit that lets two static checks
  read the Skills tabs and the grant tier selector from the page's module instead of
  `public/index.html`.

- Changed: the admin dashboard's Users page (the search, the table, Add user, auto-approval by
  company domain and a person's editor with dashboard access, linked accounts, grants, the
  Composio token and the personal MCP servers, email accounts and variables) is a page of the
  dashboard release, built on the kit, so its next changes ship on the dashboard-only path with
  no restart. It works as before, with the same requests and messages. An edited person, the Add
  user field and the auto-approval policy now count as unsaved, so a revoked dashboard version
  shows its banner instead of reloading over them. A dashboard-only release, after a test-only
  commit that lets two source checks read the Users search and grants from the page's modules
  instead of `public/index.html` and `public/app.js`.

- Changed: the list of the admin dashboard's Conversations view (search, All / Channels / DMs /
  Templates, the Source filter, each row's capability, linked working folder and 30-day cost) is
  a page of the dashboard release, built on the kit, so its next changes ship on the
  dashboard-only path with no restart. The selected conversation's editor beside it is unchanged.
  It works as before, with the same requests and addresses. When the lists cannot be read the list
  now says so and the rest of the dashboard still opens. A dashboard-only release, after a
  test-only commit that serves the focused conversation browser tests the admin shell with its
  release and lets three source checks read the list from the page's module.

- Changed: the editor of the admin dashboard's Conversations view is part of the Conversations
  page of the dashboard release, built on the kit, so its next changes ship on the dashboard-only
  path with no restart. This covers a channel's card with all its tabs, a direct message's
  editor, a conversation template's editor, VPN, Google Drive sync, Memory and Instructions.
  - It works as before, with the same requests and messages. Per-channel secrets stay write-only.
  - The editors carry no inline style.
  - Unsaved edits hold a revoked release's reload behind the blocking banner.
  - The skill picker keeps focus on the skill it moved.
  - A dashboard-only release, after a test-only commit that lets the conversation editor source
    checks read the editors from the page's modules instead of `public/app.js` and
    `public/index.html`.

- Changed: the admin dashboard's Settings page (its navigation and search, Messages, Calls,
  Appearance, Schedules & reminders, Access & security, Admin access, License & usage and Gateway &
  runtime, with the daemon restart) is a page of the dashboard release, built on the kit, so their next
  changes ship on the dashboard-only path with no restart. It works as before, with the same
  requests and messages: one Save sends only what changed since the page was painted, refused
  when another writer moved settings first; write-only fields show their last four characters
  and reveal only through the shell's password or passkey re-check. The chat connections,
  integrations, agent defaults and engine licenses sections are still the shell's own, placed in
  the page and saved by the same Save. License values are rendered as text, never as markup, and
  a usage bar's length is a CSS custom property. Unsaved edits hold a revoked release's reload
  behind the blocking banner, and only a settings version conflict repaints the page on a refused
  save. A dashboard-only release, after a test-only
  commit that lets the Settings source checks and the static-shell browser tests follow the
  release page.

- Changed: the rest of the admin Settings page is a page of the dashboard release too: Chat
  connections (Slack, Google Chat and Microsoft Teams, with connect, disconnect and the Teams
  doctor), Apps & integrations (Composio mode and SDK policy, email, Drive sync, Perplexity, public
  file links), Agent defaults (engine, failover, keepalive, context window, parallel runs,
  organization instructions, memory and model shortcuts) and Engine licenses (the license list and
  one card per terminal-login and provider license). It works as before, with the same requests
  and messages; `public/index.html` keeps no Settings markup but the Google Chat setup guide, and
  each chat system's card is declared by the shell and drawn the same way. The license list, the
  default license picker and the model lists stay the shell's while the conversation editor
  shares them. Differences: the Teams doctor's sub-headings are `h4`, the copy fallback uses no
  inline style, and the license card says "the `/model` wizard" for every chat system. A
  dashboard-only release, after a test-only commit that lets the Settings source checks follow the
  release page.

- Changed: every admin Settings section draws its plain switches, numbers, texts and write-only
  keys from the gateway settings table's declarations (`GET /api/settings/schema`), and the chat
  connection cards take each token's stored state, reveal and clear flag from it instead of the
  shell's own copy. A setting that counts only after a restart says so beside its label. The
  Composio SDK key now shows its last four characters and can be revealed through the re-check;
  a stored Perplexity token shows a mask. A dashboard-only release.

- Added: updates check a candidate in a real browser when the host can. After `npm test`, both
  the dashboard-only and the full path run `npm run test:browser` when a Playwright module and a
  Chromium are found; a failing browser run rolls the candidate back. Without them the update
  state records `browserChecks: "unavailable"` with the reason and the result says only the
  unit-level suite ran; it is never reported as a pass. A browser that is found but does not
  start is the host's problem, also `unavailable`, and never rolls a candidate back. OPERATIONS.md describes how to give a
  host the pinned Playwright and its Chromium.
- Changed: a conversation keeps one list of selected catalog connections ("Cloud MCP") for every
  harness, instead of one for Claude Code and another for Codex. A record that still has both
  lists reads as their union and is stored as one list on its next write, whichever writer it
  is; an audit row names both old lists. When the harness that answered a thread cannot open one
  of the selected connections, the thread is told once, by name, and again only when that set
  changes (a failover or a harness switch); `/status` shows the same. Every settings door (Slack,
  Teams, Google Chat, the admin dashboard and the gateway tools) shows and edits the one list
  with a note beside an entry a harness cannot open. A Codex license signed in as the channel's
  own account keeps its own list and names the one list's connections it does not hold.
- Deprecated: `allowedCodexMcps` in an admin API save. It is still accepted for this release and
  read as part of `allowedMcps`.
- Fixed (Microsoft Teams, Google Chat): a private call link (`/call`, or **📞 Call** under a
  reply) opened the sign-in page and stopped at "This private link expired or is unavailable"
  instead of the dashboard. The sign-in page accepted only a Slack-shaped call destination; it
  now accepts the gateway's own session page with a `call` and `thread` of any chat system (the
  server already validated them) and still refuses another origin, another path or query key, a
  control character and a value over 512 characters.
- Fixed: the update checks every chat transport, not only Slack. Preflight records which of
  Slack, Microsoft Teams and Google Chat are connected, and after the restart (and after a
  rollback's restart) each of them must be connected again within the same ten minutes, or the
  update rolls back. A Teams-only, Google Chat-only or mixed install whose transport did not come
  back used to be reported "updated". The identified `/api/health` answer gains `transports`
  (each running transport's `label`, `status`, `connected`); a daemon from before this reports
  Slack only, so a rollback onto one is held to Slack.
- Fixed: a full update onto a version whose dashboards the restarted gateway cannot serve now rolls
  back. It used to be reported "updated" although the admin pages no longer loaded (for example
  when a served stylesheet was committed with an executable bit). After the restart, every
  dashboard the gateway served before the update (admin, release pages, Activity, calls view)
  must be served again; otherwise the update rolls back early with "The new revision cannot
  serve the admin dashboard: …" (or the dashboard it names) as the reason. The dashboard-only
  update is unchanged.
- Fixed: `npm run update` starts again when `node_modules` is missing or partial (a failed
  `npm ci`, a rollback's included). The runner's imports had come to reach an npm package through
  the runtime-root helpers; they now resolve in the built-ins-only `src/config/runtime-root.ts`,
  and the dashboard-only update path is loaded on demand (when it cannot load, the full update
  runs and reinstalls dependencies). Its read-only diff check (`src/gateway/dashboard-diff.ts`)
  needs no packages, so a daemon still on its boot revision after a dashboard-only update is not
  refused then.
- Fixed: `build-image.mjs`, the update runner and the Whisper installer run when started through
  a symlinked checkout path (as `install-systemd.sh` does with a logical `APP_DIR`); they used to
  exit 0 having done nothing.
- Changed: `npm run build:image` refreshes the base image: `--pull=newer` with podman (the local
  copy is used when the registry cannot be reached), `--pull` with docker.
- Docs: INSTALL.md describes what setup and the service installer each do, the checks an update
  really runs (no engine turn), and a restore under the system service; OPERATIONS.md,
  COMPATIBILITY.md (0.7.3, Codex 0.170.0) and LICENSE-KEYS.md (the licence-key tools apply without
  a card) match the code.

- Changed (security): the Composio membership approval card now also protects the Microsoft
  Teams and Google Chat toolkits. Adding a member to a team, channel, chat or space, creating
  one, or setting up a Google Chat space through either Composio identity waits for a one-use
  **Approve once** in the conversation the run is in, exactly as Slack joins, invitations and
  channel creation always have; nothing reaches Composio before the click, and a denial, timeout
  or missing card surface refuses the call. The rule is one table of chat toolkits
  (`src/mcp/composio-chat-toolkits.ts`); Slack's behaviour and wording are unchanged.
- Changed (security): admins are the same on every chat system. Who is an admin is decided only
  by the gateway's user records (Settings → Users, role admin), and on Microsoft Teams and Google
  Chat an organization admin's own turn in an Admin-mode conversation now runs with the
  permission bypass (Claude `--dangerously-skip-permissions`, Codex full access), as on Slack,
  instead of the admin tier. Schedules, background agents, restart replays, delegated and
  voice-dispatched turns still never get it, members keep the approval cards, and a chat system's
  turn aimed at another chat system's conversation cannot escalate. Recorded limit: on Teams and
  Google Chat the sender an inbound message names is taken as delivered, so a party able to
  inject a message there (a principal with publish rights on the Google Chat Pub/Sub topic,
  someone replaying a captured Microsoft token within its lifetime) could name an admin and get
  admin standing (see FEATURES, *Admin turns on every chat system*).
- Fixed: automatic recovery never changes a model a person picked for a thread or a run. When
  the license such a thread runs on is switched off, it is stood in for only by a license of the
  same harness that serves that model; with none the turn is refused with a sentence naming the
  model, where before the pin could be dropped silently and another model answered. The retry on
  the gateway default, the capacity continuation, a skill's model, the license pool and the
  takeover already kept the pin and are now held to one rule (`mayRunOnModel`). Defaults still
  recover as before.
- Fixed (Microsoft Teams, Google Chat): a failed turn that failover could not cover ends with the
  manual-switch hint ("This session is pinned to … — say `claude` to move it, or /model to repin
  it."), as on Slack, instead of the bare error.
- Security (product license, owner-approved change in `src/ee/`): the license state can no
  longer be talked back into a tier it does not hold. What operators will notice:
  - A key the platform answered **revoked** (403) or **invalid** (401) stays that way. Before, the
    next check that could not reach the platform (an outage, a firewall, or a platform URL pointed
    at nowhere followed by *Verify now*) brought the last verified tier back for up to 14 days and
    the rest of that month. The cached license is now deleted with the refusal, and only a new
    valid signed answer or a different key ends it.
  - The cached license is checked against the license public key every time it is read. A cache
    row whose license was edited or written by hand grants nothing: the no-key limits apply, the
    License card shows an error banner ("The cached license … failed its signature check") and the
    log has one line about it. The signature covers the license, not the local verification time,
    so a row that says it was verified later than the current time is refused too (its own
    banner); a check made while the system clock ran ahead is ignored once the clock is corrected,
    until the next check.
  - The **platform URL** must be `https://` (plain `http://` only to `localhost`, `127.0.0.1` or
    `[::1]`), with no user name, password, query or fragment, because the license key is sent to
    it. Saving another one is refused with that sentence; one that arrives through
    `CHANNELGATE_PLATFORM_URL` is refused at use: no request is made, the check is recorded as
    unreachable ("platform URL refused: …") and the usage report is not sent. An existing
    `http://` staging address must be changed to `https://`.
  - License dates (expiry, the 14-day grace window, the month fallback) are judged against the
    later of the system clock and the latest time the gateway has seen (kept in the database, and
    raised by the platform's signed `issuedAt`). Setting the clock back no longer keeps an expired
    license valid; a clock more than a day behind is logged. A system clock more than a day ahead
    of that time is only remembered after it has run for a day of uptime, so a brief jump forward
    leaves no trace; if a wrong clock did hold that long, stop the gateway and delete the
    `license_clock_high_water` row from `_meta` (docs/LICENSE-KEYS.md).
- Contributors: `npm run test:security-coverage` has a `license-state` area over
  `src/ee/license.js`, `tiers.js`, `license-diagnostics.ts` and `license-public-key.js`.
- Changed (licensing, owner-approved): the monthly AI-run cap now also meters engine use inside a
  channel's container. An SSH session into a channel counts as one AI run and is refused with the
  cap notice once the channel has used its monthly allowance. While a channel is at its cap, a
  `claude` or `codex` started inside its container (in an SSH session, a shell or a background
  shell job) is refused by the egress proxy with a message saying the monthly allowance is used;
  only the turn that reached the cap and the memory review keep their engine login (behind the
  egress proxy only: under the legacy bridge egress mode the container holds the login itself and
  the pause does not apply). A turn that
  fails before its engine starts (the container runtime, the sign-in or the environment could
  not be made ready) is no longer counted and no longer takes a thread slot. A database too busy
  to record a run no longer fails the turn: it runs, a `license_ledger_failopen` event is
  written, and the run is counted once the database is free. Usage reports now go out shortly
  after start-up, send each month's final counts after the month ends, and Settings → License and
  `get_license_status` show when the last report reached the platform, with a warning after three
  days without one. Setting the system clock back no longer starts a fresh monthly allowance.
- Changed: a shared conversation's mode, Auto, Lean and network switch are an organization
  admin's on every door of Slack, Microsoft Teams and Google Chat; a channel manager no longer
  changes them (the Settings pages show them read-only), and on Teams and Google Chat a manager
  can no longer switch a channel into Admin mode. A direct message's owner keeps their own mode
  and Auto (Lean: see below); Allow network is an organization admin's everywhere, a direct message included.
  Skill model swap stays a manager's. Access settings stay a manager's; the approved-harness lock
  an admin's. Every chat door and the agent's tools write them through the settings layer (the
  admin dashboard still writes them through its own audited routes); a run nobody started (a
  schedule, a background agent, a loop) changes none of them, and the voice agent refuses in
  words. The agent's `set_channel_bash` and `set_channel_auto_mode` are admin tools now, and
  shell access off in an Admin-mode conversation posts the admin approval card instead of a
  refusal naming a card that never came.
- Changed: the admin dashboard's conversation editor saves the mode, Auto, Lean, the network
  switch, skill model swap and the approved harnesses through the same rule as every chat door.
  The stored flags are always one coherent set (turning Admin on also turns shell access on; Auto
  on in Read-only selects Worker) and the audit row names every flag the mode moved; a direct
  message's mode is saved by name as a channel's is, and a legacy preset sent for a direct message
  is no longer ignored. A save from a session whose person is no longer an organization admin is
  refused ("Your admin session has ended …") and nothing is written.
- Changed: Lean is an organization admin's on every door, a person's own direct message included.
  A direct message's owner who is no organization admin is refused ("Only organization admins can
  change that.") on Slack, Microsoft Teams and Google Chat; a direct message whose Lean is already
  on stays on until an admin turns it off. The owner keeps their own mode and Auto.
- Fixed: a change to who may use or manage a conversation from the Microsoft Teams or Google Chat
  settings card, the Activity page's settings API or the admin editor now waits for any other
  membership change of that conversation, as Slack's form did, so it is never checked against a
  roster that changes under it.
- Docs: `docs/OPERATIONS.md` now says that the upgrade to this version removes, once, the people
  who are no ChannelGate user from named members and managers (it said the lists were not edited).
- Added: `/mode`, `/auto`, `/lean channel` and `/network` typed commands on Slack, Microsoft Teams
  and Google Chat: show the setting, or change it (`/auto on`, `/lean channel on`). A bare `/mode`
  explains the modes and whether the network switch is enforced. Lean for one thread is not built
  yet: `/lean on` without `channel` changes nothing and says so, and `/clean` stays Slack's.
- Fixed: at the first boot of this version, ids of people who are no ChannelGate user are removed
  once from conversations' named members and managers (leftovers of the retired guest grant),
  with one `channel_meta_changed` audit row per conversation changed (source
  `guest-list-cleanup`) naming the lists before and after; those names disappear from the Access
  page.
- Changed: a person's own settings (quiet-thread reminders, pending-decision summaries, reply
  mentions, starting on voice clips, voice preferences and the personal Composio account) are
  changed through one rule and one writer on every door, on Slack, Microsoft Teams and Google
  Chat, with Claude Code and with Codex. What changes for people:
  - New `/my` on every chat system lists your own settings and changes one (`/my reminders
    off`), answered only privately. A Composio key is never typed there.
  - The Microsoft Teams private settings and the Google Chat dialog and card show *My
    preferences* with an on/off button each.
  - The agent's `list_settings` and `change_setting` also show and change your own settings
    (`personal.*`).
  - Removing your Composio account removes its label too and stops it at once in runs in
    progress, wherever you remove it (Slack App Home did not stop those runs; several places kept
    the label).
  - A Composio key sent to the agent in a shared channel is no longer saved: send it in your
    direct message with the bot, or use your private settings. Composio's SDK mode refuses a
    personal key everywhere, the admin dashboard included.
  - The voice of a call changes none of these; it says where to change them.
  - The agent's `set_my_reply_mentions`, `set_my_voice_auto_start`, `set_my_composio_token` and
    `clear_my_composio_token` now work only in a turn a person started and is watching: a
    schedule, a background agent, a loop tick or a request handed on (a voice task, a request
    sent from the direct message into another conversation) is refused and changes nothing.
  - On Slack, `/my` is typed after a mention (`@agent /my`), in the direct message too: it is not
    one of the app's Slack slash commands yet.
  - Every change is audited with the same events wherever it is made (the agent's tools and the
    admin dashboard wrote none), each naming the kind of door (`via`) and the surface (`source`).

- Changed: one rule on every door for what a conversation or a thread runs on (harness,
  license, model, effort), on Slack, Microsoft Teams and Google Chat, with Claude Code and with
  Codex. What changes for people:
  - A typed `/model`, `/license` or `/effort` for a thread is no longer refused while that
    thread works ("Wait for this session’s work to finish…"). It is saved like on every other
    door and the answer says: "This session is working: the request that is running finishes
    on what it started with. Requests already queued here, and every later message, use the
    new setting." The Teams model card's Apply behaves the same.
  - A conversation default changed from inside a thread (`/model channel …`, `/license channel
    …`, `/effort channel …`, Slack's wizard, the Activity page, a voice call in a thread) now
    also resets that thread's own choice so it follows the new default, and the answer says so
    ("This session’s own model and effort were cleared: it follows the conversation’s default
    for them now.", or the whole selection, or "was started on another license, so it is now
    set to … itself"). The typed command used to leave the thread on its pin and name it; only
    Slack's wizard reset it. Slack's Settings page and the Teams and Google Chat settings card,
    which show the thread's controls beside the conversation's, are unchanged. The reset also
    happens when the default named is the one the conversation already has; in a voice call it
    is read back first ("… This session’s own model and effort would be cleared, so it follows
    the conversation’s default for them.") instead of "Nothing would change". When that thread
    is working, the answer ends with the same "the request that is running finishes on what it
    started with" sentence as a change made to the thread itself.
  - The conversation's default can be changed on the **Activity page** (the thread Settings
    panel's new **Change** choice) and in a **voice call** ("make Codex this conversation's
    default"; at a channel's top level the default is what the voice reads and changes), by
    anyone the conversation admits, as with the typed commands. The agent's `change_setting`
    tool still changes only its thread.
  - A thread's effort is kept across a change while the model that will run takes it. A typed
    `/model` to another license used to drop it even then; the `claude` / `codex` directive,
    the harness-switch card, Slack's wizard and `/resume` used to keep one the model that will
    run does not take.
  - A model must belong to the license that will run and be a name of a known shape or one
    that license lists, on every door. A model of the other harness picked in Slack's wizard
    for a thread that has no choice of its own but whose live session runs on that other
    harness is refused instead of being stored and ignored.
  - Model lists are refreshed before they are offered on every door (the typed `/model`
    answer, the chat settings pages, the Activity page, voice, the agent's tool and the admin
    page), at most once every six hours per license and gateway process. Slack's Settings
    page and the Teams and Google Chat card wait at most 300 ms for a provider and otherwise
    offer the list the gateway already holds, so a slow or unreachable provider can no longer
    make Slack's Settings modal miss the three seconds Slack allows for opening it.
  - `/license any` on a thread or conversation that stores a license keeps that license as the
    first one to try; the typed command used to store the harness's first license.
  - A thread pinned to a license that was removed since can be changed by `/model` and
    `/license` again (they answered "Thread settings changed. Reopen General…" forever).
  - Admin dashboard: with no model chosen, an effort the model that will run does not take is
    refused instead of stored and ignored, and a model only another license lists is refused.
- Audit: the events `thread_runtime_updated` and `channel_runtime_updated` are no longer
  written. Slack's Settings page and the Teams and Google Chat settings card wrote them beside
  the rows every door writes; a thread's change is one `thread_setting_changed` row and a
  conversation's one `channel_meta_changed` row. A query or export that counted the two retired
  events needs the other two. The admin dashboard's conversation rows name the signed-in admin
  account (`admin:<account>`, source `admin-ui`). A default changed from inside a thread writes
  the thread's reset as its own `thread_setting_changed` row.
- Internal: the UI intent (`src/platforms/ui-intent.ts`) describes a whole card, not only a form:
  text, a fenced preview, a person, facts, inputs, action buttons and links, made only through
  `uiCard`, `uiActionButton`, `uiLinkButton` and `uiNotice` (a form becomes one with
  `uiCardOfForm`). `src/platforms/ui-text.ts` writes any card as text. Nothing renders it yet;
  every card shown today is unchanged.
- Internal: the settings layer's per-door facts (`DoorPreserve`) and
  `src/gateway/runtime-settings.js` are removed. A chat door that resolved itself which license
  a pick means hands that over through one mechanism (`resolvedByDoor`); the Teams and Google
  Chat settings engine uses it in place of its two door facts. A session's rows are read before
  a plan awaits anything, and every door compares the rows as stored with the ones a change was
  made on.
- Internal (tests): `npm run test:browser` runs the page tests that drive a real Chromium
  (`scripts/run-browser-tests.ts`; 59 files that every other run skipped, because nothing set
  `CG_BROWSER_MODULE`). It finds Playwright and Chromium, fails in one line when either is
  missing, and CI runs it in a new `browser` job with the Playwright version pinned in
  `containers/versions.json`. Two page tests that had gone stale unnoticed were corrected: the
  Activity test that expected a stored Done to hide running work (the rule changed on
  2026-11-28), and the API page test that rejected a sentence the protocol hardening added to
  the reference. `npm run test:live-container` now includes `test/session-carry.live.test.js`.
- Internal (tests): the gaps the 2026-12-05 test audit named are closed with tests that run the
  shipped code, each one checked to fail when the behaviour is broken. Authority first: every
  control-plane tool that answers with an approval card is held, from the gate table itself, to
  asking for that card with Auto on; the skill-source tools refuse a member and a manager by
  name; the tool list over the real control socket; the user, channel and direct-message
  listings with live tokens stored; the bot-token Slack tools pinned to the signed channel; a
  person's own SSH access for a user named in an admins-only conversation. Three security
  properties that were held by matching source text are now held by behaviour: a turn's liveness
  window (`test/turn-liveness-window.test.ts`), a file swapped for a symlink between resolving
  and opening (`test/file-explorer-swap-race.test.ts`) and the homes an engine's runner is
  handed and its process is started with, in a container and in a direct-host `/sudo` thread
  (`test/run-engine-homes.test.ts`). The rest covers Microsoft Teams and Google Chat where only
  Slack was tested: the session audit row of a typed `/effort` and of the Teams Model card,
  stored-author refusals of schedules and loops, a conversation archived by a removal, reply
  buttons when the member list cannot be read, and the empty-result sentence.
- Internal (tests): `npm run test:security-coverage` holds nine more areas to a coverage floor,
  each set just under what was measured on 2026-12-05 (lines/branches/functions): control-plane
  98/86/96, egress 89/80/88, approvals 89/63/74, run-api 63/69/62, unattended-authority
  100/80/84, host-boundary 82/83/89, ssh 94/79/83, settings-layer 99/90/98, chat-endpoints
  98/82/83. The product license plane (`src/ee/`) is under no floor: that is the owner's call.
- Internal (tests): tests that no longer told anything were removed, each after a search proved
  nothing else depends on it. Unused code went with its tests (three Teams card builders and the
  Teams guide text nothing sends); five wrappers that only tests called were deleted and their
  tests now call the real function (the reply menu rule, the agent directory verifier, the
  thread completion inspection, the Claude provider error, the member roster of the admin page);
  tests and assertions whose only claim was that a removed thing is absent are gone; so are two
  tests that re-ran `npm run check:static` on the repository, one duplicated container destroy
  test, five restated lines of a per-chat-system twin and two tests that asserted next to
  nothing. No product behaviour changed.
- Added: the background memory review runs in conversations that allow only Codex. Such a
  conversation used to get no review; it is now reviewed by a short read-only Codex run (a fresh
  `codex exec --ephemeral`, the gateway's save tool and nothing else) on a license the
  conversation approves. Conversations that approve Claude Code are reviewed by Claude Code
  exactly as before, unless Claude Code is switched off in Settings: a switched-off harness no
  longer reviews, so a Codex-only installation's conversations are reviewed by Codex. The reviewer never resumes the thread's session, so it does not touch its
  prompt cache, and it runs on one fixed review model per harness: Settings gains *Memory review
  model (Codex)* beside the Claude one. Works the same on Slack, Microsoft Teams and Google Chat.
- Internal: the reviewer is an engine-contract fact (`utilityTurn`, `src/engines/utility-turn.ts`)
  instead of a direct call to the Claude runner; `runCodex` takes `ephemeral`.

- Changed (admin dashboard): the conversation editor refuses an effort the chosen model does not
  take (`effort "none" is not supported by the selected Codex model`); such a pairing used to be
  stored and ignored when the conversation ran. With a model chosen the editor already offers
  only that model's levels, so there this is seen by a script or a stale page. With NO model
  chosen (*gateway default (Settings)*) the effort is judged against the model that will run
  (see the one-rule entry above; when this entry was written it was still checked against the
  harness's whole list). A pairing stored earlier stays until the model or the effort is
  changed.
- Changed (admin dashboard): saving another *Default license* on the gateway Settings form now
  moves what follows the default, as **Make default** does: the unpinned threads of every
  conversation without a license of its own move on their next message, and
  `engine_default_changed` is logged. Before, such a save moved only new threads. The form
  asked no confirmation before it (it asks since 0.7.3; see above). The move is made right
  after the form's own write and never writes the default a second time: when somebody changed
  the default again in between, theirs stands and nothing moves. The answer carries `defaultLicense`
  (`previous`, `threadsMoving`, and `notMoved` with the reason when the threads did not move);
  a move that cannot be made never fails the stored save.
- Fixed (Slack): `/help` names the slash commands the Slack app really registers. It called
  `/status` a registered command (the manifest registers `/status-cg`) and left out `/home`;
  the sentence is now built from one list that a test holds to `slack-app-manifest.json` and to
  the handlers, in both directions. The guide also says what to do where the Slack app was not
  updated: `/license` and `/effort` (in the manifest since the typed runtime grammar) answer
  "not a valid command" there and work typed after a mention. **Slack operators:** update each
  Slack app once: re-import the manifest or add the two commands by hand (`INSTALL.md`, section
  4; the note also says how to keep the app's own name). The gateway cannot detect a Slack app
  that lacks them. Microsoft Teams and Google Chat take the typed commands and need nothing.
  Not yet updated: the `channelgate-slack-manifest` catalog skill still generates a manifest
  without the two commands; copy them from `slack-app-manifest.json`.
- Internal: the admin dashboard's conversation editor is a door of the settings layer. Its two
  saves hand `engine`, `licensePool`, `model` and `effort` to the layer and fold the prepared
  change into the write they already make (`src/web/admin-runtime-door.ts`); the admin router
  serves the layer's reads for one conversation (`GET /api/channels/:channelId/settings` and
  `.../settings/options`, admin session only), and the editor's model and effort controls ask
  them (`ui/admin/admin-ui-conversation-runtime.ts`). Stored records, answers and audit rows of
  a save are unchanged apart from the effort rule above. `makeDefaultLicense` takes the default a
  caller's own save replaced and then writes no setting. `src/web/routes/helpers.js` and `settings.js` import the model-shape
  check from `src/engines/`, so the layer-import baseline shrinks by two.
- Internal: the usage ledger, the outside-usage scan, the SSH key and session registry, agent mail
  and the incoming-call intake hold no SQL any more; each module's statements moved unchanged
  into a store beside it (`usage-store.ts`, `external-usage-store.ts`, `ssh-access-store.ts`,
  `agent-mail-store.ts`, `voice/incoming-store.ts`), with nothing stored or returned differently.
- Fixed: tightening a conversation's access no longer removes the members somebody chose, and
  never locks out the person doing it. Setting a conversation to *Admins only* or *Locked*
  used to keep only the organization admins and the people ticked in that same save. That is
  right for Slack, where the list under *Approved members* is a roster the gateway fills in by
  itself; on Microsoft Teams and Google Chat every named member was ticked by a manager, so a
  save that changed only the mode wiped the list, and a manager who was not an admin could no
  longer open their own settings. Now, on every chat system and the dashboard: the roster the
  gateway seeded (Slack only) and anyone who is not a user leave the list; approved members a
  manager chose stay; the person making the change stays and is added when the new policy
  would not admit them otherwise (under *Locked* even an admin must be named); a save that
  would leave a conversation *Locked* with nobody named is refused with an explanation; and
  the settings card, window or save bar says how many people were removed, in the same words
  everywhere. On Slack the roster still leaves as before; what is new there is that the person
  making the change is kept, and that a member a manager ticks from this release on is
  remembered as chosen and stays. On the dashboard, locking a conversation whose list would end
  up empty is now refused: tick a member in the same save, or set *Admins only* first.
- Fixed (Microsoft Teams): adding the app back to a team restores all of its channels. Removing
  the app from a team archived every channel the gateway knew there, but adding it again
  restored only the team's main conversation: the other channels stayed archived, with their
  schedules paused, until someone wrote in each. One "added", "installed", "team unarchived" or
  "team restored" event now brings back every channel that was archived with that team, and
  their schedules run again on their next due minute; a restored channel comes back on its own.
  A schedule paused for another reason stays paused.
- Fixed: a message is taken as proof that the agent is in a conversation only when the chat
  system delivered it after the removal. A message sent before the app was removed and
  processed after a restart, and a fork's opening request, no longer un-archive the
  conversation (Microsoft Teams and Google Chat).
- Fixed: schedules paused because their creator may no longer use the agent respect the
  schedule's own notice settings (no post when failure notices are off or the schedule only
  sends a direct message on a match), and a one-time schedule is cancelled and removed instead
  of staying disabled for ever.
- Fixed: after a restart, an interrupted message whose author could not be checked (the gateway
  could not read its records) no longer blocks its thread until the next restart or stops the
  other interrupted messages from resuming; the thread is asked to send the message again.
- Fixed: un-approving a person named in two conversations that share one access list no longer
  reports one of them as a failure, and the approval change is recorded even when the list of
  conversations could not be read.
- `/model`, `/license` and `/effort` are typed the same way on Slack, Microsoft Teams and Google
  Chat, with Claude Code and with Codex, and can change the conversation's default as well as
  one session: `/model [channel] [harness] [model|default]`,
  `/license [channel] [any|name[, name…]|default]`, `/effort [channel] [level|default]`.
  Without the word `channel` the command is about this session (on Slack: this thread), as
  before on Teams and Google Chat. With `channel` first it shows or changes what the whole
  conversation runs on by default (`/effort channel high`, `/model channel codex gpt-5.5`,
  `/license channel any`); `default` always means "follow the level above". Anyone who may talk
  in the conversation may use either form. A default is stored by the audited settings write
  (`channel_meta_changed`, source `chat-command`), is accepted while a session is working (the
  running request finishes on what it started with) and does not reset any session's own pins:
  when the session it was typed in keeps a pin, the answer says so and names it. New on Slack:
  `@agent /license …`, `@agent /effort …` and `@agent /model <harness> <model>` in a thread are
  answered at once (a typed `/license` used to be sent to the model as a prompt, a typed
  `/effort` said it "was removed", and `/model` with text opened the wizard); a bare `/model`
  still opens the wizard and `/engine` keeps its pointer. Slack's registered `/model` now reads
  what is typed after it, and `/effort` and `/license` are registered slash commands again: at
  the top of a conversation they show the conversation's default and change it with `channel`
  (a value without it answers how to say which is meant). **Slack operators:** the two slash
  commands exist only once the Slack app lists them. Re-import `slack-app-manifest.json` or add
  `/license` and `/effort` under Slash Commands; until then only the typed form after a mention
  works. A license an administrator named `channel`, `default` or `any` is chosen by its number
  or id, and so is one whose name begins with the word `channel` (`/license Channel sales`
  changes nothing and answers with the id to use, instead of making that license everybody's
  default). `/model channel <model>` on a conversation that follows the gateway's default (or a
  direct message's template) stores only the model: the conversation keeps following, with
  every license a turn there may move to. On Slack a license with `&`, `<` or `>` in its name
  is found by that name. Not changed here: a session's own pin is still refused while that
  session works.

- Voice calls (Gemini voice): ask "which model is this thread on?" or say "switch this thread to
  Codex", "use Opus here", "set the effort to high". The voice reads back what would change
  and the gateway makes the change only after it heard **you** say yes after that read-back in
  its own transcript of your microphone; the voice deciding on its own, a "yes" it reads out
  of a message, or one you said earlier changes nothing. A plain yes counts in English,
  Romanian, German, French, Spanish, Italian, Portuguese and Dutch ("yes", "okay", "da", "ja",
  "oui", "sí", also "yes, change it"); a yes with a condition does not, and a thread somebody
  changed while the voice was asking is left alone. It covers harness, license, model and
  effort of the one thread the call is in, on Slack, Microsoft Teams and Google Chat; not the
  conversation's default, mode, Auto or network. A change applies from the next message, posts
  one line in the thread and writes `thread_setting_changed` with door `voice` and your
  account on that chat system. With the GPT-Live voice, which has no tools, the same request
  goes to the agent as a task and the agent changes the thread with its `change_setting` tool.
- Voice calls (GPT-Live voice): a request to change harness, license, model or effort is said
  back in one sentence first and sent to the agent only after your yes, ending with "The caller
  confirmed this change."; the voice tells you the result afterwards. The agent is told to make
  such a change only when the request says you confirmed it (or the spoken exchange shows the
  read-back and your yes), and otherwise to ask. This is by instruction to the voice and the
  agent, not enforced by the gateway; the Gemini voice keeps the gateway-side confirmation.
- Activity: every thread row has a **Settings** action that shows and changes what that thread
  runs on (harness, license when there are several, model, effort), for threads on Slack,
  Microsoft Teams and Google Chat. A value the thread does not choose itself is shown with
  where it comes from. A change applies from the next message in the thread (a request that is
  running finishes on what it started with), one line is posted in the thread so the people
  there see it, and the audit event `thread_setting_changed` names the account the person
  holds on that chat system. The Actions column grew to fit the seventh button (224px by
  default, 220px minimum; a narrower saved width is raised and the other saved widths are kept).
  A form that went stale because the thread was changed somewhere
  else is refused and filled again instead of overwriting. The conversation's default is not
  changed from this page yet.
- The agent can show and change what its own thread runs on. Two new gateway tools,
  `list_settings` and `change_setting`, let a person write "use Codex for this thread", "switch
  this thread to the bigger model" or "lower the effort here" in a message, on Slack, Microsoft
  Teams and Google Chat and with Claude Code and Codex. Anyone allowed to talk in the
  conversation may ask. The change applies from the next message in that thread (the turn that
  is running finishes on what it started with) and writes one `thread_setting_changed` audit
  event naming the person. The tools reach only the thread the turn runs in, never another
  thread or the conversation's default, and work only in a turn a person started and is
  watching: a schedule, a background agent, a loop tick, an automation or a meeting-transcript
  summary is refused in words and changes nothing. Operators with a live override of the
  manual's `references/administration.md`: merge the new `list_settings` / `change_setting`
  entry, or reset the file.
- The agent is offered only the gateway tools the person it is working for can use, on Slack,
  Microsoft Teams and Google Chat and with Claude Code and Codex. The 27 tools only an
  organization admin can run (restart and update the gateway, the license key, the working
  folder, network, admin mode, skill sources and organization skills, the operating manual) and
  the 8 only a conversation's managers can run (its MCP servers, Bash, Auto, VPN, agent profile,
  skill publishing) are no longer listed for anyone else: a member's turn sees 35 fewer tools
  (on Slack 101 instead of 136), a manager's 27 fewer, an admin's the same as before. Asked for
  one of them by a member, the agent now says it needs an admin (or a manager) instead of
  calling the tool and relaying its refusal. Nothing about who MAY do what changed: every tool's
  own check and the approval gate are untouched, and a tool that is not listed still refuses in
  words when called by name. A person promoted or demoted gets the matching list on their next
  message (an open SSH session: when its harness is started again). What members can ask for
  is unchanged too: a skill or template request is still filed with `propose_skill_change`.
  Operators with a live override of the manual's `SKILL.md`: merge the two reworded routing
  rows and the new "lists only the tools the requester may use" paragraph, or reset the file.
  Internal: one audience declaration beside each of the 150 registrations
  (`src/mcp/tool-audience.ts`); a registration without one throws. No tool was renamed, merged
  or removed.
- Security: a turn nobody typed can no longer change a conversation's settings. A Microsoft
  Teams meeting-transcript summary runs in the organizer's name with the meeting's words in its
  prompt. The gateway's own tools used to treat such a turn as the run API's administrator, so a
  sentence spoken in a meeting ("turn the network on for this channel") could make the agent
  switch the conversation's network, Auto mode, shell access, working folder or connectors with
  no approval card, and leave schedules and background agents behind that later ran with that
  administrator rank. Such a turn now has no standing in those tools: it is never an
  administrator or a manager, whatever the organizer's own role, and it has no personal scope.
  It keeps what a summary needs — the conversation's files, memory, native posts and file
  delivery, and the approval card for the harness's own tool requests, now asked in the
  organizer's name — and nothing else: no settings, schedules or reminders, background work,
  skill catalog, secrets, email or file links. Reply to the summary to ask for any of those
  yourself. The organizer's role answers no approval either: in an Admin-mode conversation a
  summary organized by an administrator used to have every tool request (a shell command, a
  connector call) approved with no card, and now waits for a person's click like any member's;
  only the conversation's own Auto mode, or an approval a person already gave there for that
  tool, still answers without one. Runs started through the run API with the organization key,
  the schedules and background agents they create, a message from another conversation's agent
  and every turn a person writes are unchanged.
  Internal: only a run whose own author is the `api` principal gets that principal's standing
  (`ctxFromClaims` in `src/mcp/gateway-server.js`); any other capability the daemon signed with
  `principalTrusted: false` keeps its author id for the audit trail and gets the delivered agent
  message's tool surface, and its approval requests carry a posture with Admin off. Behind the
  reduced surface, the schedule, personal-skill, SSH-key and Composio-staging handlers refuse
  such a run themselves. A capability that fails verification keeps its tool list, so every call
  still answers with the reason it was rejected. `test/unvouched-run-standing.test.ts`.
- Changing what one session runs on from the settings card now writes a `thread_setting_changed`
  audit event on Microsoft Teams and Google Chat too, with Claude Code and with Codex: the
  General card's **Apply to thread**, a card that saves one field at a time, the typed Google
  Chat `/settings harness|license|model|effort …`, the Google Chat model dialog, and **Follow
  channel default**, which logged nothing until now. The row names the session, the account,
  the door (`menu`), the surface (`teams_settings`, `googlechat_settings` or
  `googlechat_settings_dialog`) and each setting that moved with its value before and after. It
  is written next to `thread_runtime_updated`, which stays as it was; a refusal and an Apply
  that changes nothing write none. A conversation's default keeps its one `channel_meta_changed`
  row, and an Apply that saves the default and access settings together is still one write.
  What is stored, what the card says and every refusal text are unchanged. Two things are
  refused that used to go through: a person whose access was removed is now also checked
  directly before a session's rows are written, and a single field or a reset that finds other
  values than it read is refused ("… changed. Reopen General before applying your changes.")
  instead of overwriting them. The license a harness named with no license step starts on, a
  selection the card did not change (a since-removed license in a session's list and the
  session's recorded license move included) and the error a failed roster check throws (which
  decides what Google Chat shows) are exactly as before.
- Internal: the Teams and Google Chat settings engine writes harness, license, model and effort
  through the settings layer (`src/platforms/msteams/settings-door.ts`). Three additions to the
  layer for it: a conversation default that is cleared together with a model and an effort is
  judged on the license it is handed to, no longer on the one it is leaving; a door may declare
  that it judged the effort itself (`DoorPreserve.effortCheck: "door"`), which this engine does
  because its form also counts the model a direct message takes from its template, and such an
  effort is stored as handed over; and a door may declare that it resolved the selection itself
  (`DoorPreserve.selection: "door"`), whose license list (the license to run on, then `any` or
  the ones to move to) is stored as handed over instead of being read as a pick, because no
  pick names "this license first, then any other".
- Audit: every way a thread's harness, license, model or effort is changed from Slack now writes
  one `thread_setting_changed` event naming the person, the door and each setting that moved:
  the `/model` wizard (source `slack-runtime-picker`), the Settings page's thread controls and
  its thread reset (`slack-settings`, beside the `thread_runtime_updated` row the page already
  wrote), a model or effort shortcut (`slack-shortcut`) and `/resume` (`slack-resume`); and, on
  Slack, Microsoft Teams and Google Chat alike, the `claude` / `codex` directive (`directive`)
  and **Switch** on the harness-switch card (`harness-switch-card`). A change of nothing and a
  refusal write none. What these store, what they answer and who may use them is unchanged,
  with Claude Code and with Codex; the Slack Settings page's `channel_meta_changed` rows for its
  runtime controls now carry the conversation's id.
- A typed `/model`, `/license` or `/effort` that changes what a session runs on now writes one
  `thread_setting_changed` audit event (Microsoft Teams and Google Chat, and the Teams Model
  card's Apply; Claude Code and Codex alike): the session, who typed it, the door (`command`),
  the source (`chat-command`) and each setting that moved with its value before and after. A
  read, a refusal and a command that changes nothing write none. Their answers, refusals and
  stored rows are unchanged.
- Internal: the settings layer (`src/gateway/settings/`), first slice. One service shows and
  changes settings for every door, with authority judged in the layer on live records and again
  at the write; a registry in which a setting exists only when declared for all six doors; the
  four runtime settings and their writer; `changeThreadRuntime` in `thread-engine.js`;
  `isValidModel` in `src/engines/model-shape.ts`; JSON routes in `src/web/settings-api.ts`
  (mounted by no page yet; a read the page's admission refuses answers 403 like a refused
  change). A prepared change that is held before it commits is refused as stale when what it
  was planned on is no longer stored, and what a write really moves is judged inside its
  transaction on the direction it has then. Only the typed runtime commands are re-pointed;
  `src/gateway/runtime-settings.js` re-exports its four names from the layer.
  `test/settings-runtime-characterization.test.ts` records every answer and stored row of the
  three commands before the move.
- Internal: four core modules no longer prepare SQL. The 61 statements of
  `src/gateway/active-runs.js`, `followups.js`, `api-runs.js` and `src/platforms/durable-inbox.js`
  moved, text, order and transactions unchanged, into `active-runs-store.ts`,
  `followups-store.ts`, `api-runs-store.ts` and `inbound-event-store.ts`; `npm run check:static`
  gained a fifth shrinking record, `sqlCoreFiles`: the files under `src/` that prepare SQL outside
  a store module (52), which a new file may not join.
- Internal (no behavior change): the chat systems and the web layer no longer prepare SQL. The
  74 statements in 17 files under `src/slack/`, `src/platforms/msteams/`,
  `src/platforms/googlechat/` and `src/web/` moved, text and order unchanged, behind store
  functions: into the table's owning module where one existed, otherwise into six
  `src/gateway/*-store.ts` modules. The SQL placement record in
  `scripts/guard-rail-baseline.json` is empty, so a new `.prepare(` call there fails
  `npm run check:static`.
- The Activity dashboard now opens for a conversation's named guests too, on Slack, Microsoft
  Teams and Google Chat: a person on a conversation's guest list who is a current member there
  can send `/dashboard` (or press **📊 Dashboard** under a reply) in that conversation and gets
  their own private sign-in link. Their Activity shows only the conversations that name them
  (their own threads there), their own settings and personal connections, and the automations
  they created there; everything else, voice calls included, stays with approved users.
  Removing them from the guest list, or their leaving the conversation, takes it away on the
  next request. Nothing changes for approved users, and who may talk is unchanged. A named
  guest who has never messaged the agent is told to write a message first; a member list that
  cannot be read for a moment shows nothing and does not end the guest's session.
- Internal: the guest rule is one module (`src/gateway/activity-guests.ts`); a guest's session
  reaches only the routes on an explicit list in `src/web/activity.js`.
- **One kind of user. Read this before upgrading if you use channel guests.** Only organization
  admins and approved users can talk to the agent, in channels and direct messages alike, on
  Slack, Microsoft Teams and Google Chat. Two things are removed:
  - **Channel guests.** A person who is not an approved user and was named on a channel's list
    (**Guest access — named users**) is no longer admitted there. Nobody is approved or removed
    by the upgrade. The list is now **Named members**: admins and approved users the channel
    admits whatever its access setting, which is how you let chosen people into an *Admins only*
    or *Locked* channel. People who are not approved users cannot be added to it, on any
    settings surface (Slack, the Teams and Google Chat settings cards, the admin dashboard: the
    save is refused in words). A person already on a list who is not approved stays listed,
    admitted nowhere, and can be unticked; **if an admin later approves them as a user, every
    restricted channel that still names them admits them**, so review those lists (the
    dashboard marks such a person "listed, not admitted until an admin approves them as a
    user").
  - **"Everyone in this channel"**, added earlier in this development line. A channel (or the
    default for new channels) stored that way behaves as **Approved members** from the first
    start. Every access control now offers *Approved members*, *Admins only* and *Locked —
    named members only*.
- When a person who is not approved writes to the agent in a channel, the organization's admins
  get one card there: **"Approve <name> as a ChannelGate user?"**. Approving makes the person an
  approved user, exactly as on the Users page: they can use the agent in that channel, in any
  channel open to approved members that they are in, and in their own direct message. Only an
  organization admin can approve or decline it; a channel manager cannot. One card per person
  across the gateway; a declined request is not asked again for a day. The person sends their
  message again after approval. The card also says how many restricted channels already named
  the person when it was posted, since approval opens those too; the number is counted again
  when the admin decides and the card's result gives it. An admin can decide it in whichever channel it
  was posted, and on the dashboard's Approvals page; a message the person sends elsewhere says
  where the request waits, and a card left in an archived channel is replaced by a new one on
  their next message. No card is posted for a direct message, or in an *Admins only* or
  *Locked* channel that does not name the person. On Google Chat connected over Pub/Sub (no
  card clicks) the request is announced once without buttons and decided on the dashboard's
  Approvals page.
- **Automation of a person who is no longer a user stops.** A schedule, reminder or loop fires
  as the person who created it; when that person may no longer use the agent in the conversation
  (un-approved, taken off a restricted channel's named members, excluded, or a former channel
  guest), the next fire does not run: the schedule is **paused** and the conversation gets one
  notice saying so. A current user can create it again, or an admin can approve its creator again
  and resume it; nothing resumes on its own. The same check stops a background agent or job
  from starting for such a person (also when its approval card is clicked later), the turn that
  would continue a finished background job, and the replay of a message a gateway restart
  interrupted; each says so once in the thread. **After upgrading, expect schedules created by
  former guests to pause at their next fire**; `docs/OPERATIONS.md` has the query that lists
  paused ones. Work owned by the run API or by another channel's agent is unaffected.
- **Named members no longer keep people nobody chose.** Three changes, the same on Slack,
  Microsoft Teams, Google Chat and the admin dashboard:
  - Switching a channel from *Approved members* to *Admins only* or *Locked* now clears its
    named members down to the organization admins and the people ticked in that same save.
    Before, people who were not approved users stayed on the list, and a later approval let them
    straight into the restricted channel. Tick the people you want to keep after narrowing.
  - **Un-approving a person removes them from every channel's named members** (also when the
    admin role is taken from someone who is not approved). Approving them again later does not
    put them back. The Users page says which channels they were removed from; each removal is
    in the Audit feed as a channel settings change.
  - Approving a person on the Users page now says which restricted channels already named them
    and admit them from that moment; the `user_approved` event lists them (`namedIn`). User
    approvals and un-approvals now show in the Activity page's Admin & security events.
- The card that asks an admin to approve a person, and the channel's own access card, are now
  also posted in conversations that have no threads (a Microsoft Teams group chat, a Google
  Chat conversation whose message carries no thread): they appear in the conversation itself.
  Before, the person was refused there and no card was posted.
- **Microsoft Teams and Google Chat now record when the agent is removed from a conversation**,
  as Slack always has: the conversation is marked Archived on the admin dashboard, its schedules
  pause, turns there are refused, and it comes back when the agent is added again or a message
  arrives from it (`conversation_archived` / `conversation_restored` in the Audit feed). Teams:
  the bot removed, the app uninstalled, a channel or team deleted; Google Chat: the app removed
  from a space. A team-wide Teams removal marks the team's own conversation and the channels
  that have a Graph subscription. With this, a pending "approve this person" card left in a
  conversation the agent was removed from is replaced by a new one on the person's next message
  on every chat system, not only on Slack; the old card now says it was replaced.
- Approving or un-approving a person on the dashboard's Users page is now in the Audit feed
  (`user_approved` / `user_unapproved`, with who decided), the same event the card writes.
- The channel's own card ("Allow <name> to use the agent in this channel?") is now for approved
  users only: it adds an approved user to an *Admins only* or *Locked* channel's named members.
- To see who is affected by the upgrade, `docs/OPERATIONS.md` → *Who may use the agent* has two
  database queries: the channels stored as "everyone", and the people named on a channel's list
  who are not approved users. Approve the ones who should keep working on the Users page.
- The Activity dashboard for a conversation's named guests, added earlier in this development
  line, is withdrawn with the guest: Activity is for approved users and admins.
- Internal: `isAuthorized()` admits nobody who is neither an admin nor approved;
  `isIndividuallyAuthorized` and `admittedByOpenAccess` are removed; a stored `everyone` is read
  through `channelAccessOf()` and rewritten on the record's next save;
  `src/gateway/user-approval-requests.ts` is the card and `src/gateway/access-requests.ts` picks
  between it and the channel's card; the Users page and the card share
  `setManualUserApproval()` (`src/config/user-approval.ts`); the audited settings write refuses
  adding a person who is not approved to `allowedUsers`; new audit events
  `user_approval_requested`, `user_approval_request_retired`, `user_approved` and
  `user_unapproved`; a new security coverage area `access-requests`.
- Slack, after a gateway restart: a turn that is picked up again now behaves like any other turn.
  If its harness process dies it is resumed once automatically instead of ending on "I tried to
  resume … but it failed"; stopping it carries your request into your next message in the
  thread; `/context` works after its answer; and a failed resume is in the Audit feed
  (`run_error`) before the notice is posted. The restart notice, the retry limit and everything
  about delivery are unchanged. Its author can now also get the quiet-thread reminder for that
  thread, like after any answer.
- A turn cut off by the gateway's own restart no longer posts "resuming automatically where it
  left off…" just before the gateway exits (Slack, Teams and Google Chat); it is picked up after
  the restart as before.
  Internal: the replay moved from `src/gateway/active-runs.js` to `src/slack/run-recovery.ts`
  and runs through the shared turn lifecycle (`resumeAdmittedTurn`); four layer crossings are
  gone from the baseline; `test/slack-recovery-characterization.test.ts` records every replay
  end before and after the move.
- Slack threads answer **`/tasks`** (what is running and queued in the thread, and its loop)
  and **`/loop`**, **`/loop status`** and **`/loop stop`** (show the thread's loop; end only the
  loop and leave people's requests running), as Microsoft Teams and Google Chat already did. In
  a channel use `@agent /tasks`. `/loop <interval> <task>` still starts a loop on Claude Code; a
  bare `/loop`, which used to be sent to the harness as a prompt, now shows the thread's loop.
  Slack's `/help` lists both.
- Internal: `/help`, `/tasks`, `/compact`, `/loop`, `/model`, `/license`, `/effort` and
  `/harnesses` moved into the command registry (`src/gateway/commands.ts`) beside `/clear`,
  `/stop`, `/context` and `/status`. Each is declared once and each chat system only words the
  answer; the command list of Slack's guide and the shared one-line `/help` are generated from
  the declarations. Every previous answer is unchanged to the character
  (`test/command-text-identity.test.ts`). Contributors: a new typed command is one
  `defineCommand` entry plus its wording in `src/slack/command-replies.ts` and
  `src/platforms/command-replies.ts`.
- **📊 Dashboard** and **📞 Call** under an agent reply now work for anyone who has access to
  that conversation, on Slack, Microsoft Teams and Google Chat alike, not only for the person
  who asked (Teams and Google Chat used to refuse everyone else). Whoever presses the button
  gets a private link for their own account; a person who may not talk in the conversation gets
  a private refusal and no link. Files, Variables and Settings are unchanged.
- The "returned an empty result" error now names the harness that really ran (for example
  "Codex returned an empty result …", and after an automatic switch the harness that took
  over), on every chat system and in Slack's resume notice after a restart.
- Question forms: when an organization admin answers or cancels a form for someone else, the
  closed card now says so on Slack too ("Answers submitted by <admin> (organization admin) on
  behalf of <requester>"), as on Microsoft Teams and Google Chat, and the agent is told who
  supplied the answers on all three.
- Internal: one reply-button predicate (`replyButtonAccess`), one empty-result sentence
  (`emptyResultText`) and one answered-by line (`questionOutcomeLine`) in the core; each chat
  system's handler and card call them.
- A license or harness that takes a turn over (the next license of the selection, or the other
  harness) now behaves like the turn's own attempt in three places where it did not:
  - It is handed the credential of the license that runs. A takeover was handed the gateway's
    relayed Claude login whenever the license that failed used it, also when the license taking
    over was a second Claude license or Codex. Those licenses sign in on their own and did not
    use it, but it had no place in their run. A license that cannot sign in still refuses the
    takeover before anything starts, with what to fix.
  - A forked thread whose first turn is taken over no longer loses the thread it was forked
    from: the new session cannot fork the other license's session, so it starts fresh with the
    copy of the source thread's history in front of the request.
  - A takeover whose own saved session no longer exists starts a fresh one with the thread's
    history, as a turn's own lost session always did. It used to start with the request alone.
  Internal: one prompt chain for every attempt, and the plan of a takeover names what is
  inherently its own (the hand-over note, never `/compact`, never a native fork).
- Tool permissions (Claude Code): the gateway's own tools are now pre-approved one by one in a
  channel's generated settings, never as a whole server. The bare `mcp__gateway` rule, which
  admitted every gateway tool whether or not it was listed, is no longer written. Every tool that
  exists today is listed, each of the 23 that had never been listed with a recorded reason
  (read-only, acts only for the person asking, already behind the gateway's own approval, or can
  only take access away), so nothing you use changes. A gateway tool added later asks for
  approval until it is reviewed. Existing conversations pick this up on their next message.
  Codex admits the gateway's tools as before; both harnesses run the same set.
- Stopping a request: on Microsoft Teams and Google Chat the request you stopped is now carried
  into your next message in that session, once, as it already was on Slack. "Make that shorter"
  after a stop works without repeating the request. `/clear` forgets it. A message re-run after
  a gateway restart still carries it.
- When the harness process dies mid-turn, Microsoft Teams and Google Chat now resume the turn
  once on their own, as Slack does, and say so in the thread ("resuming automatically where it
  left off…"). A second death is reported as the error.
- A turn that ends with no output and zero tokens is now reported as an error with what to do
  next on Microsoft Teams and Google Chat too, instead of an answer reading "(no output)".
- A final answer that could not be posted is no longer reported as a failed run on Slack: it is
  retried and arrives, as on Microsoft Teams and Google Chat. The Audit feed records each failed
  send (`answer_delivery_retry`) and an answer that was given up on
  (`answer_delivery_abandoned`).
- Slack, after a gateway restart: a resumed message that returns nothing now gives the same
  hint as any other turn, and a failure beside an answer that was already saved is no longer
  announced as "it failed, send it again".
- Audit feed: on Slack `run_error` is now written before the error message is posted, as on the
  other chat systems.
- Internal: the stopped-request context, the automatic resume, the empty-result rule and the
  delivery rule live once in the shared turn lifecycle; the lifecycle traces record posts and
  audit events as one ordered list.
- Activity dashboard: it now opens from Microsoft Teams and Google Chat, not only from Slack, and
  it no longer needs Slack to be connected. Type `/dashboard` (or `/home`; in a Slack channel
  mention the agent first, as for `/home`) to get your own
  sign-in link, or press **📊 Dashboard** under an agent reply; `/call` and **📞 Call** give a
  private link that opens a voice call on that conversation's thread, on any of the three chat
  systems. The link is only ever sent privately (Slack: a message only you see; Google Chat: a
  private message or card; Teams: your personal chat, or a window only you see), is for the
  account that asked, expires after ten minutes, and is refused for anyone not approved.
  You are signed in as that one account: you see its chat system's conversations, plus those of
  the accounts an administrator linked to you on the Users page. Accounts are never matched by
  name or e-mail. Administrator-only actions follow the signed-in account's own current role.
  While one chat system is disconnected its conversations are hidden and a session signed in
  from it is refused; the others keep working. Rows on the Automations board link to the run's
  thread on its own chat system.
  A Teams or Google Chat person who already signed in through `/home` keeps their session,
  passkeys and call history: one database migration (70) moves those rows to the account's own
  chat system.
  On Teams and Google Chat the Dashboard and Call buttons under a reply work only for the person
  who asked (others type the command). On Google Chat the buttons need the HTTP endpoint
  connection; over Pub/Sub use the typed commands.
- Activity dashboard: the Skills, Automations and Settings → API tokens pages now list Microsoft
  Teams and Google Chat conversations too, named with their chat system. A conversation there is
  shown only to a person whose linked account on that chat system is approved, admitted by the
  channel's access policy and a current member; without a link, a readable member roster or a
  connected transport nothing is shown. Inside it, what you may see and change is what that
  linked account may, not what your Slack account may. The ROI page counts skill uses and spend
  in the same conversations. The lists reuse a membership answer for up to a minute; opening a
  conversation always checks it again. On the Calls page a thread a call visited on Microsoft
  Teams or Google Chat is now a link to that thread when your linked account may still open it.
- Operating manual: on Microsoft Teams and Google Chat the manual's index no longer lists pages
  that are not in the agent's folder (tables, charts, canvases; the questions page too on a
  Google Chat connection that cannot show a question form).
- Internal: the usage ledger's task kind of an automated Teams or Google Chat turn is derived
  from the turn's origin (today's meeting-transcript value is unchanged).
- Questions: the agent can now ask its clarification questions as a form on Microsoft Teams and
  on Google Chat, as it already did on Slack. One card in the thread holds every question (pick
  one, pick several, or write an answer) with Submit answers and Cancel; after Submit the agent
  continues with exactly those answers. Only the person who was asked can answer or cancel.
  Replying in the thread instead of using the card also counts as the answer, as on Slack: the
  card closes with "Continued with your reply in the thread", and `/stop` or `/clear` closes it
  too and says "Pending questions were cancelled".
  Limit: on Google Chat this needs the HTTP endpoint connection (over Pub/Sub Google delivers no
  button clicks, so the agent keeps asking in plain text). Slack's cards and forms are unchanged.
- Questions: on Microsoft Teams and Google Chat an organization admin who is in the conversation
  can now answer or cancel someone else's question form, as on Slack. The agent still continues
  as the person who was asked; the card and the agent are told who answered ("Answers submitted
  by <admin> (organization admin) on behalf of <name>"). Everyone else is told privately that
  only the requester or an organization admin can answer.
- Questions: a scheduled task can now ask its creator with a form on Microsoft Teams and Google
  Chat (HTTP endpoint connection) too. The card appears where the schedule delivers (its thread,
  or the conversation), and the answers continue that scheduled run. In a Teams group chat a
  typed answer continues it when it is a reply quoting the card; in a Google Chat group chat or
  space without threads use the card's Submit. If the creator lost access before the answers
  ran, the thread says so in one sentence instead of showing a run error.
- Questions: after a gateway restart, a question form the interrupted request had just asked is
  no longer closed as "Continued with your reply in the thread" on Microsoft Teams and Google
  Chat. It stays open until someone answers it.

- Self-diagnosis: with a diagnosis channel set in Settings, a failed request on Microsoft Teams
  or Google Chat now opens the same 🩺 root-cause thread there as a failed Slack request does,
  under the same rules (one per half hour, never for a usage limit, a sign-in problem, an outage
  or a request you stopped, and it proposes a fix without applying one). The card names the chat
  system and the conversation; for now it links the failed thread on Slack only. The diagnosis
  channel may be on any connected chat system. Slack is unchanged.

- Restarts: a request that was being worked on when the gateway restarted is now picked up again
  on Microsoft Teams and Google Chat, as it already was on Slack. The thread says "I was
  interrupted by a gateway restart… picking it back up now" and the answer follows in the same
  session. This happens once per request: if a restart interrupts it again, the thread is told and
  nothing more runs on its own (Teams still offers Run again). A request you stopped is never
  picked up again.
- Voice calls: Gemini 4 Live (`gemini-4-live`) is the new default voice model. It costs the same
  as Gemini 3.8 Live and answers faster. An install that had saved 3.8 Live under Settings → Voice
  calls keeps it until an admin selects Gemini 4 Live; 3.8 Live remains available.

- Security: on an install that authenticates Claude with an API key in the daemon's environment
  (`ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in `service.env`), a channel container behind the
  egress proxy no longer holds that key. It holds a placeholder under the same name, which the
  proxy swaps for the current key on `api.anthropic.com` only, while the conversation has work
  running; `printenv` in a channel shows `cgph_r…` instead of the key. Claude turns work as
  before. What changes: a script in a channel that sent `$ANTHROPIC_API_KEY` to a server other
  than `api.anthropic.com` now sends a useless string, and in a conversation whose approved
  harnesses leave Claude out the variable no longer works at all. Nothing changes with the legacy
  open network, in a channel with the raw network, on a `/sudo` host thread, for a key that
  belongs to a custom `ANTHROPIC_BASE_URL`, or for sign-in (subscription) installs.
  `OPENAI_API_KEY` and `CODEX_API_KEY` in the daemon's environment are still passed to containers
  as before.

- Security: a personal secret now also pauses while a run nobody owns is working in the same
  conversation — a run started through the run API with the organization key, by another
  agent's message or by a meeting-transcript automation — and, for the moment it takes, during
  the memory review that follows another person's reply. Until now only another person's turn,
  background job or SSH session paused it. The refusal says what the secret is waiting for
  (`403 unattended-run-active` or `memory-review-active`) and it works again when that run
  ends; the memory review after your own reply does not pause your secrets. If a conversation
  receives long API runs while people use personal secrets there, give the automation its own
  conversation or store the credential as a conversation secret.

- Security: a channel can no longer call the gateway that runs it. Requests from a channel
  container to the gateway's own Public URL — the run API, the admin API, approval links, upload
  and editor pages, the skills endpoint — are now refused with `403 gateway-self`; only a public
  file link (`/f/<token>`) can still be fetched there. If a channel of yours started runs by
  calling `POST /api/runs` on its own gateway, start them from outside the channel or use a
  schedule or background task instead. Other gateways and other sites are unaffected.

- Security: a secret the egress proxy swapped in is now also scrubbed out of a compressed
  response. A server that answered with gzip, deflate, Brotli or zstd although the proxy asked
  for an uncompressed body used to hand an echoed credential back to the container unread; such
  a body is now decoded, scrubbed and delivered uncompressed. A body that does not decode as its
  header says is passed through exactly as it was sent.

- Security: an approval card for a permission the model asked for by calling the permission
  tool itself (rather than by trying to run a tool) now offers only **Approve once** and
  **Deny** and is labelled *Permission asked for by the model*. It can no longer be approved
  "for this thread" or "forever". Requests raised by Claude Code for a tool it tried to run are
  unchanged.
- Security, Microsoft Teams: the endpoint now refuses activities from another Microsoft 365
  organization when a tenant ID is saved, and tokens signed by a key that is not endorsed for
  Teams. A connection without a tenant ID still accepts every organization and now says so on
  its status line; save the tenant ID to restrict it.
- Security, Google Chat: once your app has signed an endpoint request as itself (project-number
  audience or the add-on's service account), requests signed only by Google's shared Chat
  account for the URL are refused. Standalone apps should use the *Project Number* audience; a
  connection that can only verify the URL audience says so on its status line. If you switch a
  standalone app back to the *HTTP endpoint URL* audience, clear the project number in Settings.
- Run API: an `idempotencyKey` is matched only against runs started by a token of the same
  conversation (the organization-wide key has its own key space), and `GET /api/runs?limit=N`
  with a channel token returns that conversation's N newest runs. Clients that reused one key
  across two conversations' tokens now get one run per conversation.
- Security, Slack: an approval button decides only from the card its approval was posted as.
- Security: the Activity dashboard accepts its CSRF token only in the `X-CG-CSRF` header, never
  in the URL. Reload an Activity tab that was open during the update; until then a call does not
  suspend when that tab is hidden. The Resume page now carries a Content-Security-Policy, and a
  gateway tool connection's tool surface is taken only from its signed run capability.
- Attachments: an attached video now tells the agent to use the built-in video analyzer (frames
  plus a timestamped transcript) instead of installing its own tools, on Slack, Microsoft Teams,
  Google Chat and the HTTP run API. Files attached in Microsoft Teams and Google Chat are now
  named in the agent's prompt the same way as in Slack.

- Audit: refused Run API starts now appear in Activity with their status and a redacted reason,
  including keyed triggers refused while chat is disconnected. Slack admin disconnect/reconnect
  actions now record the same platform connection events as the other chat systems.

- Tokens: asking the agent for an API token or a skill catalog token (`create_api_token`,
  `create_my_skill_token`) now works only in a turn you started by writing in the conversation.
  A schedule, a loop, a background agent, a follow-up the gateway started, a run started through
  the HTTP run API, a voice or relayed request and an SSH session are refused, with the reason
  and what to do instead. Every token the agent creates is announced in the thread: who created
  it, its name and id, never its value. Listing and revoking are unchanged, and so are tokens
  created from Slack Settings or the Activity dashboard.
- Settings: a conversation's shared Composio account and its Make toolbox can be set, replaced
  or removed only by the conversation's managers or an admin (in a direct message, by its
  owner), in Slack Settings, the Microsoft Teams and Google Chat settings and the private
  browser settings. Everyone else still sees whether each is connected, without the controls.
  The same applies to a thread's own connection in Teams and Google Chat. Your own account under
  You is unchanged. In a channel that only admins manage, members who set these before now ask
  an admin or a manager.
- SSH access: "enable SSH access for me" is immediate only for an admin, a channel manager and
  the owner of a direct message. Anyone else's request, a named guest's included, posts an
  approval card in the thread, and the access is enabled when a channel manager or an admin
  approves it; the requester cannot approve their own, and Auto mode does not. This is asked
  every time someone without access asks, so access that was removed does not come back
  without a new approval. Removing your own access and registering keys stay immediate.

- Contributors: `npm run check:static` now also fails on a new comparison with a chat system's
  name outside the chat folders, a new comparison with a harness name outside `src/engines/`, a
  new SQL statement in a chat folder, `src/web/` or `src/mcp/`, and a new JavaScript file under
  `src/`. Today's sites are recorded in `scripts/guard-rail-baseline.json` and may only shrink
  (`node scripts/static-guard-rails.mjs --prune` after removing one). No gateway behaviour changes.
- Internal (checks only, no behavior change): every gateway tool is now declared in one of two
  lists in `src/gateway/mcp-catalog.js` — `GATEWAY_TOOL_NAMES`, or the new
  `GATEWAY_TOOLS_NOT_INDIVIDUALLY_ALLOWED` holding the 23 registered tools that were in neither —
  and the parity test discovers every module under `src/mcp/tools/` instead of a fixed list of 15.
  Which tools Claude Code runs without a prompt is unchanged.
- Microsoft Teams and Google Chat: Settings → *How a failover happens* = Ask is now honoured
  there. Until now a Teams or Google Chat turn always switched harness on its own; with Ask set,
  a turn that fails before doing anything (a usage limit, a lost sign-in, a provider that stayed
  unavailable) now posts a card with *Switch to …* / *Try … again* and nothing runs until the
  sender, or an admin in the conversation, presses one. Switch keeps the thread on the other
  harness. Expect these cards if you had set Ask; set it to Auto to keep the old behaviour.
  Google Chat connected over Pub/Sub cannot receive button presses, so it keeps switching
  automatically, as do turns nobody typed. A thread pinned to a harness is never switched.
  The message runs again as it was delivered, files included; `/stop` drops a waiting card. A
  gateway restart leaves a waiting card as it is (nothing runs until it is pressed), and a
  chosen run the restart interrupts is picked up again once on the harness you chose, like any
  request; interrupted a second time, the thread is told (Teams still offers Run again).
- Internal (a move, no behavior change): three modules the gateway core shares left the Slack
  folder. `deliverResult` and `postNoticeWithMenu` are in `src/platforms/deliver.ts` (Slack's own
  rendering stays in `src/slack/deliver.js`, reached through the Slack adapter), the session-key
  rule `isSlackTs`/`slackThreadFor` is `src/platforms/thread-keys.ts`, and the composed-reply
  tool names and section model are `src/platforms/reply-blocks.ts` (the Block Kit renderer stays
  in `src/slack/reply-blocks.js`). The recorded imports of a chat system from outside it drop
  from 103 to 83.
- Internal (a move, no behavior change): the approval decision engine left the Slack folder for
  `src/gateway/approvals.ts` (`requestApproval`, `applyApprovalDecision`, `canResolveApproval`,
  `lookupApproval`, `listPendingApprovals`, `handlePlatformApproval`, the durable executor).
  `src/slack/approvals.js` keeps the Block Kit cards, the Slack API calls and the Bolt handlers,
  and registers as the engine's card renderer; Teams, Google Chat, the admin API and the
  approval links import the engine. The shim `src/slack/thread-keys.js` is gone. The recorded
  imports of a chat system from outside it drop from 83 to 79.
- Internal (a move, no behavior change): the channel file rules left the Slack folder for
  `src/gateway/channel-files.ts` (the file root and its mounts, path containment, no-follow
  opens, protected and export names, listing, preview, edit, create, browser upload and the
  "may write" rule `canEditChannelFiles`), unchanged and now typed. `src/slack/file-explorer.js`
  keeps the Block Kit views and re-exports the core; the Teams and Google Chat explorers, the
  browser download, edit and upload doors, the export paths and the workspace read tools import
  the core. The gateway's three callers of Slack's mention directory ask
  `src/platforms/mention-directory.ts`, and the Teams and Google Chat adapters take
  `normalizeName` from `src/platforms/format/mentions.js`. The recorded imports of a chat system
  from outside it drop from 78 to 61.
- Internal (types and derivation only, no behavior change): every fact the gateway decides from
  a run's origin is declared in one typed table, `src/gateway/origins.ts`, and the run origins,
  principal kinds and the interactive, escalatable, automated and delegated lists are views of
  it; a chat system's foreground origin is read from the table instead of built from its name.
  `src/gateway/principal.ts` adds a `Principal` that carries identity only and reads the current
  role from the store at every call. The product license's exemption list is unchanged.
- Internal (no behavior change): which built-in MCP servers a run receives (the gateway control
  server, the two Composio identities, the Make toolbox, custom MCP connections) and whether the
  daemon relays each is now decided once, in `src/gateway/mcp-plan.ts`; the JSON written for
  Claude Code and the `-c` overrides passed to Codex both encode that plan, and
  `test/mcp-server-set-parity.test.js` holds the two to the same server names and transports.
  Both outputs are unchanged for stored configuration. One correction for direct callers: a custom
  MCP record that fails the store's validation is no longer named in Codex's arguments (the daemon
  had never registered it, so it could only fail to start).
- Internal (no behavior change): what `runMessage` accepts is declared as the `TurnRequest`
  interface in `src/gateway/turn-request.ts` (every key, its type, whether it is required and what
  it does), and the TypeScript callers are checked against it. The context one attempt hands its
  harness is built by one function, `buildAttemptContext` in `src/gateway/attempt-context.ts`,
  for the turn's own attempt and for a harness or license that takes the turn over; the two
  hand-copied objects it replaces are gone. `test/turn-request.test.ts` fails when the orchestrator
  and the interface disagree on a key, and `test/run-attempt-context.test.ts` compares the context
  of both attempts with a recorded one for ten kinds of turn.
- Internal (no behavior change): everything the run orchestrator decides before a turn's first
  attempt is now 23 named stages in `src/gateway/run-stages/` (TypeScript), each taking the typed
  context so far and returning the facts it adds or ending the turn; one list in
  `src/gateway/run.js`, `PRE_ATTEMPT_STAGES`, is the order of a turn's checks, and it is exactly
  the order they had inline. Product license admission is its own stage, `admitProductLicense`,
  the only caller of `licenseAdmission()`; nothing in `src/ee/` changed, and every later stage
  requires its result by type and at run time. `test/run-stages.test.ts` pins the list and the
  admission's place in it, and `test/run-pre-attempt-refusals.test.ts` compares 24 ways a turn
  ends before its first attempt (result or error, events, whether anything was resolved or
  started) with a copy recorded before the split; its header names the six endings a test cannot
  drive. The run slot, the attempt, recovery and failover are still one function.
- Internal (no behavior change): the rest of the run orchestrator is typed modules in
  `src/gateway/run-attempts/`. One function, `runAttempt`, runs the turn's own attempt, each
  license of the pool and a takeover by the other harness; what differs between them is a typed
  plan (the differences left open at the time are settled in the takeover entry above).
  What a turn does after a failed attempt (retry on the same license, the next license, ask, take
  over, fail) is decided by pure functions in `failover.ts` (`test/run-failover-ladder.test.ts`),
  and what a turn leaves and returns is `post-run.ts`. `runMessageImpl` in `src/gateway/run.js`
  keeps the order of the run slot, the credential gate, the lease, the liveness mark, the mint and
  the attempts, and went from 1,338 lines to 782. `test/run-failover-paths.test.ts` compares 24
  turns through failover (attempts, events, results, session rows, audit events) with a copy
  recorded before the split. The typed event union also names `permission_prompt_direct`.
- Internal (no behavior change): the first typed commands are declared once in a command
  registry, `src/gateway/commands.ts` — names and aliases, a pure parser, who may run the command,
  which intake paths serve it, whether it is a control, and a handler that returns its answer as
  data. `/clear`, `/stop` (and `/cancel`), `/context` and `/status` moved there; Slack's message
  pipeline and the ingest Microsoft Teams and Google Chat share both call it and only word the
  answer, so every reply reads as before and no command became available anywhere new. The
  control commands a transport routes past a busy queue are one list,
  `src/gateway/command-names.ts`, and the routing patterns of both transports, the quoted-control
  lookup and the personal commands are derived from it instead of typed out by hand. The context
  figure `/context` reports is kept in one store for every chat system
  (`src/gateway/session-context.ts`, the 2,000 most recent sessions).
- Internal (no behavior change): a conversation's settings record has one field table,
  `src/config/channel-settings.ts` — each field's name, type, starting value, whether a change
  to it is audited and whether it may appear in a listing. The defaults of a new conversation,
  the audited key list and the mask over `/api/channels` responses are derived from it (a field
  flagged as a secret there is masked with no edit to the route), and a stored field the table
  does not declare still round-trips untouched. The "patch, then write the audit row" step the
  Slack settings views, the Teams / Google Chat / browser settings engine, the admin REST
  handlers and the agent's channel tools each wrote out is one function, `changeChannelSettings`
  in `src/config/channel-settings-service.ts`; every door keeps its own authority check where it
  was, and the store's write gate is unchanged.
- Internal (types and one shared mapping, no behavior change): the events a run reports while it
  works (a tool starting or ending, thinking, a subagent, the run queue, a quiet harness, notices)
  are now one typed model, `src/engines/events.ts`, with the fields the runners already write.
  What such an event means for the status a person sees is decided once, in
  `src/gateway/turn-status.ts`, instead of three times; Slack's status line, Slack's task card and
  the Microsoft Teams / Google Chat heartbeat each keep their own wording and rendering on top of
  it. Every status text reads exactly as before: the texts all three produce for a recorded Claude
  Code turn and a recorded Codex turn are pinned byte for byte in
  `test/turn-status-surfaces.test.js`.
- Internal (no change to what a thread shows): the sequence around a run is now written once,
  in `src/gateway/turn-lifecycle.ts`, and driven by the shared message flow for Slack, Microsoft
  Teams and Google Chat alike: when `run_start`, `run_done`, `run_error` and `run_ask_switch` are
  audited, what a failed run becomes (a steer, a stop, the daemon's exit, a held message, the
  "ask before switching harness" card, or an error the person is told about), usage banking, the
  durable delivery of the answer, and what a delivered answer starts (session context, the
  quiet-thread nudge, the follow-up digest, the background memory review, loop arming). A chat
  system supplies typed ports (its progress surface, its durable record, its notices and cards,
  its answer delivery) and no longer the order. Posts, edits, audit events and usage rows are
  pinned per surface in `test/turn-lifecycle-characterization.test.ts`. Three orderings nobody
  sees were made the same: Teams and Google Chat now audit `run_error` after the error reply is
  out (as Slack does, so an error nobody was shown is not audited as one) and record the nudge and
  the follow-up before queueing the memory review; on Slack a memory review that cannot be queued
  no longer turns an already delivered answer into an error notice.
- Microsoft Teams and Google Chat: answers there are now followed by the same background memory
  review Slack has. After a delivered answer the reviewer may save what the conversation taught
  and posts "🧠 Memory updated — …" in the thread the answer landed in (Settings → memory review
  interval, model and notice apply as on Slack). Turns on both chat systems also appear in the
  admin Audit feed as `run_start`, `run_done` and `run_error`, which only Slack turns wrote
  before, and a refused Slack message is now recorded as `unauthorized_message` like a refused
  Teams or Google Chat message. Expect memory-review usage rows for Teams and Google Chat
  conversations; set the interval to 0 to turn the review off.
- Licensing: a signed license can now name the installation and the license key it is for
  (`installationId`, `keyHash`). A gateway that receives one for another installation or key
  ignores it and says so on the License card; an offline payload for another installation is
  rejected with that reason. Licenses without these fields work as before, so nothing changes
  until the licensing platform starts signing them.
- Security: the gateway no longer follows symbolic links inside a channel's runtime artifact
  folder. That folder is shared with the channel's container, and a process there could replace
  a file or folder in it with a link. The gateway then wrote SSH session files, the editor's
  Claude token file or carried session files to wherever the link pointed, or read a Codex
  answer, a background job's log or a carried session file from there. Every such read and write
  now refuses links, and `npm run check:static` fails on a new one that does not. The lockdown
  settings copy a Claude run loads is rewritten when the copy on disk is not the one the gateway
  computed. Restart the gateway after updating; no setting changes.
- Claude: parallel native subagent rows now show the task's name or description, such as
  `file_one` and `file_two`, instead of labelling both `general-purpose`. Progress updates retain
  each label while the rows close independently with elapsed time and token totals.

- Run API: stopping a Claude run (`POST /api/runs/<id>/stop`) now ends it. The stop used to be
  accepted while a warm Claude session kept working, tools included, until someone stopped it
  from Slack. The same fix applies to `/stop` in Microsoft Teams and Google Chat, `/loop stop` and
  steering there. Codex runs and Slack's stop already ended the run.
- Activity dashboard: the top bar no longer drops the theme switch onto a second row on wide
  screens. The subscription meters now switch to compact rings whenever the theme switch or Call
  would not fit beside the page links, not only when the page links themselves would wrap.
- Admin API docs: wide token and reference tables scroll inside their cards on phone screens,
  keeping the page heading in place and every column reachable.
- Run API: narrowed runs also ask again when a native tool has an “Approve forever” or “Approve
  for this thread” grant from the wider channel mode. Read on Worker/Auto and Worker on Auto
  cannot silently reuse those approvals; ordinary turns retain their remembered grants.

- Run API: a run with `mode: "read"` (or `"worker"`) on an Auto or Admin channel no longer has
  its permission prompts approved automatically by the channel's own Auto or Admin mode. On
  Claude, a read-mode run asked to write a file used to write it; it now gets an approval card
  (and, with nobody to click it, the write is refused). Ordinary Auto turns and admin authors in
  Admin channels are unchanged.
- Slack: Slack's streaming renderer shows a bare URL (or a link labelled with its own URL)
  shortened, such as `example.com/logs/…/42`. The agent's Slack writing guide now tells Claude
  and Codex to add the URL in inline code when you need its full text to copy or compare.
  The agent is now also told this on the Slack guide's opening page and in its Slack surface
  notes, which it reads before the detailed references, so a quick answer that skips them still
  gets the rule. Teams and Google Chat show URLs in full and do not get it.
- Licenses: **Make default** on Subscriptions, Settings → Licenses and (for administrators) the
  Activity Subscriptions tab makes a license the gateway default. Every channel and thread without
  a license of its own moves to it — existing unpinned threads on their next message, in a fresh
  session with the thread's history. Each license also shows where it is hard-coded ("Hard-coded
  in 2 channels · 3 pinned threads"), and clicking the line lists those channels.
- Admin → Subscriptions and Activity: a Claude card's "Usage limit resets" now shows the same
  resets as claude.ai (for example Weekly reset · 1 and Fable reset · 2) instead of "0 available".
  Anthropic reports reset grants only to the Claude Code CLI, so the read now identifies itself as
  the CLI version the gateway runs. Grants of the same kind and expiry are grouped into one row, and
  a reply that says the caller is not eligible no longer appears as zero.
- Admin → Subscriptions: an expired or disconnected Claude or Codex login can be fixed from its
  card. **Renew** refreshes the access token the way a turn would (usually all "Login expired"
  needs); **Sign in again** signs Claude in by pasting the code from Claude's sign-in page, and
  Codex with a ChatGPT device code, with the gateway-host terminal command as a fallback.
- Activity → Settings → General has a **Pending-decision summaries** switch: each person can turn
  off the twice-daily "I'm waiting on your decision" direct message on Slack, Teams and Google
  Chat. It stays on by default; `/pending` still shows the list on demand.
- Channel names: a renamed Slack channel's stored name now follows its current Slack name on the
  next message, as Teams and Google Chat already did (one shared rule). The untouched starter
  heading of its instructions (`# <name> — channel instructions`) follows too, so Claude and Codex
  stop calling the conversation by its old name. Instructions anyone edited — the heading alone
  included — are never changed.
- `sync_skill_sources` (and the admin API's folder-source sync result) reports how many skills
  were unchanged as a number again; a re-sync of a folder source used to say
  "[object Object] unchanged".
- The admin console's channel settings, secrets and instructions routes answer a change refused
  while Slack membership is re-verified (right after Slack reconnects) with 503 and the run API's
  "Retry shortly." message instead of a bare 409 "bad request"; an archived channel still answers
  409 with its reason.
- The run API no longer answers a run refused during Slack membership re-verification (right after
  Slack reconnects, for example after an admin saves Settings) with a bare 409 "bad request": it
  answers 503 with a message to retry shortly. A channel archived because the bot was removed
  answers 409 with that reason.
- Secrets: changes made through the chat tools (`set_secret`, `remove_secret`, `set_secret_mode`,
  `allow_secret_host`) are now audited like the same change in the admin UI or a Slack form —
  personal, organization and conversation scope, with the name, scope, acting user and
  conversation, never the value. Personal and organization secret events and mode changes now
  also show in the admin Activity feed's default view.
- Secrets: approving a server for a hidden secret on its first-use card (the chat button, the
  admin UI or an approval link) is now audited as `secret_host_approved` too, naming who approved
  it and who asked. A secret change applied when someone clicks its approval card now records the
  approver beside the person who asked, instead of only the asker.
- Refusing an unapproved harness now names the approved choices in run API responses and
  background-agent results, using the same message as a typed directive. Channel/thread settings,
  scheduled runs and nested/editor Claude sign-in diagnostics share it; API status and error
  codes are unchanged.
- Voice calls: the gateway itself now holds back a remark ("This is the first thread.") or a
  request cut off mid-sentence instead of posting it as a spoken request; the voice acknowledges
  the remark or asks you to finish the request, and sends it once you confirm. After sending, the
  voice says back what it sent, so a misheard word can be corrected. Asking "what's in my direct
  messages?" or "read me …" is answered from your list or the thread and never posted as a task.
  "Read me the last messages of the Otter thread" now reads that conversation without moving the
  call (it was answered "I'm just a language model"), the voice knows the title of the thread it
  is in, and a list says the real total, that only the most recent were read, and each
  conversation's own channel. Applies to the Gemini and the ChatGPT voice.
- License card: an offline license payload (`CHANNELGATE_LICENSE_PAYLOAD`) that fails its
  signature check is now reported as exactly that, with a new `payload_rejected` state and a
  banner saying whether it was checked against the configured `CHANNELGATE_LICENSE_PUBLIC_KEY` or
  against the embedded production key because that variable is not set. Before, the card said
  "the ChannelGate platform is unreachable" (or nothing, without a key). A platform answer that
  fails its signature check is no longer described as an unreachable platform either. Nothing it
  grants changed: a rejected payload still grants only the no-key limits.
- Saving organization instructions without an Enterprise license now answers with the reason
  ("…requires an active Enterprise license.", code `enterprise_required`) instead of a bare
  403 "bad request".
- Secrets: a hidden secret's proxy placeholder (`cgph_…`) is now redacted like the secret itself.
  When an agent prints a hidden variable, the live stream, progress rows, final reply, stored
  answer and background-job output show `[REDACTED]` instead of the placeholder, for Claude and
  Codex on Slack, Microsoft Teams and Google Chat. The process still receives the placeholder, so
  the egress proxy keeps swapping it for the real value on the secret's approved hosts.
  A Supabase-shaped placeholder (`sbp_…`) is hidden too, even one the run did not hand out, and
  scheduled notices and other automatic posts hide placeholders as well.
- Progress: the "N subagents running" heartbeat now drops a subagent as soon as it finishes even
  when the engine reports the finish under a different id than the start (Codex spawn calls vs
  child threads). Before, Slack could keep counting a finished Codex subagent until the turn
  ended. Slack's heartbeat, its assistant status and the Google Chat heartbeat share one counter.
- Activity Settings: a refused save now empties the write-only boxes (token, consumer key,
  passwords, a variable's value) and keeps the other fields, as Slack Settings does. A custom MCP
  server with an invalid name is refused before the address lookup, so the error under Name comes
  back at once. `mcp.save` also accepts `query` as another name for `queryParams`, so `query: []`
  clears the saved query parameters instead of being ignored.
- Slack: `/home` now works in Slack too, as on Teams and Google Chat. Send `/home` in your DM with
  the bot, or `@agent /home` in a channel thread, to see the conversations you can talk in, your
  open conversations and a personal Activity sign-in link that expires in 10 minutes. In a channel
  only you see the answer. The app manifest also registers `/home` as a Slack command; existing apps
  get it after re-importing the manifest, and the typed form works without that. App Home is
  unchanged.
- Teams and Google Chat: anyone who may talk in a conversation can now stop its work, as on Slack.
  `/stop`, `/cancel`, `/clear` and the 🛑 reaction stop the running and queued requests of that
  thread or session, whoever asked for them; before, only the person who asked or an admin could.
  People who are not approved, and guests without access to that conversation, are still refused.
  `stop active` and a queued message's own **Cancel request** button still act only for that
  message's sender or an admin, as on Slack.
- Dashboard: opening a Google Chat space or a Microsoft Teams chat or channel now lists its
  people under **Guest access — named users**. Before, the list only worked for Slack and showed
  a Slack error elsewhere. Google Groups and people the gateway cannot match to an account yet
  are shown but cannot be ticked, and the page says when the list is partial. Saved guests are
  checked against the same live list on every chat system.

- Gateways with many conversations no longer lose their Slack connection under load. Every
  channel-settings read used to re-read and re-resolve every conversation's folder, so a
  deployment with ~190 conversations kept its main thread at 100% CPU, missed Slack's pings, and
  held messages while it reconnected. Reads now share one snapshot until a channel's settings
  change, or for at most one second, and the five-second skills check resolves each distinct
  skill selection once per pass.

- Voice calls: a call now knows how many open conversations you have in all, not only the eight
  most recent it starts with. Before, asking "how many conversations do I have?" could be answered
  with "eight" when there were hundreds.

- Activity: Ctrl/⌘-click on **Open in Slack** now opens the thread directly in the Slack web client
  (`app.slack.com`). Before, it opened the workspace link, which stopped on Slack's "Redirecting… /
  Launching" page and needed one more "open this link in your browser" click.
- Slack Home: the **Mark All Done** result now always states how many threads were marked, skipped
  and failed, zeros included, like the browser dashboard. Before, it left out a zero skipped or
  failed count.
- Slack Settings: adding a custom MCP server under **You** with an invalid name no longer fails
  with "We had some trouble connecting". The error now appears under Name at once and the token or
  consumer key box is cleared. The channel's own MCP form gets the same immediate answer.
- Activity → Calls: a thread link under "Threads visited" now opens the thread in the Slack web
  client. Before, it opened the workspace permalink, which stopped on Slack's "Redirecting… /
  Launching" page.
- Claude follow-ups retain tool results from intervening cold turns, including personal skill
  updates and deletions. A cold resume now retires the earlier warm process before it can
  resume an outdated conversation branch.

- Codex: a subagent that finishes while its sibling or the parent is still working now stops
  spinning on the progress card right away, with its elapsed time and tokens. Before, every Codex
  subagent row stayed "running" until the whole turn ended. Billing is unchanged: each subagent is
  still accounted once, when the turn ends.
- Voice calls: the voice now sends the agent only what the caller asks for. A remark that asks
  for nothing ("This is the first thread", "I'm back", "OK") is answered by the voice and no
  longer posted into the thread as a spoken request; when it cannot tell, it asks. Applies to the
  Gemini and the ChatGPT voice.
- Voice calls: a call started from a thread now records that thread with its title. Before, the
  call record and Activity → Calls listed the thread the call began in without a title unless the
  call later moved back to it.
- Activity Settings: saving a personal MCP server through the settings API now honours its
  `headers` and `queryParams` lists. An explicit empty list clears the saved headers or query
  parameters (before, it was ignored and they stayed); leaving a list out still keeps them.
- When an approved user whom a channel does not admit writes to the agent there, admins and that
  channel's managers get an **access request card** ("Allow <name> to use the agent in this
  channel?"). Approving names the person a member of that channel; one card per person per
  channel, and a declined request is not re-posted for a day. (The "Everyone in this channel"
  mode announced with this card during development was withdrawn before release; a person who is
  not an approved user gets the admin's user-approval card instead. See the top of this section.)
- Google Chat: typing the app's name as plain text — `@atlas` or `#atlas`, not picked from the
  mention list — now starts the agent in a space. The trigger words default to the app's name and
  can be set in Settings → Google Chat → **Text triggers**. People outside the organization and
  people the gateway has not seen yet are identified by Google (their e-mail when shared, otherwise
  a stable `gchat:users/…` id), so their messages and reactions reach the access check instead of
  being dropped. Direct messages are no longer attempted for reaction subscriptions (Google refuses
  them), so the status line stops reporting them as failed spaces.

- Activity: the Geist and Geist Mono fonts now load for members. They were behind the admin
  sign-in, so a member's Activity page received the sign-in page instead and fell back to system
  fonts. Only those two font files were made public; the rest of `/fonts/` stays gated.
- Dependencies: `@composio/core` 0.30.0 → 0.33.0, `mcp-remote` 0.16.1 → 0.17.2 (also the
  runtime image pin, so the image is rebuilt on update), `nodemailer` 10.6.0 → 10.6.3 and
  `imapflow` 2.12.1 → 2.12.2. Supersedes Dependabot PR #438.
- SSH: first-use channel host keys are set to `0600` before OpenSSH starts, including when a
  bind-mount ACL makes the generated key group-readable and closes the connection.
- Hidden variables: when two or more conversations are running in the same channel and one of
  them uses a hidden variable on a server that has not been approved yet, the gateway no longer
  posts the approval card. Before, the card went to the conversation that started most recently,
  which might not be the one that made the request, and after Allow the agent continued in that
  thread under that person's name. The agent now hears that several conversations are active so no
  card was posted, and that an admin can approve the server for that variable
  (`allow_secret_host`) and the request can then be retried. The same applies when one
  conversation runs beside other work in the channel (another thread's background job, a memory
  review, an SSH session or an editor window), and when no conversation is running the 403 now
  says no card was posted instead of pointing to one. With a single conversation running alone
  (or with its own background jobs), the card appears in its thread as before. A request refused
  for several reasons now explains each one separately.
- Voice calls: saying "my direct messages", "my DM" or "mesajele directe" now moves the call
  into your own direct message with the agent, and a new spoken task starts a thread there.
  Before, the voice said it could not find any direct message conversation, because a direct
  message has no channel name and switching by name skipped direct messages.
- Voice calls: asking "what's in my direct messages?" while the call is already in your direct
  message now lists its threads. Before, the voice repeated the result of the request it had just
  sent, because the conversation the call was in is itself called "your direct messages".
- Chat with the agent: in your direct message, "What's open in #channel?" and "tell that thread
  to …" now use your own conversation list and send the request into the thread as yours, with
  the hub and the outcome note. Before, the agent (seen with Codex) could follow the guide's
  reading and posting pages to the channel's history and a Composio Slack post instead. Guide
  text only; applies to Slack, Teams and Google Chat and to Claude and Codex.

- Voice notes: a system-service install now installs local Whisper for the account the gateway
  runs as. Before, `npm run setup` saved the answer and the downloads under the home of whoever
  ran it (usually root), so the service had voice notes "on" with nothing installed and every
  clip failed. Settings → Voice notes now says when the switch is on but Whisper, its model or
  `ffmpeg` is missing, the gateway logs it at startup, and a voice note that cannot be transcribed
  names what is missing and how to install it instead of "disabled or unavailable". To repair an
  existing service install, run `sudo bash scripts/install-systemd.sh --with-whisper`.

- Slack: a message sent while the gateway is reconnecting to Slack is no longer lost. Until the
  gateway has confirmed it is still in the channel, it now replies "I'm reconnecting to Slack…
  please wait" and answers the message automatically once the connection is back. Before, the
  message was dropped with no reply, or failed with "Slack channel membership has not been
  verified".
- Voice calls: reading a thread back (`read_thread`, and the direct-message conversation tools)
  now credits a request posted under your name to you even when the gateway has not yet recorded
  its own Slack bot identity, by recognizing the agent's own replies in the same thread. Before,
  such a request could be read back as the agent's.
- Direct messages: "ask the sales channel …" or "ask #sales …" in your own direct message with
  the agent now opens a new thread in that channel under your name straight away, as your own
  request. Before, the agent sometimes treated it as agent-to-agent mail and asked you to approve
  a card first. Agent mail is still used when the agent itself needs another channel's answer,
  and a message that begins with the typed directive `ask #sales <text>` is still sent as agent
  mail without a card, exactly as before.
- Direct messages, Claude: the same "ask the <channel> channel …" rule is now part of what
  Claude reads before it picks a tool, so it no longer chooses agent mail (and a card) just from
  the tool names. Codex already behaved correctly.
- Composio: "use your account, not mine" now works when the agent's connected account happens to
  be signed in as you. The agent uses its own identity as asked and says the account is yours,
  instead of refusing; it still never switches to your personal identity.
- Admin containers with the host home: the operator's Claude and Codex login files now stay
  hidden for the whole turn. Both CLIs replace their login file by renaming a new one over it on
  every refresh, and that rename silently removed the file's empty-file mask inside a running
  container, so a refresh in the middle of a turn could show the real file until the next turn.
  The login DIRECTORY (`~/.claude`, `~/.codex`, or `CLAUDE_CONFIG_DIR`/`CODEX_HOME`) is now masked
  instead and every other entry in it is mounted back, so session histories stay visible and a
  refresh no longer changes anything the container sees. When a login directory does not exist
  yet, the gateway creates it empty and owner-only, so a first `claude`/`codex login` on the host
  is hidden too. The mounted-back entries are fixed when the container is created: an entry the
  host adds later is not shown, and one it replaces by rename keeps its old content, until the
  container is next recreated for another reason (an image update, a workspace or setting
  change); a stop and start does not refresh them. If one of them is deleted on the host while
  the container is stopped, the container is recreated on its next turn instead of failing to
  start. Codex's MCP sign-in file (`~/.codex/.credentials.json`, used when there is no system
  keyring) is hidden the same way. Existing admin containers are rebuilt once, after the runs
  inside them finish.
- Work folders and additional folders can no longer be set to (or inside, or above) a moved
  `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, just as `~/.claude` and `~/.codex` were already refused;
  such a folder collided with the login-directory mask and made the admin container fail to start.
  A `CLAUDE_CONFIG_DIR` or `CODEX_HOME` set to the home itself no longer refuses every folder in it.
- Channel secrets: the Supabase CLI now works with a channel's `SUPABASE_ACCESS_TOKEN` behind the
  egress proxy. The CLI refused the protected placeholder with "Invalid access token format"
  before sending anything, because it only accepts tokens shaped `sbp_` + 40 hex digits. The
  container now receives a placeholder in that shape; it is still worthless outside the channel
  and is swapped for the real token only on `api.supabase.com` and `supabase.com`. The first run
  after the update hands out the new placeholder once. No image rebuild is needed.
- Voice calls: say only **"mute"** to mute your microphone and **"unmute"** to open it again
  (Romanian phrases such as "oprește microfonul" / "pornește microfonul" work too, and you can add
  your own under Activity → Settings → Voice calls → Mute by voice). Works with Gemini and ChatGPT
  voice. While muted by voice the voice service hears nothing; the gateway listens for the unmute
  phrase on its own server with a small local speech model and discards the audio. The Mute button
  is unchanged: a full mute that only the button lifts. Unmute by voice needs
  `npm run whisper:install` (adds a 75 MB and a 0.9 MB model).
- Slack: an HTTP API run started with the organization API key no longer tries to stream its
  answer to a non-user author. Slack refused each attempt and the retries slowed every other Slack
  request of the gateway, including the dashboard's Activity and ROI pages, until a restart. These
  runs now post their answer as a normal message; channel-token runs still stream live.
- Activity dashboard: when grouped by channel, each channel card has a **✓ Close all** button that
  marks every open thread you started in that channel done, after a confirmation that says how
  many threads it will close. Works for Slack, Microsoft Teams and Google Chat channels.
- Activity dashboard: **✓ Close all** stays visible when wide columns make the table scroll
  sideways, and row action icons keep the same positions on every row, including rows without
  Done or Later.
- Activity dashboard: a channel's **✓ Close all** leaves pinned conversations open, and the
  Pinned section's cards no longer offer it.
- Activity: when the subscription meters do not fit in the header, they now collapse to a
  **Claude** label with one usage circle per Claude subscription and a **Codex** label with its
  circles, without names. Hover, focus or tap a circle for the account name and every limit with
  its reset time. The switch is measured from the actual space instead of a fixed 1500px width,
  so a wide window with many subscriptions no longer pushes the page links to a second row.
- Teams and Google Chat: a reminder or schedule set to notify a person now really pings them
  (on Teams inside the Acknowledge card too), and on Google Chat a channel-wide one pings the whole
  space. Teams bots cannot mention a whole channel, so a channel-wide reminder there posts without
  a ping instead of showing Slack's `<!channel>` text. Slack-style mention markup no longer
  appears in Teams or Google Chat reminders.
- Teams: a leftover "working" message is edited into "Finished — the answer is below." instead
  of being deleted, so no "This message has been deleted." marker is left behind.
- Teams and Google Chat: anyone who may talk in the conversation can now stop a loop with
  `/loop stop`, `/stop`, `/cancel` or `/clear`, as on Slack. Stopping another person's running
  request still needs that person or an administrator.
- Security: with *Admin channels can access the host home* switched on, an admin's container no
  longer sees the gateway's own credential files inside the mounted home. The gateway
  configuration folder (`settings.json` with every platform token and service-account key, the
  egress CA key, DR keys), the gateway's engine homes and license sign-ins, update snapshots, the
  backup key, the daemon's `.env`/`service.env` and the operator's Claude and Codex login files
  now appear empty there; session histories, `gateway.db`, repositories and other conversations
  stay visible. Existing admin containers are rebuilt on their next turn, and a container whose
  hidden login file was replaced by a token refresh is rebuilt before its next turn. Takes effect
  after a gateway restart; no image rebuild is needed.
- Asking for a share link to a file without naming a duration now produces a 24-hour public link
  straight away instead of a question first; the agent then says it lasts 24 hours, that anyone
  with the URL can open it, and offers a different duration. A duration you name is used as given,
  48 hours remains the ceiling and the Approve card still names the file and the duration.
- Teams and Google Chat: two new commands. `/home` shows the conversations you can talk in (the
  same rule as Slack's App Home: only conversations you may use and are a member of), your open
  conversations with links, and a private sign-in link to your Activity page. `/pending` lists the
  threads waiting on your decision, with links — the twice-daily digest on demand. Both are
  answered only to you: on Teams in your personal chat with the app (the channel just says where it
  went), on Google Chat as a message only you can see. Asked in your personal chat, a `/pending`
  list works like the digest: react ✅ to dismiss the threads it lists. Slack is unchanged.
- Teams: when you mention the agent in the middle of a channel reply chain, or start a new request
  in a group chat, its new session now starts with the earlier messages there (the last 20, each
  shortened), as on Google Chat and Slack — no more "what are you talking about?". It needs the
  same setup as reading Teams history (all-message events on); personal chats are not read. If
  the messages can't be read, the agent answers as before.
- Google Chat: `/fork :shortcut <message>` now forks onto the runtime a model shortcut names, as on
  Slack. On another license or harness the new thread starts fresh from this thread's recent
  messages; that needs the Workspace administrator's approval of the app's message-history scope,
  and without it the fork is refused with the reason instead of quietly keeping the old license.
- Google Chat on the HTTP endpoint: `/files` and `/model` open as windows only you can see, like
  Settings and Variables. Browse folders and open files inside the window; for the model, pick the
  model, then its effort, then whether it applies to this thread or the whole conversation.
- Calls and chat now manage several conversations at once from one place. Chat with the agent in
  your direct message (all your conversations) or in a channel thread (that channel's
  conversations): ask what is open, search everything in a channel, read a thread, or send work
  into one. Your message is the approval: no confirmation card. Every request is posted in its
  thread under your name and picture with a link back to where you asked. Everything a call or
  chat sends into a channel is collected in one hub thread there, reused when you come back.
  Every voice call also gets a record thread in your direct message with the full transcript,
  every request with its outcome and links to each channel's hub; the call no longer posts
  transcripts or "joined by voice call" notices into the threads it works with. Teams and Google
  Chat show the request as a plain line from the agent instead of your name and picture.
- Slack: a request you make by voice call, from your direct message with the agent or from the
  Activity page now appears in the thread under your own name and profile picture ("🎙️ …"), so
  the thread reads as a normal conversation between you and the agent. Slack adds its small "APP"
  tag. Apps installed without the `chat:write.customize` permission keep the previous
  "🎙️ *Name (voice call):* …" line.
- Slack: fixed requests posted under your name being treated as another app's messages. When a
  call reads a thread back, your request is now attributed to you instead of "the agent". A new
  conversation started from a call, your direct message or the Activity page stays yours: it is
  listed in your Activity page and you can mark it Done. The context a new session receives names
  you as the author, and reminders and voice auto-start no longer count the request as another
  agent's message. Takes effect after a gateway restart.
- Slack, Teams and Google Chat: in your own direct message with the agent you can now ask about
  your conversations in other channels without connecting a personal chat account: what is open,
  what a thread concluded, "tell that thread to …", "ask #channel for …", "mark it done". Only
  your own conversations are reachable, by the same rule as your Activity page. A request shows a
  card in your direct message with the exact text first; after you approve it, it is posted in
  that thread under your name ("via direct message"), the channel's agent answers there, and a
  short note with the outcome and a link comes back to your direct message.
- Across chat systems: when an administrator has linked your Teams or Google Chat account to your
  main account (Users page), your conversation list, the direct-message tools and a voice call
  cover all of them, whichever one you write or call from. A request into another chat system is
  sent and answered as your account there, with that account's own approval, role and access.
  **Changed meaning for administrators:** a linked account used to combine the Activity page
  only; it now also lets the person act through that account from a direct message or a call.
  Review existing links under Users. Removing a link takes effect at once, also for a request
  that is still waiting and for a call that is still open. When a chat system cannot confirm
  your access for a moment, you are told to try again instead of "not authorized".
- Teams and Google Chat: the twice-daily "I'm waiting on your decision" digest and the quiet-thread
  nudge now work there too, in your personal chat with the app. React ✅ on a digest to dismiss
  every thread it lists (remove the ✅ to bring them back); a newer digest replaces the previous
  one. Removing a ✅ you added in a conversation now brings it back to your Activity.
- Teams and Google Chat: reminders that need an acknowledgement have an **Acknowledge** button;
  only people allowed to talk in that conversation can use it, and every notice of the reminder
  then shows who acknowledged it. ✅ keeps working where reactions arrive.
- Teams and Google Chat: replying in the thread of the bot's own scheduled result or reminder, or
  quoting it in a group chat, reaches the bot without a mention when the chat delivers it, and the
  person the schedule ran as continues that result's session.
- Teams meeting transcript summaries (opt-in, admin-only, off by default): when a listed
  organizer's meeting transcript is ready, the bot posts a summary thread in the meeting chat (or
  a chosen conversation) by running one normal agent turn as that organizer — only when the
  organizer is an approved ChannelGate user there. Needs `OnlineMeetingTranscript.Read.All` and
  `OnlineMeetings.Read.All` admin consent plus a Teams application access policy; the Teams
  settings show what is missing. Setup: `docs/PLATFORMS.md`.
- Teams setup docs and the admin UI are re-checked against Microsoft's Teams CLI 3.1.0 (Node.js
  22.12+): keep the app on the HTTP messaging mode (ChannelGate does not use the CLI's new
  experimental Socket Mode), update a changed endpoint with `teams app update <id>
  --messaging-mode http --endpoint …`, and confirm the mode with `teams app get <id> --json`.
- Teams: a message's **More actions** menu offers **Ask ChannelGate**, **Browse files** and
  **Variables** once the tenant adds the `composeExtensions` block to the Teams app manifest and
  re-uploads the app (docs/PLATFORMS.md). Ask queues your question about the selected message as
  your request in its thread or chat; the message is passed as quoted content, never as
  instructions. The windows are private to you.
- Teams and Google Chat: asking Claude Code to loop (`/loop 5m <task>` or plain words) now creates
  a durable loop in that session, as on Slack. `/loop` shows it and `/loop stop` ends it; `/stop`
  and `/clear` end it too. New `/tasks` (the session's running and queued work and its loop),
  `/context` and `/compact` (refused with the reason on Codex). Only the person who started a loop
  or an admin can stop it.
- Teams `/help` keeps every command in one message and moves the topic detail behind
  `/help <topic>`; the help card still has every topic.
- Google Chat can run on the HTTP endpoint connection alone: the Pub/Sub subscription is now
  optional and only needed for reaction and edit triggers. Settings → Google Chat has a
  **Connection** choice that must match the Chat app's own Connection settings.
- Google Chat on the HTTP endpoint: **Settings** and **Variables** open as a native dialog only you
  can see, where new variable values can be entered (never shown or prefilled).
- Google Chat on the Pub/Sub connection no longer shows buttons that do nothing: answers list the
  typed commands, settings and variables open in private browser pages, and approvals arrive as
  private links.
- Google Chat buttons with long labels (a long file name, for example) are listed as numbered
  options with numbered buttons instead of being cut off.
- Teams: installing the app in a personal chat now sends one welcome message — what you can do
  if you are approved, how to get approved if not (installing never approves anyone). Renamed
  channels and chats update their name in ChannelGate, and removing the app or deleting a channel
  stops its message subscriptions.
- Teams: Settings → Microsoft Teams has a **Teams doctor** for admins: it checks the bot
  credentials, the public endpoint, the Microsoft Graph permissions your enabled features need and
  the message subscriptions, with a fix for each problem, and lists who installed the app so you
  can approve them explicitly. Subscriptions are also reconciled with Microsoft's list hourly.
- Teams: Microsoft Graph calls (event subscriptions, history reads, file lookups) now wait and
  retry when Microsoft throttles them (429, honouring `Retry-After`) or is briefly unavailable
  (503, reads and updates only), and refresh an expired token once. Bot messages are no longer
  re-sent after a server error, so a reply can no longer appear twice.
- Google Chat: Markdown tables and `#`–`###` headings now render as real tables and headings
  (deeper headings show as `###`); a long table split over several messages repeats its header.
- Google Chat: line breaks in answers are kept. Before, Chat joined consecutive lines into one
  paragraph.
- Google Chat: a defanged `<users/…>` or `<chat-…>` sequence written by the agent now shows a
  visible full-width `＜` instead of hiding a zero-width character after `<`.
- Google Chat: "Reply in thread" under the app's own answer in a DM now continues a side
  conversation, also after a restart. Before, it was merged into the DM's main conversation.
- Google Chat: writes to a space are paced to Google's one-per-second quota, rate limits and
  server errors are retried with jitter and `Retry-After`, and a retried message is never posted
  twice.
- Google Chat: a leftover working message is edited into "Finished — the answer is below" instead
  of leaving a "Message deleted" marker.
- Google Chat no longer claims native file upload: `share_file` and `/sendfile` post private
  download controls (Google allows attachments only from signed-in users, not apps).
- Activity dashboard: grouped by Channel, clicking a channel card's heading opens that channel in
  the Slack app (Ctrl/⌘-click opens it in the browser), like the channel name on each row.
- Slack: a 🤖 activation reaction on a thread's first message now starts the agent on the first try,
  even when the message already has replies. Previously it was ignored until the agent had been
  `@mentioned` once in that thread. Reactions on replies in threads the agent does not manage are
  still ignored.
- Voice calls can use ChatGPT voice (GPT-Live) on a ChatGPT sign-in the gateway already holds for
  Codex, chosen per person in Activity → Settings → Voice calls. Audio goes over WebRTC between the
  browser and OpenAI; the gateway keeps the transcript, tasks, Slack logging and accounting.
- Tasks spoken on a call now reach the agent with a voice note (possible mishearings, answer first
  in one spoken sentence) and the last spoken exchanges; an optional Quick task speed runs them at
  low effort. The voice can tell what the agent is doing while a task runs.
- ChatGPT voice shows how many minutes this gateway used on the plan in the last 5 hours (and
  your share), in Activity settings, on the call panel and on the admin Calls card. With an
  admin's allowance estimate it also shows the minutes left.
- Voice clips whose transcript is only Whisper's silence artefacts ("Thanks for watching",
  "[BLANK_AUDIO]") no longer start a turn.
- An HTTP run API call into a Google Chat space (or a Teams conversation) now posts there: the
  kickoff opens a thread in the space and the agent's answer follows in it, as in Slack. Before,
  such a run was silently headless and its answer only reachable through the API. Responses add
  `platform`, `chatThread` and `threadKey`; Slack's fields are unchanged.
- `conversationKey` now works for Google Chat spaces and Teams conversations: later API events
  with the same key post into the same thread and continue the same agent session.
- Google Chat: code channels ("code spaces"). Asked in a thread of a space, the agent can open a
  new Google Chat space for one task after the requester approves the card: the requester is added,
  the space works in the same folder with the same access, secrets and skills, on its own branch
  when the folder is a git repository, and the agent starts working there. `update_code_channel`
  renames the space, posts the pull request or a summary of the branch's changes;
  `archive_code_channel` posts the wrap-up here and in the origin thread and stops work in the
  space (it is never deleted). Off until a Workspace administrator approves the Chat app's
  `chat.app.spaces` and `chat.app.memberships` scopes and an admin ticks Settings → Google Chat →
  Code spaces; before that a request is refused with the remedy. Teams has no code channels.
- Teams and Google Chat: loops, `/tasks`, follow-ups, replies to the app's own posts, code spaces
  and meeting-transcript turns now run on the same message handling as Slack. A loop tick, a typed
  request and an API run in one session share one queue, so `/stop` reaches all of them.
- Voice notes: silence is measured before transcription, an audible "you" is kept, and credits
  Whisper invents from noise are still dropped.

- Slack's first native running status now names the configured model as soon as the runtime is
  resolved, without briefly showing “AI agent” first. Later phase and fallback updates still
  follow the active model; a model that is not yet known keeps the generic label.

- Daemon-owned Codex and Claude login refresh turns now log a correlated start and terminal
  outcome, including successful renewal and unchanged tokens. Records include expiry metadata
  without CLI output, account claims or token material.

- `/pending` and follow-up digests keep verified threads when other checks fail, report how many
  could not be checked, and bound verification so a large backlog does not require checking every
  thread before answering. Unchecked threads remain eligible for a later request.

- An explicit engine directive now selects that engine when a message carries a file, including
  files recovered from earlier Slack thread messages. Slack, Teams and Google Chat share the
  directive handling, and the engine receives the request without the directive prefix.

- Updated the production cross-spawn dependency to 7.1.2 to resolve its security advisory.

- SSH key removal and access revocation guidance now correctly says that open sessions close on
  the next refresh and new connections are refused immediately.

- Activity → Calls no longer shows a visited thread as a link after you lose access to it. The
  thread stays in the call's list, marked "no longer accessible"; opening an old link was
  already refused.

- With “Show cost per message” on, a Claude reply's footer now shows what that reply cost.
  Before, every reply after the first in a thread showed the running total of the whole
  conversation, so the footer disagreed with the usage dashboard.

- A quiet scheduled check (“DM me only when the result starts with FOUND:”) now DMs its finding
  even when the run had to move to another license or harness. Before, the gateway's fallback
  note in front of the answer hid the `FOUND:` prefix, so the finding was silently dropped and
  the check kept running.

- A thread pinned to a license keeps its conversation after a license move. When the pinned
  license hit its usage limit and another license of the same selection answered, every later
  turn used to start a fresh session with only the chat transcript replayed; it now resumes the
  session on the license that answered. A person who then picks a different license for the
  thread still starts on the license they picked.

- A link pasted in Slack and added to a Slack List Link column now opens the link itself. Before,
  Codex could store Slack's `<https://…|…>` link markup in the cell, so clicking it opened a broken
  Slack page instead of the site. Message-column links are cleaned the same way.

- “Check every minute whether X exists, stop after three checks” is now answered with a real loop
  in the same thread on Claude Code, instead of a chain of separate one-time scheduled tasks. On
  Codex, which has no loop tools, the agent says so and offers a scheduled task, explaining how it
  differs, and creates one only if you accept.
- When asked to turn a procedure into a skill, the agent now asks how many minutes one use saves
  and the hourly rate before creating the skill, instead of creating it first and asking after.
- A direct request that should hold across the whole channel, such as “Throughout this channel,
  reply in German.”, is now proposed as a channel instruction (pending until approved) instead of
  being followed only in the current thread.

- Current Slack, Teams and Google Chat requests now give the agent resolvable names and plain
  user IDs for mentioned people. Replies and newly created schedules can tag them correctly
  instead of guessing a name from a raw ID; unavailable or ambiguous names remain plain identities.

- A scheduled task whose prompt or title the agent wrote with a raw Slack, Google Chat or Teams
  mention token now tags that person instead of posting the escaped token. The schedule is saved
  with the person's name, and older saved tasks are read the same way when they fire.

- Agent mail now redacts the source channel's, requester's and source thread's hidden variables
  before storing an opener or explicit continuation, posting it into the other channel or
  passing it to that channel's agent. This applies to Slack and Google Chat.

- ROI totals on the Automations board and the ROI page now add up each item's exact AI cost
  instead of its cent-rounded one, so a band holding a single automation shows that automation's
  own multiple (for example 251.9x, not 249x, for a $0.237 cost). The ROI page's headline cost
  still covers the whole AI spend in its scope, so it matches an automation only when nothing
  else was spent.

- A Claude turn that keeps trying to end while its own background subagent is still running now
  says that the subagent's work is being abandoned. The Claude CLI overrides a Stop hook after 8
  consecutive blocks without a tool call and used to end such a turn with only "The turn finished
  without writing a reply"; the gateway's hook now releases the turn itself just before that, with
  its notice, while a parent that keeps checking on its subagent between attempts still gets the
  full 30-attempt budget. The next turn in the same session starts with a fresh budget.
- The Settings, Files and Variables buttons on Slack replies and the `/menu` card open their modal
  again while the gateway is being rate-limited on background Slack reads. A rate-limited thread
  read paused every Slack call for up to 10 seconds, so the button's trigger expired and nothing
  opened (`expired_trigger_id`). If Slack rate-limits the opening itself, the clicker now gets an
  ephemeral notice instead of silence.
- Slack fork threads get their native session title again (`↪️ {User} Fork - {request}`); Slack
  refuses session titles containing `:` and most other punctuation. Other thread titles Slack
  refuses for their characters are retried once without them, and title-write diagnostics now keep
  Slack's own error code.
- `list_secrets` now names who set a conversation secret saved from the Slack Variables form as
  one mention; it previously showed a double-wrapped `<@<@U…>>`. The admin secrets editor also
  shows the person's name for secrets set from chat tools.
- Slack code-channel session titles containing `:` or other punctuation that Slack refuses are
  retried once without it, at opening and on rename; the opening status is set either way.
- Choosing Read-only in Slack Settings on a channel with Auto on now saves Read-only with Auto
  cleared; it previously saved Worker with Auto still on. The admin channel API likewise treats an
  unchanged `autoMode: true` sent with `profile: "read"` as carried over and saves Read-only.
- Stopping a Slack thread or channel now marks discarded queue cards cancelled and removes their controls.
- Explicit reply mentions followed by a sentence-ending period now resolve while preserving punctuation.
- Slack thread history now counts the parent within its message limit and returns the earliest replies that fit.
- Network-change refusals now guide requests to the target channel’s own controls or an admin.

- Slack retries identify previously delivered root attachments whose local copies are gone,
  guiding the agent to fetch them with `slack_download_file` instead of asking for a re-upload.
- Agent conversations re-check the requester's access before each continued message reaches the
  other channel. If access lapsed during the answer, nothing is sent and the asking thread is told.
- Slack Settings no longer offers "Inherited default" for a channel's harness when the channel's
  Approved harnesses leave that harness out; picking it was refused on save.
- Clearing a channel's default harness is now refused everywhere (Teams Settings, the `/model`
  wizard's "Use defaults", typed commands, the API) when Approved harnesses leave the inherited
  harness out, and those controls are not offered; the bulk runtime reset keeps such a channel's harness.
- Activity shows which request is running and which requests are queued in each visible thread.
  Send `stop active` in the thread to stop the current turn and keep the queue. Slack keeps ▶️
  on the root through a handoff and removes it when the thread becomes idle.
- Voice requests keep the caller's identity and queue position across restart. When execution
  has already started and its outcome is unknown, the gateway tells the thread.
- Completed chat replies can be delivered after reconnect without another engine run.
  A recovered reply is labeled when an earlier copy may already have reached the thread.
- Teams and Google Chat now record interactive usage for consecutive turns on the same connector.
- Slack marks running threads with ▶️ on the root message and clears its reaction when the last turn ends.
- Fork a Teams channel discussion into separate threads with `/fork` or an approved batch.
  Each child starts from a copy of the source agent session and is owned by the requester.
  Slack, Google Chat and Teams share fork settings and batch execution.
- Eligible admin dashboard, Activity layout and Calls updates can be verified and rolled back while the
  same gateway instance continues running agent turns. Open tabs retain their prior assets.

## 0.7.0 — candidate, pending approval

- Claude background subagent joins now keep attempted final answers out of the streamed reply
  until the harness accepts the final answer; progress remains visible while children run.

- Same-session skill model swaps now open the Slack reply with the switch note and remove the
  abandoned attempt's partial answer, while preserving the tool timeline and both usage records.

- A running thread is never shown as Done. Activity, Slack Home and the Teams/Google Chat lists
  show it as Working (or Waiting) while it runs. Done is refused until the work stops. A new
  run in a done thread, including a schedule or loop tick, reopens it.

- Admins can switch an organization, conversation or personal variable between secret and
  readable from the admin console's Variables tables (**Make readable**, with confirmation, or
  **Make secret**) without re-entering its value. The same buttons are now in Slack's
  🔑 Variables / `/secrets` modal. Before, only Slack Settings → Variables and `set_secret_mode`
  could switch a variable, so a private key that a program needed raw had to be pasted again.
- Scheduled answers and API answers that requested outcome reporting strip invalid or unfinished
  automation outcome blocks while preserving other code fences. Scheduled output with a missing
  or invalid report now includes an explicit outcome-not-reported notice when delivery is enabled,
  including saved delivery retries. Thread loop ticks receive no missing-report notice; API runs
  without outcome reporting preserve their response content.
- Silent voice clips now report **No speech detected** before local Whisper can invent a word
  and start an agent turn. Audible short words and completed Slack transcript fallback still work.

- Folder browsing (`list_folders` and the working-folder picker) no longer lists a link to a file,
  such as a channel's `AGENTS.md`, as a folder. Links to folders are still listed.

- Slack: a 🤖 activation reaction on a thread's first message now starts the agent on the first try,
  even when the message already has replies. Previously it was ignored until the agent had been
  `@mentioned` once in that thread. Reactions on replies in threads the agent does not manage are
  still ignored.

- Slack to-do Lists now accept Assignee, Due Date and Completed values when adding or updating
  items, instead of failing with `invalid_input_type`. Assignees and due dates can be cleared,
  and completed items can be reopened.

- SSH access: a channel whose SSH host key had become group-readable (`0640`, for example after
  a copy or a restore) refused every SSH and VS Code session before the handshake, because
  OpenSSH rejects an unprotected private key. The gateway now resets the key to `0600` before
  each session; restart the gateway once after updating.
- Pass Claude `/compact` and its optional focus instructions as a bare native command through cold,
  warm, queued and recovered turns; normalize mixed-case Slack command names. Require an existing
  session, preserve it on failure and prevent fallback or fresh-session healing. Ignore attachments
  with a notice for fresh uploads and prevent stopped-command replay. Missing/mismatched session
  notices no longer classify as disabled engines; unsupported-engine notices name the effective
  engine. Codex keeps its daemon-side refusal.

- App Home → Activity → My threads: Next now moves past page 1. Previous and Next on a middle
  page shared one action id, so Slack rejected that page and the view stayed on page 1.

- The network-control tool and administration guide now explain the exact administrator-approved
  private/loopback route exception and that raw tunnels still obey the network switch.

- Codex recognizes statusless ChatGPT unsupported-model refusals and retries rejected channel
  defaults with the compatible gateway default. Explicit thread and per-run model pins retain
  the provider error and manual-switch hint.

- Composio calls the gateway refuses now say why (for example a batch's `tools` sent as text
  instead of a list, or a disabled executor and what to use instead), so the agent can correct the
  call. Previously every refusal claimed a channel membership change needed approval. A batch sent
  as JSON text is now decoded and run, with the same membership check as a structured one.

- The ROI page now sets the value against everything ChannelGate spent on AI in the window —
  chats, automations, API runs, background jobs and memory reviews — instead of only the
  automations' and API runs' own cost, so the net value and the ROI multiple are no longer
  overstated.

- A session adopted with `/resume` now retains its native conversation on the next turn when
  the channel uses shared history, including for administrator authors.

- A scheduled task that launches background work now keeps its start notice, completion notice
  and final report in the configured Slack thread.

- Stopping a thread loop now confirms how many pending ticks were removed. Engine attempts
  receive the gateway's pending count so session-local timer results cannot stand in for it.

- Reminder acknowledgment windows start at confirmed delivery. A deadline between scheduler
  ticks now triggers the second notice or creator DM without an extra minute of waiting.

- Reminder escalations retry if the second notice or creator DM fails to deliver.

- After a restart, schedules and follow-up timers start while interrupted Slack turns resume.

- Proxy-mode runs now explain the HTTP 403 `network-off` refusal and how an administrator’s
  approval for one pinned private destination applies while network access is on.

- Agent instructions explicitly route requested background agents, including nested agents, through
  the gateway so their reports can reach the original thread after the launching turn ends.
- The follow-up digest and `pending` list work again: the gateway's own answers in a channel thread
  are recorded as the thread's last turn (Slack's event layer drops the bot's own posts, so since
  late August no thread ever looked like it was waiting on someone).
- A run's network note no longer implies raw SSH/database tunnels skip the egress proxy or work
  with Allow network off: they go through the proxy, only while the switch is on.
- The pending-threads list and the follow-up digest DM no longer say 👍 completes a thread; only ✅
  and ✔️ do, as the gateway already enforced.

- The admin sign-in page shows the actual remedy when a private identity code cannot be sent
  (for example "Reconnect the user's chat platform and retry") instead of "internal error".

- Asked what Full access would expose, an agent in a channel without the home grant now explains
  it correctly: the granted mount is the whole operator home, including other conversations and
  the gateway's own store, not a narrower view.

- Codex turns show the live progress plan reliably again. Codex 0.170 lists the gateway's tools
  only by name until searched, and the agent sometimes reported the plan as unavailable. The
  gateway now describes its tools, including the progress plan, in that listing. The Slack status
  no longer shows Codex's "Untrusted project-local configuration" warning, which appeared on every
  turn and did not affect ChannelGate.

- In Activity's Channel grouping, pinned channel cards keep their order when a newer unpinned
  conversation arrives in one of those channels; each section ranks cards by its own conversations.

- Activity no longer keeps a stalled browser's live connection: its slot frees for your next
  tab right away, the server stops logging errors for it, and when your access ends the status
  tabs and footer totals clear along with the conversations.

- An Activity comment edited again while its previous save is still in progress now keeps the
  latest text instead of reverting to the earlier one, and a comment that failed to save keeps
  its red border when the row is hovered.

- A schedule in an archived channel keeps its paused status and logs one pause event per
  archival, instead of a new pause event on every other cron fire.

- If Slack redelivers a recently completed message after a gateway restart, the gateway recognizes
  it and avoids starting another paid turn.

- In Slack, a license fallback warning stays with the answer when the agent starts with a
  tool call. The live progress card appears above that answer.
- Claude replies keep a paragraph break between tool narration and the next assistant message
  when the provider supplies no spacing.
- When both harnesses fail, Slack’s retry card shows a readable reason even when the second
  provider returns a long JSON error.
- The Claude login watch remembers both daily warnings, so switching repeatedly between an
  expiring and a missing login no longer sends duplicate admin messages.
- Stopping a thread loop while its answer is being delivered keeps future ticks cancelled. An
  actively interrupted tick preserves its usage and no longer posts a scheduled-failure notice.

- Slack Stop now also signals queued turns’ cancellation controllers when clearing a busy thread or channel.
- A thread in `/sudo` now shows a red **🔓 Sudo off** button first in every reply menu (and on
  the "Sudo enabled" notice), so the host posture is visible and one admin click returns the
  thread to its container.
- Redesigned admin Settings with one scrolling column of cards, category jump links, compact
  platform connections and two-column fields on wide screens. Search now opens individual fields across categories, including settings
  inside closed cards. Messages and Calls have separate categories with directly editable controls.
  Conversation defaults now live in Conversations → Templates, shared grants and skill templates
  in Skills, and organization variables in Variables. System health shows Slack and harness status.
  Existing organization-wide run tokens are managed on the API page.
- SSH access: a channel whose SSH host key had become group-readable (`0640`, for example after
  a copy or a restore) refused every SSH and VS Code session before the handshake, because
  OpenSSH rejects an unprotected private key. The gateway now resets the key to `0600` before
  each session; restart the gateway once after updating.
- Composio script relay (SDK mode): scripts in a channel container can now call Composio tools
  without any Composio API key. Each turn gets a short-lived grant; the gateway runs every call as
  the requester's or the channel's identity, with app policy, account checks and the Slack
  membership approval card. An admin in an Admin-mode channel can also use any user's connections
  in the organization project. A channel no longer needs a `COMPOSIO_API_KEY_SDK`-style variable
  for this.
- Automations: each automation on the Automations page now shows its AI cost for the selected
  window next to its success rate, and an **Open last run** link that opens the last run's thread
  directly in the Slack app (Ctrl/⌘-click opens it in the browser). A run that failed before
  posting its answer still opens the thread it started in. The admin console now offers the
  Slack links too.
- Automations: the top of the Automations page (admin console and Activity dashboard) now shows
  the total number of runs and the total AI cost of the last 30 days, with the average cost per
  run. They stay on 30 days whichever window (24h / 7d / 30d) is selected for the rest of the board.
- Agent guide: the built-in `gateway-usage` guide now describes only the Composio mode the gateway
  runs. In SDK mode agents are told each identity's Composio user id and that container scripts
  reach the same connections through the Composio script relay (no key); in
  Personal mode they are told the identities are each owner's own Composio account and the
  Workbench is the code path unless that account's own project key is provided.
- Containers: on a system-service install (`scripts/install-systemd.sh`), restarting or updating
  the gateway no longer kills every channel container and whatever was running inside it. Before,
  each restart left containers that looked running but were dead, and messages failed with
  "container is not running" or "is stopping — inspect it by hand" until someone removed them.
  New installs are fixed. **Existing system-service installs must run
  `sudo bash scripts/repair-service-unit.sh` once on the gateway host** (no restart needed); until
  then the gateway warns at boot and under Settings → Container runtime, and cleans up dead
  containers itself at startup. Stopping the service now leaves its containers running; the
  uninstaller stops them.
- Email accounts: new admin switch Settings → **Email accounts (IMAP/SMTP)**, off by default. While
  off, nobody sees the Email accounts sections, no mailbox can be connected and runs get no email
  tools or guide instructions about email; stored accounts are kept. **Upgrading installs that use email accounts must turn it on.**
- Licenses: a channel's own account is now an engine license limited to that channel. Channel
  settings → Runtime shows **Licenses for this channel** (Claude or Codex; any sign-in, API key or
  provider) with an **Add a license for this channel** button that opens the Settings → Engine
  licenses form locked to the channel. The old "Connect a Codex account for this channel" block is
  gone. Existing channel Codex accounts are converted once on upgrade, keeping their sign-in (no
  re-login) and the threads, pins and schedules that used them. The gateway's own Codex sign-in
  moved to Settings → Engine licenses → Codex → Default sign-in → **Sign in**.
- ROI: every automation, API source and skill can now carry how many minutes one successful run
  (or use) saves and an hourly rate. The Automations page shows the time saved, its value, the AI
  cost, net value and ROI for the selected window, per automation and in total. A new **ROI** page
  (admin console and each member's Activity dashboard) puts automations, API runs and skills side
  by side over 7, 30 or 90 days. Admins set a default hourly rate and the skills' values; creators
  set their own automations' and API tokens' values, on the page or by asking in chat. Skills show
  value only — their AI cost is part of the run that used them.
- Skills: the agent now asks how many minutes a new skill saves per use and at what hourly rate
  while creating it, and stores the answer as the skill's ROI. Anyone who may edit a skill can
  change these numbers by asking in chat; admins can still set them on the ROI page.
- Automations: HTTP API runs and scheduled automations now share one run history. API runs get
  everything schedules had — 90 days of runs, the full list of problem types with fix steps,
  **Acknowledge**, and the event timeline. A new **Trigger** filter separates Scheduled from API.
  An API run that was never asked to report an outcome shows as **Completed** instead of as a
  problem. A webhook that was not accepted shows as "Webhook not delivered". Each API source has
  a limits panel (runs in flight, calls rejected at the limit, repeated calls deduplicated).
  `POST /api/runs` accepts an optional `name` to group calls into their own automation, and
  `GET /api/runs/:id` returns `name` and `webhookDelivery`. After three failures in a row the
  owner of a schedule or API token gets one direct message.
- Dashboard: Activity loads the newest 100 conversations per tab (plus everything working,
  waiting or pinned) with a **Load more** button, instead of up to a thousand at once. Tab counts
  still show the full totals.
- Dashboard: Activity shows a thread as working, and then done, about as soon as it happens. The
  live feed no longer waits on Slack reads before each update. Dashboard lists report their load
  time to the browser (`Server-Timing`) and log slow loads.
- Automations is now a health board, the same page in the admin console and in every member's
  Activity dashboard: what didn't run or didn't arrive comes first, each automation shows its last
  30 runs as run + delivery, a plain-language problem and numbered fix steps, with views, filters,
  search and a 24h/7d/30d window. Creators (and admins) can pause, edit and **Run now** from the
  page; everyone else who can see an automation gets a read-only view. Errors can be
  acknowledged once handled — one run, all of an automation's errors, or everything in the list —
  so the automation goes back to Healthy while the run history keeps the failures; a new failure
  re-opens it.
- API runs can be `hidden` (nothing posted in chat) or `on-failure` (one alert only when a run
  fails or is blocked); scheduled tasks can send results only when they fail or are blocked.
- Automations now include HTTP API runs: each channel API token (and, for admins, the
  organization key) appears on the Automations page with its recent runs, outcome, model, cost and
  failures. API runs report a task status (`taskStatus`, `outcome`) beside `status`, so a usage-limit
  refusal or broken connection no longer reads as "completed". Schedules and API runs accept an
  optional success criteria ("goal") that the agent checks and reports against.
- Dashboard: Activity, Automations and the other dashboard lists load much faster for people in
  many private channels — Slack membership is now remembered for up to a minute (cleared at once
  when someone joins or leaves) instead of being re-fetched one channel at a time on every load.
  Thread status stays live.
- Dashboard: every page now uses the same wide layout; Skills moved into Settings; Automations can
  show only the conversations whose automations are failing; Subscriptions are grouped by harness.
- A channel can now reach a private or local service — a LAN SSH/SFTP or FTP server, a NAS, an
  internal API, an MCP server on the gateway host — once an organization admin approves that exact
  host and port. Ask with `allow_channel_private_host`; the card shows the address the host
  resolves to, and the proxy keeps using only that address. Services on the gateway host itself
  are reached as `host.channelgate.internal:<port>`. Cloud metadata addresses and the gateway's own
  admin port can never be approved. `revoke_channel_private_host` removes an entry.
- A turn whose license hits its usage limit now tries every other license of the same harness
  that the conversation may use, even when nobody chose "Any license" — then, if failover to the
  other harness is on, each license of that harness one by one. Before, a conversation with no
  pool stored went straight from its one Claude license to Codex's own sign-in and stopped there,
  while other approved licenses sat idle. A selection that lists specific licenses keeps its list.
- The running/Stop label now shows only the real model and effort (`Opus 5.5 (low)`)
  instead of the license name, and never says `CLI default` or `default effort`: a license with no
  default of its own uses its harness's default model and effort, an unset model is the one the CLI
  reports, and an unset effort is resolved to a concrete level the run is given (the model's
  declared default, else Claude `high` / Codex `medium`).
- Any engine license can now be limited to one conversation. In Settings → Engine licenses, a
  license's form has "Available in": every conversation, or one channel or DM. This is how a
  customer's own account in one channel is set up now, and it works for every kind of license on
  both harnesses — a Claude or ChatGPT sign-in, an API key or custom server, Bedrock, Vertex AI,
  Azure. A limited license runs only in that conversation (and in code channels opened from it),
  is not offered anywhere else, and cannot be the gateway default. Limiting a license needs
  Enterprise. Existing licenses are unchanged, and the channel-account Codex sign-in that channel
  members start from a channel's settings keeps working as before.
- Approved harnesses now also decide whether `claude` works inside a channel's container. Before,
  a channel approved for Codex only could still have a tool or a terminal run `claude` on the
  gateway's own Claude sign-in. Now that login is not loaded there, the network proxy refuses it
  for that channel (including a copy left from before the list changed), and `claude` starts
  signed out and says that Claude Code is not approved in the channel. Over SSH the terminal uses
  an added Claude license the channel may use, if there is one. Channels without an Approved
  harnesses list, and channels that approve Claude, are unchanged.
- API tokens can now be created and revoked from Slack channel Settings → API tokens and from the
  Activity dashboard's Settings → API tokens (pick the conversation), not only by asking the agent.
  Each token still belongs to one conversation and one person, its value is shown once, and you
  see your own tokens — or all of them in a conversation you manage.
- Google Chat: Composio SDK mode (Enterprise) now works in Google Chat. A Google Chat author and
  space get their own Composio identities, scoped to the Google Cloud project of your Chat app's
  service-account key, so agents there receive the personal and the shared Composio connection like
  in Slack and Teams (only the personal one in direct messages). An author is identified by their
  Google account ID, not their e-mail address, and is ready after their first message to the app.
  Slack and Teams identities and the accounts connected to them are unchanged.
- Teams: Composio SDK mode (Enterprise) now works in Teams conversations. A Teams author and
  conversation get their own Composio identities, scoped to your Microsoft Teams tenant, so agents
  there receive both the personal and the shared Composio connection like in Slack. Set the Teams
  tenant ID in Settings → Microsoft Teams. Slack identities and the accounts connected to them are
  unchanged.
- Google Chat: spaces now appear in the agent directory, and agents in two Google Chat spaces can
  talk to each other. `search_agents` in a space lists the other spaces whose agents can help
  (never DMs or group chats, and only spaces everyone in the conversation already belongs to).
  "Ask the Sales Team agent …" posts the usual approval card in your thread; after you approve, the
  question opens a new thread in that space, its agent answers there, and the answer comes back
  into your thread as a new turn, as on Slack. You can also type `@app ask #"Sales Team" <question>`
  to send your own words without a card. Both spaces must be on Google Chat and you must be a member
  of both; a Slack or Teams channel cannot be reached from Google Chat (or the other way round).
  `/stop` in the other space's thread stops its agent's turn.
- Google Chat: thread forks. In a named space that uses threads, ask the agent to split topics into
  forks and approve one **Create N forks** card (you or an admin, also in Auto mode), or type
  `/fork <new message>` yourself. Each fork is a new thread in the same space that starts from a
  copy of the source thread's conversation, and the source thread gets the links. Forking waits
  for the source thread's current answer; messages you send there meanwhile run after every fork
  has its copy. Direct messages, group chats and spaces without threads say why they cannot fork.
  `/fork :shortcut` is not available in Google Chat yet.
- Licenses: a selection whose first license is signed out now continues on its next license.
  A conversation set to several licenses of one harness ended with the first license's sign-in
  error when that one had no login, although another selected license could have answered. It now
  moves on and says so ("… has no usable sign-in right now — using …"). A missing sign-in still
  never moves a conversation to the other harness, and with one license selected it fails with
  the sign-in remedy as before.
- Licenses: the key check on a custom server is now honest in both directions. A server that
  refuses its model list (HTTP 401 or 403) no longer marks the license "Key rejected" and blocks
  it — many compatible servers do not offer that list; the license stays usable and its first
  turn is the check. And "the server accepted this key" is shown only when the server returned a
  model list it would not give without the key; a web page, a health answer or a public list is
  reported as "not tested". The vendors' own APIs still reject a wrong key on the spot. If one of
  your custom-server licenses was marked rejected by an earlier check, press Verify once.
- Licenses: switching a license off (or removing it from a channel's approved list) now stops its
  key immediately, including in a process, SSH session or background job that was already running
  on it; switching it back on restores it. A conversation set to a switched-off license with
  nothing else approved to run there says so instead of starting.
- Licenses: a Claude Code API license accepts a blank server address (the vendor's own API), as
  the Codex one already did. A stored address that is not valid is never replaced by the vendor's
  address, so a custom server's key cannot be sent to the vendor by mistake.
- Licenses: `claude` started inside a turn that runs on a Vertex or Azure Claude license no longer
  calls that cloud without a credential; it uses the gateway's own Claude sign-in like every other
  nested `claude`.
- Google Chat: an agent can fetch a file posted on an earlier message of the space it is answering
  in (`conversation_download_file`, as on Teams), so "use the PDF I posted above" works without
  reposting. The file must be uploaded into Chat; a file shared from Google Drive is refused with a
  request to upload it directly.
- Google Chat: when you mention the app in the middle of an existing thread it has not worked in
  yet, its first answer there already sees the thread's earlier messages (the last 20, shortened),
  as in Slack. This needs the same administrator-approved message-read scope as
  `conversation_history`; without it, or if the read fails, the answer simply runs as before.
- Teams and Google Chat: ✅ on a message that carries no tracked reminder now marks that
  conversation done in your Activity (if you started it) or dismisses it from your own Activity list
  (if you only took part), instead of answering that there was nothing to acknowledge. A new message
  in the conversation brings it back. A tracked reminder is still closed first.
- Teams: a request cut off by a gateway restart no longer leaves its "Agent is working…" message
  spinning beside a separate warning. That message becomes the interruption notice, which now has
  a **Run again** button for the person who asked (for 24 hours). The gateway still never reruns
  such a request by itself, because it may already have done something; the button replays the
  original request once, through the usual access checks. The conversation's Activity entry shows
  the interrupted request as an error instead of idle.
- Google Chat: editing a message to add a mention of the app now runs it, as on Slack and Teams.
  It runs once, as the person who wrote the message, in its thread; editing a message the app
  already answered, removing a mention, another app's mention and edits in a DM do nothing.
  Google only reports edits through the same Workspace Events subscriptions as reaction controls,
  so this needs the **Reaction events topic** and its administrator approval; existing
  subscriptions are updated in place when the gateway restarts. The app's own Chat id is now
  remembered across restarts.
- Google Chat: a message sent while its session is busy now gets **Steer conversation** and
  **Cancel request** buttons under its "Queued in this session" line, as on Teams and Slack. Steer
  interrupts your own running request and answers the queued message next; Cancel drops only that
  message. Only the sender, or a current admin the conversation admits, can use them; a steer never
  interrupts or jumps ahead of another person's work, and refusals are shown only to the person who
  clicked. The buttons need the HTTP endpoint connection and still answer after a gateway restart.
- Google Chat: a background job's or agent's "started" notice now has a **Check status** button
  whose answer (elapsed time, recent output, or the finished job's last lines) only the clicker
  sees, and `/jobs` privately lists the conversation's running background work.
- Teams: an agent can read the earlier messages of the channel, channel thread or group chat it is
  answering in (`conversation_history`, like Google Chat) and fetch a file posted on one of them
  (`conversation_download_file`), so "catch me up" and "use the spreadsheet I posted earlier" work
  without reposting. Both need Teams all-message events (the same Graph permissions); the file
  download also needs Teams file access and only reads the SharePoint drives you allowed. Personal
  chats keep no readable history.
- Teams: a background job's or agent's "started" notice now has a **Check status** button, as in
  Slack. It shows the job's elapsed time and recent output to whoever clicks (members, approved
  users and guests of that conversation only), and keeps answering from the job's log after it
  finishes. `/jobs` lists the conversation's running background work, each with its own status
  button.
- Teams: a message sent while its session is busy now gets **Steer conversation** and **Cancel
  request** buttons, like Slack's busy-thread card. It is still queued and runs on its own; Steer
  interrupts your own running request and answers the queued message next (the interrupted
  answer says so), Cancel drops only that message. Only the sender, or a current admin the
  conversation admits, can use the buttons; a steer never interrupts or jumps ahead of another
  person's work. The card says when the message starts, and its buttons still answer correctly
  after a gateway restart.
- Google Chat replies render as intended on every Chat app. The formatter writes Markdown, but no
  request said so, and an app created before Markdown became Google's default showed literal `**`
  and `[label](url)`. Every reply and edit now asks for Markdown (and still delivers if Google
  refuses the field). Mentions use Markdown mode's `<chat-user>` tag, and any mention or other
  `<chat-*>` tag written by the model is defanged in every letter case, so it can never ping the
  space.
- New gateway tool `conversation_history` for Google Chat: the agent can read earlier messages of
  the current thread or the whole space (public messages only) when it is mentioned mid-thread or
  asked to catch up. It uses the same administrator-approved `chat.app.messages.readonly` scope as
  reaction controls; without that approval the tool explains what is missing and messaging is
  unaffected. `docs/GOOGLE-CHAT-PARITY.md` records Google Chat's parity with Slack.
- `claude` in an SSH session now runs on the channel's own Claude license. A channel set to a
  Claude license you added — a second Claude account, a custom server, an API key or a cloud
  route — got the gateway's own Claude login in its terminal, a different account than the
  channel's turns. The terminal now uses the channel's license. Nothing of that license is stored
  in the container: the session holds a placeholder the gateway swaps on that license's own
  server, so it needs the egress proxy, and Claude Code shows it as an API token rather than a
  plan. Channels on the gateway's own Claude login, and Codex channels, are unchanged.
- `codex` in an SSH session now runs on an API-key, cloud or custom-server license. Such a license
  was refused in a terminal, and a channel set to one got the gateway's ChatGPT sign-in there
  instead — a different account than the channel's own turns. The terminal now uses the channel's
  license whatever its kind. The key still never enters the container: the session holds a
  placeholder that the gateway swaps on that license's own server, so these licenses need the
  egress proxy.
- An admin can now set a channel's approved harnesses by asking the agent. Which harnesses and
  licenses a channel may use could only be changed in Settings; an organization admin can now say
  it in the channel ("approve only Claude Code and the Team seat license here"), and anyone can
  ask what the channel is allowed to use. Everyone in the channel still picks among the approved
  entries with `/model`; only admins change the list, it still needs an Enterprise license, and it
  cannot leave out the license the channel currently runs on. The same works as a typed command
  in Slack, Teams and Google Chat: `/harnesses` shows the list, and an admin sets it with
  `/harnesses harness:claude, Team seat` or clears it with `/harnesses all`.
- `/resume` now finds a session that was started under a license you added. Each added license
  keeps its sessions in its own directory, and `/resume` looked only in Claude Code's and Codex's
  default ones, so such a session was always "not found" — even when you pasted the command
  `/resume` itself had printed. The thread continues on the license that holds the session; a
  license the channel is not allowed to use is never searched. For a license whose sessions cannot
  be opened in a terminal, `/resume` now gives the session id and how to continue it in another
  thread, instead of a command that only printed a refusal.
- The login watch now covers the sign-in licenses you added. An added Claude or ChatGPT account
  that is no longer signed in — or, for Claude, whose sign-in lapses within three days — is
  reported to every admin in one direct message with the command that signs it in again. You are
  told once per license per problem, not daily; the service log repeats it hourly. Licenses with a
  key have no sign-in and are not watched.
- The run API now refuses a `model` its license cannot serve. A model of the other harness, or one
  a custom-server license does not list, was dropped when the run started and answered on the
  license's default model — a successful job from a model the caller had not asked for. `POST
  /api/runs` answers 400 before a job starts, naming the license and (for a license with its own
  list) the models it serves; a reused conversation, whose license is only known once its turn
  starts, fails that job with the same sentence. Callers that relied on a mismatched `model` being
  ignored must send a model of the license, or omit it.
- A health check now starts each engine CLI once. Every license's check began with its harness's
  `--version`, so the admin page's health poll started one process per license, all at once — a
  gateway with many added licenses ran dozens of `codex --version` processes per poll. One check
  now asks each CLI once and every license reuses the answer; each license still reports its own
  sign-in state, and nothing is remembered between checks.
- Fix `codex` in an SSH session running on a different ChatGPT account than the channel. A
  container's `CODEX_HOME` is set when the container is created and is not rewritten when the
  channel's license changes, so the terminal's `codex` read one directory while the selected
  license's sign-in was written to another — usually finding the gateway's own sign-in instead of
  an added license's (or Codex EU's). A session's `codex` now runs in the channel's selected Codex
  license's own directory with that license's relayed sign-in, also for a channel that follows a
  gateway-default license and for a Claude channel whose Approved harnesses admit one Codex
  license. A license that is not signed in, an API-key or cloud-provider Codex license (not usable
  from a terminal yet) and a channel that may use no Codex license leave `codex` signed out with
  the reason printed, never on another account. A `CODEX_HOME` typed in a command still wins.
- A harness picked by name now brings its other sign-ins. Typing `codex` (or `claude`) in a
  conversation that runs on the other harness, a model shortcut or `/fork :shortcut` on a harness's
  own sign-in, the harness-switch card and a typed `/model <harness>` in Teams and Google Chat used
  to pin that harness's default sign-in alone, so a usage limit on that one account failed the turn
  while another approved sign-in of the same harness sat idle. The pick now carries the harness's
  other subscription sign-ins usable in the conversation, in order, and the turn moves to the next
  one with a note naming the license that answered. Licenses billed per use (API keys, cloud
  routes, custom servers, a channel's own Codex account, Qwen) are never implied; a conversation's
  own stored selection, a thread's pin, a typed license id and every picker that asks which license
  are unchanged. `codex eu` written with a space now picks the Codex EU license while it is
  switched on (a task that begins with the word "eu" needs `codex: eu …` there).
- Fix updates rolling back on a configured gateway because the update's own test step failed. The
  updater runs the test suite with the serving daemon's environment, so tests saw the live Slack
  tokens, public URL and secrets instead of their fixtures (six settings, passkey and Slack-email
  tests failed on the host while passing everywhere else), the update was rolled back, and the
  channel image was never rebuilt. The test runner now strips the deployment's configuration
  (`scripts/test-env.mjs`); test switches such as `CG_LIVE_CONTAINER` still pass through.
- Security hardening (audit batch 5): a `POST /api/runs` authenticated by the admin session cookie
  now needs the same `X-CG-Request` header as every other cookie-authenticated change (run-API
  keys and channel tokens are unchanged); a symlink inside a host skill folder (`~/.claude/skills`,
  `~/.agents/skills`, `GATEWAY_SKILL_SOURCES`, folder sources) is followed only while it stays
  inside that skill's own folder — a link to any other host file or another skill is skipped with a
  log warning instead of being copied into channels (a skill folder that is itself a link still works);
  the gateway control server of a host `/sudo` turn now applies the run capability liveness rule
  too (asked of the daemon on every tool call, refused with the same sentence and audit event once
  the conversation has no live work, failing closed if the daemon cannot answer); the Teams webhook
  requires the Bot Framework token's `serviceurl` claim and the activity's `serviceUrl` to be present
  and equal (Microsoft's own SDK rule) and documents why a single-use token rule cannot apply —
  verbatim replays are already dropped by the 7-day durable dedupe; run capabilities and approval
  links are signed with separate keys derived (HKDF) from the daemon secret instead of the secret
  itself — an approval link minted before the upgrade (at most 30 minutes old) stops working; answer
  the card or ask again; Microsoft Graph's `validationToken` is echoed only while the gateway is
  creating a subscription, without a notification body, for Graph's own characters, as
  `text/plain; charset=utf-8` with nosniff and no-store — any other request gets `400`.
- Teams settings now collect your edits and save each section at once. General, Variables, MCPs,
  Skills and Automations end with one **Apply to channel**, **Apply to thread** and **Discard**;
  Apply saves only that section, pending changes in other sections stay until you apply or
  discard them, and nothing is written if any part is invalid or someone changed it meanwhile
  (the window says why). General saves the channel's runtime and access together. **Apply to
  thread** gives the thread its own settings without touching the channel or other threads:
  variables (always hidden behind the egress proxy, on fixed hosts, and only while that thread is
  the only work in the container), its own or no Composio/Make connection, and extra skills or
  Cloud MCPs. Background agents and jobs launched from the thread use them too. Thread
  automations are limited to loops running in that thread. The window has a new full-width layout
  with two-column navigation. Google Chat and Slack settings are unchanged.
- Dependencies: `hono` (pulled in by `@modelcontextprotocol/sdk`) moves from 4.13.14 to 4.13.19 in
  the lockfile, clearing GHSA-4m76-xfj5-7975 (`mount()` middleware bypass) and the four other
  advisories for `hono` ≤ 4.13.15. ChannelGate was not exposed: it reaches `hono` only through the
  SDK's Node request adapter for the skills MCP endpoint and uses none of the affected router,
  `mount()`, `css`, `csrf()` or `validator` features. `npm audit --omit=dev` reports no
  vulnerabilities.
- An update that changes a file the channel image copies in from `src/` — the MCP socket bridge,
  the egress forwarder, `cg-egress-connect`, the Codex secret-env bridge, the Claude Stop hook or
  a module they import — now rebuilds the image by itself, with no `imageSpecVersion` bump. The
  image carries a new `cg.image.bundle` label for those files; Settings → Container runtime shows
  "Image rebuild required" while it does not match. A helper-only rebuild reuses the cached
  toolchain layers. **After a manual `git pull` that touches one of these files, run
  `npm run build:image`.** Images built before this release have no such label and are rebuilt
  once, by the update that brings it.
- Teams Files window: **Parent folder** and **Refresh** buttons join Root and the page buttons,
  and an empty folder says so instead of showing a bare heading. **Upload files** now names the
  destination folder you are browsing (and refuses one that is not a real workspace folder), and
  tells you to Refresh after uploading. **Back to files** from a file or the upload card returns
  to the page you were on, not the first page of the folder.
- Remove the organization-wide Composio token. Composio now has exactly two identities: a
  conversation's own token (`composio-agent`) and each person's own token (`composio-user`). A
  channel without its own token no longer borrows a gateway-wide account; it simply has no
  `composio-agent`, and DMs keep only `composio-user`. The Settings → Integrations token card and
  the per-channel "Fall back to organization tokens" switch (admin UI, Slack and Teams settings)
  are gone. A saved organization token is deleted from `settings.json` on the next start. **Before
  updating, give every channel that relied on the organization token its own token** (channel
  Settings → MCP → Composio). Composio SDK mode is unchanged.
- Say why a connection to an undeclared server and port fails instead of dropping it silently.
  With Network on, the egress proxy carries only HTTPS to a host and port the channel has not
  declared, so an SSH or database client through `cg-egress-connect` used to see a dead connection.
  The helper now stops before anything is sent and prints one line naming the host and port and
  the fix: ask for them with `allow_channel_ssh_host`. Declared destinations and HTTPS are
  unchanged. Needs the rebuilt runtime image (spec 1.6.4), which updates build automatically.
- Fix engine licenses after a review of the Claude Code / Codex license handling:
  - Deleting an added license no longer breaks what used it. Threads it had answered were refused
    as "not an approved harness" and a channel that still named it could not open its settings;
    both now continue on the conversation's current default, in a fresh session with the thread's
    history. The only license that is switched on can no longer be deleted.
  - A custom server's own model names (for example `glm-4.6`) are accepted as the default model,
    in channel settings, in shortcuts and in `/model`; they used to be rejected for not looking
    like a Claude or GPT model. A license with its own model list offers only those models, and
    removing a model from the list clears a default that pointed at it. A list longer than 40
    models is refused with the count instead of being shortened silently.
  - Claude Code on a custom server now asks that server for models it actually lists when it
    starts subagents or uses its small fast model, instead of Claude model ids.
  - Cost for an added Claude sign-in or Anthropic API license was recorded as the session's
    running total on every turn of a resumed thread, so long threads were over-counted. Each
    turn now records its own cost, and license spend is included in the Claude / Codex split on
    the Usage page. A Codex license on a server that is not OpenAI's records tokens without
    OpenAI's price. Rows recorded before this update are not corrected.
  - A thread pinned by hand to a harness that is later switched off is no longer answered by the
    other harness; the reply says the harness is disabled and what to do.
  - Typing `claude …` or `codex …` in a thread already pinned to another license of that harness
    keeps that license instead of resetting the thread to the default sign-in.
  - Background memory saving now works in conversations that only allow an added Claude sign-in
    license.
  - Changing a license's server address to another host asks for its key again. A server that
    answers HTTP 403 for its model list is shown as unverified, not as a rejected key.
  - Pressing Verify on a license no longer makes the next Save on the same Settings page fail
    as out of date.
- Everyone who may talk in a channel can now change its harness, license, model and effort —
  `/model`, `/license`, `/effort`, model shortcuts, `/fork :shortcut` and the runtime pickers in
  Settings, in Slack, Microsoft Teams and Google Chat. What they may pick is bounded by the
  channel's *Approved harnesses* (all, or specific harnesses and licenses), which only
  administrators can change. **The setting "Who can change the model/runtime in channels" is
  removed.** It defaulted to "Org admins only", so on most installations members could not use
  `/model` or the shortcuts in a channel; after this update they can. To keep a channel on one
  harness or license, set its Approved harnesses.
- Answer a license or model pick that the channel's Approved harnesses list does not allow. In
  Slack, typing `codex …`, a license id or a model shortcut for a harness or license the channel
  has not approved — or pressing "switch" on the harness-switch card — used to do nothing at all:
  no reply and no run. The thread now gets a reply naming what was refused and what the
  conversation may use, and keeps its current selection. `/fork` onto a license that is not
  approved is refused the same way instead of leaving an empty fork thread.
- Add a **Skills** tab to the Activity dashboard: pick "Only me" (your skills in every
  conversation), your direct messages, or any channel you can access, then search, filter and tick
  the skills it loads and save. Organization and template skills show as always on. Settings →
  Skills now links there. Changing a skill in a direct message that follows the organization's
  default setup now takes effect (it used to be silently ignored) by giving the DM its own copy.
- Show skill requests **waiting for approval** on the Activity Skills page: each conversation lists
  the requests made in it that an organization admin has not decided yet, to every member of that
  conversation; "Only me" lists your own. The conversation picker shows how many are waiting.
- A channel whose work folder is a git repository no longer writes its standing instructions into
  the project's tracked `AGENTS.md`. The gateway assembles an untracked, git-excluded `CLAUDE.md`
  (the project's `AGENTS.md`, its private `AGENTS.local.md`, then the channel's own rules) and links
  `AGENTS.override.md` to it for Codex, so both engines read the same rules and a "replace" can
  never overwrite the project's guide again. Where a repository tracks its own instruction file, a
  replace is refused and only appends are allowed. This repository stops tracking `CLAUDE.md`; link
  it to `AGENTS.md` for a local Claude Code session.
- Agents working in a git repository now clean up completely after landing a task: the worktree,
  the local branch, and the branch on GitHub (or another remote) if it was pushed, then prune stale
  remote references. Unmerged branches are still never deleted.
- Let a channel's members approve or reject edits proposed for **their own channel skills** (for
  example an edit filed from another channel), by asking the agent in that channel — no admin and
  no approval card needed, just as when they edit the skill themselves. Organization skills,
  sharing a skill with the organization, deleting from the catalog, templates and skills from
  read-only sources still need an admin. The Skills page lists these requests in the owning
  conversation and says who decides each one.
- Keep the admin dashboard signed in across gateway restarts: sessions now persist in the
  database (only the cookie token's hash is stored). A passkey or password-plus-Slack-code
  sign-in lasts thirty days and survives seven idle days instead of thirty minutes idle / twelve
  hours; the password-only setup sign-in keeps the short window. Opening Activity from the admin
  dashboard now also gives a thirty-day Activity session. Sensitive changes still ask for a fresh
  passkey within five minutes, and revoking sessions, removing a passkey or changing the password
  still signs those browsers out at once.
- Subscriptions now covers every license: each added Claude or Codex sign-in license (and Claude
  Extra with a Claude subscription) shows its own account's usage, cards are titled with the
  license's name, plan badges no longer wrap or show raw ids, and licenses that cannot have an
  account-wide quota (Codex channel accounts, API/provider licenses) are listed in one short
  "No subscription quota" section instead of empty "Not supported" cards.
- Every license the gateway ships with can now be renamed with **Rename** — including *Codex
  (channel account)* — not only each harness's own sign-in. A blank name restores the original.
- Add a **Copy command** button to the "Not signed in — run …" line under a license in Settings →
  Engine licenses, so the sign-in command no longer has to be selected out of the sentence.
- Every engine license except a harness's own sign-in can now be removed in Settings → Engine
  licenses, including the ones ChannelGate ships with: Qwen, Qwen EU, Codex EU, Claude Extra and
  Codex (channel account) each have a **Remove** button. Removing one switches it off, takes it
  out of every picker and its Settings card, and deletes its own stored key or sign-in;
  conversations that used it fall back to their defaults. Removed licenses are listed under the
  list with **Restore**, which brings one back switched off and to be set up again. The harness's
  own sign-in ("Default sign-in") cannot be removed but can now be renamed with **Rename**; the
  name shows wherever a license is chosen.
- Fix Activity's **Group by → Channel** cards so their cells stay inside the card and line up
  with the column headers. Before, the cells sat about 40px to the right of their headers, resized
  columns could run past the card's edge, and the coloured channel heading could stop short of
  the card's edge or run past it. Wide saved columns now scroll the table sideways.
- Add provider licenses and an **Engine licenses** section in Settings. An administrator can now
  add, for either harness, an API key or a custom server (the Anthropic Messages API for Claude
  Code, the OpenAI Responses API for Codex), Amazon Bedrock (region and Bedrock API key), Google
  Vertex AI (project, location and a service-account key file) and Microsoft Azure (Foundry for
  Claude Code, Azure OpenAI for Codex). Every license is listed, added, signed in, verified,
  edited and removed in the new section, and the form asks only for what the chosen kind needs.
  Keys and key files are write-only and never enter a conversation's container: the container
  holds a placeholder that the gateway's network proxy replaces on that license's server only,
  and for Vertex the gateway exchanges the key file for short-lived tokens itself. Not included:
  AWS access keys, roles or SSO for an added Bedrock license, chat-completions-only servers for
  Codex, and dollar costs for cloud providers (tokens are recorded). The provider routes were
  checked against local mock servers; acceptance against real Bedrock, Vertex and Azure accounts
  is still open.
- Add engine licenses. ChannelGate now treats Claude Code and Codex as the two harnesses and
  everything else — the dedicated Codex login, a channel's own Codex account, Qwen, Bedrock — as
  a license of one of them. Administrators can add as many licenses as the organization holds, in
  Settings: a further ChatGPT sign-in for Codex, a further Claude sign-in, or an API key for the
  Anthropic API or a compatible endpoint. Each license has a type (subscription, business,
  enterprise, education or API); a sign-in's declared type is checked against the plan the
  sign-in reports, and an API key is checked against its endpoint. Wherever a harness is chosen —
  the gateway default, a channel, a thread, `/model`, a run API call — the choice is now harness,
  then license, then model and effort. A license can be one license, several, or *Any license*;
  when the one a turn runs on cannot answer, the turn moves to the next selected license on its
  own and says so at the top of the answer. Only after those does the existing switch to the
  other harness apply, and never for a pinned thread. With a single usable license for a harness
  the license step is not shown, so installs that add none see the same screens as before with
  the first picker labelled *Harness*. *Approved harnesses* (Enterprise) can lock a channel to
  individual licenses or to a whole harness, which also covers licenses added later. Nothing
  needs migrating. Removing a license sends the channels and threads that used it back to their
  defaults. Not included yet: usage windows for added Claude
  sign-in licenses. This is separate from the ChannelGate license key under Settings → License.

- Fix turns interrupted by a restart not being resumed in Slack channels. Recovery started the
  moment Slack connected, while the gateway was still re-checking which channels the bot is in,
  so the resumed turn was refused with "Slack channel membership has not been verified" and the
  person was asked to send the message again. A recovered turn now keeps its place in the thread
  until its channel is verified and then resumes; after two minutes without a verification it is
  replayed anyway and reports the reason. Containers of Slack channels that kept running across
  the restart also get their network back once membership is verified. Before, that restore ran
  before Slack connected and failed for every Slack channel.

- Remove the OpenCode harness. ChannelGate no longer ships the experimental OpenCode adapter, its
  settings, its pickers or its documentation; the supported harnesses are Claude Code and Codex
  (with their account variants) and Qwen. Nothing needs migrating: a channel default, DM
  template, thread pin or thread session that still names `opencode` follows the normal default
  and starts a fresh session with the chat transcript replayed, and an approved-harness list keeps
  its other entries. A channel whose approved-harness list named only OpenCode keeps approving
  nothing until an admin picks its harnesses again. The admin UI no longer labels a channel
  "network unsupported"; every remaining harness honors the *Allow network* switch.

- Make Done, Hide, Later and Pin on the Activity dashboard respond instantly. The row used to
  stay put for several seconds while the gateway rechecked access with Slack, added the ✅
  reaction and reloaded the whole list. The row now moves on click and comes back with an error
  if the change can't be saved; the ✅ is added right after the change is saved, retrying on its
  own if Slack is slow.

- Add *Start on voice clips in agent threads*, a personal setting that is off by default. With it
  on, a voice clip you send as a reply in a Slack thread where the agent answered last starts the
  agent without an @mention or 🤖. It never applies to top-level channel messages, to a clip that
  mentions someone, or to a thread where another agent spoke after this one. Turn it on in Slack
  Home → Help & settings, on the Activity dashboard → Settings, or by asking the agent.

- Stop updates from moving a channel's runtime scratch folder into its work folder. The update's
  workspace migration treated the hidden `runtime/` folder as legacy work content and moved it
  into the folder the channel's container mounts, on the first update after a channel was
  created. That folder holds a run's environment file while the run starts, so an update during a
  live run could have put the channel's secrets where the container reads them. The folder now
  stays hidden, and an update removes the empty `runtime/` folders earlier updates left behind.
  Folders with content are left in place and listed in the update log.

- Let admins approve private MCP servers on the local network. Settings → Container runtime →
  *Private MCP servers on your network* takes exact `host:port` entries, such as a CAD
  workstation's MCP plugin at `192.168.130.33:10500`. Custom MCP connections can then reach those
  servers over `http://` or `https://`. Only private LAN addresses on exactly the listed port are
  allowed. Loopback and cloud metadata never are, and the gateway checks the list again on every
  request.

- Fix a busy-loop on gateways with many conversations and custom working folders. Every channel
  settings write re-decided every conversation's folder several times over, re-reading the
  settings file each time, and the Slack membership check writes every channel on each reconnect:
  with 177 conversations the daemon stopped answering Slack's ping, reconnected and started over,
  holding one CPU core and answering health checks after 30–40 seconds. One write or read now
  decides each folder once, and the membership check hands the event loop back after every
  channel instead of writing them all in one uninterrupted block.

- Show a green **Added to queue** button on busy-thread cards and clarify that no action is
  needed. Clicking it dismisses the card while the already queued message keeps waiting and
  runs automatically. The button now comes first, before Steer Conversation and Cancel Request.

- Recover channel containers that run out of process slots. A full container with no other work
  inside is restarted before the next turn runs in it, and the reply says so; a crash the limit
  caused names it with the kernel's numbers instead of "crashed after aborting itself". Every
  container turn is told its process budget. The default limit rises from 1,024 to 4,096, and an
  install that stored the old default is raised once at boot.

- Update the runtime image Codex CLI pin from 0.162.1 to 0.170.0 and fix update smoke probes
  waiting on their own container lease during first-time shared-history preparation.

- Add GPT-6.2 Astra and Sol to bundled Codex model choices and inherited family shortcuts,
  with supported fallback reasoning levels and Standard API-equivalent usage rates. Keep
  Fable 5.2 in Claude choices and preserve existing model pins and custom shortcuts.
- Accept a scrypt hash in `ADMIN_PASSWORD` and add `npm run hash-password` to produce the `.env`
  line. Warn at boot about a cleartext or shadowed `ADMIN_PASSWORD` and about a Public URL behind
  an undeclared reverse proxy. Refuse GitHub skills-webhook deliveries with no configured secret
  or no well-formed signature before reading their body.

- Use platform logos and compact responsive app cards in Activity Connections, paginate 24 apps
  at a time, and move IMAP/SMTP accounts to their own Email accounts settings page.

- Redesign Activity Connections around searchable app cards and account details. Let users confirm
  deletion of their own private Composio connections in SDK and supported personal-token mode.

- Remove the legacy skillsmanager.uk Toolbox connection from personal, channel and organization
  settings, token tools and all engine MCP setup. Upgrade removes saved legacy credentials;
  Composio and Make.com MCP connections remain available.

- Add an application/account inventory to Activity Settings → Connections and a searchable,
  paginated SDK app picker with private authorization links and account aliases. Personal-token
  mode shows connected apps and refreshes them when the token changes.

- Let viewers resize Activity's Actions column and save its width. Widen the default so all
  six desktop action buttons fit on one row, including Call.

- Retry a stopped rootless Podman container's startup twice when its previous systemd scope
  is still loaded. Stop cancels the retry wait; other startup errors still fail immediately.

- Show Completed Activity as an ungrouped list by default, newest completion first. Pins and
  later messages no longer override completion order; other views keep their saved grouping.

- Enable multiple accounts per app in Composio SDK sessions, with explicit account selection,
  a configurable account limit and an administrator-managed app allowlist under Integrations.
  Existing sessions receive the current policy before their next run; connected accounts remain saved.

- Publish Apple's app-site association at `/.well-known/apple-app-site-association` so the
  ChannelGate iPhone app can sign in with the gateway's Activity passkeys. Public, plain JSON,
  no redirect; 404 until an administrator enters the app identifiers (Settings → *iPhone app
  identifiers for passkeys*, or `GATEWAY_APPLE_APP_IDS`).

- Use one persistent outbound SSH key across all channels on a gateway. Each agent container
  mounts the dedicated pair read-only in `~/.ssh/channelgate` and returns the same public key.
  Connections use ordinary SSH and retain existing channel-specific network/server approvals.
- Combine new Google Chat and Microsoft Teams agent threads with Slack in personal Activity.
  Administrators find and link existing accounts with user search in Users → Activity accounts. Native threads
  support status, source links, personal Hide, pins, comments and verified-starter completion,
  while retaining each platform account's own permissions.
- Repair older self-completed Slack threads remaining in Active after the shared participation upgrade.

- Fix SSH approvals for custom ports: agents can request an exact public host and TCP port,
  and the approval card opens only that destination. Existing host grants keep their legacy ports.

- Fix Composio file staging on consumer (MCP) keys handing out keys whose file Drive, Gmail and
  Slack could not retrieve (storage HTTP 404): the gateway now uploads through the workbench's
  checked upload helper from the sandbox's own `/tmp` instead of naming a key on the s3fs mount,
  and verifies the stored object is retrievable before returning the key. A file that cannot be
  fetched fails the staging call with the status instead of reporting success.

- Keep Activity signed in across gateway restarts: sessions now persist in the database (only the
  cookie secret's hash is stored), and a passkey sign-in lasts thirty days instead of twelve hours.
  Slack-link launches and admin hand-offs keep the twelve-hour session.

- Keep shared Done conversations visible in green for other participants until they Hide them.
  Your own Done removes the row from Active and keeps it in Completed; dismissal is personal.

- Let callers explicitly mark their current thread Done by voice, with the same starter/access
  checks as Activity. The call stays open and running work continues. New threads started by
  voice belong to their caller, so they can appear in Activity and be completed there too.

- When a voice-dispatched task finishes in a conversation the call has since left, the voice
  only announces that an answer is waiting there and offers to switch back, instead of reading
  the result into the current conversation.

- Roll the voice-call audio path back to the original AudioContext player after the day's
  media-element, keep-alive and jitter-buffer variants made speech scattered and hard to follow
  (the backlog cap dropped Gemini's ahead-of-time audio bursts mid-sentence). Kept from the phone
  work: the screen wake lock and the 45-second suspend instead of a hang-up when the page is hidden.

- Show shared agent conversations in each participant’s Activity. Add personal Hide and a Hidden
  view with Show; your next original message restores a hidden conversation, while other people’s
  activity leaves it hidden. Shared completion remains with the starter.

- Make the voice call a pure relay between the caller and the channel agent: the voice is told it
  is the phone line, not the agent, must assume nothing beyond the messages it has read and what
  tools return, and must hand every question it cannot answer from a message to the agent with
  `run_task`. A call opened from a thread reads up to 40 of its messages before it starts. A call
  at a channel's top level no longer opens a placeholder thread: the first spoken request is
  posted as a normal channel message whose thread the agent answers in and the call follows.
  On phones a screen wake lock keeps the display on while the call is up, and leaving the page
  only suspends the call for 45 seconds instead of hanging up.

- Cap voice-dispatched tasks per conversation instead of per call: three may be in flight in one
  thread, while tasks in other conversations start immediately and run in parallel.

- Sort Activity channel groups by their latest conversation activity, updating their order live.

- Add Activity → Calls with private completed-call history, duration, estimated voice cost,
  expandable summaries and links to visited threads. History starts with newly completed calls.

- Mount additional host folders into a channel's container beside its working folder, read-write
  or read-only, so several conversations can share one directory while keeping their own working
  folders (Settings → Additional folders; `add_channel_folder` / `remove_channel_folder` /
  `list_channel_folders`). Entries are validated like the working folder, re-checked at every
  spawn, and never derived from a symlink. The Slack file explorer, browser file links, public
  links and the workspace read tools show them as `@mounts/<name>` branches, read-only mounts
  refusing writes; the admin UI keeps each entry's path visible. Any conversation folder may be
  mounted, another channel's default folder included; only the gateway's own trees are refused.
  Admins can list **Additional allowed roots** (Settings → Container runtime) so folders outside
  the gateway user's home, such as a mounted file server, become selectable as working or
  additional folders.

- Document the enforced network-off refusal as HTTP 403 `network-off`, while preserving engine and selected connector access.

- Clarify that the optional operator-home mount is restricted to trusted admin runs in Admin channels; other members retain project mounts.

- Refresh Slack help for the current Settings pages, automatic follow-up queue and independent Codex harness selection.

- Correct `/mode` network guidance to report enforced proxy boundaries and advisory bridge/raw-network exceptions.

- Skip the obsolete rename-migration history scan during normal startup and updates on migrated
  installations. Preserve legacy upgrades, interrupted-migration retries and explicit repair tools.

- Preserve Activity channel cards when pinned, including a single pinned channel. Keep the
  channel heading, thread guide and controls, with individually pinned threads first.

- Move individually pinned Activity conversations above the other conversations in their pinned
  channel, while preserving channel groups and restoring normal ordering when unpinned.

- Carry a forked Codex thread's source rollouts when it switches between its container and a
  `/sudo` host, so resuming no longer fails with `invalid paginated history lineage … missing
  source rollout`. When a source cannot be found on either side, the thread heals from the chat
  transcript instead of dead-ending.

- Add a private **Comment** column to Activity, and let each viewer rearrange columns (drag a
  header or use ▤ Columns) and resize them (drag a header's edge). Comments, order and widths are
  saved to the viewer's account.

- Integrate the installed Activity app's title bar into its header on supporting desktop
  browsers, preserving native window controls and dragging. Keep window colors in sync with
  the selected Activity theme, with the standard header as the browser/mobile fallback.

- Default personal Activity to **Group by → Channel** for everyone without a saved grouping
  preference. Viewers can still choose Status, and saved choices are preserved.

- Keep forked Activity rows named after the new child thread, including its creator and new
  request; preserve explicit child renames across history refreshes.

- Show Activity channel pins on row hover or keyboard focus, keeping controls visible on touch
  devices and empty pinned-channel cards.

- Allow Slack `/fork` for Codex EU, Codex channel accounts and Claude Extra using their native
  fork capability. Unsupported engines now receive an accurate explanation instead of being
  told their completed turn is missing.

- Continue installed macOS Chrome Activity sign-in in a browser tab so the usual passkey provider
  is available, then resume the app automatically. Keep passkey management in Settings → General.

- Show new forked conversations as separate Activity and Slack App Home rows owned by their
  creator, with independent Open, Pin, Done, Reopen and Later actions.

- Show readable Personal conversation labels for DMs in Activity, pinned groups and the voice
  conversation list, with the participant name when available.

- Expand the additional Claude harness to **Claude Extra**: sign in with a separate Claude
  subscription or configure Amazon Bedrock from the same isolated terminal command. Existing
  logins, engine IDs and sessions are retained. Subscription turns use their own account relay;
  incomplete AWS configuration still fails clearly without switching providers or borrowing
  regular Claude's login.

- Add Settings → **Appearance** with a live logo color picker, custom hex and reset. Each gateway
  can use a distinct Activity/app icon color, including real PNG icons for installed browser apps.
  Activity Settings links administrators to the shared control. Existing Chrome Dock icons may
  need the app reopened or reinstalled to refresh.

- Make **Group by → Channel** in personal Activity easier to read: each channel is now its own
  card with a colored header, and its conversations are indented under a tree line whose dots
  show each thread's status. A channel keeps its color, and neighboring cards never match.

- Pin whole channels in personal Activity. Their current and future open conversations,
  including Later, join Pinned across status tabs; completed threads return to Completed unless
  individually pinned. Channel cards stay available when empty, and channel/thread pins remain
  independent. Pins follow search, grouping and current access, persist per viewer, and work on
  desktop, tablet and mobile.

- Keep the live Slack reply in step with the model: the streaming secret redactor now holds back
  only text that could still begin a configured secret, instead of a flat longest-secret-minus-one
  characters. With a GitHub token configured, every streamed answer used to trail the model by
  about 92 characters and only catch up when the run ended, so a sentence written before a tool
  call stayed cut off mid-word for the whole tool run.

- Fix the missing ✅ on a liked Slack answer when its feedback payload supplies the answer
  timestamp in the action container. The thread root and selected answer now both get marked.

- Add **voice calls** (Beta): a **📞 Call** reply-menu button and a **Call the agent** action on
  Activity rows open a private browser call page bound to that conversation and thread. The
  daemon speaks through Google's Gemini Live API; spoken requests run as ordinary turns in the
  bound Slack thread, authored by the caller, and the transcript, task list and estimated voice
  cost are posted there when the call ends. Admins enable it under Settings → Voice calls with a
  Gemini API key, model and voice. See `docs/VOICE-CALLS.md`. Both Google key shapes are accepted
  (`AIza…` and the newer dotted `AQ.…`).
- Voice calls on the Activity dashboard live in a docked side panel instead of a popup: the
  dashboard stays usable beside it, and the transcript reads like a chat. During a call the
  header's **📞 Call** button turns green with the call time (🔇 when muted) and shows or hides
  the panel; hiding never ends the call. Clicking another conversation's call button moves the
  existing call there, keeps its connection, and updates the voice's thread context; each thread
  retains its own transcript segment.
- Voice calls navigate: the call is an overlay on the personal Activity dashboard (the **📞 Call**
  button there starts a call in no conversation yet), the voice sees your own open conversations
  (eight most recent up front, list and search with a channel filter for more) and can switch
  the call to another thread or channel. Each thread you leave receives that segment's transcript
  and tasks, the final summary names every conversation visited, and one line about the call is
  saved to your DM memory.
- Each person can shape how the voice talks to them under Activity → Settings → **Voice calls**:
  default language, style (brief, conversational or thinking partner), patience before it
  answers, and free-text instructions. The voice also remembers that person's recent calls from
  their DM memory.

- Bring the Google Chat `/settings` card in line with Slack's Settings: the pages are now
  **Agent, Access, MCP, Variables, Skills, Schedules, Diagnostics** and **You**, picked from one
  **Section** dropdown that switches page on change. Access is its own page (hidden in a direct
  message), Diagnostics shows both resume commands (gateway machine and inside the container),
  and You opens your personal connections and variables in the private browser form. Each
  heading opens its own titled card section, and the typed-command list is folded under
  **Typed commands** at the bottom. Teams keeps its six-page layout.

- Describe the native answer buttons as **Mark as done (thread owner only)** and **Move to Later (thread owner only)**, with matching
  screen-reader labels for their Activity actions.

- Add admin controls for parallel agent runs and reserved interactive slots, separate from the
  running-container limit. Saved limits update queued work immediately without stopping active runs.

- Show connected conversation Codex accounts as a separate **Codex (channel account)** harness,
  allowing channel/thread switches to Claude, gateway Codex or other admitted harnesses. Keep
  account sessions and concurrent credential relays separate; preserve existing dedicated defaults.
- Accept `harness` alongside the existing `engine` field in the HTTP Run API and report the
  selected harness in run responses and webhooks. Conflicting aliases are rejected.

- Stop showing the Activity partial-data warning for successfully verified bot-started threads.
  Excluded automation threads no longer delay discovery of older human threads; actual Slack
  lookup failures still show the warning.

- Pin personal Activity conversations into a matching table above the regular feed. Pins follow
  your account across sessions; the section disappears when no pinned conversations match.
  Group by → Channel also groups multi-channel pins with separate channel headings and counts.

- Add a readable 11-step Google Chat setup guide inside Settings → Connection, with Google Cloud
  links, expanded HTTPS/button instructions and separate optional reaction setup.

- Redesign the Google Chat **private settings** browser page: variables, channel and personal
  connections and email accounts are now grouped cards with scope and status badges, host chips,
  collapsible forms, a visible saved/not-saved banner, and light and dark themes. It still runs
  no script; the stylesheet is nonce-bound.

- Add **Group by → Channel** to the personal Activity dashboard, with channel headings and
  counts. The choice follows each viewer across sessions; status grouping remains available.
- Keep the Activity footer at the bottom of the window when conversations do not fill the page,
  and below the final conversation for longer lists.

- Reopen completed Slack threads on a fresh human prompt to the agent and remove the bot’s
  parent-message checkmark, with durable retry and protection against stale completion events.

- Make the Activity dashboard an installable web app. Chrome and Edge now offer **Install** on
  any Activity page; the app opens in its own window with the ChannelGate icon, resumes your
  current session and falls back to passkey sign-in when it has expired.

- Keep Activity and Slack App Home showing Working when a queued message has optional
  Steer/Cancel controls. Only decisions that need a response mark the thread Waiting.

- Make the Activity dashboard easier to read. Idle and Later titles now use the full text colour,
  channel names, times, headers, group labels and tab counts are brighter, every secondary text
  colour meets WCAG AA in both themes, and alternate rows are clearly banded in dark mode.

- Reuse existing administrator passkeys for personal Activity sign-in, without a second
  enrollment. Add **My Activity** to the admin sidebar to open the signed-in person's dashboard
  without another authentication prompt. Activity-only passkeys keep their limited access.

- Add a Diagnostics page to Slack Channel Settings. It shows how to resume the current thread's
  session from a terminal in both forms: the `podman exec` command for the gateway host and the
  short `cd … && claude --resume <id>` command for a shell already inside the channel's container
  (SSH or VS Code), with a note that the native `/resume` pickers skip sessions started from chat.
  The Agent page no longer carries the command.

- Add a Settings page to the Activity dashboard. Each person manages their own reminders,
  reply mentions, theme, passkeys, Composio tokens, email accounts, MCP servers, variables, skills
  and SSH keys from the browser. Secrets stay write-only, and every change affects only the
  signed-in person.

- Make automatic reply mentions a personal setting. New users start off; existing users keep on
  until they opt out. Change it in Slack Home → Help & settings, ask the agent, or use admin Users.
  Slack, Teams and Google Chat delivery follow the setting across conversations.

- Add passkey setup and management from private Activity dashboard links, plus a dedicated
  Activity sign-in page for returning users. Expired links offer passkey sign-in; Activity
  sessions remain limited to the viewer's Activity.

- Flush short answer text to the live Slack reply after 1.5 s of engine silence and before each
  tool call. The Slack SDK batches ~256 characters in memory with no clock, so a sentence written
  before a long think or tool run stayed invisible and the reply looked cut off mid-word.

- Return Later conversations to Active when a fresh human message addresses the agent: require
  its @mention in shared conversations, or a direct message to it. Ordinary replies preserve
  Later. Remove the bot's root clock with durable retries and preserve human reactions.

- Compact Slack fork roots to `↪️ {User} Fork: {message}`. Move the source link and engine
  handoff note into the first thread reply, disable previews, and omit the repeated request.

- Redesign the Activity dashboard as a compact monitor in dark and light themes (following the
  OS, with a saved switch). It shows the agent's Slack name and compact usage lines that become
  rings on narrow windows. Statuses get distinct colours (Later is purple), groups are labelled
  in place, and running threads show a live timer. Slack, Done and Later are icon buttons.
  Ctrl/⌘-click on the Slack icon replaces the separate browser button.
  Rows start with a status-coloured bar, alternate rows are subtly banded, titles wrap to two
  lines, and action icons are centred in their buttons.
  Channel names open the channel in Slack, the header uses the ChannelGate logo, the Actions
  column has a title, and Last sits closer to Status.

- Keep the Activity live stream connected when a thread snapshot exceeds the socket buffer: wait
  for it to drain instead of closing, which made the page alternate Reconnecting/Live every 2 s.

- Add ✅ to the exact answer when its conversation owner clicks native 👍 feedback, alongside
  the existing root check. Reopen still works while the answer keeps its feedback marker.

- Refresh subscription usage every ten minutes through one gateway cache shared by admin and
  Activity viewers, coalescing simultaneous checks and retaining stale readings during rate limits.

- Add a 🕒 reaction to the main Slack message when its conversation moves to Later. Remove the
  bot's clock on Resume or completion; retry failed marker writes and repair existing Later rows.

- Keep Activity actions inside their column with grouped buttons.

- Show the subscription login email and selected workspace on both admin and user quota cards,
  keeping normal Codex and Codex EU identities separate.
- Add a Later section to My Activity with Delay for later and Resume. The conversation owner's
  native thumbs-down answer feedback also postpones the thread; running work continues.

- Add shared subscription usage to user Activity dashboards, with compact summary bars and a
  Subscriptions page. Simplify the Activity header and reuse compact cards in admin, including
  separate Codex EU quotas, model-specific Claude limits and available reset-credit expiries.

- Keep conversations open on Slack 👍 emoji reactions, including skin tones. The native positive
  answer-feedback button still marks work done, as do checkmark reactions and Done controls.

- Accept Pro Lite and other ChatGPT subscription logins for Codex EU without an Enterprise-only
  check. Keep the dedicated account relay and session isolation. Refresh `/model` harness
  descriptions from current settings and channel approvals after activation.

- Show the Activity dashboard's Working status in pink, keeping the existing spinner.
- Reply menus carry no Fork button. A per-reply fork could only copy Slack text into a fresh
  session, since neither engine forks at an earlier point; `/fork <message>` remains the one way
  to branch a thread and still clones the engine session.


- Show readable, redacted provider errors when a background job's automatic follow-up fails,
  preserving diagnostic audit detail and protection against replaying interrupted work.

Prepared 2026-11-06 as 0.6.5 and renamed 0.7.0 on 2026-11-21 at the owner's request; the
candidate is everything integrated on beta, including the Unreleased entries below. This is not a
publication date. Requires Node.js 24.0.0 or newer and runtime image spec 1.6.4. See
[the candidate record](docs/releases/0.7.0.md) for scope, excluded unfinished work and
release gates. Stable promotion and publication require approval of the exact tested candidate.

### Beta development notes

- Slack Home hides Done while a thread is Working or Waiting, keeps reminders unchanged after a refused stale click, and shows when running work started.
- Ignore Slack App Home navigation callbacks whose actor or tab value is not a string, so a
  malformed `["activity"]` tab or a numeric/object actor no longer loads and publishes a Home view;
  the other Home controls refuse a non-string actor before writing a user record.
- Fix threads failing with `runtime usage inspection failed` after shared channel history
  activated: a thread born before shared history is now reset by the harness that owns its
  session even when the channel default moved to Codex EU, the Codex usage probe no longer aborts
  a resume on an index row whose rollout file is gone, and a probe failure reports its exit code
  and a safe category instead of a bare "failed".
- Update the Claude model pickers and inherited `:fable` shortcut to Fable 5.2, with its
  published cache-aware pricing for external usage. Previously saved model pins remain valid.

- Add Copy command buttons to the Codex EU and Claude Bedrock setup cards, with copy feedback
  and a fallback for HTTP-hosted admin pages.

- Always show effort beside the model in the Slack live runner and reply footer. When no level
  is explicitly configured, show `default effort`; runtime settings and CLI flags are unchanged.

- Load up to 100 older tracked threads per indexing action in Slack Home and add **Load older
  threads** to the personal browser Activity page. Indexed history persists across reloads and
  restarts; automatic updates retain their local-only history behavior.

- Continue a fork the engine refuses to clone natively. When Codex answers `exec fork` with a
  rollout lineage error before running anything, the child thread now continues in a fresh
  session on the source thread's Slack history (read lazily, same cutoffs), says so in the thread,
  and releases the source thread. Previously the turn failed and the blank retry started
  without context.

- Stop a scheduled task whose channel the bot was removed from (archived) from retrying its
  saved result every minute. The result is retired with an `undeliverable` status, the row is
  paused once with a visible status and resumes after a re-invite, and a permanent Slack
  delivery error (`channel_not_found`, `not_in_channel`, `is_archived`) retires a saved result
  in any channel instead of looping.

- Stop the periodic Slack membership check from rebuilding every channel workspace. A routine
  verification now touches no folder; only a channel the check restored after a re-invite is
  caught up. Reconnects no longer rebuild unchanged workspaces, a sync pass checks shared-folder
  conflicts once instead of once per channel, yields between channels, and a stale stored work
  folder is logged once per channel. Large deployments stopped dropping the Socket Mode
  connection under their own five-minute rebuild.

- Add optional Codex EU and Claude Bedrock harnesses with independent terminal setup, defaults
  and sessions. Codex EU uses a dedicated ChatGPT login, including Pro Lite; residency follows its workspace.
  Bedrock supports regional bearer API keys. Both stay outside automatic account failover.

- Open browser Activity threads directly in the Slack app, preserving the latest-reply target.
  Keep an explicit Browser link for the HTTPS destination; the browser may ask to open Slack.

- Place Open live dashboard after Help & settings in the Slack Home Activity navigation row.

- Add Mark All Done with confirmation to Slack Home Activity and the personal Activity page.
  Complete the viewer's accessible open indexed threads across pages/filters, queue root ✅
  markers and report partial failures while preserving ownership and access checks.

- Share a channel's Claude and Codex conversation files across admin and non-admin runtimes.
  Keep logins and personal connection state separate, preserve legacy project histories during
  migration, and keep host `/sudo` native history private.

- Open personal Activity conversations at their latest reply inside the Slack thread pane;
  resolve the latest message on each click without adding Slack reads to dashboard refreshes.
- Mark the main Slack thread message with ✅ when work is completed through a reply reaction,
  positive feedback, Home Done or Activity dashboard Done. Reopen clears the bot's marker;
  failed writes retry durably. Requires the Slack bot's `reactions:write` scope.

- Order personal Activity by Error, Waiting, Working and Idle, newest first within each group.
  Add a top-right Group order dialog with per-user saved ordering, Cancel and Reset to default.

- Sync Slack thread renames into Activity and its live dashboard without polling; keep custom
  titles through refreshes and restarts.

- Match the personal Activity dashboard and link-opening page to ChannelGate's teal/orange
  palette, Poppins typography and existing wordmark.
- Show active/queued workers in browser Activity even on completed threads, push run changes
  immediately, and repair missing live roots with bounded, access-checked Slack lookups.
- Add a copyable Activity hyperlink beside the short expiry notice in private Dashboard replies.

- Private Dashboard/Activity launch links can be opened repeatedly for ten minutes from creation.
  Reopening does not extend link expiry. Opened dashboard sessions keep loading/refreshing for
  up to twelve hours; private messages simply state that the link expires in ten minutes.

- Every Slack reply menu now includes Dashboard beside Settings. It privately opens the clicking
  user's personal Activity page through a fresh private link reusable for ten minutes.

- Add Admin → Subscriptions with Claude/Codex plan usage, quota bars, reset times and clear
  login/error/stale states. Account-wide provider readings use existing logins and a passive
  five-minute cache; Overview continues to show token counts and estimated costs.

- Reply footers now show `model · effort · ctx: 167k / 475k, 35%`: context is the latest model
  request against the window Claude or Codex itself reported (not the run's summed input), shown
  above 100% when over the limit and as `?` when the harness reports no window. Duration and run
  token totals are removed, and hardcoded 1M/200k/272k windows no longer override the harness.

- Slack Home → Activity now opens a private live browser dashboard with a compact searchable
  table, status spinners/colors, last-message dates, thread links and shared Done/Reopen controls.
  Private launch links use short-lived, single-use authentication and current access checks.
- Activity excludes ordinary human conversations and unrelated bots, including old polluted
  entries; genuine agent participation persists after engine sessions are cleared.

- Resolve generated `gateway-usage` and `channel-memory` dependencies only from the channel's
  verified workspace copies, and keep them out of the personal skill catalog.

- Activity navigation avoids repeated historical scans, reuses recent thread evidence and links,
  and verifies visible rows concurrently. Refresh still forces fresh checks; access checks remain live.

- Allow an admin to add an exact Azure SQL `host:1433` raw tunnel for a channel, without opening
  SQL traffic to its other approved SSH/Postgres hosts. The network switch and public-address
  checks still apply.

- Fix excessive startup work when many conversations have workspace settings. Channel listings
  reuse one metadata snapshot and resolve folders once per listing; later reads still pick up
  changed linked-folder owners and access policies immediately.
- Bound repeated filesystem work during membership metadata writes and startup folder audits;
  shared-folder follower snapshots retain the owner's current policy without rescanning every
  folder for every follower.

- Activity automatically refreshes changed thread status, completion and last-message details
  every 15 seconds, preserving the selected filter/page and pausing on other Home sections.

- Slack Activity uses compact thread rows with inline status/date and Done on the right.
  Quiet-thread reminders, command help and gateway details moved to Help & settings.

- Audio transcripts appear in the source thread before the agent starts processing. Each clip
  is labelled, long transcripts are split, and the transcript stays visible beside the answer.

- Accept `@agent /sudo <message>` to enable an admin-only host thread and run the request in
  one message. Existing status/off controls, busy-thread checks and admin enforcement remain.

- Activity completion now honors ✅ or 👍 on any root/reply and the Done button consistently:
  completed threads stay out of open lists and stop quiet-thread/pending reminders until reopened.
  Rows have divider lines, a separate green Done button and the actual last-message date.

- Slack Home now has Activity, Connections, Skills and Channels sections. Activity opens by
  default; connection updates return to Connections and each section loads its own content.

- Slack App Home now offers My threads with status filters, pagination, original thread links,
  Done/Reopen controls and bounded discovery of older tracked threads. Ownership and current
  conversation access are checked for each viewer; a completed reply stays Idle until marked Done.

- Pinned threads now include manual switch/repin guidance when a missing runtime login blocks the turn before an engine starts.
- Shared grants pointing to a folder without a regular root `SKILL.md` now warn and continue,
  preserving the source and saved grants while excluding invalid nested skills.

- Channel Runtime spending-limit help now explains that external service charges are excluded,
  matching the DM budget help.

- Slack model shortcuts accept an optional reasoning effort: `@agent :sol :high task` or
  `@agent :sol :low`. Both choices persist for the thread, unsupported efforts are refused
  without changing settings, and `/fork` accepts the same suffix for the new thread.

- Reply footers show configured effort beside the model, using the attempt that answered,
  including retries and engine fallback.

- Messages sent while a Slack thread is busy now queue automatically and run after preceding
  work finishes. Waiting messages offer Steer Conversation and Cancel Request; no Add to Queue
  click is needed. Cancel removes only that waiting message, and stale controls cannot stop a
  message that has already started.

- Custom MCP connections support multiple named headers and query parameters with write-only
  values, alongside existing Bearer and Composio presets. Both web and Slack editors retain,
  replace or remove fields. Custom connections now use the daemon relay on host turns too,
  keeping query credentials out of engine configuration and command lines.

- A personal skill granted to the organization, a channel or a template no longer loads for
  everyone in the conversation; it loads only from its author's own grants, and the run and the
  settings pages say it was skipped.
- A stored grant of another person's personal skill no longer fails every one of that user's
  messages. The run skips it and says which skill and how to fix it. The admin Users editor, the
  shared grant/template pickers and Slack Settings → You no longer offer someone else's personal
  skill, and every save path refuses one.

- Custom MCP connections now support Composio consumer-key authentication alongside Bearer
  tokens in both the admin UI and Slack Settings. Add another Composio identity under a distinct
  name without replacing the built-in connection. Existing servers retain Bearer authentication.

- Fix Google Chat reaction subscription authorization by including the required `chat.bot` scope in the separate Workspace Events token.

- Keep Claude shell-task lifecycle updates out of subagent progress rows and the Coordinating
  agents label, while preserving ordinary tool progress and genuine agent activity.

- Preserve parsed container background-job exit codes in the structured completion audit, while
  keeping completion messages in plain language and unconfirmed outcomes unknown.

- Restore the agent directory refresh to 03:00 local time after a spring-forward clock change
  instead of retaining the transition day’s normalized 04:00 hour.

- Automatically continue the original agent thread after approving a server for a hidden variable; no manual “continue” message is needed.

- Redact hidden proxy placeholders from detached background-shell logs before persistence,
  while keeping explicitly Readable configuration visible in job output.

- Clarify that the network tool's policy is advisory in `/sudo` direct-host threads, with no
  OS-level egress cutoff. Ordinary proxy-mode container enforcement is unchanged.

- Ship the documentation favicon so handbook pages no longer request a missing asset.

- Revoke pending identity-link proofs for a recovered administrator, preventing an older proof
  from replacing the new recovery enrollment link. Other administrators' proofs remain valid.

- Fix horizontal overflow in the Users editor caused by stretching the personal-email sending
  checkbox to the full form width.

- Fix Sunday cron expressions using weekday `7`, including lists, ranges and steps, in schedule
  validation, matching and next-run previews. Sunday `0` remains supported.

- Add channel-to-channel agent mail: `send_agent_message` asks another channel's agent a question on the requester's behalf, gated only on the requester's own access (authorization and live membership of both channels, re-checked at send, delivery and reply) plus the requester's approval card; the typed `@agent ask #channel <text>` directive sends a person's exact text with no card. Every registered channel's agent answers. The target answers in its own channel as the rank-less `agent:<source>` principal with a reduced toolset, and the reply returns to the asking thread as a new turn; one in flight per pair, hourly caps, restart recovery and audit events.

- Require Node 24.0.0 or newer consistently for the daemon, installer, updater and documentation
  build. Align release CI and setup guidance with the Node 24 runtime image; upgrade the host
  Node runtime before updating older deployments. Refresh Astro and Starlight documentation
  dependencies within their current major versions.

- Include the official Make.com `make-cli` in every new runtime image, with per-channel
  `MAKE_API_KEY` / `MAKE_ZONE` setup and destination-bound API-key protection. Refresh pinned
  Claude Code, MCP remote, Vercel, Supabase and Playwright CLI versions. Existing deployments
  adopt the toolchain after rebuilding the image; no host Make login is copied.

- Detect Codex tool-process creation exhaustion after a short recovery window, preserve partial
  usage without automatic replay, and record bounded runtime process/thread-limit diagnostics.

- Extend Enterprise monthly channel spending limits with recorded-spend display, DM editing, conversation-local preservation and consistent queued/retry/fallback refusal.
- Require Enterprise for skill preferred-model switching, exact company email-domain auto-approval, dedicated channel Codex logins, external skill-catalog MCP and tokens, organization environment variables, Google Drive sync and channel skill templates. Preserve saved configuration after entitlement loss while disabling Enterprise behavior; dedicated Codex channels never silently switch accounts.
- Add Enterprise per-channel monthly USD spending limits, enforced at run admission against recorded UTC-month spend. Running and concurrent work can overshoot the cap; this is not a provider billing limit.
- SSH Claude and Codex sessions now display model, reasoning effort and context usage, with working directory, Git branch and available usage details.

- Show a skill's preferred model in the skills library table, the chat skill listings and Slack Settings → Skills.

- Expose "Skill model swap" in Microsoft Teams settings and as `/settings skillswap on|off` in Google Chat.

- Rename user-facing “local skills” to “gateway-owned skills” across skill management and guidance; stored ownership values and update behavior are unchanged.

- Queue Slack `/fork` automatically while the source thread is busy, with explicit acknowledgement, Stop cancellation and restart recovery.

- Suppress unfinished-thread nudges and follow-up digest entries when the Slack thread root or latest reply has a ✅ reaction; thumbs-up does not close a thread.

- Honor inherited DM network settings in the egress proxy, including live template changes, and allow legitimate HTML Slack attachments without misdiagnosing their content as a missing scope.


- Clear automatic skill publication recovery pins after a successful retry, including retries of unchanged edits. Preserve manual/legacy and approved override pins, protect newer edits from late publication attempts, and expose pin reasons in metadata and the library.

- Show the new user request above the fork icon and source link in forked Slack thread roots so their topic is visible in the channel.

- Add an optional `model` argument to `create_skill` / `update_skill` that writes or clears the skill's preferred-model frontmatter line, document it in the skill-authoring guide, and show the preferred model in the skills library.

- Let a skill declare its preferred model (`model:` in SKILL.md): with the new per-channel "Allow skill engine and model swapping" switch on, using the skill resumes the same session on that model (sticky below a `/model` pin), or delegates to a background agent on the other engine; `run_agent_in_background` takes `engine`/`model`.

- Charge each Claude turn only its own spend: a resumed session is no longer re-billed its history on every message, subagent tokens are counted, and every model a turn used (a Sonnet subagent under Opus) gets its own priced slice; migration 41 repairs recorded history losslessly.

- Accept public IPv4/IPv6 destinations in SSH approval cards and raw tunnels, fixing IP-only customer connections.

- Show host skill folders missing `SKILL.md` in the library with an issue badge, path, personal grant owners and a missing-file filter.

- Let authorized channel members with write access approve public SSH destinations on a durable card, enabling container SSH without `/sudo`.

- Skip granted folders without a regular `SKILL.md`, warn with the folder name, and continue with valid skills instead of failing the request.

- Make completed `/delete` commands silent, including partial deletion; retain audit counts without posting a report.

- Clarify catalog-first skill authoring: local skill installs are not durable; external source edits require verified repository write access.

- Allow Composio Remote Bash alongside Remote Workbench for authorized remote processing, retaining current-run authority checks and structured membership approvals.
GPT-6.1 Terra now has Standard API-equivalent usage rates. Upgrades back up and refresh Codex history with dated rates, including previously unpriced Terra usage from October 26, 2026.

- Fix linked-folder access exclusions and DM authorization, preserve section skills and DM settings on separation, and immediately revoke follower SSH sessions after source changes.

- Automatically link conversations sharing a working folder to one live setup, show the source in settings, and keep harness/model choices independent.


- Show configured effort and a compact live activity phase beside the running model in Slack’s native Stop label.

ChannelGate was formerly *Claude Gateway for Slack*; entries below the rename keep their original
wording. All notable changes to the gateway, newest first. Dates are when the work landed.
This project brings Claude Code (and optionally OpenAI Codex) into Slack as a self-hosted,
per-channel-sandboxed agent. See `FEATURES.md` for the living catalog and `docs/WHY.md` for the
product overview.

> **Publication dates.** Every public release entry below carries the date the Licensor published
> it. Entries for work that never left the private repository are not publications. No version is
> relicensed automatically (license v1.2 removed the former Change Date before first publication).
>
> | License version | Effective | Published |
> | --- | --- | --- |
> | Makeitfuture Sustainable Use License 1.2 | 2026-08-25 | 2026-09-06 (with ChannelGate 0.5.0) |
> | Makeitfuture Sustainable Use License 1.1 | 2026-08-20 | never published |
> | Makeitfuture Sustainable Use License 1.0 | 2026-08-06 | never published |

## Unreleased (included in the 0.7.0 candidate)

- Add an Automations tab to the Activity dashboard: pick any conversation you can access (your DM shows your personal ones), see its automations with recurrence in plain words, expand for run history, and delete ones you own.
- Require Enterprise for new mandatory organization skill grants and organization-wide agent instructions. Saved policies remain active after downgrade; explicit removal remains available.


- Use the administrator's Slack email for optional password and Slack-code sign-in. Resolve the
  address through Slack after password verification, retain stable user IDs internally, and
  keep sensitive-action reauthentication bound to the signed-in administrator.

- Fix Slack app imports: register `/status-cg` instead of the built-in `/status`, include explicit command URLs, and clarify Socket Mode setup in the installer.

- **Company email auto-approval.** Admins can configure exact email domains in Users, preview
  existing Slack users and approve matching provider identities automatically. Manual revocations
  prevent automatic reapproval; no administrator privileges are granted.
- User-level skill catalog tokens: a person mints their own bearer for `POST /mcp/skills` from
  chat (`create_my_skill_token`, `list_my_skill_tokens`, `revoke_my_skill_token`); it acts as that
  person — organization skills, the skills of channels that admit them, their own personal skills,
  resolved live, with the chat edit rules and never the library export — and dies with their
  approval. Admin-minted catalog tokens remain the library for other systems and peer gateways
  and never reach a personal skill in any scope. The endpoint verifies the bearer before parsing
  the body and backs off invalid tokens. Migration 39.
- Channel-level user API tokens: anyone working in a conversation can create a personal run API
  token for it (`create_api_token` / `list_api_tokens` / `revoke_api_token`); runs it starts are
  bound to that conversation and act as the creator with their live role and authorization. The
  Admin UI → API page lists and revokes every token. The organization-wide run API key is
  deprecated (still works, logs a warning).
- Security hardening (run capability liveness): the daemon's MCP socket refuses a run's signed
  capability on the hello and on every tool call or relayed request once its conversation has no
  live work (no turn, background job or agent, memory review or SSH session, with a 30 s
  post-release grace), answering a fixed sentence and auditing `capability_refused_idle`; a token
  copied out of a container no longer works for its remaining 6–12 h TTL.

- Preserve channel archival across delayed Slack joins and concurrent admin resets; reconcile missed removals/rejoins after startup or reconnect, pausing workspace updates until bot membership is verified.

- Fix Slack List message references, attachments and URL fields so agents can populate clickable source links and read them back.

- Fix false unavailable-skill warnings for generated operating and memory guides required by shared or personal skills.

- Honor Readable variable visibility in reply streams, final replies and background-job output so public configuration URLs remain usable; continue redacting hidden credentials.

- Add Contabo to the GitHub and public VPS hosting guides, including shared CPU sizing guidance and links to current provider pricing.
- Apply Free cost-history visibility to audit events, run API job costs and schedule telemetry, preserving operational records and answers.

- Publish a VPS sizing and hosting guide in the official docs, with server tiers, concurrency, storage, and backup recommendations.

- Archive Slack channels when the bot is removed and stop workspace configuration updates until it is re-invited. Show Archived in the admin UI and reject edits/new work for archived channels.
- Allow up to 100 active chat conversations in each channel per UTC month on Free, with 10 registered channels, 10 users and one month (30 days) of cost-tracking history. The existing 500 AI runs per channel per month remains. No-key evaluation serves one active channel with the same 100-thread allowance; Enterprise defaults to unlimited. Thread usage starts tracking on upgrade without fabricated history.

- Add an opt-in admin sign-in alternative using the admin password and a private, expiring Slack
  verification code for existing administrators, including sensitive-action reauthentication.

- Version login-page scripts with their HTML so cached pre-upgrade code cannot reference removed fields.

- Use the existing Users list and admin role for dashboard passkeys and invitations. Existing
  keys link to their owner through private chat verification; role removal revokes dashboard
  access immediately. Remove the separate dashboard account directory and retain host recovery.

- Fix SSH and VS Code Remote-SSH selecting project storage for organization admins: connections
  and refreshes now use the same current-role runtime as ordinary chat turns. Role changes
  disconnect before credential refresh, login/MCP cleanup is scoped to each container, and
  connection guidance explains separate admin/project history. Existing operator-home SSH
  restrictions remain enforced; no history is copied or deleted.

- Simplify admin sign-in to passkey selection without a username field. The selected credential
  identifies its account; password login stays permanently disabled after first enrollment.
- Add individual dashboard admin usernames and passkey sign-in, with initial-password migration,
  account/passkey management, expiring enrollment links, recent-authentication checks and
  host-operator recovery. Password login stops permanently after first passkey enrollment.
- Fix signed-out admin login: allow the login script, favicon and required fonts before
  authentication so a fresh browser can submit the sign-in form.
- Security hardening (audit batch 2): a channel's custom work folder can no longer be the gateway
  account's home, the gateway runtime root, `~/.ssh`, `~/.claude`, `~/.codex`, the container
  engine's storage, the hidden artifact trees, the ChannelGate workspace root or its platform
  folders, another conversation's default folder, or a parent of any of those (another channel's
  custom folder stays allowed) — refused with a named reason by the `set_channel_workdir` tool
  and the admin UI, and failed closed with the remedy at spawn time for an already-stored value
  (one boot warning per offending channel). Hidden, managed and credential-shaped files (`.env`,
  `.claude/…`, `*.pem`, `credentials.json`, …) can no longer leave a channel through public file
  links of either purpose or a previously minted link; `slack_share_file`, the footer download,
  Composio staging and mail attachments refuse hidden and credential-shaped files but still send
  the channel's instruction/memory files and ordinary reports; in-channel browsing and editing
  are unchanged.
- Security hardening (audit batch 4): switching a channel to "Admins only" or "Locked" now evicts
  the approved members seeded into its guest list (explicit guests and admins stay) from both the Slack
  Access control and the admin UI, with the count in the save notice and an audit event; the
  Slack Settings engine / model / effort pickers, thread pins and thread reset follow the
  gateway's model-change policy like `/model` does, rendering read-only with the policy line for
  anyone it excludes.
- Security hardening (audit batch 3): the login and approval-link backoff key each client on the
  header of the proxy the operator declares (new Settings → Connection → *Behind a reverse proxy*,
  `trustProxy` / `CG_TRUST_PROXY`: none, `cloudflare`, `xff`) instead of trusting any forwarded
  header that arrives on a loopback socket, and a global cap (50 failures per 10 minutes) bounds
  password guessing from fresh buckets. Deployments behind a proxy should set the new option;
  without it remote logins share one backoff bucket.
- Security hardening (audit batch 1): the Slack Settings mode control no longer lets a non-admin
  channel manager switch a channel into Admin mode (managers keep their other controls in an
  Admin-mode channel and may step it down); case-variant URLs such as `/API/settings` are refused
  by the admin guards and never routed; the admin shell and login page carry a no-inline-script
  Content-Security-Policy and every response carries nosniff, frame-denial and referrer headers;
  an Express error handler replaces default stack-trace responses and the systemd unit sets
  `NODE_ENV=production`; `/resume` requires the admin session; the background-job "Check status"
  button is gated like `/status` and scoped to its channel; file explorer share, send-to-me,
  preview and edit re-prove the opened file under the channel root; the License card escapes
  platform-supplied text; the internal IPC secret is compared in constant time; `npm audit fix`
  moved undici, zod, hono, fast-uri, body-parser and ip-address to patched releases.

- **Slack code channels.** When a requester asks for one, the agent can open a dedicated Slack
  code channel for the task behind an approval card the requester confirms. The channel inherits
  the origin channel's folder, access, secrets, skills and mode, runs as one channel-wide session
  with top-level replies and no @-mention, works on a `code/<slug>` branch in a worktree when the
  folder is a repository (else in place), publishes the branch's diff to the Code tab after every
  turn, takes HTML, Block Kit, canvas and pull-request tabs plus context-bar items through
  `update_code_channel`, honours Slack's channel-wide Stop, and archives behind a card with the
  wrap-up shared back into the origin thread. The Slack manifest gains `features.code_channels`
  and the `code_channels:manage` scope (paste and reinstall). `/status-cg` is accepted as an alias
  of `/status` for apps whose manifest cannot register the built-in name.

- Supply new installations with Astra, Sol, Terra, Fable, Opus and Sonnet (`:sonet`) shortcuts
  using the newest supported stable family versions. Preserve customized lists and thread pins.

- Add a default effort selector beside each harness's default model, including Qwen providers.
  Inherited runs use it unless a conversation, thread or request overrides effort; blank keeps
  the CLI default. Validate model compatibility and use the destination harness's effort on failover.

- Let organization admins use another requester's Slack menu buttons and question forms. Menu
  views open under the clicking admin's own identity; question answers continue the original
  requester's session and record which admin responded. Current access, membership and stale-form
  checks still apply. The same admin access applies to busy-thread and engine-switch/retry cards.

- Restore Composio Remote Workbench for remote data processing and bulk app calls, preserving
  workflow session and file references. Explicit Slack membership actions still require human
  approval; Python inside Workbench is outside that structured gate. Other generic connector
  bash/proxy/API executors remain refused. Clarify local container processing as an option for
  records returned inline.


- **Company email auto-approval.** Admins can configure exact email domains in Users, preview
  existing Slack users and approve matching provider identities automatically. Manual revocations
  prevent automatic reapproval; no administrator privileges are granted.

- Respect an explicit readable choice for an individual environment secret in strict egress
  mode. CLIs that require the raw value can receive it after the existing scoped approval;
  automatically readable secrets remain withheld. Secret listings now distinguish the two
  cases and summarize the most specific scope.

- **Email accounts.** Connect an ordinary mailbox — IMAP for reading, SMTP for sending — to a
  conversation or to yourself by entering its server settings once on one form: in the admin UI
  (the conversation's Connections, or a person under Users), in Slack's ⚙️ Settings (MCP page for
  the conversation's, You page for your own), in Teams' Settings → MCPs, or through Google Chat's
  private settings form. Both logins are tested before the account is saved, passwords are
  write-only everywhere, and the mail clients run in the gateway, so a channel container never
  holds a mailbox password. The agent reads, searches, files, downloads attachments from and
  sends with the account through new `gateway` tools (`list_email_accounts`, `email_search`,
  `email_read`, `email_download_attachment`, `email_move`, `email_set_flag`, `email_send`);
  personal accounts exist only in their owner's turns. Gmail, Outlook and other Composio apps stay
  on Composio. Adds the `nodemailer` and `imapflow` dependencies.

- Price GPT-6.1 Sol at its September 29 Standard rates, including per-request long-context
  multipliers. Preserve pre-July 30 GPT-5.6 Terra/Luna rates during historical previews and
  refreshes. Defer this pricing basis's automatic historical refresh until an audited,
  explicitly authorized manual apply; forward estimates use the corrected defaults.

- Cap Registered/non-Enterprise installations at 20 registered channels and 20 registered users.
  Existing records are preserved; excess new registrations receive an explicit limit notice.
- Add Enterprise-only per-channel Approved harnesses in the admin editor and Slack Settings.
  Enforce the policy for thread pins, saved sessions, API/automation and automatic fallback;
  preserve restrictions after a license downgrade. Fix: an admin's Slack Settings on an
  Enterprise install failed to open ("An API error occurred: invalid_arguments — unsupported
  element: multiselect") because the harness picker sat in an actions block, where Slack allows
  no multi-select; it is now a section accessory, an empty approved list no longer sends empty
  initial options, and a regression test renders every Settings page against Slack's Block Kit
  rules. Slack's own validation detail now rides along in the Settings error notice.

- Scheduled Slack tasks can ask their creator questions using cards and forms. Submitted answers
  resume the correct scheduled session, including silent and retired one-time tasks.
- Add explicit admin-only sudo task schedules through MCP and the Automations editor. Each fire
  rechecks the creator's admin role before running on the gateway host with permission bypass;
  ordinary schedules continue in their channel container.

- Change Google Chat settings by typing `/settings <option> <value>` (mode, Auto, Lean, network,
  access, managers, VPN, and the thread or channel engine/model/effort). Typed changes use the same
  permission checks as the card buttons and work on a Pub/Sub-connected app, which cannot receive
  button clicks. The `/settings` card now lists the commands, and the daemon log records every card
  click it receives and every Google Chat event it ignores, by delivery path and key names only.

- Fix Google Chat card buttons (Settings Apply, tabs, Files) answering "unable to process your
  request" on a Workspace add-on Chat app: every card action now names the HTTP endpoint URL,
  which is how an add-on dispatches a click; the action's own name still travels as a parameter.

- Fix the agent directory returning an empty list on a connected Slack deployment: register
  the live Slack client for discovery and follow disconnect/reconnect. Preserve native Slack
  automation delivery, including image uploads, menus and reminder permalinks.

- Update Claude Code to 2.1.306 and offer Sonnet 5.5 in the model picker, with its
  native 1M context window and verified external-usage cache rates. Existing saved models remain valid.

- Find specialist channel agents with a live directory of purposes, examples and shared skills.
  Managers can describe/hide their channel's agent. Metadata refreshes at startup and nightly;
  recommendations respect the requester and reply audience and never transfer work automatically.

- Show connected Composio apps and accounts directly in Slack Settings → You and the channel MCP
  page, with automatic loading, refresh and account pagination.
- Show connected Composio apps and accounts on admin user pages and channel Connections pages,
  with account statuses, shared connection source, refresh controls and explicit provider limitations.

- Supply each attempt's resolved admin permission bypass decision to the assistant, so it can
  distinguish its actual launch permissions from the channel's Admin label and writable tools.
  Permission policies and container boundaries are unchanged.

- Preserve existing unavailable Cloud MCP selections when saving unrelated admin settings.
  Removing a selection refreshes the channel picker and prevents later saves from restoring it.

- Show enabled optional providers in the admin channel Runtime picker and preserve their saved
  engine/model selection when changing unrelated channel settings.

- Clear typed tokens when Slack Settings reopens a form after an asynchronous save refusal,
  including a custom MCP address rejected by DNS validation. Non-secret fields remain filled;
  leaving an existing connection's token blank still keeps its saved token.

- Keep cancelled Slack turns from restoring the loading indicator while their engine shuts down.
  Stop and cold-engine steering close progress immediately and ignore late output; cancellation
  during preflight cannot start a new indicator.

- Fix open SSH sessions retaining stale channel secrets after additions, rotations or removals.
  Refreshes now recheck the developer’s access and close sessions when access is revoked or
  their mounted workspace/runtime changes.

- Show the active model in Slack's native Stop control using a per-session display name.
  Existing apps need `chat:write.customize` and reinstallation; missing customization permission
  preserves the native Stop button with its usual name.

- Fix Slack Settings rejecting the MCP, Skills and You pages with `invalid_arguments` when
  their multi-select pickers contain options.

- Require a human approval card before managed Composio joins, invites or creates Slack channels,
  including in Auto/Admin mode and through batched actions, both identities and host runtimes.
  Refuse opaque connector code/API executors that could bypass membership approval; use
  structured actions instead. A request to share or post does not authorize adding the bot.

- **Slack Settings redesign.** ⚙️ Settings now has seven pages behind one dropdown: Agent,
  Access, MCP, Variables, Skills, Schedules and You.
  - **Edit in place:** engine/model/effort and the mode are one row of dropdowns. Tokens, URLs and
    variables open their fields on the page instead of in a second window, and the footer's Save
    stores them.
  - **Variables** have a ⋯ menu: Replace value, Allowed servers, Make readable/secret, Remove.
  - **Access** lists every member with a Use tick; unticking an approved member removes them from
    this channel only.
  - **Composio, Make toolbox, Toolbox and custom MCP servers** each have their own section, on MCP
    for the channel and on **You** for yourself.
  - **Skills and Cloud MCP** are one picker each.
  - The long explainers are gone.
- Clarify Composio file-staging identity arguments in every engine's per-run instructions:
  use `"user"` for `composio-user` and `"agent"` for `composio-agent`.
- Update the pinned Claude Code and Codex CLIs to 2.1.300 and 0.162.1.
- Update the gateway dependencies to Composio SDK 0.22.0, Express 5.3.0 and Acorn 8.19.0.
  Download filenames retain their names and required escaping; Express now omits optional quotes
  around simple attachment filenames. Regression checks cover the installed SDK's session
  creation/resume contract and public downloads with spaces, quotes and Unicode names.

- Google Chat card buttons now work: a Chat app connected through a Pub/Sub topic never receives
  button clicks (Google delivers them only to an HTTP endpoint connection), so Files / Variables /
  Settings and every other card button failed with "unable to process your request". ChannelGate
  now serves `POST /api/googlechat/events` on its HTTPS listener, verifying each request's Google
  ID token (issuer, audience = the endpoint URL, verified sender = the configured Chat app service
  account) before feeding the same transport path Pub/Sub uses, and acknowledges within Google's
  30-second window. Settings → Google Chat shows the endpoint URL and takes the app's service
  account (and, for standalone apps, the project number). The Pub/Sub subscription stays in place
  for Workspace Events reactions. Setup: `docs/PLATFORMS.md`, Google Chat step 9.
- Add Google Chat reaction controls. Chat apps receive no event for a reaction, so ChannelGate now
  maintains a Google Workspace Events subscription per space (app authentication with the
  admin-approved `chat.app.messages.readonly` scope, renewed about hourly) when Settings → Google
  Chat → **Reaction events topic** is set. The configured start emoji (🤖) runs a message as the
  reactor, 🛑 stops a running or queued turn (author or admin) and ✅ closes a tracked reminder.
  Reactions are deduplicated, freshness-bounded and withdrawn on removal; messaging is unaffected
  when reaction events are not configured or not approved.

- Google Chat `/help` looks tidier: emoji section headers, icon rows with each command in bold
  above its description, a highlighted mention hint, and no redundant "Google Chat help" bubble.
- Google Chat gains expandable help, requester-only settings/model and file controls, private
  browser credential entry, native approvals and the Files/Variables/Settings reply menu.
  Control commands remain responsive during agent work. These adapt the Teams improvements to
  Cards v2 and Pub/Sub; live Google Chat acceptance remains pending.
- Fix Google Chat audit findings: registered slash commands (`/help`, `/stop`, `/model …`) are
  read from Google's command annotation instead of the arguments-only `argumentText`, so they no
  longer arrive empty or as a bare prompt; long turns show a ticking "still connected" heartbeat in
  the working line again; a working line left by a failed edit is removed; approval refusals and
  control errors tell the clicker why, privately, without host paths or API bodies; Deny no longer
  submits the comment box; a refused browser-settings save explains the rule and keeps the
  session; a quoted top-level `/stop`/`/status`/`/clear` reaches the quoted turn in group chats and
  unthreaded spaces; a restart-interrupted button click is reported only to its clicker.

- Fix Teams 🛑 Stop and ✅ Tick reactions being ignored in group chats and channels. Microsoft Graph
  now returns those messages without reaction history, and the earlier fallback accepted only
  activation emojis. A present Stop/Tick created after its own saved cutoff and within the last
  ten minutes now acts as its reactor; removal history and deduplication still apply.

- Teams answers now end with the same reply menu as Slack: 📂 Files, 🔑 Variables, ⚙️ Settings
  and a 📄 button for each workspace file the answer named. The buttons open the existing private
  Teams windows, work on older replies and after restarts, and only for the person who asked.

- Teams file window: Word `.docx` files now show a read-only plain-text preview of the document
  body (formatting, images and layout are not shown; Download returns the original). **Edit
  file** now appears for text and Markdown files up to the browser editor's 250,000-character
  limit; it was wrongly hidden for any file over 3,000 characters.

- Keep Teams Open files/Open file buttons working when Teams accepts a channel-thread card
  without returning its activity id. The gateway used to treat that as a failed post, deleting
  the button's reference while the card stayed visible, so every click showed "This file button
  is no longer available" and the thread also showed "Teams returned no message identity".

- Preserve Teams Open files/Open file references across gateway restarts and Teams reconnects
  for their original 15-minute lifetime, with current access checks on every opening. Distinguish
  missing references, expired buttons and unknown buttons instead of attributing every lookup
  failure to a restart. Private file windows still require reopening after a restart.

- Keep Teams file callbacks responsive by removing duplicate membership requests, cancelling
  stalled read-only callbacks within 3.5 seconds, and showing a dialog error for unavailable or
  expired file controls. Settings and approval mutations retain their completion semantics.

- Add literal text previews to Teams file windows and a `share_file` agent tool that delivers
  **Open file** in the source conversation. Remove Slack-only tools from Teams and Google Chat
  sessions, preventing file sharing from calling Slack with a foreign conversation ID.

- Show a simple “Agent is working…” status in Teams and refresh the native typing indicator while
  a turn runs. Stop typing before the answer replaces the temporary status.

- Simplify Teams replies to the answer, requester tag and small statistics footer. Hide detailed
  tool/runtime progress and remove the old working message after successful failed-edit fallback.

- Keep Teams action flows in their source conversation: Files and Send file launch native windows
  from thread buttons; personal connection tokens are managed in Settings → MCPs → My connections;
  approval cards no longer send supplemental decision-link DMs. File/settings dialog contents stay
  out of shared chat, and public model cards reject forged settings actions.

- Extend the bundled `channelgate` skill with supported OpenVPN setup and task-specific VPN/SSH
  access instructions, including Secret handling, identity verification, isolation, layered
  checks and cleanup. Customers receive the reference with gateway updates.

- Allow project-local `.claude/` skills and settings in browser folder uploads, including uploads
  into existing project subfolders. The channel-root `.claude/` policy remains protected.

- Continue browser file and folder uploads after individual failures. Skipped files are listed
  with their reasons and retained for retry, while successful files are removed from the selection.
  An oversized file no longer disables uploading the rest of the batch.

- Route ongoing requests by scope before saving: memory for facts, existing skills for reusable
  procedures, existing schedules for job instructions, and channel instructions for behavior
  across tasks. The guide, managed block, tool descriptions and memory reviewer agree. Agents
  report saved versus pending changes without duplicating procedures into channel rules/memory.
- Allow schedule creators and gateway admins to read a task's full prompt and edit its prompt or
  title in place, preserving identity, timing, delivery and history. Stale content edits are
  refused instead of overwriting another edit; no delete/recreate workaround is needed.

- Allow `CLAUDE.md` in browser file and folder uploads. The new *Overwrite existing files*
  checkbox lets the uploader replace files at their original names; leaving it unchecked keeps
  numbered copies. Replacements are atomic and never write through destination symlinks.

- The `channelgate` skill now answers "what server should we host this on?": a hosting reference
  gives the recommended configuration (4 dedicated vCPU, 16 GB RAM, 150 GB NVMe, Ubuntu 24.04 LTS,
  static IPv4) and four recommended EU hosts with estimated monthly prices — Hetzner CCX23 (≈ €25),
  netcup VPS 2000 G12 (≈ €16), RoLeaf in Romania (≈ €32) and Google Cloud `n4-standard-4` (≈ €139).

- **Custom MCP servers from Slack.** ⚙️ Settings → MCPs now lists the conversation's custom MCP
  servers and your own, and lets you add, update or remove them in place. A conversation's servers
  are editable by its managers and admins; your own are yours to manage. Tokens stay write-only.
  Repeated edits reuse the Settings window; slow address/access checks acknowledge promptly,
  time out safely and recheck current authority before saving.
- Teams channel and group-chat answers now end with a native mention of the requester, matching
  Slack. Long answers tag them on the final chunk before the statistics footer; DMs skip the tag.

- Make Teams reply statistics smaller and add a gap above them, including replies that replace
  the working placeholder and background/scheduled results.

- Register Teams Graph subscriptions with literal conversation identifiers in the JSON resource
  selector, while retaining URL encoding for message-fetch paths. Record the registered selector
  separately so a successfully renewed subscription's provider scope is visible to operators.

- Remove container image references from reply statistics in Slack, Teams and Google Chat.

- Fix Google Drive sync channels getting stuck after an interrupted pass. Passes now use rclone's
  self-recovery flags (rclone 1.66+), never start beside a pass container left over from before a
  restart (an orphan is removed after the maximum pass time), and a channel whose sync state rclone
  can no longer use is reported as needing a resync, with a daily admin DM and a **Resync** button
  on the channel page instead of failing silently on every sweep.

- Add Teams Graph callback diagnostics to the operational audit: receipt, validation, authenticated
  target acceptance and bounded rejection reasons, without logging callback credentials or payloads.
  Subscription retry warnings retain their numeric provider status in service logs.

- Fix Teams activation reactions being ignored when Microsoft Graph returns current reactions
  without message history. Fresh provider-timestamped additions retain reactor authorization and
  share deduplication with later history; a saved upgrade cutoff excludes older snapshots.
  Stop/Tick continue requiring explicit history, and removal history remains authoritative.
  Resolve the authorized reactor from Teams rosters using either `aadObjectId` or the legacy
  `objectId` field returned by some tenants.

- Fix Teams text model choices bypassing a dedicated channel Codex login, and resolve inherited
  model/effort defaults against the selected engine. Bound Bot Framework authentication and
  outbound requests, support placeholder cancellation, and preserve authenticated regional
  reply routes across reconnects and private file/card delivery.
- Persist ordinary Teams webhook intake before acknowledgement, recover queued work without
  replaying uncertain running turns, and keep Stop/status reachable behind occupied dispatch
  slots. Cancel durable queued turns under the existing author checks and protect text/native
  model selection against queued work and concurrent runtime changes.

- Make Teams `/help` easier to scan with a quick start, highlighted common commands and six
  expandable topics. Shorter descriptions and readable reaction names replace the long initial
  guide; the full text remains available when native card delivery fails.

- Show all six section buttons in one centered row in the Teams settings popup and open
  `/settings` on General with its form already displayed.

- Teams `/settings` now posts a compact **Open settings** button that opens a private popup
  inside Teams. All six settings pages, saves and confirmations stay in the popup instead of
  expanding the chat card. `/secrets` opens its Variables page. Every opening preserves the
  original conversation/session, rechecks current access and has separate expiring form state.

- Slack's native **Stop** button: the app manifest now subscribes to `agent_session_stopped` (and
  `agent_session_title_changed`) and every turn drives the thread's Agent Session natively
  (`agents.sessions.setStatus` / `rename`, legacy `assistant.threads.*` as the bridge fallback), so
  Slack renders its own Stop control on a running thread; pressing it cancels that thread like a
  `stop` message. Paste the updated `slack-app-manifest.json` and reinstall the app to enable it.
  The manifest also registers the `/model` slash command the gateway already handled.
- Richer native data tables: `slack_post_table` accepts link, formatted, mention and row-button
  cells (lightweight Markdown in strings or explicit cell objects) and Slack's current limits of
  200 rows / 20,000 characters.
- Composed replies: the new `slack_compose_reply` control tool attaches charts, tables, cards,
  link rows and collapsible details panels to the final streamed answer, so one message carries
  the takeaway and its visuals; a rejected block set is retried without it so the answer and its
  footer always land.
- Native 👍/👎 answer feedback on every reply footer, recorded as `reply_feedback` events; a 👎
  privately invites the correction in the thread.

- Fix completed Codex turns being reported as failures after recovered reconnect notices; retain terminal failure and unsafe-replay safeguards.
- Restore bounded Claude watchdog continuation for cold and warm silence-budget failures using typed error details; retain Stop and ambiguous-kill exclusions.
- Add observed pending-tool context to Claude and Codex hard-kill diagnostics without attributing the cause, suppressing diagnosis or replaying ambiguous work.

- Refuse runtime selections for enabled optional providers whose own credential or endpoint is
  missing, preserving existing pins and reporting the Settings repair. A complete provider
  configuration and its default selection can be saved together without account fallback.
- Processed Slack originals stay removed on ordinary thread replies after a successful download.
  Explicit attachment downloads remain available, and failed downloads can still retry.
- The bundled gateway guide now explains Composio discovery, independent tool batches and Python
  workbench scripts for bulk operations, including account selection, remote result files and safe
  file staging. It applies on every chat surface without overwriting operator guide overrides.
- Claude Cloud MCP discovery now marks connected servers without an admissible transport as
  unavailable, suppresses unsafe CLI targets, and rejects new selections against fresh host
  definitions. Existing invalid picks remain removable and are still dropped safely at run time.
  Teams Settings applies the same fresh admission check after cached discovery and hides Activate
  for unavailable definitions while retaining Deactivate for existing grants.
- An unlinked channel's Drive status reports gateway readiness without claiming that the channel
  will sync on the next sweep. It explicitly asks for a folder link before channel sync can start.
- Public automation documentation now covers run history, task outcomes, quiet execution and
  existing-thread delivery, with the exact `get_schedule_runs` and `update_schedule` controls.
  The documentation build again accounts for every registered control.

- Far fewer approval cards. A gateway tool that changes channel or gateway state is now automatic
  for the admin or channel manager who asked for it (modes, network, folders, MCP servers,
  secrets, tokens, skill settings, gateway update and restart, the license key, instruction
  replacement), and refused outright for anyone else. Only eight cards remain, for changes that
  would silently reach other channels or leak a secret: Admin mode, the gateway guide, admitting a
  skill source, granting skills organization-wide, adding to a template, approving a skill
  proposal, approving a server for a hidden secret, and making a secret readable. Every remaining
  card is durable: it never expires, survives restarts, and the click applies the exact saved call.
  A secret's card is approved by its tier (admin for the organization's, anyone working in the
  conversation for its own, the owner for a personal one). "Approve forever" is a channel manager's
  call, and new channels let approved members manage their own settings by default.

- Slack and Teams help now cover current settings, variable scopes and secret approvals, custom
  MCP connections, skill authoring, automation controls, dedicated Codex sign-in and self-service
  SSH. Slack help uses the current mode names and explains file sharing and finite loops.

- **Automation health and quiet delivery.** Run history now distinguishes an agent finishing from
  its task succeeding, retains connection checks and safe logs, and shows per-automation health,
  timing, tokens, cost and delivery failures. Tasks can run silently and send only useful results,
  keep failure alerts independently configurable, and deliver repeated fresh runs into a chosen
  thread or a daily thread. Healthy empty checks remain recorded without routine messages. Missing
  outcome reports remain unreported; deleted/one-time tasks retain their history.

- **Custom MCP servers.** An admin can add a remote MCP server by URL and Bearer token to a
  conversation (Connections → *Custom MCP servers*, reached as `custom-<name>`) or to one person
  (*Personal MCP servers*, reached as `my-<name>` in that person's runs only). Claude and Codex
  both receive them. The gateway connects on the agent's behalf, so the token never enters the
  container. URLs must be HTTPS and public, checked at save and on every connection. Tokens are
  write-only. Servers that need OAuth still go through Composio.
- Admin settings now offer independent message-activation emoji lists for Slack, Teams and Google
  Chat. Slack keeps its existing selection; Teams applies its list to native and Graph reactions
  and shows it in help. Teams configuration changes exclude older queued/history activations.
  Google Chat's selection is saved, with an explicit note that its current transport does not
  receive reaction events.
- Settings can connect a Perplexity subscription for research delegation from Claude and Codex.
  Agents receive quick/deep research, model discovery and quota tools with citation results;
  the real login stays in the gateway and containers receive a protected relay placeholder.
  The optional unofficial client requires network access and is omitted in Lean mode.

- Teams `/model` now works like Settings → General: choose the engine and press **Load models**,
  and the Model and Effort lists show only that engine's choices; Apply saves. Previously one card
  listed every engine's models together. Apply after changing Engine without Load models loads
  that engine's models instead of saving.

- Teams settings now show only models for the selected engine in each channel/session list.
  After changing Engine, Load models refreshes the choices without saving; Apply saves the
  complete selection for that scope.

- Teams `/model` now opens an engine, model and effort picker with an Apply button for the
  current session, alongside its current selection. Typed changes remain available.

- Teams Graph reaction intake now recognizes Heart eyes robot when Graph encodes it as 😍
  with the exact provider name and no custom artwork. Ordinary Heart eyes and missing metadata
  remain inactive; a saved cutoff prevents older reactions replaying after the upgrade.

- Teams can activate a request with 👽 Alien (`:alien:`), its bare ID, Unicode form, or documented
  `1f47d_extraterrestrialalien` ID. Help recommends Alien; robot and Like remain supported.
  A separate saved cutoff prevents older Alien reactions replaying after the upgrade.

- Missing personal skill grants or dependencies no longer prevent unrelated requests from
  running. Available skills load normally, and streamed/final replies warn about omissions,
  including after engine fallback. Ownership and confinement checks remain enforced.

- Teams reaction activation now accepts the exact Heart eyes robot picker shortcut
  `:hearteyesrobot:` as well as its bare event ID. 👍 Like is an alternative activation reaction. Native `like` and Graph Unicode
  thumbs-up values, including skin-tone variants, use the existing authorized reaction path.
  Teams help shows the Heart eyes robot shortcut and Like alternative; legacy robot IDs remain
  recognized. A persisted cutoff prevents newly recognized aliases from replaying older reactions.

- Teams help now shows Teams reaction IDs and picker names instead of Slack shortcodes.
  Heart eyes robot no longer displays the mismatched plain robot glyph, and the guide explains
  that reaction codes must be selected through the picker rather than sent as text.

- Teams Stop sign reactions now cancel the selected session’s active and queued requests with
  author/admin checks. Tick button reactions acknowledge tracked reminders, including escalation
  notices. Native and Graph intake recognize their Teams IDs; help describes the supported actions.

- Teams `/help` now uses a native card with separate headings, spaced paragraphs, emoji rows
  and commands, avoiding the run-on layout caused by Markdown soft line breaks. Card delivery
  falls back to the complete spaced guide, and quoted group help cards keep their session.

- Teams help identifies Heart eyes robot, Stop sign and Tick button by their emoji names.
  Robot activation now recognizes the documented Teams `hearteyesrobot` and `smilerobot` IDs.

- Teams `/help` now includes the practical usage guide for files, settings, skills, memory,
  schedules and background work, with Teams-specific session controls and command examples.

- Teams and Google Chat now show the model and current app/tool call while a turn runs, and the
  same model, duration, token, optional cost, context and image footer as Slack on its final reply.
  Live status updates coalesce within the surface edit budget and never show tool payloads.

- Container turns now prepare a protected Claude login even when Codex, Qwen or Qwen EU is the
  selected engine. Explicit nested `claude -p` commands authenticate through the host's existing
  relay; Qwen's main process retains its own provider settings. No additional interactive login
  or thread switch is needed when the host already has Claude authentication.

- Teams `/settings` now offers the same six sections as Slack, including channel defaults and
  session overrides, variables, MCP connections, skills, automations and session resume. The
  console opens in the original channel/thread or chat, uses explicit Apply buttons and confirms removals without revealing
  stored credentials. `/secrets` opens Variables directly.
  Buttons update the same requester-bound card. Shared cards omit personal/organization
  credential metadata, ungranted private connection catalogs and administrator session commands.
  `/settings` initially shows only the section menu; selecting an option opens its settings below.
  General runtime settings now use one Apply to channel or Apply to thread button to save engine,
  model and effort together. Stale and incompatible forms cannot partially change the runtime.

- Users already allowed in a channel, including named guests, can enable their own SSH access
  without manager or admin approval. Registering/removing personal keys and revoking one’s
  own SSH grant are also self-service. Changes for other people remain manager controlled.

- Background shell jobs (`run_in_background`) inside a channel's container now start directly in
  Auto mode, with no "Run it" card: the container is the boundary and Auto mode already
  auto-approves every foreground command there, so the former admin-only click only stalled
  non-admin authors. A job on the daemon account itself (the `/sudo` host lane) still needs an
  admin's exact-command approval. Every agent-type approval card now says on the card who can
  approve it ("Only a gateway *admin* can approve this; anyone eligible may Deny or Comment").

- Gateway Settings now lets admins map short names to an engine and model. In Slack, select the bot mention and type `:astra` after Slack's inserted space (`@agent :astra`) to pin that model to a thread, with an optional task after the name. Mappings can be updated as models change.

- Admin channels now keep non-admin members and guests in a separate project container with
  Worker permissions and the selected Auto/Lean options. Only current organization admins
  receive the optional host-home mount. HOME, scratch files, artifacts and engine histories
  are separated, and switching author lanes starts fresh history.

- Conversations can filter by Google Chat, Slack or Teams alongside search and Channels / DMs.
  Teams channel names now use `#team-channel`, resolving missing names through the bot directory
  on incoming messages while preserving conversation IDs, work folders and settings.

- Update runs the host Bash entry point, repairs exact dependencies and provisioning even when code
  is current, checks image executables without provider sign-in, and uses a bounded graceful restart
  with a longer startup readiness window. Provider authentication no longer blocks gateway repairs.

- Codex now continues a partially completed turn in the same session after a model-capacity
  refusal. It avoids rerunning completed tool actions and tries another model unless the thread's
  model was explicitly pinned.
- Update smoke now binds and marks its disposable channel live for the duration of the probe,
  allowing the Codex login relay through the egress proxy and releasing it on cleanup.
- Scheduled checks can run every fixed number of days and DM their creator only when the result
  begins with a configured match prefix. Routine checks make no Slack posts.

- Add `@agent /fork <new message>` for Claude and Codex sessions in Slack. It starts a separate
  engine branch in a linked new thread and runs the supplied message there.
- Allow `@agent /fork :model-shortcut <new message>` to select the fork's model on the source
  engine, preserving the original thread's settings. Invalid or unauthorized shortcuts are
  rejected before creating a thread.
- A `/fork` model shortcut for another engine now creates a linked fresh session and carries
  the source Slack conversation into it, like switching an existing thread's engine. Same-engine
  shortcuts retain native session forking; clean threads continue without history replay.
- Fix a history-transfer deadlock when `/sudo` crosses a container whose mounts need recreation.
  Transfer preparation now excludes its own lease, reports waits, handles Stop, and times out
  into transcript recovery instead of hanging indefinitely.
- Google Chat now reports a fatal Pub/Sub receiver error as a failed connection, stops intake,
  and gives an actionable Subscriber-role hint for permission errors. Reconnect restores status
  without allowing an old connection's late error to overwrite it.

## 0.6.3 — 2026-10-11

- Refresh the locked MCP SDK, URI and IP parsing dependencies to patched compatible releases.

- Add optional `conversationKey` to the HTTP run API: keep related external events in one
  persistent Slack thread, preserve agent context through the existing run queue, and expose
  thread timestamps, reuse flags and permalinks. Replace deleted roots safely and report Slack
  access failures without silently starting a separate headless conversation.

## 0.6.1 — 2026-10-06

- Channel Runtime now shows only engine and model controls for the shared login. Dedicated Codex
  sign-in uses a method dropdown: choosing ChatGPT starts the device flow and clicking its code
  copies it; the API key field appears only for that method. The shared sign-in moved to Settings.
  Slack Settings names the dedicated login and its channel defaults. Codex Cloud MCP discovery
  and launch now use that channel account when selected.
- ChatGPT sign-in displays the device link and complete code from current Codex CLI output;
  proxied hosts pass the public TLS CA bundle to the login process.
- A channel using its own Codex login now stays on Codex across settings, `/model`, and existing
  threads. The settings page hides the redundant engine picker and
  explains login storage without showing the internal path.
- **The agent can send any file into the thread.** New gateway tool `slack_share_file` posts a file
  from the channel's working folder — PDF, Word, Excel, PowerPoint, ZIP, images, HTML — into the
  current thread as the bot, up to 25 MB, exactly like the file explorer's Share button. "Trimite
  fișierul" no longer ends in a "which Slack account?" question card: a Composio upload is only for
  other channels or DMs now. Files outside the channel folder (including the mounted operator home)
  and symlinks out of it are refused.

- Completed nested background reports stranded by the earlier `invalid_thread_ts` error get one
  bounded recovery attempt from their saved output after restart. Their work is not rerun.
- Channel Runtime settings now ask for the Codex login source first. Shared gateway Codex sign-in
  is available from the admin Settings page.
- **Nested background agent reports reach their Slack thread.** Delivery now turns an agent's
  synthetic session key into the launching thread timestamp before posting the report and menu.
  Scheduled reports with synthetic keys post at channel level. This prevents `invalid_thread_ts`
  from stranding a completed report.
- Admin channel settings now start ChatGPT device code sign-in or accept an OpenAI API key for a
  dedicated Codex login, show its status, and select it after success.
- Channels can select a separate host-side Codex login for ChatGPT subscription access or an
  OpenAI API key. Proxy-mode containers receive only channel-bound credential placeholders.

- **Automatic engine switches now stay with the conversation.** When Claude reaches its limit and
  Codex answers, the next message resumes that Codex session instead of retrying Claude. The same
  holds when Codex switches to Claude. Existing threads with a successful fallback session adopt
  it on their next message; a manual thread engine or model choice still takes precedence.

- Overview now draws separate stacked columns for each time bucket, shows model totals when a
  source, channel or user bar is hovered or focused, and arranges usage sources beside the three
  time charts above Models, Channels, Users and Skills.

- **The folder-generator test no longer scatters projects across the operator's home.** Its custom-workdir fixtures now live under one `ChannelGate Testing` folder, are removed when the test process exits, and stale runs are swept before the next test suite.
- **A provider usage limit no longer blocks an update.** Before and after updating, the updater sends each engine a tiny test prompt inside a throwaway container. A reply like "You've hit your weekly limit" used to refuse the update, even though it proves the engine starts, logs in and reaches its provider. It now counts as reachable. A broken login or engine still stops the update.

## 0.6.0 — 2026-09-28

- **Claude model choices now show exact versions.** The `/model` picker and admin selectors list
  Opus 5.5, Fable 5.1, Sonnet 5, and Haiku 4.5. Duplicate moving aliases and special modes no
  longer crowd the normal list. Existing alias settings keep working and stay visible when selected.
- **Codex no longer sends usage metrics to OpenAI.** Claude Code's telemetry was already off, but Codex still sent OpenAI its anonymous usage and health metrics by default. Every Codex process the gateway starts now runs with `analytics.enabled=false`: chat turns, background work, the memory reviewer, SSH and VS Code sessions, and the gateway's own checks.
- **A channel's database can be read page by page, and counted.** `query_channel_database` used to return at most 100 rows with no way to ask for the next ones. Ordered by a table's primary key, a read now also returns `nextCursor`; passing it back as `after` gets the next page, until it comes back empty. The new `count_rows` returns how many rows match, so an agent can show that nothing was missed. The extractor image has to be rebuilt (`npm run vpn -- build --channel ID`, then VPN off and on); until then the running one keeps working and a paged or counted request says it needs the rebuild.
- **A connector outage at the provider no longer looks like a gateway bug.** When Composio or the Make toolbox answered a connection attempt with an error, a container run just lost the connector and the daemon logged only `remote MCP unavailable`. A brief 502/503/504 or network blip is now retried once after a second, so it no longer drops the connector for the whole turn. A lasting failure is logged with the server and the upstream status, for example `remote MCP unavailable (composio-user: upstream HTTP 502)`. The container still sees only the fixed sentence.
- **Slack Settings has an Automations page, and the tabs are reordered.** The tabs now read General
  · Variables · MCPs · Skills · Automations · Resume. **Automations** lists the conversation's
  scheduled tasks, reminders and `/loop` wake-ups with their next run time, and lets anyone allowed
  to use the agent there pause or resume a recurring schedule and delete any of them. Creating one
  is still done by asking the agent.
- **Every AI reply ends with the same menu: 📂 Files · 🔑 Variables · ⚙️ Settings.** Replies used to show the menu inconsistently. Errors had none, "🛑 Stopped." still showed the removed 💻 Resume button, and API-run, scheduled, background and restart-recovery answers had no menu or lacked Settings. Replies also showed bare icons, while `/menu` spelled out the labels and still offered Resume. Now every answer, error and stop in Slack ends with all three labelled buttons, after a model switch, an API request or anything else. A long answer carries the menu on its last message instead of the first. `/menu` shows the same three buttons. The resume command stays in Settings → Resume Session and `/resume`. A menu under an automated post (no Slack requester) opens for whoever clicks it, with that person's own permissions.
- **Allowed domains is back as an option** on the add-variable form and the admin page. Filling it in restricts a secret to exactly those domains: no approval cards, and the value is never sent anywhere else. It also now works for tokens sent in headers other than Authorization, such as `x-api-key`. Leave it empty to approve servers on first use instead.
- **The admin page lists variables in a table:** name, masked value, type (🔒 Secret or 👁 Readable, with the reason on hover), the servers a secret may be sent to, who set it (shown as a person's name, not a Slack id) and when.
- **Adding a variable asks one question: is it a secret?** The Visibility choice and the domains field are gone from the add-variable form and the admin page. One **Secret** checkbox remains, ticked by default. The gateway handles the rest: where the variable may be sent is learned through admin approvals, and an email or database password stays usable even when marked secret. Untick it for plain configuration such as an id, a region or a URL.
- **"Secrets" are now "Variables", and you choose how each one is shared.** The Slack menu, the message footer, the Settings tab and the admin page now say *Variables*. Adding one offers **Visibility** (Auto, Hidden or Readable) and an optional **Used on domains**. A variable given domains stays hidden and works only on those domains, with no approval card. A variable that looks like an SMTP, database or signing login stays readable even when Hidden is chosen, because it cannot work as a placeholder, and the list says so. Leaving the fields empty on an update keeps the current settings.
- **Every secret is hidden by default, and an admin approves where it may go.** A secret the gateway had no rule for used to reach containers as its raw value. Now, unless it looks like a password, connection string, signing key or configuration value (those stay readable), containers get a placeholder. The first time a program sends it to a new server, the proxy refuses that one request and posts an approval card in the thread: *Use secret VERCEL_PAY_MAKEITFUTURE on api.vercel.com?* After an admin approves, that server keeps working for every run, schedule and SSH session. A secret is never sent to the model APIs. New tools: `set_secret_mode` (hidden / readable / auto) and `allow_secret_host` (admin; approve a server without waiting for a card). Existing secrets without a rule switch to this on the next run, so each asks once per server.
- **Templates are the team skill sets, and admins curate them from chat.** An admin can now add skills to a template (Development, Sales, …) or remove them straight from chat with `update_skill_template`. Anyone else can ask for a skill to be added to a template, and an admin approves the request. There is no separate "team" scope for skills.
- **Skills no longer ask for approval you already gave.** Creating, updating or deactivating a personal or channel skill used to post an Approve card every time, admins included, and the agent often asked where a new skill should go. Now a skill the user asks for is created as a **channel skill** of the conversation (a personal skill in a DM) with no card and no question. Any member of the channel can edit or deactivate the channel's skills. The agent mentions every change in its reply. Admins moderate only the **organization** library: an admin's organization skill is created at once, while anyone else's request becomes a channel skill plus a proposal for an admin. A member's edit to an organization skill becomes a change proposal, and deleting a skill from the whole catalog is an admin's call. Skills synced from the gateway's own publish repository can now be edited and are pushed back; skills from sources the gateway cannot write to are extended with a companion skill instead. `set_skill_scope` is now admin-only.
- **Codex's read-only sandbox also works in whole-home Admin channels.** Codex keeps its app-server socket in a fixed `/tmp/codex-daemon-<uid>` and requires that folder to be its own mount, owned by the user with mode 0700. In a channel that mounts the operator's home, even the `/tmp` volume lives under that home, so member turns there (held read-only by the home guard) still could not run commands. Every container now gets a 1 MB tmpfs on exactly that folder. Existing containers are recreated once.
- **Codex Read-mode commands now actually start.** Each channel's `/tmp` and `/var/tmp` were folders inside the channel's artifact folder, which is also mounted at its own path, so the same files were visible twice inside the container. Codex's sandbox refuses that ("app-server socket directory has an unsupported host mount … remove the bind-mount alias"), so Read-mode Codex still ran no command after the capability fix. `/tmp` and `/var/tmp` are now per-channel podman volumes (`<container>-tmp`, `<container>-vtmp`), kept across stops and recreates like the home volume. Existing containers are recreated once; files an agent left in the old `/tmp` stay on the host under `~/ChannelGate/.runtime/<platform>/<slug>/tmp` but no longer appear in `/tmp`.
- **Members can no longer write to the operator's home through a whole-home Admin channel.** With *Admin channels can access the host home* on, the home is mounted read-write for the whole channel container, and a non-admin author's turn in that Admin channel still received the shell and file-writing tools, so it could change any file in the home without a prompt (CTR-30, 2026-09-27). Every run there that is not an admin author's is now read-only: Claude's shell and write tools are denied outright, Codex runs in its read-only sandbox, and plugin command servers are refused. Admin authors are unaffected.
- **Codex Read-mode channels can run commands again.** Codex 0.156.1 enforces its read-only sandbox with bubblewrap only, and bubblewrap will not start while the process holds the container's added capabilities ("bwrap: Unexpected capabilities but not setuid"), so every command failed even with bubblewrap installed. A sandboxed Codex run in a container now starts without those capabilities: reads work, writes are refused. The ignored `features.use_legacy_landlock` switch is gone (EN-01 on Codex, 2026-09-27).
- The egress proxy now presents its CA after the per-host leaf, so the in-container browser's CA pin matches and agent-browser loads HTTPS pages without `--ignore-https-errors` (EGR-03, 2026-09-27). Codex failure messages no longer lead with the CLI's "Reading additional input from stdin..." notice (EN-09).

- Channel image spec 1.6.1: the image now ships `bubblewrap`. Codex 0.156.1 refuses to run any command in a read-only sandbox without it ("filesystem-restricted execution requires bubblewrap"), so Read-mode Codex channels could not execute a probe since the 0.156.1 pin (found by the 2026-09-27 live campaign, EN-01/CTR-06/MD-02 on Codex). Rebuild with `npm run build:image`.
- **The browser works behind the egress proxy.** Chromium's proxy and certificate flags were joined
  with a space, which agent-browser does not split, so every page failed with
  `ERR_INTERNET_DISCONNECTED` in a proxy-mode channel. They are now comma-separated.
- **Leftover credential files are cleaned out of channel containers.** A crashed or interrupted run
  could leave its MCP config or Codex secret bundle in the channel's artifact folder, where later
  turns could read it (files from before the MCP relay held real Composio and Make tokens). The
  gateway now deletes such files older than six hours before a channel container is created or
  started, and at boot for containers already running.
- **Idle channels no longer flood the audit log.** An idle warm Claude process's telemetry, refused
  because nothing is running in the channel, is counted in the egress status instead of written as
  an audit row for every attempt. Every other refusal is still logged.
- **Codex status and error text no longer shows Node's proxy warning.** The
  `[UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental` line is silenced in proxy-mode Codex
  runs and filtered out of the status row and failure messages.
- **Claude sends no telemetry from proxy-mode channels.** Claude runs behind the egress proxy now
  set `DISABLE_TELEMETRY=1`, so an idle warm engine stops sending telemetry the proxy would refuse.
  Feature flags, the version check and claude.ai plugin downloads are unaffected. A channel secret
  named `DISABLE_TELEMETRY` is now refused as reserved.
- **Organization secrets are named as organization secrets.** When a run's only secrets were
  organization-wide, the credential list never said so, and an engine could call them channel
  credentials. The scope is now stated whenever any secret is organization-wide or personal.
- **Codex's sign-in no longer sits in every channel container.** Until now each channel container
  had the gateway host's real Codex login file, refresh token included, mounted read-write, so one
  channel could read it and every channel shared it. Behind the egress proxy a container now gets
  its own access-only sign-in: a stand-in token the proxy swaps for the real one on OpenAI's and
  ChatGPT's servers, and no refresh token at all. The gateway keeps the real login fresh with a
  cheap Codex turn on the host when it is two days from expiring. Keep the host signed in with
  `codex login` as before. Each channel container is recreated once on its next turn. The legacy
  open-network mode and an API-key Codex login still mount the real file. Rebuild the image
  (`npm run build:image`, still spec 1.6.0): `cg-init` now also removes an old copied Codex login
  from a channel's home.
- **Secrets without an egress rule are withheld by default on new installs.** On a fresh install
  *Withhold unprotected secrets* starts on: a secret with no built-in rule and no *Used on hosts* is
  not given to channel containers. Existing installs keep their current behavior; turn it on in
  Settings → Container runtime. `list_secrets` now ends with a **Finding** that names every secret
  without a rule and says how to protect it.
- **A check keeps secrets out of the files channel containers can read.** `npm run check:static`
  now fails when code writes a token, a relay's token or a resolved run environment into a
  channel's artifact folder. The unused `remote-secret-bridge` helper is removed.

- **SSH and VS Code sessions hold placeholders, not secrets.** A developer's SSH session into a
  channel container now gets the same `cgph_…` placeholders a turn gets, and Claude's login in the
  session (and the editor's token file) is the channel's login placeholder. Nothing a session
  writes holds a real protected value. Tools such as `gh` and `vercel` work as before through the
  gateway's egress proxy. The proxy settings reach every SSH shell, VS Code terminal and your own
  `agent-browser`. The editor token file is now also removed when the channel's last session ends.
- **Your personal secrets pause while someone else is attached.** While another person has an SSH
  session open in a channel, your personal secrets stop working there. Everyone else's stop working
  while you are attached. The agent's credential note says they are paused rather than failing
  with an unexplained 403.
- **Outbound SSH from a session goes through the egress proxy.** The image ships
  `/opt/channelgate/bin/cg-egress-connect`, an SSH `ProxyCommand` through the egress proxy. A
  session's `GIT_SSH_COMMAND` already uses it (github.com only, with *Allow network* on). For your
  own `ssh`, add `-o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'`. The proxy
  cannot supply an SSH key. `ssh -L` forwards to hosts outside the container no longer work;
  forwards to the container's own ports and `-R` are unchanged. Rebuild the image
  (`npm run build:image`, still spec 1.6.0) to get the helper.

- **Channel containers now reach the internet only through the gateway's egress proxy.** Every
  channel container runs with no network of its own. A small forwarder inside it hands each
  connection to the gateway, which enforces the channel's *Allow network* switch on every request
  (off: only the AI engines and the channel's selected connectors; on: public hosts, never private,
  loopback or cloud-metadata addresses) and logs every refused or blocked destination. The switch
  is no longer advisory, and `/mode`, `/status` and the run record say so. A flip applies to the
  next request without recreating anything.
- **Secrets become placeholders the container cannot use elsewhere.** A GitHub, Vercel, Supabase,
  Make or Composio token, and any secret an admin marks with **Used on hosts**, reaches the
  container as a `cgph_…` placeholder. The gateway swaps in the real value only on that secret's
  hosts and only while the channel has work running; a personal secret only while its owner is the
  one working, and never while another person's turn, background job or SSH session is active
  there. The relayed Claude
  login is a placeholder too. Rotation takes effect on the next request; removing a secret kills
  its placeholder. Secrets without a rule are still injected as before and are marked
  **unprotected** in `list_secrets`, the admin UI and the agent's own credential note. The new
  *Withhold unprotected secrets* setting keeps them out of containers entirely.
- **New container settings.** Settings → Container runtime gains *Legacy open network (no egress
  proxy)* — off by default; on restores the old open bridge network and raw secrets — and
  *Withhold unprotected secrets*. The admin API accepts `rawNetwork` (a channel that needs raw
  sockets beside the proxy) and `egressRawHosts` (hosts whose SSH/Postgres ports are tunnelled).
  If the proxy cannot start, container runs stop with the reason instead of running unprotected.
  After a restart, containers that kept running get their network back immediately. Avoid
  multi-tenant host suffixes such as `*.vercel.app` in *Used on hosts*. A Qwen provider key and a
  daemon `CODEX_API_KEY` are still given to containers as real values, and a self-hosted Qwen
  endpoint on a private address cannot be reached in proxy mode.
  TLS clients in the container trust the gateway's own CA through the usual CA variables; a tool
  that reads none of them needs `/run/channelgate/egress-ca.pem`. After updating, run
  `npm run build:image` (image spec 1.6.0 now also ships the forwarder; the updater does this for
  you).
- **Fix: Codex in Composio SDK mode works in containers.** A Codex run in a channel container with
  Enterprise SDK-mode Composio started its Composio connection without the run's grant, so the
  gateway refused it and Codex had no Composio tools. It now connects like the other relayed
  servers.
- **Composio and Make toolbox tokens no longer enter a channel container.** In a container, the
  `composio-user`, `composio-agent` and Make toolbox connections are now
  reached through the gateway itself: the engine holds only its signed run grant, and the daemon
  dials the service with the real token and relays the tools. Before, the token sat in a file in
  the channel's run folder that any process in the container could read. This applies to Claude
  and Codex turns and to SSH sessions. Direct-host `/sudo` threads are unchanged. A rotated token
  still restarts the warm Claude process. After updating, run `npm run build:image` (image spec
  1.6.0; the updater does this for you).
- **Agents can now explain how to set up a channel's VPN.** The chat operating manual has a
  channel VPN page. It covers who may turn the VPN on or off, read its status or query the
  database. It also has the host-operator runbook for another channel, with the exact
  `npm run vpn` steps, the profile and Secrets requirements, what each failure means and who fixes
  it, and how to rotate or retire the service. It says plainly that provisioning cannot run inside
  a channel container. It never tells anyone to paste a profile or password into chat.
- Dependency refresh: the Composio SDK moves to 0.19.0 (the session API the Enterprise SDK mode
  uses is unchanged), `mcp-remote` to 0.14.3 in both the daemon and the channel image, and `zod`
  to 4.6.5. `hono`, pulled in by the MCP SDK, moves to 4.13.9 for its moderate advisories. After
  updating, run `npm run build:image` (the updater does this for you) so channel containers get the
  new `mcp-remote`.

## 0.5.7 — 2026-09-25

- **An HTTP API run now works like an admin's message in its channel.** The run API key is an
  admin credential. An API run gets the channel's mode as an admin would, including Auto and, in an
  Admin channel, the permission bypass. It also gets memory (search, read and save, plus the
  post-reply memory review), skills, connectors, the admin gateway tools, and the same tool
  approvals. It acts as one fixed `api` principal, never as the `author` it names. So it uses the
  channel's shared agent Composio account and gets nobody's personal tokens, secrets, skills or SSH
  keys. Background work and schedules it starts are owned by `api` too. Per-user API keys are
  planned.
- An API run joins its thread's queue. A Slack reply in a channel-backed API thread gets the usual
  Steer / Queue / Cancel choice instead of running at the same time, and a Slack stop or steer in
  that thread stops the API run.
- A per-run API `mode` no longer rebuilds the channel's container. On an Admin channel with the
  host-home switch on, a `read`/`worker`/`auto`/`lean` run used to drop the home mount, wait for
  every run inside, and recreate the container (killing detached jobs). The next ordinary turn then
  recreated it back. The mode now narrows tools only.
- The `resumeCommand` an API run returns now opens the session inside the channel's container, like
  the Slack Resume control. The old host command answered "No conversation found".

## 0.5.6 — 2026-09-25

- Codex over SSH now gets what a chat turn's Codex gets: the gateway tools, your own and the
  channel's Composio accounts, the channel's MCP servers and your channel secrets, starting in
  the channel folder. `with-secrets <command>` runs any other command with those secrets.
- Slack **⚙️ Settings** pages are tabs again: one row — General · Resume · MCP · Skills · Secrets —
  with the open page highlighted, instead of the *Page* dropdown.
- Google Drive sync now syncs the channel's whole folder instead of a `Drive/` subfolder. Agent
  instructions and skills, channel memory, secrets, `.git` and dependency trees never sync, a
  `.driveignore` file adds a channel's own exclusions, and symlinks are never followed. rclone now
  runs in a throwaway container that sees only the channel folder, so a planted link can never
  write onto the host (this also closes that hole in the old subfolder sync). A folder that
  contains the home or the gateway's data is refused.
- VS Code over SSH now starts in the channel's folder: File → Open Folder in a Remote-SSH window
  opens at the channel folder (or its custom folder) instead of the container's home.
- Handing a generated file to Drive, Gmail or another Composio tool now goes through the gateway's
  staging on every engine: the rule rides each run's Composio identity notice, so Codex no longer
  falls back to pushing the file through Composio's workbench as base64.
- Google Drive sync no longer stalls on a folder that was empty when it was linked. The first sync
  of two empty sides succeeded, but every later sync then failed (rclone: "Empty prior Path1
  listing"), so files never moved. A sync record that holds no files now triggers a fresh resync.
- Slack **⚙️ Settings** no longer claims a channel pinned to Claude inherits the Codex default
  model (or the reverse): an unset model or effort now names what the channel's own harness would
  actually use. The web admin's VPN status also stops saying "not configured" twice.

- Sending a generated file to Drive, Gmail and other Composio tools works again — or rather, works
  for the first time on a gateway using personal Composio tokens. `stage_file_for_composio` sent the
  stored token to Composio's REST upload, which only accepts project API keys; the tokens stored
  here are consumer (MCP) keys, so every stage failed with "Invalid API key" and the model told the
  user their key was broken. With a consumer key the gateway now stages through the hosted MCP's own
  workbench, daemon-side and in chunks, so the file still never passes through the conversation
  (limit 25 MB there, 100 MB with a project key). A real problem now reads `Staging failed:`;
  `Staging refused:` is kept for files that are not the conversation's own (outside its folder, a
  symlink, not a regular file).
- Security: staging a file for Composio now reads the exact file whose location it checked. It
  used to check the file, close it and open it again by name, and the conversation's container can
  write its own folder — so in that gap the name could be swapped for a link to a file elsewhere on
  the host, which the gateway would then have read and uploaded. Found by review during the
  2026-09-25 QA campaign. The tool first shipped in 0.5.3, and on a gateway using consumer keys (the
  default) no stage could complete before this release, so the gap could not have been used there.
- The assistant no longer suggests a blanket container prune when asked about disk space. The
  rule against `podman system prune`/`reset`, `podman image prune -a`, `podman volume prune` and
  `docker system prune` lived only in the operating guide, and a run that answered without opening
  the guide recommended two of them — on this host they can delete channel homes or the runtime
  image. The rule now sits among the few hard rules every run of every engine reads, pointing at
  `npm run runtime:storage` (removal only with `-- --apply` when an admin asks).

## 0.5.5 — 2026-09-24

- The runtime image no longer carries SSH host private keys. Installing `openssh-server` generated
  `/etc/ssh/ssh_host_*_key`; nothing used them (each channel's `cg-sshd` makes its own key), but
  every channel container on a host held the same three private keys, and the signed release
  would have published them in the image archive. They are now deleted in the step that installs
  sshd. That, plus four reviewed look-alikes — prefix constants in Codex 0.156.1 and in the Copilot
  runtime bundled with the VS Code server, each pinned to its official archive — is what failed the
  `v0.5.3` release evidence scan. Rebuild the image (`npm run build:image`) to drop the keys.

## 0.5.4 — 2026-09-24

- Claude Opus 5.5 and GPT-6 Sol / GPT-6 Luna reach the gateway. The image pins move to Claude Code
  `2.1.281` (2.1.280 added `claude-opus-5-5` and made it the default Opus) and Codex CLI `0.156.1`
  (its hotfix added GPT-6 Sol and Luna to the model catalog). Claude's picker is alias-based, so
  `opus` / `opus[1m]` resolve to Opus 5.5 with no picker change; Codex discovers its catalog live,
  and the bundled fallback list now matches what 0.156.1 serves — GPT-6 Sol and Luna in, the
  withdrawn `gpt-5.3-codex-spark` out. The Codex cost estimate prices `gpt-6-sol` at $2/$0.20/$10
  and `gpt-6-luna` at $0.10/$0.01/$0.50 per 1M tokens, both with the usual 2x/1.5x uplift above
  272K input tokens. Opus 5.5's $4/$20 rates were already in the Claude table. Existing prices are
  unchanged, so no historical repricing runs.

## 0.5.3 — 2026-09-24

- Slack ⚙️ Settings: the VPN moved out of its own **Network & VPN** section and onto the row right
  under the Auto/Lean/**Network** switches it belongs to — `VPN — On / Off / Not configured` plus
  its controls, with the explanatory paragraphs dropped. The separate "Network use" read-out is
  gone for anyone who can already see the network checkbox; members and DMs, who cannot, keep a
  one-line version. A failure or an unavailable service still says why.

- One tool per verb for secrets. `list_secrets` replaces `list_my_secrets` and `list_org_secrets`
  and shows every scope a run receives — organization, personal, this conversation — in one live
  call (names, provider, masked tail, who set them; never a value), filterable with `scope`.
  `set_secret` and `remove_secret` replace the four `*_my_*` / `*_org_*` writers; the scope is an
  argument and the approval card's tier follows it. In an SSH session, `CG_SESSION_ENV` names the
  session's current env file, and the assistant is told to source it in the same command when it
  needs a credential added after its `claude` started — no restart, no reconnect.

- Slack ⚙️ Settings → Skills: the skill template is now a dropdown on the page instead of a
  **Change Template** button that opened a second modal containing that same dropdown. Picking a
  template saves immediately and repaints the page, like the Engine & model selects already did.
  With no templates defined the row stays a read-out pointing at the admin UI. A Settings view
  opened before this change repaints onto the new control, and a template modal that was already
  open still saves.

- Make `claude` over SSH the same Claude a Slack turn runs. A session had no MCP servers, no
  channel secrets and a login labelled "Claude API" with no usage shown, while a turn in the same
  channel had all of it. Now, before your shell starts, the gateway prepares the session like a
  turn: the channel's tool policy and MCP allowlist, the gateway tools, `composio-user` for your
  own connected accounts, `composio-agent` for the channel's, the channel's selected MCP servers
  and its secrets by name — and nothing else, so the operator's own claude.ai connectors never
  load. Claude reads the gateway's login from an access-only file (no refresh token, removed when
  the channel's last session ends) and shows it as the account it is: "Claude Max account", the
  organization, the usage windows and the plan's default model. Everything is refreshed every 20
  minutes while a session is open — and re-prepared within a second when a secret or MCP
  selection is added to the channel, an organization secret changes, or your own secrets or
  Composio token change, so the next `claude` you start in the session has it (a running one
  keeps what it started with, like any process); "show SSH access" says what a session gets.

- Stop Claude Code updating itself inside a channel. Its interactive updater had installed a
  newer copy into the channel's `~/.npm-global/bin`, which is first on the image PATH — so that
  copy silently replaced the pinned CLI for every turn in the channel and hid the gateway's login
  wrapper (the real reason one channel's `claude` still asked to log in after the onboarding
  fix). Every container now runs with `DISABLE_AUTOUPDATER=1`.

- The "reset all channels to gateway defaults" button now asks for the scope. Clearing a channel's
  engine/model only decides what a NEW thread inherits, so every thread that had been pinned by
  hand (`/model` → *just this thread*, or a `claude`/`codex` directive) kept answering on its old
  harness and model and the reset looked like it had done nothing. The confirmation now offers
  **Channels only** (the previous behaviour) or **Channels + threads**, which also deletes those
  per-thread engine, model and effort pins and reports how many it cleared. Per-thread `/clean`
  and `/sudo` postures, DMs and DM threads are untouched either way. The reset also clears each
  channel's reasoning **effort** now: the `/model` wizard picks engine, model and effort in one
  pass, so keeping effort behind left channels on the gateway's default model with a hand-chosen
  effort they were never meant to keep.

- Say why a VPN would not turn on. When the helper refused, the web toggle, Slack Settings and
  the agent all answered "Could not change VPN state", so a VPN image left over from before an
  update looked like an unexplained failure and invited repeated retries. The toggle now gives
  the same fixed diagnostic as the status row, for example that the image needs rebuilding.
  Only a known failure class is passed on; helper text and provider output never are.
- Open interactive Claude signed in over SSH and VS Code. Connecting to a channel's container
  worked and `claude -p` answered, but plain `claude` opened the first-run theme picker and a
  login screen, so it looked signed out. Headless engine turns never finish Claude's onboarding,
  and the flag lives in the channel's `$CLAUDE_CONFIG_DIR/.claude.json`, not `~/.claude.json`.
  A second cause: sshd starts every session with a clean environment, so an SSH shell, a remote
  command and VS Code's server never saw the container's own variables (`CLAUDE_CONFIG_DIR`,
  `CODEX_HOME`, `PATH`, `TZ`, …) and Claude read the wrong settings file. SSH sessions now get
  the same environment `podman exec` gives, every SSH or VS Code attach marks onboarding done
  (merging, never overwriting other settings or a theme you picked), and the gateway's `claude`
  wrapper pins its settings folder. Claude still asks once per folder whether to trust it.

- Start SSH sessions in the channel's folder. An interactive `ssh` login now opens in the
  channel's work folder instead of `/home/agent` (image spec 1.5.1; rebuild with
  `npm run build:image`), and "show SSH access" prints a `code --remote ssh-remote+…` command
  that opens VS Code straight on that folder.

- Show the gateway's own notices in streamed Slack answers. When a turn failed over to the other
  engine, the "Codex hit its usage limit — using Claude" line, the license allowance warning and
  the "Skipped MCP connection" notice were attached only to the finished reply, but Slack writes a
  streamed answer from the live stream — so none of them were ever shown and people could not tell
  which engine had answered. They now lead the answer, and each appears exactly once however the
  reply is delivered.

- Stop the assistant recommending a cleanup command that deletes channel data. Asked whether the
  gateway was running out of disk, it correctly said it could not measure containers from inside
  one — and then suggested `podman system prune -a --volumes`, which removes every stopped
  channel's home volume along with its sessions and logins. The operating guide now forbids
  running or suggesting `podman system prune`, `podman volume prune` and `podman image prune -a`
  by name, and points at `npm run runtime:storage` instead.

- Add `npm run runtime:storage`, a report of what container storage could be reclaimed. It lists
  every channel container, runtime image and volume as keep or remove with the reason, and counts
  the space layer by layer so layers shared between images are not counted twice. It changes
  nothing unless run with `-- --apply`, and it never removes a running container, a channel's home
  volume, the current or previous runtime image, or anything belonging to another gateway install
  whose folders still exist — only leftovers whose folders are gone, such as finished test runs.
  Nothing runs it automatically; run it by hand or schedule the report.

- Share one VS Code server between every channel instead of storing one per channel. Opening VS Code
  on a channel — attach or Remote-SSH — used to download about 650 MB into that channel's home
  volume, per editor version, and nothing ever reclaimed it. The channel image (spec 1.5.0) now
  carries the servers for VS Code 1.139.0 and 1.138.0 once, read-only, and every container start
  links them into the channel, so attaching costs a few kilobytes. Other editor versions still work
  and download their own as before. The build checks each download against VS Code's published
  SHA-256. Rebuild the image (`npm run build:image`) and restart.

- Make rerunning the SSH access installer safe. Without `CG_SSH_HOST`/`CG_SSH_PORT` it used to fall
  back to this machine's hostname and port 22 every time, so a plain rerun — the documented fix
  for several problems — silently replaced a corrected endpoint with the gateway's web hostname
  and put developers back to connections that hang. An unset value now keeps what the previous run
  recorded (and says so); the hostname and port 22 apply only to a first install.

- Stop a second gateway on the same host from silently switching SSH access off. The attach
  socket lives in one directory per host, so a gateway under another runtime directory — a second
  install, or a test daemon started from a worktree — reaches the same path. The daemon used to
  delete whatever was there before binding, and to delete the path again on shutdown even when it
  had never bound it; either way the daemon that owned the socket kept listening on a file that no
  longer existed, so every developer's connection failed while it still looked healthy. It now
  checks the path first and leaves a socket another process is serving alone, replaces only a
  file nobody listens on, takes over within a minute if the other process goes away, and no
  longer removes anything on shutdown except its own socket.

- Stop a hardened host from silently locking every developer out of SSH access. sshd checks
  `AllowUsers`/`AllowGroups`/`DenyUsers`/`DenyGroups` before it looks at any key, and a refusal
  there reads `Permission denied (publickey)` — the same as a wrong key, with nothing in the gateway
  log. A host whose hardening names its real people in `AllowUsers` therefore refused the login
  account for everyone. The installer now asks sshd for the lists it would actually enforce and,
  when an allow-list excludes the account, appends it inside ChannelGate's own `channelgate.conf`
  (the lists accumulate; your file is not edited). It adds nothing on a host with no allow-list,
  where the same line would restrict every login to that account, and it stops with the file to
  edit when a deny list names the account. Rerun `sudo bash scripts/install-ssh-access.sh`.

- **Channel access is edited on the Settings page itself.** Mode, Auto/Lean/Network, who may use
  the channel, who may manage it, named guests and named managers were behind a *Change access
  settings* button that pushed a second modal you had to fill in and submit — five clicks to flip
  one switch. They are now six controls on **General Settings**, each saving the moment it is
  changed, exactly like the engine and model rows above them. Nothing was relaxed: the controls
  render only for admins and channel managers, one change describes one field (the rest of the
  policy is read back from the record, so a repainted control can never resubmit a stale value),
  and every save still takes the membership lock, validates named users against live channel
  membership, re-checks management at the write boundary and audits the change. A rejected pick
  writes nothing. An access form left open from before this shipped says where its controls went
  instead of saving.

- **Slack Settings is five pages behind one dropdown, and the first one is General Settings.**
  Engine & model, Access and Network/VPN were three separate tabs; they are now three sections of
  **General Settings**, in that order, because "what is this channel allowed to do?" was never
  answerable from one of them alone. The row of tab buttons — which wrapped onto a second line as
  pages were added — is now a single *Page* dropdown listing General Settings, Resume Session, MCP,
  Skills and Secrets. Nothing changed about who may do what: the access summary and its editor
  still render only for admins and channel managers, the VPN on/off controls are still theirs, and
  every other control stays open to any authorized user. A Settings view opened before this shipped
  keeps working — its old page ids resolve to the page that now owns those controls. The VPN row
  also stopped costing a subprocess on every open: a conversation with no provisioned service says
  *Not configured* straight away, and only a provisioned one waits for a status read.

- **One worktree per task is now stated as a prohibition, in every place a run reads it.** The rule
  already existed in three files and was still skipped: `references/git-repos.md` opened by handing
  the whole question to the project's own instruction file, and this project's file mentioned
  worktrees only as a clause inside a paragraph about pull requests — so a run that read both
  concluded the protocol did not apply and edited the shared checkout directly. Six unrelated
  features were built that way and left uncommitted, interleaved across the same files, past the
  point where they could be separated into the six commits they should have been. The reference now
  gives a project authority over WHICH branch to base on and land on — naming `beta`/`develop` vs
  release-only `main`, since landing development on `main` is its own incident — while stating that
  the isolation itself is never waived, that a passing mention still requires it, and that "small"
  is not an exemption. The always-on rule says *never edit the shared checkout* rather than
  "isolate edits". This repo's `AGENTS.md` gains the hard rule beside the other invariants and a
  `One worktree per task` section with the actual `origin/beta` commands, the landing gate and the
  cleanup that does not leave a `prunable` entry behind.

- Admin UI → Skills: a search box can be typed into again. The catalog, per-source and usage
  searches filtered on every keystroke, and filtering re-rendered the whole panel — the rebuilt
  input came back focused at its start, so "beta" was typed as "ateb". Searching is now something
  you ask for: type freely, then press Enter, click the new **Search** button beside the box (it is
  highlighted while a typed query has not been searched yet), or clear the box with Escape or the
  browser's own ×. Typing itself only records a draft, which also survives a re-render for an
  unrelated reason, and any render under a focused field now restores the caret where it was.

- Environment secrets now have three scopes instead of one (`src/config/scoped-env.js`).
  **Organization** secrets are injected into every conversation's runs — one `GH_TOKEN` the whole
  deployment shares instead of a copy in every channel — and live in `settings.json` (`orgEnv`,
  0600), outside the `ENV_MAP` that can reach the daemon's own environment. **Personal** secrets
  belong to a person and are injected only into runs THEY authored, in any conversation, never into
  someone else's turn in the same room; they live on the user record beside the personal Composio
  token. Precedence is organization → personal → channel, most specific last, so a
  conversation's own account is never displaced by a personal token. The run preamble names each
  variable's scope, the warm-pool fingerprint covers the merged set (a process started for one
  author is never reused for another's turn), an unauthenticated run-API caller gets no personal
  scope, and clean mode still injects nothing. New: `set_org_secret` / `remove_org_secret` /
  `list_org_secrets` (admins) and `set_my_secret` / `remove_my_secret` / `list_my_secrets`; Slack's
  `/secrets` and Settings → Secrets now render all three scopes in one modal (the organization's
  Add button is absent for non-admins, and a row's authority is re-derived from its `action_id`
  rather than trusted from the clicked value); the admin UI's *Organization secrets* card and
  *Personal secrets* in the Users drawer; and `/api/org-secrets` + `/api/users/:id/env`.
  Write-only everywhere, with no reveal path in any scope. One editor implementation now serves
  all three (`public/admin-secrets.js`) and carries its own styling, so a secret box matches the
  canonical admin-UI input wherever it is mounted instead of inheriting whatever its host gave it;
  in the user drawer it stacks full-width like the token fields directly above. `.desc` is now
  small everywhere rather than only inside a `.setcard`.
- Admin UI: the "owner — whose account?" note beside every Composio token field
  (`.tok-label`) now styles itself instead of relying on an ancestor. It was only ever styled where
  it happened to sit inside a `.field` — in Settings — so the same input rendered as a small grey
  browser-default box in the conversation card and the user drawer. It now matches the token field
  it labels in all three. `test/admin-ui-controls.test.js` asserts this class of control carries its
  own box styling, since the bug shipped twice.

- **Overview charts are stacked by model, and there is a chart for the models themselves.** The
  cost, runs and tokens charts now draw one band per model instead of a single line, so a rising
  cost reads as "we moved onto a pricier model" or "we ran more" rather than leaving it ambiguous.
  Attribution is per component, not per run: a Codex turn whose subagent used a different model
  contributes to both, while the run is still counted once — and a run whose components are only
  partly priced contributes no dollars at all, exactly as the headline figure treats it, so the
  bands always add up to the total beside them. A new **Models** card lists every model in the
  window with its token cost, share of spend, runs and tokens. Each chart has a legend and a
  crosshair tooltip that breaks the hovered bucket down per model (pointer or keyboard); colours
  come from a palette validated for the admin surface and are keyed on the model, so changing the
  range, harness or source never repaints the series that survived the filter.
- **Usage that never went through chat is counted too.** The same engines, on the same machine and
  billing account, are also driven by hand — a terminal `claude`/`codex` in a channel's work
  folder, the VS Code extension, the desktop apps, and SSH or VS Code sessions inside a channel
  container. An hourly read-only scan of what both CLIs already write (Claude Code's per-session
  transcripts, Codex's rollouts) now feeds the Overview: an **Outside the gateway** KPI, a **Where
  usage came from** breakdown (chat gateway / terminal CLI / VS Code / desktop app / headless), the
  same per-model stacking, and a **source** filter that partitions the totals into chat-driven runs
  and everything else. Outside work inside a channel's folder is charged to that channel; work
  elsewhere stays in the totals rather than being charged to a conversation that never ran it.
  Nothing is double-counted: every run now records the engine session it spent tokens in, and a
  session the gateway launched — or a Codex subagent whose parent it launched — is skipped before
  its file is opened. Sessions from before that recording started are recognised by WHERE they ran:
  inside a channel container, or in a channel's own work folder, nothing but the gateway runs an
  engine headlessly. That is what lets the scan cover a machine's **entire** engine history instead
  of only what happened after this release, and every pass reports how many sessions it recognised
  as the gateway's own so the outside figure can be checked rather than taken on trust. A container
  is only read when it is already running, through the runtime's existing read-only inspection — a
  usage scan never starts one or makes a turn wait behind it. `npm run usage:external` reprocesses
  on demand (dry run by default, `--rescan` to re-read everything).
- **Fixed: one Claude API response was being charged several times.** Claude Code writes one record
  per content block of a response — same request id, same usage — so summing the records billed a
  single request two or three times. Usage is now counted per request. Checked against the sessions
  where Claude Code recorded its own final cost, the figure this produces now matches Claude Code's
  exactly; before the fix it was 21% high in aggregate and up to 3x on a single session. This only
  ever affected the new outside-the-gateway figures — costs for runs made through chat come from
  the CLI itself and were never computed this way.
- **Updating a gateway now restates its own history.** The outside-usage scan never re-reads a
  transcript it has already seen, which is what keeps it cheap — and what would have left a gateway
  stuck with numbers from an older build for good. Each pass now checks a fingerprint of the scanner
  and of the rate tables against the last completed one; on a mismatch (including rows written
  before this check existed) it forgets its bookmarks once and re-reads everything over the next few
  passes. So deploying an update, or editing a rate table, reprocesses the past by itself — no
  command to run. The per-model breakdown never needed reprocessing: it is computed from the
  existing ledger when the page is drawn.
- **The bar lists are stacked by model too.** Runs per user, Channels and Where usage came from now
  split each bar into the models that produced it, in the same colours and order as the charts — so
  a colour means one model across the whole Overview, and a channel's runs bar and cost bar can be
  compared directly. Also fixed: the ledger and the transcript scan disagreed on how to name a
  dated model snapshot, which showed up as two identically-labelled "Haiku 4.5" rows.
- **Runs with no recorded model are no longer a "model unknown" band.** The gateway only started
  resolving which model answered partway through its life, so older runs carry none — on this
  deployment 387 runs worth $990. They are now charted under a per-engine fallback (Opus for
  Claude, Sol for Codex, both editable in Settings → Agent defaults, blank to keep them unknown).
  Only the model is assumed: the cost is whatever was already recorded, the per-model figures still
  add up to the headline exactly, and the Models card says how many runs in a band were filled in
  rather than measured.
- **Per-model Claude rates** (Settings → Agent defaults). A transcript records tokens, not dollars,
  so outside Claude usage is valued from an editable $/1M table — input, both cache-write TTLs,
  cache read and output, defaults verified against Anthropic's published pricing. Every token class
  is priced separately, because an agent session is mostly cache reads. These rates never touch a
  gateway run: Claude Code reports a real cost for those and it is used as-is.
- Teach the assistant to check container disk usage without acting on it. The gateway never
  reclaims container storage on its own — each image build keeps the previous ~2-4 GB image, and
  the idle reaper stops a channel's container without removing it, so the container keeps its
  image alive. The operating guide now explains how to read free space and per-image container
  counts from an admin `/sudo` thread, how to tell a leftover from a live container (they are
  named by runtime-root hash, and test runs mint their own), and the two traps that make a naive
  cleanup wrong: container tags follow `:latest` so only image IDs identify what is pinned, and a
  removed container leaves its named HOME volume dangling, so a blanket volume prune destroys a
  channel's engine sessions and CLI logins. Deletion stays a manual or scheduled admin action —
  the assistant reports and asks.
- Fix `scripts/install-ssh-access.sh` dying silently under `sudo` when Node is a per-user install:
  root's `secure_path` hid it, and a failing command substitution inside an assignment under
  `set -e` exited before the "node is required" line could print. The installer now looks in the
  invoking user's and the service account's `~/.local`, nvm, volta and fnm trees and the system
  locations (`CG_NODE_BIN` overrides), keeps a root-owned copy of the binary beside the attach
  wrapper so the no-home login account can execute it, proves that before touching sshd, and
  reports the failing line on any abort. It also probes `CG_SSH_HOST:CG_SSH_PORT` and compares the
  answering host key with this machine's: a different key aborts (that address is another server),
  no answer warns that a web hostname behind an HTTP proxy such as Cloudflare never carries SSH.

- **The 💻 button is gone from reply footers; the resume command moved into Settings.** Slack
  replies now end with 📂 Files, 🔑 Secrets, ⚙️ Settings (and any 📄 review-file buttons) — the
  resume control no longer rides under every answer. Channel Settings gained a **Resume Session**
  tab that shows the same copyable `cd "…" && claude --resume <id>` line (the container `exec`
  form for a containerized channel), plus the session id and the folder it belongs to. It is
  resolved from the live session when the tab is rendered, so a Settings view left open cannot
  hand out a cleared session's id, and it names the harness that MINTED the session rather than
  the channel default. `/resume`, `/menu`'s 💻 Resume button and the 💻 control on "🛑 Stopped."
  messages are unchanged.

- **"Just send me the file" now sends the file.** Asking for a file in the thread — "share it here",
  "attach it", "send me the report" — makes the assistant upload it with `slack_upload_snippet`
  under its real name instead of only printing the path and a 📄 button. Any UTF-8 text file
  qualifies: `.md`, `.txt`, `.json`, `.html`, `.yaml`, `.csv`, source, logs. Images keep their
  automatic `![alt](path.png)` upload, `.html` is flagged as downloadable-but-previewed-as-source,
  binaries (PDF, PPTX, XLSX, ZIP) still go through the file explorer, and a file over roughly 1 MB
  is offered rather than pushed through the model's context. The `gateway-usage` skill and the tool
  description both carry the rule, so an engine that never opens the skill still routes correctly.

- **A usage limit is no longer treated as a bug.** Self-diagnosis skips failures that are provider
  account state rather than a defect in this source — usage/spend limits, missing or expired
  sign-ins, billing, a model the account cannot serve, provider outages and dropped connections, as
  well as a user's own stop. Hitting the Claude session limit no longer opens a 🩺 root-cause thread
  in the diagnosis channel (which spent the exhausted quota to conclude "wait for the reset"), and
  no longer burns the 30-minute cooldown a real crash needs. Crashes, stalls and malformed requests
  are diagnosed exactly as before.

- Slack **⚙️ Settings → Engine & model** now edits the runtime in place instead of opening a second
  modal, and covers both scopes: the channel default AND, when Settings was opened from a reply
  inside a thread, that thread's own engine/model/effort pins. Six dropdowns save the moment they
  are picked; an unset field preselects the label of what it inherits (gateway default, org DM
  template, or "Follow channel (…)"), each scope's model and effort lists follow the harness that
  scope resolves to, and a pinned thread gets a **Follow channel default** button that clears all
  three. An unpinned thread whose live session belongs to the other harness is named rather than
  moved silently. The old "Change engine & model" form is gone; a Settings view left open from
  before the change repaints to the new tab instead of pushing it.

- `/model` → **This channel** now changes the thread it was run in, not just threads opened later.
  The pick drops that thread's own engine/model/effort overrides so the new channel values apply
  immediately, and when the thread's live session belongs to the other harness it also pins the
  thread to the chosen one — otherwise the thread stayed on its session's engine and the newly
  chosen model was dropped as foreign to it. The done card says when a thread moves, since the
  move restarts it on the new harness with its earlier messages replayed as context. A thread
  already on the chosen harness (or without a session) is left unpinned and keeps following the
  channel and its cross-engine failover.
- Developers can SSH into a channel's container instead of the gateway host (`docs/SSH-ACCESS.md`).
  A person registers one public key once from chat, a channel manager grants them access per
  channel, and `show_channel_ssh` hands out an `~/.ssh/config` block; the connection reaches a
  dedicated no-shell login account on the host whose forced command hands it to the daemon, which
  authorizes the key, the user and the grant and runs an unprivileged inetd-mode sshd inside the
  container on that stream — pty, VS Code Remote-SSH, sftp and port forwards all land in the box,
  nothing listens on a port anywhere, and a container with a live session is never idle-stopped.
  New: `scripts/install-ssh-access.sh` (root, once), image spec 1.4.0 (`openssh-server`,
  `cg-sshd`; rebuild with `npm run build:image`), migration 27 (`ssh_keys`, `ssh_sessions`), the
  `sshUsers` channel policy key, and six gateway tools (`add_my_ssh_key`, `list_my_ssh_keys`,
  `remove_my_ssh_key`, `grant_channel_ssh`, `revoke_channel_ssh`, `show_channel_ssh`).

- Add a second Anthropic-compatible provider harness, **Qwen EU (Claude Code)**: Alibaba Cloud
  Model Studio's EU (Frankfurt) region, driven through the same Claude Code CLI as the existing
  Qwen harness. It keeps everything the CLI owns — streamed progress, the tool loop, approval
  cards, connectors, `CLAUDE.md`, skills and resume — and serves that region's own catalog, which
  includes the Kimi, GLM and DeepSeek families alongside Qwen. Like the first one it is off until
  you switch it on, never an automatic failover target, and its turns are recorded with tokens
  only.

  The two harnesses are now generated from one provider table, so each has its own settings card,
  its own write-only API key, its own endpoint, its own default model and its own live model list;
  saving one never touches the other. The EU endpoint is per-workspace, so no default is shipped —
  the harness names both missing halves and fails closed until you paste your own endpoint and key.

- Fix two defects the second harness exposed. Naming a harness in a thread matched engine ids in
  registration order, so `qwen-eu` would have selected `qwen` and left `eu` at the front of the
  prompt; ids are now matched longest-first. And the confirmation posted after such a switch called
  every harness either "Claude" or "Codex" — it now names the harness actually selected.
- Let a conversation hand a file it generated to something outside Slack. Until now a run that
  produced a PDF or an export had no way to deliver it anywhere: Composio's file-taking tools
  (Drive upload, Gmail attachments, Slack uploads) accept only bytes already staged in Composio's
  own storage, and nothing in the gateway could put them there — so the file stayed in the
  channel's container while the agent explained why it could not be moved. `stage_file_for_composio`
  now performs Composio's documented upload flow from the daemon and hands the model the exact
  object those tools expect. You name which identity will run the upload, and that identity's key
  is the one spent; a key never enters the container and nothing is published.

- Added temporary public file links for the cases a URL is the only way in — an API that ingests by
  URL, or a person who just wants a download link. `create_public_file_link` serves one file from
  the channel's own working folder at a short, unguessable URL. A machine-facing link lives five
  minutes and allows five fetches; a person-facing one lives exactly as long as you say, up to a
  hard 48-hour ceiling, and needs an Approve click naming the file and the duration. Links are
  listable and revocable, every fetch is audited, and the whole capability is off until an admin
  turns it on in Settings → Public file links — where turning it back off kills every outstanding
  link at once. A link can never reach outside the channel's working folder, including on an Admin
  channel that mounts the operator home.

## 0.5.2 — 2026-09-22

- Give a conversation its tools back when one engine runs out of quota. A channel whose engine had
  hit its usage limit was answered by the other harness, as designed — but when the fallback was
  Claude it started with no MCP servers at all: no gateway tools (channel memory, schedules,
  Slack history, approval prompts), no Composio, no Cloud MCP selections, and no channel
  permission lockdown. Tool requests were denied with no approval card instead of asking. The turn
  still replied, so the only visible symptom was the agent reporting that Composio and its own
  gateway tools were missing. Every fallback turn now spawns with the same MCP payload, lockdown
  and approval route a normal turn gets. Clean mode still injects nothing.

- Stop the channel VPN's health check from getting the database address blocked. Every 30 seconds
  it opened a MySQL connection and dropped it before logging in; MySQL counts that as a failed
  connection and, after about 100 of them, refused the tunnel outright (error 1129, "host
  blocked"), so database reads failed within an hour. The check now verifies only the tunnel and
  its route. Rebuild the VPN image (`npm run vpn -- build --channel ID`) and turn the VPN off and
  on; a database that already blocked the address still needs `FLUSH HOSTS` once.
- Sync Google Drive on demand. A channel's admin page has **Sync now** beside **Test**, Settings →
  Google Drive sync has **Sync all now**, and asking the agent to sync Drive runs the channel's
  linked folder immediately through the new `sync_channel_drive` tool. Each shows when the pass
  finished or why it failed, and `get_channel_drive_folder` now reports the last sync. Manual
  syncs obey the same enable switch and never double a pass already running.

## 0.5.1 — 2026-09-21

- Fix two release-smoke defects. A Qwen run with no model configured now asks QwenCloud for a
  Qwen model instead of the CLI's Anthropic default (which failed every such turn with "Model not
  exist"). A tool request from an HTTP run-API turn is now refused with a readable reason instead
  of Claude Code's "invalid permission result" error; the request stays denied either way.

- Stop an unusable Cloud MCP selection from failing a conversation. A selected optional MCP server
  that is missing from the host configuration, needs a host credential, or no longer matches the
  transport it was selected with is now dropped from that run — for Claude, Qwen and Codex, on the
  primary and the failover engine alike — instead of ending the turn. The answer is prefixed with
  which connections were skipped and why, and the drop is recorded as an event for admins. Host
  credentials are still never relayed into a channel container, and a corrupt operator
  configuration no longer blocks every channel that selected anything.

- Add an optional **Qwen (Claude Code)** harness: the same Claude Code CLI driven against
  QwenCloud's Anthropic-compatible endpoint, with its own gateway-level API key and base URL, and
  a model list read live from the account. It is off until an admin turns it on, after which it
  appears in the admin engine selectors, the Slack channel settings modal and `/model`. No
  Anthropic credential ever reaches a Qwen run, it is outside the automatic failover in both
  directions, and its turns are recorded with real tokens and no invented dollar cost.

- Run prepared channel VPNs with OpenVPN 3 Linux and refresh their protected supervisors on ON.
  Add channel-scoped, bounded read-only database operations for Claude and Codex, without granting
  ordinary agent containers VPN privileges or exposing database credentials.

- Provision the host-side `rclone` dependency during fresh deployments and repair it during an
  update even when the checkout is already current. User services install it in `~/.local/bin`,
  downloads are checksum-verified, and Google Drive connection tests retry an earlier missing-tool
  result without requiring a daemon restart.

- Control a prepared channel VPN through the agent, the web channel Network controls, and Slack
  Settings → Network. Managers/admins can turn it on/off; status distinguishes connecting from
  connected and reports safe certificate/authentication errors. Stopping also cleans up manual starts.

- Move quiet-thread reminders from conversation settings to a personal user preference. Each
  reminder now follows and mentions the requester across channels and DMs; users can turn it on or
  off in Slack App Home, while admins can manage individual or organization-default choices.

- Add an optional operator-managed OpenVPN/MySQL service per channel, with dedicated tunnel
  privileges, database-only routing/firewall, protected channel-secret references, a persistent
  user service and read-only verification. Ordinary chat containers retain their existing rights.

- Fix Codex capacity refusals delivered as plain-text `turn.failed` events. They are now classified
  as transient provider failures, retried in place, and automatically handed to the other enabled
  harness when capacity remains unavailable.

- Add an organization-admin-only `/sudo` posture for individual Slack threads. While enabled,
  admin messages and their background work execute directly on the gateway host as the daemon OS
  user; non-admin messages are rejected as sudo-thread traffic before work starts. `/sudo off`
  restores the normal per-conversation container, with Claude/Codex session state carried across
  the boundary when possible. The host runtime cannot be selected through channel metadata or the
  run API, and every turn rechecks current admin authority.

- Render up to five public images referenced in an agent's Slack answer as native Block Kit image
  previews, while preserving clickable Markdown fallbacks and completed text delivery when Slack
  rejects a preview. Images referenced from the channel workspace are now uploaded into the thread
  as native Slack files instead, so they get the same inline thumbnail, download control and full
  preview as a human attachment.

- Highlight every conversation that shares its resolved working folder with another conversation
  in red in the Admin UI, and warn in red while browsing a folder that is already assigned elsewhere.

- Remove gateway-downloaded audio after a successful local or Slack-fallback transcript, while
  retaining failed inputs for retry and refusing symlinks or paths outside managed uploads. Teach
  the built-in video-understanding workflow to remove only successfully processed uploaded source
  videos after all required re-sampling, never project files or failed inputs.

- Correct Codex history repricing to honor OpenAI's effective date for GPT-5.6 Sol: retain the
  original $5 / $0.50 cached / $30 rate before 2026-08-21 and apply $4 / $0.40 / $20 from that
  date onward. Upgraded instances rerun the backup-first correction under a new pricing basis.

- Refresh Codex Standard API-equivalent pricing from official OpenAI documentation: add
  GPT-6 Astra at $10 / $1 cached / $50 per million tokens and reduce GPT-5.6 Sol (plus its
  `gpt-5.6` alias) to $4 / $0.40 / $20. Keep the fallback picker aligned with the current Codex
  CLI catalog, leave CLI-only Spark explicitly unpriced until an official rate exists, and
  automatically back up and reprice component/request history since 2026-07-13 once on upgrade.

- Fix Slack question-card posting by encoding channel membership checks as GET query parameters.

- Let agents ask clarification questions with Slack cards and paged forms: custom option buttons,
  Yes/No, multiple selections, and written answers. Save drafts until submission, retain pending
  questions across restarts, and continue the requester's thread after they submit.

- Keep sidebar update messages inside the rail, wrapping long details and showing a short commit
  revision with the full hash on hover.

- Add System health to the admin UI with real CPU/RAM/load and storage metrics, historical
  charts and peaks, storage warnings and capacity estimates, and refreshed hardware inventory.

- Fix MCP configuration selection when a plugin package supplies both engine manifests. Each
  engine uses its own inline declarations or referenced files, avoiding wrong endpoints and
  duplicate server errors.

- Reply in Slack when conflicting shared-folder skill or memory settings prevent a request
  from starting, with admin repair instructions instead of silently logging the error.

- Put Remove and Add/update directly on Slack Settings → Secrets. Refresh the same page after
  deletion, and return saved entry forms to their parent without duplicate lists or modal stack growth.

- Remove the `/files` slash command and typed file-browser entry. The reply folder button and
  Browse channel files shortcut remain available; legacy typed requests explain the replacement.

- Explain in the All Shared Skills hint that its summary updates automatically when its source
  groups are configured, matching the other combined skill summary.

- Include the current advisory network policy in every engine attempt, including resumed and
  Clean turns, so a changed switch supersedes stale context and cached request results.

- Preserve existing channel guest grants when an unrelated Admin UI setting is saved, even if
  the current member roster omits a saved guest. Explicit guest edits retain membership validation.

- Include received human approval in completed control-plane tool results while preserving the
  operation outcome; clarify that approval cards can be outside the model transcript and that
  the receipt records an explicit human decision, not an approval supplied by channel Auto mode.

- Keep subsequent turns working after an author deletes a personal skill, while retaining its
  grant and revision history for restoration and refusing foreign personal skill access.

- Correct skill-creation approval descriptions to show personal versus shared ownership,
  optional channel grants and automatic personal/channel-scope activation accurately.

- Keep text-only gateway commands on their control path after thread file sharing, while
  preserving canonical current attachments and ordinary agent attachment recovery.

- Reject incomplete engine turns even when partial text exists; preserve failure diagnostics and
  usage. Reserve restart recovery before Slack reconnects, show each recovering thread promptly,
  and retry pending recoveries on reconnection without requiring another daemon restart.

- Fix one-time automation edits shifting by the browser/daemon timezone difference and potentially firing future tasks immediately.

- Manage plugin packages through existing skill sources, review, templates and channel grants.
  Compile native Claude hooks as an inline event map so SessionStart hooks execute correctly;
  keep executable hooks restricted to authorized live admin turns.

- Fix repeated native file creation and inline editing exhausting Slack’s modal stack. Successful
  forms return to the existing browser/preview; Cancel and validation retain their prior behavior.

- Fix the first browser editor/upload opening from Slack: narrowly scoped SameSite=Lax session
  cookies survive the cross-site GET redirect while preserving CSRF, authorization and cookie
  confidentiality protections.

- Correct the bundled skill-authoring workflow: updates and change proposals accept only changed
  files while retaining omitted files; complete packages are required for initial creation.

- Correct Composio guidance that assumed the agent identity always belonged to other people or
  was shared across every channel. Preserve account selection and no-substitution rules, including
  when personal and agent connections reach the same underlying service owner.

- Fix missing run identities in flat chats. Group-chat messages start separate sessions; quoting
  user or bot messages resumes the original session, including after restart. Teams quotes support
  both current entities and legacy Reply markup; personal chats remain continuous.

- Make skill assignment rows compact, reveal descriptions and metadata on click, and give Active
  skills and Add skills matching fixed heights with preserved scroll position when managing skills.

- Make existing channel API/CLI credentials discoverable through a current names-only inventory
  on non-Clean attempts, including resumed turns. Teach the operating guide to check credentials
  alongside skills, CLI logins and selected-account MCPs before requesting another connection;
  clarify runtime environment use without exposing values or silently changing accounts.

- Improve conversation and template skill selection with a shared Active skills / Add skills
  editor, name and source filters, locked inherited groups, and preserved explicit selections.

- Clarify the Slack Skills categories and where each is configured. Org Skills explicitly
  states that only admins can add or remove organization skills; combined lists are labelled
  as automatic summaries.

- Save instruction-update approvals with no deadline. The exact rule remains actionable across
  restarts and is applied once on approval; changed instructions, destinations or permissions
  require a fresh request. Other live engine permission/plan approvals retain their timeout.

Next release version selected by the owner. Development continues on `beta`; full testing and
explicit approval of the exact candidate are required before promotion to `main`. Earlier
0.6.0 candidate tags and evidence below are retained as historical snapshots, not published releases.

- Give selected optional Codex MCPs the existing 120-second remote startup budget and raise
  Claude's default initialize timeout to the same ceiling. Preserve explicit operator overrides,
  tool-call deadlines, grant boundaries and quiet-run liveness behavior.

- Persist Codex's native thread ID as soon as the CLI announces it, so stopping a first turn
  offers a valid resume control. Late announcements cannot restore a cleared session.

- Correct channel-control MCP descriptions and confirmations to reflect container confinement,
  advisory networking and the separate optional operator-home mount. Preserve all permissions,
  setting mutations and approval checks.

- Show only supported scopes for explicit agent and durable approvals. Reject unsupported
  thread/forever decisions before consuming the request or persisting ineffective grants;
  native tool permissions retain all three scopes.

- Retire completed warm Claude pacing sessions so native timers cannot duplicate daemon-owned
  loop ticks; queued messages resume safely and ordinary turns retain warm reuse.

- Inject explicitly selected Claude MCP transport definitions into isolated runs without enabling
  ambient settings. Fresh configuration reads and warm fingerprints apply additions, changes and
  revocations to resumed threads; unavailable or credential-dependent definitions fail closed.

- Resolve optional Codex MCP launch definitions from effective configuration when native tool
  status omits them, while rejecting credential-bearing transports and retaining fail-closed
  selection when no safe definition is available.

- Keep existence/access-only requests within their requested scope: both engines receive
  per-attempt guidance to use non-mutating metadata, avoid content reads and temporary write
  probes, and leave unverified write access explicit.

- Report failed reads of explicitly configured skill source folders as sync failures while
  retaining the last approved revision; a recovered source clears the error on successful sync.

- Explain deliberately omitted connectors, skills and memory from each attempt's resolved Clean
  mode. Distinguish the host gateway runtime store from container-local engine files and mount
  scaffolding using actual mount coverage, without disclosing unmounted host paths.

- Include recorded user/channel attribution and an exact time window in chat skill-usage
  reports, with one usage total and honest inferred-read provenance.

- Show current and projected context costs alongside the soft-cap warning when granting
  channel skills through chat or the admin UI/API, while keeping activation advisory.

- Deliver resolved home-access facts directly on every engine attempt, including resumed threads
  that retain stale isolation claims. The guide and prompt share one note; injected environment
  credentials are described as usable with masked listings and redacted output.

- Correct the operating guide's unconditional denial of host access in Full-access channels.
  Generated guidance now reports the resolved operator-home grant and global switch, while
  preserving the default container boundary, channel-wide read scope and admin-author tool bypass.

- Supply the running assistant with its current engine, configured model/effort and session
  state on every attempt, so model-identity answers can use the same configured selection as
  the footer. Recompute after retries, recovery and fallback; never infer a provider model
  from an alias or an unexposed harness default.

## 0.6.0-rc.2 — 2026-09-08 (superseded draft)

Follow-up candidate for the installer findings from disposable Linux acceptance. Full live QA
remains deferred; stable promotion is not approved.

- Provision rootless images with a clean service-account environment and from the installed
  application directory, so operator storage settings and an inaccessible invocation folder
  cannot break a dedicated-account installation.
- Export the release image with pipeline failure propagation and verify gzip integrity before
  generating its checksums and attestations.
- Recognize exact reviewed public vendor fixtures during release-artifact scanning, including
  complete self-test/development keys and compiler-adjacent constants. Unknown values still fail,
  and repository files and Git history receive no exceptions.
- Add disposable Linux installation, encrypted backup/restore, real updater rollback and actual
  OS reboot checks; authenticated engine and chat acceptance remains a separate live gate.

## 0.6.0-rc.1 — 2026-09-08 (superseded draft)

Candidate source and build evidence for review. The GitHub Release remains a draft; the planned
full live QA campaign is pending. This is not approval for stable-release promotion.

- Add a manager/admin-only Access page to Slack channel settings for base mode (including Admin), Auto, Lean,
  network, use/manage policy, and named guest/manager lists. Recheck live membership and current
  roles on save; immediately acknowledge submissions while validation runs. Admin-author-only
  engine bypass and existing ordinary-tab access remain unchanged.

- Channels: use Read-only, Worker, and Admin as the three base modes, with independent Auto and
  Lean side toggles in channel, DM, and template editors. Slack Settings can now select Admin
  for authorized admins. Admin gives other members Worker plus their selected options; Auto
  approves tools for both roles, while Lean applies only to non-admins in an Admin channel.
  Existing Full access records now get the promised Worker fallback.

- Repository cleanup: remove unused Gemini/Hermes instruction aliases and the superseded working
  audit. Keep canonical agent instructions, project records and active release acceptance gates.

- Settings: replace the Testing with AI checkbox list with a compact searchable user selector,
  removable selection chips, keyboard navigation and a bounded results list that fits narrow screens.

- Settings: add **Testing with AI**, an opt-in Slack user list for supplemental approval and
  busy-thread browser links. Empty by default; both auto and always link modes respect the list,
  including for admins. Native buttons and non-native approval surfaces keep their behavior.
- Users: show enabled personal skill counts in the table and widen the editor to 640px,
  with taller skill lists and a stacked layout on smaller screens.

- Skills: restore Source and Category catalog filters alongside governance filters. Sources now
  use clickable cards opening a searchable skill list with persistent Enabled, organization-wide
  Discoverable and Mandatory switches, including disabled skills. Source configuration is grouped
  in collapsible settings.

- Dependency compatibility: update mcp-remote to 0.8.3 in both daemon and image, Slack Bolt to
  5.1.0 and Zod to 4.5.4. Keep Composio 0.14.0 for the supported Node 22.13 floor. Nightly
  pinned engine probes now read the actual image manifest, preventing version drift.
- Public project policy: license v1.4 uses Cluj-Napoca venue; trademark registration is deferred;
  direct requests use contact@makeitfuture.com and contracted support requires an active
  Makeitfuture or approved-partner agreement. Existing published releases retain their terms.
- Scheduler restart recovery checks due work immediately and persists its cursor and cron-minute
  claims. A restart spanning the due minute now catches up within a five-minute window without
  replaying claimed work, backfilling before creation/re-enable/cron edits, or rerunning uncertain
  engine effects. Queued tasks resume, saved results redeliver, short transport outages defer
  unclaimed recurring work, and scheduled failure notifications show a sentence instead of JSON.
  Reminder claims remain at-most-once across an ambiguous remote-post crash boundary.
- Keep mount rebuild waits visible and cancellable until active occupants finish, then continue
  automatically; retain preparatory leases through rebuilds and avoid concurrent waiter deadlocks.
- Recover the narrow unsupported Codex list-turns resume response, prevent automatic continuation
  after ambiguous Claude hard kills, and retain structured exit/signal/runtime diagnostics.
- Recognize natural-language loop Stop, cancel loops before Slack delivery waits, record per-turn
  Stop outcomes, and release stream cleanup after a bounded grace while preserving partial text.
- Render numeric progress counts in replaceable titles and normalize secondary provider failures.
- Codex now receives usable personal skill instructions through a per-turn catalog alongside
  native shared skills. Ephemeral files include references, remain outside shared project skills,
  and are cleaned up after the run. Auth/session homes stay unchanged; missing selected personal
  grants fail visibly. Personal catalog delivery does not register native slash commands.

- Codex reads child identities and token accounting inside the channel runtime, including resumed
  turn baselines. Rootless HOME volumes no longer need to be readable by the daemon. Named child
  rows and elapsed/token totals use the same reducer without new mounts or an image rebuild;
  inspection failures are visible instead of silently reporting an empty child list.

- A thread whose first message died before its engine ever started no longer stays stuck on
  that engine. The session row is minted, with its harness stamp, the moment a new thread is
  resolved; a turn that then failed closed on a pre-spawn gate (a missing Claude login, a runtime
  that could not come up) left the stamp behind, so every later message in that thread "continued
  on" a harness that never produced a session — and failed the same way even after the channel had
  moved to Codex (live, 2026-09-05, a fresh gateway with only a Codex sign-in). A row minted by the
  failed turn itself is now dropped (deleted, not tombstoned — the next message is a true first turn
  again, resolved from the channel default); an existing thread's session is never touched, and a
  per-thread harness pin is a separate store and still wins.
- Admin UI: Automations rows use fixed timing and last-run columns so the titles line up down a
  card.
- Admin UI: the Pending approvals rows wrap the command being approved (monospace, a few lines)
  instead of running it underneath the Approve/Deny buttons; the Automations search box uses the
  same styled search component as the Users page, with a clear button and Escape to clear.
- A model the provider refuses no longer answers as a different model in silence, and never
  answers in JSON. Two halves of the same live failure (a channel whose model id did not exist):
  the gateway did substitute its default and logged the substitution, but the ⚠️ note was only
  prepended to the finished reply text — and a natively streamed Slack answer is written from the
  live stream, so the thread never mentioned that a different model had answered. The note is now
  announced to the delivery layer before the retry spawns, so it leads the streamed answer, on both
  the channel's own harness and a cross-engine fallback whose own model is refused; it is still
  carried on the reply text for surfaces that have no stream, and delivered exactly once either
  way. On the Codex side the same misconfiguration dead-ended instead: that CLI reports some
  provider refusals by handing back the whole HTTP response body as its error message, which the
  classifier — reading status and error type from the event, not from the document inside it — saw
  as an unclassifiable failure, so the turn failed after minutes with the raw JSON posted in the
  thread. The runner now unwraps that body before classifying (same fallback, same visible note),
  and any failure that still reaches the thread is rendered as a sentence — the provider's own
  words, never a document — with a model rejection naming the model and the remedy (`/model`, or
  the admin UI).
- Loop guidance: the schedule tool's minimum-interval refusal now points at the thread's native
  loop pacing for short repeats, the loops reference says a sub-floor repeat is never a background
  agent or an in-turn sleep, and a loop's stop reply must state the iterations run and the pending
  tick dropped.
- Full-access channels have their shell back. The admin-run settings file is the one an admin
  author's escalated turn actually loads, and it was derived by copying the shared file and
  removing a single key — so it inherited read mode's "every Bash command asks for approval" rule
  while the same turn spawned with the permission bypass and therefore had nowhere to send an
  approval to. Claude Code still evaluated the rule: a bare `pwd` came back denied, a command with
  a variable in it was refused outright, and the turn announced that the shell was not actually
  granted and continued read-only. Because the Full-access preset turns on admin mode alone (it
  never sets "allow shell"), that hit every channel using the preset as shipped. The admin variant
  now grants the shell tools outright and carries no ask rule, and it is generated by the same
  function as every other variant instead of being patched after the fact. Nothing widens: the file
  is only ever handed to an admin author in an admin-mode channel, whose turn already bypasses
  permission prompts. The shared file of the same channel is untouched, so a non-admin author there
  still gets an approval card for every command.

- `create_schedule` now tells the model that `notify` and `delivery` are opt-in: a plain "remind
  me" keeps the defaults (@channel ping, result threaded under the Running announcement). One
  engine had been choosing `delivery:'channel'` + `notify:'none'` unprompted, so the scheduled
  result landed top-level with no thread and no ping.
- A finished answer is never held back by Slack's temporary status line. The assistant-status
  writes used to queue without bound on one serial chain, and because each write sleeps its own
  retry-after while the workspace is rate-limited, the terminal clear ended up behind a backlog
  thousands of calls deep — and finalize waited for it BEFORE posting the reply, so turns that had
  finished were delivered tens of minutes later or not at all. The status queue now keeps one write
  in flight and one pending slot holding the LATEST phase (a superseded phrase is dropped, never
  sent late), and delivery waits at most a few seconds for the clear before going ahead; the clear
  still runs afterwards.
- A Slack-ended answer stream no longer costs the rest of the reply. When Slack completes a
  message's stream server-side (a window blown by rate limiting, or its undocumented age cap), the
  first refused append used to abandon the answer: every later delta was dropped and the reply was
  left ending mid-word, with no footer, under a red "Something went wrong". The answer now gets the
  same republish the progress card already had — a fresh stream carrying the complete compiled
  answer, the footer on the surviving message, and the stranded copy removed only once the
  replacement is durable. A failed finalization still ends with exactly one complete, footered
  answer.
- Every run that injects Composio now says WHICH identities it received, in the prompt itself: one
  line naming `composio-user` and/or `composio-agent`, prepended beside the fresh-session memory
  catalog and the caller's provenance note. With both present it restates the ask-first stop ("which
  account?"); with only the shared one it says a request phrased for the requester cannot be served
  there. The rule already lived in the managed instructions block, but the block is a shared file
  and could not name a per-author fact — one harness answered a bare "check the calendar" from the
  shared identity and posted someone else's week into the channel. A channel with no Composio gets
  no line, and forging the line in replayed thread text is defanged like the other framing markers.

- Codex subagents get their own progress-card rows again. `codex exec --json` never puts a child's
  identity on stdout — a turn that spawned two subagents sent one anonymous coordination item and
  nothing else — so the card showed a single generic `wait_agent` row where Claude showed a row per
  child. The Codex runner now reads each child's own session record for its name, opens a row while
  the children work, and closes each row with the child's elapsed time and token spend.
- The "🛑 Stopped." card's resume command now names the harness the stopped thread was actually
  running on, resolved per thread (per-thread override, then the engine that started the thread's
  session, then the channel's engine, then the gateway default). A session belongs to one harness,
  so a thread running the non-default one used to be handed a resume line the other CLI rejects.
  `/resume` and the `/compact` passthrough check use the same shared resolver.

- Addressed the release audit: isolated runtime credentials and daemon metadata, tightened SDK/API
  authorization and admin reauthentication, serialized memory saves, and separated interrupted
  execution from result-delivery recovery. Google Chat intake is durable and bounded; non-Slack
  automation no longer requires Slack connectivity.
- Composio SDK is now **Enterprise-only, Beta**. Google Chat and Microsoft Teams are **Beta**.
- Runtime hardening: editor leases live in daemon-owned state, container bind sources reject
  symlinked path components, shell background jobs no longer inherit engine service credentials,
  and service credentials are redacted from replies and job output. The Claude login relay and
  the shared Codex sign-in mount are unchanged.
- License 1.3 clarifies no-key/free-key use of unchanged bundled EE enforcement and authorized
  redistribution. Provider agreements and legal review remain separate release requirements.
- Patched transitive qs, corrected fresh-service provisioning, and expanded release history scans,
  built-image inventory/model hashes and signed artifact evidence. Public instructions no longer
  require private contributor accounts; unused generic skill/UI scaffolding was removed.


- Automations are searchable by conversation/person or automation content, resolve DM display
  names, and describe common schedules in plain language. The enlarged editor now updates timing,
  title, notifications, delivery, state, and prompt atomically, including a new direct-to-channel
  task delivery alongside per-run and per-day threads.
- A progress card whose Slack stream Slack itself ends — an append delayed past its window by
  rate limiting, or an age cap the local rollover clock did not beat — is republished into a fresh
  stream instead of being abandoned. Slack renders an abandoned stream as a bare "Something went
  wrong", so a turn that recovered from a failed tool call and answered correctly was left with a
  red error banner sitting above its answer for the life of the thread. The replacement carries the
  whole toolbox (warning rows included), is made durable before the stranded copy is deleted, and
  the terminal seal recovers the same way. A failed tool row is still only a row label; `error`
  remains reserved for a stage the agent itself declares failed.

## [0.5.0] — first public release (2026-09-06)

> **Versioning.** 0.5.0 is the first published version of ChannelGate; the repository became public
> on 2026-09-06. The internal iteration labels used below the first public entry (the container
> runtime work labelled "v0.8", and the June 2026 "v1.0.0 (foundation)" milestone) were names for
> private milestones, never publications — the public version series starts here. Everything under
> this heading is what 0.5.0 contains, accumulated since the foundation.

### Highlights
- Container-per-channel runtime (rootless Podman, Linux + systemd only) as the sole confinement
  boundary, with a per-channel HOME volume, image-shipped toolchain and durable channel state.
- Claude Code and OpenAI Codex as interchangeable harnesses with per-thread choice, transient
  failover, warm sessions and the operator's own login relayed into every run.
- Slack in full (threads, streaming progress, approvals as buttons and as links, native charts,
  Lists, file explorer and editor, attachments to 500 MB), with Microsoft Teams and Google Chat
  transports behind the same capability-declared platform layer.
- Skills platform: local catalog, channel and personal tiers, templates followed live, Git and
  folder sources with review, publishing, a catalog MCP endpoint and peer-gateway sync.
- Uncapped channel memory with on-demand retrieval, schedules, background jobs, follow-ups,
  video understanding, VS Code attach, and an admin UI for all of it.
- Licensing: free tier with limits, license keys issued by the platform at channelgate.dev,
  Ed25519-signed entitlements with a 14-day offline grace, and privacy-bounded usage reports.


### Added
- **Approvals as links, so every chat surface can answer one.** Native buttons are Slack's
  primitive: Teams and Google Chat have none the gateway drives, and automation cannot click
  anything at all. Every approval card (permission, control-plane, durable background-shell) and
  every busy-thread card is now ALSO minted as short-lived, single-use, HMAC-signed URLs — one per
  action the recipient may actually take — and delivered **privately to the person who raised the
  request**: a Slack ephemeral in the same thread, a DM on a surface with no ephemeral primitive,
  never the shared thread (a link is a bearer credential). `GET /approve/<token>` renders a
  confirmation page and changes nothing, because Slack, Teams and corporate proxies prefetch and
  unfurl links; `POST` — the page's single Confirm button — resolves the request through the same
  `applyApprovalDecision` / `applyBusyThreadChoice` the buttons and the admin API use, so scope
  semantics, the durable compare-and-swap, the waiting MCP call and the card update in the thread
  are identical to a click. The waiting agent reads `decided_by: "link"`. The signature covers id +
  action + scope + expiry (a *Deny* link cannot be edited into an *Approve forever* one), the nonce
  is spent by one atomic UPDATE (a link works exactly once), deciding a card retires its other
  links, and the requester's own authority is re-checked on every POST — so an admin-tier sign-off
  is handed a Deny link and no Approve link. Unknown/used/expired answer 404/410 with a page that
  reveals nothing about any other request, bad tokens get per-IP backoff, and every response is
  `no-store` + `noindex`. New setting Settings → Connection → **Approval links**: `auto` (default —
  where there are no native buttons, plus Slack once a public URL is set), `always`, `off`. Every
  link decision logs `approval_resolved_by_link` (ids, decision, scope — never a value). Slack's
  buttons are unchanged.
- **Approvals can be resolved from the admin UI and over HTTP, not only by a chat click.** A
  pending approval used to be answerable only by clicking its card in a real Slack client, which
  blocked every automated and QA path that has to get past a permission prompt, a control-plane
  sign-off or a durable background-shell request. `GET /api/approvals` now lists what is waiting
  (conversation, requester, tool, a clipped command/plan preview, age, expiry — no values),
  `POST /api/approvals/:id` takes `{ decision: "approve" | "deny", scope?: "once" | "thread" |
  "forever" }`, and `POST /api/approvals/thread-choice/:id` takes `{ choice: "steer" | "queue" |
  "cancel" }` for a busy-thread card. The decision half of the button handler was factored into one
  shared applier both callers use, so scope semantics, the durable compare-and-swap, the waiting MCP
  call, the requester binding and the in-thread card update are identical either way. Unknown or
  expired is 404, already decided is 409, and every resolution logs
  `approval_resolved_by_admin` with the principal and decision (never the command). Overview shows
  the same queue with Approve/Deny buttons. Admin session only — the run-API key cannot reach it.
- **Full-access channels can see the whole gateway home.** A new gateway-wide switch in Settings →
  Container runtime (`containerFullAccessHome`, off by default). While it is on, every channel in
  Full access gets the gateway user's whole home directory bind-mounted read-write at its identical
  path inside its container — every channel's work folder and memory, every repository under that
  home, the gateway root with its logs, metadata and credential stores — with only the container
  engine's own storage masked out (a write into a running container's layers would corrupt it;
  the mask is a `notmpcopyup` tmpfs — podman's default would copy the whole store into it).
  That is an overseer channel: one agent that can see every other agent and every repo, without
  leaving the container. Until 2026-09-02 admin channels ran on the host, "honestly unconfined";
  containers-only (2026-09-03) confined them to their own work folder; this restores "admin sees
  everything" as an explicit operator choice. It is a boolean, never a path; it is part of the
  container's create-time fingerprint (recreate at the next turn, HOME volume intact); no MCP tool
  can flip it; and it is per channel — every admitted author can read the home through the file
  tools, only an admin author's turn writes with the bypass tools. Claude's admin-run settings
  variant lists the home in `permissions.additionalDirectories`, derived from the resolved mount so
  the file can never name a path the container does not have; Codex admin turns already bypass
  their sandbox. Other Linux users' homes stay unreadable (no `sudo` in the image) and system
  directories are the image's own.
- **Deterministic personal/shared Composio discovery.** Both bundled skills now define
  `composio-user` as the active requester's identity and `composio-agent` as the shared agent
  identity, select them by pronoun or connection alias, ask when an app is connected to both,
  recognize underscore-normalized MCP tool prefixes, and verify connection status before reporting
  an app unavailable—without silent fallback or initiating a connection during inventory.
- **Source-specific Skills Git credentials.** GitHub catalog sources now use their own optional
  write-only token, while publishing has a separate write-only token and follows `main`. The Add
  source dialog offers only GitHub or Other ChannelGate, reveals type-specific fields, and takes a
  `/tree/main/<path>` URL instead of separate branch/subfolder controls.
- **Usage-led skill governance.** Skills now opens on the top 20 skills used in the last 30 days,
  Templates is second, usage displays one harness-neutral total, and Catalog defaults to usage
  order with category/source filters plus source-aware description search. Per-skill Enabled,
  Discoverable, and Mandatory controls govern source imports; mandatory skills load everywhere.
  Templates contain explicit skills only, agents can search by source and admins can change the
  governance flags through `set_skill_governance`, and Overview charts the top ten skills.
- **Skill repository sections.** The skills repository is one shared library plus one folder per
  channel (`channels/<channel id>/`); a skill in a channel's section is granted to that channel
  automatically. New skills go to the library by default; `create_skill` takes `scope: "channel"`
  for customer-specific ones (the agent asks first), and `set_skill_scope`, the Skills view's
  *Section* control or the admin API move a skill either way — files move in the repository, and a
  promoted skill stays with its former channel as an explicit grant. `.` as the publish folder
  means the repository root.
- **The bundled ChannelGate skill now matches the product.** Its small entrypoint routes to focused
  references for containers/security, write-only secrets and durable CLI/device logins,
  Claude/Codex credentials, MCP identities and the local skill platform, catalog-first channel
  memory, conversation operations, and manual folder/headless configuration. Package validation
  guards frontmatter and progressive-disclosure links. Memory search/read registration also keeps
  the gateway text-response adapter in scope, fixing the live `text is not defined` failure.
- **Video understanding is part of the main gateway skill.** `gateway-usage` now ships the complete
  synchronized visual/audio workflow, sampling and dependency guidance, and local analyzer script
  to every conversation. The former standalone catalog skill is excluded and removed from durable
  grants at boot, while stale gateway-managed copies are pruned on the channel's next turn.
- **Live Slack progress no longer splits the answer.** Native task/tool/thinking rows stream in a
  dedicated first message, while the Markdown answer streams contiguously in a separate message
  beneath it. Both streams retain their independent long-run rollover and terminal/fallback
  handling; text-only turns still remain a single answer message.
- **Uncapped channel memory with on-demand local recall.** Markdown remains canonical, fresh
  sessions receive only a compact catalog, and new channel-scoped search/read tools use a derived
  SQLite FTS5 index. The former 8,000-character write ceiling and prompt-body injection are gone.
- **Conversation Settings now follows the operator workflow.** Access emphasizes the three normal
  modes and separates Full access/Lean; Tools has Connections, MCP servers, Environment tokens,
  and Skills categories; inherited guest access is visible; enabled skills sort first.
- **The Skills admin workflow is organized around the operator's task.** Sources use an Add source
  modal; synchronization/publishing and MCP access have separate tabs; templates have a searchable
  selection editor; and Usage has searchable By skill / By channel views, compact bars, detection
  provenance, and plain-language context-warning explanations.
- **Organization-wide local video analysis.** The shared conversation-container image now includes
  `ffmpeg`/`ffprobe`, pinned OpenCV and faster-whisper, plus a pre-cached Whisper `small` model, so
  the built-in `gateway-usage` video workflow works without per-channel installs or first-use downloads (image
  spec 1.2.0).
- **`slack_download_file` — an agent can fetch a file shared earlier in this channel.** The pre-run
  downloader only ever delivered the files on the triggering message, so a recording posted on a
  thread's first message was unreachable from a later "try again" reply and the bot could only ask
  for a re-upload. The new gateway tool fetches a file by id (from `slack_channel_history` /
  `slack_thread_replies` metadata or a pasted Slack link) with the bot token into the current
  thread's `uploads/` folder and returns the local path — fail-closed to files Slack reports as
  shared in THIS channel, the same 500 MB cap and streaming writer, a file already in the folder
  reused. Alongside it, a thread ROOT's attachment is carried into a later reply automatically and
  downloaded while its bytes are still missing from the folder (never re-attempted when its
  declared size is over the cap — that refusal was already reported at the root).
- **Inbound attachments up to 500 MB, streamed to disk.** A Slack, Google Chat, Teams or Run API
  (`fileUrl`) attachment may now be up to 500 MB (was 30 MB, or 25 MB for the Run API); the one
  shared cap lives in `src/util/bounded-bytes.js`. The bytes no longer pass through the daemon's
  memory: every sink streams the body straight into the channel's `uploads/` folder through an
  exclusive no-follow temp file with the running total checked per chunk, and renames it into
  place only when complete. A refusal names the actual size against the limit (`263.4 MB exceeds
  the 500 MB attachment limit`) instead of `too large`; a large Slack download announces itself
  in the assistant status before the run starts.
- **The installer builds the channel image.** `npm run setup` now runs `npm run build:image` after
  the dependencies and the Whisper step, so a fresh gateway has the whole shared toolchain
  (engine CLIs, `ffmpeg`, OpenCV, `faster-whisper` + model) before its first message instead of
  failing the first run closed. `--skip-image` / `CG_BUILD_IMAGE=no` defers it; a failed build is
  reported with the manual remedy and never aborts the install.
- **Skill templates are followed live, and edited in Settings.** A conversation is assigned a
  template (Conversations → Tools → *Skill template*, the Skills view, `set_channel_skill_template`,
  or a DM template) and gets the template's current skills plus whatever is added to the
  conversation itself; editing the template under Settings → Access Templates → *Skill templates*
  (a catalog checklist plus categories) reaches every conversation that follows it. Replaces the
  one-time copy of the day before.
- **Skills platform, round two: Skills Manager migrated in, Git publishing, an MCP endpoint of its
  own, peer gateways.** Skills authored or approved in chat are pushed to a configured GitHub
  repository (one commit per file) and adopted by the matching source; a GitHub push webhook
  triggers a debounced sync; `POST /mcp/skills` serves the catalog to laptop Claude Code, Codex and
  any MCP client with scoped, revocable access tokens (the `library_*` tool names kept); a source
  of kind `gateway` lets a second gateway follow another's library; personal (author-only) skills,
  self-service personal grants (`add_my_skills`), feedback proposals, `delete_skill`, organization-
  tier and source administration from chat, compatibility notes, and
  `scripts/migrate-skills-manager.mjs`, which moves a deployment's Skills Manager repositories,
  favorites, team favorites, exclusions and personal skills into the catalog.
- **Skills platform (Core): the gateway owns its skill library.** A local catalog in the gateway
  database stores every skill a conversation can be granted as immutable, content-hashed revisions
  of the exact bytes of every file (`SKILL.md` included), with explicit ownership per slug
  (bundled / host folder / git source / local), tombstones instead of deletes, pins for rollback,
  and a review queue. Conversations get token-free skill profiles: the existing organization →
  conversation → user grants resolve against the catalog with `requires:` dependencies, a context
  cost estimate, and real files materialized write-on-change (Claude via its plugin, Codex via
  `.agents/skills`) — the Skills Manager stub and its mid-turn fetch are no longer needed for
  catalog skills. **GitHub sources** (Skills Manager's tarball sync ported and hardened: branch
  names with `/` resolve correctly, review vs auto mode, commit pins, last-good state on failure)
  and host folders feed the catalog; **templates** (Development / Sales / Marketing / Management,
  editable) apply a snapshot of skills to a conversation; **chat verbs** cover listing, granting,
  templates, `create_skill`, `update_skill`, proposals with admin approval (an approved change to a
  source-owned skill becomes a pinned local override), usage reports and source sync; **usage
  telemetry** records exact (Claude `Skill` tool) and inferred (Codex `SKILL.md` read) signals and
  lists never-used grants; the admin UI gains a **Skills** view (catalog, review, sources,
  templates, usage). `src/gateway/skills/`, `src/mcp/tools/skills.js`, `src/web/routes/skills.js`,
  `public/admin-skills.js`, migration 14, `docs/SKILLS.md`, `gateway-usage` → `references/skills.md`.

### Removed
- **The Skills Manager runtime integration.** Skills now come from the gateway's own catalog as
  files, so the `makeitfuture-skills` MCP injection, the organization/channel/user Skills Manager
  tokens (with their tools, routes, admin UI fields and secret readers), the favorites stubs and
  the App Home favorites fetch are gone. Stub folders left in older channel folders are pruned on
  the next message.

### Changed
- **Skill exclusions stick.** A skill an admin removes from the catalog (the Skills view,
  `set_skill_excluded`, a Skills Manager exclusion carried over by the migration) now stays out when
  its source delivers it again; before, the next sync silently restored it. Only a skill its source
  dropped still comes back on its own. Restore brings an excluded skill back on its newest revision.
- **Production license verification is live by default.** The gateway now ships the Ed25519 public
  key published by the ChannelGate licensing platform and uses `https://channelgate.dev` as
  its default platform URL. Fresh installs can verify platform-issued keys without an environment
  override; `CHANNELGATE_LICENSE_PUBLIC_KEY` remains available for staging and coordinated rotation.
- **Small text files now offer both editing surfaces.** When a Public URL is configured, eligible
  files up to 3,000 characters retain the native Slack *Edit* popup alongside *Edit in browser*;
  larger eligible files remain browser-only. Slack does not expose a modal-size setting, so the
  browser editor remains the larger workspace.

### Security
- **The approval-link and admin-login backoffs count the real client, not the tunnel in front of
  it.** The daemon binds `127.0.0.1` and is reached from outside through cloudflared or a reverse
  proxy on the same host, so every public caller arrives on a LOOPBACK socket — and both per-IP
  backoffs keyed on that address, which made them one bucket for the entire internet. A handful of
  bad approval tokens from anywhere put every legitimate approval link into 429 (verified live: a
  429 raised through the public URL also refused a link opened from the machine itself), and the
  same shape let one stranger's failed password guesses lock the admin out of the login form —
  exactly the outcome the backoff exists to prevent. Both limiters now key on the FORWARDED client
  through one shared helper: `CF-Connecting-IP` (which the tunnel overwrites, so it cannot be
  prepended to), then the first hop of `X-Forwarded-For`, honoured **only when the socket itself is
  loopback** — from a non-loopback socket those headers are whatever the client typed and are
  ignored, unless the operator declares a trusted proxy elsewhere on the network with
  `CG_TRUST_PROXY` — and only when the value parses as an address, so a header can neither pick a
  bucket for someone else nor fill the limiter's map. Express's app-wide `trust proxy` was
  deliberately not used: it would also re-point `req.secure` / `req.protocol` / `req.hostname` at
  client-supplied headers, which the DNS-rebinding Host/Origin guard and the session cookie's
  `Secure` flag read for themselves on purpose, and it knows nothing about `CF-Connecting-IP`. New
  runbook section in `docs/OPERATIONS.md` → *Reverse proxies and tunnels*.
- **"My inbox" is never answered from the shared Composio identity.** A requester with no
  personal Composio token asked, in their own words, for their own mailbox. The run had only the
  shared agent identity (`composio-agent`) — which holds OTHER people's connected accounts — used it
  without saying so, and reported a third person's email address and recent subject lines as the
  requester's. Ambiguity was already a hard stop; substitution was not, because the rule against it
  lived only in the `gateway-usage` skill body, which one harness never opened (the other refused
  correctly). The always-injected managed block now carries it as a hard rule: a request phrased for
  the person asking ("my inbox", "my calendar", their own name) is served ONLY by `composio-user`;
  when `composio-user` is absent from the run or has no connection for that app, the answer is to
  say so and stop — never a read of the shared identity, "not even to check" — and the mirror holds
  too ("your X" never touches the requester's identity). The block stays inside its 4 KB budget.
- **Channel policy changes are audited, and a refused secret reveal leaves a trace.** Two gaps in
  the audit trail, both confirmed live. (1) A channel's meta record IS its security posture, and
  changing it wrote nothing: turning *Allow network* off, repointing the working folder and
  switching a conversation to Full access through `PUT /api/channels/:channelId/meta` all persisted
  with zero rows in `events` — only the per-channel environment secrets were audited — and the chat
  twins (`set_channel_admin_mode`, `set_channel_network`, `set_channel_bash`, `set_channel_auto_mode`,
  `set_channel_workdir`, `set_channel_drive_folder`, the MCP allowlist tools, the typed `/mode`
  command and the `/model` runtime picker) wrote nothing either. Every one of them now emits a
  single `channel_meta_changed` event naming the conversation, the principal (`admin-ui` for the
  admin UI's one shared password, the chat author's own id for anything typed or clicked in Slack)
  and the POLICY keys that actually moved, with their before/after values. The diff is one helper
  (`src/config/channel-audit.js` → `policyDiff`) shared by every surface, over a curated allowlist —
  so a token, a per-channel environment value or any other non-policy field can never reach an audit
  row, an unchanged key writes nothing, and a save that touches no policy key (a nudge toggle, a
  re-submitted form, a token rotation) writes no event at all. Skill grants made from chat now write
  the same `skill_granted` / `skill_revoked` / `skill_template_assigned` rows the admin UI already
  did. (2) `POST /api/secrets/reveal` answered 400 for any field off the reveal allowlist BEFORE it
  logged anything, so someone holding a stolen session could sweep the endpoint for revealable field
  names — probing `adminPassword`, `__proto__`, every config key they could think of — and leave the
  audit completely empty; only a wrong password logged (`secret_reveal_denied`). A refusal now logs
  `secret_reveal_rejected` with the requested scope/field/id NAMES (clipped, never a value) before
  the 400. All three outcomes of that endpoint — granted, wrong password, refused field — now also
  name the admin principal (`admin-ui`, the same spelling the skills audit has always written; the
  UI's sessions carry no personal identity); they used to be written with an empty author, so an
  audit row read as if nobody had asked for the secret. The revealed value is still never logged.
- **The admin UI shows the events trail.** `GET /api/audit/events` existed but nothing rendered it,
  so every audit row above was invisible to an operator. **Activity** now carries an *Admin &
  security events* table under the run history — time, event, conversation, who, and what changed
  (for a policy change: `key: before → after`) — defaulting to the admin/security kinds with a
  toggle for the full feed and 25-row pagination. An unrecognized kind still renders, with its raw
  name opened up, so a newly added event is readable the day it ships.
- **A retired integration's token is no longer served in cleartext by the admin API.**
  `GET /api/channels` masked the Composio, Toolbox and Make toolbox secrets by name and then spread
  the rest of each channel's stored record into the response. `skillsToken` — the Skills Manager MCP
  token, dead since the local skills catalog replaced that integration — was in neither set: no code
  read it, so no masker named it, and every channel whose stored meta still carried one handed the
  full value to anyone who could reach the admin API. **Operators should rotate any Skills Manager
  token that was ever stored on this deployment**, in the issuing system; the gateway itself no
  longer uses it, so nothing needs re-entering afterwards. Three changes, because masking alone was
  what failed: every channel read (the channel list, the DM list and the save response) now goes
  through the ONE masker instead of three drifted copies of it — which also closes the DM listing's
  unmasked Make toolbox key; the dead field is stripped from every record on the way into the store
  and on the legacy JSON import; and a schema migration deletes it from the channel and user records
  that already hold one, so the value stops existing rather than merely stopping being displayed.
  The users listing was never affected — it is built from an explicit allowlist, which is now the
  documented reason it is written that way. Retiring an integration means adding its field to
  `src/config/dead-fields.js` in the same change.

### Fixed
- **A busy-thread approval link names the conversation, in the page and in the audit row.** An
  approval card is minted with its conversation slug, but a busy-thread card is built from a raw
  chat event and carries only a channel id — so the *Conversation* row on its confirmation page
  read `C0123456789`, a string the person deciding has never seen, and every
  `approval_resolved_by_link` row for a steer/queue/cancel decision was written with an empty
  `slug`, which is the field the other approval events are queryable by. The slug is now resolved
  from the channels index (the same place the admin approvals list reads it) once per request, in
  the shared resolution both verbs use, so the page and the audit row always agree.
- **A shell turn that reads two skills in one command now records both.** Codex has no Skill tool:
  a skill is "used" when the run reads its `SKILL.md`, and the whole shell line arrives as one tool
  event. The matcher stopped at the FIRST `…/skills/<slug>/SKILL.md` in that line, so the routine
  shape `sed -n '1,240p' …/gateway-usage/SKILL.md && sed -n '1,320p' …/<granted>/SKILL.md` recorded
  the always-on guide and silently dropped the granted skill the turn was about — two identical
  runs of the same skill, one row. Every match in the text is now recorded (deduped per run), and
  the path pattern accepts a read through either skills directory (`.claude/skills`, the
  `.agents/skills` symlink Codex follows), absolute or relative, quoted, `~`-relative, or anywhere
  inside a compound command, while still refusing look-alikes such as `myskills/…`.
- **The Usage panel explains how it counts.** The report has always carried the notes that make its
  numbers readable — exact (Claude's Skill tool fired) versus inferred (a shell read of `SKILL.md`,
  best effort), and that capture is not retroactive — and the admin UI dropped them on the floor, so
  a total with no context looked like a measurement rather than a lower bound. They now render as a
  help line under the Usage header. One total per skill is unchanged.
- **An over-the-cap warning reaches the person who caused it.** Granting a skill resolves the
  conversation's whole always-on profile, warnings included ("always-on skill descriptions cost
  about N tokens per turn (soft cap M)", a skill still awaiting review, a missing dependency) — and
  both grant paths computed them and threw them away. Whoever pushed a conversation over the cap was
  the one person who never heard about it; the warning surfaced only later, in the admin Usage
  panel, to somebody else. `POST /api/skills/profile/:channel/grant` now answers with `warnings` and
  `contextTokens` (resolved over the conversation's whole durable tier: organization + template +
  its own grants) and the admin UI appends them to the grant confirmation; `add_channel_skills`
  appends them to its chat reply and reports the same durable-tier cost it warns against.
- **The Container runtime card describes the runtime the gateway actually has.** Its copy still
  offered containers as an alternative to "the daemon's host sandbox" and promised that "admin-mode
  channels always stay on the host" — both untrue since the containers-only change: there is no host
  sandbox, and an admin-mode channel runs in its own container with the permission bypass applied
  inside it.
- **The template skill search filters again, and the Add-source dialog shows one kind of field.**
  Both hide elements by setting the `hidden` property, and the admin stylesheet was quietly
  overriding it: an author `display` declaration beats the user-agent sheet's
  `[hidden] { display: none }` whatever its specificity, so `.skills-picker-row { display: flex }`
  and `.field { display: block }` kept every row and every field on screen. Typing in Skills →
  Templates' skill search filtered nothing at all, and choosing GitHub or Other ChannelGate in the
  Add source dialog left both kinds' fields visible at once. Both classes now carry a `[hidden]`
  companion rule.
- **A skill pinned to an older revision describes THAT revision.** The `skills` row's frontmatter
  columns (name, description, category, tags, requires, version) are a derived index rebuilt from
  the newest ACTIVATED revision, so a rollback — or the pinned override an approved proposal writes
  — kept advertising the newest revision's name and description beside the pinned revision's files,
  in the catalog table, the skill detail, the chat listings and the peer-sync manifest. Every
  catalog read now overlays the pinned revision's own `SKILL.md` frontmatter, exactly as the file
  list already followed the pin; an unpinned skill is returned untouched.
- **A template preview says what the conversation will actually pay in context.** The always-on
  estimate counted only the template's own skills and their dependencies, while the organization
  tier loads in EVERY conversation whatever the template says — with a few dozen mandatory skills
  configured, the number an admin sizes a template against was short by most of the real cost.
  `preview_skill_template`, `set_channel_skill_template` and `GET /api/skills/templates/:slug/preview`
  now report labelled numbers instead of one: what this tier adds, what the organization tier costs,
  and the effective union (dependencies included, a skill in both tiers counted once), measured
  against the configured context soft cap.
- **Saving a channel environment secret no longer claims the conversation card has unsaved edits.**
  The card marks itself dirty on any input or change inside it, and the Environment tokens pane is
  inside that card — so typing a variable name or value, and storing it with its own request, left
  an "Unsaved changes" bar hanging over a card with nothing to save. Controls that save through
  their OWN request (a write-only value must never round-trip through the card's Save) are now
  exempt in all three dirty-trackers: the conversation card, the DM/template card and the Settings
  page. Nothing else about the bar changed.
- **A container whose workspace moved is rebuilt before the next turn, never reused.** A channel's
  work folder was pointed at a subfolder, used for a few turns, then restored and the subfolder
  deleted. The warm container had been created with that subfolder bind-mounted as its workspace;
  the create-time fingerprint mismatched, but the rebuild was DEFERRED as "runs are active" and
  three more turns were exec'd into the container anyway — each dying on `Append system prompt file
  not found: …/CLAUDE.md`, because the directory it was bound to no longer existed. Two things were
  wrong. Containers now carry a second label, `cg.mounts`, covering only the create-time inputs that
  decide what the container can SEE (work dir, clean workspace, artifact dir, HOME volume, every
  bind and mask): when that half of the fingerprint moves, the turn never runs against the old
  mounts — it waits, bounded and announced in the thread, for the runs still inside to finish and
  then rebuilds, or fails with a message naming the pending rebuild. A mismatch that is only about
  behaviour (a rebuilt image, a limit, the network mode) is still deferred to the next idle moment
  exactly as before. And the deferral no longer fires spuriously: the asking turn takes its own
  container lease before the environment is brought up, and that lease was being counted as "a run
  is active inside", so every turn looked busy to itself — a caller now passes its own lease handle
  and the backend asks whether anyone ELSE is inside.
- **Saving Settings no longer reverts what someone else changed.** The Settings page's single Save
  re-submitted the WHOLE form from the snapshot the page had loaded with, so any value written
  after that load — by a second admin, by the skills sync, by a license write, by the first-boot
  password upgrade — was silently reverted by an unrelated save minutes later (a restored
  `channelTemplate.effort` lost to a save of `scheduleMaxPerChannel` is what surfaced it). Save now
  sends only the fields that actually differ from what the page was painted from, and the server
  merges them exactly as it always did — a field nobody touched is not in the request and cannot
  revert anything. On top of that, `/api/settings` carries a `settingsVersion` that a save may echo
  back: if anything wrote settings in between, the save is refused with 409 and NOTHING is written
  (the check runs inside the same lock as the merge, so it cannot be raced), and the refusal
  carries the current settings — the page repaints from them and names the keys that moved, so the
  admin re-applies their change on top instead of over. A caller that sends no version (an older
  UI, a script) is merged in exactly as before. A repaint also clears anything left pending — an
  armed *clear* toggle, a typed password or service-account key — because a pending action captured
  as "already saved" would silently never run.
- **A channel environment variable typed in lower case is the variable you meant.** The admin card
  sent the name exactly as typed and the store rejected anything but `A–Z0–9_`, so `supabase_token`
  was a validation error instead of `SUPABASE_TOKEN`. The name is now upper-cased visibly as it is
  typed (and on blur, and before it is sent), and the store folds case itself, so the Slack modal
  and any API client get the same canonical name — an update of an existing variable rather than a
  refusal or a duplicate. Nothing else is forgiven: a dash, a space or a leading digit is still
  refused (quoting what was typed), and the reserved-name check runs on the folded name, so `path`
  cannot smuggle `PATH` past it.
- **A pre-SQLite upgrade no longer loses every channel's lockdown record and thread→session map.**
  The one-time JSON→SQLite import listed the legacy channel slugs from `channels/`, then read each
  one's `meta.json` / `sessions.json` through the path helpers — which moved with the per-platform
  folder rename and now resolve to `channels/<platform>/<slug>/`. On an authentic legacy tree those
  files are at `channels/<slug>/`, so the import found none of them: it logged `meta=0 sessions=0`
  and completed successfully, and the upgraded install came up with every channel's capability
  settings and every thread's engine session gone. Nothing failed; the data was simply not there.
  It cannot be avoided by migrating the folders first, either — the boot migration reads its channel
  records from the store, which opens the database and runs this import, before it moves anything.
  The legacy paths are now spelled out, with the current layout accepted as a fallback for a
  half-migrated tree; the import stays one-time and still leaves every source file byte-identical.
- **An expired licence stops granting its tier.** A licence whose `expiresAt` had passed was routed
  into the "platform unreachable" grace lane, which keeps the last verified tier for 14 days from
  the last successful check. For an OFFLINE (air-gapped) payload that check is stamped at read time,
  so it always looked freshly verified and the 14-day window never closed: an expired enterprise
  payload kept reporting tier `enterprise` with unlimited conversations indefinitely, and the run
  gate admitted accordingly. Expiry is now resolved before the unreachable lane, as its own `expired`
  state: the no-key limits apply from the moment the licence runs out, no tier is reported, and the
  admin card says on which date it expired. An expiry date is not a network condition — unlike a
  platform outage it is known in advance — so it gets neither the 14-day window nor the month-boundary
  courtesy, exactly like `invalid`/`revoked`. The genuine case those courtesies exist for is
  unchanged: a still-in-date licence that could not be re-checked keeps its tier for 14 days and then
  until the next UTC month boundary. A licence with no end date, or an unreadable one, never expires.
- **A daily-thread schedule starts a fresh session on every fire again.** A scheduled run's session
  key was built from the message its result is threaded under, which is a different message per
  fire only for `standard` delivery. `delivery:"daily-thread"` reuses one anchor for the whole
  server-local day, so the day's second and later fires landed on the same key and RESUMED the
  previous fire's engine session — carrying context between runs the schedule contract explicitly
  promises are independent. The session key is now derived per fire and never from the delivery
  thread; the anchor still groups the day's results exactly as before. Known limitation, unchanged
  and now documented in the code: the scheduler starts only after restart recovery finishes and its
  first tick lands a minute later, so a cron matching a minute that passed during boot is skipped
  until its next match — firing that minute would need a durable per-minute fire record, because
  the in-memory one cannot tell it apart from a minute that already fired before the restart.
- **A Claude run's skill uses now land on the skill they name.** Claude names a plugin-provided
  skill as `<plugin>:<slug>` in its `Skill` tool call, and the usage recorder looked that whole
  string up in the catalog — it matched nothing, so every exact signal Claude produced was stored
  as an off-catalog name with no skill or revision id, and the usage report marked the skill it had
  just fired as not in the catalog. The recorder now strips a leading `<plugin>:` prefix before the
  lookup, so a plugin-qualified use attributes to the catalog skill (and its effective revision)
  exactly like a bare one; a plugin skill the catalog does not know is still recorded, under its
  bare slug so repeats aggregate together.
- **The audit feed's attachment count is what the turn actually received.** `run_start` logged the
  number of files on the Slack event, not the filtered set that reaches the engine, so a reply whose
  only attachment was carried in from the thread root and is already on disk logged `files: 1` while
  nothing was downloaded. It now logs the filtered count and, when the event carried root files at
  all, a `carried` count beside it, so the difference is visible instead of misreported.
- **The guide no longer promises a bare `stop` works in a channel.** `/help`, the `/stop` reply, the
  README/INSTALL notes and the guide's loop and table references all said to "type `stop` in that
  thread"; in a channel the mention gate drops an un-mentioned message before the stop word is ever
  read, so only `@bot stop` (or a 🛑 reaction) stops a channel thread — a bare `stop` works in a DM.
  Every one of those sentences now says which is which. The gate itself is unchanged.
- **A bounded repeat-check is a schedule, not an in-turn poll loop.** The managed block's
  "only the gateway can report back" rule named the durable tools but left "check every 10 minutes,
  6 times" ambiguous, so a run could read an in-turn sleep loop as compliant while the turn is held
  open. The rule now says a finite repeat-check is `create_schedule` (or `run_agent_in_background`
  for a self-contained watcher) and never an in-turn sleep/poll loop, a `Monitor`-style wait, or a
  harness background task — even when the loop would finish inside the turn.
- **The rules a run must never get wrong are now in the context every run receives.** Guidance that
  lived only in the `gateway-usage` skill reached one engine and not the other: the skill body is
  read when the model chooses to open it, and across a retest wave of failing transcripts the string
  `gateway-usage` appeared only in the skills catalog listing while none of the rule text appeared at
  all — the other engine, reading the identical text through the `AGENTS.md` symlink, followed it and
  passed. The cost was not stylistic: a personal calendar read into a shared channel without asking
  whose it was, an "inventory" call that quietly raised a fresh authorization request, remote
  execution run against the requester's own identity unasked, and follow-ups promised on background
  processes that die with the turn and never report. The gateway-managed block at the top of every
  conversation's instruction file — appended to the system prompt of every run, in every mode, clean
  mode included — now carries a compact **Hard rules** section beside this conversation's switches:
  the two Composio identities and the stop that makes an unnamed request a question rather than a
  tool call, that `COMPOSIO_MANAGE_CONNECTIONS` initiates connections for any action (`list`
  included) rather than listing them, and that only the gateway's `run_in_background`,
  `run_agent_in_background` and `create_schedule` can report back after a turn ends. It is
  engine-neutral, applies wherever the named tools exist, and the gateway-owned part of the block
  stays under 4 KB so the always-on prompt weight is read rather than skimmed; the full reasoning,
  tool shapes and examples stay in the skill.
- **A Codex thread keeps its Composio tools on every turn, not just the first.** The second message
  in a Codex thread came back without `composio-user` or `composio-agent` at all — the registry
  showed only the `gateway` family, so Workbench and every connected app vanished mid-conversation
  while the cold turn had them. Neither the argv nor the CLI was at fault: `codex exec resume`
  carries and honours the same `-c mcp_servers.*` overrides a fresh `codex exec` does. Codex simply
  does not BLOCK a turn on MCP startup — it takes whichever servers have finished by the time it
  builds the first request, and `startup_timeout_sec` only caps the handshake instead of extending
  that wait. A fresh run assembles instructions, skills and workspace state first and leaves
  roughly two to five seconds of room; a resumed run reaches the request in about two. The two
  Composio servers were bridged to stdio through `mcp-remote`, which needed ~2.4s to answer
  `tools/list` (two Node bootstraps, an OAuth-discovery round trip that a static-header server
  never needs, then a duplicated initialize) — inside the cold window, outside every warm one,
  while the local gateway server always made both. Header-bearing remote MCP servers (both Composio
  identities and the Make toolbox) are now dialled by Codex itself over its native streamable-HTTP
  transport, which answers in about 1.2s, and their credential is produced by a per-run
  `http_headers_helper` script that reads the run's existing 0600 secret bundle — so the token is
  still absent from Codex's argv and environment, and never reaches the shell snapshots Codex
  writes into the channel's home volume.
- **Read-only conversations no longer run shell commands without asking.** A read-mode channel said
  "no shell" only by leaving `Bash` out of the lockdown file's `permissions.allow`, and that is not
  what Claude Code enforces: for a simple command whose argv head is on the CLI's own built-in
  read-only list (`id`, `cat`, `head`, `tail`, `wc`, `stat`, `strings`, `readlink`, `uname`, `df`,
  `diff`, …) it answers "allowed" before it ever consults `--permission-prompt-tool`. So a cold
  read-mode turn executed `id -un` inside the conversation's container in a tenth of a second — no
  approval card, no approval record — and could read any file that container user can read,
  sidestepping the folder scoping the Read tool applies. Every conversation that does not grant the
  shell (read, lean, and the shared file an admin conversation's non-admin authors run under) now
  names `Bash` in `permissions.ask`, which is evaluated ahead of that layer: every command, simple
  or compound, routes to the approval card, which is what Read mode always promised. Conversations
  that DO grant the shell are untouched (an `ask` rule outranks `allow`, so listing it there would
  card every command they exist to run), the narrow `MEMORY.md` write grant is untouched, and an
  admin author's escalated turn still bypasses prompts through its own settings variant.
- **Codex subagent work is visible on the task card again.** The mapping built child rows only from
  a collab tool call's `agents_states`, and Codex's multi-agent v2 mode reports children somewhere
  else entirely: the spawn arrives as a `collaboration` function call, the child's start and finish
  as `SubAgentActivity` items, and the only collab tool call it emits — the wait — carries no
  receivers and no states at all. A turn where two children really ran therefore showed nothing.
  Every shape is now read: `agents_states`, `receiver_agents` and `receiver_thread_ids`; the
  `SubAgentActivity` lifecycle, keyed on the child's THREAD id so its start (the spawning call id)
  and its finish (a synthetic completion id) merge into one row; and the spawn call itself, whose
  requested task name titles the row while its encrypted message never can. Item types match in
  both spellings the CLI uses (`collab_tool_call` in the exec stream, `CollabAgentToolCall` in the
  session stream), and a collab call that names no child now renders the coordination step itself
  instead of nothing. Note the remaining CLI limit: under multi-agent v2 (CLI 0.152/0.153)
  `codex exec --json` forwards no per-child lifecycle at all, so such a turn shows its wait step;
  per-child rows appear wherever the CLI reports child identity.
- **Codex answers no longer run their segments together.** Codex reports each assistant message as
  its own completed item — a stage narration, then the answer — and the native Slack stream shows
  exactly what the runner streamed, so the last word of one segment was glued to the first word of
  the next ("…isolates conversations.ChannelGate isolates each…"). A new message item now opens a
  new paragraph; deltas inside one streamed item are still concatenated untouched (the break marks
  a boundary, it does not reformat prose), and the authoritative final message read from Codex's
  `-o` file is unchanged.
- **A skill's dependencies are no longer stored as grants of their own.** Granting a skill through
  the chat verbs, the admin API or a newly authored skill wrote the RESOLVED `requires:` closure
  into the tier's stored grant list, so the dependency reported as a direct channel (or personal,
  or organization) grant instead of *required by* its parent, showed up checked in the
  conversation's skill list, and stayed behind as an orphan grant when the parent was revoked. A
  grant list now holds only what was explicitly granted; dependencies keep being resolved at every
  materialization and in every effective profile, so nothing that used to load stops loading, the
  skills and usage views attribute them to the skill that requires them, and revoking a parent
  takes its dependencies with it. Granting a dependency by name is still an ordinary grant that
  outlives its parent. The grant surfaces now report the dependencies a grant pulls in, and a
  revoke of something that is only a dependency says which skill keeps it active instead of
  claiming a removal that changed nothing.
- **The Allow-network switch is now a two-state fact everywhere, and honest about being advisory.**
  The mode label appended a network suffix only when the switch was ON, so "off" and "nobody ever
  configured it" rendered identically — in `/mode`, in the channel list, everywhere. `/status`
  carried no network state at all, and the engines were told nothing either way: asked whether it
  was allowed on the network, a run could truthfully answer that neither its system context nor its
  channel instructions nor its session config mentioned it. The label now states the switch in both
  directions (`Bash · network off` / `Bash · network on`), `/mode` and `/status` add the caveat
  (`network off (advisory — not enforced by the container yet)`), and the gateway-managed block at
  the top of every conversation's instruction file — the file both harnesses read — states the mode
  and the network switch to the engine itself. The honesty matters: under the container runtime the
  switch is advisory (every container is on the bridge network and no egress is policed per
  channel), so a run told "you have no network" would call the switch broken the first time a
  request succeeded. The stale header in `src/engines/network-policy.js` claiming "off" ran the
  container with no network at all is gone, and every `run_config` event now records
  `networkEnforced: false` beside `networkPolicy` so an operator reading it after an incident
  cannot mistake `"off"` for "this turn could not reach the internet".
- **The agent no longer promises follow-ups nothing will deliver.** Claude Code's own
  `Bash(run_in_background: true)` is reachable inside a gateway turn and was being used to say
  "I'll report back when it finishes"; Codex faked a watch loop with sequential sleeps. Both die
  with the headless turn, so the report never came. The bundled `gateway-usage` guide now names the
  harness's own backgrounding (`run_in_background: true`, `nohup`, `at`, `screen`/`tmux`) and
  in-turn sleep loops as dead ends, states that only `run_in_background`, `run_agent_in_background`
  and `create_schedule`/loops survive the turn, and requires the agent to say plainly that it
  cannot follow up when the channel's mode allows none of them.
- **The skills docs no longer promise an auto-mode bypass that does not exist.** `docs/SKILLS.md`
  and the guide's skills reference said the skill chat verbs show an approval card "unless the
  conversation is in auto mode". Auto-approval covers tool permission prompts only: control-plane
  changes (`add_channel_skills`, `set_channel_skill_template`, …) always post a card and block for
  a click, which is the product contract. Both now say so, and the reads
  (`list_skill_templates`, `preview_skill_template`, `show_channel_skills`) are correctly
  described as open.
- **Stopping a turn now stops everything the turn started.** A container run was signalled by
  process GROUP, and Claude Code's Bash tool puts its shell in a session and a process group of its
  own — so `kill -- -<leader>` reported success, the tool's shell survived, and a loop it was
  running went on to completion minutes after the turn was reported stopped. `cg-signal` now walks
  `/proc` once before it signals anything and takes down every process in the run's session plus
  the leader's whole descendant tree (deduped by process group, then by pid), keeping its "0 when
  something was delivered" status; `cg-sweep` signals through the same helper so a boot sweep and a
  stop can never drift apart. Nothing outside the run can be in either set: the leader is its own
  session leader and a detached background job is a separate leader with its own session. Image
  spec 1.2.1 — `npm run build:image` (an update rebuilds it).
- **Connection inventory no longer starts connections, and an ambiguous account is no longer
  guessed.** Both bundled skills told the agent to confirm a toolkit through
  `COMPOSIO_MANAGE_CONNECTIONS` with `action: "list"`. That call is not side-effect-free: on a
  toolkit with no connection on the selected identity it CREATES a pending authorization request
  and answers "All connections have been initiated and are pending completion"
  (`status: "initiated"`), so a plain "what is connected?" question left pending auth requests
  behind on both identities. The side-effect-free existence check is now the identity's own
  `COMPOSIO_SEARCH_TOOLS` — `toolkit_connection_statuses[].has_active_connection` plus the entry's
  `accounts[]` aliases — and `COMPOSIO_MANAGE_CONNECTIONS` is reserved for a toolkit already known
  to be connected there or for a connection the user asked for. In the same pass, the ambiguous
  identity rule became a MUST with its reason stated: when neither a pronoun nor a single
  connection settles the account, the first response is the question and never a tool call, because
  reading a calendar, inbox, chat or CRM on a guess exposes the requester's or a third party's
  private data to the whole conversation — a bare "check the calendar" had gone straight to a
  personal calendar read.
- **A stopped run stops answering.** "🛑 Stopped." is now the last thing the thread receives.
  The live answer message is created lazily by the first append that Slack accepts, so answer text
  still queued behind the rate limiter was created and posted by the stop path's own drain — the
  full reply landed underneath the stop card, unmarked, on both engines. Queued text is now dropped
  once a run is stopped, and the stop flag is re-read immediately before every delivery call (the
  streamed finalize and the chunked fallback) instead of being sampled once several awaits earlier.
  Text that had already reached Slack stays, closed with a `🛑 _Stopped — partial answer._` marker so a
  cut-off stream is never mistaken for a finished answer.
- **Codex Read mode works inside a container again.** Codex's default sandbox mechanism is
  bubblewrap, which cannot start under the container's `--cap-drop ALL` + no-new-privileges
  (`bwrap: Unexpected capabilities but not setuid`) and failed EVERY command — so a Read-mode
  channel could not even read. Runs that state a sandbox mode now also state
  `features.use_legacy_landlock=true`, the mechanism that does work under those caps: reads
  succeed, writes get "Permission denied". The admin bypass, which has no sandbox, is unchanged.
  The flag is deprecated-but-functional in the pinned CLI (`containers/versions.json`) and is
  re-checked on every Codex bump.
- **`/context` and reply footers report the real window for 1M models.** The `[1m]` suffix names a
  configured variant the CLI does not echo back (an `opus[1m]` run reports plain `claude-opus-5`),
  and the window was read off the runtime id alone — so a 1M run was measured against 200,000, five
  times too small, inflating every context percentage by the same factor. The suffix is now read
  from the configured model as well as the runtime one, and ahead of any runtime-reported window.
- **`/resume <command or id>` can adopt a session again.** Under the container runtime a thread's
  engine transcripts live in the channel's own HOME volume, but the lookup behind `/resume` only
  ever searched the daemon's own state dirs — so pasting back the very command `/resume` had just
  printed was answered with "I can't find … on the gateway machine", and no channel had ever
  adopted a session. The lookup is now runtime-aware: it walks the stores this channel can actually
  reach, cheapest first — the daemon's engine dirs (a legacy, pre-container session), the HOME
  volume read straight off the host where that is traversable, and otherwise the container itself
  through a new read-only runtime method, `inspectState` (one `sh -c` that globs the engine's
  layout and returns each match's mtime and capped opening lines; nothing is copied out, and the
  volume is never mounted). Rootless Podman is why the last step exists: it owns the volume's own
  directory as the mapped sub-uid with mode 0700, so the daemon cannot traverse into it even though
  the transcripts inside belong to its uid. The same-channel rule is unchanged and still decides on
  the cwd the transcript itself recorded. A refusal now also names the harness the PASTED command
  named rather than the thread's (a `claude --resume` line pasted into a Codex thread was reported
  as a missing "Codex session") and says where the gateway looked.
- **Schedules are stated in a named time zone, and containers run on the gateway's clock.** The
  daemon matches cron schedules against its own local time while a channel container was built on
  `Etc/UTC`, and nothing carried the daemon's zone across that boundary — so an agent asked what
  `15 9 * * 1-5` means read its own clock and answered "9:15 UTC" for a schedule that fires 09:15
  local. The container runtime now exports the daemon's IANA zone as `TZ` into every container and
  every exec (`process.env.TZ` first, otherwise the platform's resolved zone), so `date` and both
  engines see the same wall clock as the scheduler. `create_schedule` and `list_schedules` also
  NAME the zone rather than trusting any clock: a one-time schedule reports
  "2026-09-08 09:15 Europe/Bucharest (06:15 UTC)", a recurring one adds the resolved next fire
  time, and the bundled reminder guidance tells the agent to quote that zone back instead of
  converting it.
- **A reminder no longer stutters its own label.** A reminder whose text already began
  "Reminder: …" rendered as "⏰ *Reminder:* Reminder: review the QA results". One leading label is
  now stripped before the renderer adds its own — in the posted message, the unacknowledged 2nd
  notice and the creator's DM alike; a deliberate double, or a sentence that merely mentions the
  word, is left alone.
- **API runs report what a Codex run cost instead of "free".** `GET /api/runs/:id`, the
  `api_run_done` event and the completion webhook published `costUSD: null` whenever the engine
  reported no dollar amount — which Codex never does — while the usage ledger was independently
  storing a priced estimate for the very same run. The run now publishes the figure the ledger
  settled on (the canonical component rollup where a run reported one, so the API and the Audit
  view cannot quote two different costs), marked with a new `costEstimated` flag, and keeps `null`
  only when nothing anywhere knows. A stopped-mid-flight run is billed the same way.
- **A sentence before the first tool call no longer costs the turn its toolbox.** The live progress
  card is its own message posted above the answer, so once answer text starts a card that does not
  exist yet can only be created underneath it. The guard that protected that ordering latched the
  whole card OFF for the rest of the turn, and a model that wrote one preamble line before its
  first tool call therefore lost every tool, subagent and failed-tool row — the same run with
  tools first showed the full toolbox. Only the content-free liveness pulse is suppressed now: a
  tool, subagent, notice or progress-report row still opens (or keeps) the card at any point in the
  turn, while a text-only answer still stays a single message.
- **A progress stage no longer repeats its output two or three times.** Slack replaces a task row's
  title and status on every chunk but APPENDS its rich `details`/`output`, so a stage that carried
  its output when it was published, again when it flipped to complete, and once more in the
  snapshot that seals the card rendered the same paragraph three times over. Each row now remembers
  what it has already delivered to the current message and sends a rich field only when it actually
  changed — just the added tail when the value grew (an interrupted step's note), nothing at all
  when it is unchanged. A stream rollover reseeds its successor in full, since that message has
  rendered nothing yet.
- **A rate-limited stream finalization leaves one reply, not four.** When Slack rejected
  `chat.stopStream`, the classic recovery posted the complete answer as a new message while the
  partial streamed one stayed in the thread (truncated mid-sentence, no footer) and the run-stats
  footer arrived as yet another message — four bot replies for one turn. The recovery now deletes
  that partial copy first and attaches the footer and its controls to the answer it posts, so a
  failed finalization ends with the progress card and exactly one complete answer.
- **Fresh installs get their first-boot admin password again.** `npm run setup` answers the
  voice-transcription question before the daemon has ever booted and saves it through the settings
  writer, so a brand-new install already had a `settings.json` at first boot — and the first-boot
  check, keyed on that file's existence, treated it as a configured install and never minted the
  password. Every fresh install came up with `WARNING: no admin password` and the whole privileged
  API refused. The decision now keys on what the file holds: the installer's own keys
  (`whisperEnabled`) do not count as configuration; any operator-written key still does, so an
  existing install is never handed a password behind its operator's back. Found while installing a
  third gateway on the development host.
- **The daemon boots on the documented Node floor again.** Migration 17 created the channel-memory
  search index as an FTS5 virtual table; Node 22.13's bundled SQLite has no FTS5, so the migration
  threw and the whole database refused to open. The index is now optional per engine build
  (`src/db/fts.js` probes once per handle), the migration skips it with a warning, every open
  re-attempts the creation so a later Node upgrade gains the index without a new migration, and
  `search_channel_memory` answers from a plain scan (same AND semantics, diacritic folding and
  bracketed excerpts) until then.
- **CI's settings-generator coverage floor is met again.** The skills catalog reshaped the grant
  and listing paths in `src/gateway/folders.js`; `test/folders-generator-paths.test.js` now reaches
  work-folder containment, instruction updates, the host-folder grant fallback and the legacy
  managed-skill rename, and is part of the security-coverage gate.
- **Resumed Codex replies show the current message's cost, not the whole session's.** On a cold
  runtime probe the daemon learned Podman's host-side HOME-volume path only after run artifacts
  were materialized. Codex accounting then had no rollout baseline and treated its cumulative
  terminal counter as one reply. The settled read path is now refreshed immediately after the
  container starts, before the resumed turn snapshots usage; Claude's provider-reported per-turn
  cost and the canonical descendant-aware ledger are unchanged.
- **Composio (and every other injected remote MCP server) is back for Claude in channels that pick
  a global MCP server.** The channel lockdown lists a picked server by URL, and Claude Code then
  matches every REMOTE server by URL: a `serverName` entry no longer admits it, so `composio-user`,
  `composio-agent`, Skills Manager and the Make toolbox were dropped as "blocked by
  enterprise policy" — silently, before any connection attempt, which is why the run config still
  showed both Composio identities resolved while the model reported no Composio tools. Codex was
  never affected (it has no such allowlist). The lockdown now carries each injected remote server's
  URL beside its name (`injectedRemoteAllowMatches`, `src/gateway/mcp-catalog.js`); SDK-mode
  Composio admits its `*.composio.dev` tool-router hosts. Takes effect on the next turn after a
  restart — the per-run settings artifact is keyed by content.
- **A Claude thread inside a Codex-default channel no longer starts "Not logged in".** The
  relayed Claude login was resolved for the CHANNEL's harness before the thread's own harness was
  settled, so a thread that had started on Claude while its channel later moved to Codex spawned
  Claude with no `CLAUDE_CODE_OAUTH_TOKEN` — inside a container that is Claude Code's own
  "Not logged in · Please run /login", two seconds in, every time (`src/gateway/run.js`). The
  credential is now resolved after the thread-engine decision; the stub engine reports whether it
  received a login so the E2E can prove the spawn was authenticated.
- **The nightly engine canary installs Claude Code the way the product documents.** Its Claude
  jobs had failed on both runners since the npm package moved to a native binary fetched by its
  postinstall — `npm install --ignore-scripts` left a shim with nothing to run ("executable format
  is invalid" on macOS). The pinned and the drift-probe jobs now use the official installer
  (`2.1.258` / `latest`), and the Codex target moves to `0.152.0`, the first release whose network
  proxy keeps approved tunnels on Linux (`.github/workflows/nightly-canary.yml`,
  `docs/COMPATIBILITY.md`).
- **CI is green on macOS again, and the security-coverage gate no longer depends on the runner's
  toolchain.** Thirteen tests failed only on macOS because `os.tmpdir()` there is a symlink
  (`/var/folders/…` → `/private/var/…`) and the code under test resolves REAL paths — credential
  files, toolchain binaries, custom work dirs — so a fixture built from the symlinked form never
  string-matched what the code reported. The shared test scratch root is now canonical
  (`test/helpers.js`); Linux reproduces the old failure with a symlinked `TMPDIR`. The access-grants
  coverage area gained tests for the stable toolchain launcher dir (with an explicit fixture
  toolchain instead of whatever `~/.local/node` the runner happens to have), the isolated-target
  refusal, an unreadable `.claude/agents` directory, every post-signature refusal of a gateway
  capability, and `userOnlySkillGrants`.
- **`/update` rebuilds the channel image when this revision needs a new one.** The updater pulled,
  installed dependencies and restarted; the container image was built only by a manual
  `npm run build:image`. So an update that changed `containers/` or bumped `imageSpecVersion` left
  every container channel running the previous toolchain until an operator noticed the boot warning.
  With the container runtime on, the update now runs the build itself — after dependencies, before
  the restart — whenever the candidate touched `containers/`, moved the spec version, or no image is
  built at all. The decision is a pure `needsImageBuild()` in `src/runtimes/container/image.js`
  (unit-tested), the built version comes from the image's own `cg.image.version` label, and the
  expected version is read out of the CANDIDATE's `containers/versions.json` rather than a constant
  the runner imported before the checkout moved under it. A failed build never blocks the update:
  it reports `channel image build failed — run \`npm run build:image\`` and continues to the
  restart, because the image already on disk still runs every container channel.
- **The approval card no longer calls a container channel's job "unsandboxed".** The card for a
  background shell job in an AUTO channel told the admin it "Runs OUTSIDE the engine sandbox as the
  daemon user" — true on the host, and false in a container channel, where the job runs inside that
  channel's own container on the image's toolchain with only the channel's mounts. The card now
  reads the run's target and says `Runs inside this channel's container (<image>)` for an isolated
  runtime, keeping today's wording for the host. Driven by `runtimeSupports(target, "isolated")`,
  never a backend id, and it is still an admin-tier click either way.
- **The test suite cleans up after itself.** Every test process created a scratch gateway root and a
  sibling TMPDIR and removed neither — roughly three hundred directories per `npm test`. On a host
  whose `/tmp` is a tmpfs with a fixed inode budget, the accumulation eventually exhausted the
  inodes and unrelated work started failing with "unable to open database file". `test/helpers.js`
  now tracks every scratch directory it hands out and removes them on process exit (`node --test`
  gives each file its own process, so that is complete), every `mkdtempSync` in the suite goes
  through that helper, and a new `pretest` step (`scripts/test-scratch-sweep.mjs`) sweeps anything
  older than two hours that an earlier crash left behind, skipping what it cannot remove.
- **Claude now runs on the operator's own login, host and container.** The gateway used to symlink
  `~/.claude/.credentials.json` into its synthetic engine home. Claude Code writes that file by
  RENAME, so the first refresh a gateway run performed replaced the link with an independent copy of
  the operator's session — which then aged out on its own while the operator's real login stayed
  valid, and every Claude turn on the affected gateway silently failed over to Codex. Nothing plants
  that link any more. `src/gateway/claude-login.js` is one resolver for "which Claude login does the
  gateway use" — a configured `claude setup-token`, else the host user's own `~/.claude`, else a
  login signed in to the engine home, else `ANTHROPIC_API_KEY`, else a named remedy — and the relay
  reads and refreshes THAT source, in that login's own config dir. Every run now receives its current
  ACCESS token in `CLAUDE_CODE_OAUTH_TOKEN`, host runs included (previously containers only), so a
  host child never depends on a credentials file the gateway no longer maintains. Fail-closed stays
  container-only; a host turn with no login logs the remedy once an hour and lets the engine speak.
  Boot, `/api/health` and `/status` name the login source and the date its session dies, and warn
  three days ahead. No setup-token is required for anything any more.

### Removed
- **Settings → Network → "CLI integrations".** The switch, its `cliIntegrations` setting, the
  live "installed" badges and the read-only linking of the daemon's shared host login
  (`~/.supabase`, `~/.vercel`) into runs are gone. ChannelGate now targets Linux with the container
  runtime only: a container has no domain allow-list and its image ships `vercel` and `supabase`,
  so the switch had no effect there, and a channel's own provider login is a `/secrets` variable —
  never the daemon's host-wide file, which is the identity mix-up the switch invited. `/secrets`
  now suggests every catalog name; a stored `cliIntegrations` value is inert. First slice of
  retiring the host sandbox runtime and macOS.
- **The host sandbox runtime and the network allow-list.** Claude Code `sandbox.*` settings
  generation, the Codex host permission profiles and `network_proxy` compilation, the toolchain
  launcher grants, the host credential links, the `SENSITIVE_HOME` deny lists, the AppArmor/userns
  fix, the per-domain egress allow-list (`networkDomains`, per-channel `extraNetworkDomains`, the
  `request_network_domain` tool and its card), the container kill switch and the per-channel
  runtime pin are gone. The container is the boundary: every turn — admin channels included — runs
  in the channel's own rootless Podman container with a per-channel HOME volume and only the work
  folder, clean workspace and artifact dir mounted, and the daemon refuses to boot without a
  container CLI. Modes stay as tool-permission presets; `.claude/settings.json` keeps permissions,
  the MCP allowlist, memory-off and the Stop hook, with no `sandbox` block. *Allow network* stays as
  a per-channel switch the engines are told about — it filters nothing and does not yet cut a
  container's egress (every container is on the bridge network); the egress proxy is a later slice.
- **macOS support.** ChannelGate runs on Linux only — systemd for the service, rootless Podman for
  every channel. Gone: the launchd installers (`scripts/install-launchd.sh`,
  `scripts/uninstall-launchd.sh`, the `service:*:boot` npm scripts), the darwin branches of the
  self-updater (launchd probe, `kickstart` restart, `bootout` + `bootstrap` reload), the
  migration's plist rewrite, the admin Stop route's `launchctl bootout`, the shutdown exit-code
  rule for `KeepAlive`, the Homebrew/CMake Whisper source build, the extra macOS disk requirement,
  and the macOS legs of the CI and nightly matrices. `npm run service:install` /
  `service:uninstall` now wrap `scripts/install-systemd.sh` and the new
  `scripts/uninstall-systemd.sh` (system AND user units, current and pre-rename names, never the
  runtime root); `npm run setup` and `src/start.js` refuse any other platform with one plain line
  ("ChannelGate runs on Linux only (systemd + rootless Podman); this host is <platform>."), and the
  documentation describes one platform.

### Changed
- **The repository is `makeitfutureDev/channelgate`.** Development, the served `main` and the
  landing lock (`refs/channelgate/landing-lock`, renamed from `refs/claude-gateway/…`) live in the
  new repository, whose history starts from one fresh-start commit of the scrubbed tree; the
  previous repository is a read-only archive of the full history. An existing checkout is repointed
  with the three commands in `INSTALL.md` → *Upgrading* — a plain `git pull` cannot fast-forward
  across unrelated histories, and the updater refuses a diverged checkout by design.

### Added
- **Failover after the in-place retries, with a choice of who decides.** A provider that stays
  unavailable through the transient retries now fails over to the other harness (five-minute
  cooldown for the channel), and Settings gained *How a failover happens*: `auto` (the silent switch)
  or `ask` — a card in the Slack thread with *Switch to <other>* / *Try <failed> again* buttons; the
  click re-runs the original message on the chosen harness (*Switch* pins the thread there). When
  both harnesses fail the error names both in one sentence and a watched thread gets the same card.
  The retry pause hands the run slot and container lease back for its length. The same-engine
  gateway-default-model retry now covers Claude (`model_not_found`) as well as Codex
  (`src/gateway/run.js`, `src/slack/engine-switch-choice.js`, `src/engines/stream.js`).
- **Transient provider failures are retried in place.** A 5xx, an "overloaded", a connection
  reset/timeout, or an unexplained 404 from the Codex backend (the 2026-09-03 ChatGPT Codex outage
  failed every turn on both gateways with "404 Not Found: Unknown error" for a few minutes) no
  longer ends the turn with a red error on the first try: the gateway re-runs the same turn on the
  same engine up to two more times, ten seconds apart (`CG_TRANSIENT_RETRY_ATTEMPTS`,
  `CG_TRANSIENT_RETRY_DELAY_MS`), only while no tool has run, and never for authentication,
  usage-limit or model-rejection failures, which keep their own failover / model-retry paths. Every
  attempt is a `run_transient_retry` event and a status-line notice ("retrying in 10s (1/2)"); a
  reply that needed more than one attempt says so in one line, an exhausted error says how often it
  was retried, and a cancel ends the pause early (`src/gateway/run.js`, `src/engines/codex.js`).
  Review fixes on the same change: a retried FRESH Claude session runs under a new session id (the
  CLI refuses to create one twice — "Session ID … is already in use"); the warm Claude process, which
  stays alive after a provider failure, now rejects that turn with the classified error instead of
  posting "API Error: …" as the reply (`src/engines/persistent-session.js`); a turn that already
  streamed text is never replayed (Claude's replay-safety now matches Codex's); Claude's catch-all
  `provider` kind and the bare "API Error:" prefix no longer count as an outage (a rejected model or
  an unknown 4xx fails once); Codex's stderr never decides a replay (a wedge or an unexplained exit
  keeps its honest message, and a recovered "unexpected status 429" line no longer becomes a
  usage-limit cooldown), the underscore error codes it actually emits (`internal_server_error`,
  `response_stream_disconnected`, …) do qualify, a 404 whose body names the model is a model
  rejection, and the stderr excerpt in a classified failure is redacted; the retry knobs are read
  per turn (so `.env` values count) and the kinds each engine may replay are an adapter fact
  (`transientKinds`). Known cost, inherent to a replay: on a RESUMED session the failed attempt's
  prompt (and the provider's error line) stay in the transcript before the retried one.
- **`--repath --from <old> --to <new>` for a folder moved by hand.** The rename migration's rules
  only know the roots the product renamed; a folder the operator moved — the daemon's own checkout,
  a channel's custom `workDir` — was invisible to them, so its channel record, Claude project
  directory and transcripts, engine `.claude.json`, Codex `config.toml`, memory prose and service
  definition kept naming the old place, and thread resume in that channel broke. The pair
  (repeatable) is now one more rewrite rule for every pass, `--verify` handed the same pair counts
  what is still stale, and a malformed or misplaced pair is refused with usage before anything is
  read (`scripts/migrate-channelgate.mjs`, `docs/OPERATIONS.md`).
- **The Claude login expiry now reaches an admin in Slack, without a restart.** The three-day
  warning was evaluated only at boot and in `/status`, so a daemon that had been up for weeks never
  raised it — the first symptom was Claude turns silently failing over to Codex. A new hourly watch
  (`src/gateway/login-watch.js`, started next to the nudge sweep and stopped with the other runtime
  services) re-resolves the login and DMs every admin once per UTC day: from three days before the
  session expires, and daily while there is no usable login at all. The DM names the login kind and
  config dir, the expiry in UTC and in the gateway's local timezone, and the remedy — never any
  token material. The "already told them today" marker lives in the `_meta` table, so a restart
  cannot re-spam; a class change (expiring → missing) still notifies the same day, and a login that
  goes healthy clears the class. One unreachable admin does not stop the others, and a tick that
  reached nobody stays due for the next hour.
- **Container Claude runs accept the daemon's API key.** A Linux service install authenticates
  with `ANTHROPIC_API_KEY` (docs/OPERATIONS.md) and has no login to relay; container turns used to
  fail closed with "no Claude login to relay" on exactly that install. The key is now the third
  credential mode (setup-token → relay of a login → API key), gated from the live environment.
- **Image spec 1.1.1 — the image PATH now reaches Codex's login shells.** Codex runs commands
  through `bash -lc`, and Debian's `/etc/profile` reset PATH to the distro default, so a Codex
  shell in a container never saw `~/.npm-global/bin` (npm -g installs) or `/opt/channelgate/bin`.
  `/etc/profile.d/channelgate-path.sh` re-asserts the image PATH after that reset; a durability
  test pins it. Also fixes the opt-in live durability test's marker parsing.
- **A channel can run its engines inside its own long-lived Linux container.** Roughly a hundred
  commits of sandbox repair were all fights with a *subtractive* boundary — start from the whole
  host, enumerate the denies. A container is *additive*: the channel gets only what the image and
  the mounts provide, and the whole bug class becomes inexpressible. v0.8 P1 lands the runtime
  seam and the container backend; it **deletes nothing** — the `host` backend stays fully working,
  admin channels stay on it, and a gateway-wide kill switch returns every channel to it at once.
  - **`src/runtimes/` — a runtime backend registry** (`contract.js`, `registry.js`, `resolve.js`,
    `host.js`, `container/`), to WHERE an engine runs what `src/engines/` is to WHICH engine runs.
    A backend that omits a method or a declared capability does not load; an unknown capability key
    throws. `resolveRuntime()` decides once per turn and hands the target to the folder generator,
    the MCP builder, the runners, the artifact paths and the session stamp — nothing downstream
    compares a backend id to a literal.
  - **Precedence**: `containerRuntimeEnabled:false` → host · admin mode → host · `meta.runtime` →
    that · else `containerDefaultBackend`. A per-run override can only reduce capability, so it can
    never move a turn between backends.
  - **The container**: rootless Podman preferred (`auto` = podman, then docker), `--userns=keep-id`
    (or a pinned `--user`), identical-path bind mounts of the channel workdir, the clean workspace
    and a per-channel artifact dir under `~/ChannelGate/.runtime/`, a per-channel HOME **volume** at
    `/home/agent`, the control socket read-only at `/run/channelgate`, a `/run` tmpfs (with `/tmp`
    and `/var/tmp` persistent — see the durability entry below), `--cap-drop ALL`,
    `no-new-privileges`, and pids/memory/cpu caps that degrade with a warning where cgroups are not
    delegated. The gateway root, `config/`, `gateway.db`, the channel metadata folder, the daemon
    checkout and the operator's `~/.claude`/`~/.codex` are never mounted. Run environment travels in
    a 0600 `--env-file`, never on argv.
  - **Lifecycle**: created on first use, restarted in under a second when exited, recreated only
    when the create-time fingerprint changes (and only when no lease is held), stopped — not
    removed — after `containerIdleMinutes` (default 10) with runs, background jobs and memory-review
    runs each holding a lease, and bounded by `containerMaxRunning` with LRU stop and an honest wait
    rather than killing someone's job. A boot reconcile sweeps the previous daemon's foreground and
    warm process groups and leaves detached background jobs running.
  - **Engine logins**: Claude prefers a `claude setup-token` value injected as
    `CLAUDE_CODE_OAUTH_TOKEN` (no mount, no shared refresh chain) and otherwise seeds one copy of
    the gateway's credentials into the channel's HOME; Codex gets a shared read-write file mount of
    the real `auth.json` because it refreshes in place, with a per-channel `CODEX_HOME` so sessions
    and history stay per channel. No login at all fails the turn closed with the exact remedy
    instead of failing over to an engine that would also fail.
  - **Inside the container each engine's own sandbox is off** — the OS boundary the daemon owns is
    the confinement. `permissions.allow`, the mode mapping, the memory-off flags, the MCP allowlist
    and the admin-only bypass are unchanged, and the Stop hook and MCP helpers come from the image's
    `/opt/channelgate` bundle rather than this checkout.
  - **The gateway control MCP is served by the daemon over a unix socket** (`run/mcp.sock`, 0600 in
    a 0700 directory, mounted read-only) instead of a stdio child that would need the database,
    the config directory and the daemon port mounted into every channel. One hello line, then MCP;
    identity is the signed run capability alone, with `toolset` and `progressReport` as SIGNED
    claims; `CG_APPROVAL_SECRET` and `CG_PORT` never enter a container. Minting and verification now
    happen in one process, retiring the aud/secret-skew class permanently. Composio SDK mode rides
    the same socket as a second service.
  - **The stall watchdog learned a third answer.** A container child's pid names the exec client,
    not the engine, so liveness is an async backend probe of the run's process group — and a probe
    that throws, times out or is inconclusive reports *unknown* and the turn keeps waiting. Only a
    definite "gone" ends a turn; a quiet turn is still reported, never killed.
  - **Background jobs and memory review** resolve their own backend at their own spawn, hold a
    lease, and run detached inside the container; job output is tailed from a log at an identical
    path on both sides and the real exit code comes back through a `[cg-exit:N]` marker. A recovered
    job is probed and signalled by its run id, never by a stale client pid.
  - **Where a run happened is recorded and shown**: an additive `sessions.runtime` column
    (migration 13, `''` default, so older code still boots on the new schema), a `/status` Runtime
    line, a ` · container` heartbeat suffix, the image ref on the reply footer, and a `/resume`
    command in the container's own form (`podman exec -it -w <cwd> <name> …`).
  - **Admin surface**: a Settings → Container runtime card (kill switch, default backend, CLI,
    image, idle minutes, max running, pids/memory/cpu caps, and the write-only Claude token), a
    per-channel/DM **Runtime** select that shows the effective decision beside the stored pin, the
    `set_channel_runtime` chat tool, and `containerRuntime` in `/api/health`. Every value that would
    reach the container CLI's argv is refused with a 400 rather than sanitized.
  - **`npm run build:image`** builds `containers/Containerfile` with the daemon user's uid/gid baked
    in, the CLI versions pinned in `containers/versions.json`, and an in-image bundle resolved as
    the import closure of the three helpers an engine spawns — the checkout is never mounted and
    never copied. Because a tag is a moving pointer, the container fingerprint uses the resolved
    image ID, so a rebuild retires containers on their next run.
  - **Cross-platform**: a host with no container CLI boots exactly as before and reports why in
    `/api/health`; the channel image and its helper scripts are Linux-only by design, and macOS
    stays a supported daemon and development host on the `host` backend.
- **A thread's engine history follows it when its channel changes runtime backend.** Stop, start and
  recreate already lost nothing (the HOME volume and the workdir bind outlive a container). The one
  remaining loss was a thread whose channel MOVED — host → container when it is containerized,
  container → host when it is set to admin mode, pinned back, or caught by the kill switch: the
  engine's state dir moved with it, the resume found no session, and the turn was healed instead,
  which keeps the conversation readable but throws away the compactions, tool results and subagent
  transcripts the chat transcript never held. The session's files are now carried across before the
  first resume attempt — lazily, per thread, in both directions, overwriting the older copy and
  deleting nothing on either side.
  - **`sessionState`, a new per-engine fact** (`src/engines/adapters.js`): where a harness keeps a
    session, as paths relative to its state dir. Claude: `projects/<cwd-key>/<id>.jsonl` plus the
    `<id>/` subagent directory, keyed off the RUN's cwd so clean mode keys the directory it ran in.
    Codex: `sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` — a pattern, because the filename carries a
    timestamp nobody can recompute, and the date tree survives the copy because that is what
    `codex exec resume` walks. An engine that declares none is skipped, never guessed at.
  - **`copyIn`/`copyOut`, two optional runtime-backend methods** (`src/runtimes/contract.js`): host
    is a plain `node:fs` copy; the container stages through the bind-mounted artifact dir and runs
    ONE `sh -c` inside, because the daemon cannot reach a HOME volume. A staged file naming a path
    outside the requested state dirs is refused rather than written. Optional is still fail-closed:
    a backend that hangs a non-function on one of these names does not load.
  - The session row is **re-stamped the moment a carry succeeds**, so it always names the side
    holding the newest copy — without it the next turn would carry the stale copy back over
    everything this one added. `run_config` records `sessionCarried` when it happened, and every
    failure is one log line plus the heal that was already there.
  - The idle reaper now starts even with the gateway kill switch OFF: flipping that switch is the
    container → host transition, and a carry may bring one container up to read its HOME volume, so
    something has to stop it again. It only ever acts on containers this process started.
- **Nothing a container channel accumulates is lost any more — including `/tmp` (image spec 1.1.0).**
  A channel container is stopped as a matter of routine (the ten-minute idle sweep, the
  max-running cap) and recreated whenever its create-time fingerprint changes, so durability is a
  question about an ordinary Tuesday, not about a rollback. The HOME volume and the workdir bind
  already survived all of it; `/tmp` and `/var/tmp` did not, because they were tmpfs — every idle
  stop silently emptied them, a regression against the host backend where Claude Code's
  `/tmp/claude-<uid>/…` scratchpad survives between turns.
  - `/tmp` and `/var/tmp` are now rw bind mounts of `~/ChannelGate/.runtime/<platform>/<slug>/tmp`
    and `…/var-tmp` — per channel, never shared, never deleted by the daemon, and visible on the
    host so an operator can see what an agent parked there. `/run` stays the only tmpfs (pid files
    and the read-only socket mount, which must be fresh at every start). The tmpfs size caps are
    gone with the tmpfs: both trees grow against the disk, exactly like the work directory. The
    mount list is part of the container fingerprint, so every existing container is recreated once
    on its next run — with its HOME volume, which is the proof that a recreate keeps everything.
  - **Image spec 1.1.0** widens the PATH to every place a channel can install into, ahead of the
    pinned toolchain: `~/.npm-global/bin`, `~/.local/bin`, `~/bin`, `/opt/channelgate/bin`, the
    distro dirs, then `~/.cargo/bin`, `~/.bun/bin`, `~/.deno/bin`, `~/go/bin`. All of them are
    inside the per-channel HOME volume, so an installed CLI stays installed across a stop, a restart
    and a recreate. It also adds `python3-pip`, `python3-venv` and `pipx` with `PIP_USER=1` +
    `PIP_BREAK_SYSTEM_PACKAGES=1` and `PIPX_BIN_DIR=~/.local/bin`, so a plain `pip install <cli>`
    lands in the volume instead of failing on Debian's externally-managed-environment marker.
    `apt`/`sudo` remain deliberately unavailable — the toolchain is root-owned so a channel can
    never replace its own engines. Rebuild with `npm run build:image`; the daemon compares the built
    image's spec label against the one the checkout expects and names that command at boot when they
    differ.
  - Pinned by `test/container-durability.test.js` (the mount and tmpfs contract, the idle sweep and
    the boot reconcile issuing no destructive verb, a recreate reusing the same HOME volume, a
    source scan proving no production caller passes `destroy(…, { volumes: true })`, and the
    Containerfile/PATH facts) plus an opt-in live proof against a real podman,
    `npm run test:live-container`.

## [Unreleased] — One /model wizard replaces /engine + /effort (2026-07-16)

### Added
- **Google Chat and Microsoft Teams transports (preview).** Both surfaces can now receive and
  answer messages. Google Chat runs outbound-only on a Cloud Pub/Sub PULL subscription (no inbound
  endpoint, no tunnel — the same posture as Slack's Socket Mode); Teams runs on the documented Bot
  Framework endpoint `/api/teams/messages`, which authenticates every request against the Bot
  Framework JWKS before anything else happens. Credentials, live connect/disconnect, and per-platform
  health are in the admin Settings page; setup for both is in `docs/PLATFORMS.md`. A turn on either
  surface goes through the same gate, authorization, confinement, and usage accounting as a Slack
  turn — and neither is escalatable to full access, because escalation needs an interactive
  permission prompt neither surface has yet. Written against `node:crypto` and `fetch`: no new
  dependency for either platform.
- **License keys, tiers, and usage limits (`src/ee/`).** A deployment without a key serves one
  conversation per UTC month with 500 AI messages in it; a free key unlocks every conversation and
  keeps the 500-message monthly cap per conversation; an enterprise key removes both. Limits are
  server-defined and ride a signed payload, so the Licensor can change what a key is worth without
  a release. `src/ee/` is **proprietary, source-visible** code owned by MAKEITFUTURE S.R.L. and is
  not under the Sustainable Use License — see `src/ee/LICENSE-EE.md` and `LICENSE.md` §3.2/§4.5.
  - **Verification** (`src/ee/license.js`): the key comes from Settings (listings return
    `hasLicenseKey` + the last four characters only; the value is revealable one at a time through
    `POST /api/secrets/reveal`) or from `CHANNELGATE_LICENSE_KEY` as a bootstrap. The daemon checks
    `POST {platform}/v1/license/verify` at boot and every 24 h, verifies the response's Ed25519
    signature locally, and caches it. Verification is **never awaited on the boot path** — Slack
    connects while it is in flight, and the run gate reads the cached state.
  - **States**: `no_key · valid · invalid · revoked · grace · expired_grace`. Unreachable keeps the
    last verified tier for 14 days; past that it is still kept until the **next UTC month
    boundary** and only then falls back to the no-key limits — never mid-month, never silently.
    `invalid`/`revoked` drop immediately. Every non-quiet state raises a banner in the admin UI.
    A response whose signature does not verify changes nothing in either direction.
  - **Enforcement** (`src/ee/limits.js`, called from `licenseAdmission()` in
    `src/gateway/run.js`): conversation admission (the first N distinct conversations of the UTC
    month are the allowed set, persisted in the new `license_usage` table — schema migration 12)
    and the per-conversation monthly cap, counted **at spawn** for every origin except the
    deployment's own memory-review runs, with a one-time 80 % warning. A refused turn is a short,
    platform-degraded reply carrying the sign-up link — never an error, never silence, and no run
    starts. Nothing here can crash or kill a run.
  - **Admin UI**: a License card under Settings — state banner, tier, key last four, last/next
    verification, expiry, installation id, *Verify now*, key set/clear (with the existing reveal),
    the platform URL, and this month's per-conversation usage bars against the limit line.
  - **Gateway MCP tools**: `get_license_status` (any allowed user, never shows the key) and
    `set_license_key` / `clear_license_key` (admins only, behind the control-plane approval click).
  - **Data leaving the install** is exactly two payloads — the verify request (key, installation
    id, version) and the daily/at-shutdown usage report (installation id, key hash, version, UTC
    month, per-conversation **hashes** and counts). Never message content, user ids, channel names,
    or credentials. Documented in `docs/PRIVACY-AND-DATA-FLOW.md` and `docs/LICENSE-KEYS.md`.
  - **Air-gapped deployments** can run on `CHANNELGATE_LICENSE_PAYLOAD`, a signed license verified
    locally against the same public key; such an install makes no outbound request at all.
  - The Ed25519 verification key shipped in `src/ee/license-public-key.js` is a clearly labelled
    **placeholder**; the production key is swapped in at deploy time, and
    `CHANNELGATE_LICENSE_PUBLIC_KEY` overrides it for staging and tests.

### Changed
- **Admin Settings loads with the multi-platform registry enabled.** Platform UI manifests now
  contain data only: runtime adapter functions (including optional helpers such as `normalizeName`)
  are removed generically before cloning, preventing `/api/settings` from failing with a
  `DataCloneError` when Google Chat and Teams are registered.
- **README rewritten as a hero landing page, plus GitHub repository metadata**: above the fold the
  README now opens with the H1, the tagline the site's meta description repeats verbatim, a badge
  row (Sustainable Use License 1.2, CI, Node ≥ 22.13, the three chat platforms, the three engines),
  a three-sentence what-it-is, a placeholder for a 45-second demo GIF, a seven-step "Running in 10
  minutes" quick start, a ten-row feature grid, the architecture flow, a ✅/➖/❌ comparison table
  footnoted as a generalisation about categories, security in five bullets, the Free / Partner /
  Reseller-white-label-enterprise licensing lanes, one UTM-tagged Makeitfuture CTA, and a
  documentation index. Every operational section (Slack app setup, install, updating, admin UI,
  engines, configuration, security model, environment variables, admin password) is preserved
  below it. New: `.github/REPO-METADATA.md` (About text, website, the ten repository topics and the
  `gh repo edit` command to apply them at launch) and `docs/assets/README.md` (specs for the demo
  GIF and the 1280 × 640 social preview — neither binary is committed). `test/readme.test.js`
  guards the shape: one H1, one "formerly" attribution, never "open source", the CTA and UTM links,
  every relative link resolving, well-formed badge URLs, and the licensing facts.
- **Renamed to ChannelGate, with new folders and a boot migration** (formerly
  *Claude Gateway for Slack*): the display name, the npm package (`channelgate`), the Slack app
  manifest, the launchd label (`com.makeitfuture.channelgate`), the systemd unit
  (`channelgate.service`), and the bundled lockdown skill (`.claude/skills/channelgate`) all
  follow the product name. The hidden runtime root moves from `~/.claude-gateway/` to
  `~/.channelgate/` (env `CHANNELGATE_DIR` / `CHANNELGATE_DB`, with `CLAUDE_GATEWAY_DIR` /
  `CLAUDE_GATEWAY_DB` still honoured for one major behind a one-time deprecation warning), and
  the visible workspace root moves from `~/Slack Agent/<slug>/` to
  `~/ChannelGate/<platform>/<slug>/` — `slack/`, `teams/`, `google-chat/`, taken from the
  platform registry so a new surface adds a folder by adding an adapter. Per-channel metadata
  (`<root>/channels/<platform>/<slug>/`) and clean-mode workspaces move the same way; a custom
  per-channel `workDir` is never touched. `scripts/migrate-channelgate.mjs` runs once at boot
  (before the database opens and before Slack connects) and on the post-update step: it refuses
  while the old daemon holds its singleton/update lock, prints a dry-run plan, moves the runtime
  root, moves each channel's folders by its stored platform, rewrites stored absolute paths,
  regenerates every channel's `.claude/settings.json`, drops warm sessions, and leaves a
  `MOVED.md` breadcrumb. A failure never fails the boot — the daemon continues on the old paths.
  `node scripts/migrate-channelgate.mjs --dry-run` prints the plan without changing anything.
- Repository restructure for the public release: product docs merged into `docs/WHY.md`,
  engine capabilities moved to `docs/`, marketing site moved to its own repository,
  internal names scrubbed.

### Licensing
- **Makeitfuture Sustainable Use License 1.2 (2026-08-25)**: the Software is renamed ChannelGate;
  new §3.2 adds license keys and usage limits (no key: one conversation; free key: unlimited
  conversations at 500 AI messages/conversation/month; enterprise: unlimited) with end-user keys
  only, and §4.5 makes circumventing them a violation; §3.1 states that any number of separate
  single-customer deployments are permitted service work on the customer's key; §4 names the
  Reseller, White-Label, Enterprise, and optional Partner agreements; the former §7 Change Date is
  removed — no automatic relicensing; new §11 sets Romanian law and Bucharest courts. New
  `docs/LICENSE-KEYS.md`, `TRADEMARK.md`, `AUTHORS.md`; `CLA.md` 1.1; FAQ and decision record
  amended. Docs only — the key enforcement itself is the `src/ee/` slice.
- **Makeitfuture Sustainable Use License 1.1 (2026-08-20)**: new §3.1 permits operating a
  dedicated deployment for a single customer as paid service work and states its four conditions;
  §4.2/§4.4 make multi-tenant operation and white-labeling explicit restrictions; new §6 plus
  `CLA.md` set inbound contribution terms with a `Signed-off-by` sign-off; new §7 adds an
  irrevocable Apache-2.0 Change Date four years after each version's publication. Worked examples
  in `docs/LICENSING-FAQ.md`; rationale and the enterprise-tier boundary policy in
  `docs/LICENSING-DECISION.md`. No code or feature changes.

### Changed
- **Community and contribution files added**: `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`
  (Contributor Covenant 2.1), `SUPPORT.md`, `.github/CODEOWNERS`, issue forms (bug, feature,
  partner inquiry) with blank issues disabled, a pull-request template, and a dependency-free
  `scripts/check-dco.mjs` (`npm run check:dco`) that fails any commit without a `Signed-off-by`
  trailer — enforced in CI on every pull request.
- **File-explorer uploads are browser-only**: the native Slack `file_input` modal and private Slack
  file download path are removed. One *Upload files / folder* button sends multi-file and folder
  selections directly into the confined gateway directory, so the ingest never uses Slack storage.
- **`/model` is now the single runtime command**, a four-step wizard in one self-updating message:
  scope (*This channel* or *Just this thread*, buttons) → harness (*Claude* / *Codex* buttons, plus
  *Use defaults* to clear the scope's overrides) → model dropdown → effort dropdown. Every step
  persists the moment it's clicked. Admin-only in channels, open to approved users in DMs. Typed
  `@bot /model` is the command — no Slack-manifest slash command is registered (a Bolt handler
  answers anyway, thread-aware, if one is ever added to the app).
- **Reply footers show the governing model**: the model in the run-stats footer follows the
  configured cascade — thread override → channel/DM model → gateway default — and only when
  nothing is configured anywhere, the CLI-reported model (the engine's own default). Context-window
  % and Codex cost estimates still key on the CLI-reported runtime model.
- **Admin-UI model fields are dropdowns** (were free-text "e.g. opus" inputs): Settings' two
  per-engine defaults plus the channel Runtime card and channel/DM config editors all pick from
  the same curated options as the `/model` wizard, following the selected/inherited engine. A
  hand-edited non-curated id survives as an extra option (Save round-trips it); switching engine
  drops the other engine's pick.
- **`/engine` and `/effort` are retired** — typed or slash-command invocations answer with a pointer
  to `/model`, and old `/engine` dropdown messages in history reply with the pointer instead of erroring.

### Added
- **Create files and edit general UTF-8 text from `/files`**: writable views now show *New file*
  beside the existing upload/folder controls. The Slack modal creates one confined file with
  optional initial text using exclusive, non-overwriting semantics and records
  `channel_file_created`. Editing is content-based instead of limited to `.txt`/`.md`, so `.env*`,
  JSON/YAML/TOML, configs, scripts, and extensionless UTF-8 files use the existing Worker/Auto
  permission boundary; Full remains admin-only. Managed, credential/token/secret, key, binary,
  invalid-UTF-8, oversized, traversal, and conflicting paths remain protected.
- **Multi-file and folder upload**: the browser-only *Upload files / folder* flow preserves
  directory structure for up to 200 files / 250 MB total using a one-time user/channel/folder grant,
  HttpOnly SameSite session,
  CSRF, repeated authorization/membership/mode checks, per-file confinement and 25 MB limits,
  collision-safe writes, and `channel_file_uploaded_in_browser` audits. Empty directories are not
  represented by browser folder pickers.
- **Create folders from the native file explorer**: writable channel modes now show *New folder*
  beside *Upload files / folder*. The modal creates one directory inside the folder currently on screen,
  repeats authorization/membership/mode checks, rejects protected names, separators, traversal, and
  collisions, and records `channel_folder_created`. Read-only hides the control; Full remains
  admin-only.
- **Native channel file explorer**: `/files` opens a Block Kit modal over the current channel's
  effective working folder; a message shortcut and typed `@bot /files` cover thread-scoped use.
  Navigation is AI-free, authorization/membership is rechecked, realpaths and symlinks stay confined,
  gateway internals and likely secrets are hidden, previews are bounded, and a confirmed selected
  file (≤25 MB) is uploaded only to the originating channel/thread with an audit event. Preview now
  states that truncation is display-only; *Send to me* delivers the complete file privately through
  the bot's Slack DM. Worker/Auto modes now open eligible UTF-8 `.txt`/`.md` files in a full browser
  editor (250,000 characters / 1 MB) through the configured public gateway URL, including a live
  Markdown split preview. One-use file grants exchange for HttpOnly editor sessions, with CSP,
  no-store, CSRF, revalidated authorization/membership/mode, an open-time hash conflict check,
  atomic replace, and audit logging; Full mode remains admin-only. The 3,000-character Slack editor
  stays as the no-public-URL fallback.
- **Per-thread model + effort overrides** (`thread-models.json` / `thread-efforts.json`, next to the
  existing per-thread engine override): the wizard's thread scope pins harness/model/effort for one
  thread only. Run-time precedence: per-run API override → thread → channel/DM → gateway default.
  A harness switch (wizard or `claude`/`codex` directive) drops thread model/effort that don't
  belong to the new engine.
- **Engine-switch context replay is now detection-based**: the thread's session row remembers which
  harness minted it, so ANY switch (wizard thread/channel scope, admin UI, flipped gateway default —
  not just the typed directive) makes the next turn replay the Slack thread into the fresh session.

### Fixed
- **The rename migration's `--verify` over-counted, and there was no way to re-run its repath.** The
  audit counted every string that CONTAINED a pre-rename path, so a finished production migration
  still reported ~56 600 "occurrences" — all of them a path quoted in a message, a tool result or a
  Codex `world_state` snapshot, plus two channel folders with a custom `workDir` that were
  deliberately never moved. It now counts STATE only: per JSON key path (Claude `cwd`; Codex
  `payload.cwd` + `payload.workspace_roots[]` — `world_state` is a per-turn snapshot Codex re-derives
  on resume, so it is content), and per existence (after the move, a recorded path that still
  resolves on disk names a directory that did not move). A project directory is stale when its name
  is no longer the encoding of its own cwd, or that cwd is gone — not when the name merely spells an
  old root. Everything else is reported in a "historical content — left by design" bucket next to
  the `events` log and never reaches the exit code, and the same key allowlist now bounds the
  REWRITE too, so a past turn's `file_path` is never edited. New `--repath` (with `--dry-run`) re-runs
  every rewrite pass against the current roots — database blobs and typed columns, config JSON,
  Claude projects + engine home, Codex index/rollouts/`config.toml`, work-folder text, service files,
  lockdown regeneration — moving nothing, idempotently, and ends with its own audit; it refuses while
  the daemon runs, exactly as the migration does. Production `--verify` now reports 0.
- **Codex fallback no longer inherits a Claude channel model**: a channel pinned to e.g. `opus`
  passed `-m opus` to the Codex fallback turn, which Codex rejects; the fallback now only honors
  Codex-family channel models and otherwise uses the gateway's Codex default.
- **/model picks in template-managed DMs were silent no-ops**: DMs default to the "User" org
  template, and `effectiveMeta` unconditionally replaced the DM's own engine/model/effort with the
  template's — so a DM `/model` pick persisted but never affected a run. A runtime pick made in the
  DM now overrides the template (empty still inherits; template model/effort don't carry over
  across a harness flip).

## [Unreleased] — `/delete` can remove user messages via an admin user token (2026-07-16)

### Added
- **Settings → Slack credentials → Admin User Token (xoxp, optional)**: when set, `/delete` also
  removes messages posted by humans and other apps — `chat.delete` is called with a per-message
  token override (a workspace admin's user token may delete others' messages where workspace
  preferences allow). Write-only (masked on read), validated to be a user token (`xoxp-…`), used
  ONLY by the org-admin-gated `/delete` — never passed to runs or MCP configs. Without it,
  `/delete` keeps its bot-messages-only behavior and the summary explains how to enable full
  deletion; with it, anything Slack still refuses is counted and reported.

## [Unreleased] — `/delete` in-thread command (2026-07-16)

### Added
- **`/delete`** (typed in a thread, org-admin only): deletes every message the bot posted in THAT
  thread — replies first, parent last — hard-scoped to the triggering channel + thread. Messages by
  humans or other apps can't be deleted with a bot token; they're counted and reported in an
  ephemeral summary instead of attempted. Refuses non-admin authors, mid-run threads (stop first),
  and top-level use; deleting a bot-owned thread root also drops the thread's session state like
  `/clear`. Covered by `test/thread-delete.test.js`.

## [Unreleased] — Admin UI redesign: #makeitfuture. brand + UX overhaul (2026-07-04)

### Changed
- **Full admin UI redesign** (`public/` only — zero API/server changes). New #makeitfuture. design
  system: self-hosted Poppins (`public/fonts/`, no CDN), orange `#fe3a02` + dark-teal token palette,
  wordmark shell, inline-SVG icons replacing every emoji in the chrome, branded login page.
- **IA restructure**: Dashboard → **Overview** (4 KPIs, orange hero cost chart with gridlines +
  dated peak); Audit → **Activity** (filterable search/channel/user/engine + paginated runs table;
  duplicate summary cards dropped for a one-line all-time strip); Channels + DMs + org templates
  merged into one **Conversations** section (grouped list with capability color dots, segmented
  All/Channels/DMs filter, fail-soft 30-day cost badges); Schedules → **Automations**.
- **Channel detail rebuilt** as Access / Tools / Runtime / Instructions / Memory: capability
  radio-cards (Full access red-treated + admin-tagged, Custom reveals raw flags), live access help,
  network switch row, filterable MCP/skills checklists with enabled counts, CLAUDE.md / MEMORY.md as
  mono editor cards. The three-save-buttons-with-a-footnote model is now ONE sticky dirty-state save
  bar (file editors keep their own Save, visibly editors); PUT payloads unchanged.
- **Users** is a table (role chips, C/S/T token state, Slack identity) with a right-side edit
  drawer; **Settings** gets a vertical section nav (Connection / Agent defaults / Integrations /
  Access & security / System) over the same single-Save contract presented as a sticky save bar with
  dirty tracking, chip editors for trusted apps + network domains, a red danger zone, and branded
  confirm/info dialogs replacing native `confirm()`/`alert()`.

### Fixed
- **Dashboard bar charts rendered empty**: `.bar-fill` was an inline `<span>` so its width/height
  were silently ignored — every "bar" was a blank track. Fills are now `display:block` and visible.

## [Unreleased] — Channel memory v2, the save loop (2026-07-04)

### Changed
- **Channel memory is now skill-packaged — nothing memory-related in `CLAUDE.md`.** `MEMORY.md`
  becomes a short budgeted index (default 3,000 chars) with `memory/<topic>.md` files for depth,
  linked as `[[topic]]` (an Obsidian-style graph inside the sandbox). The protocol (recall at task
  start, concrete save triggers, end-of-task checkpoint, consolidation) lives in a
  gateway-maintained `channel-memory` skill in each folder — refreshed write-on-change, pruned
  when memory is off. Modeled on Hermes Agent + Claude Code auto-memory; plan in
  the memory-improvement design note (internal repo). (Restored 2026-07-04 after a merge resolution dropped the
  Slice 11 code.)

### Added
- **`update_channel_memory` gateway MCP tool** — `add`/`replace`/`remove` on the index +
  `write_topic` for topic files. Daemon-side write, so saving works in every mode (read channels
  can't write files in-sandbox). Budget is enforced Hermes-style: an over-budget add fails with
  "consolidate first"; responses show a usage meter. The tool description restates the save
  triggers every turn — the always-on lever that makes the agent actually save.
- **Admin UI Memory tab** shows the budget meter and `memory/` topic files; an over-budget manual
  save is allowed but flagged.

## [Unreleased] — Durable channel instructions (2026-07-03)

### Changed
- **Channel `CLAUDE.md` is now the channel's own persistent instructions** — no longer regenerated
  every turn. The gateway upserts exactly one managed block at the top
  (`<!-- GATEWAY-INSTRUCTIONS -->`: global instructions + Slack-format guide + memory note;
  refreshed only when its content changes, self-repairing markers); everything below the end
  marker is user/agent-owned and survives new sessions, `/clear`, and settings changes on BOTH
  engines (AGENTS.md symlink). Legacy generated files migrate once — boilerplate collapses into
  the block, genuine channel text is preserved. Custom (real-project) folders are never
  block-managed. (`src/gateway/folders.js`, design in the instruction-injection note (internal repo).)

### Added
- **`update_channel_instructions` gateway MCP tool** — "add a rule that X" in Slack appends a
  standing instruction to the channel section in any mode (daemon-side write, outside the
  sandbox); `mode:"replace"` is admin-only.
- **Admin UI Instructions tab edits the real file** — the managed block renders grayed-out with an
  "edit in Settings → Behavior" link; the textarea edits only the channel section; saves are
  hash-guarded (409 on a concurrent change, e.g. the agent adding a rule) instead of clobbering.

## [Unreleased] — Claude Tag parity (2026-06-25)

A milestone informed by Anthropic's "Claude Tag" (`comparison-claude-tag.md`): adopt what fits a
confined local daemon — observability, memory, scheduling, light ambient — while deliberately NOT
copying cross-channel auto-memory.

### Added
- **Scope self-check on boot** — the daemon compares the installed app's live bot scopes (read from
  Slack's `x-oauth-scopes` response header on `auth.test`) against `slack-app-manifest.json`. When a
  required scope is missing it logs a warning and DMs every admin the exact "add these + reinstall"
  list, throttled to once per change in the gap. Because it runs on every boot it also fires right
  after `update_gateway`, so an upgrade that needs a new scope announces itself instead of silently
  half-working. (`src/slack/scope-check.js`.)
- **Usage ledger** — one normalized record per run (`usage-YYYY-MM.jsonl`) across interactive,
  scheduled, and background runs: engine, model, tokens, cost, duration. Daemon-side only
  (unreadable from a gated folder). Codex cost is estimated when an admin sets a `$/1M-token` rate.
- **Audit admin tab** — monthly totals, per-channel rollups, and a recent-runs feed over the ledger
  + run logs (`GET /api/audit`, `GET /api/audit/events`). Visibility only — no spend cap.
- **Background-job durability** — jobs persist to `config/bg-jobs.json`; on restart a live job is
  watched to completion and a job that exited while the daemon was down gets an "interrupted by
  restart" continuation, so a thread never silently stalls. (Closes the Slice 7 known gap.)
- **Live TODO checklist** — the agent's own TodoWrite plan renders as a ✓/◐/○ checklist, edited in
  place and left in the thread as a record (previously discarded).
- **Folder-scoped agent memory** — an opt-out `MEMORY.md` per channel folder that the agent reads
  and updates across that channel's threads. Single-folder (no cross-channel bleed); Claude's global
  auto-memory stays off. Non-bash channels get only a narrow `Write(MEMORY.md)` permission.
- **One-time ("run at") schedules** — `create_schedule` accepts `in_minutes`/`run_at` to fire once
  and auto-delete (e.g. "remind this channel in 2h").
- **Scheduler guardrails** — minimum recurring interval (admin setting, default 60 min) rejects
  runaway crons; per-channel enabled-schedule cap + a tick concurrency ceiling.
- **Provenance preamble** — each turn tells the agent who requested it and where (metadata, not an
  instruction), so it can address people correctly.
- **`@bot status` / `/status`** — a compact report of a channel's live background jobs, scheduled
  work, and warm/in-flight sessions.
- **Per-channel org-default token opt-out** (`meta.noDefaultTokens`) — a sensitive channel refuses
  the broad gateway-wide tokens; channel/user tokens still apply.
- **Dynamic assistant suggested prompts** — derived from the bound channel's MCP servers + skills
  (and refreshed on context change) instead of two hardcoded lines.
- **Opt-in no-response nudge** (`meta.nudges`) — one gentle reminder in a thread that has gone quiet
  past a window (default 24h). Strictly single-thread; never scans other channels.
- **App Home tab** — a read-only orientation dashboard (your access level, channels the bot works
  in, admin-UI link). No secrets.

### Changed
- The in-progress **activity log collapses** to a one-line summary on completion instead of being
  deleted, leaving a compact record above the answer.
- Slack app manifest: `home_tab_enabled`, `app_home_opened`, and the `/status` slash command.

## 2026-06-23
- **Org-default** Composio tokens as the final fallback (channel → user → org).
- **Per-channel clean mode**: run bare for the lowest token cost (no MCP servers, skills, or
  favorites block) — closest to the model's base prompt.
- Background-jobs **auto-continue** shipped (Slice 7): the daemon owns long shell work and re-injects
  a continuation turn into the same thread when it finishes.
- **Multi-agent hygiene**: the 🤖 mention-reaction only auto-engages this agent in threads it owns.
- Settings split into 5 sub-tabs; clarified channel-access wording.

## 2026-06-22
- **Trusted bot apps** allowlist — let integrations (e.g. Make.com) trigger runs despite carrying a
  `bot_id`, still requiring a real @mention from an approved user.

## 2026-06-18 – 2026-06-19
- **Interactive permission approvals** in Slack (approve once / for this thread / forever / deny).
- **Per-channel modes**: Allow Bash (sandboxed shell + file edits), Allow Network (sandbox egress
  for `git push`/`gh`), Auto mode (autonomous, prompts auto-approved, still sandboxed); `/mode`
  command + mode badge.
- **Codex** engine integration matured: sandbox mirrors the channel mode; auto-fallback to Codex
  when Claude hits its usage/session limit; per-channel + per-thread engine selection via a
  `claude`/`codex` message directive.
- **Replies as plain Slack mrkdwn** (tables → code blocks, `##` → bold) — fewer "Show more" folds.
- **Mention-by-reaction** (react 🤖 to treat a message as a mention; configurable emoji).
- Admin UI redesign: left sidebar + master-detail Channels/DMs; channel detail sub-tabs.
- Cron schedules gained per-schedule notify targets + a "Running: <title>" announcement with the
  result threaded under it.
- Resume footer shows a copyable `cd … && claude --resume` command.

## 2026-06-17 — v1.0.0 (foundation)
- **Core gateway**: Slack Socket Mode (@slack/bolt) across DM / group DM / public / private channels;
  DM needs no mention, elsewhere requires an explicit @bot mention; spawns headless `claude -p` in a
  per-conversation **gated folder** (filesystem sandbox, MCP allowlist, persistent memory off).
- **Thread-scoped sessions** (new thread = new session; replies resume) + a **warm session pool**.
- **Per-user Composio token** injected per message author at spawn (`x-consumer-api-key`) — never
  shared, persisted to channel settings, or logged.
- **Approval-based authorization**: admins + approved (MakeItFuture-list) users; unknown users denied
  everywhere unless granted per-channel.
- **Admin web UI + REST API**: per-channel allowedUsers / allowedMcps / skills / mode; per-user
  tokens (write-only, masked); Settings page for Slack tokens, keepalive, MCP URLs — applied live
  with no restart.
- **Channel cron schedules** via a scheduler MCP tool; **admin MCP tools** to manage a channel's
  allowed servers, working folder, and modes from chat.
- **Image/file attachments** downloaded into the gated folder for Claude's Read tool; native Slack
  **Assistant status** shimmer; **stop**/`/stop`/stop-reaction to interrupt a run.
- Per-channel **Agent instructions** (`CLAUDE.md` + `AGENTS.md` symlink); Skills Manager favorites
  injected into `CLAUDE.md`; visible working folders under `~/Slack Agent/<channel>`.
- Optional **admin-UI password**; one-command installer; encrypted config **backup/restore**;
  **launchd** service with `npm run update`.

### Fixed — Slack Connect running indicator

Use the sender's workspace for streaming replies in shared channels and clear the native running status after delivery, including stream failures, without allowing an older turn to clear its successor.

### Fixed — rootless Podman system-service setup

Keep container cgroups inside the delegated daemon service, preserve private temporary backing across restarts, and run offline resource-limit probes with distinct runtime failure diagnostics. Preserve operator Podman configuration and document idle recovery for existing stores.

### Added — bulk discussion forks

- Agents can propose multiple topic forks in one approval card. Approved forks inherit the source context, appear separately in Activity and link back to a parent index; duplicate clicks and partial failures are handled explicitly.

## Unreleased — incoming iPhone calls

- Add approval-gated agent calls to the requesting person's iPhone, with optional durable delay,
  owner-scoped registration, single-use answer/decline invitations and APNs VoIP delivery.
- Add private APNs configuration and lifecycle notices; existing voice calls handle accepted calls.
- `call_user` no longer posts an approval card for a call that cannot ring (not configured, no
  registered iPhone, a call already pending): the agent is told why at once. An approved call that
  cannot be placed now marks its card failed instead of applied.
- A missed/declined/failed call notice that cannot be posted is retried with a growing wait (up to
  30 minutes) and abandoned with one audit event six hours after the ring, instead of being
  retried every five seconds without end.
- Add strict TypeScript modules using Node 24's built-in type stripping, CI type checking and
  mixed JavaScript/TypeScript static checks and test discovery. No runtime dependency is added.
