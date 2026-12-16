// Settings → Connections: the person's own application accounts (Composio), which only their runs
// use, in every conversation. Served at settings/connections; settings/connections/new opens the
// catalog of every application, and an authorization page sends the person back to
// settings/connections (both arrive as `boot.sub`).
//
// - Overview: the applications the person has accounts on ("Connected"), and in SDK mode the
//   whole catalog ("All apps"), searched and paged 24 at a time by the provider's cursor. A
//   newer list or catalog request supersedes an older one, and a search waits for a pause in
//   typing.
// - An application's page: its accounts, deleting a verified private one after a confirmation,
//   and in SDK mode a new account by alias, which answers with a link to the provider's
//   authorization page (https://connect.composio.dev only), opened in a new tab.
// - With a personal token (not SDK mode) the token itself is set here too: write-only, listed by
//   its last four characters.
// - Logos load from the provider's CDN only (the page's img-src); a logo that fails shows the
//   application's initials.
// - A session refused on any of these routes ends the section: nothing of the person's accounts
//   stays on screen.
import type { ConnectionAccount, ConnectionApp, ConnectionApps, ConnectionInventory, CreatedConnection, RenamedConnection, SettledReconnects } from "../../contracts/connections.ts";
import { ApiError } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { SESSION_ENDED } from "../chrome.ts";
import { button, card, copy, drafted, field, form, input, isRecord, list, row, type Section, type SectionView, type SettingsPage, text, value } from "./parts.ts";
import { attentionBadge, refreshSettingsAttention } from "../../views/settings-attention.ts";

import { directConnectionsActions, directConnectionsView, initialDirectConnections, loadDirectConnections, stopDirectConnections, watchDirectConnections, type DirectConnectionsState } from "./direct-connections.ts";

export const PAGE_SIZE = 24;
// How long a search waits for a pause in typing before asking the catalog.
const SEARCH_DELAY_MS = 250;
const LOAD_FAILED = "Connections could not be loaded. Please try again.";
const INVALID_LINK = "The connection service returned an invalid authorization link.";
const UNUSABLE = new Set(["unconfigured", "error", "unavailable"]);

export interface ConnectionsState {
  direct: DirectConnectionsState;
  // The person's accounts (null until loaded).
  inventory: ConnectionInventory | null;
  loading: boolean;
  // Why the accounts could not be loaded ("" when they could).
  failed: string;
  // A connections route refused the session: the section shows nothing more.
  ended: boolean;
  // "lapsed": only the applications with an account that needs a new sign-in.
  tab: "connected" | "lapsed" | "all";
  // What is typed into the search field, as typed.
  search: string;
  page: number;
  // The provider's cursor of each catalog page seen so far (the first is null).
  cursors: (string | null)[];
  apps: ConnectionApp[];
  nextCursor: string | null;
  appsLoading: boolean;
  appsFailed: string;
  pageLoaded: boolean;
  // The application whose accounts are shown, or null for the overview.
  detail: ConnectionApp | null;
  // The application a new account is being connected to, and the answer's authorization link.
  connecting: ConnectionApp | null;
  authorize: { href: string; name: string; replaces?: boolean } | null;
  connectError: string;
  // The account whose deletion is being confirmed ("" for none).
  confirming: string;
  deleteError: string;
  // The account whose new sign-in could not be started, and why ("" for none).
  reconnectFailed: string;
  reconnectError: string;
  // The account whose alias is being changed ("" for none), and why a change was refused.
  renaming: string;
  renameError: string;
  // The alias last sent for it, so a refused change keeps what the person typed.
  renameDraft: string;
  // What the last load did about reconnected accounts ("" for nothing to say).
  reconnectNotice: string;
  // A change is being sent: every control of the section is locked.
  posting: boolean;
  // Logos that failed to load, shown as initials.
  brokenLogos: readonly string[];
}

export function initialConnections(connectionsNew: boolean): ConnectionsState {
  return {
    direct: initialDirectConnections(), inventory: null, loading: false, failed: "", ended: false, tab: connectionsNew ? "all" : "connected", search: "",
    page: 0, cursors: [null], apps: [], nextCursor: null, appsLoading: false, appsFailed: "", pageLoaded: false,
    detail: null, connecting: null, authorize: null, connectError: "", confirming: "", deleteError: "",
    reconnectFailed: "", reconnectError: "", renaming: "", renameError: "", renameDraft: "", reconnectNotice: "", posting: false, brokenLogos: [],
  };
}

// The newest list and catalog requests; an answer to an older one is dropped. One Settings page per
// tab, so these live with the module.
let listGeneration = 0, catalogGeneration = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let current: SettingsPage | null = null;
let watchingLogos = false;

// Drop every answer still on its way (the page ended).
export function stopConnections(): void {
  stopDirectConnections();
  listGeneration++;
  catalogGeneration++;
  clearTimeout(searchTimer);
}

const state = (page: SettingsPage) => page.state().connections;
const set = (page: SettingsPage, fields: Partial<ConnectionsState> | ((state: ConnectionsState) => Partial<ConnectionsState>)) =>
  page.set(s => ({ connections: { ...s.connections, ...(typeof fields === "function" ? fields(s.connections) : fields) } }));
const resetPages = (): Partial<ConnectionsState> => ({ page: 0, cursors: [null], apps: [], nextCursor: null, pageLoaded: false });

