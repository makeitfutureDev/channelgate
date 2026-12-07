// Which of a conversation's selected catalog connections Antigravity serves, and how.
//
// Antigravity stores a selection the way Claude Code does (`mcpSelection: "pattern"`: the server
// name plus the transport it was selected with), and its run home's mcp_config.json is written
// from the same definitions (gateway/agy-run-home.ts agyMcpConfig). So the definitions come from
// the same credential-free source Claude's resolver reads, with every one of its refusals — a
// selection needing host credentials is dropped with a reason, never relayed — and one rule of
// Antigravity's own on top: the CLI speaks stdio and streamable HTTP only. A connection reachable
// only over SSE is reported in `unavailable` with that reason, so the pickers, /status and
// Activity name it beside the entry instead of the turn starting without it unexplained.
import { resolveClaudeMcpConfig, CLAUDE_UNAVAILABLE } from "./claude-mcp.js";
import { connectionKey, connectionName, pinnedPart } from "../config/connection-list.ts";

/** Why an SSE-only connection is not served (the same words agy-run-home.ts drops one with). */
export const AGY_SSE_UNAVAILABLE_REASON = "Antigravity speaks stdio and streamable HTTP only";

/** Why a connection of the one list is not served by Antigravity: category only, never a definition. */
export const AGY_UNAVAILABLE = Object.freeze({
  app: "is a Codex app, which only Codex can open",
  unrecorded: "was selected from the Codex catalog; select it again (remove it, then add it) in the connection settings to use it with Antigravity",
  absent: "is not set up for Antigravity on this gateway",
  sse: AGY_SSE_UNAVAILABLE_REASON,
});

type Unavailable = { key: string; name: string; reason: string };
type ServerDefinition = { type: string; url?: string; command?: string; args?: string[] };
type Resolved = { servers: Record<string, ServerDefinition>; rejected: Array<{ name: string; reason: string }>; unavailable: Unavailable[] };
type ResolveOptions = { configFile?: string; discoveryCwd?: string; channelId?: string; connectionList?: unknown };

// Claude's availability words name Claude Code; the same categories are Antigravity's here.
const REWORDED: ReadonlyMap<string, string> = new Map([
  [CLAUDE_UNAVAILABLE.app, AGY_UNAVAILABLE.app],
  [CLAUDE_UNAVAILABLE.unrecorded, AGY_UNAVAILABLE.unrecorded],
  [CLAUDE_UNAVAILABLE.absent, AGY_UNAVAILABLE.absent],
]);

/**
 * `{ servers, rejected, unavailable }`, the contract every harness's resolver answers with
 * (claude-mcp.js). `servers` holds only stdio and streamable-HTTP definitions.
 */
export async function resolveAgyMcpConfig(allowed: unknown[] = [], options: ResolveOptions = {}): Promise<Resolved> {
  const { configFile, discoveryCwd } = options;
  const resolved = (await (resolveClaudeMcpConfig as (list: unknown[], opts: Record<string, unknown>) => Promise<Resolved>)(
    Array.isArray(allowed) ? allowed : [],
    { ...(configFile ? { configFile } : {}), ...(discoveryCwd ? { discoveryCwd } : {}) },
  )) || { servers: {}, rejected: [], unavailable: [] };
  const servers: Record<string, ServerDefinition> = {};
  const unavailable: Unavailable[] = (resolved.unavailable || []).map((entry) => ({ ...entry, reason: REWORDED.get(entry.reason) || entry.reason }));
  const entryNamed = (name: string) => (Array.isArray(allowed) ? allowed : []).find((entry) => pinnedPart(entry)?.name === name);
  for (const [name, definition] of Object.entries(resolved.servers || {})) {
    if (definition?.type === "sse") {
      const entry = entryNamed(name);
      unavailable.push({ key: connectionKey(entry) || `server:${name}`, name: connectionName(entry) || name, reason: AGY_UNAVAILABLE.sse });
      continue;
    }
    servers[name] = definition;
  }
  return { servers, rejected: resolved.rejected || [], unavailable };
}
