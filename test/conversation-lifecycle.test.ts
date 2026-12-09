// CONV-LIFECYCLE-01: a conversation the chat system renamed, archived, unarchived or deleted while
// the agent stayed in it. Before this, a Slack channel archived and replaced by a new private one
// of the same name kept its old name and looked live in the dashboard, so an admin configured the
// archived one and the live channel never received the change.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const presence = await import("../src/gateway/conversation-presence.ts");
const { renameConversation } = await import("../src/gateway/conversation-name.ts");
const lifecycle = await import("../src/slack/handlers/conversation-lifecycle.ts");
const { createBotMembershipRecovery } = await import("../src/slack/bot-membership.js");
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { assertChannelNotArchived } = await import("../src/gateway/folders.js");
const store = await import("../src/config/store.js");
const model = await import("../ui/admin-pages/channels/model.ts");

type Json = Record<string, any>;
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, getChannelEntry, defaultChannelMeta } = store as unknown as Record<string, (...args: any[]) => Promise<any>> & { defaultChannelMeta: (input: Json) => Json };

async function conversation(id: string, name: string, extra: Json = {}): Promise<string> {
  const entry = await upsertChannelEntry(id, { name, type: "group", isDM: false, platform: "slack" });
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: id, name, isDM: false }), type: "group", platform: "slack", botMembership: "member", instructions: "kept", ...extra });
  return entry.slug;
}

function registered(): Map<string, (args: { event: Json }) => Promise<void>> {
  const handlers = new Map();
  (lifecycle.register as unknown as (app: unknown) => void)({ event: (name: string, handler: unknown) => { handlers.set(name, handler); } });
  return handlers;
}

test("the manifest subscribes to every lifecycle event and the app registers each one", () => {
  const manifest = JSON.parse(readFileSync(new URL("../slack-app-manifest.json", import.meta.url), "utf8")) as Json;
  const subscribed: string[] = manifest.settings.event_subscriptions.bot_events;
  const scopes: string[] = manifest.oauth_config.scopes.bot;
  assert.deepEqual([...lifecycle.CONVERSATION_LIFECYCLE_EVENTS], [
    "channel_rename", "group_rename", "channel_archive", "group_archive", "channel_deleted", "group_deleted", "channel_unarchive", "group_unarchive",
  ]);
  for (const name of lifecycle.CONVERSATION_LIFECYCLE_EVENTS) assert.ok(subscribed.includes(name), `${name} is a bot event of the manifest`);
  assert.ok(scopes.includes("channels:read") && scopes.includes("groups:read"), "no new scope is needed");
  const handlers = registered();
  for (const name of lifecycle.CONVERSATION_LIFECYCLE_EVENTS) assert.equal(typeof handlers.get(name), "function", name);
});

test("an archive event archives the conversation for the chat system's reason and keeps the agent a member", async () => {
  const slug = await conversation("G_LC_ARCHIVE", "#lc-archive");
  await registered().get("group_archive")!({ event: { type: "group_archive", channel: "G_LC_ARCHIVE", event_ts: "1700000300.000100" } });
  const meta = await getChannelMeta(slug) as Json;
  assert.equal(meta.archived, true);
  assert.equal(meta.archivedReason, presence.CONVERSATION_CLOSED_REASON);
  assert.equal(meta.botMembership, "member", "the bot is still a member of an archived Slack channel");
  assert.equal(meta.archivedAt, new Date(1700000300000).toISOString().replace(/\.\d+Z$/, ".000Z"));
  assert.equal(meta.instructions, "kept");
  // Work and configuration are refused, in words that name the chat system, not a removed bot.
  assert.throws(() => resolveRuntime(slug, meta), (error: Json) => error.code === "channel_archived" && /archived or deleted in its chat system/.test(error.message) && !/Re-invite/.test(error.message));
  await assert.rejects(assertChannelNotArchived(slug, meta), (error: Json) => error.code === "channel_archived" && /Unarchive it there to resume configuration updates/.test(error.message));
});

