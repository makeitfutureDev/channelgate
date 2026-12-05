// The two harness-facing forms of ONE run's MCP server set, built the way a turn builds them:
//   • Claude Code (and Qwen): the `--mcp-config` JSON of buildEngineMcpRuntime (src/gateway/run-engine-mcp.js);
//   • Codex: the `-c mcp_servers.*` overrides of buildCodexArgs (src/engines/codex.js), fed exactly
//     as src/engines/adapters.js feeds runCodex — the Codex-engine payload supplies the signed
//     capability plus the plugin and managed servers, the optional policy comes from the catalog.
// Both are reduced to the same neutral description per server (`describeClaude` / `describeCodex`)
// so a test can assert the harnesses were handed the SAME servers over equivalent transports.
//
// Lives under test/fixtures/ so the matrix is importable without its tests running twice. Import it
// dynamically AFTER ensureTestEnv(): it opens gateway modules.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildEngineMcpRuntime } from "../../src/gateway/run-engine-mcp.js";
import { buildCodexArgs, codexSecretBundle } from "../../src/engines/codex.js";
import { codexMcpPolicyFor } from "../../src/gateway/mcp-discovery.js";
import { resolveComposioRuntime } from "../../src/gateway/run-integrations.js";
import { resolveMakeToolboxRuntime } from "../../src/gateway/make-toolbox.js";
import { patchCustomMcps, resolveCustomMcpsForRun } from "../../src/gateway/custom-mcps.js";
import { verifyGatewayCapability } from "../../src/gateway/mcp-capability.js";
import { clearRemoteMcps, lookupRemoteMcp } from "../../src/mcp/remote-mcp-registry.js";
import { hostBackend } from "../../src/runtimes/host.js";
import { workspaceRoot } from "../../src/config/paths.js";
import { allowedFsRoot } from "../../src/web/security.js";
import { createFakeRuntime } from "./fake-runtime-backend.js";

export const PARITY_SECRETS = Object.freeze({
  userToken: "ck_parity_user_token",
  channelToken: "ck_parity_channel_token",
  makeKey: "mk_parity_toolbox_key",
  customToken: "parity-custom-bearer-token",
});
const MAKE_URL = "https://eu1.make.com/mcp/server/parity";
const CUSTOM_URL = "https://remote.example/mcp";
const SDK_USER = { mode: "sdk", url: "https://mcp.composio.dev/session/parity-user", sessionId: "s-user", source: "test" };
const SDK_CHANNEL = { mode: "sdk", url: "https://mcp.composio.dev/session/parity-channel", sessionId: "s-channel", source: "test" };
// One catalog server, selected for each harness in that harness's own stored shape.
const CATALOG = { name: "echo", command: "node", args: ["/workspace/echo.mjs"] };
// One plugin-package server, as compilePluginRuntime hands it to either harness.
const PLUGIN_SERVER = { name: "plugin_demo_search", sourceName: "search", plugin: "demo", definition: { transport: "http", url: "https://plugin.example/mcp" } };

const base = { runtime: "container", lean: false, dm: false, userToken: false, channelToken: false, make: false, custom: false, catalog: false, plugin: false, sdk: false, trusted: true };
const everything = { userToken: true, channelToken: true, make: true, custom: true, catalog: true, plugin: true };
// Representative inputs: every axis on its own, then everything together, on both runtimes.
export const PARITY_CASES = Object.freeze([
  ...["container", "host"].flatMap((runtime) => [
    { name: `${runtime}: nothing configured`, runtime },
    { name: `${runtime}: personal Composio token`, runtime, userToken: true },
    { name: `${runtime}: channel Composio token`, runtime, channelToken: true },
    { name: `${runtime}: both Composio tokens`, runtime, userToken: true, channelToken: true },
    { name: `${runtime}: both Composio tokens in a direct message`, runtime, userToken: true, channelToken: true, dm: true },
    { name: `${runtime}: Make toolbox`, runtime, make: true },
    { name: `${runtime}: custom MCP with a bearer header`, runtime, custom: true },
    { name: `${runtime}: catalog server`, runtime, catalog: true },
    { name: `${runtime}: plugin server`, runtime, plugin: true },
    { name: `${runtime}: everything`, runtime, ...everything },
    { name: `${runtime}: everything in a direct message`, runtime, ...everything, dm: true },
    { name: `${runtime}: everything, Lean`, runtime, ...everything, lean: true },
    { name: `${runtime}: everything, untrusted principal`, runtime, ...everything, trusted: false },
    { name: `${runtime}: Composio SDK sessions with Make and a custom MCP`, runtime, sdk: true, userToken: true, channelToken: true, make: true, custom: true },
  ]),
].map((entry) => Object.freeze({ ...base, ...entry })));

