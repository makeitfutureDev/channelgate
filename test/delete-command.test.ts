// `/delete` (organization admins only; irreversible), through the real intakes. Slack keeps its
// engine (the bot's messages plus, with the admin user token, everyone's) and stays silent on
// success; it resets the session only when the thread's root is gone. Microsoft Teams and Google
// Chat remove only the bot's OWN messages of the session (the owner-approved limit), say so every
// time, and reset the session. The decision is one registry command (src/gateway/delete-command.ts):
// who may run it, the refusal of a working session, the session reset, and a hard scope taken from
// the triggering message only.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
type Row = Record<string, any>;
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelEntry } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { saveSession, getSession } = await import("../src/gateway/sessions.js");
const { processMessageEvent, runQueue } = await import("../src/slack/message-pipeline.js");

saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
const BOT = "UDELBOT";
const ADMIN = "U_DEL_ADMIN", MEMBER = "U_DEL_MEMBER";
await setUser(ADMIN, { name: "Delete Admin", approved: true, isAdmin: true });
await setUser(MEMBER, { name: "Delete Member", approved: true });

// ── Slack: the behaviour as it was before the command moved into the registry ───────────────

let slackSeq = 0;
/** A Slack DM thread with a bot reply, a human root or a bot root, and a recording client. */
async function slackThread({ rootOwner = "UHUMAN", userToken = "" } = {}) {
  const channel = `D_DELCHAR_${++slackSeq}`;
  const entry = await upsertChannelEntry(channel, { name: channel, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: channel, type: "im", isDM: true, template: "custom" });
  saveSettings({ slackAdminUserToken: userToken });
  const root = `${900 + slackSeq}.000`;
  const thread = [{ ts: root, user: rootOwner, text: "root" }, { ts: `${900 + slackSeq}.001`, user: BOT, text: "reply" }, { ts: `${900 + slackSeq}.002`, user: "UOTHER", text: "a person" }];
  const deletes: Row[] = [], reads: Row[] = [], posts: Row[] = [];
  const client: Row = {
    conversations: {
      replies: async (args: Row) => { reads.push(args); return { messages: thread, response_metadata: { next_cursor: "" } }; },
      info: async () => ({ channel: { id: channel, is_im: true } }),
      history: async () => ({ messages: [] }),
    },
    chat: {
      delete: async (args: Row) => {
        const message = thread.find((m) => m.ts === args.ts);
        if (!message || (message.user !== BOT && args.token !== "xoxp-admin")) throw Object.assign(new Error("cant_delete_message"), { data: { error: "cant_delete_message" } });
        deletes.push(args);
        return { ok: true };
      },
      postMessage: async (args: Row) => { posts.push(args); return { ok: true, ts: `bot.${posts.length}` }; },
      postEphemeral: async (args: Row) => { posts.push(args); return { ok: true }; },
    },
    users: { info: async ({ user }: Row) => ({ user: { id: user, real_name: "Person" } }) },
  };
  const send = (text: string, { user = ADMIN, topLevel = false } = {}) => processMessageEvent({ type: "message", channel, channel_type: "im", user,
    ts: `${900 + slackSeq}.009`, ...(topLevel ? {} : { thread_ts: root }), text }, client, { botUserId: BOT });
  return { channel, slug: entry.slug as string, root, deletes, reads, posts, client, send, said: () => posts.map((p) => p.text).join("\n") };
}

test("Slack /delete: a non-admin and a message outside a thread are refused in words, nothing is deleted", async () => {
  const member = await slackThread();
  await member.send("/delete", { user: MEMBER });
  assert.equal(member.said(), "Only admins can use `/delete`.");
  const top = await slackThread();
  await top.send("/delete", { topLevel: true });
  assert.equal(top.said(), "`/delete` works inside a thread — run it as a reply in the thread you want wiped.");
  assert.equal(member.deletes.length + top.deletes.length, 0);
});

test("Slack /delete: a thread with work in it is refused until it is stopped", async () => {
  const t = await slackThread();
  const runKey = `${t.slug}::${t.root}`;
  const handle = { aborted: false, controller: new AbortController(), authorId: ADMIN, runId: `${runKey}::busy` };
  await runQueue.acquire(runKey, handle);
  try {
    await t.send("/delete");
    assert.equal(t.said(), "This thread is mid-run — `stop` it first, then `/delete`.");
    assert.equal(t.deletes.length, 0);
  } finally { runQueue.release(runKey, handle); }
});

