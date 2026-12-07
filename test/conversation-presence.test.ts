// The agent leaving a conversation, recorded the same way on every chat system. Slack has always
// marked the conversation archived when its bot is removed; Microsoft Teams and Google Chat now
// record their own removal events through the same core function, so everything that asks
// "is this conversation still served?" answers alike: among them the user-approval card, which a
// conversation the agent left can no longer show to anyone and which is retired so the person's
// next message posts a fresh one where they write.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { getDb } = await import("../src/db/index.js");
const { requestApproval, setDurableApprovalExecutor, handlePlatformApproval, replaceApprovalCard } = await import("../src/gateway/approvals.ts");
const { handleApprovalClick, setApprovalClient } = await import("../src/slack/approvals.js") as unknown as Record<string, (...args: any[]) => any>;
const { requestAccessOnRefusal } = await import("../src/gateway/access-requests.ts");
const { approvalActionKey, findPendingApproval, getApprovalRequest } = await import("../src/gateway/approval-requests.js") as unknown as Record<string, (...args: any[]) => any>;
const { USER_APPROVAL_ACTION, userApprovalAction, executeUserApproval, setUserApprovalRequester, setUserApprovalCardReplacer } = await import("../src/gateway/user-approval-requests.ts");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { createIngest } = await import("../src/platforms/ingest.js") as unknown as { createIngest: (options: any) => (message: any, options?: any) => Promise<any> };
const { googleChatAdapter } = await import("../src/platforms/googlechat.js") as unknown as { googleChatAdapter: { capabilities: Record<string, unknown> } };
const { startTeams } = await import("../src/platforms/msteams/transport.js") as unknown as { startTeams: (options: any) => Promise<any> };
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js") as unknown as { startGoogleChat: (options: any) => Promise<any> };
const { handleBotJoinedChannel, handleMemberLeftChannel } = await import("../src/slack/members.js") as unknown as Record<string, (...args: any[]) => any>;
const presence = await import("../src/gateway/conversation-presence.ts");
const { withChatUi, withTeamsUi } = await import("./fixtures/ui-connectors.ts");
const { agentRemovedPatch, agentPresentPatch, markAgentRemoved, markAgentPresent, AGENT_REMOVED_REASON } = presence;

// What server.js wires at boot.
setUserApprovalRequester((request: any) => requestApproval(null, request));
setUserApprovalCardReplacer((record: any) => replaceApprovalCard(record));
setDurableApprovalExecutor(async (record: any) => record.action?.kind === USER_APPROVAL_ACTION ? executeUserApproval(record) : { ok: false, error: "unexpected action" });
after(() => { setUserApprovalRequester(null); setUserApprovalCardReplacer(null); setDurableApprovalExecutor(null); });

const userCardFor = (requesterId: string) => findPendingApproval(approvalActionKey(userApprovalAction({ requesterId })));
const events = (name: string, channel: string) => getDb().prepare("SELECT * FROM events WHERE event = ? AND channel = ?").all(name, channel) as any[];
const lifecycle = (meta: any) => ({ archived: meta?.archived ?? null, archivedReason: meta?.archivedReason ?? null, botMembership: meta?.botMembership ?? null, stamped: typeof meta?.archivedAt === "string" });
const REMOVED = { archived: true, archivedReason: "bot_removed", botMembership: "absent", stamped: true };
const PRESENT = { archived: false, archivedReason: null, botMembership: "member", stamped: false };
async function conversation(channelId: string, platform: string, more: Record<string, unknown> = {}) {
  const entry = await store.upsertChannelEntry(channelId, { name: channelId.toLowerCase().replace(/[^a-z0-9]+/g, "-"), type: "channel", isDM: false, platform });
  await store.saveChannelMeta(entry.slug, { channelId, ...more });
  return entry.slug as string;
}

