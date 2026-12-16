// Which MCP servers ONE run receives, decided once and harness-neutral.
//
// A run's built-in servers are the gateway control server, the two Composio identities
// (`composio-user`, `composio-agent`), the Make toolbox and the custom MCP connections. The two
// harnesses read them in different syntaxes — Claude Code and Qwen as a JSON file
// (src/gateway/mcp.js), Codex as `-c mcp_servers.*` overrides (src/engines/codex.js) — and each
// used to re-derive the set from the raw tokens. This module is the one place that answers "which
// servers, over which transport"; both serializers consume the plan and only encode it.
// test/mcp-server-set-parity.test.js holds them to the same answer.
//
// The plan is a pure function of the run's resolved inputs: it mints nothing, registers nothing
// and writes nothing. HOW a credential is carried stays with the serializers and the daemon
// (the relay registry, the signed capability, Codex's 0600 bundle and headers helper). A relayed
// server's URL + headers are in `relayed` for the ONE caller that registers them with the daemon
// (mcp.js); an entry itself carries a credential only for a remote the harness dials itself.
//
// Not in the plan: the servers a harness's own catalog, a plugin package or the managed research
// integration add. Those are per-harness selections merged in src/gateway/run-engine-mcp.js.
import { composioUrl } from "./mcp-catalog.js";
import { customMcpRemotes } from "./custom-mcps.js";
import { remoteMcpServerProblem } from "../mcp/remote-mcp-registry.js";
import type { ManagedConnection } from "./direct-providers.ts";
import { MAX_REMOTE_MCPS } from "./mcp-capability.js";

export type McpRemote = { url: string; headers: Record<string, string>; publicOnly?: boolean; managedConnection?: ManagedConnection };

/** A Composio identity's endpoint as run-integrations.js resolves it: an SDK session, or null. */
export type ComposioEndpoint = {
  mode?: string;
  url?: string;
  headers?: Record<string, string>;
  policyDigest?: string;
} | null | undefined;

/** The one header a self-dialled remote sends, by REFERENCE: which run secret, under which name. */
export type McpHeaderCredential = { secretName: string; headerName: string; prefix: string };

export type McpPlanEntry =
  // The gateway's own control server. Always first; absent only from a Lean run.
  | { name: "gateway"; kind: "gateway" }
  // Dialled by the DAEMON over the control socket's `remote-mcp` service; the harness holds only
  // the signed capability. `policyDigest` is an SDK session's tool-policy digest when one applies.
  | { name: string; kind: "relay"; policyDigest: string }
  // A Composio SDK session, served by the daemon socket's `composio-sdk` service.
  | { name: string; kind: "composio-sdk"; url: string; policyDigest: string }
  // Dialled by the harness itself (a host turn's Make toolbox): it has to hold the header.
  | { name: string; kind: "http"; url: string; headers: Record<string, string>; credential: McpHeaderCredential };

export type McpPlan = {
  /** In serialization order: gateway, composio-user, composio-agent, make-toolbox, custom MCPs. */
  entries: McpPlanEntry[];
  /** URL + headers of every `relay` entry, by name, for the daemon's registration. */
  relayed: Record<string, McpRemote>;
  /** A remote the relay cannot carry: dropped from the run and reported, never handed over raw. */
  rejected: { name: string; reason: string }[];
};

export type McpPlanInput = {
  clean?: boolean;
  /** True for a container run (the runtime target's `isolated` capability). */
  isolated?: boolean;
  principalTrusted?: boolean;
  composioUserEndpoint?: ComposioEndpoint;
  composioUserToken?: string;
  composioEndpoint?: ComposioEndpoint;
  composioToken?: string;
  makeToolboxUrl?: string;
  makeToolboxKey?: string;
  customMcps?: Record<string, unknown> | null;
};

const COMPOSIO_SERVERS = ["composio-user", "composio-agent"];
const MAKE_SERVER = "make-toolbox";

// The header-bearing form of a Composio identity (an explicit endpoint, or the legacy token against
// the hosted URL), or null for SDK mode / no credential. Composio is relayed on every runtime.
function composioHttpTarget(endpoint: ComposioEndpoint, legacyToken: string): McpRemote | null {
  if (endpoint?.mode === "sdk" && endpoint.url) return null;
  if (endpoint?.url) return { url: endpoint.url, headers: endpoint.headers || {} };
  if (!legacyToken) return null;
  return { url: composioUrl(), headers: { "x-consumer-api-key": legacyToken } };
}

// Which Composio identities THIS run actually injects — the one predicate behind both the plan
// below and the per-run identity line run.js prepends to the prompt. It lives here on purpose:
// the line names `composio-user` / `composio-agent`, the exact names planned a few dozen lines
// down, so a rename cannot leave the prompt describing servers that no longer exist. An identity
// is present for an SDK session, a remote endpoint or a legacy token, behind the two gates the
// caller applies: clean mode injects nothing at all, and an untrusted principal never gets the
// author's personal identity.
export function composioIdentitiesForRun({ clean = false, principalTrusted = true, composioUserEndpoint = null, composioUserToken = "", composioEndpoint = null, composioToken = "" }: McpPlanInput = {}): { user: boolean; agent: boolean } {
  const present = (endpoint: ComposioEndpoint, legacyToken: string) => Boolean((endpoint?.mode === "sdk" && endpoint.url) || endpoint?.url || legacyToken);
  return {
    user: !clean && principalTrusted && present(composioUserEndpoint, composioUserToken),
    agent: !clean && present(composioEndpoint, composioToken),
  };
}

