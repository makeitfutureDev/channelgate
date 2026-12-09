// Which of a conversation's selected catalog connections a harness can serve — the one place the
// rest of the gateway asks.
//
// A conversation holds ONE list of selected connections (config/connection-list.ts). Whether the
// harness that is about to run can open each of them is not stored anywhere: every engine adapter
// reports it through its resolver (`resolveOptionalMcpConfig` → `unavailable`, with a category
// reason: a transport it does not speak, a connection type it has no encoder for, a server its own
// configuration does not have). This module turns those reports into what each consumer shows:
//
//   - a run            → unavailableConnections() via run-engine-mcp.js: left out of that run
//                        without a message in the thread (owner decision 2026-12-09);
//   - /status          → connectionStatusLine();
//   - a settings door  → connectionCatalog() / connectionRows(): one row per connection across
//                        every harness catalog, with the per-harness availability as a note.
//
// Imports no chat system and compares no harness name: harnesses come from the license facts and
// are asked through their adapters.
import { adapterFor, requireAdapter, engineDisplayName } from "../engines/registry.js";
import { HARNESS_IDS, harnessLabel } from "../engines/license-state.js";
import { CONNECTION_LIST_KEY, connectionKey, connectionName, unionConnectionLists } from "../config/connection-list.ts";
import { getOrgAccessGrants } from "../config/settings.js";
import { getUser } from "../config/store.js";
import { effectiveMeta } from "./effective-meta.js";
import { resolveAccessGrants } from "./access-grants.js";
import { threadGrantTier, threadSettingsForRun } from "./thread-settings.js";
import { getThreadClean } from "./thread-engine.js";
import type { ConnectionEntry } from "../config/connection-list.ts";
import { persistedSelectionForEngine } from "./mcp-discovery.js";

/** One connection a harness will not open, as its adapter reports it. Names and a category reason only. */
export type UnavailableConnection = { key: string; name: string; reason: string };

type ResolverReport = { rejected?: Array<{ name?: unknown; reason?: unknown }>; unavailable?: Array<{ key?: unknown; name?: unknown; reason?: unknown }> };
type Adapter = {
  id: string;
  channelScoped?: boolean;
  resolveOptionalMcpConfig?: (list: unknown[], options: { channelId: string; connectionList?: unknown[] }) => Promise<ResolverReport | undefined>;
  discoverMcps: (options: { channelId: string }) => Promise<unknown[]>;
};
const adapterOf = (engine: string): Adapter | null => (adapterFor as (engine: string) => Adapter | null)(engine);

const clean = (value: unknown): string => String(value ?? "");

/**
 * What `engine` cannot serve of `list`, as its adapter reports it. `withDropped` adds the
 * selections the adapter refuses for a safety reason (they have their own warning on every turn,
 * so a run leaves them out here; a settings door and /status show both). `connectionList` is the
 * conversation's one list when `list` is a license's own (the channel's own Codex account keeps
 * one): the adapter then also reports what of the one list it does not open.
 */
export async function unavailableConnections(engine: string, list: unknown, { channelId = "", withDropped = false, connectionList }: { channelId?: string; withDropped?: boolean; connectionList?: unknown } = {}): Promise<UnavailableConnection[]> {
  const adapter = adapterOf(engine);
  const selected = Array.isArray(list) ? list : [];
  const oneList = Array.isArray(connectionList) ? connectionList : selected;
  if (!adapter || (!selected.length && !oneList.length) || typeof adapter.resolveOptionalMcpConfig !== "function") return [];
  const report = (await adapter.resolveOptionalMcpConfig(selected, { channelId: adapter.channelScoped ? channelId : "", connectionList: oneList })) || {};
  return normalizeUnavailable(report, withDropped);
}

function normalizeUnavailable(report: ResolverReport, withDropped: boolean): UnavailableConnection[] {
  const out = new Map<string, UnavailableConnection>();
  for (const item of Array.isArray(report.unavailable) ? report.unavailable : []) {
    const key = clean(item?.key) || `server:${clean(item?.name)}`;
    if (!out.has(key)) out.set(key, { key, name: clean(item?.name), reason: clean(item?.reason) });
  }
  if (withDropped) {
    for (const item of Array.isArray(report.rejected) ? report.rejected : []) {
      const key = `server:${clean(item?.name)}`;
      if (!out.has(key)) out.set(key, { key, name: clean(item?.name), reason: clean(item?.reason) });
    }
  }
  return [...out.values()];
}

