import { resolveClaudeMcpConfig } from "../engines/claude-mcp.js";
// Lists the optional MCP/app capabilities available to an engine:
//   claude → parse `claude mcp list`
//   codex  → ask `codex app-server` for the ACTIVE runtime MCP inventory
//
// `codex mcp list` only reports config.toml servers, while the TUI `/mcp` inventory also includes
// the OpenAI-injected `codex_apps` server. app-server's mcpServerStatus/list is the one native
// interface that sees both. Its `codex_apps` tools are grouped by the prefix before the first dot
// so the Admin UI can offer Boost.space, GitHub, Sites, etc. as separate checkboxes.
import { spawn } from "node:child_process";
import { harnessOf, mcpSelectionShape, requireAdapter } from "../engines/registry.js";
import { processFailureMessage } from "../util/process-outcome.js";
import { codexNoTelemetryArgs } from "../engines/codex-telemetry.js";
import { channelCodexHome, codexAuthProcessEnv } from "./channel-codex-paths.js";
import { connectionKey, connectionName, pinnedPart, runtimePart } from "../config/connection-list.ts";

const cache = new Map(); // engine + Codex login source -> { ts, data }
const refreshing = new Map(); // same key -> in-flight refresh promise
const cacheVersions = new Map(); // invalidation prevents an older in-flight probe repopulating a login
const TTL_MS = 5 * 60 * 1000; // `claude mcp list` health-checks every server (~10s+) — cache hard
const CODEX_DISCOVERY_TIMEOUT_MS = 20_000;
const CODEX_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const CODEX_MAX_PAGES = 20;
const BUILTIN_SERVER_NAMES = new Set(["gateway", "composio", "composio-user", "make-toolbox"]);
const SAFE_CODEX_APP_ID = /^[a-zA-Z0-9_-]{1,120}$/;
const CODEX_GROUP_LABELS = {
  boost_space: "Boost.space",
  codex_document_control: "Codex Document Control",
  github: "GitHub",
  hotline: "Hotline",
  plugin_management: "Plugin Management",
  sites: "Sites",
  skill_library: "Skill Library",
};

function run(cmd, args, timeoutMs = 25_000) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const t = setTimeout(() => {
      done = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve(out);
    }, timeoutMs);
    child.stdout.on("data", (c) => (out += c));
    child.on("close", () => {
      if (done) return;
      clearTimeout(t);
      resolve(out);
    });
    child.on("error", () => {
      clearTimeout(t);
      resolve(out);
    });
  });
}

function namespaceFor(name) {
  return "mcp__" + name.replace(/[^a-zA-Z0-9]+/g, "_");
}

function codexGroupLabel(prefix) {
  return CODEX_GROUP_LABELS[prefix] || prefix
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ");
}

// `--ignore-user-config` removes the host's MCP definitions. A selected optional server therefore
// needs a complete, credential-free transport definition in the per-run policy; an `enabled=true`
// bit by itself can never recreate it. Anything carrying headers/env/userinfo fails closed.
export function safeCodexMcpDefinition(server = {}) {
  if (!server || typeof server !== "object") return null;
  const source = server.definition || server.transport || server;
  if (!source || typeof source !== "object") return null;
  // Effective config uses different names from transport/status responses. Never relay host
  // credentials or silently drop auth dependencies when reconstructing a container server.
  for (const key of ["headers", "env", "http_headers", "env_http_headers", "env_vars"]) {
    if (source[key] && Object.keys(source[key]).length) return null;
  }
  if (source.bearer_token_env_var || source.bearer_token || source.http_headers_helper) return null;
  const url = String(source.url || source.httpUrl || "").trim();
  if (url) {
    try { if (new URL(url).username || new URL(url).password) return null; } catch { return null; }
    return { transport: "http", url };
  }
  const command = String(source.command || "").trim();
  if (!command) return null;
  const args = Array.isArray(source.args) && source.args.every((arg) => typeof arg === "string") ? source.args : [];
  return { transport: "stdio", command, args };
}

