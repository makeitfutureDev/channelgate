// Express app factory. Slice 1 mounts only health + static hosting of the admin UI;
// the admin REST API is added in Slice 5. Deps are injected so the app stays testable.
import express from "express";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getEngineHealth } from "../engines/engine-health.js";
import { gatewayRoot } from "../config/paths.js";
import { effectiveWorkDir } from "../gateway/folders.js";
import { resolveRuntime } from "../runtimes/resolve.js";
import { buildResumeCommand } from "../gateway/resume-command.ts";
import { effectiveMeta } from "../gateway/run.js";
import { listChannels, getUser } from "../config/store.js";
import { createAdminRouter } from "./routes/admin.js";
import { htmlNoTransform } from "./html-no-transform.ts";
import { mountSkillsPublicRoutes } from "./skills-mcp.js";
import { triggerSourceSync } from "../gateway/skills/index.js";
import { createRunsRouter } from "./routes/runs.js";
import { automationTarget, postDirectMessage, asConnector } from "../platforms/notify.js";
import { liveConnector, transportStates } from "../platforms/live.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel, platformService } from "../platforms/registry.js";
import { createFileEditorRouter } from "./file-editor.js";
import { createFileDownloadRouter } from "./file-download.js";
import { createPublicFileRouter } from "./public-files.js";
import { createApprovalLinkRouter } from "./routes/approve.js";
import { createFileUploadRouter } from "./file-upload.js";
import { createConversationSettingsRouter } from './conversation-settings.js';
import { createActivityRouter, createActivityBrowserLoginHandler } from "./activity.js";
import { getSessionMap, getSessionRuntime, getSessionEngine } from "../gateway/sessions.js";
import { poolStats } from "../engines/session-pool.js";
import { getAppleAppIds, getEmailAccountsEnabled, getEngine, getPublicUrl, isEngineEnabled, voiceCallsAvailable } from "../config/settings.js";
import { resumeCommandFor } from "../engines/registry.js";
import { createAdminAuthRouter } from "./admin-auth.js";
import { authMiddleware, noPasswordLockdown, handleLogin, handleLogout, authEnabled, isAuthenticated, isApiPath, isOpenPath } from "./auth.js";
import { isLoopbackHost, hostAllowed, timingSafeEqualStr } from "./security.js";
import { dropCounts } from "../util/drops.js";
import { requestApproval } from "../gateway/approvals.ts";
import { canEditChannelFiles } from "../gateway/channel-files.ts";
import { runUpdateSmoke } from "../gateway/update-smoke.js";
import { webErrorHandler } from "./error-handler.ts";
import { resumePage } from "./resume-page.ts";
import { callsReleaseSession, dashboardHealth, dashboardState, recordServedAnchors } from "./dashboard-release.ts";
import { callsViewAssets } from "./calls-view-assets.ts";
import { runningRevision, startUpdate } from "../gateway/updater.js";
import { publicUpdateState, readUpdateStatus } from "../gateway/update-state.js";
import { activityLayout } from "./activity-layout.ts";
import { adminAssets, adminShellResponse, assetVersion } from "./admin-assets.ts";
import { isAdminShellPath } from "./admin-paths.ts";
import { createStaticFiles } from "./static-files.ts";
import { createUiAssets, serveUiRelease, uiAssets, uiViewHealth } from "./ui-assets.ts";
import { epochGate, releaseHeaders } from "./ui-headers.ts";
import { pageAdmitted } from "./activity-boot.ts";
import { automationBoardModuleSource } from "./automation-board.js";
import { handleDriveSyncIpc } from "../gateway/drivesync.js";
import { searchAgentDirectory } from "../gateway/agent-directory.js";
import { requestSkillSwap } from "../gateway/skill-runtime.js";
import { CREDENTIAL_NOTICE_IPC, postCredentialNotice } from "../gateway/credential-tools.ts";
import { APP_CONNECTIONS_IPC, handleAppConnections } from "../gateway/app-connection-tools.ts";
import { verifyGatewayCapability } from "../gateway/mcp-capability.js";
import { withCapabilityLiveness } from "../gateway/capability-liveness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "..", "..", "public");
const adminShell = "index.html";

// The origin the browser loaded the admin shell from, as its narrowed script-src names it, or null
// (the shell then keeps 'self'). Only when it is known: the request's Host is the configured
// publicUrl's host, so the browser asked for that address (a proxy or tunnel that keeps the Host,
// as Cloudflare's does), exactly as the Activity router decides its origin. A loopback or other
// allowed Host is not enough: a reverse proxy that rewrites the Host to its upstream address (nginx
// without `proxy_set_header Host`) would make the policy name an origin the page is not on, and
// every admin script would be refused.
function shellOriginFor(req) {
  if (!hostAllowed(req)) return null;
  let base;
  try { base = new URL(getPublicUrl()); } catch { return null; }
  if (base.username || base.password || !["", "/"].includes(base.pathname) || base.search || base.hash) return null;
  return String(req.headers.host || "").toLowerCase() === base.host.toLowerCase() ? base.origin : null;
}

