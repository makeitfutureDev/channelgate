// The engine fact `nativeFileRead` (src/engines/contract.js) decides whether the gateway offers
// its confined workspace_* read tools: only a harness that reads no files with tools of its own
// gets them (src/mcp/gateway-server.js). Every shipped harness, each of its variants and one
// license of every kind declare true; a harness that declares false, and an engine the registry
// does not know, keep the tools.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, toolListing } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { saveSettings, getSettings } = await load("../src/config/settings.js");
const store = await load("../src/config/engine-licenses.js");
const registry = await load("../src/engines/registry.js");
const { validateEngineAdapter } = await load("../src/engines/contract.js");
const { ctxFromClaims, createDirectDaemonIpc, SSH_TOOLSET, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { agentPrincipal } = await load("../src/config/api-principal.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-native-file-read-key-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses = [
  add({ kind: "codex-login", label: "Files ChatGPT", type: "business" }),
  add({ kind: "claude-login", label: "Files Claude", type: "business" }),
  add({ kind: "codex-api", label: "Files OpenAI key", type: "api", apiKey: KEY }),
  add({ kind: "claude-api", label: "Files server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
];
getSettings();

const WORKSPACE_TOOLS = ["workspace_list", "workspace_read", "workspace_search"];
const workspaceToolsOf = (listed: string[]) => listed.filter((name) => name.startsWith("workspace_"));
const places = await seedToolListing();

test("every registered engine declares nativeFileRead, and every shipped one reads files itself", () => {
  for (const id of licenses) assert.ok(registry.ENGINE_IDS.includes(id), `${id} is registered`);
  for (const id of registry.ENGINE_IDS) {
    assert.equal(registry.adapterFor(id).nativeFileRead, true, `${id}: its harness's own file tools`);
  }
  // A plain fact: the UI manifest carries it.
  for (const manifest of registry.engineUiManifest()) assert.equal(manifest.nativeFileRead, true, manifest.id);
});

test("a manifest without the fact, or with a non-boolean one, does not load", () => {
  const { nativeFileRead: _omitted, ...claude } = registry.adapterFor("claude");
  assert.throws(() => validateEngineAdapter({ ...claude, id: "file-probe" }), /must declare nativeFileRead/);
  assert.throws(() => validateEngineAdapter({ ...claude, id: "file-probe", nativeFileRead: 1 }), /must declare nativeFileRead/);
  assert.doesNotThrow(() => validateEngineAdapter({ ...claude, id: "file-probe", nativeFileRead: false }));
});

test("the run's signed engine decides; an unknown engine or an old token falls back without granting anything", () => {
  const daemon = createDirectDaemonIpc({});
  const ctx = (claims: Record<string, unknown>, hint = "") => ctxFromClaims({ channelId: "C1", slug: "s", authorId: "U1", principalTrusted: true, ...claims }, { engine: hint, daemon });
  for (const engine of ["claude", "codex", "qwen", ...licenses]) assert.equal(ctx({ engine }).nativeFileRead, true, engine);
  assert.equal(ctx({ engine: "no-such-engine" }).nativeFileRead, false, "an unknown signed engine keeps the read tools");
  // A token minted before the engine claim: the reader's own engine, then the gateway default.
  assert.equal(ctx({}, "codex").nativeFileRead, true);
  assert.equal(ctx({}).nativeFileRead, true);
});

test("Claude, Codex, Qwen and every license list no workspace_* tool on any chat system", async () => {
  for (const place of places) {
    for (const engine of ["claude", "codex", "qwen", ...licenses]) {
      for (const claims of [
        { ...place.channel, authorId: LISTING_ADMIN, engine },
        { ...place.dm, authorId: LISTING_MEMBER, engine },
        { ...place.channel, authorId: LISTING_MEMBER, engine, toolset: SSH_TOOLSET, origin: "ssh_session" },
        { ...place.channel, authorId: agentPrincipal("other-channel"), engine, toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message", principalTrusted: false },
      ] as Record<string, unknown>[]) {
        const { listed } = await toolListing(claims);
        assert.deepEqual(workspaceToolsOf(listed), [], `${place.platform} / ${engine} / ${String(claims.toolset || "full")}`);
      }
    }
  }
});

test("a harness that declares nativeFileRead false is offered the confined read tools in every toolset that had them", async () => {
  const dynamic = registry.ENGINE_IDS.filter((id: string) => !registry.engineRegistry.isBuiltin(id)).map((id: string) => registry.adapterFor(id));
  const fileless = { ...registry.adapterFor("claude"), id: "fileless-test", label: "Fileless", nativeFileRead: false };
  registry.engineRegistry.setDynamic([...dynamic, fileless]);
  try {
    assert.equal(registry.adapterFor("fileless-test").nativeFileRead, false);
    for (const place of places) {
      for (const claims of [
        { ...place.channel, authorId: LISTING_MEMBER, engine: "fileless-test" },
        { ...place.channel, authorId: LISTING_MEMBER, engine: "fileless-test", toolset: SSH_TOOLSET, origin: "ssh_session" },
        { ...place.channel, authorId: agentPrincipal("other-channel"), engine: "fileless-test", toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message", principalTrusted: false },
      ] as Record<string, unknown>[]) {
        const { listed } = await toolListing(claims);
        assert.deepEqual(workspaceToolsOf(listed), WORKSPACE_TOOLS, `${place.platform} / ${String(claims.toolset || "full")}`);
      }
      // The memory reviewer never had them.
      const review = await toolListing({ ...place.channel, authorId: LISTING_MEMBER, engine: "fileless-test", toolset: "memory-review", origin: "memory_review" });
      assert.deepEqual(workspaceToolsOf(review.listed), []);
    }
  } finally {
    registry.engineRegistry.setDynamic(dynamic);
  }
});
