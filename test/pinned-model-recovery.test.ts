// A model a person picked for a thread or a run is never changed by an automatic recovery step:
// the real orchestrator (src/gateway/run.js) against the stub CLIs on PATH, for both harnesses,
// and the sentence a failed pinned turn ends with on every chat system.
//
// The ladder itself (every error class against a pinned model, a pinned harness and nothing
// pinned) is test/pinned-model-ladder.test.ts. Steps this file does not repeat because a suite
// already drives them through the orchestrator: the retry on the gateway default after a model
// rejection (test/model-default-fallback.test.js, both harnesses, thread and run pins), a pool
// move that keeps a pinned model (test/engine-licenses-failover.test.js), a capacity continuation
// on a thread-pinned model (test/transient-retry.test.js) and the skill swap refused for a
// pinned thread (test/skill-runtime.test.js).
import path from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const backend = await useFakeRuntime();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { setThreadModel } = await import("../src/gateway/thread-engine.js");
const createLicense = (await import("../src/config/engine-licenses.js")).createLicense as unknown as (input: Record<string, unknown>) => { id: string };
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { modelBelongsToEngine } = await import("../src/engines/registry.js");
const { runtimeSwitchHint } = await import("../src/gateway/runtime-switch-hint.ts");
const { engineSwitchHint } = await import("../src/slack/message-pipeline.js");
const { conversationTurn } = await import("../src/platforms/conversation-turn.ts");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");
const { settleRunError } = await import("../src/gateway/turn-lifecycle.ts");
const { parseEngineDirective } = await import("../src/gateway/engine-directive.ts");
const { COMMANDS } = await import("../src/gateway/commands.ts");

