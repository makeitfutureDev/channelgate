import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getSettings } from "../config/settings.js";
import { getUser } from "../config/store.js";
import { logEvent } from "../util/logger.js";
import { readBoundedBytes } from "../util/bounded-bytes.js";
import { revokeRemoteMcpServer } from "../mcp/remote-mcp-registry.js";
import { DIRECT_PROVIDERS, directProvider, directServerName, type DirectPermissions, type DirectProvider, type ManagedConnection } from "./direct-providers.ts";
import { openDirect, sealDirect } from "./direct-oauth-crypto.ts";
import { directRows, directRow, insertDirect, updateDirect, deleteDirect, saveOAuthFlow, oauthFlow, consumeOAuthFlow, type DirectRow } from "./direct-connections-store.ts";

export class DirectConnectionError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
interface Credential {
  alias: string; account: string; subject: string; permissions: DirectPermissions;
  accessToken: string; refreshToken: string; expiresAt: number; scopes: string[]; clientFingerprint: string;
}
interface Flow {
  provider: string; id: string; revision: number | null; verifier: string; alias: string; permissions: DirectPermissions;
  redirectUri: string; clientFingerprint: string;
}
type Services = { fetch?: typeof fetch; settings?: () => Record<string, unknown> };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const binding = (row: Pick<DirectRow, "id" | "owner_id" | "provider">) => JSON.stringify(["connection", row.id, row.owner_id, row.provider]);
const dataOf = (row: DirectRow) => openDirect<Credential>(row.data, binding(row));
const flowBinding = (hash: string, owner: string) => JSON.stringify(["flow", hash, owner]);
export const DIRECT_CALLBACK_PATH = "/activity/direct-connections/callback";
function fail(message: string, status = 400): never { throw new DirectConnectionError(message, status); }
function client(provider: DirectProvider, services: Services = {}) {
  const settings = (services.settings || getSettings)();
  const id = String(settings[provider.clientIdSetting] || "").trim();
  const secret = String(settings[provider.clientSecretSetting] || "").trim();
  if (!id || !secret) return null;
  return { id, secret, fingerprint: digest(JSON.stringify([id, secret])) };
}
async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  try { return JSON.parse((await readBoundedBytes(response, 128 * 1024)).toString("utf8")); }
  catch { return fail("The connection provider returned an invalid response.", 502); }
}
async function tokenRequest(provider: DirectProvider, fields: Record<string, string>, services: Services) {
  const app = client(provider, services);
  if (!app) return fail("An administrator must configure the Google Workspace application first.", 503);
  let response: Response;
  try {
    response = await (services.fetch || fetch)(provider.tokenUrl, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...fields, client_id: app.id, client_secret: app.secret }) });
  } catch { return fail("The connection provider could not be reached. Try again.", 503); }
  const value = await jsonResponse(response);
  if (!response.ok) return fail(value.error === "invalid_grant" ? "Your Google sign-in expired or was revoked. Reconnect your account." : "Google authorization failed. Check the application setup and try again.", value.error === "invalid_grant" ? 401 : 502);
  if (typeof value.access_token !== "string" || !value.access_token || value.access_token.length > 16_384
      || typeof value.expires_in !== "number" || value.expires_in <= 0 || !Number.isFinite(value.expires_in)) {
    return fail("The connection provider returned invalid credentials.", 502);
  }
  return value;
}
function owned(ownerId: string, id: string): DirectRow {
  return directRow(ownerId, id) || fail("This connection is unavailable.", 404);
}
async function activeOwner(ownerId: string): Promise<void> {
  const user = await getUser(ownerId);
  if (!user || !(user.isAdmin || user.approved)) fail("Your account can no longer use connections.", 403);
}
export async function directInventory(ownerId: string, origin: string, services: Services = {}) {
  await activeOwner(ownerId);
  return {
    providers: DIRECT_PROVIDERS.map(provider => ({ id: provider.id, name: provider.name, configured: Boolean(client(provider, services)), callbackUrl: origin + DIRECT_CALLBACK_PATH })),
    connections: directRows(ownerId).map(row => {
      const data = dataOf(row), app = client(directProvider(row.provider), services);
      return { id: row.id, provider: row.provider, account: data.account, alias: data.alias, permissions: data.permissions,
        status: row.status === "connected" && app?.fingerprint === data.clientFingerprint ? "connected" : "reconnect" };
    }),
  };
}
export async function beginDirectOAuth(input: { ownerId: string; sessionId: string; origin: string; provider: string; alias?: string; permissions?: string; connectionId?: string }, services: Services = {}) {
  await activeOwner(input.ownerId);
  if (!DIRECT_PROVIDERS.some(item => item.id === input.provider)) fail("This direct connection is not supported.");
  const provider = directProvider(input.provider), app = client(provider, services);
  if (!app) return fail("An administrator must configure the Google Workspace application first.", 503);
  const origin = new URL(input.origin);
  if (origin.origin !== input.origin || !(origin.protocol === "https:" || origin.protocol === "http:" && ["localhost", "127.0.0.1"].includes(origin.hostname))) fail("A secure gateway URL is required.");
  const existing = input.connectionId ? owned(input.ownerId, input.connectionId) : null;
  const previous = existing ? dataOf(existing) : null;
  if (existing && existing.provider !== provider.id) fail("The connection provider cannot change.");
  if (!existing && directRows(input.ownerId).length >= 10) fail("At most ten direct accounts per person.");
  const permissions = previous?.permissions ?? input.permissions ?? "read";
  if (permissions !== "read" && permissions !== "write") fail("Choose read or write access.");
  const alias = previous?.alias ?? String(input.alias || "").trim();
  if (alias.length > 60 || /[\x00-\x1f\x7f]/.test(alias)) fail("Account aliases must be at most 60 characters without control characters.");
  const state = randomBytes(32).toString("base64url"), hash = digest(state), verifier = randomBytes(48).toString("base64url");
  const flow: Flow = { provider: provider.id, id: existing?.id || randomUUID(), revision: existing?.revision ?? null,
    verifier, alias, permissions: permissions as DirectPermissions, redirectUri: input.origin + DIRECT_CALLBACK_PATH, clientFingerprint: app.fingerprint };
  saveOAuthFlow({ state_hash: hash, owner_id: input.ownerId, session_id: input.sessionId, origin: input.origin,
    expires_ms: Date.now() + 10 * 60_000, data: sealDirect(flow, flowBinding(hash, input.ownerId)) });
  const url = new URL(provider.authorizationUrl);
  url.search = new URLSearchParams({ ...provider.authorizationParams, client_id: app.id, redirect_uri: flow.redirectUri, response_type: "code",
    scope: provider.scopes(flow.permissions).join(" "), state, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") }).toString();
  return { authorizationUrl: url.href };
}
// Used only to route Google's fixed callback to the session cookie's path. No code exchange here.
export function directCallbackSession(state: string): string | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(state)) return null;
  return oauthFlow(digest(state))?.session_id ?? null;
}
export async function completeDirectOAuth(input: { ownerId: string; sessionId: string; origin: string; state: string; code: string; authorize: () => Promise<void> }, services: Services = {}) {
  const hash = digest(input.state), stored = oauthFlow(hash);
  if (!stored || stored.owner_id !== input.ownerId || stored.session_id !== input.sessionId || stored.origin !== input.origin) fail("This sign-in expired or belongs to a different session.");
  await input.authorize();
  const flow = openDirect<Flow>(stored.data, flowBinding(hash, input.ownerId)), provider = directProvider(flow.provider);
  if (client(provider, services)?.fingerprint !== flow.clientFingerprint) fail("The application changed. Start sign-in again.");
  if (!consumeOAuthFlow(hash)) fail("This sign-in has already been used.");
  if (!input.code || input.code.length > 8192) fail("Google did not complete authorization. Start sign-in again.");
  const tokens = await tokenRequest(provider, { grant_type: "authorization_code", code: input.code, redirect_uri: flow.redirectUri, code_verifier: flow.verifier }, services);
  const scopes = typeof tokens.scope === "string" ? tokens.scope.split(/\s+/) : [...provider.scopes(flow.permissions)];
  if (provider.scopes(flow.permissions).some(scope => !["openid", "email"].includes(scope) && !scopes.includes(scope))) fail("Google did not grant the requested Gmail access. Start sign-in again.");
  let identity: Record<string, unknown>;
  try {
    const response = await (services.fetch || fetch)(provider.identityUrl, { redirect: "error", signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${tokens.access_token}` } });
    if (!response.ok) throw new Error();
    identity = await jsonResponse(response);
  } catch { return fail("The Google account could not be verified. Start sign-in again.", 502); }
  if (typeof identity.sub !== "string" || typeof identity.email !== "string" || identity.email_verified !== true) fail("A verified Google account is required.");
  await input.authorize(); await activeOwner(input.ownerId);
  if (client(provider, services)?.fingerprint !== flow.clientFingerprint) fail("The application changed. Start sign-in again.");
  const existing = flow.revision === null ? null : owned(input.ownerId, flow.id);
  const previous = existing ? dataOf(existing) : null;
  if (previous && previous.subject !== identity.sub) fail("Reconnect using the same Google account. Use Connect for a different account.");
  const refreshToken = typeof tokens.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : previous?.refreshToken;
  if (!refreshToken || refreshToken.length > 16_384) fail("Google did not provide offline access. Start sign-in again and grant consent.");
  const data: Credential = { alias: flow.alias, account: identity.email, subject: identity.sub, permissions: flow.permissions,
    accessToken: tokens.access_token as string, refreshToken, expiresAt: Date.now() + Number(tokens.expires_in) * 1000, scopes, clientFingerprint: flow.clientFingerprint };
  const row: DirectRow = { id: flow.id, owner_id: input.ownerId, provider: provider.id, status: "connected", revision: 0, data: "" };
  row.data = sealDirect(data, binding(row));
  if (flow.revision === null) insertDirect(row);
  else if (!updateDirect(row, flow.revision)) fail("This connection changed. Start sign-in again.");
  revokeRemoteMcpServer((meta: { authorId: string }) => meta.authorId === input.ownerId, directServerName(row.id, row.provider));
  logEvent("direct_connection_connected", { user: input.ownerId, provider: provider.id, connection: row.id });
}
export async function removeDirectConnection(ownerId: string, id: string): Promise<void> {
  const row = owned(ownerId, id);
  deleteDirect(ownerId, id);
  revokeRemoteMcpServer((meta: { authorId: string }) => meta.authorId === ownerId, directServerName(id, row.provider));
  logEvent("direct_connection_removed", { user: ownerId, provider: row.provider, connection: id });
}
export function directConnectionIdentity(ref: ManagedConnection) {
  const row = owned(ref.ownerId, ref.id), data = dataOf(row);
  return { alias: data.alias, account: data.account, permissions: data.permissions };
}
export function requireDirectReconnect(ref: ManagedConnection, failedAccessToken: string): void {
  const row = directRow(ref.ownerId, ref.id);
  if (!row || row.provider !== ref.provider || dataOf(row).accessToken !== failedAccessToken || !updateDirect({ ...row, status: "reconnect" }, row.revision)) return;
  revokeRemoteMcpServer((meta: { authorId: string }) => meta.authorId === ref.ownerId, directServerName(ref.id, ref.provider));
}
// A per-connection lock covers the network exchange AND the compare-and-set write. No copied tokens.
const refreshing = new Map<string, Promise<string>>();
export async function directAccessToken(ref: ManagedConnection, services: Services = {}): Promise<string> {
  await activeOwner(ref.ownerId);
  const row = owned(ref.ownerId, ref.id), data = dataOf(row), provider = directProvider(row.provider);
  if (row.provider !== ref.provider || row.status !== "connected" || client(provider, services)?.fingerprint !== data.clientFingerprint) fail("Reconnect your Gmail account in Dashboard → Settings → Connections.", 401);
  if (data.expiresAt > Date.now() + 60_000) return data.accessToken;
  const lock = `${ref.ownerId}:${ref.id}`;
  const held = refreshing.get(lock);
  if (held) return held;
  const pending = refreshCredential(row, data, provider, services);
  refreshing.set(lock, pending);
  try { return await pending; } finally { if (refreshing.get(lock) === pending) refreshing.delete(lock); }
}
async function refreshCredential(row: DirectRow, data: Credential, provider: DirectProvider, services: Services): Promise<string> {
  let tokens: Record<string, unknown>;
  try { tokens = await tokenRequest(provider, { grant_type: "refresh_token", refresh_token: data.refreshToken }, services); }
  catch (error) {
    if (error instanceof DirectConnectionError && error.status === 401) updateDirect({ ...row, status: "reconnect" }, row.revision);
    throw error;
  }
  await activeOwner(row.owner_id);
  if (client(provider, services)?.fingerprint !== data.clientFingerprint) fail("The Google application changed. Reconnect your account.", 401);
  const next = { ...data, accessToken: tokens.access_token as string, refreshToken: typeof tokens.refresh_token === "string" && tokens.refresh_token ? tokens.refresh_token : data.refreshToken,
    expiresAt: Date.now() + Number(tokens.expires_in) * 1000 };
  if (!updateDirect({ ...row, data: sealDirect(next, binding(row)) }, row.revision)) fail("This connection changed. Retry with its current sign-in.", 401);
  return next.accessToken;
}
export function managedDirectMcps(ownerId: string): Record<string, { url: string; managedConnection: ManagedConnection }> {
  return Object.fromEntries(directRows(ownerId).filter(row => row.status === "connected").map(row => [directServerName(row.id, row.provider), {
    url: directProvider(row.provider).mcpUrl, managedConnection: { id: row.id, ownerId, provider: row.provider },
  }]));
}
