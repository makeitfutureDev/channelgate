// Slack platform adapter. The transport itself already exists under src/slack/ — this file is the
// descriptor plus the thin ChatConnector that wraps a Bolt WebClient, so the rest of the daemon can
// stop reaching for `client.chat.postMessage` directly.
//
// Slack is the reference surface: every capability here is "yes", which is exactly why the seam had
// to be built before a second platform. Nothing degrades on Slack, so nothing about its behaviour
// changes by routing through the connector.
import { validatePlatformAdapter } from "./contract.js";
import { validateConnector } from "./connector.js";
import { mdToMrkdwn, resolveMentions, chunkMrkdwn } from "../slack/format.js";
import { isSlackTs, slackThreadFor } from "./thread-keys.ts";
import { getDirectory, normalizeName } from "../slack/directory.js";
import { MAX_SLACK_CHARS } from "../slack/util.js";
import { createSlackAgentDirectory } from "../slack/agent-directory.js";
import { slackPersonaPayload } from "../slack/person-requests.ts";
import { buildReplyBlocks } from "../slack/reply-blocks.js";

// Engines turn an observed composed reply into Slack's blocks through the chat-surface adapter;
// which tool call carries one is the shared model's fact (./reply-blocks.ts).
export { normalizeReplyBlocks } from "../slack/reply-blocks.js";

export { PERSON_REQUEST_EVENT, slackPersonaPayload, slackPersonRequestAuthor } from "../slack/person-requests.ts";

// Slack's answers when the app may not post under a custom name and picture.
const PERSONA_REFUSALS = new Set(["missing_scope", "not_allowed_token_type", "invalid_arguments", "restricted_action"]);

