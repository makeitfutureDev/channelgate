// The Antigravity engine adapter (src/engines/adapters.js `agy`): a LICENSE-ONLY TEMPLATE. Its id is
// a registered harness with a validated manifest, a static model catalog and its MCP selection
// rules, but it holds no credential: it is never enabled, pooled or the gateway default, its runner
// refuses before anything is spawned, its health check never starts a process, it never runs on the
// host, and — outside the claude ↔ codex failover graph — a failed default ends with Antigravity's
// own error plus the manual-switch hint. The workspace-guard refusal ends the turn outright.
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

const scratch = ensureTestEnv() as string;
process.env.SESSION_KEEPALIVE = "0";

type Row = Record<string, any>;
const registry = await import("../src/engines/registry.js");
const { validateEngineAdapter } = await import("../src/engines/contract.js");
const { HARNESSES } = await import("../src/engines/license-state.js");
const settings = await import("../src/config/settings.js");
const { saveSettings, isEngineEnabled, getEngine, getEnabledEngines, DEFAULT_ASSUMED_MODELS } = settings;
const { assertEngineSelectable } = await import("../src/engines/selection.js");
const { defaultRefusal } = await import("../src/gateway/default-license.ts");
const { selectableLicenses } = await import("../src/gateway/license-pool.js");
const { approvedHarnessOptions } = await import("../src/gateway/approved-harnesses.js");
const models = await import("../src/engines/agy-models.ts");
const { resolveAgyMcpConfig, AGY_SSE_UNAVAILABLE_REASON } = await import("../src/engines/agy-mcp.ts");
const { engineTokenFigures } = await import("../src/engines/harness-usage.ts");
const failover = await import("../src/gateway/run-attempts/failover.ts");
const { runtimeSwitchHint } = await import("../src/gateway/runtime-switch-hint.ts");
const { agyWorkspaceRefusal, AGY_WORKSPACE_REFUSAL_CODE } = await import("../src/gateway/agy-workspace-guard.ts");
const { isDiagnosableRunError } = await import("../src/gateway/diagnosis.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");

const agy = registry.adapterFor("agy") as Row;
// A license of the harness, registered for this file only: the shape license-adapters.js gives an
// administrator-added record (the template's facts plus `license`).
const LICENSE = "agy-api-0123abcd";
const dynamicBefore = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
const withLicense = () => registry.engineRegistry.setDynamic([...dynamicBefore, {
  ...agy, id: LICENSE, label: "Test Gemini key",
  license: Object.freeze({ kind: "agy-api", kindLabel: "Gemini API key or model gateway", type: "api", typeLabel: "API", channelId: "" }),
}]);
const withoutLicense = () => registry.engineRegistry.setDynamic(dynamicBefore);
test.after(withoutLicense);

test("the manifest is the brief's: a validated, license-only Antigravity template", () => {
  assert.ok(registry.ENGINE_IDS.includes("agy"));
  assert.equal(agy.label, "Antigravity");
  assert.equal(agy.cli, "agy");
  assert.equal(registry.harnessOf("agy"), "agy");
  const facts = {
    defaultModelKey: "defaultAgyModel", defaultEffortKey: "defaultAgyEffort", mcpMetaKey: "allowedMcps", mcpSelection: "pattern",
    instructionFile: "AGENTS.md", skillsDir: ".agents/skills", mcpTransport: "home-file", contextWindow: 1_000_000,
    nativeFileRead: true, mintsOwnSessionId: true, optIn: true, licenseOnly: true,
  };
  for (const [key, value] of Object.entries(facts)) assert.equal(agy[key], value, key);
  assert.deepEqual([...agy.transientKinds], ["transient"]);
  assert.deepEqual(agy.pluginCapabilities, { sourceManifest: "codex", manifest: "", components: ["skills", "mcpServers"] });
  const off = ["nativeFork", "warmPool", "interruptSteer", "compact", "realCost", "usageLimitFallback", "settingsFile", "hostRuntime"];
  for (const key of off) assert.equal(agy.supports[key], false, key);
  // Its PreToolUse hook asks through the same cards as Claude's permission tool (agy-tool-policy.ts).
  assert.equal(agy.supports.permissionPrompt, true);
  assert.equal(agy.supports.userSkillOverlay, true);
  assert.deepEqual([...agy.supports.networkModes].sort(), ["off", "on"]);
  assert.equal(agy.resumeCommand("conv-1"), "agy --conversation conv-1");
  assert.equal(registry.isLicenseTemplate("agy"), true);
  // The contract checks the new facts' shapes.
  assert.throws(() => validateEngineAdapter({ ...agy, licenseOnly: "yes" }), /malformed licenseOnly/);
  assert.throws(() => validateEngineAdapter({ ...agy, supports: { ...agy.supports, hostRuntime: "no" } }), /malformed hostRuntime/);
  // The UI manifest marks the template and how a license of it is added.
  const ui = (registry.engineUiManifest() as Row[]).find((m) => m.id === "agy") as Row;
  assert.equal(ui.licenseOnly, true);
  assert.equal(ui.addLicenseLabel, "Add an Antigravity license");
  assert.equal(ui.harnessBeta, true);
  assert.equal(HARNESSES.find((h: Row) => h.id === "agy")?.beta, true);
});

