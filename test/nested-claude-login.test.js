import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { installNestedClaudeLogin } = await import("../src/gateway/nested-claude-login.js");
const { nestedClaudeLoginEnv, resolveEgressGrant, __resetGrantCaches } = await import("../src/gateway/egress/grants.js");
const { corePlaceholder } = await import("../src/gateway/egress/placeholders.js");
const { renderClaudeWrapper, CLAUDE_NESTED_LOGIN_FILE } = await import("../src/runtimes/container/vscode.js");
const { runClaude, buildClaudeEnv } = await import("../src/engines/claude.js");
const { qwenProviderEnv } = await import("../src/engines/qwen.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");

function target(id = "C_NESTED") {
  const writes = [];
  return {
    backend: "container", slug: id.toLowerCase(), meta: { channelId: id }, artifactDir: "/artifacts",
    container: { home: "/home/agent", egress: { active: true, mode: "proxy" } },
    runtime: { capabilities: { isolated: true }, writeHomeFile: async (_, entry) => writes.push(entry) }, writes,
  };
}
const oauth = { token: "sk-ant-oat01-FAKE-HOST-TOKEN", source: "operator", expiresAt: Date.now() + 3_600_000 };

test("ordinary container login persists only a channel-bound placeholder, refreshed or cleared at every spawn", async () => {
  const t = target();
  assert.equal(await installNestedClaudeLogin(t, { resolveToken: async () => oauth }), true);
  assert.equal(t.writes[0].file, CLAUDE_NESTED_LOGIN_FILE);
  assert.match(t.writes[0].body, /CLAUDE_CODE_OAUTH_TOKEN='sk-ant-oat01-cgph_r/);
  assert.ok(!JSON.stringify(t.writes).includes(oauth.token));
  assert.ok(!JSON.stringify(t.writes).includes("refreshToken"));
  assert.equal(t.writes[1].file, "/home/agent/.local/bin/claude");
  assert.equal(t.writes[1].mode, 0o700);
  assert.match(t.writes[1].body, /channelgate-login\.env/);
  await installNestedClaudeLogin(t, { resolveToken: async () => ({ token: "", source: "none" }) });
  assert.equal(t.writes[2].body, "", "a removed login clears the persistent managed credential");
});

test("a legacy bridge, host, unbound channel or backend without private HOME writes receives no persistent login", async () => {
  for (const t of [
    { ...target(), container: { egress: { active: false } } },
    { ...target(), meta: {} },
    { ...target(), runtime: {} },
  ]) {
    assert.equal(await installNestedClaudeLogin(t, { resolveToken: async () => assert.fail("must not resolve a raw credential") }), false);
    assert.deepEqual(t.writes, []);
  }
});

test("API-key and bearer installations persist protected grants that resolve live and revoke when removed", async () => {
  const source = { ANTHROPIC_API_KEY: "fake-api-key", ANTHROPIC_AUTH_TOKEN: "fake-bearer" };
  const t = target("C_NESTED_API");
  await installNestedClaudeLogin(t, { resolveToken: async () => ({ token: "", source: "api-key" }), env: source });
  assert.ok(!t.writes[0].body.includes("fake-api-key"));
  const env = nestedClaudeLoginEnv({ target: t, relay: { source: "api-key" }, env: source });
  for (const [name, value] of Object.entries(env)) {
    const grant = await resolveEgressGrant(corePlaceholder(value), { env: source });
    assert.equal(grant.value, source[name]);
    assert.equal(grant.channelId, "C_NESTED_API");
    assert.deepEqual(grant.hosts, ["api.anthropic.com"]);
    assert.ok(grant.headers.includes("x-api-key"));
    __resetGrantCaches();
    assert.equal(await resolveEgressGrant(corePlaceholder(value), { env: {} }), null);
  }
});

test("API credentials intended for a custom endpoint are never relayed to Anthropic", async () => {
  const t = target("C_NESTED_CUSTOM");
  const custom = { ANTHROPIC_API_KEY: "custom-key", ANTHROPIC_BASE_URL: "https://custom.invalid" };
  assert.deepEqual(nestedClaudeLoginEnv({ target: t, relay: { source: "api-key" }, env: custom }), {});
  const canonical = nestedClaudeLoginEnv({ target: t, relay: { source: "api-key" }, env: { ANTHROPIC_API_KEY: "custom-key" } });
  assert.equal(await resolveEgressGrant(corePlaceholder(canonical.ANTHROPIC_API_KEY), { env: custom }), null,
    "changing the destination revokes a previously minted canonical grant");
});

test("nested Claude resets inherited Qwen routing and nested-session guard; editor wrappers retain the HOME fallback", () => {
  const dir = tempDir("cg-nested-wrapper-");
  const loginEnvFile = path.join(dir, "login.env");
  const wrapper = path.join(dir, "claude");
  const binary = path.join(dir, "actual-claude");
  const placeholder = "sk-ant-oat01-cgph_r_test";
  writeFileSync(loginEnvFile, `CLAUDE_CODE_OAUTH_TOKEN='${placeholder}'\n`);
  writeFileSync(binary, `#!/usr/bin/env node
const names = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "CG_CLAUDE_MAIN"];
console.log(JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name] || ""]))));
`);
  chmodSync(binary, 0o700);
  // This is the same renderer SSH/editor installation calls, with its temporary token gone.
  writeFileSync(wrapper, renderClaudeWrapper({ loginEnvFile, tokenFile: path.join(dir, "removed-editor-token"), claudeBin: binary }));
  chmodSync(wrapper, 0o700);
  const result = JSON.parse(execFileSync(wrapper, ["-p", "hello", "--model", "opus"], { encoding: "utf8", env: {
    ...process.env, ANTHROPIC_BASE_URL: "https://qwen.invalid/apps/anthropic", ANTHROPIC_AUTH_TOKEN: "qwen-key",
    ANTHROPIC_API_KEY: "wrong-key", CLAUDE_CODE_OAUTH_TOKEN: "wrong-token", CLAUDECODE: "1",
  } }));
  assert.deepEqual(result, { ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: placeholder, CLAUDECODE: "", CG_CLAUDE_MAIN: "" });
  writeFileSync(loginEnvFile, "ANTHROPIC_API_KEY='cgph_r_api'\n");
  const keyed = JSON.parse(execFileSync(wrapper, [], { encoding: "utf8", env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "old-token" } }));
  assert.equal(keyed.ANTHROPIC_API_KEY, "cgph_r_api");
  assert.equal(keyed.CLAUDE_CODE_OAUTH_TOKEN, "");
  const editorToken = path.join(dir, "removed-editor-token");
  writeFileSync(editorToken, "old-oauth");
  const keyedWithEditor = JSON.parse(execFileSync(wrapper, [], { encoding: "utf8", env: process.env }));
  assert.equal(keyedWithEditor.CLAUDE_CODE_OAUTH_TOKEN, "", "an old editor login cannot override an API-key or removed HOME login");
  writeFileSync(loginEnvFile, "");
  assert.equal(readFileSync(loginEnvFile, "utf8"), "");
  const missing = JSON.parse(execFileSync(wrapper, [], { encoding: "utf8", env: { ...process.env, ANTHROPIC_BASE_URL: "https://qwen.invalid", ANTHROPIC_AUTH_TOKEN: "qwen-key" } }));
  assert.equal(missing.ANTHROPIC_BASE_URL, "", "a missing Claude login must not silently delegate to Qwen");
  assert.equal(missing.ANTHROPIC_AUTH_TOKEN, "");
  assert.equal(missing.CLAUDE_CODE_OAUTH_TOKEN, "");
  const main = JSON.parse(execFileSync(wrapper, [], { encoding: "utf8", env: {
    ...process.env, CG_CLAUDE_MAIN: "1", ANTHROPIC_BASE_URL: "https://main.invalid",
    ANTHROPIC_AUTH_TOKEN: "main-auth", CLAUDE_CODE_OAUTH_TOKEN: "main-oauth",
  } }));
  assert.equal(main.ANTHROPIC_BASE_URL, "https://main.invalid", "gateway-managed main Claude preserves its resolved endpoint");
  assert.equal(main.ANTHROPIC_AUTH_TOKEN, "main-auth");
  assert.equal(main.CLAUDE_CODE_OAUTH_TOKEN, "main-oauth");
  assert.equal(main.CG_CLAUDE_MAIN, "", "the main-process marker is consumed before tools or children inherit it");
});

