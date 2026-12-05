// The agent leaving and returning, when one event speaks for several conversations and when a
// message is not proof of presence.
//
// Microsoft Teams reports a team-wide removal once, in the team's own conversation; the gateway
// then archives that conversation and every channel of the team it can name. Re-adding the bot
// used to restore only the conversation the event arrived in: the sibling channels stayed archived
// (schedules paused, settings refused, hidden from Activity) until a person wrote there. The
// archive now records which group it was for, and "added", "installed", an unarchived or restored
// team restore every conversation archived for that group; a restored channel restores itself.
//
// A message the chat system delivers proves the agent is in the conversation, and restores a
// record archived for a removal. A message the daemon made (a fork's opening request) or one
// accepted BEFORE the removal and replayed after it proves nothing.
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
type Row = Record<string, any>;
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { getDb } = await import("../src/db/index.js");
const schedules = await import("../src/config/schedules.js") as unknown as Record<string, (...args: any[]) => any>;
const scheduler = await import("../src/gateway/scheduler.js") as unknown as Record<string, any>;
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
const { createIngest } = await import("../src/platforms/ingest.js") as unknown as { createIngest: (options: any) => (message: any, options?: any) => Promise<any> };
const { startTeams } = await import("../src/platforms/msteams/transport.js") as unknown as { startTeams: (options: any) => Promise<any> };
const { classifyLifecycle } = await import("../src/platforms/msteams/membership.ts");
const { normalizeActivity } = await import("../src/platforms/msteams/activity.js") as unknown as { normalizeActivity: (...args: any[]) => any };
const { normalizeMessage } = await import("../src/platforms/googlechat/events.js") as unknown as { normalizeMessage: (...args: any[]) => any };
const { makeInbound } = await import("../src/platforms/inbound.js") as unknown as { makeInbound: (fields: Row) => Row };
const presence = await import("../src/gateway/conversation-presence.ts") as unknown as Record<string, (...args: any[]) => any>;

const events = (name: string, channel: string) => getDb().prepare("SELECT * FROM events WHERE event = ? AND channel = ?").all(name, channel) as any[];
const archived = async (slug: string) => Boolean((await store.getChannelMeta(slug)).archived);
async function conversation(channelId: string, platform: string, more: Row = {}) {
  const entry = await store.upsertChannelEntry(channelId, { name: channelId.toLowerCase().replace(/[^a-z0-9]+/g, "-"), type: "channel", isDM: false, platform });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, platform }), ...more });
  return entry.slug as string;
}

const BOT = "28:app-team";
const SERVICE = "https://smba.trafficmanager.net/teams/";
const TEAM = { id: "19:r3-team@thread.tacv2", name: "Round three", aadGroupId: "aad-r3-team" };
function teamsDeps() {
  const noop = { start() {}, stop() {}, accept() {} };
  const connector = { platform: "msteams", capabilities: {}, rememberServiceUrl() {}, async post() { return { messageId: "m1" }; }, conversationName: async () => "" };
  const graph = { start() {}, async stop() {}, async ensure() {}, async refresh() { return null; }, async remove() {}, handle() {}, status: async () => ({}), reconcile: async () => ({}) };
  // The Graph subscription store names a channel's team. Its rows are DELETED on removal, which is
  // why the archive itself has to remember the team: the list below is empty by the time the bot
  // is added again.
  const saved = [
    { conversationId: "teams:19:r3-team@thread.tacv2", context: { channelData: { team: { id: TEAM.id } } } },
    { conversationId: "teams:19:r3-team-b@thread.tacv2", context: { channelData: { team: { id: TEAM.id } } } },
    { conversationId: "teams:19:r3-team-c@thread.tacv2", context: { channelData: { team: { aadGroupId: TEAM.aadGroupId } } } },
    { conversationId: "teams:19:r3-other@thread.tacv2", context: { channelData: { team: { id: "19:r3-other@thread.tacv2" } } } },
  ];
  let rows = saved;
  return { auth: { token: async () => "bot-token" }, api: {}, connector, jwks: {}, graphAuth: { token: async () => "graph-token" },
    eventStore: { list: () => rows, forget: () => { rows = []; }, remember: () => { rows = saved; } },
    botInbox: noop, botControlInbox: noop, botNoticeInbox: noop, graphControlInbox: noop, graphInbox: noop, graphDispatchInbox: noop, graphNotificationInbox: noop,
    createGraphEvents: () => graph };
}

let timer: ReturnType<typeof setInterval>;
const slack = { snapshot: () => ({ connected: false }), getClient: () => null };
beforeEach(() => {
  getDb().exec("DELETE FROM schedules");
  schedules.saveSchedulerCursor(0);
  scheduler.resetSchedulerState();
  timer = scheduler.startScheduler({ slack, immediate: false });
});
afterEach(() => clearInterval(timer));

