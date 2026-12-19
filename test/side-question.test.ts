// Side questions (`/btw`): src/gateway/side-question.ts
// and its place in the turn pipeline. The fork itself is the harness's (claude --fork-session
// --no-session-persistence, codex exec fork --ephemeral; test/claude-args.test.js and the Codex argv
// golden); here: what is refused before anything runs, what the turn pipeline is asked for, what
// is posted and billed, and that nothing is left behind under the thread.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const side = await import("../src/gateway/side-question.ts");
const { saveSession, getSession } = await import("../src/gateway/sessions.js");
const { setThreadModel, setThreadEffort } = await import("../src/gateway/thread-engine.js");
const { originGate, SIDE_QUESTION_KEY_MARK } = await import("../src/gateway/run-stages/origin.ts");
const { buildClaudeArgs, CLAUDE_SIDE_QUESTION_TOOLS } = await import("../src/engines/claude.js") as any;
const { upsertChannelEntry } = await import("../src/config/store.js") as any;

const CHANNEL = "C_BTW";
const SLUG: string = (await upsertChannelEntry(CHANNEL, { name: "btw-room", type: "channel" })).slug;
let seq = 0;
const thread = () => `1700.${String(++seq).padStart(4, "0")}`;

function harness(answer: Record<string, any> | ((req: Record<string, any>) => Promise<Record<string, any>>) = { content: "It is checking the parser." }) {
  const runs: Record<string, any>[] = [], posts: string[] = [], usage: Record<string, any>[] = [];
  return {
    runs, posts, usage,
    runMessage: async (request: Record<string, any>) => {
      runs.push(request);
      // The pipeline saves the fork's session row under its own key while it runs.
      await saveSession(SLUG, request.threadKey as string, "fork-session-id", "claude");
      return typeof answer === "function" ? answer(request) : answer;
    },
    recordUsage: async (row: Record<string, any>) => { usage.push(row); },
    post: async (text: string) => { posts.push(text); },
  };
}

async function ask(h: ReturnType<typeof harness>, fields: Record<string, any>) {
  return side.askSideQuestion({ channelId: CHANNEL, slug: SLUG, authorId: "U_ANA", post: h.post, runMessage: h.runMessage, recordUsage: h.recordUsage,
    sessionKey: "", question: "what is the failing test checking?", ...fields });
}

test("a question with nothing to ask about is refused before anything runs", async () => {
  side.resetSideQuestions();
  const h = harness();
  assert.deepEqual(await ask(h, { sessionKey: thread(), question: "   " }), { refused: side.SIDE_QUESTION_USAGE });
  assert.deepEqual(await ask(h, { sessionKey: thread(), question: "x".repeat(side.SIDE_QUESTION_MAX_CHARS + 1) }), { refused: side.SIDE_QUESTION_TOO_LONG });
  assert.deepEqual(await ask(h, { sessionKey: "" }), { refused: side.SIDE_QUESTION_NO_SESSION });
  assert.deepEqual(await ask(h, { sessionKey: thread() }), { refused: side.SIDE_QUESTION_NO_SESSION }, "a thread without a session");
  // A harness that cannot fork a session is named, never tried.
  const key = thread();
  await saveSession(SLUG, key, "qwen-session", "qwen");
  const refused = await ask(h, { sessionKey: key });
  assert.ok("refused" in refused && /cannot fork a conversation/.test(refused.refused), JSON.stringify(refused));
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.posts, []);
});

test("Antigravity gets only the caller's visible text when it cannot fork", async () => {
  const { recordExchange } = await import("../src/gateway/chat-checkpoints.ts");
  const key = thread();
  await saveSession(SLUG, key, "agy-parent", "agy");
  recordExchange({ channelId: CHANNEL, threadKey: key, authorId: "U_ANA", origin: "slack_foreground",
    text: "gateway-only preamble", chatInput: "which test?" }, { sessionId: "agy-parent", slug: SLUG, content: "parser test" });
  const h = harness();
  assert.ok("refused" in await ask(h, { sessionKey: key, authorId: "U_OTHER" }));
  const started = await ask(h, { sessionKey: key });
  assert.ok("started" in started);
  await started.done;
  assert.equal(h.runs.length, 1);
  assert.match(h.runs[0].text, /parser test/);
  assert.doesNotMatch(h.runs[0].text, /gateway-only preamble/);
  assert.equal(await getSession(SLUG, key), "agy-parent");
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: the question runs as a fork of the thread's session on its own runtime, answers beside it, and leaves nothing behind`, async () => {
    side.resetSideQuestions();
    const key = thread();
    await saveSession(SLUG, key, `${engine}-parent`, engine);
    await setThreadModel(SLUG, key, engine === "claude" ? "opus" : "gpt-6.1-terra");
    await setThreadEffort(SLUG, key, "high");
    const h = harness({ content: "It checks that the parser keeps quotes.", engine, model: "m-1", usage: { input_tokens: 10, output_tokens: 5 } });
    const started = await ask(h, { sessionKey: key });
    assert.ok("started" in started);
    await started.done;
    assert.equal(h.runs.length, 1);
    const run = h.runs[0];
    assert.match(run.threadKey, new RegExp(`^${key.replace(".", "\\.")}${SIDE_QUESTION_KEY_MARK.replace(/[-]/g, "\\-")}[0-9a-f]{8}$`));
    assert.equal(run.settingsThreadKey, key);
    assert.equal(run.admissionThreadKey, key);
    assert.equal(run.origin, "side_question");
    assert.equal(run.forkSourceSessionId, `${engine}-parent`);
    assert.equal(run.preferCold, true);
    assert.deepEqual(run.overrides, { engine, model: engine === "claude" ? "opus" : "gpt-6.1-terra", effort: "high" });
    assert.ok(run.signal instanceof AbortSignal);
    assert.match(run.text, /Side question/);
    assert.match(run.text, /what is the failing test checking\?$/);
    assert.deepEqual(h.posts, [`${side.SIDE_ANSWER_LEAD}\n\nIt checks that the parser keeps quotes.`]);
    assert.equal(h.usage.length, 1);
    assert.equal(h.usage[0].taskKind, "side-question");
    assert.equal(h.usage[0].authorId, "U_ANA");
    // The thread's own session is untouched, and the fork's key holds no row any more.
    assert.equal(await getSession(SLUG, key), `${engine}-parent`);
    assert.equal(await getSession(SLUG, run.threadKey), null);
    const events = getDb().prepare("SELECT event FROM events WHERE event LIKE 'side_question_%' ORDER BY id DESC LIMIT 2").all().map((row: any) => row.event);
    assert.deepEqual(events, ["side_question_answered", "side_question_asked"]);
  });
}