// ---------------------------------------------------------------------------------------------
// Values.

// Display names the provider's slugs do not spell out; any other slug is title-cased.
const NAMES: Readonly<Record<string, string>> = {
  gmail: "Gmail", googlecalendar: "Google Calendar", googlesheets: "Google Sheets", googledrive: "Google Drive", googledocs: "Google Docs",
  hubspot: "HubSpot", linkedin: "LinkedIn", onedrive: "OneDrive", clickup: "ClickUp", sharepoint: "SharePoint", airtable: "Airtable", outlook: "Outlook", make: "Make",
};
export const appName = (slug: string): string => (Object.hasOwn(NAMES, slug) ? NAMES[slug]
  : String(slug || "Application").replace(/[_-]+/g, " ").replace(/\b\w/g, letter => letter.toUpperCase()));
const nameOf = (app: ConnectionApp) => text(app.name) || appName(app.slug);
const initials = (name: string) => name.split(/\s+/).map(word => word[0] ?? "").join("").slice(0, 2).toUpperCase();

const LOGO_PATH = /^\/[a-zA-Z0-9_./-]+$/;
const dotted = (path: string) => path.split("/").some(part => part === ".." || part === ".");

// An application's logo on the provider's CDN, or null. A logo the catalog names is used only when
// it is exactly an https URL of logos.composio.dev or assets.composio.dev with a plain path; else
// the canonical logo of a well-formed slug.
export function logoUrl(app: ConnectionApp): string | null {
  const logo = app.logo;
  if (typeof logo === "string" && logo.length <= 2048 && /^https:\/\/(logos|assets)\.composio\.dev\/[a-zA-Z0-9_./-]+$/.test(logo) && !dotted(logo)) {
    try {
      const url = new URL(logo);
      if (url.protocol === "https:" && ["logos.composio.dev", "assets.composio.dev"].includes(url.hostname) && !url.port && !url.username && !url.password
        && !url.search && !url.hash && LOGO_PATH.test(url.pathname) && !dotted(url.pathname)) return url.href;
    } catch { /* the canonical logo below */ }
  }
  return typeof app.slug === "string" && /^[a-z0-9_][a-z0-9_-]{0,99}$/.test(app.slug) ? `https://logos.composio.dev/api/${app.slug}` : null;
}

// The provider's authorization link, only on its own host.
function authorizationLink(value: unknown): string {
  let url: URL;
  try { url = new URL(String(value)); } catch { throw new Error(INVALID_LINK); }
  if (url.protocol !== "https:" || url.hostname !== "connect.composio.dev" || url.port || url.username || url.password) throw new Error(INVALID_LINK);
  return url.href;
}

function readInventory(answer: unknown): ConnectionInventory {
  if (!isRecord(answer)) throw new TypeError("The connections are not an object");
  const policy = isRecord(answer.policy) ? answer.policy : null;
  return {
    mode: text(answer.mode), state: text(answer.state), message: text(answer.message),
    accounts: list<ConnectionAccount>(answer.accounts).filter(account => typeof account.app === "string"),
    canAdd: answer.canAdd === true,
    reconnectPending: answer.reconnectPending === true,
    ...(policy ? { policy: { multiAccount: policy.multiAccount !== false, maxAccountsPerToolkit: Number(policy.maxAccountsPerToolkit) || 0 } } : {}),
  };
}

const ended = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.status === 403);
// Why a connections request failed: the server's words when it gave any, else `fallback`.
function reason(error: unknown, fallback = LOAD_FAILED): string {
  if (error instanceof ApiError) return isRecord(error.body) && typeof error.body.error === "string" && error.body.error ? error.body.error : fallback;
  return error instanceof Error && error.message === INVALID_LINK ? INVALID_LINK : fallback;
}

function end(page: SettingsPage): void {
  stopConnections();
  set(page, { ...initialConnections(false), ended: true });
}

const accountsOf = (s: ConnectionsState, slug: string) => (s.inventory?.accounts ?? []).filter(account => account.app === slug);

// The applications the person has accounts on, matching the search, by name; under the "lapsed"
// filter only those with an account that needs a new sign-in.
function connectedApps(s: ConnectionsState): ConnectionApp[] {
  const query = s.search.trim().toLowerCase();
  const slugs = [...new Set((s.inventory?.accounts ?? []).filter(account => s.tab !== "lapsed" || account.canReconnect === true).map(account => account.app))];
  return slugs.map(slug => ({ slug, name: appName(slug) }))
    .filter(app => `${app.name} ${app.slug}`.toLowerCase().includes(query))
    .sort((left, right) => left.name.localeCompare(right.name));
}

// ---------------------------------------------------------------------------------------------
// Requests.

