import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { createIngest, createConversationProgress } = await import("../src/platforms/ingest.js");
const { makeInbound } = await import("../src/platforms/inbound.js");
const { platformOr } = await import("../src/platforms/registry.js");
const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { createTeamsConnector } = await import("../src/platforms/msteams/connector.js");
const { footerText } = await import("../src/slack/footer.js");
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

for (const engine of ["claude", "codex"]) {
  test(`Teams ${engine} tags the authenticated requester once after channel/group answers and skips DMs`, async () => {
    const userId = `29:requester-${engine}`;
    await setUser(userId, { approved: true, replyMentions: true });
    for (const kind of ["channel", "group", "dm"]) {
      for (const [failEdit, content] of [[false, "Answer."], [true, "Answer."], [false, "Answer line.\n".repeat(1000)], [true, "Answer line.\n".repeat(1000)]]) {
        const wire = [];
        const connector = createTeamsConnector({ capabilities: platformOr("msteams").capabilities, api: {
          // The authenticated sender is known even when a roster is unavailable.
          listMembers: async () => { throw new Error("roster unavailable"); },
          sendActivity: async (id, body) => { wire.push(body); return { messageId: "123" }; },
          updateActivity: async (id, messageId, body) => { if (failEdit) throw new Error("deleted"); wire.push(body); },
        }, log: { warn() {} } });
        const result = { content, engine, model: engine === "claude" ? "opus" : "gpt-6.1-sol" };
        await createIngest({ connector, run: async () => result })(makeInbound({
          platform: "msteams", kind, conversationId: `19:requester-${engine}-${kind}-${failEdit}@thread.${kind === "channel" ? "tacv2" : "v2"}`,
          threadKey: kind === "channel" ? "123456" : "", messageId: "request-message", userId, userName: "Developer", mentionsBot: kind !== "dm", text: "hello",
        }));
        const answers = wire.slice(1);
        const last = answers.at(-1);
        const mentions = answers.flatMap(body => body.entities || []);
        assert.ok(content.length < 8000 ? answers.length === 1 : answers.length > 1);
        assert.ok(answers.every(body => body.text.length <= platformOr("msteams").capabilities.maxMessageChars));
        assert.equal(mentions.length, kind === "dm" ? 0 : 1);
        if (kind !== "dm") {
          assert.ok(last.text.endsWith("\n\n<at>Developer</at>") || last.text === "<at>Developer</at>");
          assert.deepEqual(last.entities, [{ type: "mention", text: "<at>Developer</at>", mentioned: { id: userId, name: "Developer" } }]);
          assert.ok(answers.slice(0, -1).every(body => !body.text.includes("<at>Developer</at>")));
        }
        assert.equal(last.attachments[0].content.body[1].text, footerText(result));
        assert.equal(wire[0].entities?.length || 0, 0, "working placeholder has no requester notification");
      }
    }
  });
}

test("long Teams answers keep statistics once in the final chunk and preserve the reply thread", async () => {
  await setUser("details-long", { approved: true });
  const posted = []; const edited = [];
  const connector = { platform: "msteams", post: async (body) => {
    posted.push(body); return { messageId: "123", conversationId: body.conversationId, threadKey: body.threadKey };
  }, edit: async (body) => edited.push(body) };
  const result = { content: "answer word\n".repeat(2000), engine: "codex", model: "gpt-6.1-sol", usage: { input_tokens: 100, output_tokens: 200 }, durationMs: 1000, costUSD: 0.01 };
  const ingest = createIngest({ connector, run: async () => result });
  await ingest(makeInbound({ platform: "msteams", kind: "channel", conversationId: "19:details-long@thread.tacv2", threadKey: "123456", userId: "details-long", mentionsBot: true, text: "long answer" }));
  const answerChunks = [edited[0], ...posted.slice(1)];
  assert.ok(answerChunks.length > 1);
  assert.ok(answerChunks.every((body) => body.text.length <= platformOr("msteams").capabilities.maxMessageChars));
  assert.equal(answerChunks.filter((body) => body.footer).length, 1);
  assert.equal(answerChunks.at(-1).footer, footerText(result));
  assert.ok(answerChunks.every((body) => !body.text.includes(footerText(result))));
  assert.ok(posted.every((body) => body.threadKey === "123456"));
});