// The non-identifying half of the Slack manager's snapshot: is this daemon actually attached to
// Slack right now, and in which lifecycle state (connected | connecting | disconnected | error)?
// This is what /api/health serves an unauthenticated liveness probe. It deliberately drops the
// workspace/bot identity and the connect error string. A manager that is missing entirely (early
// boot, tests) reports the truthful pessimistic answer rather than an absent field: a monitor that
// reads no state at all has to guess, and guessing "down" is how a restart loop starts.
function slackLiveness(slack) {
  const snap = slack?.snapshot?.();
  return { status: snap?.status ?? "disconnected", connected: snap?.connected === true };
}

// Each running chat transport's connection state for an identified health caller, labelled for
// the self-updater's messages. The updater requires every transport connected before its restart
// to be connected again after it.
function transportLiveness() {
  return Object.fromEntries(Object.entries(transportStates()).map(([id, state]) => [id, { label: platformLabel(id), ...state }]));
}

export function createWebApp({
  slack,
  transports = null,
  adminIdentityDelivery = null,
  adminSlackIdentityLookup = null,
  backgroundJobs,
  restartCoordinator,
  updateSmoke = runUpdateSmoke,
  startGatewayUpdate = startUpdate,
  // Container-runtime health (v0.8). Injected by src/server.js, which owns the lazy, never-throwing
  // load of the backend; the default keeps every other caller (and the tests) honest about the fact
  // that nothing is wired rather than pretending the feature is off.
  containerRuntimeStatus = async () => ({ ok: false, enabled: false, cli: "", reason: "container runtime is not wired in this process", running: 0 }),
  // Channel-to-channel agent mail (gateway/agent-mail.js), injected by src/server.js; absent in
  // every other process, where the internal route answers 503 rather than pretending.
  sendAgentMail = null,
  // The direct message's conversation tools (gateway/dm-conversations.ts), injected the same way.
  dmConversations = null,
  // Tests only: an in-memory dashboard release source (ui-assets.ts UiAnchorSource) instead of
  // the served anchor commit. Never read from the environment.
  uiSource = /** @type {import("./ui-assets.ts").UiAnchorSource | null} */ (null),
} = {}) {
  const app = express();
  // Express matches mount paths case-INsensitively by default, while every guard below tests the
  // literal path: "/API/settings" would reach the /api router having skipped the Host/Origin guard,
  // the no-password lockdown and the 401 branch. Case-sensitive routing makes a case variant a plain
  // 404, and the guards lowercase on their own as a second layer (src/web/auth.js isApiPath).
  app.set("case sensitive routing", true);
  // Baseline response headers for everything this process serves. Pages that need a stricter or
  // different policy (the grant pages, /approve) set their own on top; the admin shell and the
  // login page get a Content-Security-Policy in their handlers below.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    next();
  });
  // An HTML page is served as written: a proxy in front may not rewrite it (./html-no-transform.ts).
  app.use(htmlNoTransform);
  // Identifies this exact daemon process. The update UI compares the value returned by the old
  // process with /api/health while polling, so a restart is observable even when it happens
  // entirely between two health requests (and the browser never sees a failed request).
  const instanceId = randomUUID();
  // This process serves the dashboards: keep the commits it served, so tabs survive a restart.
  recordServedAnchors();
  // The run API accepts inline base64 files, so its router parses its own (larger) body — skip the
  // small app-wide parser for /api/runs, which would otherwise reject those payloads up front.
  // The skill catalog's own MCP endpoint (bearer access tokens) and the GitHub push webhook (HMAC
  // over the raw body). Both authenticate themselves and are mounted before the admin session
  // middleware and the shared JSON parser (the webhook needs the raw bytes).
  mountSkillsPublicRoutes(app, { triggerSync: (id) => triggerSourceSync(id) });
  // Apple's app-site association: iOS fetches it (through Apple's CDN) to let the ChannelGate
  // iPhone app use this host's Activity passkeys. Public by design, no redirect, plain JSON; a
  // deployment that configured no app id answers 404 so the CDN never caches a wrong file.
  app.get("/.well-known/apple-app-site-association", (_req, res) => {
    const apps = getAppleAppIds();
    res.set("Cache-Control", apps.length ? "public, max-age=3600" : "no-store");
    res.type("application/json");
    if (!apps.length) return res.status(404).send(JSON.stringify({ error: "No Apple app identifiers are configured on this gateway." }));
    return res.send(JSON.stringify({ webcredentials: { apps } }));
  });

  const jsonParser = express.json({ limit: "1mb" });
  const parsesOwnBody = (p) => p.startsWith("/api/runs") || p.startsWith("/file-download") || p.startsWith("/file-editor") || p.startsWith("/file-upload") || p.startsWith("/conversation-settings") || p.startsWith("/activity") || p.startsWith("/approve/") || p.startsWith("/f/") || p === "/api/skills/webhook/github" || p === "/mcp/skills";
  app.use((req, res, next) => (parsesOwnBody(req.path.toLowerCase()) ? next() : jsonParser(req, res, next)));

  // Auth: login/logout are always reachable; everything else is gated when ADMIN_PASSWORD is set.
  app.post("/api/login", handleLogin);
  app.post("/api/logout", handleLogout);

  // Same-machine IPC guard for /internal/*: the gateway MCP server (a child process on this
  // host) calls these over 127.0.0.1 with the per-process secret. Both are required — even on a
  // deliberately non-loopback bind these endpoints never serve network callers.
  const internalForbidden = (req) => {
    const secret = process.env.CG_APPROVAL_SECRET || "";
    if (!secret || !timingSafeEqualStr(String(req.headers["x-cg-secret"] || ""), secret)) return true;
    return !isLoopbackHost(req.socket?.remoteAddress);
  };

  // Internal IPC (not behind admin auth): the gateway MCP server's run_in_background tool calls
  // this to hand a long-running shell job to the daemon. The daemon tracks it and, on completion,
  // re-injects a turn into the same thread to continue automatically. Localhost + shared secret.
  app.post("/internal/background", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    if (!backgroundJobs) return res.json({ ok: false, error: "background jobs unavailable" });
    try {
      res.json(await backgroundJobs.start(req.body || {}));
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  });

  // Safe lifecycle hand-off for the gateway MCP restart tool. The coordinator responds
  // immediately, lets the requesting turn finish, then checks all daemon work repeatedly before
  // it begins shutdown. Same-machine signed IPC, like background jobs and approvals.
  app.post("/internal/restart", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    if (!restartCoordinator) return res.json({ ok: false, error: "safe restart is unavailable" });
    try {
      const result = restartCoordinator.request(req.body || {});
      res.status(result.conflict ? 409 : 202).json(result);
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  });

  // The gateway MCP server's sync_channel_drive tool: start (or report) one channel's Drive sync
  // pass in the daemon. The channel comes from the tool's capability-verified context.
  app.post("/internal/drivesync", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    try {
      res.json(await handleDriveSyncIpc(req.body || {}));
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  });

  // The gateway MCP server's use_skill tool on the host stdio path: ask the LIVE turn for this
  // thread how to honor a skill's preferred model (src/gateway/skill-runtime.js). Container runs
  // reach the same service in-process through the socket server.
  app.post("/internal/skill-swap", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    try {
      const { slug, threadKey, name } = req.body || {};
      res.json(await requestSkillSwap({ slug, threadKey, name }));
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  });

  // Live connector reads for host stdio tools. Socket-backed tools use the same daemon service.
  app.post("/internal/agent-directory", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    try {
      const { query, limit, offset, createdBy, channelId } = req.body || {};
      res.json(await searchAgentDirectory({ query, limit, offset, createdBy, channelId }));
    } catch {
      res.status(503).json({ ok: false, error: "Agent discovery is unavailable." });
    }
  });

  // Host stdio tools' path for channel-to-channel agent mail; socket-backed tools use the same
  // daemon service in-process. Same rotating secret as approvals.
  app.post("/internal/agent-mail", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    if (typeof sendAgentMail !== "function") return res.status(503).json({ ok: false, error: "Agent messaging is unavailable." });
    try {
      const { action, channelId, slug, createdBy, threadKey, origin, to, message } = req.body || {};
      res.json(await sendAgentMail({ ...(action ? { action } : {}), channelId, slug, createdBy, threadKey, ...(origin !== undefined ? { origin } : {}), ...(to !== undefined ? { to } : {}), message }));
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // Host stdio tools' path for the direct message's conversation tools; socket-backed tools use
  // the same daemon handler in-process. Only the named fields cross: the handler decides from the
  // run identity and never from anything else a caller adds.
  app.post("/internal/conversations", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    if (typeof dmConversations !== "function") return res.status(503).json({ ok: false, error: "Your conversations cannot be reached right now." });
    try {
      const { action, channelId, slug, createdBy, threadKey, principalTrusted, origin, id, channel, request, status, query, limit, everything } = req.body || {};
      res.json(await dmConversations({ action, channelId, slug, createdBy, threadKey, principalTrusted, origin, id, channel, request, status, query, limit, everything }));
    } catch {
      res.status(500).json({ ok: false, error: "The request could not be handled." });
    }
  });

  // Host stdio tools' path for the thread notice a new self-service token is announced with
  // (gateway/credential-tools.ts); socket-backed tools reach the same function in-process. Only
  // the named fields cross, and the daemon writes the text: a caller chooses no wording.
  app.post(`/internal/${CREDENTIAL_NOTICE_IPC}`, async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    try {
      const { channelId, threadKey, createdBy, kind, name, id } = req.body || {};
      res.json(await postCredentialNotice({ channelId, threadKey, createdBy, kind, name, id }));
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  });

  // Host stdio tools' path to the author's own application connections (gateway/
  // app-connection-tools.ts): only the named fields cross, and the daemon decides and audits.
  app.post(`/internal/${APP_CONNECTIONS_IPC}`, async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    try {
      const { action, createdBy, id, channelId, threadKey, origin, toolset, principalTrusted } = req.body || {};
      res.json(await handleAppConnections({ action, createdBy, id, channelId, threadKey, origin, toolset, principalTrusted }));
    } catch {
      res.json({ ok: false, error: "The request could not be handled." });
    }
  });

  // The host stdio gateway MCP server (an admin `/sudo` turn's control plane, a child of the
  // engine) asks here, on every tool call, whether its run capability is still authority: the same
  // signature + liveness rule the control socket applies in-process, against the daemon's
  // in-memory liveness record the child cannot read itself. A refusal carries the fixed sentence and
  // is audited as `capability_refused_idle` here, in the daemon.
  app.post("/internal/capability", (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, reason: "forbidden" });
    const capability = typeof req.body?.capability === "string" ? req.body.capability : "";
    const tool = typeof req.body?.tool === "string" ? req.body.tool.slice(0, 80) : "";
    const verify = withCapabilityLiveness(() => verifyGatewayCapability(capability, { secret: process.env.CG_APPROVAL_SECRET || "" }));
    const checked = verify({ tool });
    res.json(checked.ok
      ? { ok: true, ...(tool === "stage_file_for_composio" ? { personalComposioPaused: checked.personalComposioPaused === true } : {}) }
      : { ok: false, reason: checked.reason });
  });

  // Internal IPC (not behind admin auth): the gateway MCP server's permission_prompt tool calls
  // this to surface Slack approval buttons and block until a decision. Localhost + a per-process
  // shared secret only; never exposed to the UI. Holds the response until resolved (long-poll).
  app.post("/internal/approval", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ allow: false, reason: "forbidden" });
    // The caller hanging up before an answer means the tool call waiting on the card ended
    // (gateway-server.js createHttpDaemonIpc): the card is closed (approvals.ts).
    const ended = new AbortController();
    res.once("close", () => { if (!res.writableEnded) ended.abort(); });
    try {
      res.json(await requestApproval(slack, req.body || {}, { signal: ended.signal }));
    } catch (e) {
      res.json({ allow: false, reason: e.message });
    }
  });

  // Transactional self-update readiness uses a REAL Claude turn, but it must never inherit a
  // channel's tools or run in an ungated directory. The injected smoke harness owns that isolated
  // folder; this route is same-machine IPC only, using the same rotating secret as approvals.
  app.post("/internal/update-smoke", async (req, res) => {
    if (internalForbidden(req)) return res.status(403).json({ ok: false, error: "forbidden" });
    try {
      const requiredEngines = Array.isArray(req.body?.requiredEngines) ? req.body.requiredEngines.filter((id) => typeof id === "string") : [];
      const result = await updateSmoke({ requiredEngines });
      res.status(result.ok ? 200 : 503).json(result);
    } catch (error) {
      res.status(503).json({ ok: false, error: String(error?.message || "update smoke failed").split(/\r?\n/, 1)[0].slice(0, 240) });
    }
  });

  // Microsoft Teams inbound. Azure Bot Service POSTs activities here; there is no outbound-only
  // receive path on this platform, so a public endpoint is the transport.
  //
  // Mounted AHEAD of the admin-auth stack and ahead of the Host/Origin guard, deliberately:
  //   • it authenticates every request itself, against the Bot Framework JWKS, and rejects anything
  //     that is not a token minted for THIS bot (src/platforms/msteams/verify.js)
  //   • it carries no ambient authority — no session cookie is read, so the DNS-rebinding attack
  //     that guard exists to stop (a browser page driving the admin API) has nothing to steal here
  // An unconnected Teams transport answers 503 rather than 404: "not configured" and "wrong URL"
  // are different problems for whoever is registering the endpoint in Azure.
  app.post("/api/teams/messages", async (req, res) => {
    const handler = transports?.msteams?.getTransport?.()?.handler;
    if (!handler) return res.status(503).json({ error: "Teams transport is not connected" });
    try {
      await handler(req, res);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: "teams handler failed" });
      console.error("[msteams] webhook error:", e?.message || e);
    }
  });

  // Google Chat inbound. A Chat app whose connection setting is an HTTP endpoint URL POSTs every
  // interaction event here (the only path that carries card and button clicks). Same posture as the
  // Teams route: mounted ahead of admin auth and the Host/Origin guard, authenticates every request
  // itself against Google's signing keys (src/platforms/googlechat/verify.js), reads no cookie.
  app.post("/api/googlechat/events", async (req, res) => {
    const handler = transports?.googlechat?.getTransport?.()?.handler;
    if (!handler) return res.status(503).json({ error: "Google Chat transport is not connected" });
    try {
      await handler(req, res);
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ error: "google chat handler failed" });
      console.error("[googlechat] endpoint error:", e?.message || e);
    }
  });

  // Graph basic notifications authenticate using persisted subscription identity and clientState.
  // No admin cookie is consumed; the handler also handles Graph's endpoint validation challenge.
  app.post("/api/teams/notifications", async (req, res) => {
    const handler = transports?.msteams?.getTransport?.()?.graphHandler;
    if (!handler) return res.status(503).json({ error: "Teams message events are not enabled" });
    try { await handler(req, res); }
    catch { if (!res.headersSent) res.status(503).json({ error: "Teams event delivery failed" }); }
  });

  // Short-lived, single-file browser editor links originate from an authorized file control in a
  // conversation. This router sits outside the admin login because ordinary approved channel
  // members are allowed to edit in writable modes; it has its own one-time grant → HttpOnly cookie
  // exchange and repeats the full authorization/membership/mode check on open, page load, and
  // every save.
  // The versioned dashboard release (src/web/ui-assets.ts) both dashboards and /ui serve.
  const ui = uiSource ? createUiAssets({ anchorSource: uiSource }) : uiAssets();
  app.use('/conversation-settings', createConversationSettingsRouter());
  app.get("/activity-sign-in", createActivityBrowserLoginHandler());
  app.use("/activity", createActivityRouter({ getClient: () => slack?.getClient?.(), getTeamId: () => slack?.snapshot?.().teamId,
    getBotIdentity: () => { const snap = slack?.snapshot?.(); return snap ? { userId: snap.botUserId, handle: snap.user } : null; }, ui }));
  // Every browser file link reaches its conversation's chat system through the adapter's
  // workspace access (src/platforms/contract.js ADAPTER_SERVICES): the conversation, the gateway's
  // rules and a fresh roster read, on every request. The Slack Web API client rides in the options
  // (the other chat systems read their own connection); `use` lets each chat system word its own
  // refusals. A link that writes also needs a mode that lets this person edit.
  const browserWorkspace = async (grant, use) => {
    const access = platformService(platformOfConversation(grant.channelId), "workspaceAccess");
    const context = await access(grant, { client: slack?.getClient?.(), use });
    if (use !== "download" && !canEditChannelFiles(effectiveMeta(context.meta), { isAdminUser: context.userIsAdmin })) throw new Error("This workspace is read-only for you.");
    return context;
  };
  app.use("/file-editor", createFileEditorRouter({ authorize: (grant) => browserWorkspace(grant, "edit") }));

  // Direct downloads are available in every channel mode when Public URL is configured. The
  // one-use link repeats the explorer's authorization and membership check before streaming one
  // re-confined file; it grants no write capability and creates no chat-system file copy.
  app.use("/file-download", createFileDownloadRouter({ authorize: (grant) => browserWorkspace(grant, "download") }));

  // Browser file/folder upload links use the same authorization boundary as browser editing, but
  // stream one bounded raw file per request so directory trees need no multipart dependency and
  // never sit in memory as one giant archive.
  app.use("/file-upload", createFileUploadRouter({ authorize: (grant) => browserWorkspace(grant, "upload") }));

  // Link-based approvals. Public by design and mounted outside the admin login: the token in the
  // URL IS the credential, minted for one person, single-use, expiring, and re-checked against the
  // approval's own authorization on every POST. GET renders a confirmation page and changes
  // nothing — link unfurlers, preview services and scanning proxies fetch these URLs, so a GET
  // with a side effect would let the unfurler decide the request before the human saw it.
  // Temporary public file links. Like /approve this is public by design and sits outside the admin
  // login — the fetcher is a third-party ingest service or someone's browser, so the token in the
  // URL is the whole credential. Unlike /approve it serves BYTES, so it stays dormant until an
  // operator turns the feature on, re-checks that switch on every request, and re-resolves the
  // file inside the channel's working folder before streaming a single one.
  app.use("/f", createPublicFileRouter());

  app.use("/approve", createApprovalLinkRouter({ slack }));

  // The versioned dashboard releases (src/web/ui-assets.ts): a retained revision's committed files,
  // no session needed, never a redirect, and a 404 that ends every other /ui request. Nothing
  // under it is ever read from the checkout.
  app.use("/ui", serveUiRelease(ui));

  // DNS-rebinding guard: refuse API requests whose Host/Origin isn't an address we recognise, so
  // an attacker page that rebinds its hostname to 127.0.0.1 can't drive the admin API from a
  // victim's browser. Add a tunnel/reverse-proxy hostname via settings `publicUrl` (or
  // CG_ALLOWED_HOSTS). Ahead of auth: this holds even on a passwordless install, which is exactly
  // the case with no session cookie to be missing.
  app.use((req, res, next) => {
    if (!isApiPath(req.path)) return next();
    if (hostAllowed(req)) return next();
    // A machine-readable code, because the admin UI has to recognise THIS refusal specifically:
    // it is the one 403 the operator can fix, and the page that fixes it is behind the same guard.
    // The Host header itself is attacker-controlled, so it is never echoed back — the client
    // already knows the hostname it used (location.host) and shows that instead.
    return res.status(403).json({
      code: "host_not_allowed",
      error:
        "Refused: unrecognized Host/Origin. If you reach the gateway through a tunnel or reverse proxy, " +
        "set its hostname as `publicUrl` in settings (or CG_ALLOWED_HOSTS).",
    });
  });

  app.use("/api/auth", createAdminAuthRouter({ adminSlackIdentityLookup: adminSlackIdentityLookup || (async email => {
    const client = slack?.getClient?.();
    if (!client?.users?.lookupByEmail) throw new Error('Slack identity lookup is unavailable.');
    const result = await client.users.lookupByEmail({ email });
    return result?.user;
  }), adminIdentityDelivery: adminIdentityDelivery || (async (userId, text) => {
    const user = await getUser(userId);
    if (!user || user.isAdmin !== true) throw new Error('Administrator is unavailable.');
    let target = null; let platform = '';
    // Stable native IDs/mappings only. An email or unknown string never defaults to Slack,
    // and private verification never falls back to a public conversation. A Google Chat person
    // keyed by e-mail is addressed by that id: the connector opens the direct message with the
    // `users/NNN` recorded for them, so one without a recorded resource name is not reachable.
    if (/^[UW][A-Z0-9]{8,}$/.test(userId)) { platform = 'slack'; target = automationTarget(slack, userId); }
    else if (/^29:[^\s]{1,512}$/.test(userId)) { platform = 'msteams'; target = liveConnector(platform); }
    else if (/^users\/[A-Za-z0-9_-]+$/.test(userId)
      || (userId.includes('@') && /^users\/[A-Za-z0-9_-]+$/.test(user.googleChatUserName || ''))) { platform = 'googlechat'; target = liveConnector(platform); }
    if (!target || asConnector(target)?.platform !== platform || target.ready?.() === false) throw new Error('Private chat delivery is unavailable.');
    const result = await postDirectMessage(target, { userId, text });
    if (!result?.messageId) throw new Error('Private chat delivery did not complete.');
    return result;
  }) }));

  // Admin modules and styles: one stamped release's bytes, from the served anchor commit. The
  // updater fetches them here with the same-machine internal secret to prove what is served.
  const sendAdminAsset = (req, res, next) => {
    const name = req.params[0];
    const stamp = req.query.v;
    const version = typeof stamp === "string" && /^[0-9a-f]{12}$/.test(stamp) ? stamp : undefined;
    const bytes = adminAssets().asset(name, version);
    if (bytes === undefined) return version ? res.status(404).end() : next();
    res.set("Cache-Control", "no-cache");
    return res.type(name.endsWith(".js") ? "application/javascript" : "text/css").send(bytes);
  };
  const adminAssetPath = /^\/([a-z][a-z0-9-]*\.(?:js|css))$/;
  app.get(adminAssetPath, (req, res, next) => (internalForbidden(req) ? next() : sendAdminAsset(req, res, next)));

  app.use(noPasswordLockdown); // no admin password → privileged API refused on every bind (see auth.js)
  app.use(authMiddleware);
  // The release headers on an authenticated admin's JSON answers, never on an open path (health's
  // unauthenticated branch included), and the epoch gate for a tab on a revoked release
  // (src/web/ui-headers.ts). Everything mounted above (webhooks, /ui, Activity) is outside both.
  const adminAuthorized = (req) => isAuthenticated(req) && !isOpenPath(req.path);
  const adminReleaseHeaders = releaseHeaders(ui, adminAuthorized), adminEpochGate = epochGate(ui);
  app.use((req, res, next) => {
    if (!isApiPath(req.path) || isOpenPath(req.path)) return next();
    return adminReleaseHeaders(req, res, () => adminEpochGate(req, res, next));
  });

  app.get("/api/health", async (req, res) => {
    // Health is deliberately reachable without a session (it is how the UI detects a restart), so
    // it must not volunteer reconnaissance: the absolute gateway path leaks the OS username, the
    // Slack snapshot names the workspace and bot, and authEnabled:false advertises an open API.
    // An unidentified caller gets only what a liveness check needs. Two callers can identify
    // themselves: a logged-in admin's session cookie, and a same-machine process holding this
    // process's internal secret — which is how the detached self-updater (scripts/update-runner.mjs)
    // reads the revision it gates the whole transaction on. The internal guard is strictly
    // narrower than a session (loopback + rotating per-process secret), so it widens nothing for
    // a network caller.
    //
    // The one thing a stranger DOES get beyond identity is the Slack CONNECTION STATE, because a
    // liveness probe that cannot tell "up and connected" from "up but wedged offline" is worse
    // than no probe: an operator watchdog read the missing `slack` as unknown, called a healthy
    // daemon disconnected, and restarted it every 10 minutes forever (@here each time).
    // `connected`/`status` are facts about THIS process, not reconnaissance — the workspace/bot
    // names and the connect error text (which can quote credentials) stay behind a session.
    if (!isAuthenticated(req) && internalForbidden(req)) return res.json({ ok: true, instanceId, slack: slackLiveness(slack) });

    // `engines` carries every registered harness (availability + sign-in state + whether the
    // operator has it switched on, so the UI can show the ones that actually run turns);
    // `claude` stays for the existing UI/update-flow readers that ask for it by name.
    const health = await getEngineHealth();
    const engines = Object.fromEntries(Object.entries(health).map(([id, check]) => [id, { ...check, enabled: isEngineEnabled(id) }]));
    res.json({
      ok: true,
      instanceId,
      revision: runningRevision,
      // Which commit the dashboards are served from, and why a pinned one was refused.
      dashboard: dashboardState(),
      activityLayout: dashboardHealth(activityLayout, callsReleaseSession),
      adminView: dashboardHealth(() => ({ revision: assetVersion() }), callsReleaseSession),
      callsView: dashboardHealth(() => callsViewAssets.current(), callsReleaseSession),
      uiView: uiViewHealth(ui, callsReleaseSession),
      update: publicUpdateState(readUpdateStatus()),
      claude: engines.claude,
      engines,
      gatewayRoot: gatewayRoot(),
      warmSessions: poolStats().warm,
      // Dropped best-effort writes (usage ledger / event log / bg-job persists) since boot —
      // non-zero means the dashboards are silently under-counting (see src/util/drops.js).
      droppedWrites: dropCounts(),
      authEnabled: authEnabled(),
      slack: slack?.snapshot?.() ?? slackLiveness(slack),
      transports: transportLiveness(),
      // Where channel runs execute: the kill switch, the detected container CLI, why it is
      // unavailable when it is, and how many channel containers are up. Behind the same identity
      // gate as the rest of this payload — it names host tooling.
      containerRuntime: await containerRuntimeStatus().catch((e) => ({ ok: false, reason: e?.message || String(e) })),
    });
  });

  app.use("/api", createAdminRouter({ slack, transports, instanceId, startGatewayUpdate, restartCoordinator, ui }));

  // HTTP run API (start a run + poll status). Gated by the same auth middleware above, which also
  // accepts a matching X-API-Key / Bearer key for these routes specifically.
  app.use("/api/runs", createRunsRouter({ slack }));

  // Resume helper: the footer's "resume" link points here. Shows the terminal command to
  // resume the session and copies it to the clipboard on click. Renders text only (no exec).
  app.get("/resume", async (req, res) => {
    // Names the channel's absolute work directory and runtime command: admin detail, so it needs
    // the admin session like the rest of the UI (the /api lockdown does not cover this path).
    if (!isAuthenticated(req)) return res.redirect("/login.html");
    const slug = String(req.query.slug || "").replace(/[^a-zA-Z0-9._-]/g, "");
    const session = String(req.query.session || "").replace(/[^a-zA-Z0-9-]/g, "");
    if (!slug || !session) return res.status(400).send("missing slug/session");
    // The command must name the folder the session actually ran in (the channel's WORK dir — a
    // custom workDir or ~/ChannelGate/<platform>/<slug> — never the hidden metadata folder), use
    // the channel's engine, and enter the channel container first when the channel runs in one
    // (src/runtimes/). Resolved from the channel record rather than assumed.
    const meta = (await listChannels()).find((c) => c.slug === slug)?.meta || {};
    const threadKey = Object.entries(await getSessionMap(slug)).find(([, id]) => id === session)?.[0];
    const stamp = threadKey ? await getSessionRuntime(slug, threadKey) : null;
    if (!threadKey) return res.status(404).send("No shared session with this id in this conversation.");
    const engine = (threadKey ? await getSessionEngine(slug, threadKey) : "") || meta.engine || getEngine();
    let target = null;
    try {
      const audience = String(stamp?.container || "").startsWith("cga3-") ? { kind: "project" } : undefined;
      target = resolveRuntime(slug, meta, { isAdminAuthor: stamp?.scope !== "project", audience });
      if (audience && target?.container?.name !== stamp.container) return res.status(404).send("This session is private.");
    } catch {
      if (String(stamp?.container || "").startsWith("cga3-")) return res.status(409).send("The session container is unavailable.");
    }
    const workDir = target?.workDir || effectiveWorkDir(slug, meta);
    const cmd = buildResumeCommand(workDir, session, engine, target) || `cd ${JSON.stringify(workDir)} && ${resumeCommandFor(engine, session)}`;
    // Rendered by resume-page.ts: the command is escaped for HTML and for the inline script, and
    // the page gets a per-response nonce policy (nothing else on it can run or load).
    const page = resumePage({ slug, session, command: cmd });
    res.setHeader("Content-Security-Policy", page.csp);
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(page.html);
  });

  // Every sidebar page has a real URL. Serve the same authenticated SPA shell for direct visits
  // and refreshes ("/" here, every other view through the fallback at the end); app.js restores
  // the matching view and manages in-page browser history. The admin shell names the served release and the admin pages it may mount (their gates
  // evaluated now; the admin is an organization administrator by definition).
  const adminRelease = () => {
    let release = null;
    try { release = ui.current(); } catch { release = null; }
    const features = { admin: true, voiceCalls: voiceCallsAvailable() === true, emailAccounts: getEmailAccountsEnabled() === true };
    return { release, adminPages: (release?.manifest.admin.pages ?? []).filter((page) => pageAdmitted(page, features)) };
  };
  const sendAdminShell = (req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    // script-src names this origin's exact modules and release path; an origin not known keeps 'self'.
    const { csp, html } = adminShellResponse(adminShell, { ...adminRelease(), origin: shellOriginFor(req) });
    res.setHeader("Content-Security-Policy", csp);
    res.type("html").send(html);
  };
  // Stamp login dependencies with the same content version as their HTML. Edge/browser caches
  // must never pair the current form with an older script expecting removed fields.
  app.get("/login.html", (_req, res) => {
    const { csp, html } = adminShellResponse("login.html");
    res.setHeader("Content-Security-Policy", csp);
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(html);
  });
  // "/" and "/index.html" are handled here too: the shell is only ever the stamped one, with its
  // import map, never an unversioned module graph on the one entry point most people type.
  app.get(["/", "/index.html"], sendAdminShell);
  // The Automations health board is one component shared with the Activity dashboard, which
  // inlines it; the admin console imports the same source as a module from here.
  const boardModule = automationBoardModuleSource();
  app.get("/automation-board.js", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache");
    res.type("application/javascript").send(boardModule);
  });

  // A Cloudflare tunnel sits in front, so a new deploy was being hidden behind stale cached JS. Two
  // layers now prevent that: the content stamp on every asset URL (src/web/assets.js) makes a
  // changed file a NEW url, and `no-cache` makes every cache revalidate the unstamped ones.
  // This stays behind the existing auth middleware. Match just top-level CSS/JS, leaving
  // API routes, unstamped files outside the graph and public login allowlists intact.
  app.get(adminAssetPath, sendAdminAsset);
  // Fonts and images only, never a script, style or page, and never through a link
  // (src/web/static-files.ts). The shell is served by sendAdminShell above alone.
  app.use(createStaticFiles(publicDir));
  // Every admin view, every page a dashboard release adds and every unknown view-shaped path get
  // the authenticated SPA shell for direct visits and refreshes (registered after every other
  // route, so it answers only what none of them did); app.js restores the view or says the page
  // does not exist.
  // (src/web/admin-paths.ts decides which paths; the sign-in paths are never among them.)
  app.get(/^\/[a-z]/, (req, res, next) => (isAdminShellPath(req.path) && !isOpenPath(req.path) ? sendAdminShell(req, res) : next()));
  // The one error handler (src/web/error-handler.ts): exposable messages and their codes only,
  // everything else a bare "bad request" / "internal error".
  app.use(webErrorHandler);
  return app;
}