test("Microsoft Teams: re-adding the bot to a team restores every channel its removal archived, and their schedules resume as on Slack", async (t) => {
  const posts: Row[] = [];
  registerTransport("msteams", { getConnector: () => ({ platform: "msteams", ready: () => true, post: async (payload: Row) => { posts.push(payload); return { conversationId: payload.conversationId, messageId: `p-${posts.length}` }; } }) });
  t.after(() => unregisterTransport("msteams"));
  const deps = teamsDeps();
  const transport = await startTeams({ appId: "app-team", tenantId: "tenant", allMessageEvents: true, publicUrl: "https://gateway.example", onMessage: async () => {}, deps });
  t.after(() => transport.stop());
  let seq = 0;
  const inTeam = (more: Row, data: Row = {}, team: Row = TEAM, conversationId = "19:r3-team@thread.tacv2") => ({
    id: `r3-team-${++seq}`, serviceUrl: SERVICE, recipient: { id: BOT }, type: "conversationUpdate",
    conversation: { id: conversationId, conversationType: "channel", tenantId: "tenant" }, ...more, channelData: { tenant: { id: "tenant" }, team, ...data } });
  const general = await conversation("teams:19:r3-team@thread.tacv2", "msteams");
  const second = await conversation("teams:19:r3-team-b@thread.tacv2", "msteams");
  const third = await conversation("teams:19:r3-team-c@thread.tacv2", "msteams");
  const deleted = await conversation("teams:19:r3-team-gone@thread.tacv2", "msteams");
  const other = await conversation("teams:19:r3-other@thread.tacv2", "msteams");
  const elsewhere = await conversation("teams:19:r3-elsewhere@thread.tacv2", "msteams");

  // Schedules in a sibling channel: one that the archive alone will pause, and one already paused
  // because its creator may no longer use the agent there.
  await store.setUser("29:r3-creator", { name: "Creator", approved: true });
  const MIN = 60_000, base = new Date(2026, 10, 12, 9, 0).getTime();
  const cron = `${new Date(base).getMinutes()} ${new Date(base).getHours()} * * *`;
  const add = (patch: Row = {}) => {
    const row = schedules.addSchedule({ channelId: "teams:19:r3-team-b@thread.tacv2", slug: second, kind: "task", delivery: "channel", cron, prompt: "weekly check", description: "Weekly check", notify: "none", createdBy: "29:r3-creator" } as any) as Row;
    return schedules.updateSchedule(row.id, { createdAt: new Date(base - 24 * 60 * MIN).toISOString(), ...patch }) as Row;
  };
  const live = add();
  const creatorPaused = add({ enabled: false, lastStatus: scheduler.CREATOR_PAUSED_STATUS, executionState: "paused" });
  const saved = (id: string) => (schedules.getSchedules() as Row[]).find((row) => row.id === id) as Row;
  let executions = 0;
  const runner = async () => { executions++; return { content: "done", engine: "codex" }; };

  // One channel of the team was deleted earlier: archived on its own, for no group.
  await transport.onActivity(inTeam({}, { eventType: "channelDeleted", channel: { id: "19:r3-team-gone@thread.tacv2" } }));
  assert.equal(await archived(deleted), true);
  // Another team's channel, and a conversation archived by hand, are somebody else's business.
  await transport.onActivity(inTeam({ membersRemoved: [{ id: BOT }] }, {}, { id: "19:r3-other@thread.tacv2" }, "19:r3-other@thread.tacv2"));
  assert.equal(await archived(other), true);
  await store.patchChannelMeta(elsewhere, { archived: true, archivedAt: new Date().toISOString(), archivedReason: "operator" });

  // The bot is removed from the team: one event, in the team's conversation.
  await transport.onActivity(inTeam({ membersRemoved: [{ id: BOT }] }));
  assert.deepEqual([await archived(general), await archived(second), await archived(third)], [true, true, true]);
  deps.eventStore.forget();
  await scheduler.tick(base, { runner, deliver: async () => {} });
  assert.equal(executions, 0, "an archived conversation's schedule does not run");
  assert.match(saved(live.id).lastStatus, /^paused: channel archived \(bot removed\)/);
  assert.equal(saved(live.id).enabled, true);

  // Added again: one event, in the team's conversation, restores all three.
  await transport.onActivity(inTeam({ membersAdded: [{ id: BOT }] }));
  assert.deepEqual([await archived(general), await archived(second), await archived(third)], [false, false, false],
    "every channel the removal archived is served again without anyone writing there");
  assert.equal((await store.getChannelMeta(second)).archivedGroups ?? null, null, "the group reference goes with the archive");
  assert.equal(events("conversation_restored", "teams:19:r3-team-b@thread.tacv2").length, 1);
  assert.equal(await archived(deleted), true, "a channel deleted on its own is not brought back by the team's event");
  assert.equal(await archived(other), true, "nor is another team's channel");
  assert.equal(await archived(elsewhere), true, "nor a conversation archived for another reason");
  // The schedule the archive paused runs on its next due minute, exactly as after a Slack
  // re-invite; the one paused for its creator stays paused.
  await scheduler.tick(base + 24 * 60 * MIN, { runner, deliver: async () => {} });
  assert.equal(executions, 1);
  assert.equal(saved(creatorPaused.id).enabled, false);
  assert.equal(saved(creatorPaused.id).lastStatus, scheduler.CREATOR_PAUSED_STATUS);

  // The app uninstalled from the team and installed again. (The channels were used again in
  // between, which is what gives a channel its Graph subscription back; a team-wide removal can
  // only name the channels that have one.)
  deps.eventStore.remember();
  await transport.onActivity(inTeam({ type: "installationUpdate", action: "remove" }));
  assert.deepEqual([await archived(general), await archived(second)], [true, true]);
  await transport.onActivity(inTeam({ type: "installationUpdate", action: "add" }));
  assert.deepEqual([await archived(general), await archived(second)], [false, false]);
  // A team archived and unarchived, deleted and restored.
  for (const [gone, back] of [["teamArchived", "teamUnarchived"], ["teamDeleted", "teamRestored"]]) {
    await transport.onActivity(inTeam({}, { eventType: gone }));
    assert.deepEqual([await archived(general), await archived(second), await archived(third)], [true, true, true], gone);
    await transport.onActivity(inTeam({}, { eventType: back }));
    assert.deepEqual([await archived(general), await archived(second), await archived(third)], [false, false, false], back);
  }
  // A restored channel restores that channel and nothing else.
  await transport.onActivity(inTeam({}, { eventType: "channelRestored", channel: { id: "19:r3-team-gone@thread.tacv2" } }));
  assert.equal(await archived(deleted), false);
  assert.equal(await archived(other), true);
});