test("unarchiving restores only a conversation the chat system closed", async () => {
  const closed = await conversation("C_LC_REOPEN", "#lc-reopen");
  await registered().get("channel_archive")!({ event: { channel: "C_LC_REOPEN" } });
  // A message-presence signal never undoes the chat system's archive.
  assert.equal(await presence.markAgentPresent("C_LC_REOPEN", { detail: "message" }), false);
  await registered().get("channel_unarchive")!({ event: { channel: "C_LC_REOPEN" } });
  const meta = await getChannelMeta(closed) as Json;
  assert.equal(meta.archived, false);
  assert.equal(meta.archivedReason, null);

  // A conversation archived because the bot was removed stays archived, and a later archive event
  // does not relabel it.
  const removed = await conversation("C_LC_REMOVED", "#lc-removed", presence.agentRemovedPatch({ at: "2026-01-01T00:00:00.000Z" }));
  assert.equal(await lifecycle.onClosed("channel_archive", { channel: "C_LC_REMOVED" }), false);
  assert.equal(await lifecycle.onReopened("channel_unarchive", { channel: "C_LC_REMOVED" }), false);
  const kept = await getChannelMeta(removed) as Json;
  assert.equal(kept.archived, true);
  assert.equal(kept.archivedReason, presence.AGENT_REMOVED_REASON);
});

test("a delete event archives like an archive event; an unknown conversation is never registered", async () => {
  const slug = await conversation("G_LC_DELETED", "#lc-deleted");
  await registered().get("group_deleted")!({ event: { channel: "G_LC_DELETED" } });
  assert.equal((await getChannelMeta(slug) as Json).archivedReason, presence.CONVERSATION_CLOSED_REASON);
  assert.equal(await lifecycle.onClosed("channel_deleted", { channel: "C_LC_NEVER_SEEN" }), false);
  assert.equal(await getChannelEntry("C_LC_NEVER_SEEN"), null);
});

test("a rename event renames the registration and the stored meta, never the slug", async () => {
  const slug = await conversation("G_LC_RENAME", "#ns-demo-lc");
  await registered().get("group_rename")!({ event: { channel: { id: "G_LC_RENAME", name: "ns-demo-lc-old-public", created: 1 } } });
  const entry = await getChannelEntry("G_LC_RENAME") as Json;
  assert.equal(entry.slug, slug);
  assert.equal(entry.name, "#ns-demo-lc-old-public");
  assert.equal((await getChannelMeta(slug) as Json).name, "#ns-demo-lc-old-public");
  // The same name again, an empty name or an unknown conversation changes nothing.
  assert.equal(await lifecycle.onRenamed({ channel: { id: "G_LC_RENAME", name: "ns-demo-lc-old-public" } }), false);
  assert.equal(await lifecycle.onRenamed({ channel: { id: "G_LC_RENAME", name: " " } }), false);
  assert.equal(await renameConversation("C_LC_UNKNOWN", "#whatever"), false);
});

