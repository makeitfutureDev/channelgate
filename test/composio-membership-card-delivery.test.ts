// Where the Composio membership card appears and who decides it, end to end through the real
// approval engine (src/gateway/approvals.ts) and the real transport gate
// (src/mcp/composio-approval.js). The card belongs to the conversation the run is in, whatever
// chat toolkit the call acts through: a Teams-toolkit call made from a Slack thread is asked
// about in that Slack thread, a Slack-toolkit call made from a Google Chat space in that space.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { requestApproval, handlePlatformApproval, listPendingApprovals } = await import("../src/gateway/approvals.ts");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js") as unknown as Record<string, (...args: any[]) => any>;
const { googleChatAdapter } = await import("../src/platforms/googlechat.js") as unknown as { googleChatAdapter: { capabilities: Record<string, unknown> } };
const { withComposioApproval } = await import("../src/mcp/composio-approval.js");
const { withChatUi, withTeamsUi } = await import("./fixtures/ui-connectors.ts");

type Posted = { where: string; thread: string; body: string; messageId: string };
const posted: Posted[] = [];
const refusedClicks: string[] = [];

// Slack: the Block Kit surface, through a recording client.
const slackClient = {
  chat: {
    postMessage: async (payload: any) => {
      const ts = `1900.${posted.length + 1}`;
      posted.push({ where: String(payload.channel), thread: String(payload.thread_ts || ""), body: JSON.stringify(payload.blocks), messageId: ts });
      return { ts };
    },
    postEphemeral: async (payload: any) => { refusedClicks.push(String(payload.text)); },
    update: async () => {}, delete: async () => {},
  },
};
setApprovalClient(slackClient);
// Teams and Google Chat: a connected transport whose connector records the native card its own
// renderer draws (the card model's renderUi).
const connector = (platform: string, more: Record<string, unknown> = {}) => (platform === "msteams" ? withTeamsUi : withChatUi)({
  platform, ready: () => true, ...more,
  postCard: async (payload: any) => {
    const messageId = `card-${posted.length + 1}`;
    posted.push({ where: String(payload.conversationId), thread: String(payload.threadKey || ""), body: JSON.stringify(payload.card), messageId });
    return { conversationId: payload.conversationId, messageId };
  },
  updateCard: async () => {}, edit: async () => {}, openDm: async () => "", post: async () => { throw new Error("a card, never a text post"); },
} as Record<string, any>);
registerTransport("msteams", { getConnector: () => connector("msteams") });
registerTransport("googlechat", { getConnector: () => connector("googlechat", { capabilities: { ...googleChatAdapter.capabilities, buttons: true } }) });
after(() => { unregisterTransport("msteams"); unregisterTransport("googlechat"); setApprovalClient(null); });

interface Conversation { label: string; channelId: string; slug: string; threadKey: string; platform: string; author: string; stranger: string }
const CONVERSATIONS: Conversation[] = [
  { label: "a Slack thread", channelId: "C_CMD_SLACK", slug: "cmd-slack", threadKey: "1700000000.000100", platform: "slack", author: "U_CMD_AUTHOR", stranger: "U_CMD_STRANGER" },
  { label: "a Microsoft Teams thread", channelId: "teams:19:cmd@thread.tacv2", slug: "cmd-teams", threadKey: "1700000000001", platform: "msteams", author: "29:cmd-author", stranger: "29:cmd-stranger" },
  { label: "a Google Chat thread", channelId: "gchat:spaces/CMD", slug: "cmd-gchat", threadKey: "spaces/CMD/threads/T1", platform: "googlechat", author: "cmd-author@example.com", stranger: "cmd-stranger@example.com" },
];
for (const conversation of CONVERSATIONS) {
  await store.setUser(conversation.author, { name: "Author", approved: true });
  await store.upsertChannelEntry(conversation.channelId, { name: conversation.slug, type: "channel", isDM: false });
  await store.saveChannelMeta(conversation.slug, { ...(await store.getChannelMeta(conversation.slug)), channelId: conversation.channelId, platform: conversation.platform, access: "approved", autoMode: true, adminMode: true });
}

// One membership action per chat toolkit (names and arguments as in Composio's catalog, 2026-12-05).
const ACTIONS = [
  { toolkit: "slack", tool_slug: "SLACK_INVITE_USERS_TO_A_SLACK_CHANNEL", arguments: { channel: "C_PRIVATE", users: "U_GUEST" }, shown: "channel=C_PRIVATE; users=U_GUEST" },
  { toolkit: "microsoft_teams", tool_slug: "MICROSOFT_TEAMS_ADD_CHAT_MEMBER", arguments: { chat_id: "19:other@thread.v2", user_id: "guest@example.com" }, shown: "chat_id=19:other@thread.v2; user_id=guest@example.com" },
  { toolkit: "google_chat", tool_slug: "GOOGLE_CHAT_CREATE_MEMBER", arguments: { parent: "spaces/OTHER", member: { name: "users/123" } }, shown: "parent=spaces/OTHER; member=" },
];