test("Slack /delete: silent on success; the bot's messages go, a person's stay without the admin token, the session stays while the root does", async () => {
  const t = await slackThread();
  await saveSession(t.slug, t.root, "11111111-aaaa-4bbb-8ccc-0000000000d1", "claude");
  await t.send("/delete");
  assert.deepEqual(t.deletes.map((d) => d.ts), [`${900 + slackSeq}.001`]);
  assert.equal(t.said(), "", "a successful delete posts nothing");
  assert.equal(await getSession(t.slug, t.root), "11111111-aaaa-4bbb-8ccc-0000000000d1", "the root is still there: the session is kept");
});

test("Slack /delete: with the admin user token everyone's messages go and, the root gone, the session is reset", async () => {
  const t = await slackThread({ userToken: "xoxp-admin" });
  await saveSession(t.slug, t.root, "11111111-aaaa-4bbb-8ccc-0000000000d2", "claude");
  await t.send("/delete");
  assert.equal(t.deletes.length, 3);
  assert.equal(t.deletes.at(-1)!.ts, t.root, "the root goes last");
  assert.ok(!(await getSession(t.slug, t.root)), "the root is gone: the session was reset");
  assert.equal(t.said(), "");
  saveSettings({ slackAdminUserToken: "" });
});

test("Slack /delete: a bot-owned root is removed and resets the session; the command text never names another thread", async () => {
  const t = await slackThread({ rootOwner: BOT });
  await saveSession(t.slug, t.root, "11111111-aaaa-4bbb-8ccc-0000000000d3", "claude");
  await t.send("/delete C_SOMEONE_ELSE 123.456");
  assert.ok(t.reads.every((r) => r.channel === t.channel && r.ts === t.root), "only the triggering thread is read");
  assert.ok(t.deletes.every((d) => d.channel === t.channel), "only the triggering conversation is touched");
  assert.equal(t.deletes.length, 2);
  assert.ok(!(await getSession(t.slug, t.root)));
});

test("Slack /delete: a thread that cannot be read is reported with Slack's own error", async () => {
  const t = await slackThread();
  t.client.conversations.replies = async () => { throw Object.assign(new Error("An API error occurred"), { data: { error: "missing_scope" } }); };
  await t.send("/delete");
  assert.equal(t.said(), "Couldn't delete this thread: missing_scope");
});

// ── Microsoft Teams and Google Chat: only the bot's own messages of the session ──────────────

const createIngest = (await import("../src/platforms/ingest.js")).createIngest as unknown as (options: Row) => (message: Row) => Promise<Row>;
const { ownMessagesOf, recordOwnMessage } = await import("../src/gateway/own-messages-store.ts");
const quiet = { error() {}, warn() {}, info() {}, log() {} };

let platformSeq = 0;
/** A Teams channel or Google Chat space with one thread, a recording connector that can remove. */
function platformThread(platform: string, { failRemove = new Map<string, number>() } = {}) {
  const name = `DELOWN${++platformSeq}${platform.toUpperCase()}`;
  const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
  const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
  const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
  const said: Row[] = [], removed: Row[] = [], runs: Row[] = [];
  let release: () => void = () => {};
  let hold: Promise<void> | null = null;
  const connector: Row = { platform, deliveryIdentity: `test:${name}`,
    async post(message: Row) { said.push(message); return { conversationId: rawConversationId, messageId: `${rawConversationId}/messages/bot-${said.length}`, threadKey }; },
    async edit(message: Row) { said.push(message); },
    async remove(request: Row) {
      const status = failRemove.get(String(request.messageId));
      if (status) throw Object.assign(new Error(`HTTP ${status}`), { status });
      removed.push(request);
    } };
  const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null,
    run: async (args: Row) => { runs.push(args); if (hold) await hold; return { content: "an answer", engine: "claude" }; } });
  let count = 0;
  const send = (text: string, { user = ADMIN, threadReply = true, replyToId = "" } = {}) => ingest({ platform, rawConversationId, conversationId, threadKey,
    isDM: false, kind: "channel", threadReply, ...(replyToId ? { replyToId } : {}), conversationName: name, userId: user, userName: "Person",
    mentionsBot: true, trigger: "message", messageId: `${rawConversationId}/messages/person-${++count}`, text, attachments: [], mentions: [] });
  const slug = async () => String((await getChannelEntry(conversationId))?.slug || "");
  const busy = () => { hold = new Promise<void>((resolve) => { release = () => { hold = null; resolve(); }; }); };
  return { conversationId, rawConversationId, threadKey, said, removed, runs, send, slug, busy, release: () => release(), last: () => String(said.at(-1)?.text || "") };
}

