// What every settings door shows and edits for a conversation's selected catalog connections.
//
// A conversation holds ONE list of selected connections (`allowedMcps`, config/connection-list.ts)
// whichever harness runs; each row of a door carries the per-harness availability as a note
// (./connection-availability.ts). The only other list a door may show is the catalog of a license
// that signs in as the conversation's OWN account (a channel-scoped license such as Codex with
// the channel's account): that catalog is that account's, so its selections stay that license's
// own and are never offered to the gateway's harnesses.
//
// The doors — the Slack settings window, the Teams and Google Chat settings pages, the admin
// dashboard and the gateway tools — call this module; none of them builds a key, a row or a
// selection of its own. Imports no chat system and compares no harness name.
import { ENGINE_IDS, adapterFor, engineLabel, requireAdapter } from "../engines/registry.js";
import { engineAvailableForChannel } from "./channel-engines.js";
import { persistedSelectionForEngine } from "./mcp-discovery.js";
import { CONNECTION_LIST_KEY, connectionKey, connectionName, unionConnectionLists } from "../config/connection-list.ts";
import type { ConnectionEntry } from "../config/connection-list.ts";
import { catalogHarnesses, connectionRows, unavailableConnections } from "./connection-availability.ts";
import type { CatalogDeps, ConnectionRow } from "./connection-availability.ts";

/** The id of the one list in a door's state and card data. */
export const CONNECTION_LIST_ID = "connections";
/** What a door calls the one list. */
export const CONNECTION_LIST_LABEL = "Connections";

export interface ConnectionListChoice {
  /** What a door's state and card data name the list by. */
  id: string;
  label: string;
  /** The record field the list is stored under. */
  field: string;
  /** The channel-scoped license whose own account the list belongs to ("" for the one list). */
  engine: string;
}

type Meta = Record<string, unknown>;
type Adapter = { id: string; channelScoped?: boolean; mcpMetaKey?: string; discoverMcps: (options: { channelId: string }) => Promise<unknown[]>; resolveOptionalMcpConfig?: (list: unknown[], options: { channelId: string }) => Promise<{ rejected?: Array<{ name?: unknown; reason?: unknown }> } | undefined> };
const adapterOf = (engine: string): Adapter | null => (adapterFor as (engine: string) => Adapter | null)(engine);

const ONE_LIST: ConnectionListChoice = Object.freeze({ id: CONNECTION_LIST_ID, label: CONNECTION_LIST_LABEL, field: CONNECTION_LIST_KEY, engine: "" });

/**
 * The lists a door offers for this conversation: the one list, then the catalog of each
 * channel-scoped license this conversation may run that keeps a list of its own.
 */
export function connectionListChoices(meta: Meta | null | undefined): ConnectionListChoice[] {
  const out: ConnectionListChoice[] = [ONE_LIST];
  for (const id of ENGINE_IDS as readonly string[]) {
    const adapter = adapterOf(id);
    if (!adapter?.channelScoped || !adapter.mcpMetaKey || adapter.mcpMetaKey === CONNECTION_LIST_KEY) continue;
    if (!(engineAvailableForChannel as (meta: unknown, engine: string) => boolean)(meta || {}, id)) continue;
    out.push({ id, label: (engineLabel as (engine: string) => string)(id), field: adapter.mcpMetaKey, engine: id });
  }
  return out;
}

/**
 * The list a door's state or card data names, when this conversation offers it. A retired
 * per-harness id a stale card still carries (a harness's own name) reads as the one list.
 */
export function connectionListChoice(meta: Meta | null | undefined, id: unknown): ConnectionListChoice | null {
  const choices = connectionListChoices(meta);
  const wanted = typeof id === "string" ? id : "";
  const found = choices.find((choice) => choice.id === wanted);
  if (found) return found;
  if (!wanted) return ONE_LIST;
  const adapter = adapterOf(wanted);
  return adapter && adapter.mcpMetaKey === CONNECTION_LIST_KEY ? ONE_LIST : null;
}

/**
 * The list an id names, without asking whether this conversation offers it (a key is a key either
 * way): a channel-scoped license's own list, else the one list.
 */