test("compileConfinement carries the network fact and fails closed", () => {
  const on = agy.compileConfinement({ mode: "worker", allowNetwork: true });
  const off = agy.compileConfinement({ mode: "worker", allowNetwork: false });
  assert.notDeepEqual(on, off, "the switch reaches the compiled facts");
  assert.equal(JSON.stringify(off).includes("\"on\""), false, "network off compiles to off");
});

test("the template is never enabled, pooled, approved or the gateway default — even when switched on", async () => {
  saveSettings({ engineLicenses: [], engine: "agy", enginePool: "", engineEnabled: { claude: true, codex: true, agy: true } });
  assert.equal(isEngineEnabled("agy"), false);
  assert.ok(!getEnabledEngines().includes("agy"));
  assert.notEqual(getEngine(), "agy", "a stored template default falls back");
  assert.deepEqual(selectableLicenses("agy", {}), []);
  assert.ok(!registry.listedEngineIds().includes("agy"));
  assert.ok(!registry.offeredHarnessIds().includes("agy"), "no license yet: the harness is offered nowhere");
  assert.ok(!approvedHarnessOptions().some((option: Row) => option.value === "agy" || option.value === "harness:agy"));
  const refusal = "Antigravity runs through an added license. An organization admin adds one on the gateway's Licenses page, then picks Antigravity again.";
  assert.equal(registry.licenseTemplateRefusal("agy"), refusal);
  assert.equal(defaultRefusal("agy"), refusal);
  await assert.rejects(assertEngineSelectable("agy", { settingsPatch: { engineEnabled: { agy: true } } }), (error: Row) => error.message === refusal && error.code === "engine_selection_unavailable");
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
});

test("a license of the harness is offered and selectable, but a Beta harness is never the gateway default", () => {
  withLicense();
  try {
    saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true, [LICENSE]: true } });
    assert.equal(isEngineEnabled(LICENSE), true);
    assert.equal(registry.isLicenseTemplate(LICENSE), false, "a license spread from the template is not a template");
    assert.deepEqual(selectableLicenses("agy", {}), [LICENSE]);
    assert.ok(registry.offeredHarnessIds().includes("agy"));
    assert.equal(registry.gatewayDefaultHarnessRefusal(LICENSE), "Antigravity is in Beta, so it cannot be the gateway default. Pick it for a conversation or a thread instead.");
    assert.equal(defaultRefusal(LICENSE), registry.gatewayDefaultHarnessRefusal(LICENSE));
    saveSettings({ engine: LICENSE });
    assert.notEqual(getEngine(), LICENSE, "a stored Beta default falls back");
  } finally {
    saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
    withoutLicense();
  }
});

