// A turn in a proxy-mode container (src/gateway/run.js + src/gateway/egress/grants.js): the engine
// receives PLACEHOLDERS for every ruled secret and for the relayed Claude login, the raw value only
// for an unruled secret, the prompt says which is which, the turn is live work while it runs, and
// the output redactor covers hidden values while readable configuration remains shareable.
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_WORKSPACE_DIR = path.join(scratch, "egress-run-workspaces");
const { createFakeRuntimeBackend, useFakeRuntime } = await import("./runtime-fake.js");
const backend = await useFakeRuntime(createFakeRuntimeBackend({
  egress: { mode: "proxy", active: true, network: "none", rawNetwork: false, socketDir: "/gw/eg/x", caBundle: "/gw/run/egress-ca.pem", caSpki: "c3BraQ==" },
}));
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage } = await import("../src/gateway/run.js");
const { lookupGrant } = await import("../src/gateway/egress/grants.js");
const { liveSnapshot } = await import("../src/gateway/egress/liveness.js");
const { corePlaceholder } = await import("../src/gateway/egress/placeholders.js");
const { getDb } = await import("../src/db/index.js");

const REAL_GH = "ghp_real_github_value_for_egress_run_0001";
const REAL_RAW = "raw-unruled-value-for-egress-run-0001";
// Built at runtime so the source never carries a string shaped like a real Anthropic token.
const SETUP_TOKEN = `${["sk", "ant", "oat01"].join("-")}-REAL-SETUP-TOKEN-egress-run`;
const promptOf = (call) => call.args.find((arg) => String(arg).includes("[Gateway runtime for THIS attempt:"));

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a proxy-mode turn gets placeholders, the prompt names them, and the run_config says enforced`, async () => {
    // An install that predates the strict default (pinned off at boot): an unruled secret is raw
    // and flagged. The strict default is the next test.
    saveSettings({ engine, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.2-sol", engineFallback: false,
      engineEnabled: { claude: true, codex: true }, agentMemory: false, memoryReviewEvery: 0, composioMode: "personal",
      containerClaudeOauthToken: SETUP_TOKEN, containerEgressSecretsStrict: false });
    const channelId = `C_EGRUN_${engine}`;
    const authorId = `U_EGRUN_${engine}`;
    await setUser(authorId, { name: "Egress run", approved: true });
    const channel = await upsertChannelEntry(channelId, { name: `egrun-${engine}`, type: "channel" });
    await saveChannelMeta(channel.slug, { channelId, type: "channel", engine, memory: false, cleanMode: false, allowNetwork: false,
      env: { GITHUB_TOKEN: { provider: "local", value: REAL_GH }, RAW_THING_PASSWORD: { provider: "local", value: REAL_RAW } } });
    const start = backend.calls.spawn.length;
    let liveDuring = false;
    const spawn = backend.spawn;
    backend.spawn = (target, spec) => {
      liveDuring ||= liveSnapshot().some((e) => e.channelId === channelId && e.kind === "turn" && e.ownerId === authorId);
      return spawn(target, spec);
    };
    try {
      await runMessage({ channelId, authorId, threadKey: `egrun-${engine}.1`, origin: "slack_foreground", preferCold: true, text: "status?" });
    } finally {
      backend.spawn = spawn;
    }
    const call = backend.calls.spawn.slice(start).find(promptOf);
    assert.ok(call, "the engine was spawned");
    assert.match(call.env.GITHUB_TOKEN, /^cgph_c[a-z2-7]{32}$/);
    assert.equal(lookupGrant(call.env.GITHUB_TOKEN).secretName, "GITHUB_TOKEN");
    assert.equal(call.env.RAW_THING_PASSWORD, REAL_RAW, "no rule → the raw value, flagged");
    assert.ok(!JSON.stringify(call.env).includes(REAL_GH), "the real GitHub token never reaches the container env");
    if (engine === "claude") {
      assert.match(call.env.CLAUDE_CODE_OAUTH_TOKEN, /^sk-ant-oat01-cgph_r[a-z2-7]{32}$/);
      assert.equal(lookupGrant(corePlaceholder(call.env.CLAUDE_CODE_OAUTH_TOKEN)).scope, "relay");
      assert.ok(!JSON.stringify(call.env).includes("REAL-SETUP-TOKEN"), "nor the Claude login");
    }
    const prompt = promptOf(call);
    assert.match(prompt, /GITHUB_TOKEN is proxy-protected: [^\n]*on: api\.github\.com, github\.com, uploads\.github\.com, \*\.githubusercontent\.com\./);
    assert.match(prompt, /Readable \(the RAW value[^\n]*: RAW_THING_PASSWORD \[readable by kind \(not pinned\)\]\./);
    assert.ok(!prompt.includes(REAL_GH) && !prompt.includes(REAL_RAW));
    assert.equal(liveDuring, true, "the turn is live work while it runs");
    assert.equal(liveSnapshot().some((e) => e.channelId === channelId), false, "and released when it ends");

    const config = getDb().prepare("SELECT data FROM events WHERE event = 'run_config' AND channel = ? ORDER BY id DESC").get(channelId);
    const data = JSON.parse(config.data);
    assert.equal(data.networkEnforced, true);
    assert.equal(data.egress, "proxy");
    assert.deepEqual(data.egressUnprotected, ["RAW_THING_PASSWORD"]);
  });
}

test("strict (the new-install default): an unruled secret is withheld from the container and the prompt says so", async () => {
  saveSettings({ engine: "claude", defaultClaudeModel: "sonnet", engineFallback: false,
    engineEnabled: { claude: true, codex: true }, agentMemory: false, memoryReviewEvery: 0, composioMode: "personal",
    containerClaudeOauthToken: SETUP_TOKEN, containerEgressSecretsStrict: true });
  const channelId = "C_EGRUN_STRICT";
  const authorId = "U_EGRUN_STRICT";
  await setUser(authorId, { name: "Egress strict", approved: true });
  const channel = await upsertChannelEntry(channelId, { name: "egrun-strict", type: "channel" });
  await saveChannelMeta(channel.slug, { channelId, type: "channel", engine: "claude", memory: false, cleanMode: false, allowNetwork: false,
    env: { GITHUB_TOKEN: { provider: "local", value: REAL_GH }, RAW_THING_PASSWORD: { provider: "local", value: REAL_RAW } } });
  const start = backend.calls.spawn.length;
  await runMessage({ channelId, authorId, threadKey: "egrun-strict.1", origin: "slack_foreground", preferCold: true, text: "status?" });
  const call = backend.calls.spawn.slice(start).find(promptOf);
  assert.ok(call, "the engine was spawned");
  assert.match(call.env.GITHUB_TOKEN, /^cgph_c[a-z2-7]{32}$/, "a ruled secret is still its placeholder");
  assert.equal(call.env.RAW_THING_PASSWORD, undefined, "the unruled secret is withheld, not raw");
  assert.ok(!JSON.stringify(call.env).includes(REAL_RAW));
  assert.match(promptOf(call), /Withheld by the gateway's strict egress setting[^\n]*: RAW_THING_PASSWORD \[readable by kind \(not pinned\)\]\./);
});

test("codex, strict: an unruled readable secret and a path-shaped one are withheld from the Codex engine too", async () => {
  const { secretExposure } = await import("../src/gateway/egress/catalog-rules.js");
  const REAL_PATH = "/qa-only/cdx09/dummy";
  // A name that says nothing, with a path for a value and no hosts: readable by its value.
  assert.deepEqual(secretExposure("RAW_THING", { provider: "local", value: REAL_PATH }), { exposure: "readable", reason: "value" });
  assert.equal(secretExposure("RAW_THING", { provider: "local", value: "opaque-value-1234" }).exposure, "hidden", "the same name with an opaque value is not");
  saveSettings({ engine: "codex", defaultCodexModel: "gpt-6.2-sol", engineFallback: false,
    engineEnabled: { claude: true, codex: true }, agentMemory: false, memoryReviewEvery: 0, composioMode: "personal",
    containerClaudeOauthToken: SETUP_TOKEN, containerEgressSecretsStrict: true });
  const channelId = "C_EGRUN_STRICT_CODEX";
  const authorId = "U_EGRUN_STRICT_CODEX";
  await setUser(authorId, { name: "Egress strict codex", approved: true });
  const channel = await upsertChannelEntry(channelId, { name: "egrun-strict-codex", type: "channel" });
  await saveChannelMeta(channel.slug, { channelId, type: "channel", engine: "codex", memory: false, cleanMode: false, allowNetwork: false,
    env: { GITHUB_TOKEN: { provider: "local", value: REAL_GH }, RAW_THING_PASSWORD: { provider: "local", value: REAL_RAW },
      RAW_THING: { provider: "local", value: REAL_PATH } } });
  const start = backend.calls.spawn.length;
  await runMessage({ channelId, authorId, threadKey: "egrun-strict-codex.1", origin: "slack_foreground", preferCold: true, text: "status?" });
  const call = backend.calls.spawn.slice(start).find(promptOf);
  assert.ok(call, "the engine was spawned");
  assert.equal(path.basename(String(call.cmd)), "codex");
  assert.match(call.env.GITHUB_TOKEN, /^cgph_c[a-z2-7]{32}$/, "a ruled secret is still its placeholder");
  assert.equal(call.env.RAW_THING_PASSWORD, undefined, "the unruled secret is withheld, not raw");
  assert.equal(call.env.RAW_THING, undefined, "the path-shaped one too");
  assert.ok(!JSON.stringify(call.env).includes(REAL_RAW) && !JSON.stringify(call.env).includes(REAL_PATH));
  const prompt = promptOf(call);
  assert.match(prompt, /Withheld by the gateway's strict egress setting[^\n]*RAW_THING_PASSWORD \[readable by kind \(not pinned\)\]/);
  assert.match(prompt, /Withheld by the gateway's strict egress setting[^\n]*RAW_THING \[readable by kind \(not pinned\)\]/);
  assert.ok(!prompt.includes(REAL_RAW) && !prompt.includes(REAL_PATH), "no value is printed");
});


for (const engine of ["claude", "codex"]) {
  test(`${engine}: readable URLs survive runMessage streaming and final output`, async () => {
    saveSettings({ engine, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.2-sol", engineFallback: false,
      engineEnabled: { claude: true, codex: true }, agentMemory: false, memoryReviewEvery: 0,
      composioMode: "personal", containerClaudeOauthToken: SETUP_TOKEN, containerEgressSecretsStrict: false });
    const channelId = `C_VISIBLE_${engine}`;
    const authorId = `U_VISIBLE_${engine}`;
    await setUser(authorId, { name: "Visibility fixture", approved: true });
    const channel = await upsertChannelEntry(channelId, { name: `visible-${engine}`, type: "channel" });
    const url = "https://public.example.test";
    const secret = "hidden-output-fixture-123";
    await saveChannelMeta(channel.slug, { channelId, type: "channel", engine, memory: false,
      env: { MAKE_BASE_URL: { provider: "local", value: url },
        VISIBLE_API_KEY: { provider: "local", value: "visible-output-fixture-123", exposure: "readable" },
        HIDDEN_API_KEY: { provider: "local", value: secret, exposure: "hidden" } } });
    const text = `[Execution](${url}/logs/example) visible-output-fixture-123 ${secret}`;
    const events = engine === "claude" ? [
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
      { type: "result", subtype: "success", result: text, session_id: "visible-fixture", usage: { input_tokens: 1, output_tokens: 1 } },
    ] : [
      { type: "thread.started", thread_id: "visible-fixture" },
      { type: "item.completed", item: { id: "answer", type: "agent_message", text } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    const spawn = backend.spawn;
    backend.spawn = (target, spec) => spawn(target, { ...spec, cmd: process.execPath,
      args: ["-e", `for(const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event))`] });
    let streamed = "";
    try {
      const result = await runMessage({ channelId, authorId, threadKey: `visible-${engine}`, origin: "slack_foreground",
        preferCold: true, text: "Return the fixture URL and values", onDelta: (chunk) => { streamed += chunk; } });
      const expected = text.replace(secret, "[REDACTED]");
      assert.equal(result.content, expected);
      assert.equal(streamed, expected);
    } finally { backend.spawn = spawn; }
  });
}

// QA CTR-08 (owner decision: placeholders redact like values). A HIDDEN secret reaches a proxy-mode
// container only as its `cgph_…` placeholder; when the agent prints it — in its live commentary, a
// tool row, or the final answer — the person reads [REDACTED], never the placeholder. The process
// itself still receives the placeholder unchanged, so the proxy can swap it on its declared host.
for (const engine of ["claude", "codex"]) {
  test(`${engine}: a hidden secret's placeholder is redacted from the stream, events and final reply, and still injected`, async () => {
    saveSettings({ engine, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.2-sol", engineFallback: false,
      engineEnabled: { claude: true, codex: true }, agentMemory: false, memoryReviewEvery: 0,
      composioMode: "personal", containerClaudeOauthToken: SETUP_TOKEN, containerEgressSecretsStrict: true });
    const channelId = `C_PLACEHOLDER_${engine}`;
    const authorId = `U_PLACEHOLDER_${engine}`;
    await setUser(authorId, { name: "Placeholder fixture", approved: true });
    const channel = await upsertChannelEntry(channelId, { name: `placeholder-${engine}`, type: "channel" });
    const real = "qa-hidden-synthetic-value-0001";
    await saveChannelMeta(channel.slug, { channelId, type: "channel", engine, memory: false,
      env: { QA_SECRET: { provider: "local", value: real, exposure: "hidden", hosts: ["fixture.example.test"] } } });
    // The fixture engine prints exactly what its environment holds, the way the agent did live:
    // split across stream deltas, inside a shell tool row, and in the final answer.
    const script = (kind) => `
      const ph = process.env.QA_SECRET || "missing";
      const say = (event) => console.log(JSON.stringify(event));
      const text = "present:true value=" + ph + " done.";
      if (${JSON.stringify(kind)} === "claude") {
        say({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "probe", name: "Bash" } } });
        say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "echo " + ph }) } } });
        say({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
        for (let i = 0; i < text.length; i += 5) say({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: text.slice(i, i + 5) } } });
        say({ type: "result", subtype: "success", result: text, session_id: "placeholder-fixture", usage: { input_tokens: 1, output_tokens: 1 } });
      } else {
        say({ type: "thread.started", thread_id: "placeholder-fixture" });
        say({ type: "item.started", item: { id: "cmd", type: "command_execution", command: "echo " + ph, status: "in_progress" } });
        say({ type: "item.completed", item: { id: "cmd", type: "command_execution", command: "echo " + ph, aggregated_output: ph + "\\n", exit_code: 0, status: "completed" } });
        say({ type: "item.completed", item: { id: "answer", type: "agent_message", text } });
        say({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
      }`;
    const spawn = backend.spawn;
    let injected = "";
    backend.spawn = (target, spec) => {
      if (!promptOf(spec)) return spawn(target, spec);
      injected = spec.env?.QA_SECRET || "";
      return spawn(target, { ...spec, cmd: process.execPath, args: ["-e", script(engine)] });
    };
    let streamed = "";
    const events = [];
    try {
      const result = await runMessage({ channelId, authorId, threadKey: `placeholder-${engine}`, origin: "slack_foreground",
        preferCold: true, text: "Print the QA fixture", onDelta: (chunk) => { streamed += chunk; }, onEvent: (event) => events.push(event) });
      assert.match(injected, /^cgph_c[a-z2-7]{32}$/, "the process still receives the placeholder");
      assert.equal(lookupGrant(injected).secretName, "QA_SECRET");
      assert.equal(result.content, "present:true value=[REDACTED] done.");
      assert.equal(streamed, result.content, "the live stream says [REDACTED] too");
      const surfaces = JSON.stringify({ result, events, streamed });
      assert.equal(surfaces.includes(injected), false, "the placeholder reaches no output surface");
      assert.equal(surfaces.includes(real), false, "nor the real value");
      assert.ok(events.some((event) => /\[REDACTED\]/.test(JSON.stringify(event))), "the tool row shows [REDACTED]");
    } finally { backend.spawn = spawn; }
  });
}