async function load(page: SettingsPage, returnTo: ConnectionApp | null = null): Promise<void> {
  if (state(page).ended || state(page).posting) return;
  const generation = ++listGeneration;
  catalogGeneration++;
  clearTimeout(searchTimer);
  set(page, { inventory: null, loading: true, failed: "", detail: null, connecting: null, authorize: null, connectError: "", confirming: "", deleteError: "", reconnectFailed: "", reconnectError: "", reconnectNotice: "", appsLoading: false, appsFailed: "", ...resetPages() });
  let inventory: ConnectionInventory;
  try {
    inventory = readInventory(await page.api.get("/api/connections"));
  } catch (error) {
    if (generation !== listGeneration) return;
    if (ended(error)) { end(page); return; }
    set(page, { loading: false, failed: reason(error) });
    return;
  }
  if (generation !== listGeneration) return;
  // A reconnected account whose new sign-in is active takes its lapsed account's place now: the
  // server swaps them, and the list is read again so it shows one account, not two.
  let reconnectNotice = "";
  if (inventory.reconnectPending) {
    try {
      const settled = await page.api.post<SettledReconnects>("/api/connections/reconnects", {});
      const replaced = isRecord(settled) ? Number(settled.replaced) || 0 : 0;
      reconnectNotice = [replaced ? `Reconnected. The new sign-in replaced ${replaced === 1 ? "the expired connection" : `${replaced} expired connections`}.` : "",
        isRecord(settled) ? text(settled.notice) : ""].filter(Boolean).join(" ");
      if (generation !== listGeneration) return;
      inventory = readInventory(await page.api.get("/api/connections"));
    } catch (error) {
      if (generation !== listGeneration) return;
      if (ended(error)) { end(page); return; }
      reconnectNotice = reason(error, "The reconnected account could not be put in place yet. Refresh to try again.");
    }
    if (generation !== listGeneration) return;
  }
  const usable = !UNUSABLE.has(inventory.state);
  // A filter with nothing left to show (the last expired account was reconnected) gives way to the list.
  set(page, s => ({ inventory, reconnectNotice, loading: false, detail: returnTo && usable ? returnTo : null,
    tab: inventory.mode !== "sdk" || (s.tab === "lapsed" && !lapsedCount(inventory)) ? "connected" : s.tab }));
  // The server kept this fresh list's count: the Settings badges follow it now.
  refreshSettingsAttention();
  if (usable && !returnTo && state(page).tab === "all") await loadApps(page, 0);
}

