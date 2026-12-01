// The Teams doctor: one admin-run check of everything a Teams deployment depends on, each with an
// actionable remedy. It is read-only except for the explicit "Reconcile now" an admin may run
// (graph-events.js) — approving an installer is the ordinary Users API, chosen by the admin.
//
//   1. configuration          app id + secret present; tenant id where Graph features need it
//   2. connection             the transport's live state
//   3. bot token              a FRESH Bot Framework client-credentials token (never cached here)
//   4. public endpoint        the configured Public URL reaches THIS daemon's Teams webhook from
//                             here (an unsigned POST must come back 401 from our own handler)
//   5. Graph token + roles    a fresh Graph app token; its `roles` claim is decoded and compared
//                             with what the ENABLED features need
//   6. notification endpoint  with all-message events, the Graph callback path is reachable too
//   7. subscriptions          per-conversation state, the last Graph refusal, the last reconcile
//
// Secrets never leave: no token, secret or clientState is in the report. Error text is Entra's
// own description (AADSTS code + message), which names the wrong field without echoing it.
import { BOT_SCOPE, GRAPH_SCOPE, MULTI_TENANT } from "./auth.js";

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export interface DoctorCheck { id: string; title: string; status: CheckStatus; detail: string; remedy?: string }
export interface DoctorInstaller { userId: string; name: string; scope: string; at: string; approved: boolean; admin: boolean }
export interface DoctorReport {
  at: string;
  ok: boolean;
  appId: string;
  tenantId: string;
  checks: DoctorCheck[];
  graphRoles: string[] | null;
  subscriptions: unknown;
  installers: DoctorInstaller[];
}

export interface TeamsDoctorConfig {
  appId: string;
  appPassword: string;
  tenantId: string;
  publicUrl: string;
  allMessageEvents: boolean;
  filesEnabled: boolean;
  fileDriveIds: string[];
  meetingTranscripts?: boolean;
}

interface TokenProvider { token(): Promise<string> }
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export interface GraphSubscriptionsSurface {
  status(): Promise<{ subscriptions?: Array<{ conversationId: string; active: boolean; lastErrorStatus: number | null }>; lastReconcile?: unknown }>;
  reconcile(options?: { repair?: boolean }): Promise<unknown>;
}
export interface TeamsDoctorDeps {
  config: TeamsDoctorConfig;
  connection?: { connected?: boolean; error?: string } | null;
  graphSubscriptions?: GraphSubscriptionsSurface | null;
  createAuth: (options: { clientId: string; clientSecret: string; tenantId: string; scope: string }) => TokenProvider;
  fetchImpl?: FetchLike;
  installers?: () => Promise<DoctorInstaller[]>;
  now?: () => number;
  timeoutMs?: number;
}

// What each feature needs from Microsoft Graph, as APPLICATION roles in the app token. Message
// events can instead rely on resource-specific consent (RSC) declared in the app manifest, which
// never appears in the token — so a missing tenant-wide role is a warning there, not a failure.
export interface PermissionRequirement { id: string; feature: string; anyOf?: string[]; allOf?: string[]; rsc?: string; note?: string; enabled: (config: TeamsDoctorConfig) => boolean }
export const PERMISSION_REQUIREMENTS: PermissionRequirement[] = [
  { id: "graph-chat-messages", feature: "All-message events in group chats", anyOf: ["ChatMessage.Read.All", "Chat.Read.All", "Chat.ReadWrite.All"], rsc: "ChatMessage.Read.Chat", enabled: c => c.allMessageEvents },
  { id: "graph-channel-messages", feature: "All-message events in channels", anyOf: ["ChannelMessage.Read.All"], rsc: "ChannelMessage.Read.Group", enabled: c => c.allMessageEvents },
  { id: "graph-files", feature: "Group and channel files", anyOf: ["Sites.Selected", "Sites.Read.All", "Files.Read.All", "Sites.ReadWrite.All", "Files.ReadWrite.All"],
    note: "Sites.Selected also needs a grant on each SharePoint site that holds an allowed drive.", enabled: c => c.filesEnabled },
  { id: "graph-transcripts", feature: "Meeting transcripts", allOf: ["OnlineMeetings.Read.All", "OnlineMeetingTranscript.Read.All"],
    note: "Transcripts also need a Teams application access policy that allows this app for the meeting organizers.", enabled: c => c.meetingTranscripts === true },
];

