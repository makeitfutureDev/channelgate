// Google Chat platform adapter.
//
// Connectivity model: a Chat app has ONE connection setting, and the gateway supports both.
//   • Cloud Pub/Sub — Google publishes interaction events to a topic we own and the daemon PULLS
//     them: outbound-only, no inbound endpoint, the same posture as Slack's Socket Mode. Google
//     delivers no card clicks there and documents no dialogs, so `buttons` and `modals` are off:
//     every control degrades to typed commands and private browser links (`cardLinks`).
//   • HTTP endpoint — Google POSTs every event, clicks included, to `<publicUrl>/api/googlechat/
//     events` and waits for a synchronous answer, which is what opens and updates dialogs. A
//     Pub/Sub subscription stays optional here, for reaction and edit triggers (Workspace Events).
// Replies go out through the Chat REST API in both modes. Which mode is running is a fact of the
// CONNECTION, so `buttons` and `modals` are live capabilities: the running transport's connector
// confirms them (config/chat-config/googlechat-connection.ts), and a disconnected surface has neither.
//
// Streaming: there is no streaming API. Progress rendering must be the edit-polling streamer,
// coalesced to the `spaces.messages.patch` quota of 1 write/sec per space (shared with every other
// app in that space) — hence editsPerSecond: 1 and nativeStreaming: false.
import { validatePlatformAdapter } from "./contract.js";
import { createNullConnector } from "./connector.js";
import { liveConnector, transportSnapshot } from "./live.js";
import { cardLinksSwitchedOn } from "./card-link-switch.ts";
import { formatChatOutbound, MAX_CHAT_MESSAGE_CHARS } from "./format/gchat.js";
import { normalizeName } from "./format/mentions.js";