test("one record change for every chat system: removed marks the conversation archived, present restores it", async () => {
  assert.equal(AGENT_REMOVED_REASON, "bot_removed");
  assert.deepEqual(agentRemovedPatch({ at: "2026-12-05T10:00:00.000Z" }), { archived: true, archivedAt: "2026-12-05T10:00:00.000Z", archivedReason: "bot_removed", botMembership: "absent" });
  assert.deepEqual(agentPresentPatch(), { archived: false, archivedAt: null, archivedReason: null, botMembership: "member" });

  const slug = await conversation("teams:19:presence-core@thread.tacv2", "msteams", { access: "admins", allowedUsers: ["29:keep"] });
  assert.equal(await markAgentRemoved("teams:19:presence-core@thread.tacv2", { detail: "bot-removed" }), true);
  const removed = await store.getChannelMeta(slug);
  assert.deepEqual(lifecycle(removed), REMOVED);
  assert.deepEqual([removed.access, removed.allowedUsers], ["admins", ["29:keep"]], "nothing but the lifecycle fields changes");
  assert.equal(events("conversation_archived", "teams:19:presence-core@thread.tacv2").length, 1);
  assert.equal(await markAgentRemoved("teams:19:presence-core@thread.tacv2"), false, "already recorded: no second event");
  assert.equal(events("conversation_archived", "teams:19:presence-core@thread.tacv2").length, 1);
  // A whole-record save prepared before the removal cannot undo it (the store's own rule).
  await store.saveChannelMeta(slug, { channelId: "teams:19:presence-core@thread.tacv2", access: "approved", archived: false });
  assert.equal((await store.getChannelMeta(slug)).archived, true);

  assert.equal(await markAgentPresent("teams:19:presence-core@thread.tacv2", { detail: "bot-added" }), true);
  assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), PRESENT);
  assert.equal(events("conversation_restored", "teams:19:presence-core@thread.tacv2").length, 1);
  assert.equal(await markAgentPresent("teams:19:presence-core@thread.tacv2"), false, "nothing to restore");

  // A conversation the gateway does not know is never created by either.
  assert.equal(await markAgentRemoved("teams:19:presence-unknown@thread.tacv2"), false);
  assert.equal(await markAgentPresent("teams:19:presence-unknown@thread.tacv2"), false);
  assert.equal(await store.getChannelEntry("teams:19:presence-unknown@thread.tacv2"), null);
});

test("Slack's own removal and join write exactly that record change", async () => {
  const slug = await conversation("C_PRESENCE_SLACK", "slack");
  const deps = { botUserId: "U_PRESENCE_BOT", getChannelEntry: store.getChannelEntry, patchChannelMeta: store.patchChannelMeta, ensureChannelFolder: async () => {} };
  assert.equal(await handleMemberLeftChannel({ channel: "C_PRESENCE_SLACK", user: "U_PRESENCE_BOT", event_ts: "100.1" }, deps), true);
  const left = await store.getChannelMeta(slug);
  assert.deepEqual(lifecycle(left), REMOVED);
  assert.deepEqual(Object.keys(agentRemovedPatch()).sort(), ["archived", "archivedAt", "archivedReason", "botMembership"]);
  const joined = await handleBotJoinedChannel({ channel: "C_PRESENCE_SLACK", user: "U_PRESENCE_BOT", event_ts: "200.1" }, {
    initialize: async () => ({ entry: { slug, channelId: "C_PRESENCE_SLACK" }, initialMeta: {} }), patchChannelMeta: store.patchChannelMeta, provision: async () => {} });
  assert.ok(joined, "the join was accepted");
  assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), PRESENT);
});

