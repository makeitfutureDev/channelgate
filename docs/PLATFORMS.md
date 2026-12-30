# Chat platforms

## Message activation emoji settings

Admin Settings → Agent defaults → **Message activation reactions** stores independent values for
Slack, Microsoft Teams and Google Chat. Comma-separated entries are supported; a blank list resets
the platform defaults. Slack uses emoji names (such as `robot_face` or `rocket`). Teams accepts
reaction IDs or pasted Unicode; its robot/Alien/Like/Heart families and single-code-point reference
IDs are matched across native and Graph forms. For other named Teams IDs, include the pasted
Unicode emoji as another entry because Graph can return Unicode rather than the picker name.

Teams saves take effect in reaction matching without reconnecting. The separate **Observe edits
and robot reactions on all messages** option, installed app consent and healthy notification
subscription are still required for reactions on unmentioned group/channel content. Changing an
activation list does not change Stop/Tick controls. Old history and pending requests from a prior
selection do not activate after a change; add a fresh reaction after saving.

Google Chat stores a Unicode-only selection (default 🤖). Chat apps receive no interaction event
for a reaction, so the selection acts only once **reaction events** are enabled (Google Chat →
Setup step 8): Google Workspace Events subscriptions then deliver each space's reactions.

ChannelGate speaks to three chat surfaces. Slack is GA; Google Chat and Microsoft Teams are in
**Beta**. Features are built once in the core for all three; the differences that remain, each
with its reason, are in *What works where* below and in the parity pages.
Google Chat has been exercised against a live tenant; Teams still needs live tenant acceptance.

Slack, Teams and Google Chat send foreground chat messages through the TypeScript dispatcher in
`src/gateway/message-flow.ts`. The native entry points verify and register the incoming event.
The dispatcher checks the author's channel access and the thread's admin-only restriction
before handing the message to command handling or turn execution.

For an engine turn, the dispatcher sequences attachment preparation, session queue ownership,
execution and final delivery. Slack prepares files before queueing so its durable run record
can recover the same inputs. Teams and Google Chat prepare files after acquiring the queue
so Stop can cancel preparation. Each adapter supplies the provider's file operations,
progress updates and reply formatting. Queue ownership lasts through the final reply.

## The same turn on every chat system

Around the run, one turn lifecycle (`src/gateway/turn-lifecycle.ts`) does the same for Slack,
Teams and Google Chat; a chat system supplies ports (its progress surface, its durable record of
the message, how it posts), never the sequence. Since 0.7.3 that gives every chat system:

- the run audit events of the Audit feed (start, done, error, automatic resume, harness-switch
  ask), the background memory review after a delivered answer, and the 🩺
  self-diagnosis thread when a run fails and a diagnosis channel is set;
- one automatic resume after the harness process dies, the stopped request carried once into
  your next message, an empty result reported as an error naming the harness that ran, and one
  re-run of a request a gateway restart interrupted (Teams also offers **Run again** after that);
- the *ask before switching harness* card when Settings → *How a failover happens* is Ask;
- question forms (`ask_questions`), the approval card (one **Approve** button per scope the
  decider may give, the requester named, the decider named once decided) and the user-approval
  card for a person who is not a ChannelGate user yet, all drawn from one neutral card model
  (`src/platforms/ui-intent.ts`) and decided through one card action router
  (`src/gateway/card-actions.ts`);
- **📊 Dashboard** and **📞 Call** under a reply, `/dashboard`, `/home` and `/call`: a private
  link for whoever asks, when they may talk in the conversation; **⏰ Automation** on an
  automation's post and its typed twin `/automation` (in the post's thread, or `/automation <id>`),
  a private link to that automation's settings under the same rule;
- the typed settings commands (`/mode`, `/auto`, `/clean-mode channel`, `/network`, `/vpn`, `/workdir`,
  `/folders`, `/drive`, `/agent-description`, `/agent-examples`, `/agent-hidden`, `/my`, `/model`,
  `/license`, `/effort`, `/harnesses`), one rule and one audit through the settings layer;
- admin standing (below, *What works where*) and the Composio membership card for each chat
  system's own toolkit.

Where a connection cannot deliver a click (Google Chat over Pub/Sub), a card takes its link rung
(`src/platforms/ui-plan.ts`): the one person who may decide gets signed, single-use browser links
privately. What still differs, and why, is in `docs/TEAMS-PARITY.md` and
`docs/GOOGLE-CHAT-PARITY.md`.

---

The TypeScript dispatcher in `src/gateway/chat-feature.ts` handles `/harnesses` across all three
surfaces and `ask #name` on surfaces with agent-directory support. Add shared plain-text features to `dispatchMessageText` in this module, with each feature
checking its required surface capabilities. The transport passes the admitted author and conversation and supplies its own reply function. Agent mail checks current
membership at send time; the harness command checks the administrator role and license policy.

## Google Chat (Beta)

**Transport: Pub/Sub pull or the HTTP endpoint — one of them, as the Chat app is configured.** A
Chat app has exactly **one** connection setting, and ChannelGate's Settings → Google Chat →
**Connection** must name the same one:

- **Cloud Pub/Sub.** Google publishes your Chat app's events to a topic you own, and the daemon
  pulls them over an outbound HTTPS connection: no inbound endpoint, no tunnel, no firewall rule —
  the same posture as Slack's Socket Mode. Google delivers **no card clicks** and documents **no
  dialogs** on this connection, so ChannelGate shows no action buttons there: answers list the typed
  commands (`/files`, `/secrets`, `/settings <option> <value>`, `/sendfile <path>`, `/stop`,
  `/jobs`), settings and variables open in private browser pages, and approvals, question forms
  and the *ask before switching harness* choice arrive as private signed links (none of the three
  is offered there while Settings → *Approval links* is off).
- **HTTP endpoint URL** (step 9). Google POSTs every interaction event — messages, membership,
  commands and clicks — to `<Public URL>/api/googlechat/events`, each request signed with a Google
  ID token that the endpoint verifies before anything else happens, and waits for a synchronous
  answer. Buttons work, and **Settings**, **Variables**, **Files** and `/model` open as native
  dialogs. The Pub/Sub topic
  and subscription become **optional**: they are needed only for reaction and edit events
  (Workspace Events, step 8).

`buttons` and `modals` are therefore live capabilities: only a transport running on the HTTP
endpoint connection confirms them (`src/config/chat-config/googlechat-connection.ts`).

### Setup

1. **Google Cloud project:** enable the *Google Chat API* and *Cloud Pub/Sub API* in the same
   project. Keep its project ID for the resource names below.
2. **Pub/Sub topic and subscription:** create a topic such as `chat-events`, then attach a
   **Pull** subscription such as `chat-events-sub`. The resource names have different forms:
   `projects/<project>/topics/<topic>` and `projects/<project>/subscriptions/<subscription>`.
3. **ChannelGate service account:** create a service account in the project and download its JSON
   key. On the **subscription's Permissions** panel, grant that account **Pub/Sub Subscriber**
   (`roles/pubsub.subscriber`). This is the identity ChannelGate uses to pull events and call the
   Chat API; keep its JSON key private.
4. **Chat app** (Google Chat API → Configuration): set its name, avatar, description, and
   **App status → Live - available to users**. Enable interactive features, including direct
   messages and, for spaces, *Join spaces and group conversations*. Set **Connection settings →
   Cloud Pub/Sub** to the full topic name `projects/<project>/topics/<topic>`. Set visibility so
   the intended testers can find the app, enable error logging, and **Save**.
5. **Google Chat publisher:** on the **topic's Permissions** panel, grant **Pub/Sub Publisher**
   (`roles/pubsub.publisher`) to the identity for the Chat app's configuration mode:
   - **Google Workspace add-on:** copy **Service account email** from the Chat API Configuration
     page's Cloud Pub/Sub connection settings (it may look like
     `service-<project-number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`). Grant that **exact**
     address the publisher role on the topic. This is separate from the JSON-key account in step 3.
     If the add-on checkbox is already selected and disabled, leave it selected; this mode works
     with ChannelGate.
   - **Standalone Chat app:** grant `chat-api-push@system.gserviceaccount.com` the publisher role
     on the topic. Google instructs you to clear *Build this Chat app as a Google Workspace
     add-on* when configuring a new standalone app. This publisher is **not** the one to use for
     an add-on.
