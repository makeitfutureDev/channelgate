// The unified unattended delivery path (the 2026-08 restructure notes (internal repo) Phase 1): sanitize → mentions →
// chunked post, with the stats footer variant used by API runs and the reply menu on every answer.
import { test } from "node:test";
import assert from "node:assert/strict";

import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

const { deliverResult, postNoticeWithMenu } = await import("../src/platforms/deliver.ts");

function fakeClient() {
  const posts = [];
  return { posts, chat: { postMessage: async (args) => { posts.push(args); return { ok: true, ts: "1.0" }; } } };
}

test("deliverResult posts the converted reply into the thread", async () => {
  const client = fakeClient();
  await deliverResult(client, { channel: "C1", threadKey: "11.22", result: { content: "**bold** answer" }, dir: null });
  assert.equal(client.posts.length, 1);
  assert.equal(client.posts[0].channel, "C1");
  assert.equal(client.posts[0].thread_ts, "11.22");
  assert.match(client.posts[0].text, /\*bold\* answer/);
});

test("a nested background report uses its launching Slack thread, not its session key", async () => {
  const client = fakeClient();
  const thread = "1790685235.252159";
  const nestedKey = `${thread}::agent-first::agent-second`;
  await deliverResult(client, { channel: "C1", threadKey: nestedKey, result: { content: "Completed report" }, dir: null });
  assert.equal(client.posts.length, 1);
  assert.equal(client.posts[0].thread_ts, thread);
  for (const button of client.posts[0].blocks.at(-1).elements) {
    assert.equal(JSON.parse(button.value).t, thread);
  }
});

test("a synthetic scheduled session posts its result at channel level", async () => {
  const client = fakeClient();
  await deliverResult(client, { channel: "C1", threadKey: "sched-job-123", result: { content: "Scheduled report" }, dir: null });
  assert.equal(client.posts.length, 1);
  assert.equal(Object.hasOwn(client.posts[0], "thread_ts"), false);
});

test("deliverResult escapes model-authored Slack control sequences (injection guard)", async () => {
  const client = fakeClient();
  await deliverResult(client, { channel: "C1", threadKey: "1.2", result: { content: "ping <!channel> now" }, dir: null });
  assert.doesNotMatch(client.posts[0].text, /<!channel>/);
});

test("deliverResult permits only a caller-supplied trusted notification prefix", async () => {
  const client = fakeClient();
  await deliverResult(client, { channel: "C1", result: { content: "model says <!channel>" }, dir: null, trustedPrefix: "<!channel> " });
  assert.match(client.posts[0].text, /^<!channel> /);
  assert.doesNotMatch(client.posts[0].text.slice("<!channel> ".length), /<!channel>/);
});

test("deliverResult falls back to a visible placeholder on an empty result", async () => {
  const client = fakeClient();
  await deliverResult(client, { channel: "C1", threadKey: "1.2", result: { content: "" }, dir: null });
  assert.equal(client.posts[0].text, "_(no output)_");
});

test("deliverResult chunks a long answer instead of truncating it", async () => {
  const client = fakeClient();
  const long = "line\n".repeat(10_000);
  await deliverResult(client, { channel: "C1", threadKey: "1.2", result: { content: long }, dir: null });
  assert.ok(client.posts.length > 1, `expected multiple chunks, got ${client.posts.length}`);
});

const menuLabels = (post) => (post.blocks || []).filter((block) => block.type === "actions").flatMap((block) => block.elements.map((button) => button.text.text));

