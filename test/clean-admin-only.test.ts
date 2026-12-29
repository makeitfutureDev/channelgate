// `/clean`, `/clean <message>` and `/clean off` are an organization admin's (2026-12-28, the
// stable line's port of the beta change). Slack's message pipeline is the only place this line
// reads `/clean`, so the cases drive it end to end against the fake runtime: a member's `/clean`
// is answered once with the fixed refusal, starts no turn and leaves the thread's clean flag and
// session as they were; an admin's behaves as before; a thread an admin made clean stays clean
// for a member's later messages; and the decision follows the author's CURRENT rank.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures", "prompt-echo")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();

const { setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { getSession, saveSession } = await import("../src/gateway/sessions.js");
const { getThreadClean, setThreadClean } = await import("../src/gateway/thread-engine.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");

const BOT = "U0CLEANBOT1";
const TEAM = "T0CLEAN0001";
const MEMBER = "U0CLEANMEM1";
const ADMIN = "U0CLEANADM1";
const REFUSAL = "Only admins can use `/clean`.";
const CLEAN_ON = "🧼 This thread is now *clean* — a fresh session with no MCP servers, skills, or gateway context; just the base model + your message. Send the message (or `/clean off` to revert).";
const CLEAN_OFF = "✅ Clean mode is *off* for this thread — the next message starts a fresh session with the channel's normal tools again.";

await setUser(MEMBER, { name: "Clean Member", approved: true });
await setUser(ADMIN, { name: "Clean Admin", approved: true, isAdmin: true });

type Posted = { channel?: string; thread_ts?: string; text?: string };

function fakeSlack() {
  const posted: Posted[] = [];
  let seq = 0;
  const ok = async () => ({ ok: true });
  return {
    posted,
    chat: {
      postMessage: async (message: Posted) => { posted.push(message); return { ok: true, ts: `bot.${++seq}` }; },
      update: ok,
      postEphemeral: ok,
    },
    users: {
      info: async ({ user }: { user: string }) => ({ user: { id: user, real_name: "Clean User" } }),
      list: async () => ({ members: [], response_metadata: {} }),
    },
    conversations: {
      history: async () => ({ messages: [] }),
      replies: async () => ({ messages: [], response_metadata: {} }),
      info: async ({ channel }: { channel: string }) => ({ channel: { id: channel, name: "clean-qa" } }),
      members: async () => ({ members: [MEMBER, ADMIN], response_metadata: {} }),
    },
    apiCall: ok,
    chatStream: ({ channel, thread_ts }: Posted) => {
      let streamed = "";
      return {
        ts: `stream.${++seq}`,
        append: async ({ markdown_text = "" }: { markdown_text?: string }) => { streamed += markdown_text; },
        stop: async ({ markdown_text = "" }: { markdown_text?: string } = {}) => { posted.push({ channel, thread_ts, text: streamed + markdown_text }); return { ok: true }; },
      };
    },
  };
}

let clock = 1782930000;
const nextTs = () => `${++clock}.000001`;
let conversations = 0;

// One conversation with one thread; `send` posts into that thread and reports what the message did.
async function conversation(kind: "im" | "channel" = "im") {
  const n = ++conversations;
  const channel = kind === "im" ? `D0CLEAN${String(n).padStart(4, "0")}` : `C0CLEAN${String(n).padStart(4, "0")}`;
  const entry = await upsertChannelEntry(channel, kind === "im" ? { name: `clean-dm-${n}`, type: "im", isDM: true } : { name: `clean-ch-${n}`, type: "channel" });
  const thread = nextTs();
  const send = async (user: string, text: string) => {
    const client = fakeSlack();
    const before = runtime.calls.spawn.length;
    await processMessageEvent(
      { type: "message", channel, channel_type: kind, user, text: kind === "im" ? text : `<@${BOT}> ${text}`, thread_ts: thread, ts: nextTs() },
      client,
      { botUserId: BOT, teamId: TEAM },
    );
    return { posted: client.posted, texts: client.posted.map((message) => String(message.text || "")), spawns: runtime.calls.spawn.length - before };
  };
  return { slug: entry.slug as string, thread, send };
}

for (const kind of ["im", "channel"] as const) {
  test(`a member's /clean, /clean <message> and /clean off are refused, run nothing and change nothing (${kind})`, async () => {
    for (const text of ["/clean", "/clean hello", "/clean off"]) {
      const { slug, thread, send } = await conversation(kind);
      await saveSession(slug, thread, "member-session", "claude");
      const result = await send(MEMBER, text);
      assert.deepEqual(result.texts, [REFUSAL], `${text}: exactly the refusal`);
      assert.equal(result.spawns, 0, `${text}: no turn starts`);
      assert.equal(Boolean(await getThreadClean(slug, thread)), false, `${text}: the thread is not made clean`);
      assert.equal(await getSession(slug, thread), "member-session", `${text}: the session is not rotated`);
    }
  });
}

test("a member cannot switch off a thread an admin made clean, and their messages there still run clean", async () => {
  const { slug, thread, send } = await conversation();
  const explained = await send(ADMIN, "/clean");
  assert.deepEqual(explained.texts, [CLEAN_ON]);
  assert.equal(explained.spawns, 0);
  assert.equal(await getThreadClean(slug, thread), true);

  await saveSession(slug, thread, "bare-session", "claude");
  for (const text of ["/clean off", "/clean", "/clean hello again"]) {
    const refused = await send(MEMBER, text);
    assert.deepEqual(refused.texts, [REFUSAL], text);
    assert.equal(refused.spawns, 0, text);
    assert.equal(await getThreadClean(slug, thread), true, `${text}: the thread stays clean`);
    assert.equal(await getSession(slug, thread), "bare-session", `${text}: the bare session survives`);
  }

  const ordinary = await send(MEMBER, "sentinel member request");
  assert.equal(ordinary.spawns, 1, "a member's ordinary message in the clean thread runs");
  assert.ok(ordinary.texts.some((text) => text.includes("sentinel member request")));
  assert.ok(!ordinary.texts.some((text) => /\[Provenance:/.test(text)), "and runs clean: no provenance line");
  assert.equal(await getThreadClean(slug, thread), true);

  const off = await send(ADMIN, "/clean off");
  assert.deepEqual(off.texts, [CLEAN_OFF]);
  assert.equal(await getThreadClean(slug, thread), false);
});

test("an admin's /clean <message> still runs the message clean", async () => {
  const { slug, thread, send } = await conversation();
  const result = await send(ADMIN, "/clean sentinel admin request");
  assert.equal(result.spawns, 1);
  assert.ok(result.texts.some((text) => text.includes("sentinel admin request")));
  assert.ok(!result.texts.includes(REFUSAL));
  assert.equal(await getThreadClean(slug, thread), true);
});

test("the decision follows the author's current rank", async () => {
  const actor = "U0CLEANROLE";
  await setUser(actor, { name: "Clean Role", approved: true, isAdmin: true });
  const { slug, thread, send } = await conversation();
  assert.deepEqual((await send(actor, "/clean")).texts, [CLEAN_ON]);
  assert.equal(await getThreadClean(slug, thread), true);

  await setUser(actor, { name: "Clean Role", approved: true, isAdmin: false });
  const demoted = await send(actor, "/clean off");
  assert.deepEqual(demoted.texts, [REFUSAL]);
  assert.equal(await getThreadClean(slug, thread), true, "a former admin no longer switches it");

  await setUser(actor, { name: "Clean Role", approved: true, isAdmin: true });
  assert.deepEqual((await send(actor, "/clean off")).texts, [CLEAN_OFF]);
  assert.equal(await getThreadClean(slug, thread), false);
  await setThreadClean(slug, thread, false);
});
