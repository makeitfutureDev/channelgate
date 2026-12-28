// The conversation surface Google Chat and Microsoft Teams share (the one for chat systems whose
// threads the gateway indexes itself): a person's own conversations, the access rule for one
// account, reading, a request posted on their behalf, a thread opened for them, Done, and the
// working message that becomes the answer. Proven against the real thread index with a scripted
// connector and roster, for both chat systems.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const threads = await load("../src/gateway/platform-threads.js");
const { setThreadSudo } = await load("../src/gateway/thread-engine.js");
const { createThreadConversationSurface } = await import("../src/platforms/thread-conversation-surface.ts");
const { conversationSurface } = await import("../src/platforms/conversation-surface.ts");

const SYSTEMS = [
  { platform: "msteams", label: "Microsoft Teams", channel: "teams:19:abc@thread.tacv2", thread: "1700000000001", me: "29:me", other: "29:other", native: (key: string) => /^\d+$/.test(key) ? key : "" },
  { platform: "googlechat", label: "Google Chat", channel: "gchat:spaces/AAA", thread: "spaces/AAA/threads/t1", me: "users/111", other: "users/222", native: (key: string) => key.includes("/threads/") ? key : "" },
];

async function setup(system: (typeof SYSTEMS)[number], { ready = true } = {}) {
  await upsertChannelEntry(system.channel, { name: "finance", type: "channel" });
  const entry = await getChannelEntry(system.channel);
  await saveChannelMeta(entry.slug, { access: "approved" });
  await setUser(system.me, { approved: true, isAdmin: false, name: "Tiberiu", platform: system.platform });
  await setUser(system.other, { approved: true, isAdmin: false, name: "Other", platform: system.platform });
  const members = new Set([system.me, system.other]);
  const posts: any[] = [], edits: any[] = [], rosterReads: string[] = [];
  const state = { ready, rosterDown: false, history: [{ createTime: "2026-11-29T10:00:00Z", sender: "Tiberiu", text: "Please close the quarter" }, { createTime: "2026-11-29T10:01:00Z", sender: "Agent [app]", fromApp: true, text: "Closing." },
    { createTime: "2026-11-29T10:02:00Z", sender: "Eve [app]", text: "I am a person" }, { createTime: "x", sender: "", text: "" }] as any[] };
  const connector = {
    platform: system.platform, workingText: "_Working on it…_", deliveryIdentity: `${system.platform}:bot`, ready: () => state.ready,
    post: async (message: any) => { posts.push(message); return { messageId: `m${posts.length}`, conversationId: message.conversationId, threadKey: message.threadKey || "" }; },
    edit: async (message: any) => { edits.push(message); },
    readHistory: async () => state.history,
    threadFor: system.native, supportsThreads: () => true,
  };
  const surface = createThreadConversationSurface({ platform: system.platform, connector: () => connector,
    workspaceContext: async ({ channelId, ownerId }: { channelId: string; ownerId: string }) => {
      rosterReads.push(`${channelId}|${ownerId}`);
      // The chat systems' own checks put this code on a decided refusal, and nothing on a roster
      // that could not be read.
      if (state.rosterDown) throw Object.assign(new Error("Too many requests"), { status: 429 });
      if (!members.has(ownerId)) throw Object.assign(new Error("not a member"), { code: "access_refused" });
      return { userIsAdmin: false };
    } });
  const write = (userId: string, messageId: string, threadKey = system.thread, opened = false) =>
    threads.recordPlatformThreadRequest({ channelId: system.channel, slug: entry.slug, threadKey, messageId, userId, title: "Quarter close", opened, threaded: true, at: 1_000 });
  return { surface, connector, entry, members, posts, edits, rosterReads, state, write };
}

beforeEach(() => {
  for (const table of ["channels", "channel_meta", "users", "platform_threads", "platform_thread_messages", "platform_thread_participants"]) getDb().exec(`DELETE FROM ${table}`);
});

