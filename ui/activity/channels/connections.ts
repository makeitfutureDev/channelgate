// Channels → Connections: what the agent can reach in one conversation, for everyone's runs there.
//
// - The gateway's catalog connections: listed for everyone; an organization admin switches one on
//   or off here.
// - The conversation's own MCP servers and mailboxes (the same forms as the person's own, with
//   this conversation's list): its managers'.
// - The shared application account (composio-agent) and the Make toolbox. Where the gateway
//   connects applications itself, the shared accounts are listed instead, read-only.
//
// Every change is one POST to the conversation (`page.send`); the server asks again who may make
// it. A token or key is write-only: the page shows the last four characters at most.
import type { ChannelSetup } from "../../contracts/channels.ts";
import { ApiError } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { type ComposioInventory, readComposioInventory } from "../../views/composio-inventory.ts";
import { emailSection } from "../settings/email.ts";
import { mcpsSection } from "../settings/mcps.ts";
import { button, card, copy, drafted, empty, field, form, input, isRecord, row, type Section, type SectionAction, type SectionView, type SettingsPage, text, value } from "../settings/parts.ts";

const MANAGERS = "Only the people who manage this conversation can change this.";

export interface AppsState {
  // The shared application accounts: null until asked for.
  inventory: ComposioInventory | null;
  loading: boolean;
  message: string;
}
export const emptyApps = (): AppsState => ({ inventory: null, loading: false, message: "" });

/** What the Channels page adds to the settings sections' page for this tab. */
export interface ChannelConnectionsPage extends SettingsPage {
  channel(): ChannelSetup | null;
  apps(): AppsState;
  setApps(next: AppsState): void;
}
export interface ChannelConnectionsView extends SectionView {
  readonly channel: ChannelSetup;
  readonly apps: AppsState;
}

async function loadApps(page: ChannelConnectionsPage, refresh = false): Promise<void> {
  const channel = page.channel();
  if (!channel || channel.connections.composioMode !== "sdk" || channel.personal) return;
  page.setApps({ ...page.apps(), loading: true, message: "" });
  try {
    const inventory = readComposioInventory(await page.api.get(`/api/channels/${encodeURIComponent(channel.channelId)}/apps${refresh ? "?refresh=1" : ""}`));
    if (page.channel()?.channelId === channel.channelId) page.setApps({ inventory, loading: false, message: "" });
  } catch (error) {
    if (page.channel()?.channelId !== channel.channelId) return;
    const said = error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" ? error.body.error : "";
    page.setApps({ inventory: null, loading: false, message: said || "The shared accounts could not be listed. Try again." });
  }
}

function catalogCard({ channel, locked }: ChannelConnectionsView): Child {
  const items = channel.connections.catalog;
  const admin = channel.can.admin && !channel.linked;
  return card("Connections from the catalog",
    admin ? "The connections your organization set up. Switch on the ones the agent should have in this conversation."
      : "The connections the agent has in this conversation. An organization admin switches them on or off.",
    items.map(item => {
      const state = item.organization ? "On for the whole organization" : item.on ? "On" : "Off";
      const meta = [state, item.description, item.note, !item.on ? item.reason : ""].filter(Boolean).join(" · ");
      const switchable = admin && item.selectable && !item.organization && (item.on || !item.reason);
      return row(item.name, meta, switchable ? [button(item.on ? "Turn off" : "Turn on", "catalog-toggle", { kind: item.on ? "" : "primary", data: { connection: item.key, on: String(!item.on) }, disabled: locked })] : [], `catalog:${item.key}`);
    }),
    items.length ? null : empty(channel.can.admin ? "The catalog has no connections yet. An admin adds them in the admin dashboard." : "No catalog connection is on here."),
    channel.followsDefault && admin ? copy("Your direct messages follow the organization’s default setup. Switching one here gives them their own copy of it.") : null);
}

