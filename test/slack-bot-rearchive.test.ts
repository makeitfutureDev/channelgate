// BOT-ARCHIVE-01 (QA, Codex leg): the bot removed, re-invited and removed AGAIN within a couple
// of minutes. Every departure must archive the conversation and refuse configuration writes, the
// second one as much as the first, whether Slack tells the app (group_left / channel_left) or the
// membership sweep finds it gone.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { register } = await import("../src/slack/handlers/membership.ts");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta, patchChannelMeta, listChannels } = await import("../src/config/store.js");
const { assertChannelNotArchived } = await import("../src/gateway/folders.js");
const { createBotMembershipRecovery } = await import("../src/slack/bot-membership.js");

type Json = Record<string, any>;
type Handler = (args: { event: Json; client: Json }) => Promise<void> | void;
const BOT = "U_BOT_REARCHIVE";

function registered(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const app = { event: (name: string, handler: Handler) => { handlers.set(name, handler); } };
  (register as unknown as (app: unknown, deps: Json) => void)(app, { botUserId: BOT, teamId: "T_REARCHIVE", channelTypeOf: () => undefined });
  return handlers;
}

// A Slack workspace with one private conversation the bot can be removed from and invited back to.
function workspace(id: string) {
  let member = true;
  const client = {
    users: { conversations: async () => ({ ok: true, channels: member ? [{ id }] : [], response_metadata: { next_cursor: "" } }) },
    conversations: {
      info: async () => ({ ok: true, channel: { id, name: id.toLowerCase(), is_private: true, is_group: true } }),
      members: async () => ({ ok: true, members: member ? [BOT] : [], response_metadata: { next_cursor: "" } }),
      history: async () => ({ ok: true, messages: [] }),
    },
    chat: { postMessage: async () => ({ ok: true }) },
  };
  return { client, setMember: (next: boolean) => { member = next; } };
}

async function conversation(id: string): Promise<string> {
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: "group", isDM: false });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, type: "group", isDM: false }), botMembership: "member", instructions: "kept" });
  return entry.slug;
}

async function refusesWrites(slug: string, label: string) {
  await assert.rejects(() => (assertChannelNotArchived as (slug: string) => Promise<void>)(slug), (error: Json) => {
    assert.equal(error.code, "channel_archived", label);
    assert.equal(error.status, 409, label);
    return true;
  });
}

test("removed, re-invited and removed again a minute later: the second removal archives too", async () => {
  const id = "G_REARCHIVE_EVENTS";
  const slug = await conversation(id);
  const slack = workspace(id);
  const handlers = registered();
  // Real Slack event times, seconds apart, in the order the tester caused them.
  const left = (ts: string) => handlers.get("group_left")!({ event: { type: "group_left", channel: id, actor_id: "U_ADMIN", event_ts: ts }, client: slack.client });
  const joined = (ts: string) => handlers.get("member_joined_channel")!({ event: { type: "member_joined_channel", user: BOT, channel: id, channel_type: "G", event_ts: ts }, client: slack.client });

  slack.setMember(false);
  await left("1796681880.000100");
  let meta = (await getChannelMeta(slug)) as Json;
  assert.equal(meta.archived, true, "first removal archives");
  await refusesWrites(slug, "first removal");

  slack.setMember(true);
  await joined("1796681928.000200");
  meta = (await getChannelMeta(slug)) as Json;
  assert.equal(meta.archived, false, "re-invitation restores");
  assert.equal(meta.botMembership, "member");
  await (assertChannelNotArchived as (slug: string) => Promise<void>)(slug);

  slack.setMember(false);
  await left("1796681954.000300");
  meta = (await getChannelMeta(slug)) as Json;
  assert.equal(meta.archived, true, "second removal archives again");
  assert.equal(meta.botMembership, "absent");
  assert.equal(meta.botMembershipEventTs, "1796681954.000300");
  assert.equal(meta.instructions, "kept");
  await refusesWrites(slug, "second removal");

  slack.setMember(true);
  await joined("1796682053.000400");
  meta = (await getChannelMeta(slug)) as Json;
  assert.equal(meta.archived, false, "the second re-invitation restores again");
});

test("with no departure event delivered, the next sweep archives a second removal as it did the first", async (t) => {
  const id = "G_REARCHIVE_SWEEP";
  const slug = await conversation(id);
  const slack = workspace(id);
  const handlers = registered();
  const recovery = (createBotMembershipRecovery as unknown as (options: Json) => Json)({
    slack: { getClient: () => slack.client, snapshot: () => ({ connected: true }) },
    channels: async () => (await listChannels()).filter((row: Json) => row.channelId === id),
    patch: patchChannelMeta, log: () => {}, intervalMs: 60 * 60_000,
  });
  t.after(() => recovery.stop());
  await recovery.reconcile();

  slack.setMember(false);
  await recovery.reconcile();
  assert.equal(((await getChannelMeta(slug)) as Json).archived, true, "the sweep archives the first removal");
  await refusesWrites(slug, "first removal (sweep)");

  slack.setMember(true);
  await handlers.get("member_joined_channel")!({ event: { type: "member_joined_channel", user: BOT, channel: id, channel_type: "G", event_ts: "1796681928.000200" }, client: slack.client });
  assert.equal(((await getChannelMeta(slug)) as Json).archived, false, "re-invitation restores");

  slack.setMember(false);
  await recovery.reconcile();
  assert.equal(((await getChannelMeta(slug)) as Json).archived, true, "the sweep archives the second removal");
  await refusesWrites(slug, "second removal (sweep)");
});
