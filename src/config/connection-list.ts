// One list of selected catalog connections per record.
//
// A conversation, a conversation template, a person's own grants, the organization defaults and a
// thread's additions each hold ONE list, under `allowedMcps`. Until this module there were two
// lists side by side, one per harness (`allowedMcps` for the harnesses that read a connection file,
// `allowedCodexMcps` for the one that takes launch overrides), so a thread that switched harness
// or failed over silently lost or gained connections.
//
// An entry of the one list is one CONNECTION. It carries a descriptor for each harness catalog it
// was chosen from, side by side on the same object:
//
//   pinned part   { name, match, namespace }                 a server pinned by its transport: the
//                                                            name plus `match.serverUrl` (remote)
//                                                            or `match.serverName` (local process).
//   runtime part  { id, name, kind, serverName[, toolPrefix] } a runtime identity: `kind: "server"`
//                                                            (a configured server, by name) or
//                                                            `kind: "tool-group"` (an app family).
//
// Which harness can serve which entry is NOT stored here: each engine adapter reports it
// (resolveOptionalMcpConfig → `unavailable`, src/engines/), and gateway/connection-availability.ts
// is where the rest of the code asks.
//
// Old data is read without a migration: a record that still carries both lists reads as their
// UNION in a stable order (the first list's entries first, then the second list's new ones), and
// is rewritten as one list on its next write (./dead-fields.js foldRetiredConnectionLists).
//
// Dependency-free on purpose: the stores, the engine adapters, the gateway core and the admin
// routes all read it.

/** The key every record keeps its one list under. */
export const CONNECTION_LIST_KEY = "allowedMcps";
/** The retired per-harness twins, folded into the one list on every read and write. */
export const RETIRED_CONNECTION_LIST_KEYS: readonly string[] = Object.freeze(["allowedCodexMcps"]);

export type ConnectionMatch = { serverUrl?: string; serverName?: string };
export type PinnedPart = { name: string; match: ConnectionMatch; namespace: string };
export type RuntimePart = { id: string; name: string; kind: "server" | "tool-group"; serverName: string; toolPrefix?: string };
/** One entry of the list: either part, or both when both catalogs list the connection. */
export type ConnectionEntry = Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The entry's pinned-server descriptor, or null when it carries none. */
export function pinnedPart(entry: unknown): PinnedPart | null {
  if (!isObject(entry) || !text(entry.name) || !text(entry.namespace) || !isObject(entry.match)) return null;
  const match: ConnectionMatch = {};
  if (text(entry.match.serverUrl)) match.serverUrl = text(entry.match.serverUrl);
  else if (text(entry.match.serverName)) match.serverName = text(entry.match.serverName);
  else return null;
  return { name: text(entry.name), match, namespace: text(entry.namespace) };
}

/** The entry's runtime descriptor, or null when it carries none. */
export function runtimePart(entry: unknown): RuntimePart | null {
  if (!isObject(entry) || !text(entry.id) || !text(entry.serverName)) return null;
  if (entry.kind === "tool-group") {
    if (!text(entry.toolPrefix)) return null;
    return { id: text(entry.id), name: text(entry.name) || text(entry.id), kind: "tool-group", serverName: text(entry.serverName), toolPrefix: text(entry.toolPrefix) };
  }
  if (entry.kind === "server") return { id: text(entry.id), name: text(entry.name) || text(entry.id), kind: "server", serverName: text(entry.serverName) };
  return null;
}

/**
 * What makes two entries the same connection: an app family by its id, a server by its name. A
 * server chosen from one harness catalog and the same-named server chosen from the other are one
 * connection; an app family and a server never are, whatever they are called.
 * "" for a value that is not an entry.
 */
export function connectionKey(entry: unknown): string {
  if (typeof entry === "string") return entry ? `string:${entry}` : "";
  const runtime = runtimePart(entry);
  if (runtime?.kind === "tool-group") return `app:${runtime.id}`;
  const name = runtime?.serverName || pinnedPart(entry)?.name || (isObject(entry) ? text(entry.name) || text(entry.serverName) || text(entry.id) : "");
  return name ? `server:${name}` : "";
}