for (const platform of ["msteams", "googlechat"]) {
  const label = platform === "msteams" ? "Microsoft Teams" : "Google Chat";

  test(`${label} /delete: an admin removes the bot's own messages of this session, the answer states the limit, the session is reset`, async () => {
    const t = platformThread(platform);
    await t.send("first request", { threadReply: false });
    await t.send("second request");
    const slug = await t.slug();
    const own = ownMessagesOf(t.conversationId, t.threadKey);
    assert.ok(own.length >= 2, "every answer posted here is recorded as the gateway's own");
    await saveSession(slug, t.threadKey, "11111111-aaaa-4bbb-8ccc-0000000000e1", "claude");
    const before = t.said.length;
    await t.send("/delete");
    assert.deepEqual(t.removed.map((r) => r.messageId).sort(), [...own].sort(), "exactly the recorded messages, nothing a person wrote");
    assert.ok(t.removed.every((r) => r.conversationId === t.rawConversationId));
    assert.equal(t.said.length, before + 1);
    const answer = t.last();
    assert.match(answer, new RegExp(`^🗑️ Removed ${own.length} messages of mine from this session\\. ${label} does not let me remove other people's messages, so theirs stay`));
    assert.match(answer, /The session was reset: my next answer here starts fresh\./);
    assert.ok(!(await getSession(slug, t.threadKey)), "the session was reset");
    // Removed messages are forgotten; the answer to `/delete` is the session's one message of mine now.
    assert.deepEqual(ownMessagesOf(t.conversationId, t.threadKey), [`${t.rawConversationId}/messages/bot-${t.said.length}`]);
  });

  test(`${label} /delete: a member is refused in words and nothing is removed`, async () => {
    const t = platformThread(platform);
    await t.send("a request", { user: MEMBER, threadReply: false });
    await t.send("/delete", { user: MEMBER });
    assert.equal(t.last(), "Only organization admins can use `/delete`.");
    assert.equal(t.removed.length, 0);
    assert.ok(ownMessagesOf(t.conversationId, t.threadKey).length > 0);
  });

  test(`${label} /delete: a working session is refused until it is stopped`, async () => {
    const t = platformThread(platform);
    await t.send("a request", { threadReply: false });
    t.busy();
    const running = t.send("a long request");
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      await t.send("/delete");
      assert.equal(t.last(), "This session is working — stop it first with `/stop`, then `/delete`.");
      assert.equal(t.removed.length, 0);
    } finally { t.release(); await running; }
  });

  test(`${label} /delete: the command text never names another conversation, and a top-level message names no session`, async () => {
    const t = platformThread(platform);
    const other = platformThread(platform);
    await other.send("elsewhere", { threadReply: false });
    const otherOwn = ownMessagesOf(other.conversationId, other.threadKey).length;
    await t.send("a request", { threadReply: false });
    await t.send(`/delete ${other.conversationId} ${other.threadKey}`, { threadReply: false });
    assert.match(t.last(), /^`\/delete` needs the session it is about/);
    assert.equal(t.removed.length, 0);
    await t.send(`/delete ${other.rawConversationId}`);
    assert.ok(t.removed.length > 0);
    assert.ok(t.removed.every((r) => r.conversationId === t.rawConversationId));
    assert.equal(other.removed.length, 0);
    assert.equal(ownMessagesOf(other.conversationId, other.threadKey).length, otherOwn, "the other conversation's records are untouched");
  });

  test(`${label} /delete: one message that cannot be removed is counted and the rest still go; one already gone is not a failure`, async () => {
    const failRemove = new Map<string, number>();
    const t = platformThread(platform, { failRemove });
    await t.send("a request", { threadReply: false });
    // Two more recorded messages of the session: one the chat system refuses, one already gone.
    const refused = `${t.rawConversationId}/messages/old-refused`, gone = `${t.rawConversationId}/messages/old-gone`;
    recordOwnMessage(t.conversationId, refused, t.threadKey, 1);
    recordOwnMessage(t.conversationId, gone, t.threadKey, 2);
    failRemove.set(refused, 403);
    failRemove.set(gone, 404);
    const own = ownMessagesOf(t.conversationId, t.threadKey).length;
    await t.send("/delete");
    assert.equal(t.removed.length, own - 2);
    assert.match(t.last(), new RegExp(`Removed ${own - 2} messages? of mine from this session; 1 message could not be removed\\.`));
    assert.deepEqual(ownMessagesOf(t.conversationId, t.threadKey).filter((id) => !id.endsWith(`/bot-${t.said.length}`)), [refused], "only the refused one stays recorded");
  });
}

