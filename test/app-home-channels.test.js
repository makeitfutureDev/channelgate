// M3 (remainder): the App Home channel list. Authorization decides who may USE a channel, but a
// PRIVATE channel's name is itself confidential — it must appear only to actual Slack members
// (and the header count comes from this same filtered list). Failures fail closed, and membership
// lookups are briefly cached so one Home open doesn't re-page conversations.members per channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const { homeVisibleChannels } = await import("../src/slack/app.js");
const { upsertChannelEntry, getChannelEntry } = await import("../src/config/store.js");
const { resolveConversation } = await import("../src/slack/message-pipeline.js");

// Fake Slack client backed by a channelId -> members map; counts API calls for the cache test.
// `publicIds` are the public channels the app's own listing (users.conversations) reports, and
// `kinds` what conversations.info says of a channel ("channel" | "group" | "mpim", or absent: fails).
function makeClient(membersByChannel, { publicIds = ["C_PUB", "C_LETTER"], kinds = {}, listingFails = false } = {}) {
  const calls = [];
  const api = [];
  return {
    calls,
    api,
    users: {
      conversations: async (args) => {
        api.push(`users.conversations:${args.types}`);
        if (listingFails) throw new Error("ratelimited");
        return { channels: publicIds.map((id) => ({ id })), response_metadata: {} };
      },
    },
    conversations: {
      members: async ({ channel }) => {
        calls.push(channel);
        api.push(`conversations.members:${channel}`);
        const members = membersByChannel[channel];
        if (!members) throw new Error("channel_not_found");
        return { members, response_metadata: {} };
      },
      info: async ({ channel }) => {
        api.push(`conversations.info:${channel}`);
        const kind = kinds[channel];
        if (!kind) throw new Error("channel_not_found");
        return { channel: { id: channel, is_private: kind !== "channel", is_mpim: kind === "mpim" } };
      },
    },
  };
}

// `type` carries whichever spelling the event that registered the channel used: message events say
// channel/group/mpim, member_joined_channel says C/G.
const channels = [
  { channelId: "C_PUB", name: "general", type: "channel", meta: {} },
  { channelId: "G_PRIV_IN", name: "secret-in", type: "group", meta: {} },
  { channelId: "G_PRIV_OUT", name: "secret-out", type: "group", meta: {} },
  { channelId: "G_MPIM", name: "mpdm-trio", type: "mpim", meta: {} },
];

test("private channels appear only to their actual members; public ones need no lookup", async () => {
  const client = makeClient({
    G_PRIV_IN: ["U1", "U2"],
    G_PRIV_OUT: ["U2"],
    G_MPIM: ["U1", "U3"],
  });
  const visible = await homeVisibleChannels(client, channels, "U1", { cache: new Map() });
  assert.deepEqual(visible.map((c) => c.name), ["general", "secret-in", "mpdm-trio"]);
  assert.ok(!client.calls.includes("C_PUB"), "public channels skip the membership call");
});

test("the letter channel_type spelling (C/G) is honoured, and an unknown type fails closed", async () => {
  const letters = [
    { channelId: "C_LETTER", name: "public-letter", type: "C", meta: {} },
    { channelId: "G_LETTER", name: "private-letter", type: "G", meta: {} },
    { channelId: "X_LEGACY", name: "legacy-unknown", type: "", meta: {} },
  ];
  const client = makeClient({ G_LETTER: ["U2"], X_LEGACY: ["U2"] });
  const visible = await homeVisibleChannels(client, letters, "U1", { cache: new Map() });
  assert.deepEqual(visible.map((c) => c.name), ["public-letter"]);
  assert.ok(!client.calls.includes("C_LETTER"), "the letter spelling for public skips the lookup");
});

test("a failed membership lookup fails closed (the private name is not leaked)", async () => {
  const client = makeClient({ G_PRIV_IN: ["U1"] }); // the others throw channel_not_found
  const visible = await homeVisibleChannels(client, channels, "U1", { cache: new Map() });
  assert.deepEqual(visible.map((c) => c.name), ["general", "secret-in"]);
});

