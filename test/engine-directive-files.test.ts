import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();
process.env.PATH = `${fileURLToPath(new URL("./fixtures", import.meta.url))}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";
const { saveSettings } = await import("../src/config/settings.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelEntry } = await import("../src/config/store.js");
const { getThreadEngine } = await import("../src/gateway/thread-engine.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");
const { parseEngineDirective } = await import("../src/gateway/engine-directive.ts");
const { createIngest } = await import("../src/platforms/ingest.js");
const { makeInbound } = await import("../src/platforms/inbound.js");

let sequence = 0;
const USER = "U_DIRECTIVE";
function reset() {
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0 });
}
function slackClient(root: string, rootFiles: object[] = [], current: object = {}) {
  const posted: { text?: string }[] = [];
  const ok = async () => ({ ok: true });
  return {
    posted, apiCall: ok,
    chat: { postMessage: async (message: { text?: string }) => { posted.push(message); return { ok: true, ts: `bot.${posted.length}` }; }, update: ok },
    users: { info: async () => ({ user: { real_name: "Directive tester" } }), list: async () => ({ members: [] }) },
    conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [{ ts: root, user: USER, text: "Review this file", files: rootFiles }, { ts: "100.999", user: "B_DIRECTIVE", text: "Earlier response" }, current] }) },
  };
}
for (const target of ["claude", "codex"]) {
  for (const kind of ["direct", "recovered", "text-only", "phrase", "bare"]) {
    test(`Slack ${target} directive with ${kind} input pins the engine and strips the directive`, async () => {
      reset();
      await setUser(USER, { name: "Directive tester", approved: true });
      const channel = `D_DIRECTIVE_${++sequence}`, root = `100.${sequence}`;
      const entry = await upsertChannelEntry(channel, { name: `directive-${sequence}`, type: "im", isDM: true });
      await saveChannelMeta(entry.slug, { channelId: channel, name: entry.name, isDM: true, type: "im", template: "custom", engine: target === "codex" ? "claude" : "codex" });
      const file = { id: `F${sequence}`, name: "brief.txt", mimetype: "text/plain", url_private_download: "data:text/plain,attachment-sentinel" };
      const text = kind === "phrase" ? `please use ${target} summarize directive-sentinel`
        : kind === "bare" ? target : `${target}: summarize directive-sentinel`;
      const event = { type: "message", channel, channel_type: "im", user: USER, text, ts: `101.${sequence}`, thread_ts: root,
        files: ["text-only", "recovered"].includes(kind) ? [] : [file] };
      const client = slackClient(root, kind === "recovered" ? [file] : [], event);
      const before = runtime.calls.spawn.length;
      await processMessageEvent(event, client, { botUserId: "B_DIRECTIVE" });
      assert.equal(await getThreadEngine(entry.slug, root), target, JSON.stringify(client.posted));
      const spawns = (runtime.calls.spawn.slice(before) as { cmd: string; args: string[] }[]).filter(call => call.cmd.endsWith(target));
      assert.equal(spawns.length, 1, JSON.stringify(client.posted));
      // Inspect the prompt the fake runtime actually received for the selected engine.
      const prompt = spawns[0].args.join("\n");
      assert.doesNotMatch(prompt, new RegExp(`${target}: summarize directive-sentinel|please use ${target}`));
      assert.match(prompt, kind === "bare" ? /Please look at the attached file/ : /summarize directive-sentinel/);
      if (kind !== "text-only") assert.match(prompt, /brief\.txt/);
    });
  }
}

test("incidental or late engine mentions remain task text", () => {
  assert.equal(parseEngineDirective("Explain how to switch to codex in a script"), null);
  assert.equal(parseEngineDirective("the codex CLI reads this file"), null);
});

test("a model or license id that starts with a harness word is not a directive", () => {
  reset();
  // The words a person types to choose a MODEL or a license: the settings layer handles those
  // (the agent's change_setting, /model, /license); the directive must not pin the harness first.
  assert.equal(parseEngineDirective("use claude-sonnet-5-5 for this thread"), null);
  assert.equal(parseEngineDirective("use claude-sonnet-5-5 for this thread from now on"), null);
  assert.equal(parseEngineDirective("claude-sonnet-5-5 please summarize"), null);
  assert.equal(parseEngineDirective("switch to codex-lic-12345678"), null);
  assert.equal(parseEngineDirective("codex-lic-12345678 review the diff"), null);
  assert.equal(parseEngineDirective("use gpt-6.1-sol"), null);
  // The forms that name the harness itself keep working exactly as before.
  assert.deepEqual(parseEngineDirective("claude: do x"), { word: "claude", task: "do x" });
  assert.deepEqual(parseEngineDirective("claude - do x"), { word: "claude", task: "do x" });
  assert.deepEqual(parseEngineDirective("claude, do x"), { word: "claude", task: "do x" });
  assert.deepEqual(parseEngineDirective("codex — do x"), { word: "codex", task: "do x" });
  assert.deepEqual(parseEngineDirective("use codex for this"), { word: "codex", task: "for this" });
  assert.deepEqual(parseEngineDirective("switch to claude."), { word: "claude", task: "." });
  assert.equal(parseEngineDirective("codex")?.word, "codex");
});

for (const platform of ["googlechat", "msteams"]) {
  for (const target of ["claude", "codex"]) {
    test(`${platform} shares ${target} directive behavior with and without files`, async () => {
      for (const attached of [false, true]) {
        reset();
        await setUser(USER, { approved: true });
        const seen: Record<string, unknown>[] = [];
        const connector = { platform, post: async () => ({ messageId: `m${++sequence}` }), edit: async () => {}, directory: async () => ({ map: new Map(), maxWords: 1 }) };
        const options = { connector, run: async (args: object) => { seen.push(args as Record<string, unknown>); return { content: "Done.", engine: target }; }, log: console };
        const ingest = createIngest(options);
        const conversationId = `directive-${platform}-${++sequence}`, threadKey = `thread-${sequence}`;
        const input = { platform, conversationId, kind: "dm", userId: USER, threadKey, messageId: `message-${sequence}`,
          text: `${target} summarize platform-sentinel` };
        const message = makeInbound(input);
        const withFiles = { ...message, attachments: attached ? [{ name: "brief.txt", download: async () => Buffer.from("attachment-sentinel") }] : [] };
        await ingest(withFiles);
        const entry = await getChannelEntry(message.conversationId);
        assert.equal(await getThreadEngine(entry.slug, threadKey), target);
        assert.equal(seen.length, 1);
        assert.match(String(seen[0].text), /summarize platform-sentinel/);
        assert.doesNotMatch(String(seen[0].text), new RegExp(`${target} summarize platform-sentinel`));
        assert.equal((seen[0].attachments as string[]).length, attached ? 1 : 0);
      }
    });
  }
}

for (const platform of ["googlechat", "msteams"]) {
  test(`${platform} refuses unapproved directives before downloading files or changing the pin`, async () => {
    reset();
    await setUser(USER, { approved: true });
    const posted: string[] = [];
    const connector = { platform, post: async ({ text }: { text: string }) => { posted.push(text); return { messageId: `m${++sequence}` }; }, edit: async () => {} };
    const options = { connector, run: async () => assert.fail("refused directive must not run"), log: console };
    const input = { platform, conversationId: `refused-${platform}`, kind: "dm", userId: USER, threadKey: "refused-thread", text: "codex summarize file" };
    const message = makeInbound(input);
    const { entry, meta } = await (await import("../src/platforms/ingest.js")).ensureConversation(message);
    await saveChannelMeta(entry.slug, { ...meta, template: "custom", approvedEngines: ["claude"] });
    await createIngest(options)({ ...message, attachments: [{ name: "brief.txt", download: async () => assert.fail("refusal precedes download") }] });
    assert.equal(await getThreadEngine(entry.slug, message.threadKey), "");
    assert.match(posted.join("\n"), /not approved/);
  });
}
