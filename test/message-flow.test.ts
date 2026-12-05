import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { setUser } = await import("../src/config/store.js");
const { dispatchIncomingMessage, handledMessage } = await import("../src/gateway/message-flow.ts");
const { createIngest } = await import("../src/platforms/ingest.js");

for (const platform of ["googlechat", "msteams"]) {
  const rawConversationId = platform === "googlechat" ? "spaces/FLOW" : "19:flow@thread.tacv2";
  const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
  const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/flow` : "1000";
  const message = { platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel",
    conversationName: `Flow ${platform}`, userId: `member-${platform}`, mentionsBot: true, trigger: "message" };

  test(`${platform} denies an unknown author before reserving a reply mapping or reading an attachment`, async () => {
    const replies: string[] = [];
    const effects: string[] = [];
    const connector = { platform, post: async ({ text }: { text: string }) => { replies.push(text); } };
    const options = { connector, run: async () => { effects.push("run"); }, log: console };
    const ingest = createIngest(options);
    const request = { ...message, userId: `unknown-${platform}`, messageId: "denied", text: "inspect file",
      attachments: [{ name: "fixture.txt", download: async () => { effects.push("download"); return Buffer.from("fixture"); } }] };

    assert.deepEqual(await ingest(request), { skipped: "unauthorized" });
    assert.deepEqual(effects, []);
    assert.equal(replies.length, 1);
    const mapped = getDb().prepare("SELECT thread_key FROM conversation_reply_sessions WHERE conversation_id = ? AND message_id = ?")
      .get(conversationId, request.messageId);
    assert.equal(mapped, undefined);
  });

  test(`${platform} holds the lane through answer delivery and then prepares the next turn's attachments`, { timeout: 10_000 }, async () => {
    await setUser(message.userId, { approved: true });
    const wire = new EventEmitter();
    const deliveryStarted = once(wire, "delivering");
    const finishDelivery = once(wire, "release");
    const queued = once(wire, "queued");
    const order: string[] = [];
    let nextId = 0;
    const connector = {
      platform,
      async post({ text }: { text: string }) {
        if (text.includes("Queued in this session")) wire.emit("queued");
        return { conversationId: rawConversationId, messageId: `reply-${++nextId}`, threadKey };
      },
      async edit({ text }: { text: string }) {
        if (text.includes("FIRST_ANSWER")) {
          wire.emit("delivering");
          await finishDelivery;
          order.push("first answer delivered");
        }
        if (text.includes("SECOND_ANSWER")) order.push("second answer delivered");
      },
    };
    const options = { connector, log: console, async run({ text, attachments }: { text: string; attachments: string[] }) {
      if (text === "first") return { engine: "claude", content: "FIRST_ANSWER" };
      assert.equal(attachments.length, 1);
      // The saved file is named in the prompt through the shared attachment note.
      assert.equal(text, `second\n\n[The user attached 1 file(s), saved locally. Use your Read tool to view them — images render visually:\n- ${attachments[0]} (text/plain)\n]`);
      assert.equal(await readFile(attachments[0], "utf8"), "second attachment");
      order.push("second run");
      return { engine: "codex", content: "SECOND_ANSWER" };
    } };
    const ingest = createIngest(options);
    const first = ingest({ ...message, messageId: "initial", text: "first", attachments: [] });
    await deliveryStarted;
    const second = ingest({ ...message, messageId: "later", text: "second", attachments: [{
      name: "attachment.txt", contentType: "text/plain",
      download: async () => { order.push("download"); return Buffer.from("second attachment"); },
    }] });
    try {
      await queued;
      assert.deepEqual(order, []);
    } finally {
      wire.emit("release");
    }
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first answer delivered", "download", "second run", "second answer delivered"]);
  });
}

