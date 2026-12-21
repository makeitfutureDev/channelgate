// QA ADM-008-B (0.7.3): Claude Code resumed with `-r <id>` and no `--model` keeps the model the
// session last ran on, so a model an admin cleared (the gateway default, a conversation default, a
// thread pin) went on answering every thread that had run on it while the gateway recorded "no
// model". A resume or fork with no model now asks the CLI for its own default (`--model default`)
// on an Anthropic account route; a provider route is left as it was; and "default" is an argv
// value only — nothing the runner hands back names it as a model.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";
import { createFakeRuntime } from "./fixtures/fake-runtime-backend.js";

ensureTestEnv();

const { runClaude } = await import("../src/engines/claude.js") as any;
const { claudeModelArg, claudeRouteIsAccount, CLAUDE_CLI_DEFAULT_MODEL } = await import("../src/engines/claude-model-arg.ts");
const { saveSettings } = await import("../src/config/settings.js") as any;
const store = await import("../src/config/engine-licenses.js") as any;
const registry = await import("../src/engines/registry.js") as any;
const { licenseLoginHome } = await import("../src/engines/license-state.js") as any;
const extra = await import("../src/engines/bedrock.js") as any;

const modelOf = (args: string[]) => (args.includes("--model") ? args[args.indexOf("--model") + 1] : null);
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

// Every place the runner's answer could carry a model name, collected for one assertion.
function modelFieldsOf(value: Record<string, unknown> | undefined) {
  if (!value) return [];
  return ["model", "requestedModel", "primaryModel", "sessionModel"].map((key) => value[key]).filter((v) => v !== undefined);
}

test("the CLI's default is asked for on a resume or fork with no model, and only there", () => {
  assert.equal(CLAUDE_CLI_DEFAULT_MODEL, "default");
  assert.equal(claudeModelArg({ model: "", resumes: true }), "default");
  assert.equal(claudeModelArg({ model: "", resumes: false }), "");
  assert.equal(claudeModelArg({ model: "", resumes: true, resumeTakesCliDefault: false }), "");
  assert.equal(claudeModelArg({ model: "claude-opus-5-5", resumes: true }), "claude-opus-5-5");
  assert.equal(claudeModelArg({ model: "claude-opus-5-5", resumes: false, resumeTakesCliDefault: false }), "claude-opus-5-5");
});

test("an Anthropic account route is the gateway's own login or a sign-in; anything else is a provider", () => {
  assert.equal(claudeRouteIsAccount(null), true, "the gateway's own login");
  assert.equal(claudeRouteIsAccount(undefined), true);
  assert.equal(claudeRouteIsAccount({ CLAUDE_CODE_OAUTH_TOKEN: "cgph_r", CLAUDE_CONFIG_DIR: "/home/agent/.claude-lic" }), true, "a Claude sign-in license");
  for (const env of [
    { CLAUDE_CONFIG_DIR: "/c", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-central-1", AWS_BEARER_TOKEN_BEDROCK: "k" },
    { CLAUDE_CONFIG_DIR: "/c", CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "p", ANTHROPIC_AUTH_TOKEN: "t" },
    { CLAUDE_CONFIG_DIR: "/c", CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_BASE_URL: "https://x", ANTHROPIC_FOUNDRY_API_KEY: "k" },
    { CLAUDE_CONFIG_DIR: "/c", ANTHROPIC_BASE_URL: "https://llm.example.com", ANTHROPIC_API_KEY: "k" },
    { ANTHROPIC_BASE_URL: "https://dashscope.example.com", ANTHROPIC_AUTH_TOKEN: "k", ANTHROPIC_MODEL: "qwen" },
  ]) assert.equal(claudeRouteIsAccount(env), false, Object.keys(env).join(","));
});

function startTurn(rt: any, options: Record<string, unknown>) {
  const target = rt.target();
  const pending = runClaude({ cwd: target.cwd, prompt: "hello", sessionId: "thread-session", target, timeoutMs: 60_000, ...options });
  return { pending, spec: rt.spawns.at(-1), child: rt.children.at(-1) };
}

test("a resumed cold turn on the gateway's login runs the CLI default, and reports only the model the CLI names", async () => {
  const rt = createFakeRuntime();
  const { pending, spec, child } = startTurn(rt, { isNewSession: false, model: "" });
  assert.equal(modelOf(spec.args), "default");
  child.stdout.write(line({ type: "system", subtype: "init", session_id: "thread-session", model: "claude-sonnet-5-5" }));
  child.stdout.write(line({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "ok" }] } }));
  child.stdout.write(line({ type: "result", subtype: "success", result: "ok", session_id: "thread-session" }));
  child.emit("close", 0, null);
  const result = await pending;
  assert.equal(result.content, "ok");
  for (const value of modelFieldsOf(result)) assert.notEqual(value, "default");
  assert.equal(result.primaryModel, "claude-sonnet-5-5", "the model the CLI reports, never the argv value");
});

test("a failed resumed turn keeps the requested model empty, so no retry or record names \"default\"", async () => {
  const rt = createFakeRuntime();
  const { pending, spec, child } = startTurn(rt, { isNewSession: false });
  assert.equal(modelOf(spec.args), "default");
  child.stderr.write("boom\n");
  child.emit("close", 1, null);
  const error = await pending.then(() => null, (e: any) => e);
  assert.ok(error, "the turn failed");
  assert.equal(error.details.requestedModel, "");
  for (const value of modelFieldsOf(error.details)) assert.notEqual(value, "default");
});