test("Microsoft Teams: the lifecycle classifier names restored teams and channels", () => {
  const event = (eventType: string, channel?: Row) => classifyLifecycle({ type: "conversationUpdate", conversation: { id: TEAM.id, conversationType: "channel" },
    channelData: { eventType, team: TEAM, ...(channel ? { channel } : {}) } } as any, BOT)!;
  assert.equal(event("teamUnarchived").kind, "team-restored");
  assert.equal(event("teamRestored").kind, "team-restored");
  const channel = event("channelRestored", { id: "19:r3-team-gone@thread.tacv2" });
  assert.deepEqual([channel.kind, channel.conversationId], ["channel-restored", "teams:19:r3-team-gone@thread.tacv2"]);
  assert.equal(event("teamArchived").kind, "team-deleted");
});

test("the core records a group reference with the archive and restores by it, with no chat system named", async () => {
  const a = await conversation("gchat:spaces/R3GROUPA", "googlechat"), b = await conversation("gchat:spaces/R3GROUPB", "googlechat"), c = await conversation("gchat:spaces/R3GROUPC", "googlechat");
  assert.deepEqual(presence.agentRemovedPatch({ at: "2026-12-05T10:00:00.000Z", groups: ["g:1"] }),
    { archived: true, archivedAt: "2026-12-05T10:00:00.000Z", archivedReason: "bot_removed", botMembership: "absent", archivedGroups: ["g:1"] });
  await presence.markAgentRemoved("gchat:spaces/R3GROUPA", { groups: ["g:1", "g:1-alias"] });
  await presence.markAgentRemoved("gchat:spaces/R3GROUPB", { groups: ["g:1-alias"] });
  await presence.markAgentRemoved("gchat:spaces/R3GROUPC", { groups: ["g:2"] });
  assert.deepEqual((await store.getChannelMeta(a)).archivedGroups, ["g:1", "g:1-alias"]);
  assert.deepEqual(await presence.markAgentPresentInGroup([]), []);
  assert.deepEqual((await presence.markAgentPresentInGroup(["g:1-alias"], { detail: "added" })).sort(), ["gchat:spaces/R3GROUPA", "gchat:spaces/R3GROUPB"]);
  assert.deepEqual([await archived(a), await archived(b), await archived(c)], [false, false, true]);
  assert.equal((await store.getChannelMeta(a)).archivedGroups ?? null, null);
});