/** The name a person reads for an entry. Never a URL: a name only. */
export function connectionName(entry: unknown): string {
  if (typeof entry === "string") return entry;
  if (!isObject(entry)) return "";
  return text(entry.name) || text(entry.id) || text(entry.serverName);
}

// Two entries of one connection become one entry holding both descriptors. Only the descriptor
// fields are merged: a later list replaces a part it carries and keeps the part it does not.
function merged(first: unknown, second: unknown): unknown {
  if (!isObject(first) || !isObject(second)) return second;
  const pinned = pinnedPart(second) || pinnedPart(first);
  const runtime = runtimePart(second) || runtimePart(first);
  if (!pinned && !runtime) return second;
  // A server keeps the name it is configured under; an app family keeps its label.
  return { ...(runtime || {}), ...(pinned || {}) };
}

/**
 * The union of several lists as ONE list, in a stable order: an entry stays where it first
 * appeared, and a later list's entry for the same connection adds its descriptor to it.
 */
export function unionConnectionLists(...lists: unknown[]): ConnectionEntry[] {
  const out = new Map<string, unknown>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const key = connectionKey(entry);
      if (!key) continue;
      out.set(key, out.has(key) ? merged(out.get(key), entry) : entry);
    }
  }
  return [...out.values()] as ConnectionEntry[];
}

/** Does this record still carry a retired per-harness list? */
export function hasRetiredConnectionList(record: unknown): boolean {
  return isObject(record) && RETIRED_CONNECTION_LIST_KEYS.some((key) => Object.hasOwn(record, key));
}

/** A record's one list, whichever shape the record is stored in. */
export function connectionListOf(record: unknown): ConnectionEntry[] {
  if (!isObject(record)) return [];
  if (!hasRetiredConnectionList(record)) return Array.isArray(record[CONNECTION_LIST_KEY]) ? (record[CONNECTION_LIST_KEY] as ConnectionEntry[]) : [];
  return unionConnectionLists(record[CONNECTION_LIST_KEY], ...RETIRED_CONNECTION_LIST_KEYS.map((key) => record[key]));
}

/**
 * The record with its one list and no retired twin. The same object is returned untouched when it
 * carries no retired list, so this is free on the hot read path.
 */
export function withOneConnectionList<T>(record: T): T {
  if (!hasRetiredConnectionList(record)) return record;
  const out: Record<string, unknown> = { ...(record as Record<string, unknown>), [CONNECTION_LIST_KEY]: connectionListOf(record) };
  for (const key of RETIRED_CONNECTION_LIST_KEYS) delete out[key];
  return out as T;
}

/**
 * The lists a record held BEFORE it was folded, for the audit row of the write that folds it: the
 * list each retired key held, and what `allowedMcps` held on its own. Null when the record carries
 * no retired list with an entry in it (nothing was folded, nothing to name).
 */
export function retiredConnectionLists(record: unknown): Record<string, unknown[]> | null {
  if (!isObject(record)) return null;
  const retired = RETIRED_CONNECTION_LIST_KEYS.filter((key) => Array.isArray(record[key]) && (record[key] as unknown[]).length > 0);
  if (!retired.length) return null;
  return {
    [CONNECTION_LIST_KEY]: Array.isArray(record[CONNECTION_LIST_KEY]) ? (record[CONNECTION_LIST_KEY] as unknown[]) : [],
    ...Object.fromEntries(retired.map((key) => [key, record[key] as unknown[]])),
  };
}

/**
 * What an old caller meant by sending the two lists separately, as the one list: `pinned` is what
 * it sent for the connection-file harnesses and `runtime` what it sent for the other. A list it
 * did not send keeps that harness's descriptors from `current`.
 */
export function connectionListFromLegacyLists({ pinned, runtime, current = [] }: { pinned?: unknown; runtime?: unknown; current?: unknown }): ConnectionEntry[] {
  const now = Array.isArray(current) ? current : [];
  const pinnedNow = now.map(pinnedPart).filter(Boolean);
  const runtimeNow = now.map(runtimePart).filter(Boolean);
  return unionConnectionLists(Array.isArray(pinned) ? pinned : pinnedNow, Array.isArray(runtime) ? runtime : runtimeNow);
}