// ── Microsoft Teams ─────────────────────────────────────────────────────────────────────────────
const BOT = "28:app-presence";
const SERVICE = "https://smba.trafficmanager.net/teams/";
function teamsDeps() {
  const noop = { start() {}, stop() {}, accept() {} };
  const connector = { platform: "msteams", capabilities: {}, rememberServiceUrl() {}, async post() { return { messageId: "m1" }; }, conversationName: async () => "" };
  const graph = { start() {}, async stop() {}, async ensure() {}, async refresh() { return null; }, async remove() {}, handle() {}, status: async () => ({}), reconcile: async () => ({}) };
  return { auth: { token: async () => "bot-token" }, api: {}, connector, jwks: {}, graphAuth: { token: async () => "graph-token" },
    // The Graph subscription store is the one place a channel's team is recorded.
    eventStore: { list: () => [
      { conversationId: "teams:19:presence-team@thread.tacv2", context: { channelData: { team: { id: "19:presence-team@thread.tacv2" } } } },
      { conversationId: "teams:19:presence-team-b@thread.tacv2", context: { channelData: { team: { id: "19:presence-team@thread.tacv2" } } } },
    ] },
    botInbox: noop, botControlInbox: noop, botNoticeInbox: noop, graphControlInbox: noop, graphInbox: noop, graphDispatchInbox: noop, graphNotificationInbox: noop,
    createGraphEvents: () => graph };
}

test("Microsoft Teams: bot removed, uninstalled, channel deleted and team deleted archive the conversation; added and installed restore it", async () => {
  const transport = await startTeams({ appId: "app-presence", tenantId: "tenant", allMessageEvents: true, publicUrl: "https://gateway.example", onMessage: async () => {}, deps: teamsDeps() });
  try {
    let seq = 0;
    const activity = (conversationId: string, conversationType: string, more: Record<string, unknown>) => ({
      id: `presence-${++seq}`, serviceUrl: SERVICE, recipient: { id: BOT }, conversation: { id: conversationId, conversationType, tenantId: "tenant" }, channelData: { tenant: { id: "tenant" } }, ...more });
    // A group chat the bot is removed from, then added to again.
    const group = await conversation("teams:19:presence-group@thread.v2", "msteams");
    await transport.onActivity(activity("19:presence-group@thread.v2", "groupChat", { type: "conversationUpdate", membersRemoved: [{ id: BOT }] }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(group)), REMOVED);
    await transport.onActivity(activity("19:presence-group@thread.v2", "groupChat", { type: "conversationUpdate", membersAdded: [{ id: BOT }] }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(group)), PRESENT);
    // People leaving or joining say nothing about the agent.
    await transport.onActivity(activity("19:presence-group@thread.v2", "groupChat", { type: "conversationUpdate", membersRemoved: [{ id: "29:someone" }] }));
    assert.equal((await store.getChannelMeta(group)).archived, false);
    // The app uninstalled, then installed again.
    await transport.onActivity(activity("19:presence-group@thread.v2", "groupChat", { type: "installationUpdate", action: "remove" }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(group)), REMOVED);
    await transport.onActivity(activity("19:presence-group@thread.v2", "groupChat", { type: "installationUpdate", action: "add" }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(group)), PRESENT);

    // A deleted channel: the event arrives in the team's conversation and names the channel.
    const team = { id: "19:presence-team@thread.tacv2", name: "Presence" };
    const general = await conversation("teams:19:presence-team@thread.tacv2", "msteams");
    const second = await conversation("teams:19:presence-team-b@thread.tacv2", "msteams");
    const gone = await conversation("teams:19:presence-gone@thread.tacv2", "msteams");
    const inTeam = (more: Record<string, unknown>, data: Record<string, unknown> = {}) => activity("19:presence-team@thread.tacv2", "channel", { type: "conversationUpdate", ...more, channelData: { tenant: { id: "tenant" }, team, ...data } });
    await transport.onActivity(inTeam({}, { eventType: "channelDeleted", channel: { id: "19:presence-gone@thread.tacv2" } }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(gone)), REMOVED);
    assert.equal((await store.getChannelMeta(general)).archived || false, false, "only the deleted channel");
    // The bot removed from the team: its conversation and every channel of it the gateway can name.
    await transport.onActivity(inTeam({ membersRemoved: [{ id: BOT }] }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(general)), REMOVED);
    assert.deepEqual(lifecycle(await store.getChannelMeta(second)), REMOVED);
    await transport.onActivity(inTeam({ membersAdded: [{ id: BOT }] }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(general)), PRESENT);
    // A deleted team.
    await transport.onActivity(inTeam({}, { eventType: "teamDeleted" }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(general)), REMOVED);
    // A conversation the gateway never served is not registered by a removal.
    await transport.onActivity(activity("19:presence-stranger@thread.v2", "groupChat", { type: "conversationUpdate", membersRemoved: [{ id: BOT }] }));
    assert.equal(await store.getChannelEntry("teams:19:presence-stranger@thread.v2"), null);
  } finally { await transport.stop(); }
});