export function selectionFieldForEngine(engine) {
  // The key a license reads its selected catalog connections from. Every license reads the
  // conversation's ONE list (`allowedMcps`, config/connection-list.ts) except one that signs in as
  // the conversation's own account, whose catalog is that account's and whose list is its own.
  // Unknown engines fail closed, never default to Claude.
  return requireAdapter(engine || "claude").mcpMetaKey;
}

export function persistedSelectionForEngine(engine, entry) {
  if (!entry || typeof entry !== "object" || entry.selectable === false) return null;
  // The engine's declared shape (contract.js `mcpSelection`); an unknown engine throws.
  if (mcpSelectionShape(engine) !== "inventory") {
    if (!entry.name || !entry.match || !entry.namespace) return null;
    return { name: entry.name, match: entry.match, namespace: entry.namespace };
  }
  if (!entry.id || !entry.name || !entry.kind || !entry.serverName) return null;
  if (entry.kind === "tool-group") {
    if (!entry.toolPrefix) return null;
    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      serverName: entry.serverName,
      toolPrefix: entry.toolPrefix,
    };
  }
  if (entry.kind === "server") {
    return {
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      serverName: entry.serverName,
    };
  }
  return null;
}

// The section `claude mcp list` prints after the server rows. Everything from it on is about
// configuration files, never a server: "[Has warnings] User config …", "Location: <file>",
// indented "└ [Warning] [<name>] …" lines and "For help configuring MCP servers, see: <url>".
const CLAUDE_DIAGNOSTICS_HEADER = /^MCP config diagnostics\b/i;
// A server's name starts with a letter or digit ("linear", "plugin:x:y", "claude.ai Drive"),
// never with a bracket, a tree glyph or other punctuation.
const CLAUDE_SERVER_NAME_START = /^[\p{L}\p{N}]/u;

// Parse `claude mcp list` server rows: "<name>: <target> - <status>", each starting in the first
// column and always ending in its health status. Headers ("Checking MCP server health…"), blank
// lines, indented lines and the diagnostics section are not servers.
function parseClaude(text) {
  const servers = [];
  for (const raw of text.split("\n")) {
    if (/^\s/.test(raw)) continue; // indented: a warning or detail under another line
    const line = raw.trim();
    if (CLAUDE_DIAGNOSTICS_HEADER.test(line)) break;
    const sep = line.indexOf(": ");
    if (sep <= 0) continue; // a header or a blank line
    const name = line.slice(0, sep).trim();
    if (!CLAUDE_SERVER_NAME_START.test(name)) continue;
    let rest = line.slice(sep + 2).trim();
    const dash = rest.lastIndexOf(" - ");
    if (dash <= 0) continue; // a server row always ends in " - <status>"
    const status = rest.slice(dash + 3).trim();
    rest = rest.slice(0, dash).trim();
    if (!status) continue;
    // Strip a trailing transport annotation like " (HTTP)" / " (SSE)" that `mcp list` appends.
    const target = rest.replace(/\s*\((?:HTTP|SSE|stdio)\)\s*$/i, "").trim();
    if (!name || !target) continue;
    if (/composio/i.test(name)) continue; // both Composio identities are built in, not catalog picks
    const isHttp = /^https?:\/\//.test(target);
    servers.push({
      name,
      transport: isHttp ? "http" : "stdio",
      target,
      connected: status.includes("✔") || /Connected/.test(status),
      namespace: namespaceFor(name),
      match: isHttp ? { serverUrl: target } : { serverName: name },
    });
  }
  return servers.sort((a, b) => a.name.localeCompare(b.name));
}

