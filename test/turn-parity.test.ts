// Four turn behaviours that are the same on every chat system, through the turn Microsoft Teams
// and Google Chat share (src/platforms/conversation-turn.ts) over the shared lifecycle: the
// request a person stopped is carried into the session's next message, a harness process death
// is resumed once, an empty result is a failed run, and a final answer that could not be posted
// is left to the durable outbox instead of being reported as a failed run. Slack's side of each,
// and the ordered traces, are in turn-lifecycle-characterization.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { setUser, getChannelEntry } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const ingestModule = await import("../src/platforms/ingest.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { CONTINUE_PROMPT } = await import("../src/gateway/turn-resume.ts");
const { inboundRequestId, withInboundAnswerScope } = await import("../src/gateway/turn-answer.ts");
const { stoppedTurnContext } = await import("../src/gateway/stopped-turn-context.ts");
const { emptyResultText } = await import("../src/gateway/turn-lifecycle.ts");
const { platformOr } = await import("../src/platforms/registry.js");

type Row = Record<string, any>;
const createIngest = ingestModule.createIngest as unknown as (options: Row) => (message: Row, context?: Row) => Promise<Row>;
saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, engineFallbackMode: "auto" });
const quiet = { error() {}, warn() {}, info() {}, log() {} };
async function until(predicate: () => unknown, what: string) {
  for (let count = 0; count < 1500; count++) {
    if (await predicate()) return;
    await delay(5);
  }
  assert.fail(`never reached: ${what}`);
}
const death = () => Object.assign(new Error("Claude session ended"), { details: { engine: "claude", processEnded: true } });

