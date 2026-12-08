// A person's own application connections as Activity → Settings → Connections reads them
// (type-only). The routes are src/web/activity-connections.js over
// src/gateway/activity-connections.js and src/gateway/composio-inventory.js:
//
//   GET    /activity/<id>/api/connections                      ConnectionInventory
//   GET    /activity/<id>/api/connections/apps?query=&cursor=  ConnectionApps (SDK mode only)
//   POST   /activity/<id>/api/connections {app, alias}         CreatedConnection (with X-CG-CSRF)
//   DELETE /activity/<id>/api/connections/<accountId>          DeletedConnection (with X-CG-CSRF)
//   POST   /activity/<id>/api/connections/<accountId>/reconnect CreatedConnection (with X-CG-CSRF)
//   POST   /activity/<id>/api/connections/reconnects           SettledReconnects (with X-CG-CSRF)
//   PUT    /activity/<id>/api/connections/<accountId>/alias    RenamedConnection (with X-CG-CSRF), body { alias }
//
// A refusal is `{ error }` in words for the person. Nothing here is a secret: an account is named by
// its alias and its provider's display name or address. Every field a page reads is checked again
// in ui/activity/settings/connections.ts, so an older or partial answer renders rather than breaks.

/** "sdk": the organization's Composio SDK (accounts can be added here); "personal": the person's own token. */
export type ConnectionMode = "sdk" | "personal";

/** "ready" and "partial" list accounts; the other states say why there is nothing to list. */
export type ConnectionState = "ready" | "partial" | "unconfigured" | "unavailable" | "error";

/** One connected account of one application. */
export interface ConnectionAccount {
  /** The application's slug ("gmail", "hubspot", …). */
  app: string;
  id: string;
  alias: string;
  /** The provider's display name or address of the account, "" when it gave none. */
  account: string;
  /** "ACTIVE", "DISABLED", "UNKNOWN" or the provider's own word. */
  status: string;
  isDefault: boolean;
  accountType?: string;
  /** Only an account verified as the person's own private one may be deleted here. */
  canDelete?: boolean;
  /** Its sign-in has lapsed and a new one can take its place (the person's own private account, SDK mode). */
  canReconnect?: boolean;
  /** This account is the new sign-in for the account with that id, until it takes its place. */
  replaces?: string;
  /** Its alias can be changed here (the person's own private account, SDK mode). */
  canRename?: boolean;
}

export interface ConnectionInventory {
  mode: ConnectionMode | string;
  state: ConnectionState | string;
  message?: string;
  accounts: ConnectionAccount[];
  deleteMessage?: string;
  /** New accounts can be connected from this page (SDK mode, configured and licensed). */
  canAdd?: boolean;
  /** A reconnected account is active and waits to take its lapsed account's place: ask for SettledReconnects. */
  reconnectPending?: boolean;
  policy?: { multiAccount: boolean; maxAccountsPerToolkit: number };
}

/** One application of the catalog. */
export interface ConnectionApp {
  slug: string;
  name?: string;
  description?: string;
  /** A logo on the provider's CDN (https://logos.composio.dev or https://assets.composio.dev). */
  logo?: string;
  canConnect?: boolean;
  /** Why it cannot be connected, or a note about it ("" for none). */
  reason?: string;
}

/** One page of the catalog; `nextCursor` asks for the next one. */
export interface ConnectionApps { apps: ConnectionApp[]; nextCursor: string | null }

/** Where the person authorizes the new account (https://connect.composio.dev/…). */
export interface CreatedConnection { redirectUrl: string }

export interface DeletedConnection { deleted: true }

/** How many lapsed accounts were replaced by their new sign-in; `notice` when something is worth saying. */
export interface SettledReconnects { replaced: number; notice?: string }

/** The alias the account has now. */
export interface RenamedConnection { alias: string }