// CLI health is not transport admission: a server connected with the operator's headers or
// env still cannot run inside an isolated agent. Never expose raw CLI targets for rejected rows.
export async function catalogFromClaudeList(text, options = {}) {
  const entries = parseClaude(text);
  const { servers, rejected } = await resolveClaudeMcpConfig(entries, options);
  const reasons = new Map(rejected.map(entry => [entry.name, entry.reason]));
  return entries.map(entry => {
    const definition = servers[entry.name];
    if (!definition) return { name: entry.name, namespace: entry.namespace,
      connected: entry.connected, selectable: false,
      admissionReason: reasons.get(entry.name) || "has no usable transport definition" };
    return { ...entry, selectable: true, definition,
      target: definition.type === "stdio" ? [definition.command, ...(definition.args || [])].join(" ") : definition.url };
  });
}

// Turn app-server's status response into the small, secret-free catalog used by the gateway.
// Tool schemas, auth details, and resources are discarded; only safe connector IDs needed for
// launch policy are retained from tool metadata, and they are never persisted in channel config.
export function catalogFromCodexStatus(servers = [], configuredServers = {}) {
  const entries = [];
  for (const server of Array.isArray(servers) ? servers : []) {
    const serverName = String(server?.name || "").trim();
    if (!serverName || BUILTIN_SERVER_NAMES.has(serverName)) continue;
    if (serverName === "codex_apps") {
      const grouped = new Map();
      for (const [rawName, tool] of Object.entries(server?.tools || {})) {
        const toolName = String(rawName).trim();
        const dot = toolName.indexOf(".");
        if (dot <= 0) continue;
        const prefix = toolName.slice(0, dot);
        if (!SAFE_CODEX_APP_ID.test(prefix)) continue;
        if (!grouped.has(prefix)) grouped.set(prefix, { tools: [], connectorIds: new Set() });
        const group = grouped.get(prefix);
        group.tools.push(toolName);
        const connectorId = String(tool?._meta?.connector_id || "").trim();
        if (SAFE_CODEX_APP_ID.test(connectorId)) group.connectorIds.add(connectorId);
      }
      for (const [prefix, group] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        entries.push({
          id: prefix,
          name: codexGroupLabel(prefix),
          kind: "tool-group",
          serverName: "codex_apps",
          toolPrefix: prefix,
          tools: [...new Set(group.tools)].sort(),
          connectorIds: [...group.connectorIds].sort(),
          connected: true,
          transport: "runtime",
          target: "codex_apps",
          namespace: "mcp__codex_apps",
        });
      }
      continue;
    }
    if (serverName.length > 160) continue;
    entries.push({
      id: serverName,
      name: serverName,
      kind: "server",
      serverName,
      connected: true,
      transport: "runtime",
      target: serverName,
      namespace: namespaceFor(serverName),
      definition: safeCodexMcpDefinition(
        configuredServers && Object.hasOwn(configuredServers, serverName) ? configuredServers[serverName] : server,
      ) || undefined,
    });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

// Query Codex's native app-server over its newline-delimited JSON protocol. This is intentionally
// dependency-injected for deterministic tests and fails closed: a cold failure yields no optional
// capabilities; the outer stale-while-revalidate cache preserves the previous good catalog.
export async function listCodexRuntimeMcps({
  spawnImpl = spawn,
  channelId = "",
  timeoutMs = CODEX_DISCOVERY_TIMEOUT_MS,
  maxMessageBytes = CODEX_MAX_MESSAGE_BYTES,
  failClosed = true,
} = {}) {
  if (channelId) {
    const { requireEnterpriseFeature } = await import("../ee/feature-entitlements.js");
    requireEnterpriseFeature("channelCodexLogin");
  }
  let child;
  let timer;
  let buffer = "";
  let stderr = "";
  let settled = false;
  let nextId = 1;
  const pending = new Map();

  const failPending = (error) => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };

  try {
    const home = channelId ? channelCodexHome(channelId) : "";
    const env = home ? codexAuthProcessEnv(home) : undefined;
    child = spawnImpl("codex", [...codexNoTelemetryArgs(), "app-server"], { stdio: ["pipe", "pipe", "pipe"], ...(env ? { env } : {}) });
    const failed = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Codex MCP discovery timed out")), Math.max(1, timeoutMs));
      timer.unref?.();
      child.on?.("error", (error) => reject(new Error(processFailureMessage("Codex MCP discovery", {
        spawnError: error,
        diagnostic: stderr,
      }))));
      child.on?.("close", (code, signal) => {
        if (!settled && (code !== 0 || signal)) {
          reject(new Error(processFailureMessage("Codex MCP discovery", { code, signal, diagnostic: stderr })));
        }
      });
    });

    // stdin is its OWN EventEmitter: a write racing the codex process dying (EPIPE) emits 'error'
    // there, not on the child. With no listener that is an UNCAUGHT error — the whole daemon dies
    // because an MCP discovery probe lost its child. Same pattern as persistent-session.js: route
    // it into the normal failure path so only this probe fails.
    child.stdin?.on?.("error", (error) => {
      failPending(new Error(processFailureMessage("Codex MCP discovery", { spawnError: error, diagnostic: stderr })));
    });
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on?.("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    child.stdout?.on?.("data", (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > maxMessageBytes) {
        failPending(new Error("Codex MCP discovery response exceeded the size limit"));
        try {
          child.kill?.("SIGKILL");
        } catch {}
        return;
      }
      while (buffer.includes("\n")) {
        const i = buffer.indexOf("\n");
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!line) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        const waiter = pending.get(message?.id);
        if (!waiter) continue; // notifications are not part of discovery
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message || "Codex app-server error"));
        else waiter.resolve(message.result || {});
      }
    });

    const request = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    const notify = (method, params) => child.stdin.write(`${JSON.stringify({ method, params })}\n`);

    const work = (async () => {
      await request("initialize", {
        clientInfo: { name: "channelgate", version: "1" },
        capabilities: { experimentalApi: true },
      });
      notify("initialized", {});

      const servers = [];
      let cursor = null;
      for (let page = 0; page < CODEX_MAX_PAGES; page += 1) {
        const result = await request("mcpServerStatus/list", {
          cursor,
          limit: 100,
          detail: "toolsAndAuthOnly",
        });
        if (Array.isArray(result.data)) servers.push(...result.data);
        cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : null;
        if (!cursor) break;
      }
      // Status lists runtime tools/auth, not the command/url needed by --ignore-user-config.
      // Read effective layered config in this same metadata-only session and join by exact name;
      // config-only entries must never become discovered/allowed capabilities.
      let configuredServers = {};
      if (servers.some((server) => server?.name && server.name !== "codex_apps" &&
          !BUILTIN_SERVER_NAMES.has(server.name) && !safeCodexMcpDefinition(server))) {
        try {
          const effective = await request("config/read", { includeLayers: false });
          const configured = effective?.config?.mcp_servers;
          if (configured && typeof configured === "object" && !Array.isArray(configured)) configuredServers = configured;
        } catch {
          // Older app-servers can omit config/read. Keep their tool inventory, but leave missing
          // definitions unresolved so selecting an unlaunchable server still fails closed.
        }
      }
      return catalogFromCodexStatus(servers, configuredServers);
    })();

    const result = await Promise.race([work, failed]);
    settled = true;
    return result;
  } catch (error) {
    if (failClosed) return [];
    throw error;
  } finally {
    settled = true;
    clearTimeout(timer);
    failPending(new Error("Codex MCP discovery closed"));
    try {
      child?.stdin?.end?.();
      child?.kill?.("SIGTERM");
    } catch {}
  }
}