test("membership is cached within the TTL and refetched after it expires", async () => {
  const client = makeClient({ G_PRIV_IN: ["U1"], G_PRIV_OUT: [], G_MPIM: [] });
  const cache = new Map();
  let clock = 1_000_000;
  const now = () => clock;

  await homeVisibleChannels(client, channels, "U1", { cache, now });
  const coldCalls = client.calls.length;
  await homeVisibleChannels(client, channels, "U1", { cache, now });
  assert.equal(client.calls.length, coldCalls, "second open within the TTL hits the cache");

  clock += 10 * 60 * 1000; // well past the TTL
  await homeVisibleChannels(client, channels, "U1", { cache, now });
  assert.equal(client.calls.length, coldCalls * 2, "stale entries are refetched");
});

test("the visible list drives the header count (filtered, not the full roster)", async () => {
  const client = makeClient({ G_PRIV_IN: ["U9"], G_PRIV_OUT: ["U9"], G_MPIM: ["U9"] });
  const visible = await homeVisibleChannels(client, channels, "U1", { cache: new Map() });
  assert.equal(visible.length, 1, "a non-member sees only the public channel");
  assert.equal(channels.length, 4, "…even though the gateway manages more");
});

// ── The stored `type` is what the filter above reads, so it is a security value ──────────────
// A synthetic event (a /model slash command, a 🤖 reaction, an App Home open) is built by the
// gateway and carries no real channel_type. The old code guessed "channel" for anything whose id
// doesn't start with "D", and upsertChannelEntry then OVERWROTE the stored "group" with it — one
// slash command in a private channel relabelled it public and its name started appearing in the
// App Home of every authorized non-member.

test("a synthetic re-registration cannot downgrade a stored private type to public", async () => {
  const id = "G_TYPE_KEEP";
  await upsertChannelEntry(id, { name: "#secret", type: "group", isDM: false });
  assert.equal((await getChannelEntry(id)).type, "group");

  // What a slash command / reaction path used to pass in.
  await upsertChannelEntry(id, { name: "#secret", type: "channel", isDM: false });
  assert.equal((await getChannelEntry(id)).type, "group", "the known private type survives");
  assert.equal(PUBLIC_FILTER(await getChannelEntry(id)), false, "so it is still treated as private");
});

test("an unknown type is stored as unknown, never manufactured into the public value", async () => {
  const id = "C_TYPE_UNKNOWN";
  await upsertChannelEntry(id, { name: "#mystery", isDM: false });
  assert.equal((await getChannelEntry(id)).type, "", "no guess is invented");
  assert.equal(PUBLIC_FILTER(await getChannelEntry(id)), false, "unknown fails closed to private");

  // A later REAL message event is what finally establishes the kind.
  await upsertChannelEntry(id, { name: "#mystery", type: "channel", isDM: false });
  assert.equal((await getChannelEntry(id)).type, "channel");
});

// Mirrors PUBLIC_CHANNEL_TYPES in src/slack/handlers/home.ts — asserted through homeVisibleChannels below.
function PUBLIC_FILTER(entry) {
  return ["channel", "C"].includes(entry.type);
}

test("resolveConversation reads the real kind from conversations.info when the event has none", async () => {
  const client = {
    conversations: {
      info: async ({ channel }) =>
        channel === "G_PRIVATE"
          ? { channel: { name: "secret", is_private: true } }
          : { channel: { name: "general", is_private: false } },
    },
  };
  // No channel_type at all — the synthetic-event case.
  assert.deepEqual(await resolveConversation(client, { channel: "G_PRIVATE" }), {
    name: "#secret",
    type: "group",
    isDM: false,
  });
  assert.deepEqual(await resolveConversation(client, { channel: "C_PUBLIC" }), {
    name: "#general",
    type: "channel",
    isDM: false,
  });
  // Lookup fails and the event says nothing: the kind is unknown, not "channel".
  const blind = { conversations: { info: async () => { throw new Error("channel_not_found"); } } };
  assert.equal((await resolveConversation(blind, { channel: "C_UNKNOWN" })).type, "");
});

test("the membership probe stops at the display limit instead of paging every private channel", async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ channelId: `G_${i}`, name: `p${i}`, type: "group", meta: {} }));
  const client = makeClient(Object.fromEntries(many.map((c) => [c.channelId, ["U1"]])));

  const visible = await homeVisibleChannels(client, many, "U1", { cache: new Map(), limit: 26 });

  assert.equal(visible.length, 26, "one past the 25 rendered lines — enough to label the count 25+");
  assert.equal(client.calls.length, 26, "and exactly that many conversations.members calls, not 40");
});