// A name is stored text shown in a shared thread: keep it short and free of anything a chat
// surface could read as markup or a mention. A reason is an adapter's own category sentence.
// An address never reaches a thread, even when a server is (oddly) named after one.
const noAddress = (value: string): string => value.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, "(address hidden)");
const plainName = (value: unknown): string => noAddress(clean(value)).replace(/[<>`*_~|[\]()\\\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
const plainReason = (value: unknown): string => noAddress(clean(value)).replace(/[<>`\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
const MAX_NAMED = 10;

/** "linear (is not set up for Codex on this gateway); GitHub (…)": names and reasons, never a URL. */
export function describeUnavailable(items: readonly UnavailableConnection[]): string {
  const named = items.slice(0, MAX_NAMED).map((item) => {
    const reason = plainReason(item.reason);
    return `${plainName(item.name) || "(unnamed)"}${reason ? ` (${reason})` : ""}`;
  });
  const more = items.length - named.length;
  return `${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

/**
 * The line /status adds for the harness a session runs on: which selected connections it cannot
 * open, or "" when it opens them all (or nothing is selected). Never throws — a status report must
 * not be the thing that fails.
 */
export async function connectionStatusLine(engine: string, list: unknown, { channelId = "", connectionList }: { channelId?: string; connectionList?: unknown } = {}): Promise<string> {
  try {
    const unavailable = await unavailableConnections(engine, list, { channelId, withDropped: true, connectionList });
    if (!unavailable.length) return "";
    return `Connections ${(engineDisplayName as (engine: string) => string)(engine)} cannot open here: ${describeUnavailable(unavailable)}.`;
  } catch {
    return "";
  }
}

export interface ConversationConnectionsOptions {
  organization?: Record<string, unknown>;
  /** The conversation and the session asked about: the session's own connection additions count. */
  slug?: string;
  threadKey?: string;
  /** The person asking, whose own grants a turn of theirs adds. */
  authorId?: string;
  loadUser?: (authorId: string) => Promise<Record<string, unknown> | null>;
  loadThreadTier?: (slug: string, threadKey: string) => Record<string, unknown>;
  loadThreadLean?: (slug: string, threadKey: string) => Promise<boolean>;
}

const defaultThreadTier = (slug: string, threadKey: string): Record<string, unknown> =>
  (threadGrantTier as unknown as (settings: unknown) => Record<string, unknown>)((threadSettingsForRun as (slug: string, threadKey: string) => unknown)(slug, threadKey));

/**
 * The /status line for a conversation: which of its selected connections `engine` cannot open,
 * resolved the way a turn resolves them (access-grants.js): the organization's, the
 * conversation's, the session's own additions (given `slug` and `threadKey`) and the asking
 * person's own (given `authorId`). Without a session or a person it covers the organization's and
 * the conversation's selections only (Slack's channel-level /status). "" when it opens them all,
 * and in Lean mode, where a turn opens no connection at all.
 */
export async function conversationConnectionsLine(meta: Record<string, unknown> | null | undefined, engine: string, options: ConversationConnectionsOptions = {}): Promise<string> {
  try {
    const { organization, slug = "", threadKey = "", authorId = "" } = options;
    const own = (effectiveMeta as (meta: unknown) => Record<string, unknown>)(meta || {});
    if (own.cleanMode) return "";
    const inSession = Boolean(slug && threadKey);
    if (inSession && await (options.loadThreadLean || (getThreadClean as (slug: string, threadKey: string) => Promise<boolean>))(slug, threadKey)) return "";
    const org = organization || (getOrgAccessGrants as () => Record<string, unknown>)();
    let thread: Record<string, unknown> = {};
    // A session whose own settings cannot be read runs nothing (thread-settings.js); /status still
    // answers, for what the conversation itself selected.
    if (inSession) { try { thread = (options.loadThreadTier || defaultThreadTier)(slug, threadKey) || {}; } catch { thread = {}; } }
    const user = authorId ? ((await (options.loadUser || (getUser as (id: string) => Promise<Record<string, unknown> | null>))(authorId)) || {}) : {};
    const grants = (resolveAccessGrants as (tiers: Record<string, unknown>) => Record<string, unknown[]>)({ organization: org, channel: own, thread, user });
    const field = adapterOf(engine) ? (requireAdapter(engine) as { mcpMetaKey?: string }).mcpMetaKey || CONNECTION_LIST_KEY : CONNECTION_LIST_KEY;
    const oneList = grants[CONNECTION_LIST_KEY] || [];
    return await connectionStatusLine(engine, grants[field] || [], { channelId: String(own.channelId || ""), connectionList: oneList });
  } catch {
    return "";
  }
}

// ── The settings doors ───────────────────────────────────────────────────────────────────────

export type HarnessAvailability = { harness: string; label: string; available: boolean; reason: string };
export interface CatalogConnection {
  /** The connection's identity (connectionKey): what a door toggles by. */
  key: string;
  name: string;
  description: string;
  connected: boolean;
  /** Some harness catalog offers it right now, so it can be newly selected. */
  selectable: boolean;
  /** Why it cannot be newly selected ("" when it can). */
  admissionReason: string;
  /** What selecting it stores: the descriptor of every harness catalog that lists it. */
  selection: ConnectionEntry | null;
  harnesses: HarnessAvailability[];
  /** The per-harness availability in words ("" when every harness serves it). */
  note: string;
}
export interface ConnectionRow extends CatalogConnection {
  direct: boolean;
  inherited: boolean;
  active: boolean;
  /** The entry a door stores or round-trips for this row. */
  source: ConnectionEntry | null;
}

type Discover = (harness: string, options: { channelId: string }) => Promise<unknown[]>;
type Ask = (harness: string, list: unknown[]) => Promise<UnavailableConnection[]>;
export interface CatalogDeps {
  /** The harnesses whose catalogs make up the one list (default: every harness with a license of its own name). */
  harnesses?: readonly string[];
  discover?: Discover;
  ask?: Ask;
}

/** The harnesses whose catalogs make up the one list: each harness with a license of its own name. */
export const catalogHarnesses = (): string[] => (HARNESS_IDS as readonly string[]).filter((id) => Boolean(adapterOf(id)));
const defaultHarnesses = catalogHarnesses;
const defaultDiscover: Discover = async (harness) => requireAdapter(harness).discoverMcps({ channelId: "" });
const defaultAsk: Ask = (harness, list) => unavailableConnections(harness, list, { withDropped: true });

function noteOf(harnesses: readonly HarnessAvailability[]): string {
  const missing = harnesses.filter((item) => !item.available);
  if (!missing.length) return "";
  return missing.map((item) => `Not available on ${item.label}${item.reason ? `: ${plainReason(item.reason)}` : ""}`).join(" · ");
}

const GONE = "is no longer available in the host catalog";
const NO_TRANSPORT = "has no usable transport definition";

/**
 * Every connection a conversation can select, as ONE list: the union of the harness catalogs by
 * connection, each row with what selecting it stores and which harness serves it. `selected` are
 * the entries already stored (a conversation's own and the ones it inherits); a stored entry the
 * catalogs no longer list keeps a row, so it stays removable, and a stored entry's availability is
 * reported for what is STORED (an entry selected before a second harness listed it says so).
 *
 * What selecting a row stores is the descriptor of every harness catalog that lists it AND whose
 * harness would open it: a harness that refuses its own descriptor (a server it can only launch
 * with host credentials, say) contributes nothing, so a selection never carries a part that would
 * be dropped with a warning on every turn. A row no harness would open is not selectable, with
 * the first refusal as its reason.
 */
export async function connectionCatalog({ selected = [] }: { selected?: unknown[] } = {}, deps: CatalogDeps = {}): Promise<CatalogConnection[]> {
  const harnesses = [...(deps.harnesses || defaultHarnesses())];
  const discover = deps.discover || defaultDiscover;
  const ask = deps.ask || defaultAsk;
  type Draft = { key: string; name: string; description: string; connected: boolean; parts: Map<string, ConnectionEntry>; reason: string };
  const rows = new Map<string, Draft>();
  for (const harness of harnesses) {
    let entries: unknown[] = [];
    try { entries = (await discover(harness, { channelId: "" })) || []; } catch { entries = []; }
    for (const raw of Array.isArray(entries) ? entries : []) {
      const entry = raw as Record<string, unknown>;
      const persisted = (persistedSelectionForEngine as (engine: string, entry: unknown) => ConnectionEntry | null)(harness, entry);
      const key = connectionKey(persisted || entry);
      if (!key) continue;
      const row = rows.get(key) || { key, name: connectionName(entry) || key, description: "", connected: false, parts: new Map(), reason: "" };
      if (persisted) row.parts.set(harness, persisted);
      else if (!row.reason) row.reason = clean(entry.admissionReason) || NO_TRANSPORT;
      row.connected = row.connected || entry.connected !== false;
      if (!row.description) row.description = clean(entry.description || entry.target || entry.kind);
      rows.set(key, row);
    }
  }
  const stored = new Map<string, ConnectionEntry>();
  for (const entry of unionConnectionLists(selected)) {
    const key = connectionKey(entry);
    if (!key || typeof entry !== "object") continue;
    stored.set(key, entry);
    if (!rows.has(key)) rows.set(key, { key, name: connectionName(entry) || key, description: "", connected: false, parts: new Map(), reason: GONE });
  }
  // Each harness is asked twice: about what selecting a row would store (every part offered), and
  // about what is stored now. Names and category reasons only come back.
  const candidates = new Map<string, ConnectionEntry>();
  for (const row of rows.values()) {
    const all = unionConnectionLists(...[...row.parts.values()].map((part) => [part]))[0];
    if (all) candidates.set(row.key, all);
  }
  const refusalsOf = async (list: ConnectionEntry[]): Promise<Map<string, Map<string, string>>> => {
    const out = new Map<string, Map<string, string>>();
    for (const harness of harnesses) {
      let unavailable: UnavailableConnection[] = [];
      try { unavailable = list.length ? await ask(harness, list) : []; } catch { unavailable = []; }
      out.set(harness, new Map(unavailable.map((item) => [item.key, item.reason])));
    }
    return out;
  };
  const candidateRefusals = await refusalsOf([...candidates.values()]);
  const storedRefusals = await refusalsOf([...stored.values()]);
  return [...rows.values()].map((row) => {
    const offered = [...row.parts.entries()].filter(([harness]) => !candidateRefusals.get(harness)?.has(row.key));
    const selection = offered.length ? unionConnectionLists(...offered.map(([, part]) => [part]))[0] || null : null;
    const firstRefusal = harnesses.map((harness) => candidateRefusals.get(harness)?.get(row.key)).find(Boolean) || "";
    const entry = stored.get(row.key);
    const availability = harnesses.map((harness) => {
      // A stored entry is reported for what is stored; an unselected row for what selecting stores.
      const reason = entry ? storedRefusals.get(harness)?.get(row.key) : selection ? candidateRefusals.get(harness)?.get(row.key) : row.reason || firstRefusal || GONE;
      return { harness, label: (harnessLabel as (id: string) => string)(harness), available: Boolean(entry || selection) && reason === undefined, reason: reason || "" };
    });
    return {
      key: row.key, name: row.name, description: row.description, connected: row.connected,
      selectable: Boolean(selection), admissionReason: selection ? "" : firstRefusal || row.reason || GONE,
      selection, harnesses: availability, note: noteOf(availability),
    };
  });
}

/**
 * The rows a settings door lists: the catalog above, each marked with whether the conversation
 * selected it itself (`direct`) or inherits it (`inherited`), sorted with the selected ones first.
 * `catalog: false` lists only what is stored (a shared card must not publish the gateway's catalog).
 */
export async function connectionRows({ direct = [], inherited = [], catalog = true }: { direct?: unknown[]; inherited?: unknown[]; catalog?: boolean } = {}, deps: CatalogDeps = {}): Promise<ConnectionRow[]> {
  const directKeys = new Map(unionConnectionLists(direct).map((entry) => [connectionKey(entry), entry]));
  const inheritedKeys = new Map(unionConnectionLists(inherited).map((entry) => [connectionKey(entry), entry]));
  const all = await connectionCatalog({ selected: [...unionConnectionLists(direct), ...unionConnectionLists(inherited)] },
    catalog ? deps : { ...deps, discover: async () => [] });
  return all.map((row) => ({
    ...row,
    direct: directKeys.has(row.key),
    inherited: inheritedKeys.has(row.key),
    active: directKeys.has(row.key) || inheritedKeys.has(row.key),
    source: directKeys.get(row.key) || row.selection || inheritedKeys.get(row.key) || null,
  })).sort((a, b) => Number(b.direct) - Number(a.direct) || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
}