for (const engine of ["claude", "codex"]) {
  test(`Teams ${engine} final answer carries Slack statistics through edit and post fallback`, async () => {
    await setUser(`details-${engine}`, { approved: true });
    saveSettings({ showMessageCost: false });
    const result = { content: "Answer.", engine, model: engine === "claude" ? "opus[1m]" : "gpt-6.1-sol", durationMs: 77000,
      usage: { input_tokens: 920200, output_tokens: 2000 }, contextTokens: 120_000, contextWindow: 1_000_000,
      costUSD: 0.31, runtime: { image: "channelgate/runtime:latest" } };
    for (const failEdit of [false, true]) {
      const sent = []; const edited = [];
      const connector = createTeamsConnector({ capabilities: platformOr("msteams").capabilities, api: {
        listMembers: async () => [],
        sendActivity: async (id, body) => { sent.push(body); return { messageId: "123" }; },
        updateActivity: async (id, messageId, body) => { if (failEdit) throw Error("deleted"); edited.push(body); },
      } });
      const ingest = createIngest({ connector, run: async (args) => {
        assert.equal(typeof args.onRuntimeResolved, "function");
        args.onRuntimeResolved({ engine, model: result.model });
        await flush();
        return result;
      }, log: { warn() {} } });
      await ingest(makeInbound({ platform: "msteams", kind: "dm", conversationId: `19:details-${engine}-${failEdit}@thread.v2`, userId: `details-${engine}`, text: "hello" }));
      const answer = failEdit ? sent.at(-1) : edited.at(-1);
      assert.equal(answer.text, "Answer.");
      const card = answer.attachments[0].content;
      assert.equal(answer.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
      assert.equal(card.body[0].minHeight, "8px");
      const stats = card.body[1];
      assert.equal(stats.text, footerText(result));
      assert.equal(stats.size, "Small");
      assert.equal(stats.isSubtle, true);
      assert.equal(stats.wrap, true);
      assert.match(stats.text, /ctx: 120k \/ 1M, 12%$/);
      assert.doesNotMatch(stats.text, /77s|920\.2k/);
      assert.doesNotMatch(stats.text, /channelgate\/runtime:latest/);
      assert.doesNotMatch(stats.text, /\$/);
      assert.equal(sent.length, failEdit ? 2 : 1);
    }
    saveSettings({ showMessageCost: true });
  });
}

test("Google Chat progress exposes current model and app names, coalesces bursts and drains before the answer", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const edits = []; let release;
  const progress = createConversationProgress({ adapter: platformOr("googlechat"), message: { rawConversationId: "wire" }, placeholder: { messageId: "123" }, connector: {
    edit: async (body) => { edits.push(body); if (edits.length === 3) await new Promise((r) => { release = r; }); },
  } });
  progress.runtime({ engine: "claude", model: "opus[1m]" }); await flush();
  assert.match(edits[0].text, /Opus 1M/);
  progress.event({ kind: "tool_use", name: "mcp__composio-agent__GMAIL_FETCH_EMAILS", target: "secret-target", input: { token: "secret-input" } });
  t.mock.timers.tick(2999); await flush(); assert.equal(edits.length, 1);
  t.mock.timers.tick(1); await flush();
  assert.match(edits[1].text, /Using composio-agent · GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(edits[1].text, /secret/);
  for (let i = 0; i < 100; i++) progress.event({ kind: "tool_use", name: `tool_${i}` });
  progress.runtime({ engine: "codex", model: "gpt-6.1-sol" });
  progress.event({ kind: "tool_result", name: "mcp__composio-agent__GMAIL_FETCH_EMAILS", status: "failed", result: "secret-output" });
  t.mock.timers.tick(3000); await flush();
  assert.equal(edits.length, 3);
  assert.match(edits[2].text, /gpt-6\.1-sol \(medium\) · Error in composio-agent · GMAIL_FETCH_EMAILS/);
  assert.doesNotMatch(edits[2].text, /secret/);
  progress.event({ kind: "thinking", summary: "secret-reasoning" });
  t.mock.timers.tick(60000); await flush(); assert.equal(edits.length, 3, "only one write in flight");
  let stopped = false;
  const stop = progress.stop().then(() => { stopped = true; }); await flush(); assert.equal(stopped, false);
  release(); await stop;
  progress.event({ kind: "tool_use", name: "late" });
  progress.runtime({ engine: "claude", model: "sonnet" });
  t.mock.timers.tick(60000); await flush(); assert.equal(edits.length, 3, "no status can overwrite the final answer");
});

test("Google Chat quiet progress keeps the model, heartbeat and aliased subagent count", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const edits = [];
  const progress = createConversationProgress({ adapter: platformOr("googlechat"), message: { rawConversationId: "wire" }, placeholder: { messageId: "123" }, connector: { edit: async (body) => edits.push(body) } });
  progress.runtime({ engine: "codex" }); await flush();
  progress.event({ kind: "runtime_model", model: "gpt-6.1-sol" });
  progress.event({ kind: "agent_activity", id: "a", aliasIds: ["b"], status: "running" });
  progress.event({ kind: "agent_activity", id: "b", status: "running" });
  t.mock.timers.tick(30000); await flush();
  assert.match(edits.at(-1).text, /gpt-6\.1-sol/);
  assert.doesNotMatch(edits.at(-1).text, /default/);
  assert.match(edits.at(-1).text, /30s elapsed.*1 subagent\(s\) running\. Still connected/);
  progress.event({ kind: "agent_activity", id: "b", status: "completed" });
  t.mock.timers.tick(3000); await flush();
  assert.match(edits.at(-1).text, /0 subagent/);
  await progress.stop();
});