// The conversation roster for the dashboard's named-members picker (src/platforms/member-roster.ts):
// current human members, external guests marked, bots and deleted accounts dropped. Complete by
// construction (conversations.members pages to the end). Loaded on first use: members.js reaches
// the store and the folder provisioner, which load this adapter through the platform registry.
const slackMembers = () => import("../slack/members.js");
// Slack's own rendering of an unattended result and of a notice that carries the reply menu, for
// the shared delivery path (./deliver.ts). Loaded on first use for the same reason.
export const slackDelivery = () => import("../slack/deliver.js");
// Slack's renderer of the neutral card model (Block Kit), loaded on first use like the modules above.
const slackUiRender = () => import("../slack/ui-render.ts");
// This conversation's history, a file posted on an earlier message, and a workspace file shared
// into the thread — the connector methods behind the neutral conversation_history,
// conversation_download_file and share_file tools. Each is today's Slack code (src/slack/read.js,
// download.js, upload.js): the workspace bot token from the settings, hard-scoped to the
// conversation the tool passes (the signed run's, never an argument), with the same limits. They
// read no live client, so the adapter also offers them through `standaloneConnector()`: the gateway tool
// server that runs outside the daemon (the stdio child of a host `/sudo` run) has no connected
// transport, and Slack's history and file tools were offered there before they were neutral.
// Loaded on first use, like the modules above.
export const slackConversationMethods = Object.freeze({
  // Which Slack thread a session key belongs to, for the tools' "current" thread.
  threadFor: (threadKey) => slackThreadFor(threadKey),
  async readHistory(args) { return (await import("../slack/read.js")).readSlackHistory(args); },
  async historyFile(args) { return (await import("../slack/download.js")).slackHistoryFile(args); },
  async shareFile(args) { return (await import("../slack/upload.js")).shareSlackFile(args); },
  // The rich replies behind post_table, post_chart, upload_snippet and compose_reply: today's
  // Slack code (src/slack/tables.js, charts.js, upload.js, reply-blocks.js) with the same bot
  // token and limits, posted into the conversation the tool passes and the Slack thread its
  // session key resolves to (none: top level, as a scheduled run's synthetic key does).
  async postTable({ conversationId, threadKey = "", caption, headers, rows, pageSize, rowHeaderColumn, summary } = {}) {
    const { postTable } = await import("../slack/tables.js");
    return postTable({ channelId: conversationId, threadTs: slackThreadFor(threadKey) || "", caption, headers, rows, pageSize, rowHeaderColumn, summary });
  },
  async postChart({ conversationId, threadKey = "", chartType, title, series, segments, xLabel, yLabel, summary } = {}) {
    const { postChart } = await import("../slack/charts.js");
    return postChart({ channelId: conversationId, threadTs: slackThreadFor(threadKey) || "", chartType, title, series, segments, xLabel, yLabel, summary });
  },
  async uploadSnippet({ conversationId, threadKey = "", content, title = "", filename = "", comment = "" } = {}) {
    const { uploadSnippet } = await import("../slack/upload.js");
    return uploadSnippet({ content, title, filename, channelId: conversationId, threadTs: slackThreadFor(threadKey) || "", comment });
  },
  // A composed reply posts nothing here: the daemon reads the call from the engine stream. This
  // only checks the sections become blocks Slack accepts, and throws the reason when they don't.
  composeReply: (sections) => ({ blocks: buildReplyBlocks(sections).length }),
  // Slack Lists, behind chat_list: today's Slack code (src/slack/lists.js) with the same bot
  // token, hard-scoped to the conversation the tool passes (a List the bot created there, or one
  // shared with it) and the same field handling. `list` is a List id or a pasted List link; each
  // method answers the id it resolved to.
  lists: Object.freeze({
    async create({ conversationId, name, description, todoMode, columns } = {}) {
      const { createList } = await import("../slack/lists.js");
      return createList({ name, description, todoMode, columns, channelId: conversationId });
    },
    async addItem({ conversationId, list, name, fields } = {}) {
      const { parseListId, addItem } = await import("../slack/lists.js");
      const listId = parseListId(list);
      const { itemId } = await addItem({ listId, name, fields, channelId: conversationId });
      return { listId, itemId };
    },
    async updateItem({ conversationId, list, itemId, name, fields } = {}) {
      const { parseListId, updateItem } = await import("../slack/lists.js");
      const listId = parseListId(list);
      await updateItem({ listId, itemId, name, fields, channelId: conversationId });
      return { listId };
    },
    async items({ conversationId, list, limit } = {}) {
      const { parseListId, listItems } = await import("../slack/lists.js");
      const listId = parseListId(list);
      const { items } = await listItems({ listId, limit, channelId: conversationId });
      return { listId, items };
    },
    async info({ conversationId, list } = {}) {
      const { parseListId, describeSchema } = await import("../slack/lists.js");
      const listId = parseListId(list);
      return { listId, columns: await describeSchema(listId, conversationId) };
    },
  }),
});
// The icon names Slack accepts on a code channel's context bar. A fact here rather than in
// ../slack/code-channels.js (which reads it from this file) so the `code_channel` tool can list
// them in its description without loading the code-channel calls.
export const SLACK_CONTEXT_BAR_ICONS = Object.freeze(["branch", "folder", "hierarchy", "life-ring", "link", "globe", "terminal", "code", "search", "lock"]);
// Slack's native code channels, the adapter's `codeChannels` service (./contract.js
// ADAPTER_SERVICES) behind the `code_channel` tool: today's Slack code (src/slack/code-channels.js)
// with the same bot token and limits, each call pinned to the code channel the gateway registered
// (the tool passes its own conversation's ids, never one from the model). `options` carries a
// test's fake Web API (`{ api }`). Loaded on first use, like the modules above, so a conversation
// on another chat system never loads it.
const slackCodeChannelCalls = () => import("../slack/code-channels.js");
const slackCodeChannels = Object.freeze({
  contextBarIcons: SLACK_CONTEXT_BAR_ICONS,
  async open(input, options) { return (await slackCodeChannelCalls()).openCodeChannel(input, options); },
  async rename(channelId, title, options) { return (await slackCodeChannelCalls()).renameCodeChannel(channelId, title, options); },
  async setContext(channelId, items, options) { return (await slackCodeChannelCalls()).setCodeChannelContext(channelId, items, options); },
  async setView(channelId, view, options) { return (await slackCodeChannelCalls()).setCodeChannelView(channelId, view, options); },
  async refresh(meta, options) { return (await slackCodeChannelCalls()).refreshCodeChannelDiff(meta, options); },
  async archive(input, options) { return (await slackCodeChannelCalls()).archiveCodeChannel(input, options); },
  async defaultContextItems(codeChannel, originDir) { return (await slackCodeChannelCalls()).defaultContextItems(codeChannel, originDir); },
  async normalizeContextItems(items) { return (await slackCodeChannelCalls()).normalizeContextItems(items); },
  async isEligibilityError(code) { return (await slackCodeChannelCalls()).isCodeChannelEligibilityError(code); },
});
// Slack's cached workspace name → id directory, for the shared port (./mention-directory.ts).
export const slackMentionDirectory = getDirectory;
export function createSlackMemberRoster(client, { teamId = "" } = {}) {
  return {
    async list(conversationId) {
      const { listConversationMemberRoster } = await slackMembers();
      return { members: await listConversationMemberRoster(client, conversationId, { teamId }), complete: true };
    },
    async guests(conversationId, requestedIds) {
      const { filterConversationHumanMemberIds } = await slackMembers();
      return filterConversationHumanMemberIds(client, conversationId, requestedIds, { teamId });
    },
    remedy: () => "Check the bot's channel access and Slack scopes.",
  };
}

