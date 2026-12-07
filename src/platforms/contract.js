// The ChatConnector contract — the one home for per-PLATFORM facts, exactly as
// `src/engines/contract.js` is the one home for per-ENGINE facts.
//
// Why this exists: the gateway's reply modes are not universal. Slack streams tokens natively and
// renders Block Kit; Google Chat has no streaming API and a 1 write/sec-per-space edit quota;
// Teams has no tables, no headings, and no ephemeral messages. Every one of those differences used
// to be an implicit assumption baked into `src/slack/`. A platform is added by adding a descriptor
// here plus a connector — never by adding another `platform === "slack"` branch.
//
// Fail-closed is the rule: an unknown capability key is a validation error (so a typo can't read as
// "unsupported and therefore silently skipped"), and every capability a descriptor omits defaults
// to the LEAST capable value, not the most.

// The closed set of capability keys, each with its default (= least capable) value and the values
// a non-boolean key may take. Adding a key here is the only way to add a capability.
export const CAPABILITY_SPEC = Object.freeze({
  // ── Delivery ──────────────────────────────────────────────────────────────
  // Native token-by-token streaming into a live message (Slack `chatStream`). When false the
  // connector must fall back to the edit-polling streamer, throttled by `editsPerSecond`.
  nativeStreaming: { default: false },
  // Can an already-posted message be patched? Without this there is no progress rendering at all —
  // the turn posts once, at the end.
  messageEdit: { default: false },
  // Edit budget per conversation per second. The streamer coalesces to this rate. 0 = no edits.
  editsPerSecond: { default: 0, type: "number" },
  // How replies attach to a conversation:
  //   "native"    — real threads addressable by id (Slack ts, Chat thread.name, Teams reply chain)
  //   "root-only" — flat conversation; every reply is a new top-level message
  threading: { default: "root-only", values: ["native", "root-only"] },
  // Threads exist in SOME conversation kinds only (Google Chat: threaded spaces yes, DMs no;
  // Teams: channels yes, 1:1 and group chats no). The connector reports per-conversation via
  // `supportsThreads(conversation)`; this flag says the platform is mixed at all.
  mixedThreading: { default: false },
  // The surface mints a new thread for every top-level message in some conversations (Google Chat's
  // unthreaded spaces and group chats), so a typed session control (`/stop`, a session-scoped
  // command) can reach a running turn only by quoting the request or the bot's reply. When true, an
  // un-threaded top-level control that quotes a message follows the quoted message's session
  // (./reply-sessions.js); ordinary work and in-thread replies keep their own thread.
  quotedControlTarget: { default: false },
  ephemeral: { default: false },
  deleteMessage: { default: false },
  // Deleting a message leaves a visible "message deleted" marker behind (Google Chat, Teams). Cleanup of a
  // leftover working message then edits it into a short closing line instead of deleting it.
  deleteTombstone: { default: false },
  // Whose messages the admin-only `/delete` removes from one thread or session
  // (src/gateway/delete-command.ts, through the `deleteThreadMessages` service below):
  //   "none"     — `/delete` is refused here
  //   "own"      — only the bot's own messages, the ones the gateway recorded posting in that
  //                session (an owner-approved limit: the chat system gives an app no way to
  //                remove a person's message); the answer says so every time
  //   "everyone" — the bot's messages and, with an admin's own token where the chat system
  //                offers one, everybody's (Slack with the admin user token)
  threadDelete: { default: "none", values: ["none", "own", "everyone"] },
  reactions: { default: false },
  reactionTriggers: { default: false },
  maxMessageChars: { default: 4_000, type: "number" },

  // ── Formatting ────────────────────────────────────────────────────────────
  // Which outbound formatter the connector uses. "mrkdwn" is Slack's dialect; "standard" is real
  // Markdown (Google Chat since Aug 2026); "subset" is Teams' narrow bot subset.
  markdown: { default: "subset", values: ["mrkdwn", "standard", "subset"] },
  markdownTables: { default: false },
  markdownHeadings: { default: false },
  // The deepest ATX heading level that renders when `markdownHeadings` is true (Google Chat: 3).
  // Deeper headings are clamped to it; 0 means no level renders.
  markdownHeadingLevels: { default: 0, type: "number" },
  markdownImages: { default: false },
  // Teams renders lists on desktop only — true here means "renders everywhere we care about".
  markdownLists: { default: false },
  blockQuotes: { default: false },
  // The platform's rich-layout primitive, for surfaces we re-author per platform (approvals, the
  // file explorer, the model wizard). "none" means those degrade to plain text replies.
  richCards: { default: "none", values: ["none", "block-kit", "cards-v2", "adaptive-cards"] },
  // Interactive buttons whose CLICKS reach the gateway. A link-only button (open a URL) is part of
  // `richCards`, not this: it works wherever the card renders.
  buttons: { default: false },
  // Modal dialogs, separate from `buttons` because a surface can deliver clicks without being able
  // to answer them with a dialog. Google Chat has neither in its Pub/Sub connection mode (Google
  // delivers no clicks there and documents no dialogs) and both with its HTTP endpoint — a fact of
  // the running connection, declared through `liveCapabilityKeys` below.
  modals: { default: false },
  // The card link rung (./ui-plan.ts): where clicks never arrive, a card's decision can still be
  // taken through a signed, single-use browser link sent privately to the one person who may take
  // it (src/web/routes/approve.js). Google Chat over Pub/Sub — a fact of the running connection.
  cardLinks: { default: false },
  // An approval's decision links may be handed to the requester privately, beside the request or
  // in place of its controls (src/platforms/approval-delivery.js, gateway/approvals.ts). False where
  // the only private place is another conversation the decision must not move into: Teams decides
  // by verified invokes in the source thread and has no private in-conversation message.
  privateDecisionLinks: { default: false },
  // A question form (`ask_questions`): the form's inputs with a Submit that reaches the gateway,
  // built once as a UI intent (./ui-intent.ts) and rendered by each chat system — as a card in the
  // thread where clicks arrive (`buttons`), or behind the card link rung (`cardLinks`). The tool
  // and its manual page exist only where this is true.
  questionForms: { default: false },
  // A scheduled run may ask its creator too: the form is shown in the schedule's delivery thread
  // (or, without one, in the conversation) and the answers resume that run's own session. It
  // follows `questionForms`.
  scheduledQuestionForms: { default: false },

  // ── Native artifacts (these gate MCP tool registration) ───────────────────
  // post_table, post_chart and upload_snippet (src/mcp/tools/chat-replies.ts) are offered where
  // the capability holds AND the connector has the method (postTable, postChart, uploadSnippet).
  nativeTables: { default: false },
  nativeCharts: { default: false },
  // compose_reply: native blocks attached UNDER the final streamed answer, read by the daemon from
  // the engine stream (./reply-blocks.ts) and rendered by the progress writer. Offered where this
  // holds, the connector can check the sections (composeReply) and the run has a live progress writer.
  composedReplies: { default: false },
  lists: { default: false },
  canvases: { default: false },
  fileUpload: { default: false },
  snippets: { default: false },

  // ── Inbound ───────────────────────────────────────────────────────────────
  // "full"    — every attachment is downloadable with the bot's own credential
  // "partial" — some kinds need extra grants (Chat: Drive-shared files; Teams: channel files)
  // "none"    — no attachment ingest
  attachmentsIn: { default: "none", values: ["full", "partial", "none"] },
  // Does the platform deliver un-mentioned channel messages at all? Slack does; Teams needs the
  // RSC `ChannelMessage.Read.Group` grant, Chat only delivers what the app is @-mentioned in
  // (outside DMs). Gating logic must not assume it can see everything.
  seesUnmentionedMessages: { default: false },
  // How a person's voice message reaches the gateway: "audio-attachments" = as an audio file on
  // the message (a voice clip), recognized by its content type or file extension through the one
  // shared check (gateway/transcribe.js isAudioFile on the inbound attachment record); "none" =
  // not at all.
  voiceClips: { default: "none", values: ["none", "audio-attachments"] },
  // Does a person's reply INSIDE a thread, with its attachments, reach the gateway when it does
  // not mention the app? What voice auto-start needs (./voice-auto-start.ts):
  //   "always"             — every thread reply is delivered (Slack)
  //   "all-message-events" — only once an administrator turned on the surface's delivery of
  //                          unmentioned messages (Teams: the RSC message permissions; Google
  //                          Chat: the Workspace Events subscriptions of setup step 8)
  //   "none"               — never
  unmentionedThreadReplies: { default: "none", values: ["none", "always", "all-message-events"] },
  // A reply under one of the bot's own unattended posts (a schedule result, a reminder, a digest,
  // a nudge, a background report) — in that post's thread, or quoting it in a flat chat — is
  // admitted without a mention and continues the post's session (src/platforms/own-posts.ts). The
  // daemon remembers those post ids (bounded, per conversation). Slack keeps its mention gate.
  ownPostReplies: { default: false },
  // A message the gateway posts FOR a person (a voice-call, direct-message or Activity request)
  // can carry that person's display name and picture, so the thread reads as a conversation
  // between them and the agent (Slack `chat:write.customize`). Without it the request is a bot
  // message prefixed with the person's name.
  personaPosts: { default: false },

  // ── Mentions ──────────────────────────────────────────────────────────────
  // How a person is mentioned in outbound text:
  //   "inline-id" — inline control markup carrying the id, `<@ID>`, and `<!channel>` for a broadcast
  //                 (Slack mrkdwn)
  //   "gchat"     — `<users/ID>` / `<chat-user data-user="users/ID">`, `users/all` for a broadcast
  //   "teams"     — `<at>Name</at>` in the text plus a mention entity that travels with it
  //   "none"      — no mentions
  mentionSyntax: { default: "none", values: ["none", "inline-id", "gchat", "teams"] },
  mentionByEmail: { default: false },
  // @channel / @here style broadcasts. A SECURITY-relevant capability: the outbound formatter must
  // defang model-authored broadcast sequences on every platform that has them.
  broadcast: { default: false },

  // ── Proactive (scheduler, follow-ups, nudges, background continuations) ────
  proactivePost: { default: false },
  proactiveDm: { default: false },
  // What drives the pending-response digest and the quiet-thread nudge on this surface:
  //   "history" — the whole channel stream plus native history/reaction reads (Slack, followups.js)
  //   "turns"   — the gateway's own admitted turns and answers, Activity completion, unmentioned
  //               messages only where the surface delivers them (src/gateway/platform-followups.ts)
  //   "none"    — no digests or nudges
  followupDigests: { default: "none", values: ["none", "history", "turns"] },
  // How an answer meant for ONE person reaches them when they ask in a shared conversation (the
  // personal `/home` and `/pending` answers, src/platforms/private-reply.ts):
  //   "ephemeral"      — in place, visible only to them (Slack `chat.postEphemeral`)
  //   "viewer"         — in place, as a private message only they and the app see (Google Chat
  //                      `privateMessageViewer`)
  //   "direct-message" — in their 1:1 chat with the bot (Teams has no private in-conversation message)
  //   "none"           — not at all: such an answer is given only in a direct message
  privateReplies: { default: "none", values: ["none", "ephemeral", "viewer", "direct-message"] },
  // A person's own overview: the conversations they may use, their open conversations and a link
  // to the Activity page.
  //   "command"  — the typed `/home`, answered privately (src/gateway/chat-home.ts). A surface may
  //                ALSO have its own home tab (Slack App Home), which this does not describe.
  //   "app-home" — only the platform's own home surface; the typed command is left to that surface
  //   "none"     — not available
  homeOverview: { default: "none", values: ["none", "app-home", "command"] },
  // Live metadata and complete membership proof for audience-scoped specialist discovery.
  agentDirectory: { default: false },
  // The live people of one conversation for the admin dashboard's named-members picker and the
  // server check that keeps a channel's named members (`meta.allowedUsers`) to current members: the
  // connector's `memberRoster` provider (src/platforms/member-roster.ts). Without it the list is not
  // editable from the dashboard — never answered from an organization-wide user list.
  memberRoster: { default: false },
  // The gateway SEEDS a conversation's named members on this chat system: under the open
  // "Approved members" policy it adds the approved people it sees there (the bot joining, a member
  // joining), so the Access page can show them. Where this is false every entry on the list was
  // ticked by a manager. Narrowing a conversation drops seeded entries only
  // (src/config/named-members.ts), and a list stored before seeds were marked is read as a seed
  // only where this is true.
  namedMemberSeed: { default: false },
  // Dedicated one-task conversations opened from a channel thread (the `code_channel` tool):
  //   "none"   — not available (the tools do not register)
  //   "native" — the platform's own code-channel API: a channel-wide session that answers without
  //              a mention, artifact tabs, a context bar, archive (Slack Code)
  //   "space"  — the app creates an ordinary new conversation for the task, adds the requester and
  //              runs one session there; replies stay mention-gated and there are no tabs (Google
  //              Chat, behind an operator prerequisite — see platforms/googlechat/code-spaces.ts)
  codeChannels: { default: "none", values: ["none", "native", "space"] },
  threadForks: { default: false },
  // `/fork :shortcut …` onto another license or harness: the new thread starts a fresh session on
  // the shortcut's runtime from a bounded replay of the source thread's history, read with the
  // surface's own history reader. Without it a typed fork keeps the source license and says why.
  forkShortcuts: { default: false },
  // Actions people pick on a message from its own menu (Slack message shortcuts, a Teams
  // action-based message extension). Google Chat apps have no message menu.
  messageActions: { default: false },

  // ── Dashboard facts (what the Activity dashboard may offer for this chat system) ──
  // A link a person can open to reach a conversation itself, built by the chat system's
  // conversation surface (`channelLink`, ./conversation-surface.ts) behind the dashboard's
  // /open-channel redirect:
  //   "none"        — no conversation link (the dashboard shows the name as plain text)
  //   "web"         — one https link that opens the web client or hands over to the app
  //   "app-and-web" — an app link, plus a web client link the dashboard offers as a separate
  //                   "open in the browser" alternative (Slack's slack:// and app.slack.com)
  conversationLinks: { default: "none", values: ["none", "web", "app-and-web"] },
  // A voice clip a person replies into a thread the agent answered last starts a turn without a
  // mention, once that person turned it on (./voice-auto-start.ts). Its rule needs `voiceClips`
  // and `unmentionedThreadReplies` (checked below); this is the fact the dashboard reads.
  voiceClipAutoStart: { default: false },
  // The chat system has its own surface for a person's settings (Slack App Home) besides the
  // dashboard, so the dashboard may point there.
  nativePersonalSettings: { default: false },
  // How a thread marked Done shows that in the chat itself:
  //   "none"     — it does not; Done lives on the dashboard only
  //   "reaction" — the gateway adds a completion reaction to the thread's root
  //                (src/slack/thread-done-marker.js). Not `reactions`: every surface can react,
  //                but only this one marks completion with one.
  completionMark: { default: "none", values: ["none", "reaction"] },
  // Where the Activity dashboard finds a person's threads of this chat system:
  //   "gateway" — the gateway records them itself as messages arrive, for every account
  //               (src/gateway/platform-threads.js); the conversation surface decides access
  //               for any of the person's linked accounts (`activityAccess`)
  //   "native"  — the default chat system's own index, read per account through its client
  //               (src/gateway/slack-threads.js)
  threadIndex: { default: "gateway", values: ["gateway", "native"] },
  // Which queue serializes the turns of one thread, so daemon-driven work started outside a
  // person's message (the continuation after a server approval, src/gateway/secret-host-continuation.js)
  // knows whether it may wait in line there:
  //   "transport" — the chat system's transport keeps its own session lanes (the connector's
  //                 `conversationLanes`, src/platforms/boot.js); work that does not go through them
  //                 would bypass their coordination, so it is not started
  //   "gateway"   — the gateway's shared per-thread run queue (src/gateway/thread-turn-owner.ts
  //                 `runQueue`, keyed `<slug>::<threadKey>`), which daemon-driven work joins
  sessionQueue: { default: "transport", values: ["transport", "gateway"] },

  // ── Identity (who a person or conversation is, beyond this chat system) ──
  // The workspace half of a Composio SDK identity for this chat system's people and conversations
  // (src/gateway/composio-workspace.js): "slack-team" — the Slack team id; "entra-tenant" — the
  // Microsoft Entra tenant; "gcp-project" — the Chat app's Google Cloud project; "none" — none.
  composioWorkspace: { default: "none", values: ["none", "slack-team", "entra-tenant", "gcp-project"] },
  // A person is named to Composio by the account resource the gateway RECORDED from the chat
  // system's own events (Google Chat's immutable `users/<id>`), never by the id the gateway keys
  // them by (an e-mail address, which can be renamed or handed to someone else). Without a
  // recorded resource there is no Composio subject.
  composioSubjectFromRecordedResource: { default: false },
  // An administrator may link this chat system's accounts to a person's main account, so that
  // person's Activity lists their conversations (src/config/activity-identities.js).
  linkedIdentities: { default: false },
  // The bot's membership of a channel is asserted from the chat system's own channel membership:
  // after a reconnect, configuration changes in a channel pause until the transport's membership
  // pass confirms the bot is still in it (src/gateway/channel-membership.js).
  botMembershipVerification: { default: false },
});