for (const engine of ["claude", "codex"]) {
  test(`Teams ${engine} leaves only answer, requester and footer after a failed placeholder edit`, async () => {
    const userId = `29:clean-${engine}`;
    await setUser(userId, { approved: true, replyMentions: true });
    const visible = new Map(); const calls = []; let sequence = 0;
    const connector = createTeamsConnector({ capabilities: platformOr("msteams").capabilities, api: {
      listMembers: async () => [],
      sendActivity: async (id, body) => { const messageId = String(++sequence); visible.set(messageId, body); calls.push(`post:${messageId}`); return { messageId }; },
      updateActivity: async () => { throw new Error("edit unavailable"); },
      deleteActivity: async (id, messageId) => { calls.push(`delete:${messageId}`); visible.delete(messageId); },
    } });
    const result = { content: "Answer.", engine, model: engine === "claude" ? "opus" : "gpt-6.1-sol" };
    await createIngest({ connector, run: async args => {
      args.onRuntimeResolved({ engine, model: result.model });
      args.onEvent({ kind: "tool_result", name: "binbash -lc cat instructions", status: "completed" });
      args.onDelta("answer"); await flush();
      assert.equal(visible.size, 1);
      assert.equal([...visible.values()][0].text, "_⏳ Agent is working…_");
      return result;
    } })(makeInbound({ platform: "msteams", kind: "channel", conversationId: `19:clean-${engine}@thread.tacv2`,
      threadKey: "123456", userId, userName: "Developer", mentionsBot: true, text: "hello" }));
    assert.deepEqual(calls, ["post:1", "post:2", "delete:1"]);
    assert.equal(visible.size, 1);
    const answer = [...visible.values()][0];
    assert.equal(answer.text, "Answer.\n\n<at>Developer</at>");
    assert.equal(answer.entities[0].mentioned.id, userId);
    assert.equal(answer.attachments[0].content.body[1].text, footerText(result));
  });
}

// The progress facts the real Teams connector declares (msteams/connector.js).
const TEAMS_PROGRESS = { progressStyle: "working", typingIndicator: true };

test("Teams progress never posts detailed status or orphan messages without a placeholder", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const writes = [];
  const progress = createConversationProgress({ adapter: platformOr("msteams"), message: { rawConversationId: "wire" },
    connector: { ...TEAMS_PROGRESS, post: async body => writes.push(body), edit: async body => writes.push(body) } });
  progress.runtime({ engine: "codex", model: "gpt-6.1-sol" });
  progress.event({ kind: "tool_result", name: "binbash -lc cat instructions" });
  progress.phase("Thinking"); progress.activity();
  t.mock.timers.tick(60000); await flush(); await progress.stop();
  assert.deepEqual(writes, []);
});