for (const platform of ["msteams", "googlechat"]) {
  const label = platform === "msteams" ? "Microsoft Teams" : "Google Chat";
  test(`${label} /delete: a long removal says so before it starts`, async () => {
    const { ANNOUNCED_DELETE } = await import("../src/platforms/own-messages-delete.ts");
    const t = platformThread(platform);
    await t.send("a request", { threadReply: false });
    for (let i = 0; i < ANNOUNCED_DELETE; i += 1) recordOwnMessage(t.conversationId, `${t.rawConversationId}/messages/old-${i}`, t.threadKey, 1 + i);
    const own = ownMessagesOf(t.conversationId, t.threadKey).length;
    const before = t.said.length;
    let removedWhenAnnounced = -1;
    const post = t.said.push.bind(t.said);
    t.said.push = (...items: Row[]) => { if (removedWhenAnnounced < 0) removedWhenAnnounced = t.removed.length; return post(...items); };
    await t.send("/delete");
    const lines = t.said.slice(before).map((m) => String(m.text));
    assert.equal(lines.length, 2, lines.join("\n"));
    assert.equal(lines[0], `🗑️ Removing ${own} messages of mine from this session; this takes a moment.`);
    assert.equal(removedWhenAnnounced, 0, "announced before the first removal");
    assert.match(lines[1], new RegExp(`^🗑️ Removed ${own} messages of mine`));
  });
}

test("the gateway's own messages are recorded only where /delete reads them", async () => {
  const { rememberOwnMessage } = await import("../src/platforms/own-messages-delete.ts");
  rememberOwnMessage("C_OWNREC_SLACK", "111.222", "111.000");
  assert.deepEqual(ownMessagesOf("C_OWNREC_SLACK", "111.000"), [], "Slack's /delete reads the thread itself");
  rememberOwnMessage("teams:19:ownrec@thread.tacv2", "m-1", "1000");
  rememberOwnMessage("gchat:spaces/OWNREC", "spaces/OWNREC/messages/m-1", "spaces/OWNREC/threads/t");
  assert.deepEqual(ownMessagesOf("teams:19:ownrec@thread.tacv2", "1000"), ["m-1"]);
  assert.deepEqual(ownMessagesOf("gchat:spaces/OWNREC", "spaces/OWNREC/threads/t"), ["spaces/OWNREC/messages/m-1"]);
});