async function gate(t: { after: (fn: () => void) => void }, conversation: Conversation, identity: string, threadKey = conversation.threadKey) {
  const forwarded: unknown[] = [];
  const server = new Server({ name: "upstream", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, (request) => { forwarded.push(request.params); return { content: [{ type: "text", text: "executed" }] }; });
  const [engineSide, serverSide] = InMemoryTransport.createLinkedPair();
  const guarded = withComposioApproval(serverSide, {
    identity,
    authorize: () => ({ channelId: conversation.channelId, slug: conversation.slug, authorId: conversation.author, threadKey }),
    // The daemon's own wiring: the gate hands its request to the shared approval engine.
    requestApproval: (body: Parameters<typeof requestApproval>[1]) => requestApproval(null, body),
  });
  await server.connect(guarded as never);
  const client = new Client({ name: "engine", version: "1" }, { capabilities: {} });
  await client.connect(engineSide);
  t.after(() => { void client.close(); void server.close(); });
  const call = async (action: (typeof ACTIONS)[number]) => {
    const result = await client.callTool({ name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: action.tool_slug, arguments: action.arguments }] } }) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content[0].text };
  };
  return { call, forwarded };
}

const waiting = (conversation: Conversation) => listPendingApprovals().filter((row) => row.channelId === conversation.channelId);
async function untilAsked(conversation: Conversation) {
  for (let n = 0; n < 200 && !waiting(conversation).length; n += 1) await new Promise((resolve) => setImmediate(resolve));
  const rows = waiting(conversation);
  assert.equal(rows.length, 1, "exactly one card is waiting");
  return rows[0];
}
// A click on the card, on the surface the card is on.
async function click(conversation: Conversation, row: { id: string; messageTs: string }, actorId: string, decision: "approve" | "deny") {
  if (conversation.platform === CONVERSATIONS[0].platform) {
    await handleApprovalClick({ ack: async () => {}, body: { user: { id: actorId }, channel: { id: conversation.channelId }, message: { ts: row.messageTs } },
      action: { action_id: decision === "approve" ? "cg_approve" : "cg_deny", value: row.id }, client: slackClient });
    return;
  }
  // The card's own button data: Approve names its scope, Deny its decision (gateway/approval-card.ts).
  const answer = decision === "approve" ? { scope: "once" } : { decision };
  const result = await handlePlatformApproval({ id: row.id, conversationId: conversation.channelId, messageId: row.messageTs, actorId, ...answer });
  if (!result.ok) refusedClicks.push(String(result.error));
}

for (const [index, conversation] of CONVERSATIONS.entries()) {
  for (const [offset, action] of ACTIONS.entries()) {
    const identity = (index + offset) % 2 ? "composio-agent" : "composio-user";
    test(`${conversation.label}, ${action.toolkit} toolkit through ${identity}: the card is posted in that thread and decided there`, async (t) => {
      const f = await gate(t, conversation, identity);
      const before = posted.length;
      const pending = f.call(action);
      const row = await untilAsked(conversation);
      // Auto and Admin mode are on in every fixture conversation: neither answers this card.
      assert.deepEqual({ kind: row.kind, tool: row.tool, threadKey: row.threadKey, requesterId: row.requesterId, tier: row.requiredTier },
        { kind: "agent", tool: "Approve connector access change", threadKey: conversation.threadKey, requesterId: conversation.author, tier: "" });
      assert.equal(posted.length, before + 1, "one card, on one chat system");
      const card = posted.at(-1)!;
      assert.deepEqual({ where: card.where, thread: card.thread, messageId: card.messageId }, { where: conversation.channelId, thread: conversation.threadKey, messageId: row.messageTs });
      assert.ok(card.body.includes(`Connection: ${identity}`) && card.body.includes(`${action.tool_slug}: ${action.shown}`), card.body);
      assert.equal(f.forwarded.length, 0, "nothing reaches the connector while the card waits");

      // Someone who may not talk in this conversation decides nothing.
      const refusals = refusedClicks.length;
      await click(conversation, row, conversation.stranger, "approve");
      assert.equal(refusedClicks.length, refusals + 1);
      assert.equal(waiting(conversation).length, 1);
      assert.equal(f.forwarded.length, 0);

      // The person who asked (anyone who may talk here) approves once.
      await click(conversation, row, conversation.author, "approve");
      assert.deepEqual(await pending, { isError: false, text: "executed" });
      assert.equal(f.forwarded.length, 1);
      assert.equal(waiting(conversation).length, 0);

      // The approval is not remembered: the same request asks again, and a Deny refuses it.
      const again = f.call(action);
      const second = await untilAsked(conversation);
      assert.notEqual(second.id, row.id);
      await click(conversation, second, conversation.author, "deny");
      const denied = await again;
      assert.equal(denied.isError, true);
      assert.match(denied.text, /needs a one-use human approval, and that approval was denied, timed out or is unavailable/);
      assert.equal(f.forwarded.length, 1);
    });
  }
}

test("no place to show the card is a refusal: a run without a thread, and a chat system that is not connected", async (t) => {
  for (const conversation of CONVERSATIONS) {
    const f = await gate(t, conversation, "composio-user", "");
    for (const action of ACTIONS) {
      const before = posted.length;
      const refused = await f.call(action);
      assert.equal(refused.isError, true, `${conversation.label} ${action.toolkit}`);
      assert.match(refused.text, /that approval was denied, timed out or is unavailable/);
      assert.equal(posted.length, before);
    }
    assert.equal(f.forwarded.length, 0);
  }
  const teams = CONVERSATIONS[1];
  unregisterTransport("msteams");
  t.after(() => registerTransport("msteams", { getConnector: () => connector("msteams") }));
  const offline = await gate(t, teams, "composio-agent");
  for (const action of ACTIONS) assert.equal((await offline.call(action)).isError, true);
  assert.equal(offline.forwarded.length, 0);
  assert.equal(waiting(teams).length, 0);
});
