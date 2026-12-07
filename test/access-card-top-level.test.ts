// The two cards about a PERSON's access (the admin's "Approve <name> as a ChannelGate user?" and
// the conversation's own "Allow <name> to use the agent in this channel?") in a conversation that
// has no thread: a Microsoft Teams group chat, a Google Chat space whose message carries no
// thread. They are posted at the conversation's top level there. Every other approval kind still
// needs the thread it belongs to, and so does a chat system where every conversation is threaded.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { getDb } = await import("../src/db/index.js");
const { requestApproval, handlePlatformApproval, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await import("../src/gateway/approval-requests.js") as unknown as Record<string, (...args: any[]) => any>;
const { USER_APPROVAL_ACTION, userApprovalAction, executeUserApproval, setUserApprovalRequester } = await import("../src/gateway/user-approval-requests.ts");
const { CHANNEL_ACCESS_ACTION, channelAccessAction, executeChannelAccessApproval, setChannelAccessApprovalRequester } = await import("../src/gateway/channel-access-approvals.js") as unknown as Record<string, any>;
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { createIngest } = await import("../src/platforms/ingest.js") as unknown as { createIngest: (options: any) => (message: any) => Promise<any> };
const { googleChatAdapter } = await import("../src/platforms/googlechat.js") as unknown as { googleChatAdapter: { capabilities: Record<string, unknown> } };
const { postsWithoutThread } = await import("../src/platforms/conversation-threads.ts");
const { withChatUi, withTeamsUi } = await import("./fixtures/ui-connectors.ts");

setUserApprovalRequester((request: any) => requestApproval(null, request));
setChannelAccessApprovalRequester((request: any) => requestApproval(null, request));
setDurableApprovalExecutor(async (record: any) => record.action?.kind === USER_APPROVAL_ACTION ? executeUserApproval(record)
  : record.action?.kind === CHANNEL_ACCESS_ACTION ? executeChannelAccessApproval(record) : { ok: false, error: "unexpected action" });
after(() => { setUserApprovalRequester(null); setChannelAccessApprovalRequester(null); setDurableApprovalExecutor(null); });

const userCardFor = (requesterId: string) => findPendingApproval(approvalActionKey(userApprovalAction({ requesterId })));
const events = (name: string, author: string) => getDb().prepare("SELECT * FROM events WHERE event = ? AND author = ?").all(name, author) as any[];

interface Surface { label: string; platform: string; prefix: string; flat: string; kind: string; person: (name: string) => string; connector: Record<string, unknown> }
const SURFACES: Surface[] = [
  // A Teams group chat: no reply chains, so the message carries no thread at all.
  { label: "Microsoft Teams group chat", platform: "msteams", prefix: "teams:", flat: "19:flat-group@thread.v2", kind: "group", person: (name) => `29:flat-${name}`,
    connector: { supportsThreads: (id: string) => /@thread\.(tacv2|skype)/.test(String(id)), threadFor: (key: string) => /^\d+$/.test(String(key || "")) ? String(key) : null } },
  // A Google Chat space whose event carries no thread name.
  { label: "Google Chat space without a thread", platform: "googlechat", prefix: "gchat:", flat: "spaces/FLAT", kind: "channel", person: (name) => `flat-${name}@example.com`,
    connector: { capabilities: { ...googleChatAdapter.capabilities, buttons: true }, supportsThreads: () => true, threadFor: (key: string) => /\/threads\//.test(String(key || "")) ? String(key) : null } },
];

for (const surface of SURFACES) {
  test(`${surface.label}: the user card is posted at the top level, an admin's click approves, and the person's next message runs`, async (t) => {
    const cards: any[] = [], replies: any[] = [], runs: any[] = [];
    const connector: any = (surface.platform === "msteams" ? withTeamsUi : withChatUi)({
      platform: surface.platform, ready: () => true, ...surface.connector,
      post: async (payload: any) => { replies.push(payload); return { conversationId: payload.conversationId, messageId: `reply-${replies.length}`, threadKey: payload.threadKey }; },
      edit: async () => {},
      postCard: async (payload: any) => { cards.push(payload); return { conversationId: payload.conversationId, messageId: `flat-card-${cards.length}` }; },
      updateCard: async () => {}, openDm: async () => "",
    });
    registerTransport(surface.platform, { getConnector: () => connector });
    t.after(() => unregisterTransport(surface.platform));
    const ADMIN = surface.person("admin"), NEW = surface.person("new"), MEMBER = surface.person("member");
    await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
    await store.setUser(MEMBER, { name: "Member", approved: true });
    const ingest = createIngest({ connector, log: console, run: async (turn: any) => { runs.push(turn); return { engine: "claude", content: "ANSWER" }; } });
    const conversationId = `${surface.prefix}${surface.flat}`;
    const message = (userId: string, messageId: string, more: Record<string, unknown> = {}) => ({
      platform: surface.platform, rawConversationId: surface.flat, conversationId, threadKey: "", isDM: false, kind: surface.kind,
      conversationName: "Flat conversation", userId, userName: "New Person", mentionsBot: true, trigger: "message", messageId, text: "hello", attachments: [], ...more,
    });
    assert.equal(postsWithoutThread(conversationId), true);

    assert.deepEqual(await ingest(message(NEW, "f1")), { skipped: "unauthorized" });
    assert.equal(cards.length, 1, "the card is posted even though the message has no thread");
    assert.equal(cards[0].conversationId, conversationId);
    assert.equal(cards[0].threadKey || "", "", "at the conversation's top level");
    assert.match(JSON.stringify(cards[0]), /as a ChannelGate user\?/);
    assert.match(replies.at(-1).text, /you're not a ChannelGate user yet\. I've asked the organization's admins to approve you/);
    const record = userCardFor(NEW);
    assert.equal(record.channelId, conversationId);
    assert.equal(record.msgTs, "flat-card-1");
    assert.equal(record.requiredTier, "admin");
    assert.equal(events("user_approval_requested", NEW).length, 1);
    // One card: a second thread-less message only says it is waiting.
    await ingest(message(NEW, "f2"));
    assert.equal(cards.length, 1);
    assert.match(replies.at(-1).text, /the request is still waiting/);

    // The card's own button data: Approve names its scope (gateway/approval-card.ts).
    const decide = (actorId: string, decision: string) => handlePlatformApproval({ id: record.id, conversationId, messageId: "flat-card-1", actorId,
      ...(decision === "approve" ? { scope: "once" } : { decision }) });
    assert.equal((await decide(MEMBER, "approve")).code, 403, "still only an organization admin");
    assert.equal((await decide(NEW, "approve")).code, 403);
    const approved = await decide(ADMIN, "approve");
    assert.equal(approved.ok, true, approved.error);
    assert.equal(getApprovalRequest(record.id).status, "consumed");
    assert.equal((await store.getUser(NEW)).approved, true);
    await ingest(message(NEW, "f3"));
    assert.equal(runs.length, 1, "their next message is answered");

    // The conversation's own card, for an approved user an admins-only conversation leaves out.
    const entry = await store.getChannelEntry(conversationId);
    await store.patchChannelMeta(entry.slug, { access: "admins" });
    await ingest(message(MEMBER, "f4", { userName: "Member" }));
    assert.equal(cards.length, 2, "the channel's own card is posted at the top level too");
    assert.equal(cards[1].threadKey || "", "");
    assert.match(JSON.stringify(cards[1]), /to use the agent in this channel\?/);
    const channelCard = findPendingApproval(approvalActionKey(channelAccessAction({ channelId: conversationId, slug: entry.slug, requesterId: MEMBER })));
    assert.equal(channelCard.msgTs, "flat-card-2");
    const allowed = await handlePlatformApproval({ id: channelCard.id, conversationId, messageId: "flat-card-2", actorId: ADMIN, scope: "once" });
    assert.equal(allowed.ok, true, allowed.error);
    assert.deepEqual((await store.getChannelMeta(entry.slug)).allowedUsers, [MEMBER]);

    // Every other approval kind still needs its thread there: nothing is posted, nothing saved.
    const before = cards.length + replies.length;
    const base = { channelId: conversationId, slug: entry.slug, authorId: MEMBER, threadKey: "" };
    const permission = await requestApproval(null, { ...base, toolName: "Bash", toolInput: { command: "ls" } });
    assert.equal(permission.allow, false);
    assert.match(String(permission.reason), /can't reach .* to ask for approval/);
    const agent = await requestApproval(null, { ...base, toolName: "Send the report", toolInput: { details: "to everyone" }, approvalType: "agent" });
    assert.match(String(agent.reason), /can't reach .* to ask for approval/);
    const shell = await requestApproval(null, { ...base, toolName: "Background shell", approvalType: "agent",
      durableAction: { kind: "background_shell", channelId: conversationId, slug: entry.slug, authorId: MEMBER, threadKey: "", command: "true", label: "x" } as any });
    assert.equal(shell.pending || false, false);
    assert.match(String(shell.reason), /can't reach .* to ask for approval/);
    assert.equal(cards.length + replies.length, before);
  });
}

test("a chat system whose every conversation is threaded still refuses a card with no thread", async () => {
  assert.equal(postsWithoutThread("C_FLAT_SLACK"), false);
  const entry = await store.upsertChannelEntry("C_FLAT_SLACK", { name: "flat-slack", type: "channel" });
  await store.saveChannelMeta(entry.slug, { channelId: "C_FLAT_SLACK" });
  const posted: any[] = [];
  const slack = { getClient: () => ({ chat: { postMessage: async (args: any) => { posted.push(args); return { ts: "1.1" }; } } }) };
  const action = userApprovalAction({ channelId: "C_FLAT_SLACK", slug: entry.slug, requesterId: "U_FLAT_NEW", requesterName: "New" });
  const result = await requestApproval(slack, { channelId: "C_FLAT_SLACK", slug: entry.slug, authorId: "U_FLAT_NEW", threadKey: "", toolName: "ChannelGate user approval", approvalType: "agent", requiredTier: "admin", durableAction: action as any });
  assert.equal(result.pending || false, false);
  assert.match(String(result.reason), /can't reach Slack to ask for approval/);
  assert.equal(posted.length, 0);
  assert.equal(findPendingApproval(approvalActionKey(action)), null);
});

// The private decision links of a card are minted for its requester and only for what the
// requester could decide by clicking (approvals.ts approvalLinkChoices → canResolveApproval). The
// user card is an organization admin's decision in both directions, so nobody who is not one may
// be handed a link for it: not even a Decline, which starts the person's gateway-wide
// cooling-off. The rule reads the card's action, so the action must reach the link minting.
test("no decision link is minted for a user card's requester, even one the conversation admits", async (t) => {
  const posts: any[] = [];
  const connector: any = {
    platform: "googlechat", ready: () => true, capabilities: { ...googleChatAdapter.capabilities, buttons: false },
    post: async (payload: any) => { posts.push(payload); return { conversationId: payload.conversationId, messageId: `link-notice-${posts.length}`, threadKey: payload.threadKey }; },
    edit: async () => {}, updateCard: async () => {}, openDm: async (userId: string) => `gchat:spaces/DM-${userId}`,
    supportsThreads: () => true, threadFor: () => null,
  };
  registerTransport("googlechat", { getConnector: () => connector });
  t.after(() => unregisterTransport("googlechat"));
  const MEMBER = "links-member@example.com";
  await store.setUser(MEMBER, { name: "Links Member", approved: true });
  const channelId = "gchat:spaces/LINKS";
  const entry = await store.upsertChannelEntry(channelId, { name: "links", type: "channel", isDM: false, platform: "googlechat" });
  await store.saveChannelMeta(entry.slug, { channelId });
  const ask = (durableAction: any, more: Record<string, unknown>) => requestApproval(null, {
    channelId, slug: entry.slug, authorId: MEMBER, threadKey: "spaces/LINKS/threads/t1", approvalType: "agent", durableAction, ...more });
  const privateLinks = () => posts.filter((post) => String(post.conversationId).startsWith("gchat:spaces/DM-") && /\/approve\//.test(String(post.text)));

  // Control: the same requester does get a private link for a card they may decline themselves.
  const control = await ask({ kind: "background_shell", channelId, slug: entry.slug, authorId: MEMBER, threadKey: "spaces/LINKS/threads/t1", command: "true", label: "x" },
    { toolName: "Background shell", requiredTier: "admin" });
  assert.equal(control.pending, true, control.reason);
  assert.equal(privateLinks().length, 1, "the fixture delivers private links at all");

  // The user card, requested for a person the conversation admits: no link in either direction.
  const user = await ask(userApprovalAction({ channelId, slug: entry.slug, requesterId: MEMBER, requesterName: "Links Member" }),
    { toolName: "ChannelGate user approval", requiredTier: "admin", approveText: "Approve as a user", denyText: "Decline" });
  assert.equal(user.pending, true, user.reason);
  assert.equal(privateLinks().length, 1, "nothing minted for the user card");
});
