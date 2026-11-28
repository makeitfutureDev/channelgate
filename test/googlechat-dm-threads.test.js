// Google Chat DM side threads under the app's OWN answers.
//
// Every top-level DM message opens its own Chat thread, so the transport treats an unseen DM
// thread as main flow and a seen one as a side thread. The app's answers are top-level messages
// too: unless the thread each post opens is remembered, "Reply in thread" under our answer reads as
// main flow and the side conversation is merged into the DM's flat session. The memory must also
// survive a restart, bounded.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { createPersistentSeenThreads } = await import("../src/platforms/googlechat/seen-threads.ts");
const { metaGet } = await import("../src/db/index.js");

const quiet = { info() {}, warn() {}, error() {} };
const DM = { name: "spaces/DMTHREADS", spaceType: "DIRECT_MESSAGE", singleUserBotDm: true };
const CREATED = { "ce-type": "google.workspace.chat.message.v1.created" };

function fakeApi() {
  let n = 0;
  const calls = [];
  return {
    calls,
    async createMessage(space, body) {
      n += 1;
      calls.push({ space, body });
      // A top-level post in a DM opens a new thread; a threaded one stays in its thread.
      return { messageId: `${space}/messages/A${n}`, threadName: body.threadName || `${space}/threads/A${n}`, spaceType: "DIRECT_MESSAGE" };
    },
    async patchMessage(name) { return { messageId: name }; },
    async deleteMessage() {},
    async listMembers() { return []; },
  };
}

const userMessage = (id, thread, threadReply) => ({ chat: { messagePayload: { space: DM, message: {
  name: `spaces/DMTHREADS/messages/${id}`, text: "more on that", argumentText: "more on that",
  sender: { name: "users/7", displayName: "Ana", email: "ana@example.com", type: "HUMAN" },
  thread: { name: thread }, threadReply, space: DM,
} } } });

async function start(subscription, delivered) {
  return startGoogleChat({
    subscription, capabilities: googleChatAdapter.capabilities, log: quiet,
    onMessage: async (message) => { delivered.push(message); },
    deps: { auth: { token: async () => "t", reset() {} }, api: fakeApi(), puller: { start() {}, async stop() {} } },
  });
}

async function settle(delivered, count) {
  for (let i = 0; i < 50 && delivered.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("Reply in thread under the app's own DM answer is a side thread, not main flow", async () => {
  const delivered = [];
  const transport = await start("projects/cg-test/subscriptions/dm-own-answer", delivered);
  try {
    const posted = await transport.connector.post({ conversationId: "gchat:spaces/DMTHREADS", text: "Here is the answer." });
    assert.equal(posted.threadKey, "spaces/DMTHREADS/threads/A1");
    await transport.onEvent(userMessage("U1", "spaces/DMTHREADS/threads/A1", true), CREATED);
    await settle(delivered, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].threadKey, "spaces/DMTHREADS/threads/A1", "the reply belongs to the answer's thread");

    // A new top-level DM message (a thread nobody has seen) is still the DM's main flow.
    await transport.onEvent(userMessage("U2", "spaces/DMTHREADS/threads/FRESH", false), CREATED);
    await settle(delivered, 2);
    assert.equal(delivered[1].threadKey, "");
  } finally { await transport.stop(); }
});

test("the answer threads the app learned survive a transport restart", async () => {
  const subscription = "projects/cg-test/subscriptions/dm-restart";
  const first = await start(subscription, []);
  await first.connector.post({ conversationId: "spaces/DMTHREADS", text: "Answer before the restart." });
  await first.stop();
  assert.match(String(metaGet(`googlechat_dm_threads:${subscription}`)), /spaces\/DMTHREADS\/threads\/A1/);

  const delivered = [];
  const second = await start(subscription, delivered);
  try {
    await second.onEvent(userMessage("U3", "spaces/DMTHREADS/threads/A1", true), CREATED);
    await settle(delivered, 1);
    assert.equal(delivered[0]?.threadKey, "spaces/DMTHREADS/threads/A1");
  } finally { await second.stop(); }
});

test("the remembered DM threads stay bounded, recent-first, and skip threads of ordinary spaces", () => {
  const store = new Map();
  const seen = createPersistentSeenThreads({ key: "k", limit: 3, flushMs: 60_000, load: (k) => store.get(k), save: (k, v) => store.set(k, v), log: quiet });
  for (const n of [1, 2, 3]) seen.add(`spaces/D/threads/${n}`);
  seen.add("spaces/D/threads/1"); // touched again: now the most recent
  seen.add("spaces/D/threads/4"); // evicts the least recently used, thread 2
  assert.equal(seen.has("spaces/D/threads/2"), false);
  assert.equal(seen.has("spaces/D/threads/1"), true);
  seen.learnPosted("spaces/S", { threadName: "spaces/S/threads/X", spaceType: "SPACE" });
  seen.learnPosted("spaces/D", { threadName: "spaces/OTHER/threads/Y", spaceType: "DIRECT_MESSAGE" });
  seen.learnPosted("spaces/D", { threadName: "spaces/D/threads/../x" });
  assert.equal(seen.has("spaces/S/threads/X"), false, "a space thread is honoured anyway and never stored");
  assert.equal(seen.size, 3);
  assert.equal(store.size, 0, "writes are coalesced, not one per post");
  seen.stop();
  assert.deepEqual(JSON.parse(store.get("k")).threads, ["spaces/D/threads/3", "spaces/D/threads/1", "spaces/D/threads/4"]);

  const reloaded = createPersistentSeenThreads({ key: "k", limit: 2, load: (k) => store.get(k), log: quiet });
  assert.equal(reloaded.has("spaces/D/threads/3"), false, "a smaller bound keeps only the most recent");
  assert.equal(reloaded.has("spaces/D/threads/4"), true);
  const broken = createPersistentSeenThreads({ key: "k", load: () => "{not json", log: quiet });
  assert.equal(broken.size, 0);
  broken.stop();
  reloaded.stop();
});