/** The run's built-in MCP servers. Lean (`clean`) plans nothing, the gateway server included. */
export function planMcpServers({ clean = false, isolated = false, principalTrusted = true, composioUserEndpoint = null, composioUserToken = "", composioEndpoint = null, composioToken = "", makeToolboxUrl = "", makeToolboxKey = "", customMcps = {} }: McpPlanInput = {}): McpPlan {
  if (clean) return { entries: [], relayed: {}, rejected: [] };
  // Same predicate the prompt's identity line is built from — one answer to "which identities does
  // this run have?", never two that can drift apart.
  const identities = composioIdentitiesForRun({ principalTrusted, composioUserEndpoint, composioUserToken, composioEndpoint, composioToken });
  const composio: [string, ComposioEndpoint, boolean][] = [
    ["composio-user", composioUserEndpoint, identities.user],
    ["composio-agent", composioEndpoint, identities.agent],
  ];
  // Composio and custom MCPs are always relayed. Other remotes use the relay in containers.
  const httpRemotes: Record<string, McpRemote> = {};
  const userRemote = identities.user ? composioHttpTarget(composioUserEndpoint, composioUserToken) : null;
  if (userRemote) httpRemotes["composio-user"] = userRemote;
  const sharedRemote = identities.agent ? composioHttpTarget(composioEndpoint, composioToken) : null;
  if (sharedRemote) httpRemotes["composio-agent"] = sharedRemote;
  if (makeToolboxUrl && makeToolboxKey) httpRemotes[MAKE_SERVER] = { url: makeToolboxUrl, headers: { Authorization: `Bearer ${makeToolboxKey}` } };
  // Custom MCP connections (src/gateway/custom-mcps.js): `custom-<name>` / `my-<name>`, selected authentication
  // header, `publicOnly` so the relay re-checks the destination on every dial. The prefixes keep
  // them from ever replacing one of the built-in entries above.
  const customRemotes = customMcpRemotes(customMcps || {}) as Record<string, McpRemote>;
  for (const [name, remote] of Object.entries(customRemotes)) if (remote.managedConnection && !principalTrusted) delete customRemotes[name];
  const alwaysRelayed = (name: string) => COMPOSIO_SERVERS.includes(name) || Object.hasOwn(customRemotes, name);
  for (const [name, remote] of Object.entries(customRemotes)) {
    if (!Object.hasOwn(httpRemotes, name)) httpRemotes[name] = remote;
  }
  // Each server is checked on its own before anything is registered. The relay dials https only
  // and carries bounded, single-line text headers; a remote that fails that (a plain-http
  // COMPOSIO_MCP_URL override, a malformed endpoint header) cannot be relayed,
  // and handing its credential to the container instead is exactly what this path exists to stop.
  // So THAT server alone is dropped from the relayed run and REPORTED through the same
  // rejected-MCP note an unadmittable catalog selection gets; the rest of the turn is unaffected.
  const rejected: McpPlan["rejected"] = [];
  for (const name of Object.keys(httpRemotes)) {
    if (!isolated && !alwaysRelayed(name)) continue;
    const problem = remoteMcpServerProblem(httpRemotes[name]);
    if (!problem) continue;
    delete httpRemotes[name];
    rejected.push({ name, reason: problem });
  }
  const relayed: Record<string, McpRemote> = {};
  for (const name of Object.keys(httpRemotes)) {
    if (isolated || alwaysRelayed(name)) {
      if (Object.keys(relayed).length >= MAX_REMOTE_MCPS) {
        delete httpRemotes[name];
        rejected.push({ name, reason: "the run already has the maximum number of remote MCP connections" });
      } else relayed[name] = httpRemotes[name];
    }
  }

  const entries: McpPlanEntry[] = [{ name: "gateway", kind: "gateway" }];
  const planned = new Set<string>(["gateway"]);
  for (const [name, endpoint, present] of composio) {
    if (!present) continue;
    if (rejected.some((entry) => entry.name === name)) continue;
    const sdk = endpoint?.mode === "sdk";
    // SDK policy updates keep the session URL but can change its tool schemas; the digest lets a
    // serializer with a warm process retire it when that policy changes.
    const policyDigest = sdk && endpoint.policyDigest ? endpoint.policyDigest : "";
    if (httpRemotes[name]) entries.push({ name, kind: "relay", policyDigest });
    else if (sdk && endpoint.url) entries.push({ name, kind: "composio-sdk", url: endpoint.url, policyDigest });
    else continue;
    planned.add(name);
  }
  for (const name of [MAKE_SERVER, ...Object.keys(customRemotes)]) {
    const remote = httpRemotes[name];
    if (!remote || planned.has(name)) continue;
    planned.add(name);
    if (isolated || alwaysRelayed(name)) entries.push({ name, kind: "relay", policyDigest: "" });
    // Only the Make toolbox reaches this branch: both Composio identities and every custom MCP
    // are always relayed.
    else entries.push({ name, kind: "http", url: remote.url, headers: remote.headers, credential: { secretName: "makeToolboxKey", headerName: "Authorization", prefix: "Bearer " } });
  }
  return { entries, relayed, rejected };
}