// ── Google Chat ─────────────────────────────────────────────────────────────────────────────────
test("Google Chat: removed from a space archives the conversation, added restores it; another member leaving does not", async () => {
  const transport = await startGoogleChat({
    subscription: "projects/cg-test/subscriptions/presence", capabilities: googleChatAdapter.capabilities, botUserId: "users/presence-app",
    onMessage: async () => {}, log: {}, deps: { auth: { token: async () => "tok", reset() {} }, api: {}, connector: { platform: "googlechat" }, puller: { start() {}, async stop() {} } },
  });
  try {
    const slug = await conversation("gchat:spaces/PRESENCE", "googlechat");
    const space = { name: "spaces/PRESENCE", displayName: "Presence", spaceType: "SPACE" };
    // The endpoint's shape and the legacy type: always about the app itself.
    await transport.onEvent({ chat: { removedFromSpacePayload: { space } } }, {});
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), REMOVED);
    await transport.onEvent({ chat: { addedToSpacePayload: { space } } }, {});
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), PRESENT);
    await transport.onEvent({ type: "REMOVED_FROM_SPACE", space }, {});
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), REMOVED);
    await transport.onEvent({ type: "ADDED_TO_SPACE", space }, {});
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), PRESENT);
    // A membership event that names its member: only the app's own membership counts.
    const deleted = { "ce-type": "google.workspace.chat.membership.v1.deleted" };
    await transport.onEvent({ chat: { membershipPayload: { space, membership: { member: { name: "users/a-person", type: "HUMAN" } } } } }, deleted);
    await transport.onEvent({ chat: { membershipPayload: { space, membership: { member: { name: "users/another-app", type: "BOT" } } } } }, deleted);
    assert.equal((await store.getChannelMeta(slug)).archived, false);
    await transport.onEvent({ chat: { membershipPayload: { space, membership: { member: { name: "users/presence-app", type: "BOT" } } } } }, deleted);
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), REMOVED);
    // An unknown space is never registered by a removal.
    await transport.onEvent({ chat: { removedFromSpacePayload: { space: { name: "spaces/PRESENCEUNKNOWN" } } } }, {});
    assert.equal(await store.getChannelEntry("gchat:spaces/PRESENCEUNKNOWN"), null);
  } finally { await transport.stop(); }
});

// ── The stranded card, on each chat system ──────────────────────────────────────────────────────
interface Surface { label: string; platform: string; prefix: string; first: string; second: string; threadKey: string; person: (name: string) => string; capabilities?: unknown;
  start: () => Promise<any>; remove: (transport: any) => Promise<void>; add: (transport: any) => Promise<void> }
let teamsSeq = 0;
const teamsGroupEvent = (more: Record<string, unknown>) => ({ id: `stranded-${++teamsSeq}`, serviceUrl: SERVICE, recipient: { id: BOT }, type: "conversationUpdate",
  conversation: { id: "19:stranded-a@thread.tacv2", conversationType: "channel", tenantId: "tenant" }, channelData: { tenant: { id: "tenant" }, team: { id: "19:stranded-a@thread.tacv2" } }, ...more });