// Why a connection of the one list is not served by Codex. Shown in the thread, in /status and
// beside the entry in every settings door: category only, never a URL or a definition.
export const CODEX_UNAVAILABLE = Object.freeze({
  appAbsent: "is not among the apps of this gateway's Codex sign-in right now",
  absent: "is not set up for Codex on this gateway",
  address: "points to a different address in this gateway's Codex configuration",
  transport: "uses a different transport in this gateway's Codex configuration",
  undefined: "has no complete credential-free launch definition in the host Codex configuration",
});

// Resolve the conversation's ONE list of selected catalog connections (config/connection-list.ts)
// against the current runtime inventory. Runtime app families use Codex's `apps.<family>.enabled`
// controls; config.toml MCP servers use their server-level `enabled` control.
//
// An entry is served through its RUNTIME part (what a selection made from this catalog records)
// exactly as before. An entry that carries only a pinned part was chosen from another harness's
// catalog; Codex serves it when its own configuration lists a server of the SAME NAME — the
// identity every Codex selection already rests on — and, where the entry pins an address, only
// when the configured server is that address. `unavailable` is the per-harness availability
// report of the engine contract: every selected connection Codex will not open, with the reason
// ({ key, name, reason }).
export function codexMcpPolicyFor(catalog = [], allowed = []) {
  const list = Array.isArray(allowed) ? allowed : [];
  const selected = new Set();
  // Server name → the entry that asks for it by name only (no runtime part of its own).
  const byName = new Map();
  for (const entry of list) {
    const runtime = runtimePart(entry);
    // The stored identity is used as it is: a hand-edited entry this build would not have written
    // (no server name) still selects what it always selected.
    if (runtime || (entry?.kind && entry?.id)) selected.add(`${entry.kind}:${entry.id}`);
    else if (pinnedPart(entry)) byName.set(pinnedPart(entry).name, pinnedPart(entry));
  }
  const apps = new Set();
  const servers = [];
  const served = new Set();
  const unavailable = [];
  const refuse = (key, name, reason) => unavailable.push({ key, name, reason });

  for (const entry of Array.isArray(catalog) ? catalog : []) {
    if (entry?.kind === "tool-group" && entry.serverName === "codex_apps") {
      if (selected.has(`tool-group:${entry.id}`)) {
        served.add(`app:${entry.id}`);
        for (const connectorId of Array.isArray(entry.connectorIds) ? entry.connectorIds : []) {
          if (SAFE_CODEX_APP_ID.test(connectorId)) apps.add(connectorId);
        }
      }
    } else if (entry?.kind === "server" && typeof entry.serverName === "string") {
      let enabled = selected.has(`server:${entry.id}`);
      const pinned = enabled ? null : byName.get(entry.serverName);
      if (pinned) {
        const definition = entry.definition;
        const reason = !definition ? CODEX_UNAVAILABLE.undefined
          : pinned.match.serverUrl ? (definition.transport !== "http" ? CODEX_UNAVAILABLE.transport : definition.url !== pinned.match.serverUrl ? CODEX_UNAVAILABLE.address : "")
          : definition.transport !== "stdio" ? CODEX_UNAVAILABLE.transport : "";
        if (reason) refuse(`server:${entry.serverName}`, pinned.name, reason);
        else enabled = true;
        served.add(`server:${entry.serverName}`);
      } else if (enabled) served.add(`server:${entry.serverName}`);
      servers.push({
        name: entry.serverName,
        enabled,
        ...(entry.definition ? { definition: entry.definition } : {}),
      });
    }
  }
  // What the inventory does not list at all.
  for (const entry of list) {
    const key = connectionKey(entry);
    if (!key || served.has(key)) continue;
    const runtime = runtimePart(entry);
    if (!runtime && !pinnedPart(entry)) continue;
    refuse(key, connectionName(entry), runtime?.kind === "tool-group" ? CODEX_UNAVAILABLE.appAbsent : CODEX_UNAVAILABLE.absent);
  }

  return {
    apps: [...apps].sort(),
    servers: servers.sort((a, b) => a.name.localeCompare(b.name)),
    unavailable,
  };
}