test("nested Claude drops Bedrock routing, bearer, model pins and transcript home before its independent login", () => {
  const dir = tempDir("cg-nested-bedrock-");
  const wrapper = path.join(dir, "claude");
  const binary = path.join(dir, "actual-claude");
  const loginEnvFile = path.join(dir, "login.env");
  writeFileSync(loginEnvFile, "ANTHROPIC_API_KEY='cgph_r_anthropic'\n");
  writeFileSync(binary, `#!/usr/bin/env node
const names = ["CLAUDE_CODE_USE_BEDROCK", "AWS_BEARER_TOKEN_BEDROCK", "AWS_REGION", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY"];
console.log(JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name] || ""]))));
`);
  chmodSync(binary, 0o700);
  writeFileSync(wrapper, renderClaudeWrapper({ loginEnvFile, claudeBin: binary }));
  chmodSync(wrapper, 0o700);
  const output = JSON.parse(execFileSync(wrapper, [], { encoding: "utf8", env: {
    ...process.env, CLAUDE_CODE_USE_BEDROCK: "1", AWS_BEARER_TOKEN_BEDROCK: "cgph_r_bedrock",
    AWS_REGION: "eu-central-1", ANTHROPIC_MODEL: "eu.anthropic.claude-sonnet-4-6-v1:0",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "eu.anthropic.claude-sonnet-4-6-v1:0", CLAUDE_CONFIG_DIR: "/home/agent/.claude-bedrock",
  } }));
  assert.deepEqual(output, { CLAUDE_CODE_USE_BEDROCK: "", AWS_BEARER_TOKEN_BEDROCK: "", AWS_REGION: "", ANTHROPIC_MODEL: "", ANTHROPIC_DEFAULT_SONNET_MODEL: "", CLAUDE_CONFIG_DIR: "/home/agent/.claude", ANTHROPIC_API_KEY: "cgph_r_anthropic" });
});