export function connectionListById(id: unknown): ConnectionListChoice {
  const adapter = typeof id === "string" && id ? adapterOf(id) : null;
  if (adapter?.channelScoped && adapter.mcpMetaKey && adapter.mcpMetaKey !== CONNECTION_LIST_KEY) {
    return { id: adapter.id, label: (engineLabel as (engine: string) => string)(adapter.id), field: adapter.mcpMetaKey, engine: adapter.id };
  }
  return ONE_LIST;
}

/** The one list's own choice (the default of every door). */
export function oneConnectionList(): ConnectionListChoice {
  return ONE_LIST;
}

/** How a row of `choice` is told apart from the others: what a door toggles by. */
export function selectionKeyFor(choice: ConnectionListChoice, entry: unknown): string {
  if (!choice.engine) return connectionKey(entry);
  const value = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
  return value.kind && value.id ? `${String(value.kind)}:${String(value.id)}` : "";
}

export interface SelectionRow extends ConnectionRow {}

/**
 * The rows of `choice` for this conversation: `direct` from the conversation's own record,
 * `inherited` from the organization's grants. `catalog: false` lists only what is stored (a card
 * posted where others can read it must not publish the gateway's catalog).
 */
export async function connectionListRows(meta: Meta, choice: ConnectionListChoice, { organization = {}, catalog = true, channelId = "" }: { organization?: Meta; catalog?: boolean; channelId?: string } = {}, deps: CatalogDeps = {}): Promise<SelectionRow[]> {
  const direct = Array.isArray(meta?.[choice.field]) ? meta[choice.field] as unknown[] : [];
  const inherited = Array.isArray(organization?.[choice.field]) ? organization[choice.field] as unknown[] : [];
  if (!choice.engine) return connectionRows({ direct, inherited, catalog }, deps);
  return scopedRows(choice, { direct, inherited, catalog, channelId: channelId || String(meta?.channelId || "") });
}