test("the settings keys and the assumed default model", () => {
  assert.equal(DEFAULT_ASSUMED_MODELS.agy, "gemini-3.1-pro-low");
  assert.equal(models.AGY_DEFAULT_MODEL, "gemini-3.1-pro-low");
  assert.equal(registry.modelBelongsToEngine("gemini-3.1-pro-low", "agy"), true);
  assert.equal(registry.modelBelongsToEngine("opus", "agy"), false);
});

test("the static catalog splits each slug into a family and its efforts, and joins them back", () => {
  const families = models.agyModelFamilies();
  assert.deepEqual(agy.models.map((m: Row) => m.value), families.map((f) => f.value));
  const neon = families.find((f) => f.value === "gemini-4-neon") as Row;
  assert.equal(neon.label, "Gemini 4 Neon");
  assert.deepEqual(neon.efforts, ["low", "medium", "high", "xhigh"], "efforts in the gateway's order, not the CLI's");
  assert.equal(neon.defaultEffort, "medium");
  const pro = families.find((f) => f.value === "gemini-3.1-pro") as Row;
  assert.deepEqual(pro.efforts, ["low", "high"]);
  assert.equal(pro.defaultEffort, "low", "no medium: the lightest");
  assert.deepEqual(models.splitAgyModel("gemini-4-neon-xhigh"), { family: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(models.splitAgyModel("gemini-4-neon"), { family: "gemini-4-neon", effort: "" });
  assert.equal(models.agyModelSlug("gemini-4-neon", "high"), "gemini-4-neon-high");
  assert.equal(models.agyModelSlug("gemini-4-neon", ""), "gemini-4-neon-medium");
  assert.equal(models.agyModelSlug("gemini-3.1-pro", "medium"), "gemini-3.1-pro-low", "an effort the family lacks takes its default");
  assert.equal(models.agyModelSlug("gemini-4-carbon-low", "high"), "gemini-4-carbon-low", "a full slug passes through");
  assert.equal(models.agyModelSlug("someone-typed-this", "high"), "someone-typed-this");
  assert.deepEqual([...models.agySlugsOf(families)].sort(), [...models.AGY_MODEL_SLUGS].sort(), "the families stand for exactly the catalog");
  assert.deepEqual(models.agyModelsFor(["custom-a-high", "custom-a-low"]).map((f) => [f.value, f.efforts]), [["custom-a", ["low", "high"]]]);
});

test("model discovery and health never start a process", async () => {
  const original = childProcess.spawn;
  const originalSync = childProcess.spawnSync;
  const originalExecFile = childProcess.execFile;
  const started: string[] = [];
  const spy = (name: string) => (...args: unknown[]) => { started.push(`${name} ${String(args[0])}`); throw new Error("no process may start"); };
  Object.assign(childProcess, { spawn: spy("spawn"), spawnSync: spy("spawnSync"), execFile: spy("execFile") });
  syncBuiltinESMExports();
  try {
    const discovered = await agy.discoverModels();
    assert.deepEqual(discovered.map((m: Row) => m.value), models.agyModelFamilies().map((f) => f.value));
    const health = await agy.health();
    assert.equal(health.ready, true);
    assert.equal(health.version, `${models.AGY_CATALOG_VERSION} (image pin)`);
    assert.equal(health.image.matches, null, "the image was not inspected");
    assert.equal(health.licenseOnly, true, "the template says it runs nothing on its own");
    const licensed = await agy.health.call({ ...agy, license: { kind: "agy-api" } });
    assert.equal(licensed.licenseOnly, undefined, "a license spread from it is a usable engine");
    const matched = await agy.health({ imageLabels: { "cg.agy.version": models.AGY_CATALOG_VERSION } });
    assert.equal(matched.image.matches, true);
    const stale = await agy.health({ imageLabels: { "cg.agy.version": "0.0.1" } });
    assert.equal(stale.image.matches, false);
    assert.match(stale.image.detail, /npm run build:image/);
  } finally {
    Object.assign(childProcess, { spawn: original, spawnSync: originalSync, execFile: originalExecFile });
    syncBuiltinESMExports();
  }
  assert.deepEqual(started, []);
});

test("the runner refuses before anything is spawned: the template, a host target, a run with no home", async () => {
  const container = createFakeRuntimeBackend({ helpers: { "agy-launcher": { command: "/opt/channelgate/bin/cg-agy", args: [] } } });
  const target = fakeTarget(container, "agy-run", {});
  await assert.rejects(agy.run({ cwd: scratch, prompt: "hi", target, runtime: { runHome: scratch } }), (error: Row) =>
    error.code === "engine_license_only" && /runs through an added license/.test(error.message) && error.details.replaySafe === true && error.details.toolUseCount === 0);
  withLicense();
  try {
    const license = registry.adapterFor(LICENSE) as Row;
    const host = createFakeRuntimeBackend({ isolated: false });
    const hostTarget = { ...fakeTarget(host, "agy-host", {}), backend: "host" };
    await assert.rejects(license.run({ cwd: scratch, prompt: "hi", target: hostTarget, runtime: { runHome: scratch } }),
      /^Error: Antigravity runs only in the channel container; this \/sudo thread runs on the host\. Use Claude or Codex here\.$/);
    await assert.rejects(license.run({ cwd: scratch, prompt: "hi", target, runtime: {} }), /no private home to start it in/);
    assert.equal(container.calls.spawn.length + host.calls.spawn.length, 0, "nothing was spawned");
  } finally {
    withoutLicense();
  }
});

test("a /sudo (host) turn of an Antigravity license is refused by the run stage, before any spawn", async () => {
  const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
  const { runMessage, resetEngineCooldowns, setRuntimeResolver } = await import("../src/gateway/run.js");
  const host = createFakeRuntimeBackend({ isolated: false });
  withLicense();
  try {
    testLicenseEnv({ tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } });
    saveSettings({ engine: "claude", enginePool: "", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true, [LICENSE]: true } });
    resetEngineCooldowns();
    (setRuntimeResolver as (fn: unknown) => void)((slug: string, meta: Row, options: Row) => fakeTarget(host, slug, meta, options));
    await setUser("U_AGY_HOST", { name: "Agy host", approved: true, isAdmin: true });
    const entry = await upsertChannelEntry("D_AGY_HOST", { name: "agy-host", type: "im", isDM: true }) as Row;
    await saveChannelMeta(entry.slug, { channelId: "D_AGY_HOST", name: entry.name, type: "im", isDM: true, template: "custom", engine: LICENSE, cleanMode: true });
    const result = await (runMessage as (args: Row) => Promise<Row>)({ channelId: "D_AGY_HOST", authorId: "U_AGY_HOST", text: "hello", threadKey: "7700.001", origin: "slack_foreground", preferCold: true });
    assert.equal(result.engineRefused, true);
    assert.equal(result.content, "Antigravity runs only in the channel container; this /sudo thread runs on the host. Use Claude or Codex here.");
    assert.equal(host.calls.spawn.length, 0);
  } finally {
    (setRuntimeResolver as (fn: unknown) => void)(null);
    saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
    withoutLicense();
  }
});