export const googleChatAdapter = validatePlatformAdapter({
  id: "googlechat",
  label: "Google Chat",
  // Chat space names already look like "spaces/AAAA…", but the prefix is what keeps the channel
  // index unambiguous when three platforms share one table.
  idPrefix: "gchat:",
  folderName: "google-chat",
  transport: "pubsub-pull",
  // Beta: the transport is implemented and tested against fakes, but it has not yet run
  // against a live Google Workspace tenant. Claiming ga before that is how a surface ships broken.
  status: "beta",
  // `space` = a named/threaded space, `groupChat` = an unnamed multi-person chat, `dm` = 1:1.
  // spaceThreadingState is what distinguishes threaded spaces from flat ones at runtime.
  conversationKinds: ["space", "groupChat", "dm"],
  capabilities: {
    nativeStreaming: false,
    messageEdit: true,
    editsPerSecond: 1, // spaces.messages.patch quota, per space, shared across all apps in it
    threading: "native",
    // Threaded spaces have real threads; DMs and group chats are flat. The connector answers
    // per-conversation from spaceThreadingState — the session key is space+thread there, space
    // alone here.
    mixedThreading: true,
    // A top-level message in an unthreaded space or group chat starts its own thread, so a typed
    // `/stop` or session control reaches a running turn by quoting it (./reply-sessions.js).
    quotedControlTarget: true,
    ephemeral: false,
    deleteMessage: true,
    // Chat shows "Message deleted by its author" where a deleted message was.
    deleteTombstone: true,
    // `/delete` removes only the bot's own messages of the session (src/platforms/own-messages-delete.ts).
    threadDelete: "own",
    reactions: true,
    // Reactions arrive through Google Workspace Events subscriptions (optional reaction topic).
    // Only the transport produces reaction triggers, and only for the configured emojis.
    reactionTriggers: true,
    maxMessageChars: MAX_CHAT_MESSAGE_CHARS,
    markdown: "standard",
    // Standard Markdown (`markupSyntax: MARKUP_SYNTAX_MARKDOWN`, sent on every text write) renders
    // pipe tables and one to three `#` heading levels in a plain message (Google's "Format
    // messages" reference, updated 2026-11-20; a live probe on 2026-11-28 showed Chat parsing both).
    // Deeper headings are clamped to `###`. Card text still renders neither.
    markdownTables: true,
    markdownHeadings: true,
    markdownHeadingLevels: 3,
    markdownImages: false,
    markdownLists: true,
    blockQuotes: true,
    richCards: "cards-v2",
    // Ceilings: live only over the HTTP endpoint connection (liveCapabilityKeys below).
    buttons: true,
    modals: true, // native Cards v2 dialogs (actionResponse DIALOG / add-on pushCard)
    // The card link rung (./ui-plan.ts): live only over Pub/Sub, where no click arrives, so a
    // card's decision travels as a signed private browser link instead.
    cardLinks: true,
    // Approval decision links reach the requester privately (a private message or their direct
    // message) wherever the connection draws no clickable approval card.
    privateDecisionLinks: true,
    // `ask_questions`: one Cards v2 card with the form's inputs over the HTTP endpoint, a private
    // link to the same form over Pub/Sub (googlechat/question-controls.ts). Live while connected.
    questionForms: true,
    // A scheduled run asks its creator the same way.
    scheduledQuestionForms: true,
    nativeTables: false,
    nativeCharts: false,
    composedReplies: false,
    lists: false,
    canvases: false,
    // media.upload accepts USER authentication only (chat.messages.create / chat.messages); the
    // app's service account cannot attach a file. `share_file` / `/sendfile` post private
    // download controls instead, so the surface does not claim native upload.
    fileUpload: false,
    snippets: false,
    // media.download covers app-uploaded attachments; Drive-SHARED files need a Drive grant the bot
    // may not have, so ingest degrades gracefully rather than claiming full coverage.
    attachmentsIn: "partial",
    // Outside DMs a Chat app only receives messages it is @-mentioned in.
    seesUnmentionedMessages: false,
    // An uploaded audio attachment (media.download).
    voiceClips: "audio-attachments",
    // The Workspace Events subscriptions of setup step 8 (`message.v1.created`) deliver every new
    // message of a space, thread replies included; without them only mentions arrive.
    unmentionedThreadReplies: "all-message-events",
    ownPostReplies: true,
    mentionSyntax: "gchat",
    mentionByEmail: true, // <chat-user data-email="…"> in Markdown mode
    broadcast: true, // <users/all>
    proactivePost: true,
    proactiveDm: true, // spaces.findDirectMessage / spaces.setup
    followupDigests: "turns",
    // A private message in the same space and thread that only its viewer and the app see
    // (`privateMessageViewer`, app authentication).
    privateReplies: "viewer",
    homeOverview: "command",
    // spaces.get + the complete spaces.members.list roster (platforms/googlechat/agent-directory.js):
    // spaces join the agent directory and agent mail; DMs and group chats never do.
    agentDirectory: true,
    // spaces.members.list with app authentication (platforms/googlechat/member-roster.ts): every
    // joined person, Google Group memberships shown but not grantable, a capped roster said so.
    memberRoster: true,
    // `propose_thread_forks` and `/fork`: a new top-level message in the same threaded space is a
    // new thread (src/platforms/googlechat/thread-forks.js). DMs, group chats and unthreaded
    // spaces are refused per conversation — `mixedThreading` above.
    threadForks: true,
    // `/fork :shortcut …` onto another license or harness replays the source thread through the
    // admin-approved history scope (src/platforms/channel-forks.ts); unapproved = refused with why.
    forkShortcuts: true,
    // `code_channel` `open` creates a NEW named space with app authentication (spaces.create +
    // spaces.members.create), adds the requester and runs the task's one session there. Needs the
    // Workspace administrator's approval of extra app scopes, so it also stays off until the
    // operator declares that approval (Settings → Google Chat → Code spaces); off = refused with
    // the remedy, before any card (src/platforms/googlechat/code-spaces.ts).
    codeChannels: "space",
    // chat.google.com/room/<space> (conversationLink below).
    conversationLinks: "web",
    // src/platforms/voice-auto-start.ts: space threads, with the Workspace Events subscriptions.
    voiceClipAutoStart: true,
    // The Chat app's Google Cloud project, from its service-account key (src/gateway/composio-workspace.js).
    composioWorkspace: "gcp-project",
    // A person is keyed by e-mail but named to Composio by the `users/<id>` recorded from Google's
    // own events (`googleChatUserName`), which an address change cannot hand to someone else.
    composioSubjectFromRecordedResource: true,
    // An administrator may link a Google Chat account to a person's main account (src/config/activity-identities.js).
    linkedIdentities: true,
    // A thread's turns wait in the transport's own session lanes (src/platforms/boot.js).
    sessionQueue: "transport",
  },
  // Direct messages, group chats and unthreaded spaces have no threads (`mixedThreading`).
  forkUnavailableHint: "Use a named space that has threads.",
  // Reference files that describe capabilities this surface does not have. Shipping them would
  // teach the agent to reach for tools that are not registered here.
  guideDrop: ["references/tables.md", "references/charts.md", "references/composed-replies.md", "references/canvases.md"],
  // Clicks and dialogs exist only while the transport runs on the HTTP endpoint connection, card
  // links only on the Pub/Sub one while the operator has not turned links off, and question forms
  // on either while it can deliver their Submit (effectiveCapabilities drops a form with neither
  // clicks nor links, so its tool and manual page go too). The running connector carries its
  // connection's capability set; no connector = none.
  liveCapabilityKeys: ["buttons", "modals", "cardLinks", "questionForms", "scheduledQuestionForms"],
  liveCapabilities: () => {
    const live = liveConnector("googlechat")?.capabilities;
    return { buttons: live?.buttons === true, modals: live?.modals === true, cardLinks: live?.cardLinks === true && cardLinksSwitchedOn(),
      questionForms: live?.questionForms === true, scheduledQuestionForms: live?.scheduledQuestionForms === true };
  },
  formatOutbound(markdown, { directory = null, capabilities = this?.capabilities, requester = null } = {}) {
    return formatChatOutbound(markdown, { capabilities: capabilities || googleChatAdapter.capabilities, directory, normalizeName, requester });
  },
  // A LIVE connector when the transport is connected, and one that throws on every write when it is
  // not. Never a silent no-op: the scheduler and the follow-up tracker both treat a returned post as
  // delivered, so a quiet failure here reads as an answer the user never saw.
  createConnector() {
    return liveConnector("googlechat") || createNullConnector(
      "googlechat",
      googleChatAdapter.capabilities,
      "the Google Chat transport is not connected (service-account key plus a Pub/Sub subscription or the HTTP endpoint, in Settings)",
    );
  },
  validDeliveryThread: (key, conversationId) => {
    const space = String(conversationId).replace(/^gchat:/, "");
    return /^spaces\/[^/]+\/threads\/[^/]+$/.test(String(key)) && String(key).startsWith(`${space}/threads/`);
  },
  // The gateway's thread index (gateway/platform-threads.js): Google Chat marks a message that
  // starts a thread (`threadReply: false`).
  threadRoot: (message) => message.raw?.message?.threadReply === false && Boolean(message.threadKey),
  // The link that index records for a thread, built from the normalized ids only: the space's
  // page, or the thread in it when the thread belongs to that space.
  indexedThreadLink(message, threadKey) {
    const space = /^spaces\/([A-Za-z0-9_-]+)$/.exec(message.rawConversationId);
    const thread = /^spaces\/([A-Za-z0-9_-]+)\/threads\/([A-Za-z0-9_-]+)$/.exec(threadKey);
    if (!space || thread && thread[1] !== space[1]) return "";
    return `https://chat.google.com/room/${encodeURIComponent(space[1])}${thread ? `/${encodeURIComponent(thread[2])}` : ""}`;
  },
  // A link to the conversation itself (the thread surface's `channelLink`), or "": a space's own
  // page, as the thread links of gateway/platform-threads.js name it.
  conversationLink({ conversationId = "" } = {}) {
    const space = /^spaces\/([A-Za-z0-9_-]+)$/.exec(String(conversationId));
    return space ? `https://chat.google.com/room/${encodeURIComponent(space[1])}` : "";
  },
  // `ask_questions`: the thread a person's turn runs in, or a direct message's main flow.
  questionFormThread: (key, conversationId) => Boolean(key) && (key === conversationId || googleChatAdapter.validDeliveryThread(key, conversationId)),
  async postQuestionForm(context, input) {
    const connector = liveConnector("googlechat");
    if (typeof connector?.askQuestions !== "function") throw new Error("Google Chat is not connected right now.");
    return connector.askQuestions(context, input);
  },
  // `/delete`: the bot's own messages of one session (`threadDelete: "own"`).
  async deleteThreadMessages(request) {
    const { deleteOwnSessionMessages } = await import("./own-messages-delete.ts");
    return deleteOwnSessionMessages(request);
  },
  async workspaceAccess(grant, options) {
    const { googleChatWorkspaceContext } = await import('./googlechat/workspace-access.js');
    return googleChatWorkspaceContext(grant, options);
  },
  normalizeName,
  // Settings are imported lazily, inside the async health call. A static import would put the whole
  // config + database stack on the other side of a cycle (settings → paths → platform registry →
  // this adapter), which is a heavy and fragile thing for a module that is otherwise a pure
  // descriptor.
  health: async () => {
    const snapshot = transportSnapshot("googlechat");
    if (snapshot?.connected) return { ready: true, detail: snapshot.detail || "connected" };
    if (snapshot?.error) return { ready: false, detail: snapshot.error };
    const { hasGoogleChatConfig } = await import("../config/settings.js");
    if (!hasGoogleChatConfig()) return { ready: false, detail: "not configured" };
    return { ready: false, detail: "configured, not connected" };
  },
});
