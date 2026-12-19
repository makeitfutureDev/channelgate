// A thread whose stored model was retired (src/engines/retired-models.ts) runs on its successor and
// says so once, for Codex and Claude Code alike.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage } = await import("../src/gateway/run.js");
const { setThreadEngine, setThreadModel } = await import("../src/gateway/thread-engine.js");

async function dm(id, engine, model = "") {
  await setUser(`U_${id}`, { name: id, approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(`D_${id}`, { name: id.toLowerCase(), type: "im", isDM: true });
  await saveChannelMeta(entry.slug, {
    channelId: `D_${id}`, name: entry.name, type: "im", isDM: true, template: "custom",
    engine, model, effort: "high", cleanMode: true, allowNetwork: false,
  });
  return { entry, channelId: `D_${id}`, authorId: `U_${id}` };
}

async function turn(channel, threadKey) {
  const runtimes = [];
  const result = await runMessage({
    ...channel, text: "hello", threadKey, origin: "slack_foreground", preferCold: true,
    onRuntimeResolved: ({ model }) => runtimes.push(model),
  });
  return { result, runtimes };
}

test("codex: a thread pinned to a retired model runs on its successor and is told once", async () => {
  saveSettings({ engine: "codex", defaultCodexModel: "gpt-6.2-sol", composioMode: "personal" });
  const channel = await dm("RETIRED_CODEX", "codex");
  await setThreadEngine(channel.entry.slug, "3100.100", "codex");
  await setThreadModel(channel.entry.slug, "3100.100", "gpt-6-astra");

  const first = await turn(channel, "3100.100");
  assert.equal(first.result.model, "gpt-6.3-astra");
  assert.deepEqual(first.runtimes, ["gpt-6.3-astra"]);
  assert.match(first.result.content, /gpt-6-astra was retired — this thread now runs on gpt-6\.3-astra/);
  assert.match(first.result.content, /model=gpt-6\.3-astra/);

  const second = await turn(channel, "3100.100");
  assert.equal(second.result.model, "gpt-6.3-astra");
  assert.doesNotMatch(second.result.content, /was retired/, "said once per thread");
});

test("codex: a gateway default naming a retired model runs its successor", async () => {
  saveSettings({ engine: "codex", defaultCodexModel: "gpt-6.1-sol", composioMode: "personal" });
  const channel = await dm("RETIRED_DEFAULT", "codex");
  const { result } = await turn(channel, "3200.100");
  assert.equal(result.model, "gpt-6.2-sol");
  assert.match(result.content, /gpt-6\.1-sol was retired — this thread now runs on gpt-6\.2-sol/);
});

test("claude: a thread pinned to a retired model runs on its successor and is told once", async () => {
  saveSettings({ engine: "claude", defaultClaudeModel: "", composioMode: "personal" });
  // A conversation default is stored as its successor by the write itself (config/store.js).
  const channel = await dm("RETIRED_CLAUDE", "claude", "claude-haiku-4-5");
  await setThreadEngine(channel.entry.slug, "3300.100", "claude");
  await setThreadModel(channel.entry.slug, "3300.100", "claude-opus-4-8");
  const first = await turn(channel, "3300.100");
  assert.deepEqual(first.runtimes, ["claude-opus-5-5"]);
  assert.match(first.result.content, /claude-opus-4-8 was retired — this thread now runs on claude-opus-5-5/);
  assert.match(first.result.content, /model=claude-opus-5-5/);
  const second = await turn(channel, "3300.100");
  assert.doesNotMatch(second.result.content, /was retired/);

  const other = await turn(channel, "3300.200");
  assert.deepEqual(other.runtimes, ["claude-haiku-5-5"], "the conversation default runs its successor");
});