test("Antigravity's MCP selection: Claude's definitions, with SSE-only servers named unavailable", async () => {
  const dir = path.join(scratch, "agy-mcp");
  await mkdir(dir, { recursive: true });
  const configFile = path.join(dir, ".claude.json");
  await writeFile(configFile, JSON.stringify({ mcpServers: {
    local: { type: "stdio", command: "node", args: ["/workspace/echo.mjs"] },
    web: { type: "http", url: "https://web.example.test/mcp" },
    legacy: { type: "sse", url: "https://legacy.example.test/sse" },
  } }));
  const pick = (name: string, serverUrl = "") => ({ name, namespace: `mcp__${name}`, match: serverUrl ? { serverUrl } : { serverName: name } });
  const resolved = await resolveAgyMcpConfig([pick("local"), pick("web", "https://web.example.test/mcp"), pick("legacy", "https://legacy.example.test/sse")], { configFile, discoveryCwd: dir });
  assert.deepEqual(Object.keys(resolved.servers).sort(), ["local", "web"]);
  assert.deepEqual(resolved.unavailable.map((entry) => [entry.name, entry.reason]), [["legacy", AGY_SSE_UNAVAILABLE_REASON]]);
  assert.equal(agy.resolveOptionalMcpConfig, resolveAgyMcpConfig);
});

