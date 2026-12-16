// Personal connections to services' own MCP servers. Their account IDs, requests and sign-in
// links stay separate from the Composio inventory; either connection path can work on its own.
import { approvalContent, directApprovalView, readDirectApprovals, type DirectApproval } from "./direct-approvals.ts";
import type { ActionEvent } from "../../kit/actions.ts";
import { ApiError } from "../../kit/api.ts";
import { type Child, h } from "../../kit/dom.ts";
import { button, card, copy, field, isRecord, list, row, text, value, type SectionAction, type SettingsPage } from "./parts.ts";

interface DirectProvider { id: string; name: string; configured: boolean; callbackUrl: string }
interface DirectAccount { id: string; provider: string; account: string; alias: string; status: "connected" | "reconnect"; permissions: "read" | "write" }
interface DirectInventory { providers: DirectProvider[]; connections: DirectAccount[]; approvals: DirectApproval[] }
export interface DirectConnectionsState {
  inventory: DirectInventory | null;
  loading: boolean;
  posting: boolean;
  error: string;
  authorizationUrl: string;
  alias: string;
  permissions: "read" | "write";
}
export const initialDirectConnections = (): DirectConnectionsState => ({ inventory: null, loading: false, posting: false, error: "", authorizationUrl: "", alias: "", permissions: "read" });
let generation = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let activePage: SettingsPage | null = null;
export const stopDirectConnections = (): void => {
  generation++;
  clearTimeout(pollTimer);
  if (activePage) set(activePage, { loading: false, posting: false });
  activePage = null;
};
export function watchDirectConnections(page: SettingsPage, end: End): void {
  activePage = page;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (page.state().connections.ended || page.state().section !== "connections") return;
    await loadDirectConnections(page, end, true);
    if (!page.state().connections.ended && page.state().section === "connections") watchDirectConnections(page, end);
  }, 4000);
}
const state = (page: SettingsPage) => page.state().connections.direct;
const set = (page: SettingsPage, fields: Partial<DirectConnectionsState>) => page.set(s => ({ connections: { ...s.connections, direct: { ...s.connections.direct, ...fields } } }));
const expired = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.status === 403);
const reason = (error: unknown, fallback: string): string => error instanceof ApiError && isRecord(error.body) && typeof error.body.error === "string" ? error.body.error : fallback;

/** A sign-in link can only take the person to Google's authorization server. */
export function googleAuthorizationLink(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid Google sign-in link");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.hostname !== "accounts.google.com" || url.port || url.username || url.password || url.hash
    || !["/o/oauth2/v2/auth", "/o/oauth2/auth"].includes(url.pathname)) throw new Error("Invalid Google sign-in link");
  return url.href;
}

export function readDirectInventory(answer: unknown): DirectInventory {
  if (!isRecord(answer)) throw new TypeError("Invalid direct connections");
  return {
    approvals: readDirectApprovals(answer.approvals),
    providers: list<DirectProvider>(answer.providers).filter(provider => provider.id === "gmail").map(provider => ({
      id: "gmail", name: "Gmail", configured: provider.configured === true, callbackUrl: text(provider.callbackUrl),
    })),
    connections: list<DirectAccount>(answer.connections).filter(account => account.provider === "gmail" && typeof account.id === "string" && Boolean(account.id))
      .map(account => ({ id: account.id, provider: "gmail", account: text(account.account), alias: text(account.alias),
        status: account.status === "connected" ? "connected" : "reconnect", permissions: account.permissions === "write" ? "write" : "read" })),
  };
}

type End = (page: SettingsPage) => void;
export async function loadDirectConnections(page: SettingsPage, end: End, quiet = false): Promise<void> {
  if (page.state().connections.ended || state(page).posting) return;
  const request = ++generation;
  if (!quiet) set(page, { inventory: null, loading: true, error: "", authorizationUrl: "" });
  try {
    const inventory = readDirectInventory(await page.api.get("/api/direct-connections"));
    if (request === generation) set(page, { inventory, loading: false });
  } catch (error) {
    if (request !== generation) return;
    if (expired(error)) { end(page); return; }
    set(page, { loading: false, error: reason(error, "Your Gmail connections could not be loaded. Please try again.") });
  }
}

