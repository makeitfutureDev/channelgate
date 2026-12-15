// The five-minute Slack membership sweep records the same audit events as Slack's own lifecycle
// and membership events. An install whose Slack app is not subscribed to the lifecycle events
// learns of an archive, an unarchive or the bot's removal only from the sweep; it used to patch the
// record without any audit row, so the channel was archived and restored with no trace in the
// events table. A transition writes one event, a confirmed state writes none, and a transition the
// event path already recorded is not recorded a second time.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const store = await import("../src/config/store.js") as unknown as Record<string, (...args: any[]) => any>;
const { getDb } = await import("../src/db/index.js");
const { createBotMembershipRecovery } = await import("../src/slack/bot-membership.js") as unknown as { createBotMembershipRecovery: (options: any) => any };
const { handleBotJoinedChannel, handleMemberLeftChannel } = await import("../src/slack/members.js") as unknown as Record<string, (...args: any[]) => any>;
const { markConversationClosed } = await import("../src/gateway/conversation-presence.ts");

const events = (channel: string) => getDb().prepare("SELECT event, data FROM events WHERE channel = ? AND event IN ('conversation_archived', 'conversation_restored') ORDER BY id").all(channel)
  .map((row: any) => ({ event: row.event, ...JSON.parse(row.data || "{}") })) as any[];
const shape = (rows: any[]) => rows.map(({ event, reason, detail, platform }) => ({ event, reason: reason ?? null, detail: detail ?? null, platform: platform ?? null }));

async function conversation(channelId: string, more: Record<string, unknown> = {}) {
  const entry = await store.upsertChannelEntry(channelId, { name: `#${channelId.toLowerCase()}`, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId, type: "channel", isDM: false, name: `#${channelId.toLowerCase()}`, botMembership: "member", ...more });
  return entry.slug as string;
}

// The sweep over the real store, listing exactly the conversations given (id → archived in Slack).
function sweep(t: any, listing: () => Record<string, boolean>) {
  const archived: string[] = [];
  const recovery = createBotMembershipRecovery({
    slack: {
      getClient: () => ({ users: { conversations: async () => ({ ok: true, channels: Object.entries(listing()).map(([id, isArchived]) => ({ id, name: id.toLowerCase(), is_archived: isArchived })), response_metadata: { next_cursor: "" } }) } }),
      snapshot: () => ({ connected: true }),
    },
    rename: async () => false,
    onArchived: (row: any) => { archived.push(row.channelId); },
    log: () => {},
  });
  t.after(() => recovery.stop());
  return { recovery, archived };
}

test("the sweep audits a channel Slack archived, and its unarchive, once each", async (t) => {
  const id = "CSWEEPCLOSE1";
  const slug = await conversation(id);
  let isArchived = false;
  const { recovery, archived } = sweep(t, () => ({ [id]: isArchived }));
  assert.equal((await recovery.reconcile()).ok, true);
  assert.deepEqual(events(id), [], "a live channel confirmed live writes nothing");

  isArchived = true;
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal((await store.getChannelMeta(slug)).archivedReason, "conversation_archived");
  assert.deepEqual(shape(events(id)), [{ event: "conversation_archived", reason: "conversation_archived", detail: "membership-sweep", platform: "slack" }]);
  assert.deepEqual(archived, [id], "running turns are still stopped once");

  assert.equal((await recovery.reconcile()).ok, true);
  await recovery.invalidate();
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal(events(id).length, 1, "a pass that confirms the archive (pending membership included) writes nothing");
  assert.deepEqual(archived, [id]);

  isArchived = false;
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal((await store.getChannelMeta(slug)).archived, false);
  assert.deepEqual(shape(events(id)).slice(1), [{ event: "conversation_restored", reason: "conversation_archived", detail: "membership-sweep", platform: "slack" }]);
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal(events(id).length, 2, "a confirmed live channel writes nothing");
});

test("the sweep audits the bot's removal and its return, once each", async (t) => {
  const id = "CSWEEPGONE1";
  const slug = await conversation(id);
  let listed = false;
  const { recovery, archived } = sweep(t, (): Record<string, boolean> => listed ? { [id]: false } : {});
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal((await store.getChannelMeta(slug)).archivedReason, "bot_removed");
  assert.deepEqual(shape(events(id)), [{ event: "conversation_archived", reason: "bot_removed", detail: "membership-sweep", platform: "slack" }]);
  // The sweep reads every stored conversation: the earlier tests' channels are absent from this listing.
  assert.deepEqual(archived.filter((channel) => channel === id), [id]);

  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal(events(id).length, 1, "a second identical pass writes nothing");

  listed = true;
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal((await store.getChannelMeta(slug)).archived, false);
  assert.deepEqual(shape(events(id)).slice(1), [{ event: "conversation_restored", reason: null, detail: "membership-sweep", platform: "slack" }]);
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal(events(id).length, 2);
});

test("a transition the event path already recorded is not recorded again by the sweep", async (t) => {
  const closedId = "CSWEEPEVENT1";
  await conversation(closedId);
  assert.equal(await markConversationClosed(closedId, { platform: "slack", detail: "channel_archive" }), true);
  const { recovery } = sweep(t, () => ({ [closedId]: true }));
  await recovery.invalidate();
  assert.equal((await recovery.reconcile()).ok, true);
  assert.deepEqual(shape(events(closedId)), [{ event: "conversation_archived", reason: "conversation_archived", detail: "channel_archive", platform: "slack" }]);
});

test("Slack's own bot membership events record the removal and the return, and the sweep adds none", async (t) => {
  const id = "CSWEEPMEMBER1";
  const slug = await conversation(id);
  const left = await handleMemberLeftChannel({ type: "channel_left", channel: id, user: "UBOT", event_ts: "1800000000.000100" },
    { botUserId: "UBOT", getChannelEntry: store.getChannelEntry, patchChannelMeta: store.patchChannelMeta, ensureChannelFolder: async () => {} });
  assert.equal(left, true);
  assert.deepEqual(shape(events(id)), [{ event: "conversation_archived", reason: "bot_removed", detail: "channel_left", platform: "slack" }]);
  const { recovery } = sweep(t, () => ({}));
  assert.equal((await recovery.reconcile()).ok, true);
  assert.equal(events(id).length, 1, "the sweep confirms the removal without a second event");

  const joined = await handleBotJoinedChannel({ type: "member_joined_channel", channel: id, user: "UBOT", event_ts: "1800000000.000200" }, {
    patchChannelMeta: store.patchChannelMeta,
    initialize: async () => ({ entry: await store.getChannelEntry(id), initialMeta: {} }),
    provision: async () => {},
  });
  assert.ok(joined);
  assert.equal((await store.getChannelMeta(slug)).archived, false);
  assert.deepEqual(shape(events(id)).slice(1), [{ event: "conversation_restored", reason: null, detail: "member_joined_channel", platform: "slack" }]);
});