export function parityTarget(runtime) {
  if (runtime === "host") return hostBackend.prepareTarget({ slug: "parity-host", cwd: "/work/parity", workDir: "/work/parity", cleanWorkDir: "", meta: { sudoMode: true }, settings: {} });
  return createFakeRuntime().target();
}

// What run.js resolves before either builder runs (src/gateway/run-integrations.js), from the
// case's switches: Lean and a direct message are decided there, never by a serializer.
export async function parityRunInputs(c, overrides = {}) {
  const composio = c.sdk
    ? {
      // SDK sessions are an Enterprise path resolved against Composio; the case states the two
      // endpoints run.js would hold, with the same gates (Lean, untrusted principal, DM).
      user: { token: "", endpoint: !c.lean && c.trusted && c.userToken ? SDK_USER : null },
      shared: { token: "", endpoint: !c.lean && !c.dm && c.channelToken ? SDK_CHANNEL : null },
    }
    : await resolveComposioRuntime({
      clean: c.lean, isDM: c.dm, principalTrusted: c.trusted,
      userToken: c.userToken ? PARITY_SECRETS.userToken : "", channelToken: c.channelToken ? PARITY_SECRETS.channelToken : "",
    });
  const make = resolveMakeToolboxRuntime({ makeToolboxUrl: c.make ? MAKE_URL : "", makeToolboxKey: c.make ? PARITY_SECRETS.makeKey : "", clean: c.lean });
  const customMcps = resolveCustomMcpsForRun({
    channelList: c.custom ? patchCustomMcps([], { set: { name: "linear", url: CUSTOM_URL, authType: "bearer", token: PARITY_SECRETS.customToken } }) : [],
    clean: c.lean, principalTrusted: c.trusted,
  });
  return {
    clean: c.lean,
    principalTrusted: c.trusted,
    composioUserToken: composio.user.token, composioToken: composio.shared.token,
    composioUserEndpoint: composio.user.endpoint, composioEndpoint: composio.shared.endpoint,
    makeToolboxUrl: make.makeToolboxUrl, makeToolboxKey: make.makeToolboxKey,
    customMcps,
    ...overrides,
  };
}

const identity = () => ({
  channelId: "C_PARITY", slug: "mcp-parity", authorId: "U_PARITY", threadKey: "1.000", origin: "slack_foreground",
  gatewayFsRoot: allowedFsRoot(), gatewayWorkspaceRoot: workspaceRoot(), fingerprintNow: 10_000,
});
const pluginRuntimeFor = (c) => (c.plugin && !c.lean
  ? { claude: { dirs: [], skills: [], servers: [PLUGIN_SERVER] }, codex: { dirs: [], skills: [], servers: [PLUGIN_SERVER] } }
  : null);
const jtiOf = (capability) => (capability ? verifyGatewayCapability(capability, { secret: process.env.CG_APPROVAL_SECRET || "" }).claims?.jti || "" : "");

// Claude's catalog is the operator's own Claude Code configuration; point it at a scratch one.
async function withClaudeCatalog(work) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cg-mcp-parity-"));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({ mcpServers: { [CATALOG.name]: { type: "stdio", command: CATALOG.command, args: CATALOG.args, env: {} } } }));
    return await work();
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The Claude Code form: `{ servers, json, jti, runtime }`; `servers` is the parsed `mcpServers` map. */
export async function buildClaudeForm(c, inputs, target) {
  const allowedMcps = c.catalog ? [{ name: CATALOG.name, namespace: `mcp__${CATALOG.name}`, match: { serverName: CATALOG.name } }] : [];
  const runtime = await withClaudeCatalog(() => buildEngineMcpRuntime({ ...identity(), ...inputs, engine: "claude", target, allowedMcps, pluginRuntime: pluginRuntimeFor(c) }));
  return { runtime, json: runtime.mcpConfigJson, servers: JSON.parse(runtime.mcpConfigJson).mcpServers, jti: jtiOf(runtime.gatewayCapability) };
}

