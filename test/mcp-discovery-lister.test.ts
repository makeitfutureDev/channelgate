// How an engine's optional MCP capabilities are listed (MCP_LISTERS in src/gateway/mcp-discovery.js):
// one lister per harness, chosen through the engine's harness (registry harnessOf), so a variant,
// a license or a Qwen engine lists as the CLI that runs it. An id with no harness has NO listing and
// says so; before this change it silently listed with Claude's `claude mcp list`.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { HARNESS_IDS } = await import("../src/engines/license-state.js");
const discovery = await import("../src/gateway/mcp-discovery.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-lister-facts-key-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses = {
  codexLogin: add({ kind: "codex-login", label: "Lister ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Lister Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Lister OpenAI key", type: "api", apiKey: KEY }),
  claudeApi: add({ kind: "claude-api", label: "Lister server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
};
getSettings();
const engines: string[] = [...registry.ENGINE_IDS];
const harnessOf = registry.harnessOf as (engine: unknown) => string;
type Lister = { perChannel: boolean; channelEntitlement?: string };
const listers = discovery.MCP_LISTERS as Record<string, Lister>;
const listerFor = discovery.listerFor as (engine: unknown) => Lister | null;
const UNKNOWN = ["", undefined, null, 42, "unknown-engine", "constructor", "__proto__", "toString", "hasOwnProperty"];

test("one frozen lister per runnable harness", () => {
  // Every declared harness has one; Antigravity's connections are Claude Code's, so it shares Claude's.
  assert.deepEqual(Object.keys(listers).sort(), [...HARNESS_IDS].sort());
  assert.equal(listers.agy, listers.claude);
  assert.ok(Object.isFrozen(discovery.MCP_LISTERS));
  assert.equal(listers.codex.channelEntitlement, "channelCodexLogin");
  assert.equal(listers.claude.channelEntitlement, undefined);
});

test("every registered engine lists through its own harness's lister", () => {
  for (const id of ["claude", "codex", "codex-eu", "codex-channel", ...Object.values(licenses)]) assert.ok(engines.includes(id), `${id} is registered`);
  const qwen = engines.filter((id) => registry.adapterFor(id)?.modelFamily === "qwen");
  assert.ok(qwen.length, "a qwen engine is registered");
  for (const engine of engines) {
    const harness = harnessOf(engine);
    assert.ok(harness, `${engine} has a harness`);
    assert.equal(listerFor(engine), listers[harness], engine);
  }
  // A Qwen engine runs on the Claude Code CLI, so Claude's lister is ITS harness's, not a fallback.
  for (const engine of qwen) assert.equal(listerFor(engine), listers.claude, engine);
});

test("Codex variants and licenses now list as Codex (they listed as Claude before)", () => {
  for (const engine of ["codex-eu", "codex-channel", licenses.codexLogin, licenses.codexApi]) {
    assert.equal(listerFor(engine), listers.codex, engine);
    assert.equal(discovery.engineMcpCacheKey(engine, "C123"), `${engine}:C123`, `${engine} caches per channel`);
    assert.equal(discovery.engineMcpCacheKey(engine), engine);
  }
  for (const engine of ["claude", licenses.claudeLogin, licenses.claudeApi]) {
    assert.equal(listerFor(engine), listers.claude, engine);
    assert.equal(discovery.engineMcpCacheKey(engine, "C123"), engine, `${engine} has one listing`);
  }
  assert.equal(discovery.engineMcpCacheKey("codex"), "codex");
  assert.equal(discovery.engineMcpCacheKey("codex", "C123"), "codex:C123");
});

test("an id with no harness has no listing: it fails closed with the reason, never with Claude's command", async () => {
  for (const engine of UNKNOWN) {
    assert.equal(listerFor(engine), null, String(engine));
    assert.equal(discovery.engineMcpCacheKey(engine as string, "C123"), engine, `${String(engine)} cache key`);
    assert.doesNotThrow(() => discovery.invalidateEngineMcps(engine as string, { channelId: "C123" }));
  }
  for (const engine of ["unknown-engine", "constructor", "__proto__"]) {
    await assert.rejects(discovery.listEngineMcps(engine, { channelId: "C123" }), (error: Error & { code?: string }) => {
      assert.equal(error.code, "mcp_listing_unavailable");
      assert.match(error.message, /this engine has no MCP listing/);
      assert.ok(error.message.startsWith(engine), error.message);
      return true;
    }, engine);
  }
  assert.equal(discovery.NO_MCP_LISTING, "this engine has no MCP listing");
});
