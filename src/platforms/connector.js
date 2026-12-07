// The ChatConnector interface — the one way the daemon posts, edits, and deletes messages.
//
// Today nine gateway modules (active-runs, api-runs, background, scheduler, followups, nudges,
// diagnosis, shutdown, transcribe) reach for a raw Slack `client` and call
// `chat.postMessage({ thread_ts })` directly. That is fine while there is exactly one surface and
// impossible the moment there are three: `thread_ts` is not a thing on Google Chat, and Teams has
// no ephemeral messages at all. Every one of those call sites goes through a connector instead, and
// the connector is the only place that knows a platform's wire format.
//
// A connector is deliberately SMALL. It does not own gating, authorization, sessions, or the run
// pipeline — those are platform-neutral and stay in gateway/. It owns exactly the mechanics of
// getting bytes onto a surface and back off it.

const REQUIRED_METHODS = ["post", "edit", "remove", "openDm", "threadFor", "supportsThreads", "directory"];
// The methods of a connector's optional `lists` provider (chat_list's actions, in order).
export const LIST_METHODS = Object.freeze(["create", "addItem", "updateItem", "items", "info"]);

export function validateConnector(connector) {
  if (!connector || typeof connector !== "object") throw new TypeError("ChatConnector must be an object");
  if (!connector.platform) throw new TypeError("ChatConnector must declare its platform id");
  if (!connector.capabilities) throw new TypeError(`ChatConnector ${connector.platform} must carry its capability descriptor`);
  for (const method of REQUIRED_METHODS) {
    if (typeof connector[method] !== "function") throw new TypeError(`ChatConnector ${connector.platform} missing ${method}()`);
  }
  // Optional: the permanent link to a thread, only on a chat system that has such links.
  if (connector.threadLink != null && typeof connector.threadLink !== "function") throw new TypeError(`ChatConnector ${connector.platform} threadLink must be a function`);
  // Optional conversation reads and file delivery, behind the neutral conversation_history,
  // conversation_download_file and share_file tools (src/mcp/tools/conversation-history.js,
  // teams-native.js): `readHistory`, `historyFile` and `shareFile`. A chat system that cannot
  // leaves them out, and the tools are then not offered there.
  // Optional rich replies, behind post_table, post_chart, upload_snippet and compose_reply
  // (src/mcp/tools/chat-replies.ts): `postTable`, `postChart`, `uploadSnippet` and `composeReply`,
  // each offered only where the adapter also declares its capability (nativeTables, nativeCharts,
  // snippets, composedReplies).
  for (const method of ["readHistory", "historyFile", "shareFile", "postTable", "postChart", "uploadSnippet", "composeReply"]) {
    if (connector[method] != null && typeof connector[method] !== "function") throw new TypeError(`ChatConnector ${connector.platform} ${method} must be a function`);
  }
  // Optional native Lists, behind chat_list (src/mcp/tools/chat-lists.ts), offered only where the
  // adapter also declares `lists`: a provider with every one of its methods, or none.
  if (connector.lists) {
    for (const method of LIST_METHODS) {
      if (typeof connector.lists[method] !== "function") throw new TypeError(`ChatConnector ${connector.platform} lists missing ${method}()`);
    }
  }
  // Optional read-only discovery provider. Capability and live provider are both necessary;
  // disconnected/null connectors deliberately have no provider, even on a capable platform.
  if (connector.agentDirectory) {
    for (const method of ["describeConversation", "conversationMembers"]) {
      if (typeof connector.agentDirectory[method] !== "function") throw new TypeError(`ChatConnector ${connector.platform} agentDirectory missing ${method}()`);
    }
  }
  // Optional live conversation roster (src/platforms/member-roster.ts), the same rule: a provider
  // only on a live connector of a platform that declares `memberRoster`.
  if (connector.memberRoster) {
    if (typeof connector.memberRoster.list !== "function") throw new TypeError(`ChatConnector ${connector.platform} memberRoster missing list()`);
    for (const method of ["guests", "remedy"]) {
      if (connector.memberRoster[method] != null && typeof connector.memberRoster[method] !== "function") throw new TypeError(`ChatConnector ${connector.platform} memberRoster ${method} must be a function`);
    }
  }
  return connector;
}

// The connector every not-yet-connected platform gets. Reads answer honestly ("nothing here"),
// writes throw with a message that names the platform — a silent no-op write would look like a
// delivered answer to the scheduler and to the follow-up tracker, which is the failure mode this
// whole seam exists to prevent.
export function createNullConnector(platform, capabilities, reason = "not connected") {
  const fail = (what) => {
    throw new Error(`${platform} connector cannot ${what}: ${reason}`);
  };
  return validateConnector({
    platform,
    capabilities,
    ready: () => false,
    reason,
    async post() { return fail("post"); },
    async edit() { return fail("edit"); },
    async remove() { return fail("delete"); },
    async openDm() { return fail("open a DM"); },
    threadFor: () => null,
    supportsThreads: () => false,
    async directory() { return { map: new Map(), maxWords: 1 }; },
  });
}

// Post a full answer, splitting it at the platform's cap. `formatted` is whatever the platform's
// `formatOutbound` returned ({ text, chunks: [{ text, mentions }] }). Returns the ids of every
// message posted, so a caller that needs to edit or delete its own output can find it again.
export async function postFormatted(connector, { conversationId, threadKey, formatted, footer = "", menu = null, buttons = null, onPosted = () => {} } = {}) {
  const chunks = formatted?.chunks?.length ? formatted.chunks : [{ text: "_(no output)_", mentions: [] }];
  const posted = [];
  for (const [index, chunk] of chunks.entries()) {
    const last = index === chunks.length - 1;
    const sent = await connector.post({
      conversationId,
      threadKey,
      text: chunk.text,
      mentions: chunk.mentions || [],
      // Footer and buttons ride the LAST chunk only — repeating run stats under every part of a
      // split answer is noise, and repeated buttons would fire the same action several times.
      ...(last && footer ? { footer } : {}),
      ...(last && menu ? { menu } : {}),
      ...(last && buttons ? { buttons } : {}),
    });
    posted.push(sent);
    await onPosted(sent);
  }
  return posted;
}