const SURFACES: Surface[] = [
  { label: "Microsoft Teams", platform: "msteams", prefix: "teams:", first: "19:stranded-a@thread.tacv2", second: "19:stranded-b@thread.tacv2", threadKey: "1000", person: (name) => `29:stranded-${name}`,
    start: () => startTeams({ appId: "app-presence", tenantId: "tenant", onMessage: async () => {}, deps: teamsDeps() }),
    remove: (transport) => transport.onActivity(teamsGroupEvent({ membersRemoved: [{ id: BOT }] })),
    add: (transport) => transport.onActivity(teamsGroupEvent({ membersAdded: [{ id: BOT }] })) },
  { label: "Google Chat", platform: "googlechat", prefix: "gchat:", first: "spaces/STRANDEDA", second: "spaces/STRANDEDB", threadKey: "spaces/STRANDEDA/threads/t1", person: (name) => `stranded-${name}@example.com`,
    capabilities: { ...googleChatAdapter.capabilities, buttons: true },
    start: () => startGoogleChat({ subscription: "projects/cg-test/subscriptions/stranded", capabilities: googleChatAdapter.capabilities, botUserId: "users/presence-app",
      onMessage: async () => {}, log: {}, deps: { auth: { token: async () => "tok", reset() {} }, api: {}, connector: { platform: "googlechat" }, puller: { start() {}, async stop() {} } } }),
    remove: (transport) => transport.onEvent({ chat: { removedFromSpacePayload: { space: { name: "spaces/STRANDEDA" } } } }, {}),
    add: (transport) => transport.onEvent({ chat: { addedToSpacePayload: { space: { name: "spaces/STRANDEDA" } } } }, {}) },
];

for (const surface of SURFACES) {
  test(`${surface.label}: a card left where the agent was removed is retired and the person's next message elsewhere posts a new one`, async (t) => {
    const cards: any[] = [], replies: any[] = [], runs: any[] = [], updates: any[] = [];
    const connector: any = {
      platform: surface.platform, ready: () => true, ...(surface.capabilities ? { capabilities: surface.capabilities } : {}),
      post: async (payload: any) => { replies.push(payload); return { conversationId: payload.conversationId, messageId: `reply-${replies.length}`, threadKey: payload.threadKey }; },
      edit: async () => {}, postCard: async (payload: any) => { cards.push(payload); return { conversationId: payload.conversationId, messageId: `stranded-card-${cards.length}` }; },
      updateCard: async (payload: any) => { updates.push(payload); }, openDm: async () => "",
    };
    // The connection's own card renderer, as the real connector carries it.
    if (surface.platform === "msteams") withTeamsUi(connector); else withChatUi(connector);
    registerTransport(surface.platform, { getConnector: () => connector });
    t.after(() => unregisterTransport(surface.platform));
    const transport = await surface.start();
    t.after(() => transport.stop());
    const NEW = surface.person("new"), MEMBER = surface.person("member");
    await store.setUser(MEMBER, { name: "Member", approved: true });
    const ingest = createIngest({ connector, log: console, run: async (turn: any) => { runs.push(turn); return { engine: "claude", content: "ANSWER" }; } });
    const message = (raw: string, userId: string, messageId: string, more: Record<string, unknown> = {}) => ({
      platform: surface.platform, rawConversationId: raw, conversationId: `${surface.prefix}${raw}`, threadKey: surface.threadKey, isDM: false, kind: "channel",
      conversationName: "Stranded", userId, userName: "New Person", mentionsBot: true, trigger: "message", messageId, text: "hello", attachments: [], ...more,
    });
    const firstId = `${surface.prefix}${surface.first}`, secondId = `${surface.prefix}${surface.second}`;

    await ingest(message(surface.first, NEW, "s1"));
    assert.equal(cards.length, 1);
    const first = userCardFor(NEW);
    assert.equal(first.channelId, firstId);
    // While the agent is still there, a message elsewhere points at the waiting card.
    await ingest(message(surface.second, NEW, "s2"));
    assert.equal(cards.length, 1);
    assert.match(replies.at(-1).text, /still waiting in the conversation where you first wrote to me/);

    // The chat system reports the agent removed from the conversation that holds the card.
    await surface.remove(transport);
    const slug = (await store.getChannelEntry(firstId)).slug;
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), REMOVED);
    await ingest(message(surface.second, NEW, "s3"));
    assert.equal(cards.length, 2, "a fresh card where the person writes now");
    assert.equal(cards[1].conversationId, secondId);
    assert.equal(getApprovalRequest(first.id).status, "failed");
    assert.equal(getDb().prepare("SELECT count(*) AS n FROM events WHERE event = 'user_approval_request_retired' AND author = ?").get(NEW).n, 1);
    assert.equal(userCardFor(NEW).channelId, secondId);
    // The old card's message is rewritten to say so (this surface can edit a message), and its
    // buttons answer that the request was replaced, not that it was "already handled".
    assert.equal(updates.length, 1);
    assert.deepEqual([updates[0].conversationId, updates[0].messageId], [firstId, "stranded-card-1"]);
    assert.match(JSON.stringify(updates[0]), /replaced by a newer card/);
    const ADMIN = surface.person("admin");
    await store.setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
    const stale = await handlePlatformApproval({ id: first.id, conversationId: firstId, messageId: "stranded-card-1", actorId: ADMIN, decision: "approve" });
    assert.equal(stale.code, 409);
    assert.match(String(stale.error), /replaced by a newer card/);
    assert.equal((await store.getUser(NEW))?.approved || false, false);

    // Added again: the conversation is served again, without anyone writing there first.
    await surface.add(transport);
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), PRESENT);
    await ingest(message(surface.first, MEMBER, "s4", { userName: "Member" }));
    assert.equal(runs.length, 1);

    // The "added" event can be missed. A message the chat system delivers from the conversation
    // proves the agent is in it: the record is restored before the turn is set up.
    await surface.remove(transport);
    assert.equal((await store.getChannelMeta(slug)).archived, true);
    await ingest(message(surface.first, MEMBER, "s5", { userName: "Member" }));
    assert.deepEqual(lifecycle(await store.getChannelMeta(slug)), PRESENT);
    assert.equal(runs.length, 2);
    assert.equal(events("conversation_restored", firstId).length, 2);
  });
}

