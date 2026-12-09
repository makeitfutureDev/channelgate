// Channels → Connections, MCP servers and Email accounts: what the agent can reach in one
// conversation, for everyone's runs there, drawn with the very components of Activity → Settings.
//
// - Connections: the conversation's own Composio account (composio-agent), its applications as
//   the cards of Settings → Connections (provider logos, a search, an application's accounts on
//   its own page), read from the conversation's inventory (`GET …/apps`, the gateway's one
//   Composio inventory reader). With a conversation token (not SDK mode) the token is set here
//   too, by the people who may change the shared connections; in SDK mode applications are
//   connected from the conversation itself (the agent there connects one). A direct message has
//   no account of its own: its runs use the person's own connections, which are in Settings.
// - MCP servers: the gateway's catalog servers (an organization admin switches one on or off
//   here), the conversation's own MCP servers (its managers') and the Make toolbox.
// - Email accounts: the conversation's mailboxes (its managers'), the same rows and forms as the
//   person's own.
//
// Every change is one POST to the conversation (`page.send`); the server asks again who may make
// it. A token or key is write-only: the page shows the last four characters at most.
import type { ChannelSetup } from "../../contracts/channels.ts";
import type { ConnectionAccount, ConnectionApp } from "../../contracts/connections.ts";
import { ApiError } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { type ComposioInventory, readComposioInventory } from "../../views/composio-inventory.ts";
import { refreshSettingsAttention } from "../../views/settings-attention.ts";
import { accountRow, appCard, appIcon, appName, heading, initialConnections, tokenCard, watchBrokenLogos } from "../settings/connections.ts";
import { emailSection } from "../settings/email.ts";
import { mcpsSection } from "../settings/mcps.ts";
import { button, card, copy, drafted, empty, field, form, input, isRecord, row, type Section, type SectionAction, type SectionView, type SettingsPage, text, value } from "../settings/parts.ts";

const MANAGERS = "Only the people who manage this conversation can change this.";
const UNUSABLE = new Set(["unconfigured", "error", "unavailable"]);

export interface AppsState {
  // The conversation's Composio inventory: null until asked for.
  inventory: ComposioInventory | null;
  loading: boolean;
  message: string;
  // What is typed into the search field, and the application whose accounts are shown ("" for the cards).
  search: string;
  detail: string;
  // Logos that failed to load, shown as initials.
  brokenLogos: readonly string[];
}
export const emptyApps = (): AppsState => ({ inventory: null, loading: false, message: "", search: "", detail: "", brokenLogos: [] });

/** What channel scope adds to the settings sections' page for these parts. */
export interface ChannelConnectionsPage extends SettingsPage {
  channel(): ChannelSetup | null;
  apps(): AppsState;
  setApps(next: AppsState): void;
}
export interface ChannelConnectionsView extends SectionView {
  readonly channel: ChannelSetup;
  readonly apps: AppsState;
}

let current: ChannelConnectionsPage | null = null;
const brokenLogo = (source: string): void => {
  const apps = current?.apps();
  if (current && apps && !apps.brokenLogos.includes(source)) current.setApps({ ...apps, brokenLogos: [...apps.brokenLogos, source] });
};

async function loadApps(page: ChannelConnectionsPage, refresh = false): Promise<void> {
  const channel = page.channel();
  if (!channel || channel.personal) return;
  page.setApps({ ...page.apps(), loading: true, message: "" });
  try {
    const inventory = readComposioInventory(await page.api.get(`/api/channels/${encodeURIComponent(channel.channelId)}/apps${refresh ? "?refresh=1" : ""}`));
    if (page.channel()?.channelId === channel.channelId) page.setApps({ ...page.apps(), inventory, loading: false, message: "" });
    refreshSettingsAttention();
  } catch (error) {
    if (page.channel()?.channelId !== channel.channelId) return;
    const said = error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" ? error.body.error : "";
    page.setApps({ ...page.apps(), inventory: null, loading: false, message: said || "This conversation’s connections could not be listed. Try again." });
  }
}