// ── A stored public type is a claim Slack must confirm ──────────────────────────────────────────
// Rows written before the kind was read from Slack (the old "default to channel" registration,
// a synthetic answer or fork event that said "channel") and channels converted to private since
// can carry "channel" for a private conversation. Its name must still reach members only.

test("a private conversation stored as public is hidden from a non-member and shown to a member", async () => {
  const id = "C_MISLABELED_PRIV";
  await upsertChannelEntry(id, { name: "#mislabeled", type: "channel", isDM: false });
  const row = [{ channelId: id, name: "mislabeled", type: "channel", meta: {} }];
  const kinds = { [id]: "group" };

  const outsider = makeClient({ [id]: ["U2"] }, { publicIds: [], kinds });
  assert.deepEqual(await homeVisibleChannels(outsider, row, "U1", { cache: new Map() }), [], "a non-member does not see the name");
  assert.ok(outsider.api.includes(`conversations.info:${id}`), "Slack was asked, not the stored row");

  const member = makeClient({ [id]: ["U1"] }, { publicIds: [], kinds });
  assert.deepEqual((await homeVisibleChannels(member, row, "U1", { cache: new Map() })).map((c) => c.name), ["mislabeled"]);
});

test("the stored type is corrected to the private kind Slack reports, through the store", async () => {
  const id = "C_CONVERTED";
  await upsertChannelEntry(id, { name: "#converted", type: "channel", isDM: false });
  const client = makeClient({ [id]: [] }, { publicIds: [], kinds: { [id]: "group" } });
  await homeVisibleChannels(client, [{ channelId: id, name: "converted", type: "channel", meta: {} }], "U1", { cache: new Map() });
  assert.equal((await getChannelEntry(id)).type, "group", "public → private is written");

  // The letter spelling of a confirmed public channel becomes the message-event spelling.
  const letter = "C_LETTER_FIX";
  await upsertChannelEntry(letter, { name: "#letter" });
  const { getDb } = await import("../src/db/index.js");
  getDb().prepare("UPDATE channels SET data = json_set(data, '$.type', 'C') WHERE channel_id = ?").run(letter);
  const listed = makeClient({}, { publicIds: [letter] });
  await homeVisibleChannels(listed, [{ channelId: letter, name: "letter", type: "C", meta: {} }], "U1", { cache: new Map() });
  assert.equal((await getChannelEntry(letter)).type, "channel");
});

test("a failed privacy lookup hides a row stored as public unless membership is proven", async () => {
  const id = "C_UNREADABLE";
  const row = [{ channelId: id, name: "unreadable", type: "channel", meta: {} }];
  const blind = makeClient({}, { publicIds: [], listingFails: true }); // info and members both fail
  assert.deepEqual(await homeVisibleChannels(blind, row, "U1", { cache: new Map() }), []);
  const unlisted = makeClient({}, { publicIds: [] }); // listing ok, info fails, members fail
  assert.deepEqual(await homeVisibleChannels(unlisted, row, "U1", { cache: new Map() }), []);
});

test("a page of 25 real public channels costs one listing call and no per-row lookups", async () => {
  const page = Array.from({ length: 25 }, (_, i) => ({ channelId: `C_PAGE_${i}`, name: `pub${i}`, type: "channel", meta: {} }));
  const client = makeClient({}, { publicIds: page.map((c) => c.channelId) });
  const visible = await homeVisibleChannels(client, page, "U1", { cache: new Map(), limit: 26 });
  assert.equal(visible.length, 25);
  assert.deepEqual(client.api, ["users.conversations:public_channel"], "one paged listing, no conversations.info or members");
  await homeVisibleChannels(client, page, "U1", { cache: new Map(), limit: 26 });
  assert.equal(client.api.length, 1, "a second open within the TTL asks Slack nothing");
});

test("a stored public channel can move to private but a private one never back to public", async () => {
  const id = "C_ONE_WAY";
  await upsertChannelEntry(id, { name: "#one-way", type: "channel", isDM: false });
  await upsertChannelEntry(id, { type: "group" });
  assert.equal((await getChannelEntry(id)).type, "group");
  await upsertChannelEntry(id, { type: "channel" });
  assert.equal((await getChannelEntry(id)).type, "group");
});
