// BOT-ARCHIVE-01 (QA qa073): Slack tells an app that it was removed from a conversation with
// channel_left (public) or group_left (private), not with member_left_channel, which goes to the
// conversation's members. Before these two were handled a removal was only noticed by the
// membership sweep, up to five minutes later, and the conversation took writes and runs meanwhile.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { register, BOT_LEFT_EVENTS, botLeft } = await import("../src/slack/handlers/membership.ts");
const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");

type Json = Record<string, any>;
type Handler = (args: { event: Json; client: Json }) => Promise<void> | void;
const BOT = "U_BOT_LEFT";

function registered(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const app = { event: (name: string, handler: Handler) => { handlers.set(name, handler); } };
  (register as unknown as (app: unknown, deps: Json) => void)(app, { botUserId: BOT, teamId: "T_LEFT", channelTypeOf: () => undefined });
  return handlers;
}
async function conversation(id: string): Promise<string> {
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(id, { name: id.toLowerCase(), type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId: id, name: entry.name, isDM: false }), botMembership: "member", instructions: "kept" });
  return entry.slug;
}

test("the manifest subscribes to both events and the app registers a handler for each", () => {
  const manifest = JSON.parse(readFileSync(new URL("../slack-app-manifest.json", import.meta.url), "utf8")) as Json;
  const subscribed: string[] = manifest.settings.event_subscriptions.bot_events;
  const scopes: string[] = manifest.oauth_config.scopes.bot;
  assert.deepEqual([...BOT_LEFT_EVENTS], ["channel_left", "group_left"]);
  for (const name of BOT_LEFT_EVENTS) assert.ok(subscribed.includes(name), `${name} is a bot event of the manifest`);
  assert.ok(scopes.includes("channels:read") && scopes.includes("groups:read"), "the scopes the two events need are already the bot's");
  const handlers = registered();
  for (const name of [...BOT_LEFT_EVENTS, "member_left_channel"]) assert.equal(typeof handlers.get(name), "function", name);
});

test("a 'you left' event is the bot's own departure from the conversation it names", () => {
  const args = botLeft({ event: { channel: "G_ANY", event_ts: "1700000100.000100", actor_id: "U_ADMIN" } }, BOT) as unknown as { event: Json };
  assert.deepEqual(args.event, { channel: "G_ANY", event_ts: "1700000100.000100", actor_id: "U_ADMIN", user: BOT });
});

for (const [name, id] of [["group_left", "G_LEFT_PRIVATE"], ["channel_left", "C_LEFT_PUBLIC"]] as const) {
  test(`${name} archives the conversation at once and keeps its record`, async () => {
    const slug = await conversation(id);
    await registered().get(name)!({ event: { type: name, channel: id, event_ts: "1700000200.000100" }, client: {} });
    const meta = (await getChannelMeta(slug)) as Json;
    assert.equal(meta.archived, true);
    assert.equal(meta.botMembership, "absent");
    assert.equal(meta.botMembershipEventTs, "1700000200.000100");
    assert.equal(meta.instructions, "kept", "the conversation's own settings are preserved");
    assert.ok(meta.archivedAt && meta.archivedReason);
  });
}

test("the same departure told twice (member_left_channel and group_left) is applied once", async () => {
  const slug = await conversation("G_LEFT_TWICE");
  const handlers = registered();
  await handlers.get("member_left_channel")!({ event: { type: "member_left_channel", user: BOT, channel: "G_LEFT_TWICE", event_ts: "1700000300.000100" }, client: {} });
  const first = (await getChannelMeta(slug)) as Json;
  await handlers.get("group_left")!({ event: { type: "group_left", channel: "G_LEFT_TWICE", event_ts: "1700000300.000100" }, client: {} });
  const second = (await getChannelMeta(slug)) as Json;
  assert.equal(first.archived, true);
  assert.equal(second.archivedAt, first.archivedAt, "the second telling changes nothing");
});

test("a 'you left' event for a conversation the gateway does not know is ignored", async () => {
  await registered().get("group_left")!({ event: { type: "group_left", channel: "G_LEFT_UNKNOWN", event_ts: "1700000400.000100" }, client: {} });
});
