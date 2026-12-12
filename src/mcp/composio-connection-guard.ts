// What a run's Composio identity may NOT do to an application connection: remove, disable or
// otherwise take away a connected account through Composio's own connection meta tool. Removing
// one of a person's connections is the gateway's own job (`remove_credential` with type
// `app_connection`, src/gateway/app-connection-tools.ts, which refuses a working, disabled, foreign
// or recent one and writes `app_connection_removed`; or the person's Activity page). Asked
// directly, the meta tool would skip every one of those checks and the audit.
//
// This module only DECIDES; the daemon's approval transport in front of both Composio identities,
// token mode and SDK mode, on every runtime (./composio-approval.js, wired in ./socket-server.js)
// refuses the call and audits the refusal. Pure: no I/O, no settings.
//
// The meta tool's schema as this repository records it (src/gateway/activity-connections.js, which
// refuses to delete through a schema that lacks them, and test/activity-connections.test.js):
// `toolkits` is an array of `{ name, action, account_id }` entries whose `action` enum holds `list`
// and `remove`; an older form takes toolkit names as plain strings and has no action at all. `list`
// on a toolkit with no connection STARTS a sign-in (the agent manual says so), which is how an
// agent connects an application. Any other value the provider may accept is not recorded here, so
// an action is let through only from an explicit allow-list of ones that read or start a sign-in,
// and everything else is refused: a destructive word is a removal, the rest an unknown action.

export type ConnectionRefusalReason = "remove" | "unknown-action" | "malformed";

export interface ConnectionRefusal {
  reason: ConnectionRefusalReason;
  /** The tool the refused part was addressed to, normalized (e.g. COMPOSIO_MANAGE_CONNECTIONS). */
  tool: string;
  /** The actions the call named, cleaned and bounded: never an account id or other argument. */
  actions: string[];
  /** The applications the call named, cleaned and bounded. */
  apps: string[];
  /** What the engine is told; it names the gateway's own tool. */
  text: string;
}

/** The audit event a refused attempt writes (the removal itself is `app_connection_removed`). */
export const APP_CONNECTION_REMOVE_REFUSED = "app_connection_remove_refused";

/** The actions let through on the meta tool: each reads, or starts a new sign-in. */
export const NON_DESTRUCTIVE_ACTIONS: readonly string[] = Object.freeze(["list", "add", "initiate", "connect"]);

const NO_BYPASS = "Never bypass a gateway refusal with code, another identity, or a direct API call.";
const GATEWAY_WAY = "To remove one of the person's own connections, use the gateway's `remove_credential` with type `app_connection` "
  + "(it removes only a sign-in that expired or was left unfinished for over an hour, and says why it refuses any other); "
  + "the person deletes a working connection themselves on their Activity page: Settings, Connections.";
export const CONNECTION_REFUSAL_TEXT: Readonly<Record<ConnectionRefusalReason, string>> = Object.freeze({
  remove: "Connector action was not executed (nothing was sent to the connector): removing or disabling an application "
    + `connection through Composio's connection tool is not allowed on this gateway. ${GATEWAY_WAY} ${NO_BYPASS}`,
  "unknown-action": "Connector action was not executed (nothing was sent to the connector): COMPOSIO_MANAGE_CONNECTIONS "
    + "takes only `action: \"list\"` here (it also starts a sign-in for an application that is not connected). "
    + `${GATEWAY_WAY} ${NO_BYPASS}`,
  malformed: "Connector action was not executed (nothing was sent to the connector): COMPOSIO_MANAGE_CONNECTIONS needs "
    + "`toolkits` as an array, each entry naming its application and `action: \"list\"`. Fix the call and retry. "
    + `${GATEWAY_WAY} ${NO_BYPASS}`,
});