function sharedCard(view: ChannelConnectionsView): Child[] {
  const { channel, state, locked, apps } = view;
  if (channel.personal) return [];
  const can = channel.can.connections && !channel.linked;
  const { composio, make, composioMode } = channel.connections;
  const out: Child[] = [];
  if (composioMode === "sdk") {
    const accounts = apps.inventory?.accounts ?? [];
    out.push(card("Shared app accounts",
      "The application accounts this conversation’s agent acts as (composio-agent), for everyone’s runs here. They are connected from the conversation itself: ask the agent there to connect an app.",
      apps.message ? h("p", { class: "settings-error", attrs: { role: "alert" } }, apps.message) : null,
      apps.loading && !apps.inventory ? empty("Loading the shared accounts…") : null,
      accounts.map((account, index) => row(text(account.app) || "App",
        [text(account.alias) || text(account.account), text(account.status), account.isDefault ? "default" : ""].filter(Boolean).join(" · "), [], `app:${text(account.id) || index}`)),
      apps.inventory && !accounts.length ? empty(text(apps.inventory.message) || "No shared account is connected here yet.") : null,
      h("div", { class: "settings-form-actions" }, button(apps.loading ? "Checking…" : "Check again", "apps-refresh", { kind: "ghost", disabled: locked || apps.loading }))));
  } else {
    const label = text(composio.label);
    out.push(card("Shared app account",
      "One Composio account the agent acts as in this conversation (composio-agent), for everyone’s runs here. Your own apps stay in Settings → Connections.",
      row(composio.configured ? `Connected${composio.last4 ? ` · ••••${composio.last4}` : ""}` : "Not connected", label,
        composio.configured && can ? [button("Remove", "shared-remove", { kind: "danger", data: { connection: "composio" }, disabled: locked })] : [], "composio"),
      can ? form("shared-composio", "", [
        field(composio.configured ? "Replace token" : "Token", input("composioToken", { type: "password", max: 4096, placeholder: composio.configured ? "Leave blank to keep the current token" : "", disabled: locked })),
        field("Label", input("composioTokenLabel", { value: drafted(state, "shared-composio", "composioTokenLabel", label), max: 80, placeholder: "e.g. Team account", disabled: locked })),
      ], "Save", "shared-composio-save", { locked, state }) : copy(MANAGERS)));
  }
  out.push(card("Make toolbox",
    "A Make.com toolbox whose scenarios the agent can run in this conversation.",
    row(make.configured ? `Connected${make.keyLast4 ? ` · ••••${make.keyLast4}` : ""}` : "Not connected", text(make.url).replace(/^https:\/\//, ""),
      make.configured && can ? [button("Remove", "shared-remove", { kind: "danger", data: { connection: "make" }, disabled: locked })] : [], "make"),
    can ? form("shared-make", "", [
      field("Toolbox address", input("makeToolboxUrl", { type: "url", value: drafted(state, "shared-make", "makeToolboxUrl", text(make.url)), max: 2048, placeholder: "https://…", disabled: locked })),
      field(make.configured ? "Replace key" : "Key", input("makeToolboxKey", { type: "password", max: 4096, placeholder: make.configured ? "Leave blank to keep the current key" : "", disabled: locked })),
    ], "Save", "shared-make-save", { locked, state }) : copy(MANAGERS)));
  return out;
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

export function connectionsView(view: ChannelConnectionsView): Child[] {
  const { channel, boot } = view;
  const manage = channel.can.manage && !channel.linked;
  return [
    catalogCard(view),
    ...(manage ? OWN_SERVERS : SHOWN_SERVERS).view(view),
    ...sharedCard(view),
    ...(boot.features.emailAccounts && !channel.personal ? (manage ? OWN_MAILBOXES : SHOWN_MAILBOXES).view(view) : []),
  ];
}

export const enterConnections = (page: ChannelConnectionsPage): Promise<void> => loadApps(page);

type Action = (page: ChannelConnectionsPage, action: Parameters<SectionAction>[1]) => unknown;

export const connectionsActions: Readonly<Record<string, Action>> = {
  ...(OWN_SERVERS.actions as Readonly<Record<string, Action>>),
  ...(OWN_MAILBOXES.actions as Readonly<Record<string, Action>>),
  "catalog-toggle": (page, action) => page.send({ action: "catalog.toggle", key: action.data.connection ?? "", on: action.data.on === "true" }),
  "apps-refresh": page => loadApps(page, true),
  "shared-composio-save": (page, action) => page.send({ action: "connections.save", composioToken: value(action, "composioToken"), composioTokenLabel: value(action, "composioTokenLabel") }, action),
  "shared-make-save": (page, action) => page.send({ action: "connections.save", makeToolboxUrl: value(action, "makeToolboxUrl"), makeToolboxKey: value(action, "makeToolboxKey") }, action),
  "shared-remove": (page, action) => {
    const connection = action.data.connection === "make" ? "make" : "composio";
    if (!page.confirm(connection === "make" ? "Remove the Make toolbox from this conversation?" : "Remove the shared app account from this conversation? Runs here stop acting as it.")) return undefined;
    return page.send({ action: "connections.remove", connection });
  },
};