// The claims of a JWT payload — read for `roles` and `tid` only, never verified or kept.
export function decodeTokenClaims(token: string): { roles: string[]; tid: string; appid: string } {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split(".")[1] || "", "base64url").toString("utf8")) as Record<string, unknown>;
    const roles = Array.isArray(payload.roles) ? payload.roles.filter((role): role is string => typeof role === "string").slice(0, 200) : [];
    return { roles: [...new Set(roles)].sort(), tid: typeof payload.tid === "string" ? payload.tid : "", appid: typeof payload.appid === "string" ? payload.appid : "" };
  } catch { return { roles: [], tid: "", appid: "" }; }
}

export function evaluatePermissions(roles: string[], config: TeamsDoctorConfig): DoctorCheck[] {
  const granted = new Set(roles.map(role => role.toLowerCase()));
  const has = (role: string) => granted.has(role.toLowerCase());
  return PERMISSION_REQUIREMENTS.map(req => {
    const enabled = req.enabled(config);
    const ok = req.allOf ? req.allOf.every(has) : (req.anyOf || []).some(has);
    const wanted = req.allOf ? req.allOf.join(" + ") : (req.anyOf || []).join(" or ");
    const missing = req.allOf ? req.allOf.filter(role => !has(role)).join(", ") : wanted;
    const title = `Graph permission: ${req.feature}`;
    if (!enabled) return { id: req.id, title, status: "skip" as CheckStatus, detail: `Feature off. ${ok ? "Already granted" : `Needs ${wanted}`} if you turn it on.` };
    if (ok) return { id: req.id, title, status: "ok" as CheckStatus, detail: `Granted (${(req.allOf || req.anyOf || []).filter(has).join(", ")}).${req.note ? ` ${req.note}` : ""}` };
    if (req.rsc) {
      return { id: req.id, title, status: "warn" as CheckStatus,
        detail: `No tenant-wide ${wanted}. Subscriptions rely on resource-specific consent (${req.rsc}) in each conversation.`,
        remedy: `Keep ${req.rsc} in the app manifest and reinstall the app in each conversation, or grant the application permission ${req.anyOf?.[0]} in Entra ID → App registrations → API permissions and select "Grant admin consent".` };
    }
    return { id: req.id, title, status: "fail" as CheckStatus, detail: `Missing ${missing}.`,
      remedy: `In Entra ID → App registrations → this app → API permissions, add the Microsoft Graph application permission${req.allOf ? "s" : ""} ${missing}, then select "Grant admin consent".${req.note ? ` ${req.note}` : ""}` };
  });
}

const AADSTS_REMEDIES: Array<[RegExp, string]> = [
  [/AADSTS7000215/, "The client secret is wrong. Create a new client secret for the app registration and paste its VALUE (not its ID) in Client secret."],
  [/AADSTS7000222/, "The client secret has expired. Create a new one in Entra ID → App registrations → Certificates & secrets and paste it in Client secret."],
  [/AADSTS700016/, "The application ID is not registered in this tenant. Check Application (client) ID, and leave Tenant ID blank only for a multi-tenant bot."],
  [/AADSTS90002|AADSTS900023|AADSTS90013/, "The tenant ID is not a valid Microsoft Entra tenant. Paste the Directory (tenant) ID of the app registration."],
  [/AADSTS7000112|AADSTS700024/, "The app registration is disabled or its credentials were revoked. Check it in Entra ID."],
];
export function tokenRemedy(message: string): string {
  for (const [pattern, remedy] of AADSTS_REMEDIES) if (pattern.test(message)) return remedy;
  return "Check Application (client) ID, Client secret and Tenant ID in this card, then Save and Connect.";
}
// Entra's description is useful; anything that could carry a credential-shaped value is not.
const safeError = (error: unknown): string => String((error as Error)?.message || error || "unknown error")
  .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[token]").slice(0, 400);

async function probe(fetchImpl: FetchLike, url: string, timeoutMs: number): Promise<{ status: number; error?: string; location?: string }> {
  try {
    const res = await fetchImpl(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", "user-agent": "ChannelGate-TeamsDoctor" }, body: "{}" });
    try { await res.body?.cancel(); } catch { /* nothing to drain */ }
    return { status: res.status, location: res.headers?.get?.("location") || "" };
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown; message?: unknown } })?.cause;
    const reason = typeof cause?.code === "string" && cause.code ? cause.code
      : typeof cause?.message === "string" && cause.message ? cause.message
        : (error as Error)?.name === "TimeoutError" ? "timed out" : (error as Error)?.message || "network error";
    return { status: 0, error: String(reason).slice(0, 80) };
  }
}