test("nested Claude drops Vertex and Foundry routing with their tokens, so it never calls the parent's cloud with no credential", () => {
  const dir = tempDir("cg-nested-cloud-");
  const wrapper = path.join(dir, "claude");
  const binary = path.join(dir, "actual-claude");
  const loginEnvFile = path.join(dir, "login.env");
  writeFileSync(loginEnvFile, "CLAUDE_CODE_OAUTH_TOKEN='sk-ant-oat01-cgph_r_test'\n");
  const names = ["CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_SKIP_VERTEX_AUTH", "ANTHROPIC_VERTEX_PROJECT_ID", "ANTHROPIC_VERTEX_BASE_URL", "CLOUD_ML_REGION",
    "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"];
  writeFileSync(binary, `#!/usr/bin/env node
const names = ${JSON.stringify([...names, "CLAUDE_CODE_OAUTH_TOKEN"])};
console.log(JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name] || ""]))));
`);
  chmodSync(binary, 0o700);
  writeFileSync(wrapper, renderClaudeWrapper({ loginEnvFile, claudeBin: binary }));
  chmodSync(wrapper, 0o700);
  // Exactly what a Vertex or a Foundry license starts its main process with (claudeProviderEnv).
  const inherited = {
    CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_SKIP_VERTEX_AUTH: "1", ANTHROPIC_VERTEX_PROJECT_ID: "fixture-project-1",
    ANTHROPIC_VERTEX_BASE_URL: "https://europe-west1-aiplatform.googleapis.com/v1", CLOUD_ML_REGION: "europe-west1", ANTHROPIC_AUTH_TOKEN: "cgph_r_vertex",
    CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_BASE_URL: "https://acme.services.ai.azure.com/anthropic",
    ANTHROPIC_FOUNDRY_API_KEY: "cgph_r_foundry", ANTHROPIC_FOUNDRY_AUTH_TOKEN: "cgph_r_foundry_bearer",
  };
  const output = JSON.parse(execFileSync(wrapper, [], { encoding: "utf8", env: { ...process.env, ...inherited } }));
  assert.deepEqual(output, { ...Object.fromEntries(names.map((name) => [name, ""])), CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-cgph_r_test" });
});

test("Qwen's main container process bypasses the Anthropic launcher and keeps its own provider credential", async () => {
  const backend = createFakeRuntimeBackend();
  const t = fakeTarget(backend, "nested-qwen", { channelId: "C_NESTED_QWEN" });
  mkdirSync(t.cwd, { recursive: true });
  const providerEnv = qwenProviderEnv({ apiKey: "fake-qwen-key", baseUrl: "https://qwen.invalid/apps/anthropic" });
  await runClaude({ cwd: t.cwd, prompt: "hello", target: t, providerEnv, engineId: "qwen", model: "qwen3.8-max", sessionId: "nested-qwen", isNewSession: true });
  assert.equal(backend.calls.spawn[0].cmd, "/usr/local/bin/claude");
  const env = buildClaudeEnv({ target: t, oauthToken: oauth.token, providerEnv }, {});
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "fake-qwen-key");
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

// ── A channel whose approved harnesses leave the gateway's own Claude out ─────────────────────────
const { channelEngineRefusal } = await import("../src/gateway/channel-engines.js");
const { containerClaudeCredential } = await import("../src/gateway/egress/grants.js");

test("a channel that does not approve Claude gets no nested login: nothing resolved, only the reason", async () => {
  for (const approvedEngines of [["harness:codex"], ["codex"], [], "claude"]) {
    const t = target("C_NESTED_OFF");
    t.meta.approvedEngines = approvedEngines;
    assert.equal(await installNestedClaudeLogin(t, {
      resolveToken: async () => assert.fail("the gateway's login must not be resolved for this channel"),
      env: { ANTHROPIC_API_KEY: "fake-api-key" },
    }), false);
    assert.equal(t.writes[0].file, CLAUDE_NESTED_LOGIN_FILE);
    assert.ok(t.writes[0].body.includes(channelEngineRefusal(t.meta, "claude")));
    if (Array.isArray(approvedEngines) && approvedEngines.length) assert.match(t.writes[0].body, /Approved here: Codex/);
    assert.ok(!/cgph_|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|fake-api-key/.test(t.writes[0].body), "no credential name or placeholder is written");
    assert.equal(t.writes[1].file, "/home/agent/.local/bin/claude", "the launcher still replaces whatever an earlier turn installed");
  }
  for (const approvedEngines of [null, ["claude"], ["harness:claude"], ["codex", "claude"]]) {
    const t = target("C_NESTED_ON");
    if (approvedEngines) t.meta.approvedEngines = approvedEngines;
    assert.equal(await installNestedClaudeLogin(t, { resolveToken: async () => oauth }), true);
    assert.match(t.writes[0].body, /CLAUDE_CODE_OAUTH_TOKEN='sk-ant-oat01-cgph_r/);
  }
});

test("claude in a channel that does not approve it starts signed out and says why, whatever it inherited", async () => {
  const t = target("C_NESTED_OFF_RUN");
  t.meta.approvedEngines = ["harness:codex"];
  await installNestedClaudeLogin(t, { resolveToken: async () => oauth });
  const dir = tempDir("cg-nested-off-");
  const loginEnvFile = path.join(dir, "login.env");
  const wrapper = path.join(dir, "claude");
  const binary = path.join(dir, "actual-claude");
  const stderrFile = path.join(dir, "stderr");
  const editorToken = path.join(dir, "editor-token");
  writeFileSync(loginEnvFile, t.writes[0].body);
  writeFileSync(editorToken, "sk-ant-oat01-cgph_r_left_by_an_editor");
  const names = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "AWS_BEARER_TOKEN_BEDROCK"];
  writeFileSync(binary, `#!/usr/bin/env node
console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name => [name, process.env[name] || ""]))));
`);
  chmodSync(binary, 0o700);
  writeFileSync(wrapper, renderClaudeWrapper({ loginEnvFile, tokenFile: editorToken, claudeBin: binary }));
  chmodSync(wrapper, 0o700);
  const stdout = execFileSync("sh", ["-c", `"$1" -p hello 2>"$2"`, "sh", wrapper, stderrFile], { encoding: "utf8", env: {
    ...process.env, ANTHROPIC_BASE_URL: "https://parent.invalid", ANTHROPIC_AUTH_TOKEN: "parent-auth", ANTHROPIC_API_KEY: "parent-key",
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-cgph_r_parent", CLAUDE_CODE_USE_BEDROCK: "1", AWS_BEARER_TOKEN_BEDROCK: "cgph_r_parent_bedrock",
  } });
  assert.deepEqual(JSON.parse(stdout), Object.fromEntries(names.map((name) => [name, ""])),
    "neither the parent's credential, nor an editor's token file, nor the gateway's login reaches it");
  assert.equal(readFileSync(stderrFile, "utf8"), `claude: ${channelEngineRefusal(t.meta, "claude")}\n`);
});

test("the proxy stops answering for the gateway's Claude login the moment a channel stops approving it, and resumes after", async () => {
  __resetGrantCaches();
  const t = target("C_NESTED_PAUSE");
  let approvedEngines = null;
  const deps = { relayToken: async () => ({ token: "fake-live-access-token" }), metaFor: async (id) => ({ channelId: id, approvedEngines }) };
  // Minted while the channel still approved Claude: this placeholder is now in files and processes.
  const core = corePlaceholder(containerClaudeCredential({ target: t, relay: oauth, channelId: "C_NESTED_PAUSE" }).token);
  assert.equal((await resolveEgressGrant(core, deps)).value, "fake-live-access-token");
  for (const policy of [["harness:codex"], ["codex"], []]) {
    approvedEngines = policy;
    assert.equal(await resolveEgressGrant(core, deps), null, `refused under ${JSON.stringify(policy)} — warm relay cache included`);
  }
  for (const policy of [["harness:claude"], ["codex", "claude"], null]) {
    approvedEngines = policy;
    const grant = await resolveEgressGrant(core, deps);
    assert.equal(grant?.value, "fake-live-access-token", "paused, never revoked: approving again needs no new placeholder");
    assert.deepEqual(grant.hosts, ["api.anthropic.com"]);
  }
  // Another channel on the same login is untouched by this channel's list.
  const other = corePlaceholder(containerClaudeCredential({ target: target("C_NESTED_OTHER"), relay: oauth, channelId: "C_NESTED_OTHER" }).token);
  approvedEngines = ["harness:codex"];
  assert.equal((await resolveEgressGrant(other, { ...deps, metaFor: async (id) => ({ channelId: id }) })).value, "fake-live-access-token");
});

test("the gateway's API-key Claude login pauses the same way and is revoked only when the key is gone", async () => {
  __resetGrantCaches();
  const source = { ANTHROPIC_API_KEY: "fake-api-key", ANTHROPIC_AUTH_TOKEN: "fake-bearer" };
  const t = target("C_NESTED_API_PAUSE");
  const env = nestedClaudeLoginEnv({ target: t, relay: { source: "api-key" }, env: source });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);
  for (const [name, value] of Object.entries(env)) {
    const core = corePlaceholder(value);
    assert.equal(await resolveEgressGrant(core, { env: source, metaFor: async () => ({ approvedEngines: ["harness:codex"] }) }), null);
    assert.equal((await resolveEgressGrant(core, { env: source, metaFor: async () => ({ approvedEngines: ["claude"] }) })).value, source[name]);
  }
});