test("deliverResult with footer ends the answer with the run stats and the unbound menu", async () => {
  const client = fakeClient();
  const result = {
    content: "done",
    cwd: "/tmp/chan",
    sessionId: "sess-1",
    runtime: { image: "channelgate/runtime:latest" },
    engine: "claude",
    durationMs: 1234,
    usage: { input_tokens: 10, output_tokens: 5 },
    contextTokens: 10,
    contextWindow: 200_000,
  };
  await deliverResult(client, { channel: "C1", threadKey: "1.2", result, dir: null, footer: true });
  assert.equal(client.posts.length, 1, "a short answer carries its footer and menu in the same message");
  const [post] = client.posts;
  assert.match(post.blocks[0].text.text, /done/);
  assert.match(JSON.stringify(post.blocks), /ctx: 10 \/ 200k, 0%/);
  assert.deepEqual(menuLabels(post), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
  assert.doesNotMatch(JSON.stringify(post), /channelgate\/runtime:latest/);
  assert.doesNotMatch(JSON.stringify(post.blocks), /resume_cmd_modal/);
  // An unattended post has no Slack requester, so the menu opens for whoever clicks it.
  for (const button of post.blocks.find((block) => block.type === "actions").elements) assert.equal(JSON.parse(button.value).u, "");
  // Slack's native 👍/👎 feedback rides the unattended answer too.
  assert.equal(post.blocks.at(-1).type, "context_actions");
});

test("deliverResult without footer still ends the answer with the menu", async () => {
  const client = fakeClient();
  await deliverResult(client, { channel: "C1", threadKey: "1.2", result: { content: "scheduled answer" }, dir: null });
  assert.equal(client.posts.length, 1);
  assert.deepEqual(client.posts[0].blocks.map((block) => block.type), ["section", "actions"]);
  assert.deepEqual(menuLabels(client.posts[0]), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
});

test("deliverResult puts the menu after the LAST chunk of a long answer", async () => {
  const client = fakeClient();
  await deliverResult(client, { channel: "C1", threadKey: "1.2", result: { content: "line\n".repeat(10_000) }, dir: null });
  const withMenu = client.posts.map((post, index) => menuLabels(post).length ? index : -1).filter((index) => index >= 0);
  assert.deepEqual(withMenu, [client.posts.length - 1], "exactly one menu, on the final message");
});

for (const platform of ["googlechat", "msteams"]) {
  for (const engine of ["claude", "codex"]) {
    test(`${platform} delivers a ${engine} automation result through its formatter without a Slack client`, async () => {
      const posts = [];
      const connector = { platform, post: async (payload) => { posts.push(payload); }, directory: async () => null };
      await deliverResult(connector, { channel: "fixture", threadKey: "fixture-thread", result: { content: "# Output\n\n" + "A result line.\n".repeat(5000), engine } });
      assert.ok(posts.length > 1);
      assert.equal(posts[0].conversationId, "fixture");
      assert.equal(posts[0].threadKey, "fixture-thread");
      assert.match(posts[0].text, /Output/);
    });
  }
}

test("postNoticeWithMenu ends an error or stop notice with the requester-bound menu", async () => {
  const client = fakeClient();
  await postNoticeWithMenu(client, { channel: "C1", threadKey: "1.2", text: "⚠️ The run failed.", authorId: "U1" });
  assert.equal(client.posts.length, 1);
  const [post] = client.posts;
  assert.equal(post.text, "⚠️ The run failed.");
  assert.equal(post.thread_ts, "1.2");
  assert.deepEqual(post.blocks.map((block) => block.type), ["section", "actions"]);
  assert.deepEqual(menuLabels(post), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
  for (const button of post.blocks[1].elements) assert.equal(JSON.parse(button.value).u, "U1");
});

test("postNoticeWithMenu never truncates a long notice: text first, menu below", async () => {
  const client = fakeClient();
  const text = `⚠️ ${"detail ".repeat(600)}`;
  await postNoticeWithMenu(client, { channel: "C1", threadKey: "1.2", text });
  assert.equal(client.posts.length, 2);
  assert.equal(client.posts[0].text, text);
  assert.equal(client.posts[0].blocks, undefined);
  assert.deepEqual(menuLabels(client.posts[1]), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
});

test("postNoticeWithMenu keeps the notice when Slack rejects the menu blocks", async () => {
  const posts = [];
  const client = { chat: { postMessage: async (args) => {
    posts.push(args);
    if (args.blocks) throw Object.assign(new Error("invalid_blocks"), { data: { error: "invalid_blocks" } });
    return { ok: true, ts: "1.0" };
  } } };
  await postNoticeWithMenu(client, { channel: "C1", threadKey: "1.2", text: "🛑 Stopped." });
  assert.deepEqual(posts.at(-1), { channel: "C1", thread_ts: "1.2", text: "🛑 Stopped." });
});

for (const platform of ["googlechat", "msteams"]) {
  test(`postNoticeWithMenu on ${platform} delivers the plain notice and no Slack menu`, async () => {
    const posts = [];
    const connector = { platform, capabilities: { richCards: "none" }, post: async (payload) => { posts.push(payload); return {}; } };
    await postNoticeWithMenu(connector, { channel: "fixture", threadKey: "t", text: "x".repeat(4000) });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].blocks, undefined);
  });
}

// The shared half (src/platforms/deliver.ts): a connector is served by the surface's own formatter
// and never reaches Slack's renderer; a surface without Block Kit gets a menu notice as plain text.
function fakeConnector(platform, capabilities) {
  const posts = [];
  return {
    posts, platform, capabilities,
    async post(payload) { posts.push(payload); return { messageId: `m${posts.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
}

test("deliverResult posts through a connector with the surface's own formatting and footer", async () => {
  const teams = fakeConnector("msteams", { richCards: "adaptive-cards" });
  const posted = await deliverResult(teams, { channel: "19:conv", threadKey: "t1", footer: true,
    result: { content: "Hello <!channel>", engine: "claude", duration_ms: 1500, usage: { input_tokens: 10, output_tokens: 5 } } });
  assert.equal(teams.posts.length, 1);
  assert.equal(teams.posts[0].conversationId, "19:conv");
  assert.equal(teams.posts[0].threadKey, "t1");
  assert.equal(teams.posts[0].blocks, undefined, "no Block Kit off Slack");
  assert.ok(teams.posts[0].footer, "run stats ride the last chunk");
  assert.ok(posted, "the connector's post result is returned");
});

test("postNoticeWithMenu posts the plain notice once on a surface without Block Kit", async () => {
  const chat = fakeConnector("googlechat", { richCards: "cards-v2" });
  await postNoticeWithMenu(chat, { channel: "spaces/A", threadKey: "t1", text: "⚠️ run failed", authorId: "u1" });
  assert.equal(chat.posts.length, 1);
  assert.equal(chat.posts[0].text, "⚠️ run failed");
  assert.equal(chat.posts[0].blocks, undefined);
});
