// A stored connection selection takes the shape its engine's MCP inventory gives it: a Claude-style
// pattern ({name, match, namespace}) or a Codex-style inventory entry ({id, name, kind, serverName,
// toolPrefix?}). persistedSelectionForEngine (src/gateway/mcp-discovery.js) chooses the shape; it
// is compared here with the literal model-family expression it used before, over every registered
// engine (the built-ins and their variants, plus one license of each kind below): the truth table
// is unchanged, and an unknown engine still throws. The choice now reads the adapter's
// `mcpSelection` fact through registry.mcpSelectionShape.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { persistedSelectionForEngine } = await import("../src/gateway/mcp-discovery.js");
const { validateEngineAdapter, MCP_SELECTION_SHAPES } = await import("../src/engines/contract.js");
const { BUILTIN_ENGINE_ADAPTERS } = await import("../src/engines/adapters.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-selection-facts-key-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses = {
  codexLogin: add({ kind: "codex-login", label: "Selection ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Selection Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Selection OpenAI key", type: "api", apiKey: KEY }),
  claudeApi: add({ kind: "claude-api", label: "Selection server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
};
getSettings();
const engines: string[] = [...registry.ENGINE_IDS];

// The expression as mcp-discovery.js wrote it before this change: true = the inventory shape.
const oldInventory = (engine: string) => (registry.requireAdapter(engine).modelFamily || engine) === "codex";

// One entry carrying every field of both shapes, so the shape chosen is visible in the result.
const both = { name: "Fixture", match: "fixture", namespace: "mcp__fixture", id: "server:fixture", kind: "server", serverName: "fixture" };
const group = { id: "app:github", name: "GitHub", kind: "tool-group", serverName: "codex_apps", toolPrefix: "github" };
const PATTERN = { name: "Fixture", match: "fixture", namespace: "mcp__fixture" };
const INVENTORY = { id: "server:fixture", name: "Fixture", kind: "server", serverName: "fixture" };

test("the table covers each harness, a qwen engine and one license of every kind", () => {
  for (const id of ["claude", "codex", "codex-eu", "codex-channel", ...Object.values(licenses)]) assert.ok(engines.includes(id), `${id} is registered`);
  assert.ok(engines.some((id) => registry.adapterFor(id)?.modelFamily === "qwen"), "a qwen engine is registered");
  assert.match(licenses.codexLogin, /^codex-lic-/);
  assert.match(licenses.codexApi, /^codex-api-/);
});

test("persistedSelectionForEngine keeps the shape the old model-family comparison chose", () => {
  for (const engine of engines) {
    const expected = oldInventory(engine) ? INVENTORY : PATTERN;
    assert.deepEqual(persistedSelectionForEngine(engine, both), expected, engine);
    if (oldInventory(engine)) assert.deepEqual(persistedSelectionForEngine(engine, group), group, `${engine} keeps a tool group`);
    else assert.equal(persistedSelectionForEngine(engine, group), null, `${engine} has no pattern for a tool group`);
  }
});

test("the shape per engine kind: Codex sign-ins keep the inventory, a Codex provider license and the rest the pattern", () => {
  for (const engine of ["codex", "codex-eu", "codex-channel", licenses.codexLogin]) assert.deepEqual(persistedSelectionForEngine(engine, both), INVENTORY, engine);
  for (const engine of ["claude", licenses.claudeLogin, licenses.claudeApi, licenses.codexApi]) assert.deepEqual(persistedSelectionForEngine(engine, both), PATTERN, engine);
});

test("an unknown engine still throws, and an unselectable entry is never stored", () => {
  assert.throws(() => persistedSelectionForEngine("unknown-engine", both));
  for (const engine of engines) {
    assert.equal(persistedSelectionForEngine(engine, null), null);
    assert.equal(persistedSelectionForEngine(engine, { ...both, selectable: false }), null);
  }
});

test("mcpSelectionShape answers as the old model-family comparison did, for every engine", () => {
  for (const engine of engines) assert.equal(registry.mcpSelectionShape(engine), oldInventory(engine) ? "inventory" : "pattern", engine);
  assert.equal(registry.adapterFor("codex").mcpSelection, "inventory", "declared on the built-in Codex sign-in");
  assert.equal(registry.adapterFor(licenses.codexApi).mcpSelection, "pattern", "declared, not inherited, on a Codex provider license");
  assert.equal(registry.adapterFor("claude").mcpSelection, undefined, "Claude keeps the default");
  assert.throws(() => registry.mcpSelectionShape("unknown-engine"), /Unknown or unavailable engine/);
  assert.throws(() => registry.mcpSelectionShape(""), /Unknown or unavailable engine/);
});

test("the fact reaches the plain manifests the admin page reads", () => {
  type Manifest = { id: string; mcpSelection?: string };
  const byId = new Map<string, Manifest>((registry.engineUiManifest() as Manifest[]).map((manifest) => [manifest.id, manifest]));
  assert.equal(byId.get("codex")?.mcpSelection, "inventory");
  assert.equal(byId.get(licenses.codexApi)?.mcpSelection, "pattern");
  assert.equal(byId.get("claude")?.mcpSelection, undefined);
});

test("a license that spreads the Codex adapter inherits the inventory shape unless it declares its own", () => {
  const codex = BUILTIN_ENGINE_ADAPTERS.find((adapter: { id: string }) => adapter.id === "codex");
  const licensed = engines.filter((id) => !registry.engineRegistry.isBuiltin(id)).map((id) => registry.adapterFor(id));
  const spread = validateEngineAdapter({ ...codex, id: "selection-spread", modelFamily: "codex" });
  const own = validateEngineAdapter({ ...codex, id: "selection-own", modelFamily: "license:selection-own", mcpSelection: "pattern" });
  registry.engineRegistry.setDynamic([...licensed, spread, own]);
  try {
    for (const engine of ["selection-spread", "selection-own"]) {
      assert.equal(registry.mcpSelectionShape(engine), oldInventory(engine) ? "inventory" : "pattern", engine);
      assert.deepEqual(persistedSelectionForEngine(engine, both), oldInventory(engine) ? INVENTORY : PATTERN, engine);
    }
    assert.equal(registry.mcpSelectionShape("selection-spread"), "inventory");
    assert.equal(registry.mcpSelectionShape("selection-own"), "pattern");
  } finally {
    registry.engineRegistry.setDynamic(licensed);
  }
});

test("an mcpSelection fact that is not one of the two shapes does not load", () => {
  assert.deepEqual([...MCP_SELECTION_SHAPES], ["pattern", "inventory"]);
  const codex = BUILTIN_ENGINE_ADAPTERS.find((adapter: { id: string }) => adapter.id === "codex");
  for (const bad of ["", "Inventory", "server", true, 1, null]) {
    assert.throws(() => validateEngineAdapter({ ...codex, id: "selection-probe", mcpSelection: bad }), /malformed mcpSelection/, String(bad));
  }
  for (const good of MCP_SELECTION_SHAPES) assert.doesNotThrow(() => validateEngineAdapter({ ...codex, id: "selection-probe", mcpSelection: good }));
  const { mcpSelection: _shape, ...undeclared } = codex;
  assert.doesNotThrow(() => validateEngineAdapter({ ...undeclared, id: "selection-probe" }));
});