// ── A message as proof of presence ──────────────────────────────────────────────────────────────
test("an addressed message opens no write when the conversation is not archived", async (t) => {
  const slug = await conversation("teams:19:r3-quiet@thread.tacv2", "msteams");
  const exec = t.mock.method(getDb(), "exec");
  assert.equal(await presence.markAgentPresent("teams:19:r3-quiet@thread.tacv2", { detail: "message" }), false);
  assert.equal(exec.mock.calls.filter((call: { arguments: unknown[] }) => /BEGIN/i.test(String(call.arguments[0]))).length, 0, "read first: no write transaction for a conversation that is served");
  exec.mock.restore();
  // Archived for another reason: still nothing to restore, still no write.
  await store.patchChannelMeta(slug, { archived: true, archivedAt: new Date().toISOString(), archivedReason: "operator" });
  assert.equal(await presence.markAgentPresent("teams:19:r3-quiet@thread.tacv2", { detail: "message" }), false);
  assert.equal(await archived(slug), true);
});

test("only a message the chat system delivered after the removal restores the conversation", async (t) => {
  const runs: Row[] = [];
  const connector: any = { platform: "msteams", ready: () => true, post: async (payload: Row) => ({ conversationId: payload.conversationId, messageId: "reply" }), edit: async () => {},
    postCard: async () => ({ messageId: "card" }), updateCard: async () => {}, openDm: async () => "" };
  registerTransport("msteams", { getConnector: () => connector });
  t.after(() => unregisterTransport("msteams"));
  await store.setUser("29:r3-member", { name: "Member", approved: true });
  const id = "teams:19:r3-replay@thread.tacv2";
  const slug = await conversation(id, "msteams");
  const ingest = createIngest({ connector, log: console, run: async (turn: Row) => { runs.push(turn); return { engine: "claude", content: "ANSWER" }; } });
  const message = (messageId: string, more: Row = {}) => ({ ...makeInbound({ platform: "msteams", conversationId: id.slice(6), conversationName: "Replay", kind: "channel", threadKey: "1000", messageId,
    userId: "29:r3-member", userName: "Member", text: "hello", mentionsBot: true, ...more }) });
  await presence.markAgentRemoved(id, { detail: "bot-removed" });
  const removedAt = Date.parse((await store.getChannelMeta(slug)).archivedAt);

  // Accepted before the removal, replayed from the durable inbox after it: proves nothing.
  await assert.rejects(ingest(message("r1", { sentAt: new Date(removedAt - 60_000).toISOString() })), /archived because the bot was removed/);
  assert.equal(await archived(slug), true, "a message from before the removal does not un-archive");
  // The daemon's own fork turn carries a person's old request: not a delivery either.
  await ingest(message("r2", { sentAt: new Date(removedAt + 60_000).toISOString() }), { fork: { sourceSessionId: "s" } }).catch(() => {});
  assert.equal(await archived(slug), true, "a daemon-made fork turn does not un-archive");
  assert.equal(runs.length, 0);
  // Delivered after the removal: the agent is there.
  await ingest(message("r3", { sentAt: new Date(removedAt + 60_000).toISOString() }));
  assert.equal(await archived(slug), false);
  assert.equal(runs.length, 1);
  // A transport that gives no time is believed, as before.
  await presence.markAgentRemoved(id, { detail: "bot-removed" });
  await ingest(message("r4"));
  assert.equal(await archived(slug), false);
});

test("each transport hands the message's own time to the gateway", () => {
  assert.equal(makeInbound({ platform: "msteams", conversationId: "19:x@thread.tacv2", sentAt: "2026-12-05T10:00:00Z" }).sentAt, "2026-12-05T10:00:00.000Z");
  assert.equal(makeInbound({ platform: "msteams", conversationId: "19:x@thread.tacv2", sentAt: "yesterday" }).sentAt, "");
  assert.equal(makeInbound({ platform: "msteams", conversationId: "19:x@thread.tacv2" }).sentAt, "");
  const teams = normalizeActivity({ type: "message", id: "1", timestamp: "2026-12-05T11:00:00.000Z", text: "hi", from: { id: "29:u" }, conversation: { id: "19:x@thread.tacv2", conversationType: "channel" } }, { botId: BOT });
  assert.equal(teams.sentAt, "2026-12-05T11:00:00.000Z");
  const chat = normalizeMessage({ message: { name: "spaces/A/messages/1", text: "hi", createTime: "2026-12-05T12:00:00Z", sender: { email: "a@example.com" } }, space: { name: "spaces/A", displayName: "A", spaceType: "SPACE" } });
  assert.equal(chat.sentAt, "2026-12-05T12:00:00.000Z");
});
