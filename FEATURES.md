# ChannelGate — Features

## Protocol hardening from the 2026-12-05 security review (0.7.1, 2026-12-05)

Nine places where the gateway accepted a request on less than it could have checked. Each now
checks the stronger fact; none changes a working, correctly configured deployment except where a
line below says so.

- **Google Chat endpoint: the shared-account token is accepted only until the app has signed as
  itself.** Google signs endpoint requests three ways (`docs/PLATFORMS.md`, Google Chat step 9).
  Two name this deployment's app (an add-on's own service account; a standalone app whose
  authentication audience is the project number). The third — Google's shared Chat account with
  the endpoint URL as audience — is what ANY standalone Chat app pointed at the URL produces. The
  endpoint keeps accepting it for a deployment configured that way, and refuses it (`401`,
  `shared Chat account refused: this app signs as itself`) from the first verified request that
  used one of the app-specific forms (`src/platforms/googlechat/sender-pin.ts`, kept across
  restarts under `_meta`, lifted when the saved project number or add-on account changes). A
  connection that can verify by URL audience only says so on its status line and in the connect
  log. The project-number audience is now the documented recommendation.
- **Teams webhook: Teams keys only, and the configured tenant only.** A Bot Framework token must
  be signed by a published key endorsed for `msteams` (`401` otherwise), and when a tenant ID is
  saved the activity's tenant (`channelData.tenant.id` or `conversation.tenantId`) must equal it
  (`403` before anything is queued; an activity that names no tenant is refused too). With no
  tenant ID saved every organization is accepted, as before, and the status line and connect log
  say so (`src/platforms/msteams/verify.js`, `webhook.js`, `transport.js`).
- **Run API: an `idempotencyKey` is matched only within the caller's own key space.** One space
  per conversation for channel tokens, one for the organization-wide key
  (`idempotencyScopeOf` in `src/gateway/api-runs.js`). Another conversation's token that sends a
  key someone else used starts its own run; it no longer receives the other conversation's job.
- **Run API: a channel token's run list is narrowed before `limit`.** `GET /api/runs?limit=N`
  with a channel token returns that conversation's N newest runs; busier conversations no longer
  push them out of the page (`listApiJobs`).
- **Slack approval cards: a click decides only from the card the approval was posted as.** The
  click's conversation and message must be the stored ones (`approvalClickMatchesCard` in
  `src/slack/approvals.js`); anything else decides nothing, is logged as
  `approval_click_mismatch` and tells the clicker so. Teams and Google Chat decisions were already
  bound to their card.
- **Control socket: the signed toolset is final.** A run capability that carries a toolset claim —
  every capability the daemon mints — decides the tool surface; the connecting client's own
  `toolset` (the hello frame, or `CG_TOOLSET` on the stdio entry) is read only for a capability
  without the claim (`signedToolset` in `src/mcp/gateway-server.js`).
- **A permission the model asked for itself is never remembered.** `permission_prompt` is Claude
  Code's permission target and also an ordinary gateway tool, so the model can call it directly
  with any tool name. Such a request gates nothing, but approving it "forever" or "for this
  thread" used to add that name to the channel's approved tools (or the thread's), where later
  real requests pass without a card. The daemon now recognises a direct request two ways — the
  run's signed harness is not Claude Code (Codex never calls the tool as a harness), or the Claude
  stream shows a tool call that names the permission tool
  (`src/gateway/direct-permission-requests.ts`, `src/engines/stream.js`) — and such a card says
  the model asked for it itself (Slack: *Permission asked for by the model*; Teams and Google
  Chat: the first line of the card's details) and offers **Approve once** and **Deny** only, as do
  browser approval links and the admin Approvals page. The two functions that write a remembered
  approval refuse a marked request whatever asked, including a button replayed from a card posted
  before the mark arrived. Harness-raised requests are unchanged.
- **Activity dashboard: the CSRF token is read from the `X-CG-CSRF` header only.** The one caller
  that put it in the URL — the call overlay's page-hide notice — is now a keepalive request with
  the header (`src/web/activity.js`, `src/web/call-overlay.js`). An Activity tab opened before the
  update keeps the old script until reloaded; its page-hide notice is refused and the call then
  ends by the server's own timeout instead of suspending.
- **Resume page: the command is data, and the page has its own policy.** `/resume` writes the
  command into its script with `<`, `>`, `&`, U+2028 and U+2029 escaped, wires the Copy button
  from that script, and sends a per-response nonce `Content-Security-Policy`
  (`default-src 'none'`, no framing, no form target) with `Cache-Control: no-store`
  (`src/web/resume-page.ts`).

Platform scope: the permission, toolset and run API changes are in the shared core and apply on
every chat system; the Slack click check is the Slack counterpart of what Teams and Google Chat
already did; the Google Chat and Teams items are each that platform's own endpoint. Harness scope:
the model-requested permission rule covers Claude Code (including licenses that run on it) and
Codex; everything else is independent of the harness.
→ TEST-PLAN: Protocol hardening from the 2026-12-05 security review.

## Self-service tokens: only in a person's own foreground turn, announced in the thread (0.7.1, 2026-12-05)

`create_api_token` (the conversation's HTTP run API token) and `create_my_skill_token` (the
personal skill catalog token) return a long-lived bearer into the run that asked, and the token
keeps acting as its owner after that run is over. Both tools carried a verified author in every
kind of run, so a schedule or a background agent that read injected content could mint one with
nobody watching. Two rules now live in one module (`src/gateway/credential-tools.ts`) for every
tool of this kind, on Slack, Microsoft Teams and Google Chat and with Claude and Codex alike:

- **Who may ask.** Only a turn a person started by writing in the conversation: the run's origin
  must be that conversation's own chat foreground origin (`slack_foreground`,
  `msteams_foreground` or `googlechat_foreground`, matched against the conversation's chat
  system), with a verified author, a thread and the full tool surface. Every other run is
  refused with one sentence that says what it is and what to do instead: a schedule or loop
  tick, a background agent, a follow-up the gateway started on its own (a finished background
  job, a reminder, a nudge), a turn replayed after a restart, the diagnosis run, the memory
  review, a message from another channel's agent, a run started through the HTTP run API (so a
  channel token cannot mint another token), a voice call or relayed request, an SSH session, a
  meeting transcript run and a saved approval. Nothing is created.
- **Everyone sees it.** After a token is created the daemon posts a notice in the thread it was
  asked in, through the platform-neutral path (`postNotice`; daemon IPC `credential-notice`,
  with the loopback route `/internal/credential-notice` for host runs): who created which kind
  of token, its name and id, what it can do and who can revoke it. Never the value. The daemon
  writes the sentence from the token's kind; the caller's label is stripped of markup and
  mentions.
- **A failed notice never hides the token.** When the chat system is down or refuses the post,
  the tool still returns the value, logs `credential_notice_failed` (conversation, author, kind,
  id, reason) and tells the agent to say in its reply that it created the token.
- `list_api_tokens`, `revoke_api_token`, `list_my_skill_tokens` and `revoke_my_skill_token` work
  from any run: they hand out nothing and only reduce. Tokens created from Slack Settings or the
  Activity dashboard are a person's own click and are unchanged.
→ TEST-PLAN: Self-service tokens need a person's own foreground turn (2026-12-05).

## A conversation's shared connections are its managers' to change (0.7.1, 2026-12-05)

A conversation's shared Composio account (`composio-agent`) and its Make toolbox act for every
run there: whoever sets one decides which account later "use the channel's account" requests run
through, other people's and admins' included. Any member or named guest could replace or remove
them from the chat settings. One rule (`canManageChannelConnections`,
`src/gateway/channel-connections.ts`) now decides who may set, replace or clear them: an admin,
the conversation's managers (`canManage`: approved members where the conversation is managed by
its members, the listed people where it is managed by a list, admins only otherwise) or the
owner of a direct message. Every surface renders the controls only when the rule holds and asks
it again, with the person's roles of that moment, before writing:

- **Slack.** Settings → MCP shows the *Shared account* and *Make toolbox* rows and their state
  to everyone, and the Connect / Edit control only to those who may; others read "🔒 Managers
  change the shared Composio account and the Make toolbox. Your own account is under You." The
  inline forms' open, save and Remove, and the older connections editor and clear buttons of a
  view left open, all refuse with the rule's sentence.
- **Microsoft Teams and Google Chat** (one shared settings page: card, dialog and task module).
  The token inputs, *Save connections* and the Disconnect buttons are replaced by the rule's
  sentence. The immediate handlers, the batch's staging, *Apply to channel* and *Apply to thread*
  each ask again, the last two against the record being replaced, so a manager taken off the list
  while a card is open writes nothing. A thread's own connection (replacing it, disconnecting it,
  or dropping it with *Follow channel*) follows the same rule, because it changes the account
  for everyone who writes in that thread.
- **Private browser settings.** *Channel connections* lists the state without the form or the
  Disconnect buttons; a hand-built POST is refused with "Not saved. Only this conversation's
  managers or an admin can change its shared connections …" and stores nothing.
- A person's own Composio account (the You page, *My connections*, `set_my_composio_token`) is
  theirs to set and clear, guests included. No gateway tool writes a conversation's connection
  tokens, and the admin UI's routes were already admin-only. Seeing which apps the shared account
  has connected is unchanged.
→ TEST-PLAN: Shared connections follow the conversation's managers (2026-12-05).

## A non-manager's own SSH access waits for a manager (0.7.1, 2026-12-05)

SSH hands a person an interactive shell as the conversation (its files, its CLI logins, Claude
and Codex, its network) in a session nobody else reads. Anyone admitted to a conversation, a
named guest included, could enable that for themselves with one sentence and no human in
between. `grant_channel_ssh` for one's own access now follows one rule
(`src/gateway/ssh-self-grant.ts`) on Slack, Microsoft Teams and Google Chat, with Claude and
Codex alike:

- An admin, one of the conversation's managers (`canManage`) and the owner of a direct message
  get their own access at once, as before.
- Anyone else (a member where only admins or a list manage, and every named guest) is answered
  "awaiting approval". The exact call is saved as a durable control-plane approval (no deadline,
  survives a restart) and a manager-tier card is posted in the thread: "Give <name> SSH access to
  THIS channel's container? …". One of the conversation's managers or an admin approves it; the
  requester's own click, another non-manager's click and Auto mode do not. The click applies the
  grant as the requester, refuses it if they have lost access to the conversation meanwhile, and
  logs `ssh_self_grant_approved` (requester and approver) beside the usual
  `channel_meta_changed` (`sshUsers`) row.
- The rule is asked on every request by someone who holds no grant, not only the first: access a
  manager removed is not restored without a new approval. A request that could never be applied
  (the conversation does not admit the person, or is not set up yet) is refused at once and no
  card is posted.
- Removing one's own access, registering and removing one's own keys, and a manager granting or
  revoking another person stay immediate. The tool itself refuses a non-manager's own grant that
  did not arrive as an approved card, so the gate and the write cannot drift apart.
- A saved call records the tier its requester is held to whenever the card is stricter than who
  may ask (`savedRequesterTier` in `src/mcp/gateway-server.js`): none for this card, and exactly
  what every existing card already recorded.
- On a chat connection that delivers no clickable card (Google Chat over Pub/Sub sends decision
  links to the requester only, and a requester who is not a manager gets Deny and no Approve), a
  manager grants directly ("grant SSH access to @person"), or an admin approves in the admin UI's
  pending approvals.
→ TEST-PLAN: A non-manager's own SSH access waits for a manager (2026-12-05).

## A signed license can name the installation and key it is for (0.7.1, 2026-12-05)

A license answer is signed, but until now nothing in it said which deployment it was for: an
answer captured from one deployment verified on every other. The signed `license` object may now
carry `installationId` and `keyHash` (lowercase hex SHA-256 of the license key). A daemon that
finds either requires it to equal its own installation id or the hash of its configured key
(`licenseBindingProblem` in `src/ee/license.js`):
- an online answer that names another installation or key is ignored like an answer with a bad
  signature — nothing is cached, the last verified tier continues under grace, and the License
  card's banner says the answer was issued for a different installation or license key;
- an offline payload (`CHANNELGATE_LICENSE_PAYLOAD`) that names another installation or key is
  `payload_rejected` with that reason and a remedy that points at the Installation id on the card.

A license without either field is accepted as before, so every license issued so far keeps
working. The check takes effect for a deployment once the licensing platform signs these fields
into its answers; that is a platform change, not part of the gateway. `docs/LICENSE-KEYS.md`
documents the two fields. Platform scope and harness scope: independent of both.
→ TEST-PLAN: A signed license can name the installation and key it is for.

## The gateway never follows a link inside a channel's runtime artifact folder (0.7.1, 2026-12-05)

A channel's runtime artifact folder (`~/ChannelGate/.runtime/<platform>/<slug>`, and the project
lane's twin) is the one host directory the daemon and the channel's container both write. Under
rootless Podman the agent in the container is the daemon's own user, so any name in that folder
can be replaced, at any moment, by a symbolic link to somewhere else on the host. The daemon is
not confined, so a read or write that followed such a link acted on the host file instead.

Every daemon-side read and write below that folder now goes through
`src/gateway/shared-files.ts`, which never resolves a container-controlled name by path:
- each directory on the way is opened with `O_DIRECTORY | O_NOFOLLOW` relative to its already
  open parent, so a directory that is a link is refused, and a swap after the open changes
  nothing (the descriptor names the directory, not the path);
- a managed directory whose name holds a link or a file is replaced by a real directory, with one
  warning in the log; the link's target is never written, re-moded or removed;
- a write goes to an exclusive temporary file in the pinned directory and is renamed over the
  name, which replaces a planted link's node and never its target;
- a read opens the final name with `O_NOFOLLOW`, requires a regular file, is bounded, and treats
  a link as "no file".

What uses it:
- **SSH sessions**: the in-container `sshd_config` and `authorized_keys`
  (`materializeContainerSshFiles`), the host-key fingerprint read, and each developer's session
  files (`src/gateway/ssh-session.js`: settings, MCP payload, environment, Codex files), including
  their removal when the session ends.
- **Editor attach**: the Claude relay file (`src/runtimes/container/vscode.js`).
- **Codex turns**: the run's scratch directory is created and kept open for the whole turn; the
  answer file is read through that descriptor, so the reply can only be the file Codex wrote
  there. The secret bundle and header helpers are written the same way.
- **Background jobs**: the log tail that is posted into the thread.
- **Session carry between the host and a container**: staging in both directions; the drain
  copies only regular files it opened itself, so a staged link is skipped.
- **Per-run engine files**: the MCP config, the Composio script grant, personal and shared plugin
  folders, and the lockdown settings copy Claude loads with `--settings`. That copy is
  content-addressed, but "it exists" no longer counts: it is kept only when it reads back as
  exactly what this run computed and is rewritten otherwise, so an edited copy is not the next
  run's tool policy.

`npm run check:static` enforces the rule (`scripts/static-shared-paths.mjs`): a plain `node:fs`
call that reads, writes, creates or removes a path built from an artifact-folder root fails the
check unless it carries a reviewed `static-check: allow-shared-path <why>` marker. Five calls
carry one today: the two that create the base folder itself, a log under the gateway root, an
`unlink` (which never follows a link) and a read that only feeds a digest.

Not changed: the folder is still one read-write mount. A process in the container can still read
and edit the files placed there for it; what it can no longer do is redirect the daemon. Channel
work folders keep their own helper (`src/gateway/safe-fs.js`), where an operator's links inside
the tree are legitimate; the voice-call history line now reads `MEMORY.md` through it as well.
Platform scope: independent of the chat surface. Harness scope: Claude and Codex (the answer file
is Codex's; the lockdown copy is Claude's).
→ TEST-PLAN: The gateway never follows a link inside a channel's runtime artifact folder.

## Claude native subagent row names (0.7.1, 2026-12-04)

Claude's native Agent and legacy Task progress rows use the launch's explicit name or short task
**description** as their label, such as `file_one` and `file_two`. The agent type (for example
`general-purpose`) is a fallback when no task label is supplied. Task start/progress frames keep
that label on the same tool-use identity, while changing descriptions and completion summaries
remain row details. Each child still closes independently with its elapsed time and token total.
The shared cold/warm Claude stream consumer owns the mapping; Codex row naming is unchanged.
→ TEST-PLAN: Claude native subagent row names (SLK-203).

## Make a license the default; see where each license is hard-coded (0.7.1, 2026-12-04)

An administrator can make any license the gateway default with one button, from three places:
Admin → **Subscriptions** (each card), Settings → **Licenses** (each row) and, for an
organization-admin owner, the **Subscriptions** tab of their Activity dashboard. The current
default shows a *Default license* badge instead. A license that cannot be the default (switched
off, limited to one conversation, the per-channel Codex account) says why.

Make default (`src/gateway/default-license.ts`, `POST /api/engine-licenses/:id/make-default`,
Activity `POST /activity/:id/api/subscriptions/:engine/default`) writes the gateway default
(`engine`; the default's further licenses are kept minus the new one when the harness stays and
dropped when it changes) and moves every conversation that follows the default:
- channels and DMs without a license of their own, and every new thread in them, run on it;
- every existing thread there that is not pinned moves on its next message. Without this an
  unpinned thread keeps the license its session started on (`decideThreadEngine`); the button
  records a one-shot pending move per thread (`thread_overrides` kind `follow_default`), so the
  next turn switches like a person's own re-pick — a fresh native session on the new license with
  the thread's chat history replayed (a native session belongs to the login that minted it). The
  move happens once: a later failover onto another license is not undone;
- channels whose own license is set and threads pinned to a license keep theirs.
Re-applying the current default moves threads that are still on another license. The change is
audited as `engine_default_changed` (from, to, threads moving, author). It is refused with the
reason, and nothing changes, for a license that cannot be the default.

**Hard-coded** (`licenseDefaultFacts`): each card and row says *Hard-coded in N channels · M
pinned threads* (or *Not hard-coded to any channel or thread*). A channel counts when its own
license is this one; a thread when it is pinned to it. Clicking the line expands the list of
channels (with Teams / Google Chat marked) and of channels with pinned threads and their counts.
The list stays open across the page's refresh. These facts are added only for administrators:
the admin routes, and the Activity reading of an owner who is an organization admin right now
(re-checked on every request; Make default from Activity also needs the session's CSRF token).
Platform scope: admin web UI and Activity dashboard, independent of the chat surface; the move
applies to conversations on every surface. Harness scope: Claude and Codex.
→ TEST-PLAN: Make a license the default; see where each license is hard-coded.

## Renew or sign in again from Subscriptions (0.7.1, 2026-12-04)

An administrator can fix an expired or disconnected login straight from its card on Admin →
**Subscriptions**. Each card for a sign-in the gateway owns — the default Claude and Codex
sign-ins, Codex EU, Claude Extra's subscription and every admin-added Claude or Codex sign-in
license — gets two actions (`src/gateway/subscription-signin.ts`, admin routes in
`src/web/routes/subscriptions.js`, panel in `ui/admin/admin-ui-subscription-signin.ts`):

- **Renew** refreshes the access token exactly as a turn would before it runs (the relay's own
  locked cheap refresh turn in that login's directory: `resolveContainerClaudeToken`,
  `resolveExtraClaudeToken`, `resolveContainerCodexToken`). "Login expired" on a card usually means
  only that the short-lived access token ran out while nobody used the license, so this one click
  is normally enough. A login whose session has ended says to sign in again. Two clicks share one
  refresh.
- **Sign in again** opens a panel on the card. Claude uses a browser code flow
  (`src/gateway/claude-signin.ts`): the daemon starts `claude auth login --claudeai` with that
  login's own `CLAUDE_CONFIG_DIR`, shows only Claude's validated authorize URL, and the admin
  pastes the code the Claude page shows. The CLI writes the login itself; the gateway never
  reads, copies or returns a credential. The child gets no provider routing, API key, OAuth token
  or display, so it cannot open a browser on the host. Codex uses the existing ChatGPT device
  code (`channel-codex-login.js`, now also for Codex EU). Every panel also offers the equivalent
  gateway-host terminal command with a Copy button. A default Claude login held as a setup token
  shows `claude setup-token` and where to paste the result.

The renew/sign-in facts (flow, command, note, renewable) are added only by the admin route; the
Activity viewer's shared reading carries none of them. Sign-ins and renewals are audited
(`engine_license_signed_in` with `via: "subscriptions"`, `engine_license_renewed`). An open panel
survives the page's periodic refresh. The usage reader itself still never refreshes or changes a
login: expired cards now say that the next turn renews the token, or that an administrator can
renew it or sign it in on this page.
Platform scope: an admin web UI feature, independent of the chat surface. Harness scope: Claude
and Codex.
→ TEST-PLAN: Renew or sign in again from Subscriptions.

## Personal switch for pending-decision summaries (0.7.1, 2026-12-04)

The scheduled "I'm waiting on your decision in N threads" direct message (08:00 and 14:00 in the
follow-up time zone by default) now has a per-person switch: Activity → Settings → General →
**Pending-decision summaries**, on by default. Turning it off (`followupDigests: false` on the
user record) stops that person's scheduled digest on Slack (`digestRecipients` in
`gateway/followups.js`) and on Teams and Google Chat (`runPlatformDigestTick`); everyone else is
unaffected. The card shows the configured hours and time zone, and says when an administrator
has turned the organization-wide `followupRemindersEnabled` switch off. `/pending`, Done/✅
tracking and quiet-thread reminders are unchanged. The change is audited as
`user_followup_digests_changed`.
→ TEST-PLAN: Personal switch for pending-decision summaries.

## Harness refusals name the approved choices (0.7.1, 2026-12-04)

A harness excluded by **Approved harnesses** is refused with the same message everywhere:
the requested license's display name, `Approved here: …`, and how to change the policy. HTTP run
API admission (403), background-agent admission, channel/thread selections and the shared runner
(including schedules, loops and delegated turns) reuse the directive's existing
`channelEngineRefusal` message. Nested `claude` and editor sign-in diagnostics use it too. License
labels are shown instead of internal license ids; removed licenses are omitted. Existing status
codes, error codes, approval enforcement and conversation-limit diagnostics are preserved.
→ TEST-PLAN: Harness refusals name the approved choices.

## Slack `/home`; anyone in the conversation stops its work on Teams and Google Chat (0.7.1, 2026-12-03)

- **`/home` on Slack** (`src/slack/message-pipeline.js`, `src/slack/home-command.ts`,
  `src/gateway/chat-home.ts`). The overview Teams and Google Chat give — the conversations the
  person may talk in (Slack App Home's Channels rule with Slack's membership proof for private
  conversations, `gateway/home-conversations.ts`), their open conversations with permalinks (the
  Activity list, through the conversation service) and a personal Activity sign-in link that
  expires in 10 minutes (approved users and admins only) — now also answers on Slack, from the
  same builder. Typed `/home` in the DM with the bot is a normal reply there; `@agent /home` in a
  channel thread is an ephemeral (`chat.postEphemeral`, `ephemeralOnly`) shown only to the asker in
  that thread, and a refused ephemeral is never re-posted into the thread (the thread hears only
  "I couldn't reach you privately"). The installer manifest (`slack-app-manifest.json`) also
  registers `/home` beside `/menu`, `/stop`, `/status-cg`, `/secrets` and `/model`, handled in
  `app.js`: an ephemeral response, answered only where the conversation admits the person
  (`isAuthorized()`), otherwise it says where to ask. Slack declares `homeOverview: "command"`;
  App Home, Slack's own `/pending` and the follow-up digest are unchanged. No engine starts.
- **Anyone in the conversation can stop its work on Teams and Google Chat, as on Slack**
  (`src/platforms/conversation-controls.js`, `cancelPendingForSession` in
  `src/platforms/msteams/transport.js` and `src/platforms/googlechat/transport.js`). Slack's
  `stop`, 🛑, `/stop` and `/clear` (`stopRunsInChannel`, `abortRunsInChannel`) stop every running
  and queued request of the thread for any sender the conversation admits. Teams and Google Chat
  refused `/stop`, `/cancel`, `/clear` and 🛑 from anyone but the request's author or an
  organization admin whenever another person's request was running or queued. Now the admission
  gate (`isAuthorized()` before any command — admin, approved user under the conversation's access
  policy, or a guest with a grant) is the whole check: the session's running request is aborted,
  its lane's waiting requests never start, the durable queued rows are cancelled, and the loop
  ends, whoever asked for them. An unapproved person or a guest without a grant is still refused
  before any command, exactly as on Slack. Unchanged and identical on every surface: `stop active`
  stops only your own running turn (admins: any), and a queued message's own Steer / Cancel
  request card stays its sender's or an admitted admin's, like Slack's busy-thread card. Help
  (`/help`, 🛑 Stop sign topic, `/tasks`), the gateway-usage guide and the docs say so.
  → TEST-PLAN: Slack `/home` and stop-by-anyone on Teams and Google Chat.

## Teams and Google Chat: native reminder pings, no Teams delete markers, Slack's loop stop rule (0.7.1, 2026-12-02)

- **Reminder and schedule pings in the surface's own mention form**
  (`src/platforms/notify-mentions.ts`). A schedule's `notify` (`channel`, `user` + id, `none`) used
  to be Slack markup (`<!channel>`, `<@U…>`) everywhere: on Teams and Google Chat a plain reminder
  showed it literally and pinged nobody, and an Acknowledge card pinged nobody at all. Now:
  - **Teams, one person:** `<at>Name</at>` plus its mention entity — inside the Acknowledge card
    (a TextBlock and the card's `msteams.entities`, Microsoft's documented card mention) or in
    front of the text of a plain reminder, the 2nd notice, the "Running" announcement and a
    direct-in-channel result. The name comes from the user record, else the roster.
  - **Teams, whole channel:** no ping. Microsoft documents that bots cannot mention a channel,
    a team or everyone ("Channel and team mentions aren't supported in bot messages"), and the
    adapter declares `broadcast: false`; the notice is posted without fake markup.
  - **Google Chat:** `<chat-user data-user="users/all">` for the space (`broadcast: true`) and
    `<chat-user data-user="users/{id}">` for a person (a stored email is mapped to the numeric id
    through the space roster, else the email form), in the message text beside the card.
  - Non-Slack reminder text now goes through the surface formatter (model/user-authored `<at>` or
    `<users/…>` sequences defanged), uses standard Markdown bold, shows "React ✅" instead of
    `:white_check_mark:`, and Slack control markup in saved text becomes the plain word
    (`@channel`, `@name`). The mention is added after defanging. Slack's text is byte-identical.
- **Teams leftover working message is edited, not deleted.** Teams keeps "This message has been
  deleted." wherever a bot deleted its message, so the Teams adapter now declares
  `deleteTombstone: true` and a working message left beside a freshly posted answer becomes
  `_Finished — the answer is below._` (deleted only if that edit fails). This was the only place a
  Teams bot message was deleted as cleanup; queue cards and progress were already edited.
- **Loop stop follows Slack's rule on Teams and Google Chat.** Slack's `stop`, 🛑, `/stop` and
  `/clear` drop a thread's loop for any admitted sender. Teams and Google Chat refused `/stop`,
  `/cancel`, `/clear` and `/loop stop` from a non-admin when another person started the loop; any
  participant admitted to the conversation (`isAuthorized`, checked before any command) may now
  stop it, a running tick included. (Since 2026-12-03 another person's running or queued request
  follows the same Slack rule; see above.)
  → TEST-PLAN: Teams and Google Chat reminder pings, delete markers and loop stop.

## Teams and Google Chat: `/home` and `/pending` (0.7.1, 2026-12-02)

Slack App Home lists the conversations a person may use, and Slack's `/pending` lists the threads
waiting on their decision. Teams and Google Chat had the scheduled digest but neither surface.

- **One dispatcher, both surfaces:** `dispatchMessageText` (`src/gateway/chat-feature.ts`) hands
  `/home` and `/pending` (bare, any case) to `src/gateway/chat-home.ts`, loaded on first use. The
  surface decides through two new declared capabilities (`src/platforms/contract.js`):
  `homeOverview` (`"app-home"` Slack — its App Home tab, no typed command; `"command"` Teams and
  Google Chat; `"none"` answered as not available) and, for `/pending`, the existing
  `followupDigests` (`"history"` Slack keeps its own slash command; `"turns"` Teams and Google
  Chat; `"none"` answered as not available). On Slack both return false and the text continues
  exactly as before.
- **Private answers** (`privateReplies` capability, `src/platforms/private-reply.ts`): asked in the
  person's direct message, answered there; otherwise `"viewer"` (Google Chat — a
  `privateMessageViewer` message in the same space and thread, only the asker sees it),
  `"direct-message"` (Teams — the asker's personal chat, opened through the source conversation's
  service URL, and the room gets only "📬 I sent your `/home` answer to our personal chat."),
  `"ephemeral"` (Slack, declared for completeness) or `"none"` (told to ask in a direct message).
  A delivery that fails (no personal chat yet, a private post refused or returned public) never
  falls back to the shared conversation: the room is told the answer was not given and how to get
  it.
- **`/home`** for the asking account, on its own surface only:
  - *Conversations you can talk in* — Slack App Home's Channels rule, moved to the platform-neutral
    `src/gateway/home-conversations.ts` (Slack's Channels tab now calls it too, unchanged): non-DM
    conversations whose stored policy passes `isAuthorized()` (guest grants included), then a
    fail-closed membership proof per conversation — on Teams/Google Chat the conversation
    surface's `access().allows()` (the Activity rule: entry and settings not disabled/archived/
    deleted, bot still a member, `isAuthorized()` again and the live roster). Every Teams channel,
    group chat and Google Chat space needs the roster proof (no Slack-style public exemption). At
    most 25 listed ("25+"), at most 60 roster reads per call; an unconfirmed roster is named, never
    guessed. Each line shows the mode label and a pinned engine.
  - *Your open conversations* — `conversationService().list()` (status open, 10), the Activity
    list for this person (linked accounts included), each with its thread link and status.
  - *Activity* — a fresh 10-minute sign-in link for this account
    (`createOwnerActivityUrl`, `src/web/activity.js`; minted only while the Activity router
    serves a connected workspace, otherwise "not available"). Open conversations and the link are
    for approved users and admins; a guest sees only the conversations that admitted them.
- **`/pending`** — `platformPendingFor` (the digest's own predicate), approved users and admins
  only, follow-up reminders on. Delivered into the person's direct message (asked there, or the
  Teams personal-chat route) it is the digest itself (`formatPlatformDigest` + the new shared
  `recordPlatformDigest`): same header, links, previews and ✅ footer, it replaces the previous
  digest in place, and ✅ on it dismisses exactly the listed threads. Shown in place (Google Chat
  private message) the footer names reply/Activity Done instead of ✅. Nothing waiting is said
  privately too. Typing `/home` or `/pending` in a tracked thread is not recorded as the person's
  answer there (`ingest.js`). The in-session `/tasks` is unchanged.
- Routing: both take the Teams control lane and Google Chat's (`GOOGLE_CHAT_CONTROL_COMMAND`, so a
  registered Chat slash command bypasses the mention gate), never queued behind a running turn.
  Teams `/help` (one-message guide ~3,000 characters; the card dropped redundant default
  `spacing` to stay well inside its 24 KB budget), Google Chat help and the shared fallback help
  list both. No schema change. Engine-independent (no engine runs).
  → TEST-PLAN: Teams and Google Chat `/home` and `/pending`.

## Teams: thread context on a fresh session (0.7.1, 2026-12-02)

Google Chat (and Slack) show a session that starts inside an existing thread the thread's earlier
messages; a Teams run mentioned in the middle of a reply chain or a group chat started blind unless
the model chose to call `conversation_history`.

- **Same excerpt, same bounds as Google Chat** (`src/platforms/thread-hydration.js`, called from
  the shared turn in `src/platforms/conversation-turn.ts` after the session queue): the last 20
  earlier messages, each collapsed to one line and capped at 1,000 characters, 8,000 in total
  (newest kept), cut at the triggering message and anything after it, framed as quoted UNTRUSTED
  conversation with defanged sentinels, prepended only when the session key has never had a
  session (a resumed thread or one after `/clear` is never re-read), replayed through
  `getFallbackContext` on a mid-turn heal, switch or failover.
- **Teams scope** (`teamsHydrationScope`, `src/platforms/msteams/thread-hydration.ts`): a channel
  REPLY reads its own reply chain (root + replies); a new top-level post, or an edit or reaction on
  a root, has nothing earlier and reads nothing. A group-chat message that starts a new session
  (every unquoted mention does, `src/platforms/reply-sessions.js`) reads the chat's recent
  messages — the shared helper accepts a `{ threadKey: "", flat: true }` scope for this and says
  "chat" instead of "thread" in the frame. Triggers are a person's message or edit (Bot Framework
  activity or Graph event), a reaction (the reacted message is cut as well) or Ask ChannelGate; a
  fork's opening request and a meeting-transcript summary are not hydrated.
- **Same gate as history reads.** The transport installs `hydrationScope` only beside the Graph
  `readHistory` (`src/platforms/msteams/history.js`), i.e. only with Teams all-message events, and
  the read uses the subscription resource stored for THIS conversation — never another chat,
  channel or team. **A personal (1:1) chat has no Graph history scope and is never hydrated** (it
  has no subscription record, and the bot already receives every message there). No record or a
  Graph 401/403 (`code: "ESCOPE"`) logs `thread hydration skipped (scope)` once per process; any
  other failure or a read slower than 5 s leaves the turn unchanged and posts nothing.
- **Senders** are named as in Google Chat: Graph's display name, the app's own and other apps'
  messages labelled `[app]` (shown `(app)` in the excerpt; the bot's own earlier answers are kept
  and labelled, as on Google Chat and Slack). A user message Graph returns without a display name
  is named from the gateway's user record (roster Entra id → Teams user id → Users page name),
  else the conversation roster, through one roster read per page (`createTeamsSenderNames`); this
  also improves `conversation_history`. A refused roster leaves "unknown".
- The Teams operating manual (`platforms/msteams/reading.md`, `platform.md`) explains the block.
  → TEST-PLAN: Teams fresh-session thread context.

## Google Chat: forks onto another license or harness; `/files` and `/model` as dialogs (0.7.1, 2026-12-02)

- **`/fork :shortcut [:effort] <new message>`** works in Google Chat as on Slack (the
  `forkShortcuts` capability; Teams still refuses shortcuts with the `/model` hint). The shortcut
  is an administrator's model shortcut (Settings → Model shortcuts); unknown names, an engine that
  is off, an invalid model or effort, a harness outside the conversation's **Approved harnesses**
  and a license limited to another conversation are refused with the reason when the command
  arrives ("Can't fork this thread: …"), and checked again when the fork is created. Every other
  fork rule is unchanged: named threaded spaces only, the source turn finishes first and its
  later messages wait, requester-authored child turn, one Activity row, `/stop` before creation
  cancels, nothing recreated after a restart.
  - **Same license** as the source session: the native session copy, with the shortcut's model and
    effort pinned on the new thread.
  - **Another license or harness**: before any thread exists the source thread is read through
    the connector's history reader under the admin-approved `chat.app.messages.readonly` app scope
    (newest 30 messages, the people's messages before the `/fork` request plus the app's answers
    completed before the copy) and framed like thread hydration — at most 20 messages, each one
    line of at most 1,000 characters, 8,000 characters in total, quoted as UNTRUSTED source-thread
    context after a line naming the new runtime and the source thread's link. The new thread is
    pinned to the shortcut's license (the selection's other licenses per `impliedLicensePool`),
    model and effort and starts a FRESH session from that replay; its request line says
    "· continuing with {engine} from Google Chat history". The replay rides the durable child
    request (`replay` on the fork descriptor, no source session id), so the source thread is
    released at once and a restart never reads it again; a queued child rechecks only the
    requester's access. A Lean (clean) source forks with no replay ("clean session; no history
    replay").
  - **No silent fallback.** A missing or revoked history scope (the remedy names the scope), a
    failed read, a read slower than 15 seconds or a thread with nothing readable refuses the fork:
    "The fork could not be created: … Nothing was created." — never a same-license copy or a blind
    start.
- **`/files` and `/model` as native dialogs on the HTTP endpoint connection**, like `/settings` and
  `/secrets`. The command posts a private launcher (requester-only) whose **Open files** /
  **Choose model** button is a sealed reply-menu action that opens the window; the reply menu's
  **📂 Files** and named-file buttons open the file browser (or that file's preview) as a dialog
  too. Dialog events are answered synchronously inside the HTTP request and never written to the
  durable inbox; each window's state is opaque, expires after 15 minutes, and only its opener in
  its own space may use it, for that window only.
  - **Files:** folders open in place, a file opens its text/Word preview with **Download** and,
    where eligible, **Edit in browser** links, **Back to files** returns to its folder, **Upload
    files** shows the uploader link (write access only). `/files <folder>` opens on that folder.
    Every click re-authorizes the opener against the conversation's workspace grant.
  - **Model:** step 1 lists the models of the license a turn would run on (a harness row first when
    the conversation may run several; **Clear this thread's choice** when the thread has a pin);
    step 2 the efforts that model supports (skipped when none); step 3 **Just this thread** or
    **Whole conversation**, which saves through the shared General settings policy
    (`settings.runtime.apply`): the same authorization, approved harnesses, license selection,
    model/effort validation and audit as the settings card, and refused ("These settings
    changed…", with **Back to models**) when the runtime changed after the window showed it.
    **← Back** and **Change again** navigate; nothing is saved before the scope is picked. Licenses
    are chosen with `/license` or Settings.
  - Over **Pub/Sub** nothing changes: `/files` lists the folder as text with typed commands and the
    upload link, `/model` opens the settings card with the typed runtime commands, and `/model
    <harness> <model>` still saves directly. Neither window ever holds a credential.
- Automated coverage and the live cases: → TEST-PLAN: Google Chat forks onto another runtime and
  the files and model dialogs.

## Teams and Google Chat: follow-up digests, done/reopen, nudges, reminder acknowledgements and replies to the bot's own posts (0.7.1, 2026-11-29)

Slack's pending-response digest, ✅ done/reopen, quiet-thread nudge and reminder acknowledgement
were driven by Slack's channel stream, Slack history and Slack reactions, and nothing equivalent
ran on Teams or Google Chat. A reply under the bot's own schedule result there also needed a
mention and started a blind session.

- **Follow-up source per surface** (`followupDigests` capability, `src/platforms/contract.js`):
  Slack `"history"` (unchanged `followups.js`/`nudges.js` path), Teams and Google Chat `"turns"`
  (`src/gateway/platform-followups.ts`). Tracking reuses Slack's `followup_threads` /
  `followup_done` / `followup_digest_messages` rows (qualified conversation id + native thread
  root; no schema change): every admitted human message in a channel/space thread records a
  participant and "who spoke last" (`ingest.js`, before access is decided, like Slack's passive
  observer), every delivered answer records the gateway (Teams: its Bot Framework id; Google Chat:
  `gateway:googlechat`), and an unaddressed channel message the surface delivers anyway (Teams
  all-message delivery) still records that a person replied. DMs and flat group chats are never
  tracked, as on Slack.
- **Digest**: the same 08:00/14:00 slots and time zone, with a per-surface slot marker
  (`followup_digest_last:<platform>:<hour>`) so each surface fires on its own transport's
  readiness and catches up after an outage; Slack's markers are untouched. Approved/admin people
  of that surface get one 1:1 message through `postNotice` (Markdown links built from the
  Activity entry's source URL, bounded to the surface's message cap), listing only threads where
  the gateway spoke last, the person took part, the Activity entry is not Done and the person has
  not ✅-dismissed it since. A newer digest edits the previous one into "replaced" (one live list
  per person).
- **Done/reopen**: ✅ (Teams `2705_whiteheavycheckmark`/✅, Google Chat ✅) on a digest dismisses every
  listed thread for its recipient and edits the digest to say so; removing it reopens exactly those
  and restores the list. ✅ in a source thread keeps its Activity meaning (starter: Done for
  everyone; participant: hidden for them) and now also dismisses it from that person's digest and
  nudges; **removing the ✅ reopens it** (previously nothing). Removal arrives as the new
  `reopen` reaction intent: Bot Framework `reactionsRemoved`, Graph history (a pure
  `reactionRemoved` only, never an ambiguous flag or a ✅ still shown) and Workspace Events
  `reaction.deleted`. Robot/activation reactions never count as an acknowledgement or dismissal.
- **Nudges**: the in-memory nudge map now routes `"turns"` threads to the surface's live connector
  (`sendPlatformNudge`), independent of Slack's connection; Activity Done or a ✅ since the last
  answer suppresses it. The nudge names the requester with a native mention entity
  (`postNotice` gained `mentions`); in a channel thread it asks for a mention, in a flat chat a
  reply quoting it continues the same session (`conversation_reply_sessions`).
- **Reminder acknowledgements** (`src/gateway/reminder-acks.ts`): on surfaces with native buttons
  (`richCards` adaptive-cards/cards-v2 + `buttons`) a reminder with `ack` and its 2nd notice are one
  card with an **Acknowledge** button carrying only the pre-minted ack id
  (`addAck({ id })`). Teams (`msteams/reminder-ack-controls.ts`, verified `adaptiveCard/action`
  invoke) and Google Chat (`googlechat/reminder-ack-controls.ts`) check the clicker with
  `isAuthorized` for that conversation, refuse a click from another conversation or from a message
  that is not one of the reminder's notices, delete the row (which ends the unchanged escalation
  chain), log `ack_resolved` with `via: button`, and edit every notice to "Acknowledged by …".
  ✅ keeps working where reactions arrive and edits the cards too. As on Slack, any admitted
  participant may acknowledge.
- **Replies to the bot's own posts** (`ownPostReplies` capability, `src/platforms/own-posts.ts`):
  the ids of the bot's unattended posts on Teams/Google Chat (every `postNotice` except 1:1s,
  schedule results and background reports through `deliverResult`) are kept per conversation in
  `_meta` (`own_posts:<conversation>`; at most 200, 30 days). An ordinary new message that replies
  under one — in a thread that post started, or quoting it in a flat chat — passes the mention gate;
  `isAuthorized`, the sudo gate and everything else still apply. A post inside somebody else's
  thread (a nudge, a report there) does not open that thread. A schedule result and its
  announcement carry the fire's session key; the schedule's creator replying under it continues
  that engine session (the thread adopts the row once, only when it has none), anyone else gets
  the thread's own session. Slack keeps its mention gate and records nothing.
  → TEST-PLAN: Teams and Google Chat follow-ups, reminder acknowledgements and own-post replies.

## Teams: message actions — Ask ChannelGate, Browse files, Variables (0.7.1, 2026-11-28)

Slack has message shortcuts (Browse channel files, Channel secrets); Teams had nothing on a
message's own menu. Teams now has an action-based message extension
(`src/platforms/msteams/message-actions.ts`), declared by the tenant in the app manifest's
`composeExtensions` block (`teamsMessageActionsManifest()`, docs/PLATFORMS.md → Message actions),
behind the new `messageActions` capability (Slack and Teams true; Google Chat false — Chat apps
have no message menu).

- **Ask ChannelGate** (`cgAskAboutMessage`): `composeExtension/fetchTask` answers with a private
  window that previews the selected message (literal text runs, never card Markdown) and asks *What
  should I do with it?*. **Send to agent** (`composeExtension/submitAction`) queues the invoker's
  question as **their own** request in the selected message's session — a channel thread under its
  root (the conversation's `;messageid=` suffix, else the message's parent, else the message), the
  group-chat session the message already belongs to (else `group:<message id>`), or the personal
  chat — through the bot's durable intake lane (`connector.enqueueMessageAction`, row id derived
  from the verified invoke so a retry never queues twice; restart recovery, queue cards and Run
  again work as for typed messages). The request text starts with the asker's words ("Question
  about a selected Teams message: …", so it can never parse as a command or ask directive) and
  fences the message as `<selected_message>` content labelled with its author and time, bounded to
  12,000 characters, with a closing tag inside it neutralized and attachments left out.
- **Browse files** (`cgBrowseFiles`) and **Variables** (`cgVariables`) open the existing `/files`
  and `/secrets` windows privately, bound to the invoker and the selected message's session; their
  later steps arrive as `composeExtension/submitAction` and run through the same dialog state checks
  (actor, conversation, tenant, expiry, current access) as `task/submit`; a refusal is always a
  window, never a plain message.
- **Authority:** the JWT-verified webhook envelope is the only identity. The invoker must pass
  `isAuthorized()` for that conversation when the window opens and again on submit; a sudo thread
  refuses non-admins; an unknown conversation (the bot was never mentioned there) is refused with
  the remedy. The Ask window is single-use, expires after 15 minutes and cannot be submitted by
  anyone else. Only the agent's answer to Ask is posted in the conversation.
- Teams `/help` gained a **Message actions** topic; the agent's Teams guide explains the request
  shape. Engine-independent mechanism; the Ask request runs on whatever engine the session uses, so
  live acceptance covers Claude and Codex. → TEST-PLAN: Teams message actions.

## Teams and Google Chat: in-session loops, `/tasks`, `/context`, `/compact` (0.7.1, 2026-11-28)

Teams and Google Chat already showed and paused loops in Settings → Automations, but a loop could
not start there: their ingest dropped the harness's `/loop` pacing (`result.loopWakeup`) that
Slack adopts, and their `/stop` and `/clear` left a loop's pending tick armed. The shared module
`src/platforms/session-controls.ts` closes that gap for both surfaces.

- **Loop creation:** after a delivered, non-aborted turn, ingest arms the turn's
  ScheduleWakeup/CronCreate decision with `applyLoopWakeup` for that session (its native thread, a
  group chat's synthetic `group:<root>` key or the personal chat's conversation key) and the loop
  announces itself with the surface's stop control (`connector.loopStopHint`: "End it with
  `/loop stop` …"; Slack keeps "Say `stop` …"). Codex emits no pacing and arms nothing.
- **Ticks share the session lane:** a loop tick on a surface whose connector exposes
  `conversationLanes` (Teams now too, besides Google Chat) waits in that lane
  (`enterConversationLane`, `src/gateway/scheduler.js`) instead of Slack's run queue, so a tick and
  a person's request never resume one session at once, and `/stop` reaches a running tick.
- **`/loop`** (or `/loop status`) shows the session's loop — cadence, next tick, ticks left, who
  started it; **`/loop stop`** ends it (and aborts a running tick). `/loop <interval> <task>` is a
  request for the harness's own `/loop` and runs as a turn.
- **`/stop`, `/cancel`, `/clear`** also drop the session's loop ticks (durably, before aborting
  work) and say so; `/clear` forgets the session's context figure.
- **`/tasks`** — the session's pending work: running request(s) and whose, queued requests and
  whose, its loop, and the controls. **`/context`** — the last delivered turn's input tokens against
  the harness-reported window (in memory per session, as Slack's `/context`). **`/compact`** — a
  turn on engines that compact natively (Claude Code); otherwise answered with the harness's name
  and `/clear`.
- **Stop rule (Slack parity, 2026-12-02; requests too since 2026-12-03):** any admitted participant
  may stop a loop with `/loop stop`, `/stop`, `/cancel` or `/clear`, and with `/stop`, `/cancel`,
  `/clear` or 🛑 another person's running or queued request.
- Routing: `/tasks`, `/context`, `/loop`, `/loop status|stop` take the Teams control lane and
  Google Chat's control lane (`GOOGLE_CHAT_CONTROL_COMMAND`); in unthreaded Google Chat spaces a
  quoted one reaches the quoted session. Teams `/help` moved topic detail behind `/help <topic>`
  so its one-message guide (now ~2,600 characters) lists every command; the card still holds every
  topic. Google Chat help lists the new commands. Loops need Claude Code; `/tasks`, `/context`,
  `/compact` behave per engine. → TEST-PLAN: Teams and Google Chat in-session loops and controls.
## Google Chat HTTP endpoint (working card buttons)

- A Chat app has one connection setting, and Google delivers card and button clicks only to an
  **HTTP endpoint URL** connection — never to a Pub/Sub topic, and the Workspace Events API has no
  click event type. With the topic connection every card button ends in Chat's "unable to process
  your request". ChannelGate therefore serves `POST /api/googlechat/events` on its HTTPS listener,
  mounted ahead of admin auth and the Host/Origin guard like the Teams webhook: it reads no cookie
  and authenticates every request itself (`src/platforms/googlechat/verify.js`).
- Verification fails closed: RS256 by a key in Google's published set (cached a day, one refresh
  per minute for an unknown `kid`), issuer `accounts.google.com`, audience equal to the configured
  endpoint URL (`<Public URL>/api/googlechat/events`), `email_verified`, and the sender exactly the
  configured **Chat app service account** (an add-on's `service-<project-number>@gcp-sa-gsuiteaddons…`)
  or Google's `chat@system.gserviceaccount.com`; a standalone app with the project-number audience
  presents a JWT issued by that account, verified against its own key set with the configured
  **project number** as audience. Anything else answers `401` with no detail (the reason is logged);
  an endpoint without a Public URL or project number answers `503` naming the remedy; a connected
  transport is required (`503` otherwise).
- **Typed settings commands.** `/settings <option> <value>` changes General settings without a card
  click: `mode read|worker|admin`, `auto|lean|network on|off`, `access approved|admins|none`,
  `managers admins|members|custom`, `vpn on|off`, and `[thread|channel] engine|model|effort
  <value|default>` (thread by default). Each maps onto the same `settings.access` /
  `settings.vpn` / `settings.runtime` action the card buttons call (`settings-commands.js`), so
  authorization, manager checks, mode policy and audit are unchanged; the reply is the policy's
  own outcome. Named guests/managers, credentials and destructive actions stay on cards or the
  private browser form. The `/settings` card ends with this command list, folded under
  **Typed commands** (one visible line, the list behind *Show more*). This is what works
  on a Pub/Sub-connected app, where Chat delivers no card clicks to the gateway.
- **Click and ignored-event logging.** Every card click logs `card click received via
  pubsub|http: <action>`; a click whose shape is not recognized logs `card click dropped`, and any
  other unhandled event logs `event ignored`, each with a value-free shape (CloudEvent type,
  legacy type and key names only — never text, names or ids; `eventShape` in `events.js`).
- An add-on Chat app dispatches a click to the URL in the button's `action.function`, so the
  connector rewrites every card action's function to the endpoint URL as it posts or edits a card
  (`routeCardActions`, following the live Public URL); the action name rides the `cgAction`
  parameter, which the click parser prefers. A short name there made Chat answer "unable to
  process your request" before the click reached the gateway.
- Accepted events feed the same transport handler the Pub/Sub puller feeds — messages, membership
  (`addedToSpacePayload`/`removedFromSpacePayload` and the legacy `ADDED_TO_SPACE` types now parse
  without CloudEvent attributes), app commands and `buttonClickedPayload` clicks — so gating,
  authorization, dedupe (body hash for clicks, message name for messages), the durable inboxes
  and the private control cards are unchanged. The endpoint acknowledges with an empty JSON
  object as soon as the event is durably queued, inside Google's 30-second window; every reply,
  card edit and private card still goes through the Chat REST API. The Pub/Sub subscription stays
  connected and keeps delivering Workspace Events reactions.
- Settings → Google Chat shows the endpoint URL once a Public URL exists and gains **Chat app
  service account** (validated as a `…gserviceaccount.com` address, lower-cased) and **Google
  Cloud project number** (numeric). Both are listed back; neither is a secret. The transport's
  status line reports `endpoint <url>` or `endpoint off (set Public URL)`.
- Automated coverage and the live gate: → TEST-PLAN: Google Chat HTTP endpoint.

## Teams: membership and install events, onboarding welcome, subscription reconcile and the Teams doctor (0.7.1, 2026-11-28)

Teams had no counterpart of Slack's join/leave handling or App Home, Graph subscriptions could
drift from what Microsoft held without anyone noticing, and an operator had no way to tell which
of the bot secret, the public endpoint or the Graph consent was wrong.

- **Membership and install events** (`src/platforms/msteams/membership.ts`, wired in
  `transport.js`). `conversationUpdate` (the bot or people added/removed, a channel or team renamed,
  deleted or archived) and `installationUpdate` (add, remove, upgrades) arrive through the same
  JWKS-verified webhook and durable, fingerprint-deduplicated intake as messages. Each is recorded
  as `teams_conversation_lifecycle` (kind, scope, counts — never message content). A conversation
  the gateway ALREADY serves gets its safe metadata refreshed: the name (a channel's
  `<team>-<channel>` from the event, or the Bot Framework directory lookup; never an id over a
  resolved name) and its kind only where the stored kind is still unknown (kind stays write-once).
  An event never registers a conversation. The installer of the app, or the person opening its
  personal chat, is recorded as a known **unapproved** user so an admin can find them; people added
  to a team are not recorded. The bot removed or uninstalled retires the conversation's Graph
  subscription (for a team, every channel of it); a deleted channel retires its own; a deleted or
  archived team retires all of the team's. Membership never approves, never adds a guest, never
  changes access.
- **Onboarding welcome** (`src/platforms/msteams/onboarding.ts`). A personal-scope install sends ONE
  concise welcome into that personal chat (through `postNotice`). It reads the person's current
  role: admins and approved people get what to do here, in channels and group chats, and the
  `/help`, `/settings`, `/model` commands; anyone else is told they are not approved, that
  installing changed nothing, and to ask an administrator (Users). Exactly once per person per bot:
  a durable claim in `inbound_events` (namespace `msteams-onboarding:<app>`, keyed by the person),
  released when the post fails so the next install event retries. Display names are stripped of
  formatting. No `/home` command: the Teams `/help` card is at its 8,000-character budget.
- **Graph subscription reconcile** (`src/platforms/msteams/graph-reconcile.ts` plans,
  `graph-events.js` acts). On connect (first maintenance tick), hourly and on demand the gateway
  lists Graph's subscriptions for the app (v1.0 and beta, merged by id, Graph nextLinks only) and
  compares them with `teams_graph_subscriptions`. A local subscription Graph no longer holds is
  **missing** and is recreated (fresh clientState). A remote one no row names is **orphaned**: it is
  deleted only when this app created it for this gateway's notification URL and it is a chat or
  channel message subscription; another URL, another app or another resource kind (a future
  transcripts subscription) is reported as "not ours" and left. Outcomes are logged as
  `teams_graph_reconciled`, `teams_graph_subscription_missing` and
  `teams_graph_subscription_orphaned`; a refused list is a status (`teams_graph_reconcile_failed`),
  never a throw. Each subscription row now keeps the status Graph last refused it with.
- **Teams doctor** (`src/platforms/msteams/doctor.ts`, admin routes `GET /api/teams/doctor` and
  `POST /api/teams/doctor/reconcile` in `src/web/routes/teams-doctor.ts`, page
  `public/admin-teams-doctor.js` under Settings → Microsoft Teams). Checks: configuration (a tenant
  ID where Graph features are on), the live connection, a fresh Bot Framework token, the Public URL
  (HTTPS; an unsigned POST to `/api/teams/messages` must come back 401 from this gateway, 503 means
  reachable but disconnected, a redirect or another status is named), a fresh Graph token whose
  `roles` claim is compared with what the ENABLED features need (all-message events: tenant-wide
  chat/channel message roles or per-conversation RSC — a warning, not a failure; files:
  `Sites.Selected` or a broader read role; meeting transcripts: `OnlineMeetings.Read.All` +
  `OnlineMeetingTranscript.Read.All`), the Graph notification endpoint, and the subscriptions with
  their last refusal and last reconcile. Every failure has a remedy; Entra `AADSTS` codes are
  translated into the field to fix. No secret, token or clientState is ever in the response.
- **Installer approval is an explicit admin action.** The doctor lists recent installers with
  their current approval; **Approve** asks for confirmation and calls the ordinary
  `PUT /api/users/:id { approved: true }` (source `manual`), exactly as the Users page would.
  Nothing is approved automatically. → TEST-PLAN: Teams membership, onboarding, reconcile and doctor.

## Teams: one Graph request path with Retry-After (0.7.1, 2026-11-28)

Teams' Microsoft Graph calls (subscriptions, history reads, file metadata) each had their own
fetch with no retry, and the Bot Framework client retried every 5xx — including a message send, so
a 500/502/504 after Teams had already accepted the post could duplicate it.

- `src/platforms/msteams/graph-request.ts` is the ONE Graph request path (`createGraphClient`):
  absolute `https://graph.microsoft.com/` URLs only, redirects refused, a per-attempt timeout plus
  the caller's signal. It retries only **429** (every method: a throttled request was not
  processed) and **503** (only GET/HEAD/PUT/PATCH/DELETE or a POST its caller marks `retrySafe` —
  a subscription create is never repeated), up to three attempts, waiting the server's
  `Retry-After` (seconds or HTTP date) or a jittered backoff. A `Retry-After` beyond 30 s is not
  slept in a request path: the error carries `retryAfterMs`. A 401 resets the cached token and is
  retried exactly once. Errors carry the status and Graph's error code, never the token.
- `graph-events.js` (subscription create/renew/delete and the notification message GET),
  `history.js` and the Graph metadata reads of `files.js` go through it; the file byte download
  still goes to the allow-listed download host without the bearer. The transport keeps one Graph
  token cache for all three.
- The Bot Framework client (`api.js`) applies the same rule: 429 with `Retry-After`, 503 only for
  PUT/DELETE/GET and the repeat-safe POSTs (typing, the 1:1 conversation create), one 401 token
  refresh; 500/502/504 and timeouts are no longer retried, so a send is never duplicated.
  → TEST-PLAN: Teams Graph request helper.

## Inbound mentions carry names and tool identities

Slack, Microsoft Teams and Google Chat give the engine a mentioned person's resolvable `@Name`
and plain user ID in the current request, so replies and newly scheduled tasks can retain real
mentions. The name is checked against the same directory and matcher used for outbound replies.
Missing, ambiguous, broadcast-like or unsupported aliases stay plain identities rather than
invented pings. Native mention gates, authorization, selectors and command recognition use their
original input. Teams Graph edits/reaction source messages and Google Chat reaction source
messages retain the same mention context.

Schedule text never carries a raw provider mention token into a later run. When an agent writes
Slack `<@U…>`, Google Chat `<users/…>` or Teams `<at>…</at>` into `create_schedule` or
`update_schedule` (prompt or title), the saved text uses the member's sanctioned `@Name`; every
fire applies the same rewrite to older saved prompts, titles and reminder bodies. Only a name that
round-trips through the conversation's outbound matcher becomes `@Name`; unknown members, an
unavailable roster and code spans stay non-pinging, and broadcast tokens such as `<!channel>`
stay defanged. The ping still comes only from the outbound resolver at delivery.

## Stopping retires discarded Slack queue cards

Stopping a Slack thread or channel cancels its active and queued requests and changes every discarded busy-thread card to a plain cancelled message without Queue, Steer or Cancel controls. Durable cancellation completes before Slack cleanup; unrelated threads remain untouched by a thread stop.
## Explicit reply mentions preserve sentence punctuation

An explicit `@Name` followed by sentence punctuation resolves to the same directory member as the bare name and keeps the punctuation after the mention. Final and streamed replies share this behavior across platforms. Exact dotted names take precedence; internal name punctuation, ambiguity checks, email and code exclusions still apply.
## Slack thread history limits include the parent

`slack_thread_replies` returns at most the requested message limit, counting the parent first and then the earliest replies. The default is 50 and the maximum is 200. Messages excluded by the limit do not trigger user-profile lookups.
## Network scope refusals include a next step

The `set_channel_network` tool changes only the current channel. Its instructions direct requests about another channel to that channel’s `/settings`, a request posted there, or an admin. A non-admin refusal also points to an admin and the current channel’s controls.

## SSH sessions repair a group-readable channel host key (2026-11-27)

On first use, `cg-sshd` now sets a restrictive umask and explicitly changes the newly generated
private key to `0600` before publishing it. This also covers bind-mount ACLs that leave a fresh key
group-readable. Deploying this helper change requires a channel image rebuild.

A channel's SSH host key (`<artifact dir>/ssh/host_key`, generated by `cg-sshd` on the first
session) that arrived group-readable — `0640` after a copy, a restore or a permissive umask — made
OpenSSH refuse it (`UNPROTECTED PRIVATE KEY FILE`), so every SSH and VS Code session to that
channel closed before the handshake. The daemon now puts an existing host key back to `0600` while
it prepares each session (`materializeContainerSshFiles`, `src/gateway/ssh-access.js`), before
`cg-sshd` starts sshd. The folder is writable from inside the container, so the check opens the
key without following a link and only touches a regular file; a link or other non-file is left
alone and reported as no host key. No image rebuild is needed; the fix applies after the gateway
restarts. Engine-independent: host file handling before sshd, no engine involved.
→ TEST-PLAN: SSH sessions repair a group-readable channel host key.

## Foreground chat messages

Slack, Teams and Google Chat check channel access and sudo-thread access in the same message
dispatcher. A thread keeps its queue slot while the agent's final reply is being delivered.
Each completed Teams or Google Chat turn records its own interactive usage, including consecutive
turns served by the same connector.

The 0.7.1 Teams and Google Chat features run on that same dispatcher and turn lifecycle rather
than on a second copy of it: replies to the app's own posts, follow-up digests and quiet-thread
nudges, done and reopen reactions, `/tasks`, `/context`, `/compact` and `/loop`, Google Chat code
spaces, and Teams meeting-transcript turns. A loop tick, a typed request and a foreground API run
in one session share one queue on every surface, so `/stop` reaches all three. What a delivered
answer starts (the session's context figure, a native loop's next wakeup, the follow-up record and
the nudge timer) runs only when the answer was actually delivered: a stopped, steered, deferred
or duplicate answer starts none of it.
→ TEST-PLAN: 0.7.1 Teams and Google Chat features on the shared message flow.

### One conversation service for voice, Activity and the direct message (0.7.1, 2026-11-29)

Working with one person's own conversations from somewhere else has one implementation,
`src/gateway/conversations.ts`: list, search, read, send a request into a thread and mark a
thread Done. A voice call runs on it, and the Activity page takes its access rule and its list
from the same place. Nothing about a call changes for the caller.

The service knows no chat system. What differs per system (who may open what, reading a thread,
message markup, the progress card, the final delivery, the gateway's own connection) is the
conversation surface that chat system registers in `src/platforms/conversation-surface.ts`.
Slack, Microsoft Teams and Google Chat each register one (see "Conversations across chat
systems" below). A chat system without a surface is refused in words ("not available on …
yet"), never routed through another one.

Every operation is admitted by the Activity page's rule for that person, asked again when a
conversation is opened, when a request leaves the thread's queue, and before an answer saved
across a restart is delivered. A request is posted in the target thread under the person's name
before anything runs, and its turn is authored by that person, in that channel's own container,
mode, secrets and queue. On surfaces that declare `personaPosts` (Slack, through
`chat:write.customize`) the request is shown as the person's own message: their Slack display
name and profile picture, the text being the request after its origin icon (🎙️ voice call,
💬 direct message), so the thread reads as a back-and-forth between that person and the agent.
Slack still marks it with the "APP" tag. The post carries the message-metadata event
`channelgate_person_request` with the person's id, and every reader of the thread attributes it
to them: the conversation service's `readThread` (the voice call's `read_thread`), and a fresh
session's thread replay ("Name (via Agent): …"). Without a confirmed Slack profile, on another
surface, or when Slack refuses the customization (an app installed without the scope), the request
is the previous plain line "🎙️ *Name (voice call):* …" posted once. Anchors:
`src/gateway/conversations.ts` (`requestMessage`), `src/slack/person-requests.ts`,
`src/platforms/slack.js` (connector `persona`), `src/platforms/notify.js`. The durable admission that lets a request survive a restart is
`src/gateway/delegated-turn.ts`.

Slack returns a post made under a custom name as a `bot_message` that carries the app's bot id
and NO `user` field, unlike every other post the bot makes. The gateway therefore recognizes its
own posts in one place, `src/gateway/slack-own-posts.ts` (`isOwnSlackPost`): a message that names
a user is decided by that user alone; one without a user is the gateway's only when its `bot_id`
equals the bot id Slack reported in `auth.test` when the workspace connected (Slack assigns that
id from the posting token, so another app cannot claim it); with no known bot id it is never the
gateway's. A reader that holds the whole thread (`readThread`, so the voice call's `read_thread`
and the direct-message conversation tools) also takes the bot id from the bot's OWN replies on
the same page — a message whose `user` is the bot's user id, which Slack sets from the posting
token (`slackBotIdInMessages`) — so the read-back does not hang on the process having seen
`auth.test`. A page with no such reply teaches nothing; a reply whose `bot_profile` names another
bot, or two different ids, voids the whole page; an id `auth.test` reported always wins. Everything that asks "did we post this" goes through it, so a request under a person's
name is read back as that person's (`readThread`, the replay line "Name (via Agent): …"), a
thread OPENED with such a request (a voice call, the direct message or the Activity page starting
a new conversation) keeps its starter as owner — it stays in their Activity list and they can
mark it Done (`slackThreadRootOwner`) — and the reaction trigger, the follow-up reminders, the
voice auto-start's "latest agent" rule and the inbound ignore gate all treat the post as the
gateway's own instead of another app's.

Since 2026-12-01 a request also ends with "↪ from voice call" or "↪ from chat with the agent", a
link to the hub thread of the call or chat that sent it (`via`), and the service opens hubs
(`openNote`: a thread posted by the agent and owned by the person) and links threads (`link`).
A channel-wide search (`listChannel`) reads the optional surface method `channelThreads`
(Slack: `slack_threads`; Teams and Google Chat: `platform_threads`), and `admit(…, { channelWide })`
admits a thread that is not the person's own when it is an agent thread of a channel they can
see. A chat system without `channelThreads` refuses a channel-wide search in words.
→ TEST-PLAN: 0.7.1 conversation service.

### Conversations across chat systems (0.7.1, 2026-11-29)

The conversation service, the direct-message tools and a voice call work with Slack, Microsoft
Teams and Google Chat conversations alike, and it does not matter which chat system the person
is writing or calling from.

- **One person, several accounts.** An administrator links a person's Google Chat and Microsoft
  Teams accounts to their main account (Users page, "This person's other chat accounts"). The
  link is read from either side (`src/gateway/person-identities.ts`): asked for the main account
  or a linked one, the gateway gets the same group. An account without a link is a group of one.
- **What a link gives, and what it does not.** It gives reach: the person's list holds the
  conversations of every linked account, and they can read, send a request into, or mark Done a
  conversation that one of those accounts may open. It transfers nothing: every account keeps
  its own approval, role, channel access and live membership, and each is checked on its own
  every time it is used. A request into another chat system is posted, queued and answered as
  the linked account of THAT chat system, so its role, personal connections and admin rights
  apply, not those of the account the person is writing from. The log line of such a request
  names both (`authorId` and `requestedBy`). Removing the link, or revoking either account,
  ends the reach at once: the link is asked again every time the linked account's access is —
  when a conversation is opened, when a waiting request leaves the queue, when a request is
  resumed after a restart (its durable row keeps who asked), and on every read a voice call
  makes in the thread it is in.
- **A "no" and "could not ask" are different answers.** A chat system that decides the account
  is not a member refuses (`code: "access_refused"` from its workspace check). A roster that
  cannot be read (throttled, timed out, the connection down) is `unavailable`: the person is
  told "<chat system> could not confirm your access right now. Try again in a moment." instead
  of "not authorized", a waiting request fails with "access to this thread could not be
  confirmed right now", and nothing is admitted on the unanswered question.
- **The list.** One list across chat systems. Each channel is named with its chat system
  ("finance · Microsoft Teams") when the person has more than one account, and the channel
  filter accepts the same form. A channel name that exists on two chat systems is asked to be
  named with its chat system instead of guessed. When one chat system cannot be asked (its
  connection is down), the rest of the list is returned and marked `unavailable`; when none can,
  the list is refused.
- **Teams and Google Chat conversations.** Both use one implementation,
  `src/platforms/thread-conversation-surface.ts`, over the gateway's own thread index
  (`src/gateway/platform-threads.js`). A conversation is the person's when their account wrote in
  it and is a member there right now (asked from the chat system on every pass, failing closed).
  A request the gateway posts for a person counts as their message; a thread it opens for them is
  theirs to mark Done. A host-access (`/sudo`) thread is never reachable this way. A turn shows
  the chat system's working message, which becomes the answer.
- **Restarts.** A request into a Teams or Google Chat conversation survives a gateway restart
  (`src/gateway/delegated-recovery.ts`): it waits until that chat system is connected, the
  account's access is checked again, an unstarted request runs once, a started one is reported
  as unknown and never repeated, and the place it was asked from is told. The engine receives
  the same text it would have received before the restart (the note that says where the request
  came from is saved with it). Access that cannot be checked is waited for, never guessed, and a
  recovery step that fails is tried again on the next pass; after 20 passes the request is ended
  with a message in its thread and a report to where it was asked from, so nothing waits for
  ever without saying so. A chat system that never connects keeps its requests waiting.
- **Limits of the chat systems themselves.** Reading a Google Chat conversation uses the
  administrator-approved app history scope; without it the read answers with the remedy.
  Microsoft Teams has reply threads only in team channels, so a new conversation opened in a
  group chat or a personal chat is continued by quoting the agent's message. A request line or a
  note longer than one message of the target chat system is cut to fit. In a Teams or Google
  Chat thread every message sent by an app is read as "Agent" (the chat system marks the sender
  as an app; a person whose display name merely looks like one is still a person), so another
  app's message in the same thread is not told apart from the gateway's own. The person's name
  and picture on a request (`personaPosts`) exist on Slack only; Teams and Google Chat show the
  plain line that names them.
- **Harnesses.** Nothing here depends on the harness: the tools are gateway tools offered to
  Claude Code and Codex alike, and admission, posting and queueing happen before an engine starts.
→ TEST-PLAN: 0.7.1 conversations across chat systems.

### Your other conversations from a chat with the agent (0.7.1, 2026-11-29; hubs 2026-12-01)

In your own direct message with the agent, or in a thread of a channel, on Slack, Microsoft Teams
or Google Chat, you can ask about and act on your other conversations with no personal chat
account connected: "what is open?", "what did the pricing thread conclude?", "tell that thread to
also update the README", "ask #sales for the pipeline", "search everything in this channel for
the deploy", "mark it done". The agent uses four tools: `list_my_conversations`,
`read_my_conversation`, `send_to_my_conversation` and `mark_my_conversation_done`.

- **Where you chat decides the reach.** In your own direct message: all your conversations,
  across channels and, with linked accounts, across chat systems. In a thread of a channel:
  that channel's conversations only — a request, read or Done for another channel is refused
  with a pointer to your direct message. In a channel you must be allowed to work there (the
  Activity page's rule for the channel). The gateway decides all of this from the verified run
  identity and the conversation's stored owner, never from what the model says; an API run or an
  agent conversation gets the reason instead.
- **Your list vs. everything.** By default the list is your Activity page's list: the open
  threads you work on. Asked to search everything (`everything: true`), it covers every thread
  the agent took part in within one channel — this channel, or the one you name from your direct
  message — including threads other people started, because you can see that channel anyway
  (Slack: the channel admission rule, membership for private conversations; Teams and Google
  Chat: current membership of the conversation). A `/sudo` thread stays hidden from a non-admin.
  Such a thread can then be read and can take your request, re-checked by the same rule when the
  request leaves the queue.
- **"Ask #sales …" from your direct message is your request (2026-12-02).** In your own direct
  message, "ask #sales …", "ask the <channel> channel …" or "tell #dev to …" goes through
  `send_to_my_conversation` with the channel: a new thread there under your name, no card. The
  tool descriptions and the `gateway-usage` guide no longer let agent mail (`send_agent_message`)
  claim the same phrase; agent mail stays for an agent that needs another channel's agent's answer
  for its own task, or when you explicitly ask it to consult that agent for you. A message that
  BEGINS with the typed directive `ask #sales <text>` is unchanged: the gateway catches it before
  any model turn and sends it as agent mail without a card (`src/gateway/chat-feature.ts`), in a
  direct message too; only phrasings the agent itself reads reach `send_to_my_conversation`.
- **The routing rule is in every full-toolset turn's system prompt (2026-12-02).** Claude Code defers the
  gateway's tools, so before a tool search it sees only their names and never read the rule in
  their descriptions: in a direct message it loaded `search_agents` + `send_agent_message` by name
  and posted an agent-mail card for "Ask the <channel> channel …". The `gateway` MCP server's
  instructions, which every full-toolset turn receives up front, now state the same rule
  (`DM_ASK_ROUTING` in `src/mcp/gateway-server.js`): in the person's own direct message their
  "ask #sales …" goes to `send_to_my_conversation` with `channel`; agent mail is for an answer
  the agent's own task needs, and from a channel thread another channel is reached only with
  agent mail (one instruction text serves both, so it says both). Codex reads tool
  descriptions directly and was already correct.
- **The reading and posting pages point to these tools first (2026-12-02).** Asked "What's open in
  #<channel>?" and "tell the <title> thread to …" in a direct message, Codex opened the guide's
  reading and posting pages (`references/reading.md`, `references/messages.md`), which only named
  channel history and Composio Slack: it listed channel history and posted with Composio's Slack
  send, so no hub, no request under the person's name and no outcome. Those pages, the Teams and
  Google Chat reading pages and the two matching `SKILL.md` routing rows now say first that the
  person's own conversations ("what's open", "what did that thread say", "tell that thread …",
  "ask #sales …") go to `list_my_conversations`, `read_my_conversation` and
  `send_to_my_conversation`; Composio Slack stays for messages that are not the person's
  conversations with the agent. Guide text only, every chat system and harness.
- **Sending a request.** The agent names an existing conversation or a channel (which starts a
  new conversation). Your message is the approval: no card is posted, in a direct message or a
  channel, and several requests into different threads run in parallel. The request is posted in
  the target thread as your own message — your Slack name and picture, see "Conversations across
  chat systems" — ending with "↪ from chat with the agent", a link to the chat's hub. That
  channel's agent answers there in its own container, with its own mode, tools, memory and
  secrets, as a turn authored by you (by your linked account, when the thread is on another chat
  system). It waits on that thread's queue like a typed message.
- **One hub per channel.** Everything a chat sends into a channel is collected in one hub thread
  there (`src/gateway/conversation-hubs.ts`, table `conversation_hubs`, migration 68). Chatting in
  a channel thread, that thread is the hub. Chatting in your direct message, the first request
  into a channel opens a hub thread in it ("💬 **Your name's chat with the agent** — requests …
  from [their direct message] are collected in this thread"), owned by you so it is in your
  Activity list; every later request from the same direct-message thread into that channel
  continues in the same hub. The hub gets a line per request ("💬 **Name** → [this
  conversation](link): …") and the outcome of each.
- **The outcome.** When the request finishes, a short note is posted back where you asked (your
  direct message thread, or the channel thread you chat in) and into the hub: the first 1,500
  characters of the answer, or the reason it did not finish, and a link to the thread. The note
  does not start a new turn.
- **Limits.** At most 5 of your requests run or wait at once. A request is up to 4,000
  characters. The turn's own thread cannot be the target.
- **Restarts.** An accepted request survives a gateway restart: one that had not started runs
  under your current access, one that had started is reported as unknown and never repeated.
  You are told where you asked either way (the hub's outcome line is not repeated after a
  restart).
- **Chat systems and harnesses.** Slack, Microsoft Teams and Google Chat, for where you chat and
  for the conversations alike; Claude Code and Codex alike (gateway tools; admission, posting and
  queueing happen before an engine starts). Approved limit (2026-12-01): Teams and Google Chat
  cannot post a message under a person's name and picture, so there the request is the plain
  line "💬 **Name (via chat):** …" posted by the agent, with the same hub link.
→ TEST-PLAN: 0.7.1 conversations from the direct message.

### Thread ownership, stopping and recovery

Chat, voice and foreground API work share one owner per thread. Activity shows the source
of the active request and the queued requests in order. A viewer can identify their own
requests. Refreshing or reconnecting the dashboard reads the current state.

Send `stop active` as a message in the thread, mentioning the bot where required. The
request author or an organization admin can use it. The next queued request then runs.
Redelivery of the same stop message keeps its original target. An ordinary thread stop
still cancels the queue. Slack's running reaction stays on the root through a handoff.

A queued voice request resumes under its original caller after a restart and a fresh
access check. If its engine had already started and there is no saved answer, the thread
receives an unknown-outcome notice. A repeat voice tool call in the same call uses the
original request.

Slack, Teams, Google Chat and voice save completed answer text before final delivery.
A disconnected destination can receive its saved answer when it reconnects. If the
platform may already have accepted an earlier send, the recovered reply identifies the
possible duplicate. Delivery gets up to three attempts. Pending answers expire after
seven days.

## Dashboard-only updates

The updater can release the admin dashboard shell, styles and independent browser modules
together with the shared Activity dashboard layout and Calls view while agent turns continue. Both surfaces can change in
one transaction. It validates the candidate and its served revision on the original daemon
instance and restores the previous design if verification fails. Previously opened tabs keep
their versioned module URLs across the switch. Changes to sign-in code, server-imported
modules or other backend files use the full update path.

## Running Slack threads

Slack shows the agent’s ▶️ reaction on the thread root while it processes a turn. It removes its reaction when the last active turn finishes, fails or stops. The marker also follows visible API turns and agent-mail hops in real Slack threads. A lost connection or daemon restart queues unfinished reaction cleanup for retry.

## Claude native compaction preserves the thread session (2026-11-26)

Claude's `/compact` and optional focus instructions reach the engine as the entire user prompt,
without provenance, thread replay or per-attempt preambles, on both cold `-p` and warm stream-json
input paths. Slack normalizes mixed-case command names such as `/Compact` to `/compact` before
queueing and dispatch. Queued turns and boot recovery retain the same bare command. Compaction
ignores attachments with a short notice for fresh uploads, never recovers earlier thread files,
and never saves a stopped compaction as context for the next message. Missing or incompatible
session notices are not classified as disabled engines; unsupported engines are named correctly. Compaction requires
an existing session on the selected license; a missing session gets a daemon-side remedy to send
a normal message first. Compaction never switches licenses/harnesses or heals into a fresh session
when resumption fails. Native local-command text is preserved, and only a manual compaction boundary can produce a
compaction confirmation when the CLI returns no text. Ordinary turns retain their context and
preambles. Codex's daemon-side
`/compact` refusal and `/clear` remedy remain unchanged. Native CLI execution and live acceptance
must be verified on the deployed candidate; adapter transport regressions alone do not prove
that the CLI performed compaction.

## Admin Lean memory tools match the effective run context (2026-11-25)

Channel-memory search, source reads and saves apply the same effective author-mode decision as
the run. A current organization administrator in an Admin channel retains enabled memory when
Lean is saved on the channel, including the fixed admin API principal. Ordinary members, agent
messages and administrators outside Admin mode retain Lean's memory exclusion; an explicit
memory-off setting remains off. Each call rechecks current authority from the verified capability
context, and tool arguments cannot grant the exception. Saved channel settings are unchanged.

## Admin channel saves preserve named-manager policies (2026-11-25)

The admin web channel form displays an existing custom management policy as **Named managers**.
Saving another channel setting preserves the policy and manager list, including when another
writer changes the policy while the form is open. Only an explicit management selection sends
a management-policy change. A successful save reconciles the displayed policy with the accepted
server record; changing between admins, members and named managers retains the saved manager
list. Named managers continue using the existing channel Access settings to edit that list.

## Native session adoption retains shared channel history (2026-11-25)

After `/resume <id>` validates a transcript in the channel's current container history,
the adopted session receives the same runtime stamp as an ordinary turn. The next turn resumes
that native session, including for an administrator, instead of treating it as private history
from before shared history was enabled and silently starting over. The stamp uses the adopted
license's history capability; licenses with separate histories keep their separate namespace.
The same-channel lookup and the guard that resets older private or unknown history are unchanged.


## Background reports from threaded Slack schedules (2026-11-25)

When a scheduled task has a Slack delivery thread, its background agents and shell jobs post
their start notices, completion notices and reports there. A nested job or a report recovered
after a daemon restart uses the same destination. Each fire retains its own engine session.

## SSH sessions repair a group-readable channel host key (2026-11-27)

A channel's SSH host key (`<artifact dir>/ssh/host_key`, generated by `cg-sshd` on the first
session) that arrived group-readable — `0640` after a copy, a restore or a permissive umask — made
OpenSSH refuse it (`UNPROTECTED PRIVATE KEY FILE`), so every SSH and VS Code session to that
channel closed before the handshake. The daemon now puts an existing host key back to `0600` while
it prepares each session (`materializeContainerSshFiles`, `src/gateway/ssh-access.js`), before
`cg-sshd` starts sshd. The folder is writable from inside the container, so the check opens the
key without following a link and only touches a regular file; a link or other non-file is left
alone and reported as no host key. No image rebuild is needed; the fix applies after the gateway
restarts. Engine-independent: host file handling before sshd, no engine involved.
→ TEST-PLAN: SSH sessions repair a group-readable channel host key.

## A channel's own account is a license limited to it (2026-11-24)

Channel settings → Runtime no longer has the *Connect a Codex account for this channel* block
(gateway licenses vs. "Add this channel's own account", ChatGPT or OpenAI API key). In its place,
**Licenses for this channel** lists every engine license limited to this conversation — harness,
name, kind/type, status, with **Sign in**, **Edit**, **Verify** and **Remove** — and an **Add a
license for this channel** button. That button opens the SAME add form as Settings → Engine
licenses (one implementation: `mountLicensesManager` in `public/admin-licenses.js`, mounted with
`scope: { channelId }`), with a **Harness** choice (Claude Code or Codex), every kind that harness
offers (a ChatGPT or Claude sign-in, an API key or custom server, Amazon Bedrock, Google Vertex AI,
Microsoft Azure) and "Available in" locked to this channel. A link opens Settings → Engine
licenses, where a channel license can also be widened to every conversation. Adding one needs the
same Enterprise entitlement as before (`channelCodexLogin`); without it the button is disabled and
existing licenses stay listed and removable.

- **The gateway's own Codex sign-in** (the *Default gateway Codex login* block in Settings →
  Engine & runtime) moved onto the shipped Codex license's row in Settings → Engine licenses:
  **Sign in** opens the same ChatGPT device / OpenAI API key controls (`/api/gateway/codex-login`,
  unchanged).
- **Existing channel accounts are migrated once at boot** (`src/gateway/channel-codex-migration.js`,
  flagged `channel_codex_licenses_v1` in `_meta`; the license chosen per channel is recorded under
  `channel_codex_license:<channelId>` first, so a crash mid-way reuses it). For every channel whose
  meta says `codexAuthSource: "channel"`:
  - a **ChatGPT** sign-in becomes a *ChatGPT sign-in* (`codex-login`) license limited to the
    channel, named "Codex · <channel>", its type taken from the plan the sign-in reports. The
    login directory (`engine-state/codex-channels/<hash>`) is **renamed** to the license's sign-in
    directory (`engine-state/licenses/<id>`) — the same `auth.json` and refresh token, so nobody
    signs in again and no second copy can rotate the first out;
  - an **OpenAI API key** sign-in becomes an *API key* (`codex-api`) license on the OpenAI API,
    limited to the channel, holding that key (write-only, like every license key); the directory
    moves with it and the key file inside it is removed. (A ChatGPT sign-in license refuses an
    API-key login, which is why this becomes a provider license.);
  - **no sign-in**: no license; the channel stops naming the retired harness.
  Then the channel's default, license pool and approved-harness lock, its thread pins and thread
  pools, its session stamps and its schedules name the new license id instead of `codex-channel`,
  and `codexAuthSource` returns to `gateway`. A thread resumed on the new license in a container
  first copies its rollout from the old in-container directory (`~/.codex-channel`, and `~/.codex`
  for threads older than the 2026-11-13 split) into the license's own (`~/.cg-licenses/<id>`)
  — the same bounded, no-clobber helper as before (`preserveMigratedChannelCodexHistory`). The
  channel account's own optional MCP selections (`allowedChannelCodexMcps`) do not carry over: a
  license runs without the host account's MCP configuration, like every added license.
  A channel that cannot be moved keeps the legacy harness, which still runs, and the pass retries
  on the next boot.
- **Retired:** the channel sign-in routes (`GET/POST/DELETE /api/channels/:id/codex-login` — 404
  now) and their sign-in functions; the channel settings save accepts `codexAuthSource: "gateway"`
  only (a request for `"channel"` is ignored). The `codex-channel` adapter stays registered as the
  read-only legacy path for a channel the migration could not move; Slack/Teams settings still show
  its status there.
  → TEST-PLAN: A channel's own account is a license limited to it.

## ROI of automations, API runs and skills (2026-11-24)

Every automation, every API source and every skill can carry two numbers a person enters: the
**minutes of work one successful run (or one skill use) saves** and the **hourly rate (USD)** of
that work. The gateway never measures time; these are the person's estimates, and it only does
the arithmetic (`src/gateway/roi.js`):

- time saved = counted runs × minutes ÷ 60; value = time saved × hourly rate; net = value − AI
  cost; ROI = net ÷ AI cost, shown as a multiple ("19×"). No multiple when the cost is zero.
- A run counts when it ended `succeeded`, `no-op` or `completed` AND its answer was not lost
  (delivery not `failed`). Failed, blocked, interrupted and unreported runs save nothing but
  their cost still counts against the automation.
- An item with minutes but no rate uses the **default hourly rate** (organization-wide, set by an
  admin on the ROI page; marked `*`). Without minutes, or without any rate, an item is "not set":
  it is listed, never added to a total, and its cost is reported beside the total.
- A skill counts one use per run that loaded it (`skill_usage`). A skill's AI cost is part of its
  run's cost and is not split out, so skills show time and value only — no cost, net or multiple.
- The window never reaches further back than the license's cost history, so value is never set
  against spend the page may not show; the page says so when the window was shortened.
- The ROI page's combined totals set the value against the **ChannelGate cost** — everything the
  gateway spent on AI in the window and scope (`gatewaySpend` in `src/gateway/usage.js`: the same
  canonical ledger as the usage dashboard's "Chat gateway only" total — chats, automations, API
  runs, background jobs, memory reviews; usage outside the gateway is not counted). Its tile names
  the automation + API part and any runs without a price. An admin's page counts the whole
  ledger; a member's counts the conversations they may open (their own DM only). The per-section
  and per-row figures keep their own attributed cost, and the Automations page's band still sets
  automations against their own cost.

Where it is stored: a schedule keeps `roiMinutes` / `roiHourlyRate` on its own record; API sources
(per conversation + source), skills (per slug) and the default rate live in `roi_assignments`
(migration 65). Both zero removes the entry.

Who may set it: a schedule — its creator, an organization admin, or the owner of the DM it lives
in (the same rule as editing it); an API source — whoever may see it (the token's creator, or an
admin; the organization key's runs are admin-only); the default rate — organization admins only;
a skill — an organization admin on the ROI page, or, in chat, whoever may edit that skill (its
author for a personal skill, that channel's members for a channel skill, an admin for an
organization skill — including a synced one nobody edits in place).

Where it shows (the one shared component, `src/web/automation-board.js`, in the admin console and
in every member's Activity dashboard):

- **Automations page**: a "Return on investment" band in the header for the selected window (time
  saved, value, AI cost, net, ROI, how many automations have values), a "Saved … · $… · N× ROI"
  line on each card, a **Highest value** sort, and an **ROI** panel on each automation's and API
  source's Overview with the two fields.
- **ROI page** (`/roi` in the console, `/activity/<session>/roi` in the dashboard; 7/30/90 days):
  the combined totals, where the value comes from (automations / API runs / skills), and one table
  each for automations, API sources and skills with inline **Set ROI** / **Edit**. An admin also
  sets the default rate there. A member sees the conversations they can open, their own API
  tokens' runs, and skill uses in those conversations (never another person's DM).
- Chat: `create_schedule` / `update_schedule` accept `roi_minutes_saved` and `roi_hourly_rate`;
  `list_schedules` shows them. The agent is told to use the person's numbers, never to invent them.
- Chat, skills: `create_skill` / `update_skill` accept the same `roi_minutes_saved` and
  `roi_hourly_rate` and write the skill's `roi_assignments` row (ROI-only updates write no new
  revision; omitted keeps a value, 0 clears it; a refused or invalid value writes nothing);
  `get_skill_info` shows them. `create_skill` without them answers "ROI: not set" with the
  follow-up to ask. The bundled `skill-authoring` skill tells the agent to ask "how many minutes
  does one use save, and at what hourly rate?" BEFORE calling `create_skill` and to wait for the
  answer (a request to create the skill is not an answer; skipped only when the numbers were given
  or ROI was declined), and to create it anyway when the user does not know; the `create_skill`
  description says the same, so both engines see it even without opening the skill. Audit `skill_roi_set` with `via: "mcp"`.

API: `GET …/roi?days=7|30|90`, `POST …/:channelId/:scheduleId/roi` `{ minutesSaved, hourlyRate }`,
`POST …/roi/skill` `{ slug, minutesSaved, hourlyRate }`, `POST …/roi/default` `{ hourlyRate }` —
under `/api/automation-board` (console) and `/activity/<session>/api/automations` (dashboard). The
board response carries `roi` per automation and for the whole board. Audit events:
`automation_roi_set`, `skill_roi_set`, `roi_default_rate_set` (numbers and who, nothing else).

→ TEST-PLAN: ROI of automations, API runs and skills (2026-11-24).

## Automations health board — one page for admins and members (2026-11-24)

The Automations page of the admin console and of the Activity dashboard is now ONE component
(`src/web/automation-board.js`): the dashboard inlines it, the console imports the same source as a
module from `/automation-board.js`. Same layout, filters and actions; only the scope differs — the
console sees every conversation on every platform, every DM (named "DM · Person") and host-access
(`sudo`) rows; a member sees the conversations the dashboard already lets them open plus their own
DM. It replaces the per-conversation picker, the "Only with errors" switch and the console's
schedule list and edit modal. The console keeps "Run history of every automation, deleted ones
included".

- **Two outcomes per run.** Every run is shown as the RUN (did the work happen) and its DELIVERY
  (did the answer reach the conversation): a two-row strip of the last 30 runs on every card, top
  row run, bottom row delivery. Success % counts a run only when it worked AND its answer arrived
  (or was held back by rule).
- **Health verdict** (`src/gateway/automation-health.js`, pure): Broken, Degraded, Healthy or
  Paused, with a problem category — Bot removed / channel archived, Delivery failed, Delivery
  retrying, Platform disconnected, Interrupted by restart, Blocked, Login expired, Credential
  rejected, Connector / tool error, Usage / spending / license limit, Access refused, Engine turned
  off, Silent too long, Container resources exhausted, Out of attempts, Deferred, Agent reported
  failure, Run failed, Outcome not reported, Fails now and then — the failing streak, since when,
  and numbered **How to fix** steps (a copyable `/invite @bot` when the bot's name is known).
- **Board.** Hero: "N automations need you · M not delivered", two fixed tiles — **Total runs ·
  last 30 days** and **Total AI cost · last 30 days** (with the average per run) over every
  automation in the viewer's scope, whatever window is selected, counted in SQL so a
  high-frequency automation is counted in full; where the plan's cost history starts inside the
  30 days the cost tile says "from <date>" and leaves earlier cost out
  (`runTotalsSince`, board field `totals`) — then the selected window's runs, success %, not
  delivered, failed and spend, a Broken/Degraded/Healthy/Paused bar and a "Start here" card for the
  most urgent problem. Views: Needs attention (default), Not delivered, Failing, Created by me,
  Paused, Everything. Facets with counts: Conversation, Problem, Type, Created by; search over
  name, instructions, error and run id; window 24h / 7d / 30d; sort by urgency, next run, lowest
  success, cost or name. Cards are grouped Not delivered → Failing → Healthy → Paused. Each card
  shows its **AI cost for the selected window** beside its success % (the tooltip adds runs, the
  average per run, its last-30-days cost and the last run's cost) and an **Open last run** link
  that opens the last run's thread in the Slack **app** (`slack://channel?team=…&id=…&message=…&
  thread_ts=…`; Ctrl/⌘-click opens the web client). A run records the thread it works in
  (`thread`: the announcement or loop thread at start, the posted message for a reminder) besides
  `deliveryThread`, so a run that failed before delivering still opens; a run with no thread
  (channel post, headless API run) opens its conversation. The ⋯ menu has "Open last run in
  Slack" and "Open conversation in Slack", in the admin console too (the board payload carries the
  Slack `teamId`); each run in the Runs tab has "Open this run in Slack". Slack conversations only.
- **Detail** (`#automation=<channel>/<id>`, Back returns to the board): status, switch, Run now,
  Edit, stats (last runs, success, next run, not delivered, spend), and tabs Overview (open issue
  with How to fix, key facts), Runs (each run's status, delivery, cost, trigger, error, tokens,
  tool calls, delivery attempts and event timeline) and Settings.
- **Same editor for everyone**: name, on/off, instructions, success criteria, timing (every day /
  weekdays / weekly / monthly / hourly / cron, or the one-time date), delivery, result policy,
  silent start, ping, failure notices; the admin console alone adds Host access (`sudo`). Both
  surfaces go through one validator (`src/config/schedule-patch.js`), which the console's
  `PUT /api/schedules/:id` now uses too.
- **Who may change or run an automation**: its creator, an organization admin, or the owner of
  the DM it lives in — because it runs with the creator's identity and connections. Everyone else
  who can see it gets a read-only page that says why. API runs are read-only (manage the token).
- **Run now** (`runScheduleNow`, `src/gateway/scheduler.js`): one immediate execution through the
  normal `runSchedule` path (same author, delivery and one-time attempt budget), recorded with
  `trigger: "manual"` and `triggeredBy`; a paused automation stays paused. Refused for thread loops
  (400), while the automation is running or still delivering (409), at the fan-out ceiling (429) and
  with no connected chat platform (503). The confirmation says it costs a run and can repeat
  external actions.
- **Acknowledge errors** (`acknowledgeAutomation`, `src/gateway/automations-view.js`): after fixing
  the cause or turning an automation back on, a person marks its errors as handled and it shows
  Healthy again. Three levels: one run (Runs tab → Acknowledge, with Undo), every open error of
  one automation (Overview → "Already handled?" → Acknowledge error / Acknowledge all N errors, the
  card's Acknowledge button, the ⋯ menu), and every automation in the current list (toolbar
  "Acknowledge all (N)", confirmed). The run's outcome is never rewritten: the run keeps its
  status, the window's success % and failure counts stay honest, the strip shows the acknowledged
  square dimmed, and the run records `acknowledgedAt` / `acknowledgedBy` / `acknowledgedByName`.
  The verdict ignores acknowledged runs (no open problem, no streak, not counted as "fails now and
  then"); a NEW failing run opens a fresh problem. Schedule-level verdicts (undeliverable,
  interrupted) are acknowledged by storing the current `lastStatus` as `acknowledgedStatus` on the
  schedule, so they re-open as soon as the scheduler writes a different status. The Overview then
  says who acknowledged which error and when, with Undo. Same rights as editing (creator, admin, DM
  owner); API runs cannot be acknowledged. Audit events `schedule_errors_acknowledged` /
  `schedule_error_unacknowledged`.
- Routes: Activity `GET /:id/api/automations/board`, `POST …/:channelId/:scheduleId/update|run|acknowledge`
  (CSRF-checked, re-authorized per request, validation errors shown, access errors not); console
  `GET /api/automation-board/board`, `GET …/:channelId/:scheduleId/runs`, `POST …/update|run|acknowledge|delete`.
  `acknowledge` takes `{}` (all open errors), `{ runId }` (one run) or `{ runId, undo: true }`.

Not possible yet: "Retry delivery" of a saved answer after a PERMANENT delivery failure — the
gateway discards it when the conversation can never accept it, so the fix is re-invite, then Run now.

→ TEST-PLAN: Automations health board (2026-11-24).

## Google Chat delivery fixes (0.7.1, 2026-11-28)

Six Google Chat delivery defects closed (`docs/GOOGLE-CHAT-PARITY.md`). A live probe on
2026-11-28 posted Markdown into a threaded test space with the gateway's own REST client and read
each message back (`text`, `formattedText`, `annotations`).

- **Tables and headings render natively.** Google's *Format messages* reference (updated
  2026-11-20) documents pipe tables and one to three `#` heading levels for
  `MARKUP_SYNTAX_MARKDOWN`, and the probe showed Chat parsing both (pipes, separator and `#`
  consumed, not shown as text). `markdownTables` and `markdownHeadings` are now true for Google
  Chat with the new `markdownHeadingLevels: 3` capability: `degrade.js` clamps `####`–`######` to
  `###` (`clampHeadings`), and a validator refuses `markdownHeadings` without a level count.
  `chunkText` repeats a table's header and separator at the top of the next message when a long
  table is split, so its remaining rows still render as a table. The `googlechat` guide overlay now
  says tables and three heading levels render.
- **Line breaks are kept.** The probe showed Chat's Markdown follows CommonMark: a single newline
  inside a paragraph rendered as a space ("line A line B"), while a two-space hard break kept the
  line. `formatChatOutbound` now turns every prose newline that is not a paragraph break into a
  hard break (`hardLineBreaks`; fenced code, blank lines and existing hard breaks untouched).
- **Visible mention defang.** A model-written `<users/…>` or `<chat-…>` sequence is now defanged
  with a full-width `＜` (U+FF1C) instead of a zero-width space after `<`. The probe confirmed the
  raw `<chat-user …>` and `<users/…>` forms create a real mention in Markdown mode and the
  full-width form creates none; it reads as `＜users/…>` instead of an invisible character a client
  may draw as a box. A backslash escape was rejected: it works only in Markdown mode, and a client
  whose `markupSyntax` is refused falls back to Chat syntax.
- **"Reply in thread" under the app's own DM answer is a side thread.** Every top-level DM message
  opens its own Chat thread; the transport treats an unseen DM thread as main flow. Our own answers
  never fed their thread back, so replying in thread under an answer was merged into the DM's flat
  session. The transport now learns the thread of every message it creates (post, card, chunk,
  private notice) through a wrapper on the REST client's `createMessage`, skips threads of
  ordinary spaces (`spaceType` from the create response), and keeps the most recent 1,000 DM thread
  names in `_meta` (`googlechat_dm_threads:<subscription>`, coalesced writes, flushed on stop), so
  it survives a restart (`src/platforms/googlechat/seen-threads.ts`).
- **Paced writes and safe retries.** `src/platforms/googlechat/write-pacer.ts`: every write
  (`messages.create`/`patch`/`delete`) to a space reserves a slot one second after the previous one
  (Google's per-space quota is 1 write/s, shared with every app in the space), in call order; a
  backlog deeper than two minutes is refused with an error rather than waited on. 429 and 5xx are
  retried (three attempts) with equal-jitter exponential backoff that honors `Retry-After`; a 429
  slows every write to that space; a `Retry-After` above 30 s is not slept through — the error
  names the wait. A create carries Google's `requestId` (random UUID, reused on every retry of the
  same create), so a 5xx or a dropped connection is retried without posting twice; the corrected
  create after a refused `markupSyntax` gets a fresh id. Every retry and every pacing wait of 5 s
  or more is logged with its cause.
- **No "Message deleted" tombstone.** When the final edit of the working message fails and the
  answer is posted as a new message, the leftover working line is edited into
  `_Finished — the answer is below._` instead of being deleted, on surfaces declaring the new
  `deleteTombstone` capability (Google Chat; Teams since 2026-12-02). Only if that edit fails too is it deleted.
- **File sending is declared truthfully.** Google's `media.upload` accepts user authentication
  only (`chat.messages.create` / `chat.messages`), so the app's service account cannot attach a
  file. Google Chat now declares `fileUpload: false`; `share_file` and `/sendfile` keep posting
  private download controls, and the guide tells the agent not to claim the file was attached.
  Native upload needs a per-user OAuth grant (open decision in `docs/GOOGLE-CHAT-PARITY.md`).

→ TEST-PLAN: Google Chat delivery fixes.

## Slack API runs stream only to a Slack user (0.7.1, 2026-12-02)

Slack starts a live answer stream (`chat.startStream`) outside a DM only for a real Slack user in
`recipient_user_id`. An HTTP API run under the organization key acts as the `api` principal, and a
caller-named author is attribution only, so neither is a Slack user. Their runs used to pass that
name as the recipient: every stream start was refused, the Slack client retried the refusals under
rate limiting, and the backlog delayed every other Slack request of the gateway for as long as the
process lived (dashboard thread loads and the ROI page's membership checks waited behind it).

- `startProgress` takes `nativeStream: false` (`src/slack/progress.js`): no stream is opened, the
  progress card is off, and the answer is posted the classic way (the same fallback a failed stream
  already used).
- `api-runs.js` sets it for every job whose principal is not a channel token's creator. A channel
  token's run still streams to its creator.
- Limit: Slack only. Teams and Google Chat API runs never used Slack streaming and are unchanged.

→ TEST-PLAN: Slack API runs stream only to a Slack user.

## API runs post into Google Chat spaces (0.7.1, 2026-11-25)

`POST /api/runs` into a Google Chat space (or a Teams conversation) now behaves like a Slack
channel run instead of running headless. `apiRunTarget()` (`src/gateway/api-runs.js`) resolves
the conversation's OWN live connector through `automationTarget()` — the path schedules and
background jobs already use — and keeps Slack on its WebClient exactly as before.

- **Visible runs** post a kickoff that opens a thread in the space (Markdown through the
  platform's outbound formatter, so a `<users/all>` or other mention markup in the request is
  defanged and no Slack `<@…>` syntax appears), run with that thread name as the session key, and
  post the final answer into it through `deliverResult`. There is no live progress card on Chat
  (Slack-only); queue-position notices and the failure notice post into the thread.
- **`on-failure`** posts its one alert into the space, in Markdown.
- **Restart recovery** re-delivers a saved answer or interruption notice through the job's own
  surface, never through Slack.
- **Responses** (POST, GET, list, webhook) add `platform`, `chatThread` and `threadKey`.
  `slackThread` and `threadTs` keep their Slack-only meaning (false/null for a Chat space), so
  existing Slack clients read exactly what they did.
- **`conversationKey`** works in a Chat space or Teams conversation too
  (`resolveChatConversation`, `src/gateway/api-conversations.js`): the binding stores the thread
  name the first kickoff opened; each later event posts its request into that thread and the turn
  resumes the thread's session. Reuse is proven by the post itself — Chat answers a post into a
  vanished thread with a new one, which replaces the binding (fresh session). Disconnected
  transport or a failed post: 503, no run. No permalink.
- **Unchanged:** an unkeyed run with the Chat transport disconnected proceeds headless, as a Slack
  run does without Slack.

## Unattended work: visible, hidden, or only on failure (2026-11-24)

API runs and scheduled tasks can now stay out of the conversation unless something goes wrong.

- **API runs** take `visibility` in `POST /api/runs` (`API_VISIBILITIES`, `src/gateway/api-runs.js`):
  `visible` (default, unchanged: kickoff message, thread, answer), `hidden` (nothing is posted;
  the run is headless in the channel's folder; results via `GET /api/runs/:id`, the webhook and the
  Automations page), `on-failure` (hidden, plus ONE top-level alert in the channel when the run
  needs attention — failed, blocked, interrupted, or no valid outcome report — naming the run, the
  request, the reason and unavailable connections; also after a restart interrupted it).
  `on-failure` implies `reportOutcome`, because a failed task is only known from the agent's report.
  `conversationKey` continues a visible thread, so it is refused (400) with the other two values.
  `GET` returns `visibility`.
- **Schedules** gain result policy `on-failure` ("Send only when it fails or is blocked" in the
  admin schedule editor; `result_policy: "on-failure"` in `create_schedule` / `update_schedule`;
  `resultPolicy` on the admin PUT). Every succeeded or no-op run is suppressed; failed, blocked,
  interrupted and unreported runs are delivered. With `execution_visibility: "silent"` that is a
  task that never posts while healthy. It is refused for reminders and together with failure
  notifications off (nothing would ever post).
- **Automations page** shows how a task posts ("Silent start, posts only failures") and, on each API
  run row, "Hidden in chat" / "Chat only on failure" / "Failure alert posted".

## One run ledger for schedules and API runs (2026-11-24)

Scheduled automations and HTTP API runs still EXECUTE apart (`src/gateway/scheduler.js`,
`src/gateway/api-runs.js`), but are now recorded, classified and read as one thing.

- **One ledger.** Every API run writes a row into `schedule_runs` through the helpers schedules
  use (`createAutomationRun`, `src/gateway/schedule-runs.js`): the row id is the job id,
  `schedule_id` is the source (`api:<token id>` or `api:org-key`, plus `~<name>` when the call
  names itself) and `trigger` is `api`. No migration. `api_jobs` remains the 7-day store behind
  `GET /api/runs/:id`; the ledger keeps 90 days. A row holds a redacted 300-character excerpt of
  the request, never the full prompt, the answer or the webhook URL. Jobs stored before this
  change are folded into the ledger once at boot (`backfillApiRunLedger`). Source:
  `src/gateway/api-run-history.js`.
- **One recorder** (`src/gateway/automation-run-recorder.js`). `recordTaskOutcome` and
  `recordRunEvent` moved out of the scheduler; both executors call them, so API runs get the event
  timeline, error kinds, token counts and tool counts schedules had. One posting rule
  (`resultPosts`, `src/gateway/schedule-outcome.js`) decides "does this result post / alert" for a
  schedule's result policy and for an API run's `visibility`.
- **One board builder.** `apiItem` / `scheduleItem` are gone: `boardItem` builds every automation
  from a small per-trigger facts block (`scheduleFacts`, `apiFacts`) over the same ledger reads.
  API sources therefore have the full problem categories, fix steps, the 30-run strip, the
  24h/7d/30d window and **Acknowledge** (for whoever may see the source: an admin or the token's
  creator). They still cannot be edited, run or deleted from the page.
- **One definition of "has a problem"** (`currentProblem`, `src/gateway/automation-health.js`):
  the conversation list's failing count, the board and the alerts all ask it, over each
  automation's latest settled run.
- **"Completed" is not a problem.** A run that was never asked to report (no `reportOutcome`, no
  `successCriteria`) is recorded as `completed`: finished, not judged. It is neutral on the board,
  counts in neither side of the success rate and never extends a failure streak. Only a report that
  was requested and is missing is `unreported`. The HTTP response is unchanged (`taskStatus:
  "unreported"` with `outcome.source: "none"`).
- **Webhook delivery** uses the ledger's delivery states: `pending` until the first attempt,
  `delivered`, or `failed` after an attempt was refused (the retries continue). A failed webhook
  is its own problem, "Webhook not delivered", with the endpoint's error beside the run's outcome
  rather than replacing it. `GET /api/runs/:id` adds `webhookDelivery`.
- **Page additions.** A **Trigger** filter (Scheduled / API). An optional `name` on
  `POST /api/runs` (≤ 80 characters) groups calls into their own automation; without it calls
  group by token. An **API limits** panel per source: runs in flight (this source, and gateway-wide
  against the cap of 25), calls rejected at the cap (HTTP 429, one aggregated "Rejected at the run
  limit" row per source per ten minutes) and calls deduplicated by `idempotencyKey`.
- **Failure alerts after three in a row**, for both triggers (`alertFailureStreak`): one direct
  message to the automation's owner — the schedule's creator, or the API token's creator — when
  the third consecutive failure settles; nothing more until a success resets the streak. A
  schedule with failure notices off, `/loop` rows and organization-key sources alert nobody.
- **Visibility.** API rows keep the API-token rule everywhere the ledger is read:
  `get_schedule_runs` and the admin schedule history list scheduled runs only unless a source is
  named, and a named API source or run answers only an admin or the token's creator.

→ TEST-PLAN: One run ledger for schedules and API runs (2026-11-24).

## API runs as automations, and success criteria (2026-11-24)

HTTP API runs were invisible to the dashboard and their `completed` status only said the engine
finished. They now report a task outcome the way schedules do, and any automation can carry an
optional **goal**.

- **Success criteria.** A schedule (`create_schedule` / `update_schedule` `success_criteria`, the
  admin `PUT /schedules/:id` `successCriteria`) and an API run (`POST /api/runs` `successCriteria`)
  may state what must be true for a run to count as succeeded (≤ 2000 characters). It is inserted
  into the outcome-report instruction (`automationPrompt`, `src/gateway/schedule-outcome.js`): the
  agent checks each criterion against the target systems and reports succeeded / failed / blocked
  naming the unmet one. Still agent-reported evidence, not independent verification. Editing it
  follows the prompt's rule (creator or admin, `expected_prompt`).
- **API run outcomes** (`apiRunOutcome`, `src/gateway/api-runs.js`). Every job records `taskStatus`
  and `outcome` (status, summary, connections, source) beside the unchanged `status`. Engine
  failures and admission refusals — product-license cap, usage/spending limit, harness lock — are
  gateway facts on every run (`failed`, `blocked`). The agent's own report is requested only with
  `reportOutcome: true` or a `successCriteria`; then the report block is stripped from the answer
  and the live Slack stream of answer text is off for that run so the block is never shown. A clean
  run without a report is `unreported`. `GET /api/runs[/:id]` and the webhook add `taskStatus`,
  `outcome`, `successCriteria` (GET) and `model`.
- **Automations page.** Each conversation lists its API sources beside its schedules: one per
  channel API token and one for the deprecated organization key, with the last-7-days run history
  (status, engine · model, duration, cost under the plan's cost-history window, error or outcome
  summary, unavailable connections, pending Slack/webhook delivery), runs in flight, the success
  rate over reported runs, and the failing badge / "Only with errors" filter. Visibility follows the
  API-token rule: admins see every source including the organization key; anyone else only the
  runs of tokens they created. Channel-less runs appear for admins as "API runs without a
  conversation". API sources cannot be deleted (revoke the token). Source:
  `src/gateway/api-run-history.js`, `src/gateway/automations-view.js`.
  Superseded in part the same day by "One run ledger for schedules and API runs" above: the
  history is the shared 90-day ledger, and a run never asked to report is `completed`.

## Engine licenses: a license limited to one conversation (2026-11-23)

A customer's own account in one channel is now an ordinary engine license with a limit, not a
special kind of sign-in. Any license an administrator adds — a Claude sign-in, a ChatGPT sign-in,
an API key or custom server, Amazon Bedrock, Google Vertex AI, Microsoft Azure, for Claude Code and
for Codex alike — can be limited to **one conversation** (Settings → Engine licenses → the
license's form → "Available in": *Every conversation* or one channel/DM). Everything else about the
license is unchanged: how it is added, signed in, verified, switched on and off, and removed.

- **The record** (`settings.engineLicenses`) gains one optional field, `channelId` — one
  conversation id, matched exactly (`normalizeLicenseChannelId`, `licenseChannelOf` in
  `src/engines/license-state.js`). A stored value that is not a conversation id reads as *limited
  to nowhere*, never as unlimited. A listing returns `channelId` and `channelLimited`; the engine
  manifest the pickers read carries `limitedToChannel`.
- **Where it runs.** `isChannelEngineApproved` (`src/gateway/channel-engines.js`) — the one check
  behind every turn, background job, API run, schedule, memory review, SSH session, license pool
  and picker — refuses a limited license outside its conversation. Its conversation is the one
  whose id it names and the **code channels opened from it** (`codeChannel.originChannelId`); a DM
  that merely shares that channel's workspace is not. The approved-harness list still applies on
  top. "Any license" and a stored pool never reach it elsewhere, and the egress proxy swaps its key
  or relayed sign-in only for containers of its own conversation — a placeholder another channel
  still holds answers nothing, and moving the limit moves where it answers with nothing re-issued.
- **What it can never be.** The gateway default, part of the gateway default's pool, or "the last
  license left": the Settings save refuses both by name, `getEngine()` ignores a stored one, and
  switching off or deleting the other licenses still requires one license every conversation can
  run on. Limiting the license the gateway runs on by default hands the default back to that
  harness's own sign-in; limiting the only gateway-wide license that is switched on is refused.
- **What a conversation sees.** In its own conversation the license is offered like any other (the
  dashboard pickers, Slack/Teams/Google Chat settings, `/model`, the approved-harness list).
  Elsewhere it is not listed. A conversation default that named it before it was limited follows
  the gateway default again, exactly like a deleted license; a thread somebody pinned to it, and
  any attempt to pick it elsewhere, is refused by name: "<license> is limited to another
  conversation and cannot be used in this one."
- **Enterprise.** Limiting a license, and running on a limited one, use the existing *dedicated
  channel sign-in* entitlement (`channelCodexLogin`; `src/ee/` is unchanged). Without it a limit
  cannot be set or moved (403), and a license that is already limited runs nowhere until the limit
  is cleared — clearing is always allowed.
- **The shipped "Codex (channel account)"** — superseded 2026-11-24: channel accounts are migrated
  to licenses limited to their channel and the channel settings block is gone (see "A channel's
  own account is a license limited to it" above). Before that it kept working and was not converted. An administrator can replace
  it per channel by adding a ChatGPT sign-in license limited to that channel; that license is
  signed in from Settings → Engine licenses.
  → TEST-PLAN: Engine licenses limited to one conversation.

## A channel that does not approve Claude has no `claude` login (2026-11-23)

Every channel container carries a `claude` on the gateway's own Claude login, whatever engine the
channel runs on, so a Codex or Qwen turn can delegate to it. That login is the license `claude`,
and until now a channel's **Approved harnesses** list was not asked: in a channel approved for
Codex only, a tool could still run `claude -p …` on the gateway's Claude subscription. Now the
list decides, at three places.

- **The egress proxy refuses the login for that channel** (`gatewayClaudeApprovedIn`,
  `src/gateway/egress/grants.js`). The channel's list is read at every swap, exactly as it already
  was for an added license: while it leaves `claude` out, the channel's relay placeholder for the
  gateway's Claude login — the sign-in form and the API-key form — resolves to nothing, so the
  request reaches Anthropic with the placeholder and is rejected (401). This is the enforcement:
  it also covers a placeholder an earlier turn, an editor attach or an SSH session left in a
  file or a running process. The grant is paused, not revoked: approving Claude again makes the
  same placeholder work on the next request, with no restart and no new turn. Other channels on
  the same login are unaffected. Switching Claude off in Settings is deliberately not asked here —
  the gateway's own helpers follow the approved list alone, as the memory reviewer already does.
- **The login is not loaded** (`installNestedClaudeLogin`, `src/gateway/nested-claude-login.js`).
  Before a turn in such a channel the gateway's login is not resolved or refreshed, and the
  protected login file in the channel HOME holds one line instead of a placeholder. The `claude`
  launcher, unchanged, still drops every credential and provider setting the calling process
  carried, sources that line and so prints `claude: ` followed by the shared harness refusal,
  including the approved choices (for example `Approved here: Codex (any license).`) on stderr; the CLI then
  starts signed out. An editor token file an earlier attach left cannot stand in (the launcher
  ignores it while the login file exists).
- **A terminal follows the same list** (`sshClaudeLicense`, `src/gateway/ssh-session.js`). Over
  SSH, `claude` is the added Claude license the channel is set to, else the gateway's own login
  when the channel approves it, else an added Claude license the channel may use (a sign-in
  before a keyed one), else none: the session then gets the launcher alone, a `claude-login.sh`
  that drops every credential name and prints `claude: no Claude license is usable in this
  channel — claude in this session is not signed in`, and the access-only login file, the
  operator's account record and the editor token file an earlier session left are removed.
  `prepareSshSession` returns `claude.license: ""` and the `ssh_session_start` event records an
  empty `claudeLicense` with `claudeProblem`. The operator's editor attach
  (`npm run vscode -- <channel>`) installs the launcher alone and logs the same fact instead of
  resolving the login.

What is unchanged, and what this does not do:

- A channel with no Approved harnesses list, or one that names `claude` or `harness:claude`,
  behaves exactly as before.
- `claude` is signed out, not removed: the CLI stays in the image, and a person who signs in to
  their own Anthropic account inside the container uses their own account, not a gateway license.
- In a channel that approves only an ADDED Claude license, a `claude` a tool starts inside a turn
  is signed out as well (the nested login has only ever been the gateway's own); the channel's
  turns and its terminal run on the added license.
- Legacy bridge mode (`containerEgressMode = "bridge"`) and host `/sudo` threads have no proxy
  and never had this protected login; nothing changes there.
- Not built: the Codex twin. A Claude-only channel whose HOME still holds an access-only Codex
  login from before the list changed can still have that placeholder swapped.

## Google Chat: Composio SDK identities (2026-11-22)

Composio SDK mode (Enterprise) now names Google Chat authors and spaces, on the seam the Teams slice
introduced. Before, a Google Chat subject failed the Slack identity rules, so a Google Chat turn in
SDK mode received neither `composio-user` nor `composio-agent`. Changed in `src/ee/` at the
maintainer's request; the entitlement, session policy, limits and usage reporting are untouched.

- `composioIdentity` (`src/ee/composio-sessions.js`) names a Google Chat author
  `googlechat:<project>:user:users/<id>` and a space `googlechat:<project>:channel:spaces/<id>`
  (from the gateway's `gchat:spaces/<id>`). The subject is Google's immutable account resource
  name, never the e-mail address the gateway keys Google Chat users by: an address can be renamed
  or reassigned to another person and must not carry connected accounts with it. An e-mail-shaped
  subject, a malformed `users/` or `spaces/` name, and a project that is not a standard Cloud
  project ID (`^[a-z][a-z0-9-]{4,28}[a-z0-9]$`; a Slack team, a Teams tenant and a legacy
  domain-scoped `example.com:proj` id are refused) all throw. Slack and Teams identities are
  byte-identical to before.
- The workspace is the `project_id` of the saved Google Chat service-account key
  (`googleChatProjectId()` in `src/config/settings.js`): the key is required for every Google Chat
  connection, a Chat app is configured in exactly one Cloud project, and a project ID never changes
  (rotating the key inside the project keeps it). No new setting. A missing or unreadable key is
  named ("…save a Google Chat service-account key that contains its project_id (Settings → Google
  Chat)").
- `composioSubject` (`src/gateway/composio-workspace.js`) supplies the workspace and the subject
  together: a Google Chat author's `users/<id>` is the `googleChatUserName` the transport records
  from Google's own events on every message and card click; an author already identified by
  `users/<id>` is used as is. No recorded resource → no subject: the run gets no `composio-user`
  (the shared identity is still only the conversation's — no fallback), and the inventory and
  Activity say the account ID is recorded once the person sends the app a message.
- Callers: the run (`resolveRunIntegrations`, so chat turns, background work and SSH sessions alike;
  DMs get only `composio-user`; the HTTP run API never a personal identity), the connection
  inventory (admin channel and user pages), and Activity self-service connect, list and delete for
  an owner whose id is a Google Chat address. Google Chat's Cards v2 settings and private browser
  forms are the Teams settings code and needed no change, as on Teams.
  → TEST-PLAN: Google Chat Composio SDK identities.
## Teams: Composio SDK identities (2026-11-22)

In Composio SDK mode (Enterprise) a run gets session-scoped `composio-user` and `composio-agent`
endpoints for stable external identities `slack:<workspace>:user:<id>` / `…:channel:<id>`. The
identity check only admitted Slack ids, so on Teams both identities silently resolved to nothing.
Changed in `src/ee/` at the maintainer's request.

- `composioIdentity` (`src/ee/composio-sessions.js`) recognizes a Teams author (Bot Framework
  `29:…` id) and a Teams conversation (`teams:<native id>`) and names them
  `msteams:<tenant>:user:<29:…>` and `msteams:<tenant>:channel:<native id>`, the tenant being the
  configured Entra tenant GUID (lower-cased; a Slack team id is refused there). Slack identities are
  byte-identical to before, so existing connected accounts and stored session mappings stay
  attached. Google Chat subjects were unsupported at this point; see "Google Chat: Composio SDK
  identities".
- `composioWorkspaceId` (`src/gateway/composio-workspace.js`) is the one place that supplies the
  workspace for a subject — the Slack team for Slack, `teamsTenantId` for Teams — used by the run
  (`resolveRunIntegrations`, so turns, background work and SSH sessions alike), the connection
  inventory (which now names a missing Teams tenant instead of the Slack workspace) and Activity
  self-service connections.
- Everything else is unchanged and surface-neutral: the Enterprise entitlement, the session policy,
  manager/member access from `canManage`, no shared identity in personal chats, no per-thread
  Composio account in SDK mode, and the daemon-side relay that keeps session URLs out of containers.
  → TEST-PLAN: Teams Composio SDK identities.
## Engine licenses: review fixes — signed-out first license, honest key checks, switched-off keys (2026-11-22)

A review of the harness/license implementation (two harnesses, each run on a sign-in or on a
server address plus key) found six defects. All are fixed; nothing about how a license is added,
selected or billed changed.

- **A signed-out first license hands the turn to the selection's next license.** The backend's
  credential gate (`assertRuntimeCredentials`, and the Claude relay gate before it) ended the turn
  on the selection's FIRST license even when the conversation had selected more licenses of the
  same harness — the default Claude sign-in in a container and every ChatGPT sign-in license
  failed this way, while a signed-out license later in the pool was already stepped over. The gate
  now holds its error when `licensePoolCandidates` has another license for this selection, brings
  the environment up and walks that pool (`runFallbackEngine(…, poolEngines)`), announcing
  "⚠️ _<license> has no usable sign-in right now — using <next>._". The classification is
  unchanged: the error is still `runtimeCredential`, never `providerError`, and **never** a reason
  to cross to the other harness. With no pool the turn fails closed before anything starts, as
  before; when no pooled license can answer, the first license's own configuration message is the
  error, extended with "— <licenses> could not answer either: <why>" (`details.alsoFailed`).
- **A custom server's refused model list no longer locks the license.** `verifyProviderLicense`
  (`src/engines/license-adapters.js`) treated a 401 on the model-list address as "the server
  rejected this key", which blocks the license (`providerStatus`) with no override. Many compatible
  servers do not serve that address or guard it differently, so for a custom server that is not
  the vendor's own API a 401/403 there is now **inconclusive**: `{ ok: true, verified: false }`,
  "verified by the first turn that uses it". The vendor's own API and the cloud kinds keep the
  rejected verdict. A license an earlier check marked rejected clears on the next **Verify**.
- **"The server accepted this key" is said only when the answer proves it.** Any HTTP 200 used to
  count. The answer must now be a JSON model list (`data`, `models`, `modelSummaries` or a bare
  array); anything else is "not a model list, so the key was not tested". For a custom server
  that is not the vendor's API the list is requested once more without the credential headers
  (`authorization`, `x-api-key`, `api-key`): a server that lists its models to anyone has not
  tested the key and is reported unverified. A failed anonymous request counts as "not public".
- **A switched-off license stops answering everywhere at once.** A channel that had used a
  provider license keeps a placeholder for its key; the egress proxy re-resolved it on every
  request by checking only that the license still exists, so switching the license off (or taking
  it off the channel's approved list) did not stop a process that was already running, an SSH
  session or a background job. `cachedRelayToken` (`src/gateway/egress/grants.js`) now asks
  `isEngineEnabled` and `isChannelEngineApproved` for the channel on every swap: not usable → no
  swap, the request leaves with the placeholder and the server refuses it. The grant is not
  revoked, so switching the license back on restores it; a deleted license still revokes. A
  conversation set to a switched-off administrator-added license with nothing else approved to
  run there is refused before it starts ("<license> is disabled in gateway Settings and nothing
  else is approved to run here") instead of starting on a key that is no longer sent.
- **A blank server address means the vendor's own API for both harnesses.** `claude-api` had no
  default address, so a Claude license with the address left blank was refused while the Codex
  twin was accepted. It now defaults to `https://api.anthropic.com`. Record normalization keeps a
  stored address that fails validation EMPTY instead of replacing it with the vendor default, so
  a custom server's key can never be sent to the vendor because its address was mistyped or
  damaged.
- **Nested `claude` in a Vertex or Azure Claude turn drops the cloud routing with its token.** The
  nested-CLI wrapper (`renderClaudeWrapper`, `src/runtimes/container/vscode.js`) cleared the
  Bedrock switches but left `CLAUDE_CODE_USE_VERTEX` / `CLAUDE_CODE_USE_FOUNDRY` and their
  project, region and resource names in place after removing the token, so a nested `claude`
  called the parent's cloud with no credential. Both families are now unset before the Anthropic
  relay is loaded.
- Not changed, and still an open product decision: the shipped provider entries beyond the two
  harness defaults and the Bedrock / Vertex / Azure license kinds remain as they were.

## Google Chat: agent directory and agent mail (2026-11-22)

Two Slack-only rows of `docs/GOOGLE-CHAT-PARITY.md` closed: Google Chat spaces join the agent
directory, and agent mail (`send_agent_message`, `continue_agent_conversation`, the typed
`ask #space …` directive) runs between two Google Chat spaces.

- **Directory provider.** `src/platforms/googlechat/agent-directory.js` is Google Chat's half of the
  connector's `agentDirectory` seam (`capabilities.agentDirectory: true`). `describeConversation`
  reads `spaces.get`: a space is `channel` only when its access state is `DISCOVERABLE`, otherwise
  (including a response without access settings) `group`, i.e. private; group chats are `mpim`, DMs
  `im`, an unknown kind or a response for another space is `null`; the purpose is the space
  description, the topic its guidelines, the link `spaceUri` (https only), and
  `externalUserAllowed` makes it `shared`. `conversationMembers` reads the COMPLETE
  `spaces.members.list` roster (new `listMemberships`: `showGroups=true`, up to 10 pages of 1,000,
  `null` when truncated or a page token repeats): joined human members only, a Google Group member
  makes the roster unprovable (`null`), and each `users/NNN` maps to the one gateway user whose
  record carries it (`googleChatUserName`, recorded on every message) — ambiguous or unknown stay
  `users/NNN`, never a guess. The app itself is listed as `users/app` (the API omits app
  memberships), so a DM with the app reads as two members like a Slack IM.
- **Directory behaviour.** The shared audience rules apply unchanged: from a Chat space
  `search_agents` lists eligible Google Chat spaces only (never DMs, group chats, or another
  platform's channels — the verifier refuses a different platform), with the space link and
  description; nightly reconciliation now refreshes Chat space metadata too.
- **Agent mail on Google Chat.** `src/gateway/agent-mail.js` keeps Slack's path for a natively
  streaming surface (read as `capabilities.nativeStreaming`, never a platform id) and runs every
  other surface the way its ingest runs a turn: the opener is Markdown through the platform
  formatter (`💬 **#Marketing agent** (for Ana Pop): …`, mention and broadcast markup defanged, no
  directory so the model's text pings nobody), posted top-level so it opens a new Chat thread whose
  thread name becomes the target session; each hop shows the ingest's working placeholder with its
  heartbeat (`createConversationProgress`) and ends with the persona-labeled answer edited into it
  (`src/platforms/answer-delivery.js`, the reply path ingest already used, now shared); the other
  agent's words and continuations are posted through the connector with the same Markdown persona;
  notices and failures land in the right thread through the connector's own thread scoping. Each
  hop holds the thread's OWN ingest session lane (`connector.conversationLanes`, wired in
  `src/platforms/boot.js`), so a person writing in that thread queues behind it and the requester's
  (or an admin's) `/stop` there stops it ("stopped in its thread" in both threads; the working
  message is edited to "This turn ended without an answer"). Chat runs carry no Slack workspace id
  and no progress-report card; the continuation names the requester by name, not `<@…>`.
- **Where it can start.** A thread in a Google Chat space, or a one-to-one DM with the app (its
  session is the DM, and the reply lands at top level there); a flat group chat session has no
  reply address and is refused (`replyAddressable`).
- **One platform only.** Both conversations must be on the same platform, because a person's
  identity differs per platform and membership could not be proven on the other side: a named
  target on another platform is refused with `cross_platform`, a platform without the directory
  capability (Teams today) with `unsupported`. A target name resolves among the source platform's
  conversations first, so a same-named Slack channel neither shadows nor ambiguates a Chat space.
  Teams plugs in by declaring `agentDirectory` with a provider and exposing its ingest lanes.
- **The confirmation card** is the existing durable control-plane card, delivered as Google Chat
  Cards v2 in the asking thread by `src/platforms/approval-delivery.js`; nothing is sent before the
  click. The typed directive `@app ask #sales-team <text>` (a name with spaces quoted:
  `ask #"Sales Team" …`, also `#“…”`) is handled in `src/platforms/ingest.js` for any surface with
  the capability: no card, no engine turn, the confirmation or the named refusal in the thread.
- Guide: Google Chat overlays for `references/agent-directory.md` and `references/agent-mail.md`
  describe spaces, quoting, the one-platform rule, DMs vs group chats and the Google Group limit.
  → TEST-PLAN: Google Chat agent directory and agent mail.

## Google Chat: earlier files and thread context on a fresh session (2026-11-22)

Two Google Chat parity gaps with Slack closed (`docs/GOOGLE-CHAT-PARITY.md`).

- **`conversation_download_file` on Google Chat.** The connector now has `historyFile`
  (`src/platforms/googlechat/connector.js`), so the shared tool (`src/mcp/tools/conversation-history.js`)
  is registered wherever Google Chat is live. `conversation_history` rows carry each message's
  resource name, printed under a file as `[file: name · type] (message spaces/…/messages/…, thread
  spaces/…/threads/…)`. The model passes that `message`, the `thread` and, when there are several,
  the `file` name (case-insensitive). The message must be `spaces/<this space>/messages/…` and the
  thread `spaces/<this space>/threads/…`, both checked before any API call; the conversation is the
  signed run's, never an argument. The message is fetched with the bot client first, then the
  administrator-approved `chat.app.messages.readonly` app-scope client (the reacted-message order);
  a message that neither reaches, a private (one-viewer) or deleted message, a thread mismatch, an
  unknown or ambiguous file name each answer with the reason, and a refused app scope answers with
  the approval remedy. Only bytes uploaded into Chat are fetched: `media.download` by the
  attachment's `attachmentDataRef.resourceName` (bot client, then app scope), streamed into this
  thread's `uploads/` through the intake's bounded no-follow writer (`saveInboundAttachments`, the
  same per-file cap as a live upload). A Drive-picker share (no resource name) is refused: "shared
  from Google Drive, which the app cannot download … upload it directly into the space".
- **Thread context on a fresh session.** When a Google Chat message starts the FIRST engine session
  a thread has ever had, and it is a reply inside an existing thread (`threadReply` — not a DM's
  main flow, not a new top-level thread), the turn's prompt starts with the thread's earlier public
  messages (`src/platforms/thread-hydration.js`, called from `src/platforms/ingest.js` after the
  session queue, behind the working message): read with `readHistory` (30 fetched), cut at the
  triggering message (and anything after it), the last 20 kept, each collapsed to one line and
  capped at 1,000 characters, the whole block capped at 8,000 characters (newest kept), framed as
  quoted UNTRUSTED conversation with the Slack replay's sentinels, which embedded copies cannot
  forge (`neutralizeSentinels`). Gated, like Slack, on the persistent has-ever-had-a-session
  marker, so a resumed thread or one after `/clear` is never re-read. A session healed, switched to
  another harness or failed over mid-turn replays the same excerpt through run.js's
  `getFallbackContext` (unless this turn already carries it). Best effort: no approved app scope,
  a failed read or a read slower than 5 s leaves the turn exactly as it was, with one log line per
  process and cause and nothing shown to the user.
- **Platform-neutral, opt-in.** Hydration applies to any connector that declares
  `hydrationScope(message)` beside `readHistory`; Google Chat does, and since 0.7.1 Teams does too
  (see "Teams: thread context on a fresh session").
- The Google Chat guide overlay (`platforms/googlechat/reading.md`) explains the excerpt and the
  file tool. → TEST-PLAN: Google Chat earlier files and fresh-session thread context.

## Teams and Google Chat: ✅ dismisses a conversation from your Activity (2026-11-22)

Slack's ✅ marks a thread done for the person who reacts. On Teams and Google Chat ✅ only closed a
tracked reminder, and anywhere else answered "No pending Tick button reminder" — the parity audit's
"personal follow-up dismissal is not available".

- `acknowledgeReaction` (`src/platforms/reaction-controls.js`) still closes a tracked reminder
  first. Otherwise it reads the session's Activity entry (`platform_threads`, keyed by the same
  session key the turn recorded): the session's recorded starter marks it **done**
  (`setPlatformThreadDone`), any other participant **dismisses it from their own list**
  (`setPlatformThreadHidden`), and a reactor with no entry is told there is nothing to mark. A new
  message in the session brings it back (the existing Activity rules); removing the reaction
  reopens nothing (since 0.7.1 removing it reopens — see "follow-up digests, done/reopen …").
- Runs after the ordinary reaction gates (conversation admission, reactor authorization, sudo
  thread). Audited as `platform_thread_done_reaction` (`scope`: `starter` or `participant`).
- Teams and Google Chat share the path. Engine-independent: no engine runs.
  → TEST-PLAN: Tick dismissal on Teams and Google Chat.
- Composio SDK identities were Slack-only at this point; see "Teams: Composio SDK identities".

## Teams: interrupted requests replace their working message and offer Run again (2026-11-22)

Teams' durable intake never replays a request that was running when the daemon stopped (its tool
effects are unknown) and posts a notice instead. Slack's recovery explains its dangling "working"
placeholder and replays automatically; on Teams the placeholder stayed "⏳ Agent is working…" next
to the notice, and repeating the request meant retyping it.

- A running Teams turn records its visible working message on its OWN durable intake row
  (`onWorking` from `src/platforms/ingest.js`, written by the transport only while the row is
  `running`; a finished row is emptied as before). Bot Framework and Graph (edit/reaction) lanes
  both record it, including a replay's own row.
- On recovery the notice REPLACES that message (an Adaptive Card through `updateCard`, or a text
  edit where cards are unavailable), falling back to a new card and then a plain post when the
  message is gone. The Activity entry is set to `error`.
- The card carries **Run again** (`recovery.retry`, `src/platforms/msteams/recovery-controls.js`),
  naming only a held record in its own namespace (`msteams-retry:<app>`, status `held`) that keeps
  the original request, its lane, author and conversation. A click is accepted only from that
  author in that conversation (Teams' verified envelope), claims the record once, refuses after 24
  hours, and enqueues the original request under a new id in its original lane and session queue,
  where every ordinary gate (authorization, mention, sudo, admission) runs again. Never automatic.
  Held records older than a week are deleted at transport start. Clicks are audited as
  `teams_interrupted_retry`. Without card support nothing is held and the notice stays text.
- Engine-independent (intake and delivery only); live acceptance covers both engines because the
  interrupted turn is an engine run. → TEST-PLAN: Teams restart recovery presentation.

## Google Chat: an edit that adds a mention runs the message (2026-11-22)

Slack and Teams run a message when an edit adds a real mention of the app. A Google Chat app
receives no interaction event for an edit, so on Chat the edited message was never read.

- Edits reach a Chat app only through Google Workspace Events
  (`google.workspace.chat.message.v1.updated`, and `batchUpdated`, which Google sends on its own
  for bursts). The per-space subscriptions that carry reactions now carry this type too, so the
  feature needs exactly the reaction setup (Reaction events topic, Workspace Events API, the
  admin-approved `chat.app.messages.readonly` scope) and is inert without a topic. The reconciler
  upgrades a reaction-only subscription in place (`PATCH ?updateMask=event_types` with the full
  list, after any renewal); if Google refuses the change (400) it creates the full subscription
  first and then retires the old one, so a failed replacement never loses reactions, and a pass
  prefers a complete subscription over an older duplicate (`src/platforms/googlechat/workspace-events.js`).
- The payload is only the CURRENT message, never the earlier version, so "newly mentioned" is
  judged against the durable inbox: an edit acts only when the message now carries a
  `USER_MENTION` of THIS app's own `users/…` id (another app's mention never counts) and the inbox
  has not already accepted that message — through its original mention, a slash command, or an
  earlier edit. It is accepted under the message's own name, so redeliveries, further edits and a
  later-arriving original event all collapse into one run (`src/platforms/googlechat/edits.js`,
  `transport.js` → `onMessageUpdateEvent`).
- The edited message then takes the ordinary path (`acceptMessage`, shared with delivered
  mentions): control lane for `/stop`-style text, the session queue with its position notice,
  then ingest's authorization and mention gate, the space's thread as the session key. It runs as
  the message's sender, resolved from `users/…` through the same recorded mapping reactions use;
  `argumentText` (or the text minus this app's mention ranges) is the prompt, labelled
  `trigger: "edit"`.
- Never acts: edits by any app (the app's own progress edits arrive about once a second while a
  turn runs and are dropped before any lookup), updates no person made (no `lastUpdateTime`),
  edits in a DM (the message was already answered), edits older than one hour, edits of a
  message created before the inbox's memory (six days), senders with no or an ambiguous recorded
  `users/…` id, and edits that only remove a mention. Removing the mention again before a queued
  edit trigger starts withdraws it (an out-of-order older update withdraws nothing); adding it
  back later counts as new. Unapproved senders get the normal refusal.
- The app's own `users/…` id is now kept across restarts (`_meta`, per subscription) and is also
  learned from an unambiguous message delivered to the app (a slash command's app, or a space
  message mentioning exactly one app), not only from being added to a space. Until it is known
  the edit trigger stays inactive and says so once in the log. → TEST-PLAN: Google Chat edit
  trigger.

## Google Chat: steer or cancel a queued message (2026-11-22)

Teams gained Slack's busy-thread choice as an Adaptive Card; Google Chat still answered a message
queued behind running work with a bare "Queued in this session (position N)" line, leaving `/stop`
(which drops the whole session's work) as the only control.

- The queued message's notice keeps that line as its text and now carries a Cards v2 card,
  *Waiting behind work in this session*, with **Steer conversation** and **Cancel request**
  (`src/platforms/googlechat/queue-controls.js`) and a hint line that `/stop` still works when the
  buttons do not respond (Pub/Sub-only connections deliver no clicks). The card is shared, so an
  admitted admin can answer it; without card support the plain line is posted as before.
- The decision is the one Teams uses, now shared: `src/platforms/queue-choice.js` (who may answer,
  cancel, steer, audit) and `src/platforms/queued-events.js` (the durable row operations
  `queuedEvent` / `cancelQueuedEvent` / `queuedAhead` / `prioritizeQueuedEvent`, installed on the
  Teams and Google Chat connectors over each transport's OWN intake namespace). The card data is the
  lane word `chat` plus the waiting row's id (the Chat message name, or a reaction's event id); every
  click re-reads the row and requires it is still queued, that it belongs to the space Google's
  verified click envelope names, and that the clicker sent it or is a current admin the
  conversation admits. Because the row is the record, the buttons answer correctly after a restart.
- Clicks take the existing card path (HTTP endpoint → verified event → control inbox →
  `controls.onCard`). A settled answer (cancelled, steering, already started) replaces the shared
  card with its outcome line and no buttons; a refusal is a private message (`privateMessageViewer`)
  to the clicker only; a sender whose steer must wait ("another person's message is waiting ahead",
  "the running work belongs to another person", "being cleared") gets a private card that keeps both
  buttons. A steer aborts the sender's own run with `STEERED` through the live lanes the ingest owns
  (boot.js shares one set), so the interrupted answer reads "↪️ Interrupted to answer your newer
  message…"; it never interrupts or jumps another person's work. When a queued message starts on its
  own its card reads "▶️ Your queued message has started." (process-local, as on Teams).
- Every answer is audited as `googlechat_queue_choice`. `/help` and the Google Chat operating manual
  describe the buttons. Teams behaviour is unchanged (its module now renders the shared decision).
- Engine-independent in mechanism (the steer aborts the turn's signal for Claude and Codex alike);
  live acceptance covers both. → TEST-PLAN: Google Chat queued-message Steer / Cancel.

## Google Chat: background job status (2026-11-22)

- `postNotice` also takes `chatCard`, a Cards v2 card sent where `richCards` is `cards-v2` (the
  Adaptive `card` still goes only to `adaptive-cards`, the text everywhere else and with every card).
  The background job's started notice passes `backgroundStartedChatCard(rec)`
  (`src/gateway/background-status.js`): a header naming the job and a **Check status** button whose
  only value is the job id.
- **Check status** (`bgjob.status`, `src/platforms/googlechat/background-controls.js`) admits the
  clicker with the gate Teams and Slack use, now shared as `backgroundAccessEntry` (admin, approved,
  or an explicit guest of THAT conversation, read from Google's verified click envelope), and reports
  a job only for that conversation (running with elapsed time, cap and recent output; finishing;
  finished from its log; otherwise "no longer running here"). The answer is a private Cards v2
  message only the clicker sees; **Refresh** on it repaints that private card in place. A refused
  clicker gets a private "not authorized" line. Card text is HTML-escaped; only the status line's own
  bold becomes `<b>`.
- **`/jobs`** joins the Google Chat control lane (`GOOGLE_CHAT_CONTROL_COMMAND`) and lists the
  conversation's running jobs and agents (up to ten, a status button for the first five) as a
  private card to the sender, or as a text list when no private card can be addressed; "No
  background jobs are running in this conversation." when idle. `/help` lists it and describes the
  button.
- Engine-independent: the status reads the job registry and logs, not an engine. → TEST-PLAN:
  Google Chat background job status.

## Teams: read earlier messages and fetch their files (2026-11-22)

A Teams run sees only the message addressed to it. Slack runs read their channel with
`slack_channel_history` / `slack_thread_replies` and fetch an earlier file with
`slack_download_file`; Google Chat gained `conversation_history`. Teams had neither.

- `conversation_history` (`src/mcp/tools/conversation-history.js`) is offered on Teams when the
  live connector has `readHistory`, which the transport installs only with **all-message events**
  on (`src/platforms/msteams/history.js`): the reads use that feature's Graph application token and
  permissions (resource-specific `ChatMessage.Read.Chat` / `ChannelMessage.Read.Group`, or the
  tenant-wide equivalents) and the conversation's own subscription record. The Graph resource is
  the one that record holds for the run's conversation (validated as a team-channel or chat
  messages path); nothing a model or person types names another chat, channel or team. Personal
  chats have no record and get an explicit "can't be read" answer.
- Whole conversation: a channel's top-level messages (each with its thread id) or a group chat's
  messages newest-first, paged through `@odata.nextLink` only when it points at Graph v1.0, up to
  200, returned oldest→newest. A thread (`"current"` or a digits-only id from an earlier result,
  channels only) reads its root and replies. System and deleted messages are skipped; HTML bodies
  become text (mention names kept, entities decoded); a plain-text body is never read as markup.
  401/403 answers with the permission remedy; requests refuse redirects and time out at 15 s.
- `conversation_download_file` is registered only when the connector also has `historyFile`, i.e.
  Teams file access is on. The model passes the `message` id (shown as
  `[file: name] (message <id>, thread <id>)` in history), the `thread` for a reply and the `file`
  name when there are several. The message is fetched from the conversation's own resource; only a
  `reference` attachment's canonical URL goes to the existing drive-allowlisted resolver
  (`src/platforms/msteams/files.js`, no Graph bearer on the byte download, size-capped); a file
  outside the allowed drives, a missing message, an ambiguous or unknown name each answer with the
  reason. The bytes land in this thread's `uploads/` through the intake's bounded no-follow writer
  (`saveInboundAttachments`) and the tool returns the local path.
- Both tools re-check the requester's access to the conversation on every call and are open
  (no approval card), like Slack's reads. The Teams operating manual gains `reading.md`; the
  parity audit lists both as implemented. → TEST-PLAN: Teams history and earlier files.
## Teams: background job status (2026-11-22)

Slack's background job notice has a **Check status** button; on Teams the same notice was plain
text, so the only way to know whether a job was alive was to wait or ask the agent.

- `postNotice` takes an optional Adaptive `card` (`src/platforms/notify.js`): a surface whose
  `richCards` capability is `adaptive-cards` gets the card with the text as its fallback; every
  other surface gets the text, Slack keeps its Block Kit `blocks`. The background job's started
  notice passes `backgroundStartedCard(rec)` (`src/gateway/background-status.js`), whose button
  carries only the job id.
- **Check status** (`bgjob.status`, `src/platforms/msteams/background-controls.js`) admits the
  clicker by the same rule as Slack's button and `/status` — admin, approved, or an explicit guest
  of THAT conversation, read from Teams' verified envelope — and reports a job only when it belongs
  to that conversation: running (elapsed, cap, last six output lines), finishing (result being
  posted), finished (the last 600 characters of its log), or "no longer running here" for an
  unknown, malformed or foreign id. The answer is the click's own invoke response, so only the
  clicker sees it; a running job's card offers **Refresh**. A legacy Submit client gets the same
  text in a private chat (the room only if a private chat cannot be opened, like Slack's fallback).
- **`/jobs`** (Teams control lane, same admission) lists the conversation's running background
  jobs and agents, newest first (up to ten, with a status button for the first five); a text list
  without card support; "No background jobs are running in this conversation." when idle.
- `/help` lists `/jobs`; the Teams operating manual describes both. Engine-independent: the status reads the
  job registry and logs, not an engine. → TEST-PLAN: Teams background job status.
## Teams: steer or cancel a queued message (2026-11-22)

Slack asks what to do with a message sent while its thread is busy (Steer / Queue / Cancel). Teams
used to queue it silently with a "Queued in this session (position N)" line, leaving `/stop` —
which drops the whole session's work — as the only control.

- A Teams message that waits behind running work in its session (the durable intake's queue notice,
  Bot Framework and Graph lanes alike) is announced by an Adaptive Card: *Your message is queued
  (position N)*, with **Steer conversation** and **Cancel request** (`src/platforms/msteams/queue-controls.js`).
  The message is already queued and runs on its own, so there is no "Add to queue" button. Without
  card support the old text line is posted instead.
- The card carries no authority: its data is the intake lane (`bot` or `graph`, mapped to the bot's
  OWN namespaces) and the waiting row's id. Every click re-reads that row and requires that it is
  still `queued`, that it belongs to the clicked conversation (Teams' verified envelope, not the
  card), and that the clicker sent it — or is a current organization admin the conversation admits.
  Because the row is the record, the buttons answer correctly after a restart.
- **Cancel request** marks exactly that row done; running work is untouched.
- **Steer conversation** moves the message to the front of its session's queue (the queued rows'
  contents rotate one place, so every other message keeps its order and identity —
  `prioritizeQueuedEvent` in `src/platforms/msteams/transport.js`) and aborts the session's running
  turn with the `STEERED` reason (`src/platforms/conversation-controls.js`); the interrupted answer
  reads "↪️ Interrupted to answer your newer message, which runs next in this session." The check,
  the reorder and the interrupt run with no await in between. A steer never interrupts another
  person's running work and never jumps another person's queued message: both answer that the
  message keeps its place, and the sender keeps both buttons. With nothing running in the session
  the message just moves to the front.
- A refusal is shown only to the clicker; a final answer (cancelled, steering, no longer queued)
  also replaces the shared card. When a queued message starts on its own its card reads "Your
  queued message has started" (process-local; after a restart the old card keeps its buttons and a
  click answers that the message is no longer waiting).
- Every answer is audited as `teams_queue_choice` (choice, outcome, requester, whether an admin
  answered). `/help` and the Teams operating manual describe the buttons.
- Engine-independent in mechanism (the steer aborts the turn's signal for Claude and Codex alike);
  live acceptance covers both. → TEST-PLAN: Teams queued-message Steer / Cancel.
## `claude` in an SSH session runs on the channel's own Claude license (2026-11-22)

An SSH session's `claude` was always the gateway's own Claude login. A channel **set to** a Claude
license an admin added — a second Claude sign-in, a custom server, an Anthropic API key, a
Bedrock/Vertex/Foundry route — therefore ran its terminal on a different account, and a different
bill, than its own turns.

- The session's Claude license is `sshClaudeLicense(meta)` (`src/gateway/ssh-session.js`): the
  license the channel is set to (its own, else the gateway default) when that is an **added Claude
  license the channel may use** (`selectableLicenses`) and its adapter can place it in a terminal
  (`terminalAccess`). Everything else is the gateway's own login, exactly as before: a channel on
  `claude`, a Codex channel, a shipped provider harness, a license that is switched off or not
  approved. Deliberately narrower than Codex's rule — a channel that merely *could* move to a
  license is not on it.
- An added license is placed by its adapter's `terminalAccess(target, { model })`
  (`src/engines/license-adapters.js`): the readiness check a turn makes, the license's directory
  in the channel's HOME (`~/.cg-licenses/<id>`) and the environment a turn gets
  (`claudeProviderEnv`, or `CLAUDE_CODE_OAUTH_TOKEN` for a sign-in) — whose credential is the
  channel's relay **placeholder** for that license, swapped by the egress proxy on the license's
  own hosts while the channel has live work. Nothing but a placeholder is accepted: without the
  egress proxy the license is refused with the reason. No login file is written for it and the
  gateway's own login is not resolved at all (`installSshClaudeWrapper` installs the wrapper
  alone), so such a channel no longer needs the gateway to be signed in to Claude.
- `claude-login.sh` in the developer's 0700 session directory (`renderClaudeLoginScript`), sourced
  by the `claude` wrapper after the session's secrets, applies it the way a turn's environment
  does: the names a turn on that license drops are dropped (`claudeProviderEnvStrip`, the one rule
  `applyProviderEnv` uses — the Anthropic key, token, endpoint and sign-in always; every
  `ANTHROPIC_*`, `AWS_*`, `CLAUDE_CODE_USE_*`, `CLOUD_ML_*` name and the Google credential names
  for a cloud route or a sign-in), `CLAUDE_CONFIG_DIR` becomes the license's directory whatever
  the shell carried, and the environment is set. A license whose list is its whole catalog starts
  on the channel's model when the license lists it, else its first (`--model`, before the
  developer's own arguments, which win).
- A license that cannot be placed — no egress proxy, a sign-in nobody signed in, a refused Vertex
  key — is never replaced by the gateway's login: the file drops the same names, points at the
  license's directory and prints `claude: <license> cannot run: …`, so `claude` is signed out
  there. A session whose tools could not be prepared keeps the file too (the wrapper's second
  branch), so it is still on the license. The channel moved back to the gateway's login loses the
  file at the next refresh.
- `prepareSshSession` returns `claude.license`; the `ssh_session_start` event records
  `claudeLicense` and, when it could not be placed, `claudeProblem`.
- Known and accepted: with no login file, Claude Code shows such a license as a token from the
  environment ("Claude API") and no plan, and may ask once whether to use an API key it finds in
  the environment. Unchanged: the gateway's own login and its access-only file for every other
  channel, the `claude` every channel container carries for tools (`nested-claude-login.js`, the
  gateway's own login — since 2026-11-23 only where the channel approves it, see the top section),
  the session's MCP tools and secrets, and no pool move in a terminal.

## `codex` in an SSH session runs on an API or cloud license (2026-11-22)

An SSH session's `codex` is the channel's selected Codex license (`sshCodexLicense`,
`src/gateway/ssh-session.js`). That held for sign-ins only: an API-key, cloud-provider or
custom-server license was refused by name ("cannot run on yet"), and a channel **set to** one got
the gateway's own ChatGPT sign-in in the terminal whenever the channel could also use it — a
different account, and a different bill, than the channel's own turns.

- The session's license is now the one the channel is set to (its own, else the gateway default)
  whenever that is a Codex license the channel may use, **whatever its kind**. A channel on Claude
  Code still gets a sign-in first and a license billed per use only when it is the only Codex
  license the channel may use (`primaryLicenseOf`'s order, as for `codex` typed in chat).
- An API/cloud license is placed by its adapter's `terminalRouting(target)`
  (`src/engines/license-adapters.js`): the readiness check a turn makes, the license's directory
  in the channel's HOME (`~/.cg-licenses/<id>`, with its marker), the `-c` provider overrides a
  turn passes (`codexProviderRouting`) and the provider's environment — whose credential is the
  channel's relay **placeholder** for that license (`containerLicenseApiCredential`), swapped by
  the egress proxy on the license's own hosts while the channel has live work. Nothing but a
  placeholder is accepted: without the egress proxy the license is refused with the reason, and
  the stored key is never written to a session file. A Vertex service-account key Google refuses
  is named before the session starts, as before a turn.
- `codex-login.sh` (`renderCodexLoginScript`) applies it the way a turn's environment does:
  `OPENAI_API_KEY`, `CODEX_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` and
  the provider's own SDK names (`AWS_*`; `GOOGLE_*`, `GCLOUD_*`, `CLOUDSDK_*`, `CLOUD_ML_*`) are
  dropped, then the routing and placeholder are set — only when `codex` runs in the license's own
  directory. A `CODEX_HOME` the developer typed names another license's directory and gets
  neither. A license that could not be placed still drops the names and prints why: `codex` there
  is signed out, never on a key from the developer's secrets.
- A license whose list is its whole catalog (`modelListClosed`: a custom server, a cloud route)
  starts on the channel's model when the license lists it, else the license's default, else its
  first listed model (`sshCodexModel`); OpenAI's own API and every sign-in keep the CLI's default.
  The developer's `-m` comes after and wins.
- Unchanged: a sign-in license's access-only relay file, the session's MCP tools and secrets, the
  rule that a session stays on its license (no pool move in a terminal), a direct start of the
  pinned CLI reading `~/.codex`, and `claude` in a session (the gateway's own Claude login, or
  the channel's added Claude license — the section above).

## An admin can set a channel's approved harnesses by asking (2026-11-22)

Which harnesses and licenses a channel may run on (`meta.approvedEngines`, Enterprise) could be
changed in two places only: the admin web UI's channel editor and Slack Settings → Agent. The
split of authority is: anyone allowed to talk in a channel picks the license, model and effort
among what the channel approves; only an organization admin decides what it approves. The second
half had no tool, so an admin working in chat, a schedule or the run API could not set it.

- `set_channel_approved_harnesses` (`src/mcp/tools/channel-admin.js`, control plane `authz:
  "admin"`, automatic — no approval card): `approved` is `"all"` (no restriction) or a list of
  `harness:claude` / `harness:codex` and single licenses, each by id or by name ("Team seat" or
  "Codex · Team seat"). A name that matches nothing changes nothing and answers with the entries
  that exist — an approved list decides which account pays, so nothing is guessed.
- It holds every rule the Settings control holds, through the same functions: the Enterprise
  entitlement (`assertApprovedEnginesUpdate`; without it an existing list is kept and cannot be
  widened), the rule that the list must keep the license the channel currently runs on
  (`assertChannelEngineApproved`, answered with a pointer to `/model`), and one
  `channel_meta_changed` audit row naming `approvedEngines`, the admin and source `mcp`. An
  identical list is not a change and writes no row.
- `get_channel_approved_harnesses` shows the channel's current list to anyone in it. For an admin
  it also lists every entry that can be approved with the value to pass; for everyone else it
  says only an organization admin can change the list (the gateway's full license inventory is
  not shown to non-admins).
- Typed `/harnesses [all | entry, entry…]` — the same read and write without the agent, on every
  surface: a Slack in-thread command (`@agent /harnesses …` in a channel), and the Teams / Google
  Chat text controls (`src/platforms/conversation-controls.js`, routed as controls by both
  transports). Bare `/harnesses` shows the list as stored now (admins also get the approvable
  entries); with entries it sets the list. Entries are separated by commas or new lines, so a
  license name may hold spaces; `all` (or `any`, `none`, `unrestricted`) clears the restriction.
  It answers without starting an engine. Authorization is the message author's CURRENT
  organization-admin role, checked for that message (`isAdmin` in Slack, `authorIsAdmin` in the
  platform ingest); the audit row's source is `slack-command` or `chat-command`.
- One implementation behind both: `src/gateway/approved-harnesses.js` (`approvedHarnessOptions`,
  name resolution, `setChannelApprovedHarnesses`, `runApprovedHarnessesCommand`), so the tool and
  the command cannot drift apart. The Slack, Teams and Google Chat help guides list the command.
- Unchanged: who may pick among the approved entries (`/model`, `/license`, `/effort` — everyone
  allowed to talk there), what the list is checked against (channel selection, pools, thread
  pins, saved sessions, per-run overrides, queued work, failover), and the Settings controls.

## `/resume` finds a session started under an added license (2026-11-22)

`/resume <command or id>` re-attaches an existing session to a thread
(`src/gateway/session-adopt.js`). It read two directories only: Claude Code's and Codex's own
state dirs. An added license keeps its transcripts in a directory of its own — its sign-in
directory on the host, `~/.cg-licenses/<license id>` in the channel's HOME volume — so a session
started under one was always "I can't find that session", including when the pasted line was the
very command `/resume` had printed for that thread.

- The lookup is now per **license**. For the harness the pasted text names (or, for a bare id,
  the thread's harness and then the other one) it asks, in order: the thread's own license, every
  license of that harness this conversation may run on (`selectableLicenses`: switched on,
  admitted by the channel's approved list, available here), and the harness's own sign-in.
  Licenses that share one directory are asked once.
- The thread is pinned to the license **whose directory held the session**, and the confirmation
  names it (`Codex · <license name>`). A thread already on that license keeps the further licenses
  it may move to.
- A license the conversation may not run on is never read, so `/resume` cannot pin a thread to a
  license the channel's approved list excludes or an administrator switched off.
- Unchanged: the same-channel rule (the transcript's own recorded folder must be this channel's
  work folder), one thread per session, the refusal in a `/clean` thread, and where a lookup reads
  (the gateway's own directories for an admin lane, the HOME volume when the host can read it,
  otherwise the container through the read-only `inspectState`). A session that is nowhere now
  also says the search covered every license the conversation can use.
- `/resume` with no argument (`resumeCommandReply`, `src/slack/footer.js`): a thread on a license
  whose credential stays with the gateway — a Claude sign-in license in a container, any keyed
  license — has no terminal form, and the answer used to offer the shell line that only prints
  that refusal as "open this in a terminal", with no session id anywhere. It now says the session
  cannot be opened in a terminal, names the license and gives the id with the way to carry it:
  `/clear` here, `/resume <id>` in another thread of this channel.
- Limits: a container lookup costs one read-only exec per license that has to be asked, so a miss
  in a channel with many licenses takes a little longer. Channel Settings → Resume Session still
  shows the refusing line for such a license.

## The login watch covers added sign-in licenses (2026-11-22)

The hourly login watch (`src/gateway/login-watch.js`) reported only the gateway's own Claude
login. A sign-in license an administrator added — another Claude account, another ChatGPT seat,
each signed in on the host in its own directory — lapses the same way and nothing said so: a
selection quietly moved on to its next license, and a conversation whose only license it was
failed turn after turn until somebody opened Settings → Licenses.

- Every tick now also reads each added sign-in license that is switched on
  (`licenseLoginWatchTick`): `licenseStatusFor` for whether it is signed in, plus — new on a
  Claude sign-in license's status — `expiresAt`, when that sign-in lapses. A license is **missing**
  (not signed in, or lapsed) or **expiring** (a Claude sign-in inside the same three-day window as
  the gateway's own login).
- Every admin gets one direct message listing all licenses in trouble, the newly reported ones
  first, each with its `Harness · name`, its state and the host command that signs it in again
  (`licenseLoginCommand`). Names, dates and commands only — never token material.
- Told **once per license per problem**, not once a day: the `_meta` row `license_login_alerts`
  holds `{ license id: class }`. Expiring → missing is a new problem; a license that recovers, is
  switched off or is deleted leaves the row, so its next lapse is reported again. A message nobody
  received (Slack down, no admins) stays due; a license whose check itself failed keeps what was
  already said. The log line `[license-login] WARNING: …` is written on every tick.
- A license added within the last hour is not reported as missing: its administrator is about to
  sign it in.
- Limits, by design: a ChatGPT sign-in file carries no expiry, so a Codex license is only ever
  reported once its file no longer holds a sign-in — a seat revoked on OpenAI's side is found by
  the turn that hits it. Licenses with a key (API, cloud, custom server) have no sign-in and are
  not watched. The shipped extra sign-ins (Codex's own, Codex EU, Claude Extra) are unchanged:
  their state is on the admin health page.

## The run API refuses a model its license cannot serve (2026-11-22)

`POST /api/runs` takes a `model` beside `harness`. A model the license could not serve — a GPT
model with `harness: "claude"`, a Claude model on a custom server that lists two of its own, any
model of the other harness with no `harness` at all — was dropped at spawn by the same gate that
drops a stale stored value, and the run answered on the license's default model. The caller got a
successful job from a model it had not asked for, with nothing saying so.

- Admission (`startClaimedRun`, `src/gateway/api-runs.js`) now answers 400 before a job, a kickoff
  message or an in-flight slot exists, whenever the license is known there: a named `harness`, or
  an unkeyed run on the conversation's own license. The sentence is one shared fact
  (`unservedModelReason`, `src/engines/registry.js`): it names the license and, for a license whose
  list is its whole catalog (a custom server's listed models), what it serves; then which field
  picks the license.
- A reused conversation (`conversationKey` without `harness`) only learns its license once the
  thread queue is held, so that case is checked where the run resolves its model
  (`src/gateway/run.js`, origin `api_foreground` only): the job fails with the same sentence, in
  the job, the webhook and the thread, and no engine starts.
- Unchanged: a model the license serves; an omitted `model`; `licenses` (a pool license that cannot
  serve the model is still skipped, and the pool is never searched for one that can serve a model
  the named license cannot); every stored value — a thread, channel or gateway model of the other
  harness is still dropped silently, because nobody is waiting on that request to be told.

## A health check starts each CLI once (2026-11-22)

Every engine id is a license of one of two harnesses, and every license's health check began with
its harness's `--version`. `GET /api/health` (which the admin page polls) and the boot check ask
every registered license at once, so a gateway with twenty added Codex licenses started twenty-odd
`codex --version` processes per poll, in parallel — slow, and a visible burst against a container
host's process budget.

- `engineHealth` (`src/engines/registry.js`) hands every adapter one shared `cliProbes` map for the
  check, and `commandHealth` (`src/engines/contract.js`) starts a CLI only when the map has no
  answer for it yet. A check over any number of licenses starts each CLI once (today: `claude`,
  `codex` and, where registered, `qwen`).
- Unchanged: every license still reports its own verdict — the version its harness reported plus
  its own sign-in state, which is a file read, not a process. Nothing is cached ACROSS checks: an
  update replaces the binary under a running daemon, so the next check asks again. A caller that
  passes no map (a single adapter's `health()`) probes as before.

## An SSH session's `codex` is the channel's selected Codex license (2026-11-21)

A chat turn runs on a license: its container run is pointed at that license's own directory and
handed that license's own relayed sign-in. An SSH session's `codex` did neither reliably, so a
developer's terminal could be on a different ChatGPT account than the channel they were sitting in.

- **Cause.** A container's `CODEX_HOME` is a create-time fact — the license the channel ran on
  when its container was first created — and changing a channel's license never recreates the
  container. A session inherited that variable while the selected license's sign-in was written to
  the license's own directory, so `codex` read one directory and the sign-in sat in another;
  typically it found the gateway's own sign-in a previous turn had left in `~/.codex`. A channel
  with no engine of its own that follows a gateway-default license, and a Claude channel whose
  Approved harnesses admit a single Codex license, were treated as "the gateway's own sign-in". A
  refresh after a license change reused the directory resolved when the developer connected. On a
  Codex API-key license the gateway's own ChatGPT sign-in was written into that license's
  directory.
- **Which license.** `sshCodexLicense` (`src/gateway/ssh-session.js`): the license the channel is
  set to — its own engine, else the gateway default — when it is a Codex license the channel may
  use (registered, switched on, admitted by Approved harnesses, available in this conversation;
  since 2026-11-22 of any kind, see the section at the top); otherwise the channel's Codex sign-in
  (the gateway's own when admitted, else the first admitted sign-in license); otherwise none. The license's target is built by the same function a turn
  uses to move between licenses (`engineRuntimeTarget`, `src/gateway/engine-target.js`), from the
  container's shared Codex home every time.
- **Where `codex` runs.** A per-developer `codex-login.sh` beside the session files names the
  license's directory as `CODEX_HOME`, adds the file credential store for a dedicated sign-in and
  unsets the OpenAI names a turn strips (`codexLoginEnvStrip`, one list for both). The `codex`
  wrapper sources it on its own — after the developer's secrets, and whether or not the session's
  tools were prepared — and a session's environment no longer carries `CODEX_HOME`, so one that is
  set was typed by the developer (the footer's Resume command) and wins.
- **Not signed in is said, never papered over.** A license that is not signed in on the host, a
  dedicated sign-in or an API-key / cloud-provider license without the egress proxy leave `codex`
  signed out in the selected license's directory, and a channel
  that may use no Codex license has none to name; the wrapper prints the reason before the CLI starts, the session
  result carries `codex.license` and `codex.reason`, and the `ssh_session_start` event records
  `codexLicense` / `codexProblem`. No other account's sign-in stands in.
- Not changed: Claude over SSH, the session's tools and secrets, what a session may reach, and the
  gateway's own Codex sign-in in a channel that uses it (same directory, same relay file). The
  session stays on the selected license — no pool move. Known limits: a sign-in file a channel
  used earlier stays in its HOME volume until it expires, so a program that starts the pinned CLI
  directly (bypassing the wrapper) or a channel that may use no Codex license reads `~/.codex`.

→ TEST-PLAN: An SSH session's `codex` is the channel's selected Codex license.

## A harness picked by name brings its other sign-ins; `codex eu` names the EU license (2026-11-21)

A typed `codex` in a conversation that runs on Claude Code used to pin Codex's default sign-in and
nothing else, so a usage limit on that one account ended the turn while another approved Codex
sign-in sat idle. The person named a harness, not one account of it.

- **A harness pick that nothing follows with a license question carries the harness's other
  sign-ins.** That is: the `claude` / `codex` word at the start of a Slack message (and "use
  codex", "switch to claude" near the start), a model shortcut and `/fork :shortcut` whose target
  is a harness's own sign-in, the "switch" button of the harness-switch card, and a typed
  `/model <harness>` in Microsoft Teams and Google Chat. The pick stores the harness's own license
  plus an ordered pool of its other **subscription sign-ins** usable in that conversation
  (switched on, admitted by the channel's Approved harnesses, available there): the shipped ones
  and every added ChatGPT or Claude sign-in. When the first cannot answer (usage limit, credential
  failure, outage) the turn moves to the next on the same harness, with the existing note at the
  top of the answer naming the license that answered; a license that is not signed in or cannot
  serve a picked model is stepped over as before. The pick's confirmation names the order:
  "Codex · Default sign-in, then Work ChatGPT, Second seat".
- **A license billed per use is never implied.** API keys, cloud-provider routes, custom servers,
  a channel's own Codex account and the Qwen licenses are licenses of a harness too — a typed
  `claude` must not be answered by another provider's models or a metered key nobody chose. They
  are reached by naming the license, or by choosing it or "Any license" in a picker. For the same
  reason the implied pool is a list, never "Any license": a license added later joins it at the
  next pick, not silently.
- **Everything somebody chose keeps applying.** A conversation whose own default is already on
  that harness keeps its stored license and pool, an empty pool included. A thread already pinned
  to a usable license of that harness keeps its pin. A typed license id, a shortcut on any license
  other than a harness's own sign-in, and a license chosen in a picker name that license alone —
  a license picked for where its data is processed is never traded for another account. Surfaces
  that ask which license (the `/model` wizard, the Settings pickers, the Teams model card) are
  unchanged, and so are channel and gateway defaults. Threads pinned before this change keep the
  pool they stored.
- **A shipped license is also picked by its name.** `codex eu` (any case, spaces or tabs for the
  hyphen) at the start of a message picks the `codex-eu` license, as `codex-eu` always did — but
  only while that license is switched on; where it is off, "codex eu rules …" stays the word
  `codex` and a task beginning "eu". The rule is general and narrow: a shipped hyphenated id whose
  display name is the id written with a space. `codex channel …` therefore stays the harness word
  plus a task, and an added license's opaque id is never something to say. Where Codex EU is on, a
  task that really begins with the word "eu" after `codex` needs a separator the id does not
  have (`codex: eu rules …`).
- Not changed: failover order after the selection is exhausted (cross-harness, unpinned
  conversations only), the Approved harnesses check on every pick, and who may pick.

→ TEST-PLAN: A harness picked by name brings its other sign-ins; `codex eu` names the EU license.

## Everyone in a channel may change its runtime; only admins set the allow list (2026-11-21)

Two rules, and nothing else decides who may change a conversation's harness, license, model or
effort:

- **Everyone who may talk in a conversation may change its runtime.** Administrators, approved
  members and guests holding the channel's grant alike may use `/model`, `/license`, `/effort`,
  the `claude` / `codex` word, a typed license id, model shortcuts, `/fork :shortcut`, the `/model`
  wizard (for one thread or as the channel's default) and the runtime pickers, thread pins and
  thread reset on the Settings Agent page — in Slack, Microsoft Teams and Google Chat. Someone who
  may not talk in the conversation is still refused before any of these is read.
- **Only organization administrators define what may be picked.** A channel's *Approved harnesses*
  (all, whole harnesses or single licenses; an Enterprise control) is changed in the admin UI or by
  an administrator on the Slack Settings Agent page; a member sees neither the control nor a way to
  submit it. Every pick is checked against that list where it is written, so a pick outside it is
  answered ("Codex is not approved for this conversation. Approved here: …") and changes nothing — a
  button left on an older wizard card included, which used to answer "check the gateway logs".
  The Settings Agent page's channel-default harness dropdown does not offer "Inherited default
  (…)" while the list leaves that inherited harness out and another harness is stored, because
  clearing the default would be refused on save.
  The store refuses that clear from every surface, so Teams Settings leaves the inherited
  Harness choice out and the `/model` wizard leaves out channel-scope "Use defaults" in the same
  case, and the admin bulk runtime reset keeps such a channel's harness (clearing only its model
  and effort). A channel already without a default on an unapproved inherited harness still saves
  other settings; its turns stay refused until an approved harness is picked.
- **The gateway setting "Who can change the model/runtime in channels" is removed**
  (`modelChangeAccess`, its Settings card "Runtime changes", `canChangeChannelRuntime`). It
  defaulted to "Org admins only", which refused members `/model`, the shortcuts and the Settings
  pickers in every channel while the harness word and a license id stayed open to them. A value
  an earlier release stored is ignored; an installation that kept "Org admins only" and wants a
  channel's runtime fixed narrows that channel's Approved harnesses instead. There is no
  per-channel model list: the models a person can pick are the chosen license's.
- Not changed: the allow list's own rules (`src/gateway/channel-engines.js`), the switched-on
  check for harnesses, a pinned thread never being answered by another harness, and
  `--dangerously-skip-permissions` being an administrator's in an Admin-mode channel only —
  changing the model grants no tool permission.

→ TEST-PLAN: Everyone in a channel may change its runtime; only admins set the allow list.

## A license or model pick outside the channel's allow list is answered (2026-11-21)

The rule: anyone who may talk in a conversation may pick the license and model for a thread, and
what bounds the pick is the conversation's allow list (Approved harnesses: whole harnesses and
single licenses, `src/gateway/channel-engines.js`). The license pickers and the `claude` / `codex`
word already offered and resolved only approved licenses. What was missing is the answer when a
pick names something outside the list.

- **Slack used to drop such a pick without a word.** A license id typed as a directive
  (`codex-lic-… do X`), a harness word with no approved license (`codex do X` in a Claude-only
  channel), a model shortcut whose license is not approved, and the "switch" button of the
  harness-switch card all reached the thread-pin write, which refuses the id; the refusal was only
  logged, so the person saw nothing and their task never ran. Each now replies in the thread, for
  example "Second seat is not approved for this conversation. Approved here: Claude Code (any
  license), Work ChatGPT. Pick one of those, or ask an Enterprise administrator to change Approved
  harnesses in the channel settings." (`channelEngineRefusal`), pins nothing — a shortcut's model
  and effort included — and does not run the message on another license.
- **`/fork :shortcut …` onto a license outside the list** posted the new thread's root message and
  then failed, leaving an empty fork thread. It is now refused with the same reply in the source
  thread before any child thread exists. A fork of a thread whose own license has since left the
  list is refused the same way.
- A pick the stored list refuses at the write itself (the list changed between the check and the
  pin) is answered too, after re-checking that the author may talk in the conversation.
- Teams and Google Chat already answered a refused `/model` / `/license` pick; unchanged.
- Who may use `/model`, `/license`, `/effort`, model shortcuts and the Settings runtime controls
  was a separate gateway setting when this shipped; it has since been removed (section above), so
  the allow list is the only bound for every participant. There is no per-channel model list: the
  models a person can pick are the chosen license's.

→ TEST-PLAN: A license or model pick outside the channel's allow list is answered.

## Engine licenses: review fixes (2026-11-21)

A review of the two-harness / many-licenses implementation. Nothing is added; these are the cases
where a license did not behave like the harness's own sign-in.

- **A deleted license no longer strands what used it.** An added license's id is unregistered the
  moment it is deleted. A thread whose live session it minted was refused on every turn as "not an
  approved harness", and a channel whose default or pool still named it made the settings surfaces
  throw (the Slack settings modal, an approved-harness edit). Now a session stamp naming a deleted
  license reads like a retired engine's (`isGoneEngine` in `src/gateway/sessions.js`): the thread
  has history but no live session, so its next turn starts fresh on the conversation's current
  selection with the transcript replayed. `effectiveMeta` drops a stored `engine`/`licensePool`
  that names one, `coherentLicensePool` keeps only registered ids, and the reply footer offers no
  resume command for a session whose license is gone. The only license that is switched on cannot
  be deleted (409), for added licenses as for shipped ones.
- **A custom server's own model names are accepted.** `glm-4.6` or `llama3.1:70b` does not look
  like a Claude or GPT model and was refused by the family-shape gate. A model a license LISTS is
  now admitted for that license (`isLicenseListedModel` in `src/engines/registry.js`) at the
  gateway default, the per-license default, the model shortcuts, a channel or DM save and the
  `/model` wizard.
- **A license with its own list has a closed catalog** (`modelListClosed` in the UI manifest;
  every provider license except a key on the vendor's own API with an empty list). Pickers drop a
  saved model the license does not list, editing the list clears a default model or effort it no
  longer contains, and a channel save refuses a NEW model its license cannot serve (400) while a
  stale stored one is dropped when the license changes. More than 40 listed models is refused with
  the count instead of being cut silently.
- **Claude Code on a custom server asks for models that server has.** Claude Code resolves its
  `opus` / `sonnet` / `haiku` aliases itself (subagents, the small fast model). The license now
  pins each alias to a listed model whose name contains it, else to the turn's model, else to the
  first listed model (`ANTHROPIC_DEFAULT_*_MODEL`); a key on Anthropic's own API gets none. With no
  list and no chosen model the run passes no `--model` and the CLI's own default answers.
- **License cost is the turn's cost.** Claude Code reports a session-cumulative cost. An added
  Claude sign-in or Anthropic-API license recorded that cumulative on every resumed turn; it now
  records the delta like the default sign-in (the snapshot is keyed by session id). License spend
  counts toward its harness in the dashboard's Claude/Codex split. A Codex license whose server is
  not OpenAI's records tokens and no dollar figure rather than OpenAI's price.
- **A pinned harness is not traded when it is switched off.** A thread or run pinned by hand to a
  harness that is disabled, with no other license of that harness usable in the conversation, is
  answered with "<license> is disabled in gateway Settings and no other <Harness> license can run
  here…" instead of by the other harness. Channel and gateway defaults still move. A pool is
  applied only to the harness it was chosen for.
- **Naming the harness a thread is already on keeps its license.** `claude …` / `codex …` in
  Slack, or `/model <harness>` on Teams and Google Chat, used to reset a thread pinned to an added
  license back to the harness's default sign-in.
- **The background memory reviewer follows the conversation's Claude sign-in.** When the gateway's
  own Claude login is not approved or not usable in a conversation, the reviewer runs on the first
  added Claude SIGN-IN license that is (`reviewLicenseCandidates`, the adapter's `claudeRunAccess`);
  its usage is recorded under that license. It never runs on a custom-server or cloud license, and
  a conversation with no usable Claude sign-in still skips the review.
- **Verification says what happened.** HTTP 403 from a custom server's model list is reported as
  unverified ("the server refused its model list") rather than a rejected key; a 404 names the
  address as the likely cause. Moving a license's endpoint to another host requires its key again,
  because the stored key is only ever sent to the host it was entered for.
- **Settings page.** Verifying a license reports the settings version it produced, so a page with
  unsaved edits is not refused by its own Verify button; a genuinely stale page gets the 409
  before its values are validated, not a misleading field error. The per-license default-model
  select follows the model list as it is typed.
- Recovery after a dead run recognises every Claude Code license, not only the default sign-in.
- Not changed: cost rows recorded before this change are not repaired; the `claude` / `codex`
  directive is still not subject to the channel's runtime-change policy; an interactive SSH
  session signs in with the gateway's own login whatever license the channel uses; `/resume`
  adopts only default-sign-in sessions; the login watch reports only the default Claude login.

→ TEST-PLAN: Engine licenses: review fixes.

## Removing shipped licenses and renaming the default sign-in (2026-11-20)

Every engine license except a harness's own sign-in can now be removed in Settings → Engine
licenses, the ones ChannelGate ships with included, and the harness's own sign-in can be renamed.

- **Remove on every shipped license but the two sign-ins.** *Qwen (Claude Code)*, *Qwen EU (Claude
  Code)*, *Codex EU*, *Claude Extra* and *Codex (channel account)* each carry a **Remove** button,
  like an added license. `claude` and `codex` — "Default sign-in", what every selection falls back
  to — have **Rename** instead and are never removable (`isDefaultLicense` /
  `isRemovableBuiltinLicense` in `src/engines/registry.js`).
- **What removal does** (`removeBuiltinLicense` in `src/config/engine-licenses.js`,
  `DELETE /api/engine-licenses/<id>`): the license is switched off for good, disappears from the
  license list, every harness/license picker (admin UI, Slack, Teams, Google Chat), the lock's
  options, its Settings card (the Qwen provider card, the terminal-setup card) and `/api/settings`,
  and **its own credential is deleted** — the Qwen key and endpoint, or the dedicated sign-in
  directory of Codex EU / Claude Extra (`ownCredential`, a new optional adapter fact, so no code
  names an engine). *Codex (channel account)* stores nothing of its own; sign-ins channels made
  for themselves are kept. The gateway default that named it moves to the harness's own sign-in,
  and channels and threads that selected it fall back to their defaults exactly as for a license
  that is switched off. The confirmation says which of these applies before anything is deleted.
- **The id stays registered.** Sessions, usage rows, thread pins and approved-harness lists that
  name the license keep reading; a lock that names only a removed license still approves nothing
  else. "Removed" is stored as `removedLicenses` in `settings.json` and pushed to the registry
  (`src/engines/license-state.js`); a removed id is disabled in `isEngineEnabled` whatever the
  enable map says, and a settings save from a page loaded before the removal can neither switch it
  on nor store a key for it.
- **Restore.** Removed licenses are listed per harness under the list ("Removed: … Restore",
  `POST /api/engine-licenses/<id>/restore`). A restored license is listed again as on a fresh
  install: an opt-in license comes back switched off and without a credential; *Codex (channel
  account)* follows the Codex switch again.
- **Refusals.** A harness's own sign-in (400); a license that is already removed (409); the only
  license that is switched on (409 — switch another one on first, otherwise the read-time rescue
  would re-enable a default harness unasked).
- **Rename the default sign-in** (`renameBuiltinLicense`, `PUT /api/engine-licenses/claude|codex`
  with `{label}`; stored as `licenseNames`). The name replaces "Default sign-in" wherever a license
  is named — the license list, every picker on every surface, the lock list, and one-control
  engine choices, which read "Claude Code · <name>". It is at most 60 characters, unique among all
  licenses (added ones, the other shipped ones and their engine labels), and blank — or "Default
  sign-in" typed back — restores the default; "Default sign-in" itself cannot be taken by another
  license. Usage rows and audit keep the engine label.
- **Rename any other shipped license** (same call, any built-in id — *Codex (channel account)*,
  *Codex EU*, *Claude Extra*, the Qwen licenses). Every shipped row has **Rename**, beside
  **Remove** where it is removable. The stored name replaces the shipped label in the license
  list, every picker, the lock list, `engineLabel()` and the Subscriptions page; blank — or the
  shipped label typed back — restores it, the shipped label stays reserved for that license, and
  a removed license is restored before it is renamed (409). *Codex (channel account)* is the
  license under which a channel runs Codex on the ChatGPT account that channel signed in for
  itself (channel settings → Runtime) instead of the gateway's own Codex sign-in; its row says so
  on hover.
- **Copy command on the status line.** When a switched-on sign-in license is not signed in, the
  line under its row quotes the host command inside a sentence; a **Copy command** button on that
  line copies exactly the command (the same one the Sign in panel shows).
- Rename, remove and restore are audited (`engine_license_changed`, `engine_license_removed` with
  `kind: "builtin"`, `engine_license_restored`), by name only.
- Not included: removing a harness's own sign-in (switch it off instead); renaming the other
  shipped licenses; an undo that brings a deleted key or sign-in back.

→ TEST-PLAN: Removing shipped licenses and renaming the default sign-in.

## Provider licenses and the Engine licenses settings section (2026-11-20)

An engine license can now be an account at a model PROVIDER, for either harness, and all licenses
are managed in their own Settings section. "License" is the engine license throughout; the
ChannelGate product license (Settings → License, `src/ee/`) is untouched.

- **Eight provider kinds beside the two sign-in kinds** (`LICENSE_KINDS` in
  `src/engines/license-state.js`; ids `<kind>-<8 hex>`). For Claude Code: **API key or custom
  server** (`claude-api`, the Anthropic API or any server speaking the Anthropic Messages API),
  **Amazon Bedrock** (`claude-aws`), **Google Vertex AI** (`claude-gcp`) and **Microsoft Azure**
  (`claude-azure`, Claude in Foundry). For Codex: **API key or custom server** (`codex-api`, the
  OpenAI API or any server speaking the OpenAI Responses API), **Amazon Bedrock** (`codex-aws`,
  Codex's own Bedrock provider), **Google Vertex AI** (`codex-gcp`, Codex's own Vertex provider)
  and **Microsoft Azure** (`codex-azure`, Azure OpenAI). Types: API, Business, Enterprise.
- **Each kind declares what it needs, once.** The fields a kind asks for, the ways its key may be
  sent, the request header the egress proxy may swap it into, its default server and whether its
  model list may stay empty are facts on the kind. The store (`src/config/engine-licenses.js`),
  the admin form, the relay rule (`relayRuleFor` in `src/gateway/egress/catalog-rules.js`) and
  both runners read them from there — there is no per-provider branch outside
  `license-adapters.js`. A custom server needs an `https://` address, a key and the model ids it
  serves (the list may stay empty only for `api.anthropic.com` / `api.openai.com`); Bedrock a
  region and a **Bedrock API key**; Vertex a project id (taken from the key file when blank), a
  location and a **service-account key file**; Azure the resource endpoint, the key, how it is
  sent (`x-api-key`/bearer for Foundry, `api-key`/bearer for Azure OpenAI) and, for Codex, an
  optional `api-version` and the deployment names.
- **"A server and a token" is the whole setup only for a compatible server.** Claude Code speaks
  the Anthropic Messages API and Codex the OpenAI Responses API; Codex has no chat-completions
  mode, so a chat-completions-only server cannot be a Codex license. Bedrock takes a Bedrock API
  key and not AWS access keys, roles or SSO: those sign each request, and a placeholder cannot be
  substituted into a request after it was signed.
- **No provider credential enters a container.** A run receives the channel's placeholder for the
  license (`containerLicenseApiCredential` in `src/gateway/egress/grants.js`); the egress proxy
  swaps it for the stored key only on that license's hosts and only in the header its kind
  declares. A Vertex license's key file stays in the daemon, which signs an assertion for Google's
  FIXED token endpoint (never the `token_uri` inside the uploaded file), caches the access token
  per key and hands the proxy the current one (`src/gateway/vertex-token.js`); the container
  holds neither the file nor a token. Outside the egress proxy (legacy bridge mode) a provider
  license refuses to run. A direct-host `/sudo` turn receives the real value — a Vertex token
  with at least 50 minutes left, which a longer single host turn can outlive. Keys and key files
  are write-only: listings return `hasApiKey` + last four, or `hasServiceAccount` + the account's
  address; there is no reveal path, and the audit rows name only THAT a credential changed.
- **Routing is per run and cannot be redirected by a channel.** Claude Code gets the route's own
  switches (`CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY` with their region, project and
  endpoint pins) and, on a cloud route, every inherited or channel-stored `ANTHROPIC_*`, `AWS_*`,
  Vertex and Foundry variable is removed from that process first. Codex gets `-c
  model_providers.*` overrides, reads its credential from one gateway-owned environment name
  applied after the channel's secrets, and runs in the license's own `CODEX_HOME` so its session
  rollouts stay apart from every other license's.
- **Verification says what was actually proven.** A license with a key is checked against its
  server's model list when added, when its credential, server, region or key scheme changes, and
  on demand: accepted → ready; 401/403 → not ready; no model list (or a Bedrock key whose policy
  forbids listing) → ready and marked "verified by the first turn that uses it". A Vertex license
  is proven by Google accepting the key file; model access in the project is confirmed by the
  first turn.
- **Cost stays honest.** A dollar figure is recorded only on the vendor's own API (Anthropic's
  reported cost; the Codex estimate for `api.openai.com`). Every other server and every cloud
  route records tokens and no dollar amount — the harness's price table is not that provider's
  bill.
- **Settings → Engine licenses** is a section of its own (`#set-engine-licenses`, right after Agent
  defaults; the product license keeps its own License section): the license manager with "Claude Code licenses" /
  "Codex licenses", an **Add license** button per harness, and a "What each kind needs" card.
  The add/edit form is drawn from the catalog the API returns — choosing a kind shows exactly
  that kind's fields, with its own labels, examples and hints — and after saving, each license
  shows its status with **Sign in** (a device code for Codex, the host command for Claude),
  **Verify**, **Edit** and **Remove**. Agent defaults → Engine & runtime keeps the default
  harness/license/model/effort pickers and links to the new section.
- Not included: AWS SigV4 credentials (access keys, roles, SSO) for an added Bedrock license —
  the built-in Claude Extra license keeps its terminal setup; workload identity or a personal
  `gcloud` login for Vertex; chat-completions-only servers for Codex; usage windows for provider
  licenses; a dollar cost for cloud routes; live acceptance against real Bedrock, Vertex and
  Azure accounts, which this deployment does not hold (see TEST-PLAN — the CLI behavior was
  established against local mock servers).

→ TEST-PLAN: Provider licenses.

## Engine licenses: two harnesses, any number of licenses (2026-11-19)

There are two HARNESSES — Claude Code and Codex. Everything else that was presented as a harness
of its own (Codex EU, a channel's own Codex account, Qwen, Bedrock) is a LICENSE of one of them:
a credential plus the server it talks to. An administrator adds as many licenses as the
organization holds, and a conversation picks **harness → license → model → effort**. This is the
engine license, not the ChannelGate product license key (`src/ee/`, Settings → License), which is
unchanged.

- **Every engine id is a license of one harness** (`harnessOf`, `licensesOfHarness`,
  `licenseLabel` in `src/engines/registry.js`; the facts in `src/engines/license-state.js`). The
  built-in licenses are each harness's own sign-in (`claude`, `codex`, shown as "Default sign-in")
  and the ones earlier releases shipped as harnesses (`claude-bedrock`, `qwen`, `qwen-eu`,
  `codex-eu`, `codex-channel`). Sessions, usage rows, thread pins and approved-harness policies
  keep naming a license by the same stable id, so no stored data changes and there is no
  migration.
- **Administrators add licenses** (Settings, and `/api/engine-licenses`; `src/config/engine-licenses.js`,
  `src/web/routes/licenses.js`), up to 200. The kinds are a **ChatGPT sign-in** for Codex
  (`codex-lic-<8 hex>`), a **Claude sign-in** for Claude Code (`claude-lic-<8 hex>`) and the
  provider kinds — first an **API key** for the Anthropic API or an Anthropic-compatible endpoint
  (`claude-api-<8 hex>`; https endpoint, `x-api-key` or bearer, the model ids it serves), since
  2026-11-20 seven more (see *Provider licenses* above). Each is a
  live engine adapter (`src/engines/license-adapters.js`) registered the moment it is saved — no
  restart — with its own sessions, usage rows, default model and effort, and on/off switch. A
  license name is unique across built-in and added licenses.
- **A license has a type and is verified.** Types are subscription, business, enterprise,
  education and API (each kind allows the ones that make sense for it). A sign-in license's
  declared type is compared with the plan the sign-in itself reports: a match is shown as
  verified, a plan the gateway cannot map is shown as unverified, and a MISMATCH makes the
  license not ready — it cannot be selected for a run until the right account is signed in or the
  type is corrected. An API license is checked against its endpoint when it is added, again on
  demand, and whenever its key or endpoint changes the stored verdict is dropped.
- **Sign-ins stay on the gateway host.** Each sign-in license keeps its login in its own 0700
  directory under `engine-state/licenses/<id>`, never mounted into a container. A Codex license
  signs in from the admin UI with a device code; a Claude license with the host command the UI
  shows. Behind the egress proxy a container holds one placeholder per license, named after the
  license id, swapped only on that license's own hosts — two licenses of one harness can never
  receive each other's credential. An API license's key is write-only: the API returns
  `hasApiKey` and the last four characters, and a blank key on an edit keeps the stored one.
- **A selection is a license plus, optionally, more licenses of the same harness**
  (`src/gateway/license-pool.js`). The first license is the `engine` field every level already
  stores; beside it sits a pool: nothing, **Any license** (every license of the harness the
  conversation may use, including ones added later) or an ordered list. At run time an empty pool
  means **Any license**: a turn moves through every license of its harness that is switched on,
  approved for the channel and available in it, unless the selection names an explicit list. It exists on the gateway
  default (`engine` + `enginePool`), a channel or DM (`engine` + `licensePool`), a thread pin and
  a run-API call (`harness` + `licenses`). A pool never crosses harnesses; writers refuse one that
  does.
- **The license step appears only when there is a choice.** Every surface builds its picker from
  one shape (`licensePicker`): with a single usable license for the chosen harness — the state of
  every install that has added none — no license control is rendered and the harness alone is the
  choice. With several, the picker shows **License** ("Any license" or one license) and, for a
  specific license, **If it fails, also use**. A license is usable in a conversation when it is
  switched on, admitted by the channel's lock, and available there (a channel's own Codex account
  only in that channel).
- **Failover walks the selection first.** When the license a turn runs on cannot answer (usage
  limit, credential failure, provider outage — the same replay-safe classes cross-harness
  failover uses), the turn moves to the next license of its selection automatically, on the same
  harness, with a note at the top of the answer. That applies to a pinned thread too: the person
  chose every license in the pool, and the harness does not change. A license that cannot serve a
  model somebody picked is skipped rather than answered by another model, and a license that is
  not signed in is stepped over. Only after the selection is exhausted does the existing
  cross-harness failover apply — unpinned conversations only, under the same *failover* setting
  and ask-before-switching mode, and never to a harness the channel has not approved. Crossing
  harnesses also goes license by license: the other harness's own sign-in first, then each of its
  other licenses usable in the conversation, a license known to be limited tried last. A turn that
  fails after trying several licenses names them.
- **A channel is locked to licenses or to whole harnesses.** The Enterprise *Approved harnesses*
  policy (`meta.approvedEngines`, `src/gateway/channel-engines.js`) accepts a license id or
  `harness:claude` / `harness:codex`. A whole-harness entry admits every license of that harness,
  including ones added afterwards. A policy naming a removed license keeps its other entries, and
  one that names only removed licenses stays closed rather than opening the channel.
- **Removing a license leaves no dead ends.** Its switch, defaults and sign-in directory are
  removed and the gateway default moves off it; a channel, thread pin or pool that still names it
  ignores it on read and runs on what remains — the gateway default when nothing does.
- **A pinned thread resumes on the license that holds its session.** When a thread pinned to a
  license moved to another license of its selection (the first one hit its usage limit or lost
  its sign-in), that license owns the thread's native session. The next turn continues on it and
  resumes that session instead of starting fresh with the chat transcript replayed; the
  selection's first license joins the walk again if the session's license cannot answer. The
  harness is never traded, and a model somebody pinned that the session's license cannot serve
  keeps the turn on the pinned license (`src/gateway/selection-session.ts`). Only a recorded MOVE
  counts: the move is stored with the pin it happened under (`thread_overrides` kind
  `selection_move`) and every pin write that changes the license or its alternatives clears it, so
  a person's re-pick (`/model`, a harness or model shortcut, the Teams/Google Chat settings, a
  per-run override naming another license) always starts on the license they picked. A selection
  of "any license" puts its first license back ahead of the others in registry order.
- **Every surface asks the same steps.** Admin web: Settings → *Engine licenses* (its own
  section since 2026-11-20) lists each license under "Claude Code licenses" / "Codex licenses" with its
  type and status, and adds, edits, verifies, signs in and removes the added ones
  (`public/admin-licenses.js`); a Codex license signs in from the browser with a device code, a
  Claude sign-in license shows the host command to run. The gateway default, a channel and a DM
  pick Harness → License → *If it fails, also use* → Model → Effort, and the channel lock offers
  "<Harness> — any license" and each license. Slack: the same rows in the Settings modal for
  the channel and the thread, a license card in the `/model` wizard, and forks that copy the
  source thread's selection (`src/slack/license-controls.js`). Teams and Google Chat: the
  settings cards, `/model <harness>`, and a typed `/license` (`any`, one or several names in
  order, `default`) (`src/platforms/license-choice.js`). The run API takes `harness` +
  `licenses`.
- Not included: usage windows for added Claude sign-in licenses; mapping a picked model alias onto an API license's
  own model ids (that license is skipped for the turn); a browser sign-in for Claude sign-in
  licenses (a host terminal command); a license pool on the channel and DM templates (they
  store one license); license-aware model shortcuts and connector-catalog engine lists (still
  one flat list of engine ids); the schedules page and the Activity harness filter still show
  and match the raw engine id.

→ TEST-PLAN: Engine licenses.

## Container process limit: reclaim, named failures, higher default (2026-11-19)

A channel container's process limit (`--pids-limit`) counts processes and threads together and is
shared by every thread and job in the channel. Whatever a turn leaves running — a browser session
that detached into its own session, a dev server, the children of an engine that crashed — keeps
its slots until the container next goes idle. A container at the limit cannot start a thread:
Claude Code aborts within seconds, every automatic resume is exec'd into the same full container
and aborts the same way, and the agent cannot run `kill` to help itself.

- **The daemon reads the limit from the host.** `src/runtimes/container/pids-pressure.js` resolves
  the container's init pid (`{{.State.Pid}}`, now part of the lifecycle's one `inspect`) to its
  cgroup and reads the kernel's `pids.current`, `pids.max` and `pids.events` — file reads, with no
  process started in a container that has no room for one. cgroup v1 and v2 are both read; a
  hidden ancestor, a missing file or no cap is "unknown" and never treated as pressure.
- **A full container is restarted before a turn is exec'd into it.** `ensureUp` checks a running
  container's use. From 85% of the limit, when the caller is a turn (`reclaimProcesses`, passed by
  the run orchestrator for every foreground turn, schedule, API run and job continuation) and
  nobody else holds a lease on it (the caller's own lease does not count), the container is
  stopped and started again: the same thing the idle reaper would have done a few minutes later.
  Files, the HOME volume and the temp volumes are untouched; processes left running are gone. The
  answer begins with a note saying so, the engine's per-attempt runtime facts say so, and a
  `container_process_reclaim` event records the numbers. With other work inside — or when the stop
  itself fails — nothing is lost: the turn is told the container is nearly full and may fail, once
  per turn. The memory reviewer, SSH sessions, `/resume` inspection and session carries never
  restart a container: nobody would be told, and a developer who attached to look at a full
  container must find it as it was.
- **A death the limit caused says so.** After an engine run fails, the run orchestrator asks the
  backend's optional `inspectProcessLimit` (host-side, bounded to three seconds). When the kernel
  refused starts during that turn, or the container is at its limit, the error gains
  "this channel's container ran out of process slots (1,023 of 1,024 in use; the limit refused 50
  new processes during this turn)" and `details.processLimit`; `run_error` and `run_auto_resume`
  log the three numbers. A container that is only nearly full blames nothing, and stops, aborts
  and provider errors are never annotated. The existing one-shot auto-resume then meets a
  reclaimed container instead of the full one. A preparation step that fails inside a container
  that could not be cleared carries the same numbers.
- **Every container attempt is told its budget.** The per-attempt access facts state the applied
  limit, that a headless browser session takes roughly 250 slots, and to close browser sessions
  and servers when finished. Nothing is stated for a host run or a runtime that applies no cap.
- **The default is 4,096** (was 1,024, which four parallel browser sessions exhaust). The Settings
  page saves every container field together, so installs that saved it have the old default
  stored: boot raises a stored 1,024 once (`raiseLegacyPidsLimitDefault`, marked by
  `containerPidsLimitRev`), leaves any other stored value alone, and never touches a 1,024 an
  operator sets afterwards. A limit change recreates each container at its next idle moment.
- **A container killed behind Podman's back is recreated, not trusted.** On a system-service
  install the containers share the unit's cgroup, so a gateway restart lets systemd kill them
  while Podman still lists them `running`; every exec then failed "is not running" until someone
  ran `podman rm` by hand. `ensureUp` now checks the container's host init pid: a container
  listed "running" or "stopping" whose process is gone is removed and created again (HOME volume
  kept); one genuinely mid-stop (process alive) is still refused.
- **A gateway restart no longer ends the channel containers on a system-service install.** The
  cause of the above was the unit itself: with Podman's `cgroupfs` manager the containers live in
  the unit's own control group, and the installer's `KillMode=mixed` had systemd SIGKILL all of
  them — and the `conmon` that records an exit — on every stop, restart and update. The installer
  now writes `KillMode=process` (systemd signals only the daemon, which sweeps its own engine
  children), so containers and the work inside them survive a restart and boot adopts them.
  - *Existing installs:* `sudo bash scripts/repair-service-unit.sh` (`npm run service:repair`)
    rewrites only that line of the installed system unit, reloads systemd and restarts nothing;
    it is idempotent and fails when a drop-in still overrides the value. An update cannot do it —
    the updater is the service account.
  - *Until then the daemon says so* (`src/runtimes/container/service-unit.js`): from its own
    cgroup, the running containers' cgroups (or the probe's cgroup manager when none runs) and
    `systemctl show`, it reports `containerRuntime.service` = `{ unit, scope, killMode,
    killsContainers, advice }` on `/api/health`, logs the advice once at boot and prints it in
    the Settings → Container runtime status line. Anything unknown is no advice.
  - *Boot cleans up after an unsafe stop:* a container listed running or stopping whose init
    process is gone is removed during boot reconcile instead of being registered idle (which had
    the idle reaper `stop` the corpse into a permanent "stopping").
  - *Stopping the service leaves containers up*; `scripts/uninstall-systemd.sh` stops them (by
    the `cg.install` label, as the unit's account) before removing a system unit.
- **A background job recovered after a daemon restart is leased again.** "Is anyone else inside?"
  is asked of leases, and the recovered job's lease died with the old daemon; without one, a
  rebuild or a reclaim would have seen an empty container and ended the job.

→ TEST-PLAN: Container process limit (2026-11-19).

## Faster Activity and dashboard lists (2026-11-24)

Dashboard pages no longer ask Slack for a private conversation's member list one conversation at a
time on every load. Membership answers are shared across requests for up to 60 seconds
(`cachedConversationMemberIds` in `src/slack/members.js`), concurrent lookups of one conversation
share one Slack request, a failed lookup is never cached, and Slack's `member_joined_channel` /
`member_left_channel` events clear the conversation's entry at once. The Activity feed and the Automations list warm
the membership of the conversations they need with up to six lookups at a time. Thread status
(working, done, waiting) is still read live on every refresh. Message, approval and question
authorization keep their live membership checks.

→ TEST-PLAN: Faster Activity and dashboard lists (2026-11-24).

## Paged Activity feed (2026-11-24)

The Activity feed sends a window instead of every tracked thread (`activityFeedWindow` in
`src/web/activity.js`). Working and waiting threads, individually pinned threads and every thread
of a pinned channel always come. The rest is split into Open, Completed and Hidden, newest
activity first (Completed by completion time), 100 per page. A **Load more** button under the table
widens the current tab's group by another 100 for this dashboard session
(`POST /activity/<session>/api/threads/more`, CSRF-checked); live pushes over the stream keep that
window, so a newly active thread always lands at the top. Tab counts come from the server and
count every thread, not just the loaded ones.

→ TEST-PLAN: Paged Activity feed (2026-11-24).

## Live Activity feed without Slack waits (2026-11-24)

The Activity feed and its live stream (Server-Sent Events at `/activity/<session>/stream`) render
from the database only. The Slack reads that discover a new thread's root message and reconcile
older completions run beside the feed, one pass per viewer at a time (`backgroundRootPass` in
`src/slack/home-threads.js`); what they index announces itself through the thread-change event,
which pushes the next snapshot. A run starting or finishing therefore reaches an open dashboard
within the stream's 25 ms debounce instead of after up to 2 s of Slack reads. Thread eligibility
skips the session/run scan when every row is already marked engaged, an access pass reads each
conversation's settings once, the Automations list reads each conversation's latest runs in one
query, and `/api/threads` and `/api/automations` answer with a `Server-Timing` header and log a
`[activity] slow … load` line past one second.

→ TEST-PLAN: Live Activity feed without Slack waits (2026-11-24).

## Activity dashboard layout, error filter and harness groups (2026-11-24)

- Every dashboard page (Calls, Automations, Skills, Subscriptions, every Settings section) shares
  one width: up to 1800px, centered.
- Skills is no longer a top-menu tab: it is the Settings → Skills section. `/activity/<id>/skills`
  still serves it, rendered inside the Settings shell with the section list (Settings marked
  current in the top menu); the Settings tab navigates there.
- Automations has an **Only with errors** switch (superseded by the Automations health board, 2026-11-24). The conversation picker then lists only the
  conversations with an enabled automation whose LAST run failed, blocked or was interrupted,
  most failing first; each option shows its failing count and each failing card says "Last run …"
  in red. `/api/automations` carries `failing` per conversation.
- Subscriptions groups its cards under one heading per harness (Claude Code, Codex) with a count;
  each `/api/subscriptions` row now carries `harness` (the adapter's `cli`).

→ TEST-PLAN: Activity dashboard layout, error filter and harness groups (2026-11-24).

## Activity Skills page (2026-11-20)

The Activity dashboard has a **Skills** tab (`/activity/<session>/skills`) beside Automations. A
conversation picker lists **Only me — every conversation** (the viewer's personal skill tier,
`users.skills`), then the viewer's OWN direct messages, then every Slack conversation the viewer may
open under the dashboard's access rule (`accessContext().allows`, the Automations rule; another
person's DM is never listed). Each option carries its skill count. For the selected conversation the
page lists the skills the viewer can see with a search box (name, slug and description; every word
must match), All / On / Off filters, an "N on · M available" count, and a checkbox per skill. Organization-wide skills and
skills from the conversation's skill template or repository section are shown on but locked, with
their source. Unsaved changes raise a sticky "N to add · N to remove" bar with Discard and **Save
skills**. Switching conversation, Refresh or leaving the page with unsaved changes asks first. A conversation linked to another's shared setup is read-only and says where to
edit. A conversation's rows and its save are the SAME code Slack Settings → Skills uses
(`src/gateway/skills/channel-picker.js`): personal skills are never offered to a conversation,
an addition must be a skill the viewer can see, and removing one also turns a template copy off in
this conversation only. "Only me" uses the Settings save (`savePersonalSkills`). A template-managed
DM (`template: user/admin`) gets its skills FROM the template, so its first skill change detaches it
to `custom` with the template's current values; Slack Settings → Skills now does the same instead
of silently doing nothing. Saves are CSRF-checked, re-authorized after the access check, refreshed
into the channel folder and logged (`skill_granted`/`skill_revoked`, `user_skills_updated`,
`via: activity_skills`). Settings → Skills now links to this page. Code:
`src/gateway/skills-view.js`, `src/web/skills-page.js`, routes in `src/web/activity.js`.

**Waiting for approval.** Above the skill list the page shows the skill requests still waiting for
a decision: for a conversation, every pending proposal filed FROM it (`skill_proposals.
channel_slug`) plus every pending edit or feedback proposed for ITS OWN channel skills (wherever it
was filed), visible to everyone who may open that conversation, whoever filed it; for "Only me",
the viewer's own pending requests wherever they filed them. Each row names the skill, what was asked
(edit a skill, share with the whole organization, delete from the catalog, add to a skill
template), the request number, who asked and when, who decides it ("Members of this conversation
decide it: ask the agent here…", "Decided by members of #owner (or an admin)", or "Decided by an
organization admin" — see *Channel members decide edits of their own skills*), and the note. The
page itself is read-only — decisions are made in chat with `decide_skill_proposal` or by an admin
in the admin UI Skills → Review — and never carries the proposed files. The picker option adds
"· N waiting for approval". A decided request disappears on the next load. A member's direct edit
of their own channel's skill needs no approval, so it never appears here.
→ TEST-PLAN: Activity Skills page (2026-11-20).

## Activity Automations page (2026-11-19)

The Activity dashboard has an **Automations** tab (`/activity/<session>/automations`). A conversation
picker lists only the Slack conversations that HAVE automations among those the viewer may open
under the dashboard's own access rule (`accessContext().allows`), each with its count, the viewer's OWN direct messages first as "Your direct messages
(personal)"; another person's DM is never listed. For the selected conversation it shows each
scheduled task, reminder and thread loop with its title, its recurrence in plain words ("At 09:00 on
weekdays (Europe/Bucharest)", "Every 15 minutes", "Every 3 days", "Once, on …" — never the cron
expression; an unphraseable cron reads "On a custom schedule"), the next run, paused state, the
instructions, and — on expand — the last 30 runs from `schedule_runs` (status, start, duration,
cost inside the plan's cost window, summary or error). Sudo schedules are visible only to admins.
**Delete** is offered to the automation's creator, an organization admin, or anyone in their own
DM; it is CSRF-checked, re-authorized server-side and scoped to the checked conversation. Run
history survives deletion. Code: `src/gateway/automations-view.js`, `src/web/automations-page.js`,
routes in `src/web/activity.js`.
→ TEST-PLAN: Activity Automations page (2026-11-19).

## Activity connection management (2026-11-18)

Activity → Settings → Connections opens a compact, full-width application grid with Connected and
SDK All apps views, trusted platform logos, search and account counts. The grid adds columns as
the viewport widens. Both views show at most 24 apps per page with Previous/Next navigation; SDK
catalog requests fetch only the selected cursor page, and opening an app preserves its page/search.
Missing or failed logos fall back to initials. IMAP/SMTP accounts have their own Email accounts
settings page at `/activity/:id/settings/email`, separate from Composio connections. Select an app to see its connected accounts, identities, aliases and
status; SDK users can connect another account from that detail view. It uses the same personal identity as their
agent runs. Personal-token mode shows the apps Composio publishes for that token, identifies
partial/unavailable results, and retains the token editor; adding apps in this dashboard requires
SDK mode. Saving or removing a token immediately refreshes its account list.

SDK users can open Add connection, search and page through native and user-visible custom apps,
choose an alias and continue to Composio's hosted authorization page. The gateway's app allowlist,
account limits and Enterprise entitlement apply. No-auth apps need no connection. New connections
are private to that person; successful authorization is established by refreshing provider account
status, never by trusting callback query strings. The browser receives no project key or MCP URL.
Users can delete a private connection from its app detail after an explicit confirmation. The
server rechecks the current identity, ownership, connection type and Activity authorization before
removal; shared and unverified accounts cannot be deleted here. SDK deletion uses provider account
IDs, while personal-token deletion uses the token-scoped connection manager when supported. This
removes the Composio connection, not the upstream Gmail/Slack account or the ChannelGate user.
Provider failures stay visible and the account list refreshes after successful removal.
Both pages retain Activity cookie, workspace, revocation and CSRF checks. The admin Users page
continues to provide authorized per-user inventory separately.

## Completed Activity in completion order (2026-11-18)

Completed opens as a single ungrouped list, most recently completed first, including pinned
conversations. It uses the saved Done/reaction time rather than the last message time; reopening
and completing again gives the conversation its new position. Historical completions without a
known timestamp follow dated completions. Optional Channel/Status grouping applies only to the
current Completed page; other views retain the viewer's saved grouping. Reloading restores the
ungrouped Completed default. REST and live snapshots carry completion time across all platforms.

## Composio SDK accounts and available apps (2026-11-18)

Settings → Integrations exposes the SDK session policy for both personal and shared identities.
Multiple accounts per app are enabled by default, with a configurable limit of 2–10 (default 5).
When several accounts are connected, the agent must select an account ID or alias explicitly.
Disabling multi-account mode retains saved connections and restores single-account selection.

Administrators can keep all apps available or allow only named Composio toolkit slugs, including
custom MCP toolkits. An empty selected list blocks every app. The gateway applies the policy to
new sessions and updates saved sessions before returning their MCP endpoint on the next run;
failed updates do not expose the previous unrestricted session. Changing the policy preserves
connected accounts, user/channel identity separation, shared connection management permissions,
and the Enterprise admission requirement. Policy changes refresh cached engine tool schemas on
the next turn, including when the remote session URL stays the same. Personal-token mode is unaffected.

## One outbound SSH identity across channels (2026-11-18)

Each gateway creates one persistent Ed25519 keypair and mounts its dedicated directory read-only
at `~/.ssh/channelgate` in every project/admin channel container. Agents return the same
`id_ed25519.pub` line in every channel and connect with ordinary `ssh -i`; no SSH MCP service is
required. Per-run instructions identify the exact shared key, including in clean mode and `/sudo`
host runs. Existing local keys, SSH configuration and known_hosts remain separate. The key
survives container restarts/recreation and is included in the encrypted configuration backup.

The shared private key is readable/copyable by container shell users; the mount prevents modifying
the central pair. Network switches, per-channel server approvals and host-key verification still
apply. Key creation is atomic across concurrent preparations; incomplete or unsafe existing pairs
fail closed instead of being replaced. Separate gateway installations create separate keys.

## Google Chat replies in Markdown, mention defang and conversation history (2026-11-22)

- **Markdown is named on every write.** The Google Chat formatter writes standard Markdown, but a
  Chat app's default syntax depends on when it was created and older apps default to Chat syntax,
  where `**bold**` and `[label](url)` arrive as literal characters. Every text create and patch now
  sends `markupSyntax: MARKUP_SYNTAX_MARKDOWN` (beside `text`, never as an `updateMask` path); if
  the API refuses the field, the client drops it once, remembers that, and delivers in the app's
  default syntax rather than failing the reply (`src/platforms/googlechat/api.js`).
- **Mentions use Markdown mode's tag.** A resolved `@Name` and the requester's closing mention
  render as `<chat-user data-user="users/…">` (`data-email` for an email identity). Model-written
  `<users/…>` and every `<chat-*>` tag (user, emoji, citation, closing tags) are defanged with a
  zero-width space in any letter case or spacing; inline code spans and ordinary angle brackets
  (`Vec<String>`) stay verbatim (`src/platforms/format/gchat.js`).
- **`conversation_history`.** A Google Chat run sees only the messages addressed to it. The new
  gateway tool reads earlier public messages of THIS conversation — the current thread
  (`thread: "current"`), a named thread of this space, or the whole space with each message's
  thread — oldest→newest with author, time and attachment names/types, `limit` 30 (max 200), each
  message capped at 2,000 characters. The conversation comes from the signed run context, a thread
  from another space is refused, access is re-checked on every call, and the read uses the
  administrator-approved `chat.app.messages.readonly` app scope (the reaction-controls approval) on
  a separate token, so an unapproved scope answers with the remedy and never affects messaging.
  Registered only where a live connector can read history (Google Chat today); Slack keeps
  `slack_channel_history` / `slack_thread_replies`. The Google Chat guide overlay
  (`platforms/googlechat/reading.md`) tells the agent to read the thread when mentioned mid-thread.
- **Parity audit.** `docs/GOOGLE-CHAT-PARITY.md` lists what Google Chat shares with Slack, the
  remaining gaps and the platform boundaries.
- → TEST-PLAN: Google Chat Markdown, mention defang and conversation history.

## Combined Activity across Slack, Google Chat and Teams (2026-11-18)

The existing personal Activity dashboard also lists new Google Chat and Microsoft Teams agent
conversations for explicitly linked accounts. An administrator selects existing approved native
accounts with the searchable user picker under Users → Activity accounts. Search by name, email
or account ID and remove linked accounts from their compact selections; exact account IDs establish the link, never names or
email matching. A link transfers no role, permission, secret or connector credential between
accounts. Since 0.7.1 it also lets the person work with a linked account's conversations from a
direct message or a voice call, acting as that account ("Conversations across chat systems").
Unlinking or revoking an account removes its access.

Native threads retain opaque platform session keys and fresh platform membership/admission checks.
The combined list supports status and working time, grouping, pins, private comments, personal Hide,
and starter-only Done/Reopen and Later/Resume (including Mark All Done). Open uses the correct native
platform. Completion on Google Chat and Teams is saved in Activity; Slack retains its checkmark.
Only a proven observed root author can complete a native thread; replying to an unseen root grants
participation and personal Hide without acquiring completion authority. Fresh original agent prompts
restore the sender's hidden row and reopen completed work; duplicate deliveries, edits and reactions
do not. Pending questions/approvals and background work contribute live status.

Tracking starts with original messages admitted to an agent turn after installation. Existing native
history is not backfilled or assigned an inferred owner. Login still uses the existing Activity
account/session and its Slack connection; native-platform login and cross-platform voice calls are
outside this change.
## Historical personal completion repair (2026-11-18)

Historical Slack checkmark completion is reconciled to the person who added it, so pre-upgrade self-closed conversations leave their Active list while remaining in Completed. Checks by other people retain green visibility. Saved personal receipts also repair older bot-marked completions. A one-time compatibility path preserves the prior starter archive for already-completed legacy roots carrying only the authenticated gateway marker; it does not attribute human acceptance or change shared completion. New conversations and reopened work are excluded.

## Shared Done stays visible until personal dismissal (2026-11-17)

Done is shared across a conversation, while leaving Active is personal. When somebody else completes a thread, its green Done row remains in your Activity until you Hide it. Completing it yourself removes it from Active and retains it in Completed; pins cannot override this. Hide remains separate and affects only your list. Reopen resets automatic completion dismissals while preserving manual Hide, and your next newer original message restores your own visibility. Existing starter-only dashboard and voice completion authority is unchanged. A running thread is never Done (changed 2026-11-28, see below).

The browser dashboard applies Done, Hide, Later and Pin optimistically: the row moves on click, survives any live snapshot that arrives before the save is confirmed, and is restored with an error message if the save fails. The server answers as soon as the decision is durable and after its usual access rechecks; the Slack ✅/🕒 root reaction follows in the background, serialized per thread, with the existing one-minute retry when Slack fails.

## A running thread is never Done (2026-11-28)

While a thread has live work (an accepted or queued turn, a background job, a pending question or approval), Activity, the Slack Home tab and the Teams/Google Chat thread lists show it as Working or Waiting, even if a Done or Later marker is stored. Marking it Done is refused while that work is live: the dashboard's Done button is disabled with "Still running. Mark it done after it stops.", the API answers 409, and Slack Home, the reply feedback button, Mark all done and voice skip it. Any turn that starts in a done thread reopens it, as a fresh human prompt already did. That includes schedules, loop ticks, API and agent-mail continuations, and the existing ✅ marker is removed through the marker worker. The person marks it Done again after the work stops. A ✅ reaction added during a run is kept and applies once the run ends. Live work also outranks Later while it runs, and the stored Later is kept.

Slack Home omits the Done button on Working and Waiting rows and says "Mark done after it stops". A stale Done click that is refused only refreshes Home; it does not suppress follow-up reminders or change the root checkmark. Working rows show when work started using Slack's relative-time date token when the accepted run has a start time. The compact two-line layout and separate Last message date remain, and self-completed rows retain Reopen.

## Mark threads Done by voice (2026-11-17)

During a voice call, “mark this thread done” or “close this conversation” invokes a direct
`mark_thread_done` action. It saves the same shared Done/follow-up state as Activity and mirrors
its Slack checkmark, without dispatching an engine task, stopping running work or hanging up.
Only an explicit completion request triggers it; an agent reporting that its task finished does
not imply acceptance. The voice identifies the conversation and reports the tool's actual result.

The caller must be the starter and retain current channel/private/sudo access. The exact target
must match the call's bound thread; ambiguous references are resolved first and a different
thread must be opened before completion. Revocation, moving the call or hanging up during the
Slack root lookup prevents the write. A repeated provider tool-call ID reuses its original receipt
and cannot re-close a reopened thread. Failed Slack decoration retains durable Done and queues
its normal retry, which the voice describes separately. A new spoken task reopens the thread
using its posted request timestamp, without allowing old requests to undo a newer Done choice.

New threads created by a spoken task record the authenticated caller as starter even though
Slack posts their root as the gateway bot. The saved creation record and exact bot identity are
required; arbitrary bot posts cannot claim human ownership. This starts with new voice-created
roots after installation and also makes them appear in their caller's Activity.

## Shared Activity participation and personal Hide (2026-11-17)

An indexed agent conversation appears in Activity for its starter and each authorized person who
sends a new original human message in it, including replies without an agent mention. The starter
remains the owner of shared Done/Reopen and Later actions. Participants can open the thread,
pin it and keep their own comments, subject to current channel, private-membership and sudo access.

**Hide** removes a conversation only from the signed-in person's ordinary Activity views and
pinned rows. A **Hidden** view offers **Show**; the next newer original message from that same
person also restores it. Other people's messages, bots, reactions, edits and duplicate/delayed
messages cannot restore it. Hide survives reconnects and restarts and never stops work, changes
completion, or affects another person's list. Mark All Done affects only visible threads the
viewer started. Existing indexed starters are migrated automatically; additional participants
are collected from new messages after installation, without a historical transcript scan.

## Activity call history (2026-11-16)

Activity has a **Calls** page for the signed-in person's completed agent calls, newest first,
with exact elapsed duration and estimated voice cost in USD. Expand a call for its overview,
task results, conversation highlights and a unique list of visited threads with time spent in
each. Thread links open that thread in the Slack web client (a new tab on Slack's
`app.slack.com/client/…/thread/…` route, where the last call segment is posted; never the workspace
permalink's "Redirecting… / Launching" page) and recheck current channel access,
including private membership and admin-only thread restrictions. The expanded list itself also
reflects current access: a visited thread the caller can no longer open is still listed, marked
"no longer accessible", but is not a link; restoring access restores the link. Receipts belong to the caller
and workspace, survive restarts and remain viewable when calling is disabled. Older pages use
a stable cursor; refresh picks up new calls. Voice cost excludes separately billed dispatched
agent tasks and follows the existing licensed cost-history window. History starts with calls
completed after this feature is installed; earlier memory notes cannot reconstruct full receipts.

The Calls view reads its markup, styles and browser TypeScript from one UI revision. A fresh
page load picks up an activated revision. An open tab can finish loading its previous script and
continue requesting the caller’s receipts under its existing Activity session.

## Additional folders mounted beside the working folder (2026-11-16)

A channel can mount additional host folders into its container at their identical absolute paths,
beside its working folder (`meta.extraFolders`, `src/gateway/extra-folders.js`). This is how one
host directory — a client project every team channel needs, a mounted file server, a sibling
repository — is shared by several conversations that each keep their own working folder, memory
and instructions. Each entry is read-write (default) or read-only; a read-only mount refuses writes
at the kernel.

- **Declared by admins, never by the agent.** Admin UI: *Additional folders* on the channel's
  Runtime pane (rows of path + mode + Browse + Remove, saved with the card; the PUT answers 400
  `extraFolders refused: …` with the reason and writes nothing). MCP: `list_channel_folders` (any
  member), `add_channel_folder` (admin; an approval card in channels that are not in Admin mode)
  and `remove_channel_folder` (admin, automatic). Every change is a `channel_meta_changed` audit
  event. Up to 16 entries.
- **Allowed roots.** A folder must sit inside an allowed root: the gateway user's home (or the
  configured `fsRoot`) and, new, the **Additional allowed roots** an admin lists under Settings →
  Container runtime (`fsRoots`: one absolute path per line, each an existing directory on the
  gateway host, none of the daemon's own trees; a bad entry refuses the save). This is how a
  mounted file server under `/mnt` or a shared `/srv/projects` becomes selectable without widening
  the primary root. Every door reads the same list (`allowedFsRoots` in `src/web/security.js`):
  the working-folder field and `set_channel_workdir`, additional folders and `add_channel_folder`,
  the folder picker (which offers the other roots at the primary root and stops Up at each root's
  top) and `list_folders`. A root that is removed later makes an already-stored folder under it
  fail closed at the next spawn with the remedy, like any other refusal.
  Both browsers (`list_folders` and the picker's `/api/fs/list`, through `listSubfolderNames`)
  list only sub-folders: a symlink appears when it resolves to a directory, never when it points at
  a file (a channel's `AGENTS.md` → `CLAUDE.md`) or nowhere.
- **Validated at every door; any conversation folder is allowed.** An entry must be an absolute
  path to an existing directory that realpath-resolves inside the allowlisted root and is none of
  the daemon's own trees (`sensitiveWorkDirRoots` in `src/gateway/workdir-boundary.js`: the home
  directory itself, the gateway root with the database and config, `~/.ssh`, `~/.claude`,
  `~/.codex` and a moved `$CLAUDE_CONFIG_DIR`/`$CODEX_HOME`, container storage, the hidden artifact trees, or a parent of any of these — which
  rules out the `~/ChannelGate` workspace root). It may not equal, contain or sit inside the
  channel's working folder, and two entries may not overlap each other — a host tree visible at
  two container paths is a mount alias Codex's sandbox refuses. ANY other folder is allowed,
  another conversation's DEFAULT folder included (its `CLAUDE.md`, `.claude/`, `MEMORY.md`,
  `memory/` and `uploads/` with it): mounting it is the admin's explicit decision that this
  channel's members may see that conversation, read-only or read-write as selected (decision
  2026-11-17). A symlink is accepted and stored as its REAL target: the daemon
  never follows a link it finds in an agent-writable tree to decide a mount
  (`assertSafeBindSource`), so a symlink an agent plants in the work folder can never become one.
- **Re-checked at every spawn; fails closed.** The runtime resolver re-validates every stored
  entry when a turn, background job, schedule or memory review spawns. An entry that no longer
  passes (deleted, replaced by a link, now overlapping a moved working folder) fails the spawn
  with the remedy (`remove_channel_folder` / Settings → Additional folders). A list or mode
  change alters the create-time mount fingerprint, so the next message recreates the container.
- **The engine is told.** The mounts appear in the lockdown file's
  `permissions.additionalDirectories` (both variants, so Claude's file tools may work there) and
  the run preamble names each mounted folder and its mode; nothing else outside the named folders
  is mounted. A `/sudo` host turn adds nothing — the daemon account sees the host already.
- **Visible on every file door.** The Slack file explorer (📂 Files) lists the channel's
  additional folders first at the working folder's root as `🗂️ <name> · mounted <host path>`
  (`· read-only` when so), each a browseable branch addressed as `@mounts/<name>/…` with the
  working folder's own confinement (traversal, escaping symlinks and unknown mount names
  refused; Up from a mount's top level returns to the root). Preview, share, send-as-DM,
  browser download/edit/upload grants, public links, Composio staging, mail attachments and the
  `workspace_list` / `workspace_read` / `workspace_search` tools all resolve the same
  `@mounts/<name>` paths through one root (`src/gateway/channel-file-root.js`). A read-only
  mount refuses every write on every door with the mount named — the daemon writes on the host,
  not through the container's mount, so the explorer enforces the mode itself. A mount's name is
  its folder's basename (`-2`, `-3` on collisions); a vanished mount is shown without controls.
  The admin UI's *Additional folders* rows keep the path visible beside the mode selector.
- **Symlinks on top.** Once a folder is mounted, `ln -s /host/shared shared` inside the working
  folder resolves in the container; the agent may create such links on request. A link to a
  folder that is not mounted is broken there, and the `gateway-usage` administration reference
  tells the agent to say so rather than work around it. → TEST-PLAN: Additional folders.

## Current Slack help navigation and queue guidance (2026-11-16)

Slack `/help` names the current Settings pages, explains automatic follow-up queuing with Steer/Cancel controls, and describes a dedicated Codex login as an independent harness choice. Schedule and MCP links use the current page names.

## Truthful mode network guidance (2026-11-16)

The informational Slack `/mode` command describes the current container network boundary. Proxy containers report enforced engine/selected-connector exceptions and private-address refusal; legacy bridge and raw-network containers report advisory access. Auto and Lean remain separate options.

## Activity Comment column and movable, resizable columns (2026-11-15)

The Activity conversation table has a **Comment** column: a private one-line note (up to 500
characters) on each of the viewer's own conversations. Enter or leaving the field saves it,
Escape restores the saved text, and clearing it removes the note. Saves on one row run one at a
time: an edit made while an earlier save is still in flight is sent right after it, so the latest
text always wins and is never replaced by the older one. Comments are stored on the
viewer's account, never shown to anyone else and never posted to Slack or the agent; search also
matches comment text. Columns can be rearranged by dragging a header, or with **▤ Columns** in the
footer (move left/right, Reset order and widths). They can be resized by dragging a header's edge;
double-click the edge (or press Home on it) to reset a column, and ←/→ resize it from the
keyboard. Actions is also resizable, defaults to 192px and has a 188px minimum so all six
desktop buttons (including Call) fit on one line. The order and widths are saved per viewer, shared
by the Pinned and main tables, and follow the viewer across sessions, with one layout for computers
and one for touch screens (see Activity on phones and tablets). Phones keep the stacked layout,
with the comment on its own line.

With **Group by → Channel**, the column headers line up with the cells inside the indented
channel cards, and every cell stays inside its card: when the saved widths add up to more than
the window, the table scrolls sideways instead of letting cells spill past the card's edge. The
coloured channel heading always spans the whole card, including when every flexible column has a
fixed saved width (2026-11-20).

## Activity on phones and tablets (2026-11-20)

The Activity dashboard adapts to phone, tablet and desktop widths instead of squeezing the
desktop layout:

- **Header menu (1100px and narrower, which covers every iPad in portrait).** The page links
  (Activity, Calls, Automations, Skills, Subscriptions, Settings) and the theme switch fold into a
  ☰ menu button, so the header stays on one line. Subscription meters and the Call button stay
  visible; on phones Call shows only its icon. The menu closes on Escape, a click outside it, or the button again.
- **Subscription meters never widen the page.** While the whole header fits on one row, each
  meter shows its name (up to 180px with an ellipsis), a short bar and the percentage, grouped
  Claude first, then Codex. When it does not fit — the meters would push the page links, the theme
  switch or Call to a second row, or wrap themselves, at any window width — the page measures that and switches to
  compact: a **Claude** label followed by one ring per Claude subscription, then **Codex** and its
  rings, with no names or percentages. The ring's fill and colour still show the highest limit
  (green, amber from 75%, red from 90%). Hovering a meter, focusing it with the keyboard or
  tapping it on a touch screen shows a tooltip with the account name and every limit window with
  its percentage and reset time; Escape or a click elsewhere closes it. It is re-measured on every
  refresh and window resize. Long names such as `Claude Code · contact@…` used to make the page
  wider than an iPad's screen, so Safari zoomed out and cut off the right side.
- **Status menu (1100px and narrower).** The status tabs (Active, Working, Waiting, Error, Idle,
  Later, Completed, All open, Hidden) become one dropdown with each count, instead of a strip that
  scrolls out of view.
- **Row actions (1100px and narrower).** Each row shows Open and Done plus **More actions (⋯)**.
  Tapping it unfolds a labelled strip under the row with every action (Open in Slack, Call the
  agent, Done/Reopen, Later/Resume, Pin/Unpin, Hide/Show, Fewer actions). The Actions column
  shrinks to 96px, so the conversation title gets the room.
- **Columns button in the toolbar.** **Columns** opens the arrange dialog from the toolbar on every
  screen (the footer link stays). Each optional column (Comment, Channel, Status, Last) has a
  Shown/Hidden switch; Conversation and Actions always stay.
- **Separate layout for touch screens.** Column order, widths and hidden columns are saved twice
  per viewer: once for computers and once for touch screens (phones and tablets, detected by a
  coarse pointer without hover). Rearranging on an iPad never changes the computer layout, and
  the reverse. Until a touch layout is saved, touch screens use the computer column order and hidden
  columns with default widths, since widths sized for a monitor push a tablet's columns off-screen. On
  touch screens, header drag-to-move is off because it fights scrolling; the Columns dialog
  rearranges instead, and column edges have a larger grab area.

## Installed Activity window header (2026-11-14)

Installed desktop browsers that support Window Controls Overlay can merge the native title
bar into Activity's existing header. Native window buttons and the browser app menu retain
their reserved space on either side; empty header areas drag the window while navigation,
theme and call controls remain clickable. Browser-provided geometry follows resizing and
overlay changes. Ordinary tabs, mobile and unsupported browsers retain the standard layout.
Window chrome follows the viewer's saved light/dark theme before scripts run and updates with
the header switch or System theme changes across Activity, Subscriptions and Settings.
Existing installed apps may need to reopen after their browser refreshes the shared manifest;
the browser's custom title-bar control can enable or disable the overlay.

## Fork support across compatible harnesses (2026-11-14)

Slack `/fork` uses the engine's declared native-fork capability. Codex EU, Codex channel
accounts and Claude Extra can branch their completed container sessions using the same native
runner as ordinary Codex or Claude, while retaining their own engine and login/state directory.
Engines without that capability receive an unsupported-engine explanation. Missing sessions,
host/sudo sessions, runtime access scopes and current admission checks retain their existing
guards. Selecting a different engine still starts a fresh child from bounded Slack history.
Native forks refuse a disabled or unconfigured source harness before posting a child. Run
admission also rejects a subsequently disabled harness instead of handing its source ID to
another login or engine.

## Forked conversations in Activity (2026-11-14)

New `/fork` conversations use their own child-thread label (creator name plus new request),
never the source title. The gateway creates the child's idle Slack agent session before naming
it, including in regular channels, and waits for naming before starting the child request.
The audit records each title API attempt's method, exact channel/thread, acceptance, safe error
code and echoed-title agreement when available, plus the fork's initial status acceptance.
These diagnostics omit title text and raw responses; API acceptance does not prove native
client rendering.
The same label initializes the Slack session; passive history refreshes
preserve it, while an explicit child rename updates Activity and search independently.
New `/fork` conversations appear as their own rows in the creator's Activity dashboard and
Slack App Home, including forks of another person's thread. The gateway saves the authenticated
creator, source thread and bot identity when it creates the child root. These records survive
restart, history refresh and title changes. Open, Pin, Done, Reopen, Later and Mark all done use
the same ownership and current channel-access checks as ordinary threads; child choices leave
the source unchanged. Unregistered bot roots remain excluded. Existing forks without a saved
creation record are not assigned an owner from mentions or message text.

## Readable personal conversation names (2026-11-14)

Activity and Slack App Home use **Personal conversation with <name>** for direct messages when
the registered peer has a name, otherwise **Personal conversation**. Pinned channel cards,
search and voice conversation lists share the readable label; raw DM IDs remain routing keys.

## Deployment app logo color (2026-11-14)

Administrator Settings → **Appearance** has a color picker, six-digit hex field, live icon
preview and reset to the original orange. Save changes this deployment's shared Activity logo,
favicon and actual 192/512 PNG app icons, including the opaque maskable icon. The reviewed gate
shape, transparency and anti-aliasing remain; dark colors use a white gate for visibility. The
Activity Settings Appearance card links administrators to this control and explains the shared
scope to everyone else. Each deployment keeps its own setting, so installed apps from different
gateways can use distinct colors. The manifest id, scope and launcher remain stable; versioned
icon URLs and uncached manifest responses expose updates without changing app identity or access.
Chrome controls installed icon updates; an existing Dock icon may need the app reopened or
reinstalled to refresh. No macOS-specific update timing is promised.

## A voice call reaches the caller's own direct message · Beta (2026-12-02)

A voice caller can say "my direct messages", "my DM", "private messages", "mesajele directe" (or
the list's own label, "Personal conversation with <name>") to move the call into their own direct
message with the agent. A direct message has no channel name, and before this the call agent
answered "I don't see any direct message conversation": the list filter matched only channel
names, and switching by name skipped every direct message on purpose. Now
`isDirectRequest()` in `src/gateway/conversations.ts` recognizes those words, `resolveChannel()`
answers with the person's OWN direct message, whose stored owner (`dmUserId`) is the account
they hold on that chat system, never another person's. The call opens it at its top level, so
the next spoken task starts a new thread there, and `list_conversations` narrowed to
"direct messages" lists its threads. Admission is unchanged: binding still goes through the
Activity rule, so Slack membership of the direct message is still checked. A real channel named
`personal` or `dm` keeps its name. A person with a direct message on two chat systems is asked
to name the chat system ("direct messages on Teams"). A person who has never messaged the agent
directly is told so. Both voice providers get it: the Gemini instructions and tool descriptions
name it, and the ChatGPT spoken router turns "switch to my direct messages" into the same switch.
Works on Slack, Microsoft Teams and Google Chat, through the shared conversation service.

Once the call is IN the direct message, the current conversation's spoken label is itself "your
direct messages", so "what is in my direct messages?" read like a question about the current
thread and was answered with that thread's request and result (QA VOICE-DM-01, both engines).
It now means the whole direct message: the Gemini briefing (`DIRECT_MESSAGE_RULE`), the
`read_thread` description (it reads only the one thread) and every binding into the direct
message — the `switch_conversation` result and a dashboard move (`DM_BOUND_NOTE`) — tell the voice
to answer with `list_conversations` narrowed to "direct messages" and name its threads, even when
the call is already in one of them. The ChatGPT spoken router routes "what's in my direct
messages?", "show me my DMs" and "ce am în mesajele directe" to the same list. Prompt and routing
only: what the list may contain is unchanged.

## Mute and unmute a voice call by voice · Beta (2026-12-02)

A caller who says only a mute phrase ("mute", "mute the microphone", "oprește microfonul", …) is
muted; saying an unmute phrase ("unmute", "pornește microfonul", …) opens the microphone again.
Works with Gemini and ChatGPT voice and from every chat system a call is started from (the call
panel is the Activity dashboard's, so Slack, Microsoft Teams and Google Chat callers get the same
behaviour); no task is dispatched, so the engine (Claude or Codex) cannot affect it.

- **Whole utterance only** (`src/gateway/voice/mute-words.ts`): the provider's transcript of the
  caller is collected until it has been quiet for 0.9 s and must BE a phrase, after lowercasing,
  dropping accents and punctuation and stripping fillers ("ok", "please", "te rog", …), with about
  one slip per five letters tolerated. "Mute the alerts in sales" stays a request. Built-in English
  and Romanian phrases plus up to 10 of the caller's own per direction (Activity → Settings → Voice
  calls → **Mute by voice**, `voicePreferences.voiceCommands` / `muteWords` / `unmuteWords`, on by
  default); a phrase listed both ways is dropped from both.
- **Gateway-side mute** (`src/gateway/voice/calls.js`): a voice mute is call state. The gateway
  stops passing audio to the provider (`audio()` feeds the local listener instead), broadcasts
  `{ type: "mute", muted, listening, by }` on the call's event stream and in the snapshot, and
  logs `voice_call_muted` / `voice_call_unmuted` with `by: voice | button`. Both voices are told
  to answer a mute phrase with the single word "Muted" and never treat it as a task; a voice unmute
  sends "[gateway] The caller unmuted…" so the voice says it is listening again.
  `POST /activity/:id/call/:callId/unmute` (session owner, CSRF) is the panel's Unmute button. A
  mute phrase a voice passes on anyway (Gemini `run_task`, a ChatGPT delegation) is handled by the
  gateway and never reaches the channel agent.
- **Local unmute listener** (`src/gateway/voice/unmute-listener.ts`): while muted by voice the
  audio reaches only the gateway. An energy gate cuts it into utterances of 0.2–5 s (longer is
  conversation and is never transcribed); each one is written as a WAV into a private temporary
  directory, run through whisper.cpp with Silero VAD and the multilingual tiny model primed with
  both the mute and unmute phrases (priming with "unmute" alone made a spoken "mute" come out as
  "unmute"; without VAD a hum was "heard" as the phrase), matched, and deleted. At most two checks
  run at once gateway-wide; about 0.7 s each on a CPU. Available only when the whisper runtime,
  `ggml-tiny.bin` and `ggml-silero-v5.1.2.bin` are installed (`npm run whisper:install`, paths
  overridable with `WHISPER_LISTENER_MODEL_PATH` / `WHISPER_VAD_MODEL_PATH`); without them a voice
  mute still mutes and `listening: false` makes the panel say to tap Unmute.
- **Call panel** (`src/web/call-overlay.js`): a voice mute shows "Muted — say “unmute” to talk
  again", the Unmute label and 🔇 in the header, with a short falling/rising tone. A Gemini call
  keeps posting audio to the gateway; a ChatGPT call disables its WebRTC microphone track (OpenAI
  hears nothing) and sends the microphone through the gateway capture path until unmuted. The
  **Mute button is unchanged**: a full mute in the browser that only the button lifts. Pressing it
  during a voice mute ends the voice mute at the gateway.

## Voice calls on a ChatGPT sign-in, task context and activity · Beta (2026-11-27)

**ChatGPT voice (GPT-Live).** Besides Gemini, a call can be answered by OpenAI's GPT-Live on a
ChatGPT sign-in the gateway already holds for Codex: the default Codex sign-in or any "ChatGPT
sign-in" license, picked by an admin in Settings → Calls ("Also offer ChatGPT voice", sign-in,
model `gpt-live-1.1-codex` or `gpt-live-1-codex`, and the default provider for callers). Each
person picks Gemini, ChatGPT or the gateway default in Activity → Settings → Voice calls; only the
providers an admin turned on are offered. Minutes come from that plan's voice allowance, so the
`usage` row (`engine: "chatgpt-live"`, `taskKind: "voice-call"`) carries cost 0 and the measured
audio duration, and the end summary says "ChatGPT plan voice". `src/gateway/voice/chatgpt-live.ts`
reaches GPT-Live the way the Codex CLI does (Codex realtime v3, `openai-alpha: quicksilver=v2`):
a ChatGPT sign-in cannot open the all-in-one realtime WebSocket, so the browser's WebRTC offer is
posted to the gateway (`POST /activity/<session>/call/<id>/offer`), the gateway creates the call on
`chatgpt.com/backend-api/codex/realtime/calls` with the sign-in's access token (from the same
relay Codex container runs use; never the refresh token, never sent to a browser) and returns
OpenAI's SDP answer; microphone and voice then travel over WebRTC between the browser and OpenAI,
while the gateway holds the call's control WebSocket (`wss://api.openai.com/v1/live/<call id>`)
for transcripts, delegations, context and usage. The browser reports `…/alive` every 20 seconds
because no audio passes the gateway; a call whose offer never arrives is dropped after 30 seconds
and records no usage. The iPhone app and browsers without WebRTC fall back to Gemini; with only
ChatGPT on, such a client is refused with the remedy. GPT-Live has no function tools: everything it
cannot answer arrives as one delegation, which `src/gateway/voice/delegation-router.ts` routes to
the same actions Gemini calls as tools — list ("what am I working on?", numbered without routing
ids), switch ("switch to the sales channel", "open the pipeline review", "open the second one";
several matches come back as a numbered choice), task status, read the thread, mark this thread
done, hang up — and everything else, including any request that mixes navigation with work, to
`run_task`. A redelivered delegation id is answered once. The voice's spoken voice is a setting of
the ChatGPT account itself and is not changed by the gateway. This is the Codex CLI's own internal
endpoint, not a published API, and can change without notice.

**ChatGPT voice-minute meter (2026-11-28).** OpenAI does not expose what is left of a plan's rolling
voice allowance, so the gateway meters its own ChatGPT calls per sign-in
(`src/gateway/voice/voice-minutes.ts`): each connected call writes one `voice_chatgpt_usage` event
(sign-in, OpenAI's reported audio duration, connected time, plan type) and an allowance status other
than ok writes one `voice_chatgpt_limit` event (status, renewal time); no schema change. The meter
sums the last 5 hours and 7 days per sign-in, counting OpenAI's audio time when reported and the
connected time otherwise, plus calls still running. It is shown in Activity → Settings → Voice calls
(with the caller's own share), under the call panel when a ChatGPT call starts, and on the admin
Calls card (with the 7-day total). An optional admin estimate, **Plan voice allowance (min per 5 h)**
(`voiceChatgptAllowanceMinutes`, whole minutes 0–1440, 0 = unknown), adds "about N min left of M";
a reported used-up allowance shows "renews in about N min" until it renews. Use of the same plan in
the ChatGPT apps is not counted.

**Voice note and spoken context on tasks (both providers).** A spoken task reaches the channel
agent as the request followed by a marked "[Voice call note …]": the request was spoken (and, for
ChatGPT, is the caller's own words as speech recognition heard them), names and numbers may be
misheard and later words correct earlier ones, ask before acting when a misheard value would change
an action, the answer is posted AND read aloud so its first sentence must state the outcome, and
the last spoken exchanges (up to eight lines, 1,500 characters). The thread still shows only the
request. **Task speed:** a person may set "Quick" in Activity → Settings → Voice calls; their
spoken tasks then run with a `low` effort override on the thread's own engine and model (typed
messages unaffected; an effort the model does not accept falls back as usual).

**What the agent is doing.** While a voice task runs, its latest step (from the run's progress
events) is kept as a short phrase — "reading a file: meta.json", "running a command", "searching
the web" — never a command line or URL. `check_tasks` returns it with how long each task has run,
the overlay's task list shows "Agent is …", and on a ChatGPT call the gateway also sends it as quiet
commentary context (at most every 20 seconds per task, only for the conversation the call is in)
so the voice can answer "how is it going?" without announcing it unprompted.

**Whisper phantoms.** A voice clip whose whole local-Whisper transcript is only material Whisper
invents from silence — "[BLANK_AUDIO]", "(music)", "Thanks for watching", subtitle credits — is
treated as no speech (`src/gateway/whisper-phantoms.ts`); short real replies such as "okay",
"thanks" or "bye" are kept.

## Voice calls with a channel's agent · Beta (2026-11-13, navigation 2026-11-14, relay and phone behaviour 2026-11-17)

An approved user can talk to a channel's agent from a voice-call overlay on their personal
Activity dashboard (`docs/VOICE-CALLS.md`). Entry points: the **📞 Call** reply-menu button
(present only while voice calls are configured), the **Call the agent** action on each Activity
row, and the dashboard's own **📞 Call** button. The Slack button mints the clicker's private
ten-minute Activity launch that opens `/activity/<session>?call=<channel>&thread=<ts>`, which
opens the overlay bound to that thread; the button is admitted by the same
`accessContext().allows()` rule as Dashboard, and every binding is admitted again by the call
manager. Older `/activity/<session>/call?…` links redirect to the dashboard.

The call lives in a docked **side panel** on the right, never a modal: the dashboard narrows
beside it and stays fully usable (on phones the panel covers the page until hidden). It holds the
binding, Start/Hang up/Mute and the timer, a chat-style transcript (your lines on the right, the
agent's on the left) and the dispatched tasks. During a call the header's **📞 Call** button
turns into the call indicator — green **● In call 01:23**, 🔇 when muted, amber while
reconnecting, red on a voice error — and shows or hides the panel; the panel's × button and
Escape hide it too. Hiding never ends the call: microphone capture, audio, transcript and mute
state continue. A row's **Call the agent** action during an active call moves that same call to
the selected conversation without reconnecting or opening a second voice session, leaving the
panel shown or hidden as it was. The owner-only, CSRF-protected switch rechecks destination
access, posts the segment to the thread left behind and supplies the new thread's context to the
voice. Switches serialize; selecting the current thread creates no duplicate notices. Switch
errors reopen the panel with the error and retain the current binding; ending returns the header
button to **📞 Call** and shows the panel with the end notice.

The daemon holds the Google **Gemini Live** session (`src/gateway/voice/gemini-live.js`: one
WebSocket, binary frames, 16 kHz PCM in, 24 kHz PCM out, input/output transcription, context
compression, session resumption across `goAway`). The browser streams microphone audio as ~120 ms
octet-stream POSTs and receives audio, transcript, binding and task events over one SSE stream, so
no WebSocket upgrade is needed on the public edge and the API key never reaches a browser.
Settings → **Voice calls** holds the enable switch, the Gemini API key (write-only on listings,
revealable only through `POST /api/secrets/reveal`; both the `AIza…` and the dotted `AQ.…`
shapes), the model (`gemini-3.8-live` or the 2.5 native-audio preview) and the voice.

The voice model is a **relay**, not the agent (`src/gateway/voice/calls.js`, 2026-11-17): its
instructions say it is the phone line between the caller and the channel agent, that it has none
of the agent's knowledge, files, tools or memory, and that it knows exactly three things — the
briefing, the messages it has read (`read_thread`, or the thread context quoted at start) and
what tools return. It must assume, infer or complete nothing beyond them, report thread contents
only as what the messages literally say with attribution, hand any detail it cannot find in a
message to the agent with `run_task` (after a larger `read_thread` when the caller refers to
something earlier), relay `[gateway]` results without additions and never announce an outcome
before the result arrives. It sends the agent only requests (`DISPATCH_REQUESTS_ONLY_RULE`,
2026-12-03, in both the Gemini and the ChatGPT briefing and the `run_task` description): a remark
that asks for nothing ("This is the first thread", "I'm back", "OK") is answered by the voice
itself and never posted into the thread; when it cannot tell, it asks.

**What the voice sends, reads and lists (2026-12-03, QA CALL-SWITCH-01, VOICE-DM-01,
CONV-SERVICE-VOICE-01, CONV-SERVICE-ACTIVITY-01).** The rules above are now also enforced by the
gateway, for the Gemini and the ChatGPT voice alike, and on every chat system and engine (the
checks run before anything is posted, in the shared call manager):
- **Remarks and cut-off requests are held** (`src/gateway/voice/request-check.ts`). A `run_task`
  whose whole text only says where the caller is or acknowledges something ("This is the first
  thread.", "I'm back", "OK, thanks") or that stops mid-phrase (it ends on "the", "with", "to",
  "the word", "called"…, on "..." or a dash, or with an open quotation) is not posted: the voice
  gets `sent: false` with a note, acknowledges a remark itself and asks the caller to finish or
  confirm a cut-off request. It sends it after the caller confirms (`confirmed: true`; on
  ChatGPT the caller's "yes" sends the held request). Each hold is logged as
  `voice_request_held`. A question is never a remark.
- **The exact words are sent and said back** (`EXACT_REQUEST_RULE`): the voice sends the
  caller's complete words with every exact word, name, number and marker, waits until they have
  finished, and after sending repeats what it sent (the `run_task` answer carries it as `sent`)
  so a word the recognizer dropped can be corrected.
- **Questions about the caller's own conversations are answered, not dispatched.** A `run_task`
  that asks "what's in my direct messages?", "what do I have open?" or "read me …" is answered
  from the caller's list or the thread (`sent: false`) and never posted. In the caller's DM the
  briefing names the current place as "one thread of the caller's direct messages, which hold
  several", and a DM `read_thread` result says it is one thread and points to the list.
- **Read any of your conversations by name.** `read_thread` takes a `title` (words of it, as the
  caller says it) or an `id` from a list and reads that conversation without moving the call,
  admitted by the same rule as a switch; with neither it reads the current thread. The briefing
  names the current thread's title ("in the thread \"Otter notes\""), and `NO_REFUSAL_RULE`
  forbids a generic "I'm just a language model / can't help" while a tool exists; a tool error is
  said as it is. The ChatGPT router sends "read me the last messages of the Otter thread" to the
  same titled read.
- **List results cannot be miscounted or mixed.** `list_conversations` and
  `search_conversations` answers carry a `summary` ("These are the 8 most recent of 253 open
  conversations; 245 more are not listed. When asked how many there are, say 253, and say you
  read only the most recent 8.") and, per row, its `number` and a `say` line with that row's own
  channel and status, so rows that share a title (call hubs) are never put under one row's
  channel (`LIST_ROWS_RULE`).
- A thread reached from a channel-wide search keeps the title the search showed, in the binding
  and the call record.

A call opened from a thread reads up to 40 recent messages (600
characters each) before the voice says anything. A call is bound to one conversation and one
thread at a time, or to none: an unbound call (the dashboard button) starts with the caller's
eight most recent open conversations in its instructions, together with how many open
conversations they have in all (so "how many do I have?" is never answered with the page size of
eight), and asks which to open. A channel
without a thread binds at the channel's **top level**: nothing is posted, and the first
`run_task` posts the spoken request as a NEW channel message ("🎙️ *Name (voice call):* …", what
a typed top-level @mention would be) whose thread the agent answers in and the call follows, so
members see the request, progress card and answer in the channel rather than inside a generic
"Voice call" thread.

**Where a call is written down (2026-12-01).** A call never posts its transcript or notices into
the conversations it works with; those get only the spoken requests. Instead:
- **The call record** — when a call starts, a thread opens in the caller's own direct message with
  the agent ("📞 **Voice call with the agent** — started …"). It gets a "📍 Hub in #channel" link
  each time a hub opens and, when the call ends, the whole call: duration, task count, voice
  cost, the channels with links to their hubs, every request with its status, a link to its
  thread and the start of its answer, and the full transcript (up to six messages).
- **One hub per channel** (`src/gateway/conversation-hubs.ts`, the `conversation_hubs` table) —
  the first time something is said in a channel or a request is sent to one of its threads, a
  hub thread opens in that channel ("📞 **Voice call — Name**, time … · [call record]"), owned by
  the caller. It gets a line per request ("🎙️ **Task 2** → [thread](link): …"), each outcome
  ("✅ **Task 2 finished** — [open](link)" with the first 300 characters, or "⚠️ … did not
  finish"), what was said in that channel when the call moves to another channel or ends ("🗣️
  **What was said**"), and a closing line with a link to the record. Moving between threads of the
  same channel continues the same hub segment ("📍 Now in [thread]"); coming back to a channel
  later in the same call continues the same hub. For a conversation in the caller's own direct
  message the record is the hub.
- **Spoken requests** are posted in their thread under the caller's name and picture, ending with
  "↪ from voice call", a link to the channel's hub. The hub is found or opened in the same queue as
  the top-level thread, so simultaneous requests keep their spoken order.
Without a record (the direct message could not be opened) the end summary goes to the current
channel's hub. Tools:
`list_conversations` (the caller's OWN conversations,
exactly the Activity list, most recent first, filtered by status and channel, 8 by default and
at most 20), `search_conversations` (title/channel words, optional channel filter; with
`everything: true` every agent thread of the named channel or the current one that the caller
can see, not only theirs — the same channel-wide rule as the chat tools; content inside messages
is a task for the channel agent), `switch_conversation` (an id from the list or a channel-wide
search, or a channel name to go to that channel's top level; re-authorized by `allows()` or the
channel-wide rule; leaving a channel posts what was said there into its hub; nothing is posted
into the conversation joined, and its recent messages come back to the voice),
`run_task` (posts the spoken request into the current thread under the caller's own Slack name
and picture as "🎙️ …", falling back to "🎙️ *Name (voice call):* …" — or
as the new channel message above — and runs an ordinary engine turn there **authored by the
caller**, origin `voice_call`, the thread's run queue, live progress, the usual footer, then
reports the result back as a `[gateway]` message; when the call has since moved to another
conversation the message carries no result and instructs the voice to announce in one sentence
that an answer is waiting there and offer to switch back — the content stays in the task summary
for `check_tasks` or after switching, 2026-11-17), `check_tasks`, `read_thread` and `end_call`. `voice_call`
is an interactive user origin that is deliberately **not escalatable**: an admin's spoken task
runs as Worker and answers tool prompts through the thread's approval cards. One call per person;
at most eight per gateway; at most twenty tasks per call and three in flight per conversation
(2026-11-17: the cap is per thread, so a backlog in one conversation never holds back a task for
another — those run in parallel, bounded only by the global run slots); a call ends after 60
minutes, after five silent minutes, on hang-up,
on `end_call`, or when the voice service drops. On every end the record receives the whole call
and every hub a closing line (above), the call's receipt lists the threads visited and the call's
hubs (each thread under the title the caller's Activity list shows for it, including the thread a
call was started from — fixed 2026-12-03: that first thread was listed untitled unless the call
moved back to it later; the thread is looked up by its exact id, so one older than the newest 20 of
the caller's threads keeps its title too; a thread outside the caller's own list stays untitled), the `usage` ledger gets a `gemini-live` / `voice-call` row priced from
the Gemini audio and text rates, one line describing the call (date, duration, conversations,
tasks) is saved to the caller's own DM channel memory when they have a DM folder, and
`voice_call_started` / `voice_call_bound` / `voice_call_ended` events are logged. Gateway
restarts end calls without a summary.

On a phone (`src/web/call-overlay.js`, 2026-11-17) the overlay holds a Screen Wake Lock while a
call is up (re-acquired whenever the page becomes visible again), and leaving the page
(`pagehide`, which a locking phone fires like a closing tab) no longer hangs up: a keepalive
request (CSRF token in its header, since 2026-12-05) calls
`…/end?grace=1`, which **suspends** the call (`suspend()`, event `suspended`) for 45 seconds; the
next audio chunk or a reconnecting event stream cancels it (`resumed`), otherwise the call ends
with "the caller's device went away" and the usual summary. The audio path is the original
AudioContext player: fixed-rate capture and playback contexts, each reply chunk started 20 ms
after the audio clock or chained on the previous one, straight to the context destination. Three
variants tried the same day — playback through a MediaStream-fed media element, a jitter buffer
with a backlog cap on device-rate contexts, and a looping silent keep-alive track — were rolled
back after they made speech scattered (the backlog cap dropped Gemini's ahead-of-time audio
bursts mid-sentence); none is in the product.

**Per-person voice preferences (2026-11-14).** Activity → Settings → **Voice calls** lets each
person set how the voice talks to them: a default **language** (empty follows whatever they
speak), a **style** (brief / conversational / thinking partner — the last listens while they
think aloud and asks one question at a time), **patience** (quick / normal / patient; mapped to
Gemini's end-of-speech sensitivity and silence window, so "patient" waits through pauses) and
free-text **instructions** of up to 2,000 characters, read at the start of every call after the
gateway's own rules. Stored on the person's own user record (`voicePreferences`, closed sets and
bounded text; `voice.save` in `src/gateway/user-settings.js`), never on anyone else's. The prompt
is also dynamic per caller: their name and role, their open conversations, the current thread's
messages and, for continuity, their last five "Voice call on …" lines read from their own DM
memory — never another person's folder.

## Admin controls for parallel agent runs (2026-11-13)

Settings → Agent defaults → **Parallel agent runs** exposes the global agent-run limit and
slots reserved for interactive requests. The card explains which requests use those slots
and distinguishes the agent-run limit from the running-container cap.
Interactive requests are live Slack, Teams and Google Chat turns plus foreground API requests;
schedules, background agents and continuations use the remaining capacity. Interactive turns
can use any free slot. Save applies immediately to existing queues without interrupting active
runs; lowering the limit drains existing holders before admitting more. Defaults remain eight
runs and two reserved slots, with legacy environment values used until an admin value is saved.
Reservation zero is supported; at least one slot remains available to background work.

## Separate channel-account Codex harness (2026-11-13)

A connected conversation account appears as **Codex (channel account)** (`codex-channel`)
in harness selectors, alongside gateway **Codex** (`codex`) and optional **Codex EU**.
Connecting an account selects its dedicated harness without locking other channel or thread
harness choices. Dedicated accounts require Enterprise and never substitute gateway credentials
or automatic failover. Their sessions, optional MCP selections and live relay identities are
separate, including concurrent runs while the channel default changes. Existing dedicated
channels, session ownership, pins and approved-harness policies migrate to the dedicated ID.

The HTTP Run API accepts `harness` as an alias for `engine`; mismatched aliases return 400.
POST/status/list/webhook responses expose both fields, with resolved/finished runs reporting
the actual harness. Requests for `codex-channel` require the target conversation’s connected
account, enabled harness, entitlement and approved-harness policy.

## Activity excludes bot-started live threads without warnings (2026-11-13)

Activity records successfully verified bot-started live roots as excluded discovery candidates.
They remain outside personal lists, do not trigger the partial-data banner, and cannot repeatedly
consume the root-repair batch ahead of older human threads. Failed or timed-out Slack reads still
raise the warning and remain retryable. Current access is rechecked before saving an exclusion.

In Activity Channel grouping, channel cards sort by their newest visible conversation activity,
including live updates, in both pinned and ordinary sections. Ties use channel name and ID;
status priority and individual pin priority within a channel remain unchanged.
Each section ranks its cards only from its own visible rows, so a newer ordinary conversation never
reorders the pinned channel cards, and a newer pinned conversation never reorders ordinary cards.

## Pinned Activity channels (2026-11-14)

Each Activity row has a **Pin channel** control beside its channel name. It saves the channel
for that viewer and moves all their open tracked conversations into **Pinned conversations**,
including Later and future conversations. Like individual pins, open channel pins stay visible
across status tabs and follow search. Completed conversations return to the ordinary Completed
view unless individually pinned. Status/channel grouping, counts and row controls still work;
threads appear once. Individually pinned conversations appear above conversations inherited from a
channel pin within each channel, ahead of status and recency ordering. In Status grouping,
individual pins lead inherited pins, with each tier ordered newest first. Channel cards show the channel name, open count and **Unpin channel**, and
remain available with “No open conversations” after the last open thread finishes. In Channel
grouping, pinning preserves the full channel card (heading, count, colour, thread guide and row
controls) above ordinary channels, including when only one channel is pinned or search leaves
just one visible. Populated channel cards replace the compact channel chip; empty pinned
channels retain their compact unpin control.

Channel pins persist across sessions, synchronize through Activity's live feed, and retain all
open pinned-channel threads beyond the ordinary feed cap. They are independent of individual
thread pins: unpinning either never removes the other preference. Pins never grant access,
expose another viewer's threads, change Slack reactions or complete/postpone work. Channel reads
and writes enforce current gateway admission and private-conversation membership; inaccessible
channel names disappear with their rows. Channel pin controls appear when their conversation row
is hovered or contains keyboard focus on devices with a fine pointer and hover support; their
space stays reserved to avoid layout shifts. Touch devices and empty pinned-channel cards keep
the controls visible.

## Pinned Activity conversations (2026-11-13)

Each personal Activity row has a Pin/Unpin button. Pinning moves the conversation into a
matching **Pinned conversations** table above the regular feed, with the same columns, live
status, clocks and Slack/Done/Later controls. The section appears only when a pin matches the
search; unpinning the last conversation hides it when no pinned channel remains. Pins remain visible across status tabs,
including after completion or postponement, while search applies to both tables. Regular
status/channel grouping and counts continue to describe the underlying conversations without
duplicating pinned rows. Pins are saved per viewer across sessions and survive the ordinary
history cap; every read/write enforces current ownership and channel access. Pinning does not
change Slack reactions, thread status or anyone else's dashboard.

With **Group by → Channel**, pins from multiple visible channels are grouped under channel
headings with pin-only counts, using the same channel/status/recency ordering as the regular
table. Search and unpinning update both tables' groups independently. A single visible pinned
channel has no redundant heading; switching to Status restores the flat pinned list by recency.

## Google Chat setup guide in Settings (2026-11-13)

Settings → Connection → Google Chat includes an expandable, numbered 11-step setup guide with
direct Google Cloud and official documentation links. It covers project creation, APIs, branding,
the JSON service account, Pub/Sub permissions, app configuration, gateway fields and a real reply
test. Step 10 explains Public URL versus the HTTP endpoint, the separate Google-generated app
identity, Save → Connect and Google's trigger configuration. Optional reaction approval and
troubleshooting remain separate. Native disclosure controls support keyboard navigation; long
resource names wrap on narrow screens. This is setup documentation; connection behavior is unchanged.

## Activity footer placement (2026-11-13)

The Activity footer and privacy links sit at the bottom of the window for empty or short
conversation lists. Longer lists push them below the content, without covering conversations
or action buttons. The layout follows the available viewport height on desktop and mobile.

## Optional queue controls preserve Activity status (2026-11-13)

Activity and Slack App Home ignore optional Steer/Cancel cards for messages already accepted
into the run queue. Accepted foreground or background work stays **Working**, including its
running clock; leftover optional cards alone leave the thread **Idle**. Required legacy
busy-thread/engine-switch decisions, questions and approvals still show **Waiting**.

## Activity as an installable web app (2026-11-13)

Every personal Activity page (Activity, Subscriptions, Settings, Passkeys and the sign-in page)
belongs to ONE installable web app, so Chrome and Edge offer **Install** and the dashboard opens
in its own window with the ChannelGate gate icon.

- **One manifest.** All Activity pages link `/activity/manifest.webmanifest` (id and start URL
  `/activity/app`, scope `/activity/`, standalone display, 192/512 px and maskable PNG icons
  served from `/activity/icon-*.png`). The app name is the agent's Slack display name followed by
  "· Activity" ("ChannelGate Activity" when unknown). The page CSP adds `manifest-src 'self'`.
  An Activity link opened while the app is running reuses its window where the browser supports
  `launch_handler`.
- **Stable start.** A session's own URL (`/activity/<id>`) is random and its cookie is scoped to
  that path, so the app starts at `/activity/app`: it resumes the browser's latest live session
  (a `cg_activity_app` cookie scoped to `/activity/app` holds only the session id, never its
  secret; the dashboard still requires the session cookie) or opens passkey sign-in. Restarts,
  expiry and a missing or malformed cookie all fall back to sign-in; the launcher grants nothing.


The personal Activity dashboard has a **Settings** page (`/activity/:id/settings`, beside
Activity and Subscriptions) where each person manages everything they can configure for
themselves, from a browser, without opening Slack Settings → You:

- **General** — their account (name, role, id), the dashboard theme (Match system / Light /
  Dark, saved to the account), quiet-thread reminders and **Mention me in replies** on/off (the
  same settings as the App Home toggles and `set_my_reply_mentions`) and a link to passkey
  management.
- **Connections** — their own Composio account (`composio-user`: token + label, replace, remove;
  informational in Composio SDK mode), their personal email accounts
  (add, edit, remove; IMAP and SMTP logins are verified first, blank passwords keep the stored
  ones).
- **MCP servers** — their personal custom MCP servers (`my-<name>`, public HTTPS only unless an admin approved a private host:port, Bearer or
  Composio consumer key, up to five; edit keeps the stored token; custom-header entries can be
  re-pointed or removed here and edited in Slack). The `mcp.save` API action also takes the
  write-only `headers` and `queryParams` lists with the same semantics as Slack and the admin route:
  an omitted list keeps the saved rows, an explicit `[]` clears them, a given list replaces them
  (a blank value keeps that row's saved value); the snapshot reports only how many are set.
  `query` is accepted as another name for `queryParams` (so `query: []` clears too); sending both
  with different contents is refused on the `queryParams` field. A malformed name is refused on the
  `name` field before the URL's address lookup, for personal and channel servers alike.
- **Variables** — their personal environment variables: add (hidden by default, readable on
  request), replace (keeps type and allowed servers) and remove. Values are write-only.
- **Skills** — the personal skill picker (the same list Slack offers; another person's personal
  skill is never offered).
- **SSH keys** — register, list and remove their own public keys.

Every change goes through `src/gateway/user-settings.js`, which uses the same stores, validation,
audit events and live-relay revocation as Slack Settings → You; Slack's personal skill picker now
calls the same helper. `GET /activity/:id/api/settings` returns a masked snapshot (configured /
last4 / names, never a value); `POST /activity/:id/api/settings` takes one action from a closed
set, requires the Activity session, Origin and CSRF token, changes only the session owner
(caller-supplied owners and roles are ignored) and rechecks the session after slow work (DNS,
mail logins) before writing. Its JSON limit is 48 KB so a 16 KB variable value fits; other
Activity routes keep 8 KB. A refusal returns `{ error, field }` and the page keeps the form and
its non-secret fields; every write-only box (password-type inputs such as a token, consumer key or
mail password, and a variable's value) is emptied and typed again, as in Slack Settings. Losing
access clears the page.

## Personal automatic reply mentions (2026-11-13)

Each user controls whether completed replies automatically mention them in shared conversations.
New users start with mentions **off**; a one-time migration keeps them **on** for existing users,
preserving any explicit choice. Change **Mention me in replies** in Slack App Home →
**Help & settings**, ask the agent to turn your reply mentions on or off, or use the admin
**Users** drawer. The preference follows the person's authenticated platform account across
conversations and persists after restart. Direct messages omit automatic tags even when enabled.

Slack streaming, one-shot, overflow and fallback delivery respect the preference; Teams and
Google Chat use it before adding their native requester mention. Explicit mentions written in an
answer remain available. The `set_my_reply_mentions` tool changes only the verified requester's
setting; agent principals and untrusted API attribution cannot change another person's preference.

## Voice auto-start in agent threads (2026-11-19)

Each user can turn on **Start on voice clips in agent threads** (off by default). With it on, a
voice clip that person sends as a reply in a Slack thread where this agent posted most recently
starts a turn without an @mention or 🤖 reaction. The clip is transcribed and answered exactly
as if the person had mentioned the agent: same authorization, transcript post, busy-thread choice
and the person's own credentials. It never applies to a top-level channel message, a DM (which
needs no mention anyway), a clip whose text mentions someone, or a thread where another agent
spoke after this one. A thread this agent never spoke in, one it cannot read and one longer than
1,000 messages are skipped too, so the person mentions the agent there instead. Opted-out authors
cost no extra Slack call. Change it in Slack App Home → **Help & settings**, on the Activity
dashboard → **Settings**, or ask the agent (`set_my_voice_auto_start`, which changes only the
verified requester). Slack only; Teams and Google Chat still need a mention.

## Admin sign-in remedies are shown (2026-11-25)

When the private identity code for admin sign-in cannot be sent (no chat transport, or access
changed), the sign-in page shows the reason and remedy instead of "internal error". Only errors the
gateway deliberately marks as safe to show keep their message on a server-side status; everything
else still answers a bare "internal error". → TEST-PLAN: Admin sign-in remedies are not masked.

## Installed-app passkey sign-in (2026-11-14)

On macOS, installed Chromium Activity apps continue passkey sign-in in a regular browser tab
outside the app's scope (`/activity-sign-in`), allowing the browser's usual iCloud/password-manager
prompt. The app checks for the resulting session for up to five minutes and resumes automatically;
returning focus also checks immediately. The tab and app must use the same browser profile.
The existing WebAuthn verifier, required user verification, session lifetime and cookie boundaries
are retained. Only a destination is returned to the app; no credential or bearer token is passed
through a URL or window message. Normal browser sign-in remains in the current tab. Passkey
management is available under **Settings → General**, with no separate header or footer entry.

## Apple app-site association for the iPhone app (2026-11-18)

`GET /.well-known/apple-app-site-association` (`src/web/app.js`, mounted ahead of the admin auth
stack and the Host guard) answers `{"webcredentials":{"apps":[…]}}` as `application/json`, no
redirect, no session, `Cache-Control: public, max-age=3600`, so iOS (through Apple's CDN) lets the
ChannelGate iPhone app with a `webcredentials:<public host>` entitlement use this gateway's Activity
passkeys. The app identifiers (`<Team ID>.<bundle id>`, comma or newline separated) come from the
`appleAppIds` setting (Settings → *iPhone app identifiers for passkeys*; the admin API validates
each id against `APPLE_APP_ID_PATTERN` and stores a normalised comma list) or, when the setting is
empty, `GATEWAY_APPLE_APP_IDS`. With neither the endpoint answers 404 with `no-store`, so Apple's
CDN never caches an empty or redirected file; previously the path fell through to the admin login
redirect, which Apple reported as `SWCERR00401 Bad JSON content`. Nothing in the file is secret:
it is listed back by `/api/settings` and republished by Apple.

## Activity passkey sign-in (2026-11-13)

Existing administrator passkeys also sign into `/activity/login` as the administrator's linked
Slack user, with no second enrollment. Activity login issues only Activity authority; an
Activity-only passkey cannot sign into administration. Admin credential counters and last-use
times use the canonical admin store; account revocation, disabling, unlinking, demotion or key
removal invalidates the derived Activity access. Open login ceremonies snapshot admin account
versions and the Slack workspace so later revocation or a workspace switch cannot admit them.

The main admin sidebar has a **My Activity** button, separate from the Activity audit history.
It uses the current linked, non-bootstrap administrator browser session to open that user's
private dashboard without another passkey prompt. API keys and caller-supplied identities cannot
use this handoff. Foreign Origin/Referer and explicit cross-origin Fetch Metadata are refused,
including same-site sibling-origin requests without an Origin header. Admins who already have
passkeys see an existing-key notice and an admin passkey-management link on the Activity Passkeys
page, instead of being asked to add another key.

Approved Slack users can open their private Dashboard link, choose **Settings → General → Manage passkeys**, and save a
passkey for future visits. **Activity sign-in** (`/activity/login`) uses a discoverable passkey
without asking for a username. Expired launch links and expired dashboard pages offer the same
sign-in. The Passkeys page lists and removes the viewer's keys, with up to ten keys per account;
a new Slack Dashboard link remains the recovery path when no saved key is available.

Activity credentials persist in SQLite and belong to one viewer, Slack workspace and configured
public origin. Every ceremony requires user verification, a five-minute browser-bound challenge,
and the current user's admission and live Slack connection. Enrollment and deletion also require
the existing Activity session and CSRF token. Passkey sign-in creates a thirty-day Activity session
(2026-11-17; twelve hours before) and its path-scoped HttpOnly cookie, persisted across restarts.
Opening Activity from a signed-in admin dashboard session also creates a thirty-day session
(2026-11-20; twelve hours before), still revoked when that admin account's auth version changes. Removing a key invalidates
sessions opened with that key. Activity-only credentials retain their limited scope.
The existing ten-minute Slack launch links retain their original reusable lifetime.

## Compact Activity monitor with dark and light themes (2026-11-13)

The personal Activity dashboard is a compact monitor in the channelgate.dev style (Geist and
Geist Mono, self-hosted under `public/fonts/`), built to stay readable in a corner of the screen.

- **Header.** The ChannelGate gate mark and the agent's own name, read from the Slack bot's profile (display name,
  then real name, then the bot handle; cached for an hour per bot user, never blocking the page),
  so each installation shows its own name. The live-connection state sits under the name. Each
  connected subscription is a short coloured usage line with its percentage (green, then amber
  from 75%, red from 90%); below 640 px the lines become small rings. Hovering one shows the window
  and its reset time. Activity / Subscriptions navigation and a theme switch complete the bar.
- **Themes.** Dark and light, following the operating system by default. The switch pins the
  opposite theme, and switching back to the OS's own choice returns to System. The choice is
  saved to the viewer's account (`POST /activity/:id/api/theme`, CSRF and the same admission as
  every Activity write; `system`, `dark` or `light` only) and rendered on the `<html>` element
  before first paint.
- **Status colours.** One colour per status, used for the dot, the label, the tab dot and the
  group header: Working blue (with a pulse), Waiting amber, Error red, Idle grey, Later purple,
  Completed green. Orange is reserved for the brand.
- **Table.** Compact rows with Conversation, Channel, Status and Last columns. Titles wrap to at
  most two lines. Each row starts with a 3 px bar in its status colour, and alternate rows carry a
  clearly visible band (stronger on hover). Text is high-contrast: every title, Idle and Later
  included, uses the full text colour (only Completed titles are softened); channel names, times,
  column headers, group labels and tab counts use brighter secondary colours, and every secondary
  text colour meets WCAG AA (4.5:1) on each page surface in both themes. Each status
  group is labelled on its first row with its count, in the viewer's saved group order. Working
  rows show a live running clock in the status label ("Working 4m 12s"), measured from the
  earliest accepted turn still running in that thread (`workingSinceMs` in the snapshot);
  waiting turns carry no clock. Last shows relative time ("now", "5m", "3h", "2d", then a short
  date), with the full date on hover. The channel name links to the conversation in the Slack app
  (`slack://channel?team=…&id=…`; Ctrl/⌘-click opens `app.slack.com/client/…` in a new tab). Only a
  validated workspace id and a bare Slack conversation id are linked; Slack enforces access.
  In Channel grouping, clicking a channel card's heading opens that channel the same way (the
  heading underlines on hover and is keyboard-focusable); a heading whose conversation cannot be
  linked, and a Status heading, stay plain text.
- **Actions.** Three icon buttons with accessible names: the Slack logo opens the thread in the
  Slack app (Ctrl/⌘-click opens the same thread in the browser instead, replacing the separate ↗
  button), ✓ marks it done (↺ reopens), ⏸ moves it to Later (▶ resumes). They appear on hover or
  keyboard focus, stay visible on Waiting and Error rows, and are always visible on touch screens.
- **Responsive.** Below 980 px the Channel column narrows (90–125 px) and stays visible; below 1100 px a row shows Open and Done plus a More button for the other actions. Below 640 px rows become two lines
  (title and time, then status, channel and actions), the search moves above the tabs, and the
  navigation moves under the header. Group order, Mark All Done and Load older threads are in the
  footer.

## Activity live updates survive large snapshots (2026-11-12)

The personal Activity dashboard's live stream (`GET /activity/:id/stream`) keeps one connection
open regardless of snapshot size. When a `threads` event exceeds the socket's write buffer, the
server waits for the buffer to drain (bounded by `drainTimeoutMs`, 30 s by default) instead of
closing the response. A browser that stops reading for longer than that, or whose connection
closes, is still dropped. Previously any snapshot above the high-water mark closed the stream on a
healthy connection, so the page cycled between **Reconnecting…** and **Live updates** every two
seconds (the stream's `retry` hint) and refetched the same snapshot on every reconnect.
Whichever way a stream stops (drain timeout, access ended or the browser closing), it releases its
poll timer, change subscriptions and connection slot at once and writes nothing more, and a browser
that is not reading has its connection closed (at once on a drain timeout, after `drainTimeoutMs`
once access has ended), so a stalled browser cannot raise write-after-end errors, hold buffered
snapshots or block the owner's next stream, and the page clears
its tab and footer totals along with the rows when access ends (2026-11-25).

## Postpone conversations in Activity (2026-11-12)

My Activity includes a **Later** tab and compact **Later** row buttons (purple ⏸ icons since
2026-11-13). Row actions group Open in Slack, and Done with Later/Resume; both groups wrap within the
cell without clipping, including tablet widths. **Delay for later** moves an owned conversation out of
Active; **Resume** restores its current Working, Waiting, Error or Idle status. Later remains in
All open and persists across ordinary thread replies, bot replies, history refreshes and gateway
restarts. A fresh human message addressed to the agent restores Active and removes the bot's root
clock: public/private/group conversations require an explicit @mention of this agent; a DM to the
agent is already addressed to it. Messages mentioning another agent, old deliveries, edits,
deletions and background outcomes do not resume it. Postponement has no timer and does not stop
running work. Done/Reopen clears it.

The root owner's native **👎 answer-feedback button** also moves the conversation to Later,
including an explicitly completed conversation, and privately confirms the change. Other readers
can still leave feedback without changing the owner's list. The existing **👍 feedback → Done**
behavior is preserved. Button values cannot choose another channel/thread; every mutation checks
current ownership, conversation admission, private membership and sudo access. Browser changes
also require the personal Activity session, Origin and CSRF token. Moving to Later adds the bot's
🕒 (`clock3`) reaction to the main Slack post, including from an answer's 👎 button. Resume,
Reopen, a fresh human message to the agent or completion removes only the bot's clock; human clocks remain. Saved choices survive
Slack failures and the bounded marker worker retries after restart/reconnect. Previously postponed
threads receive a clock after upgrade. Clock reactions are display markers, not action triggers.

## Native fork fallback (2026-11-12)

A native fork (same engine, `/fork`) clones the
engine's own session and reads no Slack history up front. It records where that history is (source
thread, request timestamp, queued-fork cutoff). When the engine refuses the fork before any tool
runs — Codex's `thread/fork failed: invalid paginated history lineage … missing source rollout`,
observed on 0.162.1 for a long compacted thread whose rollout file and index row both exist —
the gateway reads that history lazily with the same cutoffs, runs the same turn as a fresh session
on the SAME harness with the copy in front of the request, prefixes the answer with a visible note,
releases the source thread's queue and records the child's own session. Never a cross-engine
failover, never a resume of the provisional fork id; a clean source continues on the request alone.
`run_fork_fallback` is logged with the source session and the engine's error. Restart recovery of
a queued native fork carries the same descriptor.

## Schedules in archived channels and undeliverable results (2026-11-12)

A schedule whose channel is archived (the bot was removed) neither runs nor delivers: on its due
minute, or when it holds a saved result or an interrupted execution, the saved state is retired with
`executionState: "undeliverable"` (the run ledger records delivery `failed` with the reason
"channel archived (bot removed)"), the row stays enabled with a `paused: channel archived…` status
written once per archival (one `schedule_paused` event, kept across later cron fires of the archived
channel), and it runs again on its next due minute after the bot is re-invited.
A permanent Slack delivery error on a saved result (`channel_not_found`, `not_in_channel`,
`is_archived`) retires that result the same way, marking the run's delivery `failed`
(`errorKind: "delivery"`), instead of retrying every minute; transient errors keep the saved result
and retry on the next minute as before.

## Optional Codex EU and Claude Extra harnesses (2026-11-12; expanded 2026-11-14)

Settings → Engine & runtime includes independent **Codex EU** (`codex-eu`) and **Claude
Extra** (`claude-bedrock`, retained for compatibility) options, disabled until explicitly enabled. Their setup cards show
the exact host-terminal commands, with a **Copy command** button for each harness and separate
default model/effort controls. Copy confirms success, supports HTTP clipboard fallback, and
shows manual-copy guidance when browser clipboard access is denied. After setup,
enabled and channel-approved harnesses appear in the existing runtime and `/model` pickers.
The `/model` introduction and scope guidance refresh their harness list with live settings and
channel approvals, including toggles changed after gateway startup.
Each uses its own login and session directory, cold processes, and no automatic failover edge.
Missing configuration fails with its own setup remedy instead of borrowing another account.

Codex EU reads only its dedicated host `CODEX_HOME`; the operator chooses the intended ChatGPT
workspace during device sign-in. ChatGPT subscriptions including Pro Lite are accepted; Enterprise
is not required. EU data and inference residency depend on the workspace’s available controls and configuration:
the option's name and separate login do not establish those controls. Container authentication
uses a distinct access-token relay, keeping it separate from the default and per-channel Codex
logins, including concurrent threads.
Container turns require proxy egress; the dedicated EU credential file is never mounted, even
in legacy bridge mode. Direct-host `/sudo` remains available to authorized administrators.

Claude Extra uses the same Claude Code CLI with an independent login and transcript directory.
Its existing `engine-state/claude-bedrock` directory is retained, so a subscription already signed
in there stays usable without copying or moving refresh tokens. Run the displayed isolated
Claude command and sign in normally for a separate Claude subscription, or run `/setup-bedrock`
for AWS. With no Bedrock configuration, only that directory's Claude OAuth login is admitted;
the default Claude login, a gateway setup-token and ambient API keys are never substitutes.
Container subscription turns use their own destination-bound access-token relay, separate from
regular Claude, while the refresh token stays on the host. A subscription routes to Anthropic;
it does not establish AWS or EU residency. Subscription usage limits remain the account's own.

An AWS/Bedrock terminal configuration selects Bedrock and must supply an **Amazon Bedrock API
key**, AWS region and optional model pins. Partial or malformed AWS setup fails instead of
borrowing an OAuth login. This integration supports bearer API keys; AWS profile/SSO and IAM
SigV4 signing are not supported. Only reviewed provider environment values are imported;
gateway permissions, hooks, MCP and instruction settings remain authoritative. The proxy swaps
the bearer key only on the configured regional Bedrock endpoint, with no Anthropic credential
accompanying it. Tokens are retained; AWS dollar cost remains unknown rather than using
Anthropic prices. The `opus`, `sonnet` and `haiku` aliases work in both modes; native model IDs
must match the configured provider.
Chat continuation resumes the extra harness's own sessions. Container terminal takeover
currently returns explicit guidance to continue in chat; host-terminal setup is independent.

## Mark all Activity threads done (2026-11-12)

Slack Home Activity and the personal browser Activity dashboard include **Mark All Done** with
an explicit confirmation popup and Cancel. Confirmation marks all the viewer's open indexed
agent threads across channels, including other pages and threads outside the current filter or
search. Completed, foreign, inaccessible and unengaged threads are excluded; every target needs
fresh root ownership and current gateway, private-membership and sudo access. Browser mutations
also require the current personal session, same-origin CSRF and explicit confirmation.
Completion uses the existing shared Done state and durable root ✅ queue; running work continues.
The result reports marked, skipped and failed counts, and failures can be retried. Slack Home states
all three counts every time, zeros included ("Marked 230 threads done. 1 skipped (already done or
unavailable). 0 failed."), and adds the retry hint only when something failed. Duplicate
submissions are serialized per viewer. Cancel/Escape performs no mutation. Unindexed historical
conversations are not scanned or backfilled by this action.

## Close all threads in one Activity channel card (2026-12-02)

When the personal browser Activity dashboard is grouped by **Channel**, every channel card heading
carries a **✓ Close all** button. It appears while at least one loaded thread in that channel is one
the viewer can close, and never in the Completed or Hidden views. Pressing it opens a confirmation
that first asks the server how many threads it will close and then says so — "Close 5 threads in
#channel?" with a "Close 5 threads" button — or reports that nothing is left to close. The count
and the close itself cover every open thread the viewer started in that channel, including other
pages and threads outside the current filter or search; hidden threads, threads they already
marked done, conversations started by someone else and **pinned** conversations (a pinned thread,
or every thread of a pinned channel, which sit in the Pinned section) stay unchanged; Pinned cards
carry no Close all button, and pins are re-read when the close runs. Confirming runs the same
checks and the same shared Done state as **Mark All Done**, limited to that one channel
(`POST /activity/<session>/api/completion-channel` with `preview` or `confirmed`; same-origin,
CSRF and the live session are required, and a supplied owner or thread list is ignored). The
result reports marked, skipped and failed counts and can be retried. Cancel and Escape write
nothing, and the two bulk actions never run at the same time. It works for Slack, Microsoft Teams
and Google Chat channel cards alike; on Slack the root ✅ follows through the existing durable
queue. Running work continues, and its row stays Working until the run ends.
The button stays on screen: it sticks to the table's visible right edge when saved column widths
make the table scroll sideways. Row actions keep fixed slots — a row that cannot offer Done or
Later (a conversation someone else started, a hidden one) leaves those slots empty instead of
shifting Open and Call — on desktop, and for Done in the collapsed tablet/phone row.

## Green check on liked Slack answers (2026-11-12)

When the conversation owner clicks an answer's native 👍 feedback button, the bot also adds
✅ to that exact answer, alongside the existing thread-root completion marker. Repeated clicks
are harmless. Reopen removes the root marker; the answer's check remains as historical feedback
and cannot complete the thread again. Human checkmarks still count. Existing ownership and
access checks apply. Failed answer decoration preserves Done and can be retried by clicking 👍
again; only the root marker has a durable automatic retry queue. No extra engine call is made.
Feedback also marks the selected answer when Slack supplies its timestamp in the action
container rather than the message object, with the same verified thread and owner checks.

## Reopen completed Slack threads on a new prompt (2026-11-13)

A fresh authorized human message addressed to the agent in a completed indexed thread reopens it and
removes the bot's ✅ from the main/root message. Shared conversations require an explicit
@mention; DMs accept direct messages, including attachments. Activity returns to the current
runtime status and shared reminder eligibility resumes. Old root/reply reactions and delayed
bot marker events cannot close it again; a new completion action can. Bot replies, background
outcomes, edits, ordinary shared replies, duplicate envelopes and messages older than the saved
completion leave it closed. Other people's reactions and historical answer checks remain.
Current gateway admission, private membership and /sudo access are checked before reopening.
Root-marker removal uses the existing durable retry queue after API failures/reconnect/restart.

## Visible completion on Slack thread roots (2026-11-12)

Completing an indexed agent thread through a ✅/✔️ reaction on its root or any reply, the
owner's positive answer feedback, Slack Home Done, or the personal Activity dashboard Done
adds the bot's `white_check_mark` reaction to the thread's main message. The check makes completed
work visible in the channel. Reopen removes the bot's marker and preserves other people's reactions.
Removing the last completion reaction reopens reaction-only completion; the mirrored bot check
cannot keep itself complete. Manual Done remains durable. Pending marker writes retry in bounded
batches after API failures, reconnects and restarts. Existing ownership, access and CSRF rules apply.
Requires bot scope `reactions:write`; existing installations missing it must add it and reinstall
the Slack app. Completion is saved even while the Slack marker is pending. No historical Done
backfill is performed; subsequent completion changes or pending writes synchronize their roots.

## Slack thread titles in Activity (2026-11-12)

Renaming an indexed agent thread in Slack updates its title in Slack Home Activity and the live
browser Activity dashboard, including search. The existing `agent_session_title_changed` event
updates local state and notifies open dashboards; no history polling, Slack API read or engine
turn is added. The app must subscribe to this event (included in the supplied manifest).
Explicit titles survive passive root refreshes and daemon restarts. Duplicate or older events
cannot replace a newer title; renames leave ownership, completion and last-message dates intact.
Unknown/unindexed roots are not created from title metadata alone. Changes made before the app
receives rename events are not backfilled; rename an existing indexed thread again to synchronize it.


## Provider subscription usage (2026-11-12)

Admin → **Subscriptions** (`/subscriptions`) lists every license that is switched on, using the engine
registry. Every sign-in shows its OWN account's provider-reported quotas: Claude, Codex, Codex EU,
each admin-added Codex or Claude sign-in license, and Claude Extra when it holds a Claude
subscription. A dedicated sign-in is read only from its own directory, with no fallback to the
default login or an API key; one that is not signed in gets a *Not connected* card. Cards are
titled like every other surface names a license ("Codex EU", "Claude Code · <license name>", the
harness alone for an unnamed default sign-in), raw provider plan ids are shown as words
("Business Pro Lite"), and a status badge never wraps. Licenses that cannot have an account-wide
quota — *Codex (channel account)*, where each channel uses its own account, provider/API-key
licenses and Qwen — are one line each under **No subscription quota** with the reason, instead
of an empty card. Disabled
harnesses disappear on the next read. Each quota card displays the known plan, session/weekly/model
or review limits when reported, percent used/remaining, reset countdown plus local reset time,
and last successful/check timestamps. These are account-wide provider limits, including usage
outside ChannelGate; Overview remains the token and estimated API-cost ledger.

Activity users can open **Subscriptions** beside **Activity** in their existing private browser
session. The Activity overview omits the redundant heading and subtitle and shows compact usage
bars only for actual subscriptions, using the highest reported window per harness and naming that
window. Admin and viewer detail pages share compact quota cards, plan badges, countdowns and local
reset dates. Subscription cards use larger text on desktop and mobile: 18px names, 22px usage
values, and 13–15px account/reset details. Each subscription card also shows the login email and workspace name when available.
Claude account metadata comes from the same bearer's read-only OAuth profile; Codex email comes
from its usage response/current token and workspace names require an exact selected-account match
in the read-only accounts response. Missing metadata says Account unavailable rather than borrowing
another login. Only display email/workspace are shared with approved viewers, never account IDs,
credential paths or token claims; profile failures leave quota readings usable. Claude structured model limits (including Fable) and provider-reported reset allowances
are included; reset credits show their grant expiry dates when reported. These are reset-credit
expiries, not subscription renewal dates; plan prices or subscription end dates are never inferred.

The admin-only, no-store `GET /api/subscriptions` and Activity-session-scoped
`GET /activity/:id/api/subscriptions` share one reader. The latter intentionally shares organization
quotas with every approved Activity viewer, with no administrator privileges; it requires the
matching private session cookie, rechecks admission after provider latency, and retains the fixed
12-hour session deadline. Other users' conversations and admin configuration stay inaccessible.
The reader obtains existing access tokens through the canonical login/relay helpers. Codex reads reset-credit details through a separate fixed read-only
endpoint only when its usage summary reports available credits. Claude reads reset grants through
the official CLI's usage query, identifying itself as the Claude Code CLI at the image's pinned
version (`claude-cli/<containers/versions.json pin> (external, cli)`): Anthropic answers the reset
block only to that surface at a current version, and anything else gets an ineligible block with no
grants. An ineligible block shows no reset count rather than "0 available". Grants are grouped
like the provider's own usage page — one row per kind (Weekly, Fable, 5-hour, Full) and expiry,
with the summed count — and the provider's promotional grant titles are not shown. Fixed HTTPS destinations, redirect refusal, a ten-second timeout,
a 256 KiB response cap and an allowlisted projection keep credentials and raw provider responses
out of the browser. The reader never starts an engine turn, refreshes tokens or changes login
files; the admin-only Renew and Sign in again actions on a card do, on request (see "Renew or sign
in again from Subscriptions").
API-key, missing, expired, unsupported and failing-provider states are explicit; missing quotas
are never fabricated as zero. A failed read may show a clearly stale last successful reading
for the same login, but a rejected/expired/changed login cannot inherit another account's data.

One gateway-wide in-memory cache serves admin and every Activity viewer. Ten-minute per-harness
entries coalesce concurrent checks, include failures and honor longer
provider Retry-After cooldowns (up to one hour). Manual refresh shares the cache. Browser polling also waits ten minutes and
stops when the page is hidden or left; direct entry, reload and Back/Forward are supported.
Provider usage endpoints may change or reject setup-token scopes; the affected card explains
unavailable data while the other provider remains usable. No additional provider login is stored.


## Private live Activity dashboard (2026-11-11)

The personal browser dashboard offers **Group by → Channel / Status** beside the filters.
Channel is the default for all viewers without a saved grouping preference, including existing
users. Explicitly saved Channel or Status choices remain in effect.
Channel grouping lists channels alphabetically with a heading and visible conversation count,
keeping the viewer's status order and newest-first ordering within each status. Channels are
identified by ID even when their names match. Search, filters, live updates and thread actions
work in either view. The grouping preference is saved per viewer across sessions/devices;
saving failures keep the previous view and offer retry. No browser storage or engine call is used.
In Channel view every channel is a rounded card: a tinted header bar with a colored channel dot,
name and count, and its conversations indented beneath it on a tree line whose node dot shows
each thread's status color. A channel keeps the same color between visits (eight-color palette
keyed by channel ID); two cards directly above each other never share one. Multi-channel pins use
the same cards. Status view keeps the flat table with labeled sections.

Within each channel (or in Status view), open conversations follow **Error → Waiting → Working
→ Idle**, with newest messages first within each group. The footer **Group order** button
opens a keyboard- and touch-accessible dialog with up/down buttons, Cancel, Save order and Reset
to default. Saving stores only the authenticated viewer's preference in their user record; the
order follows them across browser sessions/devices and live snapshots. Draft moves apply only
after a successful save. Status filters and search retain the chosen order; Completed stays separate.
The preference endpoint requires the same session, current admission, Origin and CSRF protections
as other personal Activity actions. No browser storage or engine call is needed.

Slack Home → Activity offers **Open live dashboard** as the rightmost button in the navigation
actions row, after **Help & settings**, when a Public URL is configured. It opens a
responsive browser table of the viewer's own agent threads, with search, status filters, Working
spinners, labeled status colors (Working pink, Error red, Waiting yellow, Completed green,
and Idle muted), last-message dates, Open thread and Done/Reopen. Completed work
is hidden from open filters except while that thread is actively Working or Waiting. Live status
takes priority in the browser, then the previous completion marker returns when work ends;
Slack Home completion and reminder suppression stay persistent. A finished agent response in an
open thread becomes Idle until explicitly completed.

The existing daemon serves the page with vanilla JavaScript and Server-Sent Events, without a new
service or frontend dependency. Local thread and accepted-run changes push updates; a one-second
local fingerprint also detects runtime transitions, including resumed completed threads. Refreshes
do not scan Slack history or resolve every link. If a queued/active agent thread lacks an index
entry, a snapshot repairs at most ten live roots using one-message Slack lookups, coalesced per
client with a fifteen-second retry delay and a two-second total read-wait budget per snapshot.
Pending reads/results are reused after a timeout. Each lookup checks current access before and after;
ownership comes from the human root, never the run author. Indexed roots stay local on refresh.
Private membership is rechecked on snapshots and at least every 15 seconds while connected;
Open resolves a cached real Slack permalink after fresh authorization. Disconnected streams retry.
In the personal browser dashboard, **Open in Slack** and the conversation title open the native
Slack app with `slack://channel`, targeting the latest reply inside its thread pane without
Slack's web launch page or a new browser tab. The browser may ask permission to open the app.
The **Open in Slack** control is an icon button with the Slack logo. Ctrl/⌘-click on it opens the
same thread directly in the Slack web client in a new tab
(`https://app.slack.com/client/<team>/<channel>/thread/<channel>-<root ts>`, after the same fresh
access checks), not the workspace permalink, which stops on Slack's "Redirecting… / Launching" page
with an extra "open this link in your browser" step (the separate ↗ button was removed on 2026-11-13).
The controls keep consistent spacing and padding on desktop and mobile.
Both routes use the same fresh access checks. Each click reads the root's live `latest_reply` metadata
(`conversations.replies`, limit 1), preserves the exact Slack timestamp, and obtains that message's
permalink. If Slack omits optional latest-reply metadata on a nonempty thread, the click paginates
replies completely before choosing the newest message. New replies are picked up on the next click
without dashboard reload; no-reply roots still open with explicit thread context. Missing roots,
changed owners, malformed metadata or incomplete pagination do not redirect; current access is
rechecked after the Slack lookups. Refreshes add no Slack reads.
The snapshot is bounded to 1,000 authorized threads and indicates truncation.
The browser's **Load older threads** button runs the same explicit 100-candidate discovery as
Slack Home, then refreshes the current view without resetting search or the selected filter. It
shows loading, exhaustion and retry states; duplicate clicks are suppressed and the same viewer's
history actions serialize. The index is persisted in SQLite across reloads/restarts, independent
of retained engine sessions. Completion and current access still determine which rows are shown.
Only the authenticated viewer can request discovery, with Origin/CSRF/session checks and access
revalidation after Slack reads. Automatic browser snapshots and SSE never scan historical sessions.

Activity and its private-link landing page use the ChannelGate admin brand: dark teal surfaces,
light teal supporting text, self-hosted Poppins, the existing #makeitfuture. wordmark and ChannelGate
label, and orange accents for selected filters, focus and the title underline. Brand fonts and
favicon reuse public login assets; no external font service or administrator stylesheet is needed.

A private Home button carries a ten-minute, reusable bearer grant in a URL fragment. The landing
page removes it before exchanging it for a twelve-hour HttpOnly, SameSite cookie scoped to one opaque
dashboard path (Secure over HTTPS); a passkey sign-in instead issues a thirty-day session (2026-11-17). The same launch link can be opened repeatedly until ten
minutes after creation; opening it never extends that deadline, and every exchange rechecks current
authorization. The browser can continue loading and refreshing after the launch link expires,
including reloads, until twelve hours after its own exchange; requests never extend that session
deadline. Its private reply text says “This link expires in 10 minutes.” followed by an
Activity hyperlink that can be copied; the hyperlink and Open my Activity button share the same
private launch URL. Grants and streams are bounded per viewer and globally and live only in daemon
memory; sessions are bounded the same way but persist in the `activity_sessions` table
(migration 58, `src/web/activity-sessions.js`: only the sha256 of the cookie secret, the owner,
workspace, origin, passkey or admin reference, CSRF token and expiry), so a gateway restart no
longer signs anyone out of the dashboard or the installed app. Every request still re-checks the
owner's approval, the passkey's existence and the admin account's version, which is what revokes a
long session. No administrator cookie or API key grants
dashboard access. Origin/Host checks, nonce CSP, no-store/no-referrer headers and CSRF-protected
actions apply. Page/API/stream/action requests recheck current user admission and Slack workspace;
thread access additionally requires root ownership, gateway access, private/DM membership and sudo
authority. Expired/revoked access clears browser rows. The existing admin `/activity` stays separate.
Launch links are credentials: forwarding a still-valid link grants its holder this limited view until
expiry or revocation, so they belong only in the viewer's private Home or an ephemeral reply,
never a public channel.

## Slack Home sections (2026-11-11)

Slack App Home has Activity, Connections, Skills, Channels and Help & settings navigation, with Activity selected
when Home opens. Each view highlights its selected section and loads only that section's content.
Activity contains only My threads; Help & settings contains reminder preferences, command/runtime
guidance and gateway/about information, including the administrator's UI pointer. Connections shows
personal/shared connection status and personal Composio controls; Skills shows personal grants and
organization-wide counts; Channels lists currently authorized visible conversations. Connection
save/disconnect returns to Connections, thread controls stay in Activity, and reminder changes stay
in Help & settings.
Navigation uses the authenticated clicking viewer, without a shared selection or new user setting. A
navigation callback whose actor id or tab value is not a string (a number, object or array — `["activity"]`
included) is ignored: nothing loads and nothing is published. Every other Home control (reminder,
mention and voice toggles, the Composio key modal and Clear, the My threads controls) refuses a
non-string actor the same way, before any user-record write.

Activity automatically checks local thread/runtime state every 15 seconds and republishes when
status, completion, last-message date, title or the viewer's indexed threads change. The selected
filter/page are preserved, and every refreshed render rechecks current access. Unchanged pages
make no repeated Slack history requests. Other Home sections and the native Messages tab pause
Activity refresh; reopening Home resumes it. At most 200 recent viewers are observed per Slack
connection, with independent non-overlapping timers, transient-error retry and serialized writes.
Disconnecting stops old timers and drains pending writes. Manual Refresh remains available to
reconcile reaction events missed while offline.

Activity navigation and automatic updates verify the visible page without scanning historical
sessions or rotating through offscreen threads. An empty index bootstraps history; Refresh and
Load older threads explicitly index up to 100 unindexed historical candidates per action,
newest first across accessible channels; reconciliation of indexed threads remains separately
bounded. Thread evidence is cached for up to 30 seconds per Slack client and invalidated by stored message/completion changes. Immutable
permalinks are reused; concurrent reads are deduplicated, failures are not cached, and inspection/
link work shares a four-read budget with bounded caches. Admission, private membership and sudo
access are still checked afresh for each render, and completion actions still verify their live
root. Refresh bypasses evidence reuse. History/force options apply to one publication, so subsequent
automatic updates return to the fast path.

## Personal Slack thread list (2026-11-11)

Slack App Home → Activity includes **My threads**, a personal paginated list of gateway-engaged
Slack threads whose root was posted by the viewer. Rows have divider lines, the original thread
link on a shortened title, inline channel/status/actual last-message date, and a prominent green Done
button aligned at the right. Each compact entry uses two text lines and no separate action row;
the linked title opens the original thread. Dates come from observed Slack messages and complete paginated transcript refreshes;
run completion, inspection and Done clicks do not substitute their timestamps. Complete scans can
correct the date when the latest reply was deleted.
Previous and Next on a middle page carry distinct action ids, so Slack accepts the published page
(a repeated id in one actions block made Slack reject the view and Next stayed on page 1); a Next
button on a Home view published before that change still pages correctly.

Both Home and the browser dashboard require positive participation by this gateway: an admitted
turn, engine session, agent background job or gateway AI follow-up. Passive observation of human
messages and unrelated bots cannot add a thread. A durable participation marker survives session
cleanup; legacy evidence promotes genuine roots, while already-indexed human-only entries stay hidden.

✅ or ✔️ on the root or any reply, or Done in Activity, complete the thread.
Emoji 👍 reactions (`+1`/`thumbsup`, including skin tones) leave the thread open and do not
suppress reminders or add a completion check to the root. The owner’s native 👍 answer-feedback
button also marks it Done, with current admission/membership/sudo checks and message-bound
ownership validation. In Slack Home,
completion takes priority over running/queued work or pending forms, excludes
it from Active/All open and suppresses quiet-thread nudges and pending-response digests. Later
bot messages/outcomes do not reopen it; a fresh human prompt to the agent does. Completed is an explicit archive with Reopen controls; Reopen
can override existing reactions until a newer completion event. Removing a reaction reopens only
when no other completion reaction or manual Done remains. Digest delivery rechecks local completion
after permalink lookup and DM opening. Existing task-result delivery and explicit schedules retain
their behavior; marking complete does not cancel a process or decide pending approvals.

Working includes queued foreground turns and background jobs; pending questions, busy choices and
approval cards take Waiting precedence among open threads. Normal completed replies remain Idle;
foreground/recovery and background failures retain Error until a later request/successful outcome.
Ownership is verified from the Slack root, never inferred from a participant or run author. Every
view and completion click rechecks current gateway admission, private/group/DM membership and
sudo-thread authority. Historical sessions/follow-ups and missed reaction events are reconciled in
bounded batches; missing/bot roots and inaccessible channels cannot block unrelated history.
Completion survives restart. The upgrade clears legacy negative prompt overrides so old activity
cannot defeat this completion policy. Bot-started roots and top-level code-channel sessions without
a thread are excluded. The list refreshes on Home opening, navigation or Refresh.

## Refused unattended work (2026-11-11)

Background agents report admission refusals (spending limits, unpriced usage, access, license or
engine restrictions) as blocked, never as successful completion. The actionable refusal is delivered
directly without a continuation engine turn; a pending delivery survives restart with the same blocked
outcome. Schedule history likewise records refused work as engine not started and task blocked,
including both spending-limit refusal flags. A refusal after an earlier engine attempt keeps that
attempt visible as failed/blocked rather than claiming no engine started. Successful agent reports and failed/partial work retain
their existing delivery paths. This does not cancel already admitted work or guarantee a hard billing cap.

- Reply statistics always show effort immediately after the model (for example,
  `gpt-6.1-terra · low · ctx: 120k / 475k, 25%`). The value comes from the answering
  attempt, including retries and engine fallback; an unspecified level is never blank: a license
  inherits its harness's gateway default effort, then the model's declared default (Codex catalog),
  then the harness fallback (Claude `high`, Codex `medium`), and that level is PASSED to the CLI, so
  the label is the effort the run really has.

Reaction subscription tokens include `chat.bot` for Workspace Events API access alongside the admin-approved `chat.app.messages.readonly`; ordinary messaging tokens remain separate.

- **Readable background continuation errors.** Failed follow-ups show a bounded provider sentence
  instead of a nested JSON response. Redacted audit diagnostics retain their detail; structured
  engine failure facts and the guard against replaying interrupted continuations remain unchanged.

- **Continue after variable server approval in Slack.** Approving a hidden variable’s server automatically queues one continuation in the original thread as the original requester. It waits behind active work, honors queued Stop and current access, records usage and deduplicates repeated clicks. Queued wakeups survive restart; interrupted continuations are reported without replaying unknown actions. Denial and stale approvals do not continue.

The documentation handbook includes its branded favicon in standalone builds and website exports.
The build validator checks that every handbook page references the shipped SVG asset.

## Organization policy licensing

Mandatory organization skill grants and organization-wide agent instructions require Enterprise to add or change. All HTTP, MCP and raw settings writers share the settings boundary. Saved policies continue applying after downgrade; admins can explicitly remove grants or clear instructions. Existing Lean-mode exclusions still apply; these policies do not override Lean mode. Personal/channel grants, skill content maintenance, channel instructions and core safety rules remain available on every tier.

- **Monthly channel budget management.** The admin UI shows this UTC month's recorded spend with the Enterprise spending limit (channel Runtime pane or DM detail), unlimited by default. Limits remain local to each conversation; saves, code-channel synchronization and shared DM templates preserve them. Queued runs, retries, fallback attempts and memory reviews recheck the current cap immediately before spawning and deliver an actionable refusal. Active/concurrent runs can overshoot; unpriced usage refuses new runs until repaired, and external charges are outside the channel ledger. Both channel Runtime and DM budget help explain these limits and the external-service exclusion.

## Enterprise organization controls

The following capabilities require an effective Enterprise license (including use of previously
saved configuration after downgrade or expiry):

- Skill preferred-model switching: opt a conversation into honoring a skill's engine/model preference.
- Exact company email-domain auto-approval for new users and policy application to existing users.
- A dedicated Codex login per conversation, separate from the gateway login.
- The external skill-catalog MCP endpoint and its catalog/user access tokens.
- Organization environment variables shared across conversations.
- Google Drive workspace synchronization, both scheduled and on demand.
- Channel skill templates and their inherited skill grants.
- Per-channel monthly USD spending limits.

Other tiers retain ordinary skills, channel/personal environment variables, the shared gateway
Codex login, manual user approval and standard chat connectors. Stored Enterprise configuration
is preserved when an entitlement expires; it does not activate Enterprise behavior. A channel
configured with a dedicated Codex login is refused rather than silently switched to another account.

A spending limit is an admission control against the channel's recorded spend in the current UTC
calendar month. It is not a provider billing limit: an in-flight run can take recorded spend above
the cap, concurrent runs can overshoot, and provider-side costs are not reserved in advance.
`monthlySpendingLimitUSD: null` means no cap; a configured cap is a positive finite USD amount.
A current-month usage row with unknown cost refuses new runs until pricing is repaired or an
admin clears the cap. A saved cap also refuses new runs after downgrade; an admin can clear it
without Enterprise, so the safety control never silently disappears.
See [license keys](docs/LICENSE-KEYS.md#enterprise-organization-controls) and the regression checks
under **Enterprise organization controls** in `TEST-PLAN.md`.


- **SSH engine status bars.** Prepared SSH sessions give Claude a coloured footer with the live model, reasoning effort, context used percentage/window size, folder, Git branch, session cost and available 5h/7d quota usage. Missing context stays `--%` until reported; context uses the current input/cache snapshot, never cumulative tokens. Codex uses its native footer for model with reasoning, context used percentage, folder, branch and available quotas. Model/effort changes follow native live state. Settings are session-scoped, refreshed on SSH preparation; no image rebuild is needed. Reopen Claude/Codex after reconnecting to load the change.

- **Consistent DM network policy.** The egress proxy resolves the same current organization DM template policy as engine turns. User/admin template edits take effect on the next request, including OFF overriding a stale saved ON; custom DMs and linked workspaces retain their own resolved policy. The resolver is shared without importing the run orchestrator into the proxy.

- **HTML attachments.** Slack HTML uploads and identical HTML renamed to text download normally. The downloader rejects recognizable Slack authentication/error pages and authentication landing URLs with an access diagnostic, rather than treating all HTML as proof of a missing scope. Inspection is bounded and streamed; byte caps, channel scope and no-follow publication remain enforced.


- **Skill publication recovery.** Failed repository updates carry an explicit publication recovery pin, released after a successful publish retry or update (including identical-byte retries). Source sync cannot discard the protected edit; recovery resumes at the published revision. Manual, legacy and approved source-override pins remain intentional. Skill metadata reports current/effective revisions and the pin reason; the library labels publication recovery separately.

- **Model-specific skills.** A skill may declare the model it works best with in its SKILL.md frontmatter (`model: gpt-6.1-sol`, `model: sonnet`); the engine is derived from the model and nothing else is declared. Every materialized copy of such a skill carries one instruction line asking the model to call the gateway tool `use_skill` when it starts FOLLOWING the skill (reading or comparing skills switches nothing). The live turn decides: with the per-channel switch **Allow skill engine and model swapping** (`skillRuntimeSwap`, off by default; admin UI Runtime pane, Slack Settings mode ticks, `set_channel_skill_swap` for managers, audited) on and no person's pin on the thread, a model of the SAME engine resumes the SAME session with the preferred model (the previous attempt ends on request, its spend is banked on its own model, the reply opens with a "Switched this thread to …" note, replaces the abandoned attempt's partial answer while keeping its tool timeline and usage row, and the footer names the new model) and sticks on the thread as a skill preference below the `/model` pin and above the channel default; a preferred model on the OTHER engine is delegated through `run_agent_in_background`, which now accepts `engine`/`model` overrides validated against the enabled, channel-approved engines; a second skill with another model in the same turn is advised to use a subagent. A pin, the switch being off, an unavailable engine or an unknown model all answer "continue with the current model". Thread runtime reset clears the preference with the pin. Events `run_skill_swap_decision` / `run_skill_swap`. Authoring: `create_skill` and `update_skill` take an optional `model` argument that writes (or, with `""`, clears) the `model:` frontmatter line — a model-only update needs no files — refusing a model no engine recognizes; the skill-authoring guide documents the key, and the library's skill detail and table, `/api/skills`, `list_skills` / `get_skill_info` / `show_channel_skills`, and the Slack Settings → Skills page show the preferred model. Microsoft Teams settings (Access rows, channels and DMs) and Google Chat (`/settings skillswap on|off`) expose the same switch through the shared guarded settings action.

- SSH egress approval accepts exact public IPv4 and IPv6 addresses as well as DNS hostnames. Approved literals are retained by the proxy’s raw-tunnel filter; private/loopback/metadata addresses remain blocked, and secret-host declarations remain DNS-only.

- The admin skill library includes read-only diagnostics for host folders without a root `SKILL.md`, including folder paths and personal grant owners. Skill file status filters isolate missing files. Native plugins remain valid, and diagnostic rows cannot be enabled or assigned as catalog skills.

- **Network control guidance.** The `set_channel_network` description, confirmation and administration guide distinguish exact organization-admin-approved private/loopback host-and-port routes from always-refused cloud metadata. Proxy-tunnelled raw protocols remain subject to the network switch; only legacy bridge, `rawNetwork` and direct-host runs make it advisory.

- **Admin-approved private destinations.** `allow_channel_private_host({host, port})` lets a channel reach one exact PRIVATE or LOOPBACK `host:port` through the egress proxy — a LAN SSH/SFTP or FTP server, a NAS, an internal API, a local MCP server on the gateway host. Any channel worker may ask; the durable card is clicked only by an organization admin (the saved action carries a separate `requesterTier`, so the requester need not be an admin). The gateway resolves the host at request time and PINS its single address (multi-address and public answers are refused; public SSH stays `allow_channel_ssh_host`); the card names host, port and pinned address, applying it re-resolves and refuses if the answer moved. Entries live in `meta.egressPrivateHosts` as `host:port@address` (max 16, audited, admin API `PUT` accepts the same list). The proxy carries a matching CONNECT as a raw tunnel to the pinned address, or forwards plain `http://`, and refuses with `pin-mismatch` as soon as DNS answers anything else. The gateway host's own loopback is reached as `host.channelgate.internal:<port>` (container `127.0.0.1` is the container itself); that alias never resolves through DNS and admits only approved ports. Never approvable: link-local and cloud-metadata addresses (incl. `100.100.100.200`), unspecified/multicast/reserved ranges, and the gateway's own admin UI port on loopback. Network must be on. `revoke_channel_private_host` removes entries. Passive FTP needs its data ports approved too.

- `allow_channel_ssh_host` posts a durable approval for one public SSH destination. Any currently authorized channel member with write access can approve it; no admin or `/sudo` is needed. Approval appends to this channel’s `egressRawHosts` without replacing other entries. An explicit `port` (1–65535) approves only that exact public host:port and is bound into the durable action/card; omitted ports preserve legacy TCP 22, 5432 and 6543 grants; Auto never approves them, and network-off/private-address protections remain enforced.

- Invalid legacy skill-folder grants are omitted from Claude plugins and the Codex personal catalog. The reply names folders missing a regular `SKILL.md`; remaining skills continue loading and source folders/grants remain intact. Shared grants also skip invalid roots during workspace provisioning, so a missing or non-file root manifest cannot abort the message before that warning. Previously materialized invalid copies are removed; unrelated bundle or filesystem errors still fail closed.

## Skill ownership terminology

- Skills managed directly in the catalog are labelled **Gateway-owned** in the Skills catalog, owner filter, creation form, assignment picker and MCP guidance. Personal/channel/organization scope remains independent; internal `ownerKind: "local"` values remain compatible.

## Company email domain auto-approval

- Admin UI → Users → Auto-approval accepts exact company email domains, disabled by default.
  Authenticated inbound provider identities can gain Approved access before engine selection;
  this never grants Admin or bypasses channel access rules, quotas, or license admission.
- Slack fetches the current human profile (requires `users:read.email`). Google Chat and Teams
  use provider-supplied sender email when available; missing email remains manual approval.
  Editable names, message text and run-API attribution cannot establish an email identity.
- Unchecking Approved in the admin user editor records a manual opt-out from auto-approval;
  checking it clears that opt-out. Removing domains/disabling the policy retains prior approvals.
- Every policy API request to enable auto-approval requires Enterprise, including a policy
  already saved as enabled before downgrade. Rejected requests change neither domains nor audit
  history; disabling the policy and manually approving users remain available.
- Existing known Slack users can be previewed and explicitly approved, with fresh identity,
  current policy and manual opt-out checks on apply. Up to 500 users per batch; lookup failures
  are reported and grant nothing. Policy changes and automatic approvals are audited.
## User-level skill catalog tokens

- **Two kinds of token for `POST /mcp/skills`.** A **catalog** token (minted by an admin in the
  admin UI, as before) is the library for other systems and peer gateways: organization and
  channel skills, with the existing read/propose/manage/sync scopes, and it never lists, reads,
  exports or edits a personal skill. A **user** token is minted by a person for themselves with the
  gateway tools `create_my_skill_token` / `list_my_skill_tokens` / `revoke_my_skill_token` (an
  approved person's own message, since 2026-12-05 only in a turn they started by writing in the
  conversation and announced in the thread, see "Self-service tokens" above; never the HTTP API
  principal; up to five active per person;
  the value is shown once with the endpoint and a Claude Code example). It acts as that person,
  resolved live on every request from the stores: organization skills (granted org-wide or
  discoverable), the skills of every channel whose access policy admits them right now (the
  channel's own grants, its template, its section), and their own personal skills — never another
  person's personal skill, never an unauthorized channel's section skill. Its scopes are fixed to
  read, propose and manage, never sync; edits follow the chat rules (a personal skill is its
  author's, a channel skill its members', the organization tier an admin's); creation makes a
  personal skill by default, a channel skill when `channel_id` names an admitting channel, an
  organization skill only for an admin. The skill records the person, not the token, as author. A
  token whose owner is no longer approved answers 403 and acts on nothing.
- **Endpoint hygiene.** The bearer is verified before the 20 MB body is parsed, invalid tokens back
  off per client with the login limiter (429 + Retry-After), and `library_whoami` reports the kind
  and owner. The admin UI's token table shows both kinds with the owner of a user token; admins
  revoke any token there. Migration 39 adds `kind` and `owner_id` to `skill_access_tokens`.
## Channel-level user API tokens

- **A token per conversation and per person.** Anyone authorized in a conversation asks the agent
  for `create_api_token` (gateway tools `create_api_token`, `list_api_tokens`,
  `revoke_api_token`; `src/gateway/api-tokens.js`, table `api_tokens`, migration 39; since
  2026-12-05 the create tool works only in a turn the person started by writing there and the
  creation is announced in the thread, see "Self-service tokens" above). The value
  (`cgk_…`, 192 random bits) is returned once inside the tool result with a curl example and is
  stored only as a sha256 hash with a prefix and last four characters. A channel manager or admin
  lists and revokes every token of the conversation; others see and revoke their own. The Admin
  UI → API page lists every token across conversations with a Revoke button
  (`GET /api/api-tokens`, `POST /api/api-tokens/:id/revoke`, admin session only, never a value).
- **A run acts as the token's creator.** `POST /api/runs` with a channel token is bound to the
  token's conversation (`channel` may be omitted or must match, else 403), authored by the creator
  as a trusted principal: their role is read live from the user store, `isAuthorized()` is
  re-checked at every run (403 once they lose access), Admin-mode bypass follows the same rule as
  a Slack message of theirs (admin author + Admin-mode channel), personal connections and skills
  apply as in Slack, the reply menu is theirs, and work the run spawns (background jobs,
  schedules, the memory review) carries them as author. The body's `author` is ignored. Status,
  list and stop answer only for runs of that conversation. A revoked token answers 401.
- **The organization-wide key is deprecated, not removed.** It keeps working unchanged for
  existing automations (fixed admin principal, any conversation) and logs one deprecation warning
  per hour when used; the Settings card and the API page say so.
- **Managed from Slack Settings and the dashboard too, under one rule.** Slack channel Settings has
  an **API tokens** page (between Schedules and Diagnostics; old `tokens` links land on it): the
  viewer's own active tokens, or every one when they manage the channel or are an admin, each with
  a **Revoke** button behind a confirm, and **+ New token** opening an inline Name form. Saving
  mints the token for the clicker in that conversation and shows the value once, with a curl
  example, in the save notice of the clicker's own modal; it is never logged, stored or rebuilt
  into a later view. The Activity dashboard's **Settings → API tokens** section
  (`src/gateway/api-tokens-view.js`; `GET/POST /activity/:id/api/api-tokens[/:channelId]`,
  `POST …/:channelId/:tokenId/revoke`) offers every Slack conversation the viewer may open there
  (the dashboard's access rule, re-checked per request; only their own DM), lists the tokens they
  see with creator names, creates one for the SESSION owner (Origin + CSRF, the session re-checked
  before the write, the value in one `no-store` response and only in page memory until they leave
  the section or switch conversation) and revokes after a confirm. The agent tools, the Slack page
  and the dashboard all decide visibility and revocation through `conversationTokensFor` /
  `revokeConversationToken` in `src/gateway/api-tokens.js`.
## Run capability liveness

- **A run's control-socket capability is authority only while its conversation has live work.**
  The signed capability a container run holds (`src/gateway/mcp-capability.js`) used to stay valid
  for its whole TTL (6 h for a turn, 12 h for an SSH session) after the turn that minted it ended.
  The daemon's MCP socket now re-checks the egress liveness registry (`src/gateway/egress/liveness.js`:
  live turns, background jobs and agents, memory reviews, SSH sessions, any author) on the hello and
  on every tool call and relayed request (`src/gateway/capability-liveness.js`): a validly signed,
  unexpired capability whose channel has nothing live is refused with the fixed sentence "This run's
  gateway capability is no longer active: its conversation has no live work." and an audit event
  `capability_refused_idle` (channel, token id, tool name — never the token; one row per token and
  tool per minute).
- **Grace and scope.** A call within 30 seconds of the channel's last release is still honoured,
  which covers the engine's final tool call racing the daemon's release of the turn. The check is
  per channel, not per token: the registry has no per-token entries, every spawn path already
  registers its channel (foreground, API, scheduled, loop/follow-up/nudge and diagnosis turns
  through `run.js`; background jobs and agents for their whole life including recovery; memory
  reviews; the update smoke turn; SSH sessions through the broker), and the warm engine pool keeps
  one process and one capability across turns, so the check refuses calls BETWEEN turns and never
  kills the process. Residual: a copied token works while some work is live in that same channel,
  which is the container's own trust domain. The jti-bound remote-MCP relay registry is unchanged.
  The daemon-spawned stdio control server used by host (`/sudo`) turns applies the same rule since
  security audit batch 5: it cannot read the daemon's in-memory registry, so on every tool call it
  asks the daemon over its loopback IPC (`POST /internal/capability`, the same per-process secret as
  `/internal/approval`), which verifies the signature and liveness and audits the refusal itself.
  It fails closed (refused, "the gateway daemon could not confirm that this run is still live")
  when the daemon cannot answer. This is defense in depth: a `/sudo` run executes as the daemon
  account, which can read that secret.

## Catalog-first skill authoring

Gateway and bundled authoring instructions require catalog creation and grants. Direct engine skill-folder writes are not durable channel installations. External sources remain usable read-only; authoring in them requires verified repository and branch write access, otherwise additions live in a catalog companion skill.

## Generated skill dependency warnings

Generated `gateway-usage` and `channel-memory` guides satisfy shared and personal skill dependencies when their manifests are copied into the run. Missing or rejected generated sources and unrelated unavailable skills still produce the warning.

## Environment output visibility

- Reply streams, final replies, structured events and background-job logs honor the effective Hidden/Readable variable setting across organization, personal and channel scopes. Readable configuration such as public URLs remains shareable; hidden credentials, their egress placeholders (`cgph_…`) and engine/service tokens remain redacted. A hidden value stays protected when another scope has a readable entry with identical bytes.

## Public VPS sizing guide

- GitHub and public hosting guides include Contabo as a budget option, with sourced plan specs, shared/dedicated CPU guidance, conservative starting concurrency, and current-pricing links.
- Official docs include `/docs/configuration/vps-sizing`, linked from installation, deployment, and the sidebar, with production/pilot/busy tiers, concurrency, monitoring, storage, and recovery guidance.


Codex estimates include GPT-6.1 Terra ($1 / $0.05 / $5 per million input / cached / output tokens), request-level long-context pricing, an October 26, 2026 launch boundary, and a backed-up automatic historical refresh on upgrade.


## Linked working-folder setup

- Source access exclusions and conversation policy also govern linked DMs. Shared changes notify follower SSH/egress sessions immediately. Separating a follower or moving the source retains source-section skill grants; detached DMs keep their effective setup as Custom instead of reapplying a DM preset. A promoted owner remains stable when an older conversation later joins.

- Conversations assigned to an existing folder follow its established owner live: skills/template and scoped catalog skills, memory, instructions, access, connectors/channel secrets, VPN service metadata, mode/Auto/Lean/network and Drive setup. Shared edits direct users to the source; harness/model/effort/authentication and personal grants remain independent.
- Admin and Slack settings identify the source; the folder picker explains linking. Durable files use owner identity/platform; cross-platform turns receive actual surface capabilities separately. Drive sync has one owner. Unlinking retains the effective setup; owner departure promotes a remaining conversation with its saved setup.


Slack’s native running/Stop label shows only the real model and effort (`Opus 5.5 (low)`) — no harness, license or account name — plus compact live phases (Thinking, Using tools, Writing, Waiting, Queued, Coordinating agents). Engine fallback replaces both model and effort; an unset effort resolves to a concrete level that is passed to the CLI (license → harness default → model's declared default → harness fallback), matching the final reply footer; a license without its own default model inherits its harness's; a model the gateway left unset is filled in from the model the CLI reports at start-up (Claude's init event), never `CLI default`. The assistant status and loading line use the same label. Before a Claude run with no configured model reports its model, the label keeps the generic **AI agent** name.

Claude task lifecycle messages distinguish shell work from subagents: explicit non-agent tasks,
including foreground and background `local_bash`, never create agent activity rows or the
Coordinating agents phase. Their later untyped lifecycle messages retain that classification,
including tool-use aliases. Ordinary Bash tool events and genuine local/remote Agent or legacy
Task progress remain visible; older agent streams without optional task-type metadata still work.

Claude turns that launch native background Agent/Task children or workflows keep tool, child and
heartbeat progress visible while deferring answer text until the harness accepts a terminal final
result. Stop-blocked attempted finals are discarded; the retained reply contains only the accepted
post-join answer. Pre-launch narration is retired through the same answer replacement used by skill
model swaps. Foreground agents, background shell tasks and daemon-owned background jobs retain
their normal streaming behavior.

## Optional password and Slack code sign-in

- Settings → Admin access can enable an alternative to passkeys: the configured admin password
  and the administrator’s Slack email address, followed by an eight-digit code delivered
  privately to that existing Slack administrator. Email lookup uses the configured gateway Slack
  app and requires `users:read.email`; user-entered or editable stored email never grants access.
  Slack IDs remain the internal identity, and passkey selection is unchanged.
  The option is off by default; password alone never grants dashboard access. Existing passkeys
  remain available. A recently verified, identity-linked initial setup can enable this option
  without first registering a passkey.
- Codes expire after five minutes, are bound to the requesting browser, accept at most five
  guesses and are single-use. Delivery failures, role revocation, password changes and disabling
  the option invalidate pending authority. Sensitive actions can repeat password and Slack
  verification. Sessions retain the normal idle/absolute expiry and current-role checks.

## User-linked dashboard passkeys

- Secret reveal audit events retain the administrator account actor and include its canonical
  linked user ID for successful, denied and rejected requests. They never include secret values,
  submitted passwords or caller-supplied identity claims.
- The existing **Users** directory and its admin role govern dashboard access. Each credential
  container links to one stable user ID; there is no separate dashboard user directory. Users →
  an admin's details issues a 15-minute single-use enrollment link or revokes sessions. Removing
  the admin role immediately invalidates sessions, invitations and pending authenticator results;
  restoring the role does not revive old authority. Non-admin and synthetic API users cannot enroll.
- Sign-in needs only a saved passkey, with required device PIN/biometric verification. The gateway
  checks signatures, exact configured HTTPS origin/RP ID, single-use five-minute challenges,
  browser/session/ceremony binding and credential counters. Public options disclose no credential
  directory. A passkey or password-plus-Slack-code session lasts 30 days and ends after 7 idle
  days; the password-only bootstrap session keeps 30 minutes idle / 12 hours total (2026-11-20;
  before, every session had the short window). Sessions persist in SQLite (`admin_sessions`, only
  the cookie token's sha256), so a gateway restart signs nobody out; every request still rechecks
  the account, its auth version and the sign-in method. Sensitive changes require
  passkey authentication within five minutes; Settings → Admin access manages your own keys.
- Existing keys remain intact during migration. Their owner selects an existing admin and proves
  control using an eight-digit private chat code, valid five minutes and bound to that browser
  session, with five attempts maximum. Matching names never assign ownership. Unlinked accounts
  can complete this verification but cannot use ordinary admin APIs once known admins exist.
  Initial password setup follows the same proof before enrollment; fresh installs without known
  admins retain temporary operator setup. First enrollment retires the password-only bootstrap path; the optional password plus Slack code flow requires explicit enablement.
- Host operators recover a known admin with `npm run admin:recover -- --user <user-id>`.
  Recovery revokes its keys/sessions and every pending identity proof targeting that user,
  including proofs issued from another unlinked credential container. Other users' proofs remain
  valid. It prints a short-lived registration-only link; it never
  restores password login. Private keys remain with authenticators; SQLite stores public keys
  and verification metadata. Your final own passkey cannot be deleted through ordinary management.

## Sign-in assets before authentication

- Login HTML is not cached and versions both classic scripts with a shared content hash, preventing stale edge/browser scripts from expecting fields removed by a deployment.

- The signed-out admin page serves its login script, favicon and three Poppins font files without
  a session. These exact public paths prevent authentication redirects from replacing JavaScript
  and fonts with login HTML; other dashboard assets and privileged APIs remain session-gated.
- The Activity pages' two typefaces, `/fonts/geist-latin.woff2` and `/fonts/geistmono-latin.woff2`,
  are on the same exact public list: an Activity member signs in with an Activity session, never an
  admin one, so before this the browser got the sign-in page instead of Geist and Geist Mono and
  fell back to system fonts. The rest of `/fonts/` (other Poppins weights, `OFL.txt`, the
  directory itself) stays session-gated.
- Every other static file an Activity page loads (its sign-in and opening screens' Poppins
  weights, the app manifest and icons, the passkey script, the calls bundle and the call worklet)
  is either on that list or served by the `/activity` router ahead of the admin gate, so no
  Activity page depends on an admin session for any asset.

## Low-severity hardening (security audit batch 5)

- **A cookie-authenticated run needs the CSRF header.** `POST /api/runs` (and `/api/runs/:id/stop`)
  authenticated by the admin SESSION COOKIE must carry `X-CG-Request: 1` like every other
  cookie-authenticated state change; without it the request is refused with 403 before the route.
  The exemption is now tied to the credential, not the path: a request that carries a valid
  run-API credential (the organization key or a channel `cgk_` token, as `X-API-Key` or
  `Authorization: Bearer`) is authenticated by that credential with or without a cookie, because a
  cross-site page cannot send either header without a CORS preflight the gateway never answers.
  Reads (`GET /api/runs…`) stay exempt. The admin UI's `api()` helper already sends the header.
- **Host `/sudo` control calls obey run capability liveness.** The stdio gateway MCP server a
  host engine spawns (`src/mcp/gateway-server.js` entry, `withDaemonCapabilityLiveness`) re-checks
  its capability on every tool call through the daemon (`POST /internal/capability`, loopback +
  the per-process IPC secret), which applies `withCapabilityLiveness`: while the thread's turn, a
  background job or agent, a memory review or an SSH session is live in the channel (or within the
  30 s grace) the call proceeds; otherwise it is refused with "This run's gateway capability is no
  longer active: its conversation has no live work." and `capability_refused_idle` is audited by
  the daemon. An unreachable daemon or an unexpected answer refuses the call ("the gateway daemon
  could not confirm that this run is still live"); a bad signature is refused without asking.
- **Teams webhook replay posture.** The Bot Framework token check now requires the token's
  `serviceurl` claim to be present and equal to the activity's `serviceUrl` (which must itself be a
  Bot Framework host) instead of comparing only when both happened to be present — the rule
  Microsoft's own SDK applies. No single-use `jti` rule: Bot Service reuses one token for every
  activity it sends during the token's hour, so that would refuse real traffic. A verbatim replay
  of a captured request is dropped by the durable inbox's fingerprint dedupe, which keeps accepted
  ids for 7 days (`INBOUND_RETENTION_MS`), longer than any token is valid. The remaining risk — a
  still-valid captured token can carry altered, unsigned activities until it expires — is inherent
  to the protocol and documented in `src/platforms/msteams/verify.js` and `docs/PLATFORMS.md` →
  Teams → Notes and limits.
- **One signing key per token kind.** The daemon's per-process secret (`CG_APPROVAL_SECRET`) is no
  longer the raw HMAC key of two token kinds. Run capabilities (`src/gateway/mcp-capability.js`)
  and approval links (`src/web/approval-links.js`) are each signed with a key derived from it by
  HKDF-SHA256 under its own purpose label (`src/util/purpose-keys.js`: `channelgate/run-capability/v1`,
  `channelgate/approval-link/v1`), so a tag minted for one kind can never verify as the other, and
  no signed token carries a MAC under the raw secret, which remains the loopback IPC credential
  (`/internal/*`, the updater's health check, `internal-auth.json`) and is compared, never used to
  sign. Every holder (daemon, stdio MCP child, Composio SDK bridge) derives the same key from the
  same secret, so nothing new crosses a process boundary. Approval links move to token version 2;
  a version-1 link — at most 30 minutes old when the daemon restarts on the upgrade — shows the
  ordinary "not valid" page, and the card in the conversation (re-posted after a restart for
  durable approvals) still decides. Capabilities never outlive the daemon process, so none needs
  to survive the change.
- **Graph validation echo is not a reflection vector.** `POST /api/teams/notifications?validationToken=…`
  is echoed only on a genuine endpoint-validation request: while this daemon is creating a Graph
  subscription (Graph validates inside that POST) or within two minutes after the creation request
  ended, with no notification body, and only when the token is 1–4096 characters of
  `[A-Za-z0-9 :._+/=-]` (Graph sends "Validation: Testing client application reachability for
  subscription Request-Id: <guid>"). Anything else carrying the parameter — a repeated parameter,
  markup or control characters, a body, or no creation in progress — answers `400`, echoes nothing
  and is recorded as `teams_graph_callback_rejected` (`unexpected_validation`,
  `invalid_validation`, `validation_with_body`). The echo is `text/plain; charset=utf-8` with
  `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`, set by the handler itself.
- **A host skill folder's symlinks never leave the skill.** The host-folder grant fallback
  (`enableSkills` for a grant the catalog does not hold — both the plain copy and the authoritative
  bundle read) and the catalog import of host and folder sources (`readSkillDirectory`) resolve the
  skill folder itself (it may be a symlink into an `available_skills/` store) and follow a symlink
  INSIDE it only while its real target stays inside that skill's own real root. A link to a host
  file, a sibling skill or a parent, and a dangling link, are skipped with a
  `[skills] … skipped symlink <path> …` warning and never copied into the channel folder a
  container reads. A link back to a directory on the current path is not walked again; the copy is
  capped at 10,000 files and writes through `ensureRealDir` / `writeNoFollow`
  (`copyTreeContained` in `src/gateway/safe-fs.js`). Mode bits are kept.

## Work-folder boundary and protected export names (security audit batch 2)

- **Sensitive roots are never a work folder.** Whatever the allowlisted `fsRoot` admits, a channel's
  custom work folder may not be the gateway account's home directory itself, the gateway runtime
  root or anything inside it (database, config, secrets), `~/.ssh`, `~/.claude`, `~/.codex` (and a
  moved `$CLAUDE_CONFIG_DIR` or `$CODEX_HOME`, which the operator-home grant masks — a folder there
  would collide with that mask's mount and the admin container would fail to start; one equal to
  the home itself is never masked as a directory and adds no root, PR #447 review 3), the
  container engine's configuration or storage, the hidden runtime artifact trees, the
  `~/ChannelGate` workspace root or one of its platform folders, another conversation's DEFAULT
  folder (`~/ChannelGate/<platform>/<slug>`, which carries that channel's uploads, memory and
  lockdown file), or a parent of any of those (`src/gateway/workdir-boundary.js`). Another
  conversation's custom folder, its parent and its subfolders stay allowed: two channels pointed
  at one repository by their admins is an explicit, legitimate choice. A channel's own folders are
  always allowed. Enforced at every door with a named reason: the
  `set_channel_workdir` tool, the admin UI's Working folder field, and the runtime resolver, which
  refuses to spawn a turn, background job, schedule or review for an already-stored forbidden value
  and names the remedy (`set_channel_workdir` / Settings → Working folder / `clear_channel_workdir`).
  Folder provisioning falls back to the default folder rather than writing into such a tree, and
  the daemon logs one warning per offending channel at boot.
- **Protected names never leave the channel.** One export door (`openConfinedFile`) serves every
  way bytes leave the folder, at two strengths. The strict form guards the UNAUTHENTICATED
  destination — `create_public_file_link` (both purposes) and the public-link fetch route — and
  refuses a hidden file or directory anywhere in the path (`.env`, `.claude/…`, `.git/…`,
  `.github/…`), the managed `CLAUDE.md`/`AGENTS.md`/`MEMORY.md` and `.claude` tree, and every
  credential-shaped or secret-mentioning name (`*.pem`, `*.key`, `id_rsa`, `credentials.json`,
  `*token*`, `*secret*`, …). The lenient form guards the doors an authorized person drives into a
  place they already reach — `slack_share_file` into the thread, the Slack footer file download
  to their browser, `stage_file_for_composio` and mail attachments through their own account —
  and refuses every hidden path and credential-shaped file (`.env`, `.claude/…`, `*.pem`,
  `credentials.json`, `id_rsa`, …) while letting the channel's instruction/memory files and a
  report that merely mentions a token through. Both the requested path and the physical path of
  the opened descriptor are checked, so an internal symlinked directory cannot launder one, and a
  link minted for such a file before the rule stops serving.
  Browsing, reading and editing inside the channel are unchanged (`.env` stays editable in the
  file explorer; it simply cannot be exported), and the Teams and Google Chat file windows keep
  previewing every contained file for the authorized requester.
## Access policy and runtime controls consistency (security audit batch 4)

- **"Admins only" and "Locked" lock the channel the moment they are saved.** Under the default
  "Approved members" policy every approved member is seeded into the channel's guest list so the
  Access page can show them; the run gate honours that list before the policy. Narrowing the
  policy — from the Slack Access control or the admin UI's channel save — now evicts those seeded
  (approved, non-admin) users from the list inside the same metadata transaction and keeps the
  explicit guests (un-approved users), which remain the one deliberate way into a restricted
  channel, and the admins (admitted by role under "Admins only"; under "Locked" the admin who
  locks the channel keeps their own grant instead of locking themselves out of its controls). The
  Slack save notice reports how many members were removed, an audit event
  (`channel_access_members_evicted`) records the count only, and widening the policy back does not
  re-admit anyone by itself (seeding resumes on the next message). The org-wide access reset still
  clears the whole list.
- **Settings runtime controls are open to everyone who may open Settings.** The channel engine /
  model / effort pickers, thread pins and the thread reset in Slack Settings are editable by every
  participant, like `/model`, the wizard, the shortcuts and the platform controls (the gateway's
  model-change policy that used to turn them read-only for non-admins was removed on 2026-11-21).
  A pick is checked against the channel's Approved harnesses before it is written, and only an
  organization administrator sees or may submit the Approved harnesses control.
## Login backoff behind a reverse proxy (security audit batch 3)

- The admin login backoff and the approval-link token backoff key each client on the header of
  the proxy the operator DECLARED, never on a header a loopback socket happened to carry. Settings
  → Connection → *Behind a reverse proxy* (`trustProxy` in settings.json, `CG_TRUST_PROXY` in
  `.env`; the setting wins) takes `""` (none: the connecting address is the client),
  `cloudflare` (`CF-Connecting-IP`, which cloudflared overwrites on every request) or `xff` (the
  LAST `X-Forwarded-For` hop, the one the trusted proxy appended, never the first, which the client
  typed). The legacy `CG_TRUST_PROXY=1` means `xff`. An unknown value trusts nothing; the admin API
  refuses it with 400.
- A global failure cap bounds guessing independently of the key: more than 50 failed attempts in
  ten minutes across all clients puts every login on the maximum delay until the window drains, so
  a caller who can mint fresh buckets (a botnet, or a forged header behind a misdeclared proxy) is
  still bounded, and so is the scrypt work an unauthenticated caller can cause.
- Documented in `docs/OPERATIONS.md` → Reverse proxies and tunnels and in INSTALL.md: without the
  setting, all remote logins behind a proxy share one backoff bucket.
- **The undeclared case is said at boot.** A Public URL on a loopback bind with no proxy declared
  prints one `[gateway] WARNING` naming the setting. A non-loopback bind is reached directly, so
  it is not warned about.

## Admin password in the environment (2026-11 stable-branch review)

- **`ADMIN_PASSWORD` may be a hash.** The environment value accepts the same `scrypt$<salt>$<hash>`
  string the settings store uses, so `.env` need not hold the password itself. `npm run
  hash-password` prompts for it without echo, or reads it from stdin, never from argv, and prints
  the ready-to-paste `ADMIN_PASSWORD='scrypt$…'` line; the single quotes keep `$` literal for Node's
  `.env` loader, systemd's `EnvironmentFile` and a shell. A legacy cleartext value keeps working
  and is still compared in constant time.
- **Boot warnings, never the value.** The daemon warns once per boot when the environment value is
  cleartext, and when a password set in the admin UI shadows it: the `.env` one is then unused but
  becomes the admin password again if the UI one is removed. The daemon still never rewrites
  `.env`.
- **The hashing helpers are a leaf.** `src/web/password-hash.js` imports only `node:crypto`;
  `src/web/security.js` re-exports it, so existing callers are unchanged.
- **The GitHub skills webhook refuses early.** With no webhook secret configured (404) or no
  well-formed `X-Hub-Signature-256` header (401) the request is answered before the 2 MB body
  parser runs. A well-formed signature is still verified over the raw body by the handler.
## Web and Slack surface hardening (security audit batch 1)

- **Admin mode is admin-only on every surface.** The Slack Settings mode control refuses to switch
  a channel into Admin mode unless the clicker is a current organization admin, the same rule
  `/mode admin` and the `set_channel_admin_mode` tool already enforce. A channel manager keeps
  every other control in a channel that is already in Admin mode (changing Auto, Lean or the
  network switch leaves the mode alone) and may step the channel down to Worker or Read-only; the
  "Admin" option is listed only for someone who may enable it or when it is the current mode.
- **Case-variant URLs never reach the admin router.** Express case-sensitive routing is on, and the
  Host/Origin guard, the no-password lockdown, the 401 branch and the run-API key gate all compare
  lowercased paths, so `/API/settings` is refused exactly like `/api/settings` instead of slipping
  past them into the router.
- **Security headers.** Every response carries `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY` and `Referrer-Policy: same-origin`. The admin shell and the login page are
  served with a Content-Security-Policy that admits same-origin scripts only plus the import map
  by content hash (no inline script anywhere; the login handler lives in `public/login.js`),
  same-origin styles with inline attributes, same-origin fonts, images and connections,
  `frame-ancestors 'none'`, `object-src 'none'`.
- **No stack traces.** One Express error handler answers unexpected failures with a bare 500 (logged
  server-side) and keeps exposable client errors such as a malformed JSON body as their 4xx with
  the message only; the systemd unit also sets `NODE_ENV=production`. `/resume` requires the admin
  session; the `/internal/*` IPC secret is compared in constant time.
- **Background-job status button.** "Check status" on a background job card runs through the same
  authorization gate as `/status` (admin, approved, or an explicit guest of that channel) and only
  reports a job that belongs to that channel; the log-tail fallback reads the channel's own log.
- **File explorer exports re-prove the file.** Share, Send to me, Preview and Edit open the resolved
  file `O_NOFOLLOW` and re-resolve the kernel descriptor through `/proc/self/fd`, refusing a file
  that no longer sits under the channel root, which closes the symlink-swap race the agent-side
  export tools already closed.
- **License card.** The organization, tier and limit values from the licensing platform are
  HTML-escaped before rendering.
- **Dependencies.** `npm audit fix` applied: undici, zod, hono, fast-uri, body-parser and
  ip-address moved to their patched releases; `npm audit --omit=dev` reports no vulnerabilities.

## Slack code channels (2026-10-25)

- **A code channel is a dedicated Slack channel for one task**, opened by the agent through
  Slack's code-channel API (`agents.conversations.*`, manifest `features.code_channels`, scope
  `code_channels:manage`). The whole channel is one agent session: people talk to the agent there
  without @-mentioning, replies are top-level channel messages (or stay in a thread a person
  started), Slack shows a channel-wide **Stop** button, a **Code** tab with the task branch's diff,
  up to five artifact tabs and a context bar (folder, branch, repository, pull request).
- **Only on explicit request, behind a human click.** The agent calls `open_code_channel` only
  when the requester asks for a code channel; the call posts a durable approval card in the origin
  thread that the requester (or an admin) confirms. Nothing is created before the click. On approval
  the daemon creates the channel linked to the origin message (members of the origin channel may
  join; privacy follows the origin unless forced), registers it, sets the session active, pins the
  context bar and starts the first turn there itself with the task as the brief and the origin
  thread as context. Scheduled and background runs, DMs and code channels themselves cannot open
  one. Slack's eligibility refusals (`feature_disabled`, `user_not_enabled`, `restricted_action`,
  a missing scope, a Slack Connect or DM origin) are reported by name with the remedy.
- **A child of the channel it came from.** The code channel inherits the origin channel's work
  folder, access policy and guest list, environment secrets, skills and template, engine, model and
  every mode switch — re-projected from the origin's current meta on every inbound message and
  every spawn, so a rotated secret or a narrowed policy in the origin reaches the code channel at
  once. It keeps its own Slack identity, sessions, container and HOME volume; it mounts the same
  host folder. The origin's gateway-owned default folder is accepted as its folder regardless of
  the allowlisted filesystem root; a custom origin folder still passes containment.
- **Files: a task branch by default.** When the origin folder is a git repository the daemon
  creates branch `code/<slug>` in a worktree at `.worktrees/<slug>` inside it (from the checkout's
  upstream, else its exact HEAD commit; `.worktrees/` is added to `info/exclude`; a taken branch
  name gets a numeric suffix), and the run preamble tells the agent to work only there. A folder
  that is not a repository works in place. The requester can force either (`mode`:
  `worktree` / `in_place`). After every turn the daemon publishes the worktree's unified diff
  against the base to the Code tab (committed and uncommitted tracked changes; the gateway's own
  managed instruction block in CLAUDE.md/AGENTS.md is left out; capped under Slack's 1 MB).
  Archiving never deletes the worktree.
- **Artifacts from inside the channel.** `update_code_channel` publishes or replaces a tab by key
  (`html` self-contained document, `block_kit` view, `canvas` by id, `pull_request` by URL — which
  also adds a Pull request link to the context bar), adds context-bar items (five in total), renames
  the session, or forces a Code-tab refresh. It refuses outside a code channel and in an archived one.
  Slack refuses session titles carrying `:` and most other ASCII punctuation (`invalid_name`), so
  the opening title (the channel name or the task) and a rename are retried once with only letters,
  digits, spaces, emoji and `. , - ( )` kept (`:` becomes ` - `). The rename reports the title Slack
  actually accepted. A title Slack still refuses never costs the opening status its write.
- **Finishing.** `archive_code_channel` posts the wrap-up (shared back into the origin thread by
  Slack), closes the session and archives the channel behind an approval card anyone working in the
  channel can confirm; the row records `archivedAt`. The native Stop button without a thread
  timestamp stops everything running in a code channel; outside one such an event is ignored.
- **`/status-cg` alias.** Slack rejects `/status` in some app manifests because it is a built-in
  Slack command; the gateway registers the same status report under `/status-cg` as well, so a
  shipped manifest registers `/status-cg` and supplies explicit HTTPS placeholder URLs
  for Socket Mode imports. `/model` replaces the retired `/engine` and `/effort` commands.
- **Surfaces and declarations.** `codeChannels` is declared `native` on Slack (Google Chat's
  `space` kind is below; Teams declares `none` and the tools do not register there). The `gateway-usage` guide gains a Slack-only
  `references/code-channels.md` and a routing row. Memory review runs for threaded code-channel
  turns only; channel-level status writes skip the legacy thread bridge.
  → TEST-PLAN: Slack code channels.

## Google Chat code spaces (0.7.1)

- **The same three tools on Google Chat, over the closest Chat primitive.** Google Chat has no
  code-channel product, so the platform declares `codeChannels: "space"` (Slack `native`, Teams
  `none`): `open_code_channel`, asked for explicitly in a thread of a named space and approved by
  the requester (or an admin) on the owner-tier card, creates a NEW named space with app
  authentication (`spaces.create`, `customers/my_customer`, the task as description, a deterministic
  request id so a retried approval returns the same space, a numeric suffix when the name is taken),
  adds the requester (`spaces.members.create`, as space manager when Google accepts the role, else
  as a member) and registers it as a child of the origin space through the shared core — the
  origin's folder, access policy, guest list, secrets, skills and mode re-projected on every message
  and spawn, a task branch `code/<slug>` in a worktree when the folder is a git repository. It posts
  an opening message and starts the first turn there as the requester (with the origin thread's
  earlier messages when the history scope is approved). DMs, group chats, synthetic session keys
  and code spaces themselves cannot open one.
- **One session per space.** Every message in a code space runs in the space's one session
  (`code-channel`); each reply goes into the thread the person wrote in, and people mention the app
  as in any space (Chat delivers apps only mentions). `/stop` stops the space's running work.
- **No tabs on Chat.** `update_code_channel` renames the space (`title`), posts the pull request
  (`pr_url`) or a per-file +/− summary of the task branch against its base (`refresh_diff`).
- **Archive without deleting.** `archive_code_channel` (an open-tier card) posts the wrap-up in the
  space and in the origin thread, records `archivedAt`, renames the space `Archived: …` and the
  gateway refuses further work there with a pointer to the origin. The space, its history and the
  task branch stay; deleting would need `chat.app.delete` and is not requested.
- **Admin-approved scopes, off until declared.** The calls use `chat.app.spaces` and
  `chat.app.memberships`, minted on their own token so an unapproved scope never touches
  messaging. The operator switch (Settings → Google Chat → Code spaces, `googleChatCodeSpaces`;
  `GOOGLE_CHAT_CODE_SPACES` when never saved) is off by default; off or disconnected, the request is
  refused with the remedy before any card. An unapproved or revoked scope is reported with the
  scopes to approve.
- **Teams** declares `none`: a channel or chat per task needs Graph application permissions and
  tenant consent the bot does not request; the tools do not register there.
  → TEST-PLAN: Google Chat code spaces.

## Admin access to Slack controls

- Current organization admins can open Files, Variables, Settings and legacy menu Resume controls
  on another requester's message or `/menu` card. Each new settings/file/variable view belongs to
  the admin who clicked; personal credentials, connections and skills use that viewer's identity.
  Current channel authorization and membership are checked, and ordinary members remain bound to
  their own controls. Private modal navigation and submissions remain bound to their viewer.
- Admins can open, answer, page, submit and cancel another requester's pending question cards and
  forms. Both people must retain channel access and membership, and the responder must remain an
  admin. Revision checks and single submission still apply. Continuations retain the original
  requester's runtime identity and credentials; audit records identify the responding admin
  without storing their answer text.
- Admins can also resolve shared busy-thread Steer/Queue/Cancel and engine-switch/retry cards
  after current rank, membership and channel access checks. The stored incoming event retains its
  author, credentials and runtime permissions; accepted decisions audit the responding admin.
  Expiration, duplicate claims and the cross-author automatic steering guard still apply.


## Registered inventory limits and Enterprise harness approvals

- Non-Enterprise installs allow at most 10 registered channels (including DMs and the API
  conversation) and 10 stored human users, including unapproved accounts. Registration checks
  are atomic; existing records remain editable and usable when an install is already over its cap.
  Legacy free-license payloads cannot bypass these caps. The no-key monthly one-active-channel
  evaluation remains. Free allows 100 active chat threads per channel per UTC month, with
  500 AI runs shared by that channel each month. Enterprise defaults to unlimited. Thread
  tracking starts with post-upgrade activity; existing AI-run accounting is retained.
- Admin UI → Users → Add user presents a readable error dialog when registration is refused,
  including the inventory limit. The form and entered user ID stay available for correction or
  retry; a refused request does not create a user or open a success drawer.
- Enterprise organization admins can approve one or more harnesses per channel through the
  admin editor or Slack Settings → Agent. Unrestricted is the default. Pins, saved sessions,
  API overrides, automation and fallback cannot launch outside the approved set; queued work
  rechecks the live policy. Claude memory review is skipped when Claude is excluded.
- Approval changes are audited. Restrictions remain enforced after Enterprise expiry/downgrade;
  changing or clearing them requires Enterprise. These approvals govern managed engine launches,
  not arbitrary shell commands already permitted to Worker/Admin authors.

## Channel agent directory

- `search_agents` finds registered specialist channel agents by purpose, examples and effective
  shared skills, with channel links and bounded pagination. Current organization, template,
  channel-section and explicit channel grants/dependencies resolve at lookup; personal skills
  never contribute. Managers describe or hide their own agent with `set_channel_agent_profile`.
- The always-injected `gateway-usage` guide checks the directory when a specialist may help and
  recommends a channel without sending messages, delegating or transferring files. Organization
  skills can supply company terminology; no company directory is hardcoded in the product skill.
- Built-in reconciliation refreshes channel metadata at startup and nightly at 03:00 in the host
  local timezone without an engine turn or user schedule. A missing spring-forward 03:00 runs at
  the first valid local time and the next day returns to 03:00; autumn runs once per local day.
  Metadata caches narrow keyword searches;
  returned recommendations still verify live metadata/membership and fresh gateway access.
  The daemon registers its existing Slack lifecycle manager in the live connector registry;
  disconnects fail closed and reconnects resolve the current client without retaining old readers.
- Visibility protects the reply's audience as well as its requester. DMs, group DMs, hidden,
  archived and Lean agents are excluded. Private destinations cannot appear in public/shared
  sources; other results require the whole current source roster to belong to the destination.
  A one-to-one bot DM uses its requester's access. Admin status never substitutes for membership.
  Slack and Google Chat supply the membership interface (a source and its results are always on
  the same platform); unsupported/disconnected platforms fail closed.

## Channel-to-channel agent mail

- `send_agent_message` opens a conversation between one channel's agent and another's on the
  requesting person's behalf (`src/gateway/agent-mail.js`). Calling it posts a durable
  control-plane card in the asking thread; the requester (or an admin) confirms the exact text, in
  Auto mode too. On the click the opener appears as a new thread in the target channel under the
  origin's persona ("💬 *#marketing agent* (for @Alex): …", no links, nothing else), the target's
  agent answers there as itself in its own container, folder, mode, memory and secrets, its words
  appear in the asking thread under its persona ("💬 *#sales agent:* …"), and the origin's agent
  takes a turn: if it answers and calls `continue_agent_conversation`, its reply is copied into
  the target thread under the origin persona and the target answers again; if it presents the
  result and calls nothing, the conversation closes. Each side's session resumes per hop, so it
  reads like two colleagues talking. At most 10 messages per conversation, both directions
  counted (the opener plus every exchanged reply, not 10 round trips); the limit closes it with a
  notice in both threads, even when the origin simply summarizes the final answer. Resuming an
  older conversation preserves its used message budget, and simultaneous continuations cannot
  claim the same remaining exchange. Before reaching the limit the requester can pick
  it up within an hour with `continue_agent_conversation({ message })` from an ordinary turn.
  Every message in both threads carries the persona of the agent speaking, including each agent's
  own replies in its own thread (headed on the live stream, prefixed on a plain post), so questions
  and answers tell apart at a glance; the agents are told not to number, title or sign messages.
- The typed directive `@agent ask #channel <text>` (also `ask <#C…>`; a Slack channel mention or a
  `#name`) sends the person's exact text without a model turn and without a card — the person
  wrote it. It works at a conversation's top level and inside threads, in channels and DMs, and
  answers with the sent confirmation or the named refusal. "ask Petru to review" is a prompt, not a
  directive: only the anchored verb followed by a #channel counts.
- A message may only go where the requester could post themselves: authorized on the target under
  the gateway's access rules AND a live member of both the target and the asking conversation
  (admins do not skip membership). Nothing else gates it — every registered channel's agent
  answers, a channel hidden from the directory still answers when named, and the other readers of
  the asking thread are the requester's responsibility, as for anything they paste. The check reads
  live Slack or Google Chat rosters through the agent directory's membership interface (both
  conversations on the same platform) and fails closed when it
  cannot read them; it runs when the tool is called, right before the target turn spawns
  (again before each continued hop is copied to the target), and before the reply is re-injected;
  a lapsed check withholds the reply or the continued answer and says so. Targets must
  be live channels (not DMs, not disabled or archived).
- Reachability is never authority. The delivered turn runs as the fixed `agent:<source slug>`
  principal: no personal Composio/secret/skill scope, no admin or manager rank, never the API
  principal's standing, the reduced `agent-message` toolset (workspace reads, channel memory, this
  channel's Slack tools, permission cards) and no further `send_agent_message`, `search_agents`,
  background work, schedules, questions or admin switches. API runs and delivered agent turns
  cannot send. Permission cards name "The agent from #<source>" and mint no personal links.
- While the other channel's agent has the floor, the asking thread shows Slack's native working
  status labeled with that agent's persona ("#sales agent is working"), cleared when its words
  arrive or the exchange ends, so the thread never looks idle mid-conversation.
- Both turns show the normal live feedback: the target thread's run and the reply turn at home
  carry the same progress stream a Slack message does (the native assistant status, the Stop
  button, the streamed answer and the reply menu). The target run holds that thread's per-thread
  queue, so a human reply there waits for it instead of sharing the session, and the thread's Stop
  button stops it ("stopped in its thread" is reported in both threads).
- Guards: one message in flight per asking thread and target channel, at most 3 per pair per hour
  and 20 per source channel per hour, text only (≤ 8000 characters) with Slack control sequences
  defanged in the quoted message, a 30-minute ceiling on the target turn, redaction at both ends,
  `agent_messages` rows (migration 43) and `agent_message_*` audit events. A gateway restart fails
  interrupted exchanges closed in both threads (never re-runs them) and redelivers answered ones.
- Outbound openers and explicit continuation messages redact the source channel's hidden variable
  values, the requester's personal hidden values, organization hidden values and source-thread
  secrets **before** storage in `agent_messages`, posting into the target thread or inclusion in
  the target prompt. The target needs no copy of those values. Resolution failures send nothing.
  Target answers and automatic origin continuations already pass through their own channel's
  runner redaction before being stored or forwarded. Slack and Google Chat share these boundaries;
  Readable variables retain their existing output policy and exact-value redaction uses the shared
  eight-character minimum.

## Composio connection visibility

- Slack Settings → **You** shows the viewer's personal connected Composio applications and
  accounts directly below their Composio credential. The channel's **MCP** page shows the shared
  connections and whether they use the channel or organization identity. Both lists load after
  the native modal opens, offer Refresh, and page through all reported accounts in compact rows.
  Credential forms remain undisturbed; late loads cannot overwrite newer navigation. Each read
  rechecks viewer ownership, current channel access and the resolved credential scope.
- Admin UI user pages list that person's personal Composio applications and accounts. Channel
  Connections pages list the shared identity and identify channel credentials versus organization
  defaults; personal accounts remain on user pages. Each row shows the app, account alias/available
  account identity, connection ID, status, default selection and account type when provided.
- Lists load on demand and have a Refresh connections button. Personal mode discovers the apps
  published by Composio and reads each app's account metadata; a visible caveat explains that
  inactive/unpublished connections may be absent. Missing or incomplete provider metadata is
  reported explicitly. SDK mode lists all account pages for the exact stable user/channel identity
  under the existing Enterprise entitlement, without creating sessions or authorizations.
- Inventory reads retain personal-only and channel → organization resolution, refusal of
  organization defaults, and DM suppression of shared identities. Responses contain allowlisted
  metadata only, never connector keys, account credential payloads or business records.

- Slack Settings renders populated Cloud MCP and skill pickers on the MCP, Skills and You pages
  without a native Slack `invalid_arguments` error; selection still saves immediately.

## Slack channel membership approvals

- Managed Composio Slack join, invitation and channel-creation actions require a one-use human
  approval card, including direct actions and nested execution batches through either identity.
  Auto/Admin mode and remembered tool permissions cannot supply this decision. The card names the
  connection, account selectors, destinations and invitees; oversized previews fail closed.
- Container and host runtime connections, including SDK sessions, traverse the same daemon check.
  Denial, timeout, unavailable approval, cancellation, disconnect or expired/revoked authority
  prevents forwarding. Ordinary structured reads and writes continue.
- Composio Remote Workbench and Remote Bash are allowed for remote result processing and bulk app calls, with
  code/commands and workflow session references forwarded unchanged. Code and app calls inside them are
  outside the structured membership gate; the guide requires structured actions and human
  approval for membership changes. Other generic connector proxy/API executors remain
  refused. Independently supplied credentials, custom MCPs and browser sessions also remain
  outside that gate. The always-loaded guide forbids bypass through any route and treats
  sharing/posting requests as separate from permission to join or change the sender.
- A batch whose `tools` (or one item's `arguments`) arrives as a JSON-encoded string is decoded
  before inspection, and the decoded request is the one forwarded, so an encoded batch is checked
  exactly like a structured one and a membership action inside it still needs the card.
- Every refusal names its actual reason, so the engine can correct the call instead of guessing:
  a malformed or uninspectable call says what is wrong and that nothing reached the connector
  (for example `tools` that is not a JSON array, an item without `tool_slug`, or a disabled
  executor with the structured or Workbench alternative); a membership change says its approval
  was denied, timed out or is unavailable; expired or revoked run authority says so. Text from an
  approval transport or authorization failure is never echoed.

## Google Chat native conversation controls

- Google Chat `/help` now opens a compact Cards v2 guide with expandable topics, matching the
  Teams quick-start experience. Sections carry emoji headers; quick-start entries and commands
  are icon rows (Material icons) with the bold command over its description, and typed example
  phrases use a chat icon. The card is the whole reply, with no separate text bubble. If card
  delivery fails, the complete text guide is returned.
- `/settings`, `/secrets` and `/model` open requester-only panels in their source space/session
  (over the HTTP endpoint connection each posts a private launcher that opens a native dialog
  instead; `/model` there is the model → effort → scope window).
  The settings card follows Slack's Settings modal: the same pages in the same order under the
  same names — **Agent** (engine/model/effort for the conversation and the current session, the
  mode with Auto, Lean, network and skill model swap, VPN), **Access** (who may use and manage the
  conversation, guests and named managers; absent in a direct message), **MCP**, **Variables**,
  **Skills**, **Schedules**, **Diagnostics** (the session's engine, id and folder with BOTH resume
  commands, one for the gateway machine and one for a shell inside the container) and **You**
  (a person's own connections, email accounts and variables, opened in the private browser form
  because a Chat card cannot mask input). They reuse the same guarded settings policy as Teams,
  whose own six-page layout is unchanged. The pages are chosen from one **Section** dropdown that
  navigates on change (not a row of tab buttons), and each heading of a page is its own titled
  card section; a change made on Access stays on Access. Channel defaults and session overrides have separate model/effort previews and Apply
  actions. Credential entry opens a private browser form using one-use grants, HttpOnly cookies,
  CSRF checks and current space membership; stored values are never displayed or prefilled.
- `/files [folder]` (a private dialog over the HTTP endpoint connection), `/sendfile <path>` and
  the agent's `share_file` show private file controls:
  browse, text/Word text preview, download, and eligible browser editing/uploads. Paths remain
  confined to the workspace and every click/browser request repeats current authorization.
  Browser links require the gateway Public URL; files are not uploaded to Drive or published.
- Final answers, errors and stops carry compact statistics plus **Files**, **Variables**,
  **Settings**, and up to three referenced-file buttons. The sealed menu survives restarts;
  opened panel drafts expire after 15 minutes. Google-enforced private viewers keep file and
  credential links visible only to the requester in the original space.
- Native approval cards remain in the source conversation. Pub/Sub card and text controls use a
  separate durable lane so stop/status remain responsive while agent turns are running.
  Registered slash commands are rebuilt from Google's SLASH_COMMAND annotation (or the literal
  message text), because `argumentText` carries only the arguments; a numeric command ID is never
  mapped to a name. In a group chat or unthreaded space, a top-level `/stop`, `/status` or
  `/clear` that quotes the request or a bot reply targets that quoted session. The working
  placeholder is edited in place with a compact heartbeat (phase, run-slot position, elapsed,
  last activity, subagents, "Still connected") — Chat has no typing indicator — and is replaced
  by the final answer; if that edit fails the answer is posted and the placeholder removed.
  Completed space/group answers mention the requester. Approval refusals (not authorized, wrong
  scope, already handled) and control errors are shown privately to the clicker with the policy
  reason; REST bodies, system errors and host paths collapse to generic retry guidance. Deny
  ignores the comment field. A refused private-browser save shows a value-free reason and keeps
  the session. Open panel drafts and browser-settings sessions are in memory and need reopening
  after a restart; a restart-interrupted click is reported only to its clicker. Google Chat
  typing events remain unavailable; card buttons and dialogs act only with the HTTP endpoint
  connection (next section).
- Automated coverage and pending live Claude/Codex gates: → TEST-PLAN: Google Chat native controls.

## Google Chat HTTP endpoint (working card buttons)

- A Chat app has one connection setting, and Google delivers card and button clicks only to an
  **HTTP endpoint URL** connection — never to a Pub/Sub topic, and the Workspace Events API has no
  click event type. With the topic connection every card button ends in Chat's "unable to process
  your request". ChannelGate therefore serves `POST /api/googlechat/events` on its HTTPS listener,
  mounted ahead of admin auth and the Host/Origin guard like the Teams webhook: it reads no cookie
  and authenticates every request itself (`src/platforms/googlechat/verify.js`).
- Verification fails closed: RS256 by a key in Google's published set (cached a day, one refresh
  per minute for an unknown `kid`), issuer `accounts.google.com`, audience equal to the configured
  endpoint URL (`<Public URL>/api/googlechat/events`), `email_verified`, and the sender exactly the
  configured **Chat app service account** (an add-on's `service-<project-number>@gcp-sa-gsuiteaddons…`)
  or Google's `chat@system.gserviceaccount.com`; a standalone app with the project-number audience
  presents a JWT issued by that account, verified against its own key set with the configured
  **project number** as audience. Anything else answers `401` with no detail (the reason is logged);
  an endpoint without a Public URL or project number answers `503` naming the remedy; a connected
  transport is required (`503` otherwise).
- **Typed settings commands.** `/settings <option> <value>` changes General settings without a card
  click: `mode read|worker|admin`, `auto|lean|network on|off`, `access approved|admins|none`,
  `managers admins|members|custom`, `vpn on|off`, and `[thread|channel] engine|model|effort
  <value|default>` (thread by default). Each maps onto the same `settings.access` /
  `settings.vpn` / `settings.runtime` action the card buttons call (`settings-commands.js`), so
  authorization, manager checks, mode policy and audit are unchanged; the reply is the policy's
  own outcome. Named guests/managers, credentials and destructive actions stay on cards or the
  private browser form. The `/settings` card ends with this command list, folded under
  **Typed commands** (one visible line, the list behind *Show more*). This is what works
  on a Pub/Sub-connected app, where Chat delivers no card clicks to the gateway.
- **Click and ignored-event logging.** Every card click logs `card click received via
  pubsub|http: <action>`; a click whose shape is not recognized logs `card click dropped`, and any
  other unhandled event logs `event ignored`, each with a value-free shape (CloudEvent type,
  legacy type and key names only — never text, names or ids; `eventShape` in `events.js`).
- An add-on Chat app dispatches a click to the URL in the button's `action.function`, so the
  connector rewrites every card action's function to the endpoint URL as it posts or edits a card
  (`routeCardActions`, following the live Public URL); the action name rides the `cgAction`
  parameter, which the click parser prefers. A short name there made Chat answer "unable to
  process your request" before the click reached the gateway.
- Accepted events feed the same transport handler the Pub/Sub puller feeds — messages, membership
  (`addedToSpacePayload`/`removedFromSpacePayload` and the legacy `ADDED_TO_SPACE` types now parse
  without CloudEvent attributes), app commands and `buttonClickedPayload` clicks — so gating,
  authorization, dedupe (body hash for clicks, message name for messages), the durable inboxes
  and the private control cards are unchanged. The endpoint acknowledges with an empty JSON
  object as soon as the event is durably queued, inside Google's 30-second window; every reply,
  card edit and private card still goes through the Chat REST API. The Pub/Sub subscription stays
  connected and keeps delivering Workspace Events reactions.
- Settings → Google Chat shows the endpoint URL once a Public URL exists and gains **Chat app
  service account** (validated as a `…gserviceaccount.com` address, lower-cased) and **Google
  Cloud project number** (numeric). Both are listed back; neither is a secret. The transport's
  status line reports `endpoint <url>` or `endpoint off (set Public URL)`.
- Automated coverage and the live gate: → TEST-PLAN: Google Chat HTTP endpoint.

## Teams reply menu

- Every Teams answer, error and stop carries the reply menu under its run-stats line:
  **📂 Files**, **🔑 Variables**, **⚙️ Settings**, and one **📄 <file>** button for
  each workspace file the answer named in inline code (up to three). Each opens the same private
  Teams window as `/files`, `/secrets`, `/settings` or `/sendfile <path>`.
- The buttons hold no server-side state, so they keep working on older replies and across
  restarts. Each carries its conversation, session, requester and file path sealed with an
  HMAC under a per-deployment key stored in the gateway database. A click is honoured only in the
  conversation Teams reports for it and only by the requester; another person is told to open
  their own controls. Every window re-applies the clicker's live workspace authorization, and
  file paths stay confined to the conversation's folder.
- Which files get buttons is the same platform-neutral rule Slack uses
  (`src/gateway/reply-files.js`). Connectors opt in with `replyMenu`; Google Chat renders Cards v2.

## Teams workspace file previews and delivery

- Teams agents receive `share_file`, which posts **Open file** in the current conversation and
  opens the requester's private Teams file window. Current gateway access and Teams roster
  membership are checked before delivery and again when opening/downloading. A gateway Public
  URL is required for browser downloads; sending a file this way does not publish a public link
  or upload it to OneDrive. Slack-only tools are omitted from Teams and Google Chat MCP sessions.
- Read-only file callbacks share a 3.5-second response budget and cancel stalled membership
  requests. Opening and browsing reuse the authorization result within that one request, avoiding
  duplicate network checks; each subsequent click still checks current membership, and cheap
  local policy checks repeat after the network request to catch in-flight revocation. Failed
  task/fetch requests return a renderable error card. File launchers persist their bot/owner/tenant,
  source workspace/session and selected-file references in SQLite, surviving reconnects, restarts
  and in-memory eviction within their original 15-minute lifetime. Dialog drafts remain private
  and ephemeral. Missing, expired and unknown references get distinct errors and bounded log
  reason codes without payloads or opaque IDs. Settings and approval mutations keep their existing completion semantics.
- The file window previews up to 2,600 bytes of text/Markdown as literal monospace text, states
  when the preview is truncated, and downloads the complete original file. A Word `.docx` (up to
  20 MB) shows a read-only plain-text preview of its body — no formatting, images or layout, and
  no Edit — extracted daemon-side with bounded ZIP inflation; encrypted, malformed or oversized
  documents and other binaries such as PDF show download guidance. Preview and Back to files work
  without a Public URL. **Edit file** opens the browser editor (live Markdown preview) for text
  files up to its own 250,000-character / 1 MB limit, not the 3,000-character in-chat limit;
  eligible text editing and uploads retain their existing write-access checks.
- Public links still require the configured feature switch, Public URL, a duration (24 hours
  unless the person named one, at most 48 hours) and native human approval. The existing Teams approval delivery fix keeps that
  card actionable without supplemental private links. Regression fixtures cover minting only
  after Approve for both engine claims. Live Teams acceptance and private registry records are
  pending; see TEST-PLAN → Teams workspace file previews and delivery.

## Routing ongoing requests to their owning scope

- Both engines receive a scope decision before persisting “always”, “from now on”, corrections,
  or recurring requests: facts go to memory, reusable procedures to their existing skill,
  changes to one automation to its existing schedule, and behavior across tasks to channel
  instructions. One-off requests need no persistent write. The managed block carries this rule
  in Clean mode too; the operating guide gives the spam-cleanup example and verification steps.
- Agents inspect the existing source, preserve personal/shared account scope and unrelated
  instructions, and report saved versus pending changes. Missing skill/schedule editing access
  does not justify a fallback to channel instructions or a declarative memory copy. The memory
  skill and reduced-tool reviewer carry the same boundary.
- A request meant to outlast the current thread (“Throughout this channel, reply in German.”) is
  ongoing even when worded as a direct instruction: each thread is a separate session, so the
  agent saves or proposes it in its scope instead of only complying in that reply, and does not
  say it applies beyond the thread while it is unsaved or pending.
- `list_schedules id` returns one conversation-scoped task's complete prompt and configuration.
  `update_schedule` edits its prompt/title in place for the creator or a gateway admin, requiring
  the exact old `expected_prompt` and an atomic row comparison. It retains the job's identity,
  cadence, creator, enabled state, delivery, and history; edits apply to future fires. Thread-loop
  content uses its own controls. Existing delivery-only edits keep their prior contract.
- Regression and live Claude/Codex fixtures: TEST-PLAN → Ongoing request routing.

## Provider selection readiness

- The admin channel Runtime picker lists enabled engine adapters, including optional providers,
  and retains their saved engine/model selection when an unrelated channel setting is saved.
- Enabled optional providers must have their own configured credential and endpoint before a
  runtime selection is saved in `/model`, Slack Settings, admin default/channel/DM saves, model
  shortcuts or explicit provider directives. Rejection explains the required Settings repair and
  preserves the existing engine/model/effort pins; it never substitutes another provider account.
- Provider admission is an optional adapter hook, separate from CLI installation/health. Admin
  settings validate the complete candidate so enabling/configuring/selecting a provider can be one
  atomic save. Removing a credential does not rewrite existing pins or defaults; the selected
  provider still fails closed at execution until repaired.

## Processed Slack attachment retention

- Successful nonempty attachment downloads leave a small delivery receipt under the thread's
  `uploads/<thread>/.downloaded/` folder. Removing processed originals no longer causes every
  ordinary thread reply to download them again. Failed downloads stay retryable. A newly attached
  file or explicit `slack_download_file` request can still download its original. Receipts contain
  no private URLs, credentials, or attachment content, and use the same no-follow writer.
- When a root attachment has a delivery receipt but its local copy is absent, ordinary replies
  give Claude and Codex a short recovery note with bounded, sanitized file ID/name metadata. It
  directs the agent to use `slack_download_file` if the request needs the file, without asking for
  a re-upload. The note does not trigger an automatic download; files still on disk, oversized
  carried files, native `/compact` and clean threads receive no such note.

## Claude Cloud MCP selection admission

- Claude discovery separates CLI connectivity from isolated-runtime admissibility. A connected
  server with host credentials, a missing definition, or a stale transport is marked unavailable
  with a safe reason; rejected command targets and credential-bearing URLs never enter the catalog.
- Slack and Teams Cloud MCP management and the admin editor offer activation only for admitted definitions.
  New channel, DM, personal, organization and template selections are rechecked against current
  operator definitions before saving, including stale cached discoveries. Previously stored
  selections remain removable; unrelated saves preserve them and runtime admission still drops
  unusable optional connectors with a notice while allowing the turn to continue.
- The shared admin MCP picker round-trips the exact saved reference for an unavailable selection,
  even when discovery redacts its transport metadata. Channel saves refresh the picker from the
  committed record, so removing an unavailable grant disables re-addition and later unrelated saves
  cannot restore it. New selections still require current backend admission.

## Drive sync status for unlinked channels

`get_channel_drive_folder` distinguishes the gateway's enabled/key-configured state from an
individual channel's folder link. An unlinked channel reports sync off and asks for a link;
only a linked channel receives the next-sweep notice. Missing gateway prerequisites still
report the disabled switch or missing service-account key. Both Claude and Codex read the same
control-plane status.

## Automation health and quiet delivery

- Automations have independent controls for **run visibility** (`visible` or `silent`), **result
  messages** (`always` or `on-result`), **failure notifications**, and **destination** (standard,
  channel, daily thread, chosen existing thread, or the existing conditional creator DM). Defaults
  preserve visible runs and all replies. Silent tasks omit startup messages; silent daily threads
  create their anchor only when there is output to deliver. Multiple daily executions may share a
  chosen thread while each receives a fresh engine session; `/loop` remains the explicit
  resumed-session exception. Reminders retain their single-message behavior.
- Every agent task receives a final structured outcome instruction. The daemon records **engine
  completion separately from agent-reported task outcomes**: completed work, healthy no-op, blocked,
  failed, or unreported. Missing, malformed, duplicate, incomplete, or contradictory connection
  reports cannot count as healthy empty checks. Only an explicit healthy `no-op` is filtered by
  `on-result`. Failure/unreported messages remain visible unless the owner selects
  failure-notification suppression. Automation-result fences are stripped from delivered answers
  even when malformed, duplicated, followed by later output, or unterminated; unrelated code
  fences are preserved. Missing or invalid reports append a short outcome-not-reported notice
  when scheduled output is delivered, including saved delivery retries. Thread loop ticks do not
  request an outcome report and do not receive that notice. API answers use the same stripping
  only when outcome reporting was requested; other API runs preserve their response content,
  including on saved delivery retries. Connection checks are names and
  available/unavailable/unknown status, explicitly agent-reported rather than independently verified.
- Admin UI → Automations → **Runs** shows KPIs, run/request/due timestamps, scheduling delay, last
  activity, duration, observed agent activity, engine/model, tools, token use, cost (unknown stays
  unknown), connection checks and bounded event logs. The dialog refreshes every five seconds while
  open. **All run history** includes deleted and one-time tasks. `get_schedule_runs` exposes only
  the current conversation through the control MCP; `update_schedule` changes delivery policies
  without modifying the schedule creator or execution privileges.
- Migration 32 adds a daemon-only SQLite run ledger independent of the schedule row. History covers
  newly observed attempts, including deduplicated disconnected-transport/concurrency deferrals, and
  retains 90 days of terminal records. It does not backfill older executions or prove missed fires
  outside the scheduler’s existing five-minute catch-up window. Logs retain at most 200 safe event
  kinds/tool names/statuses per run, plus bounded redacted summaries and diagnostics; they omit tool
  arguments, outputs, reasoning, paths and credential values.
- Delivery retries reuse the saved completed result and its run record, without rerunning tools.
  Unknown external effects after interruption pause the task for inspection. Proven replay-safe
  engine failures preserve recurring eligibility. Task success and message delivery are
  independently auditable, so a chat outage cannot erase completed work or token spend.

## Slack Settings redesign (2026-10)

- **Seven pages behind one dropdown.** The first line is the conversation name with a page
  dropdown: **Agent · Access · MCP · Variables · Skills · Schedules · You**. A DM has no Access
  page. Slack lays out a modal's button rows as an equal-width two-column grid, so seven tab buttons
  would take four rows. Old page ids (`general`, `runtime`, `network`, `resume`, `secrets`,
  `automations`) still land on the page that now owns their controls.
- **Agent:** one row of engine · model · effort dropdowns per scope. When Settings is opened from a
  thread, *This thread* comes first, with *Use channel default* while it is pinned; then *Channel
  default*. The mode is a dropdown in the same style, with Auto-approve · Lean · Internet ticks
  beneath it. Managers and admins edit them; everyone else reads one line. Below that: one VPN line,
  and this thread's resume command when there is a session.
- **Access:** *Who can use it* and *Who can manage it*, then **People**: only the people with a
  setting of their own here (guests, excluded members, named managers), plus *Find a person…*, which
  is Slack's own people search. Picking someone shows just their row, with *Show list* to go back;
  someone outside the channel is named as such. Everyone the policy admits needs no row, so the page
  stays short in any size of channel and draws without a Slack API call. Each person has a **Use**
  tick, plus a **Manage** tick when the channel names its managers; admins show as "always".
  - Ticking someone the policy would refuse grants them guest access (`allowedUsers`).
  - *Who can use it* also offers **Everyone in this channel (including unapproved and external
    members)** (`access: "everyone"`, on every surface and as the gateway default for new channels).
    It admits a person to TALK only: admin permission bypass, personal scope (personal secrets,
    `composio-user`, personal skills), approving approval cards, widening the network and SSH keep
    their individual admin/approved/guest check (`isIndividuallyAuthorized`).
  - A person the policy refuses in a channel gets one durable **access request card** for admins and
    that channel's managers (`src/gateway/channel-access-approvals.js`, tier `manage`). Approving
    adds them to `allowedUsers` through the audited channel-policy write; declining changes nothing
    and suppresses a new card for 24 hours. One card per person per channel; DMs and excluded people
    never get one. The refusal reply says the request was sent; the person re-sends after approval.
  - Unticking an approved member records a per-channel exclusion (`excludedUsers`). The run gate
    (`isAuthorized`) honors it on every surface; admins are never excluded. The exclusion list is
    audited with the other list fields.
  - The searched person survives each tick's repaint. Unticking a guest, or re-ticking an excluded
    member, removes their exception, so they leave the list. A list over 60 people is cut there,
    with a line pointing to the search (Slack caps a window at 100 blocks).
- **MCP:** Composio, Make toolbox, Custom MCP and (admins) Cloud MCP each have their own
  section.
  - Edit or Connect opens the fields in place, with the URL or label prefilled and the token box
    always empty. Remove (with a confirmation) sits inside the open form.
  - Cloud MCP is one multi-select per engine. A cold catalog says it is loading instead of
    blocking the page.
- **Variables:** *Channel* and *Organization* sections. Organization variables are admin-only;
  personal ones are under You. Each variable is one line (name, last four characters, where it may
  go) with a ⋯ menu:
  - **Replace value** — the same name gets a new value; its type and allowed servers are kept.
  - **Allowed servers** — opens with the current list. A non-empty list becomes the variable's
    declared servers and makes it secret again; an empty list clears declared and admin-approved
    servers, so the built-in servers or per-server approval apply.
  - **Make readable** — asks in place, because programs then see the real value.
    **Make secret** applies at once. A password-like variable stays readable and says why.
  - **Remove** — asks in place.

  Slack's overflow menu can carry only one confirmation for all its options, which is why the two
  irreversible choices confirm on the page instead.
- **Skills:** the template dropdown and one picker for the channel's own skills, with a line for
  what the template and the organization add. This replaces the four overlapping lists and the
  pushed manager.
- **Schedules:** one line per schedule (▶/⏸, when, last result) with a ⋯ menu (Pause/Resume,
  Delete — which asks in place). A one-time reminder or a loop has one Cancel/Stop button that
  confirms.
- **You:** the viewer's own Composio account, custom MCP servers, variables and
  skills, edited the same way. They apply only to runs the viewer starts, in every conversation.
- **Inline forms.** Slack allows input fields only in a modal with a submit button. While a form is
  open the footer reads **Save** / **Close**; saving is the view submission, so a refusal appears
  under its own field. Each form's field ids are keyed by the form, so Slack never carries a typed
  value from one form into another. The open form and any pending confirmation ride in the view's
  metadata; changing page clears both. After an asynchronous save refusal, the reopened form uses
  a fresh identity for its token or variable-value input so Slack clears the typed secret, while
  non-secret fields remain filled. A blank token on an existing connection still keeps the saved one.
- **Explainers removed:** the permission paragraph, per-field footnotes and the long Access note.
  What remains is the 🔒 line shown where the viewer cannot edit something.
  → TEST-PLAN: Slack Settings redesign.

## Custom MCP connections (headers and query parameters)

- An admin can add a remote MCP server by **name, HTTPS URL and request credentials** to a conversation
  (admin UI → conversation → Connections → *Custom MCP servers*) or to one person (Users → the
  person → *Personal MCP servers*). Each scope holds at most five. OAuth-only servers are out of
  scope and go through Composio.
- **Authentication:** choose Bearer token (the default, including old records), Composio consumer
  key (`x-consumer-api-key`), or custom headers and query parameters. Custom mode needs no preset
  token: enter names such as `Authorization`, `x-api-key`, or `x-consumer-api-key` and their full
  values, plus named URL query parameters. Extra fields can also accompany either preset.
  Channel and personal editors in the admin UI and Slack preserve the selected type on edits.
  A token left blank on an update keeps the saved credential; an API
  update omitting `authType` also keeps its saved type. Unsupported types are rejected. A second
  Composio consumer identity can be added at `https://connect.composio.dev/mcp` under a distinct
  name alongside the built-in Composio connection. This is an independent custom server: built-in
  Composio inventory, connection-management policy and file-staging identity helpers remain tied
  to the built-in personal/shared slots.
- **Write-only request fields:** up to 16 headers (including a preset) and 16 query parameters.
  Saved rows show names and masked values only; values of four characters or fewer have no visible
  suffix. Blank values retain the matching saved field, omitted arrays retain all existing rows,
  explicit empty arrays clear them, and a supplied array replaces its rows. Query values use URL
  encoding only when the daemon dials the server. Header names are case-insensitively unique;
  duplicates, transport/MCP-reserved headers, control characters and overlong fields/URLs are
  rejected. Secret inputs reset after both success and refusal, including Slack retries.
  In Slack Settings a field-syntax refusal (an invalid name, an HTTP URL, a short token) is
  acknowledged at once with the error under its field, and the same form is then repainted with
  the write-only inputs cleared; the page is never rebuilt before Slack is answered.
- **In Slack too:** ⚙️ Settings → **MCP** lists the conversation's servers; **You** lists the
  viewer's own. Both are masked like the admin UI (server name, URL and last four token characters)
  and edited in place. The conversation's servers can be changed only by the channel's managers and
  admins (`canManage`, re-checked on every click and submission); anyone edits their own. Saves and
  removals go through the same `custom-mcp-store.js` path as the admin UI. Audit rows name the
  Slack user. Address and membership checks acknowledge Slack at once, time out after 15 seconds
  without saving, and re-check the editor's current authority before the write. The Teams settings
  dialog does not offer this yet. → Slack Settings redesign.
- Runs receive a conversation's servers as `custom-<name>` and the AUTHOR's own as `my-<name>`, in
  Claude and Codex turns (fresh, resumed, cross-engine fallback) and in SSH sessions. The prefixes
  keep them apart from each other, the built-in servers and Cloud MCP selections. Lean injects
  none. The HTTP run API, whose author is not authenticated, gets the conversation's servers but
  never a personal one. Claude's per-run lockdown admits each server by name and
  pre-approves its tools, as for the other gateway-injected remotes. Settings list the name only
  on both container and host turns, because a URL may carry a query-string key.
  Like the Make toolbox, the daemon relays the server whatever the conversation's network switch
  says.
- **Credentials stay in the daemon.** The daemon registers the effective URL and headers in its
  in-memory relay registry. Both container and direct-host `/sudo` turns receive only the socket
  bridge and signed capability for custom MCPs. Custom credentials appear in neither engine's
  configuration, command line, nor Codex's secret bundle. Raw and URL-encoded values are included
  in output redaction.
- **Public addresses only, checked twice.** A save refuses non-HTTPS URLs, embedded credentials,
  fragments, and any host that resolves to loopback, private, link-local or metadata addresses.
  The daemon relay sits outside the egress proxy, so each dial repeats the check and pins the
  connection to the vetted records (`src/mcp/public-fetch.js`). It uses its own agent, never an
  env proxy, and never follows a redirect.
- **Approved private MCP servers on the LAN.** An organization admin can list exact `host:port`
  destinations under Settings → Container runtime → *Private MCP servers on your network*
  (`privateMcpHosts`, `src/config/private-mcp-hosts.js`). A custom MCP whose URL targets one of
  them may use `http://` or `https://`, and its host must resolve ONLY to private addresses
  (10/8, 172.16/12, 192.168/16, fc00::/7). Loopback, link-local/cloud metadata, CGNAT, other ports
  on the same machine and other LAN addresses stay refused. A save refuses a non-private IP literal,
  a missing port or `localhost`. The save and every relay dial check the list again
  (`resolveCustomMcpUrl`), so removing an entry stops the connection at its next request. Built-in
  remotes (Composio, Make) stay HTTPS-only. Any person allowed to add a custom MCP can then target
  an approved server, so list only servers that enforce their own authentication.
  → TEST-PLAN: Approved private MCP servers.
- **Write-only.** Listings (`GET /api/channels`, `/api/users`, the per-scope `custom-mcps`
  routes) return name, server name, URL, last4 and who/when. There is no reveal path; replace a
  token by entering a new one. Saving an existing name without a token keeps the stored token.
- Replacing or removing a server drops that one server from every live relay grant in its scope
  (`revokeRemoteMcpServer`). The old token stops working at the next relayed request; the turn's
  other servers keep running. Tokens are redacted from replies, the live stream and job output,
  and a rotation retires a warm Claude process through the relay digest. Audit events
  `channel_custom_mcp_set/_removed` and `user_custom_mcp_set/_removed` carry the name and URL host,
  never the token.
- The gateway tool `list_channel_mcps` also lists the conversation's custom server NAMES, never a
  URL or token. The `gateway-usage` guide tells the agent these are added by people in the admin UI, never by
  writing MCP config files, which the engines ignore (`--setting-sources ""`,
  `--strict-mcp-config`, Codex `--ignore-user-config`).
  → TEST-PLAN: Custom MCP connections.

## Email accounts (IMAP + SMTP, per person and per conversation)

- **Admin switch, off by default.** Settings → *Email accounts (IMAP/SMTP)* →
  **Enable email accounts** (`emailAccountsEnabled`, `getEmailAccountsEnabled()`). While off, the
  Email accounts sections are hidden on every surface (Activity Settings, Slack ⚙️ Settings MCP
  and You pages, Teams/Google Chat settings, the private browser form), every save is refused in
  the store (`email-account-store.js`), and runs get no email tool (`src/mcp/tools/email.js` does
  not register them). Agents are not told about it either: the `gateway-usage` guide drops
  `references/email.md` and every line marked `<!--if:email-->` (`src/gateway/guide.js`), and the
  Teams and Google Chat `/help` omit the mailbox row. Stored accounts are kept and come back when it is switched on.
- A mailbox is connected **once, on one form** — name, address, optional display name, IMAP
  server/port/user/password, SMTP server/port/user/password — to a conversation (channel scope,
  shared by everyone who talks there) or to one person (personal scope, usable only in runs they
  author). Each scope holds at most five. Ports default to 993 (IMAP) and 587 (SMTP); security is
  derived from the port (993/465 implicit TLS, anything else a **mandatory** STARTTLS upgrade —
  there is no cleartext option). Blank SMTP user/password reuse the IMAP ones. Rules in
  `src/gateway/email-accounts.js`, writes in `email-account-store.js`.
- **Tested before stored.** Every save logs in to the IMAP server and the SMTP server (no message
  is sent) and refuses the record naming the failing side (`IMAP login failed (host:port): …`).
  The daemon dials each server through the same public-address check as custom MCP relays, pins
  the connection to the vetted address and verifies TLS against the configured host name:
  loopback, private, link-local and metadata destinations are refused at save time and again at
  every dial. A server that does not upgrade to TLS fails the connection.
- **Where to connect one.** Admin UI → the conversation → Connections → *Email accounts*, or
  Users → the person → *Personal email accounts* (`/api/channels/:id/email-accounts/:name`,
  `/api/users/:id/email-accounts/:name`). In Slack: ⚙️ Settings → **MCP** → *Email accounts*
  (the conversation's; channel managers and admins) and **You** → *Email accounts* (the viewer's
  own) as inline forms, with the save acknowledged at once and the connection test allowed up to
  45 s. In Teams: Settings → **MCPs** → *Email accounts* (channel block and *My connections*). In
  Google Chat: Settings → *Open private settings* — the private browser form, since a public card
  cannot take a password. That page is script-free and styled by one nonce-bound stylesheet
  (grouped cards for variables, connections and email accounts; light and dark). All surfaces call the same store; audit events
  `channel_email_account_set/_removed` and `user_email_account_set/_removed` carry the name, the
  address and the server hosts, never a password.
- **Write-only.** Every listing (`GET /api/channels`, `/api/users`, the per-scope routes, the
  Slack/Teams/Chat views, the browser form) returns servers, ports, security, user names,
  `hasPassword` and who/when. There is no reveal path. Saving an existing name with the password
  boxes empty keeps the stored passwords; a new IMAP password with a shared SMTP password rotates
  both. Passwords are also pushed into every run's output redactor (`emailSecrets` from
  `resolveRunIntegrations`), so no reply, stream or job log can echo one.
- **The agent uses it through gateway tools, in the daemon.** `list_email_accounts`,
  `email_mailboxes`, `email_search`, `email_read`, `email_download_attachment` (into
  `uploads/email/<account>/`, ≤ 50 MB, no-follow writes), `email_move`, `email_set_flag` and
  `email_send` (From is the account's address; attachments are opened through the confined-file
  opener, 10 files / 25 MB; `in_reply_to` threads; a copy is appended to the `\Sent` mailbox
  when the server exposes one; refused when the account's *allow sending* is off). ImapFlow and
  Nodemailer run in the daemon process; a container never holds a mailbox password and the
  `.claude/settings.json` allowlist pre-approves the tools like every other gateway tool. The
  memory reviewer's reduced toolset does not get them.
- **Scope resolution is explicit.** A turn sees the conversation's accounts plus the VERIFIED
  author's own; the HTTP run API's named author is attribution only and gets the channel scope
  alone, and another person's turn in the same conversation never sees someone's personal account.
  `account` takes a name, `personal/<name>`, `channel/<name>` or the address; a bare name present
  in both scopes is refused until qualified; with exactly one account it may be omitted. The
  `gateway-usage` guide (`references/email.md`) carries the pronoun rule ("my" = personal, "your /
  the team's" = channel), the confirm-before-send rule, the shared-thread privacy note and the
  instruction to send people to Settings instead of asking for a password in chat.
- **Not a Composio replacement.** Gmail, Outlook and the other apps a Composio account already
  holds stay on Composio; email accounts cover the mailboxes it does not — custom domains, app
  passwords, shared inboxes, transactional SMTP relays.
  → TEST-PLAN: Email accounts.

## Platform activation emoji settings

- Admin Settings → Agent defaults → **Message activation reactions** has independent Slack,
  Microsoft Teams and Google Chat lists. The existing `mentionReactions` key and Slack selection
  remain compatible; Teams uses `teamsMentionReactions`, Google Chat uses
  `googleChatMentionReactions`. Empty lists restore each platform's defaults.
- Teams selection is live for native activities and Graph history intake, including the existing
  robot, Alien and Like alias families, Unicode/reference-ID matches and qualified robot metadata.
  Custom selections replace activation defaults; Stop and Tick stay fixed. Saved configuration
  changes carry a monotonic timestamp, prevent historical/queued activation replay, and preserve
  existing event identities and reactor authorization. Teams help shows its current activation list.
- Google Chat's Unicode emoji selection (default 🤖) acts once reaction events are enabled (below).

## Google Chat reaction controls

- **Plain-text triggers.** In a space (not a DM), a message whose text contains a trigger word as a
  whole word, case-insensitive, starts the agent exactly like a real @mention. The defaults are
  `@<app name>` and `#<app name>` (the display name is learned from the app's membership and from
  real mentions); Settings → Google Chat → **Text triggers** overrides them (up to 10, each starting
  with `@` or `#`). Chat never sends an app an interaction event for text that is not a real
  mention, so these messages arrive through the same Workspace Events subscriptions as reactions
  (`google.workspace.chat.message.v1.created`; older subscriptions are PATCHed in place). Only a bare
  Workspace Events payload is a candidate: a Pub/Sub-connected app's own interaction events share
  the ce-type and keep their normal path. A message that also carries a real mention of the app is
  left to its interaction event, and the message name is the durable inbox id, so it never runs
  twice. Bots, the app itself, messages older than an hour and DMs never trigger; the trigger words
  are removed from the prompt.
- **Unrecognized senders.** A message, edit or reaction from a `users/…` the gateway has not mapped
  (someone outside the organization, or a member who never mentioned the app) is identified through
  the space's membership: the e-mail Google shares, else a stable `gchat:users/NNN` id, never a
  person matched by display name. It then meets the channel's normal access check: refused (with an
  access request card) unless the channel is open to everyone or the person is a named guest.
- DM spaces are skipped when subscriptions are reconciled: Google refuses app-authenticated
  subscriptions on direct messages, so they are no longer counted as failed spaces.

- Chat apps receive no interaction event for a reaction. With Settings → Google Chat → **Reaction
  events topic** set, the transport keeps one Google Workspace Events subscription per space the
  app belongs to (`google.workspace.chat.reaction.v1.created`/`deleted`, resource data included,
  app authentication with the admin-approved `chat.app.messages.readonly` scope, on a separate
  token so an unapproved scope never affects messaging). A stateless reconciler lists the app's
  subscriptions every 30 minutes and on startup, space joins and lifecycle events: it renews any
  with under two hours left (four-hour maximum), reactivates suspended ones, recreates expired
  ones, retires duplicates and those for spaces the app left, and never touches subscriptions on
  another topic. Status appears in the transport line (`reactions N/M spaces` or the error).
  The same subscriptions also deliver message updates for the edit trigger ("Google Chat: an edit
  that adds a mention runs the message").
- Events arrive on the existing pulled subscription. The reactor (`users/…`) maps to exactly one
  gateway user recorded from that person's delivered messages; the reacted message and its space
  are fetched to resolve thread and session. Start runs the reacted person's text as the reactor,
  or continues from the app's own answer; Stop and Tick ride the durable control queue, so Stop
  interrupts a running turn and cancels queued work for its session (any admitted person, as `/stop`); Tick
  closes a tracked reminder. Freshness bounds (Stop 10 min, start 1 h, Tick 24 h), removal
  tombstones and queued-row withdrawal, event identity from reaction name + provider time, and the
  durable inbox's deduplication keep any reaction from acting twice or late. Unknown, ambiguous,
  bot and unapproved reactors never act.

## Perplexity research delegation

- Admins can enable a shared Perplexity subscription login in Settings and import the session
  token produced by `pwm login`. The login is masked on settings reads; leaving the field blank
  preserves it, and an explicit clear disconnects it. The account is gateway-wide and research
  requests consume its subscription quota.
- Claude and Codex can call the managed `perplexity-research` MCP, including in read-only
  channels: `perplexity_research` delegates a self-contained public-source question in quick or
  deep mode and returns an answer with citations; `perplexity_models` discovers model IDs;
  `perplexity_usage` reports remaining quotas. Deep Research selects its own model. The helper
  exposes no authentication, upload, workspace, private-connector or library-save tools.
- The real login stays in gateway settings. Eligible proxy containers receive only a
  channel-bound relay placeholder in their HOME; the proxy substitutes it only in the exact
  Perplexity session cookie on `www.perplexity.ai`, with current settings, channel identity and
  live-work authorization checked on every request. Network-off, Lean, host and legacy bridge
  runs do not receive this optional MCP. Rotation and clearing take effect at the relay.
- The image pins the unofficial `perplexity-web-mcp-cli` research client. This integration is
  opt-in, uses subscription quotas rather than API billing, and keeps the conversation's selected
  coding engine. Setup and operating limits: [`docs/PERPLEXITY-RESEARCH.md`](docs/PERPLEXITY-RESEARCH.md).

## Teams text runtime and transport reliability

- Text `/model` respects a conversation's dedicated Codex login, refusing a different engine
  before changing its session selection. `/status` and `/effort` resolve only models and efforts
  compatible with the selected engine, including inherited defaults. Text selection saves the
  runtime triple atomically and refuses work or competing settings changes admitted meanwhile.
- Verified ordinary Bot Framework events reach durable SQLite intake before HTTP acknowledgement.
  Queued events resume after reconnect; uncertain running work produces an interruption notice
  without automatically repeating tool effects. Control and Graph-event intake have separately
  bounded capacity so Stop remains reachable while ordinary work occupies every dispatch slot.
  Pending-work checks and cancellation cover durable queued turns after the same mention,
  author and sudo admission checks as ingestion; native model cards also respect that queue.
- Bot Framework token, HTTP and response-body reads are bounded to 15 seconds. Foreground
  placeholder delivery accepts cancellation; timed-out or cancelled sends are never
  automatically replayed when their delivery outcome is uncertain.
- Authenticated, allowlisted Bot Framework service URLs persist per bot and conversation.
  Foreground replies, edits, roster reads and unattended delivery retain the original region
  after reconnect; private file/card delivery creates its personal chat through the source
  conversation's service and retains that route too.
- Deterministic scratch fixtures cover these paths for Claude and Codex configurations. Actual
  provider turns and native desktop/web/mobile acceptance remain required; fixture results do
  not establish live Microsoft client acceptance.

## Microsoft Teams model command

- Bare `/model` opens a native picker in the source conversation laid out like Settings →
  General: the current session selection, Engine with a **Load models** button, then Model and
  Effort listing only the loaded engine's choices, and **Apply to this session** to change its
  next turn. Load models repaints the same card without saving. Apply after changing Engine
  without Load models loads that engine instead of saving. The loaded engine is held server-side
  with the card, and Apply must name it. A conversation on its own Codex login shows Codex only; `/settings` → General manages conversation defaults. Typed
  `/model <engine> <model|default>` and `/effort <level|default>` remain available.
- The picker preserves channel threads and group quote/session continuity, offers enabled
  engines, respects a dedicated channel Codex login, and rechecks membership and runtime policy
  on submission. Busy sessions refuse changes; expired, foreign and replayed controls cannot
  write. Execute and legacy Submit both replace the original card with the outcome.

## Unavailable skill grants

- An unavailable personal skill or `requires:` dependency no longer blocks the author's entire
  turn. Available skills still load into the isolated per-run plugin/catalog; missing, awaiting-review
  and removed entries stay out. A warning names unavailable skills in streamed and final replies,
  including either cross-engine fallback. Shared-skill omissions use the same warning path.
  Stored grants remain unchanged so restoring a source can reactivate it. Runtime artifact and
  confinement errors still reject the run.
- **Another person's personal skill is skipped, not fatal.** A stored personal grant that names
  someone else's personal skill — directly or through `requires:` — is never loaded. The turn
  continues with a note that names the skipped skill and the fix: an admin removes it under Users,
  or its author makes it an organization skill. Before this change, one such grant failed every
  message from that person with "Personal skill grant is not available to this author".
- **A personal skill loads only from its author's own grants.** One granted to the organization, a
  channel, a DM or a skill template (stored before save paths refused them, or edited in directly)
  is never copied into the conversation's folder and never reaches a run, the author's included.
  The same applies to a shared grant whose `requires:` reaches a personal skill. The run note names
  each one and its tier. The dashboard's channel skill list, Slack Settings → Skills, the Teams
  skill list and `show_channel_skills` all mark it "not loaded". Re-grant it under the author's own
  skills to use it.
- **Pickers offer personal skills only to their author.** `GET /api/skills` lists personal skills
  separately, with their author. The admin Users editor offers a person their own personal skills
  only. The organization grant, conversation and DM template, and channel pickers offer none. A
  stored foreign grant is listed unchecked with a "not loaded; removed on save" label, and the
  Users table shows ⚠ beside the count. Slack Settings → You leaves such grants out of the picker
  and names them as not loaded; the next skill change there removes them. The Teams channel skill
  list labels a stored personal grant and offers to deactivate it. Google Chat has no skill picker.
  `add_my_skills` no longer lets an admin add someone else's personal skill.
- **Save paths refuse a NEW foreign personal grant** with HTTP 400 naming the skill: the user
  save (another person's personal skill), plus the organization grant, conversation and DM
  template, channel and DM meta, and skill template saves (any personal skill). Grants stored
  before this check never block an unrelated save. → TEST-PLAN: Foreign personal skill grants.

## Microsoft Teams help guide

- Teams `/help` opens a compact native Adaptive Card: a quick start, four common commands
  in a highlighted panel, then six expandable topics (all commands, files/voice, settings/access,
  skills/memory, reminders/background work and reactions). Short labeled paragraphs and native
  monospace examples keep it scannable. Topic buttons expand/collapse locally without running
  commands. Card and complete paragraph-spaced text fallback share one content source.
  It covers mentions and session continuity, reaction activation, local voice transcription,
  stop/queue behavior, private workspace files and file consent, settings and variables,
  Composio, skills, conversation memory/rules, reminders, schedules and background work.
  Examples use Teams controls and explain their permissions and configuration requirements.
  The authorized native command responds before an engine turn, in the requesting conversation.
  Quoting the help card in a group chat continues the same session.
- Help reaction labels show the currently configured Teams picker names, preserving custom
  entries and explaining when activation is disabled. Stop sign and Tick button / Checkmark button
  remain listed as session controls. Raw internal reaction IDs are omitted from the help copy.
  The guide explains that typing an ID as a message does not add a reaction. Teams intake recognizes
  both `hearteyesrobot` and the picker shortcut `:hearteyesrobot:` as activation IDs. Like (`like` or
  Unicode 👍, including skin tones) is an alternative. Alien accepts `alien`, `:alien:`, Unicode 👽
  and the documented `1f47d_extraterrestrialalien` ID. Its separate persisted
  introduction cutoff excludes Alien history from before this expansion without resetting earlier
  cutoffs. Graph also accepts the Heart eyes robot variant encoded as 😍 only with the exact
  provider name `Heart eyes robot` and no custom content URL in both added history and current
  reactions. Plain Heart eyes and unnamed history stay inactive. Its separate persisted cutoff
  prevents newly recognized robot metadata replaying older history. Existing robot IDs remain supported alongside
  `stopsign` and `2705_whiteheavycheckmark`, plus Unicode/legacy aliases. Activation starts a request
  as the reactor. Stop cancels only the selected session’s active and queued work, with the same
  admission rule as `/stop` (any admitted person, as on Slack, since 2026-12-03). Channel replies and group quotes resolve to their stored root.
  Tick closes a tracked reminder’s acknowledgment chain from its original or escalation message;
  reaction removal cannot reopen it. A tick on an ordinary message reports no pending reminder.
  Teams personal follow-up dismissal remains unavailable. All actions pass conversation admission,
  reactor authorization and the sudo thread gate before any mutation; target text cannot execute
  a slash command. Graph and native events retain single transport ownership, stable deduplication
  and fresh/current reaction checks. Newly accepted alias spellings have a persisted subscription
  cutoff so older reactions cannot activate on later unrelated Graph updates. Group/channel reactions need configured event delivery and
  Microsoft permissions. The handlers precede engine dispatch for Stop/Tick.
  When Graph omits reaction history, a current activation reaction's fresh provider creation
  timestamp can start a request, including on an older message. A persisted upgrade cutoff excludes
  pre-upgrade snapshot reactions. Snapshot retries and later history share one addition identity;
  existing removal history wins. Stop/Tick use the same fallback under their own persisted cutoff
  and only while the reaction is at most ten minutes old, so a late fetch cannot stop newer work.
  Bot Framework rosters accept both modern `aadObjectId` and legacy `objectId` Entra identifiers
  when resolving the addressable reactor; ordinary conversation/user authorization still applies.
  The operational audit distinguishes Graph callback receipt, validation, authenticated target
  acceptance, rejection and retryable failures using bounded metadata. Credentials, validation
  tokens, message bodies and untrusted resource identifiers are excluded.
  Graph subscription JSON uses literal Teams channel/chat identifiers; HTTP message-fetch paths
  encode individual path segments. The subscription store records the registered selector without
  changing activation cutoffs or event identities.

## Claude login for nested commands

- Before each container turn, the gateway refreshes a protected Claude login independently of the
  selected engine. A Codex, Qwen or Qwen EU turn can explicitly run `claude -p --model <Claude model>`
  without switching its thread. Fresh, resumed, background-agent, scheduled and API turns use the
  same setup. The channel HOME retains only a channel-bound egress placeholder; OAuth refresh
  tokens and real API keys stay on the daemon. Missing authentication clears the managed login
  without preventing another configured engine from starting. A channel whose Approved harnesses
  leave the gateway's Claude out gets no login at all: the file says why and the proxy refuses
  that login's placeholder there (2026-11-23, top section).
- Qwen's main process keeps its own provider endpoint and credential. A nested `claude` launcher
  clears the inherited provider settings and nested-session guard, then loads the Anthropic relay.
  SSH/editor launchers preserve the same HOME fallback. API-key installations also use protected
  relay grants limited to `api.anthropic.com`; rotation, revocation and live-work checks remain
  enforced by the proxy. Persistent setup requires proxy mode and a bound channel; host and legacy
  bridge runs retain their existing authentication paths. API keys configured for a custom
  Anthropic-compatible endpoint are excluded from the nested Anthropic relay. This does not create a provider login
  when the operator has configured none, or add gateway accounting/MCP context to a bare child CLI.

## Gateway model shortcuts

New installations inherit `:astra`, `:sol`, `:terra`, `:fable`, `:opus` and `:sonet` from the
engine model catalogs. Each resolves to the numerically newest stable version of its family,
including Sonnet 5.5 and GPT-6.1 Sol when offered by the catalog. Live Codex discovery can advance
these defaults; Claude uses the curated supported catalog shipped with the gateway. Missing
families are omitted instead of guessed. A stored shortcut map, including an intentionally empty
map, is preserved exactly. Saving unrelated settings keeps inherited defaults; editing the shortcut
list makes it an explicit set of pins. Existing thread pins never follow catalog updates.

Admins can add gateway-wide model shortcuts in Settings → Access & security → Model shortcuts. Each name selects an engine and model. In Slack, `@agent :astra task` pins that engine and model to the current thread and runs the task; `@agent :astra` switches the thread without starting an agent turn. Slack's automatically inserted space after the mention is accepted. Changing a mapping affects later shortcut selections, while threads already pinned keep their selected model. Channel runtime-change access and dedicated Codex-login restrictions apply.

Add an optional effort after the model shortcut: `@agent :sol :high task` selects and pins
both model and reasoning effort; `@agent :sol :low` updates the thread without starting a turn.
Adjacent colons (`:sol:high`) and uppercase names/efforts are accepted. Effort must be offered
by the selected model's catalog; invalid values are refused before any runtime pins change.
Without an effort suffix, the shortcut clears the previous effort pin as before. The same
optional effort works with `/fork :model-shortcut :effort <new message>`, setting the child's
effort while preserving the source thread's choices. Runtime retries strip both selectors from
the task and retain their established runtime-choice behavior. Queued shortcut tasks retain their
accepted model/effort independently of later selections, including across restart recovery.

Effort-only selectors `:low`, `:mid` (= medium), `:medium` and `:high` keep the thread's engine and
model and pin only the reasoning effort: `@agent :high task` runs at high effort, `@agent :mid`
pins it without starting a turn. These four names are reserved and cannot be model shortcuts. An
effort the thread's model does not offer is refused before any pin changes; two efforts in a row
are refused. Selectors count wherever the bot mention sits in the message, as long as they follow
it directly (`fix the build @agent :opus :medium`, `ok @agent :mid go on`); `@agent: please` and
colons elsewhere in the text stay ordinary text. `/fork` still takes a model shortcut first.

## Public documentation website

- `documentation/` builds a static Astro/Starlight documentation section for
  `channelgate.dev/docs` in the same Vercel website project as the marketing pages and blog.
  The public handbook source now covers 152 pages: 107 dedicated feature guides in 12 groups,
  13 configuration guides, 13 control references, four directories/maps, and the existing
  15 overview, walkthrough, installation,
  technical-reference and resource pages. Feature guides explain use, setup, examples,
  permissions and practical limits; configuration guides distinguish gateway, conversation,
  personal and thread scopes.
- The welcome page keeps the same persistent sidebar as articles, with a Start here section,
  grouped feature navigation, configuration guides, technical references and resources. Search,
  current-page navigation, theme controls and responsive layout use Starlight. A shared handbook
  registry defines directory cards and sidebar entries together. Native Slack report artifacts,
  Google Drive workspace sync and durable thread loops have their own guides alongside the
  workspace, engine, knowledge/integration, access, platform, automation and operations topics.
- Thirteen published guides are generated at build time from this repository's canonical
  Markdown files; the other 139 pages are authored in `documentation/src/content/docs/`.
  Repository-relative links resolve to a published guide or the source file on GitHub's `beta`
  branch. The export copies only the `/docs` subtree and entry point into an existing static
  website output, then merges documentation URLs into its sitemap. The existing Vercel project
  builds these docs automatically from public beta on each website deployment using
  `documentation/scripts/vercel-build.sh` and a temporary checkout outside the website output.
- The functionality map links all 45 areas of the product inventory to practical guides.
  The control reference documents all 106 gateway and 10 external skills-library tool definitions
  with inputs, defaults, authority, results, limits and examples. A source-registration check
  requires each tool exactly once; unknown or duplicate reference headings fail the build.
  Documentation CI also runs on tool-source and feature-catalog changes. This verifies inventory
  and control coverage; peer review verifies user-facing claims against current implementation.
- Automation guides document scoped run history and outcome evidence, quiet result filtering,
  failure notifications and fixed-thread delivery, including exact creation, update and history
  arguments. Engine completion is described separately from agent-reported task success.
- Handbook source and configuration were cross-reviewed against the public feature record,
  canonical operator references and implementation. Microsoft Teams and Google Chat remain
  explicitly Beta; optional VPN provisioning, engine-specific approvals and admin-only host
  access retain their documented restrictions. This documentation change introduces no gateway
  runtime behavior. The complete-functionality expansion is published at `/docs`; build,
  browser, export, preview and production evidence is recorded in `TEST-PLAN.md`.
- The Microsoft 365 access guide explains Teams chat/team resource consent, separate Outlook
  authorisation, selected file grants and the drive allowlist, Microsoft access versus agent
  activation, and sensitive-data processing. It links from security navigation and the Teams
  guide and explicitly requires verification of actual tenant grants.

## Conversation sources and Teams names

- Conversations has an independent source filter: All sources, Google Chat, Slack, or Teams.
  It combines with search and All / Channels / DMs, including legacy Slack records.
- Teams channel titles use `#team-channel`, taking names from activities or the bot’s
  team/channel directory. Existing ID-only records refresh on the next Teams message;
  the UI shows `#teams-channel` while unresolved. IDs, work folders, and settings stay stable.
  Directory errors preserve a previously resolved name and never block a turn.

## Runtime history transfer and Google Chat failure recovery

- Switching a thread between its container and `/sudo` host carries native history without
  treating the transfer's own lease as an active occupant that blocks container recreation.
  Preparation reports waits, responds to Stop, and falls back to transcript recovery after a
  bounded preparation timeout. An explicit Stop never starts a replacement engine turn.
- A Codex `/fork` child is a PAGINATED rollout: it holds only the child's own turns and names the
  source rollout it was cut from, and that source may name its own. Carrying such a thread across
  the boundary follows the chain and copies every source the receiving side lacks
  (`sessionState.parentSession` on the Codex manifest, `engineSessionParent`,
  `CARRY_LINEAGE_LIMIT`); a source the receiving side already holds is left untouched, because
  rollouts are append-only and that copy may be live. When the chain cannot be completed, a resume
  Codex refuses with `thread/resume failed: invalid paginated history lineage … missing source
  rollout` heals from the chat transcript instead of dead-ending (`isSessionNotFound`). Claude's
  `--fork-session` copies the history and needs no lineage.
- Fatal Google Chat receiver errors stop intake and mark the connection as failed; health and
  connector availability no longer report a stopped receiver as connected. Pub/Sub permission
  failures name the Subscriber role and reconnect action. Reconnecting clears the failure, and
  callbacks from older connections cannot overwrite the replacement connection's state.

## Channel-specific Codex authentication

- Runtime settings ask which Codex login a channel uses. The shared choice shows the channel's
  engine, model and effort controls; gateway Codex sign-in lives under Settings → Agent defaults.
  The channel choice shows its dedicated Codex login and fixes its engine to Codex. Slack and
  Claude continue using the gateway connection.
- Admins can select the gateway Codex login or a dedicated host-side `CODEX_HOME` for a channel
  from Runtime → Codex authentication. The dedicated directory is keyed to the conversation ID
  and does not fall back to another account when no login exists.
- A sign-in method dropdown starts ChatGPT device code sign-in as soon as it is selected, or
  reveals the OpenAI API key field. The code copies when clicked. The editor polls sign-in state,
  lets an admin cancel a pending device flow,
  and selects the channel login after success. The API returns only the method and device code;
  the key enters the Codex CLI through standard input and never appears in a response or argv.
- Device code parsing handles the current Codex CLI's terminal coloring and full code length;
  the login process receives the public TLS CA bundle when the host uses a proxy. The browser
  shows the sign-in link and code as soon as the CLI supplies them.
- The operator can sign in to that directory with ChatGPT subscription access or an OpenAI
  Platform API key. In proxy-mode containers, both methods use a channel-bound placeholder:
  ChatGPT access tokens are relayed as JWT-shaped values, while API keys are relayed only to
  `api.openai.com`. The host `auth.json` and any refresh token stay outside the container.
- The selected login also applies to an admin's direct-host Codex turn. The authentication
  source is recorded in channel policy audits; no credential value is included.
- Selecting a channel's own Codex login fixes that channel and its threads to the Codex engine.
  Runtime settings hide the redundant engine picker, and `/model` goes straight from scope to
  Codex model and effort. Older Claude sessions switch to fresh Codex sessions on their next turn.
  The admin UI describes the separate login storage without showing its internal host path.
- Slack channel Settings shows the channel's own Codex login status, model and effort when the
  dedicated login is selected. Its engine control disappears. Codex Cloud MCP discovery and
  selected MCP launch policy use that channel's login; the gateway catalog remains separate.

## Optional isolated VPN database service

- The host operator can provision a per-channel OpenVPN 3 Linux service and an unprivileged MySQL
  verification/extractor container with `npm run vpn`. Only the dedicated VPN receives TUN and
  `NET_ADMIN`; ordinary channel images, mounts, networking and agent permissions stay unchanged.
- The dedicated image pins OpenVPN 3 Linux, uses a private service bus, and is checked against
  its production-source digest before starting. ON refreshes the protected supervisor bundle and
  replaces an obsolete runtime; existing ordinary channel containers keep their original rights.
- Imported profiles are allowlisted and regenerated, with database-only tunnel routing, a
  firewall kill switch, isolated credentials and no host socket or published ports. Configuration
  is stored in channel metadata; protected profile revisions and a standalone operator bundle
  survive channel recreation and gateway updates.
- A user systemd supervisor starts the pair after reboot/user-manager startup, monitors routing
  and stops both on failure. Kernel locking excludes concurrent changes. Operator controls cover
  configuration, build, status, start, stop, enable/disable and read-only `SELECT 1`/schema verification.
- After operator provisioning, channel managers/admins can turn VPN on/off through Claude or
  Codex, the web channel Network controls, or Slack Settings → Network. Admitted members can read
  status. All paths use the same fixed helper, current authorization and sanitized diagnostics.
- Status distinguishes automatic startup, connecting, connected and failed; readiness is freshly
  checked. OFF also cleans up manually started owned containers. Network off blocks startup and
  stops a supervised pair. No arbitrary commands, profile import or SQL extraction are granted
  through these controls. See `docs/CHANNEL-VPN.md` for setup and limitations.
- The `gateway-usage` chat manual carries `references/channel-vpn.md`: roles, the host-operator
  provisioning runbook (`npm run vpn` configure → build → install-unit → enable → status →
  verify), the profile allowlist, failure classes and who fixes each, rotation and retirement.
  Asked to set up a VPN from a channel container, the agent hands over the filled-in runbook
  instead of attempting it, and never asks for a profile or password in chat.
- The 30-second VPN health check verifies only the tunnel and its route. It never opens a
  database connection, so it cannot run up MySQL's connect-error count and get the tunnel address
  blocked (error 1129).
- A turn-on or turn-off that the helper refuses answers with the same fixed diagnostic the status
  row uses: a VPN image that no longer matches the gateway's source says to rebuild the image
  instead of a generic "Could not change VPN state". Only a known failure class crosses from the
  helper; its free text and provider output never do.
- Admitted channel users can ask either engine to list databases/tables, describe a table, or read
  bounded matching rows using `query_channel_database`. The channel-bound extractor enforces fixed
  read operations, a read-only transaction, row/byte/time limits, fresh authorization and Network
  checks. It exposes no arbitrary SQL, credentials, shell, host selector or cross-channel target.
  Configured VPN/database secret references are withheld from new ordinary agent launches, while
  the protected operator service can still resolve them; unrelated channel variables are retained.
- Whole tables can be read page by page. `select_rows` ordered by the table's single-column
  primary key (or a NOT NULL unique integer/char column) returns `nextCursor`, the last key as a
  string, and the next call passes it back as `after` (keyset paging, never OFFSET); `null` marks
  the last page. `count_rows` returns the row count for the same equality filters, so the pages
  can be shown to add up. Each call is a separate read-only transaction, not one snapshot. An
  extractor built before paging keeps serving the other operations and answers paged or counted
  requests with the rebuild remedy.

Regression: `test/channel-database.test.js`, `services/vpn-image/test_query.py`,
`services/vpn-image/test_vpn3.py`, `test/channel-vpn-control.test.js`, `test/channel-vpn-web.test.js`,
`test/slack-vpn-settings.test.js`, `test/vpn-profile.test.js`, `test/vpn-service.test.js`,
`services/vpn-image/test_checks.py`; live isolation: `services/vpn-image/live_acceptance.py`.

## Admin-only direct-host sudo threads

- An organization admin can type `/sudo` (or `/sudo on`) in a Slack thread to make that thread's
  subsequent turns execute directly on the gateway host as the daemon OS user. `/sudo status`
  reports the posture and `/sudo off` returns future turns to the channel container. The command
  refuses to cross the boundary while that thread has running or queued work.
- While a thread is in sudo, every reply menu there LEADS with a red **🔓 Sudo off** button, and
  the "Sudo enabled" notice carries it too, so the host posture is visible on every answer. The
  state is read live when the menu renders (other threads of the channel never show it). A click
  re-checks the clicker's current organization-admin status, refuses while the thread has running
  or queued work, retires the idle host process, audit-logs `sudo_thread_changed` with
  `via: "button"` and announces "Sudo disabled … turned off by @admin" in the thread. A stale
  button on an already-off thread only says so. (`src/slack/sudo-button.js`)
- `/sudo <message>` (or `/sudo on <message>`) enables sudo and sends that same request to the
  selected engine on the host. Later turns stay in sudo until `/sudo off`. An already enabled
  thread accepts further inline requests. Prompt newlines/spacing and current or inherited thread
  attachments are preserved; `off` and `status` remain daemon-only controls and reject extra text.
  In channels use `@agent /sudo <message>`; in DMs the mention is optional.
- Sudo is scoped to one thread, not a channel setting. Only current organization admins may
  activate, deactivate, message, or launch background work from it. Non-admin messages are rejected
  before Slack hydration, queueing, attachment reads, or process spawn, and `runMessage` repeats the
  admin check so alternate ingress, unattended work, stale rows and caller-supplied author IDs
  cannot turn the stored flag into authority.
- The registered host runtime uses the daemon account's native filesystem, process namespace,
  HOME, installed commands and network. It is intentionally outside the rootless container
  boundary. Per-run engine environments remain allowlisted, secrets remain redacted, and channel
  grants/MCP policy are still compiled normally. Stored channel metadata and run-API overrides
  cannot select this runtime.
- Claude and Codex session files are carried container→host on enable and host→container on disable
  when the backend supports it; an unavailable carry falls back to the existing transcript-healing
  path. Idle warm processes from the previous boundary are retired when the flag changes.

Regression: `test/sudo-thread.test.js`, `test/runtimes-core.test.js`,
`test/session-carry.test.js`, `test/engine-runtime-isolated.test.js`,
`test/codex-args.test.js`, and `test/runtime-access-facts.test.js`.

## Interactive Slack clarification questions

Claude and Codex can ask for missing information through the shared `ask_questions` gateway tool.
Short question sets appear in the thread; longer sets open a paged modal from **Answer questions**.
Each request accepts 1–20 questions: single choice with up to four custom-labeled options (including
Yes/No), multiple choice with up to ten options, or written text. Choice questions can also accept
custom answers. Required and custom-answer settings default to true. Automatic presentation uses
the message for at most four non-text questions and a modal launcher otherwise; the caller can
explicitly choose message (at most four questions) or modal presentation.

Scheduled Slack tasks also receive `ask_questions`, addressed to their creator. A signed real
delivery thread is separate from the fresh per-fire engine session; silent/channel-only tasks can
post a top-level form that becomes its own answer thread. Submission resumes the originating
scheduled session, even after a one-time schedule retires, and serializes with that run. A single
pending scheduled form also accepts a typed answer; multiple cards require choosing a card with
Submit. Creator access is checked again after queue waits and on restart recovery. API principals,
helper agents, and memory reviews cannot create forms.

Custom text replaces a single choice or supplements multiple choices. Choices remain drafts until
final submission. Only the requester can answer; stale forms and
duplicate submissions cannot replace a completed answer. Requests and saved drafts persist through
daemon restarts, while stop/clear cancels pending requests. Submission queues the answers into the
same author's thread for continuation. The tool itself returns promptly with the pending request,
so agents can finish independent work without occupying a waiting turn. Clarification never replaces
the existing approval mechanism. The bundled guide teaches both engines when to use the tool and
falls back to ordinary questions when it is unavailable. Live acceptance gates: `TEST-PLAN.md`.

## Explicit sudo schedules

Ordinary task schedules default to the channel container. Organization admins can explicitly set
`sudo:true` with `create_schedule`/`update_schedule`, or the admin Automations editor's **Run as
sudo on the gateway host** checkbox. Sudo tasks run as the daemon OS account with the host filesystem,
HOME, network and engine permission bypass. Reminders and thread loops cannot enable this option.
The task keeps its original creator; creation, edits and each fire require a currently admin owner.
Enabling or editing a task that remains sudo through MCP requires an admin approval of the exact
request. Disabling sudo returns future fires to the container. Listings label the host setting.
Ordinary tasks never inherit sudo merely because their creation or delivery thread uses `/sudo`.

A form posted by an authorized sudo schedule retains that source posture for its original
creator's human continuation, including after one-time retirement. The creator must still be an
admin; this does not make the Slack delivery thread a sudo thread or let other senders use host
history. Invalid schedule identity, revoked admin status, disabled tasks and untrusted API authors
cannot mint schedule host authority. Regression: `test/schedule-sudo.test.js`,
`test/scheduled-questions.test.js`, and the MCP approval and schedule editor suites.

## System health

The last admin navigation item, **System health** (`/system-health`), shows daemon-side Linux
CPU, RAM, swap, filesystem capacity and system load. The collector runs every five seconds
independently of open browsers; the page supports pause, refresh and Live/1h/24h/7d/30d ranges.
Minute aggregates retain resource averages and peaks for 30 days. Storage history lasts 186 days,
with older samples reduced to hourly aggregates. The capacity forecast reports insufficient
history until an observed trend supports it; no historical points are generated to fill gaps.
Storage warnings start at 85%, critical at 95%. Peaks and collection status precede hardware.

Hardware inventory refreshes at startup, every five minutes and on manual refresh, with a bounded
change log. Unavailable hardware fields stay unknown; temperatures, serial numbers, credentials,
and hardware-management writes are excluded. Metrics use the filesystem containing the gateway
runtime root, and the collector runs in the host daemon without widening any engine container's
mounts. All metrics endpoints require the existing admin session. See `docs/OPERATIONS.md` and
the engine-independent System health acceptance gates in `TEST-PLAN.md`.

## Plugin packages through skill sources

Git and folder skill sources recognize Claude/Codex plugin manifests and store a complete package
as one revision. Existing Review, rollback, templates, organization/channel/personal grants, and
source sync govern the package. Catalog and assignment pickers show Plugin badges and safe
component summaries. Claude loads approved native skills/commands/agents and admin-gated hooks;
compiled inline hooks use Claude's event map so approved hooks execute instead of being ignored.
Codex receives approved skill catalogs. Both receive supported MCP transports through explicit
namespaced grants. When both manifests exist, each engine uses its own inline or file-based MCP
declarations; single-manifest portable packages remain supported. Unsupported components and
authentication produce actionable failures. Compiled
files stay inside the channel container's artifact mounts; updates rotate warm snapshots and
revocation removes future runtime grants. Source path/symlink/size validation retains last-good
revisions on failed sync. Details and compatibility limits: `docs/SKILLS.md`.


- **Shared-folder conversations link automatically:** incompatible initial skills/memory adopt the established source setup. Settings identify the source, and divergent metadata edits explain where to edit. Engine/model choices stay local. → TEST-PLAN: Linked working-folder setup acceptance.

- **Read/search account routing:** unrestricted information requests may search either or both
  available Composio identities without an account-selection interruption. Explicit account and
  record restrictions remain binding. Writes, sends and other state changes require the intended
  identity and connected account, reusing prior choices; unresolved mutation identity asks while
  independent reads can continue. The bundled guide, managed instructions and fresh/resumed
  prompts carry the same rule for Claude and Codex. → TEST-PLAN: Read/search account routing.

## Reply menu and standalone Slack menu

- **Every AI reply in Slack ends with the same menu: 📂 Files · 🔑 Variables · ⚙️ Settings · 📊 Dashboard**, with
  visible labels, always all four, in that order. That holds for a streamed or classic answer, a
  failed turn (the error line carries it), "🛑 Stopped.", an answer after an engine/model switch or
  failover, an HTTP API run into a thread (streamed, fallback delivery or failure), a scheduled
  run and its failure notice, a background job or agent continuation, self-diagnosis, and a turn
  replayed after a restart (answer or failure). When an answer overflows into follow-up messages,
  the stats and menu ride the LAST one, never the streamed head. Referenced-file `📄` buttons follow
  the menu. There is no 💻 Resume button on any of them.
- **No Fork button.** Branching a thread is the typed `/fork <message>` command only (its entry is
  under *Engines (Claude + Codex)*). A per-reply button could not clone the engine session at an earlier point —
  neither Claude Code's `--fork-session` nor Codex's `exec fork` takes a cutoff — so it could only
  replay Slack text into a fresh session; that message-history fork was retired the day it landed.
  A Fork button on a reply posted before the retirement is an unhandled action and does nothing.
- **Native 👍/👎 answer feedback**: the same footer ends with Slack's `context_actions` block
  carrying `feedback_buttons` (`cg_reply_feedback`) on every streamed, classic, unattended and
  fallback answer that carries the stats footer (not on bare notices such as "🛑 Stopped.").
  The buttons use **Mark as done (thread owner only)** and **Move to Later (thread owner only)** as their text, with matching descriptive
  screen-reader labels, to explain the thread owner's Activity actions. Any
  channel member's verdict counts — it is an opinion, not a privilege: the click is acknowledged,
  recorded as a `reply_feedback` event (channel, thread, message, clicker, verdict, requester) and
  a 👎 answers the clicker privately, inviting the correction in the thread. If Slack rejects the
  block on a terminal write, the footer is retried without it (see the tiered recovery under
  *Composed replies*). → TEST-PLAN: Answer feedback.
- **Dashboard opens the clicker's personal Activity page** via a private, fresh link reusable for ten minutes,
  even on somebody else's reply or an author-less automation. The shared button contains no
  credential. Current user, workspace and source-conversation access are checked before issuance;
  the existing Activity session enforces ownership and access on every request. Without a valid
  Public URL, a private notice directs the viewer to Slack Home Activity. It grants no admin access.
- Binding: a reply with a Slack requester binds Files, Variables and Settings to that person
  (another member's click is refused, as before; admins may still open another user's file button). An automation post
  (schedule, background job, API run, restart recovery) has no Slack requester, so its menu opens
  for whoever clicks it. That grants nothing: every open re-applies the clicker's own live channel
  authorization and binds the modal to that clicker.
- Slack only. Google Chat and Teams receive the plain text of those notices and answers.
- `/menu` returns only one card with the same **Files, Variables, Settings, Dashboard** buttons, directly
  from the daemon without starting Claude or Codex. The registered slash command is private to its
  caller; `@agent /menu` inside a channel thread (or `/menu` in a DM message) posts the card in that
  thread. All controls remain available before a session exists and retain their authorization
  checks. The resume command is Settings → Diagnostics and the `/resume` command; a 💻 Resume button on a
  card posted before this change still opens the resume modal (it reads the thread's session when
  clicked and rechecks requester, channel, access and membership).
- Existing Slack installations must add `/menu` from `slack-app-manifest.json` to their installed
  app configuration. The typed `@agent /menu` route needs no Slack app reconfiguration.


- **Current network policy accompanies every attempt:** fresh, resumed, recovered and fallback
  prompts state the resolved network switch, including Clean runs. An off switch instructs the
  engine to explain the current restriction rather than present a cached response as a new request.
  The note states whether THIS attempt's container enforces the switch (the egress proxy is its
  only network) or only advises it (the legacy bridge mode, a `rawNetwork` channel, a `/sudo` host
  thread); other tool restrictions still apply. The added fact contains no credential inventory or
  values. → TEST-PLAN: Network policy on resumed turns.

- **Control-plane results report received human approval:** a tool that awaited an approving
  decision returns a receipt alongside its original outcome, including returned refusals or error
  results after approval. The receipt identifies neither an actor nor a particular approval UI and never claims
  the mutation succeeded. It explicitly distinguishes the recorded human decision from channel
  Auto mode, which cannot supply this approval. Denied, pending durable and explicitly exempt calls retain their distinct
  results. Guidance warns that cards outside the model transcript are not evidence of a bypass.
  → TEST-PLAN: Control-plane approval receipts.

- **Deleting a personal skill does not strand its author:** each trusted turn omits catalog-proven
  tombstones for that author's locally created personal skills. Stored grants and revision history
  remain intact for restoration; restored skills become active again on the next turn. Unknown,
  unavailable and unapproved grants still fail visibly when materialized. Foreign personal skills,
  including dependencies, are skipped with a note rather than exposed or treated as the author's
  deletions.
  → TEST-PLAN: Deleted personal skill grants.

- **Skill approval cards describe the requested ownership and grants:** personal creation
  previews its automatic personal grant; shared-library creation distinguishes a channel grant
  from no grant; channel-scoped creation states its automatic activation here. Invalid personal
  channel scope is identified without promising a creation. The existing approval, ownership,
  publication and grant rules remain unchanged. → TEST-PLAN: Skill creation approval details.

- **Text commands remain controls after file sharing:** canonical current-message attachments
  are recovered even when Slack omits them from a trigger. Historical thread files cannot turn
  text-only retired-command notices, stop/cancel, pending or other gateway controls into an agent request.
  Ordinary followups, unknown commands and queued tasks retain their normal attachment context;
  native `/compact` ignores attachments with a notice for fresh uploads, and bare `/next` gives its usage hint. → TEST-PLAN: Commands after file sharing.

- **Accurate Composio ownership guidance:** logical personal/agent identities describe routing,
  not proof of a connected service owner's identity or universal sharing across channels. Managed
  instructions and each attempt's identity preamble preserve explicit personal/shared routing and
  the ambiguity stop even when both connections reach the same service owner. The guide explains
  channel-specific identities and optional organization-default reuse without exposing credentials.
  → TEST-PLAN: Composio ownership and channel scope.

- **Truthful completion and visible restart recovery:** explicit Claude/Codex execution failures
  remain failures even after partial output; missing terminal completion cannot masquerade as a
  finished answer. Partial diagnostics and spent usage are retained, and ambiguous failed work is
  not automatically replayed. Restart survivors reserve their thread order before Slack connects,
  receive progress together, and use the normal global run limit. New messages use the existing
  queue/steer controls; reconnecting Slack retries pending recovery without another daemon restart.
  A survivor in a Slack channel waits, in its reserved place, until the membership pass has
  verified that channel (`membershipAdmitsRecovery`, `src/gateway/active-runs.js`): the daemon
  starts the waiting recovery when a verification completes, logs `run_recover_wait` once, and
  after two minutes without one replays the turn anyway so it fails with the reason in its thread
  instead of waiting silently. DMs, other platforms and archived channels are never held. The
  egress listeners of Slack-channel containers that kept running across the restart are restored
  at the same moment; the boot pass, which runs before Slack connects, counts them as waiting
  rather than failed.
  → TEST-PLAN: Incomplete turns and restart recovery.

- **Slack messages held until channel membership is verified** (`src/slack/membership-hold.ts`,
  2026-12-02): after a Slack reconnect every channel is unverified until the membership pass has
  read the bot's complete channel list, and nothing may run there in that window. A message that
  meets that gate (at intake, or when the gate closes again between intake and the run) is no
  longer dropped or failed: it is saved in the durable inbound queue (`inbound_events`, namespace
  `slack-membership-hold`, its own capacity group), the person gets one reply in the thread —
  "I'm reconnecting to Slack… Please wait: I'll pick up your message automatically as soon as the
  connection is back. No need to send it again." — and the message is replayed through the
  ordinary Slack intake as soon as its channel is confirmed, or a complete pass has decided it
  (`slackMembershipSettled`; an absent channel then answers as archived). Held messages survive a
  restart, keep per-channel order, and leave the queue once the replayed turn is durable in
  `active_runs`. A message and its `app_mention` companion are held once. Interactive
  continuations (busy-thread, harness and question choices, queued forks) keep their own paths.
  A replay that meets the gate again is re-held quietly, at most 20 times. Slack only: the
  membership gate exists only on Slack (Teams and Google Chat verify membership per request).
  Engine-independent: the hold happens before any engine is chosen.
  → TEST-PLAN: Slack messages held until membership is verified.

- **Discoverable channel credentials:** each non-Clean conversation or background-agent attempt receives a current,
  sorted inventory of channel environment variable names actually supplied to that attempt,
  including resumed turns and explicit empty inventories after removal. Values and suffixes
  stay out of the prompt; Clean runs omit the inventory. The operating guide checks these names,
  relevant skills, CLI authentication and selected-account MCP tools before requesting access,
  while preserving account selection, tool permissions and network policy. Channel secrets are
  injected into process environment, not the project's `.env`; CLI authentication may need an
  explicit option or header. Operator guide overrides retain their precedence.
  → TEST-PLAN: Channel credential discovery.

- **Instruction approvals without a deadline:** `update_channel_instructions` saves the exact
  rule and returns pending immediately. Approve, Deny and Comment remain actionable after a
  gateway restart; approval applies the change once, without keeping an engine running. Changed
  instructions, destination or requester authority fail closed. Replace requires an admin
  requester and approver. Complete rule previews are limited to 2400 characters without fenced
  code. Native permission and freeform plan approvals retain their live-call timeout; bearer links
  retain their independent expiry. → TEST-PLAN: Durable instruction approvals.

- **Timezone-safe one-time automation edits:** the Admin editor sends the browser-selected local
  time as an explicit ISO instant. Saving and reloading preserves the chosen time even when the
  browser and daemon use different timezones; recurring cron timezone policy is unchanged. →
  TEST-PLAN: One-time automation editor timezone.

- Release artifact scanning recognizes only exact SHA-256 fingerprints of reviewed public
  toolchain fixtures. PEM exceptions bind the complete key, never a header or first body line;
  repository/history scans and unknown or altered artifact credentials remain strict. Public
  provenance is recorded with every exception.

A categorized catalog of what's shipped. Cross-linked to `TEST-PLAN.md` checks.

- **Consistent MCP startup budgets:** selected optional Codex HTTP and stdio servers receive
  the same 120-second handshake ceiling as other remote integrations. Claude's default
  `MCP_TIMEOUT` is 120 seconds at every engine spawn, with explicit operator overrides preserved.
  Tool-call deadlines, the gateway control server's 60-second Codex budget, grant filtering and
  the quiet-run watchdog are unchanged. A startup ceiling does not promise that a provider will
  await every server before its first model request. → TEST-PLAN: MCP startup budgets.

- **Accurate channel-control descriptions:** MCP mode/network descriptions and confirmations
  describe the container boundary, the egress proxy's enforcement of the network switch (advisory
  only where the proxy is not the channel's network) and the separately resolved operator-home
  grant. They do not promise domain filtering or automatic access to host credentials. Auto
  distinguishes engine tool approval from explicit control-plane sign-offs.
  → TEST-PLAN: Channel-control description accuracy.

- **Accurate approval scopes:** explicit agent sign-offs and durable actions offer only a
  decision for that exact request. Native tool permissions retain Once, This thread and Forever.
  The shared decision handler rejects unsupported scopes before changing grants or consuming
  the request. → TEST-PLAN: Approval scope capabilities.

- **One owner for native loop ticks:** after a warm Claude turn completes a native pacing
  call, its process retires so its idle timer cannot duplicate the daemon's durable tick.
  Already queued messages resume the stored session in a fresh process; ordinary turns keep
  warm reuse. No running turn is interrupted. → TEST-PLAN: Native loop timer ownership.

- **Skill usage provenance:** the chat usage report shows one total per skill, current
  conversation metadata, an exact UTC window and authors from recorded usage events. Inferred
  file reads stay distinct from invocations in explanatory text; missing historical identities
  remain unknown. Author aggregation stays channel-scoped and discloses partial results.
  Structured API signal counters are preserved. → TEST-PLAN: Skill usage report provenance.

- **Evidence for access claims:** the operating guide distinguishes mount-parent scaffolding
  and image files from the named gateway store, and uses current Slack channel metadata instead
  of workspace slugs for targeted searches. Unverified access claims are not durable memory.

- **Scoped Slack reads:** the operating guide keeps retries within an explicitly requested
  message scope. Empty searches do not permit history sweeps; channel metadata can resolve a
  name without retrieving unrelated messages. → TEST-PLAN: Exact-message read scope.

- **Skill-grant cost comparison:** an over-cap channel grant reports the current cost before
  granting, the projected cost on the next message, and the soft cap in both admin UI/API and
  chat tool feedback. Estimates cover organization and template grants plus dependencies;
  activation remains advisory, and repeating a grant does not inflate the estimate.
  → TEST-PLAN: Skill-grant context comparison.

- **Complete background-agent reports:** successful Claude and Codex agent reports retain their
  full redacted content in durable delivery state. Long reports use the regular outbound chunking
  pipeline, including after transport recovery, without a second model turn or silent preview cutoff.
  → TEST-PLAN: Complete background-agent report delivery.

- **Per-attempt runtime identity:** every orchestrated turn receives its selected engine,
  configured model/effort and fresh/resumed session state, including clean mode, model retries,
  session recovery and cross-engine fallback. The assistant is told to distinguish configured
  aliases from provider-reported identity and leave unexposed harness defaults unknown.
  The access preamble also states the launch's resolved admin permission bypass decision,
  including resumed, background and fallback attempts. It distinguishes this decision from
  channel Admin mode, writable tools and Codex's internal sandbox/approval settings; callers
  without a resolved decision report unknown. The restricted memory reviewer states disabled.
  → TEST-PLAN: Per-attempt runtime identity.

- **Disposable Linux lifecycle evidence:** the manually dispatchable Linux lifecycle workflow
  exercises a fresh dedicated-account systemd install with the full rootless Podman image,
  HTTP liveness after restart, encrypted fixture backup/restore and non-destructive uninstall.
  A local fixture upstream also proves the real CLI updater restores Git and restarts systemd
  after a candidate test failure or readiness failure; engine smoke and test/pretest commands
  are controlled fixture inputs.
  Its script refuses non-hosted or occupied hosts. A separate KVM guest workflow exercises an
  actual OS reboot, service autostart and persistent database/container-volume fixtures.
  Authenticated engine update smoke and conversation/session acceptance remain separate live
  gates. → TEST-PLAN: Disposable Linux lifecycle workflow. The update's engine smoke (a
  throwaway container, one fixed prompt per configured engine, before the update and after the
  restart) counts a provider **usage limit** (weekly/session plan cap, spent credits, rate limit)
  as REACHABLE, noted "reachable but usage-limited": the CLI started in the new container,
  authenticated and reached its provider, which is what the smoke proves (2026-09-28, an update on
  Atlas was refused over a Claude weekly limit). A bad login, a missing CLI or a wrong answer still
  refuses the update or rolls it back.
- **Service-account image provisioning** uses the same explicit environment as the systemd
  daemon so operator XDG/container storage settings cannot redirect a fresh build into another
  user's private Podman store, and runs from the service-owned checkout so an operator-private
  invocation directory cannot prevent Podman namespace setup.

- Development acceptance policy: behavior changes include reproducible Claude and Codex
  acceptance definitions and clearly separate automated evidence from live operator validation.
  Public contributors do not need access to a private QA service. → TEST-PLAN: Development acceptance policy.

## Release readiness remediation

- **Enterprise integration scope:** Composio SDK implementation lives under `src/ee`, is labeled
  **Beta**, and requires Enterprise entitlement at settings, session, runtime and bridge boundaries.
  Personal API principals cannot claim an author's SDK identity; the bridge permits only signed
  session destinations. SDK Beta currently supports Slack identities. Standard MCP mode remains free.
- **Beta surfaces:** Google Chat and Microsoft Teams are labeled Beta in adapter/UI metadata and
  setup docs. Their replies use the engine's actual result content, and reminders/background
  delivery resolve their own connector even with Slack disconnected.
- **Trust boundaries:** numeric destination checks handle mapped IPv6; password replacement and
  removal require current-password proof; API tool overrides are reduce-only; editor leases live
  outside agent-writable artifacts; container bind sources reject symlinked path components. The
  Claude login relay and the shared Codex sign-in mount are unchanged (audit findings 5 and 8 are a
  pending product decision, not shipped).
- **Secret handling:** masked dialogs collect password proof. Known credential values are redacted
  from primary/fallback replies, stream events, errors and background delivery checkpoints. Shell
  jobs also redact injected channel secrets and their hidden proxy placeholders inside their
  detached container process before stdout
  or stderr reaches the durable artifact log. Independent stream buffers protect split values,
  and the wrapper survives the daemon while preserving the command's terminal status. The wrapper
  receives secret names only; jobs do not inherit engine service credentials. Existing historical
  raw logs are not rewritten by this change. Exact-value redaction is not a vault and does
  not prevent an engine from transforming a usable credential.
- **Durable work:** memory mutations serialize across gateway processes. Bounded nonblocking reads
  reject special files and pin parent directory descriptors before publication. API/schedule/background
  execution checkpoints distinguish unknown interrupted runs from completed results awaiting
  delivery. Results retry delivery without replaying unknown tool work. Chat accepts into SQLite
  before ACK, uses bounded conversation dispatch and stops intake promptly. Individual memory
  files replace atomically; a multi-file batch is not crash-atomic. Delivery can repeat if a remote
  acknowledgment is lost after acceptance.
- **Release controls:** license verification is bound to the current key and request generation;
  the patched dependency lock, candidate/history scans, runtime SBOM/model inventory and signed
  artifact workflow supply explicit candidate evidence. License 1.3 reconciles unchanged bundled
  EE distribution and Enterprise feature use. Live and legal gates remain in the release checklist.

## Conversation settings and persistent memory

- **Reliable provider CLI device login:** the always-on operating guide and on-demand ChannelGate
  credential guide share one lifecycle: isolate conflicting token precedence to the subprocess,
  relay link/code as commentary, retain and poll the same TTY/session in the same assistant turn,
  recover a lost/expired session with a new code, and finish only after CLI confirmation plus a
  non-secret identity/access check. → TEST-PLAN: ChannelGate skill package.

- **Deterministic Composio identity selection:** `composio-user` is always the active requester's
  personal account; `composio-agent` is the shared agent account. Pronouns and named connection
  aliases select between them, ambiguous apps connected to both require a question, and connection
  discovery recognizes normalized MCP names and verifies active aliases without silent fallback.
  A missing personal identity is never substituted: a request for the requester's own account is
  served by `composio-user` or answered with the fact that it is absent, never from the shared
  identity's data — that identity holds other people's accounts.
  Pronouns name LOGICAL identities, not service-account owners (2026-12-02): "your account, not
  mine" means `composio-agent` even when its connection is signed in as the requester; the agent
  uses it, says the owner matches, and never refuses for that reason or switches to
  `composio-user`. Stated alike in the run preamble, the guide and the managed block.
  The rule now travels with the FACT it applies to: every run that injects Composio prepends one
  engine-neutral line to its prompt naming the identities that turn received — both (with the
  ask-first stop), only the requester's, or only the shared one (where a request for "my inbox" is
  answered by saying so and stopping). It is per run and per author, so a shared instruction file
  never has to carry a per-author sentence, and a channel with no Composio gets no line at all.
  → TEST-PLAN: Composio identity and connection discovery.

- **Focused conversation settings:** Access presents Read-only, Worker, and Admin as the
  base modes, with Auto and Lean as independent options; Custom is no
  longer offered. MCP Connections, Cloud MCP, Environment tokens, and Skills are separate first-class
  channel pages rather than nested beneath Tools. Conversation Skills and Skills → Templates share
  an Active skills / Add skills editor with name/description search and source filtering.
  Compact rows keep name, slug and source inline, with descriptions hidden until the skill is
  clicked (or expanded by keyboard). Both panels have matching fixed heights and one scrollbar
  each; add/remove retains list position. Narrow screens keep the source in expanded details.
  Conversations separate locked organization, template and repository-section grants from removable
  additional skills; inherited skills cannot be added twice. Template changes preserve explicit
  additions, unavailable saved grants remain visible, and failed assignment loads preserve saved
  grants on unrelated saves. Filters never alter selections or mark a conversation dirty. The channel-level
  Grant Tier switch is gone.
- **Slack settings for authorized users:** replies requested by anyone allowed to use the agent add a
  requester-bound **⚙️ Settings** footer button. *(The page layout below was replaced on
  2026-10-15 — see **Slack Settings redesign**; the authorization rules here still hold.)* Its
  Block Kit console mirrors the web setup concepts across six pages — **General Settings**, **Variables**, **MCP**, **Skills**,
  **Automations**, **Resume Session** — shown as one row of tabs (*General · Variables · MCPs ·
  Skills · Automations · Resume*) at the top, the open page highlighted; Slack wraps the row on a
  narrow modal. Legacy page ids
  (`runtime`, `access`, `network`) and the former *Page* dropdown still resolve, so a Settings view
  opened before either change keeps navigating.
  **General Settings** is everything that decides how the conversation runs: its Engine & model
  scopes, then **Access** (with the network switch and the VPN row). Engine & model edits in place — six dropdowns,
  no nested form, each saving the
  moment it is picked. It shows and edits BOTH scopes: the **channel default** (written to the
  channel record and audited like any policy change) and, when Settings was opened from a reply
  inside a thread, **that thread's own pins** (the per-thread overrides the `/model` wizard's "just
  this thread" scope and the `claude`/`codex` directive write, which beat the channel at run time).
  An unset field preselects the label of what it inherits — the gateway default, an org DM
  template's value, or "Follow channel (…)" for a thread — so nothing reads as a blank (an unset
  model or effort names what the channel's OWN harness would use, so a Claude-pinned channel on a
  Codex-default gateway reads the Claude default, never the Codex one); each
  scope's model and effort lists follow the harness THAT scope resolves to, so a Codex-pinned
  thread inside a Claude channel offers Codex models. Changing one field drops only the dependents
  it invalidates (a harness change always clears the model, and the effort when the new harness
  stops offering it), a value stored outside the current catalog stays visible instead of silently
  reading as the default, and a pinned thread gets a **Follow channel default** button that clears
  all three. An unpinned thread whose live session was minted by the other harness is named in the
  tab (it keeps running there until an engine is pinned or the session is cleared) rather than
  being moved silently — the deliberate difference from `/model` → *This channel*, which does move
  it, because here both scopes are on screen together. Engine & model can be changed by every
  authorized user in this console; MCP Connections
  rotates/removes the write-only Composio and Make MCP credentials plus inherited-token
  policy, and edits the Composio account label shared with the web setup form. Labels are shown
  in the summary and prefilled for editing; changing or clearing a label preserves the token.
  Only admins can see or manage Cloud MCP capabilities, independently for Claude and Codex;
  Skills labels each source as Skill Template, Channel Skills, Channel Skills Including Template,
  Org Skills, or All Shared Skills, with directions to the corresponding controls. Org Skills
  explicitly require admins to add/remove them in the admin UI; both combined lists explicitly
  explain that their summaries update automatically when their source groups change. The **Skill
  Template** is one value out of a known list, so it is a dropdown ON the page that saves the
  moment it is picked — not a button that pushed a second modal to show the same dropdown. With no
  templates defined the row stays a read-out that points at the admin UI. A Settings view opened
  before the control moved repaints onto the page instead of pushing, and a template modal that
  was already open still saves. Skills supports direct grants and live template assignment; Secrets lists all supported variables with
  a confirmed Remove button on each row and Add/update directly on the tab. Entry forms return
  to the refreshed parent tab after saving, without duplicate manager pages or growing modal stacks.
  Deletion persists and refreshes the same page without waiting for folder/skill provisioning. Inherited and template grants are labelled and cannot be removed from
  the wrong tier. Credential forms never prefill stored values, and all views expose only
  configured/masked state. Opening it, navigating, submitting, and every individual mutation
  re-check current channel membership plus agent authorization, including explicit channel guests,
  so historic controls cannot retain revoked access. Cloud MCP actions additionally re-check admin
  status. Secrets can be edited in every channel mode, including through `/secrets`; file-edit
  permissions and the separate `/model` command policy are unchanged.
  The **Access** section of that page is manager-only — its controls render only for current
  admins/channel managers, and everyone else sees a line saying so while keeping the rest of the
  page. They are live controls on the page, not a summary behind a button into a pushed form: a
  **Mode** select (including Admin/full access), an **Auto / Lean / Network** checkbox group, a
  **Who can use it here** and a **Who can manage this channel** select, and two member pickers for
  named guests and named managers. Each one saves the moment it is changed, the same in-place rule
  the engine and model rows follow. Selecting
  Full access does not grant anyone an administrator role; bypass still requires an admin author.
  One dispatch describes exactly ONE field — the rest of the policy is read back from the stored
  record, so a repainted neighbour can never resubmit a stale value — and every save keeps the
  guarantees the submitted form had: the channel-membership lock, named users validated against
  live human channel membership, management and roles re-checked at the write boundary, and audited
  policy changes. A rejected value writes nothing at all.
  The **VPN** is one row directly under that Auto/Lean/Network checkbox group rather than a
  section of its own: `*VPN* — On / Off / Not configured / Starting / Stopping / Failed /
  Unavailable`, its Turn on / Turn off / Refresh controls still gated to admins and channel
  managers, and no prose restating what the state word already says. A message is kept only for
  the two states whose label cannot explain itself — a failure and an unavailable service — which
  is the same diagnosis a refused toggle reports. Readers who cannot see the access controls (an
  ordinary member, and every DM) get the channel's network policy as a one-line read-out beside
  it, since the checkbox that would otherwise show it is not rendered for them. A conversation with
  no provisioned VPN service is answered from metadata alone — no status helper runs, and the row
  reads *Not configured* immediately — so only a provisioned channel spends a subprocess and a
  second view update filling in *Checking status…*.
  **Diagnostics** is a page of its own, open to every authorized user, and owns THIS thread's
  terminal resume commands (the Agent page no longer shows one). It renders the engine, the
  session id, the folder and the runtime lane, then TWO copyable commands, each labelled with
  where it runs: *On the gateway machine* — the container backend's `podman exec -it -w "…"
  <container> <engine> --resume <id>` wrapper for a terminal on the gateway host — and *Inside the
  container* — the plain `cd "…" && <engine> --resume <id>` line for a shell that is already in the
  channel's container (an SSH session into the channel, or VS Code attached to it). A host runtime
  has one form only, labelled *In a terminal*. A closing note explains why the native pickers show
  nothing: Claude's `/resume` skips `claude -p` sessions and Codex lists its non-interactive ones
  only with `codex resume --include-non-interactive`, so a chat-started session is resumed by id.
  Everything is resolved from the session at render time, so a stale Settings view cannot hand out
  a cleared session's id. Opened outside a thread, or in a thread that has not run a turn yet, the
  page says so instead of showing a command; an admin-lane session viewed by a non-admin shows the
  facts and says the command is an admin's. The old `resume` page id lands here. It replaces the
  💻 reply-footer button, which is gone from run footers.
  **Automations** lists this conversation's scheduled tasks, reminders and `/loop` wake-ups (up to
  20, then a pointer to the admin Schedules page): title, kind, on/paused, the cron with its next
  run or the one-time run time (both in the gateway's zone), remaining loop ticks, creator and last
  status. Any authorized user may **Pause**/**Resume** a recurring schedule and **Delete** any row
  (*Cancel* for a one-time row, *Stop loop* for a loop; each asks first) — the same authority the
  agent's `create_schedule`/`delete_schedule` tools give them. A one-time row or a loop is never
  paused. Resuming is refused at the per-channel enabled-schedule limit, an id not in THIS
  channel's rows is refused, and every change is logged (`schedule_updated` / `schedule_deleted`,
  `via: slack_settings`). New automations are still created by asking the agent.
  A DM sees the same six pages, with its mode/Auto/Lean buttons at the top of General Settings and
  no Access summary. Work-dir and gateway-wide settings are not exposed here.
  → TEST-PLAN: Conversation settings + on-demand memory.
- **Truthful guest access:** approved members appear selected because they already have access;
  admins are selected and locked, while explicit guest grants remain independently editable.
- **Uncapped, on-demand channel memory:** Markdown remains the portable source of truth. Fresh
  sessions receive only a bounded catalog (counts, topic names, retrieval contract), never the
  memory body. `search_channel_memory` rebuilds and queries a derived SQLite FTS5 index and
  `read_channel_memory` loads one validated source; both handlers return through the injected MCP
  response formatter. Writes no longer fail on a character budget. The index is optional per
  engine build: a supported SQLite build without FTS5 still boots, and search falls
  back to a plain scan with the same AND semantics and excerpts until the index exists.
  → TEST-PLAN: Conversation settings + on-demand memory.

## Maintainable module and persistence boundaries
- **No-build admin modules**: the browser entrypoint delegates same-origin/CSRF-aware requests to
  `admin-api.js`, reusable DOM/dialog/secret-field rendering to `admin-view.js`, and pure save
  reconciliation/routing state to the existing `admin-state.js` / `admin-routes.js` modules.
- **Slack ingress boundaries**: Bolt registration remains in `slack/app.js`; pure control-text,
  mention, subtype, and trusted-bot normalization lives in `message-normalize.js`; process-lifetime
  queue/dedupe ownership lives in `message-lifecycle.js`; status rendering is a controller; the
  message pipeline retains orchestration while preserving its public compatibility exports.
- **Crash- and contention-safe config**: secret JSON replacement writes a same-directory 0600 temp,
  fsyncs, then atomically renames. User and channel read-modify-write patches take an
  immediate SQLite transaction and skip omitted fields, preventing concurrent writers from
  silently restoring stale security or credential fields. → TEST-PLAN: Phase E module boundaries.

## Dynamic engine model catalog

- **One live catalog for every selector:** Codex's authenticated, installed CLI supplies its current
  selectable models through `codex debug models`; hidden entries are excluded and each model keeps
  the exact reasoning efforts the CLI reports. Slack's `/model` wizard and the Admin UI consume the
  same registry snapshot, so newly available models such as Astra appear without a ChannelGate code
  change. Discovery is bounded and cached for six hours; a failed refresh retains the last good
  snapshot, or the bundled fallback on a cold start.
- **Codex defaults include GPT-6.2 Astra and Sol:** the bundled picker and browser fallback
  offer `gpt-6.2-astra` and `gpt-6.2-sol`; inherited `:astra` and `:sol` shortcuts follow
  the latest stable family in the active catalog. These fallback entries offer low through ultra
  reasoning, excluding `none`. Fable 5.2 remains a Claude choice (`claude-fable-5-2`).
  Successful authenticated CLI discovery still determines the live catalog; a bundled choice
  does not establish account access. Existing saved model pins and custom shortcuts remain valid.
  The runtime image pins Codex 0.170.0. Update smoke preparation forwards its own container
  lease, so first-time shared-history setup can finish and the probe releases its lease afterward.
  Standard API-equivalent estimates include the 6.2 rates and request-level long-context uplift;
  this catalog addition keeps the pricing basis and existing pending-refresh policy unchanged.
- **Claude's model choices state exact versions:** the picker offers Opus 5.5, Fable 5.2,
  Sonnet 5.5, and Haiku 4.5 under their full model IDs. Sonnet 5.5 uses its native 1M
  context window and verified cache-aware pricing for external transcript usage. It omits duplicate aliases and special
  modes from the normal choices. Previously saved Claude aliases and full IDs remain valid;
  the Slack picker shows the current saved value, and the Admin UI round-trips it. The curated
  list is reviewed when Anthropic releases a new model. Provider CLI/package upgrades are
  deliberately separate and continue through reviewed dependency PRs.
  Fable 5.2 uses `claude-fable-5-2`; the inherited `:fable` shortcut follows this catalog.
  Its external usage rates are $8 input, $40 output, $10/$16 cache writes and $0.20 cache reads
  per million tokens. Existing Fable 5.1 model pins and historical pricing remain valid.
  → TEST-PLAN: Dynamic engine model catalog.

## Chat-platform adapter kernel

- Validated `PlatformAdapter` contract with a CLOSED 30-key capability spec: an undeclared
  capability resolves to the LEAST capable value, an unknown capability KEY throws instead of
  answering "no", and internally inconsistent reply modes (streaming without edits, modals without
  a card primitive, edits without an edit budget, mixed threading without native threads) are
  rejected at registry load.
- Descriptors for Slack (GA), Google Chat and Microsoft Teams encoding each surface's researched
  limits — edit budget per conversation, threading model (including mixed threaded/flat surfaces),
  Markdown reach, native artifacts, attachment reach, mention syntax and broadcasts.
- Conversation ids namespaced per platform (`gchat:`, `teams:`); Slack's stay bare so every row
  written before multi-platform support keeps resolving with no migration, and an unknown platform
  on a stored record resolves to Slack rather than to a degraded surface.
- Capability-driven outbound degradation: pipe tables become fixed-width blocks, headings become
  emphasis, images become labelled links, lists become literal bullets, quotes flatten — fenced
  code stays byte-exact, and a message is chunked at the platform cap without ever leaving a fence
  open. The model writes one dialect; each surface gets what it can render.
- One shared mention matcher across all three formatters (exact directory match, longest name wins,
  emails/code spans untouched, streaming hold-back for names straddling deltas), with per-platform
  rendering and control-sequence defanging. Teams emits the `<at>` tag and its matching entity,
  filtered per chunk so a split answer never ships an orphan entity.
- `ChatConnector` interface (post/edit/remove/openDm/threadFor/directory) as the single wire-format
  boundary; `postNotice`/`postDirectMessage` is the one path for unattended daemon posts
  (scheduler, background jobs, follow-up digests, nudges, self-diagnosis, restart recovery, API
  runs, shutdown). A platform whose transport is not wired gets a connector that THROWS on write —
  a silent no-op would read as a delivered answer.
- `gateway-usage` resolves per platform: `platforms/<id>/<name>.md` overlays the shared reference,
  the adapter's `guideDrop` removes files describing absent capabilities, `{{PLATFORM}}` is
  substituted at materialization, and admin overrides still win — now per surface. Each platform
  ships a `references/platform.md` stating exactly what renders there.
  → TEST-PLAN: Chat-platform adapter kernel.

## Google Chat and Microsoft Teams transports (Beta)

### Teams event and control additions (teams-ms branch; not deployed)

- Native signed Bot Framework edit events (`messageUpdate` / `editMessage`) preserve message
  session identity and require an actual bot mention outside DMs. Robot reaction additions
  (`🤖`, `robot`, `robot_face`) act as the reactor, with normal user/channel authorization;
  removal and unrelated reactions do nothing. Native reaction coverage is limited by Microsoft's
  bot event delivery; reacting to arbitrary user messages requires the separate Graph feed.
- Optional Graph subscriptions observe only configured installed conversations, fetch messages
  using daemon-owned credentials, validate subscription/tenant/client-state/resource scope, and
  persist event work before dispatch. Subscription renewal and restart recovery are daemon-owned.
  When enabled, Graph owns group/channel edit/reaction dispatch while Bot Framework keeps new
  messages, attachment delivery, and personal-chat edits/reactions. Graph events older than 24 hours
  are ignored to prevent historical replay after deduplication retention; uninstall retires the
  subscription and invalidates queued work. This does not grant tenant-wide observation or auto-approve any author.
- Portable text controls provide `/help`, `/status`, `/stop` (`/cancel`), `/clear`,
  `/model [engine] [model|default]`, and `/effort [level|default]`. Quote the original message or
  bot reply and include the bot mention to control an existing flat group session. Unquoted
  group commands refer to their own new session. Runtime changes are open to everyone who may talk
  in the conversation, within its Approved harnesses; stop/clear cannot cancel
  another person's active or queued work unless the requester is an administrator.
- Work in one session queues with a visible position; unrelated sessions remain independent.
  Clear aborts active/queued work, waits for completion, and fences late session saves. Google Chat progress
  shows the resolved model and current app/tool name, including completion/failure, thinking and
  queue states. Phase changes coalesce at most once every three seconds (slower when the surface's
  edit budget requires it); 30-second heartbeats show elapsed time, last activity and running
  subagents. Tool arguments/results and reasoning payloads never appear in status. Pending
  progress edits finish before the final answer replaces the placeholder. Interactive
  permission escalation is not enabled by these text controls.
- Teams and Google Chat foreground replies carry the same compact statistics as Slack: configured
  model (provider model only when none is configured), effort, optional cost and context use.
  Container image references are omitted from reply footers.
  Teams statistics use a small, subtle native footer with an 8-pixel spacer above them, attached
  to the final answer chunk; answer Markdown and mention entities keep their normal rendering.
  Teams shows a temporary “⏳ Agent is working…” message and refreshes its native typing indicator
  every four seconds without overlapping requests. Typing stops and drains before final delivery;
  unsupported typing disables refresh for that turn while the working message remains visible.
  Neither display includes detailed tool/model/heartbeat status. The answer
  replaces it; if editing fails, successful fresh delivery is followed by removal of the working
  activity, keeping only the answer, requester mention and statistics. Cleanup failures are logged.
  Completed Teams foreground replies in channels and group chats append a native mention of
  the authenticated requester after the answer and before statistics, matching Slack. The mention
  rides only the last chunk and survives failed placeholder edits. DMs and progress/error/stop
  notices skip this automatic tag. Sender identity comes from intake, so roster lookup failure
  or ambiguous display names cannot redirect it; display labels are escaped before insertion.
  The global **Show message cost** setting applies to every surface. The cost shown is THIS
  turn's own: Claude Code reports the session's cumulative cost, so a resumed turn's footer (and
  the run API's cost, the automation run record and agent-message totals) shows its delta against
  the session's last banked turn — the same figure the usage ledger records. Statistics survive
  a failed placeholder edit through fresh delivery; errors/stops do not invent usage statistics.
- Native Adaptive Cards provide Approve/Deny/Request changes actions and a **six-page
  Settings console**: General, Variables, MCPs, Skills, Automations and Resume. `/settings` opens
  a compact **Open settings** launcher in the original channel/thread or chat. Clicking it opens
  a large private popup inside Teams; all six sections, navigation, confirmations and saves stay
  there, retaining the original conversation and session. `/secrets` uses the same popup and
  starts on Variables. The popup is a full-width Adaptive Card 1.4 with a compact header,
  two-column navigation (three rows of two), grouped setting panels and one Save area per
  section, never more than six actions in an action set;
  `/settings` selects General and displays its form immediately, including after reopening.
  Each opening has isolated drafts and confirmations with a 15-minute expiry. General shows both channel defaults and session pins, filters compatible
  models/efforts, labels inheritance, respects dedicated Codex login locks and offers Follow
  channel default. **Batch settings:** General, Variables, MCPs, Skills and Automations collect
  edits as pending changes and end with one Save area — **Apply to channel**, **Apply to thread**
  (only when opened from a thread), **Discard changes** and, for Variables/MCPs/Skills, **Follow
  channel** (stage clearing the thread's overrides). Apply saves the open section only; drafts in
  other sections stay pending (listed in the header and the section buttons) until applied,
  discarded or the 15-minute window expires. Every Apply re-authorizes, validates the whole
  section against the chosen scope's current value and the baseline it was staged on, and writes
  nothing if any part fails or changed meanwhile; the reason appears on the card with every
  submitted or staged credential removed (a caller who lost access gets only the generic error).
  General's Apply to channel saves the channel runtime and changed access controls in one write by
  a current manager; Apply to thread saves the session runtime and refuses changed access. Variables,
  MCP connections and skills apply to the channel or to the thread's own override stores (see
  **Thread-scoped settings**); skill templates are channel-only. Automations stage pause, resume,
  delete and stop and apply as one transaction; Apply to thread only changes loops that execute in
  that exact thread. Resume is read-only; VPN, email accounts, personal connections and
  personal/organization variables keep immediate controls. Google Chat's shared cards keep their
  immediate saves. Each model list contains only models for that scope's selected engine. After changing
  Engine, **Load models** refreshes its choices without saving; incompatible draft model/effort
  values clear to default. Compatible saved full model IDs stay selectable even if discovery
  omits them. The compatible triple is saved atomically for that scope. Stale forms refuse to
  overwrite newer runtime settings.
  Runtime edits in this console admit every authorized member, independently of the `/model`
  text-command policy. Access policy and native member selection require managers/admins; Cloud
  MCP and organization variable changes require admins. Complete roster selectors fall back to
  the authenticated website above 25 members or the native card budget; stored selections are
  never silently dropped. VPN uses the existing service, reporting unavailable where that
  service does not support the Teams identifier.
  Variable scopes, connection tokens, skill grants/templates and schedules share Slack's stores;
  MCPs → **My connections** saves/disconnects the owner's personal Composio token
  inside the settings window, without a DM or credential-bearing chat message. Disconnecting a
  personal connection revokes its live remote-MCP author grants. Public model cards cannot open
  settings pages or mutate settings; all settings actions require an authorized settings dialog.
  catalogs/templates/automations paginate. Inputs never prefill saved secrets, new secret entries
  are masked, and destructive controls use consumed server-held confirmation tokens. Native
  secret entry follows the existing 8,000-character/16-KiB submission bounds. Resume reads the
  current session and its engine/container terminal command at display time, subject to current
  role and runtime access. Personal/organization metadata and eligible administrator session
  commands appear only inside the private dialog; its chat launcher never receives form contents.
  Settings dialogs use `task/fetch`/`task/submit` with task continuation responses and native Submit
  actions, without a separate website. Signed envelopes establish the actor; opaque expiring state
  binds the original workspace, user, delivery conversation and tenant when known. Launcher state
  cannot mutate settings, dialog state cannot be used by inline Execute/Submit, and current roles
  and membership are checked on every action and sensitive write. Other members open their own
  controls. Broadcast mentions remain unimplemented. An optional approval changes
  comment refuses the current action even if Approve was clicked.
- `/files [folder]` posts an **Open files** launcher in the original conversation/thread. Its
  paginated Teams dialog offers download, upload and eligible text-edit links through the existing
  browser grants, filesystem confinement and edit policy, with current Teams membership and
  gateway authorization checked again at use. Listings and bearer links stay inside the owner's
  dialog; actions never open a separate personal chat. The dialog has **Root**, **Parent
  folder**, **Refresh** and **Previous**/**Next** (at most six actions, the Teams limit) and says
  when a page has nothing visible. Writers choose the upload destination by opening that folder
  and selecting **Upload files**; the card names the folder (refused unless it is a real folder
  inside the workspace) and its uploader grant saves there. Detail/upload pages return to the
  folder and page they came from (`test/teams-files-navigation.test.js`).
  `/sendfile <relative-path>` in a channel/group posts **Open file** for the selected file in the
  same conversation. In an existing bot DM it offers native file consent there: nonempty files up to 10 MB,
  ten-minute consent expiry, a bounded pending snapshot pool, and explicit Accept/Decline.
  Revocation, expiry, actor mismatch or an uncertain prior upload cannot become another upload.
  Native file consent rejects group/channel requests instead of opening a DM. Teams approvals
  stay on the original thread's native card, with no supplemental private bearer links. Native
  card delivery failure refuses the action and posts retry/admin guidance in the source thread.
- Optional group/channel file reading (`teamsFilesEnabled`, default false) uses at most 32
  explicitly allowed drive IDs (`teamsFileDriveIds`). A canonical SharePoint path is resolved
  inside an allowed drive and its returned identity is checked before downloading. Selected-site
  application read grants must be configured externally; the gateway grants nothing automatically
  and does not use the broad-permission Graph `/shares` route. Sharing shortlinks are unsupported.
  Metadata and byte streams are bounded, redirects are refused, and Graph tokens never accompany
  the file-host request. Native preauthenticated personal uploads remain available independently.
- Downloadable audio is transcribed locally with the shared Whisper setting and cancellation;
  the portable path never calls Slack transcript APIs. Raw audio paths are withheld from the
  engine, ordinary files remain available, failed audio alone produces an explanation without an
  engine turn, and typed text can continue with a visible missing-transcript note. A successfully
  transcribed gateway-downloaded audio source is removed immediately; failed sources remain for a
  retry, and symlinks or paths outside the managed `uploads/` root are refused. Progress starts
  before download/transcription. Every attachment intake has a unique storage directory so
  simultaneous same-name files or later edits cannot overwrite bytes another turn is reading.
- The branch's Slack parity inventory and remaining surface-specific work live in
  `docs/TEAMS-PARITY.md`. These additions have mocked regression coverage; actual Microsoft
  delivery, tenant consent, federated chats, and Claude/Codex live acceptance remain unexecuted.


- Flat DMs use their qualified conversation ID as a nonempty engine session key. In flat group
  chats, each new message starts a separate session; quoting a user message, follow-up, or bot
  reply resumes its original session. Reply-to-session mappings persist across restarts and are
  scoped to the conversation. Teams recognizes current quotedReply entities and legacy Skype
  Reply blockquotes. Native channel threads are preserved, and flat replies stay flat. Group
  messages still require a bot mention, including quoted replies.

- **Google Chat runs outbound-only**, like Slack: a Cloud Pub/Sub PULL subscription consumes the
  events Google publishes for the Chat app, so there is no inbound endpoint and no tunnel. The pull
  loop long-polls, backs off with full jitter, acks before dispatching (a turn outlives any ack
  deadline), dedupes at-least-once redeliveries, and STOPS on a configuration fault (revoked key,
  missing `roles/pubsub.subscriber`, absent subscription) instead of retrying it forever.
- **Microsoft Teams runs on the documented Bot Framework endpoint** (`/api/teams/messages`), which
  authenticates every request itself against the Bot Framework JWKS — RS256 only, issuer, audience
  compared in constant time, expiry with clock skew, and the token's `serviceUrl` matched to the
  activity's. It acks in 200 ms and runs the turn afterwards, because Bot Service retries anything
  it did not get a fast 2xx for. Azure Relay (no public URL) remains a transport swap in front of
  the same handler.
- **Both credentials sets are hand-rolled against `node:crypto` and `fetch`** — an RS256 JWT
  assertion exchanged for a Google access token, an Entra client-credentials grant for Teams — so
  neither surface adds a dependency to a product whose pitch is confinement. Tokens are cached,
  single-flighted, and dropped on a 401 so the next call re-mints.
- **Three hostile inputs are validated at the boundary, not downstream:** Chat resource names
  (a `..` segment or a stray slash never reaches a URL path), Teams conversation/activity ids (the
  `;messageid=` reply suffix is ours to build, never to accept), and the Teams `serviceUrl` (an
  allowlist of Bot Framework hosts — the URL arrives in the activity and receives our bearer token,
  so an unvalidated one is a credential-exfiltration primitive). Teams attachment downloads are
  restricted to Microsoft-owned hosts for the same reason.
- **One platform-neutral ingest path** turns an inbound message into a turn: the mention gate (DM
  needs none, anywhere else must address the bot), the same authorization rules as Slack, channel
  registration with the surface stamped on it, attachments written into the gated folder with the
  same no-follow discipline, `runMessage`, the usage ledger, and one answer that replaces its own
  "working on it" placeholder. Both surfaces get their own run origin, and NEITHER is escalatable:
  escalation needs an interactive permission prompt the author can answer, and until a surface has
  one its runs use the folder allowlist like every other run.
- **Google Chat's DM threading quirk is handled explicitly**: Chat mints a fresh thread per
  top-level DM message, so a first-seen DM thread is the main flow (one continuous session, reply at
  top level) and a thread the user replies into is a real side thread. A threaded reply always
  carries `messageReplyOption`, without which Chat silently starts a new thread.
- **Live connect/disconnect per platform** from the admin Settings page (credentials write-only,
  `has*`/`last4` on every listing, values only through the re-authenticated reveal endpoint), plus
  per-platform health that distinguishes *not configured*, *configured but not connected*, and — on
  Teams — *connected for sending, but no public URL, so nothing can be delivered*.
- **Teams onboarding uses Microsoft's CLI end to end**: the Admin UI and operator guide give the
  install/login commands, generate a copy-ready `teams app create` command from ChannelGate's exact
  public `/api/teams/messages` event endpoint, map the emitted credentials to Settings, and show
  how to obtain the generated app's Teams install link. The procedure covers device-code login,
  verifying the target tenant, private credential storage, and a real inbound/reply check; CLI
  commands are checked against stable 3.1.0 (Node.js 22.12+), keep the app on the HTTP messaging
  mode (ChannelGate does not implement the CLI's experimental Socket Mode) and update a changed
  endpoint with `teams app update <id> --messaging-mode http --endpoint …`.
  → TEST-PLAN: Google Chat and Teams transports. Setup: `docs/PLATFORMS.md`.
- **Teams meeting transcript summaries (opt-in, admin-only, off by default).** An admin lists
  meeting organizers (Entra object IDs), an optional destination conversation (default: the
  meeting's chat), a subject filter, the agent instruction and a transcript size cap. The gateway
  holds one Graph subscription per organizer on `users/{id}/onlineMeetings/getAllTranscripts`
  (no resource data; two-day lifetime with daily renewal; lifecycle `reauthorizationRequired`,
  `subscriptionRemoved` and `missed` handled) on the shared `/api/teams/notifications` callback,
  authenticates each notification (subscription, `clientState`, tenant, organizer resource) and
  queues it durably by transcript identity (duplicates ignored). The worker fails closed — no
  admin consent for `OnlineMeetingTranscript.Read.All`/`OnlineMeetings.Read.All`, a missing
  application access policy, transcripts disabled by the tenant, an unknown destination, an
  organizer who is not a member and an authorized gateway user there — before reading the
  transcript, which it fetches with backoff while Graph reports it not ready, converts from WebVTT,
  caps and never logs. It then posts a header through the bot and runs one normal agent turn via
  the shared Teams ingest path as the organizer, with run origin `msteams_meeting_transcript`, as an
  untrusted principal (no admin tier, no personal scope, no commands or directives from the text).
  The admin settings show the live per-organizer state. Recording/speech-to-text fallback is not
  implemented. → TEST-PLAN: Teams meeting transcript summaries. Setup: `docs/PLATFORMS.md`.

- The operating guide covers host container-storage housekeeping: reading free space and per-image
  container counts, distinguishing a live runtime root from test leftovers, and the tag-versus-image-ID
  and dangling-HOME-volume traps. It is diagnosis-only by contract — the assistant reports what is
  reclaimable and never deletes without an explicit request or an admin-configured schedule.
  `npm run runtime:storage` produces that report (`--json` for machines) and removes only with
  `--apply`: stopped channel containers created from a superseded image (never a running one),
  runtime images other than the current, the previous spec (`--keep-previous`) and any in use,
  untagged top-level leftovers, and another install's containers and volumes only when every
  folder it mounted is gone — never a channel's HOME volume, never a second live gateway sharing
  the account's store. Reclaimable space is counted per content-addressed layer, so shared layers
  are not double-counted. → TEST-PLAN: Host container-storage housekeeping guidance.

## Engine adapter kernel

- Validated `EngineAdapter` and `RunContext`/`Principal`/`Origin` contracts fail closed for unknown
  engines, unsupported network policy, or adapters without confinement and health compilers.
- Claude pooling and Codex execution/MCP policy run behind adapters; fallback routing is a directed
  registry graph, and every registered CLI receives a boot version/readiness probe.
- Gateway notices about a turn — the failover line, the license allowance warning, a skipped MCP
  connection, a substituted model — are announced to the delivery layer before the answering
  engine spawns (`announceAnswerNote`), so a streamed Slack answer leads with them instead of
  losing them to `content`, which only non-streaming surfaces render. Delivery subtracts each
  streamed note from what is still owed individually, so a note is shown once whatever order the
  orchestrator assembled `content` in. → TEST-PLAN: Cross-engine failover spawn contract.
- A cross-engine failover spawns the fallback harness under the same contract the primary would
  have received: its own reminted MCP payload materialized for its own transport (a file for
  Claude/Qwen, argv overrides for Codex), the channel permission lockdown, and the approval-prompt
  route. Per-run settings and MCP config files are provisioned for the whole failover route, so an
  engine that declares neither (Codex) cannot leave the harness it fails over to without them.
  Clean mode still injects an explicitly empty payload in both directions.
  → TEST-PLAN: Cross-engine failover spawn contract.
- Slack and Admin selectors consume registry manifests. Codex optional MCPs under
  `--ignore-user-config` receive complete credential-safe definitions; a selection without one is
  dropped from the launch with a reason, the same contract Claude's resolver uses.
- **A retired harness leaves no dead ends in stored data.** Removing an engine deletes its
  adapter, runner, settings and pickers, but a harness id is also a plain string in SQLite and in
  `settings.json`, and a restored backup can bring one back long after the upgrade. The retired
  ids are listed once (`src/engines/retired.js`, today `opencode`) and every reader steps over
  them instead of ending a turn or refusing a save: a channel default naming one is dropped on
  read and on the next save, together with that harness's model and effort, so the channel
  follows the gateway default; a channel or DM template naming one neither blocks registering a
  new channel nor is projected onto a template-managed DM; a thread pinned to one is unpinned; a
  gateway default naming one resolves to the first enabled harness, and its default-model,
  default-effort and connector-selection fields are retired through `dead-fields.js`. A session
  minted by a retired harness is never offered for `/resume` and no longer holds its thread: the
  next message runs on the harness the thread would otherwise use, in a fresh session with the
  chat transcript replayed, exactly like an explicit switch. An approved-harness policy keeps its
  remaining harnesses (dropping the retired id is not a policy change, so it needs no Enterprise
  entitlement); a policy that approved ONLY retired harnesses is kept as stored and still approves
  nothing — retirement never widens a restriction — until an entitled administrator picks the
  harnesses the channel may use. An id no release ever shipped is still malformed input and still
  fails closed. No migration is involved. → TEST-PLAN: Retired harness ids.
- **The Qwen harnesses** prove the kernel a second way: full-capability harnesses that reuse the
  `claude` CLI against an Anthropic-compatible provider, generated from a provider table with no
  orchestrator or UI conditionals — a second provider (Model Studio's EU region) is a table row,
  not a second code path. → TEST-PLAN: Qwen harnesses.

## Public website
- The public `channelgate.dev` website and customer portal are deployed separately on Vercel;
  their source, lead routing and platform services are outside this repository. This repository
  ships the self-hosted gateway daemon and its built-in local admin UI. A chat development channel is a
  gateway conversation with its own workspace and container, not a Vercel deployment.
- **Public entrypoint:** README leads with a descriptive product heading, team benefits and setup,
  followed by eight feature groups, practical use cases and explicit platform/engine support.
  Searchable product terms and descriptive documentation links cover self-hosted AI agents, Slack,
  Teams, Google Chat, Claude Code, Codex, MCP and workflow automation. The homepage distinguishes
  Codex skills/estimated costs, on-demand memory, SQLite storage, background restart outcomes,
  bot artifacts versus Composio canvases, and the actual container/credential/data-flow boundary.
  License, partner links and support status stay visible; promotional assets are linked only when
  they exist. Maintainer release/presentation instructions live in `docs/MAINTAINER-RELEASE.md`.
  → TEST-PLAN: README hero guards.

## Conversation gateway
- Slack Socket Mode listener across DM / group DM / public channel / private channel
  (`@slack/bolt`). → TEST-PLAN: Slack gateway.
- Native Slack progress and answer isolation: when a run emits task/tool/thinking progress before
  its answer,
  its collapsible live card is posted as the first thread message and updated there; the Markdown
  answer streams into a separate later message, so expanding “Thinking completed” can never split
  a sentence. A shared queue preserves creation order, each stream rolls independently before
  Slack's age limit, and answer footer/fallback behavior stays on the answer only. Text-only turns
  keep their single-message shape. → TEST-PLAN: Observability (Slice 6).
- Native Slack answer image previews: up to five unique image files referenced from the channel
  workspace with standard Markdown image syntax are realpath-confined and uploaded into the thread
  as native Slack files after the answer, giving them Slack's thumbnail, download and full-preview
  UI. Public HTTP(S) references remain Block Kit image blocks. Fenced examples, missing/non-image
  files, escaping symlinks and duplicates are ignored; upload/preview failure never costs the
  completed text answer. Native streaming, classic recovery and unattended delivery use the same
  bounded behavior. → TEST-PLAN: Observability (Slice 6).
- Mention gating: DM = no mention; channel/group/private = require `@bot`. → TEST-PLAN: Slack gateway.
- Thread-scoped Claude sessions — new thread = new session, replies resume. → TEST-PLAN: Foundation.
- Subagent completion contract (mechanical) — every generated channel settings file installs a
  Stop hook (`src/gateway/hooks/stop-subagents.mjs`): the Claude CLI refuses to end a turn while
  background Agent/Task subagents are still running, forcing the parent to wait and incorporate
  their results (bounded so a hung subagent can't wedge a thread: at most 30 blocks per turn, and
  at most the Claude CLI's own consecutive-block cap in a row — `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`,
  pinned to the CLI default 8 in every Claude child env unless the operator sets it; 0 or less
  disables it — with the in-a-row count reset when the transcript shows a tool call since the last
  block, so the hook's visible safety-valve notice fires before the CLI would override it; the
  count is cleared on release; background shell tasks are exempt on purpose). Codex needs no hook — its orchestrator natively joins subagents
  before a turn completes. The old injected instruction rule is removed. → TEST-PLAN: Foundation.
- Background AGENTS (`run_agent_in_background`) — the durable subagent: the daemon runs a separate
  engine session (Claude or Codex, same channel folder/lockdown/mode, launching author's tokens,
  fresh session on a synthetic thread key, cold — no warm-pool residue) on a self-contained task,
  streams its progress into the job tail, then posts the agent's self-contained final report
  (capped 12k chars) directly through the sanitized/chunked unattended-delivery path. A completed
  report never depends on a second model turn (and therefore cannot be stranded by that model's
  usage limit); shell jobs and failed/incomplete agents still use an interpreted continuation.
  The managed instructions direct a parent to use the same gateway tool for a nested background agent.
  Nested agents keep their synthetic session keys for engine isolation, while Slack report delivery
  resolves the original thread timestamp. Synthetic scheduled keys post at channel level. Recovery
  gives an already completed nested report whose old delivery attempts were exhausted one bounded
  retry from its saved output; it never reruns the agent or a completed continuation.
  Allowed in every channel mode
  (the run enforces the channel's own permissions; approval prompts still surface in-thread).
  Both job kinds post a "started" note in-thread with a *Check status* button (ephemeral live
  status: runtime + recent activity; finished jobs answer with the persisted log tail, and a
  failed ephemeral falls back to a visible thread reply); `/status` marks agent jobs with 🤖.
  Agent jobs may run up to ONE WEEK (shell jobs keep a 60-minute default — they run unsandboxed);
  the cap is a runaway backstop, not a budget, matching the never-kill-quiet-turns watchdog rule.
  Jobs persist in `bg_jobs` and recover across daemon restarts (agent jobs finish as
  "interrupted"). The injected `gateway-usage` skill and the MCP tool description both make the
  routing rule explicit: delegated work that may outlive the caller's turn MUST use
  `run_agent_in_background`, never an engine-owned background Agent/Task, and the caller ends its
  turn without polling or asking the user to prompt it later. → TEST-PLAN: Background jobs.
- Plain-language process outcomes: successful background work says **completed successfully**;
  failures distinguish general errors, rejected input/options, missing or non-executable commands,
  time limits, operating-system interruption/forced stop, and restart-unknown results. The same
  semantic formatter covers Claude, Codex, engine health/MCP discovery, Drive sync,
  voice transcription, CLI compatibility checks, Whisper provisioning, and transactional update
  commands. Structured provider details remain actionable (quota reset, authentication, denied or
  invalid requests, temporary provider outage), and short subprocess diagnostics are secret-redacted
  before display, while raw exit values/signals stay only in structured logs/error metadata for
  diagnosis. → TEST-PLAN: Plain-language process outcomes.
- Admin outranks auto (`adminUnattendedTier`, 2026-08-08): a non-escalated run whose stored author
  is a gateway admin in an adminMode channel — every daemon origin: background agents,
  continuations, schedules, recovery — runs at the AUTO tier for both engines (writable folder
  sandbox, permission prompts auto-approved) instead of the read floor that used to make admin
  channels' background work silently no-op. Never an escalation: the
  `--dangerously-skip-permissions`/sandbox-off path stays exclusive to live admin foreground
  turns (A2), untrusted API principals never qualify, non-admin authors keep the normal floor,
  and the surviving control-plane ("agent"-type) cards still require a human click. The `/mode admin`
  confirmation spells the split out. → TEST-PLAN: Background jobs, Security checks.
- Deterministic Codex MCP startup: Codex does not block a turn while its MCP servers come up — it
  takes whichever finished before it builds the first request, and a resumed turn reaches that
  point far sooner than a fresh one. So every header-bearing remote MCP (both Composio identities,
  a channel's Make toolbox) is dialled by Codex itself over its native
  streamable-HTTP transport rather than bridged to stdio, and its credential is produced at
  startup by a per-run `http_headers_helper` script that reads the run's 0600 secret bundle — the
  token never appears in Codex's argv or environment. Remote servers still get
  `startup_timeout_sec=120` (gateway control server 60) as a ceiling on the handshake itself.
  Before this, the `mcp-remote` bridge needed ~2.4 s to answer `tools/list` and made only the cold
  window, so the SECOND turn of a Codex thread had no Composio tools at all. Since the
  remote-MCP relay (below, Container runtime) this native transport is the sudo-host shape; in a
  channel container the same servers are relayed by the daemon over the control socket.
  → TEST-PLAN: Background jobs, MCP.
- Resilient image/file attachments: every accepted Slack trigger is hydrated from the exact
  canonical root/reply before processing; `message` and `app_mention` delivery is deduplicated by
  message identity; direct, legacy, attachment, and file-block references are merged; incomplete
  ids resolve through `files.info` with one bounded pending-file retry. A file-only thread message
  followed immediately by an `@mention` carries that file forward, but intervening text prevents
  stale-file reuse. Ordinary files still land only in the confined channel `uploads/<thread>/`
  folder and enter the engine prompt as local paths (images render visually via the Read tool).
  One shared note builds that list for every surface (`src/gateway/attachment-note.ts`: Slack,
  Microsoft Teams, Google Chat and the HTTP run API). When a file is a video (`video/*`, or
  `.mp4`/`.mov`/`.m4v`/`.webm`/`.mkv`/`.avi`) the note tells the engine to follow the
  `gateway-usage` skill's `references/video-understanding.md` and run its built-in
  `scripts/analyze_video.py` rather than installing tools or reading the binary. Teams and Google
  Chat turns name their saved files (with type) in the prompt the same way; before this only Codex
  saw an image there, through its native `-i` flag. → TEST-PLAN: Attached videos point the engine
  at the built-in analyzer (ATT-01-VIDEO, 2026-12-05).
  Canonical/read failures preserve usable event files and text prompts, while missing download URLs
  produce an explicit skipped-file note.
- **Attachments up to 500 MB, never held in memory.** One shared ceiling
  (`ATTACHMENT_MAX_BYTES`, `src/util/bounded-bytes.js`) governs every inbound attachment — Slack,
  Google Chat, Teams and a Run API `fileUrl` — and every sink streams the body straight into the
  channel folder through `writeStreamNoFollow` (exclusive no-follow temp + rename, the running
  total checked per chunk, a declared Content-Length over the cap refused before a byte is read, an
  over-running body cut off with its temp removed and the destination untouched). A refusal names
  the size and the limit (`263.4 MB exceeds the 500 MB attachment limit`) so the person knows what
  to shrink; a Slack download above 8 MB announces itself in the assistant status while it runs. A
  body that turns out to be Slack's HTML sign-in page is refused from its first chunk, before
  anything is committed. → TEST-PLAN: Slack gateway (Slice 4).
- **On-demand attachment download, this channel only (`slack_download_file`).** The pre-run path
  delivers the files on the triggering message; anything the person shared earlier — the thread's
  first-message recording, a file posted before the mention — is visible in history (id, name,
  size) but was never in a run's prompt, and the bot could only ask for a re-upload. The gateway
  tool takes a `file_id` (or a pasted Slack file link), asks Slack for the descriptor with the bot
  token, refuses it unless Slack reports it shared in THIS channel (`listChannelIds`, the same scope
  rule as Slack Lists), streams it through `downloadSlackFiles` into `uploads/<thread ts>/` under the
  shared cap, and hands the model a LOCAL path — never a private URL or the token. A file already
  in the folder is reused. Un-gated (it lands only in this thread's folder). The hydration step
  also carries a thread ROOT's attachments into a later reply marked `carriedFrom:"root"`, and the
  pipeline downloads such a file only while it is missing from the folder and its declared size
  fits the cap — a retry of a delivery that never happened, not a re-attachment on every reply;
  files behind intervening text elsewhere in the thread are still never reached. The
  `gateway-usage` reading reference tells agents to download rather than ask for a re-upload.
  → TEST-PLAN: Slack gateway (Slice 4).
  Current-channel history/thread tools expose only safe file id/name/MIME/size metadata—never
  private Slack URLs. → TEST-PLAN: Slack gateway.
- Optional local voice prompts with Slack fallback: after the normal trigger/auth gates accept a
  DM, `@mention`, or 🤖 reaction, enabled local Whisper (`whisper.cpp` v1.9.1 + multilingual
  `large-v3-turbo`) is tried first. Disabled/unavailable local transcription falls back per clip to
  Slack's completed full VTT transcript; absent transcripts prompt the user to click **Generate
  transcript** and re-trigger. Fresh installers ask whether to provision Whisper, updates honor the
  stored setting, and disabled mode never downloads raw audio. A system-service install
  (`scripts/install-systemd.sh`) provisions Whisper where the daemon reads it: setup only records
  the choice in the invoking account's runtime root, the service installer carries it over
  (`scripts/service-whisper-choice.ts`: flag > `CG_INSTALL_WHISPER` > the service's own setting >
  setup's choice > on), installs `ffmpeg` as root and provisions the runtime and models as the
  service account. "On" is not "installed": `src/gateway/whisper-status.ts` checks `ffmpeg`,
  `whisper.cpp` and the speech model, and when the switch is on with any missing, Settings → Voice
  notes names the missing pieces, the daemon warns at boot, local transcription is skipped (no raw
  audio download), and a clip that cannot be transcribed is answered with what is missing and how
  to install it — on Slack, Teams and Google Chat — instead of "disabled or unavailable". Typed text remains instructions and
  raw audio is excluded from Claude/Codex. Successfully resolved downloaded audio is removed from
  the channel's `uploads/` folder, including when Slack transcript fallback completes after a local
  failure; unresolved audio is retained for retry. Successful transcripts are posted in the source
  thread before Claude/Codex starts processing, for local transcription and Slack fallback alike.
  Each clip is named, long transcripts are split without truncation, and a delivery failure stops
  processing. The local decode also measures peak audio level: digital silence at the 16-bit
  measurement floor returns **No speech detected** before Whisper can invent words. An otherwise
  empty request with no completed Slack transcript starts no engine and posts no successful
  transcript. Audible short words (including “you”) remain eligible; this is a silence check,
  not a phrase blacklist or general speech detector. Confirmed silence cannot be overridden by a
  completed Slack transcript; VTT fallback remains available for disabled or failed local processing.
  Teams and Google Chat likewise retain transcript replies before the agent answer and receive
  the same local silence check.
  → TEST-PLAN: Voice prompts.
- Native Slack **channel file explorer**: the 📂 reply button opens a Block Kit modal rooted at the channel's
  effective working folder. Its title identifies the authoritative stored Slack channel name, and
  its subtitle shows the full absolute current directory, refreshed on every navigation. The
  *Browse channel files* message shortcut opens it for a selected thread, and every reply's menu carries a
  `📂 Files` button (requester-bound when the reply has a requester) for one-click access, beside the
  **⚙️ Settings** snapshot button described above, and gateway admins may open a
  control attached to another user's bot reply. When an agent names up to five
  existing files inside its effective working folder for review, the same footer adds deduplicated
  `📄 filename` buttons in mention order. A named path may be absolute or written relative to the
  working folder — the form an agent inside a gated channel folder actually uses, and the one that
  keeps the host's home directory out of the Slack message. Relative references resolve against the
  run cwd before the same realpath confinement check, and must carry a separator or an extension,
  so ordinary inline code (`main`, `npm test`) and URLs never become controls. Each is bound to the requester/channel/thread and opens
  the existing explorer directly on the exact file preview. Button notices are ephemeral to the
  clicker and explicitly remain in the source thread instead of leaking into the channel timeline.
  Every sibling footer control carries a
  unique registered action id, so one or many review targets remain valid Block Kit; encoded spaces
  and source-line suffixes are accepted, while missing files, directories, malformed paths, and
  realpath escapes produce no control. The injected Slack writing guide makes the
  inline-code form a standing rule rather than a footnote: `gateway-usage` rule 3 (seen every turn),
  a worked ✅/❌ block in `references/writing-replies.md`, and a `references/git-repos.md` step
  telling repo tasks to report the landed path instead of a `.worktrees/<slug>/…` copy that step 4
  deletes before the reply is even rendered. Older local Markdown links are still detected.
  Folder navigation, pagination, metadata, and bounded text previews run daemon-side with no AI
  call. Every interaction rechecks authorization + membership; realpath confinement permits only
  contained symlinks. Every contained regular file and directory is visible and previewable,
  including dotfiles, `.env`, `.git`, `.claude/settings*.json`, the complete `.claude/skills/` tree,
  `CLAUDE.md`, `AGENTS.md`, and memory files. Broken or root-escaping symlinks are still shown by
  name but have no open control.
  Protected/internal paths remain read-only in the explorer, and forged action state cannot escape
  the working root. In writable modes, *New file* exclusively creates one safely named UTF-8 file
  with optional initial text and audits `channel_file_created`; *New folder* creates one safely
  named directory in the folder on screen. Native create and inline-edit forms pop after successful
  submission and refresh the existing browser/preview, so repeated operations do not exhaust Slack’s
  modal stack. Cancel returns to the untouched parent; invalid inputs and stale edit hashes keep the
  form open. Post-acknowledgement failures refresh the surviving parent rather than a closed form.
  Public URL settings accept either a complete URL or a
  bare hostname, which is normalized to HTTPS. When a public URL is configured, the single *Upload files / folder* button
  opens a one-time, user-bound browser session for up to 200 files / 250 MB total and preserves
  nested folder paths (browser pickers omit empty folders). Selected files travel directly from
  the browser to the gateway folder and are never staged in Slack file storage. Editor/upload
  sessions open directly from Slack on the first cross-site navigation: explicit SameSite=Lax
  cookies support the top-level GET redirect, with HttpOnly, HTTPS Secure, per-session path and
  expiry unchanged. Cross-site POSTs do not receive those cookies; every write still requires its
  session's CSRF header and current channel authorization. These flows
  refuse traversal and protected names except uploaded `CLAUDE.md`, and audit every result.
  A refused, oversized, or failed file is skipped while the remaining selected files continue.
  The final summary counts uploads and skips, lists each skipped path with its reason, and keeps
  only skipped files selected for retry. A selection over the upload limits does not disable the
  whole batch; successful writes still obey the server's session limits.
  File and folder uploads allow `CLAUDE.md` at the root or nested in a project. An unchecked
  *Overwrite existing files* choice keeps numbered copies; selecting it atomically replaces files
  at their original names. Replacement operates on a symlink itself and never writes its target;
  project-local `.claude/skills/` and `.claude/settings*.json` files are accepted as part of
  folder uploads, including when uploading into an existing project subfolder. The channel-root
  `.claude/` policy and aliases pointing to it remain protected; other protected names and
  directory escapes remain refused. Uploaded project skills stay in the project tree for later
  personal/channel catalog registration, and uploaded settings do not replace gateway policy.
  Gateway-owned folders refresh their managed instruction block on the next turn and keep the uploaded channel
  instructions outside it. Read-only
  mode hides write controls and Full remains admin-only. With a Public URL configured, every file
  preview also offers *Download*: a requester-bound, 10-minute, single-use URL rechecks channel
  authorization + membership and realpath confinement, then streams the complete file directly
  from the gateway with no Slack file copy, including files above Slack's 25 MB sharing limit; each
  accepted transfer audits `channel_file_downloaded`. A confirmed *Share* copies a
  selected regular file (≤25 MB) only into the originating channel/thread; *Send to me* delivers the
  complete selected file privately through the bot's Slack DM, independent of the user's network.
  Preview truncation is explicitly presentation-only. In
  Worker/Auto modes, authorized members get both the native Slack *Edit* popup (for files up to
  3,000 characters) and *Edit in browser* for valid UTF-8 text files up to
  250,000 characters / 1 MB regardless of extension, including `.env*`, JSON/YAML/TOML, scripts,
  configs, and extensionless files. Managed, credential/token/secret, key, binary, and invalid-UTF-8
  paths stay read-only. The configured public gateway URL opens a full-page editor with a live
  Markdown split preview for Markdown. A 10-minute one-use capability is exchanged for a one-hour HttpOnly,
  same-site, one-file browser session; the route is no-store/CSP/CSRF protected. Full mode remains
  admin-only, and every load/save rechecks access/membership/mode, verifies the open-time content
  hash, atomically replaces the confined file, and records an audit event. Without a public URL the
  Slack controls its native modal dimensions; apps cannot request a larger popup. Without a public
  URL, the 3,000-character Slack modal editor remains available on its own. Existing Slack apps must
  apply the latest manifest to activate the message shortcut. `/files` is no longer registered or
  advertised; a typed legacy request gets a retirement notice without starting an engine.
  → TEST-PLAN: Channel file explorer.
- **Slack Agent Sessions and the native Stop button** (`src/slack/agent-sessions.js`,
  `src/slack/agent-interface.js`). Every status write drives the thread's agent session natively
  (`agents.sessions.setStatus`: `processing` while a turn works, `active` when it ends — asserted
  once per transition and re-asserted every five minutes so a long turn never hits Slack's
  one-hour `processing` expiry) and then writes the activity phrase through the legacy
  `assistant.threads.setStatus` bridge, which is the only surface that accepts a phrase. The
  session's display name follows the resolved model, so Slack's control reads **Stop Opus 1M**
  or **Stop GPT-6.1 Sol** instead of the app name. Runtime changes update it immediately;
  separate threads retain separate names. Before resolution it says **AI agent**, then the harness
  alone (**Codex**) until the CLI reports the model it actually runs. This uses the per-session `username` override and
  requires `chat:write.customize` (add the scope and reinstall existing apps). A rejected override
  retries the same native lifecycle without customization, preserving Stop; a missing scope is
  retried after one minute without requiring a daemon restart. The global bot name is unchanged.
  The app manifest subscribes to `agent_session_stopped` (and `agent_session_title_changed`), which is what
  makes Slack render its native **Stop** button on the thread while the session is `processing`,
  in DMs and in channel threads alike. Pressing it stops exactly that thread through the same
  `stopRunsInChannel` path and authorization gate as a `stop` message or 🛑 reaction (redelivered
  envelopes are deduplicated, the bot's own events ignored); whether or not a run was found the
  session is moved off `processing`, because Slack never does that on its own.
  Stop also closes that turn's progress producer immediately when its abort signal fires. Late
  engine output, warmup notices and status heartbeats cannot restart processing while the runner
  unwinds; cold-engine steering uses the same cancellation boundary. A stop during directory or
  thread-context preflight does not start a replacement indicator or runner.
  Repeated cancellation cleanup calls share one bounded completion, keeping a steered successor
  behind its predecessor's pending status clear for the existing cleanup grace.
  Per-thread titles use `agents.sessions.rename` (200 chars). Slack refuses a title carrying `:`
  and most other ASCII punctuation with `invalid_name`; such a title is retried once with only
  letters, digits, spaces, emoji and `. , - ( )` kept (`:` becomes ` - `). Every title attempt is
  logged as `slack_session_title_write` with Slack's own error code. A workspace or app without the native surface
  (`feature_disabled`, `missing_scope`, `unknown_method`,
  `missing_agent_session_stopped_event_subscription`, …) falls back to the legacy methods for the
  rest of the process after one warning; a per-thread refusal (`not_authorized`) only skips that
  thread and never flips the mode; an ordinary channel thread that only the native surface accepts
  still gets the lifecycle (and the Stop button) while the phrase stays off there. Mid-turn stream
  rollovers pass `session_status: "processing"` on `chat.stopStream` so a retired message cannot
  clear the loading state. Both events and `reply_feedback` are logged to the `events` table
  (`agent_session_stopped`, `agent_session_renamed`). → TEST-PLAN: Slack Agent Sessions & native
  Stop.
- Slack Agent app (`agent_view`): native status animation (`assistant.threads.setStatus`) with
  progress-tracking phrases in agent threads. As soon as the spawn runtime resolves, the prominent
  loading indicator identifies its configured model through `loading_messages` (for example,
  `Opus 4.8 1M · Gathering information…`, with the model first so right-edge truncation cannot hide
  it). The shared status boundary caps the rotation at Slack's documented ten messages and each
  message at the API-enforced 50 characters, adding a surrogate-safe ellipsis when needed so an
  overlong thinking/tool phrase cannot disable the live status. The compact activity line beneath
  the composer retains the same model while showing tool/thinking phases, and a cross-engine
  failover replaces both labels mid-turn. Streamed placeholder message elsewhere. Top-of-Messages-tab
  suggested prompts (seeded on `app_home_opened` tab=`messages`, derived from the channel's MCP
  servers + skills) and per-thread
  auto-titling (`assistant.threads.setTitle`) so the Messages-tab timeline reads well.
  → TEST-PLAN: Slack gateway.
- Auto-registration of any conversation the bot sees (index + default meta + folder).
- **Reply footer context is harness-reported.** Footers read `model · effort · [cost ·] ctx: 167k
  / 475k, 35%`: no duration and no run input/output totals. `ctx` is the LATEST top-level model
  request's input (uncached + cache read + cache write for Claude, `last_token_usage.input_tokens`
  for Codex) — never the run's summed input, which re-counts the history once per model call — over
  the window the harness itself reported (Claude's terminal `modelUsage[<session model>].contextWindow`,
  keyed by the configured variant such as `claude-opus-4-6[1m]`; Codex's rollout
  `model_context_window`). There is no per-model table, no `[1m]` rule and no settings fallback, so
  Opus 4.6 vs `[1m]` and `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` read exactly as the CLI runs them. An
  token counts are whole thousands (`167k`, `1M`; a non-zero tenth only above a million,
  `1.1M`). An unreported window prints `ctx: 22k / ?`; an over-limit context reads above 100%; a run with no
  model request has no `ctx`. Codex keeps the window and latest size even when its per-request
  pricing chain fails to reconcile. `/context` reports the same figures. → TEST-PLAN: Reply footer
  context.
- In-thread replies with a placeholder that streams → final answer + token/cost footer. Every
  footer reports only that message's root turn: resumed Codex sessions refresh their settled
  container-volume accounting path before the baseline snapshot, so cumulative provider-session
  totals cannot masquerade as one reply's tokens/value. Canonical ledger descendants remain
  additive and separate from the message footer. → TEST-PLAN: Slack gateway.
- Slack replies use native Slack text streaming: the answer is written live via
  `chat.startStream` / `appendStream` / `stopStream`, with the run-stats footer appended as a block
  at `stopStream`. Answer deltas use `markdown_text`, so small GFM pipe tables render as styled
  inline tables (including code/bold cell content); the classic-post fallback preserves them as
  aligned monospace grids when streaming is unavailable. Slack's own `markdown_text` renderer
  displays a bare URL, or a link labelled with its own URL, shortened (`host/first/…/last`,
  stored as a rich_text link with `truncated: true`; the click target stays complete) — a Slack
  presentation the gateway does not apply and cannot switch off. The Slack writing guide
  therefore tells the agent to add the URL in inline code when the reader needs its full text
  (2026-12-04, QA fire178/179). The rule is also in rule 1 of the guide's `SKILL.md`, its entry
  point read before any reference, inside a Slack-only platform section (`<!--platform:slack-->` …
  `<!--endplatform-->`, resolved by `applyPlatformSections` in `src/gateway/guide.js`), because a
  turn that never opened the writing reference showed the shortened link alone (QA fire186).
  `platforms/slack/platform.md` carries the same one-line rule (it is also what a linked-folder
  turn reads). Microsoft Teams and Google Chat display a URL in full, so their guide does not carry
  it; a daemon that predates platform sections passes the section through verbatim, so until it is
  updated they also see the Slack-labelled paragraph. A rejected footer block is retried without
  controls (and classic delivery preserves the stats as text), so cosmetic Block Kit validation can
  never turn an already-completed engine answer into `run_error`. If Slack rejects the stream's
  terminal call outright (a rate-limited `stopStream`), the classic recovery removes the partial
  streamed message before posting the complete answer and puts the footer on that answer, so a
  failed finalization still leaves exactly one reply rather than a truncated copy, a duplicate and a
  stats-only trailer. If Slack has ENDED the answer's stream instead
  (`message_not_in_streaming_state` / `message_not_found` on an append or on the terminal stop), the
  answer is republished rather than abandoned: a fresh stream receives the complete compiled answer,
  the refused delta is replayed onto it, the footer lands on that surviving message and the stranded
  copy is deleted only once the replacement is durable — a lost streaming window costs a message,
  never a delta or the footer. The SDK helper batches answer text in memory (~256 characters) before
  each Slack call; the gateway adds the clock the helper lacks: a tail still buffered after 1.5 s
  of engine silence, or when the model turns to a tool call, is flushed to the live message, so a
  sentence written before a long think or tool run no longer sits invisible as a reply that ends
  mid-word under a live "Writing" indicator. An uninterrupted token stream keeps the helper's own
  batching (every delta re-arms the window), an empty buffer is never flushed (which would post an
  empty message), and a helper that never reports buffering (returns nothing from an append) never
  arms it. → TEST-PLAN: Slack gateway. Alongside the answer, tool calls
  and the agent's plan render in Slack's native
  **task_update card**, streamed as its own message directly ABOVE the answer — a turn with progress
  is two bot messages (the live card, then the uninterrupted answer beneath it), a text-only turn
  stays one. A gateway warning is held until the first tool, heartbeat, answer text or completion
  so the warning can lead the answer without putting it above a tool card that opens first.
  A tool, subagent, notice or progress-report row that arrives after the answer has
  started still opens the card; only the content-free liveness pulse is suppressed then, so one
  preamble sentence before the first tool call never costs the turn its toolbox. Rows are
  grouped into ONE collapsible "steps" card
  via `task_display_mode: "plan"` (not a separate box per step): each tool call is a row that starts
  `in_progress` and closes as soon as Claude or Codex reports its result (with
  next-step/answer fallback for older events), and a `TodoWrite` plan upserts a row per item carrying
  its real pending/in_progress/complete state. Raw tool results never enter the progress event.
  A tool that FAILED is labelled on its own row (`⚠️ Bash(…) · failed`) and still closes `complete`,
  because Slack derives the card's header from the aggregate row statuses — one `error` row repaints
  the whole toolbox as "Something went wrong" even when the turn recovered and answered. `error` is
  reserved for a stage the agent itself declares failed through `report_progress`.
  Native in-turn **Claude and Codex subagents** use the same card with independently updating
  parallel rows: the engine adapters normalize Agent/Task and every shape Codex reports a child in
  — multi-child `agents_states` updates, `receiver_agents`/`receiver_thread_ids`, the
  `SubAgentActivity` start/finish lifecycle (keyed on the child's thread id, so the spawning call
  and the completion merge into one row) and the `collaboration` spawn call whose task name titles
  it — while a collab call that names no child (Codex multi-agent v2 waits) renders the
  coordination step itself rather than nothing. Because `codex exec --json` forwards NONE of those
  identity-bearing shapes (CLI 0.153.4 sends one anonymous `wait` item and hides the spawn call
  entirely), the Codex runner takes a child's identity from the only place it exists on the
  daemon's side: the child's OWN rollout, whose `session_meta` names it (`agent_path`,
  `agent_nickname`) and its parent. A collaboration item is the cue to read those rollouts and open
  a named row per child while they work. Each child's row closes as soon as that child's OWN
  rollout shows it finished (its last own task event is a `task_complete`, after the copied parent
  history), with its elapsed time and token spend — while siblings and the parent keep running;
  while any child is still running the runner re-reads the rollouts every 5 s
  (`CG_CODEX_CHILD_POLL_MS`), because stdout says nothing when one child of a parent waiting on all
  of them finishes. The end-of-turn accounting pass — the ONE place subagent tokens are billed —
  closes any row not already closed live and never closes one twice. Completed rows
  remain visible, elapsed/token/tool metadata appears when supplied, and
  failed/stopped/missing-terminal lifecycles close with an explicit warning instead of leaving a
  spinner behind. The assistant shimmer also reports how many native agents are active, and the
  heartbeat row how many are still running; both count a child ONCE across every id it arrives
  under (a Codex spawn call's id and the child's thread id are aliases), so a child that finishes
  under its thread id stops counting at once — the same tracker drives the Google Chat heartbeat
  (`src/platforms/running-subagents.ts`; Teams shows its typing indicator instead). These
  joined children are distinct from durable `run_agent_in_background` jobs, which retain their
  separate status-button message because they can outlive the turn. The card degrades quietly
  (answer keeps streaming) where task chunks can't render, and the whole reply falls back to a
  plain posted reply if streaming is unavailable. → TEST-PLAN: Slack gateway.
- Persistent toolbox plus temporary assistant status: the native `task_update` toolbox is durable
  reply content in **every** thread type, including assistant/AI-app threads. Its tool, plan,
  subagent, and heartbeat rows stream live into the card message and remain available in Slack
  history after the run. Finalize, controlled stop, and every stream rollover re-send a complete
  row snapshot as `chat.stopStream` chunks, sealing each toolbox into its message after streaming
  ends. Slack REPLACES a row's title and status but APPENDS its rich `details`/`output`, so a row
  sends those only when they actually change — the seal never repeats a value the live card already
  rendered, and a value that grew carries just its added tail. A rollover reseeds the successor
  message in full. During a long-run rollover, a successor first receives the complete compiled answer and
  full toolbox snapshot (completed history plus current in-progress state); only after that copy is
  durable is the retired bot message deleted, keeping one authoritative reply visible whenever the
  answer fits Slack's single-message limit. A failed cleanup leaves both safe complete copies and
  retries at terminal state rather than risking answer loss.
  The streamed and completed Claude answer preserves paragraph boundaries between tool narration
  and the next assistant message.
  Independently, the native assistant-status shimmer is a temporary live activity surface: it
  carries **thinking summaries** (the latest line of the actual reasoning text, throttled and
  clipped to 80 chars; Codex reasoning summaries too; redacted thinking stays bare), tool labels,
  subagent counts, and elapsed time; the prominent `loading_messages` line mirrors the same
  activity (model label first). Because Slack wipes the status whenever the app writes in the
  thread, tool and semantic progress-report toolbox writes restore it immediately, while streamed answer
  appends restore it on a bounded cadence; the liveness tick also re-asserts it when unchanged.
  Status writes are serialized AND bounded: one write is in flight at a time and exactly one
  pending slot holds the latest phase, so a phrase superseded before it reached Slack is dropped
  instead of being sent late, and a rate-limited workspace cannot build a backlog. Activity can
  never race the terminal clear or resurrect the box after completion. Finalize and stop clear that
  temporary status, but DELIVERY IS NEVER GATED ON IT: the clear is fired and waited on only for a
  few seconds before the answer goes out, and it still lands afterwards (posting in the thread
  clears the box on Slack's side anyway). Ordinary channel threads simply no-op that surface while
  keeping the same persistent toolbox.
  → TEST-PLAN: Slack gateway.
- Long-turn liveness without Slack's five-minute red-card failure: the 20-second heartbeat is a
  succession of completed native task pulses rather than one indefinitely open task. Pulse IDs
  rotate every four minutes, the latest pulse is relabelled on finish/stop/delivery failure, and
  recap rows omit every heartbeat generation. The message-level safeguard independently measures
  the age of the actual Slack stream (not the earlier SDK helper): before 5 minutes it seeds a fresh
  stream with the complete compiled answer and full toolbox, then removes the retired bot message.
  Rollover repeats for arbitrarily long turns, final delivery closes the newest stream, an
  unseedable successor falls back to complete classic delivery, and sanitized failure codes are
  logged once per site without exposing payloads. When Slack ends a card's stream FIRST — an
  append delayed past its window by rate limiting, or an age cap the local clock did not beat, both
  reported as `message_not_in_streaming_state` — the card is republished rather than abandoned:
  Slack renders an abandoned stream as a bare "Something went wrong", which would leave a red error
  banner above the correct answer of a turn that merely hit (and handled) a failing tool. The
  replacement receives the complete row snapshot, the stranded copy is deleted only after it is
  durable, and a terminal seal that finds the stream already gone republishes the finished toolbox
  the same way. The ANSWER stream recovers identically — the compiled reply is reseeded, the refused
  delta replayed, the footer sealed onto the survivor — so a stream Slack ends first can cost a
  message but never the answer or its footer. Only a replacement that cannot be made durable
  degrades: to no card at all, or, for the answer, to the complete classic fallback (which also
  removes the stranded partial).
  → TEST-PLAN: Observability.
- Dedicated progress report inside the unified toolbox: for long/substantive domain work,
  the always-injected `gateway-usage` guide teaches skills to publish authoritative semantic-stage
  snapshots through one shared, strict `report_progress` MCP contract used by Claude and Codex.
  Long analysis/research/review and work spanning 100+ independent items must be split into bounded
  subagent scopes (parallel when independent, with a separate verifier where accuracy warrants it).
  Each delegated plan stage discloses the agent role, scope, actual model, and effort—or truthfully
  says the value is inherited/not exposed—and refreshes exact item, batch, and disagreement counts
  at meaningful checkpoints. Work that must outlive the turn still routes to daemon-owned agents;
  contexts without the Plan tool never claim one. A harness that defers MCP tools (codex-cli 0.170
  shows the model only the `mcp__gateway` namespace line) still advertises it: the gateway MCP
  server's `instructions` — the text of that line, which codex-cli shows as one line cut at 247
  characters — name `report_progress` when the run has it and then say a deferred tool is searched
  for by name, both inside that window (the tool-family list comes last), and the guide says to
  search before calling it unavailable.
  Slack streams a
  `plan_update` title and rich `task_update` stage rows into the **same expandable toolbox** as the
  low-level tool/subagent history, in the turn's own progress-card message directly above the
  answer—never a third persistent message.
  Stable step IDs retain pending/in_progress/complete/error state plus optional details, output,
  and source links; each stage's details and output are delivered once, on the chunk that changes
  them, so a finished plan never renders the same paragraph two or three times. The capability is
  exposed only to visible, non-clean
  interactive Slack and non-recovery Slack-backed API turns; daemon jobs, schedules, recovery,
  diagnosis, and headless runs fail closed. Identical snapshots are deduplicated; controlled stops
  and final-delivery failures mark only the active step as error while preserving completed/pending
  work; chunk failures disable only the shared toolbox, leaving answer streaming intact. Progress-report
  state is intentionally turn-local rather than crash-persistent. → TEST-PLAN: Slack
  gateway.
- **Persistent API conversations:** optional `conversationKey` on `POST /api/runs` binds the
  resolved Slack channel ID plus exact key to a durable thread root in SQLite, independently of
  job-history retention. Repeated events post their requests and answers as thread replies and
  resolve the live agent session inside the existing Slack/API queue; simultaneous first events
  create one root. `threadTs`, `threadReused`, `threadPermalink` and `conversationKey` appear in
  POST/status/list/webhook responses; unavailable permalinks are null. Deleted roots are replaced
  under the same creation lock; Slack outages, missing scope or lost channel access return 503
  without starting a headless run or creating another root. `idempotencyKey` remains separate
  with its existing 15-minute window; a collision across keyed conversations returns 409.
  Keyed session/resume fields are null until completion. While a Slack channel's membership is
  being verified again after Slack reconnected (an admin Settings save reconnects Slack), a run in
  it is refused with 503 and a plain retry message instead of a bare 409 "bad request"; a channel
  archived because the bot was removed answers 409 with that reason. No job is created in either
  case. The admin console's channel routes (settings, secrets, instructions) answer the same
  pause with the same 503 wording and `code: "channel_membership_unverified"`, and an archived
  channel with 409 `code: "channel_archived"` and its reason — one shared mapping
  (`src/gateway/membership-refusal.ts`). → TEST-PLAN: HTTP run API conversations; Run API refusals
  while Slack membership is re-verified.
- Every refused Run API start records one `api_run_refused` audit event before a job exists:
  HTTP status, a redacted reason capped at 500 characters, registered channel/slug when resolved,
  the verified principal, and only a boolean for `conversationKey`. Request messages, files and
  caller attribution are excluded. Activity includes these refusals in its default admin events.
  Slack disconnect/reconnect admin actions use the same `platform_disconnect` / `platform_connect`
  events as other platforms, including the resulting status. → TEST-PLAN: PL-05-SLACK audit trail.
- HTTP run API (`POST /api/runs`) for automations: accepts message/file input, optional target
  Slack channel, per-run engine/model/effort/mode overrides, idempotency keys, status polling,
  stop, and completion webhooks. Requests overriding only engine, model or mode retain the
  thread effort pin; omitted, null and empty API effort values also inherit that pin. Channel-backed
  API runs post the full request in Slack and use the same visible progress/streaming path as interactive turns; headless API runs stay silent and
  finish through status/webhook. A job whose run was in flight at a daemon restart is marked
  `interrupted` and never run again (its external actions are unknown); a result that was already
  saved is still delivered and its webhook still fires. Every settled run
  publishes a cost: the engine's own dollar amount when it reports one, otherwise the usage
  ledger's priced estimate for that same run (Codex reports none), flagged `costEstimated` in the
  status response and the webhook — `null` only when nothing anywhere knows.
  A per-run `mode` holds at the permission prompt as well as in the tool settings: the run's
  resolved Auto/Admin and shell/write posture is signed into its gateway capability
  (`src/gateway/approval-posture.ts`), the gateway MCP server forwards the verified claim with
  every approval request, and a prompt is answered without a card only when BOTH the stored
  channel (Auto, or Admin with an admin author) and the run's posture would answer it. So
  `mode: "read"` or `"worker"` on an Auto or Admin channel gets an approval card for a Write or
  Bash prompt instead of the channel's automatic yes; the posture only narrows, never widens, and
  a token without the claim decides from the stored channel as before. Claude asks through the
  permission prompt; Codex enforces read mode with its own read-only sandbox. Remembered
  “Approve forever” and “Approve for this thread” grants also require the run to retain the
  channel's automatic-approval and shell/write capabilities. A Read run on a Worker channel,
  or a Read/Worker run on an Auto channel, asks again instead of reusing a wider grant. Ordinary
  turns keep reusing their remembered grants, including explicitly approved tools in Read channels.
  → TEST-PLAN: Automation; A run API mode holds at the permission prompt.
- **An API run behaves like an admin's message in its channel.** The run API key (like an admin
  session on `/api/runs`) is an admin credential. Every run acts as one fixed principal, `api`
  (`src/config/api-principal.js`): an admin of the target channel with no person behind it. The
  run gets what an admin's Slack message gets: the channel's mode, including Auto (tool prompts
  auto-approved) and, in an Admin channel, `--dangerously-skip-permissions` for a Full run. It also
  gets channel memory (search, read, save and the post-reply memory review), the channel's and
  organization's skills, MCP connections, channel secrets, and the gateway tools, including the
  admin ones. The surviving control-plane cards still need a human click. It gets no
  personal scope: Composio is the channel's shared `composio-agent` identity only, with no
  `composio-user` and nobody's personal secrets, skills or SSH keys. The `author` a
  request names is attribution only. An untrusted capability naming a real admin never borrows that
  admin's rank. Background work and schedules the run starts are owned by `api`, and their later
  runs rank the same way. `ask_questions` stays off because no person could answer it. A per-run
  `mode` override narrows tools only. The container, its mounts and the operator-home grant follow
  the channel's own mode, so an override never recreates the container. API runs join their
  thread's per-thread queue (Slack follow-ups get Steer / Queue / Cancel, and a Slack stop or steer
  stops the API run), and the returned `resumeCommand` enters the channel's container. The run
  API's own stop (`POST /api/runs/:id/stop`) ends the run on every engine: a turn's abort signal
  is the one stop contract, and a warm Claude session in the middle of a turn honours it by ending
  its process group, tool processes included, as a Slack stop does. Per-user
  API keys that act as a proven person are planned. → TEST-PLAN: HTTP run API channel parity.
- Codex JSONL progress: Codex `item.started` / `item.completed` events for MCP tool calls, shell
  commands, and final agent messages feed the same Slack status/log stream as Claude, so Codex
  turns no longer look silent while tools run. Gateway-owned MCP tools are pre-approved inside Codex
  because the gateway MCP server already enforces schedule/reminder/background/channel-admin policy.
  → TEST-PLAN: Engines; Modes & approvals.
- Provenance: each turn tells the agent who requested it and where (metadata, not an instruction), so
  it can address people correctly. Tool access stays the sender's (re-resolved per message).
- Slack split-view provenance: `app_context_changed` snapshots are held per workspace/user and
  injected only into that authorized user's ordinary DM prompt, so phrases such as “this channel”
  or “this thread” resolve to the Slack conversation visible beside the agent. Entity types and fields are
  allowlisted, bounded, short-lived, and never injected into channels, clean turns, stale events,
  or another user's request. → TEST-PLAN: Slack gateway.
- Real `@`-mentions: the agent just writes `@Display Name` in its reply and the daemon rewrites it to
  a real `<@UID>` Slack mention (a blue, notifying tag) — no id lookup at generation time, so it costs
  zero extra tokens. Backed by a cached workspace directory (`users.list`, name→id, 15-min TTL,
  warmed at connect; needs the `users:read` scope). Exact-match only (longest name wins), so unknown
  names, emails (`bob@x.com`), Slack's own `@here`/`@channel`, and text inside `` `inline code` `` are
  left alone, and an ambiguous name (two users, same display name) is never guessed. Works in `stream`
  mode too — a mention split across delta chunks is held whole via a small buffer. Applies to
  interactive replies plus scheduled-run and background-continuation posts. → TEST-PLAN: mention resolution.
- Ambiguous bare first names fail safe: if two members answer to the same first-name token — including
  a handle/first-name collision — `@FirstName` stays literal instead of notifying the wrong person;
  exact full names and unambiguous handles still resolve. → TEST-PLAN: mention resolution.
- `/status` (slash command only): a compact report of what a channel is working on — live background
  jobs, scheduled work, and warm/in-flight sessions. A plain "status" message deliberately goes to
  Claude (it summarizes the thread's actual work), not the canned report.
- In-thread commands (typed as normal messages): `/help` (a practical operating guide covering
  channel/DM addressing, 🤖 engagement, thread stopping/steering, files, personal Composio setup,
  the skill catalog, channel memory/rules, the automatic gateway skills, reminders/schedules,
  long-running background work, useful status checks, and the complete command reference),
  `/clear` (drop the thread's session — next
  message starts fresh), `/context` (the last turn's latest-request context + % of the harness-reported window),
  `/resume` (the copyable `cd "…" && claude --resume <id>` terminal command for this thread's
  session — kept out of reply footers; the same command is a tab in Slack Settings → **Resume
  Session** → modal (the 💻 buttons on older `/menu` cards and "🛑 Stopped." messages still open it).
  `/resume <command or session id>` runs the same trip in REVERSE: paste that line back and the
  thread adopts the existing local session, so a conversation started in a terminal on the gateway
  machine (or left behind by a cleared thread) continues in Slack. Accepts the full pasted command,
  the bare engine invocation, or a bare id, surviving Slack's `&amp;&amp;` escaping, smart quotes,
  and backticks. **Runtime-aware lookup:** a containerized thread's transcripts live in the
  channel's own HOME volume, so the id is looked for in the stores this channel can actually reach,
  cheapest first — the daemon's engine dirs (a legacy, pre-container session), the volume read
  straight off the host where it is traversable, and otherwise the channel's container itself,
  asked through the runtime's read-only `inspectState` (one `sh -c` that globs the layout and
  returns each match's mtime and opening records; nothing is copied out). Whichever store answers,
  the same rule decides. **Same-channel only:** the transcript's own recorded `cwd` — never the
  pasted `cd` — must be this channel's effective work dir, so a session from another channel's
  folder is refused with a pointer to the channel that owns it; an id already bound to another
  thread is refused too (one session, one thread). Unknown ids are refused rather than bound
  blindly — naming the harness the PASTED command named (a `claude --resume` line pasted into a
  Codex thread is not a missing "Codex session") and saying where the gateway looked — the
  thread is pinned to the harness that minted the id, the warm pool entry for the replaced session
  is evicted, and the adoption is audit-logged as `session_adopted`),
  `/pending` (alias `/followups`; the bare words `pending` / `my followups` work too, exact-match
  like `stop` — the caller's own live list of threads the AI is waiting on them for, formatted like
  the twice-daily digest; friendly "nothing pending" when empty),
  `/model` (the runtime wizard — one message that walks scope: *This channel* or *Just this thread*
  (buttons) → harness: *Claude*/*Codex* (buttons, plus *Use defaults* to clear the scope's
  overrides) → model (one button per model) → effort (one button per level) — every step is a flat
  list of buttons, no dropdowns, with the choice already in force marked ✓ and highlighted;
  each step persisting as it's clicked. Because a step persists on click, a mis-click is corrected
  in place rather than by re-running the command: steps 2–4 carry **← Back** to the step before
  them and the final card carries **Change again**, both repainting the SAME message (walking back
  writes nothing and undoes nothing — the re-pick overwrites what the wrong click stored, and the
  repainted step shows what is actually in force). Thread scope
  writes per-thread engine/model/effort overrides that beat the channel at run time; channel scope
  applies to the thread it was clicked in as well as to later ones — it drops that thread's own
  engine/model/effort overrides so nothing shadows the new channel values, and when the thread's
  live session belongs to the OTHER harness it pins the thread to the chosen one so the switch
  actually reaches it (the done card then says the thread restarts there with its earlier messages
  replayed). A thread already on the chosen harness, or one with no session yet, is left unpinned
  and keeps following the channel; Settings →
  Access & security chooses whether channel changes are admin-only (default) or available to every
  authorized channel user, while anyone approved may customize their DM; typed `@bot /model` is the command — no manifest slash command is
  registered (a thread-aware Bolt handler answers if one is ever added);
  the old `/engine` and `/effort` are retired and answer with a pointer), `/compact` (Claude-only),
  `/mode` (see below),
  `/delete` (org-admin only: wipe THIS thread — replies first, parent last — hard-scoped to the
  triggering channel+thread; the bot token deletes the bot's own messages, and when an optional
  Admin User Token (xoxp) is set in Settings → Slack credentials, everyone else's are deleted via a
  per-call token override too — workspace prefs permitting; anything Slack refuses is tallied in the audit log; completed deletion posts no summary
  (neither ephemeral nor regular), including partial deletion; refuses non-admin authors, mid-run threads, and top-level use; a deleted bot-owned root
  also drops the session like `/clear`), and `/update` (admin-only — git pull + install + restart, detached).
  → TEST-PLAN: In-thread commands.
- Stop an in-flight run four ways: Slack's **native Stop button** on the thread (the agent session's
  `processing` state, see *Slack Agent Sessions and the native Stop button*); a plain-text **stop
  word** (`stop`, `cancel`, `abort`, `halt`,
  `nevermind`, …) — bare in a DM, @mentioning the bot in a channel thread (the mention gate drops an
  un-mentioned channel message before the stop word is ever read); a **stop emoji reaction** (🛑 `octagonal_sign`, ❌ `x`,
  ✋ `raised_hand`, `no_entry`, …) on any message in the thread; or the **`/stop` slash command** —
  which Slack does **not** allow inside threads, so the button, words and reactions are the in-thread path. All post
  "🛑 Stopped." with a resume command. Codex's native thread ID is persisted when the CLI
  announces it, before the first turn completes, so an interrupted first turn never offers the
  gateway's provisional UUID as a resume ID. The early notification uses the same clear-generation
  guard as final session persistence, including fallback sessions. The command names the harness **the stopped thread was
  running on** — resolved per stopped thread (per-thread override → the engine that minted the
  thread's live session → the channel's engine → the gateway default), because a session id is
  engine-specific and a card built from the gateway default alone hands a Claude session a Codex
  resume line. → TEST-PLAN: In-thread commands.
- **A stopped run stops answering**, on either engine: "🛑 Stopped." is the last thing the thread
  receives. Answer text still queued behind Slack's rate limiter is dropped rather than flushed by
  the stop path (which used to create the answer message itself, lazily, and post the whole buffered
  reply beneath the stop card), and the stop flag is re-read immediately before every delivery call
  — the streamed finalize and the chunked fallback — so a stop landing during usage bookkeeping
  still wins. Text that had already reached Slack stays, closed with a
  `🛑 _Stopped — partial answer._` marker so a cut-off stream is never read as a finished answer.
  → TEST-PLAN: In-thread commands.
- Stopped-request replay: if a user stops a turn after the Slack thread already had a live session,
  the gateway stores only that stopped user request and prepends it once to the next turn in the same
  thread. This fills the missing request after a killed Codex turn while leaving first-message stops
  alone (the next turn can rely on Slack thread context). → TEST-PLAN: In-thread commands.
- Busy-thread messages **queue automatically**: sending another task while a thread is running
  accepts it durably and runs it FIFO when preceding work finishes, without a button click.
  A temporary card confirms no action is needed and offers, in order, a green **Added to queue** button,
  **Steer Conversation** and a red **Cancel Request** while that message waits. **Added to
  queue** dismisses only the card; the accepted message keeps its queue position and durable
  recovery record and runs automatically once. Ignoring the card has the same execution behavior.
  Steer moves the selected waiting message next and interrupts its original same-author active
  run (warm Claude in-protocol; cold Claude/Codex via abort). A newer or different author's run
  is left untouched, with Cancel still available. Cancel removes only that waiting message,
  leaving active work and other waiters intact. Controls retire on pickup and remain usable for
  waits longer than ten minutes; stale, repeated and foreign clicks cannot change started work.
  Accepted messages and explicit steering order survive restarts; cancelled messages never replay.
  The gateway keeps up to 10,000 terminal Slack message receipts for seven days. A redelivery
  that matches a receipt, including after a restart, cannot start another turn. Old pending
  Steer/Queue/Cancel cards remain resolvable after an upgrade. `/next <task>` remains an alias for
  queuing. Admin API and selected private browser links use the same waiting-turn controls.
  → TEST-PLAN: In-thread commands; `test/busy-thread-choice.test.js`, `test/util.test.js`,
  `test/recovery-queue.test.js`.
- Mention-by-reaction: react with a configured emoji (default 🤖 `robot_face`) on a message to treat
  it as an `@bot` mention. Scoped to the bot's own surface (a DM, a top-level message — a thread's
  root starts the conversation even after it has replies, so it never needs thread ownership — a
  reply in a thread with an existing gateway session, or a sessionless thread this gateway bot has posted in —
  its own reminder/daemon root, or a reply such as a `/model` or `/help` answer, which never mint a
  session) so those threads can be engaged immediately without hijacking another agent's thread. On
  first engagement, the bounded Slack replay includes the bot-authored root reminder and preceding
  replies before the reacted request. The reactor becomes the author (their authz + tokens apply).
  → TEST-PLAN: Slack gateway.
- Answer-on-join: when a tag pulls the bot into a channel (Slack's "mention a bot that isn't here →
  invite it" flow), the message that triggered the invite predates membership and never arrives as an
  event. On join the bot scans the channel's recent history (15-min window) for that pending `@bot`
  mention and replies to it in-thread — one reply, the most recent mention, skipped if it already owns
  that thread so a leave/re-join can't resurface an old tag. → TEST-PLAN: Slack gateway.
- Background jobs with auto-continue: the `run_in_background` gateway MCP tool hands a long shell
  command to the daemon (which outlives the one-shot `claude -p` subprocess); on completion the
  daemon re-injects a turn into the same thread (same session resumes with full context) and posts
  the continuation — no lost work, no "I'll continue automatically" dead-ends. → TEST-PLAN: Automation.
- Background jobs survive a daemon restart: each job is persisted in SQLite's `bg_jobs` table; on boot
  a still-running job is watched to completion, and one that exited while the daemon was down gets a
  forced "interrupted by restart" continuation — a thread never silently stalls.
- **Container-only runtime settings.** Settings expose the CLI, image, idle/container limits,
  resource caps and optional Full-access home mount. There is no host runtime switch or Claude
  subscription-token field. Boundary validation rejects invalid CLI argument values before save.
  → TEST-PLAN: Container runtime and Release readiness remediation.
- Interactive turns survive a daemon restart (auto re-run): cold Claude/Codex engine subprocesses and
  warm Claude sessions run in process groups so their MCP children can be killed as a unit; controlled
  daemon restart/stop terminates those groups, preserves the `active_runs` row, and lets the next boot
  replay the interrupted Slack turn. Each running turn is recorded in the `active_runs` table (written
  at start, deleted on normal completion/error/stop); any row still present at boot was interrupted.
  On startup the daemon snapshots those rows before Slack reconnects, then auto re-runs each: posts a
  "🔁 interrupted by a restart — picking it back up" note, resumes the same thread/session when possible,
  and re-runs the exact original prompt as the original author. The recovered turn immediately reuses
  the normal native progress controller, so its temporary shimmer, persistent toolbox, heartbeats,
  tool events, and answer deltas stay visible instead of going silent until final delivery.
  → TEST-PLAN: Automation (restart recovery of interrupted turns).
- Restart recovery joins the same per-thread FIFO as live Slack work and advertises the progress-report
  capability consistently; a changed warm-session fingerprint drains the current promise chain
  before replacing its process, so recovery and a newly arrived turn cannot terminate one another.
- Safe manual restart keeps Slack online while it checks engine turns, background jobs/agents, API
  runs, and update transactions, then rechecks every 30 seconds for up to five minutes. It starts
  shutdown only after work is idle and cancels with an in-thread explanation if work remains.
  Shutdown then performs its existing bounded drain and sweeps every tracked cold and warm process
  group (with a final hard-kill fallback). Completed rows are cleared before exit while genuinely
  interrupted rows remain recoverable on boot. → TEST-PLAN: Automation.
- Recurring cron weekday fields accept both `0` and `7` for Sunday, including lists, ranges and
  steps. Steps apply before Sunday normalization; matching and next-run previews agree.
- Both `list_schedules` forms show the next nominal due time in the gateway timezone. Detail
  responses add derived `nextRun` (UTC ISO) and `nextRunLocal` (zone-labelled display) fields;
  cron previews are recalculated at read time without rewriting the stored expression or state.
  Disabled or unresolvable schedules have null previews. One-time and interval schedules use
  their saved due time, including overdue times; previews do not guarantee delivery or admission.
- One-time ("run at") schedules: `create_schedule` accepts `in_minutes`/`run_at` to fire once and
  auto-delete (e.g. "remind this channel in 2h") alongside recurring cron; recurring crons are held
  to a minimum interval (default 60 min) with per-channel + concurrency caps.
- Scheduler startup immediately checks the durable cursor, including cron minutes missed during
  restart recovery. Catch-up is bounded to the five most recent minutes and never predates a
  schedule's creation, re-enable, or cron edit. Durable epoch-minute claims prevent replay after
  restart, including repeated local clock labels at a daylight-saving fold. A queued task can
  start safely after restart; an interrupted engine execution is paused for reconciliation, and a
  saved result retries delivery without rerunning tools. Reminder claims precede posting: a crash
  at that external delivery boundary can lose a reminder but cannot automatically duplicate it.
  Short transport outages defer unclaimed recurring work within the same five-minute window.
  → TEST-PLAN: Scheduling restart durability.
- Schedule times are the GATEWAY's local zone, and they say so. Crons are matched against the
  daemon's own clock, so every container receives the daemon's IANA zone as `TZ` (at create and on
  every exec) instead of the image's `Etc/UTC` — `date` and both engines read the same wall time as
  the scheduler. The tool replies name the zone rather than relying on that: a one-time schedule is
  confirmed as "2026-09-08 09:15 Europe/Bucharest (06:15 UTC)", a recurring one adds its resolved
  next fire time, `list_schedules` repeats the zone, and the bundled reminder guidance tells the
  agent to quote it back instead of converting. → TEST-PLAN: Scheduling & reminders.
- Recurring task schedules can opt into `delivery:"daily-thread"`: the first run of each
  server-local day creates one top-level “Running” anchor and every result that day lands beneath
  it. The durable anchor survives daemon restarts, the next day starts a new thread, and agent
  sessions remain fresh per run — the session key is minted per fire and never derived from the
  reused anchor, so grouping the day's results never joins them into one conversation. Existing
  schedules retain standard per-run announcements. → TEST-PLAN: Scheduling & reminders.
- Scheduled tasks can use `interval_days` for a fixed 24-hour-day cadence (including exactly
  14 days), and `delivery:"dm-on-match"` with a required `match_prefix` for quiet monitoring.
  The scheduler posts no start or routine result; only a result beginning with the prefix is
  sent as a DM to the creator, then the schedule stops. The prefix is matched on the engine's own
  answer (`answerContent`), not on gateway notes put in front of it: a correct `FOUND:` after a
  license or harness fallback (or a model/retry note) is still a finding, and its DM keeps the note.
  Failed runs remain in schedule status and events. The next interval
  advances from the planned due time, skipping missed periods rather than replaying checks.
  → TEST-PLAN: Scheduling & reminders.
- Native `/loop` in a thread: Claude Code's own loop skill paces itself with `ScheduleWakeup` /
  `CronCreate`, both of which are session-local (the harness documents its cron store as "gone when
  Claude exits") and therefore inert in a headless turn. The daemon reads the pacing call out of the
  engine stream and adopts it: the loop is re-armed as a thread-bound row in the schedule store, and
  the tick RESUMES that thread's session and replies in-thread, so iterations accumulate context the
  way they do in a terminal instead of restarting blind. Being the only schedule that runs on a real
  thread key, a tick joins the same per-thread FIFO as live Slack work (the guard restart recovery
  already needed), so a tick and a human message can never resume one session at once. Self-paced (`ScheduleWakeup` → one-time row
  the next tick re-arms) and fixed-interval (`CronCreate` → recurring row) are both supported; the
  cadence floor is 1 min rather than the unattended-cron minimum, because a loop is bounded by a
  tick budget (24) instead. Every arm, refusal, and budget stop is announced in the thread, `stop`
  in the thread cancels the pending tick as well as the running turn, and a re-arm replaces the
  pending tick rather than stacking a second one. Native stop acknowledgements and thread/channel
  Stop notices report the actual number of pending loop ticks removed per affected thread.
  Thread-scoped stops preserve other threads' loops; all loop stops preserve ordinary reminders.
  Each engine attempt receives the
  current thread's durable pending count so a session-local tool's zero does not imply the
  gateway tick already ran or disappeared. A counted short repeat ("check every minute, stop after
  three checks") is routed to this loop by every surface an engine acts on — the managed hard rule,
  the `create_schedule` description, the `gateway-usage` routing table, `loops.md` and
  `reminders.md` — and a series of one-time `in_minutes` schedules is named as never acceptable. A
  harness without pacing tools (Codex) says so and only OFFERS `create_schedule`, naming its
  differences (fresh context-less session per fire, the channel's default engine, the 60-minute
  recurring floor), and creates it only after the user accepts; the `gateway-usage` routing row
  itself names all three differences, so a reply that reads only the skill entry still states the
  engine change. → TEST-PLAN: Automation.
- Reminder schedules (`kind:"reminder"`): post a SINGLE message (no Claude run, no token cost) rather
  than running a session. With `ack:true` the reminder requires a ✅ — if nobody reacts within
  `ack_escalate_minutes` (default 120) the bot posts a 2nd notice, then after `ack_dm_minutes`
  (default 60) more it DMs the schedule's creator and closes the chain; a ✅ at any time resolves it.
  Each window starts when the preceding post returns a message ID. The scheduler checks deadlines
  between its minute scans, including pending deadlines recovered from SQLite after a restart. The renderer
  owns the "⏰ *Reminder:*" label: one leading "Reminder:" the author already wrote is stripped from
  the posted message, the 2nd notice and the DM, so the line never stutters.
  The scheduler keeps a failed second notice or creator DM pending and retries after one minute. Repeated failures back off to hourly.
  Slack retries reuse the same stored client message ID for that escalation stage.
  A returned message ID confirms delivery before it advances or closes the escalation.
- Slack thread completion: no-response nudges, scheduled follow-up digests and on-demand
  pending reports check current reactions before delivery. A `white_check_mark` (✅) on the
  root or latest reply suppresses the thread for all recipients; 👍 does not. Root checks remain
  effective after newer replies. Reply checks apply while that reply is latest. Long threads are
  paginated; unreadable reaction state defers notifications until a later attempt. On-demand
  pending reports and scheduled digests retain successfully verified threads when other checks
  fail, and state how many threads could not be checked. Verification visits oldest threads first,
  displays up to 25 verified open threads and checks at most 50 candidates, three at a time, with
  a five-second verification budget and at most two pages per thread per attempt. Budget-limited
  requests continue through the backlog on retry; long-thread inspections resume completed pages
  for up to 14 days (bounded in-memory cache, cleared on restart). Unchecked threads remain
  eligible for later requests; no pending claim or dismissal is made for them. Permalinks have
  a separate five-second lookup budget and fall back to channel labels. Slack follow-up reads fail
  promptly on rate limits, honor Retry-After across reports, and do not use the normal long retry
  queue; delivery continues through the normal connector.
- Personal no-response nudge: each user chooses whether the bot posts one gentle reminder addressed
  to them when their last agent reply has gone quiet past a window (default 24h). The live user
  preference follows them across channels and DMs and is self-service in Slack App Home; admins can
  also edit it in Users. Strictly single-thread; never scans other channels. An org-level default
  (Settings → Schedules & nudges, `defaultNudges`) is captured for newly seen users, and an "Apply
  to all existing users" button intentionally replaces every existing personal choice.
- "AI is waiting on you" digests: the bot passively observes the channels it's in (every message,
  mention or not) and tracks, per thread, who took part and who spoke last. It reminds about **one
  thing only** — threads where the **AI is waiting for your decision**: a genuine AI thread (the bot
  was @mentioned or posted) in which the **bot spoke last**, so the ball is now in a human
  participant's court. It deliberately does NOT nudge you about human-to-human replies you owe; if you
  replied last, the AI isn't waiting on you. Twice a day (08:00 & 14:00 Europe/Bucharest by default)
  it DMs each approved user those threads, each line a permalink. Missed slots **catch up**: each
  slot records a durable per-day "fired" marker in SQLite (`_meta`), and on every minute tick any
  slot whose time has passed today but hasn't fired yet fires late (a Mac asleep at 08:00 that wakes
  at 09:30 gets the 08:00 digest at 09:30; several missed slots collapse into ONE catch-up DM). The
  durable marker also means a daemon restart never double-sends a slot that already fired, and a
  slot due while Slack is disconnected retries until it can send. Replying in a thread clears it
  automatically (the bot is no longer the last author); React ✅ on a source thread to dismiss that
  thread manually, or react on the scheduled DM digest to dismiss **every source thread visibly
  listed in that exact digest**. Digest snapshots persist in SQLite across restarts and expire after
  14 days; overflow entries hidden behind “…and N more” stay pending. Removing the digest reaction
  reopens only dismissals still owned by it, so a newer direct source-thread dismissal survives.
  Any fresh source activity re-opens that thread. Silent when you have nothing pending. Scope-limited
  to channels the bot is a member of and already manages; it never sees private DMs/threads it isn't
  part of. Settings: enable, hours, timezone, done-emoji. The same report is available ON DEMAND: type `pending` or
  `my followups` (or `/pending`, alias `/followups`) in any thread or DM and the bot replies with
  the caller's own live list — same digest formatting + permalinks (a shared formatter, not a
  copy), with a friendly "nothing pending" note when the list is empty. The bare words are
  exact-match only (like `stop`), so "pending review my PR" is still a normal prompt.
  → TEST-PLAN: Scheduling & reminders; In-thread commands.
- Slack **Lists** (the native table/tracker): the gateway control MCP exposes `slack_list_create`,
  `slack_list_add_item`, `slack_list_update_item`, `slack_list_items`, and `slack_list_info` — the bot
  can spin up a tasklist (default **Name** + **Status** New/In progress/Done, or `todo_mode`/custom
  columns) and read/add/update rows. Composio has no Lists coverage, so these call the Slack Web API
  (`slackLists.*`) directly with the workspace bot token (needs `lists:read`/`lists:write`); text cells
  are wrapped as rich text and select values accept the option label. To-do lists support Assignee
  (`todo_assignee` → user IDs), Due Date (`todo_due_date` → ISO dates), and Completed
  (`todo_completed` → boolean) on add/update; empty arrays clear assignees/dates and false reopens
  completed items. Readback preserves these values. Message columns accept source
  permalinks as native clickable references, attachment columns accept existing Slack file IDs, and
  link columns accept URLs or labeled link objects; reads retain their URLs and file IDs. Slack
  `<url>` / `<url|label>` link markup in a link or message value is stored as the bare URL (a label
  that is more than the URL becomes the link's display name), whatever the engine passes. Empty arrays
  clear these typed fields. `list_id` accepts a raw F-id or a
  pasted List URL. A newly created standalone List is immediately granted write access to the current
  conversation, so members can see and edit it; sharing failure is reported instead of returning an
  invisible tracker. Available to any allowed user (no admin gate). → TEST-PLAN: Slack Lists.
- Native Slack **data tables**: `slack_post_table` (gateway control MCP) posts a Block Kit
  `data_table` into the current channel + thread using the workspace bot token and existing
  `chat:write` scope. Standalone read-only datasets render with a native header row, pagination,
  sorting, and filtering. Supports 1–20 columns and 1–200 data
  rows with exact rectangular-shape validation, numeric cells kept as `raw_number` for numeric
  sorting, an accessible row-header column, and Slack's 20,000-character aggregate cell limit
  (readable text; markup and link URLs do not count). **Rich cells**: a string carrying lightweight
  Markdown — `[label](url)`, a bare https URL, `**bold**`, `` `code` ``, `~~strike~~` — becomes a
  `rich_text` cell with real links and styling (a raw `<@U…>` in a string stays text, as in a
  reply); an explicit object cell `{text, url}` / `{text, bold|italic|strike|code}` does the
  same, `{user}` is the one way cell data pings someone, and
  `{button: {label, url}}` becomes an `action_cell` **row button** (unique `cg_table_row_<r>_<c>`
  action ids, acknowledged by the ack-only handler) that opens a public https URL. Header cells
  stay plain text (markers stripped) because Slack refuses rich text there; URLs are validated as
  absolute http(s) and user ids as Slack ids before the call.
  Empty text cells display as an em dash. The top-level message always has supplied or generated
  notification/accessibility fallback text. Channel/thread ids come only from trusted gateway
  context; the tool cannot redirect a table. The injected `gateway-usage` skill distinguishes a
  small explanatory GFM table embedded in the streamed answer from a sortable/filterable native
  dataset, retaining CSV/TSV snippets for big/wide exports and Slack Lists for editable trackers.
  Incoming pasted `table` and `data_table` blocks are also normalized from both message blocks and
  attachment blocks into exact JSON rows for the active turn, current-channel history/thread tools,
  and fresh-session thread replay. Numeric values stay numeric; rich-text cells retain readable
  links, mentions, emoji, lists, and line boundaries. A table-only message counts as content (while
  the normal channel mention gate still applies). No extra Slack scope is needed. Any allowed user.
  → TEST-PLAN: Native Slack data tables.
- Slack **file snippets** for big/wide tables and generated text: `slack_upload_snippet` (gateway
  control MCP) uploads `content` (CSV/TSV/markdown/code) as a FILE into the current channel + thread,
  so a CSV/TSV renders as a **scrollable spreadsheet grid** — the right shape for a large read-only
  table/export vs. a cramped message code block or a 100-row Slack List. Daemon-side via the
  workspace bot token (`files:write`) using Slack's external-upload flow
  (`files.getUploadURLExternal` → POST bytes → `files.completeUploadExternal`), so it needs no
  Bash/network in the channel; hard-scoped to the current channel. The filename extension drives
  rendering (`.csv`/`.tsv` = grid; text/code = plain snippet). Any allowed user.
  → TEST-PLAN: Slack file snippets.
- **Agent file sharing into the thread**: `slack_share_file path:<relative> [comment]` (gateway
  control MCP) posts an EXISTING file from the channel's working folder into the current thread as
  a real Slack file, any type (PDF, DOCX, XLSX, PPTX, ZIP, images, HTML), up to 25 MB — the
  agent-side twin of the file explorer's Share button. The daemon opens the file with
  `openConfinedFile` (lexical + realpath confinement, `O_NOFOLLOW`, descriptor re-proved through
  `/proc/self/fd`) and uploads from that proven descriptor, never a reopened path, so neither the
  mounted operator home nor a symlink out of the folder can be shared. Posts as the bot with the
  bot token, so no Composio account is chosen and no "which account?" question arises; a scheduled
  run posts top-level. Audited as `channel_file_shared` with `via: "agent"`. Any allowed user, like
  the explorer's Share button. The `gateway-usage` skill (rule 3, the capability map,
  `writing-replies.md`, `sharing-files.md`) routes "send it", "attach the PDF", "trimite fișierul"
  here, keeps Composio Slack uploads for OTHER channels/DMs, and `slack_upload_snippet` for text
  the agent generates. → TEST-PLAN: Agent file sharing into the thread.
- Native Slack **charts**: `slack_post_chart` (gateway control MCP) posts Block Kit
  `data_visualization` blocks into the current channel + thread using the workspace bot token and
  existing `chat:write` scope. Supports line/bar/area charts (1–12 series, 1–20 shared category
  points each; negative values allowed) and pie charts (1–12 positive segments), with Slack-length,
  uniqueness, and same-category validation before the API call. The top-level message always carries
  supplied or auto-generated plain-text fallback content for notifications/accessibility. No public
  image URL, renderer, extra dependency, Composio connection, or channel-side network is needed;
  channel/thread ids come only from trusted gateway context. The injected `gateway-usage` skill
  routes chart requests to the tool and tells the AI not to truncate silently or duplicate the chart
  in its prose. Any allowed user. → TEST-PLAN: Native Slack charts.
- **Composed replies** — `slack_compose_reply` (gateway control MCP, `src/slack/reply-blocks.js`)
  attaches native Block Kit to the agent's FINAL answer so one message carries the takeaway and
  its visuals: 1–12 ordered `sections` of type `text` (Markdown → mrkdwn section), `chart` (the
  same fields and validation as `slack_post_chart`), `table` (the same as `slack_post_table`, rich
  cells included), `collapsible` (a `container` block, collapsible, collapsed by default — sources,
  validation detail), `card` (title, subtitle, body, subtext, public hero image, up to three link
  buttons), `links` (an actions row of up to five link buttons) and `divider`; at most 40 blocks.
  The MCP handler validates and acknowledges only (it tells the model which section broke which
  Slack limit); the daemon observes the tool call in the engine's own stream — Claude's
  `tool_use` block in `engines/stream.js`, Codex's `mcp_tool_call` item in `engines/codex.js`, the
  same posture as `report_progress` — normalizes it into a `reply_blocks` event, and the Slack
  progress writer appends the latest snapshot on `chat.stopStream` under the streamed answer text
  and above the stats footer (a later call replaces the earlier one; no tool row is drawn for it).
  With an overflowing answer the blocks ride the last follow-up with the footer; the classic
  fallback carries them on the answer message. **Tiered terminal recovery**: Slack rejects a whole
  `stopStream` for one bad block, so an `invalid_blocks` answer is retried with progressively
  fewer, one suspect at a time — image previews (the known failure), then the composed blocks,
  then the feedback controls, then with no blocks — each retry sending blocks only (never the
  terminal Markdown the SDK already retains), so no visual can ever discard the answer or its
  stats footer. Card copy is converted and defanged like reply text, so an injected `<!channel>`
  never fires. Buttons take public https URLs only (`cg_reply_link_<n>` ids, ack-only). The tool
  is offered only to runs with a live Slack progress writer (the same `progressReport` gate as
  `report_progress`), so a scheduled, background or clean run is never told its blocks will
  render. The `gateway-usage` skill documents
  it in `references/composed-replies.md` with a row in the capability map and pointers from the
  chart and table references. Slack only: other surfaces ignore the event. Any allowed user.
  → TEST-PLAN: Composed replies.
- Slack **reads & search**:
  - **This channel (bot token, no login):** `slack_channel_history` / `slack_thread_replies` read the
    current channel / a thread via the bot token, **hard-scoped to the current channel id** — safe
    because the requester is already a member here (and so is the bot), so it exposes nothing they
    couldn't scroll to. Can't wander to other channels. → TEST-PLAN: Slack reads.
  - **Cross-channel / workspace search:** done via the **Slack toolkit inside Composio**
    using the explicitly selected identity: `mcp__composio-user__*` for the active author's account
    or `mcp__composio-agent__*` for the agent's own account. Slack enforces the selected account's
    visibility. There is **no** separate hosted Slack MCP and no per-user `connect_slack` OAuth.

## Qwen harnesses (opt-in, Claude Code CLI against an Anthropic-compatible provider)

- A **provider table** (`src/engines/qwen.js`), one opt-in engine generated per entry: **`qwen` —
  "Qwen (Claude Code)"** (QwenCloud's Token Plan / pay-as-you-go endpoint) and **`qwen-eu` — "Qwen
  EU (Claude Code)"** (Alibaba Cloud Model Studio's EU/Frankfurt region, whose catalog also carries
  the Kimi, GLM and DeepSeek families). Each is the same `claude` binary the
  image already ships, pointed at that provider's Anthropic-compatible endpoint. It therefore keeps the
  CLI's whole feature set — stream-json progress, the tool loop, Slack approval cards
  (`--permission-prompt-tool`), `--mcp-config` connectors, `CLAUDE.md`, `.claude/skills`, plugin
  dirs, cold session resume — while everything the PROVIDER owns is its own.
- **Opt-in, never implicit.** Unlike every other harness, a missing `engineEnabled` entry means
  OFF: pulling this release does not add a harness to any picker, and the "never lock every
  harness out" rescue restores the default harnesses only. Settings → Engine & runtime → *Harnesses
  the gateway may use* turns it on; it then appears in the admin engine selectors, the Slack
  channel Settings → *Engine & model* tab, and the `/model` wizard, and `qwen` works as a
  per-thread engine directive. Turning it off removes it from all of them.
- **A card per provider, a credential per provider.** Settings renders one card per table entry
  (rendered from `/api/settings` `qwenProviders`, never a hand-written copy of the table), each
  holding that provider's own API key (write-only: `has*`/`last4` on listings, the value only
  through the audited `POST /api/secrets/reveal`), its own endpoint and its own default model.
  Saving one provider never touches another's. `ANTHROPIC_*` stays a reserved prefix for
  per-channel secrets, so a conversation can never redirect its own provider.
- **A provider whose endpoint is account-specific ships none.** The EU entry's endpoint is
  per-workspace (`https://ws-<workspace>.eu-central-1.maas.aliyuncs.com/apps/anthropic`), so no
  default is shipped: the harness stays unconfigured — failing closed with both missing halves
  named in one message — until the operator pastes their own.
- **The Anthropic credential never leaves with it.** A Qwen spawn drops the whole Anthropic family
  — an inherited `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_BASE_URL` and the relayed
  `CLAUDE_CODE_OAUTH_TOKEN` — before applying the provider's own values last. With no key
  configured, or a rejected one, the turn fails closed naming the remedy; it never falls back to
  the operator's Anthropic account, and its errors say "Qwen", not "Claude".
- **Live model catalog.** The Anthropic-compatible path serves no `/v1/models`, so the discovery
  hook reads the account's own list from the sibling `/compatible-mode/v1/models` endpoint derived
  from the configured base URL, filtered to text/tool models (the image, video, audio and realtime
  families cannot hold a conversation, and neither can the single-purpose translation and OCR
  models, so all are excluded). Each provider discovers its OWN account, so the two harnesses offer
  different catalogs. Settings and `/model` therefore offer what the account can actually call, and
  a model the provider adds needs no release. A shipped fallback list per provider covers a fresh
  install or an unreadable account, and the Settings card says which one is in use.
- **No invented cost.** Claude Code prices every turn with Anthropic's table, which is fiction for
  QwenCloud tokens, so the adapter drops that figure at the boundary and the harness declares no
  rate of its own: Qwen turns are recorded with real tokens and NO dollar amount (never Codex's
  configured rate either).
- **Outside the failover graph, both directions.** A Qwen limit must not spend the Anthropic quota,
  and a Claude limit must not spend a QwenCloud balance. Cold runs only — a warm process holds the
  environment it launched with, and the pool key carries no engine, so a rotated provider key or a
  mid-thread harness switch could otherwise be served by a stale credential.
- One **Cloud MCP** selection serves Claude and every provider harness (same CLI, same file
  transport, same catalog), so switching a channel's harness between them never silently drops its
  connectors.
- **An id that is a prefix of another still selects the harness the user named.** Engine ids are
  matched longest-first, so `qwen-eu do X` in a thread pins the EU harness rather than matching
  `qwen` and leaving `eu` in the prompt.
  → TEST-PLAN: Qwen harnesses.

## Engines (Claude + Codex)
- Two CLI engines: **Claude** (default — warm sessions, exact cost, skills, `/compact`) and **Codex**
  (OpenAI Codex CLI — one-shot per message, MCP via `-c` overrides + an HTTP bridge). Selection
  precedence is **per-thread directive → per-channel → global default** — but an EXISTING thread
  sticks to the engine that minted its session: changing the channel/global harness only affects
  new threads; live conversations keep resuming on their own engine. A successful automatic
  cross-engine failover makes the answering engine the thread's live session, so its next turn
  resumes there even after the failed engine's cooldown ends. Older fallback-only sessions are
  adopted on their next unpinned turn. The exception is a harness turned
  OFF in Settings: those threads move to an enabled engine. A row minted for a brand-new thread
  whose turn then dies BEFORE its engine starts (a pre-spawn credential gate, a runtime that cannot
  come up) is dropped with that turn, so the next message is a first turn again on the channel's
  current harness instead of "continuing on" one that never produced a session. → TEST-PLAN: Engines.
- Per-thread engine directive: a message starting with `claude` or `codex` (e.g. "@bot codex build
  the feature") switches that thread's engine; it sticks until changed (persisted per channel).
  Direct file attachments and files recovered from an earlier thread message do not suppress the
  directive: the selected engine receives the remaining request and the files. A bare engine word
  with a file processes that file. Anchored engine names and early explicit switch phrases share
  parsing and selection across Slack, Teams and Google Chat; incidental mentions remain task text.
  Synthetic fork tasks, native compaction and Slack model shortcuts keep their own selection.
  The `/model` wizard's "just this thread" scope sets the same override (plus per-thread model +
  effort), and its "this channel" scope sets it too when clicked inside a thread whose live session
  belongs to the other harness — "this channel" includes the thread you are standing in. An
  explicit switch — directive, either wizard scope, or per-run API override — is
  the ONLY thing that moves an existing thread to the other engine: it drops thread model/effort
  overrides that don't belong to the new engine, starts a fresh session (the new engine can't
  resume the old one's conversation), and replays the Slack thread context into it so the new
  engine continues the conversation instead of starting blind.
- Slack `@agent /fork <new message>` branches a completed Claude or Codex container session using
  the engine's native fork command. The bot posts a compact top-level `↪️ {User} Fork: {new message}` root.
  The child's native Slack session title is the same label in the form Slack accepts
  (`↪️ {User} Fork - {new message}`: `:` becomes ` - `, other punctuation outside `. , - ( )` is
  removed), because Slack refuses session titles carrying `:` and most other ASCII punctuation;
  the Activity/Home label keeps the original text.
  Its first thread reply is `↪️ Fork of this thread` with the source link and any engine-handoff
  note. Both posts disable link/media previews; the request is not duplicated in a reply.
  It links back from the source and runs the request in the
  forked session. The source session keeps its ID and history; the new Slack `thread_ts` maps to
  the engine's distinct child ID. Engine, model, effort and clean-mode pins carry into the branch.
  `@agent /fork :model-shortcut <new message>` selects a configured model for the child and
  clears its inherited effort pin, leaving the source unchanged. Like an ordinary shortcut it is
  open to everyone who may talk in the conversation. A shortcut for a different engine starts a fresh session
  in the linked child thread and replays the source's Slack messages through the existing bounded
  context handoff. It does not transfer the old engine's native transcript/tool state. The fork
  command and later source requests are excluded; queued cross-engine forks include bot replies completed while waiting; unavailable Slack history is refused before
  creating the child. Clean threads stay bare without history replay. Dedicated channel Codex
  logins stay on Codex. Unknown, disabled or invalid targets and missing request text are refused
  before a child thread is posted.
  A running source queues the fork automatically, acknowledges it explicitly, and starts it after preceding work finishes. Stop cancels queued forks. Admission and session state are rechecked at promotion; queued forks survive restart through active-run recovery. Sudo/source-host sessions remain refused.
- Gateway-wide **default effort** beside each harness's default model (Settings → Agent defaults →
  Engine & runtime, including each Qwen provider card). Choices follow the selected model's
  supported effort levels; saves validate the model/effort pair atomically. Per-request, thread
  and channel/DM-template effort overrides take precedence. Inherited fresh and resumed turns use
  the harness default; blank preserves the CLI default. Failover uses the destination harness's
  own default effort, and model retries recheck compatibility before passing an effort flag.
- Gateway-wide **default model** per engine (Settings → Engine & runtime, validated like `/model`):
  when a thread/channel/DM-template sets no model, the run gets the gateway default as an explicit
  `--model`/`-m` — so the admin's interactive terminal `/model` choice (written to
  `~/.claude/settings.json`) never leaks into gateway runs. Blank = the CLI's own default.
  Precedence: thread/channel/per-request override → gateway default (per engine) → CLI default;
  Codex-fallback turns use the Codex default. All admin-UI model fields (the two Settings defaults,
  the channel Runtime card, channel/DM config editors) are **dropdowns** with the same curated
  options as the `/model` wizard, switching with the selected/inherited engine; a hand-edited
  non-curated id (e.g. a dated full id in settings.json) survives as an extra option so Save
  round-trips it, while an other-engine leftover is dropped. The Claude list includes Fable 5.2 as
  `claude-fable-5-2`; Fable is not offered as a GPT/Codex model. Settings also provides a confirmed,
  admin-only reset that clears every channel's engine/model/effort overrides so new threads inherit
  these gateway defaults again (effort resets with the other two because the `/model` wizard sets
  all three in one pass); DMs, existing thread-owned sessions, access, tools, and tokens are
  untouched. The confirmation asks for the scope, because channel meta only decides what
  a NEW thread inherits: **Channels only** (the default) leaves every hand-pinned thread on its own
  harness/model, while **Channels + threads** additionally deletes the per-thread `engine`, `model`
  and `effort` pins (`/model` → "just this thread", a `claude`/`codex` directive) for those same
  channels and reports how many were cleared. Per-thread `clean` and `sudo` postures and DM threads
  are out of scope for both. → TEST-PLAN: Engines.
 - A channel-default model that the provider explicitly rejects before generation
   retries once with that harness's distinct gateway-default model — Codex (`invalid_request_error`) and Claude (`model_not_found`) alike. The runner must prove there was no output
   or tool attempt; generic failures and partially executed turns are never replayed. Slack status,
   the reply note/footer, and the audit event identify the default that actually ran. If the default
   also fails, the original model error remains authoritative. An explicit thread or per-run model
   pin keeps the provider's error and manual-switch hint instead of substituting another model.
   → TEST-PLAN: Engines.
 - **The substitution is always visible in the thread.** The note is announced to the delivery
   layer (`answer_note`) before the retry spawns, so it leads the STREAMED answer a reader actually
   sees — a note only prepended to the finished reply text reaches surfaces that render that text,
   never a natively streamed Slack message. Both retry paths announce it (the channel's own harness
   and the cross-engine fallback's own model), it is delivered exactly once whichever way the
   answer arrives, and a note that could no longer lead the answer becomes a durable task-card row
   instead of being dropped. → TEST-PLAN: Engines.
 - **A refused model reads as a setting to fix, never as raw JSON.** Codex reports some provider
   refusals by handing back the whole HTTP response body as its error message; the runner unwraps
   that document (status, provider error type, sentence) before classifying, so a model the account
   cannot use is a `model_rejected` rejection with the same fallback + note instead of an
   unclassifiable failure. The statusless native `codex_error_info="model_not_found"` refusal and
   the exact ChatGPT unsupported-model sentence are recognized too; output or a tool attempt
   still prevents replay, and an explicit model pin still prevents substitution.
   Whatever still ends as an error is posted as a sentence — the provider's
   own words, never a JSON document — and a model rejection names the model and the remedy
   (`/model`, or the admin UI). → TEST-PLAN: Engines.
- **Transient provider failures are retried in place (2026-09-03).** When the provider does not
  answer a request — a 5xx or 529 "overloaded", a connection reset or timeout, or an unexplained
  404 from the Codex backend (the 2026-09-03 ChatGPT Codex outage answered every request that way
  for a few minutes) — the gateway re-runs the SAME turn on the SAME engine up to two more times,
  ten seconds apart, before giving up (`CG_TRANSIENT_RETRY_ATTEMPTS`, `CG_TRANSIENT_RETRY_DELAY_MS`).
  Two rules keep it safe: the failure must be replay-safe (the runner proved no tool ran — the
  engines retry mid-turn themselves, and a gateway replay after a tool call could repeat a side
  effect), and authentication / usage-limit / model-rejection failures are excluded because they
  have their own paths (failover below, the same-engine model retry). Each attempt is a
  `run_transient_retry` event, a daemon log line and a status-line notice ("retrying in 10s (1/2)");
  a reply that needed more than one attempt says so in one italic line, and an exhausted error names
  how often it was retried. The pause ends early on cancel. "Replay-safe" means nothing of the turn
  reached anyone: no tool ran AND no text streamed (both engines). A retried FRESH Claude session
  runs under a new session id (the CLI refuses to create the same id twice), and the warm Claude
  process — which stays alive after a provider failure — rejects that turn with the classified
  failure like print mode does, so the retry covers the default Slack path. Which failure kinds an
  engine may replay is its adapter fact (`transientKinds`, `src/engines/adapters.js`): Codex's
  `transient` (`classifyCodexFailure` — status codes, the CLI's underscore error codes, or outage
  wording in the error EVENT, including a plain-text `turn.failed` capacity refusal; never its
  stderr, which can quote a retry it recovered from), Claude's
  `availability` / `connection` (an overload, a 5xx, a `server_error` label, a dropped connection —
  never the catch-all `provider` kind or the bare "API Error:" prefix a rejected request also
  carries). The knobs are read per turn, so `.env` / settings values count without a restart.
  → TEST-PLAN: Engines.
- **Codex capacity after partial work continues in its existing session.** A plain provider
  "Selected model is at capacity" verdict after a tool or streamed output starts one new Codex
  turn against the same session id, with a prompt to inspect completed work and finish the
  remaining request. It never resends the original prompt, so prior tool actions are not replayed
  by the gateway. An unpinned model switches to another model in Codex's catalog; a model chosen
  specifically for the thread stays pinned. The status and final answer identify the continuation,
  an audit event records the model switch, and a second failure stops rather than looping.
  Replay-safe capacity failures before any work still use the transient retry/failover path above.
  → TEST-PLAN: Engines.
- **Bidirectional harness failover** when the engine driving a turn hits its usage/session/plan
  limit or its authentication is unavailable — Claude→Codex and Codex→Claude are the same mechanism,
  so a channel whose primary engine is Codex is not stranded until its ChatGPT quota resets (and
  vice-versa). Terminal zero-token limit results and typed nonzero provider failures are both
  handled, on both engines: Codex classifies its plan-credit rejection ("purchase more credits…"),
  whether it arrives as a JSON error event or on stderr with a nonzero exit. A thrown failure is
  replayed only when the runner observed **no tool call and no streamed output**, preventing a
  partially-completed side-effecting task from running twice. Authentication uses a per-engine,
  gateway-wide ~15-minute cooldown; usage limits use a per-engine, per-channel cooldown. The reply
  names which harness answered and why, and if the fallback also fails the original actionable error
  is kept. When failover can't cover a limit (disabled, or the other harness is off), the error line
  tells the user they can say `claude`/`codex` in the thread to switch by hand. Toggle in Settings
  (default on). → TEST-PLAN: Engines.
- **Failover after the in-place retries, and a choice of who decides (2026-09-04).** A provider that
  stayed unavailable through the transient retries is a failover case too: with failover on, the
  turn is answered by the other harness ("⚠️ _Codex hit a temporary provider error — retried 2×
  before giving up — using Claude._") and the channel's next turns go straight there for five
  minutes before the primary is tried again. Settings → *How a failover happens*: `auto` (default)
  switches silently — `ask` posts a card in the thread instead ("⚠️ Codex hit a temporary provider
  error — retried 2× before giving up. Nothing ran for your message. Switch this thread to Claude,
  or try Codex again?") with buttons *Switch to Claude* / *Try Codex again*, and nothing runs until
  the message's author clicks. A click re-runs the ORIGINAL Slack message (same text, attachments,
  thread) on the chosen harness; *Switch* also pins the thread to it, exactly like the `claude` /
  `codex` directive (the thread transcript is replayed into the fresh session). The card is the same
  durable, expiring, single-shot record as the busy-thread card (`src/slack/engine-switch-choice.js`;
  🛑 / `stop` discards it, a restart keeps it). Usage-limit and authentication failures follow the
  same mode (a limit that arrives as the answer included). Only a watched Slack thread can be asked —
  schedules, background agents, continuations and API runs always switch automatically. When BOTH
  harnesses fail, the error says so in one sentence ("… — Claude could not answer either: …") and a
  Slack thread gets the same card with *Try Codex again* / *Try Claude again*, in either mode. The
  retry pause itself now hands the global run slot and the container lease back for its length, so
  a sleeping turn never queues another channel's turn behind it. → TEST-PLAN: Engines.
- **A runtime the user PINNED is never traded away.** Failover exists so a DEFAULT never strands a
  thread; a thread someone pinned by hand — the `/model` wizard's "just this thread" scope, a
  `claude`/`codex` directive, or a per-run API engine/model override — is the opposite case, so it
  gets the harness's own error instead of a quiet answer from the other one (different model,
  different tools, none of the pinned session's context). The reply says so: a thrown failure adds
  "this thread is pinned to X · `model`, so it was not switched automatically — say `codex` to move
  it, or /model to repin it", and a limit that arrives as the ANSWER keeps that notice with the same
  one-line explanation above it. Channel and gateway defaults are NOT pins — failover is exactly
  what they are for — and neither is a stale thread model belonging to the other harness (it never
  reaches the CLI, so it must not silently disable failover either). → TEST-PLAN: Engines.
- A pinned provider rejection that is not eligible for automatic replay still includes the manual
  switch/repin hint. Adding this guidance does not retry the request or change fallback eligibility;
  ordinary unpinned errors and resumable interruptions keep their existing remedies. Missing runtime credentials also retain explicit engine/model pin guidance before spawn; they remain configuration errors and never authorize automatic fallback.
- **Claude runs on the operator's OWN subscription — one login, resolved in one place.** The gateway
  authenticates Claude with the `claude` sign-in of the user the daemon runs as
  (`$CLAUDE_CONFIG_DIR`, else `~/.claude`): the login that person keeps alive in their own shell. It
  is read where it lives and never copied, linked or mounted — the previous design symlinked
  `.credentials.json` into the gateway's synthetic engine home, Claude Code replaced the link with a
  plain file on its first rename-on-refresh, and the resulting independent session quietly aged out
  while the operator's own login stayed perfectly valid (every Claude turn on one gateway had been
  failing over to Codex for hours before anyone noticed). `src/gateway/claude-login.js` is now the
  single resolver — a configured `claude setup-token`, else the operator's login, else a login signed
  in to the gateway's engine home, else the daemon's `ANTHROPIC_API_KEY`, else a named remedy — and
  every consumer reads it: the token relay, the container credential modes, the engine health probe,
  the boot log and `/status`. What a run receives is a RELAY of that login's current ACCESS token in
  `CLAUDE_CODE_OAUTH_TOKEN`, on the host exactly as in a container, refreshed under 30 minutes of
  remaining life by a cheap haiku turn in that login's own config dir (the only sanctioned way, and
  byte-for-byte what the operator's own shell does). An access token carries no refresh half, so the
  operator's chain stays the only chain; the warm pool keys on the login's source file and the
  token's expiry — never the token text — so a refresh retires a warm process holding the old one.
  Fail-closed stays CONTAINER-only: a container has no other way in, while a host turn with no login
  still runs and lets the engine raise its own error, with the remedy logged once an hour. The login
  SESSION itself dies every few weeks and only a new interactive `claude` login moves that date, so
  the source and the date are printed at boot, warned about three days ahead, and carried on
  `/status` and `/api/health`. → TEST-PLAN: Engines.
- **The login expiry reaches a human before turns start failing.** Boot logs and `/status` only warn
  when somebody restarts or asks; a daemon that has been up for a month never said a word, and the
  first symptom was Claude turns quietly failing over to Codex. An hourly watch
  (`src/gateway/login-watch.js`) now re-resolves the login while the daemon runs and DMs every admin
  once per UTC day — from three days before the session expires, and daily while there is no usable
  login at all (then the message is the resolver's own remedy list). The DM names which login
  (kind + config dir), when it dies in UTC *and* in the gateway's local timezone, and the fix (sign
  in with `claude` on the gateway host; the gateway picks it up on its next turn, no restart). The
  log line is written on every tick; only the DM is rationed, and the "already told them today"
  marker lives in the database, so a daemon restarted hourly cannot spam. Each alert class (expiring
  or missing) is sent once per UTC day, even if the login alternates between them. Recovery clears
  the marker so the next expiry notifies afresh. One unreachable admin never costs the others their alert, and a tick that
  reached nobody stays due. Disabling Claude suppresses credential resolution, watch warnings and
  admin DMs on the next tick, without restart; it clears the reminder marker so re-enabling Claude
  reports an unresolved login again. No token material ever rides the DM. → TEST-PLAN: Engines.
- **Codex sign-in is detected before, during, and after a turn** — a lost credential can no longer
  present as a hang. Before spawn, the runner reads the same `auth.json` the CLI reads (the stable
  engine `CODEX_HOME` first, the host state dir it is linked from second) and turns a signed-out
  host into a replay-safe `authentication` failure without burning a turn; the probe fails OPEN, so
  an unreadable or unfamiliar credential file never blocks a run. During a turn, Codex's own
  sign-in phrasing on stderr ends the run within seconds — but only while no tool has run and
  nothing has streamed, and only on wording no MCP child would produce (a bare `401` is not enough
  to blame the harness's credential). Engine stderr is liveness, not progress, on every runner: a
  process retrying an expired credential forever still exhausts its silence budget, and a wedged
  turn's buffered stderr is classified on the way out — naming the cause and, when nothing ran,
  letting it fail over instead of dead-ending in "produced no output". Codex's diagnostics (retry,
  backoff, sign-in) are redacted, capped, and shown on the Slack heartbeat row in place of
  "starting". Boot logs warn about an installed-but-signed-out CLI, `/api/health` reports every
  harness (available · signed in · enabled), and the admin rail shows one chip per enabled harness
  ("Codex · signed out"). → TEST-PLAN: Engines.
- **Per-harness on/off switch** (Settings → Engine & runtime): turn off an engine you don't have set
  up. A disabled harness disappears from every picker (admin UI global + per channel, and the Slack
  `/model` wizard), is never used as a failover target, and any channel/thread still pointing at it
  runs on an enabled harness instead — an existing thread gets a fresh session there with its
  transcript replayed, rather than a failed cross-engine resume. At least one harness must stay
  enabled: the Admin API refuses a save that would disable all of them or leave the gateway default
  pointing at a disabled engine, and the reader fails open if the stored state is ever inconsistent.
  → TEST-PLAN: Engines.
- **Retired 2026-09-03 (Linux + containers only):** the host permission profiles, the semantic network modes and the `network_proxy` compilation —
  inside its container Codex runs `--sandbox read-only` in read mode (which refuses network on its
  own) and `danger-full-access` for write modes, with no permission profiles; the container itself
  has no network of its own and goes out through the egress proxy. Codex confinement mirrors the channel via Gateway-owned permission profiles (never the legacy
  broad-read sandbox modes): `gateway-readonly` (root denied, minimal runtime paths + workspace
  readable, nothing writable) by default, `gateway-workspace` (adds workspace write + a private
  per-run scratch dir as TMPDIR; `.git`/`.codex` stay read-only) when Bash/Auto mode is on, profile
  network off by default, and full bypass only for an admin author in admin mode. The gateway's
  semantic network modes are **off / approved domains / unrestricted**. Claude and Codex compile
  the same normalized administrator allowlist into their OS sandboxes; Codex uses its permission-
  profile `network_proxy`, keeps local/private destinations and listener escape hatches disabled,
  and fails closed before spawn when the installed CLI lacks that feature. Full bypass remains
  foreground-admin-only and is reported honestly as unrestricted network in Slack and the admin UI.
  Non-Full runs pass `--ignore-user-config` so a host user's personal Codex config can't broaden a
  Slack run. Known platform carve-out: Codex's `:minimal` grant keeps shared `/tmp` readable and
  writable on macOS regardless of denies, so nothing sensitive (including the run scratch dir, which
  lives under the sandbox-denied gateway root) is ever placed there. → TEST-PLAN: Engines.
- **Retired 2026-09-03 (Linux + containers only):** the mechanism only — the runtime root is not mounted into the container at all and the control
  plane is reached over the read-only unix socket; the fact stands. Codex runs get NO filesystem access to the daemon runtime root (`~/.channelgate`): the local
  gateway MCP server is a separate stdio subprocess outside the command sandbox, so schedules and
  channel state remain reachable through its authorized tools only.
- **CLI catalog (`src/config/cli-catalog.js` — Vercel, Supabase, Make.com)**: the deploy CLIs the
  channel runtime image ships, with the environment variable each one accepts instead of a saved
  login. Every newly built runtime image includes the official `@makehq/cli` as `make-cli`
  (spec 1.6.3), pinned in `containers/versions.json` and installed root-owned. Make CLI
  authentication uses the channel's `MAKE_API_KEY` and `MAKE_ZONE` (for example `eu2.make.com`);
  the API key remains a destination-bound proxy placeholder and the zone remains routing
  configuration. Host Make logins are never copied into containers. The catalog feeds the
  `/secrets` name suggestions (every catalog name, so a channel acting as its own account types `SUPABASE_ACCESS_TOKEN`, not a guess) and the host-sandbox write-deny list for
  saved-login files. **Retired 2026-09-03 (Linux + containers only):** the Settings → Network →
  "CLI integrations" switch, its `cliIntegrations` setting, the live "installed" badges
  (`cli-detect.js` detection) and the read-only linking of the daemon's shared host login
  (`~/.supabase`, `~/.vercel`) into runs. A container has no domain allow-list and its image
  ships the CLIs, so the switch had no effect there; a channel's own provider login is a `/secrets`
  variable and never the daemon's host-wide file. A stored `cliIntegrations` value is inert. The
  git/gh baseline read re-allow for host runs went with the host runtime the same day — a container
  reads the `git`/`gh` state in its own HOME volume, never the daemon's — and the catalog is now
  only the `/secrets` name list. → TEST-PLAN: CLI integrations.
- **Retired 2026-09-03 (Linux + containers only):** the image ships the toolchain (`containers/versions.json`) and a channel installs anything else
  into its own HOME volume, so there is no host toolchain to grant. **Toolchain reachability inside the sandbox** (`src/gateway/toolchain-paths.js`): the lockdown
  denies reading all of HOME and re-allows only the work dir — and Claude Code implements that by
  tmpfs-masking HOME, so a per-user install of the agent's OWN runtime does not become unreadable,
  it stops EXISTING. On macOS this was invisible (Homebrew lives outside HOME); on Linux, where
  node/npm/npx/vercel/gh routinely sit in `~/.local/bin`, every Bash channel reported "this sandbox
  has no node/vercel" while `/usr/bin` tools kept working — and Settings still badged "Vercel:
  installed", because detection scans the DAEMON's filesystem, not the sandbox's. Write-capable and
  admin Claude runs and every confined Codex permission profile now re-allow READING the resolved
  toolchain: the Node install prefix (npm, npx and
  every globally-installed CLI are JS under `prefix/lib/node_modules` behind a `bin` shim) plus each
  baseline binary, each granted as both
  the PATH entry and its resolved PACKAGE ROOT — a globally-installed CLI's `bin` entry is a shim
  that reaches the rest of its package by relative import, so granting the shim alone resolves the
  binary and then dies on its first require. This matters only where npm's global root sits outside
  the Node prefix (`~/.local/lib/node_modules` rather than `<prefix>/lib/node_modules`); where it
  sits inside, the prefix grant already covered it — which is why the first cut looked correct on
  one machine and failed on another with the same code. The emitted list is minimized, so a
  directory grant absorbs everything under it and stays the minimal reviewable set. Surgical
  by design: never `~/.local` wholesale (`.local/share` holds app data), never anything inside the
  gateway root, and paths outside HOME are dropped as already-readable. Not gated on network —
  `node build.js` is useful with egress off, and the grant carries no credential. READ-only: `bin`
  and `.local` stay on SENSITIVE_HOME's write-deny list, so the delayed-escape protection
  (plant-a-binary-now, run-it-unsandboxed-later) is untouched. Codex also sets
  a run-private PATH directory containing only reviewed HOME-local CLI names as direct symlinks to
  their real package launchers. This preserves npm/npx relative-module resolution when Codex's
  permission profile would otherwise flatten a two-hop symlink into a broken copied file, without
  exposing the rest of `~/.local/bin`. Claude runs get the same remedy as a STABLE
  content-addressed launcher directory (`<gateway>/runtime/toolchain-bin/<digest>`, built by
  `run-grant-artifacts.js`): the Claude sandbox materializes per-file read grants as binds, and a
  SYMLINK entry cannot be bound — a host whose `~/.local/bin` shims are symlinks (node →
  `../node/bin/node`) loses every shim inside the sandbox while plain binaries survive, so `node`
  stopped existing in exactly the runs that were granted it (found live by the CLI-12 gateway
  parity case: one deployment's layout escaped by luck, another's fully-symlinked layout lost all five). The
  directory is granted as a DIRECTORY (symlink semantics survive a whole-dir bind), prepended to
  the child PATH by `buildClaudeEnv`, and content-addressed so settings digests and warm
  fingerprints stay stable until the host toolchain actually changes — which then retires warm
  processes, as a toolchain change should. Airtable acceptance: DRV-01, DRV-02, CLI-12.
  Codex also sets
  `NODE_USE_ENV_PROXY=1` so Node-based CLIs honor its destination-restricted network proxy; this
  changes proxy consumption, not the approved-domain boundary. → TEST-PLAN: CLI integrations.
- **Retired 2026-09-03 (Linux + containers only):** the tool, the card and `extraNetworkDomains` went with the host sandbox's allow-list — *Allow
  network* stays as a per-channel switch the engines are told about, with no domain filtering; the
  container-side egress proxy enforces it (off/on, private addresses always refused). **Per-channel domain approvals (`request_network_domain`)**: when a sandboxed command fails on a
  blocked host, the agent may request ONE named domain; the gateway posts an Approve/Deny card
  that ANY authorized user can approve (the human click is the control — injected content can
  request but never click). Approved domains persist in the channel meta, join that channel's
  engine sandbox lists on the next spawn, and are visible/prunable in the admin UI channel card.
  Input accepts bare domains, `*.wildcards`, or URLs (hostname extracted); IPs, localhost, and
  single-label hosts are refused; malformed stored values degrade to no extras rather than
  breaking spawns. Invalid or already-allowed requests skip the card entirely (no approval spam).
  → TEST-PLAN: CLI integrations.
- Engine-aware optional MCP picker: channel, DM, and access-template editors load the catalog for
  their effective Claude/Codex engine and retain each engine's selections independently. Claude
  keeps its configured-server catalog and resolves selected transport definitions from fresh
  operator configuration bytes at run admission. Its strict MCP payload contains only explicitly
  selected, credential-free definitions plus the scoped built-ins; user/project setting sources
  remain disabled. Missing, stale-URL, reserved-name, auth-dependent or unsupported definitions
  never reach the payload: each one is DROPPED from that run with a category reason instead of
  ending the turn, on both the primary and the failover engine. The turn completes on its
  remaining connections, the answer is prefixed with which selections were skipped and why, and a
  `run_mcp_dropped` event records the names and reasons for the admin (never a path, config value
  or definition). An unreadable operator configuration drops every selection rather than bricking
  the channel. Changes and revocations alter the warm-process fingerprint.
  Codex queries the active app-server inventory and exposes
  each runtime app family (Boost.space, GitHub, Sites, Skill Library, etc.) plus each configured
  server as its own checkbox. Codex launches default-deny optional apps, explicitly enable only
  the live connector IDs represented by selected families, and gates every discovered optional
  server; existing family selections therefore survive connector-ID changes without a re-save.
  The same policy applies to fresh/resumed and cross-engine failover runs, while clean mode enables
  none. Gateway MCP list/add/remove controls receive the active run engine and operate on that
  engine's independent selection set.
- Per-channel **Make MCP toolbox**: an admin can save one official Make/Celonis toolbox server URL
  and Bearer key from Conversations → Tools, test it with a read-only MCP `tools/list`, replace it,
  or clear it atomically. Normal Claude and Codex turns expose it as `make-toolbox`; clean mode
  removes it. Claude carries the key only in the mode-0600 temporary MCP config, while Codex uses a
  daemon-root 0600 secret bundle read by the local remote-MCP broker. The same broker protects
  signed gateway capability plus Composio credentials: Codex argv carries only the bundle
  path + logical key, and the Codex process environment receives no connector secret. The global
  child-env boundary admits exact reviewed engine variables only, never broad vendor prefixes.
  → TEST-PLAN: MCP injection & tokens.
- Claude channel settings explicitly pre-approve every embedded `mcp__gateway__*` tool, so
  schedules, reminders, background jobs, Slack Lists, current-channel Slack reads, and channel admin
  controls do not need an interactive approval prompt. Clean mode still removes the gateway MCP
  entirely.
- **Schedules and reminders never ask for approval**: `create_schedule` and `delete_schedule` are
  deliberately outside the control-plane approval gate, so "remind me at 9" or "check the progress
  every hour" just works instead of stalling on an Approve card that refuses itself after four
  minutes. A schedule can't escalate — it fires with origin `schedule` (never the sandbox-off admin
  path), in the channel it was created in, as its creator, no more often than the configured minimum
  interval — announces itself in-channel when it runs, and stays inspectable and reversible through
  `list_schedules`/`delete_schedule`. → TEST-PLAN: Reminders & schedules, Security checks.
- **Minimum second-approval cards (2026-10-07).** The control-plane gate keeps its authority check
  — a caller without a tool's tier is refused with no card — but no longer asks the person who
  holds the authority to click a second time for changes that are channel-scoped, visible in the
  thread and reversible. Automatic now, for the admin or manager who asked: modes (Bash, Auto, VPN),
  network, working folder set/clear, Drive folder set/clear, MCP servers add/remove, SSH grants for
  other people, personal and organization secrets set/remove, hiding a secret, connector tokens,
  skill source set/sync/remove, skill scope, exclusion and governance, organization-wide skill
  removal, template removal, proposal rejection, the guide's reset, the license key set/clear,
  gateway update and restart in every mode, and replacing a channel's instructions (admins; the
  handler makes the model quote the complete new text in its reply). Every one is still audited and
  announced. Exactly eight cards survive, where one unasked call would silently hand
  attacker-controlled content or a secret to OTHER channels and no later admin message could undo
  it: Admin mode on/off, the gateway guide write, admitting a skill source, granting skills
  organization-wide, ADDING skills to a template, APPROVING a skill proposal, approving a server
  for a hidden secret (`allow_secret_host` and the proxy's first-use card), and making a secret
  READABLE. Every surviving card is **durable** (`src/gateway/control-plane-approvals.js`): the
  exact call — tool, arguments, requester, thread — is saved as a `control_plane` approval row, the
  tool returns *pending* immediately, the card never expires and survives restarts, and the click
  re-checks the requester's authority today and the clicker's tier, then applies the call in-process
  as the requester through the same gateway MCP server a turn uses. An argument that is a secret
  (a peer gateway's token) is never persisted: it is held in daemon memory under the approval id
  and the executor names the remedy when a restart lost it. Card tiers: `admin` for the
  deployment-wide ones; a secret's card follows its scope — the organization's needs an admin, this
  conversation's anyone working in it, a personal one its owner (the new `owner` tier) — on both
  `set_secret_mode` and the secret-host cards; an instruction append is anyone's. *Approve
  forever* on a tool-permission card is now a channel manager's call (or an admin's), not
  admin-only, and new non-DM channels default **Who can manage** to approved members
  (`manageAccess:"members"`; rows stored earlier keep their value, a missing field still reads as
  admins). → TEST-PLAN: Security checks (control-plane gate), Modes & approvals, Channel access model.
- Both injected Composio MCP identities are pre-approved by default: Claude settings include
  `mcp__composio-user` and `mcp__composio-agent`; each emitted server sets
  `default_tools_approval_mode:"approve"`. Codex mirrors both named approval configurations.
  The lockdown's `allowedMcpServers` names every injected server AND lists each remote one by URL
  (Composio and the channel's Make toolbox; `*.composio.dev` in SDK mode):
  Claude Code matches remote servers by URL as soon as the list holds any `serverUrl` entry — a
  picked global server adds one — and a name entry alone then no longer admits them (2026-09-04:
  Composio silently "blocked by enterprise policy" in a channel with a picked server).
  → TEST-PLAN: MCP injection & tokens.
- Codex reasoning effort uses the same Runtime effort setting as Claude (set via the `/model`
  wizard or admin UI): effort options switch with the selected/inherited engine, and Codex runs
  receive `model_reasoning_effort`.
- Codex value is estimated, not billed spend: Settings exposes OpenAI Standard API-equivalent
  per-model `$/1M` rates. Root turns are priced from request-level rollout deltas and native child
  sessions are included without charging their copied fork prefix; Claude retains provider-reported
  cost. The actual runtime model wins when a configured Claude model falls back to Codex. The
  fallback picker mirrors the current authenticated CLI catalog (`gpt-6-astra`, the GPT-5.6
  family, GPT-5.5 and CLI-only `gpt-5.3-codex-spark`); live discovery still wins. Spark remains
  explicitly unpriced because OpenAI publishes no Standard API rate for that distinct model.
- Session recovery: Codex auth/session state uses a stable, grant-free `CODEX_HOME` while private
  skills remain per-run under synthetic `HOME/.agents/skills`, so Codex 0.147+'s persisted rollout
  paths survive cleanup without leaking grants. Resuming a session that no longer exists (including
  a legacy temporary rollout pathname) silently falls back to a fresh session
  rather than erroring.
- **Inactivity-based turn watchdog** (Claude + Codex): a turn is never killed for running long.
  `COMMAND_TIMEOUT` controls quiet-process liveness checks and user updates; a live process keeps
  running until the separate absolute `CG_MAX_SILENCE` budget is exhausted. Stdout is progress;
  stderr does not reset that silence budget. `sessionKeepalive` applies only BETWEEN turns for
  engines with warm sessions. → TEST-PLAN: Engines.
- **Failure recovery preserves uncertain work**: classified replay-safe failures before any tool
  or streamed answer can use the configured recovery path. An ambiguous process death after work
  does not automatically continue or replay. Boot recovery distinguishes queued work, interrupted
  execution with unknown effects, and saved output needing delivery. Ordinary Codex process exits
  retain engine, container runtime, exit status/signal and `processEnded` in structured diagnostics,
  without treating a forced stop as proof of an out-of-memory event or authorizing a retry;
  an empty result (0 tokens + no output) is treated as a FAILURE, never posted as "(no output)".
  An ANSWERLESS turn — tools ran and tokens were spent, but the engine produced no text, which is
  how the CLI reports a turn it aborted itself (exit 0, `is_error` result line, error subtype) —
  is delivered as a notice naming that ending and the step count, and logged as `run_answerless`,
  instead of reaching the thread as a bare "(empty response)".
  Non-recoverable errors post a "session survived — send `continue`" hint when the session is
  resumable. A session HEAL (resume failed / resumed empty → fresh session) replays the
  Slack thread transcript into the healed session's prompt with a session-was-lost note, so the
  retried message keeps the conversation's context instead of running amnesiac. → TEST-PLAN: Engines.
- **Self-diagnosis on run errors**: a non-recovered failure opens a NEW thread in the channel named
  by Settings → `errorDiagnosisChannel` (slug, e.g. `gateway-slack`, whose folder is the gateway
  repo; "" = off) with the error + stderr tail + recent channel events, and runs Claude there to
  root-cause and PROPOSE a fix (never apply). 30-min global cooldown; a diagnosis thread's own
  failures are never re-diagnosed; and failures that are provider ACCOUNT state rather than a
  source defect — usage/spend limit, expired or missing sign-in, billing, a rejected model, a
  provider outage, a dropped connection, plus a user's own stop/abort — are skipped entirely, so a
  hit quota neither notifies the dev channel nor spends the cooldown a real crash may need.
  → TEST-PLAN: Engines.

## Environment secrets: three scopes
- **Organization, person, channel.** The same write-only secret store answers three questions, and
  a run merges all three (`src/config/scoped-env.js`):
  - **organization** — one credential the whole deployment shares, injected into EVERY
    conversation's runs (the `GH_TOKEN` every channel needs to push, a company npm token). Stored
    in `settings.json` (`orgEnv`, already 0600) and deliberately NOT in `config/settings.js`'s
    `ENV_MAP`, so an arbitrary org name can never be copied into the daemon's own `process.env`.
    Admin-only, because its blast radius is every channel and every author admitted there.
  - **person** — a credential belonging to the human, not to any room. Injected only into runs
    that person AUTHORED, in every conversation they talk in, and into nobody else's turn in those
    same conversations. Stored on the `users` row (`data.env`), beside the personal Composio token.
  - **channel** — the conversation's own CLI logins, below, unchanged.
- **Precedence is organization → person → channel, most specific last.** The channel deliberately
  outranks the person: a channel's secrets ARE its project identity, and a personal token silently
  answering for the room's account is exactly the substitution the Composio identity rules exist to
  prevent. A personal secret therefore FILLS a name the channel does not define; it never redirects
  one the channel does. Every attempt's preamble names which scope supplied each variable (names
  only) so the agent can say which account it acted as.
- **The personal scope is withheld from an unauthenticated principal.** The HTTP run API
  authenticates its key, not the `author` it names, so that caller can never borrow someone's
  personal secret by naming them — the same rule that already withholds their personal Composio tokens. The organization and channel scopes are not identity claims and still apply.
- **The warm pool keys on the merged digest**, so a process started for one author is never reused
  for another's message in the same thread while still holding the first author's secrets. Clean
  mode injects none of the three, for the same reason it injects no MCP servers or skills.
- **Surfaces.** All three are managed from the same three places:
  - **Slack** — `/secrets` and Settings → *Secrets* now render all three scopes in one modal, in
    resolution order, each with its own rows and its own Add button. The organization's Add is
    absent for a non-admin, and authority is re-derived from the clicked `action_id` (never from
    the button's value) and re-checked on submit, so a forged click on an organization row is
    refused. The entry form states which scope it writes into before you paste anything.
  - **Admin UI** — Settings → Integrations → *Organization secrets*, and the Users drawer →
    *Personal secrets*. One editor implementation serves all three (`public/admin-secrets.js`).
  - **Chat tools** — one per verb, the scope an argument: `list_secrets` (all three scopes in one
    live call — names, provider, masked tail, who set them; the organization's tails and authors
    only for admins, the names for everyone as the run prompt already carries them; filterable
    with `scope`), `set_secret` and `remove_secret` (`personal` by default; `organization` for
    admins, with the approval card's tier following the scope; a conversation's own are written in
    the Secrets modal or the admin UI, never pasted into a channel). A signed run capability is
    what names the author, so an unverified principal gets no personal scope at all. Every change
    these tools make is audited (2026-12-04): `user_env_set` / `user_env_removed`, `org_env_set` /
    `org_env_removed` (the same kinds the admin API, the Slack forms and the Activity settings
    record), `secret_mode_set` (any scope, conversation included) and `secret_host_approved`
    (`allow_secret_host`), each carrying the name, scope, acting user, the conversation it was
    asked from and `via: gateway_tool` — never the value; a refused call logs nothing. A call that
    waited on an approval card and was applied on its click still acts as the person who asked
    (`actor`) and adds `approvedBy` (the clicker's id, `admin UI` or `link`). Approving a server on
    a hidden secret's first-use card logs the same `secret_host_approved` with `via: approval_card`,
    the approver as `actor`, the asker as `requester` and the normalized host; a refused click logs
    nothing. The admin Activity feed labels these kinds, so they show in its default
    "admin & security" view. In an SSH
    session the env file the wrapper sourced is named by `CG_SESSION_ENV` and rewritten on every
    change, and the session's own system-prompt note (`session.md`, appended by the wrapper with
    `--append-system-prompt-file`; the managed block's 4 KB budget is for every run's rules) tells
    the model to source it in the same command when it needs a credential added since its
    `claude` started.
  A person only ever sees their OWN personal secrets on any surface: the Slack modal is bound to
  one owner and refuses a different clicker, and the admin UI reaches them per user record.

### A channel's own

## Getting files out of a channel folder

- **Composio file staging (`stage_file_for_composio`).** Composio's file-taking tools
  (`GOOGLEDRIVE_UPLOAD_FILE`, `GMAIL_SEND_EMAIL` attachments, `SLACK_UPLOAD_FILE`, …) accept
  neither a path nor base64 — only a `FileUploadable` (`{name, mimetype, s3key}`) naming bytes
  already inside Composio's own storage — and the MCP surface exposes no way to produce one. A run
  that generated a deliverable in its container therefore could not hand it over at all. The
  gateway now performs Composio's documented three-step upload daemon-side (`POST
  /api/v3.1/files/upload/request` → presigned `PUT` → the returned key) and gives the model the
  object to pass straight through. The caller names which identity will run the destination tool
  (`user` → `composio-user`, `agent` → `composio-agent`) and the key resolved for THAT identity is
  the one spent, through the same precedence the MCP config uses; a named identity with no key is
  reported rather than silently replaced by the other one. Every run that has a Composio identity
  is also told this handoff rule and the exact `"user"`/`"agent"` argument mapping in its per-run
  identity line (not only in the gateway-usage guide),
  so an engine that never opens the guide's sharing page still stages instead of relaying base64.
  The key never enters the container, never reaches the model, and never appears in an error
  message. Nothing is published.
  The REST upload accepts only a Composio PROJECT API key. The keys this gateway stores in personal
  mode are CONSUMER keys (`ck_…`, the hosted MCP's credential), which that endpoint rejects, so
  with a consumer key the gateway stages through the hosted MCP's own workbench instead: the daemon
  opens its own MCP session on the same key, writes the file into the sandbox in base64 chunks of
  768 KB (one request above ~5 MB is rejected) under the sandbox's own `/tmp`, checks the md5 and
  uploads with the workbench's `upload_local_file` helper — a presigned PUT whose status the helper
  checks — and then PROVES the stored object is retrievable (a one-byte ranged GET of the helper's
  download URL, whose Content-Range total must equal the file's size) before returning the key the
  model's separate session can then use. A key whose object storage cannot serve is never handed
  out: the tool fails naming the HTTP status (or the size mismatch) instead of reporting a success
  that Drive, Gmail or Slack would then turn into "file does not exist in storage". The earlier
  route — `get_mount_file_s3_key` on a copy under `/mnt/files` — only NAMED the key a file on that
  s3fs FUSE mount would have, and whether the mount had flushed the bytes by the time a tool fetched
  the key was luck (six invoices in a row failed on one deployment); it remains only as the
  fallback for a workbench without the upload helper, unverified. Bytes still never pass through
  the model. The sandbox path is a random directory plus a name reduced to safe characters, so a
  file name can never become Python source, and the temporary copy is removed after the upload (the
  s3key names the uploaded object, not the sandbox file). Consumer-key staging is capped at 25 MB
  (project keys keep 100 MB), within an overall 10-minute deadline; the MCP session is ended
  afterwards. The uploaded object lives in that identity's Composio file storage, so on
  `composio-agent` backed by the organization key it is reachable from any conversation sharing
  that key — stage on `composio-user`, or give the channel its own Composio key, when that matters. The bytes are read from the SAME descriptor the confinement
  check proved (O_NOFOLLOW + /proc/self/fd), bounded to the cap: the tool used to close that
  descriptor and reopen the file by path, so a symlink swapped in by the container between proof
  and read could have sent any file the daemon can read. Every error text is scrubbed of the key
  and of long base64 runs before it reaches the model. A path outside the working folder answers `Staging refused:`;
  anything that goes wrong after that answers `Staging failed:`, and the guide tells the model a
  refusal is final (no copying the file in to get around it) and a failure is reported, not
  worked around by pushing the bytes through a tool itself.
  → TEST-PLAN: Composio file staging.
- **Temporary public file links (`create_public_file_link`).** For destinations that ingest by URL
  rather than by body, and for a person who simply wants a link. One file from the channel's own
  working folder is served at `GET /f/<token>` — public by design, mounted outside the admin login,
  like `/approve`. Two purposes with different rules: `upload` (5 minutes default, 15 maximum, 5
  fetches, meant for a machine and explicitly not to be posted into the conversation) and `share`
  (**24 hours** when the person names no duration — minted without a duration question first, then
  the reply states the 24 hours, that anyone with the URL can open it, and offers a different
  duration; a duration the person named is used as given — capped at **48 hours**, unlimited
  fetches, and additionally gated by a human Approve card naming the file and the duration).
  `list_public_file_links` and `revoke_public_file_link` make live links inspectable and killable.
  → TEST-PLAN: Temporary public file links.
- **What keeps it narrow.** The bearer token is 32 random bytes and only its SHA-256 is stored, so
  the table yields no working link. A link records a channel and a RELATIVE path, re-resolved
  inside that channel's working folder on every fetch through the shared confined open
  (`src/gateway/confined-file.js`, now also used by the Slack file-download router): a path that
  escapes the root, a symlink at the final component, or a file that has moved simply stops
  working — so a channel whose container mounts the operator home can read that home with its file
  tools but can never publish from it. Expiry, revocation and the fetch cap are one atomic claim.
  `HEAD` probes (which ingest services send first) spend no download. Every failure returns one
  identical 404, so a stranger learns nothing about which tokens were real. Every mint, fetch
  (with IP and user agent) and revocation is audited in `events`.
- **Off by default, and killable at once.** The whole public-link capability is dormant until an
  admin enables it in Settings → Public file links, and it also requires the gateway's Public URL.
  The switch is re-read on every request, not at mint time, so turning it off kills every
  outstanding link immediately. Composio staging is unaffected by the switch — it publishes
  nothing.

## Per-channel environment secrets
- **A channel's own CLI logins.** Each conversation can hold its own credentials — its own Supabase
  project, its own Vercel account — instead of every channel sharing whatever login the gateway
  host has. Stored per channel (`channel_meta.env`) and injected as process environment at spawn,
  so a CLI picks them up unaided: `supabase` and `vercel` read `SUPABASE_ACCESS_TOKEN` /
  `VERCEL_TOKEN` without being told to. Never written to a file the run can read, never visible to
  another channel, revocable per channel.
- **Write-only, by design.** Every surface — Slack modal, admin UI, API — returns the NAME, the
  provider, the last four characters, and who set it when. Who set it is stored as the bare user
  id (or a label such as "admin UI"), whichever surface wrote it; an older row stored as `<@U…>`
  reads back as the same bare id (`src/config/setter-identity.ts`), and chat surfaces
  (`list_secrets`, the Slack Variables view) render it as exactly one mention. There is no reveal path anywhere, not
  even for an admin, and these deliberately do NOT join the `POST /api/secrets/reveal` allowlist
  (which resolves a named field to a getter precisely so it can never become "read any config
  key"). A lost token is re-issued at the provider. Add and update are the same blind write: no
  prefill, full value retyped, the last4 flips to confirm it changed.
- **Provider interface from day one.** A stored entry is a reference with a provider, so an
  external vault is a new provider rather than a rewrite. `local` ships; `vault` is on the
  enterprise roadmap. An unknown provider throws at resolve time — a turn that quietly ran without
  its credential looks like a deploy that did nothing.
- **The name rules are part of the security boundary.** Injecting an arbitrary name is code
  execution (`LD_PRELOAD`, `NODE_OPTIONS=--require`, `PATH`) and identity hijack
  (`ANTHROPIC_BASE_URL`), so a reserved set is enforced on write AND again at the runner boundary,
  where `safeSpawnEnv` re-filters inside `buildClaudeEnv`/`buildCodexEnv` rather than trusting the
  caller.
- **Case is the one thing that is forgiven.** Names are `UPPER_SNAKE` everywhere they are shown, so
  a name typed in lower case is the same variable, not an error: the admin card upper-cases it
  visibly as it is typed (and on blur, and before it is sent), and the store folds case itself, so
  the Slack modal and any API client store, list and remove the same canonical name — setting
  `supabase_token` over `SUPABASE_TOKEN` updates that entry rather than failing or duplicating it.
  Nothing else is forgiven: a dash, a space or a leading digit is still refused (quoting what was
  typed), and the reserved check runs on the folded name, so `path` cannot smuggle `PATH` past it.
- **Outbound value redaction.** Write-only in the UI is not write-only at runtime: the agent can
  read its own environment and a failing CLI will echo a token into its error line. Exact values
  are stripped from the reply, the live stream (holdback, so a value split across two deltas still
  matches) and background-job output. The streaming holdback keeps ONLY the tail that could still
  begin a secret — the longest suffix of the text so far that is a proper prefix of some value —
  so ordinary prose is emitted as it arrives and the live Slack reply keeps pace with the model
  (the earlier flat holdback of longest-secret-minus-one characters made every live reply trail
  the model by ~92 characters whenever a GitHub token was configured, which read as an answer
  stopped mid-word until the run ended). A match that starts before the emit boundary is replaced
  whole, and a short value that is a prefix of a longer one stays pending until the longer one is
  decided, exactly like the egress response scrubber.
- **Egress placeholders redact like values.** In a proxy-mode container a hidden secret is its
  `cgph_…` placeholder, and printing it is printing the secret's stand-in: every placeholder a run
  holds (the token as injected and its core, so the `sbp_<hex>` shape is covered too) joins that
  run's redaction set (`resolveEgressRunEnv` → `redactionValues`), and the redactor also masks ANY
  `cgph_` core by its shape (engine relay tokens, a nested CLI login, another scope's), at the egress
  detector's word boundary. Replies, the live stream, progress/tool rows, stored answers,
  background-job logs and agent mail read `[REDACTED]` for both engines on every chat surface.
  What the process RECEIVES is unchanged — the placeholder still reaches its environment and the
  proxy still swaps it on its declared hosts. The stream holds back at most a possible core
  (`cgph_…` at a word boundary), never prose that merely ends in "c". The Supabase hex shape
  (`sbp_c9f0c9f<scope digit><32 hex>`) is matched by its marker too, so a hex placeholder of any
  scope is hidden even when the run did not list it, and every unattended post (`postNotice`:
  text, Block Kit, Adaptive Cards, Cards v2) is scrubbed as a backstop on Slack, Teams and Google
  Chat. A wrapped token keeps its visible wrapper (`sk-ant-oat01-`, a JWT's claims); the core is
  hidden. → TEST-PLAN: CTR-08.
- **Surfaces.** `/secrets` and a message shortcut in Slack, a 🔑 Variables button on every reply
  footer (including when the channel has none, so users can add the first), and a card on the
  channel's admin page. Managing them needs the same privilege as running
  commands with them (`canEditChannelFiles`); everyone authorized in the channel can see that they
  exist.
- **Secret ↔ readable in the 🔑 Variables / `/secrets` modal (2026-11-28).** Each row that the
  viewer may change has a **Make readable** button, which confirms first, or a **Make secret** button,
  which applies at once. The value stays the same, as in Settings → Variables. The scope comes from the
  button's action id, and each scope keeps its authority (organization rows need an admin, channel
  rows the channel edit right, personal rows are the viewer's own). Every switch logs
  `secret_mode_set` with the name only. A list too long for Slack's 100-block modal drops these buttons, and
  Settings → Variables still offers them.
- **Host credential suppression.** A channel supplying its own key for a catalog CLI stops getting
  the daemon's shared saved login linked in behind it, so it can never silently fall back to a
  different identity.
- **Not injected in Clean mode**, like every other injected grant.

## Isolation & security
- **Current, progressively disclosed ChannelGate skill.** The repository's `channelgate` skill is
  now a concise router instead of a Claude-only lockdown recipe. Focused references cover the
  Linux/container trust boundary, per-channel HOME and write-only secrets, provider CLI/device
  login, Claude/Codex credentials, MCP identities, local skill catalog and materialization,
  catalog-first channel memory, automation/attachments/platform capabilities, and the low-level
  folder/headless MCP recipe. Its description names realistic administration/troubleshooting
  triggers while explicitly excluding ordinary tasks merely performed through ChannelGate.
  The same slice repairs the memory search/read tool registration so both use the gateway's MCP
  text-response adapter instead of failing with `text is not defined`. A hosting reference gives
  the recommended deployment server (4 dedicated vCPU, 16 GB RAM, 150 GB NVMe, Ubuntu 24.04 LTS,
  static IPv4, `MAX_CONCURRENT_RUNS=4`), the pilot/busy tiers, and four recommended EU hosts with
  dated price estimates: Hetzner CCX23 (≈ €25), netcup VPS 2000 G12 (≈ €16), RoLeaf Enterprise in
  Romania (≈ €32) and Google Cloud `n4-standard-4` (≈ €139).
  Version 3.2.0 also routes VPN/private-database requests to a bundled reference covering
  supported isolated OpenVPN setup and the five-step task-specific VPN/SSH procedure: access
  ownership, Secrets, identity verification, isolated connections, bounded read-only checks,
  cleanup and operator handoff. This travels with gateway updates; no companion skill or
  application-code change is needed.
  → TEST-PLAN: ChannelGate skill package.
- **Trustworthy release gate** (the macOS leg retired 2026-09-03 — Linux only): every pull request
  runs the complete coverage-gated suite on Ubuntu at the exact Node 24.0.0 minimum and current Node 24, plus dependency-free syntax /
  whitespace checks, tracked-file secret scanning, production dependency audit, and independent
  coverage floors for authorization, access-grant isolation, sandbox policy, secret handling, and
  updater state. Claude
  and Codex stubs exercise Slack message→reply plus their engine-specific resume/MCP/cancellation
  contracts; a separate pinned nightly probes both real provider-free CLI command surfaces on Ubuntu.
  All third-party Actions are SHA-pinned with read-only repository permissions. → TEST-PLAN:
  Automated release gate (B2–B5).
- **Retired 2026-09-03 (Linux + containers only):** the filesystem-sandbox half — confinement is the channel's container (own HOME volume; only the
  work folder, clean workspace and artifact dir mounted), while memory-off and the MCP allowlist are
  unchanged. Per-conversation gated folder: filesystem sandbox confined to the folder, persistent memory
  off, MCP allowlist. → TEST-PLAN: Security (confinement, allowlist, memory).
- **2026-07 full-codebase review remediation**: engine children run with a
  minimal allowlisted env (`src/engines/child-env.js` — Slack tokens / approval secret never reach
  sandboxed processes; daemon-IPC creds ride a 0600 `internal-auth.json`); MCP tokens off argv
  (0600 temp file written only at spawn); admin UI binds loopback by default with a no-password
  lockdown and an allowlisted fs root enforced at write AND read time (`effectiveWorkDir`); model
  output escaped against `<!channel>`/`<@U…>` injection on every posting path (chunked, streamed,
  scheduled, background); Slack event dedupe on redelivery; per-thread turn serialization with
  durable queued-turn markers; warm-turn watchdog; stop aborts cold runs, queued runs, and whole
  process groups; transactional store writes (`patchChannelMeta`/`saveSettings`); login backoff +
  digest compare. → TEST-PLAN: Security checks + Review remediation (2026-07).
- Admin-selectable Composio provisioning: **Personal** preserves the existing user-token plus
  channel→organization shared-token paths; **SDK** uses one write-only organization key to lazily
  provision stable `slack:<workspace>:user:<id>` and `slack:<workspace>:channel:<id>` identities
  with reusable per-Slack-thread Composio sessions. Personal connection management belongs to the
  user; shared management follows the channel's existing `manageAccess`/`managers` policy. Mode
  changes never delete saved Personal-mode or SDK credentials, and clean mode injects neither.
- Dual Composio identities per non-clean run, named so every tool call says whose account it is:
  `composio-user` receives the active author's Personal-mode token or SDK user session;
  `composio-agent` — the agent's OWN account — receives the channel token (else the organization
  default) or the SDK channel session. Both may coexist; credentials are not persisted to channel
  folders or logged. SDK keys remain behind a local stdio bridge, so Claude/Codex receive only
  session endpoints. The injected operating guide teaches the model that `composio-agent` is simply
  *its* account (where the credential comes from is an admin detail it never surfaces) and resolves
  by pronoun across every app: “my” → `composio-user`, “your” → `composio-agent`, a named account →
  whichever has it, no pronoun → the only account with that app connected (named in the reply), ask
  when both have it; it reads each account's connected-app list before promising an action and never
  substitutes. A **DM** is personal-only: the channel token does not back `composio-agent` there, and SDK mode mints no channel session for it, so a one-to-one
  conversation can only ever act as the requester's own account (mpim/group DMs and channels are
  unchanged). Which identities a run built is also stated IN the prompt: one line, prepended next to
  the fresh-session memory catalog and the caller's provenance note, from the same predicate that
  decides which servers the MCP config carries — so the note can never describe a server the run
  does not have.
  → TEST-PLAN: Security (Composio isolation) + MCP injection & tokens.
- Per-run MCP config: the **gateway control MCP** is always injected (scheduling + channel-admin
  tools, scoped to the channel/author, run outside the sandbox); personal/shared **Composio** and
  the configured **Make MCP** are injected only when their credentials resolve. Skills
  are never an MCP server: they come from the gateway's own catalog as files (Skills platform
  below). → TEST-PLAN: MCP injection & tokens.
- Token resolution: Personal-mode Composio is two independent paths (**user only** →
  `composio-user`, **channel only** → `composio-agent`); SDK mode replaces both active paths with
  stable user/channel identities without mutating saved tokens. Personal Composio tokens can be
  set via `set_my_*_token` or the admin UI; the write-only SDK key lives in Settings → Integrations.
- **Organization-default Composio token retired (2026-11-21).** There is no gateway-wide Composio
  token any more: a conversation without its own token has no `composio-agent`, and a DM has
  only `composio-user`. The Settings → Integrations token card, its reveal reader, the settings
  API fields, the per-channel *Fall back to organization tokens* switch (`meta.noDefaultTokens`,
  Slack, Teams and the admin UI) and the inventory's "organization" source are gone. A stored
  `defaultComposioToken`/`defaultComposioTokenLabel` is purged from `settings.json` at boot, and
  `noDefaultTokens` is stripped from a channel record on its next write.
- **Skills Manager integration retired (2026-09-05).** The `makeitfuture-skills` MCP injection, the
  organization/channel/user Skills Manager tokens (their tools, routes, UI fields and secret
  readers), the favorites stubs and the App Home favorites fetch are gone; Skills Manager remains a
  standalone product. Stub folders the old integration left in a channel folder are pruned on the
  channel's next message so they never shadow a catalog skill; the legacy `CLAUDE.md` favorites
  block is still stripped. `scripts/migrate-skills-manager.mjs` moves a deployment's Skills Manager
  data into the catalog (below). → TEST-PLAN: Skills platform (Core).
- Trusted bot apps allowlist (`settings.trustedBotApps`): lets a specific bot's posts (e.g. a Make.com
  scenario) trigger runs by bypassing the reply-loop guard **only** — the message must still carry an
  `@bot` mention and come from an approved author. → TEST-PLAN: Trusted bot apps.
- The Admin UI API reference includes the verified Make.com `slack:CreateMessage` blueprint for
  triggering the bot through Slack: the bot's member ID and the Make IDs, saved explicit mention, approved bot-user and
  trusted app/bot requirements, shared channel membership, Markdown settings, and root-thread
  timestamp fallback. README points operators to the canonical example. → TEST-PLAN: Trusted bot apps.
- Folder-scoped agent memory, **skill-packaged** (informed by Hermes + Claude Code auto-memory;
  design in the memory-improvement note (internal repo)): uncapped `MEMORY.md` and topic files are
  the portable canonical store, with one declarative fact per line under
  `People & preferences · Decisions · Environment & gotchas · Project state`) and
  `memory/<topic>.md` files carry depth, linked from index lines as `[[topic]]` — an
  Obsidian-style graph inside the sandbox, no cross-channel bleed, Claude's GLOBAL auto-memory
  stays off. A derived SQLite FTS5 index is rebuilt from Markdown for bounded retrieval.
  **Recall is catalogued, then requested:** each FRESH session gets source/topic names and directions
  to `search_channel_memory` and `read_channel_memory`, never the full memory body. Nothing
  memory-related is injected into `CLAUDE.md`: the protocol lives in a
  gateway-maintained **`channel-memory` skill** in each folder (what is in context, concrete save
  triggers, end-of-task checkpoint, the "stale in a week ⇒ not memory / declarative facts, not
  imperatives" rule, consolidation ritual — refreshed write-on-change, pruned when memory is off)
  and in the **`update_channel_memory`** gateway MCP tool, whose description re-states the save
  triggers every turn. **Saves are batched and atomic:** one call takes an `operations` array
  (`add` with optional `section`, whole-line `replace` on a unique substring, `remove`,
  `write_topic`), applied all-or-nothing with no storage cap; duplicate adds are no-ops; instruction-shaped or
  secret-shaped content is refused; after three failed saves in a row the tool tells the model to
  move on. The tool writes daemon-side, so saving works in EVERY mode — including `read` channels
  (which also keep the narrow direct `Write(MEMORY.md)` grant). Responses show a usage meter.
  **Background memory review** (`src/gateway/memory-review.js`): after a delivered foreground turn,
  a small reviewer run (Settings: model, default `haiku`; interval, default every 5 non-trivial
  turns per channel, 0 = off; a correction/preference/decision-shaped message reviews at once; a
  turn in which the model saved on its own resets the cadence) reads the thread transcript and the
  index inside the same gated folder with every mutating tool denied and a gateway MCP narrowed to
  the save tool, saves what the model did not, and posts "🧠 Memory updated — …" in the thread
  when it did (Settings toggle) so a wrong save is visible and correctable. Memory activity is
  measured: `memory_saved` (with a review flag), `memory_review`, `memory_review_error` audit
  events and usage rows with `task_kind = memory_review`. Memory saves never
  require an approval card, including when the channel uses a custom project working folder; signed
  capability/trusted-principal, allowed-root, action/path, and enablement checks still apply.
  The daemon injects its resolved filesystem + workspace roots into both Claude and Codex gateway
  MCP subprocesses (through Codex's secret broker too), so their isolated `HOME` directories cannot
  redirect default or custom-folder memory into disposable per-run state.
  → TEST-PLAN: Channel memory.
- **`gateway-usage` skill — the Slack operating manual, in every folder**: a gateway-managed skill
  (like `channel-memory`) materialized into each channel's `.claude/skills/` on every run, so the
  agent always knows how to operate inside Slack. The gateway also creates
  `.agents/skills → ../.claude/skills` so Codex discovers the exact same canonical tree (including
  granted skills and channel memory). Conflicting `.agents/skills` entries or a symlinked `.agents`
  parent are archived outside discovery before the canonical link is installed. `SKILL.md` carries the always-on description
  (“use at the start of every task”) + the core reply rules and explicit trigger vocabulary for
  tables, charts/graphs, and every other gateway capability; `references/*.md` hold the detail
  (streamed Markdown replies, @-mentions, inline/native/export/List tables, native charts,
  reminders/scheduled tasks, canvases, reading history/search, memory & standing rules, background
  jobs, channel/gateway admin, and host-side Claude/Codex authentication recovery) — progressive
  disclosure. Authentication guidance directs operators to log in or configure an API key on the
  gateway computer/VPS and never requests engine credentials in Slack. This **replaces** the always-on
  Slack-format guide that used to be baked
  into every `CLAUDE.md`. Source is a per-file **overlay**: the built-in default ships in the repo
  (`src/gateway/gateway-usage/`, in git — restorable) and admins can override any file live at
  `~/.channelgate/config/gateway-usage/` (override wins per file, so gateway updates still surface
  new/changed default files nobody edited). Injected in every mode incl. clean; marker-guarded so a
  real granted skill of the same name is never clobbered; write-on-change with stale-file pruning.
  Customized/restored via the **`get_gateway_guide`** (anyone) / **`update_gateway_guide`** /
  **`reset_gateway_guide`** (admins) gateway MCP tools — per-file or whole-guide restore-to-default.
  → TEST-PLAN: Gateway-usage skill.
- **Three base modes with independent options:** Read-only, Worker, and Admin. Read-only
  routes edits and commands to approval; Worker grants commands and file writes inside the channel
  container. Admin grants Worker to non-admin members and the permission bypass only to trusted
  admin authors. The shared settings file always disables bypass, even when it grants Worker tools.
  **Auto** and **Lean** are independent side toggles: Auto approves tool requests for every admitted
  member; Lean removes optional skills and connectors. In Admin mode, Lean applies to non-admins,
  while admins retain their configured tools and context. Changing Worker ↔ Admin preserves both
  toggles. Choosing Read-only clears Auto, even when a whole-form save (Slack Access, the admin API)
  resubmits the stored Auto value beside it; turning Auto on — in the same save or later — selects
  Worker. Existing Full
  access records gain the documented Worker fallback; existing Auto and Lean flags are preserved.
  Network remains a separate setting. → TEST-PLAN: Base modes and independent options.
- Read mode's filesystem contract is engine-neutral: ordinary runs get bounded gateway MCP tools
  to list, read, and literal-search the effective channel workdir. They realpath-check every target,
  refuse traversal and escaping symlinks, cap file/search output, and expose no write or shell
  operation. Claude may keep using its native Read/Glob/Grep; Codex uses these tools when its
  read-only permission profile intentionally withholds command execution. → TEST-PLAN: Engines.
- The web channel editor, custom DMs, and default templates share the three-mode picker and
  side toggles. The Slack reply's **Settings** button exposes Read-only/Worker/Admin plus Auto/Lean
  on its manager/admin-only Access tab for channels. DMs retain Runtime mode controls with
  Admin selection restricted to admins. Every click rechecks user
  authorization and channel membership, and every change is audited. `/mode read|worker|admin` changes the
  base while preserving applicable options (`bash` remains a compatibility alias). Legacy run-API
  presets remain accepted with their existing capability-reduction boundary.
- **Two-axis access model** (per channel, both editable in the admin UI): **Who can use** (`meta.access`:
  Approved members / Admins only / Locked) and **Who can manage** (`meta.manageAccess`: Org admins only /
  Channel members / Custom + `meta.managers[]`). The Slack Access page delegates channel mode (including Admin), Auto, Lean, network and use/manage policy to
  current managers. Work-dir stays org-admin-only. The gateway control MCP (`requireManage` vs
  `requireAdmin`) and in-thread `/mode` command retain their narrower admin checks; default `admins` means relaxing it is strictly opt-in. Settings →
  **Reset all channels' access to default** (confirm-gated, audit-logged) restores use/manage to defaults
  and clears custom guest + manager lists, leaving capability/skills/tokens untouched.
  Slack authorization denials name the channel restriction (admins only or named users) and its
  Access remedy; only deployment approval denials direct the user to Users settings. Denied messages
  still stop before attachment hydration or an engine run.
  → TEST-PLAN: channel access model.
- **Live three-tier skill and connector grants**: organization defaults, channel grants, and the
  authenticated active user's grants are unioned for each run, with the more specific tier
  replacing duplicate connector definitions. Admin editors can move among Org / This channel /
  This user without copying defaults into every record; new channels therefore inherit current org
  grants immediately. Claude and Codex selections remain engine-specific,
  invalid skill identifiers fail closed, and user-effective settings/skills are provisioned
  through engine-specific synthetic homes and private per-run settings/skill views so host-global
  customizations and concurrent channel users cannot leak or race grants. Shared gateway skills use
  an immutable warm-safe plugin; optional personal/library overlays stay cold and private.
  Caller-supplied API identities never receive the user tier. → TEST-PLAN: channel access model.
- **Channel-scoped guest roster**: the Admin UI's **Guest access — named users** checklist loads
  only the selected Slack conversation's current human members, including Slack Connect/external
  guests, rather than every recorded MakeItFuture user. The server independently validates every
  submitted guest ID against a fresh live roster (bots, deleted accounts, stale and forged IDs are
  excluded); a shared per-channel mutation lock ensures `member_left_channel` removes a departed
  user's saved grant even when a validated Admin save is already in flight. Roster display uses
  Slack's bulk user directory with targeted Slack Connect fallbacks; saves resolve profiles only
  for submitted current candidates. If Slack is disconnected or its roster cannot be read, guest
  editing disables without falling back to the org directory or clearing existing grants, while
  unrelated channel settings remain saveable. Even a successful roster can omit a saved guest:
  Network, Lean and other unrelated saves omit `allowedUsers` until the operator edits the guest
  checklist. A successful save clears that pending edit; a failed save retains it for retry.
  Explicit guest edits still replace the list through current-member validation, and inherited
  approved access stays visibly checked after a save.
  **Every chat system (0.7.1):** the roster and the grant check come from the conversation's own
  chat system through its connector (`memberRoster` capability + provider,
  `src/platforms/member-roster.ts`), so a Google Chat space or a Teams chat/channel lists its people
  too, the loading text names the system ("Loading current Google Chat members…") and a refused or
  disconnected roster names that system and its remedy. Google Chat reads `spaces.members.list`
  with app authentication (1,000 per page, pageToken paging, up to 10 pages, `showGroups=true`),
  lists every joined person (bots and invited people excluded; a member without a display name
  takes the gateway record's name), shows a Google Group as a disabled row marked as a group, and
  marks people the gateway cannot match to an account yet (Google shares no e-mail with the app;
  they become selectable after their first message to the app) as disabled too. A grant is saved
  under the id a Google Chat message is authorized as: the gateway user whose recorded
  `googleChatUserName` is that `users/NNN`, else the e-mail Google shared. Group memberships or a
  page cap make the list say it is partial. Teams uses the Bot Framework conversation roster
  (`29:` ids, bots dropped, guest and other-tenant accounts marked external); a 401/403 shows the
  resource-specific consent remedy. Server-side guest validation uses the same roster on every
  system. → TEST-PLAN: Dashboard guest roster on Google Chat and Teams.
- Interactive permission approvals in Slack: a non-admin run that hits a non-allowlisted tool posts
  buttons in the thread — **Approve once**, **Approve for this thread**, **Approve forever** (persisted
  to `meta.approvedTools`; a channel manager's or admin's call since 2026-10-07), **Deny**. Only the
  run's author, an admin, or an approved user may click; no click within 4 minutes auto-denies. Driven by the `permission_prompt` MCP tool → the daemon's
  internal approval endpoint. → TEST-PLAN: Modes & approvals.
- Gateway control-MCP identity is authenticated with a daemon-signed, expiring run capability
  bound to the exact author, channel, slug, Slack thread, origin, and engine. The MCP server derives
  authority only from verified claims and revalidates every tool invocation; missing, expired, or
  tampered grants fail closed. Principal trust is itself signed, so an API caller cannot name a
  Slack admin and acquire gateway tools; engine fallback remints the claim for the engine that
  actually runs. Warm-session reuse fingerprints the stable authority scope and a bounded renewal
  bucket rather than the capability nonce, preserving pooling without reusing stale authority.
  Caller-controlled `CG_CHANNEL_ID` / `CG_AUTHOR_ID` identity fields no longer ride the generated
  MCP configuration. → TEST-PLAN: Modes & approvals.
- Agent-initiated approvals (Slack approval objects): the agent (Claude or Codex) can call the
  gateway `request_approval` tool to ask the user to sign off on a plan or proposed action instead
  of ending with a plain "shall I proceed?" It posts a Slack approval object in the thread with
  **Approve**, **Deny**, and **Comment** (request-changes, opens a modal) buttons — reusing the same
  `/internal/approval` endpoint and click-authorization as permission prompts — and returns
  `{ approved, feedback, decided_by }` to the agent so it continues, or addresses the feedback. The
  card shows the full `details` text (not the 60-char tool preview); documented in the
  `gateway-usage` skill (`references/approvals.md`). → TEST-PLAN: Modes & approvals.
- **Link-based approvals alongside native controls.** Slack uses native buttons and supplemental
  private links; Google Chat uses private links. Teams uses its original-thread native card without
  supplemental links or action DMs, and refuses the action if that card cannot be delivered.
  Every eligible approval card (permission, control-plane, durable background-shell) and
  every busy-thread card can therefore ALSO be minted as short-lived, single-use, HMAC-signed links —
  one per action the recipient may actually take (*Approve once* / *Approve for this thread* /
  *Approve forever* / *Deny*, and *Steer* / *Queue* / *Cancel* for a busy thread) — and delivered
  **privately to the person who raised the request**: a Slack ephemeral in the same thread, or a
  DM on a surface with no ephemeral primitive. Never in the shared thread: a link is a bearer
  credential. `GET /approve/<token>` renders a confirmation page (tool, clipped command/plan
  preview, conversation, requester, expiry, and the one action this link performs) and **changes
  nothing** — link unfurlers, preview services and scanning proxies fetch these URLs, so a GET with
  a side effect would let the unfurler decide the request before a human saw it. `POST` (the page's
  single Confirm button) resolves it through the same `applyApprovalDecision` /
  `applyBusyThreadChoice` the buttons and the admin API use, so scope semantics, the durable
  compare-and-swap, the waiting MCP call and the in-thread card update are identical; the waiting
  agent reads `decided_by: "link"`. The signature covers id + action + scope + expiry, so a *Deny*
  link cannot be edited into an *Approve forever* one; the nonce is spent by one atomic UPDATE, so
  a link works exactly once; deciding a card retires every other link for it; and the requester's
  own authority is re-checked on every POST, so an admin-tier sign-off gets a Deny link and no
  Approve link at all. Unknown/used/expired → a plain page and 404/410 that says nothing about any
  other request, with per-IP backoff on bad tokens; responses are `no-store` + `noindex`. Settings →
  Connection → **Approval links**: `auto` (default — where there are no native buttons, plus selected
  Slack testers once `publicUrl` is set), `always` (eligible recipients, with loopback fallback), `off`.
  **Testing with AI** is a compact searchable Slack user selector (`aiTestingUsers`, empty by default).
  Search names or IDs, choose results with a click or arrow keys + Enter, and remove selected-user
  chips with ×. Results are bounded and scrollable; search alone does not mark Settings dirty.
  Saved users missing from the directory remain visible and removable. Only
  selected users receive supplemental permission, control-plane, durable-shell and busy-thread
  links; both `auto` and `always` enforce it, including for admins. Removing a user stops links
  on subsequent cards immediately. Native buttons and existing link expiry remain unchanged;
  membership grants no additional permissions. Surfaces without native buttons retain their links.
  Every link decision logs `approval_resolved_by_link` (ids, decision, scope — never a value).
  → TEST-PLAN: Modes & approvals.
- Admin-only dangerous permissions (admin author **and** adminMode channel); non-admins run the
  folder allowlist. → TEST-PLAN: Security (dangerous perms).
- **Retired 2026-09-03 (Linux + containers only):** the deny lists and the allowlisted domain set,
  and with them the sandbox-egress meaning of **Allow Network** (formerly: "sandbox egress to an
  allowlisted domain set, default GitHub" — that filtering no longer exists and is not coming back
  in this shape). Inside the container the gateway root, the sensitive home paths and other
  channels' folders are simply not mounted, and the former per-channel **Allow Bash** deny-list
  (Bash + Write/Edit with writes kept away from the gateway root, `.ssh`, `.aws`, `.config`,
  `.claude`, keychains and every other channel's folder) is the container boundary instead.
  → TEST-PLAN: Sandbox boundaries.
- **Allow Network is enforced by the egress proxy, and says so where it is only advisory.** A
  proxy-mode container (the default) has `--network none`, and the per-channel switch is the
  proxy's live policy (see Container runtime → egress proxy). Under the legacy
  `containerEgressMode = "bridge"`, a channel's `rawNetwork` escape or a `/sudo` host thread the
  switch only states intent, and that is said out loud everywhere instead of being inferred from a
  missing suffix: the mode label carries the state in BOTH directions (`Read-only · network off` /
  `Bash · network on`), `/mode` and `/status` add the caveat (`network off (advisory — not enforced
  for this container)`) only where it applies, the gateway-managed block at the top of every
  conversation's instruction file states the switch AND whether it is enforced, and the
  `run_config` event records `networkEnforced` and `egress` beside `networkPolicy` so an operator
  reading it after an incident cannot mistake one for the other. `NETWORK_POLICY_ENFORCED` in
  `src/engines/network-policy.js` is now `true`; every surface asks `networkEnforcedFor(target)`.
  The shared `set_channel_network` tool description also explicitly distinguishes ordinary
  proxy-mode enforcement from legacy bridge/raw-socket policy and `/sudo` direct-host policy,
  which has no OS-level egress cutoff. This description does not change runtime enforcement.
  Each attempt's runtime access note, when the switch is enforced, also names the three setups in
  which it would only be advisory (the legacy open-bridge egress mode, a channel's admin-given
  `rawNetwork`, a `/sudo` direct-host thread) and says none applies to that attempt, so an engine
  explaining the boundary neither claims the switch is a hint nor omits when it would be one.
  → TEST-PLAN: Sandbox boundaries; Egress proxy, placeholders and `--network none`.
- **Retired 2026-09-03 (Linux + containers only):** nothing replaces it — with no host sandbox there is no user namespace for AppArmor to restrict,
  and rootless Podman brings its own uid mapping (`--userns=keep-id`, `/etc/subuid`). **Linux hosts keep their Bash sandbox under Ubuntu's AppArmor userns restriction**: Ubuntu 23.10+
  (24.04 LTS included) stacks any unconfined process that creates a user namespace into a
  capability-stripped profile, which kills Claude Code's sandbox on its first `setgroups` write.
  `scripts/apparmor/claude-code-userns` is a targeted mediating profile attached to the Claude
  version binaries (host hardening stays on; no sysctl flip), installed and live-verified by
  `scripts/apparmor/claude-userns-fix.sh`. The daemon names the condition at boot
  (`src/engines/linux-userns.js`) and `install-systemd.sh` prints the remedy when it detects the
  restriction. The same file carries a `codex-userns` block for the Codex standalone binaries:
  without it the capability strip spares Codex's filesystem sandbox but starves its
  approved-domain `network_proxy`, which then resets every tunnel (allowed domains included) —
  the boot assessment flags a stale pre-Codex install of the profile and says to re-run
  `--apply`. → TEST-PLAN: Security (Linux userns sandbox).
- **Background shell jobs are gated by mode AND by where they run (2026-10-06).** The mode gate
  is unchanged: the channel must be auto-mode (or admin-mode with an admin author). Inside the
  channel's CONTAINER, an Auto-mode job then starts directly, as the author's own work — Auto
  already auto-approves every foreground command in that same container and
  `run_agent_in_background` runs there with no card, so the former admin-tier "Run it" card bought
  nothing but a stall for non-admin authors (five of five durable cards in the Symphonia channel
  were container jobs a non-admin could only Deny). Nothing a run can do changes what its container
  mounts, so the job gains no access a foreground Auto turn did not have. Only an UNISOLATED
  target — the `/sudo` host lane, or an embedder's own backend — still posts the durable
  exact-command card, at the admin tier and naming the daemon account; that card is never
  auto-approved. The `bg_start` audit event records the authority (`approvedBy`: the author for a
  direct start, the clicker otherwise) and whether the job was isolated. Every agent-type approval
  card now states its authority tier on the card ("Only a gateway *admin* can approve this; anyone
  eligible may Deny or Comment"), so a member learns it before clicking rather than from the
  ephemeral refusal after. → TEST-PLAN: Security (background gating), Automation.
- **Admin home access is author-specific:** current organization admins in Admin/Full-access
  channels can receive the optional operator-home mount (`containerFullAccessHome`, off by
  default). Members and guests use a separate project container with Worker and the selected
  Auto/Lean options, so they can edit the project without reading the operator home. The daemon
  checks current roles at each spawn, including background work; memory reviews always use the
  project lane. Admins retain legacy container/HOME/artifact state. Project authors get a fresh
  `cgp2-` container, HOME and scratch volumes and a separate `.runtime-project-v2` artifact root;
  they cannot
  inherit old admin transcripts, CLI logins or run artifacts. Switching lanes starts fresh
  engine history without importing admin context. Project files and channel memory remain
  shared. The existing SSH refusal for home-enabled Admin channels remains in force.
  The defensive home guard still denies writable tools if an untrusted run somehow receives a
  home-mounted target. → TEST-PLAN: Container runtime (author-specific home access).
- Approval-based authorization: admins + approved (MakeItFuture-list) users may talk in any
  channel they're in and in DMs; unknown users denied everywhere (incl. DMs) unless added as a
  per-channel guest. New users are recorded as un-approved pending an admin's approval.

## Container runtime (v0.8 P1)
- **Accurate container access instructions:** the shared operating guide states the default
  boundary and the optional Admin/Full-access operator-home grant. Each generated guide names the
  resolved runtime's `containerFullAccessHome` setting and operator-home mount, including a gateway
  with the switch on but a Worker channel without the mount. It distinguishes the channel's own
  `$HOME` from the mounted operator home, admin-only home access from members' project access, and
  a missing runtime target from a known absent grant. The same facts reach Claude and Codex skill
  discovery, including clean workspaces. Admin guide overrides keep their documented precedence.
  → TEST-PLAN: Container runtime (operator-home guide acceptance).
- **Current access facts on resumed turns:** every engine attempt also receives the resolved
  home-access setting/mount in its prompt, with explicit precedence over stale thread claims.
  Guide generation and attempt prompts share one access-note generator. Fresh/resumed, clean,
  model-retry, healed and fallback attempts retain these facts; an enabled gateway switch is
  distinguished from the current channel's actual grant and a proposed switch to Admin mode.
  Environment credentials are described as usable when injected, with masked listing/reveal
  surfaces and redacted outputs. → TEST-PLAN: Container runtime (resumed access facts).
- **What a granted home mount contains:** the same access note always states that a granted
  operator-home mount is the daemon user's whole home, read-write — other conversations' work
  folders, repositories, the gateway runtime root and database, logs and metadata — and which
  stores are masked out of it (below), so a hypothetical "what if Full access is on" answer in a
  channel without the grant cannot understate it. A granted run's note also lists the exact
  masked paths of that run. → TEST-PLAN: Container runtime (granted home scope note).
- **The gateway's own credential stores are hidden from the home mount** (2026-12-02): inside an
  admin's operator-home mount, besides the container engine's storage, the runtime root's
  `config/` (`settings.json`, `egress-ca/`, DR keys, service-account keys, `internal-auth.json`),
  `engine-state/` (the gateway's engine homes and every license sign-in), `update-backups/`
  (copies of the configuration and `.env`), `run-tmp/` (direct-host per-run credential files) and
  `.backup-key`, the daemon's `.env` (its working directory) and `~/service.env`, and the
  operator's Claude `.credentials.json` and Codex `auth.json` (plus Codex's MCP OAuth file
  fallback `$CODEX_HOME/.credentials.json`, used when no OS keyring is available; PR #447 review 3)
  are masked — a directory by an empty
  tmpfs, a file by a read-only `/dev/null` bind (`src/runtimes/container/operator-home-masks.ts`).
  The two login files, which their CLIs replace by rename on every refresh, are hidden by masking
  their DIRECTORY (`$CLAUDE_CONFIG_DIR`, `$CODEX_HOME`) with an empty tmpfs and binding every other
  entry of it back at its identical path (`mask-passthrough`), so no mount sits on the login
  file's own dentry and a host refresh during a turn cannot bring the file back (2026-12-02, QA
  ADMIN-HOME-MASKS-01: the file bind fell off mid-turn after a refresh). The login file's name
  prefix (`.tmp`/`.lock` siblings), tempfile-style names, names a `-v` argument cannot carry, and
  any entry that resolves outside the home, onto a hidden login file or into, onto or above
  another mask (checked against every mask before deduplication, and against the container-engine
  storage) are never bound back; neither are SQLite databases and their `-wal`/`-shm`/`-journal`
  sidecars (they churn with every host Codex session, and binding them apart risks corrupting the
  operator's state). The login directory is masked whenever it exists, with or without the login
  file, so a first login or a logout-then-login on the host never appears in a running container;
  and while the grant applies, a missing login directory inside the home is CREATED (empty, 0700,
  what both CLIs create themselves) before the masks are built, so it always exists to be masked —
  never one outside the home or through a link that leaves it, and nothing but the two login
  directories (`ensureOperatorLoginDirs`; PR #447 review 2). A symlinked login file is hidden in
  the directory the refresh renames into; its resolved target is hidden too — a sibling in the
  same directory (`.credentials.json -> .credentials.work.json`) is recorded as hidden and never
  bound back, a target elsewhere in the home keeps a `/dev/null` bind. The bound-back list is left
  out of both fingerprints (a change in it is a stale view, never a leak), so it is refreshed only
  at the next recreate for some other reason (an image update, a workspace or setting change) —
  a stop/start keeps the create-time list, and a new entry alone never triggers a recreate; a
  listed entry that vanished before create is dropped, never recreated. Because a stop/start
  reuses the create-time list, before STARTING a stopped admin-home container `ensureUp` inspects
  its bind sources (`inspect --format '{{json .Mounts}}'`) and recreates it (HOME volume kept)
  when one no longer exists on the host — an entry the host deleted while the container was idle
  would otherwise fail every later `podman start`, or be invented as a root-owned directory by
  docker; when the mounts cannot be inspected, a start that fails on a missing path is rebuilt
  once (PR #447 review 3). Known limits inside the container: a new top-level entry written into the login
  directory lands in the 1 MiB mask and is lost at the next rebuild, an atomic rename over a
  bound-back top-level file fails (EBUSY), and a bound-back entry the host later replaces by
  rename shows its previous content. A login file directly in the home keeps the `/dev/null` bind
  (the home cannot be masked).
  Paths come from the live configuration (`CHANNELGATE_DIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
  the daemon's working directory), follow symlinks, and are masked only when they exist strictly
  inside the mounted home; a mask under a work folder or additional folder bind still applies
  because masks are deeper. Session histories (`projects/`, `history.jsonl`, Codex `sessions/`),
  `gateway.db`, the control-socket directory and repositories stay visible. The masks are part of
  both create-time fingerprints, so an existing admin container is rebuilt on its next turn (after
  the runs inside finish). Because the kernel detaches a file mask when the host replaces that
  file by rename — Claude Code does on every token refresh — `ensureUp` also checks a running
  container's masks through `/proc/<pid>/root` before each turn and rebuilds it when one fell off
  (the backstop for the remaining file masks and for a replaced masked directory).
  Members, guests, Worker channels and admin channels without the switch are unchanged. Known
  limits: the masks stop accidental disclosure, not a determined admin run, which can still write
  the gateway checkout or shell startup files in the home; `gateway.db`, its backups and replicas
  still hold channel/personal secrets in plain text; operator tools' own credential stores (`~/.ssh`,
  `~/.config/gh`, …) are not masked; and DR or restore work that reads `config/dr/` or
  `.backup-key` runs on the host or in a `/sudo` thread. → TEST-PLAN: Container runtime (admin
  home credential masks).
- **Host gateway store attribution:** attempt prompts separately report whether the gateway's
  runtime directory and database are covered by resolved host mounts, without naming unmounted
  host paths. Container-local `/opt/channelgate`, `/home/agent` state and parent scaffolding
  around a bind mount do not establish host-store access. Explicitly mounted workdirs and
  operator-home grants are recognized; engine-storage masks remain excluded. This guidance
  describes existing mounts and never changes authorization. → TEST-PLAN: Resolved Clean and
  gateway-store facts.
- **Access checks honor the requested scope:** attempt guidance limits existence, metadata and
  permission-only checks to resolved mount facts and non-mutating metadata. It forbids reading
  contents or creating, changing or deleting temporary probe files for such requests; write
  access that metadata cannot establish is reported as unverified. This applies to both engines,
  including resumed and fallback attempts, without changing permission enforcement.
**Since 2026-09-03 this is the ONLY runtime (Linux + containers only):** the `host` backend, the
gateway-wide kill switch, the per-channel runtime pin and the host↔container session carry below
are retired, bullet by bullet; everything else stands.
- **Where a turn runs is a declared backend, resolved once.** `src/runtimes/` is to WHERE an engine
  process runs what `src/engines/` is to WHICH engine runs and `src/platforms/` to which surface
  answers: a `RuntimeBackend` contract (`prepareTarget` · `ensureUp` · `spawn` · `probe` · `signal`
  · `acquireLease` · `destroy` · `fingerprint` · `describe` · `resumeCommand` · `helperCommand`)
  with two implementations — `host` (today's `child_process.spawn`, `kill(pid,0)`, negative-pid
  group kill, unchanged byte for byte) and `container`. Validation is fail-closed at load: a backend
  that omits a method, omits one of the four capabilities (`isolated`, `processGroups`,
  `detachedSurvivesDaemon`, `persistentHome`) or declares an unknown one does not load, an unknown
  capability KEY throws, and an undeclared capability reads as the least capable value. A new
  backend is a module plus a registry entry — never another `if (backend === "container")` branch.
  → TEST-PLAN: Container runtime (v0.8 P1).
- **One decision per turn, one target downstream.** `resolveRuntime()` runs once and hands the same
  RuntimeTarget to the folder generator, the MCP config builder, the engine runners, the artifact
  paths, background jobs, memory review and the session stamp. The target carries the backend id and
  object, the REASON it was chosen, slug/platform/meta, the `cwd` the run executes in, the durable
  `workDir` (the bind-mount source; equal to `cwd` outside clean mode), the `cleanWorkDir`, the
  `artifactDir` (null on the host), the container-runtime settings snapshot, and — for a container —
  the resolved container block. Nothing downstream asks "is this a container?"; it asks the target's
  declared capabilities. → TEST-PLAN: Container runtime (v0.8 P1).
- **Retired 2026-09-03 (Linux + containers only):** the kill switch, the per-channel `meta.runtime` pin and the admin-mode → host rung — every channel
  resolves to the container backend, there is no host to return to, and the daemon refuses to boot
  without a container CLI. **Backend precedence, stated once**: the gateway-wide kill switch `containerRuntimeEnabled:false`
  → `host` (reason `disabled`, the v0.8 rollback lever); a channel in **admin mode** → `host`
  (`admin-mode` — an admin channel is deliberately unconfined, so it is honest about it);
  `meta.runtime` = `host`|`container` → that (`channel`); otherwise the gateway
  `containerDefaultBackend` (`default`). An invalid pin falls through to the default rather than
  failing. A per-run override may only REDUCE capability, so the decision reads the CHANNEL's stored
  `adminMode`/`runtime` and never the overridden run view — `mode:"read"` cannot move a turn off its
  container. Clean mode changes the cwd, not the backend. → TEST-PLAN: Container runtime (v0.8 P1).
- **Retired 2026-09-03 (Linux + containers only):** the kill-switch clause only — a missing container CLI is now a refused BOOT rather than a refused
  turn; the rest of the bullet stands. **Fail closed, never a silent fallback.** No usable container CLI, no built image, or no engine
  login ends the turn with the sentence that names the remedy (`npm run build:image` on the gateway
  host; `claude setup-token`; `codex login`) — the backend never quietly demotes the channel to the
  host, because a confinement boundary that disappears without saying so is worse than a refused
  turn. Only the explicit kill switch returns channels to the host. A missing engine credential is
  raised as a CONFIGURATION failure (`details.runtimeCredential`), not a provider outage, so
  cross-engine failover cannot answer with the other harness and hide the one thing an operator has
  to fix; the existing rule that a user-PINNED harness/model never fails over is unchanged.
  → TEST-PLAN: Container runtime (v0.8 P1).
- **The container spec.** Rootless **Podman** is preferred (`auto` probes podman, then docker; the
  kind is detected from what `info` returned, not from the binary name, because `docker` may be a
  podman shim). Rootless podman gets `--userns=keep-id` so files the agent writes in a bind mount
  stay owned by the daemon user with no chown pass; everywhere else the uid is pinned with
  `--user <uid>:<gid>`, per container and per exec. Mounts, all at IDENTICAL absolute paths because
  transcripts, `/resume`, git worktrees and every path the model prints have to stay valid on both
  sides: the channel's resolved workdir, the clean workspace (so clean mode works in a container),
  and the per-channel artifact dir `~/ChannelGate/.runtime/<platform>/<slug>` (0700) that holds this
  run's engine-facing files. The channel's HOME is a **named volume** at `/home/agent`; the daemon's
  MCP socket directory is mounted **read-only** at `/run/channelgate`; outside the egress proxy the
  Codex `auth.json` is a single-FILE mount (the one deliberate exception to "mount directories,
  never single files" — see the credential bullet; behind the proxy Codex is relayed with no mount,
  container-secrets P4); `/tmp` and `/var/tmp` are per-channel named volumes, for durability (own
  bullet below). Hardening: tmpfs `/run` only (64m, noexec — pid files and the socket mount, which
  must be fresh at every start);
  `--cap-drop ALL` plus only `DAC_OVERRIDE`/`CHOWN`/`FOWNER`; `--security-opt no-new-privileges`;
  `--init`; `--pids-limit` (4096 by default), `--memory` and `--cpus`, all three dropped with a
  warning when the host does not delegate cgroup controllers (probed once with a throwaway
  container, so a whole fleet does not fail one spawn at a time). Every container carries
  `channelgate=1`, `cg.install`, `cg.platform`, `cg.channel`, `cg.fingerprint`, `cg.image` and
  `cg.created`; names are `cg-<install>-<platform>-<slug>` clamped to a DNS-safe length with a
  collision-proof digest tail, where `<install>` is a digest of the runtime root's real path — two
  gateways on one host (and one container daemon) never collide, and discovery is by name and then
  VERIFIED by the install label, so a container that merely answers to our name is never touched.
  → TEST-PLAN: Container runtime (v0.8 P1).
- **What a container can never see**: the gateway root, `config/`, `gateway.db`, the per-channel
  metadata folder, the daemon's own checkout, and the operator's `~/.claude` / `~/.codex`. The only
  sources under the gateway root are the clean workspace and the read-only socket directory. The
  per-run environment — which carries the channel's own provider logins — rides a 0600 `--env-file`
  under the channel's metadata folder (host side, never mounted) and never `-e KEY=VALUE`, because
  argv is world-readable in `ps`; the file is deleted when the child closes, and files a crashed
  daemon left behind are swept. That folder (`runtime/`, `CHANNEL_RUNTIME_DIR`) is on
  `CHANNEL_FOLDER_DAEMON_ENTRIES` in `src/config/paths.js`, the list of metadata-folder entries
  the update's workspace migration (`scripts/migrate-workspace.mjs`) never moves into a work
  folder; the migration also removes an EMPTY `runtime/` an earlier update left in a default work
  folder (rmdir only) and reports one that has content, naming environment files as a secret
  exposure without printing them. Values a line-oriented env file cannot represent are DROPPED and
  their names logged rather than silently truncated. Host-only variables (`PATH`, `NODE_PATH`,
  `TMPDIR`, the XDG set, `SSH_AUTH_SOCK`, …) are stripped so the image's own values stand, and
  `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `CG_RUNTIME` are owned by the backend.
  → TEST-PLAN: Container runtime (v0.8 P1).
- **Lifecycle: created lazily, stopped when idle, removed almost never.** The container is created
  on the channel's first run (`tini` as PID 1, `cg-init` preparing the HOME volume on every start,
  then `sleep infinity`); an exited one is **started**, not recreated, which returns it in well under
  a second with its writable layer intact. Reuse is decided by a FINGERPRINT of the create-time
  configuration — resolved image ID (not the moving tag), mounts, network, uid strategy, applied
  limits, hardening flags, credential mode — carried in the `cg.fingerprint` label; everything
  per-exec (env, channel secrets, prompt, mode, model) is deliberately outside it, so rotating a
  channel secret retires the warm ENGINE process through the pool's own fingerprint and does not
  tear down a container that background jobs are living in. A stale fingerprint recreates only when
  nothing holds a lease; otherwise the turn uses the container it has, says so, and recreates at the
  next idle moment. A create/start slower than two seconds announces itself in-thread — silence that
  looks like death is the bug the gateway's heartbeat rules exist to prevent. → TEST-PLAN: Container
  runtime (v0.8 P1).
- **Idle is measured in leases, not in quiet.** Foreground runs, background jobs and memory-review
  runs each hold a lease for their whole life, and a container with any lease is never stopped no
  matter how quiet it looks; the idle clock starts when the last lease is released.
  `containerIdleMinutes` (default 10) stops — never removes — an unleased container.
  An engine process running in the container is activity too: when any engine exec in it exits,
  the idle clock restarts (`reaper.touch` on exec close, `src/runtimes/container/exec.js`). A warm
  Claude session holds no lease of its own, but it stays up for its keep-alive after the turn
  (`SESSION_KEEPALIVE`, default 10 min, `src/engines/persistent-session.js`), and its exit at the
  end of that keep-alive restarts the clock — so after a Claude turn that left a warm session the
  container stops roughly keep-alive + `containerIdleMinutes` later (plus up to one 60-second
  sweep), not `containerIdleMinutes` after the turn. A one-shot run (Codex, or Claude with warm
  sessions off) starts the idle period when it exits.
  `containerMaxRunning` (default 8) makes room before a create or start by stopping the
  least-recently-used IDLE container; when every slot is leased it WAITS, announces the wait once,
  and after five minutes refuses with the remedy rather than killing someone's running job.
  `destroy()` removes the container, and the HOME volume ONLY on channel deletion — never on a
  rollback or a reconfiguration, so a channel switched back to the host and later returned to a
  container finds its CLI logins where it left them. → TEST-PLAN: Container runtime (v0.8 P1).
- **VS Code attaches to the channel, not a look-alike development container.** An operator runs
  `npm run vscode -- <channel id, slug, or exact name>` to start the existing channel container and
  open its identical mounted work directory through VS Code Dev Containers. The helper holds a
  signed cross-process editor lease for the lifetime of the window (including across a daemon
  restart), so neither the idle reaper nor
  the max-running eviction can stop it; stale markers are rejected by Linux process start identity
  and removed automatically. `/home/agent` is the same persistent volume the chat engines use, so
  installed tools, dotfiles and CLI logins remain identical. Codex keeps the gateway's shared
  read-write login mount. Claude keeps the safer no-copy design: the helper obtains the same normal
  subscription access-token relay as a chat turn, refreshes it while the window is open, and places
  it behind a channel-local `claude` wrapper which defers to any credential explicitly injected by
  a gateway run. Closing the window removes the live token and lease; the wrapper itself is inert.
  The lease record itself lives in daemon-owned metadata under the gateway root, never in the
  agent-writable artifact directory. → TEST-PLAN: Container runtime (v0.8 P1).
- **SSH uses the developer's current-role credential scope with shared channel history:** organization admins connect to the
  admin container/HOME and members or guests to the project container/HOME, matching ordinary
  chat turns by that person. The broker rechecks rank on refresh and disconnects on scope
  changes before preparing credentials. Per-user session files, held MCP relays and last-session
  login cleanup stay within the selected container. The existing Admin + operator-home SSH
  refusal stays enforced, with a second check on the resolved target. Connection guidance names
  the requester's scope. Claude/Qwen transcript directories and Codex session/
  archive directories share one channel-owned store across roles, while credentials, settings,
  personal integrations and native job SQLite databases remain separate. First use additively
  seeds legacy project history after its writers finish; unsafe links, conflicts or I/O limits
  fail closed and preserve the source. Legacy admin history remains private for reviewed import
  because it may contain older host-carried transcripts. Role changes keep shared native sessions
  while retiring the old warm process. Host `/sudo` transcripts are never imported into the shared
  store, and other installations/channels have separate history roots. External usage detects the
  actual shared mounts and records one channel copy, preserving unrelated legacy/private usage.
  A thread born before shared history is reset once by the harness that OWNS its session (the
  chat-visible context is replayed), even when the channel default has since moved to a harness
  without shared history such as Codex EU; the session stamp records that harness's history mode,
  so the reset never repeats. The Codex usage probe treats an index row whose rollout file is
  gone as a miss (filename scan, then an empty baseline) instead of aborting the resume, and a
  probe failure names its exit code plus an allowlisted category (`missing-file`,
  `permission-denied`, `state-database`, `timed-out`, `container-unavailable`, `unknown`) while
  the reducer's stderr stays in the daemon log.
  → TEST-PLAN: SSH runtime scope and history parity.
- **Developers SSH into a channel container, not into the host** (`docs/SSH-ACCESS.md`). A person
  registers ONE public key once from chat (`add_my_ssh_key`, bound to the identity that pasted it,
  fingerprinted like `ssh-keygen -lf`, private keys and DSA refused, RSA under 2048 bits refused);
  anyone already allowed in a channel, including a named guest, asks for or removes their own SSH
  access (`grant_channel_ssh` / `revoke_channel_ssh`, omit `user` or pass their own id/mention).
  Since 2026-12-05 their own grant is immediate only for an admin, a channel manager and a direct
  message's owner; anyone else's waits for a manager's approval card (see "A non-manager's own
  SSH access waits for a manager" above). Removal and personal key registration/removal are
  self-service. Changes for other people need a manager and are immediate for them. Grants are audited
  as the `sshUsers` policy key and never admit anyone `isAuthorized()` would refuse;
  `show_channel_ssh` prints the `~/.ssh/config` block. The connection goes to a dedicated,
  unprivileged login account on the gateway host whose sshd Match block forces the
  `cg-ssh-attach` wrapper (no pty, no forwarding, no shell; every exported key line is
  `restrict,command=` by construction); the wrapper hands the byte stream to the daemon's attach
  socket; the daemon authorizes key → user → channel → grant → not operator-home-mounted, takes a
  container LEASE for the session's whole life, writes the in-container `sshd_config` +
  `authorized_keys` into the artifact dir, refreshes the same Claude access-token relay VS Code
  attach uses (which also marks Claude's first-run onboarding done in
  `$CLAUDE_CONFIG_DIR/.claude.json`, merge-only; folder trust stays the developer's choice),
  renders the container's own environment into the session with ONE `SetEnv` (sshd starts a
  clean environment and honours only the first `SetEnv` line) plus `CG_WORKDIR`, so an SSH shell,
  a remote command and VS Code's server see what `podman exec` sees and an interactive `claude`
  opens on the relayed login; an interactive login starts in the channel's work folder
  (`/etc/profile.d/channelgate-workdir.sh`, spec 1.5.1, never for Codex's non-interactive
  `bash -lc`), and "show SSH access" prints `code --remote ssh-remote+<channel> <folder>`. **A session's
  `claude` is a chat turn's Claude** (`src/gateway/ssh-session.js`, prepared before the shell
  starts and refreshed every 20 minutes): the channel lockdown as `--settings`, the same MCP
  payload assembler a turn uses (`buildEngineMcpRuntime` with a capability signed for THAT
  developer, origin `ssh_session`, a 12-hour TTL and the `ssh` toolset — the control plane minus
  the thread-bound background, progress and approval tools) with `composio-user` for the
  developer's own accounts, `composio-agent` for the channel's and the selected catalog servers,
  `--strict-mcp-config` so the operator's own claude.ai connectors never load, and the run
  environment (`resolveEgressRunEnv` + `safeSpawnEnv`, placeholders behind the egress proxy — see
  "SSH and VS Code sessions on placeholders") sourced by the `claude` wrapper. Codex gets the
  same session through its own `codex` wrapper (QA-0925: over SSH it had no gateway MCP, no Composio
  and no secrets): the session also writes `codex-args.sh` — exactly the `-c mcp_servers.*` /
  `apps.*` overrides a chat turn's Codex gets, with a Codex-minted gateway capability and the
  Composio/Make credentials in a 0600 `codex-secrets.json` their header helpers read, never argv
  — and the wrapper sources the secrets, prepends the overrides and, when started from HOME, `/` or
  a parent of the channel folder, starts Codex in the channel folder (its `AGENTS.md`); a turn's
  sandbox/approval flags are not carried, the developer answers Codex's own prompts. As in a turn,
  `apps._default.enabled=false` keeps the shared Codex sign-in's ChatGPT connectors (`codex_apps`,
  the operator's) off except apps the channel selected, and a selected server with no safe
  definition is left out. `with-secrets <command>` runs any other command with the developer's channel
  secrets. A Codex preparation failure is reported (`codexProblem` on `ssh_session_start`) and
  never costs the Claude session. The files are per
  developer under `<artifacts>/ssh/users/<id>/`, chosen by the `CG_SSH_USER` name sshd sets from
  the developer's authorized_keys line (`PermitUserEnvironment CG_SSH_USER`), and removed when
  their last session ends, refreshed every 20 minutes AND within `CONFIG_REFRESH_DEBOUNCE_MS` of a
  configuration write that concerns the session (`src/config/change-events.js`: every channel-meta,
  user and organization-secret write emits after it commits; the broker re-prepares the sessions
  of that channel, that developer, or all of them, coalesced per session). Each refresh reauthorizes
  the key and developer against current channel metadata and serializes preparation, so secret
  additions, rotations and removals reach an already open session. Revoked access or a changed
  mounted workspace/runtime closes the session; reconnecting uses the new configuration. The login is an
  ACCESS-ONLY `.credentials.json` in the channel's config
  dir plus the operator's account record — never a refresh token — written through the relay and
  removed with the channel's last session, so an interactive `claude` shows "Claude Max account",
  the organization, the usage windows and the plan's default model instead of "Claude API".
  Every container now runs with `DISABLE_AUTOUPDATER=1`: a self-updated Claude in
  `~/.npm-global/bin` (first on the image PATH) had shadowed the pinned CLI and the wrapper.) The
  daemon then runs `exec -i <container> cg-sshd` — an unprivileged inetd-mode sshd on that
  stream, inside the container, with which the developer's own client completes a second
  handshake. So the pty, the shell, sftp, VS Code Remote-SSH and port forwards all live in the
  container's namespaces; no container and no extra host port ever listens; the channel is named
  in the ProxyCommand, so one key reaches several channels at once. A container with a live
  session is never idle-stopped or evicted, and a rebuild waits for it like for a run; a dead peer
  is reaped by `ClientAlive` in about three minutes. Each session also seeds VS Code's remote
  machine setting `files.dialog.defaultPath` with the channel's effective work folder (a custom
  folder included), so Remote-SSH's File → Open Folder starts there instead of `/home/agent`;
  the merge is best effort, follows a changed folder, and never overrides a developer's own value.
  Sessions are `ssh_sessions` rows and
  `ssh_session_start`/`ssh_session_end` events; refusals are `ssh_attach_refused` with the reason
  the developer saw. The image ships `openssh-server` (spec 1.4.0) and marks the `agent` account
  key-only (`*`, not useradd's locked `!`). It carries no SSH host private key: the package's
  post-install keys are deleted in the same build step that installs it (a later step would still
  ship them in that layer), because `cg-sshd` never reads them — it gives each channel its own
  ed25519 key and runs `sshd -h` on it. The root installer `scripts/install-ssh-access.sh`
  creates the account, the group-shared attach directory (`/var/lib/channelgate-ssh`, overridable
  with `CHANNELGATE_SSH_DIR`) and the sshd drop-in; the daemon binds its socket the minute the
  directory exists, no restart needed. The installer also asks sshd (`sshd -T -C`) whether its
  effective `AllowUsers`/`AllowGroups`/`DenyUsers`/`DenyGroups` admit the login account: an
  allow-list that excludes it gets the account appended inside the drop-in (the lists accumulate,
  the operator's file is untouched), a host with no allow-list gets no line at all, and a deny
  match stops the install naming the file to edit. The attach directory is one per host, so the
  daemon probes its socket path before touching it: a socket another process is serving is left
  alone (and taken over within a retry once that process is gone), only a file nobody listens on
  is replaced, the exported keys are written only by the daemon that owns the socket, and
  shutdown removes nothing but this daemon's own socket. → TEST-PLAN: Container runtime (v0.8
  P1); SSH installer admits the login account; SSH attach socket ownership.
- **One VS Code server per version for the whole host, not one per channel** (image spec 1.5.0).
  VS Code's remote extensions install a ~620 MB server plus a 34 MB CLI per client version into
  `~/.vscode-server`, which is the per-channel HOME volume, so every channel an editor was opened in
  carried its own copy. The image carries the pinned versions (`containers/versions.json` →
  `vscodeServers`: 1.139.0 and 1.138.0) once, root-owned and read-only under
  `/opt/channelgate/vscode-server/<commit>/{server,cli/code}`, each download checked against VS
  Code's own published SHA-256 and its `product.json` commit, a mismatch failing the build.
  `cg-init` links them into the volume on every start in both layouts VS Code looks for —
  attach-container `bin/<commit>` and Remote-SSH `cli/servers/Stable-<commit>/server` +
  `code-<commit>` (the CLI's own `log.txt`/`pid.txt` stay in the writable `Stable-<commit>` dir) — so
  an attach costs the volume kilobytes; the server's state still goes to the channel's own
  `~/.vscode-server/data`. It never replaces an install already in the volume, removes only a link
  it made that no longer resolves (a newer image dropped that version), and skips a channel that
  created `~/.vscode-server/.cg-no-shared-server`. An unpinned client version downloads its own
  server exactly as before. → TEST-PLAN: Shared VS Code servers.
- **A stale container is rebuilt before it is used, not after.** The create-time fingerprint has two
  halves. `cg.mounts` covers only what decides what the container can SEE — the work directory, the
  clean workspace, the artifact directory, the HOME volume and every bind and mask — and a mismatch
  there is never deferred: the turn waits with an initial notice and a reminder every minute for
  the runs still inside to finish, then rebuilds and continues automatically. Stop cancels the wait
  and preparation lock before spawning; preparatory waiters do not count as occupants. Running
  against mounts that point at a directory the channel has moved or deleted is not an option. A
  mismatch that is only about behaviour (a rebuilt image, a limit, the network mode) keeps the old
  deferral: the container is used for this turn and replaced at the next idle moment. "Busy" means
  someone ELSE is inside — a caller that leased the container before asking for it (every turn does,
  so the idle reaper cannot stop the environment mid-spawn) passes its own lease handle and is not
  counted against itself. Rebuilding preserves the waiting turns’ leases until their owners release
  them. → TEST-PLAN: Container runtime (v0.8 P1).
- **Nothing a channel accumulates is ever lost — including its temp files.** A container is stopped
  as a matter of routine (the ten-minute idle sweep, the max-running cap) and recreated whenever its
  create-time fingerprint changes (an image rebuild, a limit change, a network-mode flip), so the
  durability question is not "does a rollback keep my data" but "does a Tuesday". Everything a
  channel accumulates lives in one of three places, none of which the daemon deletes: the
  per-channel HOME **volume** (`/home/agent` — engine sessions, CLI logins, `npm -g`, `pip --user`,
  `pipx`, `uv`/`cargo` installs, caches), the bind-mounted work directory, and — since image spec
  1.1.0 — `/tmp` and `/var/tmp`, which are persistent rather than tmpfs. As tmpfs they were the
  ONE thing a stop threw away, a regression against the host backend, where Claude Code's
  `/tmp/claude-<uid>/…` scratchpad survives between turns. Since 2026-09-27 they are per-channel
  named volumes (`<container>-tmp`, `<container>-vtmp`, removed with the HOME volume when the channel
  is deleted); before that they were bind mounts of `<artifactDir>/{tmp,var-tmp}`, which made the
  same files visible at two paths inside the container — a mount alias Codex's bubblewrap sandbox
  refuses (its app-server socket lives under a fixed `/tmp/codex-daemon-<uid>`), so Read-mode Codex
  could run no command. Codex's socket directory itself, `/tmp/codex-daemon-<uid>`, is a 1 MB
  tmpfs of its own (0700, owned by the agent user: podman `U`, docker `uid=`/`gid=`), because in a
  whole-home Admin channel even the volume's storage — and the container's root filesystem — sit
  under the mounted home, which Codex also reads as an alias. They persist and trade the tmpfs size cap for the disk (the same deal the work directory
  already had). `/run` stays a tmpfs on purpose. The image PATH puts every place a channel can
  install into ahead of the pinned toolchain — `~/.npm-global/bin`, `~/.local/bin`, `~/bin`, then
  `~/.cargo`/`~/.bun`/`~/.deno`/`~/go` — and ships `pip`/`venv`/`pipx` with `PIP_USER=1` +
  `PIP_BREAK_SYSTEM_PACKAGES=1` so a plain `pip install <cli>` lands in the volume instead of dying
  on Debian's externally-managed-environment marker. What a channel deliberately cannot do is
  `apt`/`sudo`: the toolchain is root-owned so a channel can never replace its own engines. The
  daemon compares the built image's spec label against the one this checkout expects and names
  `npm run build:image` at boot when they differ. → TEST-PLAN: Container runtime (v0.8 P1). A
  self-update rebuilds it automatically (see *The update rebuilds the channel image*).
- **Boot reconcile and out-of-band removal.** Every engine process inside a container that survived
  a daemon restart belonged to the previous daemon, which can no longer read its stdout — restart
  recovery records unknown executions for reconciliation — so the boot sweep terminates the `run-*` and `warm-*` process
  groups of every running container of THIS install and leaves detached `job-*` groups alone,
  because a background job is meant to outlive a restart. An exec that fails because the container
  vanished underneath it (an operator `podman rm`, a host reboot) re-runs `ensureUp` and retries
  exactly once, in one place, rather than failing the turn. → TEST-PLAN: Container runtime (v0.8 P1).
- **Engine logins: per-channel where it can be, shared only where the CLI forces it.** Claude is
  never copied into a container. A configured `claude setup-token` (write-only in Settings) is used
  when present; otherwise the mode is **relay** — the container receives the current ACCESS token of
  whichever login the gateway resolved, normally the host user's own `~/.claude`
  (`src/gateway/claude-login.js`), injected as `CLAUDE_CODE_OAUTH_TOKEN` at exec. No credential mount
  at all, and no forked refresh chain: an access token cannot rotate anything, whereas a copy that
  refreshes would log the gateway out (it did, live, on 2026-09-02). The daemon's own
  `ANTHROPIC_API_KEY` is the third mode, for service installs with no login. With none of them the
  mode is **missing** and a Claude turn fails closed. Codex rewrites `auth.json` IN PLACE, so a copy
  would fork the refresh chain and one side would eventually lose the race; behind the egress proxy
  it is therefore RELAYED like Claude (an access-only file with a placeholder token, written by the
  runner — container-secrets P4), and only the legacy bridge mode or an API-key login still gets a
  shared read-write FILE mount of the gateway's real auth file. What is ISOLATED
  per channel: the whole HOME volume — CLI logins, npm prefix, dotfiles, caches, the Claude config
  dir (transcripts, prompt history, todos, shell snapshots) and `CODEX_HOME` (sessions, history).
  What is SHARED (bridge mode / API-key login only): the Codex sign-in file, and nothing else; `describe()` compares its inode so a
  container still holding a login the host has since replaced is visible rather than silently stale,
  and `/status` carries the caveat in words. → TEST-PLAN: Container runtime (v0.8 P1).
- **Inside the container, each engine's OWN sandbox is off** — the vendor-sanctioned pattern, and the
  only correct one here: a second sandbox inside a cap-dropped rootless container would need the
  nested namespaces that container forbids, and every path it names (home, the gateway root, sibling
  channels, host toolchain binaries, credential stores) is a HOST path that does not exist on that
  side of the boundary, so it would deny and allow the wrong things. Concretely: an isolated target's
  `.claude/settings.json` carries **no `sandbox` key at all** (absent, not disabled), and with it the
  workspace scan, the channel listing and the toolchain/credential carve-outs that only existed to
  build it are skipped; Codex states `--sandbox danger-full-access` for write modes and `read-only`
  in read mode (as the `sandbox_mode=` config twin on resume, where the flag is rejected), with no
  permission profiles, no `network_proxy` compilation and no `sqlite_home`. The read-only sandbox's MECHANISM is bubblewrap (the pinned CLI no longer
  honours the old `features.use_legacy_landlock` fallback, so argv names no mechanism). bwrap refuses
  to start while the process holds capabilities without being setuid, and the container's
  `--cap-add DAC_OVERRIDE,CHOWN,FOWNER` reaches the agent user as AMBIENT caps — which failed every
  Read-mode command, reads included. A container Codex run whose sandbox Codex enforces (read-only:
  not the admin bypass, not `danger-full-access`) is therefore exec'd through
  `setpriv --ambient-caps=-all --inh-caps=-all` inside `cg-exec` (spawn spec `dropCapabilities`,
  container backend only): reads succeed, writes get "Read-only file system", and the recorded
  session leader is still the engine because setpriv execs it in place. The admin bypass and write
  modes keep the caps and have no sandbox to start. Everything that is
  POLICY rather than confinement is unchanged on both backends: `permissions.allow` +
  `permissions.ask` (the shell for any channel that did not grant it — never the admin-run variant,
  which grants it), the mode →
  tool/approval mapping, `disableBypassPermissionsMode`, `autoMemoryEnabled`/`autoDreamEnabled` off,
  the MCP allowlist, `--ignore-user-config`, and the admin-only bypass. The Stop hook and every
  helper an engine spawns come from the image's `/opt/channelgate` bundle, asked for through the
  backend's `helperCommand()` — a containerized run never names a path in this checkout.
  → TEST-PLAN: Container runtime (v0.8 P1).
- **The gateway control MCP reaches a container over a unix socket, not a mount and not a port.** A
  containerized run has no `gateway.db`, no config directory and no daemon port — the three things
  the stdio gateway MCP server depends on — so the daemon serves the control plane ITSELF on
  `<gateway root>/run/mcp.sock` (directory 0700, socket 0600), bind-mounted read-only at
  `/run/channelgate`, and the image ships a dependency-free stdio↔socket bridge the engine spawns as
  an ordinary MCP server. A socket rather than HTTP because it needs no address: it works for a
  `--network none` channel, behaves identically on rootful docker, rootless docker and podman, and
  needs no bearer in a URL — and because Codex cannot consume a header-bearing HTTP MCP server
  anyway (every remote MCP is already bridged to stdio for it), so an HTTP control plane would have
  needed a bridge regardless. → TEST-PLAN: Container runtime (v0.8 P1).
- **The socket's wire protocol is one line, then MCP.** The client writes a newline-terminated hello
  (`{channelgate:"hello", v:1, service:"gateway"|"composio-sdk"|"remote-mcp", cap, engine, toolset,
  progressReport, args, framed}`) and the daemon answers on the same socket with the MCP stream,
  preceded — only for a client that opted into `framed` — by one `{channelgate:"ready"}` line. A
  refusal is ALWAYS announced as `{channelgate:"error", reason}` before the socket closes, so the
  engine's MCP startup log shows why instead of an unparseable JSON-RPC frame; the bridge prints it
  on stderr and writes nothing to stdout. A hello that is late (2 s), oversized (64 KB), malformed,
  names an unknown service, or carries a capability this daemon did not sign is refused. Each
  connection gets its own MCP server instance. → TEST-PLAN: Container runtime (v0.8 P1).
- **Identity on that socket is the signed capability and nothing else.** `toolset` and
  `progressReport` are SIGNED claims, so a container cannot widen its own tool surface by setting an
  environment variable — the memory reviewer's one-tool grant holds even though the bridge's env
  says nothing about it — and the capability is re-verified at every tool call, exactly as the stdio
  server does. Minting and verification now happen in ONE process, which permanently retires the
  aud/secret-skew class the child-process path had to defend against. `CG_APPROVAL_SECRET` and
  `CG_PORT` are deliberately absent from a container: the in-process server calls the daemon's own
  background/approval/restart handlers directly, so a container holds no loopback IPC credential and
  there is no `/internal/*` route for it to reach. Composio **SDK mode** is a second SERVICE on the
  same socket rather than a second process, because its organization key lives in gateway settings a
  container cannot see. An unbindable socket path (over the 100-byte `sockaddr_un` budget, a
  read-only root) logs one line and never fails the boot — container runs then fail closed with
  their own message. → TEST-PLAN: Container runtime (v0.8 P1).
- **A remote MCP credential never enters a channel container (container-secrets P1).** The three
  header-bearing remote servers a run may receive — `composio-user` and `composio-agent` (legacy
  token mode and an explicit `endpoint.url` + `endpoint.headers`), and
  `make-toolbox` — used to reach a containerized engine WITH their token: Claude's `cg-mcp-*.json`
  and Codex's per-run secret bundle (plus its `http_headers_helper` scripts) sit in the artifact
  dir, which the container bind-mounts read-write, so any process in the box could read them. On an
  isolated target they are now a third socket service, `remote-mcp`: the engine's entry is the same
  socket bridge the gateway entry uses (`CG_MCP_SERVICE=remote-mcp`, the server NAME as its
  argument; Codex reaches it through the secret-env-bridge so the capability still comes from the
  0600 bundle), the signed capability's optional `remoteMcps` claim lists the names, and the real
  URL + headers are registered in the daemon's in-memory registry
  (`src/mcp/remote-mcp-registry.js`) under the capability's `jti`, for exactly the capability's
  lifetime at most (a turn's 6 h, an SSH session's 12 h; ≤ 16 servers, header values ≤ 8 KB,
  never logged) and usually far less: the minting turn holds it until it settles, every open relay
  connection holds it too, and it goes when the last hold is released — so a cold turn's grant
  ends with the turn, a warm Claude process keeps its grant exactly as long as its bridge
  connections stay open, and a turn that merely reused a warm process drops its own unused grant.
  An SSH refresh releases the previous preparation's grants (a `claude` already running keeps
  its relays through its open connections); the developer's last session ending drops them all;
  clearing a personal Composio token (`clear_my_*_token`, or the admin UI) drops every
  grant minted for that person's runs at once. A hello is relayed only when the claim names the
  server AND the daemon holds a live registration for it; at most 8 relay connections per grant
  and server exist at once (a slot is held until the upstream dial has settled, so hello-then-hang-up
  cannot fan out dials), and a container that hangs up mid-dial never leaves the upstream client
  open. The daemon dials the server (Streamable HTTP, HTTP+SSE on a 4xx; https only; a network
  error or a 502/503/504 is retried once after a second, and a failed dial is logged daemon-side
  with the server name and the upstream status only — `upstream HTTP 502` / `network error`) and forwards
  `tools/list` and `tools/call`, re-authorizing each, passing the engine's cancellation upstream and
  upstream progress back (`src/mcp/remote-relay.js`). Refusals are fixed sentences that quote no
  URL, header or upstream error; a failed forwarded request reaches the engine as `remote MCP
  request failed` unless the remote itself answered with a JSON-RPC error, which passes unchanged.
  A gateway hello carrying arguments (a pre-1.6.0 image's broker dropped the relay selection) is
  refused with the rebuild remedy instead of serving the control plane under a relayed name. Codex's container bundle now holds ONLY
  `gatewayCapability` and no headers helper is written; an SSH session's `mcp.json` and Codex
  bundle follow the same rule. The warm pool's fingerprint carries a value-free sha256 digest of
  each relayed URL + header, so a rotated Composio or Make token still retires the warm process.
  A remote the relay cannot carry — plain http (a `COMPOSIO_MCP_URL` override) or
  a malformed header (not text, over 8 KB, a line break, a bad name, more than 16) — is dropped
  from an isolated run on its own and named in the skipped-MCP note; the rest of the turn is
  unaffected and the token is never handed to the container instead. Host (sudo) targets keep the direct http entries and headers
  helpers byte for byte. Image spec 1.6.0 (the image's broker forwards `CG_MCP_SERVICE` /
  `CG_MCP_SOCKET`). Where the egress proxy is the container's network (below) it also decides whether
  the container can reach those endpoints at all with a credential of its OWN; either way it can no
  longer read the gateway's. → TEST-PLAN: Remote MCP relay (container-secrets P1).
- **The egress proxy core (container-secrets P2).** `src/gateway/egress/` is an in-house HTTP/1.1
  proxy in Node built-ins only, served per connection over a unix socket the caller owns (the
  socket PATH is the channel identity): `CONNECT` → the destination policy → a TLS-terminated
  tunnel with a leaf from the per-deployment CA (`ca.js`: created once under
  `config/egress-ca/`, `ca.key` 0600, ECDSA P-256 leaves for 24 h in a 512-entry LRU) → every
  request forwarded over https to the PINNED address with the CONNECT host as SNI, headers swapped,
  bodies streamed unbuffered, WebSocket upgrades swapped then piped, absolute-form plain http
  forwarded, and a raw CONNECT tunnel (no TLS termination) for declared SSH/Postgres host:ports.
  The policy (`policy.js`) resolves EVERY address and refuses a destination when any of them is
  loopback, private, link-local (the metadata address included), CGNAT or reserved — IPv4-mapped
  forms too — then dials the first address as a literal, so DNS rebinding is useless; mode off
  admits only engine hosts. A placeholder (`placeholders.js`: `cgph_<o|c|p|r><32 base32>`, 160
  random bits; an `sk-ant-oat01-` shape for engines that check one; a `supabase` hex shape,
  `sbp_c9f0c9f<scope digit><32 hex>`, for `SUPABASE_ACCESS_TOKEN`, because the Supabase CLI refuses
  any token that is not `sbp_` + 40 hex digits before sending a request — its 40 digits are the 20
  bytes the core's base32 encodes, so the detector maps it back to the core the grant is keyed by,
  and a live grant minted before the shape existed is replaced once; `hex-placeholder.ts`, the
  catalog's `swap.shape`) is swapped (`rules.js`) only on
  a declared host, in a declared header, at a declared position (bearer, raw, the password or user
  half of Basic), never partially, never across a Host-header mismatch, over plain http only when
  the grant opts in, in query parameters only when listed; anything else is forwarded unchanged. A
  `canUse` refusal answers 403 naming the secret and the reason (never naming it for a placeholder
  presented from another channel). Every request is PINNED to the approved host: inside a tunnel an
  absolute-form request line is 400 `absolute-form-in-tunnel`, a Host header naming another host
  than the CONNECT/URL host is 403 `host-mismatch` (no domain fronting), a request without Host is
  never swapped into, and the upstream always receives the approved host. A swapped request asks
  for `accept-encoding: identity`, and its response is scrubbed (`scrub.js`) of every swapped value
  in the header values and in any body that is text-like or declares no type — including a non-101
  answer to an Upgrade, now sent through Node's HTTP client — even across chunks; declared binary
  bodies pass through. A body the upstream compresses anyway (gzip, deflate in either framing, br,
  zstd) is decoded as it streams (`decode.ts`), scrubbed and sent on without `content-encoding`,
  so a compressed echo no longer returns the real value (security review 2026-12-05,
  recommendation 17). A response is never altered on a guess: the first raw bytes (at most 1 MiB)
  are held until the decoder produces output, and a body whose header lies, that fails before
  that, or that is empty goes out byte for byte with the upstream's own headers; a failure after
  decoded bytes were sent drops the response instead of ending it short. Stacked codings and
  codings Node cannot decode still pass through unscrubbed, as does everything on a request that
  swapped nothing. Deadlines and caps: DNS 5 s (504 `dns-timeout`), 16 destination decisions in
  flight per channel (503 `too-many-lookups`), connect 15 s, response headers 60 s after the request
  was sent (504). Upstream TLS is verified (`rejectUnauthorized`) against Node's roots plus the
  host's CA bundle. Audit events carry names, counts and reasons only. HTTP/1.1 only (ALPN), request
  bodies are never swapped, trailers are dropped. → TEST-PLAN: Egress proxy, placeholders and
  `--network none`.
- **A channel cannot call the gateway that runs it (security review 2026-12-05, recommendation
  9).** The gateway's Public URL is a public destination, so until this rule a container with the
  network on could call back into its own gateway: the run API with a key it was handed or minted,
  the admin API, an approval link, an upload or editor page, the skills endpoint. The egress proxy
  now recognizes the gateway itself (`src/gateway/egress/self-destination.ts`, fed by
  `gatewaySelf()` in `service.js` on every decision, so a changed Public URL applies at once): by
  NAME — the Public URL's host and every other non-loopback host the web server answers its API
  for (an external bind host, `CG_ALLOWED_HOSTS`) on the Public URL's port, 80, 443 and the
  gateway's own listening port — and by ADDRESS — the gateway's own listening port on one of this
  machine's interface addresses or on an address one of those names resolves to, whatever DNS name
  led there. Such a connection is always TLS-inspected, and every request on it is checked before
  anything is sent or swapped: only a public file link passes (`GET`/`HEAD` on exactly
  `/f/<token>`, matched as sent — no escapes, dot segments, doubled slashes or path parameters);
  everything else, WebSocket upgrades included, is `403 gateway-self` with a sentence that says
  why and is audited as blocked. A raw tunnel to the gateway (declared pass-through or an
  admin-approved private destination) is refused at CONNECT, because no path can be checked in it.
  The channel's network switch still answers first (`network-off`). When the Public URL has a
  path (`https://example.com/gateway`), only that path is the gateway: the rest of that site stays
  reachable, but only for plainly written paths. Other services on the same host or name, on
  other ports, are untouched, and so is another gateway's address. Nothing in a channel needs
  the gateway's HTTP surface: gateway state is read and changed through the control MCP. Not
  covered: a channel with the admin-set `rawNetwork` or the legacy `bridge` egress mode has a
  network of its own and never passes this proxy; an authorized `/sudo` host thread is outside
  the container by design. → TEST-PLAN: Egress hardening.
- **Channel containers run with `--network none` behind the egress proxy (container-secrets P2).**
  The gateway setting `containerEgressMode` (Settings → Container runtime) is `"proxy"` by default:
  every channel container is created with no network of its own, its channel's egress socket
  directory (`<root>/eg/<12 hex of sha256(platform|slug)>/egress.sock`, 0700/0600 — NOT under the
  `run/` dir every container mounts) bind-mounted read-only at `/run/channelgate/egress`, and the
  CA trust bundle (`<root>/run/egress-ca.pem`, the host's system roots + the egress CA, written in
  place at boot so a running container's file mount stays current) at
  `/run/channelgate/egress-ca.pem`. `cg-init` starts the image's forwarder (`bin/cg-egress.mjs`, a
  verbatim copy of `src/mcp/egress-forwarder.js`) on `127.0.0.1:3128` under `CG_EGRESS=proxy`; it
  pipes each connection to the socket and RESETS the client when the daemon is unreachable. One
  helper (`src/runtimes/container/egress-env.js`) sets `HTTP(S)_PROXY` (both cases), `NO_PROXY`
  (loopback), `NODE_USE_ENV_PROXY=1`, ten CA variables (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`,
  `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `PIP_CERT`, `NPM_CONFIG_CAFILE`,
  `CARGO_HTTP_CAINFO`, `AWS_CA_BUNDLE`, `DENO_CERT`) and `CG_EGRESS`, and removes `ALL_PROXY` — at
  create time, FORCED in every exec env-file (a daemon `HTTPS_PROXY` cannot route a run around the
  proxy) and in the gateway-owned last group of the Claude and Codex env; every one of those names
  is a reserved secret name. Chromium gets `--proxy-server` and the CA's SPKI pin through
  `AGENT_BROWSER_ARGS`. The daemon's service (`src/gateway/egress/service.js`) starts right after
  the control socket; a failure logs ONE line and leaves the boot running, and every proxy-mode
  run, background job and SSH container then fails before spawning with `egress proxy unavailable:
  …` and the remedy — a down proxy never opens the bridge. `ensureUp` binds the channel's listener
  before creating or starting the container, holds at most 256 connections per channel socket, and
  at boot re-binds the listener of every proxy-mode container that kept running across the restart
  (a recovered job, an attached editor or a process left from an SSH session keeps its network).
  The forwarder half-closes cleanly (`allowHalfOpen` both ways) and logs to `/run/cg/egress.log`.
  The network mode is in the MOUNT fingerprint too, so a network change (clearing `rawNetwork`) is
  never deferred behind running work. Per request the policy reads the channel's CURRENT
  meta: *Allow network* off admits the engine endpoints (Claude, Codex, a configured Qwen endpoint)
  and the remote MCP hosts this channel's runs were handed; on admits any public destination; raw
  tunnels go to `github.com:22` and the admin-declared `egressRawHosts` on 22/5432/6543; an exact
  `host:1433` entry grants only that Azure SQL port. Every CONNECT 200 names its tunnel in an
  `X-ChannelGate-Tunnel` header (`raw` for a declared host:port, `inspect` where TLS is terminated);
  `cg-egress-connect` uses it to refuse a non-TLS client on an inspected tunnel with the reason and
  the `allow_channel_ssh_host` remedy instead of a silent drop (a server-speaks-first client gets
  the same line as a hint after five seconds). Runtime image spec 1.6.4 carries that helper. Audit rows
  (`egress` events) only for a swap of a channel/organization/personal secret, a refusal, a blocked
  destination or a raw tunnel — the relayed Claude login's swap on every API call is only counted
  (`egressStatus()`, `/api/health` → `containerRuntime.egress`), and so is a request whose only
  refusal is an engine-login relay refused `channel-idle` (an idle warm process's telemetry). Two escapes, both reported as
  advisory everywhere: the LEGACY `containerEgressMode = "bridge"` (the open bridge and raw values,
  for a host that cannot run the proxy) and a channel's admin-set `rawNetwork` (the bridge beside
  the proxy, proxy env still set). Switching either recreates the container at its next idle moment
  (the network mode is in the create-time fingerprint; the egress mounts are in both).
  → TEST-PLAN: Egress proxy, placeholders and `--network none`.
- **A proxy-mode container holds placeholders, not secrets (container-secrets P2).** Every spawn site
  — a turn, a background job, the memory reviewer — resolves its environment through
  `resolveEgressRunEnv` (`src/gateway/egress/grants.js`): a secret with a swap rule becomes its
  placeholder, stable per (scope, channel, owner, name) in migration 30's `egress_grants`
  (organization: shared by every channel; channel; personal: per channel AND author) — the table
  never holds a value. Rules are built in for credential NAMES (`catalog-rules.js`, fed by the CLI
  catalog's new `swap` blocks: GitHub tokens and PATs on api.github.com / github.com /
  uploads.github.com / *.githubusercontent.com incl. Basic-password for git over https; Vercel and
  Supabase access tokens; Make API keys with `Token <key>` or x-api-key; `COMPOSIO_API_KEY`) or
  declared by an admin on the entry ("Used on hosts" in the admin secrets editor, `hosts`/
  `headers`/`format` on `set_secret`: ≤ 16 DNS names or `*.suffix`, ≤ 8 lowercase headers, one of
  bearer/raw/basic-password/basic-user), kept across a value rotation. Configuration names
  (`GH_REPO`, `VERCEL_ORG_ID`) and raw-protocol passwords (`SUPABASE_DB_PASSWORD`) have no rule.
  **A name without a rule is decided by its kind (2026-09-27, `secretExposure`; errs HIDDEN when
  unsure):** READABLE when a name word marks a password, mail or signing secret (PASSWORD, PASS,
  PWD, SMTP, IMAP, SIGNING, HMAC, ENCRYPTION, SSH…), a database word appears and the name does NOT
  end in TOKEN/KEY (REDIS_URL readable, UPSTASH_REDIS_REST_TOKEN hidden), it ends in a local-signing
  pair (WEBHOOK/AUTH/APP/JWT/SESSION/COOKIE_SECRET, SECRET_ACCESS_KEY, STORAGE_KEY, ENCRYPTION_KEY),
  it is a known whole name (PGPASSWORD, NEXTAUTH_SECRET, KUBECONFIG…), its last word marks
  configuration (…_ID, _REPO, _ORG, _REGION, _USER, _URL…), or its value is a URL or a file path;
  otherwise HIDDEN — STRIPE_SECRET_KEY, API_SECRET and *_CLIENT_SECRET included. A readable name is
  injected raw and flagged `unprotected` — or withheld under `containerEgressSecretsStrict`
  ("Withhold automatically readable variables"). An explicit stored `exposure: readable` choice
  permits raw injection even in strict mode, only for the winning scope's entry. Automatic or
  hidden password classification does not grant this exception. `list_secrets` separates explicit
  readable entries from automatic withholding and respects conversation → personal → organization
  precedence in its summary; listings never reveal values. Readable output follows the existing
  visibility policy. Returning to hidden/auto takes effect at the
  next spawn. Existing scope authorization and readable approval cards still apply.
  → TEST-PLAN: Explicit readable secrets in strict mode. A hidden one gets a placeholder behind an **approval rule**: a
  credential-like header or query parameter (the known auth headers, or a name with auth, token, key,
  secret, session, signature…), the bearer/raw/Basic positions, and only the servers an admin
  approved for that secret (`approvedHosts` on its entry, kept across a rotation). Presented to any
  other server the proxy answers 403 `secret-refused` "…has not been approved for <host> yet, so
  nothing was sent" and posts ONE durable card per secret+server in the channel's live thread
  (`src/gateway/secret-host-approvals.js`, kind `secret_host`, requiredTier admin — the run's own
  author never approves their own leak), at most 5 pending per channel and none again for the same
  secret+server within 10 minutes (a deny or a loop does not re-post). The card names the secret's
  VERSION (`setAt`): approved after the secret was deleted and re-created or re-set, it applies
  nothing. Approving records the host on the secret, effective within the 5 s grant cache, for every
  later run, schedule and SSH session. Never for a model API (the engines' and any configured Qwen
  endpoint; checked even for an approved host, since a swapped value there would land in the model's
  context), never for a wildcard, and a channel binding or liveness denial still wins over asking.
  With no live thread (an SSH session or a job alone) no card is posted and the 403 says "No
  conversation is active in this channel to post an approval card in, so none was posted"; an admin
  uses `allow_secret_host` from the conversation's chat. **Card only for an attributable request
  (2026-12-02):** the egress socket identifies only the channel and the channel's placeholders are
  shared by every process in its container, so the proxy cannot tell which live work made the
  request. The card goes in a turn's thread under its person only when that turn is the ONLY live
  work in the channel (its own background jobs — same thread and person — aside). With two or more
  live turns NO card is posted (it used to go to the most recently started turn, so the card and
  the automatic continuation after Allow could land in another person's thread under their name),
  and the 403 says "Several conversations are active in this channel, so no approval card was
  posted … An admin can approve <host> for this variable with allow_secret_host; retry the request
  once it is approved." With one turn beside other live work — another thread's or another
  person's background job, a memory review, any SSH session, an attached editor window — no card
  either, and the 403 says "Other work is running in this channel besides one conversation … so no
  approval card was posted" with the same advice. The proxy reads that decision once per refusal
  and hands it to the card request (`egress/service.js secretHostApprovalHooks`,
  `liveness.approvalTurnIn`), so the 403 text and the card always agree. A request refused for
  several reasons gets one sentence per reason (the approval sentence, then e.g. "The credential
  MY_TOKEN may not be used right now (owner-not-live).").
  → TEST-PLAN: SECRET-HOST-CONCURRENT-01. `set_secret_mode` (hidden/readable/auto;
  conversation = its managers, organization = admins, personal = the owner — but making a personal
  secret READABLE needs an admin's click, so a recruited bystander cannot approve it) overrides the
  kind; `list_secrets` and the admin secrets page show "hidden (placeholder); approved servers: …" /
  "readable (raw)". Request bodies and URL paths are never rewritten.
  **The admin console's Variables tables switch a stored variable between secret and readable
  (2026-11-28)** for organization, conversation and personal variables without re-entering the value.
  Each row has **Make readable** (it confirms first, because programs then receive the raw value, which a
  private or decryption key used outside HTTPS needs) or **Make secret** (applies at once; a
  password-like variable stays readable and the hint says why). The change goes through `PATCH
  /api/org-secrets/:name`, `/api/channels/:channelId/env/:name` or `/api/users/:userId/env/:name`
  with `{ exposure: "readable" | "hidden" | "auto" }`. These routes refuse a body that carries a value or
  an unknown mode, never read or return the value, and audit `secret_mode_set` with the scope,
  name and mode only. The next run receives the change.
  **Adding a variable asks one thing (2026-09-28): is it a secret?** The Slack add-variable form
  (titled *Variables* — the menu button, footer, Settings tab and admin UI say "variables", since a
  readable value is configuration as often as a secret) and the admin editor carry a single
  **Secret** checkbox, ticked by default, plus an optional **Allowed domains** field (2026-09-28)
  that restricts a secret to exactly those domains — no approval cards, never sent anywhere else,
  and naming any makes the variable a secret; for a name the catalog does not know it swaps in any
  credential-like header or query parameter there (not only Authorization), never on a model API.
  Empty keeps the stored list and leaves servers to first-use approvals. There is no mode field — the
  gateway does the rest. Ticked stores `exposure: hidden`: a placeholder whose servers admins approve on first use, or
  the built-in rule for a known name — and a variable whose name or value says it is used outside
  HTTPS (SMTP, database, signing key, configuration) is kept READABLE automatically, because a
  placeholder could never work there (the row says "kept readable although hidden was chosen"). Unticked
  stores `readable`. A stored "Used on hosts" rule is kept (still settable through `set_secret`
  `hosts`, which also takes `mode`). Every row shows how containers receive it and why (🔒 hidden —
  approved for … / each new server asks an admin once; 👁 readable (auto: it looks like a password…)). The proxy resolves the CURRENT
  value per request from the store that owns it (rotation is live; the relay cached 60 s), and only
  while `canUse` passes: the placeholder's own channel (the organization's from any), live work in
  that channel (a turn, a job, a review or an SSH session — `liveness.js`), and for a personal
  secret its OWNER live there with NO other person's turn, job or SSH session live there (403
  `another-author-active` / `another-person-ssh-session`; a memory review is ownerless and pauses
  nothing). Removing a secret revokes its placeholder (the config-change listener, every run's own
  reconcile — keyed by the STORED names, so a secret that briefly resolves empty keeps its
  placeholder — and the resolver itself); re-adding mints a new one. Limits: a Qwen provider key and
  a daemon `CODEX_API_KEY` still reach a proxy-mode container raw (Codex's own sign-in is the shared
  `auth.json`, a later phase), a self-hosted Qwen endpoint on a private address is refused by the
  proxy, and an admin should never declare a multi-tenant suffix such as `*.vercel.app` as "Used
  on hosts" (the editor and `set_secret` say so). The relayed Claude login becomes the channel's relay placeholder in
  the `sk-ant-oat01-` shape (`containerClaudeCredential`), swapped on `api.anthropic.com` only.
  The per-attempt credential note names each protected name with its hosts, the unprotected ones
  and the withheld ones; `list_secrets` and the admin listings show "protected via egress proxy
  (hosts)" / "unprotected (raw)"; the output redactor keeps every REAL value and every placeholder; `run_config` records
  `networkEnforced`, `egress` (`proxy` / `proxy+raw` / `bridge` / `unavailable` / `host`) and the
  unprotected/withheld names. → TEST-PLAN: Egress proxy, placeholders and `--network none`.
- **Thread-scoped settings (variables, MCP connections, skill additions).** A thread can carry its
  own settings beside the channel's, stored per section in `thread_overrides`
  (`src/gateway/thread-settings.js`, kinds `settings_secrets` / `settings_mcp` / `settings_skills`,
  each written whole with a compare-and-swap) and written today from Teams' **Apply to thread**.
  They never rewrite channel metadata, the shared `.claude/skills/` tree, mounts, tool policy,
  network or access. **Variables** are placeholder-only: a thread variable needs a fixed
  destination (a known credential name's catalog hosts or declared "Used on hosts"); a readable
  value or one that would need per-server admin approval is refused on write and stays
  channel-only. At run time it wins over the channel/personal/organization variable of the same
  name in that thread only, as a `thread`-scope egress placeholder (grant keyed by channel AND
  thread key) that the proxy swaps on its hosts only while work of that thread is live and NO other
  work is — another thread's turn or job, a memory review, any SSH session or an attached editor
  pauses it (403 `thread-not-live` / `another-thread-active`). Outside a proxy-mode container (the
  legacy bridge, a `/sudo` host run) it is withheld and its name is not filled from another scope;
  the per-attempt note lists it as withheld. A thread can also hide a variable: it is then
  injected from NO scope in that thread (no personal or organization value stands in). A stored
  variables or connections row that can no longer be read fails closed: turns and background
  jobs in that thread are refused with the remedy (Follow channel resets it) instead of running
  with the conversation's values. Residual, shared with personal placeholders: a process another
  thread's work left running untracked in the same container (`nohup … &`) is not live work, so it
  could read and use the placeholder while this thread is the only registered work.
  The proxy re-reads the thread's store on every swap, so a removal (or a deleted row) revokes the
  placeholder at once; values are redacted from replies, streams and job output and never appear in
  a card, listing, log or grant row. **MCP connections:** the thread may replace or disconnect the
  conversation's Composio (`composio-agent`) and Make connections (in Composio SDK mode a thread
  cannot have its own account: refused on write, and a stored thread choice withholds the
  conversation's session there); Cloud MCP selections and **skills**
  are ADDITIONS on a thread grant tier that joins the run's effective grants only (per-run overlay
  and MCP config, so sibling threads never see them), filtered like the shared tiers (no personal
  skill, directly or by `requires:`). A thread never removes a channel or organization grant, and
  only an administrator can clear a thread's Cloud MCP additions (Follow channel included).
  **Background work** inherits exactly the thread that launched it: the run capability signs a
  `settingsThreadKey` claim (only a prefix of the run's own key), background agents, their
  continuations and shell jobs record it, resolve the thread's settings at their OWN spawn and
  mark liveness under it. → TEST-PLAN: Teams batch settings and thread overrides.
- **SSH and VS Code sessions on placeholders (container-secrets P3).** A developer's SSH session
  resolves its environment through the same `resolveEgressRunEnv` a turn uses (this channel, the
  developer as a trusted principal, the session's target), so behind the egress proxy the session
  `env` file under `<artifacts>/ssh/users/<id>/` exports a `cgph_…` placeholder for every ruled
  secret; an unruled one stays raw and flagged (withheld under strict mode). The status line and
  `ssh_session_start` report `secrets` as `{ name, scope, protected }`. Claude's access-only
  `.credentials.json` and the host-side `<artifacts>/vscode/claude-token` hold the channel's relay
  placeholder (`containerClaudeCredential`; expiry, scopes, subscription and rate tier stay the
  real login's), and the token file is now removed when the channel's LAST SSH session ends, not
  only when the `npm run vscode` launcher exits. Because sshd starts a clean environment, the
  complete `egressEnv(target)` map plus `AGENT_BROWSER_ARGS` and a gateway-owned
  `GIT_SSH_COMMAND="ssh -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'"` ride the
  session's ONE `SetEnv` line (from the target's own plan, over a stale create-time value;
  `ALL_PROXY` dropped) and lead the session `env` file after an `unset ALL_PROXY all_proxy`, so
  `. "$CG_SESSION_ENV"` re-asserts them. `cg-egress-connect` (image spec 1.6.0, unreleased, no
  separate bump: a POSIX shim over `bin/cg-egress-connect.mjs`, staged verbatim from
  `src/mcp/egress-connect.js`, node built-ins only) speaks `CONNECT host:port` to the in-container
  forwarder and pipes stdio, so `git@github.com` works through the proxy's raw tunnel (github.com:22
  and the declared raw hosts, Allow network on); a refusal is one stderr line with the proxy's
  reason and exit 1. The proxy cannot inject an SSH key. The session's `session.md` names the proxy,
  the CA bundle, the protected/unprotected/withheld names, the personal-scope pause rule and the
  ProxyCommand — never a value or a placeholder. Personal pause: `resolveEgressRunEnv` returns
  `personalPaused` when the author holds personal placeholders and a DIFFERENT person's SSH session
  is open in the channel (`liveness.otherSshOpen`, which reads the broker's `liveSshSessions()` —
  the session is registered before its files are prepared), and the per-attempt credential note
  then says those names are paused (the proxy answers `403 secret-refused …
  another-person-ssh-session`). An operator's `npm run vscode` window — its own process, so no
  liveness mark — keeps channel, organization and relay grants swapping through its signed editor
  lease (`canUseGrant`), never a personal one. `show_channel_ssh` and the `gateway-usage`
  administration page say so. → TEST-PLAN: SSH and VS Code sessions on placeholders
  (container-secrets P3).
- **The Codex login is relayed, not mounted (container-secrets P4).** Behind the egress proxy a
  channel container no longer bind-mounts the operator's real `~/.codex/auth.json` (refresh token
  included, one file shared by every channel). Before every Codex spawn — turn, failover, background
  agent, schedule, update smoke — and when an SSH session is prepared, the runner writes an
  ACCESS-ONLY `/home/agent/.codex/auth.json` into the channel's own HOME volume through the backend's
  new optional `writeHomeFile` (staged 0600 through the artifact dir, `mv -f` into place, refused
  while the destination is still a mount): `auth_mode: "chatgpt"`, the access token = the channel's
  relay placeholder in JWT SHAPE (`placeholders.js`: the real token's header and claims — plan,
  account, expiry, which the CLI reads locally — with `cgph_r…` as the signature segment, because
  codex-cli rejects a non-JWT), the id_token's claims with a non-signature, the account id,
  `refresh_token: ""` and `last_refresh` = now. The proxy's new `jwt` format replaces the WHOLE token
  with the live access token in the Authorization header on `api.openai.com`, `chatgpt.com` and
  `auth.openai.com` only (grant `relay`/`CODEX_ACCESS_TOKEN`, 60 s cache, channel-live liveness like
  Claude's); a jwt grant never swaps a bare placeholder and a bearer grant never a JWT-shaped one.
  The daemon owns the refresh (`src/gateway/codex-token-relay.js`, the twin of
  `claude-token-relay.js`): when the access token has less than 48 h left it runs one cheap
  `codex exec --ephemeral --ignore-user-config -m gpt-5.6-luna` turn in the login's own `CODEX_HOME`
  under a keyed lock, and backs off 6 h when the CLI declines to renew a still-valid token. The
  container's Codex mode is `relay` (`credentialError` refuses a run with no relayable ChatGPT
  sign-in, naming `codex login`); the mount leaves the fingerprint, so each container is recreated
  once. `cg-init` removes, under the proxy, a leftover Codex login carrying a refresh token (never a
  mounted file). Still the shared file (the documented remaining exposure): the LEGACY bridge egress
  mode and an API-key `auth.json`; a daemon `OPENAI_API_KEY`/`CODEX_API_KEY` still rides the
  container env raw. Spike: codex-cli 0.156.1 runs a turn on an access-only file, does not refresh on
  `last_refresh` age, and a refresh attempt with the empty refresh token is rejected (400
  `empty_string`). → TEST-PLAN: Codex login relay, strict secrets, static check (container-secrets P4).
- **Daemon login refresh attempts are observable for Codex and Claude.** Both relay refresh
  paths emit one `[codex-relay]` / `[claude-relay]` `host refresh turn` start record immediately
  before spawn and one terminal record with the same random attempt ID. Records carry only
  phase, outcome and expiry before/after when available. Outcomes distinguish `renewed`,
  `unchanged`, `unreadable`, `nonzero-exit`, `spawn-error` and `timeout`; error followed by close
  produces only one terminal record. CLI stdout/stderr, exception messages, account claims,
  file paths and tokens are never included. Existing refresh thresholds, serialization and
  Codex's six-hour unchanged-valid-token backoff remain in force. → TEST-PLAN: Relay refresh
  observability; Codex login relay live refresh gate (CDX-05).
- **Unruled secrets are withheld by default on new installs (container-secrets P4).**
  `containerEgressSecretsStrict` reads an absent value as ON, and the daemon stores it once at boot:
  `true` for a brand-new install, `false` for an install whose operator had configured it before
  this release (read before the first-boot password is saved), so an upgrade never silently
  withholds a secret a working channel uses; a stored choice is never changed. `list_secrets` ends
  with a **Finding** line naming every listed secret that has no egress rule and what happens to it
  (withheld under strict unless explicitly made readable, raw otherwise, raw today under the legacy
  bridge) and how to declare its hosts; explicit readable entries are reported separately and the
  settings UI explains the exception. → TEST-PLAN: Codex login relay, strict secrets, static check
  (container-secrets P4).
- **A static check keeps secrets out of the artifact dir (container-secrets P4).**
  `npm run check:static` runs `scripts/static-secret-writes.mjs` over `src/`: a `writeFile*` /
  `appendFile*` / `writePrivate` / `writeSecretFile` call whose path mentions `artifactDir`,
  `runArtifactRoot`, `sshUserDir`, `sshUsersDir`, `channelArtifactDir` or a name derived from one
  (to a fixpoint, per file) fails the check when its content mentions `composioUserToken`,
  `composioToken`, `makeToolboxKey`, `relay.token`, `resolvedRunEnv` or
  `realValues`; a reviewed exception says `static-check: allow-secret-artifact-write <why>` (today
  only the VS Code token file, which holds the relay placeholder behind the proxy). The retired
  `src/mcp/remote-secret-bridge.js` and its `mcp-remote` runtime helper are gone: since the P1
  relay nothing bridged a remote MCP through them. → TEST-PLAN: Codex login relay, strict secrets,
  static check (container-secrets P4).
- **Egress QA campaign fixes (2026-09-27).** `AGENT_BROWSER_ARGS` is comma-joined
  (`--proxy-server=http://127.0.0.1:3128,--ignore-certificate-errors-spki-list=<hash>`), the
  separator agent-browser 0.36.0 splits on (a newline is too, but an SSH session's `SetEnv` line
  drops control characters). The container backend removes `cg-mcp-*.json`,
  `cg-mcp-review-*.json`, `cg-codex-secrets-*.json` and `cg-codex-secrets-*.headers.cjs` older than
  six hours from a channel's artifact dir and its `run/` before every create/start and, for running
  containers, at boot (`src/runtimes/container/stale-run-files.js`; lstat, links skipped; one
  `[container] swept N stale per-run credential file(s) from <slug>` line). An idle channel's
  engine-relay refusal is counted, not written as an `egress` row. A proxy-mode Codex spawn gets
  `NODE_OPTIONS=--disable-warning=UNDICI-EHPA`, and the Codex runner drops Node's `[UNDICI-EHPA]`
  warning and its `--trace-warnings` hint from the status-row note and every failure sentence (the
  raw `details.stderr` keeps them). A proxy-mode Claude spawn gets `DISABLE_TELEMETRY=1`
  (gateway-owned, applied last, a reserved secret name), so an idle warm engine sends no telemetry;
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is deliberately not set (it would also drop feature
  flags, the version lookup and claude.ai plugin downloads). Codex's twin is
  `-c analytics.enabled=false` (`src/engines/codex-telemetry.js`), carried by EVERY gateway-spawned
  Codex process on every runtime — turns (bypass, resume and clean included), the memory reviewer,
  SSH/VS Code sessions through `codex-args.sh`, the relay refresh turn, MCP discovery
  (`app-server`) and model discovery (`debug models`) — so Codex sends OpenAI no anonymous usage
  metrics; it rides `-c` because turns run with `--ignore-user-config`. The credential inventory's
  per-scope lines now appear whenever any injected name is organization- or personal-scoped, even
  as the only scope; a purely channel-scoped run is unchanged. → TEST-PLAN: Egress QA campaign fixes.
- **Liveness crossed a pid namespace, so the watchdog learned a third answer.** A container child's
  pid names the host-side `exec` CLIENT, never the engine, so liveness and signals are asked of the
  backend: a probe execs `cg-probe <runId>` against the process-group leader `cg-exec` recorded
  inside, and a stop signals the whole in-container run through `cg-signal`. A stop is the whole
  RUN, not its process group: `cg-signal` walks `/proc` once before it signals anything and takes
  down every process in the run's session plus the leader's entire descendant tree, because Claude
  Code's Bash tool puts its shell in a session and a process group of its own and a group kill left
  it — and whatever it was running — alive after the turn was stopped. `cg-sweep` signals through
  the same helper, so a boot sweep reaches exactly what a stop reaches. The probe is
  therefore ASYNC and bounded by a timeout, and its result is three-valued — `true`, `false`, or
  **unknown**. A probe that throws, times out, or answers inconclusively reports UNKNOWN and the
  turn KEEPS WAITING; only a definite `false` ends it. The non-negotiable rule is intact: a quiet
  turn is reported, never killed, and a container-daemon hiccup must not look like a dead engine.
  → TEST-PLAN: Container runtime (v0.8 P1).
- **Background jobs live in the container and outlive the turn.** A shell job resolves WHERE it runs
  at its OWN spawn (a channel moved to a container between the turn and the job runs in the
  container), holds a `job` lease for its whole life so the idle reaper cannot stop the environment
  under it, and is a DETACHED `exec -d`: the client returns immediately, so there is no stdio to
  attach and no exit code to read from the child. Output goes to a log under the artifact mount — the
  same absolute path on both sides, so the daemon tails the very file the job writes — and the
  wrapper appends a `[cg-exit:N]` marker as its last act, so a finished job reports a real exit code
  in the structured completion audit (a missing marker is "unknown", never 0). Completion notices
  and engine continuations retain their plain-language outcome. The persisted row records
  `{backend, runId, container}`,
  so after a daemon restart a recovered job is probed and signalled BY ITS RUN ID through the
  backend, never by the stale pid of a client process that is long gone. The memory reviewer follows
  the same rule: it resolves its own target, takes a `review` lease, and runs in the channel's
  container with its config and settings under the mounted artifact dir. → TEST-PLAN: Container
  runtime (v0.8 P1).
- **Where a run happened is recorded and shown.** Migration 13 adds an additive `sessions.runtime`
  column — a JSON `{backend, fingerprint, image}` stamp with a `''` default, so older code still
  boots on the new schema, every pre-v0.8 row reads as a host row, and unreadable content reads as
  "unknown, therefore host" instead of crashing. `/status` gains a Runtime line (backend, container
  name, image, state, uptime, warm, credential caveats); the live heartbeat row appends
  ` · container` from the run's DECLARED capability, never from a backend id. Reply footers omit
  container image references on every surface; `/resume` prints the
  container form — `podman exec -it -w <cwd> <name> <the engine's own resume command>` — with no
  redundant `cd`, while identical mount paths keep the transcript's recorded cwd valid so session
  adoption works unchanged in both directions. → TEST-PLAN: Container runtime (v0.8 P1).
- **Retired 2026-09-03 (Linux + containers only):** the container → host direction — a thread's history now lives in its channel's
  HOME volume and stays there; the only carry left is the one-time host → container copy for a
  thread that last ran on the host before the switch (`src/gateway/session-carry.js`; the heal
  stays the safety net behind it). **A thread's engine history follows it across runtime backends.** Stopping, starting or recreating
  a container loses nothing — the HOME volume and the workdir bind outlive it. The one real loss was
  a thread whose CHANNEL changed backend between two messages (host → container when a channel is
  containerized, container → host when it is set to admin mode, pinned back, or caught by the kill
  switch): the engine's state dir moved with it, the resume found no session, and the turn was
  HEALED instead — a fresh engine session with the chat transcript replayed, which keeps the
  conversation readable but throws away everything the transcript never held (compaction summaries,
  tool results, subagent transcripts, the model's own working state). Now, before the first resume
  attempt and only when the backend actually changed, that session's files are copied to the side
  about to run: lazily, one thread at its next message, in BOTH directions, overwriting the older
  copy and deleting nothing on either side. WHERE a harness keeps a session is a per-engine fact
  (`sessionState` in `src/engines/adapters.js`) — Claude's `projects/<cwd-key>/<id>.jsonl` plus the
  `<id>/` subagent directory, Codex's `sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`, whose date tree is
  what `codex exec resume` walks and therefore survives the copy intact; an engine that declares
  none is skipped rather than guessed at. HOW state crosses the boundary is a per-backend
  fact (`copyIn`/`copyOut`, optional contract methods): the daemon cannot touch a HOME volume, so
  the container half stages through the bind-mounted artifact dir and runs ONE `sh -c` inside — and
  a file that container stages outside the requested state dirs is refused, never written. The
  read-only twin `inspectState` answers the same boundary problem for a LOOK rather than a move —
  `/resume` adoption asking "is this session in this channel, and where was it started?" — with one
  `sh -c` that globs the layout and returns each match's mtime plus its capped opening lines. The
  session row is re-stamped the moment a carry succeeds, so it always names the side holding the
  newest copy and the next turn can never carry a stale copy back over it. Every failure is one log
  line and the turn continues: the heal is still the safety net, it is just no longer the first
  resort. The `run_config` event records `sessionCarried` when it happened.
  → TEST-PLAN: Container runtime (v0.8 P1).
- **Retired 2026-09-03 (Linux + containers only):** the enable switch, the default-backend choice, the per-channel/DM **Runtime** select with its
  `runtimeEffective`, and `set_channel_runtime` — the container is the only runtime; the CLI choice,
  the image, idle minutes, max running, the caps and the Claude token stay. **Admin surface.** Settings → **Container runtime**: the gateway-wide enable switch, the default
  backend, the CLI choice (auto/podman/docker), the image reference, idle minutes, max running
  containers, the pids/memory/cpu caps, and the write-only Claude token from `claude setup-token`
  (listings return `has*`/`last4` only; the value is revealable one at a time through the named
  getter allowlist and is never echoed by a save). Every value that would reach the container CLI's
  argv is validated at the admin boundary and REFUSED with a 400 rather than sanitized — a flag, a
  space or a shell metacharacter in an image ref, a memory or a cpu value cannot become part of the
  run command, and a refusal writes nothing. Each channel and DM has a **Runtime** select
  (gateway default / host / container) whose listing carries `runtimeEffective` beside the stored
  pin, so the UI shows "host (kill switch)" without re-deriving the precedence table; in chat,
  `set_channel_runtime` does the same for admins and answers with the backend the next turn will
  actually use. `/api/health.containerRuntime` reports the CLI kind/version/rootlessness, the image,
  the control socket, and every running container with its leases and idle time — to authenticated
  callers only. → TEST-PLAN: Container runtime (v0.8 P1).
- **The image is built from the repo and pinned.** `npm run build:image` builds
  `containers/Containerfile` with the DAEMON user's real uid/gid baked into the image's `agent`
  user (so bind-mounted files are owned correctly on both sides and no chown pass exists), the CLI
  versions pinned in `containers/versions.json`, and a minimal in-image bundle resolved as the
  transitive IMPORT CLOSURE of the three helpers an engine spawns during a run — the checkout is
  never mounted and never copied, and staging into a temp context makes a `COPY . .` mistake
  impossible rather than merely discouraged. It refuses to build as root, and tags both
  `<repo>:<imageSpecVersion>` and `:latest`; because a tag is a moving pointer, the container
  fingerprint is built from the resolved image ID, so a rebuild retires containers on their next run
  instead of leaving channels on yesterday's toolchain. The image is never built inside a turn: a
  missing image fails the run closed with the one command that fixes it. → TEST-PLAN: Container
  runtime (v0.8 P1).
- **An image is only current for the helpers it was built from.** Besides `containers/`, the
  build stages files from `src/`: the import closure of the engine-spawned helpers
  (`secret-env-bridge.js`, the Stop hook and what they import) and the verbatim socket bridge,
  egress forwarder and SSH `ProxyCommand` helper. That set is declared once in
  `src/runtimes/container/image-bundle.js`, which `scripts/build-image.mjs` stages from and the
  daemon digests: the image carries `cg.image.bundle` (sha256 over those files' paths and bytes)
  beside `cg.image.digest` (`containers/` only, unchanged), and a mismatch on either marks the
  image as needing a rebuild — the updater rebuilds it, and Settings → Container runtime says
  "Image rebuild required" until then — with no `imageSpecVersion` bump. Any other `src/` change
  leaves the image alone. The label is the Containerfile's last instruction, so a helper-only
  rebuild reuses the cached toolchain layers. An image built before the label existed reads as
  stale once. → TEST-PLAN: Staged image helpers make the channel image stale (2026-11-21).
- **Built-in local video understanding (image spec 1.2.0).** Every conversation
  image includes `ffmpeg`/`ffprobe`, pinned `opencv-python-headless` + `faster-whisper`, and a
  root-owned pre-cached Whisper `small` model. The always-present `gateway-usage` skill owns the
  video workflow, sampling guidance, dependency diagnostics, and analyzer script, so it can extract representative frames, build contact sheets and transcribe timestamped
  speech without a per-channel install or first-use model download. After successful analysis and
  any needed re-sampling, the workflow removes only gateway-downloaded regular video files beneath
  the channel's `uploads/` directory; failures and user-managed project files remain untouched.
  `npm run setup` builds the
  image as part of a fresh install (`--skip-image` / `CG_BUILD_IMAGE=no` defers it and names
  `npm run build:image` as the remedy; a failed build never aborts the install), so a new gateway
  never reaches its first message without the toolchain. The former standalone catalog skill is
  excluded and removed from all durable grant tiers at boot. → TEST-PLAN: Container runtime (v0.8 P1).
- **Built-in browser automation (image spec 1.3.0).** Every conversation image ships a pinned
  Playwright chromium plus the `agent-browser` driver, so a channel can open, drive and screenshot a
  web page with no per-channel setup. Both halves are baked in: the browser itself AND the distro
  libraries it needs to start — a browser downloaded into a channel's own HOME volume used to die on
  `libnspr4.so`, and a container has no root with which to install it. The dependency set comes from
  `playwright install --with-deps` rather than a hand-copied library list, the browsers live under
  `/opt` so every channel shares one root-owned copy instead of paying ~400 MB per volume, and the
  build launches the binary once so a missing library fails the BUILD rather than the first
  navigation. `AGENT_BROWSER_EXECUTABLE_PATH` points every run at that stable path — never at a
  chromium revision, which changes with the Playwright pin. → TEST-PLAN: Container runtime (v0.8 P1).
- **Retired 2026-09-03 (Linux + containers only):** the daemon refuses every platform but Linux
  (`src/platform-gate.js`) and refuses to boot without a usable container CLI — Linux with rootless
  Podman is the only deployment target, so there is no "everywhere" left. **The daemon still runs
  everywhere; the containers do not.** A host with no container CLI boots exactly as before — the
  backend is imported dynamically, a failed probe is one legible log line plus a reason in
  `/api/health`, and the feature is simply off. The channel IMAGE and its helper scripts are
  Linux-only by design (the v0.8 decision drops the macOS DEPLOYMENT requirement for containers);
  macOS remains a supported development and daemon host on the `host` backend, which is unchanged.
  → TEST-PLAN: Container runtime (v0.8 P1).

## Performance
- Claude cold resumes retire the thread's earlier warm process after its outstanding turns
  finish. When personal skill grants require a temporary plugin and a cold turn, later warm
  follow-ups resume the updated transcript, including intervening tool results. The same rule
  applies to explicitly cold turns and a disabled warm keep-alive.
- Warm session pool: a thread's `claude` process stays alive (default 10 min idle) for fast
  follow-ups; relaunches on author/permission change. Shared catalog plugins contain immutable
  revision metadata without the generated `materializedAt` observation timestamp, so repeated
  materialization of identical skills keeps the same plugin path and warm process. Workspace skill
  manifests retain their real materialization times; content, revision, grant and permission changes
  still invalidate reuse. → TEST-PLAN: catalog plugin warm reuse.
- Claude runtime model attribution follows the primary assistant/provider stream, with the
  CLI's initialization model as a fallback. Both cold and warm runners preserve that identity
  ahead of terminal accounting that also includes auxiliary models: a short Opus reply cannot
  be relabeled Haiku because a title or child agent generated more tokens. Provider usage and
  total cost remain intact, and the footer continues to name the governing configured variant.
  → TEST-PLAN: primary model attribution.
- Clean mode (per channel / DM): run bare for the lowest token cost — no MCP servers injected
  (gateway control, Composio, Make MCP), no optional granted skills copied, no skills-favorites block, and no
  per-author tokens. The per-run `--mcp-config` is empty + `--strict-mcp-config` (so global servers
  are replaced by nothing) and the lockdown's `allowedMcpServers` is empty; Codex skips its gateway
  `-c mcp_servers.*` injection. Loads as close to the model's base prompt as the harness allows.
  The operating guide and engine-bundled baseline tools may remain. Every attempt receives its
  resolved Clean state after channel, author and thread policy, including retries and fallback.
  Missing connectors, optional skills and injected memory are explained as deliberate Clean
  omissions, not broken connections. When Clean is off, the note does not imply that any account
  is configured or connected. → TEST-PLAN: Resolved Clean and gateway-store facts.
  → TEST-PLAN: Performance (clean mode).
- **`/clean` thread directive**: "@bot /clean <message>" applies clean-mode semantics to THIS thread
  only — plus no provenance line and no thread-context replay. The user's message and safe
  per-attempt runtime facts supplement the harness baseline and operating guide.
  Sticky per thread (a session built bare must resume bare, mirroring the engine
  directive); `/clean off` reverts for the next message. Stored in
  `channels/<slug>/thread-clean.json`. → TEST-PLAN: Performance (clean mode).

## Administration
- Admin web UI + REST API: per-channel allowedUsers / allowedMcps / skills / adminMode.
- Admin web UI: per-user Composio token + admin flag.
- **Admin approvals API — an approval card no longer needs a chat client to resolve.**
  `GET /api/approvals` lists everything waiting on a human: permission prompts and control-plane
  sign-offs held open by their MCP call, durable `background_shell` requests that survive a restart,
  and busy-thread *Steer / Add to Queue / Cancel* cards — each with its conversation, requester,
  tool, a clipped command/plan preview (the same text the card already shows in the thread), its age
  and, for a card that times out, its expiry. Never a token or any other value.
  `POST /api/approvals/:id` with `{ decision: "approve" | "deny", scope?: "once" | "thread" |
  "forever" }` resolves one, and `POST /api/approvals/thread-choice/:id` with `{ choice: "steer" |
  "queue" | "cancel" }` resolves a busy-thread card. Both go through the SAME applier the buttons
  use — one function, not a re-implementation and not a faked chat payload — so the scope semantics
  (the per-thread allow-list, `meta.approvedTools` for *forever*), the durable compare-and-swap that
  stops an approved action from running twice, the release of the waiting MCP call, the requester
  binding and the card edit in the thread all behave exactly as a click does. Unknown or expired →
  404; already decided (by a click, an earlier call, or the state machine) → 409. The admin session
  IS the principal — the `/api/runs` API key never reaches these routes — so it satisfies an
  admin-tier request the way an admin's own click does, and every resolution writes an
  `approval_resolved_by_admin` audit event naming the principal (`admin UI`), the decision and the
  scope, never the command. The Overview page carries the same queue with Approve/Deny buttons and a
  scope picker. → TEST-PLAN: Modes & approvals.
- Reveal-able token fields: every gateway token input (Slack bot/app/signing, per-channel
  and per-user tokens) shows its stored value masked (first
  few + last 4 chars) with an eye toggle (inline SVG) to reveal the full token. Token values are
  returned only to the authenticated admin session; on save a token is overwritten only when a new
  one is actually typed (an untouched masked field keeps the stored value). → TEST-PLAN: Admin UI.
- **One masker per record shape, and no dead field survives it.** Every channel read — the channel
  listing, the DM listing and a save's own echo — masks through the single `maskChannelMeta()`;
  the user listing is built field by field from an explicit allowlist and never spreads a stored
  record. That matters because a channel meta IS spread: a field belonging to a RETIRED integration
  is read by nothing, so it is masked by nothing, and it rides out in cleartext beside the fields
  that are masked (which is what `skillsToken` did until 2026-09-06). Retired fields are therefore
  listed in `src/config/dead-fields.js`, stripped from every record on the way into the store and
  on the legacy JSON import, and deleted from the rows that already carry one by schema migration
  20 — so the value stops existing rather than merely stopping being displayed.
  → TEST-PLAN: Admin UI.
- Auto-recording of Slack users (display name resolved) for the access picker.
- **MIF-branded design system** (2026-07 redesign): #makeitfuture. wordmark, self-hosted Poppins
  (`public/fonts/`, no CDN — works offline), orange `#fe3a02` + dark-teal token palette, inline-SVG
  icon set (no emoji chrome), branded login page. Orange is budgeted: primary actions, active nav,
  focus states. Capability level has a fixed color code (read/worker/auto/full/lean) used
  identically in list dots, header pills, and the capability picker. → TEST-PLAN: Admin UI (redesign).
- UI layout: a left sidebar with **Overview / Conversations / Users / Automations / Activity /
  Settings**. Every sidebar page has a stable route (`/overview`, `/conversations`, `/users`,
  `/automations`, `/activity`, `/api-docs`, `/settings`), so refresh and browser back/forward keep
  the selected page; the sidebar uses real links while same-tab navigation stays instant.
  API documentation tables scroll inside their cards at phone widths, keeping every column
  reachable without horizontal page scrolling; code examples retain their own scroll areas.
  Every selected conversation is deep-linked too (`/conversations/channel/<id>`,
  `/conversations/dm/<id>`, `/conversations/group/<id>`): refreshing restores the same detail,
  browser Back/Forward restores selection, and rows remain real links for new-tab use.
  Conversations is master-detail: ONE searchable list (segmented All/Channels/DMs
  filter) grouping **org templates + channels + DMs**, each row with a capability color dot and a
  fail-soft 30-day cost badge; the detail pane is split into **Access / Tools / Runtime /
  Instructions / Memory** tabs. Access holds the capability radio-cards (Full access red-treated,
  admin-tagged; Custom reveals the raw flags), the two access dropdowns with live help, the network
  switch and the guest-user checklist; Tools holds filterable MCP/skills checklists with
  "N of M enabled" counts + channel tokens; Runtime holds engine/model/effort, working folder,
  memory/org-token toggles. Edits are saved by ONE sticky dirty-state save bar
  (Discard / Save changes) — Instructions & Memory are visibly file editors with their own Save.
  → TEST-PLAN: Admin UI (redesign).
- **Authoritative Admin save reconciliation**: successful channel saves merge the complete
  validated `meta` returned by the PUT into the cached conversation model, so Codex app families,
  Claude MCPs, skills, flags, and token display state survive immediate SPA re-renders. Successful
  global Settings saves repaint from that PUT's complete settings representation—including a
  literal `showMessageCost:false`—instead of discarding it and issuing a second read.
  → TEST-PLAN: Admin UI.
- **Searchable, human-readable automation manager**: Automations filters live by conversation or
  person, title, prompt, friendly timing, or raw cron. DM groups resolve to the person's display
  name instead of exposing `dm-U…`, and common schedules lead with Daily / Weekdays / Weekly /
  Monthly / Hourly wording rather than cron syntax. Clicking a row opens a large, accessible editor
  for title, enabled state, guided common timing or advanced cron, one-time date, notification,
  delivery, and the complete prompt. One validated PUT saves the draft atomically; failures keep it
  visible without partially changing the record. Task delivery supports a direct channel result,
  a fresh thread per run, or one shared thread per day.
  → TEST-PLAN: Admin UI (redesign).
- **Overview** (was Dashboard): 7 KPIs (Token Est Cost — orange hero, separate Claude and Codex
  costs, runs + average value, users, live active sessions, tokens in/out) plus an All / Claude /
  Codex harness selector that re-scopes every KPI and chart. Active sessions opens a live modal with conversation, author, elapsed
  time, and the effective engine/model; DM conversations use the person's display name rather than
  their internal `dm-U…` slug. An authenticated event stream pushes complete active-run snapshots
  on start, runtime resolution/fallback, finish, and restart recovery; reconnects reconcile from
  SQLite, and elapsed times tick while the modal is open. The remaining dashboard includes
  an orange hero value chart with gridlines and dated peak, runs/tokens sparklines, top-users and
  channel runs+value bars (DM slugs resolved to people's names). **Activity** (was Audit): a
  one-line all-time totals strip + a real runs table with combinable text/channel/user/engine
  filters and 50-row "Show more" pagination over a cached 1000-row fetch, followed by an
  **Admin & security events** table over `GET /api/audit/events` — time, event, conversation, who,
  and what changed (a channel policy change renders as `key: before → after`). It opens on the
  admin/security kinds with a toggle for the whole feed and 25-row pagination; an unrecognized kind
  still renders, under its raw name with the underscores opened up, so a newly added event is
  readable the day it ships. → TEST-PLAN: Admin UI (redesign).
- **Overview KPI drill-downs**: value/runs/tokens jump to the **Activity** run history; live active
  sessions opens its modal (hover lift + orange edge, keyboard-focusable role="button"). Active users
  remains a plain read-only tile. On Activity, **clicking a run row opens a Session-detail modal**
  (reuses the `.modal` styles; Esc / backdrop / ✕ closes) showing that run's full ledger record —
  time, conversation (+slug), author (+id), engine · model, task kind, tokens in/out/total,
  provider-reported cost / estimated Standard API-equivalent value, and duration. Client-only.
  → TEST-PLAN: Admin UI (redesign).
- **Users** is a table (Name / Slack ID / role chips / enabled personal Skills count / Composio token state) with a
  wider right-side edit drawer (up to 640px; stacked above the table on narrower screens). It edits
  display name, Approved/Admin, personal grants and the Composio token field with per-user Save
  (unchanged PUT semantics); "+ Add user" reveals the add form. A debounced search calls
  `GET /api/users?q=…` and matches case/accent-insensitively across name, Slack ID, visible role,
  and configured Composio token status. The browser keeps its full user directory separate
  from the server-filtered table so conversation access editors never inherit a search subset;
  out-of-order responses are ignored and filtering out the selected row closes its drawer.
  Skills counts match saved personal grants, including unavailable saved skills, and refresh after Save.
  Personal email and secret checkboxes retain their natural width so their labels fit the drawer.
  → TEST-PLAN: Admin UI (redesign).
- Channel **Instructions** sub-tab: edit the channel's `CLAUDE.md` from the admin UI. Stored as a
  per-channel instruction override (`meta.instructions`) that the folder provisioner regenerates
  `CLAUDE.md`/`AGENTS.md` from each run — so it survives re-provisioning (a raw file edit wouldn't).
  Blank inherits the global default (Settings → Behavior). (Slack operating guidance is no longer
  appended here — it lives in the always-injected `gateway-usage` skill.) A custom-working-folder
  channel keeps its own project files (override is
  a no-op there, flagged in the UI). Saved with its own button via `GET`/`PUT
  /api/channels/:id/instructions`. → TEST-PLAN: Admin UI.
- Channel **Memory** sub-tab: view and edit the channel's folder-scoped `MEMORY.md` directly from the
  admin UI (lazy-loaded on first open, saved with its own button via `GET`/`PUT
  /api/channels/:id/memory`). Warns when folder memory is toggled off for the channel. → TEST-PLAN: Admin UI.
- Admin Settings groups categories under **Workspace**, **Agents** and **Administration**. Each
  category has a jump link on one continuous page. The category rail follows scrolling, and
  phones have a sticky category selector. Cards stack in one column, with paired fields side
  by side on wide screens. Enabled features expose their controls and disabled features stay compact.
  **Messages** covers replies, reactions, voice notes and approvals. **Calls** covers browser
  voice calls and incoming iPhone calls.
  Slack, Google Chat and Teams show connection status with setup collapsed. One global Save
  preserves pending edits across categories.
- Settings search (`/` or Ctrl/⌘-K) finds fields, options, setup steps and actions across
  categories. Each result shows its location and opens the matching control or its prerequisite.
  Typing a search or opening a result leaves the form clean. Credential values stay out of search.
  Results also link to the new homes for conversation templates, shared variables and skill grants.
  **System health** shows the Slack connection, enabled harnesses, CLI versions, sign-in status
  and warm-session count. **API** shows the deprecated organization-wide token only when one exists.
- **Conversations → Templates** edits new-channel, user DM and admin DM defaults with a separate
  Save for each. **Skills → Organization** manages shared skills and connectors, **Skills →
  Templates** manages skill templates, and **Variables** manages deployment-wide variables.
- A reusable **new-channel template** is copied into a channel's metadata only when the bot first
  registers it. It defaults to Autonomous mode with approved-domain network egress; edits affect
  future joins without silently changing existing channels.
- DM management with reusable **org templates** (User / Admin): edit a template's config (skills, MCPs,
  modes, model, effort) once and apply it to any DM, or give a DM its own custom config. A runtime
  pick made IN a template DM (the `/model` wizard) overrides the template's engine/model/effort for
  that DM (empty = inherit; the template's model/effort don't carry over across a harness flip).
- Working folders: each channel runs in a visible **`~/ChannelGate/<platform>/<slug>`** (metadata/settings stay in
  the hidden `~/.channelgate/channels/<platform>/<slug>`). The `<platform>` component — `slack`,
  `teams`, `google-chat` — comes from the platform registry's `folderName` fact and from the
  channel's own record, so adding a chat surface adds a folder without a `platform === "slack"`
  branch, and an unknown/missing platform fails closed to Slack. A per-channel **custom working folder** (any
  absolute path, validated) can be set via the admin UI folder picker or the `set_channel_workdir` MCP
  tool; an existing project's `CLAUDE.md`/`AGENTS.md` is respected and only the missing symlink is
  added and never namespaced. → TEST-PLAN: Working folders; ChannelGate rename.
- **Repository work folders: the gateway-assembled `CLAUDE.md`** (2026-11-21). When a custom work
  folder is the root of a git repository (a real `.git` directory) with a real `AGENTS.md`, and git
  does not track `CLAUDE.md` (absent, the old `CLAUDE.md → AGENTS.md` mirror link, or already
  assembled), the gateway owns `CLAUDE.md` as an untracked file: a `<!-- PROJECT-INSTRUCTIONS -->`
  block holding a copy of `AGENTS.md` and, when present, `AGENTS.local.md` (refreshed on every run
  when either changes), then the channel's own standing instructions. `AGENTS.override.md` links to
  it, so Codex (which reads the override instead of `AGENTS.md`) and Claude (which is handed
  `CLAUDE.md`) get the same guide, private deployment rules and channel rules. Both names are added
  to `.git/info/exclude`, so the assembled file — which carries the private rules — never shows in
  `git status` or rides `git add -A`. `update_channel_instructions` appends to or replaces only the
  channel's section, and the tracked `AGENTS.md` is never written: before this a whole-file replace
  overwrote a 746-line contributor guide with two bullets. Its approval fingerprint covers only the
  channel's section, so a guide change landing while a card is pending does not void it. A
  repository that tracks its own `CLAUDE.md` keeps the legacy behavior, and there a replace is
  refused whenever the target file is tracked by git (append still works); git runs with fsmonitor
  and hooks disabled because the folder is agent-writable. Rules a channel had already appended to
  `AGENTS.md` are not moved automatically — they stay visible inside the copied guide. This
  repository no longer tracks `CLAUDE.md` (`.gitignore` lists `/CLAUDE.md`, `/CLAUDE.local.md`,
  `/AGENTS.override.md`, `/AGENTS.local.md`), and `AGENTS.md` tells both engines to read
  `AGENTS.local.md` first when it exists. Code: `src/gateway/folders.js`
  (`projectInstructionsLayout`, `ensureProjectInstructions`, `writeChannelInstructions`).
  → TEST-PLAN: Repository work folders.
- Per-channel agent instructions: the channel's `CLAUDE.md` (canonical, `AGENTS.md` symlinked so
  Codex reads the same file) IS the channel's own standing instructions — persistent, never
  regenerated. The gateway contributes one managed block on top (`<!-- GATEWAY-INSTRUCTIONS -->`:
  this conversation's switches, the gateway's **hard rules**, and the admin's global instructions —
  the rest of the operating manual lives in the `gateway-usage` skill, not this block), refreshed
  in place only when its content
  changes and self-repairing if a marker is damaged; everything below the end marker is
  user/agent-owned forever. The **hard rules** are the handful a run must never get wrong — the
  mention rule (write `@Name`, never a raw `<@U…>` id, which gets escaped and pings no one); the two
  Composio identities and the "ask, don't guess" stop when a request names neither; that a request
  phrased for the requester's own accounts ("my inbox", their own name) is served ONLY by
  `composio-user` and, when that identity is absent or lacks the app, is answered by saying so
  rather than by reading the shared identity that holds other people's accounts (and the mirror:
  "your X" never touches `composio-user`); that `COMPOSIO_MANAGE_CONNECTIONS` initiates connections
  rather than listing them; and that only the gateway's `run_in_background` /
  `run_agent_in_background` / `create_schedule` can report back after a turn ends; and that no run
  runs or recommends `podman system prune`/`reset`, `podman image prune -a`, `podman volume prune`
  or `docker system prune`, each of which can delete channel homes or the runtime image — disk
  cleanup goes through `npm run runtime:storage`, with `-- --apply` only when an admin asks — stated here
  because a skill body is read only when the model opens it, and one engine reliably did not
  (retest, 2026-09-06; the prune rule after a 2026-09-25 run that skipped the skill and recommended
  both prunes). They ride clean mode too, are engine-neutral,
  and stay under 4 KB with the switches so the always-on prompt weight is read rather than skimmed
  (4,085 bytes in the measured configuration after the prune rule — the header note, the rules'
  intro and the network line were tightened to make room; the longest switch combination, Admin +
  Auto with Lean off, is 4,120 bytes, down from 4,126 before, and a test stops it growing. The next
  always-on rule has to trade space for it). Editable three ways: the admin UI Instructions tab (edits the real
  file; managed block shown read-only with a Settings link; hash-guarded against concurrent
  writes), by hand, or by asking the agent — the `update_channel_instructions` gateway MCP tool
  appends a rule in any mode (replace = admin-only). New sessions and `/clear` pick the file up
  natively on both engines. Custom (real-project) folders are never block-managed; legacy
  generated files migrate once (boilerplate collapses into the block, real channel text is kept);
  legacy AGENTS.md-first folders still migrate to CLAUDE.md-first automatically; the global
  Settings toggle (`agentsFile`) still governs the whole feature. → TEST-PLAN: Admin UI.
  The channel section starts as the gateway's seed stub, `# <channel name> — channel
  instructions` plus a one-paragraph note (`src/gateway/channel-seed.ts`). A conversation's stored
  name follows the name its chat platform reports on every message — Slack, Teams and Google Chat
  through one shared rule (`src/gateway/conversation-name.ts`); a failed Slack lookup (which falls
  back to the raw channel id) never replaces a good name. When the stored name changes and the
  section is still byte-for-byte the seed the gateway wrote for the PREVIOUS stored name, it is
  rewritten for the new name, so neither engine calls the conversation by its old name
  (2026-12-04, QA CH-09). A section anyone edited — one character, or only the heading — keeps its
  heading and text verbatim; a seed naming anything other than the previous stored name (a seed
  that went stale before this rule shipped included) counts as edited and is fixed by hand in the
  Instructions tab. → TEST-PLAN: Channel-instructions seed follows a rename.
- Optional admin **password login** for the UI/API (httpOnly session cookie); set, change, or remove it
  from Settings → System (or `ADMIN_PASSWORD`). `/api/health` and the login routes stay open.
- Daemon controls (Settings → System): **Restart daemon** asks for **Wait until idle**,
  **Force restart**, or Cancel. Wait preserves the five-minute idle check; Force interrupts active
  turns/jobs and skips the drain, preserving recovery markers and process cleanup. A pending wait
  can be upgraded to Force. The UI polls health and reloads on the new daemon instance; systemd
  receives the restart exit code even with `Restart=on-failure`. Slack supports disconnect/reconnect. The old "Stop daemon" button was removed as a footgun.
- **Update regression checks isolate runtime paths**: the aggregate test runner removes inherited
  production runtime/database/workspace selectors before launching fixtures. Backup, restore, and
  maintenance tests pin both current and legacy path variables, including direct `node --test`
  invocation. An operator's configured runtime root must never turn a fixture into a live backup,
  restore, or log rotation. → TEST-PLAN: Update regression path isolation.
- **Enterprise managed updates and durable progress**: only an entitled Enterprise deployment
  exposes the Update button and accepts managed update requests (Admin UI, Slack, or MCP).
  The button also offers Repair gateway when code is current.
  Other editions retain the behind count and host-managed `npm run update`. Eligibility follows
  the existing verified-license and outage-grace rules. A separate systemd user service carries
  the updater across daemon cgroup teardown; inherited credentials travel through stdin, not unit
  properties or command arguments. Candidate and rollback installs explicitly include development
  dependencies needed by static checks. The UI keeps polling after 15 minutes, shows reconnect
  waits, requests login when restart clears the admin session, and retains the latest terminal result after refresh, and marks dead runners interrupted without
  inventing a successful update or rollback. → TEST-PLAN: Managed update recovery and eligibility.
- **Transactional self-update**: Slack `/update`, the `update_gateway` gateway tool, the Admin UI,
  and `npm run update` all reserve one stale-safe global transaction. A second caller gets the
  active transaction instead of starting an overlapping updater. Before touching Git, the runner
  checks the attached/clean/fast-forward checkout and upstream access, Node/npm, parseable
  settings, an active systemd service (the launchd probe retired 2026-09-03 — Linux only),
  available disk and current daemon health. The detached host launcher runs `bash scripts/update.sh`;
  provider logins, quotas and engine turns never gate installation. Missing Whisper assets
  add 2 GiB of required staging space to the 1 GiB base requirement (the extra macOS build staging
  retired 2026-09-03 — Linux only); the 1.5 GiB optional model is never downloaded silently when
  local Whisper is disabled.
- **MCP update authorization**: `update_gateway` remains admin-only and, since 2026-10-07, posts
  no approval card in any mode (the transaction is verified and rolled back on failure); Claude and
  Codex share the same gateway MCP policy.
- **Candidate validation and automatic rollback**: the updater snapshots the exact revision,
  lockfile, local config, `.env`, and a consistent SQLite copy under mode-0700
  `~/.channelgate/update-backups/<transaction>/`; fast-forwards, runs exact `npm ci --include=dev`, the
  production advisory gate, all tests, and optional provisioning; then restarts through the exact
  systemd `MainPID` with a bounded active-run drain (SIGUSR2 for Restart=on-failure; SIGTERM for always/on-success). Success requires a new
  daemon instance on the expected revision,
  container runtime availability and Slack reconnect when it was previously connected. Readiness allows
  ten minutes for startup catalog reconciliation. The same full transaction repairs exact dependencies,
  provisioning and image drift even when Git is current, then restarts. A failed install resets the old revision, reinstalls its lockfile, restarts,
  and proves the restored build with the same checks. Runtime snapshots are operator recovery
  material and are never auto-restored, so writes made while a candidate briefly ran are not
  discarded.
- **The update rebuilds the channel image**: with the container runtime on, the updater runs
  `scripts/build-image.mjs` itself — after dependencies, before the restart — whenever the candidate
  changed anything under `containers/`, changed a file the image stages from `src/` (the
  `cg.image.bundle` digest), moved `imageSpecVersion`, or no image is built at all
  (`needsImageBuild()` in `src/runtimes/container/image.js`; built version from the image's
  `cg.image.version` label, expected version from the CANDIDATE's `containers/versions.json`, never
  a constant the runner imported before the checkout moved). It is the one step that never blocks:
  a failed build reports `run \`npm run build:image\`` and the update continues to the restart,
  with an explicit warning that new container runs may be blocked until the image is repaired. Failed builds remain visible
  and digest drift triggers a retry even when the checkout revision is unchanged. → TEST-PLAN: Container runtime (v0.8 P1).
- **Truthful update status and final reporting**: atomic, non-secret phase/result state lives in
  `~/.channelgate/update-state.json`; logs live in `logs/update.log`; `/api/health` exposes the
  boot-captured serving revision plus the sanitized transaction. The dashboard follows the exact
  transaction across candidate and rollback restarts and renders `updated`, `rolled_back`,
  `refused`, or `failed`. Slack/MCP thread markers are transaction-bound and survive intermediate
  boots; only the matching terminal result is posted, with a deterministic Slack message id, then
  the marker is removed. → TEST-PLAN: Transactional self-update.
- **Sidebar update text stays inside the rail**: completion, rollback, errors, progress and
  sign-in links wrap as normal text, including long unbroken paths. Result revisions show seven
  characters with the full hash on hover. → TEST-PLAN: Sidebar update layout (engine-independent).
- **npm advisory policy**: candidate production dependencies are audited after `npm ci`.
  Critical/high findings block and roll back the update; moderate findings are reported and
  reviewed in the same development cycle. Weekly Dependabot discovery, exception policy, and the
  current reviewed transitive exception live in `SECURITY.md`.
- Settings page: set Slack tokens (write-only/masked) + keepalive + Composio URL from the UI,
  stored in `config/settings.json` (overrides `.env`); Slack connects/reconnects live with a
  status banner — no process restart. A bad token reports the error without crashing the daemon.
- **Settings save the CHANGE, not the page.** The one *Save changes* button sends only the fields
  that differ from what the page was painted from, and the server merges them — so a value written
  after this page loaded (another admin, the skills sync, a license write, the first-boot password
  upgrade) is not in the request and cannot be reverted by an unrelated save. `GET /api/settings`
  carries a `settingsVersion` the save echoes back: if anything wrote settings in between, the save
  is refused with `409` and NOTHING is written (the check runs inside the same lock as the merge),
  and the refusal carries the current settings — the page repaints from them and names the keys
  that moved, so the admin re-applies their change on top of the newer state. Sending no version is
  accepted and merged, so an older UI or a script keeps working. A repaint clears anything left
  pending (an armed *clear* toggle, a typed password or key), because a pending action captured as
  "already saved" would silently never run. → TEST-PLAN: Admin UI.
- **Google Drive two-way sync (scheduled)**: a per-channel Drive folder link (channel settings)
  is bisync'd on a timer with that channel's WHOLE working folder (it used to be a `Drive/`
  subfolder; QA-0925). A filters file, matched case-insensitively and applied in both directions,
  keeps out agent instructions, skills and MCP config at any depth (`CLAUDE.md`, `AGENTS.md`,
  `AGENTS.override.md`, `CLAUDE.local.md`, `.mcp.json`, `.claude/`, `.agents/`, `.codex/`), channel
  memory (`MEMORY.md`, `memory/`), secrets (`.env*`, `.ssh/`, key and credential files, per-run env
  folders), `.git` (file or folder), `.worktrees`, dependency trees and `*.rclonelink`, so a Drive
  editor cannot plant instructions for the agent and no local secret is pushed. A `.driveignore`
  at the folder root adds the channel's own exclusions (every line becomes an exclude). Every
  symlink in the folder is excluded for the pass, and rclone runs in a throwaway container
  (`podman run --rm`, all capabilities dropped) that mounts only the channel folder at its real
  path and the sync state, filters (read-only) and key (read-only) at a random path per pass: a
  link planted to anywhere else — even mid-pass — resolves inside that container and can never
  write onto the host or into the sync state. A timed-out pass force-removes its container. A folder
  that is or contains the operator's home, the gateway root or the workspace root, a hidden
  configuration folder of the home (`~/.ssh`, `~/.config`, …), or a workspace folder that is not
  this channel's own (another channel's, the platform parent, `.runtime`) is refused — so is a Lean
  (clean-mode) channel, whose runs use a bare folder inside the gateway root. The first sync of a link merges both sides,
  the newer copy winning where both hold the same path; the completed `--resync` records what it
  was made for (local root, Drive folder, filters), and changing any of them makes the next pass a
  fresh `--resync` from a clean state dir instead of a bisync against the old pair's listings. Auth is a Workspace service account
  (+ optional domain-wide-delegation subject), passed to `rclone bisync` via flags — no interactive
  `rclone config`, no per-user OAuth, no secret in the child env. The key is entered by **pasting
  the service-account JSON** into the settings page: stored write-only (validated as a real SA key,
  never echoed back — only `hasKey` + the parsed `client_email` are shown so the admin knows which
  address to share folders with), and materialized by the engine to a `chmod 600` file in the
  runtime config dir (outside every sandbox) so rclone gets a file path, not the raw key. An
  on-host key-file path is kept as an advanced fallback. Global settings (Settings → Google Drive
  sync): master enable, pasted key / key-file path, impersonate subject, interval, conflict policy,
  rclone binary path (absolute path sidesteps the service unit's minimal PATH). Dormant unless enabled + a
  key exists + rclone is installed. A per-channel **Test** button verifies the service account can
  see the folder before the first sync (`rclone lsf`). Fresh service deployments provision the
  host-side binary; foreground installs use `~/.local/bin`. The update flow (`scripts/update.sh`,
  shared by the CLI / `/update` / admin button) repairs a missing binary when Drive sync is enabled,
  even when the checkout is already current. Downloads are checksum-verified, Linux-only,
  best-effort, and never abort the install/update. Failed availability probes are retried so a live
  install takes effect without restarting the daemon. The per-channel folder link can also be
  wired up **by asking the agent**
  (not only the admin UI): gateway control MCP tools `get_channel_drive_folder` (anyone — shows the
  link + whether sync is globally armed), `set_channel_drive_folder` (admins — validates/parses the
  link, saves it, runs the same read-only connection test, and reports the SA `client_email` to share
  the folder with), and `clear_channel_drive_folder` (admins — unlink/turn off). `src/gateway/drivesync.js`,
  `src/mcp/gateway-server.js`. → TEST-PLAN: Google Drive sync.
- **Google Drive sync on demand**: a pass no longer has to wait for the interval. The channel page
  (Conversations → the channel) has **Sync now** next to **Test**: it runs that one channel's saved
  link immediately (an unsaved edit is refused) and polls until the pass ends, showing ✓ synced /
  ✗ the concise failure reason. Settings → Google Drive sync has **Sync all now**: one sweep over
  every linked channel, then a per-channel outcome summary. In chat, asking the agent to "sync
  Drive now" calls the `sync_channel_drive` gateway tool (anyone allowed in the channel; no approval
  card — it runs the already-linked sync early, THIS channel only, never another). The tool goes
  through daemon IPC (`drivesync` kind) so the pass runs in the daemon on both MCP transports,
  shares the per-channel in-flight guard and outlives the turn; it waits ~40 s for the outcome and
  otherwise says the pass is still running. `get_channel_drive_folder` now also reports the last
  pass (time, ok/failed, first-resync, reason). A pass whose prior rclone listings record no file
  (including the empty listings rclone set aside as `.lst-err` after refusing them) runs as a
  `--resync` again, so a folder linked while empty on both sides starts syncing as soon as either
  side gets a file instead of failing every tick with rclone's exit 7. Any other missing listing
  stays an error: after a deliberate delete-everything rclone sets aside NON-empty listings, and a
  resync there would copy the deleted files back.
  **Interrupted passes recover by themselves, and a wedged sync is never silent.** With rclone
  1.66 or newer every pass carries `--resilient --recover --max-lock 30m`, so a pass cut off by a
  restart, the 20-minute timeout or a lost lock resumes from rclone's backup listings instead of
  leaving only `.lst-err` behind (an older rclone gets the old argv). A pass first looks for a
  container of an earlier pass of the same channel: a pass container outlives a daemon restart (the
  restart kills the `podman run` client, not the container), so the next daemon used to start a
  second bisync beside it and lose the lock race. While that container may still be a live pass the
  new pass is skipped; once this daemon has watched it for longer than any pass may run (25 min) it
  is removed (SIGTERM first) and the pass goes ahead (`drivesync_orphan_removed`). A pass that rclone
  aborts with "Must run --resync" marks the channel **needs resync**: the status says so in plain
  words, a `drivesync_needs_resync` event is logged, and every admin gets a Slack DM at most once a
  day per channel until it recovers. The gateway still never resyncs such a channel on its own; the
  channel page's **Resync** button (`POST /api/channels/:id/sync-now` with `{ "resync": true }`,
  confirmation required) runs the one-time `--resync`, which merges both sides.
  Manual passes obey the same global switch, key and
  rclone checks as the schedule; a pass already running for a channel is never doubled, and a
  manual sweep never stacks on the scheduled one. Status surfaces show a concise diagnostic, never
  the raw rclone tail. Admin API: `POST /api/channels/:id/sync-now`, `GET
  /api/channels/:id/sync-status`, `POST /api/drive-sync/sync-all`, `GET /api/drive-sync/status`
  (admin session); UI-started passes are logged as `drivesync_manual` events and every pass's
  `drivesync_run`/`drivesync_error` event carries its trigger. → TEST-PLAN: Google Drive sync.

## Skills platform (Core) — the local skill catalog

- **The gateway owns skill content.** A SQLite **catalog** (migration 14: `skills`,
  `skill_revisions`, `skill_revision_files`, `skill_sources`, `skill_templates`, `skill_usage`,
  `skill_proposals`) holds every skill a conversation can be granted as immutable, content-hashed
  **revisions** of the exact bytes of every file — `SKILL.md` included, binaries base64-round-
  tripped, 2 MB/file and 400 files/skill caps, traversal/absolute/reserved paths refused at the
  boundary (`src/gateway/skills/files.js`). The parsed frontmatter columns (name, description,
  category, tags, version, `requires`) are a DERIVED index rebuilt from the activated revision
  (`frontmatter.js` — a YAML-subset reader that never rewrites), so an unmodelled key such as
  `allowed-tools` is never lost; a catalog read resolves them for the EFFECTIVE revision, so a skill
  pinned to an older one advertises that revision's text beside that revision's files. Ownership is explicit per slug (`bundled` / `folder` / `git` /
  `local`); a write from another owner is a reported **conflict**, never an overwrite. Removal is a
  **tombstone** (revisions kept, dependents readable, a returning source restores it); an admin's
  removal is a sticky **exclusion** (`excluded_at`) that no sync or import undoes until restored.
  → TEST-PLAN: Skills platform (Core).
- **Repository sections (`channel_scope`)**: the skills repository is one shared library plus
  `channels/<channel id>/<slug>/` per channel; a skill in a channel's section is in that channel's
  tier automatically (`channelSkillGrants` = template ∪ section ∪ own), derived from the synced
  path or the scope a local skill was created with. `create_skill` from a channel defaults to a
  channel skill in that section (personal in a DM; `scope: "organization"` for the library — see
  *Skill ownership without approvals*); `set_skill_scope` (admins),
  the admin *Section* control and `POST /api/skills/catalog/:slug/scope` move a skill either way —
  files move in the repository (`moveSkillFiles`), promotion leaves the channel an explicit grant.
  → TEST-PLAN: Skills platform (round two).
- **Channel profiles without tokens.** The existing organization → conversation → user grant union
  resolves against the catalog on every message (`resolve.js`): `requires:` dependencies load with
  the skill that requires them (resolved every message, never stored as grants of their own, so
  they stay attributed to their parent and leave with it), missing links, tombstones, staged
  (unapproved) skills, dependency cycles
  and near-duplicate trigger descriptions are reported, and the **always-on context** of the
  profile (each active skill's name + description) is estimated and flagged above a soft cap
  (`skillsContextWarnTokens`, default 6000). The materializer (`materialize.js`, wired into
  `enableSkills`) writes the effective revision as REAL files under `.claude/skills/<slug>/`
  (marker + `.gateway-skill.json` manifest, write-on-change, executables kept 0755), replaces a
  Skills Manager stub of the same name, archives unselected or displaced local copies, prunes stale
  managed copies, and falls back to the pre-catalog host-folder copy for a name the catalog does not know.
  Claude receives the tree through its plugin, Codex through the `.agents/skills` link — no stub,
  no mid-turn fetch, no token. → TEST-PLAN: Skills platform (Core).
- **Bundled + host-folder import at boot** (`import-folder.js`, `index.js`): the starter library in
  `src/gateway/skills/bundled/` (`skill-authoring`, `channelgate`, `headless-app-creator`) imports as `bundled`; the operator's
  `~/.claude/skills`, `~/.agents/skills` and `GATEWAY_SKILL_SOURCES` import as `folder`-owned
  skills under their directory names (symlinks followed, nested skills excluded), so every stored
  grant still resolves; a vanished folder tombstones its skill and a returning one restores it.
  → TEST-PLAN: Skills platform (Core).
- **GitHub sources** (`git-sync.js`, Skills Manager's tarball sync ported and hardened): one
  repository per source, following `main`, with an optional subfolder encoded in its
  `/tree/main/<path>` URL; head resolved via the commits API, the
  whole repository fetched as ONE tarball (own ustar/pax reader, no dependency), every `SKILL.md`
  directory a skill with its sibling files (a nested skill owns its own), lossless bytes,
  **review** mode (default) staging every new/changed revision for an admin vs **auto** mode,
  commit **pins**, enable/disable, per-source last-sync state + stats + error (never discarding
  last-good), removals tombstoned, conflicts reported. Runs at boot, on a settings interval
  (`skillsSyncIntervalMinutes`, default 60, 0 = off), from the admin UI and from chat
  (`sync_skill_sources`, admins). Each source carries its own optional write-only GitHub token for
  private repositories or API rate limits; it never
  enters a conversation folder or an MCP config. Folder sources import a host directory the same
  way. → TEST-PLAN: Skills platform (Core).
- **Templates as data, followed live** (`templates.js`): seeded **Development / Sales /
  Marketing / Management** (explicit skills + categories), edited under Settings → Access
  Templates → *Skill templates* with a catalog checklist, resolved live against the catalog
  (category match case-insensitive). A conversation is ASSIGNED a template (`meta.skillTemplate`;
  Conversations → Tools, the Skills view, `set_channel_skill_template`, or a DM template's own
  field): its channel tier is the template's current skills plus the skills added to the
  conversation (`meta.skills`), so a template edit reaches every follower and additions come on
  top; `none` stops following and keeps the additions. **Preview** shows gains / keeps / drops and
  the always-on context cost in labelled numbers — what this tier adds, what the organization tier
  costs in every conversation whatever the template says, and the effective union measured against
  the soft cap. (2026-09-05, replacing the earlier snapshot-copy apply.)
  → TEST-PLAN: Skills platform (Core).
- **Chat verbs** (`src/mcp/tools/skills.js`, in the lockdown allowlist; the organization-tier admin
  verbs are in the control-plane approval map): `list_skills`, `show_channel_skills` (tiers,
  dependencies, missing/staged, context cost), `get_skill_file`, `list_skill_templates`,
  `preview_skill_template` (open); `add_channel_skills`, `remove_channel_skills`,
  `set_channel_skill_template` (any member, no card — a grant answers with the conversation's
  resulting always-on cost and any warning it crossed, e.g. the context soft cap, so the person who
  caused it hears about it). Personal `add_my_skills` / `remove_my_skills` mutations also persist a
  `user_skills_updated` audit event with the verified owner/author, originating conversation and
  actual added/removed skill names. Unchanged retries and denied requests do not claim a mutation;
  skill contents and credentials never enter that event. Admin `remove_org_skills` records an
  actual removal as `skill_revoked` with organization scope, verified author, originating
  conversation and removed names; denied or unchanged calls emit no mutation receipt. Removing
  organization grants remains automatic for a verified admin. `create_skill`, `update_skill`,
  `delete_skill` (tiered ownership, no
  card — see *Skill ownership without approvals*; partial files merge over the current revision),
  `propose_skill_change` (`change` with files, `promote`, `delete`, `feedback`),
  `list_skill_proposals` / `decide_skill_proposal` (admins; an approved change on a source-owned
  skill becomes a **pinned local override** so the source keeps flowing and the pin holds until
  unpinned; an approved promotion adds the skill to the organization tier), `skill_usage_report`,
  `sync_skill_sources`. Documented for the model in `gateway-usage` → `references/skills.md`.
  The bundled `skill-authoring` workflow distinguishes the complete initial package from partial
  update/proposal input: omitted files remain, and `update_skill.remove` explicitly deletes files.
  Every resulting revision remains a complete immutable package.
  → TEST-PLAN: Skills platform (Core).
- **Skill ownership without approvals** (operator decision 2026-09-27). Three tiers, three owners:
  a **personal** skill is its author's, a **channel** (project) skill — one in a channel's section —
  belongs to that channel's members, and the **organization** library is moderated by admins.
  `create_skill`, `update_skill`, `delete_skill`, `add_channel_skills`, `remove_channel_skills` and
  `set_channel_skill_template` are OUT of the control-plane approval map: personal and channel
  changes apply at once with no card, even for a non-admin, and every result tells the model to
  announce the change in its reply (audited as `skill_created` / `skill_updated` /
  `skill_revoked` / `skill_removed`). `create_skill` without a scope makes a channel skill (a
  personal one in a DM) — the agent no longer asks where it goes; `scope: "organization"` is an
  admin's direct library write, and for anyone else a channel skill plus a `promote` proposal
  (approving it moves the channel skill into the library). `update_skill`: personal → its author,
  channel → any member of that channel, organization → an admin (a non-admin's edit is filed as a
  `change` proposal automatically). Edits in place cover local skills AND skills synced from the
  configured publish repository (`skillEditability`: the new revision is pushed back to the skill's
  own folder; a failed push pins it so a sync cannot revert it; a pinned skill is re-pinned to the
  edit). Bundled, host-folder, other-repository and peer-gateway skills are read-only: the tool
  explains how to extend one with a companion skill that `requires:` it. Deactivating is not
  deleting: `remove_channel_skills` turns a template or section skill off for that conversation only
  (`meta.skillsOff`, honored by `channelSkillGrants` and the Slack skills manager) and
  `add_channel_skills` turns it back on; a catalog delete is an admin's (or a personal skill's
  author's), and anyone else's `delete_skill` deactivates here and files a `delete` proposal.
  `set_skill_scope` is admin-only. The organization-wide admin verbs (`decide_skill_proposal` for
  anything but a channel's own edit, org grants, sources, governance, exclusion, `publish_skill`,
  `set_skill_scope`) keep their card.
  **Channel members decide edits of their own skills** (2026-11-20). A `change` or `feedback`
  proposal for a channel skill this gateway can write (`skillEditability`) — typically filed from
  ANOTHER conversation, whose members may not edit it directly — is decided by the members of the
  channel that owns the skill, from that channel, as well as by any admin
  (`proposalDecider` in `src/gateway/skills/authoring.js`). It is the same power those members
  already hold through `update_skill`, so it posts no card (the gate's tier is computed per proposal
  in `src/mcp/gateway-server.js`); an approved change lands exactly like their own `update_skill`
  (published, never a pinned override) and is audited as `skill_proposal_decided` with
  `by: "channel"`. `list_skill_proposals` shows a non-admin the proposals their channel decides.
  Everything else stays an admin's, with the card where it had one: an organization skill's edit,
  a channel skill from a source the gateway cannot write (approving would pin an override),
  `promote`, `delete` and `template`, and a member of any OTHER channel is refused. The
  `update_skill` / `propose_skill_change` replies name who decides.
  Accepted residual risk: injected content in an authorized turn can write a channel or personal
  skill, never an organization one. → TEST-PLAN: Skills platform (skill ownership without approvals).
- **Template requests and admin template edits from chat.** There is no "team" scope: a team's skill
  set is a template. `update_skill_template` (admins, control-plane card) adds/removes skills in a
  template, live for every conversation following it; anyone asks with `propose_skill_change`
  `kind: "template"` + `template` (resolved by slug or name, stored in `skill_proposals.target`,
  migration 31; personal, unknown and already-included skills are refused), and an approved request
  adds the skill to the template (`skill_template_changed` audit). The admin Review tab shows the
  target. → TEST-PLAN: Skills platform (skill ownership without approvals).
- **Usage telemetry** (`usage.js`, on the run event stream in `run.js`): Claude's `Skill` tool call
  is an **exact** signal (the stream parser now names the skill as the tool target); a Codex/shell
  read of `…/skills/<slug>/SKILL.md` is **inferred** and labelled so; one row per run/skill/signal
  with skill, revision, conversation, user, engine, session, run and origin — never prompt text or
  content. A shell line that reads several skills at once records **every** one of them, through
  either skills directory, absolute or relative, quoted or `~`-relative (2026-09-06). Reports
  (chat + admin UI) list what fired, which granted skills **never** fired, and the notes that make
  the numbers readable (exact vs inferred, capture is not retroactive).
  → TEST-PLAN: Skills platform (Core).
- **Admin UI → Skills** (`public/admin-skills.js`, `src/web/routes/skills.js`): catalog (search,
  owner, source, category plus Enabled / Discoverable / Mandatory / Assigned state filters (Assigned means a direct
  organization, conversation, template, or channel-section grant), detail with
  files/frontmatter/revisions, pin/rollback, grant to a conversation,
  remove/restore, create a local skill), **Review** (staged source revisions and proposals with
  approve/reject), focused **Sources** (clickable source cards with sync status; each opens its own
  searchable skill list including disabled rows, with Enabled, organization-wide Discoverable and
  Mandatory switches; source credentials/mode/pin/removal are grouped in collapsible settings;
  Add source offers GitHub or another ChannelGate with kind-specific inputs), separate **Sync settings** (catalog timing,
  publishing, webhook) and **MCP** (endpoint + tokens),
  selection-first **Templates** with searchable skill/category controls and assignment preview,
  and searchable/alphabetic **Usage** with By skill / By channel rollups, compact comparison bars,
  detection provenance and explained context warnings instead of every profile's full skill dump.
  Catalog state filters are enforced in both the API and browser, so newly served static assets do
  not expose cosmetic controls while the long-running daemon is waiting to restart.
  Every search box here (catalog, per-source, usage) is commit-on-demand: typing records a draft
  and nothing else, and the search runs on Enter, on the **Search** button beside the box
  (highlighted while a typed query is still unsearched), or when the box is cleared with Escape or
  the browser's own ×. Filtering per keystroke re-rendered the panel under the cursor and the
  rebuilt input came back focused at offset 0, which scattered what was typed; a render that does
  happen under a focused field now restores its caret.
  → TEST-PLAN: Skills platform (Core), Skills search boxes accept typing.
- **Governed skill discovery and mandatory loading**: every catalog row can be disabled without
  disabling its source, approved for member/agent discovery, or made mandatory in every
  conversation. Mandatory implies enabled + discoverable; effective profiles remain mandatory ∪
  template ∪ channel ∪ personal ∪ dependencies. Catalog search includes source labels, category
  and source API filters; usage-led screens sort descending and Overview charts the top ten skills.
  Explicit folder sources report missing, unreadable or non-directory roots as failed syncs in
  the API and source status, preserving the last approved skill revision. A valid empty directory
  remains a successful empty scan; optional host discovery may still skip absent directories.
  Restoring the source and syncing clears the failure. → TEST-PLAN: Skill source read failures.
  Templates select explicit skills only. → TEST-PLAN: Skills platform (governance and usage).
- **Personal skills and self-service grants.** A skill created with `personal: true` (or switched in
  the admin UI) is visible and grantable only to its author (admins see everything) and is never
  published or exported; a `promote` proposal, once approved, makes it an organization skill.
  `add_my_skills` / `remove_my_skills` let any approved member carry catalog skills in their OWN
  runs (the user tier of the grant union — Skills Manager's "stars"), no card needed; `delete_skill`
  removes your own personal skill, or any local skill for an admin (tombstone). Proposals gain `kind: feedback` (a note without files).
  Admins get chat verbs for the organization tier (`add_org_skills` / `remove_org_skills`), the
  sources (`list_skill_sources`, `add_skill_source`, `set_skill_source`, `remove_skill_source`),
  exclusions (`set_skill_excluded`) and `get_skill_info`. → TEST-PLAN: Skills platform (round two).
- **Git publishing** (`src/gateway/skills/publish.js`): with a publish repository configured
  (Settings via the Skills view: repository, folder, mode, fixed `main`) and its own write-only GitHub token,
  every new revision of a local skill — create, update, approved change, promotion — is pushed
  through the GitHub Contents API (one commit per file under `<folder>/<slug>/`, dropped files
  deleted) and the revision records the commit. When the publish repository is also a git source,
  the published skill is ADOPTED by that source (owner git, same source), so the next sync sees its
  own files instead of a conflict — authored in chat, pushed to GitHub, part of the library.
  `publish_skill` (managers) and the admin UI push on demand; publishing is best effort and never
  blocks a turn. → TEST-PLAN: Skills platform (round two).
- **Webhook-triggered sync.** `POST /api/skills/webhook/github` (outside the admin session)
  verifies GitHub's `X-Hub-Signature-256` over the raw body against the write-only webhook secret,
  matches the pushed repository against the git sources, and schedules a debounced sync of each —
  seconds instead of the interval. `ping` events answer without syncing.
  → TEST-PLAN: Skills platform (round two).
- **The catalog's own MCP endpoint** (`POST /mcp/skills`, stateless Streamable HTTP,
  `src/web/skills-mcp.js`): any MCP client — laptop Claude Code, Codex, another gateway — uses the
  catalog with a bearer **access token** minted in the admin UI (`skill_access_tokens`: random,
  shown once, stored hashed, scoped `read` / `propose` / `manage` / `sync`, revocable, last-used
  tracked). Skills Manager's `library_*` surface is kept for the read/author subset
  (`library_search_skills` with facets + pagination, `library_get_skill_info`,
  `library_get_skill_file`, `library_list_templates`, `library_whoami`,
  `library_suggest_skill_change`, `library_create_skill`, `library_update_skill`) plus
  `library_export` / `library_export_skill` for peers. Personal skills never leave the gateway.
  → TEST-PLAN: Skills platform (round two).
- **Gateway-to-gateway sources** (`src/gateway/skills/peer-sync.js`): a source of kind `gateway`
  (a peer's URL + a token with the `sync` scope, stored write-only) pulls the peer's organization
  skills through that endpoint — staged in review mode, active in auto mode, tombstoned when the
  peer drops them, last-good kept on failure — so a second gateway (a follower gateway tracking a primary one) shares
  one library with nothing but a URL and a token. All source kinds (git / folder / gateway) sync
  through one dispatcher on the interval, from the UI and from chat.
  → TEST-PLAN: Skills platform (round two).
- **Compatibility declarations** (`compatibility:` in a skill's frontmatter: `engines`,
  `platforms`, `min_gateway`, `mcp`) are checked against the conversation's engine, platform,
  gateway version and MCP servers and reported as notes in `show_channel_skills` — advisory, never
  a refusal. → TEST-PLAN: Skills platform (round two).
- **Migration from Skills Manager** (`scripts/migrate-skills-manager.mjs`, idempotent, `--dry-run`):
  using the tokens the retired integration stored, every Skills Manager repository becomes a git
  source (auto mode) and is synced (the host's `gh auth token` is stored as the GitHub token when
  none is set); the organization token's effective favorites become the organization tier, a
  channel token's favorites that channel's grants, a user token's favorites that user's tier; with
  Skills Manager's Supabase service credentials, team favorites become templates (Development,
  Sales & Marketing → sales + marketing, Management, Admin), admin exclusions become tombstones,
  and each token user's personal skills become personal local skills.
  → TEST-PLAN: Skills platform (round two).

## Licensing (`src/ee/` — proprietary, source-visible)
- **Tiered license keys.** No key: 1 conversation per UTC month, 500 AI messages in it. Free key:
  every conversation, 500 AI messages per conversation per month. Enterprise key: unlimited.
  Limits are SERVER-defined and ride a signed payload, so the Licensor can change what a key is
  worth without shipping a release; the no-key floor is the only limit compiled in
  (`src/ee/tiers.js`). → TEST-PLAN: Licensing.
- **Key storage** in Settings (`licenseKey`), with `CHANNELGATE_LICENSE_KEY` as the bootstrap
  source. Listings return `hasLicenseKey` + `licenseKeyLast4` only; the value is fetched one at a
  time through the existing `POST /api/secrets/reveal` allowlist, behind a fresh admin password.
- **Verification** against `POST {platform}/v1/license/verify` at boot and every 24 h, with the
  response's Ed25519 signature verified locally against the key in
  `src/ee/license-public-key.js`. The compiled trust root matches the production platform at
  `https://channelgate.dev`; `CHANNELGATE_LICENSE_PUBLIC_KEY` overrides it for staging or a
  coordinated rotation. The
  boot path never awaits it — Slack connects while the check is in flight and the run gate reads
  the cached state, so a slow or dead platform costs the daemon nothing.
- **State machine** `no_key · valid · invalid · revoked · expired · grace · expired_grace ·
  payload_rejected`, all of
  them healthy daemon states. Unreachable keeps the last verified tier for 14 days (`grace`); past
  that the tier is STILL kept until the next UTC month boundary and only then falls back to the
  no-key limits — never mid-month, never silently. `invalid`/`revoked` drop immediately. So does
  `expired`: a licence that passed its own `expiresAt` ran out on its own terms — that is not a
  deployment that lost contact, and the date was known in advance — so it is resolved BEFORE the
  unreachable lane, grants the no-key limits, and reports no tier. That ordering is what makes the
  air-gapped promise true: an offline payload is stamped as verified at read time, so an expired one
  routed through grace would have looked freshly checked forever. A response whose signature does
  not verify changes nothing in either direction. An in-process event fires on every state change.
- **Rejected answers say why** (OPS-11, 2026-12-03). A `CHANNELGATE_LICENSE_PAYLOAD` that is set
  but cannot be trusted — unreadable, not a well-formed license, or failing its signature check —
  grants nothing, exactly as before, and the reason is carried to the state: when nothing else
  grants a tier (no key, or a key never verified online) the state is `payload_rejected` with an
  error banner naming the problem. A signature failure names the key it was checked against: the
  configured `CHANNELGATE_LICENSE_PUBLIC_KEY` ("changed after it was signed, or signed for a
  different public key") or the embedded production key because `CHANNELGATE_LICENSE_PUBLIC_KEY`
  is not set (the matching public key is missing from this deployment). It is never reported as an
  unreachable platform. `payload_rejected` only renames resolutions that already carried the no-key
  limits and no licence, so enforcement is unchanged; a key verified online keeps its state and the
  card adds an *Offline payload: rejected — …* line (`offlinePayloadRejected` on `/api/license`
  and in `get_license_status`). The boot warning carries the same reason. A platform answer whose
  signature (or shape) is rejected keeps the `grace` lane and its limits, but its banner says the
  platform's answer failed signature verification instead of "the platform is unreachable".
- **Monthly enforcement**, in `licenseAdmission()` (`src/ee/limits.js`), called from the
  run orchestrator before a turn provisions a folder, mints a session, or spawns an engine:
  legacy active-channel admission and channel AI-run counts (persisted in `license_usage`), plus
  100 active chat threads per channel per UTC month (`conversationsPerChannelPerMonth`).
  Existing threads retain admission through a stricter limit or downgrade for that month; new
  threads reset with the next UTC month. Thread activity starts tracking on upgrade, without
  inventing historical usage. AI runs are counted AT SPAWN for every
  origin except memory-review runs, with a one-time 80 % warning prefixed to the answer the user
  is already getting. A refused turn returns a short, platform-degraded reply carrying the sign-up
  link — never an exception, never silence, and no run starts.
- **Admin License card** (Settings → License): state banner, tier, key last four, last and next
  verification, expiry, installation id, platform URL, a rejected offline payload's reason,
  *Verify now*, key set/clear via the shared reveal control, and this month's per-conversation
  usage bars against the limit line.
- **Enterprise refusals carry their reason over HTTP.** `requireEnterpriseFeature()` marks its
  fixed refusal sentence exposable, and the web error handler (`src/web/error-handler.ts`) answers
  an exposed error with its message and machine code, so `PUT /api/settings` with new
  organization instructions on a non-Enterprise license answers `403 {error: "Organization-wide
  agent instructions requires an active Enterprise license.", code: "enterprise_required"}` instead
  of `403 {error: "bad request"}`. Unexposed errors stay masked.
- **Gateway MCP tools**: `get_license_status` (any allowed user; never shows the key) and
  `set_license_key` / `clear_license_key` (admins only, behind the control-plane approval click,
  and the key value is never echoed — not even into the approval card).
- **Exactly two outbound payloads**, and nothing else: the verify request (key, installation id,
  version) and the daily/at-shutdown usage report (installation id, key **hash**, version, UTC
  month, per-conversation **hashes** + counts). Never message content, user ids, channel names, or
  credentials. The installation id is a random UUID, not derived from the host.
- **Air-gapped mode**: `CHANNELGATE_LICENSE_PAYLOAD` carries a signed license verified locally
  against the same public key; such an install makes no outbound request at all.

## Storage
- All operational data in one SQLite database (`~/.channelgate/gateway.db`, built-in
  `node:sqlite`, WAL): users, channels, per-channel meta, sessions, schedules, acks, followups,
  background jobs, in-flight interactive runs (`active_runs`, for restart recovery), the usage ledger,
  and the event log. Config that stays as JSON: `settings.json`,
  `mcp-catalog.json`, and each channel's `.claude/settings.json` lockdown file.
- Versioned, auto-applied schema migrations (`PRAGMA user_version`) — updating a machine and
  restarting brings its schema up to date with no manual step; no native build (portable to any
  Node 24+ host). One-time import of the pre-SQLite JSON/JSONL on first boot (old files kept as
  inert backups). Daemon + MCP-server processes share the DB safely via SQLite locking.
- **The legacy import reads the legacy layout.** The pre-SQLite tree keeps a channel's files at
  `channels/<slug>/{meta,sessions}.json` — it predates both SQLite and the per-platform channel
  folders — so the import spells that path out rather than going through the path helpers, which
  moved with the folder rename and now resolve to `channels/<platform>/<slug>/`. It has to: the
  boot migration reads its channel records from the store, which opens the database and runs this
  import, before it moves a single folder. The current layout is accepted as a fallback for a
  half-migrated tree, a platform folder is never mistaken for a slug, and both the one-time flag
  and the untouched source files are unchanged. → TEST-PLAN: Storage / SQLite (Slice 9).

## Observability
- Live streaming feedback in Slack + a width-conscious stats footer per reply:
  `Opus 4.8 1M · 14.4s · 34.8k/214 · $0.15 · 17%` (model · duration · tokens in/out compacted ·
  cost at 2 decimals · context% against the MODEL's own window — 1M variants use 1,000,000
  (read from the CONFIGURED model as well as the runtime one, and ahead of any runtime-reported
  window: the CLI does not echo the suffix back, reporting an `opus[1m]` run as plain
  `claude-opus-5` with the family's standard 200k, which measured a 1M run against a window five
  times too small),
  other Claude models 200k, Codex prefers the rollout's runtime-reported usable window (with the
  engine declaration as fallback), unknown models fall back to Settings →
  contextWindow; no icons/unit labels). The reply footer's controls are the reply menu (📂 Files, 🔑 Variables,
  ⚙️ Settings — see *Reply menu*) and any 📄 review-file buttons, in one actions row under the stats
  context. The resume command is NOT one of them —
  it lives in Settings → **Diagnostics**, `/menu` and `/resume`. Model = the configured cascade that governed the turn (thread override → channel/DM
  model → gateway default) → CLI-reported runtime model (when nothing is configured) → engine name;
  context% and Codex cost rates still key on the CLI-reported runtime model, where multi-model
  Claude `modelUsage` maps use the model with dominant output tokens, and a reported
  `contextWindow` for that model overrides id-pattern guessing.
- Tool and plan history remains available in Slack's expandable native toolbox card; completed
  replies do not repeat its step count and elapsed time in a separate text recap line.
- **Global footer-cost visibility** (Settings → Behavior → Slack replies): administrators can hide
  exact/estimated dollar cost from every Slack run footer while keeping model, duration, tokens,
  and context percentage. Existing installs default on; the setting affects subsequent replies
  immediately, and the Admin form adopts the boolean returned by the successful write without a
  follow-up read. Usage accounting, Overview, Activity, conversation cost badges, and API results
  always retain cost independently of this display preference. → TEST-PLAN: Observability.
- Structured event log in the `events` table (no secrets), queryable by day/channel/user.
- **Channel policy audit (`channel_meta_changed`).** A conversation's meta record IS its security
  posture, so every successful change to it writes one event naming the conversation, the principal
  and the POLICY keys that actually moved, with before/after values. Every surface that can change
  it goes through the same diff helper (`src/config/channel-audit.js` → `policyDiff`): the admin
  API's channel and DM saves (actor `admin-ui` — the UI authenticates one shared password, so there
  is no personal identity to attribute), the gateway control MCP tools (`set_channel_admin_mode`,
  `set_channel_network`, `set_channel_bash`, `set_channel_auto_mode`, `set_channel_workdir` /
  `clear_channel_workdir`, `set_channel_drive_folder` / `clear_channel_drive_folder`,
  `add_channel_mcps` / `remove_channel_mcps`), the typed `/mode` command and the `/model` runtime
  picker (actor = the chat author's own id, also in the event's author column). The allowlist is
  curated — profile, the four capability flags, cleanMode, engine/model/effort,
  runtime, workDir, the Drive sync link, access/manageAccess/managers/allowedUsers, the two MCP
  allowlists, the DM template, the skill template, and skills as a COUNT — so a token, a per-channel
  environment value or any other field can never reach an audit row. Only keys that changed are
  recorded, a save that moves no policy key writes nothing at all, list keys are compared by sorted
  name (a reorder is not a change), and one row's payload is bounded (over ~8 KB, list values
  collapse to counts). Chat-side skill grants write the same `skill_granted` / `skill_revoked` /
  `skill_template_assigned` rows the admin UI does. → TEST-PLAN: Observability.
- **Refused secret reveals are audited (`secret_reveal_rejected`).** `POST /api/secrets/reveal`
  answers 400 for any field off the reveal allowlist; it now logs the attempt — scope, field and id
  NAMES (clipped, never a value) plus the admin principal — BEFORE returning, so an enumeration
  sweep with a borrowed session leaves a trail instead of nothing. A wrong password still logs
  `secret_reveal_denied` and a granted reveal still logs `secret_revealed`, neither with the value —
  and all three now carry the admin principal (`admin-ui`) instead of an empty author, so no row
  reads as unattributed. → TEST-PLAN: Observability.
- Usage accounting preserves one immutable run/raw-evidence row in `usage` across interactive,
  scheduled, and background work. Canonical Codex root and native-child deltas live in
  `usage_components`, with per-request cache/context/model evidence in `usage_requests`; child
  components add tokens/value without pretending to be Slack runs. Dashboard and Activity use the
  canonical components when present and leave rotated/unverifiable rows explicitly legacy. A
  dry-run-first `npm run usage:repair` backfills surviving rollouts; `--apply` freezes its usage-id
  cutoff, makes a consistent SQLite backup, and applies an idempotent repair batch. The daemon
  also runs the same repair automatically at boot whenever un-repaired legacy codex rows exist
  beyond the last batch's cutoff (backup first; a batch is recorded even on zero matches so settled
  history is never rescanned) — updating + restarting another gateway recalculates its history with
  no manual command.
- **Claude turns are charged their own delta, whole tree, per model.** Claude Code's terminal
  result reports the provider SESSION's cumulative `total_cost_usd` and `modelUsage` (CLI ≥
  2.1.277 restores a resumed session's earlier spend) while `usage` covers the main loop only,
  without subagents. The ledger (`src/db/claude-session-usage.js`, applied inside `recordUsage`
  for every call site — interactive, warm pool, scheduled, background, API, memory review)
  differences each run against the same session's last recorded cumulative, so a resumed thread
  is never charged its history again; records one `usage_components` row per model the run spent
  on (the answering model as `root`, a Sonnet subagent or the Haiku helper as `auxiliary`) with
  the CLI's own per-model cost (`pricing_basis = claude-cli-reported`), so the Models chart and
  the per-model split show subagent spend under the model that incurred it; and keeps the raw
  cumulative figures beside the row (`provider_cost_cumulative`, `provider_model_usage`) as the
  next run's baseline. A cumulative that goes DOWN (a CLI that restarted its totals) is taken at
  face value and never recorded negative; a per-model split that does not reconcile with the
  run's cost delta is dropped as a whole rather than charted inconsistently. Migration 41
  re-differences the Claude rows recorded since the image first pinned a cumulative-reporting CLI
  (2026-09-24) losslessly: each row's original figure survives in `provider_cost_cumulative`, and
  the repair is idempotent. → TEST-PLAN: Per-model dashboard stacking.
- **Per-model Codex Standard API-equivalent rates** (Settings → Behavior): Codex reports no dollar
  cost, so the ledger and reply footer estimate attribution value from an editable $/1M table —
  input / cached-input / output per model (GPT-6 Astra/Sol/Luna, GPT-6.1 Sol, GPT-5.6
  Sol/Terra/Luna and alias, GPT-5.5, GPT-5.4/mini/nano, GPT-5.3 Codex). GPT-6.1 Sol's
  2026-09-29 launch rate is $2/$0.10/$10 per million tokens. Cached reads are a subset of input
  and never double-counted; cache writes use 1.25× input, and eligible requests above 272K input
  use 2× input/cache plus 1.5× output. The threshold is evaluated per request, never against a
  turn aggregate. Official aliases/snapshots match on model boundaries; an unresolved CLI model
  remains unpriced instead of being guessed. Retired full-table defaults migrate to current
  rates while genuine admin overrides survive. Historical pricing preserves GPT-5.6 Sol's
  $5/$0.50/$30 before 2026-08-21, Terra's $2.50/$0.25/$15 before 2026-07-30, and Luna's
  $1/$0.10/$6 before 2026-07-30; their respective current rates apply from those dates.
  GPT-6.1 Sol's default is unavailable before its launch date. The 2026-10-22 pricing basis
  defers boot-time historical refresh until an operator audits the ledger impact and explicitly
  runs `npm run usage:reprice -- --apply`. The default command previews request/component/parent
  deltas since 2026-07-13 without writes; apply backs up first and records the basis atomically.
  Subsequent boots skip settled history and can repair stale rows from an older daemon after
  manual apply. Claude runs are never priced with OpenAI rates. Legacy blended rate remains a
  hidden last-resort fallback for explicitly unknown models.
  → TEST-PLAN: Observability.
- Audit admin tab: monthly totals, per-channel rollups, and a recent-runs feed over the ledger +
  event log (`GET /api/audit`, `GET /api/audit/events`). No spend cap — visibility only.
- Dropped-write counters: best-effort persists (usage ledger, event log, bg jobs) count their
  failures (`src/util/drops.js`, rate-limited warn) and surface on `/api/health` as
  `droppedWrites` — silent ledger divergence under DB contention is now observable.
- **Automated tests**: `npm test` runs the node:test unit suites in `test/` (format escaping/
  chunking, run queue, TTL dedupe, child-env allowlist, path containment, login backoff, slugify,
  cron catch-up, followups store, semaphore, pool eviction — 100+ tests). CI-ready.
- **Fail-closed boundary hardening**: API file downloads revalidate DNS/SSRF policy on every
  redirect, CONNECT only to the exact addresses that passed the check (no second DNS resolution —
  the rebinding TOCTOU is closed), drop Authorization/Cookie headers when a redirect changes
  origin, and stop streaming at 25 MB; completion webhooks take the same pinned path.
  Bot-owned Slack List reads/writes require Slack `files.info` to show the List shared in the
  current channel. SQLite enforces globally unique channel slugs, allocated under a write
  transaction (with a v8 duplicate repair). Revoked managed skills remove only marker-owned
  gateway copies, never project skills or symlinks. Runtime-secret chmod/cleanup failures and a
  failed first-boot password write abort startup instead of opening the daemon insecurely. The
  first-boot password is minted whenever no OPERATOR key is in `settings.json` — the installer's
  own pre-boot `whisperEnabled` answer does not count, so `npm run setup` never skips it.
  → TEST-PLAN: A7 boundary hardening.
- Dashboard admin tab (default landing view): usage overview for a selectable **date range**,
  **harness** (All by default, Claude, or Codex) and **source** (Gateway + outside by default, chat
  gateway only, or outside the gateway only) —
  Today, Last 7 days, Last 30 days, This month, Last month, This year, Last year
  (`GET /api/dashboard?range=…&harness=…&source=…`, SQL rollups). The bucket granularity adapts to the range: **hour**
  for a single day, **day** for weeks/months, **month** for years — series gap-filled so charts stay
  stable. KPI tiles (Token Est Cost, separate Claude and Codex costs, Outside the gateway, sessions,
  active users, active sessions, and total tokens), per-bucket charts for sessions/tokens/cost, a
  sessions-per-user bar list (descending), and a per-channel sessions+cost bar chart. Pure inline
  SVG + div bars — no chart library, no build step. → TEST-PLAN: Admin UI.
- **Every Overview time chart is stacked by the model that answered.** A cost, run or token column split
  by model answers "did spend rise because we ran more, or because we moved onto a pricier model" —
  which one undifferentiated line cannot. Attribution is per component, not per run: a Codex turn
  whose subagent ran a different model contributes a slice to EACH, while the run itself is still
  counted once (`MODEL_ATTRIBUTION_CTE` in `src/gateway/usage.js`). The split reconciles with the
  headline by construction — a run whose components are only partly priced contributes no dollars
  to any model, exactly as the canonical rollup drops it — so the columns always add up to the total
  beside them. Model ids are normalised for display (`modelDisplayLabel`): a dated snapshot
  (`claude-haiku-4-5-20251001`) reads as its family, a context variant keeps its `1M` marker, an
  OpenAI id becomes `GPT-5.6 Sol`, and an unrecognised id passes through verbatim rather than being
  forced into a family. → TEST-PLAN: Admin UI.
- **A run that recorded no model is charted under a per-engine fallback** (Settings → Agent
  defaults; `claude-opus-5` and `gpt-5.6-sol` by default, each editable, blank = leave unknown).
  The gateway only began resolving the runtime model partway through its life, so older rows carry
  none at all — 387 runs, $990 and 443M tokens on the development deployment — which would sit in
  one undifferentiated "model unknown" band. This is ATTRIBUTION only: it decides which band an
  already-recorded figure belongs to and never prices anything, so no spend is invented and the
  per-model totals still reconcile to the headline exactly. The Models card reports how many runs
  in each band were filled in this way ("… · 387 assumed") plus a note under the list, so the
  assumption stays visible instead of passing as measurement. Attempting to RECOVER the real model
  was tried and rejected: matching those rows to transcript turns by token counts resolved fewer
  than 1 in 25 (most of the era's transcripts have since moved into per-channel containers), and a
  wrong model on a spend chart is worse than a declared assumption. → TEST-PLAN: Admin UI.
- **A dedicated Models chart**, answering "which models are used more" directly: every model in the
  window as a bar — token cost, its share of spend, runs (and how many of them came from outside
  the gateway) and tokens. The stacked charts above cap at the seven largest models plus a neutral
  "Other" segment, because a generated ninth hue stops being readable; this card
  lists everything, so nothing is hidden by that cap. Colours come from a categorical palette
  validated for the admin surface (lightness band, chroma floor, adjacent colourblind separation,
  normal-vision separation and 3:1 contrast all pass) and are keyed on the MODEL, so changing range,
  harness or source never repaints the series that survived the filter. Each chart carries a legend
  and a crosshair tooltip breaking the hovered bucket down per model (pointer or keyboard).
  → TEST-PLAN: Admin UI.
- **Overview chart order and details:** four compact cards show token cost, runs, tokens and usage
  sources. Below them, full-width cards show Models, Channels, Users and Skills in that order.
  Time buckets draw stacked columns. Hovering or keyboard-focusing a source, channel or user bar
  shows the total and its per-model values for that bar's metric; the same model colours and labels
  appear in the time-chart tooltips and legend. → TEST-PLAN: Per-model dashboard stacking.
- **The bar lists stack by model too**, in the same colours and the same order as the charts, so one
  hue means one model across the whole page: Runs per user (stacked by runs), Channels (all three
  bars — runs, token cost, tokens — each stacked by its own metric), and Where usage came from
  (stacked by cost). A channel whose cost bar is mostly one hue while its runs bar is mostly another
  is running a few expensive turns on a pricier model, which single-hue bars could not show. The
  ledger and the transcript scan agree on ONE key per model (`mergeModelKey`): the ledger stores
  what the CLI reported, including a dated snapshot, while the scanners fold those onto the billing
  id — merging them without a shared key produced two identically-labelled "Haiku 4.5" rows and
  broke segment lookup. A CONTEXT variant (`opus[1m]`) is deliberately kept distinct: same price,
  different configuration. → TEST-PLAN: Admin UI.
- **Usage the gateway never launched is counted too** (`src/gateway/external-usage.js`). The same
  two engines, on the same machine and the same billing account, are also driven by hand — a
  terminal `claude`/`codex` in a channel's work folder, the VS Code extension, the desktop apps, and
  SSH or VS Code sessions INSIDE a channel container. Both CLIs keep the evidence (Claude Code a
  transcript per session, Codex a rollout per thread, each carrying model, token counts, working
  directory and the client that drove it), so an hourly read-only scan collects it into
  `external_usage` and the Overview shows it beside the ledger: an "Outside the gateway" KPI, a
  "Where usage came from" breakdown (chat gateway / terminal CLI / VS Code / desktop app /
  headless), the same per-model stacking, and a `source` filter that partitions the totals. Three
  rules keep it honest:
  - **Nothing is counted twice.** Whose session a transcript belongs to is decided by one
    classifier (`sessionAttribution`). An id recorded in the ledger is proof — `usage.session_id`
    (schema 28), the live thread bindings, and Codex's component sessions, including a subagent
    whose parent is a gateway run. Everything else is a PLACE argument, because the places the
    gateway runs in are ones nobody drives an engine from by hand: inside a channel container the
    only thing that ever runs an engine headlessly is the gateway (interactive work there arrives
    over SSH or the VS Code lease and stamps itself `cli`/`claude-vscode`), and on the host a
    headless session whose working directory is a channel's own folder — or the gateway runtime
    root, which is where the Claude token-relay turn lives — is a gateway run whose session row has
    since rotated out. The residual error is a person's own scripted `claude -p` inside a channel
    folder being read as the gateway's, which understates outside usage rather than charging the
    operator for the gateway's own spend. Measured over the development deployment's whole history:
    725 of 1,146 Claude transcripts and 1,085 of 1,404 Codex rollouts identified by id, 222 more
    recovered by folder and 98 as gateway housekeeping, leaving 251 genuinely outside sessions.
  - **All history is read, and every pass says how it attributed it.** Because the classifier does
    not depend on session ids alone, the scan covers a machine's entire engine history rather than
    only what happened after ids started being recorded. The scan summary and the Overview report
    how many sessions were recognised as the gateway's own and by which evidence — the number that
    makes the outside figure believable. `CHANNELGATE_EXTERNAL_USAGE_SINCE` limits the window for
    an operator who wants only recent history.
  - **How a session was driven is reported, never inferred.** `origin` comes from the client's own
    stamp (Claude's `entrypoint`, Codex's `originator`). Outside the places the gateway runs, a
    headless invocation is labelled `headless` rather than presented as a person at a keyboard.
    A transcript that records no API call at all (an interrupted turn, a test fixture) is counted
    as neither: it is not outside usage, it is not usage.
- **One API response is charged once.** Claude Code writes one assistant record PER CONTENT BLOCK —
  same `requestId`, same `message.id` and the same `usage` object, differing only in `uuid` and
  `apiBlockIndex` — so summing the records bills a single request two or three times. Usage is
  therefore counted per request. Validated against the sessions where Claude Code recorded its OWN
  final cost (`cost-state`): counting per record overstated spend by 21% in aggregate and up to 3x
  on one session, while counting per request reproduces Claude Code's figure to **0.000%** across
  every self-contained session on the development machine. → TEST-PLAN: Observability.
- **A deployment reprocesses itself.** A pass never re-reads a bookmarked transcript, which keeps
  the hourly scan cheap — and would otherwise freeze a wrong answer in place forever. So each pass
  compares a fingerprint of the SCANNER (`EXTERNAL_SCAN_LOGIC_VERSION`, bumped alongside any change
  to what the scanners extract or how a session is attributed) and of the RATE tables against the
  one it last completed. On a mismatch — or on a gateway holding rows written before this marker
  existed, which is exactly the build whose Claude figures were up to 3x high — it forgets its
  bookmarks once and the ordinary incremental machinery re-reads everything over the next few
  passes, replacing each session's rows as it goes. Updating a gateway therefore restates its own
  history with no operator step; editing a rate table does the same. The per-MODEL breakdown needs
  no reprocessing at all: it is computed from the existing ledger at query time, so it is correct
  the moment the new code is running. → TEST-PLAN: Observability.
- **`npm run usage:external`** reprocesses that history on demand: `--rescan` re-reads every
  transcript (after a rate change, a corrected channel folder, or a new scanner release),
  `--containers` also reads channels whose container is already running, `--since` limits the
  window, `--limit` bounds one pass. A dry run is the DEFAULT and writes nothing — it runs the real
  write path inside a transaction it always rolls back, so the preview exercises exactly the code
  the apply would. It reports, per scope and engine, what was read, what was attributed back to the
  gateway and by which evidence, what was recorded as outside usage, and the resulting cost.
  Outside work done inside a channel's folder is charged to that channel (longest folder match
  wins); work anywhere else stays in the totals and the origin breakdown rather than being charged
  to a conversation that never ran it. Container scopes are read through the runtime's read-only
  `inspectUsage` — the same door `createCodexUsageReader` uses, running the byte-identical scanner
  on the side that owns the rootless HOME volume — and ONLY for a container that is already
  running: a usage scan never starts a container, takes a lease, or makes a turn wait behind it.
  Scanning is incremental (an unchanged transcript is never reopened) and bounded per pass, so a
  large backlog drains over several passes instead of blocking one. → TEST-PLAN: Observability.
- **Per-model Claude rates** (Settings → Agent defaults): a transcript records tokens, not dollars,
  so outside Claude usage is priced from an editable $/1M table — input, the two cache-write TTLs
  (5m/1h), cache read and output per model, defaults verified 2026-09-23 against Anthropic's
  pricing. Every token class is priced separately, because an agent session is mostly cache reads
  and charging those at the base input rate would overstate it several times over; a model with no
  rate stays explicitly unpriced instead of guessed. These rates NEVER price a gateway run — Claude
  Code reports a real dollar cost for those, and it is used as-is. Unlike the Codex table the model
  list is open (Anthropic ships models between gateway releases), but a row is kept only when every
  column is a real number, so a half-filled entry can never zero out a price.
  → TEST-PLAN: Observability.
- Money display: smart currency formatter — whole dollars at $100+ (no "$359.3113" on totals),
  2 decimals for normal amounts, 4 for sub-dollar per-run costs.
- App Home tab: an orientation dashboard (your access level, connections, favourite skills, channels
  the bot works in, admin-UI link); never shows secrets.
- App Home → "Connect my Composio key": a user attaches (or replaces/disconnects) their PERSONAL
  Composio key from a private modal instead of pasting it into a Slack message — the value never
  enters Slack history or search, is never rendered back into the view, and the Home connection
  lines re-render on save. Hidden in Composio SDK mode, where the identity is minted per user at run
  time. → TEST-PLAN: MCP injection & tokens.
- `GET /api/health` reports claude availability, gateway root, and warm-session count to a session
  (or the same-machine internal secret the self-updater uses). Any caller — an operator's watchdog
  with no session — additionally gets the Slack CONNECTION STATE (`{status, connected}`: connected |
  connecting | disconnected | error) so a liveness probe can tell a healthy daemon from a wedged one
  without being handed the workspace/bot identity or the connect error text.
- Graceful shutdown disconnects Slack, performs a bounded active-run drain, then terminates every
  warm and cold process group on SIGINT/SIGTERM; a deadline path reports the forced recovery case.
- Scope self-check on boot: compares the installed app's live bot scopes (Slack's `x-oauth-scopes`
  header) against `slack-app-manifest.json` and, when a scope is missing, logs it and DMs admins the
  exact "add these + reinstall" list — once per change in the gap, so an upgrade that needs a new
  scope is self-announcing. → TEST-PLAN: Scope self-check.

## Phase F operational readiness

- **Renamed to ChannelGate** (formerly *Claude Gateway for Slack*): display name, npm package
  (`channelgate`), Slack app manifest, the launchd label (retired 2026-09-03 — Linux only), systemd
  unit `channelgate.service`, and the bundled lockdown skill `src/gateway/skills/bundled/channelgate`. The
  installer removes the pre-rename service before installing the new one, and self-update still
  finds a host running under the old unit. → TEST-PLAN: ChannelGate rename.
- **Renamed runtime + workspace roots**: `~/.channelgate/` (env `CHANNELGATE_DIR`,
  `CHANNELGATE_DB`; the pre-rename `CLAUDE_GATEWAY_DIR`/`CLAUDE_GATEWAY_DB` still work for one
  major behind a single deprecation warning) and `~/ChannelGate/<platform>/<slug>/` (env
  `CG_WORKSPACE_DIR` unchanged). Per-channel metadata and clean-mode workspaces are namespaced by
  platform the same way; a custom per-channel `workDir` is untouched. → TEST-PLAN: ChannelGate rename.
- **Boot migration `scripts/migrate-channelgate.mjs`**: checks for legacy layout at boot — before the database
  opens and before Slack connects — and as the post-update step. Current installations skip
  transcript scans, cache deletion and settings regeneration; admission uses read-only channel
  records and filesystem metadata, including pre-SQLite indexes. A `rename-migration.pending`
  marker is written before real changes and retained on errors, collisions or unresolved history
  so interrupted migrations retry even after their folders moved. Explicit `--repath`, `--verify`
  and `--dry-run` retain full repair/audit behavior. Refuses while the pre-rename
  daemon (`gateway.lock`), a self-update transaction (`update.lock`), or a detached background job
  is still alive (`--dry-run` bypasses that gate and reports it as the first plan line instead,
  staying strictly read-only); prints the plan; moves the runtime root (`rename`, or copy + verify
  + remove across devices) — gated on STATE rather than existence, so a stray empty
  `~/.channelgate/` is merged into rather than mistaken for a finished migration, a new root that
  already holds state is never touched, and a merge collision leaves the old copy in place; moves each channel's metadata, clean workspace and work folder by its stored
  platform, never clobbering an existing destination; rewrites stored absolute paths in every JSON
  record and in `update-state.json` / backup manifests; regenerates every channel's
  `.claude/settings.json`; leaves a `MOVED.md` breadcrumb. **Every store that records a path
  follows the move**, not just the folders: database JSON blobs and typed columns,
  `config/mcp-catalog.json` and the pre-SQLite JSON backups, Claude Code's per-project session
  directories (renamed to the encoding of the NEW cwd — that is what keeps `-r` resume working) and
  the `cwd` inside every transcript, Codex's `threads` index `rollout_path`, rollout headers,
  `config.toml` and shell snapshots, the agent's own prose in `MEMORY.md`/`memory/*.md`/`CLAUDE.md`,
  and the installed systemd unit (with a reload marker the updater consumes, since systemd caches
  the definition; the launchd plist rewrite retired 2026-09-03 — Linux only). The
  content-addressed per-run caches under
  `channels/**/runtime/` are dropped rather than rewritten — their filename is a digest of their
  contents — and the historical `events` log is left untouched by design. `--verify` is a read-only
  audit of all of it that exits 1 while any STATE still points at a pre-rename root — decided per
  JSON key path (a `cwd` is state, a path quoted in a message or a tool result is history and is
  reported in its own bucket) and per existence (after the move, a recorded path that still resolves
  on disk names a folder that deliberately did not move) — while `--repath` re-runs every rewrite
  pass against the current roots, idempotently and without moving anything, to fix exactly what
  `--verify` counts; `--dry-run` ends with the same audit. `--repath --from <old> --to <new>`
  (repeatable) adds an operator-supplied rule for a folder moved by hand — the daemon's own checkout,
  a channel's custom `workDir` — applied by every pass (record, Claude project directory rename +
  transcripts, engine `.claude.json`, Codex `config.toml`/state, the folder's own memory prose, the
  service definition, the sandbox) and counted by `--verify` handed the same pair; a malformed or
  misplaced pair is refused with usage before anything is read. → TEST-PLAN: ChannelGate rename. A refusal or failure never fails the
  boot — the process pins `CHANNELGATE_DIR`/`CG_WORKSPACE_DIR` back to the old roots and serves
  from there. `--dry-run` prints the plan and writes nothing. → TEST-PLAN: ChannelGate rename.
- **Public-release repository layout**: product docs merged into `docs/WHY.md`, engine
  capabilities in `docs/ENGINE-CAPABILITIES.md`, the marketing site moved to its own
  repository, and internal names/paths scrubbed from the published tree.
- **Canonical repository `makeitfutureDev/channelgate`** (2026-09-03): development, the served
  `main` and the landing lock (`refs/channelgate/landing-lock`) live in the new repository, whose
  history starts from one fresh-start commit of the scrubbed tree; the pre-rename repository is a
  read-only archive of the full history. An existing checkout is repointed with three commands
  (INSTALL → *Upgrading*), and a renamed checkout directory is repathed in every store with
  `--repath --from/--to`. → TEST-PLAN: ChannelGate rename.
- **Source-available fair-code licensing (v1.2)**: ChannelGate ships under the Makeitfuture
  Sustainable Use License, modeled on n8n's fair-code policy. Internal business deployments may
  be used and modified; personal/noncommercial use is permitted; paid consulting and support are
  allowed for a customer's permitted internal deployment. Paid hosting, white-label/resale, or
  substantially derived commercial products require a separate agreement.
  **v1.1 (2026-08-20)** resolves the case v1.0 left ambiguous — *operating* a dedicated deployment
  for one customer is permitted service work under four stated conditions (§3.1: single customer,
  customer can take it over, fee is for services not access, not sold as the operator's product),
  while multi-tenant operation and de-branding become explicit restrictions (§4.2/§4.4/§5). It adds
  inbound contribution terms (§6 + `CLA.md`, DCO-style `Signed-off-by`, contributor keeps
  copyright, Licensor gets relicensing rights).
  **v1.2 (2026-08-25)** renames the Software to ChannelGate, adds **license keys and usage limits**
  (§3.2/§4.5: no key → one conversation; free key → unlimited conversations at 500 AI messages per
  conversation per month at that release; current Registered inventory caps are described above;
  enterprise → unlimited; end-user keys only, never pooled by a service
  provider; circumvention is a violation; tiers in `docs/LICENSE-KEYS.md`), makes any number of
  separate single-customer deployments permitted service work on the customer's key, names the
  Reseller / White-Label / Enterprise / optional Partner agreements, **removes the v1.1 Change Date**
  (no version is relicensed automatically), and sets Romanian law and Bucharest courts (§11).
  `TRADEMARK.md` states nominative use and the white-label boundary; `AUTHORS.md` records the
  original author and the IP assignment to MAKEITFUTURE S.R.L. Worked examples live in
  `docs/LICENSING-FAQ.md`; the rationale and the enterprise-tier boundary policy — security is
  never a paid tier, limits cap how much you run and never how safely — are in
  `docs/LICENSING-DECISION.md`.
  The bundled Poppins binaries retain the SIL Open Font License 1.1 and ship with its complete
  notice. The project is source-available, not OSI open source. → TEST-PLAN: Phase F operational
  readiness.
- **Retired 2026-09-03 (Linux + containers only):** the Bash-sandbox rationale only — there is no host sandbox to escape; the per-channel browser
  namespace is unchanged. **Browser automation with per-channel isolation**: browser MCP servers (`@playwright/mcp` and
  Vercel Labs' `agent-browser`) are spawned by the engine CLI, which places them outside the Bash
  sandbox — the only way Chrome can run at all, since that sandbox denies the `socket(AF_UNIX)`
  Chromium's Mojo IPC needs. `agent-browser` keeps a browser daemon alive across turns, so the
  gateway gives every channel its OWN daemon namespace (`AGENT_BROWSER_NAMESPACE`, derived from the
  channel's platform + slug) in the Claude and Codex spawn env and in background shell jobs. It is
  gateway-owned: the whole `AGENT_BROWSER_` family is reserved against per-channel secrets, and the
  namespace is merged after them so it cannot be renamed into another channel's browser. It is also
  part of the warm-pool isolation fingerprint. → TEST-PLAN: Per-channel browser isolation.
- **Portable serialized landing lock**: `npm run with-landing-lock -- <command> [args...]` guards
  the common Git repository across every worktree with an atomic compare-and-swap owner ref,
  refuses concurrent landings, safely recovers a dead same-host owner, and drains the complete
  child process group before releasing. → TEST-PLAN: Automated release gate.
- **Recoverable encrypted state**: live SQLite is snapshotted transactionally into encrypted
  backups; a disposable restore drill verifies decryption, contents, and database integrity.
- **Production service packaging**: hardened dedicated-account systemd installation with a matching
  uninstaller (`scripts/uninstall-systemd.sh`: system and user units, current and pre-rename names,
  never the runtime root) and a documented Linux operator contract. The private launchd packaging
  it used to complement retired 2026-09-03 (Linux only).
- **Linux only** (2026-09-03): the daemon targets Linux with systemd and rootless Podman.
  `src/start.js` refuses any other platform with one plain line (`src/platform-gate.js`, imported
  after the Node floor and before the server graph), `npm run setup` says so before touching
  anything, `npm run service:install` / `service:uninstall` wrap the systemd installer and
  uninstaller, and the self-updater probes systemd only (system scope, then user scope). → TEST-PLAN:
  Phase F operational readiness.
- **Lifecycle and release evidence**: configurable backup retention/log rotation, centralized log
  redaction, compatibility matrix, tag-built SBOM/provenance/checksums, canary/rollback checklist,
  and security/privacy/data-flow documentation.
- **Community and contribution files**: `CONTRIBUTING.md` (setup, checks, worktree + landing-lock
  flow, sign-off rules, what needs a discussion first), `CODE_OF_CONDUCT.md` (Contributor Covenant
  2.1), `SUPPORT.md` (community vs. commercial support and what a bug report must contain),
  `.github/CODEOWNERS`, issue forms for bug/feature/partner inquiries with blank issues disabled,
  and a pull-request template. A dependency-free `scripts/check-dco.mjs` (`npm run check:dco`)
  fails any commit range that lacks a well-formed `Signed-off-by` trailer, wired into CI as a
  pull-request job, and `test/dco-check.test.js` covers the pure trailer check.

- **Verified container updates:** image checks run Node, Claude and Codex `--version` in a disposable network-off, read-only container without host mounts or credentials. The engine response probe remains a separate diagnostic, never an update prerequisite. Image source fingerprints detect stale CLI pins even when the image spec or checkout revision is unchanged, allowing Update to retry failed builds. Container status shows desired/built CLI versions and containers awaiting image adoption. Custom image refs require operator rebuilds and failed builds remain visible in update results.

### Real project skill synchronization and workspace reset

- The gateway-selected organization, channel and live-template skill set is authoritative in the
  real project `.claude/skills`; `.agents/skills` exposes that same directory to local Codex.
  Personal grants remain in isolated run artifacts. Gateway usage and enabled channel memory
  protocols are retained. Backups of displaced local entries live under
  `~/.channelgate/skill-backups/<workspace-hash>/`, outside engine discovery.
- Provisioning compares actual bytes, file modes and tree shape with the selected revision,
  repairing edited, missing or added files even when the revision marker has not changed. An
  unchanged tree keeps its files and timestamps. Clean runs stay bare while the normal project
  mirror remains current. Bundled source skills live in `src/gateway/skills/bundled/`.
- Skills admin saves refresh existing workspaces immediately. Boot and a five-second daemon
  reconciliation pass refresh changed catalog/template/grant state, including MCP changes. Failed
  writes are reported and retried; shared folders follow one linked owner setup.
- The Admin UI shows shared-folder conversations with a linked marker. The folder picker names existing assignments and explains inheritance; the editor opens the source conversation and locks inherited settings. Both views use the runtime's resolved path logic rather than raw strings.
- Channel listings project linked-folder settings from one metadata snapshot and resolve each
  folder once per listing, avoiding repeated full-store filesystem scans during startup.
  Metadata writes reuse one projection reader while snapshotting followers, and startup folder
  audits canonicalize custom paths once per audit call rather than for every conversation pair.
  Reads (`getChannelMeta`, `listChannels`) share one snapshot of the stored rows and their
  resolved folders until any `channel_meta` row is inserted, updated or deleted — a database
  trigger counts every write, from any module or process (migration 69,
  `channel_meta_version`) — and for at most one second (`WORKSPACE_SNAPSHOT_TTL_MS`), which
  bounds how long a change outside the rows (a custom folder deleted or created, the
  allowlisted root narrowed) takes to reach the owner projection. The projection is computed
  on every read, so changed owners, authorization and DM templates apply at once. Reads inside
  an open transaction neither use nor keep the snapshot. A snapshot groups its conversations by
  folder once, so projecting every conversation costs one pass, not one pass per conversation.
  Before this, every read parsed and resolved every conversation: on a 191-conversation
  deployment the reads kept the daemon's event loop busy until Slack's Socket Mode missed its
  pings, the reconnect left channels' membership unverified, and the five-second skills
  reconciliation then re-read every conversation on each pass. A run's folder is still
  resolved and re-checked at its own spawn, and a metadata write still projects from its own
  transaction's rows.
- A channel metadata write (`patchChannelMeta`, `saveChannelMeta`) takes one snapshot of the
  stored rows and one work-folder resolver (`createWorkDirResolver`, `src/gateway/folders.js`)
  per call. The resolver reads the
  allowlisted roots and the daemon-owned trees once and decides each distinct folder question
  once, keyed by every field the decision reads, so a save's replacement metadata is decided on
  its own. A write keeps nothing between calls. A function-form patch receives its own copy of the
  projected record, so an in-place edit of a linked setting is refused by the linked-setting
  check rather than altering the snapshot it is compared against.
- The Slack membership sweeps (`src/slack/bot-membership.js`: mark every channel pending on
  reconnect, then confirm each against the complete membership listing) yield to the event loop
  after every conversation. A store write never waits on I/O, so without the yield a sweep is one
  block that grows with the channel count and outlasts Slack's five-second ping timeout.
- Runtime settings provide **Reset to default** beside **Browse**. It clears only the custom
  working folder through the normal Save/Discard flow; the default remains
  `~/ChannelGate/<platform>/<slug>/`. Existing files stay in their original location.
  → TEST-PLAN: Real project skill synchronization and workspace reset.

- **Recovery and Stop reliability (September 2026):** an explicit Codex `thread/resume failed:
  list_turns is not supported yet` response follows the existing fresh-session/transcript recovery.
  Unexpected Claude SIGKILL/137 never triggers blind automatic continuation; the error event keeps
  engine, runtime, exit code, signal and process/provider/Stop flags without raw process streams.
  Explicit Stop and AbortError also defeat legacy text-based continuation. Automatic-recovery and
  both-engine failure notices unwrap provider JSON into readable sentences. Slack saves and displays
  the first 300 characters of the extracted fallback diagnostic when both harnesses fail. If the CLI
  already clipped the JSON, the card keeps the provider’s leading explanation.
- **Responsive Stop controls:** “stop the loop” and “Stop the check loop now” cancel through the
  early control path. Stop signals each active and queued turn’s controller and removes loop rows synchronously before Slack calls; status clearing and
  unrelated acknowledgements cannot block another stopped thread’s notice. Stream cleanup gets a
  one-second foreground grace, continues draining afterward, and marks delivered text partial.
  An active tick records an explicit Stop as interrupted and preserves its usage. A tick finishing
  Slack delivery after Stop cannot recreate the loop or spend a replacement loop’s budget.
  Slack can still throttle the acknowledgement API itself. `run_stopped` records each affected
  active/queued turn once with its run ID/state; `run_stop_requested` records command-level totals.
- **Live numeric progress counts:** fraction/count details and outputs render in the replaceable
  task title, within Slack’s existing 240-character title budget. Changes such as `0/4` → `4/4`
  therefore show the latest count instead of accumulating old counts in append-only rich fields.
  Other rich prose retains the existing append/deduplication behavior.

### Codex usage inside the runtime

Codex resume baselines, live child identities, per-request root usage and final child usage are
read inside the channel container through the runtime's read-only `inspectUsage` seam. Rootless
HOME permissions do not require daemon access to the volume, new mounts or transcript copies.
The reducer is supplied by the running checkout, so this fix requires no image rebuild. Each
child retains its name/thread identity and final elapsed/token metrics; copied fork prefixes
remain excluded. A failed baseline stops a resumed turn before it can incur ambiguously attributed
usage. A failed live/final inspection preserves the answer and emits one visible incomplete
accounting notice. Claude's existing native child progress/accounting path is unchanged.


### Personal skill grants in Codex

Codex receives the current author's personal skill catalog on every normal turn, alongside its
native organization/channel repository skills. Catalog entries name the ephemeral `SKILL.md`
files and their descriptions; Codex reads those instructions and resolves supporting references
relative to each skill directory. This is prompt delivery, not native slash-command registration.
Fresh, resumed and fallback turns receive the current catalog; an empty catalog supersedes prior
personal grants. Clean mode omits it. Personal skill files stay in the existing per-run artifact
plugin and are removed after the run, never copied into shared project skills. HOME, CODEX_HOME,
CLI logins and provider sessions stay unchanged. A selected personal skill that cannot be
materialized fails with its name before engine launch. This provides per-run discovery isolation
within the channel's existing shared container boundary, not separate filesystem identities for
people admitted to the same channel.

### Optional Codex MCP launch definitions (2026-09-08)

Optional Codex servers discovered through native tool status are joined by exact server name to
`config/read` effective MCP configuration in the same metadata-only app-server session. This carries
safe command/arguments or URL into the per-run allowlist even though the engine ignores user config.
Configuration-only servers are never added to the runtime inventory. Environment/header credentials
and auth dependencies are rejected; an unsupported config read preserves app discovery but leaves
unlaunchable servers fail-closed. Claude discovery is unchanged.


### Beta development and stable releases

Development branches integrate into `beta`, with CI on both `beta` and `main`. Stable promotion
requires a full test pass, applicable Claude/Codex live acceptance evidence, and explicit user
confirmation for the exact release candidate. `AGENTS.md` (assembled into an untracked `CLAUDE.md` by a
gateway, or linked to it by hand for a local Claude Code session) and
`CONTRIBUTING.md` define the workflow; these are contributor rules, not a technical branch lock.

### Recovered Codex reconnect notices

Codex reconnect progress events no longer fail a turn that subsequently reports `turn.completed` and exits cleanly. Terminal `turn.failed`, other errors, missing completion, nonzero exits and signals still fail; no attempt that ran tools or produced output is replayed.

### Typed Claude watchdog recovery

Cold and warm Claude watchdog failures carry stable `ENGINE_SILENCE_BUDGET` or `ENGINE_PROCESS_GONE` details. Slack recognizes those verdicts independently of message wording and continues the existing session at most once. Explicit Stop, AbortError, external SIGKILL/exit 137, provider errors and incomplete unsafe turns remain ineligible for automatic continuation. Quiet windows still only report liveness; only the absolute silence budget or confirmed process loss ends a turn.

### Observed tool context on engine hard kills

Claude cold/warm and Codex hard-kill failures identify tool calls that had no recorded result at exit. Structured diagnostics retain only bounded tool names and `killedDuringTool`; commands, inputs and results are omitted. The reply explicitly leaves the cause unknown. This observation does not establish that a tool killed the engine, infer OOM, suppress diagnosis or permit automatic replay.

### Composio scripting guide

The bundled `gateway-usage` capability map routes bulk app calls and large saved results to
`references/composio-scripts.md`. The reference explains current search sessions and complete
schemas, selected identities/accounts, independent multi-execute batches, persistent remote Python
workbench scripts, pagination and resumable checkpoints. Local file staging, protected credentials
and operator overrides retain their existing rules. This is agent guidance, not a local Composio
sandbox or a new runtime tool.

- Slack bot removal archives the registered channel, displays Archived in the conversation list/detail, blocks admin changes and new runtime launches, and skips skill/configuration and Drive sync propagation. Re-inviting the bot resumes synchronization without deleting workspace files or sessions. Shared folders can still change through another active conversation that uses the same folder.
- Free cost history exposes the last 30 days in audit, summaries and dashboard (gateway and external usage); Enterprise exposes all history. Stored accounting and monthly admission counters remain intact. Verify both engines at the 30-day boundary and after upgrade/downgrade.

- Free cost-history visibility applies to structured costs in Audit events, HTTP run-job views and schedule telemetry as well as the ledger/dashboard. Operational records and answer text remain available; stored accounting is not deleted.

- Conversation admission identity stays separate from engine-session identity: background/nested agents, known scheduled delivery threads and scheduled question continuations share the existing parent slot. An automation fire without a chat anchor uses its own stable logical conversation identity.
- Slack archival survives delayed join delivery and concurrent access/runtime resets. Join restoration requires current membership; whole-record settings saves preserve lifecycle admission state. At startup and Socket Mode reconnect, configuration propagation and new runtime launches wait for a complete calling-bot membership snapshot. Missing removal/rejoin events are reconciled from all paginated public/private/group-DM memberships, with periodic reconciliation and retry on incomplete/error responses. A membership API failure pauses verification without falsely archiving channels.
- A successful membership verification catches up only the channels it restored (bot re-invited while the gateway could not see it); a routine periodic check with unchanged membership performs no workspace writes. The daemon's non-forced workspace sync remembers the inputs each folder was last materialized from and skips unchanged folders, so a Socket Mode disconnect/reconnect (every channel pending and back) rebuilds nothing; forced boot/admin passes and targeted passes still rebuild. A sync pass checks shared-folder selection conflicts once for the whole pass instead of re-scanning every channel for every channel, and yields to the event loop between channels. Within one pass (and one shared-folder compatibility check) each distinct grant list is resolved against the catalog once, instead of once per conversation. A stored work folder that escapes the allowed root or is forbidden is reported once per channel and value, not on every lookup.

## Slack Connect streaming and terminal session cleanup (2026-11-03)

Streaming uses the requesting user's workspace (`user_team`, otherwise a verified cached user lookup) rather than the bot installation's workspace. A completed reply reasserts native `active` after stream finalization or classic fallback. Compatibility status clears precede native completion, and session writes are serialized with producer ownership checks so a delayed clear cannot override the next turn.

## Rootless Podman in system services (2026-11-05)

System-service installs add a managed per-account `cgroupfs` configuration without replacing operator settings, verify the effective manager, and bind persistent private temporary directories into the unit. The daemon's restart no longer deletes the backing paths retained by a rootless pause namespace. Limits probes use no network and never pull images; actual kernel memory/CPU/pids values must match before support is advertised. Silently ignored flags, missing images, namespace failures, timeouts and generic launch errors are distinguished from delegation failures. Existing-store recovery is an explicit idle operator procedure; startup never globally migrates or prunes containers.


### Codex process creation resource failures

Codex's own router diagnostic for a failed unified tool-process creation starts a 15-second
recovery window. A successful command or completed turn cancels it, including timestamped older
stderr delivered after successful stdout. Persistent failure ends with `ENGINE_RESOURCE_EXHAUSTED`
and an actionable process/thread-limit message, retains partial usage, and is never automatically
replayed on another engine. Generic EAGAIN or tool output does not trigger this path.

A best-effort runtime-local snapshot records process/thread counts, process soft/hard limits and
leaf cgroup PID current/max/event counts. Leaf counts do not establish effective ancestor limits.
The probe never reconfigures/recreates the runtime, retries, reads argv/environment/credentials or
extends the recovery deadline; unavailable probes remain explicitly unavailable. Bounded snapshot
facts are retained with the run-error event. No container image rebuild is needed for this reducer.

## Container restart after a transient systemd scope conflict

When restarting an existing stopped rootless Podman container, the daemon recognizes the exact
`libpod-<container-id>.scope` already-loaded error and retries the same `start` after 1 and 2
seconds, at most three attempts. The per-container mutex stays held, Stop cancels the wait, and
exhaustion reports the last CLI error. No container or volume is removed, no systemd configuration
is changed, and unrelated errors, Docker and rootful runtimes are not retried. This recovery is
engine-independent: it finishes before an engine process is spawned. No runtime image rebuild is
required.

## Node 24 runtime baseline

The daemon, installer, transactional updater and documentation build require Node 24.0.0 or
newer. The runtime image and release workflow use Node 24; CI exercises both the exact minimum
and the current 24.x release. `.nvmrc` selects the Node 24 development line. Existing operators
upgrade host Node before updating; rebuilding the image alone does not upgrade the daemon.

## Agent-proposed bulk thread forks

Foreground Slack agents can propose 1–10 titled discussion forks with exact opening prompts. One durable requester/admin approval card is mandatory even in Auto mode; the full proposal must fit its 2400-character preview. After approval, the daemon queues behind the source turn, creates independent native sessions from the same context, indexes each in Activity, and posts child/source links. Normal access, engine, license and run-slot gates apply. Sudo and code-channel sources are refused. Pending proposals deduplicate, clicks execute once, and partial creations retain their IDs; interrupted execution fails closed without automatically recreating threads.

Slack and Google Chat share the fork settings resolver and batch execution. Each child inherits
the selected license pool, model, effort and Lean posture in one transaction. Each batch checks
the requester's current access before creating each thread and holds the source until all
started children copy it or finish their first turn.

## Thread forks in Microsoft Teams channels

A typed `/fork <request>` or an approved `propose_thread_forks` batch opens separate channel
threads on Teams. Each child inherits the source runtime, copies its Claude or Codex session,
and processes its exact opening request as the requester through the Teams durable inbox. A
link in each child leads back to the source, which receives the index. Flat personal and group
chats explain the channel requirement. A remote write with an uncertain outcome is attempted once.

## Thread forks in Google Chat (2026-11-22)

Google Chat (Beta) declares the `threadForks` capability. In a **named space that uses threads**
(`spaceThreadingState` THREADED_MESSAGES or GROUPED_MESSAGES, read live from `spaces.get` and
cached ten minutes), a person's foreground turn (`googlechat_foreground`, trusted principal, full
toolset) can call `propose_thread_forks`, and a person can type `/fork <new message>`:

- **One card per batch.** The proposal is the same durable `thread_forks` approval as Slack's
  (exact titles/prompts hashed, identical pending proposals reuse the card). It is posted in the
  source thread through the Google Chat approval delivery as Cards v2 with **Create N forks** /
  **Cancel** / Request changes; only the requester or an admin can create, Auto mode included.
  Cards v2 approval cards now carry each request's own button labels; Teams cards are unchanged.
- **Each child is a new Chat thread.** The app posts a new top-level message `↪️ {Requester} Fork:
  {title}` in the same space (Chat starts a thread for it), pins the child to the source's license
  selection, model, effort and Lean flag, posts `↪️ Fork of [this thread](link) — opening request
  from {Requester}:` with the exact prompt, and queues that request in the transport's durable
  intake as a turn **authored by the requester** in the new thread. The turn starts from a native
  copy of the source thread's engine session (`forkSourceSessionId`); if the engine refuses the copy
  before running anything, it continues in a fresh session from the source thread's earlier
  messages (`conversation_history` scope; the note names Google Chat). Its text is a request, never
  a command. Each child is its own Activity row owned by the requester.
- **Ordering.** The copy waits for the source thread's running turn: the source session's lane is
  reserved and its queued messages stay in SQLite (no run slot held) until every child has its copy
  or its first turn ended without one. `/stop` in the source thread before the copy cancels the
  batch ("stopped before creation. Nothing was created."). Children run under the ordinary
  admission, license and run-slot gates. The approval click returns at once — the batch never waits
  inside a card click or the control lane, so `/stop` and a permission card in the source thread
  stay reachable.
- **Results.** The source thread gets `Created N/M forks:` with a link per created thread (or the
  per-topic failure); `/fork` answers `↪️ Fork started in a new thread`. Created thread names are
  journaled on the approval row as they appear. An uncertain create is never retried; a restart
  never recreates threads; a child whose first answer a restart interrupted says so in its thread.
- **Refusals.** DMs and group chats ("have no threads to fork into"), spaces without threads, a
  thread without a completed container session, sudo threads, a different access lane, a revoked
  requester and a disconnected Google Chat transport are refused with the reason, before any card
  or thread exists. `/fork :model-shortcut` forks onto the shortcut's runtime (2026-12-02 section
  above): a native copy on the same license, a replay of the source thread on another license or
  harness.
- `/fork` is a registered Google Chat command (mention bypass for registered slash commands) that
  still waits in the session queue behind running work, like Slack's queued fork; `/help` lists it.
  The `gateway-usage` guide ships a Google Chat overlay of `references/thread-forks.md`.

Slack fork behavior is unchanged.

## Incoming iPhone voice calls (branch implementation, 2026-11-18)

An authenticated conversation member can ask the agent to `call_user` in its current thread.
The existing durable owner/admin approval card confirms the reason and optional one-time delay;
Auto mode never supplies that approval. Recipients and conversation IDs come from the verified
run context, not model arguments. API and delivered-agent principals cannot initiate calls.

People opt in from the iPhone app and register an owner-scoped VoIP token through their Activity
session. Administrators configure the APNs team, key, bundle ID and private .p8 key under Incoming
iPhone calls; listings expose key presence, never key contents or device tokens. Sandbox and
production registrations use Apple's corresponding servers. APNs acceptance means invitation
submission, never that someone answered. Invalidated device tokens are removed.

Invitations persist across restarts, ring for 45 seconds, and carry a hashed-at-rest, one-use
answer/decline token. Acceptance rechecks current access and starts the existing voice call as the
answering person in the recorded thread. Only one phone can answer. Declined, missed and failed
invitations produce a thread notice. Owner-scoped device deletion and scheduled-call cancellation
are available through the Activity API. Admission limits one pending invitation per person, at
least one minute between invitations, and ten invitations per hour. A delayed call more than one
minute late fails instead of surprising the user hours later after downtime.

A call that could not ring is refused before any approval card is posted: incoming calls not
configured or voice calls off, no registered iPhone, a reason or delay out of range, lost
conversation access, or a pending invitation / reached limit. The agent gets the reason as an
error and nobody is asked to approve a call that would fail. The same checks run again when the
approved call is applied; a call that then cannot be placed (Apple refuses the push, the phone was
unregistered meanwhile) marks the card failed with that reason, never "applied".

A declined, missed or failed notice that cannot be posted is retried with a doubling wait — 30
seconds at least, 30 minutes at most, measured from the ring — and untried notices are always
served first. Six hours after the ring a still-failing notice is abandoned: one
`incoming_call_notice_abandoned` audit event (invitation id, outcome, conversation, person) is
recorded and the invitation becomes ordinary history, removed by the seven-day sweep.

The implementation requires the companion iOS app and a correctly configured Apple APNs key.
Live Apple delivery, lock-screen answer/decline and engine acceptance remain release checks;
local fixtures are not claims of a production call.


### Legacy Toolbox removal (2026-11-18)

- The built-in skillsmanager.uk Toolbox connection is retired. Personal, channel and organization
  token controls, dashboard/Slack/Teams settings, token tools, secret reveal entries and automatic
  MCP injection are removed for every engine and spawn path. Composio and Make MCP remain available.
- Upgrade migration removes retired credentials from stored users and channel metadata; stale
  writes cannot restore them. Old organization settings are ignored and removed from settings.json
  at boot or the next save. Existing environment overrides no longer select a Toolbox endpoint.

## Composio script relay (SDK mode, 2026-11-24)

- Code running in a channel container (a Node script, a saved automation) calls Composio tools in
  SDK mode **with no Composio key in the container**. Each turn with an SDK identity gets a grant
  file (`src/gateway/composio-exec-grant.js`): a `composio-exec` scoped capability — it opens the
  relay and nothing else, and a run's `gateway-tools` token does not open the relay — written 0600
  into the channel's artifact dir, named in the turn's prompt and deleted when the turn settles.
- The daemon serves it on the existing control socket as service `composio-exec`
  (`src/mcp/composio-exec.js`, newline-delimited JSON: `whoami`, `accounts`, `schema`, `execute`,
  admin-only `users`) and executes with the organization SDK key as exactly the signed identity:
  `identity: "user"` (the author's SDK user id, trusted principals only) or `"agent"` (the
  conversation's). Every request re-checks the capability (signature, expiry, channel liveness),
  SDK mode and entitlement, the organization's allowed apps, that the connected account is an
  active account of that user id (several accounts need an explicit `account`), refuses
  `COMPOSIO_*` meta tools, and posts the same one-use approval card for Slack join/invite/create.
  Connected-account listings carry id, toolkit, status, alias and dates only — never auth state.
- **Admin-wide:** when the turn's author is a current organization admin AND the channel has Admin
  mode on (both read live on every request, never from the token), a script may pass any
  `userId` in the organization project and list the project's connected accounts (`users`).
- A personal identity (the author's own, or another person's for an admin) is refused while a
  different person has live work in the channel (shared container). Every execute is logged as a
  `composio_exec` event (identity kind; the user id only for admin-wide calls).
- Client: `gateway-usage/scripts/composio.mjs` (dependency-free library + CLI; the guide now ships
  `scripts/*.mjs`). The SDK block of `references/composio-scripts.md`, the per-run identity line
  and the `channelgate` skill describe the relay; Personal mode is unchanged (Workbench, or the
  account's own project key).

## Operating guide follows the Composio mode (2026-11-24)

- The `gateway-usage` guide is materialized per run with **feature conditions**
  (`src/gateway/guide.js` `applyGuideConditions`): a line ending in ` <!--if:NAME-->`, or a block
  between a line `<!--if:NAME-->` and `<!--endif-->`, is kept only while NAME holds — `email`
  (the email accounts switch), `composio-sdk`, `composio-personal`. Unknown names never hold. Admin
  overrides keep the markers in the stored source and are filtered the same way.
- `references/composio-scripts.md`, `references/administration.md` and SKILL.md's identity
  section describe only the active Composio mode. **SDK mode:** each identity is a user id in the
  organization's Composio project (`slack:<team>:user:<id>` / `…:channel:<id>`, Teams and Google
  Chat equivalents); Workbench and meta tools act as it; a container script needs an API key for
  the same project, proven by listing that user id's connected accounts, with a
  `connectedAccounts.list` + `tools.execute` example. **Personal mode:** each identity is its
  owner's own Composio account behind a consumer key the gateway keeps; Workbench is the normal
  code path, and a local script needs a project API key from that same account, matched against
  the identity's discovered aliases.
- The per-run Composio identity line states the mode, and in SDK mode the exact user ids of the
  identities this run received (`sdkUserIdsFor` in `run-integrations.js`; non-secret).

## Operating guide: Composio code paths and forms (2026-11-20)

- `gateway-usage` → `references/composio-scripts.md` explains the two ways to run code with
  connections: Composio's remote Workbench (any injected identity, no key in the container) and a
  local SDK script in the channel container (only with a Composio project API key in the run's
  credential inventory). It states that both execute app calls on Composio, that the container
  keeps code and intermediate data out of the remote sandbox, and that a project key can act as
  any user in its project, so it stays personal or admin-only and never in organization scope.
  The `channelgate` skill's MCP reference carries the same scoping rule.
- `references/questions.md` defines "form" ("formular", survey, questionnaire, "give me questions
  to answer") as a real `ask_questions` card, never Block Kit JSON, a code sample or a Slack List,
  and the SKILL.md routing table points form requests there.