export function directConnectionsView(s: DirectConnectionsState, locked: boolean): HTMLElement {
  const busy = locked || s.loading || s.posting;
  const provider = s.inventory?.providers.find(item => item.id === "gmail");
  const accounts = s.inventory?.connections ?? [];
  const content: Child[] = [];
  if (s.loading) content.push(copy("Loading your Gmail connections…"));
  if (s.error) content.push(h("p", { class: "settings-error", attrs: { role: "alert" } }, s.error));
  content.push(...(s.inventory?.approvals ?? []).map(approval => directApprovalView(approval, busy)));
  content.push(button("Refresh Gmail connections", "direct-connections-load", { disabled: busy }));
  for (const account of accounts) content.push(row(account.alias || account.account || "Gmail account", [
    account.account && account.account !== account.alias ? account.account : "",
    account.permissions === "write" ? "Read and manage Gmail" : "Read Gmail",
    account.status === "connected" ? "Connected" : "Reconnect required",
  ].filter(Boolean).join(" · "), [
    button("Reconnect Gmail", "direct-connections-reconnect", { data: { id: account.id }, disabled: busy || provider?.configured !== true }),
    button("Disconnect Gmail", "direct-connections-remove", { data: { id: account.id }, kind: "danger", disabled: busy }),
  ], `direct:${account.id}`));
  if (s.inventory && !provider?.configured) content.push(copy("An administrator needs to configure Google Workspace sign-in in Apps & integrations before you can connect Gmail."));
  if (provider?.configured) content.push(h("form", { class: "settings-form", attrs: { novalidate: true }, dataset: { action: "direct-connections-create", key: "direct-gmail-create" } },
    h("h3", null, "Connect a Gmail account"),
    field("Account alias", h("input", { class: "settings-input", attrs: { name: "alias", value: s.alias, maxlength: 60, placeholder: "Work or personal", disabled: busy, autocomplete: "off" }, dataset: { action: "direct-connections-alias" } }), "Use an alias to choose this account in your requests."),
    field("Permissions", h("select", { class: "settings-input", attrs: { name: "permissions", disabled: busy }, dataset: { action: "direct-connections-permissions" } },
      h("option", { attrs: { value: "read", selected: s.permissions === "read" } }, "Read Gmail"), h("option", { attrs: { value: "write", selected: s.permissions === "write" } }, "Read and manage Gmail"))),
    h("button", { class: "settings-button primary", attrs: { type: "submit", disabled: busy } }, "Create Google sign-in link")));
  if (s.authorizationUrl) content.push(copy("Sign in with the Google account you want to connect, approve access, then return here and refresh your Gmail connections."),
    h("a", { class: "settings-button primary", attrs: { href: s.authorizationUrl, target: "_blank", rel: "noopener noreferrer" } }, "Continue to Google"));
  return card("Gmail · direct connection", "Connect directly to Google. Only your runs use your account, in every conversation.", content);
}

async function authorize(page: SettingsPage, end: End, path: string, body: unknown): Promise<boolean> {
  if (page.state().connections.ended || state(page).posting) return false;
  const request = generation;
  set(page, { posting: true, error: "", authorizationUrl: "" });
  try {
    const answer = await page.api.post<unknown>(path, body);
    if (request !== generation) return false;
    const authorizationUrl = googleAuthorizationLink(isRecord(answer) ? answer.authorizationUrl : null);
    set(page, { posting: false, authorizationUrl });
    return true;
  } catch (error) {
    if (request !== generation) return false;
    if (expired(error)) { end(page); return false; }
    set(page, { posting: false, error: reason(error, "Google sign-in could not be started. Please try again.") });
    return false;
  }
}

export function directConnectionsActions(end: End): Readonly<Record<string, SectionAction>> {
  const reply: SectionAction = async (page, action) => {
    const s = state(page);
    const approval = s.inventory?.approvals.find(item => item.id === action.data.id);
    if (!approval || s.posting || page.state().connections.ended) return false;
    const request = generation;
    const response = action.name === "direct-approval-submit" ? "accept" : action.data.reply === "decline" ? "decline" : "cancel";
    try {
      const content = response === "accept" ? approvalContent(approval, action) : undefined;
      set(page, { posting: true, error: "" });
      await page.api.post(`/api/direct-connections/approvals/${encodeURIComponent(approval.id)}`, { action: response, ...(content ? { content } : {}) });
      if (request !== generation) return false;
      set(page, { posting: false });
      await loadDirectConnections(page, end, true);
      return true;
    } catch (error) {
      if (request !== generation) return false;
      if (expired(error)) { end(page); return false; }
      set(page, { posting: false, error: error instanceof ApiError ? reason(error, "Your response could not be sent. Please try again.") : error instanceof Error ? error.message : "Your response could not be sent." });
      return false;
    }
  };
  return {
    "direct-approval-submit": reply,
    "direct-approval-reply": reply,
    "direct-connections-alias": (page, action) => { if (!state(page).posting) set(page, { alias: action.value }); },
    "direct-connections-permissions": (page, action) => { if (!state(page).posting) set(page, { permissions: action.value === "write" ? "write" : "read" }); },
    "direct-connections-load": page => { void loadDirectConnections(page, end); },
    "direct-connections-create": async (page, action: ActionEvent) => {
      const alias = value(action, "alias").trim();
      const permissions = value(action, "permissions") === "write" ? "write" : "read";
      set(page, { alias, permissions });
      return authorize(page, end, "/api/direct-connections", { provider: "gmail", alias, permissions });
    },
    "direct-connections-reconnect": async (page, action) => {
      const id = action.data.id;
      if (!id || !state(page).inventory?.connections.some(account => account.id === id)) return;
      return authorize(page, end, `/api/direct-connections/${encodeURIComponent(id)}/reconnect`, {});
    },
    "direct-connections-remove": async (page, action) => {
      const id = action.data.id;
      const account = state(page).inventory?.connections.find(item => item.id === id);
      if (!account || state(page).posting || !page.confirm(`Disconnect Gmail for ${account.alias || account.account || "this account"}? Your runs will lose access through this connection.`)) return;
      const request = generation;
      set(page, { posting: true, error: "", authorizationUrl: "" });
      try {
        await page.api.del(`/api/direct-connections/${encodeURIComponent(id)}`, {});
        if (request !== generation) return;
        set(page, { posting: false });
        await loadDirectConnections(page, end);
      } catch (error) {
        if (request !== generation) return;
        if (expired(error)) { end(page); return; }
        set(page, { posting: false, error: reason(error, "Gmail could not be disconnected. Please try again.") });
      }
    },
  };
}