const CAPABILITY_KEYS = Object.freeze(Object.keys(CAPABILITY_SPEC));

// Descriptor fields every adapter must declare. `status` is deliberately required: a scaffolded
// platform must announce itself as one rather than look GA because its descriptor is complete.
// `folderName` is the on-disk name for this surface: channel work folders live in
// <workspace root>/<folderName>/<slug> and per-channel metadata in
// <runtime root>/channels/<folderName>/<slug>. It is a FACT of the adapter for the same reason
// the capabilities are — adding a surface must never mean adding a `platform === "slack"` switch
// in src/config/paths.js. It is deliberately NOT the adapter id: the folders are what an operator
// browses, so "teams"/"google-chat" beat "msteams"/"googlechat".
const REQUIRED_MANIFEST = ["id", "label", "transport", "status", "conversationKinds", "folderName"];
const REQUIRED_METHODS = ["formatOutbound", "createConnector", "health"];
export const PLATFORM_STATUSES = Object.freeze(["ga", "beta", "preview", "scaffold"]);

// The adapter SERVICES: per-chat-system functions the core reaches through the registry
// (`platformService`, ./registry.js) instead of importing a chat system's folder. Each names the
// capability key it serves, or null, and what a person reads when a chat system lacks it. A
// service paired with a capability exists exactly when that capability is above its least value,
// so the two can never disagree; a listed name that is present must be a function. A service that
// serves one VALUE of a many-valued capability names it (`value`), and then exists exactly when
// the capability holds that value.
//   workspaceAccess(grant, options) — the conversation's work folder for one person right now:
//     the conversation still exists, the gateway admits the person and they are a member of it
//     (read from the chat system's own roster). Resolves { root, entry, meta, userIsAdmin, userId };
//     a decided "no" throws with code "access_refused", anything else (an unreadable roster) is not
//     an answer.
//   postQuestionForm(context, input) — shows an `ask_questions` form.
//   health(options) — the transport's readiness (also required, above).
//   adminRouter({ transports }) — an Express Router of the chat system's own admin console routes,
//     built synchronously; src/web/routes/admin.js mounts it inside the admin router, behind the
//     admin auth stack, for every adapter that declares one.
//   codeChannels() — native code channels (`codeChannels: "native"`): synchronously, an object with
//     the facts the `code_channel` tool describes (`contextBarIcons`) and the async calls it makes
//     (open, rename, setContext, setView, refresh, archive, defaultContextItems,
//     normalizeContextItems, isEligibilityError), each pinned to the code channel the gateway
//     registered. The chat system's implementation loads on the first call. A "space" surface
//     opens its code spaces through its live connector instead (src/mcp/tools/code-spaces.ts).
//   deleteThreadMessages({ conversationId, sessionKey, connection, botUserId, announce }) — `/delete`'s
//     deletion in ONE session of one conversation, both taken from the triggering message only
//     (`threadDelete` says whose messages). `connection` is the chat system's client or connector
//     the message came through. Resolves { deleted, left, threadGone }: `left` the messages it
//     could not remove (a refusal counts; a message already gone does not), `threadGone` true when
//     the thread's root itself was removed. A failure to read the thread at all throws.
//     `announce(count)` says a deletion that will take noticeable time has begun; an
//     implementation that may run long calls it once, before it starts.
export const ADAPTER_SERVICES = Object.freeze({
  workspaceAccess: Object.freeze({ capability: null, purpose: "open their workspace from here" }),
  postQuestionForm: Object.freeze({ capability: "questionForms", purpose: "show question forms" }),
  health: Object.freeze({ capability: null, purpose: "report their health" }),
  adminRouter: Object.freeze({ capability: null, purpose: "add admin console routes" }),
  codeChannels: Object.freeze({ capability: "codeChannels", value: "native", purpose: "open native code channels" }),
  deleteThreadMessages: Object.freeze({ capability: "threadDelete", purpose: "delete a thread's messages" }),
});