/** The Codex form: `{ args, headerHelpers, bundle, secretBundlePath, jti, runtime }`. */
export async function buildCodexForm(c, inputs, target) {
  // The Codex-engine payload: its capability is the one a Codex run holds, and its relay
  // registration is the one Codex's relayed entries are answered from. The catalog selection is
  // left out of THIS call only because resolving it would run the real `codex mcp list`; the
  // policy below is the same codexMcpPolicyFor over a stated catalog.
  const runtime = await buildEngineMcpRuntime({ ...identity(), ...inputs, engine: "codex", target, allowedMcps: [], pluginRuntime: pluginRuntimeFor(c) });
  // src/engines/adapters.js (the codex adapter's run): catalog policy, then plugin and managed servers.
  const catalog = [{ kind: "server", id: CATALOG.name, serverName: CATALOG.name, definition: { transport: "stdio", command: CATALOG.command, args: CATALOG.args } }];
  const codexMcpPolicy = codexMcpPolicyFor(catalog, c.catalog ? [{ kind: "server", id: CATALOG.name }] : []);
  codexMcpPolicy.servers.push(...(runtime.pluginServers || []), ...(runtime.managedServers || []));
  for (const server of codexMcpPolicy.servers) if (server.enabled && !server.definition) server.enabled = false;
  // src/engines/codex.js runCodex: the 0600 bundle exists whenever it would hold anything.
  const isolated = c.runtime === "container";
  const tokens = { composioUserToken: inputs.composioUserToken, composioToken: inputs.composioToken, makeToolboxKey: inputs.makeToolboxKey, customMcps: inputs.customMcps };
  const bundle = codexSecretBundle({ isolated, gatewayCapability: runtime.gatewayCapability, ...tokens });
  const secretBundlePath = !inputs.clean && Object.values(bundle).some(Boolean) ? "/artifact/run/cg-codex-secrets-parity.json" : "";
  const headerHelpers = [];
  const args = buildCodexArgs({
    prompt: "parity", sessionId: "thread-parity", isNewSession: true, cwd: target.cwd, outFile: "/artifact/tmp/out.txt", target,
    clean: inputs.clean, composioUserEndpoint: inputs.composioUserEndpoint, composioEndpoint: inputs.composioEndpoint,
    composioUserToken: inputs.composioUserToken, composioToken: inputs.composioToken, makeToolboxUrl: inputs.makeToolboxUrl, makeToolboxKey: inputs.makeToolboxKey,
    customMcps: inputs.customMcps, secretBundlePath, codexMcpPolicy, gatewayCapability: runtime.gatewayCapability,
    gatewayFsRoot: allowedFsRoot(), gatewayWorkspaceRoot: workspaceRoot(), headerHelpers,
  });
  return { runtime, args, headerHelpers, bundle, secretBundlePath, jti: jtiOf(runtime.gatewayCapability) };
}

export function releaseParityForms(...forms) {
  for (const form of forms) if (form?.jti) clearRemoteMcps(form.jti);
}

// ── the neutral description ────────────────────────────────────────────────────────────────────
// kind "gateway":      the control server; `script` is what finally runs.
// kind "relay":        the daemon dials the remote; `server` is the name asked of the relay.
// kind "composio-sdk": the daemon's Composio session service; `session` is the session URL.
// kind "http":         the harness dials the remote itself; `headers` names what it sends.
// kind "stdio":        the harness spawns a command.
function describe(name, { command, args = [], service = "", socket = "", url = "", headers = [] }) {
  if (name === "gateway") return { kind: "gateway", script: args.at(-1) };
  if (service === "remote-mcp") return { kind: "relay", script: args.at(-2), server: args.at(-1), socket };
  if (service === "composio-sdk") return { kind: "composio-sdk", script: args.at(-2), session: args.at(-1), socket };
  if (url) return { kind: "http", url, headers: [...headers].sort() };
  return { kind: "stdio", command, args };
}

export function describeClaude(servers) {
  return Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, describe(name, {
    command: entry.command, args: entry.args, service: entry.env?.CG_MCP_SERVICE, socket: entry.env?.CG_MCP_SOCKET || "",
    url: entry.type === "http" ? entry.url : "", headers: Object.keys(entry.headers || {}),
  })]));
}

/** `{ [server]: { [key]: value } }` from the `-c mcp_servers.<server>.<key>=<json>` overrides. */
export function codexMcpTables(args) {
  const tables = {};
  args.forEach((value, index) => {
    if (args[index - 1] !== "-c") return;
    const match = /^mcp_servers\.([A-Za-z0-9_-]+)\.([^=]+)=(.*)$/s.exec(value);
    if (!match) return;
    (tables[match[1]] ||= {})[match[2]] = JSON.parse(match[3]);
  });
  return tables;
}

export function describeCodex({ args, headerHelpers = [] }) {
  return Object.fromEntries(Object.entries(codexMcpTables(args)).map(([name, table]) => [name, describe(name, {
    command: table.command, args: table.args, service: table["env.CG_MCP_SERVICE"], socket: table["env.CG_MCP_SOCKET"] || "",
    url: table.url || "",
    headers: headerHelpers.filter((helper) => helper.path === table.http_headers_helper).map((helper) => helper.headerName),
  })]));
}

/** Which relayed names the daemon would actually answer for this form's capability. */
export function registeredRelays(form, names) {
  return names.filter((name) => form.jti && lookupRemoteMcp(form.jti, name));
}