type Untyped = any;
type Engine = "codex" | "claude";
const KEY = "fixture-pinned-model-key-0001";
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "pinned-model" } })).toString("base64url")}.fixture`;
// A second ChatGPT seat: it serves every Codex model, and the stub answers on it under
// CODEX_STUB_LIMIT_DEFAULT_LICENSE.
const codexSeat = (label: string) => {
  const record = createLicense({ kind: "codex-login", label, type: "business" });
  mkdirSync(licenseLoginHome(record.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(record.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "pinned-model" } }), { mode: 0o600 });
  return record;
};
// A license of each harness that serves only the one model its server lists.
const codexDeployment = (label: string) => createLicense({ kind: "codex-azure", label, type: "enterprise", baseUrl: "https://acme.openai.azure.com/openai/v1", apiKey: KEY, authScheme: "api-key", apiVersion: "2025-04-01-preview", models: ["gpt-deploy"] });
const claudeServer = (label: string) => createLicense({ kind: "claude-api", label, type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] });

const PINNED: Record<Engine, string> = { codex: "gpt-6.9-sol", claude: "opus" };
const fresh = (engine: Engine, extra: Record<string, unknown> = {}) => {
  resetEngineCooldowns();
  saveSettings({ engineLicenses: [], engine, enginePool: "", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true }, defaultCodexModel: "gpt-6-luna", defaultClaudeModel: "sonnet", composioMode: "personal", ...extra });
};
const channel = async (id: string, engine: Engine, meta: Record<string, unknown> = {}) => {
  await setUser(`U_${id}`, { name: id, approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(`D_${id}`, { name: id.toLowerCase(), type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: `D_${id}`, name: entry.name, type: "im", isDM: true, template: "custom", engine, cleanMode: true, allowNetwork: false, ...meta });
  return { entry, channelId: `D_${id}`, authorId: `U_${id}` };
};
const turn = (at: { channelId: string; authorId: string }, text: string, threadKey: string, extra: Record<string, unknown> = {}) => runMessage({
  channelId: at.channelId, authorId: at.authorId, text, threadKey, origin: "slack_foreground", preferCold: true,
  getFallbackContext: async () => "Conversation context\n\n", ...extra,
} as Untyped) as Promise<Untyped>;
const spawns = () => backend.calls.spawn.length;

test("the fixtures: each harness has a license that cannot serve the pinned model", () => {
  fresh("codex");
  const deployment = codexDeployment("Deployment only");
  const server = claudeServer("Team server");
  assert.equal(modelBelongsToEngine(PINNED.codex, deployment.id), false);
  assert.equal(modelBelongsToEngine(PINNED.claude, server.id), false);
  assert.equal(modelBelongsToEngine(PINNED.codex, codexSeat("Any model").id), true);
});

for (const pin of ["thread", "run"] as const) {
  for (const engine of ["codex", "claude"] as const) {
    test(`${engine}: a ${pin}-pinned model is never handed to a license of the selection that cannot serve it`, async () => {
      fresh(engine);
      const narrow = engine === "codex" ? codexDeployment(`Narrow ${pin}`) : claudeServer(`Narrow ${pin}`);
      const at = await channel(`PIN_POOL_${engine}_${pin}`.toUpperCase(), engine, { licensePool: [narrow.id] });
      const threadKey = "3100.010";
      const model = PINNED[engine];
      if (pin === "thread") await setThreadModel(at.entry.slug, threadKey, model);
      const models: string[] = [];
      const before = spawns();
      await assert.rejects(turn(at, engine === "codex" ? "CODEX_STUB_LIMIT_FAIL_SAFE" : "CLAUDE_STUB_LIMIT_FAIL_SAFE", threadKey, {
        ...(pin === "run" ? { overrides: { model } } : {}),
        onRuntimeResolved: ({ model: resolved }: { model: string }) => models.push(resolved),
      }), (error: Untyped) => {
        // The harness's own error, stamped with the pin, and the manual move named.
        assert.equal(error.details?.engine, engine);
        assert.equal(error.details?.providerKind, "usage_limit");
        assert.equal(error.details?.runtimePinned, true);
        assert.equal(error.details?.pinnedModel, model);
        assert.match(runtimeSwitchHint(error), /pinned to .*`.+`, so it was not switched automatically — say `(claude|codex)` to move it, or \/model to repin it\./);
        return true;
      });
      assert.deepEqual(models, [model], "only the pinned model ever ran");
      assert.equal(spawns() - before, 1, "the license that cannot serve it was never started");
    });
  }
}

test("codex: the next license that serves the pinned model takes the turn on that model, one that cannot is skipped", async () => {
  fresh("codex");
  const narrow = codexDeployment("Skipped deployment");
  const seat = codexSeat("Serving seat");
  const at = await channel("PIN_POOL_MOVE", "codex", { licensePool: [narrow.id, seat.id] });
  await setThreadModel(at.entry.slug, "3100.020", PINNED.codex);
  const runs: Array<{ engine: string; model: string }> = [];
  const result = await turn(at, "CODEX_STUB_LIMIT_DEFAULT_LICENSE", "3100.020", { onRuntimeResolved: ({ engine, model }: { engine: string; model: string }) => runs.push({ engine, model }) });
  assert.equal(result.engine, seat.id);
  assert.equal(result.model, PINNED.codex);
  assert.deepEqual(runs, [{ engine: "codex", model: PINNED.codex }, { engine: seat.id, model: PINNED.codex }]);
  assert.match(result.content, /using Serving seat/);
});

test("codex: when every license that serves the pinned model fails too, the turn ends pinned and names them", async () => {
  fresh("codex");
  const narrow = codexDeployment("Skipped too");
  const seat = codexSeat("Limited seat");
  const at = await channel("PIN_POOL_EXHAUSTED", "codex", { licensePool: [narrow.id, seat.id] });
  await setThreadModel(at.entry.slug, "3100.030", PINNED.codex);
  const models: string[] = [];
  await assert.rejects(turn(at, "CODEX_STUB_LIMIT_ALL_LICENSES", "3100.030", { onRuntimeResolved: ({ model }: { model: string }) => models.push(model) }), (error: Untyped) => {
    assert.deepEqual(error.details?.alsoFailed, [seat.id], "the license that cannot serve the model was not tried");
    assert.equal(error.details?.runtimePinned, true, "the walk was the pinned selection's own, so the error says it was pinned (post-run.ts)");
    assert.equal(error.details?.pinnedModel, PINNED.codex);
    assert.match(engineSwitchHint(error), /This thread is pinned to .*`gpt-6\.9-sol`/);
    return true;
  });
  assert.deepEqual(models, [PINNED.codex, PINNED.codex]);
});

test("a conversation default is not a pin: the selection's other license still answers on its own model", async () => {
  fresh("codex");
  const seat = codexSeat("Default seat");
  // The channel's model is a default; the deployment-only license is never reached because the
  // seat that serves it answers first. Nothing is refused and nothing is stamped pinned.
  const at = await channel("PIN_DEFAULT_MOVES", "codex", { model: PINNED.codex, licensePool: [seat.id] });
  const result = await turn(at, "CODEX_STUB_LIMIT_DEFAULT_LICENSE", "3100.040");
  assert.equal(result.engine, seat.id);
  assert.equal(result.model, PINNED.codex);
});

test("codex: a capacity continuation keeps a model named for one run", async () => {
  fresh("codex", { defaultCodexModel: "gpt-6.1-terra" });
  const at = await channel("PIN_CAPACITY_RUN", "codex");
  const result = await turn(at, "CODEX_STUB_CAPACITY_AFTER_TOOL", "3100.050", { overrides: { model: "gpt-6.1-terra" } });
  assert.equal(result.model, "gpt-6.1-terra");
  assert.match(result.content, /continuing the same session\._/);
  assert.match(result.content, /resume=yes.*model=gpt-6.1-terra/);
});

for (const engine of ["codex", "claude"] as const) {
  test(`${engine}: a switched-off license is not stood in for by one that cannot serve the pinned model`, async () => {
    fresh(engine, { engineEnabled: { claude: engine !== "claude", codex: engine !== "codex" } });
    if (engine === "codex") codexDeployment("Only deployment"); else claudeServer("Only server");
    const at = await channel(`PIN_OFF_${engine}`.toUpperCase(), engine);
    await setThreadModel(at.entry.slug, "3100.060", PINNED[engine]);
    const before = spawns();
    const refused = await turn(at, "hello", "3100.060");
    assert.equal(refused.engineRefused, true);
    assert.equal(refused.engine, engine);
    assert.match(refused.content, new RegExp(`is disabled in gateway Settings and no other .+ license can run \`${PINNED[engine].replace(".", "\\.")}\`, the model picked for this thread\\. Enable it, or pick another model or harness\\.`));
    assert.equal(spawns(), before, "nothing was started for it, neither the narrow license nor the other harness");

    // The same refusal for a model named for one run.
    const run = await turn(at, "hello", "3100.061", { overrides: { model: PINNED[engine] } });
    assert.match(run.content, /the model picked for this run/);
    assert.equal(spawns(), before);
  });
}