test("Teams refreshes native typing without overlap and cancels it before the final reply", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const calls = []; let finish;
  const progress = createConversationProgress({ adapter: platformOr("msteams"), message: { rawConversationId: "wire", threadKey: "123456" },
    connector: { ...TEAMS_PROGRESS, typing: async body => { calls.push(body); if (calls.length === 2) await new Promise(resolve => {
      finish = resolve; body.signal.addEventListener("abort", resolve, { once: true });
    }); } } });
  await flush(); assert.equal(calls.length, 1);
  assert.equal(calls[0].conversationId, "wire"); assert.equal(calls[0].threadKey, "123456");
  t.mock.timers.tick(4000); await flush(); assert.equal(calls.length, 2);
  t.mock.timers.tick(12000); await flush(); assert.equal(calls.length, 2, "one request in flight");
  await progress.stop();
  assert.equal(calls[1].signal.aborted, true);
  finish(); t.mock.timers.tick(12000); await flush(); assert.equal(calls.length, 2, "no typing after final delivery");
});

test("Teams typing failure disables refresh while keeping the ordinary answer path", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let calls = 0; let warnings = 0;
  const progress = createConversationProgress({ adapter: platformOr("msteams"), message: { rawConversationId: "wire" },
    connector: { ...TEAMS_PROGRESS, typing: async () => { calls++; throw new Error("unsupported"); } }, log: { warn() { warnings++; } } });
  await flush(); t.mock.timers.tick(12000); await flush(); await progress.stop();
  assert.equal(calls, 1); assert.equal(warnings, 1);
});

const { createGoogleChatConnector } = await import("../src/platforms/googlechat/connector.js");
function googleWire({ failPatch = false, failPatches = 0 } = {}) {
  const visible = new Map(), calls = []; let sequence = 0, failed = 0;
  const api = {
    listMembers: async () => [],
    createMessage: async (space, body) => { const messageId = `${space}/messages/m${++sequence}`; visible.set(messageId, body); calls.push(`post:${messageId}`); return { messageId, threadName: body.threadName }; },
    patchMessage: async (messageId, body) => { if (failPatch || failed++ < failPatches) throw new Error("edit budget exhausted"); calls.push(`edit:${messageId}`); visible.set(messageId, { ...visible.get(messageId), ...body }); return { messageId }; },
    deleteMessage: async messageId => { calls.push(`delete:${messageId}`); visible.delete(messageId); },
  };
  return { visible, calls, connector: createGoogleChatConnector({ capabilities: platformOr("googlechat").capabilities, api, log: { warn() {} } }) };
}

for (const engine of ["claude", "codex"]) {
  test(`Google Chat ${engine} removes the working line when every edit fails`, async () => {
    const userId = `clean-${engine}@example.com`;
    await setUser(userId, { approved: true, replyMentions: true });
    const wire = googleWire({ failPatch: true });
    await createIngest({ connector: wire.connector, log: { error() {} }, run: async () => {
      assert.match([...wire.visible.values()][0].text, /Agent is working/);
      return { content: "Answer.", engine, model: engine === "claude" ? "opus" : "gpt-6.1-sol" };
    } })(makeInbound({ platform: "googlechat", kind: "dm", conversationId: `spaces/clean-${engine}`, messageId: `spaces/clean-${engine}/messages/q`,
      userId, userName: "Developer", text: "hello" }));
    assert.equal(wire.visible.size, 1, "only the answer remains");
    assert.match([...wire.visible.values()][0].text, /Answer\./);
    assert.ok(wire.calls.at(-1).startsWith("delete:"));
  });
}