export function createSlackConnector(client, { capabilities, teamId = "" } = {}) {
  if (!client?.chat?.postMessage) throw new TypeError("createSlackConnector requires a Slack WebClient");
  return validateConnector({
    platform: "slack",
    capabilities,
    ready: () => true,
    client, // escape hatch for the Slack-only surfaces (Block Kit modals, Lists, native charts)
    agentDirectory: createSlackAgentDirectory(client),
    memberRoster: createSlackMemberRoster(client, { teamId }),
    readHistory: slackConversationMethods.readHistory,
    historyFile: slackConversationMethods.historyFile,
    shareFile: slackConversationMethods.shareFile,
    postTable: slackConversationMethods.postTable,
    postChart: slackConversationMethods.postChart,
    uploadSnippet: slackConversationMethods.uploadSnippet,
    composeReply: slackConversationMethods.composeReply,
    lists: slackConversationMethods.lists,

    // One message. `threadKey` is a SESSION key, not necessarily a Slack ts — slackThreadFor is the
    // single rule that turns it into a legal thread_ts (or null = post top-level), shared with the
    // MCP tool servers so a scheduled run's synthetic key can never reach Slack as a thread_ts.
    async post({ conversationId, threadKey, text, ephemeralTo = "", ephemeralOnly = false, blocks = null, clientMessageId = "", persona = null } = {}) {
      const thread_ts = threadKey ? slackThreadFor(threadKey) : null;
      const payload = { channel: conversationId, text, ...(thread_ts ? { thread_ts } : {}), ...(blocks ? { blocks } : {}) };
      if (ephemeralTo) {
        try {
          const res = await client.chat.postEphemeral({ ...payload, user: ephemeralTo });
          return { messageId: res?.message_ts || "", conversationId, threadKey, ephemeral: true };
        } catch {
          // Some Slack surfaces refuse threaded ephemerals. Keeping the control usable matters more
          // than its privacy here — the same fallback the in-thread commands already use.
          //
          // `ephemeralOnly` opts OUT of that trade. Some payloads are private by nature — an
          // approval link is a bearer credential minted for one person — and posting one into the
          // shared thread would hand everybody in the channel the ability to decide. For those,
          // failing to deliver is strictly better than delivering to the wrong audience.
          if (ephemeralOnly) return null;
        }
      }
      if (clientMessageId) payload.client_msg_id = clientMessageId;
      const shown = !ephemeralTo && persona?.username ? slackPersonaPayload(persona) : null;
      if (shown) {
        try {
          const res = await client.chat.postMessage({ ...payload, ...shown });
          return { messageId: res?.ts || "", conversationId: res?.channel || conversationId, threadKey, persona: true };
        } catch (error) {
          // Only a refused customization falls back (an app installed before chat:write.customize,
          // a workspace policy); any other failure is the post's own and is not retried twice.
          if (!PERSONA_REFUSALS.has(error?.data?.error || "")) throw error;
          payload.text = persona.fallbackText || text;
        }
      }
      const res = await client.chat.postMessage(payload);
      return { messageId: res?.ts || "", conversationId: res?.channel || conversationId, threadKey };
    },

    async edit({ conversationId, messageId, text, blocks = null } = {}) {
      await client.chat.update({ channel: conversationId, ts: messageId, text, ...(blocks ? { blocks } : {}) });
    },

    // A card of the neutral model (../platforms/ui-intent.ts) as Block Kit blocks, which ride an
    // ordinary post. A person is mentioned with Slack's own syntax, so no name is needed. `lead` is
    // the notice's own line kept visible in place of the card's title and body (postNotice keepText).
    async renderUi(ui, { lead = "" } = {}) {
      const { renderUiBlocks } = await slackUiRender();
      return { blocks: renderUiBlocks(ui, { lead }).blocks };
    },

    // Repaint a posted message with a new card state: a card, or a settled notice ({ title, text }).
    async updateUi({ conversationId, messageId, ui, text = "" } = {}) {
      const { renderUiBlocks, renderUiNoticeBlocks } = await slackUiRender();
      const rendered = Array.isArray(ui?.body) ? renderUiBlocks(ui) : renderUiNoticeBlocks({ title: ui.title, text: ui.text });
      await client.chat.update({ channel: conversationId, ts: messageId, text: text || rendered.text, blocks: rendered.blocks });
    },

    async remove({ conversationId, messageId } = {}) {
      await client.chat.delete({ channel: conversationId, ts: messageId });
    },

    async openDm(userId) {
      const res = await client.conversations.open({ users: userId });
      return res?.channel?.id || "";
    },

    threadFor: (threadKey) => slackThreadFor(threadKey),
    supportsThreads: () => true,
    // The permanent link to a thread (optional on a connector: a chat system without permanent
    // thread links leaves it out, and callers then go without a link).
    async threadLink({ conversationId, threadKey } = {}) {
      const res = await client.chat.getPermalink({ channel: conversationId, message_ts: threadKey });
      return res?.permalink || "";
    },
    directory: () => getDirectory(client).catch(() => ({ map: new Map(), maxWords: 1 })),
  });
}