export async function runTeamsDoctor({ config, connection = null, graphSubscriptions = null, createAuth, fetchImpl = fetch as FetchLike, installers = async () => [], now = Date.now, timeoutMs = 8_000 }: TeamsDoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck) => { checks.push(check); return check; };
  const appId = String(config.appId || "").trim();
  const tenant = String(config.tenantId || "").trim();
  const singleTenant = Boolean(tenant) && tenant.toLowerCase() !== MULTI_TENANT;
  const graphWanted = config.allMessageEvents || config.filesEnabled || config.meetingTranscripts === true;

  // 1. Configuration
  const configured = Boolean(appId && config.appPassword);
  add(configured
    ? { id: "config", title: "Configuration", status: graphWanted && !singleTenant ? "fail" : "ok",
      detail: graphWanted && !singleTenant ? "Graph features are on, but no tenant ID is set." : `Application ${appId}${singleTenant ? `, tenant ${tenant}` : ", multi-tenant"}.`,
      ...(graphWanted && !singleTenant ? { remedy: "Paste the Directory (tenant) ID: Microsoft Graph application tokens are issued by your own tenant, never by the shared Bot Framework tenant." } : {}) }
    : { id: "config", title: "Configuration", status: "fail", detail: !appId ? "No application (client) ID." : "No client secret.",
      remedy: "Fill Application (client) ID and Client secret in this card (from `teams app create`), Save, then Connect." });

  // 2. Connection
  add(connection?.connected
    ? { id: "connection", title: "Teams connection", status: "ok", detail: "Connected." }
    : { id: "connection", title: "Teams connection", status: configured ? "warn" : "skip",
      detail: connection?.error ? `Not connected: ${safeError(connection.error)}` : "Not connected.",
      ...(configured ? { remedy: "Select Connect in this card after fixing any failure below." } : {}) });

  // 3. Bot token
  if (configured) {
    try {
      await createAuth({ clientId: appId, clientSecret: config.appPassword, tenantId: tenant || MULTI_TENANT, scope: BOT_SCOPE }).token();
      add({ id: "bot-token", title: "Bot Framework token", status: "ok", detail: "Microsoft Entra issued a Bot Framework token for this app." });
    } catch (error) {
      const message = safeError(error);
      add({ id: "bot-token", title: "Bot Framework token", status: "fail", detail: message, remedy: tokenRemedy(message) });
    }
  } else add({ id: "bot-token", title: "Bot Framework token", status: "skip", detail: "Configure the app first." });

  // 4. Public endpoint
  const base = String(config.publicUrl || "").replace(/\/+$/, "");
  let publicOk = false;
  if (!base) {
    add({ id: "endpoint", title: "Messaging endpoint", status: "fail", detail: "No Public URL is set, so Azure has nowhere to deliver Teams messages.",
      remedy: "Set Settings → Public URL to this gateway's public HTTPS address and register <Public URL>/api/teams/messages as the bot's messaging endpoint." });
  } else if (!/^https:\/\//i.test(base)) {
    add({ id: "endpoint", title: "Messaging endpoint", status: "fail", detail: `The Public URL ${base} is not HTTPS; Azure Bot Service only delivers to HTTPS.`,
      remedy: "Serve the gateway over HTTPS (a reverse proxy or a persistent tunnel) and set that address as the Public URL." });
  } else {
    const url = `${base}/api/teams/messages`;
    const result = await probe(fetchImpl, url, timeoutMs);
    if (result.status === 401) { publicOk = true; add({ id: "endpoint", title: "Messaging endpoint", status: "ok", detail: `${url} reached this gateway and refused an unsigned request, as it must.` }); }
    else if (result.status === 503) { publicOk = true; add({ id: "endpoint", title: "Messaging endpoint", status: "warn", detail: `${url} reached this gateway, but its Teams transport is not connected.`, remedy: "Select Connect in this card." }); }
    else if (result.status >= 300 && result.status < 400) add({ id: "endpoint", title: "Messaging endpoint", status: "fail", detail: `${url} answered with a redirect (${result.status}); Azure does not follow redirects.`, remedy: "Use the final HTTPS address as the Public URL, without redirects." });
    else if (result.status) add({ id: "endpoint", title: "Messaging endpoint", status: "fail", detail: `${url} answered ${result.status}; that is not this gateway's Teams handler.`, remedy: "Make the reverse proxy or tunnel forward /api/teams/messages (and /api/teams/notifications) to ChannelGate unchanged." });
    else add({ id: "endpoint", title: "Messaging endpoint", status: "fail", detail: `${url} could not be reached from this server (${result.error}).`,
      remedy: "Check DNS, the certificate and the tunnel or proxy. If Teams messages do arrive, this server may just be unable to reach its own public address (hairpin NAT); test the URL from outside." });
  }

  // 5. Graph token and roles
  let graphRoles: string[] | null = null;
  if (!configured) add({ id: "graph-token", title: "Microsoft Graph token", status: "skip", detail: "Configure the app first." });
  else if (!singleTenant) add({ id: "graph-token", title: "Microsoft Graph token", status: graphWanted ? "fail" : "skip", detail: "Graph needs the tenant ID of the app registration.", ...(graphWanted ? { remedy: "Paste the Directory (tenant) ID in this card." } : {}) });
  else {
    try {
      const claims = decodeTokenClaims(await createAuth({ clientId: appId, clientSecret: config.appPassword, tenantId: tenant, scope: GRAPH_SCOPE }).token());
      graphRoles = claims.roles;
      add({ id: "graph-token", title: "Microsoft Graph token", status: "ok", detail: claims.roles.length ? `Granted application permissions: ${claims.roles.join(", ")}.` : "Issued, with no application permissions granted." });
    } catch (error) {
      const message = safeError(error);
      add({ id: "graph-token", title: "Microsoft Graph token", status: graphWanted ? "fail" : "warn", detail: message, remedy: tokenRemedy(message) });
    }
  }
  if (graphRoles) for (const check of evaluatePermissions(graphRoles, config)) add(check);
  if (config.filesEnabled && !(config.fileDriveIds || []).length) add({ id: "file-drives", title: "Allowed drives", status: "warn", detail: "File access is on but no drive is allowed, so no group or channel file can be read.", remedy: "List the SharePoint drive IDs the gateway may read in this card." });

  // 6. Graph notification endpoint and 7. subscriptions
  let subscriptions: unknown = null;
  if (config.allMessageEvents) {
    if (base && /^https:\/\//i.test(base) && publicOk) {
      const url = `${base}/api/teams/notifications`;
      const result = await probe(fetchImpl, url, timeoutMs);
      add(result.status === 400
        ? { id: "notifications", title: "Graph notification endpoint", status: "ok", detail: `${url} reached this gateway's Graph handler.` }
        : result.status === 503
          ? { id: "notifications", title: "Graph notification endpoint", status: "warn", detail: `${url} reached this gateway, but all-message events are not running.`, remedy: "Save with all-message events on and select Connect." }
          : { id: "notifications", title: "Graph notification endpoint", status: "fail", detail: `${url} ${result.status ? `answered ${result.status}` : `could not be reached (${result.error})`}.`, remedy: "Forward /api/teams/notifications to ChannelGate like /api/teams/messages." });
    }
    if (graphSubscriptions) {
      try {
        const state = await graphSubscriptions.status();
        subscriptions = state;
        const rows = Array.isArray(state.subscriptions) ? state.subscriptions : [];
        const refused = rows.filter(row => row.lastErrorStatus === 403 || row.lastErrorStatus === 401);
        const active = rows.filter(row => row.active).length;
        const last = state.lastReconcile as { ok?: boolean; at?: string; missing?: unknown[]; orphaned?: unknown[]; error?: string } | null | undefined;
        const lastText = !last ? "Not reconciled with Graph's list yet." : last.ok === false && last.error ? `Last reconcile ${last.at}: ${last.error}.`
          : `Last reconcile ${last?.at}: ${last?.missing?.length || 0} missing, ${last?.orphaned?.length || 0} orphaned.`;
        add({ id: "subscriptions", title: "Graph subscriptions", status: refused.length || last?.ok === false ? "warn" : "ok",
          detail: `${active} of ${rows.length} conversation subscription(s) active. ${refused.length ? `${refused.length} refused by Graph (permission). ` : ""}${lastText}`,
          ...(refused.length ? { remedy: "Graph refused these conversations: grant the message permission above, or reinstall the app in each so its resource-specific consent applies." }
            : last?.ok === false ? { remedy: "Grant the Graph permission to read subscriptions (any granted message permission allows listing this app's own), then Reconcile now." } : {}) });
      } catch { add({ id: "subscriptions", title: "Graph subscriptions", status: "warn", detail: "Subscription status unavailable." }); }
    } else add({ id: "subscriptions", title: "Graph subscriptions", status: "skip", detail: "All-message events are not running in this process (connect Teams first)." });
  }

  let installerList: DoctorInstaller[] = [];
  try { installerList = await installers(); } catch { installerList = []; }
  return {
    at: new Date(now()).toISOString(),
    ok: !checks.some(check => check.status === "fail"),
    appId, tenantId: singleTenant ? tenant : "",
    checks, graphRoles, subscriptions, installers: installerList,
  };
}