const scope = { slug: "flow", threadKey: "thread", actorId: "flow-user", isDM: false, meta: { allowedUsers: ["flow-user"] } };
const facts = { channelId: "C_FLOW", authorId: "flow-user", slug: "flow", sessionKey: "thread", taskKind: "interactive" };
type Answer = { content: string };
// A surface that records what the shared lifecycle asked of it.
function surface(order: string[], send: () => Promise<unknown>, more: Record<string, unknown> = {}) {
  return {
    client: {}, progress: { stop: async () => {} }, record: { settle: (end: string) => { order.push(`record ${end}`); } },
    interruption: () => null, interrupted: () => "interrupted", forcedExit: () => "exit", refused: () => "refused",
    reportFailure: (error: unknown) => { order.push(`reported ${(error as Error).message}`); },
    end: (end: string) => end,
    queueMemoryReview: () => null, diagnoseRunError: () => null,
    answer: (answer: Answer) => ({
      saved: { platform: "test", channelId: facts.channelId, rawChannelId: facts.channelId, threadKey: "thread", sessionKey: "thread",
        authorId: facts.authorId, slug: facts.slug, isDM: false, text: answer.content, footer: "" },
      options: { propagateError: true },
      cancelled: () => false, closeProgress: () => {}, send,
      undelivered: (outcome: string) => outcome, result: () => "delivered",
    }),
    ...more,
  };
}

test("a handled preparation returns its value and releases only a queue that it actually acquired", async () => {
  for (const stage of ["before queue", "inside queue"]) {
    const order: string[] = [];
    const result = await dispatchIncomingMessage({
      ...scope, denied: (reason) => assert.fail(reason),
      admitted: (_identity, processTurn) => processTurn<string, undefined, undefined, Answer, string>({
        facts,
        prepareForQueue: () => stage === "before queue" ? handledMessage("answered") : "file",
        withQueue: async (file, start) => {
          assert.equal(file, "file");
          order.push("acquire");
          try { return await start(undefined); } finally { order.push("release"); }
        },
        prepareForRun: () => handledMessage("answered"),
        run: () => assert.fail("the adapter already answered"),
        surface: () => surface(order, () => assert.fail("second answer")),
      }),
    });
    assert.equal(result, "answered");
    assert.deepEqual(order, stage === "before queue" ? [] : ["acquire", "release"]);
  }
});

test("a final delivery error propagates to the queue owner without generating an engine-error answer", async () => {
  const deliveryError = new Error("wire unavailable");
  const order: string[] = [];
  await assert.rejects(dispatchIncomingMessage({
    ...scope, denied: (reason) => assert.fail(reason),
    admitted: (_identity, processTurn) => processTurn<undefined, undefined, undefined, Answer, string>({
      facts,
      withQueue: async (_before, start) => {
        try { return await start(undefined); } finally { order.push("release"); }
      },
      run: () => { order.push("run"); return { content: "answer" }; },
      surface: () => surface(order, async () => { order.push("send"); throw deliveryError; }),
    }),
  }), error => error === deliveryError);
  assert.deepEqual(order, ["run", "send", "release"], "delivery was not reported as an engine failure");
});

test("a surface that reports a failed final delivery itself gets it as a failed run", async () => {
  const order: string[] = [];
  const result = await dispatchIncomingMessage({
    ...scope, denied: (reason) => assert.fail(reason),
    admitted: (_identity, processTurn) => processTurn<undefined, undefined, undefined, Answer, string>({
      facts: { ...facts, channelId: "C_FLOW_REPORTED" },
      withQueue: async (_before, start) => {
        try { return await start(undefined); } finally { order.push("release"); }
      },
      run: () => { order.push("run"); return { content: "answer" }; },
      surface: () => surface(order, async () => { order.push("send"); throw new Error("wire unavailable"); }, { deliveryFailureIsRunFailure: true }),
    }),
  });
  assert.equal(result, "failed");
  assert.deepEqual(order, ["run", "send", "reported wire unavailable", "record failed", "release"]);
});