test("its token shape: cache reads counted apart, thinking counted as output, no cache writes", () => {
  assert.deepEqual(engineTokenFigures("agy", { input_tokens: 1_000, cache_read_tokens: 200, output_tokens: 50, thinking_tokens: 25 }), { inTok: 1_200, outTok: 75, cachedTok: 200, cacheWriteTok: 0 });
});

test("a channel-default Antigravity failure ends with its own error and the manual-switch hint, never a takeover", () => {
  assert.deepEqual(registry.fallbackTargets("agy"), []);
  assert.equal(registry.harnessOutsideFailover("agy"), true);
  // Shipped provider licenses outside the graph still belong to a harness with an edge.
  for (const id of ["claude", "codex", "qwen", "claude-bedrock", "codex-eu"]) assert.equal(registry.harnessOutsideFailover(id), false, id);
  const plan = failover.planFailover({ poolEngines: [], crossEngines: [], fallbackPolicy: "auto", outsideFallback: true });
  const error = Object.assign(new Error("Antigravity reached its usage limit."), { details: { engine: "agy", providerError: true, providerKind: "usage_limit", switchKind: "usage_limit" } });
  const classify = {
    capacityContinuation: () => false, gatewayDefaultModel: () => "", forkUnavailable: () => false,
    replaySafeFallbackKind: () => "usage_limit", transientProviderFailure: () => "", sessionNotFound: () => false,
  };
  const situation = {
    engine: "agy", model: "gemini-4-neon", gatewayDefaultModel: "", nativeCompact: false, aborted: false, fresh: false, forking: false,
    modelPinnedByUser: false, runtimePinned: false, hasPool: false, plan,
  };
  const decision = failover.decideFailureAction(error as never, situation as never, classify as never);
  assert.deepEqual(decision, { action: "fail", markPinned: true });
  const stamped: Error & { details: Row } = Object.assign(error, { details: { ...error.details, ...failover.pinnedFailureDetails({ runtimePinned: false, engine: "agy", model: "gemini-4-neon" }) } as Row });
  assert.equal(stamped.details.outsideFallback, true);
  assert.equal(stamped.details.runtimePinned, undefined, "a default is not reported as a pin");
  const hint = runtimeSwitchHint(stamped, { session: "thread" });
  assert.match(hint, /^Antigravity is never switched to another harness automatically — say .+ in this thread to move it, or \/model to pick another\.$/);
});

test("the workspace-guard refusal ends the turn: no retry, no failover, no diagnosis thread", () => {
  const refusal = agyWorkspaceRefusal([{ path: "/repo/.agents/settings.json", relative: ".agents/settings.json", kind: "file", sha256: "0".repeat(64) } as never], { cardPosted: true }) as Row;
  assert.equal(refusal.code, AGY_WORKSPACE_REFUSAL_CODE);
  assert.equal(refusal.details.endsTurn, true);
  assert.equal(failover.fallbackEndsTurn(refusal as never), true);
  assert.equal(failover.decideWalkStep(refusal as never, { spawned: false, last: false }), "end-turn");
  assert.equal(isDiagnosableRunError(refusal), false);
  const plan = failover.planFailover({ poolEngines: ["agy-api-00000002"], crossEngines: ["codex"], fallbackPolicy: "auto" });
  const classify = {
    capacityContinuation: () => true, gatewayDefaultModel: () => "x", forkUnavailable: () => true,
    replaySafeFallbackKind: () => "authentication", transientProviderFailure: () => "transient", sessionNotFound: () => true,
  };
  const situation = { engine: LICENSE, model: "", gatewayDefaultModel: "", nativeCompact: false, aborted: false, fresh: true, forking: true, modelPinnedByUser: false, runtimePinned: false, hasPool: true, plan };
  assert.deepEqual(failover.decideFailureAction(refusal as never, situation as never, classify as never), { action: "fail", markPinned: false });
});
