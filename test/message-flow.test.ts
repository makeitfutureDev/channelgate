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
    const options = { connector, log: console, async run({ text, attachments = [] }: { text: string; attachments?: string[] }) {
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

// Admitted as an approved user: a place on a channel's list admits nobody else.
await setUser("flow-user", { approved: true });
const scope = { slug: "flow", threadKey: "thread", actorId: "flow-user", isDM: false, meta: {} };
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
      handle: {}, cancelled: () => false, closeProgress: () => {}, send,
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

const eventsIn = (channel: string) => (getDb().prepare("SELECT event, data FROM events WHERE channel = ? ORDER BY id").all(channel) as { event: string; data: string | null }[])
  .map(row => ({ event: row.event, ...(row.data ? JSON.parse(row.data) : {}) }));
const answersIn = (channel: string) => ({ ...getDb().prepare("SELECT state, attempts FROM turn_answers WHERE payload LIKE ?").get(`%"${channel}"%`) });
// One turn through the shared flow, on a surface the test describes.
function turnOn(channelId: string, order: string[], run: (resumed?: string) => Answer | Promise<Answer>, send: () => Promise<unknown>, more: Record<string, unknown> = {}) {
  return dispatchIncomingMessage({
    ...scope, denied: (reason) => assert.fail(reason),
    admitted: (_identity, processTurn) => processTurn<undefined, undefined, undefined, Answer, string>({
      facts: { ...facts, channelId },
      withQueue: async (_before, start) => {
        try { return await start(undefined); } finally { order.push("release"); }
      },
      run: (_prepared, _lane, _before, resumed) => { order.push(resumed ? `run again (${resumed})` : "run"); return run(resumed); },
      surface: () => {
        const ports = surface(order, send, more);
        return { ...ports, answer: (answer: Answer) => ({ ...ports.answer(answer), saved: { ...ports.answer(answer).saved, channelId }, ...(more.delivery as object || {}) }) };
      },
    }),
  });
}

test("a failed send is left to the outbox on a surface that does not ask for the error: undelivered, audited, never a failed run", async () => {
  const order: string[] = [];
  const result = await turnOn("C_FLOW_QUIET", order, () => ({ content: "answer" }), async () => { order.push("send"); throw new Error("wire unavailable"); },
    { delivery: { options: {} } });
  assert.equal(result, "pending");
  assert.deepEqual(order, ["run", "send", "record undelivered", "release"], "no failure was reported for an answer that can still arrive");
  assert.deepEqual(answersIn("C_FLOW_QUIET"), { state: "uncertain", attempts: 1 }, "the saved answer waits for its retry");
  assert.deepEqual(eventsIn("C_FLOW_QUIET").map(row => [row.event, row.attempts, row.error]), [["answer_delivery_retry", 1, "wire unavailable"]]);
});

test("a failure before the send leaves the saved answer to the outbox too", async () => {
  const order: string[] = [];
  const result = await turnOn("C_FLOW_PREPARE", order, () => ({ content: "answer" }), async () => { order.push("send"); },
    { delivery: { options: {}, closeProgress: () => { throw new Error("progress would not close"); } } });
  assert.equal(result, "pending");
  assert.deepEqual(order, ["run", "record undelivered", "release"]);
  assert.deepEqual(answersIn("C_FLOW_PREPARE"), { state: "pending", attempts: 0 }, "unsent and still owed");
  assert.deepEqual(eventsIn("C_FLOW_PREPARE").map(row => row.event), ["answer_delivery_retry"]);
});

test("an answer that could not even be saved cannot arrive later, so it is reported as a failed run", async () => {
  const order: string[] = [];
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  const result = await dispatchIncomingMessage({
    ...scope, denied: (reason) => assert.fail(reason),
    admitted: (_identity, processTurn) => processTurn<undefined, undefined, undefined, Answer, string>({
      facts: { ...facts, channelId: "C_FLOW_UNSAVED" },
      withQueue: async (_before, start) => start(undefined),
      run: () => ({ content: "answer" }),
      surface: () => {
        const ports = surface(order, async () => { order.push("send"); });
        // An answer the outbox cannot serialize is never written.
        return { ...ports, answer: (answer: Answer) => ({ ...ports.answer(answer), saved: { ...ports.answer(answer).saved, menu: loop } }) };
      },
    }),
  });
  assert.equal(result, "failed");
  assert.equal(order.length, 2);
  assert.match(order[0], /^reported .*circular/i);
  assert.equal(order[1], "record failed");
});

test("an empty result is a failed run with the hint, not an answer: nothing is sent and no delivery hook starts", async () => {
  const { emptyResultText } = await import("../src/gateway/turn-lifecycle.ts");
  const { COMMANDS } = await import("../src/gateway/commands.ts");
  // The hint names /clear: a command every intake path serves.
  assert.match(emptyResultText("claude"), /`\/clear`/);
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) assert.ok(COMMANDS.served(intake).includes("clear"));
  // The sentence names the harness that produced the result: the one that answered, whichever
  // license of it ran, and whichever harness the turn started on.
  const rest = " returned an empty result — 0 tokens, no output; the thread's session may be in a bad state. Try again, or `/clear` to start fresh.";
  assert.equal(emptyResultText("claude"), `Claude${rest}`);
  assert.equal(emptyResultText("codex"), `Codex${rest}`);
  assert.equal(emptyResultText("codex-lic-0a1b2c3d"), `Codex${rest}`, "a license names its harness");
  assert.equal(emptyResultText("claude-lic-0a1b2c3d"), `Claude${rest}`);
  for (const unknown of [undefined, "", "no-such-harness"]) assert.equal(emptyResultText(unknown), `The harness${rest}`);
  for (const empty of [{ content: "", engine: "claude" }, { content: "  ", engine: "codex", usage: { input_tokens: 0, output_tokens: 0 } },
    // A takeover: the turn started on one harness and the other one answered (with nothing).
    { content: "", engine: "codex", fallbackFrom: "claude" }, { content: "" }]) {
    const order: string[] = [];
    const result = await turnOn("C_FLOW_EMPTY", order, () => empty as Answer, async () => { order.push("send"); });
    assert.equal(result, "failed");
    assert.deepEqual(order, [`run`, `reported ${emptyResultText((empty as { engine?: string }).engine)}`, "record failed", "release"]);
  }
  assert.deepEqual(eventsIn("C_FLOW_EMPTY").map(row => row.event), ["run_error", "run_error", "run_error", "run_error"]);
  // No output but tokens spent is a real (answerless) turn, delivered as before.
  const order: string[] = [];
  assert.equal(await turnOn("C_FLOW_TOKENS", order, () => ({ content: "", usage: { output_tokens: 3 } }) as Answer, async () => { order.push("send"); }), "delivered");
  assert.deepEqual(order, ["run", "send", "record delivered", "release"]);
});

const death = () => Object.assign(new Error("Claude session ended"), { details: { engine: "claude", processEnded: true } });
test("a harness process death is resumed once: audited, said in the thread, then run again; a second death is the failure", async () => {
  const order: string[] = [];
  const resume = { eligible: () => true, notice: (text: string) => { order.push(`notice ${text}`); } };
  let deaths = 1;
  const run = (): Answer => { if (deaths-- > 0) throw death(); return { content: "answer" }; };
  assert.equal(await turnOn("C_FLOW_RESUME", order, run, async () => { order.push("send"); }, { resume }), "delivered");
  assert.deepEqual(order, ["run", "notice ⚠️ _Claude session ended — resuming automatically where it left off…_", "run again (continue)", "send", "record delivered", "release"]);
  assert.deepEqual(eventsIn("C_FLOW_RESUME").map(row => [row.event, row.mode]), [["run_auto_resume", "continue"], ["run_done", undefined]]);

  order.length = 0;
  deaths = 2;
  assert.equal(await turnOn("C_FLOW_RESUME_TWICE", order, run, async () => { order.push("send"); }, { resume }), "failed");
  assert.deepEqual(order.map(step => step.split(" ").slice(0, 2).join(" ")), ["run", "notice ⚠️", "run again", "reported Claude", "record failed", "release"]);
  assert.deepEqual(eventsIn("C_FLOW_RESUME_TWICE").map(row => row.event), ["run_auto_resume", "run_error"]);

  // A message that never reached a dying warm process is sent again as it was.
  order.length = 0;
  let dead = true;
  assert.equal(await turnOn("C_FLOW_RETRY", order, () => { if (dead) { dead = false; throw new Error("session is dead"); } return { content: "answer" }; },
    async () => { order.push("send"); }, { resume }), "delivered");
  assert.deepEqual(order.slice(0, 3), ["run", "notice ⚠️ _session is dead — retrying automatically…_", "run again (retry)"]);
});

test("a stopped turn, a surface without the port and a failure that is no process death are never resumed", async () => {
  for (const [name, more, error] of [
    ["C_FLOW_NORESUME_STOPPED", { resume: { eligible: () => false, notice: () => assert.fail("no notice") } }, death()],
    ["C_FLOW_NORESUME_PORT", {}, death()],
    ["C_FLOW_NORESUME_PROVIDER", { resume: { eligible: () => true, notice: () => assert.fail("no notice") } }, Object.assign(new Error("usage limit"), { details: { engine: "claude", providerError: true } })],
  ] as const) {
    const order: string[] = [];
    assert.equal(await turnOn(name, order, () => { throw error; }, async () => { order.push("send"); }, more), "failed");
    assert.deepEqual(order, ["run", `reported ${error.message}`, "record failed", "release"]);
    assert.deepEqual(eventsIn(name).map(row => row.event), ["run_error"]);
  }
});

test("the second attempt continues the work or resends the message", async () => {
  const { resumedTurnRequest, CONTINUE_PROMPT } = await import("../src/gateway/turn-resume.ts");
  const request = { text: "do the thing", attachments: ["/tmp/a.png"], threadKey: "t" };
  assert.equal(resumedTurnRequest(request, undefined), request);
  assert.equal(resumedTurnRequest(request, "retry"), request);
  assert.deepEqual(resumedTurnRequest(request, "continue"), { text: CONTINUE_PROMPT, attachments: [], threadKey: "t" });
});