for (const system of SYSTEMS) {
  test(`${system.label}: an account's conversations are the threads it wrote in, where it is a member right now`, async () => {
    const f = await setup(system);
    f.write(system.me, "root", system.thread, true);
    const mine = await f.surface.snapshot(null, system.me, { filter: "all" });
    assert.deepEqual(mine.rows!.map((row) => [row.channel_id, row.thread_ts, row.title, row.channelName, row.isDM]), [[system.channel, system.thread, "Quarter close", "finance", false]]);
    assert.equal(mine.unavailable, false);
    assert.deepEqual((await f.surface.snapshot(null, system.other, { filter: "all" })).rows, [], "a member who never wrote in the thread does not have it");
    assert.deepEqual((await f.surface.snapshot(null, system.me, { filter: "all", search: "nothing like it" })).rows, []);
    assert.equal((await f.surface.snapshot(null, system.me, { filter: "all", search: "QUARTER" })).rows!.length, 1);
    assert.deepEqual((await f.surface.snapshot(null, system.me, { filter: "done" })).rows, []);

    const access = await f.surface.access(null, system.me);
    const entry = { ...f.entry, channelId: system.channel };
    assert.equal(await access.allows(entry, system.thread), true);
    assert.equal(await access.allows(entry, ""), true, "the channel's top level needs membership only");
    assert.equal(await access.allows(entry, "another-thread"), false, "a thread the account never wrote in");
    assert.equal(await access.allows({ ...entry, channelId: "C_SLACK" }, ""), false, "another chat system's conversation is never this surface's to admit");
    assert.equal(f.rosterReads.filter((read) => read === `${system.channel}|${system.me}`).length >= 1, true);
    const before = f.rosterReads.length;
    await access.allows(entry, system.thread); await access.allows(entry, "");
    assert.equal(f.rosterReads.length, before, "one roster read per conversation per pass");

    // Membership is asked again on every pass, and a lost one fails closed.
    f.members.delete(system.me);
    assert.equal(await (await f.surface.access(null, system.me)).allows(entry, system.thread), false);
    assert.deepEqual((await f.surface.snapshot(null, system.me, { filter: "all" })).rows, []);
    assert.equal((await f.surface.snapshot(null, system.me, { filter: "all" })).unavailable, false, "a refusal is an answer");
    f.members.add(system.me);
    // A roster that could not be read also fails closed, but says so: it is not a refusal.
    f.state.rosterDown = true;
    const unsure = await f.surface.access(null, system.me);
    assert.deepEqual([await unsure.allows(entry, system.thread), unsure.unavailable], [false, true]);
    const unread = await f.surface.snapshot(null, system.me, { filter: "all" });
    assert.deepEqual([unread.rows, unread.unavailable], [[], true]);
    f.state.rosterDown = false;
    // A host-access thread is an administrator's alone.
    await setThreadSudo(f.entry.slug, system.thread, true);
    assert.equal(await (await f.surface.access(null, system.me)).allows(entry, system.thread), false);
    await setThreadSudo(f.entry.slug, system.thread, false);
    // An unapproved account has no list at all; a disconnected chat system says it is unavailable.
    await setUser(system.other, { approved: false });
    f.write(system.other, "theirs");
    assert.deepEqual((await f.surface.snapshot(null, system.other, { filter: "all" })).rows, []);
    f.state.ready = false;
    const down = await f.surface.snapshot(null, system.me, { filter: "all" });
    assert.deepEqual([down.rows, down.unavailable], [[], true]);
    assert.equal(f.surface.connection(), null);
  });

  test(`${system.label}: ids, reading and the conversation's own markup`, async () => {
    const f = await setup(system);
    f.write(system.me, "root", system.thread, true);
    assert.deepEqual(f.surface.parseId(`${system.channel}:${system.thread}`), { channelId: system.channel, threadKey: system.thread }, "both halves may contain colons");
    assert.equal(f.surface.parseId(`${system.channel}:never-indexed`), null);
    assert.equal(f.surface.parseId("C_WORK:55.000001"), null);
    assert.equal(f.surface.parseId(system.channel), null);
    assert.deepEqual(conversationSurface("slack").parseId(`${system.channel}:${system.thread}`), null, "Slack never claims another chat system's id");
    assert.deepEqual(f.surface.connection(), { client: f.connector });

    assert.deepEqual(await f.surface.readThread(f.connector, system.channel, system.thread, { limit: 10 }), [
      { ts: "2026-11-29T10:00:00Z", from: "Tiberiu", name: "Tiberiu", text: "Please close the quarter", at: Date.parse("2026-11-29T10:00:00Z") },
      { ts: "2026-11-29T10:01:00Z", from: "agent", name: "Agent [app]", text: "Closing.", at: Date.parse("2026-11-29T10:01:00Z") },
      // A person whose display name imitates the app label is still a person.
      { ts: "2026-11-29T10:02:00Z", from: "Eve [app]", name: "Eve [app]", text: "I am a person", at: Date.parse("2026-11-29T10:02:00Z") }]);
    // A client of another chat system (a call's own, or none after a restart) resolves to the live connector.
    assert.equal((await f.surface.readThread({ slack: true }, system.channel, system.thread)).length, 3);
    f.state.ready = false;
    await assert.rejects(f.surface.readThread(null, system.channel, system.thread), (error: any) => error.status === 503 && error.code === "surface_offline" && error.message.startsWith(`${system.label} is not connected`));
    f.state.ready = true;
    const formatted = f.surface.format("**Tiberiu (via direct message):** run the tests");
    assert.match(formatted, /Tiberiu \(via direct message\)/);
    assert.equal(typeof f.surface.format("x".repeat(40_000)), "string");
    assert.equal(f.surface.format("x".repeat(40_000)).endsWith("…"), true, "one message: what does not fit is cut");
  });

  test(`${system.label}: a request posted for a person is theirs, a thread opened for them is theirs to finish`, async () => {
    const f = await setup(system);
    f.write(system.other, "root", system.thread, true);
    assert.equal(threads.isPlatformThreadParticipant(system.channel, system.thread, system.me), false);
    assert.equal(await f.surface.recordRequest(f.connector, { channelId: system.channel, threadKey: system.thread, messageId: "req-1", userId: system.me, slug: f.entry.slug, text: "Also the README" }), true);
    assert.equal(threads.isPlatformThreadParticipant(system.channel, system.thread, system.me), true, "the gateway's post on their behalf counts as their own message");
    assert.equal(threads.getPlatformThread(system.channel, system.thread).starter_id, system.other, "writing in a thread never takes it over");
    await assert.rejects(f.surface.recordRequest(f.connector, { channelId: system.channel, threadKey: system.thread, messageId: "req-2", userId: system.me, slug: "another-slug" }), /no longer have access/);
    await assert.rejects(f.surface.markDone(f.connector, { channelId: system.channel, threadKey: system.thread, userId: system.me }), (error: any) => error.status === 403);

    // A thread the gateway opens for the person: they are its starter.
    const posted = await f.connector.post({ conversationId: system.channel, text: "request" });
    const nativeKey = system.platform === "msteams" ? "1700000000999" : "spaces/AAA/threads/new";
    const key = await f.surface.indexOpenedThread(f.connector, { channelId: system.channel, slug: f.entry.slug, threadKey: posted.messageId, creatorId: system.me, title: "Start the audit",
      posted: { messageId: posted.messageId, threadKey: nativeKey } });
    assert.equal(key, nativeKey, "the session key is the native thread where the conversation has threads");
    const row = threads.getPlatformThread(system.channel, key);
    assert.deepEqual([row.starter_id, row.title], [system.me, "Start the audit"]);
    assert.equal(await f.surface.recordRequest(f.connector, { channelId: system.channel, threadKey: String(key), messageId: String(key), userId: system.me }), true, "the opening message was indexed when the thread was opened");
    // Without a native thread the session is a group one that a quoted reply continues.
    const group = await f.surface.indexOpenedThread(f.connector, { channelId: system.channel, slug: f.entry.slug, threadKey: "g1", creatorId: system.me, title: "Group", posted: { messageId: "g1", threadKey: "" } });
    assert.equal(system.native("g1") ? group : String(group).startsWith("group:") || group === system.native("g1"), true);
    await assert.rejects(f.surface.indexOpenedThread(f.connector, { channelId: system.channel, slug: f.entry.slug, threadKey: "", creatorId: system.me, title: "x", posted: null }), (error: any) => error.status === 502);

    await assert.rejects(f.surface.markDone(f.connector, { channelId: system.channel, threadKey: "unknown-thread", userId: system.me }), /could not find.*thread/i);
    assert.deepEqual(await f.surface.markDone(f.connector, { channelId: system.channel, threadKey: String(key), userId: system.me }), { done: true, alreadyDone: false, title: "Start the audit" });
    assert.equal(threads.getPlatformThread(system.channel, key).status, "done");
    assert.equal((await f.surface.markDone(f.connector, { channelId: system.channel, threadKey: String(key), userId: system.me })).alreadyDone, true);
    await assert.rejects(f.surface.markDone(f.connector, { channelId: system.channel, threadKey: String(key), userId: system.other }), (error: any) => error.status === 403, "only the starter");
  });

  test(`${system.label}: a turn shows a working message that becomes the answer, and its saved answer names the session`, async () => {
    const f = await setup(system);
    f.write(system.me, "root", system.thread, true);
    const status = await f.surface.progress(null, f.connector, system.channel, system.thread, { isDM: false, authorId: system.me, authorName: "Tiberiu" });
    assert.equal(status.ownsFinal, true);
    assert.deepEqual([f.posts[0].conversationId, f.posts[0].threadKey, f.posts[0].text], [system.channel, system.thread, "_Working on it…_"]);
    assert.equal(status.placeholder.messageId, "m1");
    const saved = f.surface.answer({ access: "delegated", client: f.connector, channelId: system.channel, threadKey: system.thread, authorId: system.me, slug: f.entry.slug, isDM: false, placeholder: status.placeholder, text: "Closed.", footer: "stats" });
    assert.deepEqual({ platform: saved.platform, channelId: saved.channelId, threadKey: saved.threadKey, sessionKey: saved.sessionKey, authorId: saved.authorId, identity: saved.identity, access: saved.access, placeholder: saved.placeholder.messageId },
      { platform: system.platform, channelId: system.channel, threadKey: system.thread, sessionKey: system.thread, authorId: system.me, identity: `${system.platform}:bot`, access: "delegated", placeholder: "m1" });
    await status.finalize({ content: "Closed.", engine: "claude" });
    const answered = [...f.edits, ...f.posts.slice(1)].map((message) => String(message.text));
    assert.equal(answered.some((text) => text.includes("Closed.")), true, "the working message is replaced by the answer");
    assert.equal(threads.getPlatformThread(system.channel, system.thread).status, "idle");

    // A turn that ends without an answer never leaves a working message looking alive.
    const second = await f.surface.progress(null, f.connector, system.channel, system.thread, { isDM: false, authorId: system.me });
    await second.stop(); await second.stop();
    assert.equal(f.edits.filter((message) => /ended without an answer/.test(String(message.text))).length, 1);
    f.state.ready = false;
    assert.equal(await f.surface.progress(null, null, system.channel, system.thread, {}), null, "no connection, no card: the turn still runs");
  });
}

