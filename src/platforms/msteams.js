// Microsoft Teams platform adapter.
//
// Connectivity model (why this is the heavier surface): every supported Teams bot path delivers
// messages as inbound HTTPS POSTs from Azure Bot Service to a registered public endpoint — there is
// no Socket Mode equivalent. Keeping the daemon outbound-only means an Azure Relay Hybrid
// Connection: the daemon holds an outbound websocket to *.servicebus.windows.net and the Relay
// tunnels Bot Service's POSTs down it. SENDING is always outbound, so only receiving needs the
// Relay. That listener is the one genuinely uncertain piece and gets a proof-of-concept first.
//
// Formatting is the biggest UX conversion cost on this platform: no tables, no headings, no inline
// images, and lists render on desktop only. All four are degraded by the formatter; anything that
// must be visually rich becomes an Adaptive Card.
import { validatePlatformAdapter } from "./contract.js";
import { createNullConnector } from "./connector.js";
import { liveConnector, transportSnapshot } from "./live.js";
import { formatTeamsOutbound, MAX_TEAMS_MESSAGE_CHARS } from "./format/teams.js";
import { normalizeName } from "./format/mentions.js";
import { createTeamsDoctorRouter } from "./msteams/doctor-route.ts";

export const teamsAdapter = validatePlatformAdapter({
  id: "msteams",
  label: "Microsoft Teams",
  idPrefix: "teams:",
  folderName: "teams",
  // The shipped transport is the documented Bot Framework one: Azure Bot Service POSTs activities to
  // a public HTTPS endpoint, which the daemon already terminates for the admin UI and the run API.
  // An Azure Relay Hybrid Connection would remove the public-URL requirement and swaps in FRONT of
  // the same handler — it stays on the roadmap rather than blocking the surface.
  transport: "bot-framework",
  status: "beta",
  conversationKinds: ["channel", "groupChat", "personal"],
  capabilities: {
    // Native token streaming DOES exist on Teams, but only in 1:1 chats, at 1 req/sec, with a
    // 2-minute cap — unusable as the gateway's general progress surface (our turns routinely run
    // longer than two minutes). Declared false; the edit-polling streamer is the real path.
    nativeStreaming: false,
    messageEdit: true,
    // 7 ops/sec and 1800/hour per thread. 1/sec keeps a long run inside the hourly budget too:
    // 7/sec would exhaust 1800 in four minutes.
    editsPerSecond: 1,
    threading: "native",
    // Channel reply-threads map onto our thread model; 1:1 and group chats are flat.
    mixedThreading: true,
    // A flat chat's quoted message already names its session (reply-sessions.js group path), and a
    // channel's top-level message is the root of its own reply chain: no quote is followed.
    quotedControlTarget: false,
    threadForks: true,
    ephemeral: false,
    deleteMessage: true,
    // A deleted bot message stays in the conversation as "This message has been deleted." (Teams
    // keeps the tombstone for any deleted message and offers no API to clear it), so a leftover
    // working message is edited into a closing line instead.
    deleteTombstone: true,
    // `/delete` removes only the bot's own messages of the session (src/platforms/own-messages-delete.ts).
    threadDelete: "own",
    reactions: true,
    reactionTriggers: true,
    maxMessageChars: MAX_TEAMS_MESSAGE_CHARS,
    markdown: "subset",
    markdownTables: false,
    markdownHeadings: false,
    markdownImages: false,
    markdownLists: false, // desktop-only rendering — degrade so mobile readers see the structure
    blockQuotes: false,
    richCards: "adaptive-cards",
    buttons: true,
    modals: true, // settings use native Adaptive Card task-module dialogs
    // No private decision links (`privateDecisionLinks` false): an approval is decided by verified
    // invokes on its card in the source thread, never moved into the person's personal chat.
    // `ask_questions`: one Adaptive Card with the form's inputs (msteams/question-controls.ts).
    questionForms: true,
    // A scheduled run asks its creator with the same card, in the schedule's thread or chat.
    scheduledQuestionForms: true,
    nativeTables: false,
    nativeCharts: false,
    composedReplies: false,
    lists: false,
    canvases: false,
    fileUpload: true,
    snippets: false,
    // 1:1 chats hand us a pre-authenticated download URL (trivial); channel files live in
    // SharePoint/OneDrive and need Graph application permissions with tenant admin consent.
    attachmentsIn: "partial",
    // Bots in channels receive only @-mentioned messages unless granted RSC
    // ChannelMessage.Read.Group.
    seesUnmentionedMessages: false,
    // An audio file on the activity (a channel file arrives as a SharePoint reference, recognized
    // by its extension and downloadable through the scoped drive configuration).
    voiceClips: "audio-attachments",
    // With the RSC `ChannelMessage.Read.Group` grant Bot Framework delivers every channel message,
    // thread replies included. Only channels have threads: personal and group chats are flat.
    unmentionedThreadReplies: "all-message-events",
    ownPostReplies: true,
    mentionSyntax: "teams",
    mentionByEmail: true, // mention by UPN/email or Entra object id
    broadcast: false,
    proactivePost: true,
    proactiveDm: true, // stored conversation references; 1:1 by Entra object id
    messageActions: true, // action-based message extension (msteams/message-actions.ts); manifest composeExtensions
    followupDigests: "turns",
    privateReplies: "direct-message", // no ephemeral messages: the person's personal chat with the bot
    homeOverview: "command",
    // The Bot Framework conversation roster (platforms/msteams/member-roster.ts); a channel roster
    // the tenant refuses is reported with the consent remedy.
    memberRoster: true,
    // teams.microsoft.com/l/channel/… or /l/chat/…, derived from the conversation's indexed
    // threads (conversationLink below); Teams itself offers the app from there.
    conversationLinks: "web",
    // src/platforms/voice-auto-start.ts: channel threads, with the all-message permission.
    voiceClipAutoStart: true,
    composioWorkspace: "entra-tenant", // Settings → Microsoft Teams tenant (src/gateway/composio-workspace.js)
    // An administrator may link a Teams account to a person's main account (src/config/activity-identities.js).
    linkedIdentities: true,
    // A thread's turns wait in the transport's own session lanes (src/platforms/boot.js).
    sessionQueue: "transport",
  },
  // Direct messages and group chats are flat (`mixedThreading`): forks need a channel.
  forkUnavailableHint: "Use a Teams channel with reply chains.",
  guideDrop: ["references/tables.md", "references/charts.md", "references/composed-replies.md", "references/canvases.md"],
  formatOutbound(markdown, { directory = null, capabilities = this?.capabilities, requester = null } = {}) {
    return formatTeamsOutbound(markdown, { capabilities: capabilities || teamsAdapter.capabilities, directory, normalizeName, requester });
  },
  createConnector() {
    return liveConnector("msteams") || createNullConnector(
      "msteams",
      teamsAdapter.capabilities,
      "the Teams transport is not connected (Azure bot app id + client secret in Settings)",
    );
  },
  validDeliveryThread: (key, conversationId) => /^[0-9]+$/.test(String(key)) && /@thread\.(?:tacv2|skype)(?:;|$)/.test(String(conversationId)),
  // The gateway's thread index (gateway/platform-threads.js): a channel post roots its reply chain,
  // and a group chat message that replies to nothing starts the chat's flow.
  threadRoot: (message) => message.kind === "channel" ? message.messageId === message.threadKey
    : message.kind === "group" && !message.replyToId,
  // The deep link that index records for a thread, built from the normalized ids only: the reply
  // chain's root in a channel, the message itself in a chat.
  indexedThreadLink(message, threadKey) {
    const conversation = message.rawConversationId;
    if (!conversation || !message.messageId) return "";
    const root = message.kind === "channel" ? threadKey : message.messageId;
    const url = new URL(`https://teams.microsoft.com/l/message/${encodeURIComponent(conversation)}/${encodeURIComponent(root)}`);
    const tenant = message.raw?.tenantId;
    const team = message.raw?.teamId;
    if (tenant) url.searchParams.set("tenantId", String(tenant));
    if (team) url.searchParams.set("groupId", String(team));
    if (message.kind !== "channel") url.searchParams.set("context", JSON.stringify({ contextType: "chat" }));
    return url.href;
  },
  // A link to the conversation itself (the thread surface's `channelLink`), or "". Teams names a
  // channel by its team and tenant, which only an inbound thread's own link carries
  // (gateway/platform-threads.js): `threadUrls` are this conversation's indexed thread links,
  // newest first, and the first that names what the link needs wins. The team must be its Entra
  // group GUID (Graph intake stores that; Bot Framework intake stores the team's 19:… id, which a
  // link cannot use). A chat needs only its id, and only a Teams chat id (19:…) opens one: a bot's
  // personal chat (a:…) is a Bot Framework id the Teams client does not know, so it gets no link.
  conversationLink({ conversationId = "", name = "", threadUrls = [] } = {}) {
    const own = String(conversationId).split(";")[0];
    if (!own) return "";
    const channel = /@thread\.(?:tacv2|skype)$/.test(own);
    if (!channel && !/^19:/.test(own)) return "";
    for (const href of threadUrls) {
      let url;
      try { url = new URL(String(href)); } catch { continue; }
      const match = /^\/l\/message\/([^/]+)\/[^/]+$/.exec(url.pathname);
      if (url.protocol !== "https:" || url.hostname !== "teams.microsoft.com" || !match) continue;
      let named = "";
      try { named = decodeURIComponent(match[1]).split(";")[0]; } catch { continue; }
      if (named !== own) continue;
      const tenant = url.searchParams.get("tenantId") || "", group = url.searchParams.get("groupId") || "";
      if (channel && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(group)) continue;
      const link = new URL(channel
        ? `https://teams.microsoft.com/l/channel/${encodeURIComponent(own)}/${encodeURIComponent(String(name || "").trim() || "Channel")}`
        : `https://teams.microsoft.com/l/chat/${encodeURIComponent(own)}/conversations`);
      if (group && channel) link.searchParams.set("groupId", group);
      if (tenant) link.searchParams.set("tenantId", tenant);
      return link.href;
    }
    return "";
  },
  normalizeName,
  // `ask_questions`: the session a person's turn runs in — a channel thread, a group-chat session
  // or the conversation itself — shown and answered by the running transport's own controls.
  questionFormThread: (key, conversationId) => Boolean(key) && (key === conversationId || /^group:[^\s]+$/.test(String(key)) || teamsAdapter.validDeliveryThread(key, conversationId)),
  // A card posted into a flat group chat opens no thread: the session a reply QUOTING that card
  // resolves to (reply-sessions.js). A channel's card opens its own reply chain instead.
  questionFormCardSession: (messageId, conversationId) =>
    messageId && !/@thread\.(?:tacv2|skype)(?:;|$)/.test(String(conversationId)) ? `group:${messageId}` : "",
  async postQuestionForm(context, input) {
    const connector = liveConnector("msteams");
    if (typeof connector?.askQuestions !== "function") throw new Error("Microsoft Teams is not connected right now.");
    return connector.askQuestions(context, input);
  },
  // `/delete`: the bot's own messages of one session (`threadDelete: "own"`).
  async deleteThreadMessages(request) {
    const { deleteOwnSessionMessages } = await import("./own-messages-delete.ts");
    return deleteOwnSessionMessages(request);
  },
  async workspaceAccess(grant, options) {
    const { teamsWorkspaceContext } = await import("./msteams/workspace-access.js");
    return teamsWorkspaceContext(grant, options);
  },
  // The Teams doctor (GET /api/teams/doctor, POST /api/teams/doctor/reconcile), mounted by the
  // admin router behind admin authentication. Its module imports only Express statically.
  adminRouter: ({ transports = null } = {}) => createTeamsDoctorRouter({ transports }),
  // Lazy settings import for the same reason as the Google Chat adapter: no static cycle from a
  // descriptor into the config/database stack.
  health: async () => {
    const snapshot = transportSnapshot("msteams");
    const { hasTeamsConfig, teamsMessagingEndpoint } = await import("../config/settings.js");
    if (snapshot?.connected) {
      // Outbound can be perfectly healthy while inbound is impossible: without a public URL there is
      // no messaging endpoint to register in Azure, so the bot can talk but never hears anything.
      return teamsMessagingEndpoint()
        ? { ready: true, detail: snapshot.detail || "connected" }
        : { ready: false, detail: "connected for sending, but no public URL is set — Teams cannot deliver messages to this daemon" };
    }
    if (snapshot?.error) return { ready: false, detail: snapshot.error };
    if (!hasTeamsConfig()) return { ready: false, detail: "not configured" };
    return { ready: false, detail: "configured, not connected" };
  },
});