// What "this session" means where a message is not a reply in a thread: a direct message's one
// session; in a chat without threads (a Teams group chat, an unthreaded Google Chat space, where
// every top-level message opens a session of its own) the session of the bot message `/delete`
// quotes; with no quote, no session can be told and the command is refused in words.
let flatSeq = 0;
function flatChat(platform: string, kind: "dm" | "flat") {
  const name = `DELFLAT${++flatSeq}${platform.toUpperCase()}`;
  const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@${kind === "dm" ? "unq.gbl.spaces" : "thread.v2"}`;
  const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
  const said: Row[] = [], removed: Row[] = [];
  let count = 0;
  // Teams group chats carry no thread; an unthreaded Google Chat space mints one per top-level message.
  const threadOf = (id: string) => platform === "googlechat" && kind === "flat" ? `${rawConversationId}/threads/${id.split("/").at(-1)}` : undefined;
  let lastThread: string | undefined;
  const connector: Row = { platform, deliveryIdentity: `test:${name}`,
    async post(message: Row) { said.push(message); return { conversationId: rawConversationId, messageId: `${rawConversationId}/messages/bot-${said.length}`, threadKey: lastThread }; },
    async edit(message: Row) { said.push(message); },
    async remove(request: Row) { removed.push(request); } };
  const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null,
    run: async () => ({ content: "an answer", engine: "claude" }) });
  const send = (text: string, { replyToId = "" } = {}) => {
    const messageId = `${rawConversationId}/messages/person-${++count}`;
    lastThread = threadOf(messageId);
    return ingest({ platform, rawConversationId, conversationId, ...(lastThread ? { threadKey: lastThread } : {}),
      isDM: kind === "dm", kind: kind === "dm" ? "dm" : platform === "googlechat" ? "channel" : "group", threadReply: false,
      ...(replyToId ? { replyToId } : {}), conversationName: name, userId: ADMIN, userName: "Person", mentionsBot: true, trigger: "message",
      messageId, text, attachments: [], mentions: [] });
  };
  /** The bot messages a request's answer left, and the session they belong to. */
  const answer = async (text: string) => {
    const from = said.length;
    await send(text);
    const ids = said.slice(from).map((_m, index) => `${rawConversationId}/messages/bot-${from + index + 1}`);
    return { ids, session: String(recordedReplySession(conversationId, ids[0])?.thread_key || "") };
  };
  return { conversationId, rawConversationId, said, removed, send, answer, last: () => String(said.at(-1)?.text || "") };
}
const { recordedReplySession } = await import("../src/platforms/reply-sessions.js") as unknown as { recordedReplySession: (conversationId: string, messageId: string) => Row | undefined };

for (const platform of ["msteams", "googlechat"]) {
  const label = platform === "msteams" ? "Microsoft Teams" : "Google Chat";

  test(`${label} /delete in a direct message removes that conversation's own messages`, async () => {
    const t = flatChat(platform, "dm");
    await t.send("a request");
    const own = ownMessagesOf(t.conversationId, t.conversationId);
    assert.ok(own.length > 0, "a direct message's one session is the conversation itself");
    await t.send("/delete");
    assert.deepEqual(t.removed.map((r) => r.messageId).sort(), [...own].sort());
    assert.match(t.last(), new RegExp(`^🗑️ Removed ${own.length} messages? of mine from this session\\.`));
  });

  test(`${label} /delete without threads: quoting a bot reply removes only that session's messages; unquoted it is refused`, async () => {
    const t = flatChat(platform, "flat");
    const a = await t.answer("request A");
    const b = await t.answer("request B");
    assert.ok(a.session && b.session && a.session !== b.session, `two sessions: ${a.session} ${b.session}`);
    const ownA = ownMessagesOf(t.conversationId, a.session), ownB = ownMessagesOf(t.conversationId, b.session);
    assert.ok(ownA.length > 0 && ownB.length > 0);

    await t.send("/delete");
    assert.match(t.last(), /^`\/delete` needs the session it is about/, "a top-level message names no session");
    assert.equal(t.removed.length, 0);

    await t.send("/delete", { replyToId: a.ids[0] });
    assert.deepEqual(t.removed.map((r) => r.messageId).sort(), [...ownA].sort(), "only session A's messages");
    assert.deepEqual(ownMessagesOf(t.conversationId, b.session), ownB, "session B is untouched");

    // A quote of a message the gateway never recorded tells no session.
    const before = t.removed.length;
    await t.send("/delete", { replyToId: `${t.rawConversationId}/messages/unknown` });
    assert.match(t.last(), /^`\/delete` needs the session it is about/);
    assert.equal(t.removed.length, before);
  });
}

test("the chat systems declare how far /delete reaches, and each that reaches offers the service", async () => {
  const { platformSupports, platformService } = await import("../src/platforms/registry.js");
  assert.equal(platformSupports("slack", "threadDelete"), "everyone");
  assert.equal(platformSupports("msteams", "threadDelete"), "own");
  assert.equal(platformSupports("googlechat", "threadDelete"), "own");
  for (const platform of ["slack", "msteams", "googlechat"]) assert.equal(typeof platformService(platform, "deleteThreadMessages"), "function");
});
