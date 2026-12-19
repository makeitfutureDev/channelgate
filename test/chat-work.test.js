import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, symlink } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
const root = String(ensureTestEnv());
const { goalStatus, runChatWork, workIntent } = await import("../src/gateway/chat-work.js");
const { goalPrompt } = await import("../src/engines/goal-prompt.js");
const { quotaText, diagnostics, rememberFootprint, fileSizes } = await import("../src/gateway/chat-diagnostics.js");
const { chatHistory, recordExchange, rewind } = await import("../src/gateway/chat-checkpoints.js");
const { saveSession, clearSession, sessionGeneration } = await import("../src/gateway/sessions.js");
const { upsertChannelEntry, setUser } = await import("../src/config/store.js");
const { chatControl } = await import("../src/gateway/chat-controls.js");
const { effortsForModel } = await import("../src/engines/registry.js");
const { buildClaudeArgs } = await import("../src/engines/claude.js");
const { saveSettings } = await import("../src/config/settings.js");
saveSettings({ engine: "codex", engineEnabled: { claude: true, codex: true } });
const channelId = "C_WORK", authorId = "U_TEST", threadKey = "144.0";
await setUser(authorId, { approved: true, name: "Tester", isAdmin: true });
const { slug } = await upsertChannelEntry(channelId, { type: "channel", name: "work-test" });
const request = { channelId, authorId, threadKey, text: "history\n/goal check the tests", origin: "slack_foreground", chatInput: "/goal check the tests" };
const context = { intake: "slack-pipeline", actor: authorId, channelId, slug, sessionKey: threadKey, isAdmin: true, meta: { engine: "codex", model: "gpt-6.3-astra" } };
test("only explicit tasks select work modes, with native goal framing within CLI bounds", () => {
  for (const raw of ["discuss /goal later", "/goals", "/goal status", "/persistent off", "/doctor context", "/doctor", "/planned", "/memory"])
    assert.equal(workIntent(raw), null, raw);
  for (const raw of ["/goal verify", "/persistent verify", "/Goal\ncheck everything"])
    assert.equal(workIntent(raw)?.goal, true);
  for (const raw of ["/doctor fix", "/doctor prompt-audit src", "/doctor instructions", "/learn", "/plan a change"])
    assert.equal(workIntent(raw)?.review, true);
  assert.match(goalPrompt("claude", "prefix", "check"), /^\/goal check/);
  assert.match(goalPrompt("codex", "prefix", "check"), /create_goal/);
  const large = "é".repeat(90000);
  for (const engine of ["claude"]) {
    const prompt = goalPrompt(engine, large, "check");
    assert.ok(prompt.endsWith(large));
    assert.match(prompt, /CG_GOAL_CONTINUE/);
  }
  assert.ok(effortsForModel("codex", "gpt-6.3-astra").includes("persistent"));
  assert.ok(!effortsForModel("codex", "gpt-6.2-astra").includes("persistent"));
  assert.ok(!effortsForModel("claude", "gpt-6.3-astra").includes("persistent"));
});
test("persistent pins and resets via the same session setting on both intakes", async () => {
  for (const intake of ["slack-pipeline", "platform-ingest"]) {
    const output = [];
    for (const arg of ["on", "status", "off", "status"]) {
      await chatControl({ ...context, intake, lane: { isClearing: () => false, work: () => ({ active: [] }), waiting: async () => ({ count: 0 }) } }, "/persistent " + arg, async (reply) => output.push(reply));
    }
    assert.match(output[0], /is on/);
    assert.match(output[1], /is on/);
    assert.match(output[2], /is off/);
    assert.match(output[3], /is off/);
  }
  await chatControl({ ...context, meta: { engine: "codex", model: "gpt-6.2-astra" } }, "/persistent on", answer => assert.match(answer, /requires/));
});
test("only explicit continuation requests rerun, bounded and cancellable with cleanup after errors", async () => {
  let n = 0;
  const result = await runChatWork(request, async (next) => {
    n++;
    assert.match(goalStatus(channelId, threadKey), /active/);
    if (n > 1)
      assert.deepEqual(next.attachments, []);
    return { sessionId: "session", slug, engine: "codex", content: "working\nCG_GOAL_CONTINUE" };
  });
  assert.equal(n, 3);
  assert.match(result.content, /incomplete/);
  assert.match(goalStatus(channelId, threadKey), /No running/);
  await assert.rejects(runChatWork(request, async () => { throw Error("cancelled"); }), /cancelled/);
  assert.match(goalStatus(channelId, threadKey), /No running/);
  const aborted = AbortSignal.abort();
  let stopped = 0;
  await runChatWork({ ...request, signal: aborted }, async () => { stopped++; return { slug, sessionId: "session", content: "partial\nCG_GOAL_CONTINUE" }; });
  assert.equal(stopped, 1);
});
test("goal stop signals only its own run and refusals or interruptions never request a new pass", async () => {
  const parent = new AbortController();
  await runChatWork({ ...request, signal: parent.signal }, async (next) => {
    assert.match(goalStatus(channelId, "another", true), /No running/);
    assert.equal(next.signal?.aborted, false);
    assert.match(goalStatus(channelId, threadKey, true, "OTHER"), /Only/);
    assert.equal(next.signal.aborted, false);
    assert.match(goalStatus(channelId, threadKey, true, authorId), /Stopping/);
    assert.equal(next.signal?.aborted, true);
    assert.equal(parent.signal.aborted, false);
    return { sessionId: "session", slug, content: "partial\nCG_GOAL_CONTINUE" };
  });
  assert.match(goalStatus(channelId, threadKey), /No running/);
  for (const flag of ["interrupted", "engineRefused", "refused", "engineError", "loopWakeup"]) {
    let count = 0;
    await runChatWork(request, async () => {
      count++;
      return { sessionId: "session", slug, [flag]: true, content: "partial\nCG_GOAL_CONTINUE" };
    });
    assert.equal(count, 1, flag);
  }
});
test("history checkpoints are bounded, actor and session scoped, refuse busy rewinds, and forget discarded text", async () => {
  const thread = "222.0";
  await saveSession(slug, thread, "parent", "codex");
  const fixture = { ...context, sessionKey: thread, lane: { isClearing: () => false, work: () => ({ active: [] }), waiting: async () => ({ count: 0 }),
      beginClear: () => true, stopLoops: () => 0, reset: () => clearSession(slug, thread), endClear() { } } };
  for (const chatInput of ["first", "second"])
    recordExchange({ ...request, threadKey: thread, chatInput }, { slug, sessionId: "parent", content: "answer " + chatInput });
  assert.equal(chatHistory(channelId, thread, "other", slug, "parent"), "");
  assert.equal(chatHistory(channelId, thread, authorId, slug, "unrelated"), "");
  assert.match(await rewind(fixture, ""), /1–1/);
  assert.match(await rewind({ ...fixture, actor: "other" }, "1"), /No recent/);
  assert.match(await rewind({ ...fixture, lane: { ...fixture.lane, work: () => ({ active: [{}] }) } }, "1"), /Wait/);
  assert.match(await rewind(fixture, "1"), /Rewound/);
  const history = chatHistory(channelId, thread, authorId, slug, "", true);
  assert.match(history, /first/);
  assert.doesNotMatch(history, /second|check the tests/);
  await clearSession(slug, thread);
  assert.equal(chatHistory(channelId, thread, authorId, slug, "", true), "");
});
test("review tool allow-list, file-size checks, shared inventories and quota privacy", async () => {
  const args = buildClaudeArgs({ prompt: "review", sessionId: "x", isNewSession: true, reviewOnly: true });
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.ok(!args.includes("--no-session-persistence"));
  const dir = path.join(root, "docs");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "AGENTS.md"), "x".repeat(33000));
  await symlink("AGENTS.md", path.join(dir, "CLAUDE.md"));
  assert.deepEqual(await fileSizes(dir), ["CLAUDE.md (link)", "AGENTS.md 33000 B (large)"]);
  rememberFootprint(slug, threadKey, { generation: sessionGeneration(slug, threadKey), request: 101, gateway: 220, memory: 22,
    skills: ["public-guide"], connections: ["sheets"], skipped: 0, clean: false });
  assert.match(await diagnostics(context, "context"), /101 B.*220 B/);
  assert.match(await diagnostics(context, "skills"), /public-guide/);
  assert.match(await diagnostics(context, "mcp"), /sheets/);
  const quota = quotaText([{ provider: "codex", account: "private", windows: [{ label: "weekly", usedPercent: 42 }] }], "codex");
  assert.equal(quota, "Quota · weekly 42% used");
});

test("shared platform controls exclude reactions and refuse to change effort with pending work", async () => {
  const { createConversationControls } = await import("../src/platforms/conversation-controls.js");
  const controls = createConversationControls();
  const replies = [];
  const input = { ...context, message: { conversationId: channelId, userId: authorId, text: "/persistent on" },
    reply: async text => replies.push(text), pendingForSession: async () => ({ count: 1 }) };
  assert.equal(await controls.command(input), true);
  assert.match(replies.pop(), /Wait/);
  assert.equal(await controls.command({ ...input, message: { ...input.message, trigger: "reaction" } }), false);
  assert.equal(await controls.command({ ...input, message: { ...input.message, text: "/goal verify" } }), false);
  assert.equal(await controls.command({ ...input, message: { ...input.message, text: "/doctor" } }), true);
  assert.match(replies.pop(), /Runtime/);
});