test("codex: a switched-off license is stood in for by another that serves the pinned model, on that model", async () => {
  fresh("codex", { engineEnabled: { claude: true, codex: false } });
  codexDeployment("Passed over");
  const seat = codexSeat("Stands in");
  const at = await channel("PIN_OFF_MOVES", "codex");
  await setThreadModel(at.entry.slug, "3100.070", PINNED.codex);
  const result = await turn(at, "hello", "3100.070");
  assert.notEqual(result.engineRefused, true);
  assert.equal(result.engine, seat.id);
  assert.equal(result.model, PINNED.codex);
});

test("claude: with nothing pinned a switched-off harness still moves, as before", async () => {
  fresh("claude", { engineEnabled: { claude: false, codex: true } });
  claudeServer("Unpinned server");
  const at = await channel("PIN_OFF_UNPINNED", "claude", { model: PINNED.claude });
  const result = await turn(at, "hello", "3100.080");
  assert.notEqual(result.engineRefused, true, "a conversation's default model is not a pin");
});

// ── The sentence, on every chat system ─────────────────────────────────────────────────────────

const pinnedFailure = () => Object.assign(new Error("Codex usage limit reached"), {
  details: { engine: "codex", providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, runtimePinned: true, pinnedEngine: "codex", pinnedModel: PINNED.codex },
});
const quiet = { error() {}, warn() {}, info() {}, log() {} };
// What the shared turn lifecycle says for a failed run through a Teams or Google Chat surface.
async function saidOn(adapter: Untyped, platform: string, error: unknown): Promise<string[]> {
  const posts: Array<{ text: string }> = [], edits: Array<{ text: string }> = [];
  const connector = { platform, capabilities: adapter.capabilities,
    async post(payload: { text: string }) { posts.push(payload); return { messageId: `m${posts.length}` }; },
    async edit(payload: { text: string }) { edits.push(payload); }, async remove() {} };
  const message = { conversationId: `${platform}:conv`, rawConversationId: "conv", threadKey: "conv/t", userId: "user-1", attachments: [], text: "hello" };
  const turned = conversationTurn({ connector, adapter, message, entry: { slug: `pin-${platform}` }, meta: {}, sessionKey: "conv/t",
    controls: { async execute() {} }, log: quiet, run: async () => ({}), voice: async () => ({}), rememberReply() {}, replyMenu: () => null, reply: async () => {},
    diagnoseRunError: () => {} } as never);
  const lane = { signal: new AbortController().signal, progress: { async stop() {} }, placeholder: { messageId: "working", conversationId: "conv", threadKey: "conv/t" } } as never;
  await settleRunError(error, turned.facts, turned.surface(lane, undefined));
  return [...posts, ...edits].map((payload) => payload.text);
}

test("a pinned turn's failure says it was pinned and how to move it on Slack, Teams and Google Chat", async () => {
  const hint = "This session is pinned to Codex · `gpt-6.9-sol`, so it was not switched automatically — say `claude` to move it, or /model to repin it.";
  assert.equal(runtimeSwitchHint(pinnedFailure()), hint);
  assert.equal(engineSwitchHint(pinnedFailure()), `\n_${hint.replace("This session", "This thread")}_`, "Slack's words: its sessions are threads");
  for (const [adapter, platform] of [[teamsAdapter, "msteams"], [googleChatAdapter, "googlechat"]] as const) {
    assert.deepEqual(await saidOn(adapter, platform, pinnedFailure()), [`⚠️ Codex usage limit reached\n\n_${hint}_`], platform);
    // An ordinary failure stays unadorned.
    assert.deepEqual(await saidOn(adapter, platform, new Error("engine process ended")), ["⚠️ engine process ended"], platform);
  }
});

test("the sentence names only what every chat system answers: the harness words and /model", () => {
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    assert.deepEqual(COMMANDS.parse("/model", intake), { name: "model", arg: "" }, `/model is served on ${intake}`);
  }
  // The words a pinned Codex turn offers are directives on both intake paths (one parser).
  assert.equal(parseEngineDirective("claude")?.word, "claude");
  assert.equal(parseEngineDirective("codex")?.word, "codex");
});