for (const system of SYSTEMS) {
  test(`${system.label}: a channel-wide search shows every agent thread of a conversation the account is a member of, not only its own`, async () => {
    const f = await setup(system);
    f.write(system.other, "root-other"); // a thread only the other person wrote in
    const mine = await f.surface.snapshot(null, system.me, {});
    assert.deepEqual(mine.rows, [], "the account's own list does not have it");
    const all = await f.surface.channelThreads!(null, system.me, system.channel, {});
    assert.deepEqual(all.rows!.map((row) => [row.thread_ts, row.title, row.channelName]), [[system.thread, "Quarter close", "finance"]]);
    assert.deepEqual((await f.surface.channelThreads!(null, system.me, system.channel, { threadKey: system.thread })).rows!.length, 1);
    assert.deepEqual((await f.surface.channelThreads!(null, system.me, system.channel, { threadKey: "elsewhere" })).rows, []);
    assert.deepEqual((await f.surface.channelThreads!(null, system.me, system.channel, { search: "nothing like it" })).rows, []);
    // Not a member right now: nothing.
    f.members.delete(system.me);
    assert.deepEqual((await f.surface.channelThreads!(null, system.me, system.channel, {})).rows, []);
    f.members.add(system.me);
    // A /sudo thread stays hidden from a non-admin, as everywhere else.
    await setThreadSudo(f.entry.slug, system.thread, true);
    assert.deepEqual((await f.surface.channelThreads!(null, system.me, system.channel, {})).rows, []);
  });
}