test("Slack: the retired card's message says it was replaced, and so does a click on it", async () => {
  const posted: any[] = [], updates: any[] = [];
  const client = { chat: { postMessage: async (payload: any) => { posted.push(payload); return { ts: `3100.${posted.length}` }; }, postEphemeral: async () => {}, update: async (payload: any) => { updates.push(payload); } } };
  setApprovalClient(client);
  after(() => setApprovalClient(null));
  const NEW = "U_REPLACED_NEW", ADMIN = "U_REPLACED_ADMIN";
  await store.setUser(ADMIN, { approved: true, isAdmin: true });
  const a = await conversation("C_REPLACED_A", "slack"), b = await conversation("C_REPLACED_B", "slack");
  const refuse = async (id: string, slug: string) => requestAccessOnRefusal({ channelId: id, slug, meta: await store.getChannelMeta(slug), requesterId: NEW, requesterName: "Replaced New", threadKey: "1700.9" });
  assert.deepEqual(await refuse("C_REPLACED_A", a), { kind: "user", posted: true });
  const first = userCardFor(NEW);
  await store.patchChannelMeta(a, agentRemovedPatch());
  assert.deepEqual(await refuse("C_REPLACED_B", b), { kind: "user", posted: true });
  assert.equal(updates.length, 1, "the old card is rewritten once");
  assert.deepEqual([updates[0].channel, updates[0].ts], ["C_REPLACED_A", "3100.1"]);
  assert.match(JSON.stringify(updates[0]), /replaced by a newer card/);
  assert.doesNotMatch(JSON.stringify(updates[0].blocks), /cg_approve|cg_deny/, "no buttons left on it");
  // A click on the old card (a stale client still showing its buttons) is answered in the same words.
  await handleApprovalClick({ ack: async () => {}, body: { user: { id: ADMIN }, channel: { id: "C_REPLACED_A" }, message: { ts: "3100.1" } }, action: { action_id: "cg_approve", value: first.id }, client });
  assert.equal(updates.length, 2);
  assert.match(JSON.stringify(updates[1]), /replaced by a newer card/);
  assert.doesNotMatch(JSON.stringify(updates[1]), /already handled/);
  assert.equal(await store.getUser(NEW), null);
  // A card with no message to rewrite is left alone.
  assert.equal(await replaceApprovalCard({ channelId: "C_REPLACED_A", msgTs: "" }), false);
});