test("the membership sweep closes, reopens and renames from the listing it already reads", async (t) => {
  const rows = new Map<string, Json>([
    ["s-cfo-old", { channelId: "C_SW_OLD", name: "#ns-demo-sw", type: "channel", botMembership: "member", archived: false }],
    ["s-cfo", { channelId: "G_SW_NEW", name: "#ns-demo-sw", type: "group", botMembership: "member", archived: false }],
    ["s-back", { channelId: "C_SW_BACK", name: "#back", type: "channel", botMembership: "member", ...presence.conversationClosedPatch({ at: "2026-01-01T00:00:00.000Z" }) }],
  ]);
  let listing = [
    { id: "C_SW_OLD", name: "ns-demo-sw-old-public", is_archived: true },
    { id: "G_SW_NEW", name: "ns-demo-sw", is_archived: false },
    { id: "C_SW_BACK", name: "back", is_archived: false },
  ];
  const renames: [string, string][] = [];
  const archived: string[] = [];
  const recovery = createBotMembershipRecovery({
    slack: { getClient: () => ({ users: { conversations: async () => ({ ok: true, channels: listing, response_metadata: { next_cursor: "" } }) } }), snapshot: () => ({ connected: true }) },
    channels: async () => [...rows].map(([slug, meta]) => ({ slug, channelId: meta.channelId, name: meta.name, meta: structuredClone(meta) })),
    patch: async (slug: string, change: (current: Json) => Json | null) => {
      const partial = change(structuredClone(rows.get(slug)!));
      if (!partial) return null;
      rows.set(slug, { ...rows.get(slug), ...partial });
      return structuredClone(rows.get(slug));
    },
    rename: async (id: string, name: string) => { renames.push([id, name]); return true; },
    onArchived: (row: Json) => archived.push(row.channelId),
    log: () => {},
  } as Json);
  t.after(() => recovery.stop());

  const result = await recovery.reconcile() as Json;
  assert.equal(result.ok, true);
  assert.equal(rows.get("s-cfo-old")!.archived, true);
  assert.equal(rows.get("s-cfo-old")!.archivedReason, presence.CONVERSATION_CLOSED_REASON);
  assert.equal(rows.get("s-cfo-old")!.botMembership, "member");
  assert.deepEqual(archived, ["C_SW_OLD"], "a newly closed channel stops its running turns");
  assert.equal(rows.get("s-cfo")!.archived, false, "the live channel of the same name is untouched");
  assert.equal(rows.get("s-back")!.archived, false, "an unarchived channel is restored");
  assert.deepEqual(renames, [["C_SW_OLD", "#ns-demo-sw-old-public"]]);
  assert.deepEqual(result.closed, ["s-cfo-old"]);
  assert.deepEqual(result.restored, ["s-back"]);

  // A second sweep over the same listing writes nothing and stops nothing again.
  const before = structuredClone([...rows]);
  listing = listing.map((channel) => channel.id === "C_SW_OLD" ? { ...channel, name: "ns-demo-sw" } : channel);
  renames.length = 0;
  await recovery.reconcile();
  assert.deepEqual([...rows], before);
  assert.deepEqual(archived, ["C_SW_OLD"]);
});

test("the dashboard tells same-named channels apart and words the archive reason", () => {
  const nameOf = (row: Json) => String(row.name);
  const rows = [
    { channelId: "C0CPY9JS5C2", name: "#ns-demo-cfo", type: "channel", meta: { archived: true, archivedReason: "conversation_archived" } },
    { channelId: "C0CPWGDDPV4", name: "#ns-demo-cfo", type: "group", meta: { archived: false } },
    { channelId: "C_OTHER", name: "#other", type: "channel", meta: {} },
  ];
  const shared = model.sharedChannelNames(rows, nameOf);
  assert.deepEqual([...shared], ["#ns-demo-cfo"]);
  assert.equal(model.channelSubLabel(rows[1], "Worker", shared.has("#ns-demo-cfo")), "Worker · private · C0CPWGDDPV4");
  assert.equal(model.channelSubLabel(rows[0], "Archived in chat", true), "Archived in chat · public · C0CPY9JS5C2");
  assert.equal(model.channelSubLabel(rows[2], "Worker", shared.has("#other")), "Worker");
  // The live one is listed first; the id finds a channel too.
  assert.deepEqual(model.channelsShown(rows, "", () => true, nameOf).map((row) => row.channelId), ["C0CPWGDDPV4", "C0CPY9JS5C2", "C_OTHER"]);
  assert.deepEqual(model.channelsShown(rows, "c0cpwgddpv4", () => true, nameOf).map((row) => row.channelId), ["C0CPWGDDPV4"]);
  assert.match(model.archivedNote(rows[0].meta), /chat system — unarchive it there/);
  assert.match(model.archivedNote({ archived: true, archivedReason: "bot_removed" }), /re-invite the bot/);
  assert.equal(model.archivedNote({ archived: false }), "");
});