// ---------------------------------------------------------------------------------------------
// Connections: the conversation's Composio account.

// The inventory's accounts as the Settings components read them.
const accountsOf = (inventory: ComposioInventory | null): ConnectionAccount[] => (inventory?.accounts ?? []).filter(account => text(account.app)).map(account => ({
  app: text(account.app), id: text(account.id), alias: text(account.alias), account: text(account.account), status: text(account.status) || "UNKNOWN",
  isDefault: account.isDefault === true, ...(account.accountType ? { accountType: account.accountType } : {}),
}));

// The applications the account has, matching the search, by name.
function appsOf(accounts: readonly ConnectionAccount[], search: string): ConnectionApp[] {
  const query = search.trim().toLowerCase();
  return [...new Set(accounts.map(account => account.app))].map(slug => ({ slug, name: appName(slug) }))
    .filter(app => `${app.name} ${app.slug}`.toLowerCase().includes(query))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function appsView({ channel, apps, locked }: ChannelConnectionsView): Child[] {
  const inventory = apps.inventory;
  const sdk = channel.connections.composioMode === "sdk";
  const accounts = accountsOf(inventory);
  const refresh = button(apps.loading ? "Checking…" : "Refresh", "apps-refresh", { disabled: locked || apps.loading });
  const how = sdk ? "To connect another application, ask the agent in this conversation to connect it."
    : "The conversation’s Composio token provides these applications. Add applications in Composio, then refresh this page.";
  const detail = apps.detail ? appsOf(accounts, "").find(app => app.slug === apps.detail) ?? null : null;
  let body: Child[];
  if (detail) {
    const name = appName(detail.slug);
    const own = accounts.filter(account => account.app === detail.slug);
    body = [
      button("Back to apps", "apps-back", { disabled: locked }),
      heading([appIcon(detail, name, apps.brokenLogos), name], `The ${name} accounts this conversation’s agent acts as, for everyone’s runs here.`, [], "connection-detail"),
      h("h3", null, "This conversation’s connected accounts"),
      h("div", { class: "connections-accounts" },
        own.flatMap(account => accountRow(initialConnections(false), account, locked)),
        own.length ? null : h("p", { class: "settings-empty", dataset: { key: "empty" } }, "This conversation has no connected accounts for this application.")),
      copy(how),
    ];
  } else {
    body = [heading("Connections", "The applications this conversation’s agent acts as (composio-agent), for everyone’s runs here. Your own applications stay in Your settings → Connections.", [refresh])];
    if (apps.message) body.push(h("p", { class: "settings-error", attrs: { role: "alert" } }, apps.message));
    if (!inventory) body.push(apps.loading || !apps.message ? h("p", { class: "settings-copy" }, "Loading this conversation’s connections…") : null);
    else {
      if (inventory.message) body.push(h("p", { class: inventory.state === "error" ? "settings-error" : "settings-copy" }, inventory.message));
      if (!UNUSABLE.has(text(inventory.state))) {
        const shown = appsOf(accounts, apps.search);
        const count = new Set(accounts.map(account => account.app)).size;
        // Settings' view switch, with the one view a conversation's account has.
        body.push(
          h("div", { class: "connections-toolbar" },
            h("div", { class: "connections-tabs", aria: { label: "Application views" } }, h("span", { class: "connections-tab-current" }, `Connected (${count})`)),
            h("input", { class: "settings-input connections-search", attrs: { type: "search", placeholder: "Search applications", value: apps.search, maxlength: 120, autocomplete: "off", disabled: locked },
              aria: { label: "Search applications" }, dataset: { action: "apps-search", key: "apps-search" } })),
          h("div", { class: "connections-grid" },
            shown.map(app => appCard(app, accounts.filter(account => account.app === app.slug), { action: "apps-open", broken: apps.brokenLogos, busy: locked })),
            shown.length ? null : h("p", { class: "settings-empty", dataset: { key: "empty" } }, apps.search.trim() ? "No applications match your search." : "No applications are connected to this conversation yet.")),
          copy(how));
      }
    }
  }
  return [h("section", { class: "settings-card connections-card", attrs: { id: "channel-apps" }, aria: { label: "This conversation’s application connections" }, dataset: { key: detail ? `apps:${detail.slug}` : "apps" } }, body)];
}

function sharedToken(view: ChannelConnectionsView): Child {
  const { channel, state, locked } = view;
  if (channel.connections.composioMode === "sdk") return null;
  const can = channel.can.connections && !channel.linked;
  return tokenCard(channel.connections.composio, {
    title: "Composio · this conversation’s account",
    copy: "One Composio account the agent acts as in this conversation (composio-agent), for everyone’s runs here. Your own apps stay in Your settings → Connections.",
    form: "shared-composio", tokenField: "composioToken", labelField: "composioTokenLabel", labelPlaceholder: "e.g. Team account",
    save: "shared-composio-save", remove: "shared-remove", removeData: { connection: "composio" },
    ...(can ? {} : { readOnly: MANAGERS }),
  }, { state, locked });
}

export function connectionsView(view: ChannelConnectionsView): Child[] {
  if (view.channel.personal) {
    return [card("Connections", "Your direct messages with the agent use your own connections (composio-user): only your runs use them.",
      h("a", { class: "settings-button", attrs: { href: `${view.boot.base}/settings/connections` } }, "Open your connections"))];
  }
  return [...appsView(view), sharedToken(view)];
}

export function enterConnections(page: ChannelConnectionsPage): Promise<void> {
  current = page;
  watchBrokenLogos(brokenLogo);
  return loadApps(page);
}

// ---------------------------------------------------------------------------------------------
// MCP servers: the catalog's, the conversation's own and the Make toolbox.

function catalogCard({ channel, locked }: ChannelConnectionsView): Child {
  const items = channel.connections.catalog;
  const admin = channel.can.admin && !channel.linked;
  return card("Servers from the catalog",
    admin ? "The MCP servers your organization set up. Switch on the ones the agent should have in this conversation."
      : "The catalog’s MCP servers the agent has in this conversation. An organization admin switches them on or off.",
    items.map(item => {
      const state = item.organization ? "On for the whole organization" : item.on ? "On" : "Off";
      const meta = [state, item.description, item.note, !item.on ? item.reason : ""].filter(Boolean).join(" · ");
      const switchable = admin && item.selectable && !item.organization && (item.on || !item.reason);
      return row(item.name, meta, switchable ? [button(item.on ? "Turn off" : "Turn on", "catalog-toggle", { kind: item.on ? "" : "primary", data: { connection: item.key, on: String(!item.on) }, disabled: locked })] : [], `catalog:${item.key}`);
    }),
    items.length ? null : empty(channel.can.admin ? "The catalog has no servers yet. An admin adds them in the admin dashboard." : "No catalog server is on here."),
    channel.followsDefault && admin ? copy("Your direct messages follow the organization’s default setup. Switching one here gives them their own copy of it.") : null);
}

function makeCard({ channel, state, locked }: ChannelConnectionsView): Child {
  if (channel.personal) return null;
  const can = channel.can.connections && !channel.linked;
  const make = channel.connections.make;
  return card("Make toolbox",
    "A Make.com toolbox whose scenarios the agent can run in this conversation.",
    row(make.configured ? `Connected${make.keyLast4 ? ` · ••••${make.keyLast4}` : ""}` : "Not connected", text(make.url).replace(/^https:\/\//, ""),
      make.configured && can ? [button("Remove", "shared-remove", { kind: "danger", data: { connection: "make" }, disabled: locked })] : [], "make"),
    can ? form("shared-make", "", [
      field("Toolbox address", input("makeToolboxUrl", { type: "url", value: drafted(state, "shared-make", "makeToolboxUrl", text(make.url)), max: 2048, placeholder: "https://…", disabled: locked })),
      field(make.configured ? "Replace key" : "Key", input("makeToolboxKey", { type: "password", max: 4096, placeholder: make.configured ? "Leave blank to keep the current key" : "", disabled: locked })),
    ], "Save", "shared-make-save", { locked, state }) : copy(MANAGERS));
}

const servers = (readOnly: boolean): Section => mcpsSection({
  title: "This conversation’s MCP servers",
  copy: limit => `Remote MCP servers every run in this conversation connects to. Up to ${limit}. Tokens are write-only.`,
  reach: "The URL must be public HTTPS. Its tools reach the next run here.",
  ...(readOnly ? { readOnly: MANAGERS } : {}),
});
const mailboxes = (readOnly: boolean): Section => emailSection({
  title: "This conversation’s mailboxes",
  copy: "Mailboxes every run in this conversation reads and sends from. Saving logs in to IMAP and SMTP first; passwords are never shown again.",
  ...(readOnly ? { readOnly: MANAGERS } : {}),
});
const OWN_SERVERS = servers(false), SHOWN_SERVERS = servers(true), OWN_MAILBOXES = mailboxes(false), SHOWN_MAILBOXES = mailboxes(true);
const manages = (channel: ChannelSetup): boolean => channel.can.manage && !channel.linked;

export function serversView(view: ChannelConnectionsView): Child[] {
  return [...(manages(view.channel) ? OWN_SERVERS : SHOWN_SERVERS).view(view), catalogCard(view), makeCard(view)];
}

/** A direct message has no mailboxes of its own; a gateway without email accounts has none at all. */
export const hasMailboxes = (channel: Pick<ChannelSetup, "personal"> | null, emailAccounts: boolean): boolean => emailAccounts && !channel?.personal;

export function mailboxesView(view: ChannelConnectionsView): Child[] {
  return (manages(view.channel) ? OWN_MAILBOXES : SHOWN_MAILBOXES).view(view);
}

type Action = (page: ChannelConnectionsPage, action: Parameters<SectionAction>[1]) => unknown;

export const connectionsActions: Readonly<Record<string, Action>> = {
  ...(OWN_SERVERS.actions as Readonly<Record<string, Action>>),
  ...(OWN_MAILBOXES.actions as Readonly<Record<string, Action>>),
  "catalog-toggle": (page, action) => page.send({ action: "catalog.toggle", key: action.data.connection ?? "", on: action.data.on === "true" }),
  "apps-refresh": page => loadApps(page, true),
  "apps-search": (page, action) => page.setApps({ ...page.apps(), search: action.value }),
  "apps-open": (page, action) => page.setApps({ ...page.apps(), detail: action.data.slug ?? "" }),
  "apps-back": page => page.setApps({ ...page.apps(), detail: "" }),
  // A new or removed token changes the applications it provides: they are listed again.
  "shared-composio-save": async (page, action) => {
    const saved = await page.send({ action: "connections.save", composioToken: value(action, "composioToken"), composioTokenLabel: value(action, "composioTokenLabel") }, action);
    if (saved) void loadApps(page, true);
    return saved;
  },
  "shared-make-save": (page, action) => page.send({ action: "connections.save", makeToolboxUrl: value(action, "makeToolboxUrl"), makeToolboxKey: value(action, "makeToolboxKey") }, action),
  "shared-remove": async (page, action) => {
    const connection = action.data.connection === "make" ? "make" : "composio";
    if (!page.confirm(connection === "make" ? "Remove the Make toolbox from this conversation?" : "Remove this conversation’s Composio account? Runs here stop acting as it.")) return undefined;
    const saved = await page.send({ action: "connections.remove", connection });
    if (saved && connection === "composio") void loadApps(page, true);
    return saved;
  },
};