export const slackAdapter = validatePlatformAdapter({
  id: "slack",
  label: "Slack",
  // Slack conversation ids are stored BARE, with no platform prefix: every existing row in the
  // channels/sessions/usage tables predates this seam and must keep resolving. New platforms are
  // prefixed instead (see ids.js).
  idPrefix: "",
  folderName: "slack",
  transport: "socket-mode",
  status: "ga",
  conversationKinds: ["channel", "group", "mpim", "im"],
  capabilities: {
    nativeStreaming: true,
    messageEdit: true,
    editsPerSecond: 1,
    threading: "native",
    mixedThreading: false,
    ephemeral: true,
    deleteMessage: true,
    // `/delete` removes the bot's messages and, with the admin user token, everyone's (src/slack/thread-delete.ts).
    threadDelete: "everyone",
    reactions: true,
    maxMessageChars: MAX_SLACK_CHARS,
    markdown: "mrkdwn",
    // Slack renders small pipe tables in the streamed Markdown renderer; mdToMrkdwn converts the
    // rest. Headings do NOT render (mdToMrkdwn bolds them), hence false.
    markdownTables: true,
    markdownHeadings: false,
    markdownImages: false,
    markdownLists: true,
    blockQuotes: true,
    richCards: "block-kit",
    buttons: true,
    modals: true,
    privateDecisionLinks: true, // supplemental approval links arrive as an ephemeral in the thread
    questionForms: true, // Block Kit cards and paged modals (src/slack/questions.js)
    scheduledQuestionForms: true,
    nativeTables: true,
    nativeCharts: true,
    composedReplies: true, // Block Kit under the final answer on chat.stopStream (src/slack/progress.js)
    lists: true,
    canvases: true,
    fileUpload: true,
    snippets: true,
    attachmentsIn: "full",
    seesUnmentionedMessages: true,
    // Voice clips are audio files (`audio/webm` and friends); every thread reply reaches the
    // channel's message stream, so voice auto-start needs no setup here.
    voiceClips: "audio-attachments",
    unmentionedThreadReplies: "always",
    ownPostReplies: false,
    personaPosts: true, // chat:write.customize; a refused override falls back to the plain line
    mentionSyntax: "inline-id", // `<@U…>` and `<!channel>`
    mentionByEmail: false,
    broadcast: true,
    proactivePost: true,
    proactiveDm: true,
    followupDigests: "history",
    privateReplies: "ephemeral",
    homeOverview: "command", // typed `/home` (message-pipeline.js), answered ephemerally; the App Home tab is separate and unchanged
    agentDirectory: true,
    // conversations.members + users.list/users.info (src/slack/members.js): the dashboard's named-members
    // picker and its check (src/platforms/member-roster.ts).
    memberRoster: true,
    // syncAllowedFromMembers and the member-joined handler (src/slack/message-pipeline.js, app.js).
    namedMemberSeed: true,
    codeChannels: "native",
    threadForks: true,
    forkShortcuts: true, // `/fork :shortcut` (src/slack/message-pipeline.js)
    messageActions: true, // message shortcuts: Browse channel files, Channel secrets
    // slack://channel?team=&id= in the app, app.slack.com/client/<team>/<id> in the browser
    // (src/slack/conversation-surface.ts channelLink).
    conversationLinks: "app-and-web",
    voiceClipAutoStart: true, // src/platforms/voice-auto-start.ts via src/slack/voice-auto-trigger.js
    nativePersonalSettings: true, // App Home (src/slack/home-*.js)
    completionMark: "reaction", // src/slack/thread-done-marker.js
    threadIndex: "native", // src/gateway/slack-threads.js, read per account (src/slack/home-threads.js)
    // A thread's turns wait in the gateway's run queue (src/slack/turn/queue.ts).
    sessionQueue: "gateway",
    composioWorkspace: "slack-team", // the team id (src/gateway/composio-workspace.js)
    // A reconnect pauses channel configuration changes until src/slack/bot-membership.js confirms
    // the bot is still a member (src/gateway/channel-membership.js).
    botMembershipVerification: true,
  },
  formatOutbound(markdown, { directory = null, capabilities = this?.capabilities } = {}) {
    // Slack keeps its existing pipeline byte-for-byte: mdToMrkdwn escapes model-authored control
    // sequences, resolveMentions restores sanctioned "@Name" pings, chunkMrkdwn splits it.
    const text = resolveMentions(mdToMrkdwn(markdown || ""), directory).trim();
    const chunks = chunkMrkdwn(text, Math.min(2900, capabilities?.maxMessageChars || 2900))
      .filter((c) => c.trim())
      .map((c) => ({ text: c, mentions: [] }));
    return { text, chunks };
  },
  createConnector: (client, options) => createSlackConnector(client, options),
  // The connector methods that work without a connected transport (see slackConversationMethods).
  // A function, so the UI manifest (data only) leaves it out.
  standaloneConnector: () => slackConversationMethods,
  validDeliveryThread: (key) => isSlackTs(key),
  // The real thread of a session key: the key or its `<ts>::` prefix when it is a message
  // timestamp, otherwise null (top level), since Slack refuses any other thread_ts.
  displayThread: (threadKey) => slackThreadFor(threadKey),
  // `ask_questions`: a form belongs to a real Slack thread, and Slack renders it with its own
  // Block Kit cards and modals. Loaded on first use, like the delivery module above.
  questionFormThread: (key) => isSlackTs(key),
  // A direct message recognized from its id alone: a stored record written before direct messages
  // were marked (`isDM`, type "im") still names one by Slack's `D…` channel id (Activity's names,
  // src/gateway/activity-names.ts). Read as false for a chat system that does not declare it.
  legacyDirectConversationId: (id) => /^D[A-Z0-9]+$/.test(id || ""),
  async postQuestionForm(context, input) {
    const { postQuestions } = await import("../slack/questions.js");
    return postQuestions(context, input);
  },
  // The conversation's work folder for one person right now, the same service the Teams and
  // Google Chat adapters offer: Slack's roster read through the Web API client in `options`
  // (`client`, or a `connector` that is or wraps one) or the connected workspace's own. Loaded on
  // first use, like the modules above.
  async workspaceAccess(grant, options) {
    const { slackWorkspaceAccess } = await import("../slack/workspace-access.ts");
    return slackWorkspaceAccess(grant, options);
  },
  // `/delete` (`threadDelete: "everyone"`): the bot's messages of the thread and, with the admin
  // user token (Settings → Slack credentials), everyone's. `connection` is the Web API client the
  // message came through. Loaded on first use, like the modules above.
  async deleteThreadMessages({ conversationId, sessionKey, connection, botUserId }) {
    const [{ deleteThreadMessages }, { getSlackAdminUserToken }] = await Promise.all([import("../slack/thread-delete.ts"), import("../config/settings.js")]);
    const result = await deleteThreadMessages(connection, { channelId: conversationId, threadTs: sessionKey, botUserId, userToken: getSlackAdminUserToken() });
    return { deleted: result.deleted, left: result.left, threadGone: result.parentDeleted };
  },
  // Native code channels (`codeChannels: "native"`): the calls above, loaded on first use.
  codeChannels: () => slackCodeChannels,
  normalizeName,
  health: async () => ({ ready: true, detail: "" }),
});