function normalizeCapabilities(id, declared) {
  const caps = {};
  for (const [key, value] of Object.entries(declared || {})) {
    if (!Object.hasOwn(CAPABILITY_SPEC, key)) {
      throw new TypeError(`PlatformAdapter ${id} declares unknown capability "${key}"`);
    }
    const spec = CAPABILITY_SPEC[key];
    if (spec.values && !spec.values.includes(value)) {
      throw new TypeError(`PlatformAdapter ${id} capability "${key}" must be one of ${spec.values.join("|")}`);
    }
    if (spec.type === "number" && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
      throw new TypeError(`PlatformAdapter ${id} capability "${key}" must be a non-negative finite number`);
    }
    if (!spec.values && !spec.type && typeof value !== "boolean") {
      throw new TypeError(`PlatformAdapter ${id} capability "${key}" must be a boolean`);
    }
    caps[key] = value;
  }
  // Anything not declared falls to the least-capable default — never to Slack's behaviour.
  for (const key of CAPABILITY_KEYS) if (!Object.hasOwn(caps, key)) caps[key] = CAPABILITY_SPEC[key].default;
  return Object.freeze(caps);
}

export function validatePlatformAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") throw new TypeError("PlatformAdapter must be an object");
  for (const field of REQUIRED_MANIFEST) {
    if (!adapter[field]) throw new TypeError(`PlatformAdapter missing ${field}`);
  }
  // `idPrefix` must be declared but MAY be empty: the empty prefix is the reserved namespace for
  // the platform whose ids predate namespacing (Slack). Exactly one adapter may claim it, which
  // createPlatformRegistry enforces.
  if (typeof adapter.idPrefix !== "string") throw new TypeError(`PlatformAdapter ${adapter.id} must declare idPrefix (may be "")`);
  if (adapter.idPrefix && !/^[a-z0-9]+:$/.test(adapter.idPrefix)) {
    throw new TypeError(`PlatformAdapter ${adapter.id} idPrefix must look like "name:"`);
  }
  // The folder name is joined under the workspace/runtime roots, so it must be ONE safe path
  // component — a separator or a dot-name would let a descriptor escape the root it names.
  if (!/^[a-z0-9][a-z0-9-]*$/.test(adapter.folderName)) {
    throw new TypeError(`PlatformAdapter ${adapter.id} folderName must be a lowercase single path component`);
  }
  if (!PLATFORM_STATUSES.includes(adapter.status)) {
    throw new TypeError(`PlatformAdapter ${adapter.id} has unknown status "${adapter.status}"`);
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof adapter[method] !== "function") throw new TypeError(`PlatformAdapter ${adapter.id} missing ${method}()`);
  }
  // Optional: a connector usable outside a live transport (the conversation tools' reach).
  if (adapter.standaloneConnector != null && typeof adapter.standaloneConnector !== "function") {
    throw new TypeError(`PlatformAdapter ${adapter.id} standaloneConnector must be a function when declared`);
  }
  // Optional text fact: what to do instead when a conversation of this chat system has no threads
  // to fork into (src/gateway/thread-fork-approvals.js). Required where forks exist in only some
  // conversations (below).
  if (adapter.forkUnavailableHint != null && (typeof adapter.forkUnavailableHint !== "string" || !adapter.forkUnavailableHint.trim())) {
    throw new TypeError(`PlatformAdapter ${adapter.id} forkUnavailableHint must be a non-empty string when declared`);
  }
  // Optional thread rules, each read with a fallback where it is absent:
  //   displayThread(threadKey) — the chat system's own thread for a session key, or null for "top
  //     level" (Slack: the message timestamp, ./thread-keys.ts). Absent: the key itself, which that
  //     chat system's connector scopes (displayThreadFor).
  //   threadRoot(message) — is this inbound message the root of its thread, so its author started
  //     it (the gateway's thread index, src/gateway/platform-threads.js). Absent: never.
  //   indexedThreadLink(message, threadKey) — the link to that thread the gateway's index records,
  //     built from normalized ids only, never a supplied URL. Absent: none.
  for (const method of ["displayThread", "threadRoot", "indexedThreadLink"]) {
    if (adapter[method] != null && typeof adapter[method] !== "function") {
      throw new TypeError(`PlatformAdapter ${adapter.id} ${method} must be a function when declared`);
    }
  }
  if (!Array.isArray(adapter.conversationKinds) || !adapter.conversationKinds.length) {
    throw new TypeError(`PlatformAdapter ${adapter.id} must declare at least one conversation kind`);
  }
  const capabilities = normalizeCapabilities(adapter.id, adapter.capabilities);

  // Internal consistency — each of these combinations would silently produce a broken reply mode.
  if (capabilities.nativeStreaming && !capabilities.messageEdit) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: nativeStreaming requires messageEdit`);
  }
  if (capabilities.messageEdit && capabilities.editsPerSecond <= 0) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: messageEdit requires a positive editsPerSecond budget`);
  }
  if (capabilities.modals && !capabilities.buttons) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: modals require buttons`);
  }
  if (capabilities.questionForms && !capabilities.buttons && !capabilities.cardLinks) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: questionForms require buttons or card links`);
  }
  if (capabilities.scheduledQuestionForms && !capabilities.questionForms) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: scheduledQuestionForms require questionForms`);
  }
  if ((capabilities.buttons || capabilities.modals) && capabilities.richCards === "none") {
    throw new TypeError(`PlatformAdapter ${adapter.id}: interactive surfaces require a richCards primitive`);
  }
  if (capabilities.markdownHeadings && !(Number.isInteger(capabilities.markdownHeadingLevels)
    && capabilities.markdownHeadingLevels >= 1 && capabilities.markdownHeadingLevels <= 6)) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: markdownHeadings requires markdownHeadingLevels between 1 and 6`);
  }
  if (capabilities.mixedThreading && capabilities.threading !== "native") {
    throw new TypeError(`PlatformAdapter ${adapter.id}: mixedThreading only makes sense with native threading`);
  }
  if (capabilities.voiceClipAutoStart && (capabilities.voiceClips === "none" || capabilities.unmentionedThreadReplies === "none")) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: voiceClipAutoStart requires voiceClips and unmentionedThreadReplies`);
  }
  if (capabilities.threadForks && capabilities.mixedThreading && !adapter.forkUnavailableHint) {
    throw new TypeError(`PlatformAdapter ${adapter.id}: threadForks with mixedThreading requires a forkUnavailableHint`);
  }
  // Services fail closed both ways: a declared service that is not callable, a service offered
  // without its capability, and a capability declared without the service that delivers it.
  for (const [name, { capability, value }] of Object.entries(ADAPTER_SERVICES)) {
    const present = adapter[name] != null;
    if (present && typeof adapter[name] !== "function") {
      throw new TypeError(`PlatformAdapter ${adapter.id} ${name} must be a function when declared`);
    }
    if (!capability) continue;
    const offered = value === undefined ? capabilities[capability] !== CAPABILITY_SPEC[capability].default : capabilities[capability] === value;
    const wanted = value === undefined ? capability : `${capability} "${value}"`;
    if (present && !offered) throw new TypeError(`PlatformAdapter ${adapter.id}: ${name}() requires the ${wanted} capability`);
    if (offered && !present) throw new TypeError(`PlatformAdapter ${adapter.id}: ${wanted} requires ${name}()`);
  }

  // Capabilities that depend on how the surface is CONNECTED (Google Chat: buttons and dialogs only
  // over the HTTP endpoint). The descriptor's static value is the CEILING; `liveCapabilities()`
  // may only confirm a key, never widen one, and anything it does not confirm — including a throw —
  // resolves to the least capable value. Only boolean keys declared true can be live.
  const liveKeys = adapter.liveCapabilityKeys ?? [];
  if (!Array.isArray(liveKeys)) throw new TypeError(`PlatformAdapter ${adapter.id} liveCapabilityKeys must be an array`);
  for (const key of liveKeys) {
    if (!Object.hasOwn(CAPABILITY_SPEC, key)) throw new TypeError(`PlatformAdapter ${adapter.id} declares unknown live capability "${key}"`);
    const spec = CAPABILITY_SPEC[key];
    if (spec.values || spec.type || capabilities[key] !== true) {
      throw new TypeError(`PlatformAdapter ${adapter.id} live capability "${key}" must be a boolean declared true (the ceiling)`);
    }
  }
  if (liveKeys.length && typeof adapter.liveCapabilities !== "function") {
    throw new TypeError(`PlatformAdapter ${adapter.id} declares liveCapabilityKeys without liveCapabilities()`);
  }

  return Object.freeze({ ...adapter, capabilities, liveCapabilityKeys: Object.freeze([...liveKeys]),
    guideDrop: Object.freeze([...(adapter.guideDrop || [])]) });
}

// The capabilities an adapter has RIGHT NOW: the static descriptor with every live key confirmed by
// `liveCapabilities()` or dropped to its least capable default. Fail closed: a throwing hook, a
// missing key and any value other than `true` all read as "not available".
export function effectiveCapabilities(adapter) {
  const keys = adapter?.liveCapabilityKeys || [];
  if (!keys.length) return adapter.capabilities;
  let live = null;
  try { live = adapter.liveCapabilities(); } catch { live = null; }
  const out = { ...adapter.capabilities };
  for (const key of keys) out[key] = live?.[key] === true ? true : CAPABILITY_SPEC[key].default;
  // The same consistency rules as the descriptor: no dialogs without buttons, no forms without buttons or links.
  if (out.modals && !out.buttons) out.modals = false;
  if (out.questionForms && !out.buttons && !out.cardLinks) out.questionForms = false;
  if (out.scheduledQuestionForms && !out.questionForms) out.scheduledQuestionForms = false;
  return Object.freeze(out);
}

// A connection-scoped copy of a static capability set: the transport computes it from its own
// configuration, hands it to its connector, and `liveCapabilities()` reads it back from there.
export function narrowCapabilities(capabilities, confirmed = {}, keys = []) {
  const out = { ...capabilities };
  for (const key of keys) {
    if (!Object.hasOwn(CAPABILITY_SPEC, key)) throw new TypeError(`Unknown platform capability "${key}"`);
    out[key] = capabilities[key] === true && confirmed[key] === true ? true : CAPABILITY_SPEC[key].default;
  }
  if (out.modals && !out.buttons) out.modals = false;
  if (out.questionForms && !out.buttons && !out.cardLinks) out.questionForms = false;
  if (out.scheduledQuestionForms && !out.questionForms) out.scheduledQuestionForms = false;
  return Object.freeze(out);
}

export function createPlatformRegistry(adapters) {
  const map = new Map();
  for (const raw of adapters || []) {
    const adapter = validatePlatformAdapter(raw);
    if (map.has(adapter.id)) throw new TypeError(`Duplicate PlatformAdapter id: ${adapter.id}`);
    for (const other of map.values()) {
      if (other.idPrefix === adapter.idPrefix) {
        throw new TypeError(`PlatformAdapters ${other.id} and ${adapter.id} share the id prefix "${adapter.idPrefix}"`);
      }
      // No prefix-of-a-prefix check is needed: the enforced "name:" shape ends every prefix with a
      // colon, and a colon cannot appear inside one, so two DISTINCT prefixes can never be prefixes
      // of one another ("pro:" is not a prefix of "probe:"). Uniqueness above is therefore
      // sufficient to make parseConversationId unambiguous — and that parse decides which gated
      // folder a conversation resolves to.
    }
    map.set(adapter.id, adapter);
  }
  return Object.freeze({
    ids: Object.freeze([...map.keys()]),
    get: (id) => map.get(String(id || "")) || null,
    require(id) {
      const adapter = map.get(String(id || ""));
      if (!adapter) throw new Error(`Unknown or unavailable chat platform: ${id || "(missing)"}`);
      return adapter;
    },
    // The UI manifest is data, never executable adapter behaviour. Filter by VALUE instead of a
    // hand-maintained method-name list: adapters may carry optional helpers (normalizeName today,
    // another runtime hook tomorrow), and structuredClone correctly rejects any function we miss.
    manifests: () => [...map.values()].map((adapter) => structuredClone(Object.fromEntries(
      Object.entries(adapter).filter(([, value]) => typeof value !== "function"),
    ))),
  });
}