test("the runner reads the route: a sign-in resumes on the default, a provider resumes as before", async () => {
  const cases = [
    { providerEnv: { CLAUDE_CODE_OAUTH_TOKEN: "cgph_r_fixture", CLAUDE_CONFIG_DIR: "/home/agent/.claude-lic" }, expected: "default" },
    { providerEnv: { CLAUDE_CONFIG_DIR: "/c", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-central-1", AWS_BEARER_TOKEN_BEDROCK: "cgph_k" }, expected: null },
    { providerEnv: { CLAUDE_CONFIG_DIR: "/c", ANTHROPIC_BASE_URL: "https://llm.example.com", ANTHROPIC_API_KEY: "cgph_k" }, expected: null },
  ];
  for (const { providerEnv, expected } of cases) {
    for (const session of [{ isNewSession: false }, { isNewSession: true, forkSourceSessionId: "source-session" }]) {
      const rt = createFakeRuntime();
      const { pending, spec, child } = startTurn(rt, { ...session, providerEnv, claudeOauthToken: "" });
      assert.equal(modelOf(spec.args), expected, `${Object.keys(providerEnv).join(",")} ${JSON.stringify(session)}`);
      child.stdout.write(line({ type: "result", subtype: "success", result: "ok", session_id: "s" }));
      child.emit("close", 0, null);
      await pending;
    }
    // A new session with no model passes nothing on every route.
    const rt = createFakeRuntime();
    const { pending, spec, child } = startTurn(rt, { isNewSession: true, providerEnv, claudeOauthToken: "" });
    assert.equal(modelOf(spec.args), null);
    child.stdout.write(line({ type: "result", subtype: "success", result: "ok", session_id: "s" }));
    child.emit("close", 0, null);
    await pending;
  }
});

// ── Through the adapters that share the runner ─────────────────────────────────────────────────
function hostTarget(calls: any[]) {
  return {
    backend: "host", cwd: "/work", meta: { channelId: "C_RESUME_MODEL" },
    runtime: {
      capabilities: { isolated: false },
      spawn(_target: unknown, spec: any) {
        calls.push(spec);
        const child: any = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        queueMicrotask(() => {
          child.stdout.write(line({ type: "result", subtype: "success", result: "ok", session_id: "s", usage: { input_tokens: 1, output_tokens: 1 } }));
          child.emit("close", 0);
        });
        return child;
      },
    },
  };
}
const turn = (target: unknown, fresh: boolean, model = "") => ({
  cwd: "/work", prompt: "hi", session: { id: "thread-session", fresh }, target,
  runtime: { pluginRuntime: null, settingsFile: "/lockdown.json", model, keepAliveMs: 0 },
});
function login(configDir: string) {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(path.join(configDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: "sk-ant-oat01-resume-fixture", refreshToken: "refresh-stays-on-host",
    expiresAt: Date.now() + 3_600_000, refreshTokenExpiresAt: Date.now() + 86_400_000,
  } }));
}

test("the built-in Claude adapter resumes a thread with no model on the CLI default", async () => {
  const calls: any[] = [];
  const adapter = registry.requireAdapter("claude");
  await adapter.run({ ...turn(hostTarget(calls), false), claudeOauthToken: "sk-ant-oat01-fixture" });
  await adapter.run({ ...turn(hostTarget(calls), true), claudeOauthToken: "sk-ant-oat01-fixture" });
  await adapter.run({ ...turn(hostTarget(calls), false, "claude-haiku-5-5"), claudeOauthToken: "sk-ant-oat01-fixture" });
  assert.deepEqual(calls.map((spec) => modelOf(spec.args)), ["default", null, "claude-haiku-5-5"]);
});

test("a Claude sign-in license resumes on the CLI default; a provider license resumes as before", async (t) => {
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
  const seat = store.createLicense({ kind: "claude-login", label: "Resume seat" });
  login(licenseLoginHome(seat.id));
  t.after(() => rmSync(licenseLoginHome(seat.id), { recursive: true, force: true }));
  const signIn: any[] = [];
  const seatAdapter = registry.requireAdapter(seat.id);
  await seatAdapter.run(turn(hostTarget(signIn), false));
  await seatAdapter.run(turn(hostTarget(signIn), true));
  assert.deepEqual(signIn.map((spec) => modelOf(spec.args)), ["default", null]);

  const server = store.createLicense({ kind: "claude-aws", label: "Resume Bedrock", type: "api", region: "eu-central-1", apiKey: "fixture-provider-key-0001" });
  const provider: any[] = [];
  const serverAdapter = registry.requireAdapter(server.id);
  await serverAdapter.run(turn(hostTarget(provider), false));
  await serverAdapter.run(turn(hostTarget(provider), true));
  assert.deepEqual(provider.map((spec) => modelOf(spec.args)), [null, null], "Bedrock: no model asked for, resumed or new");
});

test("Claude Extra resumes on the CLI default on a subscription, and as before on Bedrock", async (t) => {
  const configDir = extra.bedrockLoginHome();
  rmSync(configDir, { recursive: true, force: true });
  login(configDir);
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const adapter = extra.makeBedrockAdapter(registry.adapterFor("claude"));
  const calls: any[] = [];
  await adapter.run(turn(hostTarget(calls), false));
  await adapter.run(turn(hostTarget(calls), true));
  assert.deepEqual(calls.map((spec) => modelOf(spec.args)), ["default", null]);

  // The same directory switched to the AWS wizard's Bedrock setup: a provider route.
  writeFileSync(path.join(configDir, "settings.json"), JSON.stringify({ env: { AWS_REGION: "eu-central-1", AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key" } }));
  const bedrock: any[] = [];
  await adapter.run(turn(hostTarget(bedrock), false));
  await adapter.run(turn(hostTarget(bedrock), true));
  assert.equal(bedrock[0].env.CLAUDE_CODE_USE_BEDROCK, "1", "the run took the Bedrock route");
  assert.deepEqual(bedrock.map((spec) => modelOf(spec.args)), [null, null]);
});