async function loadApps(page: SettingsPage, target: number): Promise<void> {
  const s = state(page);
  if (s.ended || s.posting || s.detail || s.tab !== "all") return;
  const generation = ++catalogGeneration;
  const cursor = s.cursors[target] ?? null;
  const query = s.search.trim();
  set(page, { page: target, pageLoaded: false, appsLoading: true, appsFailed: "", apps: [], nextCursor: null });
  let answer: ConnectionApps;
  try {
    answer = await page.api.get<ConnectionApps>(`/api/connections/apps?query=${encodeURIComponent(query)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
  } catch (error) {
    if (generation !== catalogGeneration) return;
    if (ended(error)) { end(page); return; }
    set(page, { appsLoading: false, appsFailed: reason(error) });
    return;
  }
  if (generation !== catalogGeneration) return;
  const apps: ConnectionApp[] = [];
  const seen = new Set<string>();
  for (const app of list<ConnectionApp>(isRecord(answer) ? answer.apps : null)) {
    if (typeof app.slug !== "string" || seen.has(app.slug) || apps.length >= PAGE_SIZE) continue;
    apps.push(app);
    seen.add(app.slug);
  }
  set(page, current => {
    const offered = isRecord(answer) && typeof answer.nextCursor === "string" ? answer.nextCursor : null;
    // A cursor seen before would page in a circle: the catalog ends there.
    const nextCursor = offered && offered !== cursor && !current.cursors.slice(0, target + 1).includes(offered) ? offered : null;
    const cursors = current.cursors.slice(0, target + 1);
    if (nextCursor) cursors.push(nextCursor);
    return { apps, nextCursor, cursors, pageLoaded: true, appsLoading: false };
  });
}

// Leave the catalog's pending work behind (a new view of it is about to be shown).
function settleCatalog(page: SettingsPage): void {
  catalogGeneration++;
  clearTimeout(searchTimer);
  set(page, { appsLoading: false, appsFailed: "" });
}

function overview(page: SettingsPage, fields: Partial<ConnectionsState> = {}): Promise<void> | undefined {
  const s = state(page);
  if (s.posting || s.ended) return undefined;
  settleCatalog(page);
  set(page, { detail: null, connecting: null, authorize: null, connectError: "", confirming: "", deleteError: "", renaming: "", renameError: "", ...fields });
  const next = state(page);
  if (next.inventory && !UNUSABLE.has(next.inventory.state) && next.tab === "all" && !next.pageLoaded) return loadApps(page, next.page);
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Views.

/** A grid card's icon: `image` when there is one, else the initials of `name`. */
export function cardIcon(name: string, image: Child = null): HTMLElement {
  return h("span", { class: "connection-app-icon", aria: { hidden: true } }, image ?? initials(name));
}

/** An application's logo (or its initials when there is none or it failed to load). */
export function appIcon(app: ConnectionApp, name: string, broken: readonly string[]): HTMLElement {
  const source = logoUrl(app);
  return cardIcon(name, source && !broken.includes(source)
    ? h("img", { class: "connection-app-logo", attrs: { src: source, alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer" }, aria: { hidden: true } })
    : null);
}

/** What a grid card shows beside its icon: its name and the lines under it (an application's, a skill's). */
export function cardText(name: Child, status: Child, ...more: Child[]): HTMLElement {
  return h("span", { class: "connection-app-text" }, h("span", { class: "connection-app-name" }, name), h("span", { class: "connection-app-status" }, status), more);
}

/** The views above a grid of cards ("Connected (N)" / "All apps"): one button per view, the shown one pressed. */
export function viewTabs(label: string, tabs: readonly (readonly [id: string, text: string, attention?: number] | null)[], current: string, action: string, busy: boolean): HTMLElement {
  return h("div", { class: "connections-tabs", aria: { label } },
    tabs.map(tab => (tab ? h("button", { attrs: { type: "button", disabled: busy }, aria: { pressed: current === tab[0] }, dataset: { action, tab: tab[0] } }, tab[1], attentionBadge(tab[2] ?? 0)) : null)));
}

/** A connections card's heading row: its title, what it is about and its buttons. */
export function heading(title: Child, copy: string, actions: Child[], className = ""): HTMLElement {
  return h("div", { class: ["settings-row", className] },
    h("div", { class: "settings-row-text" }, h("h2", null, title), h("p", { class: "settings-copy" }, copy)),
    actions.length ? h("div", { class: "settings-row-actions" }, actions) : null);
}

/** One application as a card of the grid: its logo, its name and how its accounts stand. A click runs `action` with the app's slug. */
export function appCard(app: ConnectionApp, accounts: readonly ConnectionAccount[], { action, broken, busy }: { action: string; broken: readonly string[]; busy: boolean }): HTMLElement {
  const name = nameOf(app);
  const active = accounts.filter(account => String(account.status).toUpperCase() === "ACTIVE").length;
  const lapsed = accounts.filter(account => account.canReconnect === true).length;
  return h("button", { class: "connection-app-card", attrs: { type: "button", disabled: busy }, aria: { label: `View ${name} connections` }, dataset: { action, slug: app.slug, key: `app:${app.slug}` } },
    appIcon(app, name, broken),
    cardText(name, accounts.length ? `${accounts.length} ${accounts.length === 1 ? "account" : "accounts"} · ${active} active${lapsed ? ` · ${lapsed} ${lapsed === 1 ? "needs" : "need"} a new sign-in` : ""}` : "Not connected"));
}

function catalogView(s: ConnectionsState, inventory: ConnectionInventory, busy: boolean): Child[] {
  const connected = connectedApps(s);
  const all = s.tab === "all";
  const page = all ? s.page : Math.min(s.page, Math.max(0, Math.ceil(connected.length / PAGE_SIZE) - 1));
  const visible = all ? s.apps : connected.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const sdk = inventory.mode === "sdk";
  const connectedCount = new Set(inventory.accounts.map(account => account.app)).size;
  const lapsedApps = new Set(inventory.accounts.filter(account => account.canReconnect === true).map(account => account.app)).size;
  const toolbar = h("div", { class: "connections-toolbar" },
    viewTabs("Application views", [["connected", `Connected (${connectedCount})`],
      lapsedApps || s.tab === "lapsed" ? ["lapsed", `Reconnect required (${lapsedApps})`] : null, sdk ? ["all", "All apps"] : null], s.tab, "connections-tab", busy),
    h("input", { class: "settings-input connections-search", attrs: { type: "search", placeholder: "Search applications", value: s.search, maxlength: 120, autocomplete: "off", disabled: busy },
      aria: { label: "Search applications" }, dataset: { action: "connections-search", key: `search:${s.tab}` } }));
  const status = h("p", { class: "settings-copy", attrs: { role: "status" }, aria: { live: "polite" } },
    s.appsLoading ? h("span", null, "Loading applications…") : null,
    s.appsFailed ? [h("span", { class: "settings-error" }, s.appsFailed), button("Retry applications", "connections-retry-apps", { disabled: busy })] : null);
  const cards = visible.map(app => appCard(app, accountsOf(s, app.slug), { action: "connections-open", broken: s.brokenLogos, busy }));
  const emptyText = visible.length || s.appsLoading || s.appsFailed || (all && !s.pageLoaded) ? ""
    : all && (s.page || s.nextCursor) ? "No applications on this page."
      : s.search.trim() ? "No applications match your search."
        : all ? "No applications are available." : s.tab === "lapsed" ? "No connection needs a new sign-in." : "No applications are connected to your account yet.";
  const hidden = all ? !s.page && !s.nextCursor && !s.appsLoading : connected.length <= PAGE_SIZE;
  const pager = h("div", { class: "connections-pagination", attrs: { hidden }, aria: { label: "Applications pagination" } },
    button("Previous", "connections-page", { data: { step: "-1" }, disabled: busy || s.appsLoading || page === 0 }),
    h("span", { class: "connections-page-label" }, `Page ${page + 1}`),
    button("Next", "connections-page", { data: { step: "1" }, disabled: busy || s.appsLoading || Boolean(s.appsFailed) || (all ? !s.nextCursor : (page + 1) * PAGE_SIZE >= connected.length) }));
  return [toolbar, status, h("div", { class: "connections-grid" }, cards, emptyText ? h("p", { class: "settings-empty", dataset: { key: "empty" } }, emptyText) : null), pager];
}

function overviewView(s: ConnectionsState, inventory: ConnectionInventory, base: string, connectionsNew: boolean, busy: boolean): Child[] {
  const out: Child[] = [heading("Connections", "Choose an application to view and manage your connected accounts.", [
    button("Refresh", "connections-load", { disabled: busy }),
    inventory.mode === "sdk" && inventory.canAdd && !connectionsNew ? h("a", { class: "settings-button primary", attrs: { href: `${base}/settings/connections/new` } }, "Add connection") : null,
  ])];
  if (inventory.message) out.push(h("p", { class: inventory.state === "error" ? "settings-error" : "settings-copy" }, inventory.message));
  if (s.reconnectNotice) out.push(h("p", { class: "settings-copy", attrs: { role: "status" } }, s.reconnectNotice));
  if (lapsedCount(inventory)) out.push(h("p", { class: "settings-copy" }, `${lapsedCount(inventory) === 1 ? "One connection needs" : `${lapsedCount(inventory)} connections need`} a new sign-in. Open the application and choose Reconnect.`));
  if (inventory.mode === "personal") out.push(h("p", { class: "settings-copy" }, "Your personal Composio token provides these applications. Add applications in Composio, then refresh this page. Open an app to manage its connected accounts."));
  if (inventory.state === "unconfigured") {
    if (!inventory.message) out.push(h("p", { class: "settings-copy" }, inventory.mode === "personal" ? "Add your personal Composio token below to show connected applications." : "Composio SDK is not configured. Ask an administrator to finish setup."));
    return out;
  }
  if (UNUSABLE.has(inventory.state)) return out;
  return [...out, ...catalogView(s, inventory, busy)];
}

// The provider's word for an account's state, as a person reads it.
const STATUS_WORDS: Record<string, string> = { ACTIVE: "Active", EXPIRED: "Expired", FAILED: "Sign-in failed", INACTIVE: "Inactive", REVOKED: "Access revoked",
  INITIATED: "Sign-in not finished", INITIALIZING: "Sign-in not finished", DISABLED: "Disabled" };
const statusWord = (account: ConnectionAccount): string => STATUS_WORDS[String(account.status).toUpperCase()] ?? (text(account.status) || "Unknown status");
const lapsedCount = (inventory: ConnectionInventory): number => inventory.accounts.filter(account => account.canReconnect === true).length;

/** One account of an application; its buttons only where the account says it may be changed here. */
export function accountRow(s: ConnectionsState, account: ConnectionAccount, busy: boolean): Child[] {
  // An account that is the new sign-in for another one carries a marker alias until it takes that
  // account's place: shown by what it is, never by the marker.
  const replacing = Boolean(text(account.replaces));
  const title = replacing ? (text(account.account) || "New sign-in") : text(account.alias) || text(account.account) || "Connected account";
  const details = [!replacing && account.account && account.account !== account.alias ? account.account : "", statusWord(account),
    replacing ? "New sign-in for an expired connection" : "",
    account.canReconnect === true ? "Needs a new sign-in" : "", account.isDefault ? "Default account" : ""].filter(Boolean);
  const deletable = account.canDelete === true && Boolean(account.id);
  const reconnectable = account.canReconnect === true && Boolean(account.id);
  const renamable = account.canRename === true && Boolean(account.id) && !replacing;
  const renaming = renamable && s.renaming === account.id;
  const confirming = deletable && s.confirming === account.id;
  return [
    h("div", { class: "settings-row connection-account-row", dataset: { key: `account:${account.id}` } },
      h("div", { class: "settings-row-text" }, h("div", { class: "settings-row-title" }, title), h("div", { class: "settings-row-meta" }, details.join(" · "))),
      deletable || reconnectable || renamable ? h("div", { class: "connection-account-actions" },
        reconnectable ? button("Reconnect", "connections-reconnect", { kind: "primary", data: { id: account.id }, disabled: busy }) : null,
        renamable ? button("Rename", "connections-rename", { data: { id: account.id }, disabled: busy }) : null,
        deletable ? button("Delete connection", "connections-delete", { data: { id: account.id }, disabled: busy }) : null) : null),
    reconnectable ? h("div", { class: "connection-delete-confirm", dataset: { key: `reconnect:${account.id}` } },
      s.reconnectFailed === account.id ? h("p", { class: "settings-error", attrs: { role: "alert" } }, s.reconnectError) : null) : null,
    renamable ? h("div", { class: "connection-rename", dataset: { key: `rename:${account.id}` } },
      renaming ? h("form", { class: "settings-form", attrs: { novalidate: true }, dataset: { action: "connections-rename-save", id: account.id } },
        h("label", { class: "settings-field" },
          h("span", { class: "settings-label" }, "Account alias"),
          h("input", { class: "settings-input", attrs: { type: "text", name: "alias", value: s.renameDraft, maxlength: 80, autocomplete: "off", required: true, disabled: busy } }),
          h("span", { class: "settings-hint" }, "Your agent chooses this account by its alias. Saved instructions that name the old alias will no longer find it.")),
        h("p", { class: "settings-error", attrs: { role: "alert" } }, s.renameError),
        h("div", { class: "settings-form-actions" },
          button("Cancel", "connections-rename-cancel", { disabled: busy }),
          h("button", { class: "settings-button primary", attrs: { type: "submit", disabled: busy } }, "Save alias"))) : null) : null,
    deletable ? h("div", { class: "connection-delete-confirm", dataset: { key: `confirm:${account.id}` } },
      confirming ? [
        h("p", { class: "settings-copy" }, `Delete ${replacing ? "this sign-in" : text(account.alias) || text(account.account) || "this connection"}? Your agent will lose access through this connection.`),
        h("p", { class: "settings-error", attrs: { role: "alert" } }, s.deleteError),
        button("Cancel deletion", "connections-delete-cancel", { disabled: busy }),
        button("Confirm deletion", "connections-delete-confirm", { kind: "danger", data: { id: account.id }, disabled: busy }),
      ] : null) : null,
  ];
}

function selectionView(s: ConnectionsState, inventory: ConnectionInventory, base: string, busy: boolean): Child {
  if (s.authorize) {
    return [
      h("p", { class: "settings-copy" }, s.authorize.replaces
        ? "Open the authorization page and sign in with the same account. When you return to your connections, the new sign-in takes the expired connection's place and keeps its alias."
        : "Open the authorization page to sign in and approve access. Return to your connections when finished."),
      h("a", { class: "settings-button primary", attrs: { href: s.authorize.href, target: "_blank" } }, `Continue to ${s.authorize.name}`),
      h("a", { class: "settings-button", attrs: { href: `${base}/settings/connections` } }, "View your connections"),
    ];
  }
  if (!s.connecting) return null;
  const name = nameOf(s.connecting);
  return h("form", { class: "settings-form", attrs: { novalidate: true }, dataset: { action: "connections-create", key: `connect:${s.connecting.slug}` } },
    h("h3", null, `Connect ${name}`),
    h("label", { class: "settings-field" },
      h("span", { class: "settings-label" }, "Account alias"),
      h("input", { class: "settings-input", attrs: { type: "text", name: "alias", maxlength: 80, autocomplete: "off", required: inventory.policy?.multiAccount !== false, disabled: busy } }),
      h("span", { class: "settings-hint" }, "Use a name you recognize, such as work or personal.")),
    h("p", { class: "settings-error", attrs: { role: "alert" } }, s.connectError),
    h("div", { class: "settings-form-actions" },
      button("Cancel", "connections-connect-cancel", { disabled: busy }),
      h("button", { class: "settings-button primary", attrs: { type: "submit", disabled: busy } }, "Create connection link")));
}

function detailView(s: ConnectionsState, inventory: ConnectionInventory, app: ConnectionApp, base: string, busy: boolean): Child[] {
  const name = nameOf(app);
  const canConnect = app.canConnect !== false;
  const accounts = accountsOf(s, app.slug);
  return [
    button("Back to apps", "connections-back", { disabled: busy }),
    heading([appIcon(app, name, s.brokenLogos), name], text(app.description) || `Manage your connected accounts for ${name}.`,
      inventory.mode === "sdk" && inventory.canAdd ? [button("Connect new", "connections-connect", { kind: "primary", data: { slug: app.slug }, disabled: busy || !canConnect })] : [], "connection-detail"),
    app.reason ? h("p", { class: "settings-copy" }, app.reason) : null,
    s.reconnectNotice ? h("p", { class: "settings-copy", attrs: { role: "status" } }, s.reconnectNotice) : null,
    h("h3", null, "Your connected accounts"),
    h("div", { class: "connections-accounts" },
      accounts.flatMap(account => accountRow(s, account, busy)),
      accounts.length ? null : h("p", { class: "settings-empty", dataset: { key: "empty" } }, "You have no connected accounts for this application.")),
    h("div", { class: "connections-selection" }, selectionView(s, inventory, base, busy)),
  ];
}

/** What a Composio token card shows and the names its form and buttons use. */
export interface TokenCardWords {
  title: string;
  copy: string;
  // The form's id and its two fields' names.
  form: string;
  tokenField: string;
  labelField: string;
  labelPlaceholder: string;
  labelHint?: string;
  save: string;
  remove: string;
  removeData?: Readonly<Record<string, string>>;
  // Why the token cannot be changed here; the card then shows it without a form.
  readOnly?: string;
}

/** A Composio token: write-only, listed by its last four characters, with the form that sets it. */
export function tokenCard(composio: { configured?: boolean; last4?: string; label?: string }, words: TokenCardWords, { state: settingsState, locked }: { state: SectionView["state"]; locked: boolean }): HTMLElement {
  const label = text(composio.label);
  return card(words.title, words.copy,
    row(composio.configured ? `Connected${composio.last4 ? ` · ••••${composio.last4}` : ""}` : "Not connected", label,
      composio.configured && !words.readOnly ? [button("Remove", words.remove, { kind: "danger", data: words.removeData, disabled: locked })] : [], "composio"),
    words.readOnly ? copy(words.readOnly) : form(words.form, "", [
      field(composio.configured ? "Replace token" : "Token", input(words.tokenField, { type: "password", max: 4096, placeholder: composio.configured ? "Leave blank to keep the current token" : "", disabled: locked })),
      field("Label", input(words.labelField, { value: drafted(settingsState, words.form, words.labelField, label), max: 80, placeholder: words.labelPlaceholder, disabled: locked }), words.labelHint),
    ], "Save", words.save, { locked, state: settingsState }));
}

// The personal Composio token (not SDK mode).
function personalTokenCard(view: SectionView): HTMLElement {
  const native = view.platforms.labelsWith("nativePersonalSettings");
  return tokenCard(view.data.connections.composio ?? {}, {
    title: "Composio · your account", copy: "Your own apps (Gmail, Calendar, HubSpot, …) as composio-user. Only your runs use it, in every conversation.",
    form: "composio", tokenField: "token", labelField: "label", labelPlaceholder: "e.g. Work account",
    labelHint: `Optional. Shown here${native ? ` and in ${native} Settings` : ""}.`, save: "composio-save", remove: "composio-remove",
  }, view);
}

// ---------------------------------------------------------------------------------------------
// The section.

// A logo that fails to load is shown as initials from then on. (An image's error does not bubble:
// one listener in the capture phase, for the page's life, telling every part that asked.)
const logoListeners = new Set<(source: string) => void>();
export function watchBrokenLogos(listener: (source: string) => void): void {
  logoListeners.add(listener);
  if (watchingLogos) return;
  watchingLogos = true;
  document.addEventListener("error", event => {
    const image = event.target as Element | null;
    if (image?.localName !== "img" || !image.classList.contains("connection-app-logo")) return;
    const source = image.getAttribute("src") ?? "";
    for (const told of logoListeners) told(source);
  }, true);
}
const brokenLogo = (source: string): void => {
  if (current) set(current, s => (s.brokenLogos.includes(source) ? {} : { brokenLogos: [...s.brokenLogos, source] }));
};

// An application of the list being shown.
const appBySlug = (s: ConnectionsState, slug: string): ConnectionApp | null =>
  (s.tab === "all" ? s.apps : connectedApps({ ...s, search: "" })).find(app => app.slug === slug) ?? null;

export const connections: Section = {
  enter(page) {
    current = page;
    watchBrokenLogos(brokenLogo);
    watchDirectConnections(page, end);
    const s = state(page);
    if (!s.direct.loading && !s.direct.posting && !s.ended) void loadDirectConnections(page, end, Boolean(s.direct.inventory));
    if (!s.inventory && !s.loading && !s.ended) return load(page);
    return undefined;
  },
  view(view) {
    const { state: settingsState, data, boot, locked } = view;
    const s = settingsState.connections;
    const busy = locked || s.posting;
    const base = boot.base;
    let body: Child[];
    if (s.ended) body = [h("p", { class: "settings-error" }, SESSION_ENDED)];
    else if (s.failed) body = [h("p", { class: "settings-error" }, s.failed), button("Retry connections", "connections-load", { disabled: busy })];
    else if (!s.inventory) body = [h("p", { class: "settings-copy" }, "Loading your connections…")];
    else if (s.detail) body = detailView(s, s.inventory, s.detail, base, busy);
    else body = overviewView(s, s.inventory, base, boot.sub.connectionsNew, busy);
    const browser = h("section", { class: "settings-card connections-card", aria: { label: "Your application connections" }, dataset: { key: s.detail ? `connections:${s.detail.slug}` : "connections" } }, body);
    const cards = data.connections.composioMode === "sdk" || s.ended ? [browser] : [browser, personalTokenCard(view)];
    return s.ended ? cards : [directConnectionsView(s.direct, busy), ...cards];
  },
  actions: {
    // Browsing is never marked busy by the kit: a control's own state (Next on the last page, a
    // tab) comes from the view alone.
    ...directConnectionsActions(end),
    "connections-load": page => { void loadDirectConnections(page, end); void load(page); },
    "connections-retry-apps": page => { void loadApps(page, state(page).page); },
    "connections-tab": (page, action) => {
      const tab = action.data.tab === "all" ? "all" : action.data.tab === "lapsed" ? "lapsed" : "connected";
      if (!state(page).posting && !state(page).ended) void overview(page, { tab, search: "", ...resetPages() });
    },
    "connections-search": (page, action) => {
      const s = state(page);
      if (s.posting || s.ended) return;
      settleCatalog(page);
      set(page, { search: action.value, ...resetPages() });
      if (s.tab === "all") searchTimer = setTimeout(() => { void loadApps(page, 0); }, SEARCH_DELAY_MS);
    },
    "connections-page": (page, action) => {
      const s = state(page);
      const step = action.data.step === "-1" ? -1 : 1;
      if (s.posting || s.ended || s.appsLoading || (step < 0 && s.page === 0)) return;
      if (s.tab === "all") {
        if (step > 0 && (!s.nextCursor || s.appsFailed)) return;
        void loadApps(page, s.page + step);
        return;
      }
      if (step > 0 && (s.page + 1) * PAGE_SIZE >= connectedApps(s).length) return;
      set(page, { page: s.page + step });
    },
    "connections-open": (page, action) => {
      const s = state(page);
      const app = appBySlug(s, action.data.slug ?? "");
      if (!app || s.posting || s.ended) return;
      settleCatalog(page);
      set(page, { detail: app, connecting: null, authorize: null, connectError: "", confirming: "", deleteError: "", renaming: "", renameError: "" });
    },
    "connections-back": page => { void overview(page); },
    "connections-connect": page => {
      const s = state(page);
      if (s.posting || s.ended || !s.detail || s.detail.canConnect === false) return;
      set(page, { connecting: { ...s.detail, name: nameOf(s.detail), canConnect: true }, authorize: null, connectError: "" });
      // The alias field, once it is on the page.
      setTimeout(() => document.querySelector<HTMLInputElement>('.connections-selection input[name="alias"]')?.focus(), 0);
    },
    "connections-connect-cancel": page => { if (!state(page).posting) set(page, { connecting: null, connectError: "" }); },
    "connections-create": async (page, action) => {
      const s = state(page);
      const app = s.connecting;
      if (s.posting || s.ended || !app) return;
      const alias = value(action, "alias").trim();
      // A refused create answers false, so the form keeps the alias the person typed.
      if (s.inventory?.policy?.multiAccount !== false && !alias) { set(page, { connectError: "Enter an account alias." }); return false; }
      const generation = listGeneration;
      set(page, { posting: true, connectError: "" });
      try {
        const answer = await page.api.post<CreatedConnection>("/api/connections", { app: app.slug, alias });
        if (generation !== listGeneration || state(page).connecting !== app) return;
        const href = authorizationLink(isRecord(answer) ? answer.redirectUrl : "");
        set(page, { posting: false, connecting: null, authorize: { href, name: nameOf(app) } });
      } catch (error) {
        if (generation !== listGeneration) return;
        if (ended(error)) { end(page); return; }
        set(page, { posting: false, connectError: reason(error, "The connection link could not be created. Please try again.") });
        return false;
      }
    },
    // A new sign-in for an account whose sign-in lapsed. Nothing changes on that account here.
    "connections-reconnect": async (page, action) => {
      const s = state(page);
      const id = action.data.id ?? "";
      const app = s.detail;
      if (s.posting || s.ended || !id || !app) return;
      const generation = listGeneration;
      set(page, { posting: true, reconnectFailed: "", reconnectError: "", confirming: "", deleteError: "", connecting: null, connectError: "" });
      try {
        const answer = await page.api.post<CreatedConnection>(`/api/connections/${encodeURIComponent(id)}/reconnect`, {});
        if (generation !== listGeneration || state(page).detail !== app) return;
        const href = authorizationLink(isRecord(answer) ? answer.redirectUrl : "");
        set(page, { posting: false, authorize: { href, name: nameOf(app), replaces: true } });
      } catch (error) {
        if (generation !== listGeneration) return;
        if (ended(error)) { end(page); return; }
        set(page, { posting: false, reconnectFailed: id, reconnectError: reason(error, "The sign-in link could not be created. Please try again.") });
      }
    },
    // A new alias for one account: the account and its sign-in stay as they are.
    "connections-rename": (page, action) => {
      if (state(page).posting || state(page).ended) return;
      const id = action.data.id ?? "";
      set(page, { renaming: id, renameError: "", renameDraft: text(state(page).inventory?.accounts.find(account => account.id === id)?.alias), confirming: "", deleteError: "" });
      // The alias field, once it is on the page.
      setTimeout(() => { const field = document.querySelector<HTMLInputElement>('.connection-rename input[name="alias"]'); field?.focus(); field?.select(); }, 0);
    },
    "connections-rename-cancel": page => { if (!state(page).posting) set(page, { renaming: "", renameError: "" }); },
    "connections-rename-save": async (page, action) => {
      const s = state(page);
      const id = s.renaming;
      if (s.posting || s.ended || !id) return;
      const alias = value(action, "alias").trim();
      // A refused change answers false, so the form keeps what the person typed.
      if (!alias) { set(page, { renameError: "Enter an account alias.", renameDraft: "" }); return false; }
      const generation = listGeneration;
      set(page, { posting: true, renameError: "", renameDraft: alias });
      try {
        await page.api.put<RenamedConnection>(`/api/connections/${encodeURIComponent(id)}/alias`, { alias });
      } catch (error) {
        if (generation !== listGeneration) return;
        if (ended(error)) { end(page); return; }
        set(page, { posting: false, renameError: reason(error, "The alias could not be changed. Please try again.") });
        return false;
      }
      if (generation !== listGeneration) return;
      set(page, { posting: false, renaming: "", renameError: "" });
      await load(page, s.detail);
    },
    "connections-delete": (page, action) => {
      if (state(page).posting || state(page).ended) return;
      set(page, { confirming: action.data.id ?? "", deleteError: "", renaming: "", renameError: "" });
    },
    "connections-delete-cancel": page => { if (!state(page).posting) set(page, { confirming: "", deleteError: "" }); },
    "connections-delete-confirm": async (page, action) => {
      const s = state(page);
      const id = action.data.id ?? "";
      if (s.posting || s.ended || !id || s.confirming !== id) return;
      const generation = listGeneration;
      set(page, { posting: true, deleteError: "" });
      try {
        await page.api.del(`/api/connections/${encodeURIComponent(id)}`);
      } catch (error) {
        if (generation !== listGeneration) return;
        if (ended(error)) { end(page); return; }
        set(page, { posting: false, deleteError: reason(error, "The connection could not be deleted. Please try again.") });
        return;
      }
      if (generation !== listGeneration) return;
      set(page, { posting: false });
      await load(page, s.detail);
    },
    // The personal token, through the person's settings: the accounts it provides change with it.
    "composio-save": async (page, action) => {
      const saved = await page.send({ action: "composio.save", token: value(action, "token"), label: value(action, "label") }, action);
      if (saved) void load(page);
      return saved;
    },
    "composio-remove": async page => {
      if (!page.confirm("Remove your Composio account? Runs in progress stop using it.")) return undefined;
      const saved = await page.send({ action: "composio.remove" });
      if (saved) void load(page);
      return saved;
    },
  },
};
