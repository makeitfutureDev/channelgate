// Hub threads: one per (call or chat session, channel), opened once even when two requests arrive
// together, and found again when the session comes back to the channel.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { createHubs, databaseHubStore, callSession, chatSession } = await import("../src/gateway/conversation-hubs.ts");

beforeEach(() => { getDb().exec("DELETE FROM conversation_hubs"); });

test("a session opens one hub per channel, concurrently too, and finds it again", async () => {
  const opened: any[] = [];
  const service = {
    openNote: async (_person: unknown, args: any) => { opened.push(args); await delay(10); return `${opened.length}00.000100`; },
    link: async (_person: unknown, channelId: string, threadKey: string) => `https://chat.example/${channelId}/${threadKey}`,
  };
  const hubs = createHubs({ service: service as any, now: () => 42 });
  const actor = { userId: "U_MINE" };
  const ask = (channelId: string, session = callSession("call-1")) => hubs.ensure(actor as any, { session, kind: "call", channelId, slug: channelId.toLowerCase(), intro: "📞 Hub", title: "Voice call with Tiberiu" });
  const [a, b] = await Promise.all([ask("C_WORK"), ask("C_WORK")]);
  assert.equal(opened.length, 1, "two requests at once open one hub");
  assert.deepEqual(a, { channelId: "C_WORK", threadKey: "100.000100", link: "https://chat.example/C_WORK/100.000100", created: true });
  assert.equal(b.threadKey, a.threadKey); assert.equal(b.created, false);
  assert.deepEqual(opened[0], { channelId: "C_WORK", slug: "c_work", markdown: "📞 Hub", title: "Voice call with Tiberiu" });
  // Coming back later continues the same hub; another channel or another session gets its own.
  assert.deepEqual(await ask("C_WORK"), { ...a, created: false });
  assert.equal((await ask("C_SALES")).threadKey, "200.000100");
  assert.equal((await ask("C_WORK", chatSession("D_MINE", "900.000001"))).threadKey, "300.000100");
  assert.equal(hubs.find(callSession("call-1"), "C_SALES"), "200.000100");
  assert.equal(hubs.find(callSession("call-2"), "C_SALES"), "");
  const row = getDb().prepare("SELECT * FROM conversation_hubs WHERE session_key=? AND channel_id=?").get("call:call-1", "C_WORK");
  assert.deepEqual({ ...row }, { session_key: "call:call-1", channel_id: "C_WORK", thread_key: "100.000100", owner_id: "U_MINE", kind: "call", created_ms: 42 });
  assert.equal(databaseHubStore().get("chat:D_MINE:900.000001", "C_WORK")?.thread_key, "300.000100");
});