test("Claude Code's fork is billed for its own tokens, never the session's running total it inherits", async () => {
  side.resetSideQuestions();
  const key = thread();
  await saveSession(SLUG, key, "claude-parent", "claude");
  const h = harness({ content: "ok", engine: "claude", runtimeModel: "claude-sonnet-4-5", costUSD: 42,
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    raw: { total_cost_usd: 42, modelUsage: { x: {} }, kept: 1 } });
  const started = await ask(h, { sessionKey: key });
  assert.ok("started" in started);
  await started.done;
  const billed = h.usage[0].result;
  assert.notEqual(billed.costUSD, 42);
  assert.ok(billed.costUSD === null || billed.costUSD < 1, String(billed.costUSD));
  assert.deepEqual(billed.raw, { kept: 1 });
});

test("one side question at a time per thread; a failed or refused fork is said in the thread", async () => {
  side.resetSideQuestions();
  const key = thread();
  await saveSession(SLUG, key, "codex-parent", "codex");
  let release: (value: Record<string, any>) => void = () => {};
  const h = harness(() => new Promise((resolve) => { release = resolve; }));
  const first = await ask(h, { sessionKey: key });
  assert.ok("started" in first);
  assert.deepEqual(await ask(h, { sessionKey: key }), { refused: side.SIDE_QUESTION_BUSY });
  release({ content: "" });
  await first.done;
  assert.match(h.posts.at(-1) || "", /could not be answered: the harness returned no answer/);
  // The pipeline's own refusal (another lane, a /sudo thread, a changed session) is posted as it is.
  const refusal = Object.assign(new Error("This thread's conversation runs outside the channel container."), { code: "side_question_refused" });
  const refusing = harness(async () => { throw refusal; });
  const again = await ask(refusing, { sessionKey: key });
  assert.ok("started" in again);
  await again.done;
  assert.deepEqual(refusing.posts, ["This thread's conversation runs outside the channel container."]);
});

test("the turn pipeline accepts the side_question origin only for a fork under the thread's own key", async () => {
  const base = { channelId: CHANNEL, authorId: "U_ANA", text: "q", origin: "side_question" };
  const good = { ...base, threadKey: `t1${SIDE_QUESTION_KEY_MARK}abcd1234`, settingsThreadKey: "t1", forkSourceSessionId: "s" };
  assert.equal((await originGate(good as any)).sideQuestion, true);
  await assert.rejects(originGate({ ...good, forkSourceSessionId: "" } as any), /forks the session/);
  await assert.rejects(originGate({ ...good, settingsThreadKey: "" } as any), /forks the session/);
  await assert.rejects(originGate({ ...good, threadKey: "t2::btw-abcd1234" } as any));
  await assert.rejects(originGate({ ...good, threadKey: "t1::agent-abcd1234" } as any), /forks the session/);
  await assert.rejects(originGate({ ...good, threadKey: "t1" } as any), /forks the session/);
  assert.equal((await originGate({ ...base, origin: "slack_foreground", threadKey: "t1" } as any)).sideQuestion, false);
});

test("Claude Code's side question forks without saving and reads only", () => {
  const args = buildClaudeArgs({ prompt: "q", sessionId: "new-id", isNewSession: true, forkSourceSessionId: "parent", cwd: "/w", sideQuestion: true });
  const at = args.indexOf("--tools");
  assert.ok(args.includes("--fork-session"));
  assert.ok(args.includes("--no-session-persistence"));
  assert.equal(args[at + 1], CLAUDE_SIDE_QUESTION_TOOLS.join(","));
  assert.deepEqual([...CLAUDE_SIDE_QUESTION_TOOLS], ["Read", "Grep", "Glob"]);
  assert.throws(() => buildClaudeArgs({ prompt: "q", sessionId: "s", isNewSession: false, cwd: "/w", sideQuestion: true }), /forks the thread's session/);
});