6. **ChannelGate:** in Settings → Chat connections → *Google Chat*, paste the JSON key from step 3,
   choose **Connection → Cloud Pub/Sub**, enter `projects/<project>/subscriptions/<subscription>`,
   **Save**, then **Connect**. A *Connected — Pub/Sub connection (pulling …)* status confirms the
   subscription can be polled; it does not establish that Google Chat can publish to the topic.
   (For an endpoint-only setup skip steps 2, 3's subscription grant and 5, and follow step 9.)
7. **Test:** add the Chat app to a space or open a direct message, then send a **new** message
   mentioning it in a space. Check for an actual ChannelGate reply. The sender must also be an
   approved user in ChannelGate's **Users** settings; otherwise the app responds that the user
   is not approved.

If the pull fails with `403`, recheck the step 3 **subscription** grant and reconnect. If it is
connected but receives no messages, recheck the step 5 **topic** grant for the app's actual mode,
then verify the Chat app is Live, interactive features are enabled, and its configured topic name
matches step 2. Google's [Workspace add-on Pub/Sub guide](https://developers.google.com/workspace/add-ons/chat/quickstart-pubsub),
[standalone Chat app Pub/Sub guide](https://developers.google.com/workspace/chat/quickstart/pub-sub),
and [Chat troubleshooting guide](https://developers.google.com/workspace/chat/troubleshoot-chat-apps)
cover these distinct configurations.

The app's own `users/…` id is learned automatically the first time it is added to a space or is
mentioned alone in a message, and remembered across restarts; the optional field exists only to
short-circuit that.

8. **Optional — reaction controls (🤖 start, 🛑 stop, ✅ acknowledge) and the edit trigger.** A
   Chat app never receives an interaction event for a reaction or an edit; Google delivers both only through
   [Google Workspace Events subscriptions](https://developers.google.com/workspace/events/guides/events-chat).
   ChannelGate creates and maintains one per space the app belongs to, with **app authentication**
   (generally available since 2026-03-31), so no user has to sign in:
   1. Enable the **Google Workspace Events API** in the same project
      (`https://console.cloud.google.com/apis/library/workspaceevents.googleapis.com?project=<project>`).
   2. Configure app authentication with administrator approval for the scope
      `https://www.googleapis.com/auth/chat.app.messages.readonly` (Google's
      [authorization guide](https://developers.google.com/workspace/chat/authenticate-authorize-chat-app)):
      add the scope under **OAuth Scopes** in the project's *Google Workspace Marketplace SDK → App
      Configuration*, then have a Google Workspace administrator **grant** the app's data access in
      the Admin console (*Apps → Google Workspace Marketplace apps → Apps list → the app → Data
      access*). Without that approval the subscriptions fail; messaging is unaffected. The same
      approval lets agents read earlier public messages of their own conversation with the
      `conversation_history` tool, with or without a reaction topic.
   3. **Register the ChannelGate service account for that scope.** The Marketplace grant covers the
      OAuth clients Google lists for the app (the *Google Workspace Marketplace Integration Client*),
      which is not the step 3 service account. Find the service account's numeric **OAuth 2 Client
      ID** (IAM & Admin → Service accounts → the account → *Details*, or `client_id` in its JSON
      key), then in the Admin console open *Security → Access and data control → API controls →
      Manage Domain Wide Delegation* (`https://admin.google.com/ac/owl/domainwidedelegation`),
      **Add new**, enter that client ID and the scope
      `https://www.googleapis.com/auth/chat.app.messages.readonly`, and **Authorize**. The scope is
      app-only, so this lets the account act as the app, not impersonate users. Until this entry
      exists, Google answers every space read and subscription with `403 The administrator must
      grant the app the required OAuth authorization scope for this action.` even though the
      Marketplace app shows *Status: Granted*. A newly added entry can take a few minutes to apply.
   4. **Let Google publish to the topic.** On the **topic's Permissions** panel, grant **Pub/Sub
      Publisher** (`roles/pubsub.publisher`) to **both** `chat-api-push@system.gserviceaccount.com`
      **and**, for a Workspace add-on, the add-on's Configuration-page service account
      (`service-<project-number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`). A Pub/Sub-connected
      app already has one of them from step 5; an **HTTP endpoint** app (step 9) never needed step 5,
      so its topic usually has neither. Without the grant every subscription fails with
      `400 You don't have permission to access Pub/Sub topic projects/<project>/topics/<topic>, or the
      topic doesn't exist.` Events then arrive through the subscription ChannelGate already pulls.
   5. In Settings → Chat connections → *Google Chat*, enter **Reaction events topic**
      `projects/<project>/topics/<topic>` (the same topic), **Save** and **Connect**. With the HTTP
      endpoint connection, also save the **Pub/Sub subscription** on that topic (steps 2–3): it is
      then used only for these events, and without it the topic is ignored with a warning. The status
      line reads `reactions N/M spaces` once subscriptions are active, or names the error.
   6. **Check it.** Reactions work only in **spaces and group chats**: Google refuses app-authenticated
      subscriptions for one-to-one direct messages (`403 App authentication with a service account can
      only be used for subscriptions targeting a space or group chat, but not a direct message.`), so
      each direct message the app is in is reported as a failed space and a reaction there never
      arrives. That error alone is expected; any other error names the step above to revisit. ChannelGate
      retries every 30 minutes, or immediately on **Connect**; then add a **fresh** reaction — one
      made while subscriptions were failing is never delivered.

   Subscriptions carry the reaction data, which Google caps at four hours, so ChannelGate renews
   each one about hourly, reactivates suspended ones, recreates expired ones, retires those for
   spaces the app left, and reconciles on startup, on joining a space and on Google's lifecycle
   events. Reactions made while the gateway is down for longer than that are not delivered.

   The same subscriptions deliver message updates (`google.workspace.chat.message.v1.updated`), so
   this step also enables the **edit trigger**: editing a message in a space to add a mention of
   the app runs it once, as its author, like a new mention. No extra setup is needed; subscriptions
   created before this existed gain the event type in place on the next reconciliation. An edit
   acts only within an hour, on a message under six days old that the app has not already
   handled, and only once the app's own `users/…` id is known (above).

   The same `message.v1.created` events let a person who turned on *Start on voice clips in agent
   threads* start the app with a voice clip replied into a space thread where it answered last,
   without a mention (`src/platforms/voice-auto-start.ts`); other apps' posts in that thread,
   seen through the same events, keep it out.

9. **HTTP endpoint connection — buttons and dialogs.** Card and button clicks reach a
   Chat app only through an HTTP endpoint connection
   ([Google's connection settings](https://developers.google.com/workspace/chat/configure-chat-api);
   the Workspace Events API has no click event type). ChannelGate serves that endpoint on the same
   HTTPS listener as the admin UI and the Teams webhook:
   1. Set the gateway **Public URL** (Settings → Gateway & runtime). The Google Chat card then shows the
      endpoint, `<Public URL>/api/googlechat/events`.
   2. **Workspace add-on apps:** in Settings → Google Chat, enter the **Chat app service account**
      — the *Service account email* shown under Connection settings on the Chat API Configuration
      page (`service-<project-number>@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`, the step 5
      identity). Google signs every endpoint request as that account; ChannelGate accepts no other
      sender, so the field is required for an add-on. **Standalone apps:** set the app's
      *Authentication Audience* to **Project Number** and enter the **Google Cloud project
      number** here. That is the recommended setup, because it is the only standalone form that
      names *your* app (see "Which requests the endpoint trusts" below). The *HTTP endpoint URL*
      audience still works with the field left empty, with the limit described there.
   3. Choose **Connection → HTTP endpoint URL**, **Save**, then **Connect** (the endpoint is armed
      at connect time; the status line reads `HTTP endpoint connection (https://…/api/googlechat/events;
      buttons and dialogs)`). The Pub/Sub subscription may be left empty; keep it (and the topic)
      only for reaction and edit events (step 8). Always choose the connection explicitly: when it
      is unset and a Pub/Sub subscription is saved, ChannelGate assumes **Cloud Pub/Sub**, so an
      installation upgraded from a release that inferred the endpoint from the Public URL comes back
      as `Pub/Sub connection (…; buttons and dialogs unavailable …)` until **HTTP endpoint URL** is
      selected and saved.
   4. On the Chat API Configuration page set **Connection settings → HTTP endpoint URL** to that
      exact URL (for a standalone app choose the *Project Number* authentication audience, matching
      the project number you entered; choose *HTTP endpoint URL* only if you left it empty) and
      **Save**.
   5. **Test:** mention the app, then press **Files** under its answer: a "Conversation files"
      dialog only you can see must open with no red error line. Press **Settings**: a settings
      dialog must open. Switching both settings back to the topic restores the Pub/Sub behaviour;
      the endpoint keeps answering `401` to anything Google did not sign for this app.

   Every request is verified before it is read: RS256 against Google's published keys, issuer
   `accounts.google.com`, audience equal to the configured endpoint URL (or the project number for
   the standalone JWT form), `email_verified`, and the sender exactly as configured. Requests that
   fail answer `401` with no detail; an endpoint with no Public URL answers `503` naming the remedy.

   **Which requests the endpoint trusts.** Google signs an endpoint request in one of three ways,
   and they are not equally specific:

   | The Chat app | Token | What it proves |
   |---|---|---|
   | Workspace add-on | Google ID token from the app's own service account, audience = the URL | This app sent it |
   | Standalone, audience **Project Number** | JWT from Google's Chat account, audience = your project number | An app in your project sent it |
   | Standalone, audience **HTTP endpoint URL** | Google ID token from the shared `chat@system.gserviceaccount.com`, audience = the URL | *Some* standalone Chat app whose endpoint is this URL sent it |

   The third form carries nothing that identifies your app: anyone can create a standalone Chat
   app in their own Cloud project, point it at your endpoint URL, and Google will sign its events
   the same way. Those events are genuine Google events about that other app's own spaces and
   people, and a sender who is not an approved user here is still refused, but the endpoint has
   accepted and queued a request your app never sent. Use the first or second form.

   ChannelGate narrows the third form on its own: as soon as it has verified one request signed
   the first or second way, it refuses the shared-account form from then on (`401`, logged as
   `shared Chat account refused: this app signs as itself`). That is remembered across restarts
   for as long as the same project number or app service account stays saved. If you move a
   standalone app back to the *HTTP endpoint URL* audience, clear the project number in
   Settings → Google Chat and reconnect, or its requests are refused. While the connection can
   verify by URL audience only (neither field saved), the status line and the connect log say so.
   Google waits at most 30 seconds for a synchronous reply. Ordinary events are acknowledged with an
   empty object as soon as they are durably queued, and everything ChannelGate says back goes
   through the Chat REST API, exactly as for a pulled event. **Dialog** events are the exception:
   only the synchronous answer can open, update or close a dialog, so they are handled inside the
   request (a 25-second budget) and answered with Google's documented shapes —
   `actionResponse { type: DIALOG, dialogAction }` for a standalone app, `action.navigations`
   (`pushCard` / `endNavigation: CLOSE_DIALOG`) for a Workspace add-on. They never enter the
   durable inbox, so a dialog's form (which may hold a credential) is never stored.

10. **Optional — code spaces (`code_channel`, action `open`).** Google Chat has no code-channel product, so
    a code space is a NEW named space the app creates for one task with **app authentication**
    ([`spaces.create`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces/create),
    [`spaces.members.create`](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.members/create)).
    Both need scopes a Google Workspace administrator approves once, so the feature is **off** until
    you say that approval exists:
    1. Add `https://www.googleapis.com/auth/chat.app.spaces` and
       `https://www.googleapis.com/auth/chat.app.memberships` to the app-authentication scopes of
       the ChannelGate service account (the same Marketplace SDK configuration as step 8), have
       a Workspace administrator **approve** them, and add both scopes to the service account's
       domain-wide delegation entry (step 8, sub-step 3). ChannelGate mints them on a separate token, so a
       missing approval never affects messaging, reactions or history reads.
    2. In Settings → Chat connections → *Google Chat*, tick **Code spaces** and **Save** (applies at
       once, no reconnect; `GOOGLE_CHAT_CODE_SPACES=1` in `.env` does the same when the setting
       was never saved).

    Off, a request is refused before any approval card with this remedy. On but unapproved, Google
    refuses the token or the call and the card's outcome names the scopes. Card buttons need step 9
    (otherwise approve on the admin UI's Approvals page).

### Notes and limits

- **Code spaces** (with Setup step 10): in a thread of a named space, a requester's explicit ask
  makes the agent call `code_channel` (action `open`); the requester (or an admin) approves the card. The
  gateway then creates the space (named after the task unless a name was given; a name already used
  in the organization gets a numeric suffix), adds the requester — as a space manager when Google
  accepts the role, else as a member; the app itself is never a manager of a space it creates —
  registers it as a child of the origin space (same folder, access policy, secrets, skills and mode,
  re-projected on every message), creates the task branch `code/<slug>` in a worktree when the folder
  is a git repository, posts an opening message and runs the first turn there as the requester (with
  the origin thread's earlier messages when the history scope of step 8 is approved). The whole
  space is one engine session; replies go into the thread of the message answered, and people must
  @-mention the app there like in any space. There are no artifact tabs or context bar:
  `code_channel` action `update` renames the space, posts the pull-request link or a per-file summary of the
  branch's changes. Action `archive` (a card anyone working there approves) posts the wrap-up
  in the space and in the origin thread, renames the space `Archived: …` and makes the gateway
  refuse further work there; the space is never deleted (that would need `chat.app.delete` and
  destroys history) and the task branch stays. The app cannot add people outside the organization;
  teammates are added from the space's member list.
- **Attachments in:** files uploaded directly in Chat are downloaded through `media.download`. A file
  shared from the Drive picker needs a user-OAuth Drive scope ChannelGate deliberately does not
  request — those are reported as skipped rather than silently dropped.
- **Workspace files out:** `/files`, `/sendfile <path>` and agent `share_file` provide private
  source-space file controls with text/Word previews and browser download/edit/upload links.
  Browser links require Public URL; this does not upload files to Drive or publish public links.
  The file is not attached to the Chat message: Google's `media.upload` accepts only user
  authentication, never the app's service account.
- **Threads:** in a space, threads are honoured. In a DM, Google mints a *new* thread for every
  top-level message, so a thread seen for the first time is treated as the main flow (one continuous
  DM session) and a thread you explicitly reply into — under your own message or under the app's
  answer — becomes a real side thread. The app remembers the last 1,000 DM threads across restarts.
- **Thread forks:** in a named space that uses threads, `/fork <new message>` and an approved
  `propose_thread_forks` card (**Create N forks**, requester or admin, Auto mode included) post
  each fork as a new top-level message — a new thread — and run its opening request there as the
  requester from a copy of the source thread's engine session; the source thread gets the links.
  The copy waits for the source's running turn, and later messages to the source wait until every
  child has its copy. DMs, group chats and spaces without threads are refused with the reason.
  `/fork :shortcut <new message>` forks onto the runtime an admin model shortcut names; onto
  another license or harness the new thread starts fresh from the source thread's recent messages,
  which needs the `chat.app.messages.readonly` app-scope approval (refused with the reason
  without it).
  Over the HTTP endpoint the card's buttons decide it; over Pub/Sub the requester gets private
  signed decision links (or decides on the admin UI's Approvals page).
- **Editing and pacing:** 1 write/sec per space, shared with every other app in it. ChannelGate
  paces its own writes to each space one second apart, retries rate limits and server errors with
  jitter (honoring `Retry-After` up to 30 s; longer waits fail with the wait named in the log) and
  never posts a retried message twice (`requestId`). Deleting leaves a tombstone, so ChannelGate
  edits rather than deletes; a leftover working message becomes "Finished — the answer is below".
- **Reminder and schedule pings:** a channel-wide notify mentions the whole space
  (`users/all`); a notify for one person mentions them by their Chat user id (the space roster maps
  a stored email to it). Slack's `<!channel>` / `<@U…>` markup is never copied into Chat.
- **Formatting:** Markdown tables and `#`–`###` headings render; a deeper heading is sent as `###`.
  Single newlines are sent as hard line breaks.
- **Private controls:** app-authenticated `privateMessageViewer` keeps settings launchers, files
  and browser credential-entry links visible only to their requester in the original space. The
  settings dialog is visible only to whoever opened it and is the private settings window: personal
  and organization variables, the person's own connections and email accounts, and new credential
  values (never shown or prefilled; Google Chat cannot mask the field while typing). Opened
  controls and dialogs expire after 15 minutes of inactivity; reply menu buttons are sealed and
  remain usable after restarts.
- **Long button labels:** a button row with a label wider than 48 columns is shown as numbered
  text with numbered buttons, so nothing is silently cut at Google's 80-character limit.
- **Commands:** `/help` shows compact expandable Cards v2 with a full-text fallback. `/settings`,
  `/secrets` and `/model` open settings tabs and separate channel/session runtime scopes. The
  runtime tab and the typed `/model` and `/license` commands select harness, engine license, model
  and effort as described for `/model` under Microsoft Teams below. In spaces
  mention the bot before a typed command; configured registered slash-command events also work.
  `/home` (the conversations you can talk in, your open conversations, an Activity sign-in link),
  `/dashboard` (your own Activity sign-in link), `/call` (a private link to a voice call about
  this conversation), `/automation` (a private link to the settings of the automation whose post's
  thread it is typed in, or `/automation <id>`; over Pub/Sub an automation's post lists this line
  instead of its ⏰ Automation button) and `/pending` (the follow-up digest on demand) answer in a private message
  only the asker sees,
  in the same thread; register them as Chat slash commands too if you want them in the menu.
  The typed settings commands (`/mode`, `/auto`, `/network`, `/vpn`, `/workdir`, `/my` and the
  rest listed under *The same turn on every chat system*) answer as on Slack and Teams.
  Over the HTTP endpoint, `/settings` and `/secrets` post a private **Open settings** / **Open
  variables** launcher and the reply menu's **Variables** / **Settings** open the dialog directly;
  over Pub/Sub they answer with the typed commands and private browser links. No credential value is
  ever shown or prefilled. Stop/status use a separate durable control queue. Over the HTTP endpoint
  a request queued behind busy work gets a **Steer conversation** / **Cancel request** card (its
  sender or an admitted admin) and a background job's started notice carries **Check status**,
  answered privately; over Pub/Sub the queue notice is text and `/jobs` lists the conversation's
  running jobs privately on both.
- **Reactions** (with Setup step 8): the configured start emoji on a person's message runs its text
  as the **reactor**, and on the app's answer continues that task; 🛑 on the request or the working
  message stops that session's active and queued work, including a turn already running, whoever
  asked for it (any person the conversation admits, as on Slack); ✅ acknowledges a tracked reminder, or on any other message marks that
  conversation done in the reactor's Activity (the starter) or dismisses it from their list (another
  participant). The reactor's `users/…` id maps to the
  gateway user whose messages Google has delivered before (unknown or ambiguous ids never act) and
  then passes the ordinary authorization gate. A Stop older than 10 minutes, a start older than an
  hour, a Tick older than a day, a removed reaction and a redelivered event never act; reacted text
  is content, never a command. Reacting on another app's message never starts a run.
- **Replies:** a temporary working line (edited with a compact elapsed/"Still connected"
  heartbeat, since Chat has no typing indicator) becomes the final answer. In group chats and
  unthreaded spaces, quote the request or a bot reply with a top-level `/stop`, `/status` or
  `/clear` to reach that turn; in threaded spaces send them in its thread. Space/group answers mention
  the requester and have Files/Variables/Settings, Dashboard, Call (while voice calls are on) and
  referenced-file buttons below compact stats; over Pub/Sub the menu lists the typed commands.
- **Composio SDK mode (Enterprise):** a Google Chat author is the Composio user
  `googlechat:<project>:user:users/<id>` and a space `googlechat:<project>:channel:spaces/<id>`,
  where `<project>` is the `project_id` of the saved service-account key. The author is named by
  the immutable `users/<id>` the gateway records from Google's own events — never the e-mail,
  which an administrator can rename or reassign — so an author is connected after their first
  message to the app. DMs receive only `composio-user`. Moving the Chat app to another Cloud
  project starts new identities: accounts connected under the old project stay in Composio but no
  longer attach.

---

## Microsoft Teams (Beta)

In a Teams channel, `/fork <opening request>` starts a new reply chain from the current agent
session. An agent can also propose up to ten titled forks in one approval card. After approval,
each child opens under a separate top-level channel message with a link back to the source and
runs as the original requester. The source receives the links. Personal and group chats are flat
in this integration. The child uses native session copying on Claude and Codex; reading source
messages for history fallback requires the existing Teams history setup.

**Transport: Bot Framework (public HTTPS endpoint).** ChannelGate receives Teams messages only
as inbound POSTs from Azure Bot Service. Teams CLI 3.1.0 adds an experimental *Socket Mode*
(`--messaging-mode socket`, limited by Microsoft to new bots); ChannelGate does not implement it,
so keep the app on the HTTP endpoint. The daemon already terminates public HTTPS for the admin UI
and the run API, so the endpoint rides that server. Requests are authenticated against the Bot Framework JWKS (`src/platforms/msteams/verify.js`)
before anything else happens; that check is the entire authentication boundary for this surface.

> An **Azure Relay Hybrid Connection** would remove the public-URL requirement (the daemon holds an
> outbound websocket and the Relay tunnels POSTs down it). It is a transport swap in FRONT of the
> same handler — everything behind it is unchanged — and stays on the roadmap.

### Setup

Use Microsoft's [Teams Developer CLI](https://learn.microsoft.com/en-us/microsoftteams/platform/teams-sdk/get-started/quickstart-register)
to create the bot registration and Teams app together. These commands were checked against CLI
3.1.0 (released 2026-11-06), which needs Node.js 22.12 or later; install the stable package below.
An older install updates with `teams self-update` (or the same `npm install -g` command), and
`teams status` now says when the CLI is outdated. The normal Teams-managed bot path does not need
an Azure subscription or a hand-built manifest.

Before starting, identify the target ChannelGate installation and its public HTTPS origin. If
multiple gateways exist, do not use the current checkout's URL or settings for another bot.
You need a Microsoft 365 account permitted to register the app and install custom Teams apps.

1. **Install and sign in to the Teams CLI:**

   ```sh
   npm install -g @microsoft/teams.cli
   teams --version   # 3.1.0 or later
   teams login --device-code
   teams status
   ```

   Open the URL printed by the CLI, enter its short-lived code, and sign in to the intended
   organization. Keep the login process alive until it confirms success, then check the account,
   tenant and custom-app upload status with `teams status`. A browser saying "done" alone is not
   proof the CLI authenticated. On a desktop, `teams login` also supports browser sign-in.
   If `teams` is not found after installation, add the npm global prefix's `bin` directory to
   your shell's PATH (`npm prefix -g` prints the prefix).

   When an assistant runs this flow, it must keep the same interactive process alive, provide
   the code in a progress message, and poll until success or expiry before ending the turn.
   An expired code needs a fresh login. Do not request passwords or authentication tokens in chat.

2. **Create the public event URL.** Teams cannot deliver events to `localhost`. For production,
   set Settings → Gateway & runtime → *Public URL* to the daemon's public HTTPS origin. For local use,
   expose the daemon with a persistent HTTPS tunnel and use that origin. The Admin UI shows the
   resulting endpoint: `<public-url>/api/teams/messages`.
3. **Generate the bot and Teams app with that endpoint.** Run this in a private operator terminal;
   creation can print the client secret. Change the display name to your bot's name. To capture
   credentials, add `--env /absolute/private/path/teams.env` with a protected destination outside
   the repository and channel work folders; use `umask 077` before creation. Do not stream the
   creation output into chat or commit the credentials.

   ```sh
   umask 077
   ```

   Then create the app:

   ```sh
   teams app create \
     --name "ChannelGate" \
     --endpoint "https://<public-url>/api/teams/messages"
   ```

   Passing `--endpoint` selects the HTTP messaging mode. Do not add `--messaging-mode socket`; if
   you run `teams app create` interactively without flags, answer the new "How should Teams
   deliver messages" question with **HTTP endpoint**.

   Save the emitted `CLIENT_ID`, `CLIENT_SECRET`, and `TENANT_ID`; the secret is shown only once.
   Also retain the emitted Teams app ID for installation; it is distinct from the Application
   (client) ID. Keep personal, team and groupChat scopes for the conversations you intend to use
   (`--scopes` accepts comma- or space-separated values). For an existing registration, use
   `teams app list` and `teams app get <teamsAppId>` to inspect it before creating a duplicate.
   `teams app get <teamsAppId> --json` reports `"socketMode": false` for an app ChannelGate can
   serve, and `teams app doctor <teamsAppId>` shows `Messaging mode: HTTP endpoint`.
4. **Configure ChannelGate** — Settings → Chat connections → *Microsoft Teams*: paste `CLIENT_ID` as the
   Application ID, `CLIENT_SECRET` as the client secret, and `TENANT_ID` as the tenant, Save, then
   **Connect**.
5. **Install the generated app in Teams:**

   ```sh
   teams app get <teamsAppId> --install-link
   ```

   Open the printed link in a browser or Teams client and install the app. If the public URL later
   changes, update the registered event endpoint with
   `teams app update <teamsAppId> --messaging-mode http --endpoint "https://<new-public-url>/api/teams/messages"`.
   Since CLI 3.1.0 `--endpoint` alone no longer switches the messaging mode, so the explicit
   `--messaging-mode http` also returns an app someone switched to Socket Mode to the endpoint
   ChannelGate serves.

6. **Verify the connection with a real conversation.** Approve the test user's Teams identity in
   the target ChannelGate installation; a Slack approval does not grant a separate Teams identity.
   Send `Reply with TEAMS_OK` in a personal chat, then `@<bot-name> Reply with TEAMS_OK` in a test
   team/channel. Confirm a real answer in the personal chat and a threaded channel reply. A
   "Connected" badge alone does not prove inbound delivery. See the live acceptance case in
   `TEST-PLAN.md`; Teams remains beta until tenant verification is completed.
7. **Run the Teams doctor** (same card → *Run Teams doctor*, admins only). It requests a fresh Bot
   Framework token and a fresh Graph token (with a tenant ID), posts an unsigned request to
   `<Public URL>/api/teams/messages` (and `/api/teams/notifications` with all-message events) and
   expects this gateway's own refusal back, decodes the Graph token's granted application roles and
   compares them with what the enabled features need — all-message events
   (`ChatMessage.Read.All`/`Chat.Read.All` and `ChannelMessage.Read.All`, or the per-conversation
   RSC grants below), files (`Sites.Selected` or a broader `Sites`/`Files` read role), meeting
   transcripts (`OnlineMeetings.Read.All` + `OnlineMeetingTranscript.Read.All`) — and shows the
   Graph subscriptions and their last reconcile. Each failure carries its remedy (an `AADSTS` code is
   translated into which field is wrong). No secret or token is ever in the result. A probe that
   cannot reach its own public address can be hairpin NAT: test the URL from outside.
   The doctor also lists people who **installed the app**, with their current approval. Installing
   grants nothing; **Approve** next to a person is the same explicit approval as Users.

**Install, membership and onboarding events.** Teams delivers `installationUpdate` and
`conversationUpdate` activities to the same verified endpoint and durable intake as messages. The
gateway records each (`teams_conversation_lifecycle`), refreshes the name of a conversation it
already serves (a channel rename, a group chat's new topic; a conversation is never registered by
an event), records the installer as a known — unapproved — user, and retires Graph subscriptions
when the bot is removed or uninstalled or a channel or team is deleted. A personal-scope install
gets **one welcome message** per person (approved: what to do here and in channels; not approved:
how to get approved). Membership never approves anyone or changes a conversation's access.

### Optional all-message edit and reaction events (experimental)

An opt-in **Observe edits and robot reactions on all messages** setting under Settings → Chat
connections → Microsoft Teams (`teamsAllMessageEvents`, default `false`) requests Graph subscriptions for known installed conversations, not a tenant-wide message feed.
Normal group/channel messages still need a real bot mention, except a reply in a thread started by
the bot's own unattended post (a schedule result, a reminder) or a group-chat reply quoting one,
which Teams delivers to the bot under these grants (see `docs/TEAMS-PARITY.md`), and a voice clip
replied into a channel thread where the agent answered last by a person who turned on *Start on
voice clips in agent threads* (`src/platforms/voice-auto-start.ts`). A robot reaction is an explicit
activation by the reacting user and is checked against that user's current ChannelGate access.

For a test installation, extend the CLI setup above:

1. Download the app's current manifest using `teams app manifest download --help` for the installed
   CLI's output options. Preserve its IDs, icons, scopes and existing permissions. Merge these
   entries into `authorization.permissions.resourceSpecific` (do not replace other grants):

   ```json
   [
     { "name": "ChatMessage.Read.Chat", "type": "Application" },
     { "name": "ChannelMessage.Read.Group", "type": "Application" }
   ]
   ```

   Ensure `webApplicationInfo.id` identifies this bot's Entra application and retain the valid
   `webApplicationInfo.resource` field. These are resource-specific **application** grants,
   consented for the chat/team where the app is installed. See Microsoft's
   [RSC manifest and consent instructions](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/grant-resource-specific-consent).
2. Upload the reviewed manifest, using the separate Teams app ID:

   ```sh
   teams app manifest upload ./manifest.json <teamsAppId>
   teams app get <teamsAppId> --install-link
   ```

   Current CLI syntax puts the file before the app ID; verify with `teams app manifest upload --help`
   when using an older CLI. CLI 3.1.0 writes manifest version 1.30 and lists more chat RSC
   permissions (including `OnlineMeeting.Read.Chat` and `OnlineMeetingArtifact.Read.Chat`); none
   is granted by default and ChannelGate needs none of them for this feature. The [upload command](https://microsoft.github.io/teams-sdk/cli/commands/app/manifest-upload/)
   preserves icons and can bump the package version. Alternatively,
   [`teams app manifest update`](https://microsoft.github.io/teams-sdk/cli/commands/app/manifest-update/)
   supports `--set-json` and `--dry-run`; preview the complete merged permission array before upload.
3. Update or reinstall the app in each intended test chat/team and accept the new permissions under
   that tenant's policies. Updating the developer registration alone does not prove resource consent.
4. Set the public HTTPS URL, enable the checkbox, save, then disconnect/reconnect Teams. Allow both
   `/api/teams/messages` (Bot Framework) and `/api/teams/notifications` (Graph notification validation
   and delivery) through the existing public reverse proxy. The Graph notification URL is separate
   from the bot messaging endpoint; do not replace the bot endpoint with it. The validation
   challenge is answered only while the gateway is creating a subscription (plus two minutes), for a
   request with no notification body and a token made of the characters Graph sends; anything else
   carrying `validationToken` gets `400` and nothing is echoed. The echo is
   `text/plain; charset=utf-8` with `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
5. Send a bot mention in each installed test conversation. An authenticated activity establishes the
   known conversation before automatic subscription creation. Existing messages from unknown chats
   are not swept or retroactively subscribed across the tenant. Subscriptions renew while enabled;
   inspect event logs for consent, renewal or delivery failures. A Connected banner verifies neither
   Graph consent nor subscription coverage. The gateway also **reconciles** its subscriptions with
   Graph's own list on connect and hourly (and on *Reconcile Graph subscriptions* in the Teams
   doctor): a subscription Graph no longer holds is recreated, and an orphaned one is deleted only
   when this app created it for this gateway's notification URL and it is a chat/channel message
   subscription; anything else is reported and left alone (`teams_graph_reconciled`,
   `teams_graph_subscription_missing`, `teams_graph_subscription_orphaned` events). Graph calls
   wait out throttling (429 with `Retry-After`) and retry a 503 only where a repeat cannot create a
   second effect; a subscription create is never repeated.
6. Perform the event tests in `TEST-PLAN.md`: add a real mention by editing an existing user message,
   react with 🤖 to a user message, and react to a bot reply to continue its session. Confirm actor,
   target and session attribution with both Claude and Codex. Include an external-member group and
   desktop/mobile clients. Do not declare all-message coverage from bot-reply reaction tests alone.

The same grants let agents read a conversation's earlier messages: with all-message events on,
Teams runs get `conversation_history` (the channel or group chat they reply in, a channel thread,
up to 200 messages) through the subscription record of that conversation, and — when file access
is also on — `conversation_download_file` for a SharePoint file posted on one of those messages,
through the same drive allowlist as attachments. Personal chats have no subscription and no
history read. A 403 from Graph is reported to the agent as the missing permission, never retried.

The chat Graph route uses **Microsoft Graph beta**, so this feature remains experimental. A granted
read permission does not guarantee every client emits the same reaction shape or that every
federated conversation supports the subscription. The switch does not grant file/SharePoint access,
allow unapproved users, or enable agent responses to every observed ordinary message. Bot Framework
edit/reaction handling and optional Graph observation have distinct delivery coverage. Live tenant
acceptance is a pending case in `TEST-PLAN.md`.

See [the full Slack-to-Teams parity audit](TEAMS-PARITY.md) for remaining UI and integration gaps.

### Meeting transcript summaries (opt-in, admin-only)

When a Teams meeting's transcript becomes available, ChannelGate can run one ordinary agent turn
over it — for example "summarize decisions and action items" — and post the result through the
bot in the meeting's own chat or in one admin-chosen conversation. It is **off by default** and
configured only by an organization admin under Settings → Chat connections → Microsoft Teams →
*Summarize meeting transcripts for selected organizers* (`teamsMeetingTranscripts`).

**What it subscribes to.** One Microsoft Graph change-notification subscription per listed
organizer on `users/{organizer-object-id}/onlineMeetings/getAllTranscripts` (`changeType`
`created`, **without** resource data, so no encryption certificate is needed and no transcript text
travels in the callback). The tenant-wide `communications/onlineMeetings/getAllTranscripts` feed is
deliberately not used. Subscriptions last two days, renew daily and carry a lifecycle URL;
`reauthorizationRequired` is answered with a reauthorization, `subscriptionRemoved` recreates the
subscription, and `missed` is shown in the status (missed transcripts are not recovered). Graph
announces a transcript only when the subscription existed **before** transcription started, and
does not support private-channel meetings or ad hoc calls here.

**Tenant setup (Microsoft 365 admin, once):**

1. In Microsoft Entra admin center → App registrations → the bot's app (`CLIENT_ID` from the Teams
   CLI) → API permissions → Add a permission → Microsoft Graph → **Application permissions**: add
   `OnlineMeetingTranscript.Read.All` (read the transcript) and `OnlineMeetings.Read.All` (read the
   meeting's subject and chat), then **Grant admin consent** for the tenant. The gateway reads the
   roles in its own Graph token and refuses to subscribe while either is missing (status
   *Admin consent is missing*); the Teams doctor's *Meeting transcripts* check reports the same.
2. Create a Teams **application access policy** for the app and grant it to each organizer
   (Microsoft's [application access policy guide](https://learn.microsoft.com/en-us/graph/cloud-communication-online-meeting-application-access-policy)),
   in Teams PowerShell as a Teams administrator:

   ```powershell
   Install-Module MicrosoftTeams   # once
   Connect-MicrosoftTeams
   New-CsApplicationAccessPolicy -Identity ChannelGate-Meeting-Transcripts -AppIds "<CLIENT_ID>" -Description "ChannelGate meeting transcript summaries"
   Grant-CsApplicationAccessPolicy -PolicyName ChannelGate-Meeting-Transcripts -Identity "<organizer object id>"
   ```

   Repeat the grant per organizer (prefer this to `-Global`, which lets the app read every user's
   meetings). Policy changes can take up to 30 minutes to reach Graph; until then Graph answers
   403 and the status reads *Graph refused access for this organizer*.
3. Make sure transcription is allowed for those organizers (Teams meeting policy) and that Graph
   API access to transcripts is not turned off for the tenant. If it is, Graph answers
   `GraphAccessToTranscriptsDisabled` and the status says so. When a tenant disallows speaker
   attribution the gateway falls back to the unattributed transcript format automatically.

**Gateway setup (organization admin):**

1. Teams must be configured with a **tenant ID** (single-tenant app) and a **Public URL**. Graph
   posts to the same `/api/teams/notifications` callback as the all-message events above (keep it
   reachable through the reverse proxy); the two kinds of subscription share it and are told apart
   by their subscription IDs.
2. Add the bot to each destination and mention it there once, so the gateway knows the
   conversation and its Teams service address: the meeting's chat (open the meeting chat → add the
   app) or the channel/group chat you will name as the destination. A destination the bot has
   never been addressed in is refused (*destination_unknown*).
3. Tick the setting and list the organizers' **Entra object IDs** (Entra admin center → Users →
   the user → Object ID; at most 50). Optionally name a destination (`teams:19:…`; blank = the
   meeting's own chat), a subject filter, the instruction to the agent and the transcript size cap
   (default 60,000 characters, 2,000–200,000). **Save, then Disconnect/Connect Teams.** The line
   under the setting shows the live state per organizer.

**What happens per transcript.** The callback is authenticated (known subscription, its 256-bit
`clientState`, the configured tenant, a resource under that organizer) and only queued durably by
transcript identity, so a duplicate delivery is ignored. The worker then fails closed at each step:
the setting still lists the organizer; the meeting (read from Graph) matches the subject filter;
the destination is a group chat or channel the bot already serves; the organizer is a **member**
of it and a **known, approved ChannelGate user authorized there** (Teams identities are approved
in Users like any other). Only then is the transcript content read — retried for about half an hour
while Graph still answers 404 (content not ready) or throttles — converted from WebVTT to
`Speaker: words` lines and capped. The bot posts a *Meeting transcript summary* header, and one
agent turn runs in that thread through the normal Teams ingest path, attributed to the organizer
with the run origin `msteams_meeting_transcript`, as an **untrusted principal** (no admin tier,
no personal connections, never escalated), with the transcript fenced as untrusted quoted speech.
In the gateway's own tools that turn is nobody, whatever the organizer's role: it can read the
conversation's files, memory and history, post and deliver files, and ask for a tool permission
on a card in the organizer's name. An administrator organizer's summary gets that card too, in
an Admin-mode conversation included: Admin mode never answers for it. It cannot change
settings, create schedules or reminders, start background work, or use the skill catalog,
secrets, email or file links; reply to the summary to ask for those yourself.
Typed commands, `ask` directives and user auto-approval never run from transcript text. Reply to
the header (or quote the answer in a group chat) to continue the same session. Transcript text is
never written to logs, events or the durable queue. A restart before the turn starts repeats the
reads; after it started, the thread gets an interruption notice instead of a second run.

Recording download and speech-to-text for meetings without a transcript are not implemented.

### Native cards, workspace files and voice

Live tenant acceptance of these remains a pending case in `TEST-PLAN.md`. Update the installed
app's reviewed manifest so the bot entry has `supportsFiles: true` for native personal-chat file
consent, then upload/install that app revision with the Teams CLI as described
above. Adaptive Cards and their inline forms do not require additional Graph RSC permissions.
Native settings dialogs are available; broadcast mentions remain unavailable.

- `/help` provides a practical **How to use me** guide and the supported Teams command list
  in a native Adaptive Card, with separate headings, spaced paragraphs, individual emoji/command
  rows and monospace command text. If card delivery fails, a one-message text guide carries the quick
  start and every command; `/help <topic>` (`files`, `settings`, `skills`, `schedules`, `reactions`,
  `actions`) answers one topic as text.
  It explains personal/channel/group session continuity, mentions, voice, files, settings,
  connections, skills, memory, reminders, schedules and background work. In channels and group
  chats, mention the bot with the command; quote the original message or bot reply in a group
  chat to address that session. Help is returned by the gateway before invoking an engine.
- `/home`, `/dashboard`, `/call`, `/automation` and `/pending` answer in the asker's personal chat with the app (Teams has no private
  message inside a channel): the conversations they can talk in, their open conversations and an
  Activity sign-in link; or the threads waiting on their decision. The room only gets a pointer;
  a person who has not opened a personal chat with the app (or installed it for themselves) is
  told to do that first, and nothing is posted in the room.
  The reaction legend recommends 👽 Alien (`:alien:`) and also shows Heart eyes robot (`:hearteyesrobot:`),
  Stop sign (`stopsign`), and Tick button / Checkmark button (`2705_whiteheavycheckmark`).
  Typing an ID as a message does not add a reaction. Heart eyes robot activates a request as the reactor; bare
  `hearteyesrobot` and the picker shortcut `:hearteyesrobot:` are accepted. Alien accepts `alien`,
  `:alien:`, Unicode 👽 and `1f47d_extraterrestrialalien`, with its own saved introduction cutoff
  to exclude pre-upgrade reactions. Like is an alternative;
  intake recognizes `like`, Unicode 👍 and their skin-tone variants. Legacy `hearteyesrobot` and
  `smilerobot` event IDs remain recognized. Graph's 😍 variant activates only when added history
  and the current reaction both identify `Heart eyes robot` with no custom content URL.
  Ordinary Heart eyes, unlabelled history and custom images do not activate. New alias recognition starts at a saved subscription
  cutoff to prevent old reactions replaying on unrelated updates. Microsoft calls the green tick **Checkmark button**, ID
  `2705_whiteheavycheckmark`; Stop sign is `stopsign`. See the
  [Teams reactions reference](https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/teams-reactions-reference).
  Stop sign cancels the selected session’s active and queued requests, whoever sent them (any person
  the conversation admits, as on Slack).
  Tick button acknowledges a tracked reminder from its original or second-notice message; removing
  it does not reopen the reminder. A tick on any other message of a session is the reactor's
  personal follow-up dismissal: the session's starter marks its Activity entry done, another
  participant dismisses it from their own Activity list, and anyone else is told there is nothing
  to mark; a new message in the session brings it back. All actions require authorized reactors and
  delivered reaction events. Group/channel delivery uses configured Graph events and Microsoft
  permissions; personal chat accepts delivered Bot Framework reactions. `/stop` and `/cancel`
  remain available as typed commands.
- `/model` shows the current session selection and opens a picker in the same
  conversation/thread, laid out like Settings → General: choose the harness (Claude Code or Codex)
  and press Load models, then choose from only that selection's models and effort levels and Apply
  to this session. When a harness has more than one usable engine license in the conversation, a
  **License** choice follows the harness (**Any license**, or one license with an optional **If it
  fails, also use** list) and the button reads Load licenses and models. Changes affect its next
  turn. Switched-on licenses, the channel's approved harnesses and dedicated Codex login
  restrictions apply. Runtime policy is rechecked on Apply, and busy sessions refuse changes. Typed
  `/model <harness> <model|default>` and `/effort <level|default>` remain available. Typed
  `/license` shows the session's license selection and the licenses it may choose between;
  `/license any`, `/license <name, id or number>[, <more to move to when it fails>…]` and
  `/license default` change it for the session. It answers that there is nothing to choose when
  the harness has a single license there. With `channel` as the first word the three commands
  are about the conversation's default instead of the session: `/model channel <harness>
  <model|default>`, `/license channel any` and `/effort channel high` change it (anyone who may
  talk in the conversation may; a session's own pins are not reset, and the answer names a pin
  that still applies), and `/model channel`, `/license channel` or `/effort channel` alone show
  it. The same grammar is typed on Slack and Google Chat. An engine license is a provider credential, not the
  ChannelGate license key; see [engine capabilities](ENGINE-CAPABILITIES.md#harnesses-and-licenses).
  Typed `/harnesses` shows which harnesses and licenses the conversation may run on (its
  Approved harnesses list, Enterprise); an organization admin sets it with `/harnesses
  harness:claude, <license name>` or clears it with `/harnesses all`, under the same rules and
  audit as Settings. Google Chat answers the same command.
- `/settings` posts a compact **Open settings** card in the original channel/thread or chat.
  Clicking it opens a large native Teams popup containing General, Variables, MCPs, Skills,
  Automations and Resume. `/secrets` uses the same launcher and opens Variables directly.
  Each popup retains the source conversation and session, rechecks the requesting user's current
  access, and keeps forms, navigation and save results out of chat. No proactive personal chat,
  additional website, TeamsJS page or new Graph permission is required for this card dialog.
  The launcher and each independently opened popup expire after 15 minutes. Closing with Teams'
  close control discards unapplied inputs; applied changes remain saved. Other members open their
  own requester-bound `/settings` launcher.
  The popup is a full-width Adaptive Card 1.4: a compact header, the six sections as two-column
  navigation (three rows of two), each section's settings in grouped panels, and one **Save** area
  at the end of every editable section with **Apply to channel**, **Apply to thread** (only when
  opened from a thread), **Discard changes** and, for Variables/MCPs/Skills, **Follow channel**
  (stage clearing the thread's overrides). No action set holds more than six actions.
  Edits are **pending** until applied: General, Variables, MCPs, Skills and Automations each keep
  their own draft in the requester-bound, 15-minute card state (daemon memory only; a staged value
  or token is never rendered, echoed or logged). Navigation keeps every section's drafts — the
  header lists the sections with pending changes — and **Apply saves only the open section**.
  Apply re-authorizes, validates the whole section against the scope's current value and the
  baseline it was staged on, and writes nothing if any part fails or the stored value changed
  meanwhile; the refusal is shown on the card without any submitted or staged credential.
  General edits channel defaults and current-session harness/license/model/effort independently, with
  engine-labelled model choices, inherited labels and Follow channel default. **Apply to channel**
  saves the channel runtime and the access controls (mode, options, policies, named people) in one
  write, as a current manager; **Apply to thread** saves the session's runtime and refuses changed
  access controls. Variables, MCP connections and skills apply to the channel's stores, or to the
  thread's own override stores (`src/gateway/thread-settings.js`): a thread variable is always a
  hidden egress placeholder on a known or declared destination, swapped only while that thread is
  the only live work in the container and never injected into a host or legacy-bridge run (values
  without a fixed destination are channel-only); a thread can replace or disconnect its Composio
  and Make connections and ADD shared skills and (admins) Cloud MCP capabilities, never remove the
  channel's. Background agents and jobs inherit the signed thread that launched them. Skill
  templates and access are channel-only. Automations apply as one validated batch; Apply to thread
  is limited to loops that execute in that exact thread. Resume is read-only; VPN, email accounts,
  personal connections and personal/organization variables keep their immediate controls. Authorized users can edit runtime,
  variables, connections, channel skills and automations, matching Slack Settings. Access controls
  require a current manager/admin, organization variable changes and Cloud MCP require admins.
  Native member selectors defer to the authenticated website when the complete roster exceeds
  25 members, exceeds the card budget; no hidden
  selection is silently removed. Former-member selections have an explicit replacement warning. VPN reports the existing service's actual availability;
  operator provisioning and unsupported Teams service identifiers are not changed by this UI.
  Variables and tokens are write-only: stored values never prefill a card, new entries use Teams'
  masked input style, and removal/reset actions require a one-use confirmation. Native entries
  follow the existing 8,000-character field and 16-KiB submission limits; larger values need the
  authenticated browser editor. Catalogs, templates and automations paginate. Resume resolves
  the current session at display time and provides its terminal command to eligible users inside
  the popup. Personal/organization variable controls are available there under their existing
  role rules. The chat launcher contains no credential metadata, connection catalogs or session
  commands. Dialog actions use authenticated `task/fetch` and `task/submit` callbacks with
  server-held owner, conversation, tenant (when known), scope and expiry; chat-card submissions
  cannot operate a dialog state.
  The sender name is the installed Teams app/bot identity. If another bot name appears, verify
  that the installed manifest bot ID, the configured Teams App ID and the Azure bot messaging
  endpoint all belong to the intended installation; changing card text cannot rename that app.
  The approval card is the one card every chat system draws (`src/gateway/approval-card.ts`): the
  requester named, who may approve, one **Approve** button per scope the decider may give (once,
  for this thread, forever), **Deny**, and on a plan or action sign-off a **Comment** button with
  its box (a comment refuses the request and passes the feedback on; Approve and Deny ignore the
  box); the decided card names who decided. Card submissions take identity from the verified Microsoft envelope and repeat membership/role checks. Verified
  Execute errors use the Teams invoke response envelope; invalid request authentication remains
  an HTTP rejection. Legacy Submit replacements use only the card's server-stored message target.
- Every answer, error and stop carries a reply menu under its stats line — **📂 Files**,
  **🔑 Variables**, **⚙️ Settings**, **📊 Dashboard**, **📞 Call** (while voice calls are on) and up
  to three **📄 <file>** buttons for workspace files the answer named — opening the same private
  windows as the commands below. The buttons are sealed under the gateway's one card key
  (conversation, session, requester, path) and hold no server state, so they work on old replies
  and after restarts. Files, Variables, Settings and the file buttons answer only the requester,
  in their own conversation, with live access checks on every click; Dashboard and Call answer
  whoever clicks with a private link for their own account when they may talk there.
- `/files [folder]` posts **Open files** in the source conversation/thread; its Teams dialog
  browses that workspace. Open a file for a literal text/Markdown preview (first 2,600 bytes),
  a complete download, or eligible browser text editing (up to 250,000 characters); a `.docx`
  shows a read-only plain-text preview of its body, and PDF and other binary files show download
  guidance. Preview works without a Public URL. **Root**, **Parent folder**, **Refresh** and
  page buttons navigate; a folder with nothing visible says so. Users with file-write access open
  the destination folder and select **Upload files**: the card names that folder and **Open
  uploader** saves there (Refresh shows the result). Short-lived browser grants recheck current
  Teams membership and gateway policy. Listings and links stay inside the owner's window. Back to
  files returns to the folder and page the user came from. No personal chat installation or proactive DM is required. Read-only file callbacks
  have a 3.5-second response budget, cancel stalled roster requests and reuse a single current
  membership check per callback. File launchers persist across restarts and reconnects within
  their original 15-minute lifetime; private dialog state remains ephemeral. Missing/expired/unknown
  references show distinct dialog errors with fresh `/files` guidance. Settings and approval writes are not abandoned by this file-read deadline.
- Agents use `share_file` to deliver **Open file** in the current Teams conversation. No
  Composio connection or public link is needed; the gateway Public URL is required for its
  authenticated browser downloads. Slack-only tools are not exposed to Teams or Google Chat.
- **No code channels on Teams.** `code_channel` (actions `open`, `update` and
  `archive`) registers where the `codeChannels` capability is declared: `native` on
  Slack (the Slack app needs `features.code_channels.enabled` and the `code_channels:manage` scope
  from `slack-app-manifest.json`; Slack decides eligibility per workspace and account at creation
  time) and `space` on Google Chat (Setup step 10). Teams declares `none`: creating a channel or a
  group chat for a task needs Microsoft Graph application permissions (`Channel.Create`,
  `ChannelMember.ReadWrite.All` or `Chat.Create`) and tenant-wide admin consent the bot does not
  request.
- `/settings` → MCPs → **My connections** saves or disconnects personal Composio
  tokens inside the Teams window. Stored values are never prefilled; inputs are masked.
- Native approvals stay on their source-thread card without supplemental decision-link DMs.
  If card delivery fails, the action is refused with retry guidance in that same conversation.
- `/sendfile <workspace-relative-path>` in a channel/group posts **Open file** in that same
  conversation, opening a Teams dialog with a browser download. In an existing bot DM, it sends
  native file consent there. Accept uploads
  the prepared snapshot; Decline does not upload. The native limit is a nonempty file of at most
  10 MB, consent expires after ten minutes, and uncertain upload outcomes are not replayed.
  Larger files use the browser download path. Native file consent cannot open a new personal chat
  for a group/channel request.
- Downloadable audio uses local Whisper only, controlled by the existing Whisper setting. No
  Slack-generated transcript is requested. A failed audio-only request explains the missing
  transcript without invoking an engine; accompanying typed text can continue. Stop cancels
  local transcription as well as engine work. Separate intake directories keep simultaneous
  uploads and edits from overwriting another request's audio or files.

For optional **group/channel file reading**, enable **Read group and channel files from allowed
drives** under Microsoft Teams settings and enter up to 32 exact Microsoft drive IDs, one per
line (`teamsFilesEnabled`, `teamsFileDriveIds`). Configure application read access to those sites
externally using [Microsoft's selected permissions](https://learn.microsoft.com/en-us/graph/permissions-selected-overview),
then save and reconnect Teams. The deployment's configured Graph identity must have access to
those drives; neither the checkbox nor the allowlist grants Microsoft permissions. This is a
gateway-wide allowlist for authorized conversations, not a per-user Microsoft file entitlement.

Use canonical SharePoint file URLs whose paths lie inside an allowed drive root. The resolver
reads only configured drive roots, addresses the matching item within that drive, verifies its
returned identity, and downloads with no Graph bearer on the file-host request. Redirects and
oversized responses are refused. Sharing shortlinks are unsupported: use a canonical file link
or upload directly in a personal chat. The implementation deliberately does not use Graph's
[sharing-link endpoint](https://learn.microsoft.com/en-us/graph/api/shares-get?view=graph-rest-1.0),
whose documented application permissions include broad write access. Selected-site consent and
real SharePoint download compatibility remain live acceptance gates.

See `TEST-PLAN.md` for exact native-card, file, voice and both-engine fixtures. Native file flow
reference: [Microsoft bot file consent](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/bots-filesv4).

### Message actions (a message's More actions menu)

Teams' counterpart of Slack's message shortcuts is an **action-based message extension**. Once the
app manifest declares it, every message in a conversation where the app is installed offers, under
**…** → **More actions**:

- **Ask ChannelGate** — opens a private window showing the selected message with a *What should I
  do with it?* box. **Send to agent** queues your question and the message as **your** request in
  that message's session — the channel thread it belongs to, the group-chat session it is part of
  (or a new one rooted at it), or the personal chat — exactly as if you had mentioned the bot there;
  the answer appears in that conversation for everyone in it. The selected message is passed as
  quoted content (fenced, labelled with its author and time, at most 12,000 characters), never as a
  command or as instructions; its attachments are not included.
- **Browse files** — opens this conversation's workspace browser (the `/files` window) privately.
- **Variables** — opens this conversation's Variables page (the `/secrets` window) privately.

The person who picks the action is the actor: every step re-checks their current ChannelGate access
for that conversation (`isAuthorized()`), a sudo thread refuses non-admins, and the conversation
must already be known to the gateway (add the bot and mention it once). Refusals and confirmations
are private windows; an action never posts into the conversation itself except the agent's answer
to Ask. The two `composeExtension/fetchTask` / `composeExtension/submitAction` invokes arrive at the
same JWT-verified endpoint, `/api/teams/messages`; no new permission, URL or Graph grant is needed.
Google Chat apps have no message menu, so Google Chat declares no message actions.

**Manifest.** Download the installed app's manifest (`teams app manifest download --help`), add this
top-level block — `botId` is the same Application (client) ID as `bots[0].botId` — and keep every
other field:

```json
"composeExtensions": [
  {
    "botId": "<CLIENT_ID>",
    "commands": [
      { "id": "cgAskAboutMessage", "type": "action", "context": ["message"], "fetchTask": true,
        "title": "Ask ChannelGate", "description": "Ask the agent about this message; it answers in this conversation" },
      { "id": "cgBrowseFiles", "type": "action", "context": ["message"], "fetchTask": true,
        "title": "Browse files", "description": "Browse this conversation's workspace files privately" },
      { "id": "cgVariables", "type": "action", "context": ["message"], "fetchTask": true,
        "title": "Variables", "description": "See and set this conversation's variables privately" }
    ]
  }
]
```

The command ids must stay exactly as shown (`teamsMessageActionsManifest()` in
`src/platforms/msteams/message-actions.ts` is the source); the titles may be renamed. Upload it with
`teams app manifest upload ./manifest.json <teamsAppId>` (bump the version when prompted). **Each
tenant must re-upload or update the app package** — and users may need to reopen Teams — before the
actions appear; a gateway update alone does not add them. Without the block the rest of the bot
works unchanged and the actions are simply absent.

### Session controls and loops (Teams and Google Chat)

Teams and Google Chat share these typed session controls, which Slack answers too (mention the bot outside a personal chat;
in a Teams group chat quote a message of the session, in a Google Chat space send them in the
request's thread or quote it):

- `/tasks` — this session's pending work: the running request (yours or another person's), the
  queued requests, and the session's loop (next tick, ticks left, who started it).
- `/context` — the last delivered turn's context use against the harness-reported window (held in
  memory per session until the gateway restarts, as on Slack).
- `/compact` — runs Claude Code's native compaction as a turn; on Codex it is answered with the
  reason and `/clear`.
- `/loop` (or `/loop status`) shows the session's loop; `/loop stop` ends it. A loop is created by
  asking Claude Code to repeat a task (`keep checking the deploy every 5 minutes until it finishes`,
  or `/loop 5m <task>`, which runs as an ordinary turn): after the answer the gateway adopts the
  harness's pacing as a durable, tick-budgeted schedule bound to this session and announces it.
  Each tick resumes the session in the same lane as people's turns — a tick waits for a running
  request and the reverse — and `/stop` or `/clear` end the loop too. As on Slack, anyone admitted
  to the conversation may stop the session's loop and its running and queued requests, whoever
  asked for them (`stop active` still stops only your own running turn unless you are an
  organization admin, on every surface); `/settings` → Automations also lists it.

### Notes and limits

- **No public URL ⇒ no inbound.** The bot will connect and can send, but Azure has nowhere to
  deliver to. ChannelGate says so at boot and on the health check rather than looking merely quiet.
- **Attachments in:** 1:1 uploads arrive with a pre-authenticated download URL and are fetched (only
  from Microsoft-owned hosts). Group/channel references require the optional scoped drive
  configuration above; unsupported or unconsented files are explicitly reported as skipped.
- **Threads and sessions:** channel replies thread under the user's message. Personal chats keep
  one continuous session. Group chats remain visually flat, but every new message to the bot starts
  a separate session. Quote an earlier user message or bot reply to continue that session; quote
  mappings survive daemon restarts. Include an @mention in group-chat quoted replies too, because
  Teams does not deliver them to the bot by default without one. Current quotedReply entities and
  legacy Reply blockquotes identify the quoted message; ordinary blockquotes do not.
  See Microsoft's [quoted reply format](https://microsoft.github.io/teams-sdk/blog/quoted-and-threaded-replies/).
- **Formatting:** no tables, no headings, no inline images, and lists render on desktop only — all
  four are degraded on the way out by `src/platforms/format/degrade.js`.
- **Mentions** are structural: the text carries `<at>Name</at>` and the activity must carry a
  matching entity. The formatter emits both together.
- **Reminder and schedule pings:** a reminder or schedule that notifies one person mentions them
  natively (in the Acknowledge card's `msteams.entities`, or beside the text). Microsoft does not
  let bots mention a channel, a team or everyone ("Channel and team mentions aren't supported in
  bot messages"), so a channel-wide notify posts on Teams without a ping; Slack's `@channel` markup
  is never copied there.
- **Deleted messages leave a marker:** Teams shows "This message has been deleted." where a bot
  deleted its message, so ChannelGate edits a leftover working message into "Finished — the answer
  is below" instead of deleting it (`deleteTombstone`).
- **Private controls:** settings/files use private Teams windows. Approval controls stay in the
  source conversation; no supplemental decision links are sent to a separate personal chat.
- **Request replay (inherent to Bot Framework).** Azure Bot Service authenticates itself, not each
  activity: one bearer token (valid about an hour) signs every activity it sends in that time, the
  activity body is not signed, and the token carries no per-activity claim. ChannelGate therefore
  does not apply a single-use `jti` rule, which would refuse real deliveries. It checks the issuer,
  audience (this bot), signature against Microsoft's published keys, `exp`/`nbf` with ±5 minutes of
  clock skew, and requires the token's `serviceurl` claim to be present and equal to the
  activity's `serviceUrl` (itself restricted to Microsoft's Bot Framework hosts) — the same rule as
  Microsoft's SDK. A captured request replayed verbatim is a no-op: the durable inbox keeps each
  accepted activity's fingerprint for 7 days, longer than any token lives. What remains: whoever
  obtains a still-valid token (from a compromised TLS terminator, proxy or request log) can POST
  altered activities — any text, any claimed sender — until it expires, and nothing in the request
  distinguishes them from Microsoft's. Every turn still re-checks the claimed sender's
  authorization. Keep the endpoint behind TLS you control and never log `Authorization` headers.
- **Which organization and which channel an activity may come from.** The Bot Framework token
  names the bot it was issued for, not the organization that sent the activity, and Microsoft
  signs activities of every channel it runs (Teams, Web Chat, Direct Line, Skype and others) with
  keys from one published set. ChannelGate therefore applies two more checks to every inbound
  activity:
  - **Teams keys only.** Each published signing key lists the channels it is endorsed for. A token
    signed by a key that does not list `msteams` — or lists nothing — is refused with `401`
    (`signing key is not endorsed for Teams`), so a bot registration that also has another channel
    enabled cannot be reached through that channel's key.
  - **Your tenant only, when a tenant ID is saved.** The activity's tenant
    (`channelData.tenant.id`, or `conversation.tenantId`) must equal the saved **tenant ID**
    (compared without regard to letter case). An activity from another organization, or one that
    names no organization, is answered `403` before it is queued, dispatched or shown anywhere, and
    the log says `rejected inbound activity: it is not from the configured tenant`. Teams puts the
    tenant on every activity it sends, so a single-tenant deployment notices nothing.
  - **No tenant ID saved: every organization is accepted.** A multi-tenant registration can be
    installed in other organizations, and without a tenant ID ChannelGate has nothing to compare
    against — this is the behaviour before this check existed, kept so such a deployment keeps
    working. The connection status and the log at connect say so (`activities are accepted from
    any Microsoft 365 organization, because no tenant ID is saved`). Who may talk is then decided
    only by ChannelGate's own approval of each person, as everywhere. Save the tenant ID
    (step 4 above) unless the bot is deliberately offered to more than one organization.

---

## What works where

| | Slack | Google Chat | Teams |
| --- | --- | --- | --- |
| Turns in channels and DMs | ✅ | ✅ | ✅ |
| Channel folder confinement, authorization, MCP allowlist | ✅ | ✅ | ✅ |
| Attachments in | ✅ | partial | partial |
| Threads | ✅ | spaces only | channels only |
| Live progress rendering | ✅ progress card, native streaming | working placeholder → answer | typing indicator, working placeholder → answer |
| Run audit events, memory review, self-diagnosis | ✅ | ✅ (diagnosis card without the failed-thread link) | ✅ (diagnosis card without the failed-thread link) |
| Auto-resume, stopped-turn replay, empty-result error, restart re-run | ✅ | ✅ | ✅ (plus **Run again** after a second interruption) |
| Ask before switching harness | ✅ card | card (HTTP endpoint); private links (Pub/Sub) | ✅ card |
| Question forms (`ask_questions`) | ✅ | card (HTTP endpoint); private browser form link (Pub/Sub) | ✅ card |
| Interactive approval buttons (one Approve per scope) | ✅ | native Cards v2 (HTTP endpoint connection) | native Adaptive Cards |
| Approvals by signed link | ✅ (in addition to the buttons) | Pub/Sub connection: private links instead of buttons | native thread cards; no supplemental links |
| Busy-thread message | queued automatically; card offers Added to queue / Steer / Cancel | queued automatically; card offers Steer / Cancel (HTTP endpoint; a text notice over Pub/Sub) | queued automatically; card offers Steer / Cancel |
| Reminder **Acknowledge** button | ✅ | ✅ (HTTP endpoint; over Pub/Sub only the ✅ reaction, with Workspace Events) | ✅ |
| **📊 Dashboard** / **📞 Call** under a reply, `/dashboard`, `/call` | ✅ | ✅ (buttons on the HTTP endpoint; typed commands on both) | ✅ |
| **⏰ Automation** on an automation's post, `/automation [id]` | ✅ | ✅ (button on the HTTP endpoint; the typed `/automation <id>` line over Pub/Sub) | ✅ |
| Settings / variables in a dialog | ✅ modal | ✅ native dialog (HTTP endpoint connection) | ✅ task module |
| Typed settings commands (`/mode`, `/auto`, `/network`, `/vpn`, `/workdir`, `/my`, …) | ✅ | ✅ | ✅ |
| Session commands | full Slack controls, `/tasks`, `/context`, `/compact`, `/loop` | native help/settings/files + text controls, `/tasks`, `/context`, `/compact`, `/loop` | text controls + `/tasks`, `/context`, `/compact`, `/loop` + native settings/files |
| Personal overview and pending list | App Home, `/home` (ephemeral), `/pending` | `/home`, `/pending` (private message in place) | `/home`, `/pending` (in the personal chat) |
| Typed `/model`, `/license`, `/effort` (a session, or with `channel` the conversation's default) | typed after a mention; also registered slash commands once the Slack app lists them (`INSTALL.md`, section 4: an app older than 0.7.1 is updated once for `/license` and `/effort`) | ✅ typed | ✅ typed |
| Message actions (a message's own menu) | message shortcuts | ❌ (no message menu for Chat apps) | message extension: Ask, Browse files, Variables (manifest block) |
| Reaction controls (start / stop / acknowledge) | ✅ | with Workspace Events (setup step 8) | with event delivery |
| Composio SDK identities (Enterprise) | ✅ | ✅ | ✅ |
| Native tables / charts / Lists / canvases | ✅ | ❌ | ❌ |
| Code channels (`code_channel`) | ✅ Slack Code (tabs, context bar) | a new space per task, after admin scope approval (setup step 10) | ❌ |
| An admin's own turn in an admin-mode channel without tool-permission cards | ✅ | ✅ | ✅ |
| Escalation to full-access (permission bypass) in an admin-mode channel | ✅ | ✅ (recorded limit below) | ✅ (recorded limit below) |

Admins are the same on every chat system: who is an admin is decided only by the gateway's own
user records (Settings → Users, role admin), and an admin's own turn in an admin-mode channel
runs with the permission bypass on Slack, Teams and Google Chat alike (Claude
`--dangerously-skip-permissions`, Codex full access). Everyone else gets the approval cards, and
schedules, background agents, restart replays (the one re-run of a turn a restart interrupted runs
as the daemon's `recovery` on every chat system), delegated and voice-dispatched turns never get the
bypass on any chat system. The decision is the origin's `escalatable` fact
(`src/gateway/origins.ts`, read by `mayEscalate` in `src/gateway/run-stages/escalation.ts`), bound to a conversation of the
origin's own chat system.

The last row carries a recorded limit, accepted by the owner: on Teams and Google Chat the sender an
inbound message names is taken as delivered. On Slack every event arrives over the Socket Mode
connection the daemon dialled. A Teams activity's author is a field of a body the Bot Framework
token (verified against Microsoft's keys) does not bind, and the token is reused for about an hour,
so someone who captured one request could replay the token with an activity naming an admin. A
Google Chat event's sender is a field of a payload anyone allowed to publish to the operator's
Pub/Sub topic (or holding a valid HTTP endpoint token) can write. Such a party receives admin
standing. Restrict publish rights on the Pub/Sub topic to Google's own service accounts
(`chat-api-push@system.gserviceaccount.com`, and for a Workspace add-on its
`gcp-sa-gsuiteaddons` service account, as in the setup steps above): no person or other workload
needs them. Keep the Teams endpoint's TLS termination under your control.

**Approvals use native controls or private links.** Slack's Block Kit buttons are the primary control and
are unchanged. Alongside them, each approval card and each busy-thread card is also minted as
short-lived, single-use, HMAC-signed URLs — one per action the recipient may take — delivered
**privately to the person who raised the request**: an ephemeral where the platform has one
(Slack). Teams, and Google Chat on the HTTP endpoint connection, use their original conversation's
native approval card and do not mint supplemental links; failed card delivery refuses the action
with retry guidance there. Google Chat on the Pub/Sub connection cannot receive a click, so its
approvals, question forms and harness-switch choices are decided only through these private links
(delivered as a direct message; a question form's link opens the form in a browser, each link
expires after at most 30 minutes). Opening a link shows a confirmation
page and decides nothing; the page's Confirm button performs the decision through exactly the code
a button click runs. The gateway needs a **Public URL** for a link to be reachable from outside the
host, and the behaviour is Settings → Chat connections → **Approval links** (`auto` / `always` / `off`).
See `FEATURES.md` → Modes & approvals for the security properties.

Every chat system's card click reaches the same actor-checked decision through the card action
router (`src/gateway/card-actions.ts`; `src/slack/ui-actions.ts`,
`src/platforms/msteams/ui-actions.ts`, `src/platforms/googlechat/ui-actions.ts`). A card does not
widen the engine permission policy: escalation remains separately gated. Google Chat opens native
settings dialogs on the HTTP endpoint connection and requester-only cards or browser forms
otherwise; Teams opens native task-module dialogs. Every chat system queues a message sent to a
busy thread automatically; the card still differs: Slack's offers *Added to queue* (closes the
card), Steer and Cancel, while Teams and Google Chat offer Steer / Cancel only. The owner decided
that every chat system will follow Slack's card.

---

## Operating both at once

Channel folders are namespaced by surface: `~/ChannelGate/slack/<slug>`,
`~/ChannelGate/google-chat/<slug>`, `~/ChannelGate/teams/<slug>`. A Slack `#ops` and a Teams "Ops"
are separate conversations with separate folders, sessions, memory, and settings — they never share
state, and neither can see the other's files.

Conversation ids are namespaced too (`gchat:spaces/AAA`, `teams:19:…`); Slack ids stay bare, so
every row written before multi-platform support keeps resolving with no migration.

Graph event processing intentionally accepts only edits/reaction additions from the preceding
24 hours (and after subscription activation). This is shorter than the seven-day deduplication
retention, so later updates cannot replay old message history. If Graph omits `messageHistory`,
activation may use a present reaction's own `createdDateTime`, never the message's modification
time. A persisted snapshot-support cutoff excludes reactions added before the upgraded transport
starts, so remove and re-add the activation emoji for a fresh post-upgrade test. Existing removal
history prevents fallback. Stop/Tick may use the same fallback under their own persisted cutoff,
only within ten minutes of the reaction's `createdDateTime`. Personal Bot Framework conversations
use different IDs from Graph chats: personal edits and reactions to bot answers stay on the native
bot event path. Graph subscriptions here cover group chats and channels. Removing Xavier retires
the corresponding subscription and invalidates its queued event work. Graph file descriptors are
reported when unavailable; this option does not grant SharePoint file-download permissions.

For Graph delivery troubleshooting, filter the admin Audit feed for `teams_graph_callback_*`.
`received` proves a notification POST reached the Graph handler; `accepted` records the verified
conversation/message target only after successful processing or durable acceptance. `rejected`
records a fixed reason (invalid batch, unknown subscription, invalid resource, tenant/client-state
mismatch or unsupported change), and `failed` records a retryable 503 and optional numeric provider
status. Validation challenges have their own `validated` event and do not prove notification
delivery. Diagnostics exclude tokens, request headers, bodies and unverified identifiers. If no
receipt exists, correlate provider delivery with ingress/security logs; an empty queue cannot
distinguish a blocked POST from an absent provider notification.

The subscription's JSON `resource` selector uses literal Teams identifiers, for example
`/teams/<team-id>/channels/19:example@thread.tacv2/messages`. Percent encoding belongs to the
message-fetch HTTP path, not to this selector. `subscriptionResource` records the registered
form; ordinary renewal cannot change a provider subscription's resource. A deployment with an
older encoded registration and validation-only audit evidence needs a scoped replacement, not
another renewal or restart. Preserve the conversation's activation cutoffs and actor checks;
confirm authenticated change-notification delivery before retiring the prior registration.
