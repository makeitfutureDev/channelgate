// Vendor facts only. OAuth lifecycle/storage and the MCP relay are provider-independent.
export type DirectPermissions = "read" | "write";
export interface DirectProvider {
  id: string;
  name: string;
  mcpUrl: string;
  authorizationUrl: string;
  tokenUrl: string;
  identityUrl: string;
  clientIdSetting: string;
  clientSecretSetting: string;
  authorizationParams: Readonly<Record<string, string>>;
  scopes: (permissions: DirectPermissions) => readonly string[];
  readTools: readonly string[];
}
const GMAIL: DirectProvider = Object.freeze({
  id: "gmail", name: "Gmail", mcpUrl: "https://gmailmcp.googleapis.com/mcp/v1",
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  identityUrl: "https://openidconnect.googleapis.com/v1/userinfo",
  clientIdSetting: "googleWorkspaceOAuthClientId", clientSecretSetting: "googleWorkspaceOAuthClientSecret",
  authorizationParams: { access_type: "offline", prompt: "consent select_account" },
  readTools: ["search_threads", "get_thread", "get_message", "get_draft", "list_drafts", "list_labels", "list_filters"],
  scopes: (permissions: DirectPermissions) => ["openid", "email", ...(
    permissions === "write" ? ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.compose"]
      : ["https://www.googleapis.com/auth/gmail.readonly"]
  )],
});
export const DIRECT_PROVIDERS: readonly DirectProvider[] = Object.freeze([GMAIL]);
export function directProvider(id: string): DirectProvider {
  const provider = DIRECT_PROVIDERS.find(item => item.id === id);
  if (!provider) throw new Error("This direct connection is not supported.");
  return provider;
}
export interface ManagedConnection { id: string; ownerId: string; provider: string }
export const directServerName = (id: string, provider = "gmail") => `my-${provider}-${id}`;
export function directToolIsRead(provider: string, tool: string): boolean {
  const spec = directProvider(provider), name = tool.startsWith(`${provider}.`) ? tool.slice(provider.length + 1) : tool;
  return spec.readTools.includes(name);
}
export function validManagedConnection(value: unknown): value is ManagedConnection {
  if (!value || typeof value !== "object") return false;
  const v = value as ManagedConnection;
  return typeof v.ownerId === "string" && Boolean(v.ownerId) && v.ownerId.length <= 256
    && typeof v.id === "string" && /^[a-f0-9-]{36}$/.test(v.id)
    && DIRECT_PROVIDERS.some(p => p.id === v.provider);
}