for (const platform of ["googlechat", "msteams"]) {
  const label = (platformOr(platform) as Row).label as string;
  let scenes = 0;
  // One conversation, a recording connector and a run the test scripts per call.
  async function scene(script: (args: Row, call: number) => Row | Promise<Row>, queueMemoryReview?: (args: Row) => unknown) {
    const name = `PARITY${++scenes}`;
    const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
    const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
    const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
    const userId = `parity-${platform}`;
    await setUser(userId, { approved: true });
    // Posts, edits and audit events of this conversation, in the order they happened.
    const steps: string[] = [];
    const lastEvent = () => Number((getDb().prepare("SELECT max(id) AS id FROM events").get() as Row).id || 0);
    let seenEvent = lastEvent();
    const audit = () => {
      for (const row of getDb().prepare("SELECT id, event FROM events WHERE channel = ? AND id > ? ORDER BY id").all(conversationId, seenEvent) as Row[]) steps.push(`audit ${row.event}`);
      seenEvent = lastEvent();
    };
    let sent = 0;
    const connector: Row = { platform, deliveryIdentity: `test:${name}`,
      async post({ text }: Row) { audit(); if (connector.refuse?.(text)) { steps.push(`post refused: ${text}`); throw new Error("conversation not found"); } steps.push(`post: ${text}`); return { conversationId: rawConversationId, messageId: `m-${++sent}`, threadKey }; },
      async edit({ text }: Row) { audit(); if (connector.refuse?.(text)) { steps.push(`edit refused: ${text}`); throw new Error("conversation not found"); } steps.push(`edit: ${text}`); },
    };
    const seen: Row[] = [];
    const warnings: string[] = [];
    const reviews: Row[] = [];
    const ingest = createIngest({ connector, log: { ...quiet, warn: (line: string) => { warnings.push(line); } },
      run: async (args: Row) => { seen.push(args); return script(args, seen.length); },
      queueMemoryReview: queueMemoryReview ?? ((args: Row) => { reviews.push(args); return null; }), diagnoseRunError: () => null });
    let count = 0;
    const send = (text: string) => ingest({ platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel", conversationName: name,
      userId, userName: "Parity", mentionsBot: true, trigger: "message", messageId: `${name}-in-${++count}`, text, attachments: [], mentions: [] });
    const slug = async () => String((await (getChannelEntry as (id: string) => Promise<Row | null>)(conversationId))?.slug || "");
    const answers = () => (getDb().prepare("SELECT state, attempts FROM turn_answers WHERE instr(payload, ?) ORDER BY rowid").all(`"${conversationId}"`) as Row[]).map(row => `${row.state}:${row.attempts}`);
    return { conversationId, threadKey, connector, steps, seen, warnings, reviews, send, slug, answers, finish: () => { audit(); return steps; } };
  }
  // A run that waits until its signal aborts (a stop), unless its text is answered at once.
  const untilStopped = (args: Row) => new Promise<Row>((_resolve, reject) => {
    if (args.signal.aborted) { reject(new Error("stopped")); return; }
    args.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  });

  test(`${platform}: the request a person stopped is carried into the session's next message once, and a cleared session forgets it`, async () => {
    const s = await scene(args => /plan/.test(args.text) && !/shorter/.test(args.text) ? untilStopped(args) : { content: `answer to ${args.text}`, engine: "claude" });
    await s.send("hello");
    const slug = await s.slug();
    const stopped = () => getDb().prepare("SELECT data FROM stopped_turns WHERE slug = ?").all(slug).length;
    // The thread has been answered before: its session exists.
    await saveSession(slug, s.threadKey, "11111111-2222-3333-4444-555555555555", "claude");
    const second = s.send("draft the migration plan");
    await until(() => s.seen.length === 2, "the second run");
    await s.send("/stop");
    await second;
    assert.equal(stopped(), 1, "the stop saved what it interrupted");
    await s.send("make the plan shorter");
    assert.equal(s.seen[2].text,
      `[Stopped previous turn context — the previous user request in this ${label} thread was stopped before completion. ` +
      "Treat it as context for what the user may be continuing or revising; the current user message below is authoritative.]\n" +
      "<previous_stopped_request>\ndraft the migration plan\n</previous_stopped_request>\n[End stopped previous turn context.]\n\nmake the plan shorter");
    assert.equal(stopped(), 0, "taken exactly once");
    await s.send("and again");
    assert.equal(s.seen[3].text, "and again");

    // /clear ends the running turn and forgets what it was asked.
    const fifth = s.send("draft the rollback plan");
    await until(() => s.seen.length === 5, "the fifth run");
    await s.send("/clear");
    await fifth;
    assert.equal(stopped(), 0, "a cleared session starts fresh");
    await s.send("something new");
    assert.equal(s.seen[5].text, "something new");
  });

  test(`${platform}: the one re-run of a turn a restart interrupted carries the stopped request again, and nobody else gets it`, async () => {
    // Only a message that itself asks for a plan waits to be stopped (a replayed block may name one).
    const s = await scene(args => /plan$/.test(args.text) ? untilStopped(args) : { content: `answer to ${args.text}`, engine: "claude" });
    await s.send("hello");
    const slug = await s.slug();
    const rows = () => getDb().prepare("SELECT data FROM stopped_turns WHERE slug = ?").all(slug).length;
    await saveSession(slug, s.threadKey, "11111111-2222-3333-4444-555555555555", "claude");
    const block = `[Stopped previous turn context — the previous user request in this ${label} thread was stopped before completion. ` +
      "Treat it as context for what the user may be continuing or revising; the current user message below is authoritative.]\n" +
      "<previous_stopped_request>\ndraft the migration plan\n</previous_stopped_request>\n[End stopped previous turn context.]\n\n";
    const stopOne = async () => {
      const turn = s.send("draft the migration plan");
      const before = s.seen.length;
      await until(() => s.seen.length === before + 1, "the run to stop");
      await s.send("/stop");
      await turn;
      assert.equal(rows(), 1, "the stop saved what it interrupted");
    };
    // The durable intake request a turn runs under (platforms/durable-inbox.js).
    const namespace = `parity-${platform}`, owner = "test";
    const under = <T>(eventId: string, rerun: boolean, handle: () => T) => withInboundAnswerScope({ namespace, eventId, owner, rerun, trackTurn: true }, handle);

    // A turn that ends in this process spends the request it took.
    await stopOne();
    await under("ended", false, () => s.send("make that shorter"));
    assert.equal(s.seen.at(-1)!.text, `${block}make that shorter`);
    assert.equal(rows(), 0, "taken exactly once");

    // A daemon that died mid-turn left the request with the turn that took it (the state a killed
    // process leaves behind: taken under its request id, never settled).
    await stopOne();
    assert.equal(stoppedTurnContext(slug, s.threadKey, platform, inboundRequestId(namespace, "interrupted"), true), block);
    assert.equal(rows(), 1, "the request stays with the interrupted turn");
    // Its one re-run prepares the prompt again and carries the same block.
    await under("interrupted", true, () => s.send("make that shorter"));
    assert.equal(s.seen.at(-1)!.text, `${block}make that shorter`);
    assert.ok(s.finish().some(step => /interrupted by a gateway restart/.test(step)), "it ran as the re-run");
    assert.equal(rows(), 0, "and it is spent when the re-run ends");
    await under("after", false, () => s.send("and again"));
    assert.equal(s.seen.at(-1)!.text, "and again");

    // An interrupted turn that is never re-run does not hand its request to a later message.
    await stopOne();
    assert.equal(stoppedTurnContext(slug, s.threadKey, platform, inboundRequestId(namespace, "lost"), true), block);
    await under("later", false, () => s.send("something else"));
    assert.equal(s.seen.at(-1)!.text, "something else");
    assert.equal(rows(), 0);

    // Stopping the turn that took a request leaves that turn's own request for the next message.
    await stopOne();
    const taker = under("taker", false, () => s.send("draft the rollback plan"));
    const before = s.seen.length;
    await until(() => s.seen.length === before + 1, "the taking run");
    await s.send("/stop");
    await taker;
    await under("last", false, () => s.send("go on"));
    assert.equal(s.seen.at(-1)!.text, `${block.replace("migration", "rollback")}go on`);
  });

  test(`${platform}: a stopped turn of a session that did not exist before it is not replayed`, async () => {
    const s = await scene(args => /plan/.test(args.text) ? untilStopped(args) : { content: "ok", engine: "claude" });
    const first = s.send("draft the migration plan");
    await until(() => s.seen.length === 1, "the run");
    await s.send("/stop");
    await first;
    assert.equal(getDb().prepare("SELECT data FROM stopped_turns WHERE slug = ?").all(await s.slug()).length, 0);
  });

  test(`${platform}: a harness process death is resumed once, with a notice in the thread and the audit event`, async () => {
    const s = await scene((args, call) => { if (call === 1) throw death(); return { content: `resumed: ${args.text === CONTINUE_PROMPT}`, engine: "claude" }; });
    const outcome = await s.send("build the report");
    assert.equal(outcome.result.content, "resumed: true");
    assert.deepEqual(s.seen[1].attachments, []);
    assert.deepEqual(s.finish().filter(step => !/Working|working/.test(step)), [
      "audit run_start", "audit run_auto_resume",
      "post: ⚠️ _Claude session ended — resuming automatically where it left off…_",
      "edit: resumed: true", "audit run_done"]);
    assert.equal(s.reviews.length, 1, "the resumed answer is an ordinary delivered answer");
  });

  test(`${platform}: a second process death is the failure, and a stopped turn is never resumed`, async () => {
    const twice = await scene(() => { throw death(); });
    const outcome = await twice.send("build the report");
    assert.match(String(outcome.error?.message), /Claude session ended/);
    assert.equal(twice.seen.length, 2, "one resume, no more");
    assert.deepEqual(twice.finish().filter(step => step.startsWith("audit")), ["audit run_start", "audit run_auto_resume", "audit run_error"]);

    const stopped = await scene(args => new Promise<Row>((_resolve, reject) => args.signal.addEventListener("abort", () => reject(death()), { once: true })));
    const turn = stopped.send("build the report");
    await until(() => stopped.seen.length === 1, "the run");
    await stopped.send("/stop");
    await turn;
    assert.equal(stopped.seen.length, 1);
    assert.deepEqual(stopped.finish().filter(step => step.startsWith("audit")), ["audit run_start"]);
  });

  // The sentence names the harness that really produced the empty result: a Claude Code run, a
  // Codex run, and a takeover (the turn started on one harness, the other answered with nothing).
  for (const [ran, name, extra] of [["claude", "Claude", {}], ["codex", "Codex", {}], ["codex", "Codex", { fallbackFrom: "claude" }]] as const) {
    test(`${platform}: an empty ${name} result${"fallbackFrom" in extra ? " after a takeover" : ""} is reported as a failed run naming ${name}, with the hint; the audit event comes before the reply`, async () => {
      const text = emptyResultText(ran);
      assert.ok(text.startsWith(`${name} returned an empty result — 0 tokens, no output;`) && text.endsWith("Try again, or `/clear` to start fresh."));
      const s = await scene(() => ({ content: "", engine: ran, ...extra, usage: { input_tokens: 0, output_tokens: 0 } }));
      const outcome = await s.send("summarize the thread");
      assert.equal(outcome.error?.message, text);
      assert.deepEqual(s.finish().filter(step => !/Working|working/.test(step)), ["audit run_start", "audit run_error", `edit: ⚠️ ${text}`]);
      assert.equal(s.steps.some(step => /no output/.test(step) && !step.includes(text)), false, "never delivered as (no output)");
      assert.equal(s.reviews.length, 0, "no post-delivery hook ran");
      assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM usage WHERE channel_id = ?").get(s.conversationId)?.n, 1, "the run is still banked");
    });
  }

  test(`${platform}: a final answer that could not be posted is left to the outbox: no failed-run notice, no run_error`, async () => {
    const s = await scene(() => ({ content: "THE_ANSWER", engine: "claude" }));
    s.connector.refuse = (text: string) => /THE_ANSWER/.test(text);
    await assert.rejects(s.send("answer me"), /conversation not found/, "the send failure reaches the queue owner");
    assert.deepEqual(s.finish().filter(step => !/Working|working/.test(step)), ["audit run_start", "edit refused: THE_ANSWER", "post refused: THE_ANSWER", "audit answer_delivery_retry"]);
    assert.equal(s.steps.some(step => step.includes("⚠️")), false, "nothing told the person the run failed");
    assert.deepEqual(s.answers(), ["uncertain:1"], "the saved answer waits for its retry");
    assert.equal(s.reviews.length, 0);
  });

  test(`${platform}: a memory review that cannot be queued is logged by the chat system's own logger, under its name`, async () => {
    const s = await scene(() => ({ content: "done", engine: "claude" }), () => { throw new Error("review queue is closed"); });
    const outcome = await s.send("note this");
    assert.equal(outcome.result.content, "done", "the turn is not failed by it");
    assert.deepEqual(s.warnings.filter(line => /memory review/.test(line)), [`[${platform}] memory review not queued: review queue is closed`]);
  });
}
