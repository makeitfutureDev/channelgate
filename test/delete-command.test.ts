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

void getChannelEntry;