// How each harness lists its optional MCP capabilities, keyed by harness id. `perChannel`: a
// channel's own sign-in has its own inventory, cached under `<engine>:<channelId>`;
// `channelEntitlement`: the Enterprise feature such a per-channel listing needs. An engine id lists
// through its harness (registry harnessOf: a variant, a license or Qwen lists as the CLI that runs
// it); an id with no harness, or a harness with no entry, has no listing at all — never another
// harness's command.
const CLAUDE_LISTER = Object.freeze({ list: async () => catalogFromClaudeList(await run("claude", ["mcp", "list"])), perChannel: false });
export const MCP_LISTERS = Object.freeze({
  claude: CLAUDE_LISTER,
  codex: Object.freeze({ list: ({ channelId = "" } = {}) => listCodexRuntimeMcps({ failClosed: false, channelId }), perChannel: true, channelEntitlement: "channelCodexLogin" }),
  // Antigravity's connections are the ones Claude Code defines (engines/agy-mcp.ts resolves them
  // from the same credential-free source), so its harness lists through Claude's lister.
  agy: CLAUDE_LISTER,
});
export const NO_MCP_LISTING = "this engine has no MCP listing";
// The lister of an engine's harness, or null when it has none.
export function listerFor(engine) {
  const harness = typeof engine === "string" && engine ? harnessOf(engine) : "";
  return harness && Object.hasOwn(MCP_LISTERS, harness) ? MCP_LISTERS[harness] : null;
}
function requireLister(engine) {
  const lister = listerFor(engine);
  if (lister) return lister;
  throw Object.assign(new Error(`${String(engine || "This engine")}: ${NO_MCP_LISTING}.`), { code: "mcp_listing_unavailable" });
}
// The cache key of one engine's listing: per channel only for a harness whose channel sign-in has
// its own inventory.
export function engineMcpCacheKey(engine, channelId = "") {
  return listerFor(engine)?.perChannel && channelId ? `${engine}:${channelId}` : engine;
}