for (const engine of ["claude", "codex"]) {
  test(`Google Chat ${engine} retires a leftover working line by editing it, never leaving a deleted-message tombstone`, async () => {
    const userId = `retire-${engine}@example.com`;
    await setUser(userId, { approved: true, replyMentions: true });
    // Only the final-answer edit fails (a transient refusal); the cleanup edit succeeds.
    const wire = googleWire({ failPatches: 1 });
    await createIngest({ connector: wire.connector, log: { error() {} }, run: async () => ({ content: "Answer.", engine, model: engine === "claude" ? "opus" : "gpt-6.1-sol" }) })(
      makeInbound({ platform: "googlechat", kind: "dm", conversationId: `spaces/retire-${engine}`, messageId: `spaces/retire-${engine}/messages/q`,
        userId, userName: "Developer", text: "hello" }));
    assert.ok(platformOr("googlechat").capabilities.deleteTombstone, "the capability, not a platform literal, drives this");
    assert.equal(wire.calls.some(call => call.startsWith("delete:")), false, "nothing is deleted");
    const texts = [...wire.visible.values()].map(body => body.text);
    assert.equal(texts.length, 2);
    assert.ok(texts.some(text => /Answer\./.test(text)));
    assert.ok(texts.some(text => /^_Finished — the answer is below\._$/.test(text)), "the working line became a closing line");
    assert.ok(texts.every(text => !/Agent is working/.test(text)));
  });
}

for (const engine of ["claude", "codex"]) {
  test(`Teams ${engine} retires a leftover working message by editing it, never leaving "This message has been deleted."`, async () => {
    const userId = `29:retire-${engine}`;
    await setUser(userId, { approved: true });
    const visible = new Map(), calls = []; let sequence = 0, failed = 0;
    const connector = createTeamsConnector({ capabilities: platformOr("msteams").capabilities, api: {
      listMembers: async () => [],
      sendActivity: async (id, body) => { const messageId = String(++sequence); visible.set(messageId, body); calls.push(`post:${messageId}`); return { messageId }; },
      // Only the final-answer edit fails (a transient refusal); the cleanup edit succeeds.
      updateActivity: async (id, messageId, body) => { if (failed++ < 1) throw new Error("throttled"); calls.push(`edit:${messageId}`); visible.set(messageId, body); },
      deleteActivity: async (id, messageId) => { calls.push(`delete:${messageId}`); visible.delete(messageId); },
    }, log: { warn() {} } });
    await createIngest({ connector, log: { error() {} }, run: async () => ({ content: "Answer.", engine, model: engine === "claude" ? "opus" : "gpt-6.1-sol" }) })(
      makeInbound({ platform: "msteams", kind: "dm", conversationId: `a:retire-${engine}`, messageId: "request", userId, userName: "Developer", text: "hello" }));
    assert.equal(platformOr("msteams").capabilities.deleteTombstone, true);
    assert.equal(calls.some(call => call.startsWith("delete:")), false, "nothing is deleted");
    const texts = [...visible.values()].map(body => body.text);
    assert.ok(texts.some(text => /Answer\./.test(text)));
    assert.ok(texts.includes("_Finished — the answer is below._"), "the working message became a closing line");
  });
}

test("Google Chat working line carries a heartbeat edit without typing support and never posts new blocks", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
  const writes = [];
  const connector = { progressStyle: "working", post: async body => writes.push(["post", body]), edit: async body => writes.push(["edit", body]) };
  const progress = createConversationProgress({ adapter: platformOr("googlechat"), message: { rawConversationId: "spaces/beat" }, placeholder: { messageId: "spaces/beat/messages/1" }, connector, log: { warn() {} } });
  progress.event({ kind: "run_queued", position: 2 }); await flush();
  assert.match(writes.at(-1)[1].text, /Agent is working — Waiting for a gateway run slot \(position 2\)/);
  t.mock.timers.tick(30000); await flush();
  assert.match(writes.at(-1)[1].text, /30s elapsed .*Still connected/);
  assert.ok(writes.every(([kind]) => kind === "edit"));
  await progress.stop();
  const count = writes.length;
  t.mock.timers.tick(60000); await flush();
  assert.equal(writes.length, count, "nothing writes after stop");
  const orphan = []; const none = createConversationProgress({ adapter: platformOr("googlechat"), message: { rawConversationId: "spaces/beat" }, placeholder: null,
    connector: { progressStyle: "working", post: async body => orphan.push(body), edit: async body => orphan.push(body) } });
  none.phase("Thinking"); t.mock.timers.tick(60000); await flush(); await none.stop();
  assert.deepEqual(orphan, [], "no placeholder means no separate status block");
});