const normalize = (name: unknown): string => String(name ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const plainObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

const META_EXECUTOR = /COMPOSIO_(?:MULTI_EXECUTE_TOOL|EXECUTE_TOOL|EXECUTE_ACTION|RUN_TOOL)$/;
const MANAGE_CONNECTIONS = /(?:^|_)COMPOSIO_MANAGE_CONNECTIONS?$/;
// A Composio tool about connections or accounts (its own meta tools, or its `composio` toolkit).
const ACCOUNT_TOOL = /^COMPOSIO_.*(?:CONNECT|ACCOUNT|AUTH|INTEGRATION)/;
// Whole words of a normalized name that take a connection away.
const DESTRUCTIVE = /(?:^|_)(?:REMOVE|DELETE|DISCONNECT|DISABLE|REVOKE|UNLINK|PURGE|DESTROY|ERASE|DEACTIVATE|DEAUTHORI[SZ]E|DROP|DETACH)(?:_|$)/;
const MAX_LISTED = 8;
const MAX_DEPTH = 8;

const cleanWord = (value: unknown, max = 40): string => {
  if (typeof value !== "string") return value === undefined ? "" : `(${Array.isArray(value) ? "array" : value === null ? "null" : typeof value})`;
  const word = value.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").slice(0, max);
  return word || "_";
};

class Inspection {
  reason: ConnectionRefusalReason | null = null;
  tool = "";
  readonly actions = new Set<string>();
  readonly apps = new Set<string>();
  refuse(reason: ConnectionRefusalReason, tool: string): void {
    // A removal is the strongest finding and wins whatever else the call held.
    if (this.reason === "remove") return;
    if (reason === "remove" || !this.reason) { this.reason = reason; this.tool = tool; }
  }
  note(set: Set<string>, value: string): void { if (value && set.size < MAX_LISTED) set.add(value); }
}

function destructiveKeys(args: Record<string, unknown>): boolean {
  return Object.keys(args).some((key) => DESTRUCTIVE.test(normalize(key)));
}

// One action value, at the top level of the call or on one toolkit entry.
function judgeAction(action: unknown, tool: string, seen: Inspection): void {
  seen.note(seen.actions, cleanWord(action));
  if (typeof action !== "string") return seen.refuse("malformed", tool);
  if (NON_DESTRUCTIVE_ACTIONS.includes(action.toLowerCase())) return;
  seen.refuse(DESTRUCTIVE.test(normalize(action)) ? "remove" : "unknown-action", tool);
}

function judgeEntry(entry: unknown, tool: string, seen: Inspection): void {
  if (typeof entry === "string") {
    // A JSON-encoded entry is judged as what it decodes to: the provider may decode it too.
    const decoded = parseJson(entry);
    if (plainObject(decoded)) return judgeEntry(decoded, tool, seen);
    // A bare application name: the older form, which names no action and removes nothing.
    return seen.note(seen.apps, cleanWord(entry, 64));
  }
  if (!plainObject(entry)) return seen.refuse("malformed", tool);
  seen.note(seen.apps, cleanWord(entry.name ?? entry.toolkit ?? entry.slug ?? entry.app, 64));
  if (destructiveKeys(entry)) seen.refuse("remove", tool);
  // An entry that names no action is refused: what the provider does then is not recorded here.
  if (!Object.hasOwn(entry, "action")) return seen.refuse("malformed", tool);
  judgeAction(entry.action, tool, seen);
}

function judgeManageConnections(args: unknown, tool: string, seen: Inspection): void {
  if (args === undefined) return;
  if (typeof args === "string") {
    const decoded = parseJson(args);
    return plainObject(decoded) ? judgeManageConnections(decoded, tool, seen) : seen.refuse("malformed", tool);
  }
  if (!plainObject(args)) return seen.refuse("malformed", tool);
  if (destructiveKeys(args)) seen.refuse("remove", tool);
  if (Object.hasOwn(args, "action")) judgeAction(args.action, tool, seen);
  let toolkits = args.toolkits;
  if (typeof toolkits === "string") {
    // The provider may decode a JSON-encoded list; a bare name carries no action.
    const decoded = parseJson(toolkits);
    if (decoded === undefined) return seen.note(seen.apps, cleanWord(toolkits, 64));
    toolkits = decoded;
  }
  if (toolkits === undefined) return;
  if (!Array.isArray(toolkits)) return seen.refuse("malformed", tool);
  for (const entry of toolkits) judgeEntry(entry, tool, seen);
}

function walk(name: unknown, args: unknown, seen: Inspection, depth: number): void {
  if (depth > MAX_DEPTH) return seen.refuse("malformed", "");
  const tool = normalize(name).slice(0, 120);
  if (MANAGE_CONNECTIONS.test(tool)) return judgeManageConnections(args, tool, seen);
  if (ACCOUNT_TOOL.test(tool) && DESTRUCTIVE.test(tool)) {
    // A Composio tool whose very name removes an account (its `composio` toolkit, a renamed meta tool).
    seen.note(seen.actions, cleanWord(tool.toLowerCase(), 80));
    return seen.refuse("remove", tool);
  }
  if (!META_EXECUTOR.test(tool)) return;
  // A batch executor may carry the connection tool as one of its actions: look inside, as the
  // membership approval does (composio-approval.js), encoded strings included.
  let body: unknown = args;
  if (typeof body === "string") body = parseJson(body);
  if (!plainObject(body)) return;
  let tools = body.tools;
  if (typeof tools === "string") tools = parseJson(tools);
  const items = Array.isArray(tools) ? tools : (body.tool_slug || body.slug || body.tool_name) ? [body] : [];
  for (const item of items) {
    if (!plainObject(item)) continue;
    let inner = item.arguments;
    if (typeof inner === "string") inner = parseJson(inner) ?? inner;
    walk(item.tool_slug || item.slug || item.tool_name || item.name, inner, seen, depth + 1);
  }
}

/**
 * Why this tools/call through a Composio identity must not reach the provider, or null when it may.
 * A call with several toolkits (or a batch with several actions) is refused as a whole when any
 * part of it would remove or disable a connection, or names an action outside the allow-list.
 */
export function connectionCallRefusal(params: unknown): ConnectionRefusal | null {
  if (!plainObject(params)) return null;
  const seen = new Inspection();
  walk(params.name, params.arguments, seen, 0);
  if (!seen.reason) return null;
  return {
    reason: seen.reason,
    tool: seen.tool || "COMPOSIO_MANAGE_CONNECTIONS",
    actions: [...seen.actions],
    apps: [...seen.apps],
    text: CONNECTION_REFUSAL_TEXT[seen.reason],
  };
}

export interface RunClaims { channelId?: unknown; slug?: unknown; authorId?: unknown; threadKey?: unknown; origin?: unknown }

/**
 * The audit row of one refused attempt: who (the run's signed author, conversation, thread and
 * origin), through which identity and tool, which actions and applications, and why. Never an
 * account id, an alias or any other argument.
 */
export function connectionRefusalAudit(refusal: ConnectionRefusal, claims: RunClaims | null | undefined, identity: string): Record<string, unknown> {
  const text = (value: unknown, max = 200) => (typeof value === "string" ? value.slice(0, max) : "");
  return {
    channel: text(claims?.channelId),
    author: text(claims?.authorId),
    slug: text(claims?.slug),
    thread: text(claims?.threadKey),
    origin: text(claims?.origin, 60),
    identity: text(identity, 40),
    tool: refusal.tool,
    actions: refusal.actions,
    apps: refusal.apps,
    reason: refusal.reason,
  };
}