// Re-run the engine's `mcp list` and update the cache. Dedupes concurrent refreshes.
function refresh(engine, channelId = "") {
  const lister = requireLister(engine);
  const key = engineMcpCacheKey(engine, channelId);
  if (refreshing.has(key)) return refreshing.get(key);
  const version = cacheVersions.get(key) || 0;
  const p = (async () => {
    let data = cache.get(key)?.data ?? [];
    try {
      data = await lister.list({ channelId });
    } catch {
      /* keep previous data on failure */
    }
    if ((cacheVersions.get(key) || 0) === version) cache.set(key, { ts: Date.now(), data });
    return data;
  })().finally(() => { if (refreshing.get(key) === p) refreshing.delete(key); });
  refreshing.set(key, p);
  return p;
}

// `claude mcp list` health-checks every server, so it's slow (~10s+). Serve the cached list
// immediately and refresh in the background when stale (stale-while-revalidate). Only the very
// first call (cold cache) waits — and the admin UI loads this off the page's critical path.
export async function listEngineMcps(engine = "claude", { channelId = "" } = {}) {
  // An engine with no listing fails closed with the reason, before any cache or entitlement read.
  const lister = requireLister(engine);
  if (lister.channelEntitlement && channelId) {
    const { requireEnterpriseFeature } = await import("../ee/feature-entitlements.js");
    requireEnterpriseFeature(lister.channelEntitlement);
  }
  const key = engineMcpCacheKey(engine, channelId);
  const hit = cache.get(key);
  if (hit) {
    if (Date.now() - hit.ts >= TTL_MS) refresh(engine, channelId); // background; don't await
    return hit.data;
  }
  return refresh(engine, channelId);
}

export function invalidateEngineMcps(engine = "codex", { channelId = "" } = {}) {
  const key = engineMcpCacheKey(engine, channelId);
  cacheVersions.set(key, (cacheVersions.get(key) || 0) + 1);
  refreshing.delete(key);
  cache.delete(key);
}