// The catalog of a license signing in as the conversation's own account, as before: its own keys,
// its own selections, nothing shared with the one list.
async function scopedRows(choice: ConnectionListChoice, { direct, inherited, catalog, channelId }: { direct: unknown[]; inherited: unknown[]; catalog: boolean; channelId: string }): Promise<SelectionRow[]> {
  const adapter = requireAdapter(choice.engine) as Adapter;
  const available = catalog ? ((await adapter.discoverMcps({ channelId })) || []) : [];
  const keyOf = (entry: unknown) => selectionKeyFor(choice, entry);
  const directKeys = new Map(direct.map((entry) => [keyOf(entry), entry]));
  const inheritedKeys = new Set(inherited.map(keyOf));
  const availableKeys = new Set(available.map(keyOf));
  const rows = new Map<string, SelectionRow>();
  for (const raw of [...available, ...direct, ...inherited]) {
    const key = keyOf(raw);
    if (!key || rows.has(key)) continue;
    const source = raw as Record<string, unknown>;
    const listed = availableKeys.has(key);
    const selection = listed ? (persistedSelectionForEngine as (engine: string, entry: unknown) => ConnectionEntry | null)(choice.engine, source) : null;
    const reason = listed ? (selection ? "" : String(source.admissionReason || "has no usable transport definition")) : "is no longer available in the host catalog";
    rows.set(key, {
      key, name: String(source.name || source.id || key), description: String(source.description || source.target || source.kind || ""),
      connected: source.connected !== false, selectable: Boolean(selection), admissionReason: reason, selection,
      harnesses: [], note: "",
      direct: directKeys.has(key), inherited: inheritedKeys.has(key), active: directKeys.has(key) || inheritedKeys.has(key),
      source: (directKeys.get(key) as ConnectionEntry | undefined) || selection || (source as ConnectionEntry),
    });
  }
  return [...rows.values()].sort((a, b) => Number(b.direct) - Number(a.direct) || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
}

/** The list after turning the row `key` on (with what selecting it stores) or off. */
export function listAfterToggle(current: unknown, choice: ConnectionListChoice, key: string, { activate = false, selection = null }: { activate?: boolean; selection?: unknown } = {}): ConnectionEntry[] {
  const list = (Array.isArray(current) ? current : []) as ConnectionEntry[];
  const kept = list.filter((entry) => selectionKeyFor(choice, entry) !== key);
  return activate && selection ? [...kept, selection as ConnectionEntry] : kept;
}

/**
 * What selecting the row `key` stores, re-read from the live catalog now (never from card data).
 * Throws with the row's reason when nothing would open it.
 */
export async function selectionForKey(meta: Meta, choice: ConnectionListChoice, key: string, deps: CatalogDeps = {}): Promise<ConnectionEntry> {
  const rows = await connectionListRows(meta, choice, { catalog: true }, deps);
  const row = rows.find((item) => item.key === key);
  if (!row?.selection) throw Object.assign(new Error(`${row?.name || "That connection"} is no longer available to select: ${row?.admissionReason || "it is not in the host catalog"}.`), { code: "mcp_selection_unavailable" });
  return row.selection;
}

/** The names a person reads for a list's entries. */
export function selectedNames(list: unknown): string[] {
  return (Array.isArray(list) ? list : []).map(connectionName).filter(Boolean);
}

/**
 * Refuse a write that ADDS an entry no harness would open. Entries already stored are left alone
 * (a run re-checks every entry and reports what it cannot open), so an unrelated save never
 * destroys a stored selection. `harnesses` defaults to every harness; a channel-scoped list asks
 * only its own license, exactly as before.
 */
// Every descriptor field an entry carries, in a fixed order (key order in a stored record is not
// meaningful): an entry is "already stored" only when each of these is unchanged, so adding a
// harness descriptor to a stored entry is a new selection and is checked like one.
const storedShape = (entry: unknown): string => {
  const value = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
  const match = (value.match && typeof value.match === "object" ? value.match : {}) as Record<string, unknown>;
  return JSON.stringify([value.name, value.namespace, match.serverName, match.serverUrl, value.id, value.kind, value.serverName, value.toolPrefix]);
};

/** Do two entries carry the same descriptors (the same connection, picked from the same catalogs)? */
export function sameStoredSelection(a: unknown, b: unknown): boolean {
  return storedShape(a) === storedShape(b);
}

/**
 * The stored entry after the connection is selected again: what it stored, plus every descriptor
 * selecting it stores now (a stored part is never taken away by a re-selection). The same entry
 * when the re-selection adds nothing.
 */
export function reselectedEntry(stored: unknown, selection: unknown): ConnectionEntry {
  return (unionConnectionLists([stored], [selection])[0] || selection) as ConnectionEntry;
}

export async function assertNewConnectionSelections(choice: ConnectionListChoice, selections: unknown, previous: unknown = [], { channelId = "", harnesses }: { channelId?: string; harnesses?: readonly string[] } = {}): Promise<void> {
  const before = new Set((Array.isArray(previous) ? previous : []).map(storedShape));
  const added = (Array.isArray(selections) ? selections : []).filter((entry) => !before.has(storedShape(entry)));
  if (!added.length) return;
  if (choice.engine) {
    const adapter = requireAdapter(choice.engine) as Adapter;
    if (typeof adapter.resolveOptionalMcpConfig !== "function") return;
    const { rejected = [] } = (await adapter.resolveOptionalMcpConfig(added, { channelId })) || {};
    if (rejected.length) throw Object.assign(new Error(rejected.map((entry) => `${String(entry.name || "")}: ${String(entry.reason || "")}`).join("; ")), { code: "mcp_selection_unavailable" });
    return;
  }
  const asked = harnesses ? [...harnesses] : catalogHarnesses();
  const refused = new Map<string, string>();
  const served = new Set<string>();
  for (const harness of asked) {
    const unavailable = await unavailableConnections(harness, added, { withDropped: true });
    const out = new Map(unavailable.map((item) => [item.key, item.reason]));
    for (const entry of added) {
      const key = connectionKey(entry);
      if (!key) continue;
      if (out.has(key)) { if (!refused.has(key)) refused.set(key, `${connectionName(entry)}: ${out.get(key)}`); }
      else served.add(key);
    }
  }
  const nowhere = unionConnectionLists(added).map(connectionKey).filter((key) => key && !served.has(key));
  const unkeyed = added.some((entry) => !connectionKey(entry));
  if (unkeyed) throw Object.assign(new Error("A selected connection is not a catalog entry."), { code: "mcp_selection_unavailable" });
  if (nowhere.length) throw Object.assign(new Error(nowhere.map((key) => refused.get(key) || key).join("; ")), { code: "mcp_selection_unavailable" });
}
