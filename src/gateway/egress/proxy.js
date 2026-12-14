// The daemon-side egress proxy: the only network a `--network none` channel container has.
//
// Why: a container holds placeholders, never real credentials (see placeholders.js). Something on
// the daemon side has to see each outbound request in the clear to swap a placeholder for the real
// value on the hosts that secret is declared for, refuse private/metadata destinations, and audit
// every destination. That is this module: an HTTP/1.1 proxy served per channel over a Unix socket
// (the caller owns the listener — one `net.createServer` per channel — and hands every accepted
// socket to `serveEgressConnection(socket, ctx)`; the socket PATH is the channel identity).
//
// Per client connection (HTTP/1.1 proxy protocol, first head capped at 64 KB / 10 s):
//   CONNECT host:port → destination policy (policy.js) →
//     refused      → 403 + {"error": category, "detail": sentence}, close;
//     raw tunnel   → a plain TCP pipe to the PINNED address (SSH, Postgres), no TLS termination;
//     otherwise    → 200, TLS-terminate with a leaf from the deployment CA (ca.js), then every
//                    request inside is parsed by an internal http.Server and forwarded over
//                    https to the pinned address with `servername` = the CONNECT host, headers
//                    swapped (rules.js), body streamed unbuffered, and — when a grant was swapped
//                    and the response is text — the response scrubbed (scrub.js), decoded first
//                    when the upstream compressed it anyway (decode.ts).
//                    WebSocket upgrades are swapped, then tunnelled byte-for-byte; while one is
//                    open its swapped grants are resolved again every few seconds and the
//                    connection is closed (audited, `blocked: "grant-withdrawn"`) once one is gone.
//   GET http://host/… (absolute-form) → policy, then plain-http forwarding; a grant swaps over
//                    plain http only when it sets `plainHttp: true`.
// A swap `canUse` refuses (owner not live, revoked) answers 403 naming the secret and the reason;
// a placeholder on a host, header or position its grant does not declare is forwarded UNCHANGED.
// A destination that is the gateway ITSELF (its Public URL, self-destination.ts) is path-checked
// per request: only a public file link passes, everything else is 403 `gateway-self`.
//
// Pinning (review fixes): inside a tunnel the request target must be origin-form (an absolute-form
// line is 400 `absolute-form-in-tunnel`); a Host header naming another host than the CONNECT (or
// absolute-URL) host is 403 `host-mismatch` — no domain fronting past the destination policy; a
// request with NO Host header is never swapped into, and the upstream always receives the pinned
// host as Host. A swapped request asks the upstream for `accept-encoding: identity`, and its
// response is scrubbed in the header values too, when it declares no Content-Type, and when an
// Upgrade was answered with anything but 101. Deadlines: DNS 5 s (`dns-timeout`, 504), at most 16
// destination decisions in flight per channel (`too-many-lookups`, 503), connect 15 s, response
// headers 60 s after the request was sent (504). Upstream TLS is verified (rejectUnauthorized) against
// Node's bundled roots plus the host's /etc/ssl/certs bundle — the roots a container also trusts.
//
// Audit: one event per request or tunnel with names, counts and reasons — never a header value,
// a body, a placeholder or a real value. Limits (deliberate): HTTP/1.1 only (ALPN offers only
// http/1.1); a body the upstream compresses despite `identity` is decoded and scrubbed for gzip,
// deflate, br and zstd, and passed through unscrubbed only when it is stacked, in another coding,
// or not what its header says (decode.ts); a declared binary type passes through; request bodies
// are never swapped; trailers are dropped.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { readFileSync } from "node:fs";
import { checkDestination, DNS_LOOKUP_TIMEOUT_MS } from "./policy.js";
import { grantAllowsHost, hostHeaderName, normalizeHost, placeholdersInRequest, swapRequest } from "./rules.js";
import { createScrubber, scrubText, shouldScrubContentType } from "./scrub.js";
import { decodableCoding, openDecodedBody } from "./decode.ts";
import { SELF_CATEGORY, selfRequestProblem } from "./self-destination.ts";

const HEAD_LIMIT = 64 * 1024;
const META = Symbol("cgEgressMeta");
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate",
  "te", "trailer", "transfer-encoding", "upgrade",
]);
const noop = () => {};
// The host's own trust bundle: the same roots a container is given (ahead of the egress CA) in its
// trust bundle, so an upstream a container would trust directly is trusted by the proxy too.
export const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
export const MAX_LOOKUPS_PER_CHANNEL = 16;
export const RESPONSE_HEADER_TIMEOUT_MS = 60_000;
export const UPGRADE_RECHECK_MS = 5_000;
// Rides on every CONNECT 200: `raw` (a declared host:port, bytes piped as-is) or `inspect` (TLS is
// terminated here, so only TLS works). src/mcp/egress-connect.js keeps its own copy of the name:
// it is staged into the image on its own and may import node built-ins only.
export const TUNNEL_MODE_HEADER = "X-ChannelGate-Tunnel";
// Refusals that are about load or time, not policy, get their own status codes.
const REFUSAL_STATUS = { "too-many-lookups": 503, "dns-timeout": 504 };
// Why a personal secret is paused, for the reasons the swap gate gives (service.js canUseGrant).
// The container is shared, so a personal secret is used only while nobody else's work runs in it.
const PAUSE_TAIL = "Nothing was sent. Do not substitute another credential.";
const PAUSE_HINTS = Object.freeze({
  "another-author-active": `A personal secret pauses while another person's turn or background job runs in this conversation's container; it works again when that ends. ${PAUSE_TAIL}`,
  "another-person-ssh-session": `A personal secret pauses while another person has an SSH session open in this conversation's container; it works again when they disconnect. ${PAUSE_TAIL}`,
  "unattended-run-active": `A personal secret pauses while a run nobody owns — started through the API, by another agent's message or by automation — is active in this conversation's container; it works again when that run ends. ${PAUSE_TAIL}`,
  "memory-review-active": `A personal secret pauses for the moment: the short memory review that follows another person's reply is running in this conversation's container. Retry in a minute. ${PAUSE_TAIL}`,
  // An engine login refused because the conversation has used its monthly AI allowance on this
  // install (service.js canUseGrant → src/ee/limits.js engineRelayRefusal).
  "monthly-cap-reached": "This conversation has used all of its AI messages for this month on this ChannelGate install, so the AI engine sign-ins (claude, codex) are not available in its container until the next UTC month. A message to the gateway in this conversation shows the limit and how to raise it. Nothing was sent.",
});
const statusFor = (category) => REFUSAL_STATUS[category] || 403;

// "host:port" / "[v6]:port" → { hostname, port } or null.
export function parseAuthority(authority) {
  const m = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(String(authority ?? "").trim());
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  return { hostname: normalizeHost(m[1] || m[2]), port };
}

function jsonBody(category, detail) {
  return JSON.stringify({ error: category, detail });
}

// A complete raw HTTP/1.1 response for a socket that has no http.ServerResponse.
function rawResponse(status, statusText, category, detail) {
  const body = jsonBody(category, detail);
  return `HTTP/1.1 ${status} ${statusText || http.STATUS_CODES[status] || "Error"}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
}

function upstreamFailure(err) {
  const code = err?.code || "";
  if (code === "CG_CONNECT_TIMEOUT" || code === "ETIMEDOUT") return ["upstream-timeout", "The destination did not answer in time."];
  if (code === "CG_HEADER_TIMEOUT") return ["upstream-timeout", "The destination did not send a response in time."];
  if (code === "ECONNREFUSED") return ["upstream-refused", "The destination refused the connection."];
  if (/^ERR_TLS|^ERR_SSL|CERT|VERIFY|SELF_SIGNED|ISSUER/.test(code)) return ["upstream-tls", "The destination's TLS certificate could not be verified."];
  return ["upstream-unreachable", "The destination could not be reached."];
}

// Hop-by-hop headers (RFC 9110 §7.6.1), including any the Connection header names.
function connectionTokens(value) {
  return new Set(String(value ?? "").toLowerCase().split(",").map((t) => t.trim()).filter(Boolean));
}

function stripHopByHop(headers, { keepUpgrade = false } = {}) {
  const named = connectionTokens(headers.connection);
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (keepUpgrade && (key === "connection" || key === "upgrade")) { out[name] = value; continue; }
    if (HOP_BY_HOP.has(key) || named.has(key)) continue;
    out[name] = value;
  }
  return out;
}

function stripRawHopByHop(rawHeaders, extra = []) {
  const named = new Set(extra);
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === "connection") for (const t of connectionTokens(rawHeaders[i + 1])) named.add(t);
  }
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const key = rawHeaders[i].toLowerCase();
    if (!HOP_BY_HOP.has(key) && !named.has(key)) out.push(rawHeaders[i], rawHeaders[i + 1]);
  }
  return out;
}

const pathOnly = (p) => String(p ?? "").split("?")[0].split("#")[0] || "/";

// The body a response is relayed with, and what was done to it: → ready({ stream, scrubbed,
// decoded }). Scrubbed when a grant was swapped (`map`) and the body is readable: text types, and
// a response that declares NO type (an omitted Content-Type must not be a way around the scrub).
// Declared binary passes through. A body the upstream compressed despite `identity` is decoded
// first (decode.ts) — `decoded` then tells the caller to drop `content-encoding` — and passes
// through byte for byte when it cannot be decoded.
// `ready` runs before this returns, except while a compressed body is probed; the listeners that
// read the upstream are attached before this returns in both cases, so no chunk is missed.
function relayedBody(upRes, { map, method, onError }, ready) {
  const contentType = upRes.headers["content-type"];
  const untouched = (stream) => ({ stream, scrubbed: false, decoded: false });
  if (!map || !shouldScrubContentType(contentType)) return ready(untouched(upRes));
  const type = contentType === undefined || contentType === "" ? undefined : contentType;
  const scrubbed = (stream, decoded) => ({ stream: stream.pipe(createScrubber(map, type)), scrubbed: true, decoded });
  const coding = decodableCoding(upRes.headers["content-encoding"]);
  if (coding === "identity") return ready(scrubbed(upRes, false));
  // A stacked or unknown coding stays unread; a response without a body has nothing to decode.
  if (!coding || method === "HEAD" || upRes.statusCode === 204 || upRes.statusCode === 304) return ready(untouched(upRes));
  openDecodedBody(upRes, coding).then((body) => {
    // A failure after decoded bytes went out cannot be repaired: the response is dropped.
    body.stream.on("error", onError);
    ready(body.decoded ? scrubbed(body.stream, true) : untouched(body.stream));
  });
}

export function createEgressProxy({
  ca,
  policyFor,
  resolveGrant,
  canUse,
  audit,
  // (refusals, { ctx, hostname }) → void: called when a request was refused because a hidden secret
  // is not yet approved for this server (reason "approval-required"). Fire-and-forget; the service
  // posts the admin approval card. Never awaited, never allowed to throw into the request path.
  onApprovalNeeded = null,
  // (ctx) → "" | "concurrent-turns" | "other-work" | "no-turn": read ONCE, synchronously, when such
  // a refusal is answered — "" when an approval card will be posted, otherwise why none will be.
  // The 403 text says it, and onApprovalNeeded receives the same answer as `unavailable`.
  approvalUnavailable = null,
  lookup,
  connectTimeoutMs = 15_000,
  headTimeoutMs = 10_000,
  log = console,
  // Extra roots for verifying UPSTREAM certificates (a private PKI; the test suite's fake upstream).
  // Production leaves this unset: the system trust store verifies every upstream.
  upstreamCa,
  // TEST-ONLY: hostnames allowed to resolve to loopback (see policy.js). Never set in production.
  allowLoopbackHosts = [],
  // Where the host's trust bundle lives (added to Node's bundled roots for upstream verification).
  systemCaBundle = SYSTEM_CA_BUNDLE,
  lookupTimeoutMs = DNS_LOOKUP_TIMEOUT_MS,
  maxLookupsPerChannel = MAX_LOOKUPS_PER_CHANNEL,
  responseHeaderTimeoutMs = RESPONSE_HEADER_TIMEOUT_MS,
  // How often an upgraded connection's swapped grants are resolved again (watchUpgradedGrants).
  upgradeRecheckMs = UPGRADE_RECHECK_MS,
}) {
  const live = new Set();
  const contexts = new WeakMap();
  // Upstream trust, chosen deliberately and built ONCE: Node's bundled roots plus the host bundle
  // when readable (or, for a private PKI / the test suite, exactly `upstreamCa`), always with
  // rejectUnauthorized. A host bundle Node cannot parse falls back to the bundled roots, loudly.
  const upstreamContext = (() => {
    if (upstreamCa) return tls.createSecureContext({ ca: upstreamCa });
    let hostBundle = "";
    try { hostBundle = readFileSync(systemCaBundle, "utf8"); } catch { hostBundle = ""; }
    if (hostBundle.includes("BEGIN CERTIFICATE")) {
      try {
        return tls.createSecureContext({ ca: [...tls.rootCertificates, hostBundle] });
      } catch (err) {
        log?.warn?.(`[egress] the host CA bundle ${systemCaBundle} could not be loaded (${err?.message || err}) — verifying upstreams with Node's bundled roots only`);
      }
    }
    return tls.createSecureContext({ ca: [...tls.rootCertificates] });
  })();
  const upstreamTls = { secureContext: upstreamContext, rejectUnauthorized: true };
  const httpsAgent = new https.Agent({ keepAlive: true, ...upstreamTls });
  const httpAgent = new http.Agent({ keepAlive: true });
  let closed = false;

  function track(socket) {
    live.add(socket);
    socket.on("error", noop); // every socket error surfaces as 'close'; handlers below decide
    socket.once("close", () => live.delete(socket));
    if (closed) socket.destroy();
    return socket;
  }

  function emitAudit(event) {
    try {
      audit?.(event);
    } catch (err) {
      log?.warn?.(`[egress] audit callback failed: ${err?.message || err}`);
    }
  }

  function auditEvent(base, fields) {
    emitAudit({
      ctx: base.ctx, hostname: base.hostname ?? null, port: base.port ?? null, method: base.method ?? null,
      path: base.path ?? null, status: 0, swapped: [], refused: [], tunnel: false, blocked: null,
      bytesUp: 0, bytesDown: 0, ms: Date.now() - base.started, ...fields,
    });
  }

  // In-flight policy decisions (each may be a DNS lookup on libuv's shared pool) per channel ctx:
  // one channel must not be able to starve every other channel's name resolution.
  const inflight = new WeakMap();
  const NO_CTX = {};
  async function decide(ctx, hostname, port) {
    const key = ctx && typeof ctx === "object" ? ctx : NO_CTX;
    const count = inflight.get(key) || 0;
    if (count >= maxLookupsPerChannel) {
      return { ok: false, category: "too-many-lookups", reason: "Too many destination lookups are in flight for this channel; retry shortly." };
    }
    inflight.set(key, count + 1);
    try {
      const policy = (await policyFor(ctx)) || {};
      return await checkDestination({ hostname, port, ...policy, lookup, allowLoopbackHosts, lookupTimeoutMs });
    } catch (err) {
      log?.warn?.(`[egress] policy check failed: ${err?.message || err}`);
      return { ok: false, category: "policy", reason: "The network policy could not be evaluated." };
    } finally {
      inflight.set(key, Math.max(0, (inflight.get(key) || 1) - 1));
    }
  }

  // The Host header's host differs from the host the connection is pinned to (domain fronting: a
  // CONNECT to an allowed engine host on a shared CDN, then `Host: anything`). A missing Host is
  // not fronting — the request gets the pinned host forced below — but it is never swapped into.
  function frontedHost(headers, hostname) {
    const value = Array.isArray(headers?.host) ? headers.host[0] : headers?.host;
    if (value === undefined || value === null || String(value).trim() === "") return false;
    return hostHeaderName(value) !== normalizeHost(hostname);
  }

  // What the upstream receives as Host: always the pinned destination.
  function authorityOf(hostname, port, secure) {
    const host = net.isIP(hostname) === 6 ? `[${hostname}]` : hostname;
    return (secure && Number(port) === 443) || (!secure && Number(port) === 80) ? host : `${host}:${port}`;
  }

  // Scrub every swapped real value out of response header values (Location, WWW-Authenticate, a
  // debug header echoing Authorization …). `rawHeaders` alternates name, value.
  function scrubRawHeaders(rawHeaders, scrub, protectedCookies = []) {
    const out = [];
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      const value = rawHeaders[i + 1];
      if (name.toLowerCase() === "set-cookie") {
        const cookieName = String(value).split("=", 1)[0].trim();
        if (protectedCookies.some((cookie) => cookieName === cookie || (cookieName.startsWith(`${cookie}.`) && /^\d+$/.test(cookieName.slice(cookie.length + 1))))) continue;
      }
      out.push(name, scrub?.size ? scrubText(scrub, value) : value);
    }
    return out;
  }

  // Arm the response-header deadline once the request has been fully sent upstream (a long upload
  // is not a slow server); cleared by the response or the upgrade.
  function headerDeadline(upReq) {
    let timer = null;
    const clear = () => { if (timer) clearTimeout(timer); timer = null; };
    upReq.once("finish", () => {
      timer = setTimeout(() => upReq.destroy(Object.assign(new Error("response header timeout"), { code: "CG_HEADER_TIMEOUT" })), responseHeaderTimeoutMs);
      timer.unref();
    });
    upReq.once("response", clear);
    upReq.once("upgrade", clear);
    upReq.once("close", clear);
  }

  function secureContextFor(hostname) {
    const entry = ca.leafFor(hostname);
    let context = contexts.get(entry);
    if (!context) {
      context = tls.createSecureContext({ key: entry.key, cert: entry.cert });
      contexts.set(entry, context);
    }
    return context;
  }

  // Arm a connect deadline on an outbound socket; cleared on connect/secureConnect/close.
  function connectDeadline(socket, onTimeout, secure) {
    const timer = setTimeout(onTimeout, connectTimeoutMs);
    timer.unref();
    const clear = () => clearTimeout(timer);
    socket.once(secure ? "secureConnect" : "connect", clear);
    socket.once("close", clear);
  }

  // Resolve every placeholder the request carries, and canUse for the grants whose hosts match,
  // up front (both callbacks may be async); the swap itself is synchronous.
  async function prepareSwap(ctx, headers, path, hostname) {
    const grants = new Map();
    const verdicts = new Map();
    for (const core of placeholdersInRequest({ headers, path })) {
      let grant = null;
      try { grant = (await resolveGrant(core, ctx)) || null; } catch (err) { log?.warn?.(`[egress] resolveGrant failed: ${err?.message || err}`); }
      grants.set(core, grant);
      // An approval grant needs its verdict for an unapproved host too: a denial (another channel,
      // an idle channel) must win over asking for approval (rules.js).
      if (grant && !verdicts.has(grant) && (grantAllowsHost(grant, hostname) || grant.approval)) {
        let verdict;
        try { verdict = canUse ? await canUse(grant, ctx) : { ok: true }; } catch { verdict = { ok: false, reason: "denied" }; }
        verdicts.set(grant, verdict);
      }
    }
    return {
      resolveGrant: (core) => grants.get(core) || null,
      canUse: (grant) => verdicts.get(grant) || { ok: false, reason: "denied" },
      grants,
    };
  }

  // An upgraded connection (a WebSocket) carries every later message over the one handshake that
  // was swapped, so the per-request gate is never asked again: an engine that talks to its
  // provider over one (Codex's Responses WebSocket) kept a login a conversation stopped approving
  // for as long as the socket lived. While it is open, the grants its handshake swapped are
  // resolved again every `upgradeRecheckMs`; the moment one no longer resolves (revoked, removed,
  // signed out, switched off, or a license the conversation no longer approves), the connection is
  // closed and the withdrawal audited. The engine's reconnect then meets the per-request gate.
  // A token that only ROTATED still resolves and keeps the connection.
  function watchUpgradedGrants(ctx, swappedCores, onWithdrawn) {
    if (!swappedCores.length || !(upgradeRecheckMs > 0)) return () => {};
    let busy = false;
    let stopped = false;
    const timer = setInterval(async () => {
      if (busy || stopped) return;
      busy = true;
      try {
        for (const [core, grant] of swappedCores) {
          let current = null;
          try { current = (await resolveGrant(core, ctx)) || null; } catch (err) { log?.warn?.(`[egress] resolveGrant failed: ${err?.message || err}`); continue; }
          if (stopped) return;
          if (!current || typeof current.value !== "string" || !current.value) {
            stopped = true;
            clearInterval(timer);
            onWithdrawn({ secretName: grant.secretName ?? null, scope: grant.scope ?? null, reason: "withdrawn" });
            return;
          }
        }
      } finally { busy = false; }
    }, upgradeRecheckMs);
    timer.unref?.();
    return () => { stopped = true; clearInterval(timer); };
  }

  function askApproval(refused, ctx, hostname, unavailable) {
    const pending = refused.filter((r) => r.denied && r.reason === "approval-required");
    if (!pending.length || typeof onApprovalNeeded !== "function") return;
    try {
      const result = onApprovalNeeded(pending, { ctx, hostname, ...(unavailable === undefined ? {} : { unavailable }) });
      if (result && typeof result.catch === "function") result.catch((err) => log?.warn?.(`[egress] approval request failed: ${err?.message || err}`));
    } catch (err) {
      log?.warn?.(`[egress] approval request failed: ${err?.message || err}`);
    }
  }

  // → undefined without the hook (the caller decides alone), else "" or the reason no card is posted.
  function cardUnavailable(refused, ctx) {
    if (typeof approvalUnavailable !== "function") return undefined;
    if (!refused.some((r) => r.denied && r.reason === "approval-required")) return undefined;
    // A failing check must never let the 403 claim a card was posted: fall back to "no card".
    try { return String(approvalUnavailable(ctx) || ""); } catch { return "unknown"; }
  }

  // Why no approval card is posted, as the 403 says it.
  const NO_CARD = {
    "concurrent-turns": "Several conversations are active in this channel, so no approval card was posted (the gateway cannot tell which one made this request).",
    "other-work": "Other work is running in this channel besides one conversation (a background job, a memory review, an SSH session or an editor window), so no approval card was posted (the gateway cannot tell which one made this request).",
    "no-turn": "No conversation is active in this channel to post an approval card in, so none was posted.",
    unknown: "The gateway could not tell which conversation made this request, so no approval card was posted.",
  };

  // One sentence per refusal reason: a request can be refused for several (a hidden secret awaiting
  // approval for this server beside a personal one whose owner is not working here), and each
  // needs its own remedy — only the approval one has a card. A PAUSE says what it is waiting for:
  // read bare, "may not be used right now" sends an agent hunting for another credential.
  function deniedDetail(refused, unavailable) {
    const denied = refused.filter((r) => r.denied);
    if (!denied.length) return null;
    // A placeholder presented from the wrong channel is not this channel's to know about: never
    // confirm which secret it stands for.
    if (denied.some((r) => r.reason === "other-channel")) return "A credential in this request is not valid from this channel.";
    const namesOf = (list) => [...new Set(list.map((r) => r.secretName || "a secret"))].join(", ");
    const sentences = [];
    const pending = denied.filter((r) => r.reason === "approval-required");
    if (pending.length) {
      const host = pending[0].host;
      const names = namesOf(pending);
      const noCard = unavailable ? NO_CARD[unavailable] || "No approval card was posted." : "";
      sentences.push(noCard
        ? `The variable ${names} has not been approved for ${host} yet, so nothing was sent. ${noCard} An admin can approve ${host} for this variable with change_credential (type secret, allow_host); retry the request once it is approved.`
        : `The variable ${names} has not been approved for ${host} yet, so nothing was sent. An admin approves it with the card posted in this conversation's active thread (or with change_credential (type secret, allow_host)); retry once it is approved.`);
    }
    const byReason = new Map();
    for (const r of denied) {
      if (r.reason === "approval-required") continue;
      if (!byReason.has(r.reason)) byReason.set(r.reason, []);
      byReason.get(r.reason).push(r);
    }
    for (const [reason, list] of byReason) {
      const hint = Object.hasOwn(PAUSE_HINTS, reason) ? PAUSE_HINTS[reason] : "";
      sentences.push(`The credential ${namesOf(list)} may not be used right now (${reason}).${hint ? ` ${hint}` : ""}`);
    }
    return sentences.join(" ");
  }

  // ── HTTP forwarding (inside a terminated TLS connection, or plain absolute-form http) ─────────

  async function forward({ req, res, ctx, secure, hostname, port, address, path, self = null }) {
    const base = { ctx, hostname, port, method: req.method, path: pathOnly(path), started: Date.now() };
    let bytesUp = 0;
    let bytesDown = 0;
    let status = 0;
    let swap = { swapped: [], refused: [] };
    let blocked = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      auditEvent(base, { status, swapped: swap.swapped, refused: swap.refused, bytesUp, bytesDown, blocked });
    };
    res.once("close", finish);
    res.on("error", noop);
    const reject = (code, category, detail) => {
      status = code;
      blocked = category;
      req.resume();
      res.writeHead(code, { "content-type": "application/json", connection: "close" }).end(jsonBody(category, detail));
    };

    // Inside a TLS tunnel the request line must be origin-form: an absolute-form line
    // (`GET https://other.example/`) would otherwise be sent upstream as the path, carrying its own
    // host past every check that is keyed on the pinned one.
    if (secure && !String(path ?? "").startsWith("/")) {
      return reject(400, "absolute-form-in-tunnel", "Inside a CONNECT tunnel the request target must be a path.");
    }
    if (frontedHost(req.headers, hostname)) {
      return reject(403, "host-mismatch", "The Host header does not name the destination this connection was approved for.");
    }
    // The gateway's own address: a channel may fetch a public file link there and nothing else.
    const selfProblem = self ? selfRequestProblem({ method: req.method, path, pathPrefix: self.pathPrefix, host: hostname }) : "";
    if (selfProblem) return reject(403, SELF_CATEGORY, selfProblem);

    const headers = stripHopByHop(req.headers);
    const prepared = await prepareSwap(ctx, headers, path, hostname);
    if (finished) return; // the client left while grants were resolved: send nothing upstream
    swap = swapRequest({ headers, path, hostname, ...prepared, plainHttp: !secure });
    const unavailable = cardUnavailable(swap.refused, ctx);
    const denied = deniedDetail(swap.refused, unavailable);
    if (denied) {
      askApproval(swap.refused, ctx, hostname, unavailable);
      status = 403;
      swap = { swapped: [], refused: swap.refused }; // nothing was sent, so nothing was swapped
      req.resume();
      res.writeHead(403, { "content-type": "application/json", connection: "close" }).end(jsonBody("secret-refused", denied));
      return;
    }
    const outHeaders = { ...swap.headers, host: authorityOf(hostname, port, secure) };
    // A swapped request must get a body the scrubber can read: no compression.
    if (swap.swapped.length) {
      for (const name of Object.keys(outHeaders)) if (name.toLowerCase() === "accept-encoding") delete outHeaders[name];
      outHeaders["accept-encoding"] = "identity";
    }

    const options = {
      host: address, port, method: req.method, path: swap.path, headers: outHeaders, setHost: false,
      agent: secure ? httpsAgent : httpAgent,
      ...(secure ? { servername: net.isIP(hostname) ? "" : hostname, ...upstreamTls } : {}),
    };
    const upReq = (secure ? https : http).request(options);
    upReq.on("socket", (socket) => {
      if (socket.connecting) {
        connectDeadline(socket, () => upReq.destroy(Object.assign(new Error("connect timeout"), { code: "CG_CONNECT_TIMEOUT" })), secure);
      }
    });
    headerDeadline(upReq);
    upReq.on("error", (err) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) { res.destroy(); return; }
      const [category, detail] = upstreamFailure(err);
      status = err?.code === "CG_HEADER_TIMEOUT" ? 504 : 502;
      res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(jsonBody(category, detail));
    });
    upReq.on("response", (upRes) => {
      status = upRes.statusCode;
      const scrubMap = swap.swapped.length ? swap.scrub : null;
      upRes.on("data", (chunk) => { bytesDown += chunk.length; });
      upRes.on("error", () => res.destroy());
      upRes.on("close", () => { if (!upRes.complete) res.destroy(); });
      relayedBody(upRes, { map: scrubMap, method: req.method, onError: () => res.destroy() }, ({ stream, scrubbed, decoded }) => {
        if (res.destroyed) return; // the client left while a compressed body was probed
        // A scrubbed body can change length, so it goes out chunked instead; a decoded one is no
        // longer in the coding its header names.
        const dropped = [...(scrubbed ? ["content-length"] : []), ...(decoded ? ["content-encoding"] : [])];
        const outRaw = scrubRawHeaders(stripRawHopByHop(upRes.rawHeaders, dropped), scrubMap, swap.protectedCookies);
        try {
          res.writeHead(status, upRes.statusMessage, outRaw);
        } catch (err) {
          log?.warn?.(`[egress] upstream response headers rejected: ${err?.message || err}`);
          upRes.destroy();
          res.destroy();
          return;
        }
        stream.pipe(res);
      });
    });
    res.once("close", () => { if (!res.writableFinished) upReq.destroy(); });
    req.on("data", (chunk) => { bytesUp += chunk.length; });
    req.on("error", () => upReq.destroy());
    req.pipe(upReq);
  }

  // ── WebSocket (and any other Upgrade): swap the handshake, then pipe bytes ────────────────────
  // Sent through Node's HTTP client, so a 101 arrives as 'upgrade' (then raw bytes both ways) and
  // anything else as an ordinary response — which is scrubbed like any other when a grant was
  // swapped (an auth failure page echoing the credential is exactly the case the scrub exists for).

  async function upgrade({ req, socket, head, ctx, secure, hostname, port, address, path, self = null }) {
    const base = { ctx, hostname, port, method: req.method, path: pathOnly(path), started: Date.now() };
    let bytesUp = head.length;
    let bytesDown = 0;
    let status = 0;
    let swap = { swapped: [], refused: [] };
    const refuse = (code, category, detail, fields = {}) => {
      socket.end(rawResponse(code, "", category, detail));
      auditEvent(base, { status: code, ...fields });
    };
    if (secure && !String(path ?? "").startsWith("/")) {
      return refuse(400, "absolute-form-in-tunnel", "Inside a CONNECT tunnel the request target must be a path.", { blocked: "absolute-form-in-tunnel" });
    }
    if (frontedHost(req.headers, hostname)) {
      return refuse(403, "host-mismatch", "The Host header does not name the destination this connection was approved for.", { blocked: "host-mismatch" });
    }
    const selfProblem = self ? selfRequestProblem({ method: req.method, path, pathPrefix: self.pathPrefix, host: hostname }) : "";
    if (selfProblem) return refuse(403, SELF_CATEGORY, selfProblem, { blocked: SELF_CATEGORY });
    const headers = stripHopByHop(req.headers, { keepUpgrade: true });
    const prepared = await prepareSwap(ctx, headers, path, hostname);
    if (socket.destroyed) return;
    swap = swapRequest({ headers, path, hostname, ...prepared, plainHttp: !secure });
    const unavailable = cardUnavailable(swap.refused, ctx);
    const denied = deniedDetail(swap.refused, unavailable);
    if (denied) {
      askApproval(swap.refused, ctx, hostname, unavailable);
      return refuse(403, "secret-refused", denied, { refused: swap.refused });
    }
    const outHeaders = { ...swap.headers, host: authorityOf(hostname, port, secure) };
    if (swap.swapped.length) {
      for (const name of Object.keys(outHeaders)) if (name.toLowerCase() === "accept-encoding") delete outHeaders[name];
      outHeaders["accept-encoding"] = "identity";
    }
    const scrubMap = swap.swapped.length ? swap.scrub : null;

    const upReq = (secure ? https : http).request({
      host: address, port, method: req.method, path: swap.path, headers: outHeaders, setHost: false, agent: false,
      ...(secure ? { servername: net.isIP(hostname) ? "" : hostname, ALPNProtocols: ["http/1.1"], ...upstreamTls } : {}),
    });
    let upstream = null;
    let responded = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (!responded || upstream) socket.destroy();
      upstream?.destroy();
      upReq.destroy();
      auditEvent(base, { status, swapped: swap.swapped, refused: swap.refused, bytesUp, bytesDown });
    };
    upReq.on("socket", (s) => {
      track(s);
      if (s.connecting) connectDeadline(s, () => upReq.destroy(Object.assign(new Error("connect timeout"), { code: "CG_CONNECT_TIMEOUT" })), secure);
    });
    headerDeadline(upReq);
    upReq.on("error", (err) => {
      if (responded) { finish(); return; }
      const [category, detail] = upstreamFailure(err);
      status = err?.code === "CG_HEADER_TIMEOUT" ? 504 : 502;
      responded = true;
      socket.end(rawResponse(status, "", category, detail));
      socket.once("close", finish);
    });
    upReq.on("upgrade", (upRes, upSocket, upHead) => {
      responded = true;
      status = upRes.statusCode;
      upstream = track(upSocket);
      const swappedCores = [...prepared.grants.entries()].filter(([, grant]) => grant
        && swap.swapped.some((s) => s.secretName === (grant.secretName ?? null) && s.scope === (grant.scope ?? null) && s.owner === (grant.owner ?? null)));
      const stopWatching = watchUpgradedGrants(ctx, swappedCores, (withdrawn) => {
        auditEvent(base, { status, refused: [withdrawn], blocked: "grant-withdrawn" });
        upSocket.destroy();
        socket.destroy();
      });
      upSocket.once("close", stopWatching);
      socket.once("close", stopWatching);
      const lines = [`HTTP/1.1 ${status} ${upRes.statusMessage || http.STATUS_CODES[status] || ""}`];
      const raw = scrubRawHeaders(upRes.rawHeaders, scrubMap, swap.protectedCookies);
      for (let i = 0; i < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upHead?.length) { bytesDown += upHead.length; socket.write(upHead); }
      if (head.length) upSocket.write(head);
      upSocket.on("data", (chunk) => { bytesDown += chunk.length; });
      socket.on("data", (chunk) => { bytesUp += chunk.length; });
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      upSocket.once("close", finish);
    });
    upReq.on("response", (upRes) => {
      // Not upgraded: an ordinary response, relayed with its framing rewritten (body until close)
      // and scrubbed when a grant was swapped.
      responded = true;
      status = upRes.statusCode;
      upRes.on("data", (chunk) => { bytesDown += chunk.length; });
      upRes.on("error", () => socket.destroy());
      relayedBody(upRes, { map: scrubMap, method: req.method, onError: () => socket.destroy() }, ({ stream, decoded }) => {
        if (socket.destroyed) return; // the client left while a compressed body was probed
        const raw = scrubRawHeaders(stripRawHopByHop(upRes.rawHeaders, ["content-length", ...(decoded ? ["content-encoding"] : [])]), scrubMap, swap.protectedCookies);
        const lines = [`HTTP/1.1 ${status} ${upRes.statusMessage || http.STATUS_CODES[status] || ""}`];
        for (let i = 0; i < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`);
        lines.push("Connection: close");
        socket.write(`${lines.join("\r\n")}\r\n\r\n`);
        stream.pipe(socket);
      });
      socket.once("close", finish);
    });
    socket.once("close", () => { if (!responded) finish(); });
    upReq.end();
  }

  // ── The TLS-terminated side ────────────────────────────────────────────────────────────────────

  // Neither parser server ever listens: sockets are handed in. requestTimeout 0 keeps a long
  // upload (a big `git push`) from ever being cut; our own head/connect deadlines do that job.
  const serverOptions = { maxHeaderSize: HEAD_LIMIT, requireHostHeader: false, requestTimeout: 0 };
  const inner = http.createServer(serverOptions);
  inner.keepAliveTimeout = 30_000;
  inner.on("request", (req, res) => {
    const meta = req.socket[META];
    req.socket.setTimeout(0);
    forward({ req, res, ctx: meta.ctx, secure: true, hostname: meta.hostname, port: meta.port, address: meta.address, path: req.url, self: meta.self })
      .catch((err) => { log?.warn?.(`[egress] forward failed: ${err?.message || err}`); res.destroy(); });
  });
  inner.on("upgrade", (req, socket, head) => {
    const meta = socket[META];
    socket.setTimeout(0);
    upgrade({ req, socket, head, ctx: meta.ctx, secure: true, hostname: meta.hostname, port: meta.port, address: meta.address, path: req.url, self: meta.self })
      .catch((err) => { log?.warn?.(`[egress] upgrade failed: ${err?.message || err}`); socket.destroy(); });
  });
  inner.on("connect", (_req, socket) => socket.end(rawResponse(405, "Method Not Allowed", "nested-connect", "CONNECT inside a tunnel is not supported.")));
  inner.on("clientError", (err, socket) => clientError(err, socket));

  function terminate({ socket, head, ctx, hostname, port, address, self = null }) {
    let context;
    try {
      context = secureContextFor(hostname);
    } catch (err) {
      socket.end(rawResponse(403, "Forbidden", "invalid-destination", "No certificate can be issued for this destination."));
      return false;
    }
    // The tunnel-mode header tells cg-egress-connect this is an inspected (TLS-only) tunnel, so a
    // raw protocol to an undeclared host:port gets a reason instead of a silent drop.
    socket.write(`HTTP/1.1 200 Connection Established\r\n${TUNNEL_MODE_HEADER}: inspect\r\n\r\n`);
    if (head.length) socket.unshift(head);
    // The certificate always names the CONNECT host: that is the destination policy approved and
    // the one the upstream connection is pinned to, whatever SNI the client sends.
    const tlsSocket = track(new tls.TLSSocket(socket, {
      isServer: true,
      secureContext: context,
      SNICallback: (_servername, cb) => {
        try { cb(null, secureContextFor(hostname)); } catch (err) { cb(err); }
      },
      ALPNProtocols: ["http/1.1"],
    }));
    tlsSocket[META] = { ctx, hostname, port, address, self };
    tlsSocket.setTimeout(headTimeoutMs);
    tlsSocket.on("timeout", () => tlsSocket.destroy());
    tlsSocket.once("close", () => socket.destroy());
    inner.emit("connection", tlsSocket);
    return true;
  }

  // A raw CONNECT tunnel (no TLS termination) to the pinned address. A connect failure answers
  // 502 on the client socket and lets that response drain before the socket closes.
  function tunnel({ socket, head, base, address, port }) {
    const upstream = track(net.connect({ host: address, port }));
    let bytesUp = 0;
    let bytesDown = 0;
    let status = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (status !== 502) socket.destroy();
      upstream.destroy();
      auditEvent(base, { status, tunnel: true, bytesUp, bytesDown });
    };
    connectDeadline(upstream, () => upstream.destroy(Object.assign(new Error("connect timeout"), { code: "CG_CONNECT_TIMEOUT" })), false);
    upstream.once("error", (err) => {
      if (status) return;
      const [category, detail] = upstreamFailure(err);
      status = 502;
      socket.end(rawResponse(502, "Bad Gateway", category, detail));
    });
    upstream.once("connect", () => {
      status = 200;
      socket.write(`HTTP/1.1 200 Connection Established\r\n${TUNNEL_MODE_HEADER}: raw\r\n\r\n`);
      if (head.length) { bytesUp += head.length; upstream.write(head); }
      socket.on("data", (chunk) => { bytesUp += chunk.length; });
      upstream.on("data", (chunk) => { bytesDown += chunk.length; });
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.once("close", finish);
    socket.once("close", finish);
  }

  async function onConnect(req, socket, head) {
    socket.setTimeout(0);
    const ctx = socket[META]?.ctx;
    const target = parseAuthority(req.url);
    const base = { ctx, hostname: target?.hostname ?? null, port: target?.port ?? null, method: "CONNECT", path: null, started: Date.now() };
    const deny = (category, reason) => {
      const code = statusFor(category);
      socket.end(rawResponse(code, "", category, reason));
      auditEvent(base, { status: code, blocked: category });
    };
    if (!target) return deny("invalid-destination", "CONNECT needs a host:port target.");
    const decision = await decide(ctx, target.hostname, target.port);
    if (socket.destroyed) return undefined;
    if (!decision.ok) return deny(decision.category, decision.reason);
    if (decision.tunnel) return tunnel({ socket, head, base, address: decision.address, port: target.port });
    return terminate({ socket, head, ctx, hostname: target.hostname, port: target.port, address: decision.address, self: decision.self || null });
  }

  // ── The plain side (what the client socket speaks first) ──────────────────────────────────────

  async function onPlainRequest(req, res) {
    req.socket.setTimeout(0);
    const ctx = req.socket[META]?.ctx;
    let url = null;
    try { url = new URL(req.url); } catch { url = null; }
    const hostname = url ? normalizeHost(url.hostname) : null;
    const port = url ? Number(url.port || 80) : null;
    const base = { ctx, hostname, port, method: req.method, path: url ? pathOnly(url.pathname) : null, started: Date.now() };
    const reject = (status, category, detail) => {
      req.resume();
      res.writeHead(status, { "content-type": "application/json", connection: "close" }).end(jsonBody(category, detail));
      auditEvent(base, { status, blocked: category });
    };
    if (!url || url.protocol !== "http:") return reject(400, "not-a-proxy-request", "Send CONNECT for https, or an absolute http:// URL.");
    const decision = await decide(ctx, hostname, port);
    if (!decision.ok) return reject(statusFor(decision.category), decision.category, decision.reason);
    return forward({ req, res, ctx, secure: false, hostname, port, address: decision.address, path: `${url.pathname}${url.search}`, self: decision.self || null });
  }

  async function onPlainUpgrade(req, socket, head) {
    socket.setTimeout(0);
    const ctx = socket[META]?.ctx;
    let url = null;
    try { url = new URL(req.url); } catch { url = null; }
    if (!url || url.protocol !== "http:") {
      socket.end(rawResponse(400, "Bad Request", "not-a-proxy-request", "Send CONNECT for https, or an absolute http:// URL."));
      return;
    }
    const hostname = normalizeHost(url.hostname);
    const port = Number(url.port || 80);
    const decision = await decide(ctx, hostname, port);
    if (!decision.ok) {
      socket.end(rawResponse(statusFor(decision.category), "", decision.category, decision.reason));
      auditEvent({ ctx, hostname, port, method: req.method, path: pathOnly(url.pathname), started: Date.now() }, { status: statusFor(decision.category), blocked: decision.category });
      return;
    }
    await upgrade({ req, socket, head, ctx, secure: false, hostname, port, address: decision.address, path: `${url.pathname}${url.search}`, self: decision.self || null });
  }

  // A parse error gets a JSON 400/431; a transport error (reset, TLS alert) just closes.
  function clientError(err, socket) {
    if (!String(err?.code || "").startsWith("HPE_") || !socket.writable || socket.destroyed) { socket.destroy(); return; }
    const tooLarge = err?.code === "HPE_HEADER_OVERFLOW";
    socket.end(tooLarge
      ? rawResponse(431, "Request Header Fields Too Large", "head-too-large", "The request head exceeds 64 KB.")
      : rawResponse(400, "Bad Request", "bad-request", "The request could not be parsed."));
  }

  const front = http.createServer(serverOptions);
  front.on("connect", (req, socket, head) => {
    onConnect(req, socket, head).catch((err) => { log?.warn?.(`[egress] CONNECT failed: ${err?.message || err}`); socket.destroy(); });
  });
  front.on("request", (req, res) => {
    onPlainRequest(req, res).catch((err) => { log?.warn?.(`[egress] request failed: ${err?.message || err}`); res.destroy(); });
  });
  front.on("upgrade", (req, socket, head) => {
    onPlainUpgrade(req, socket, head).catch((err) => { log?.warn?.(`[egress] upgrade failed: ${err?.message || err}`); socket.destroy(); });
  });
  front.on("clientError", (err, socket) => clientError(err, socket));

  // Hand one accepted client connection to the proxy. `ctx` is opaque here: it is passed back to
  // policyFor / resolveGrant / canUse / audit (the channel, typically).
  function serveEgressConnection(socket, ctx) {
    track(socket);
    if (closed) return;
    socket[META] = { ctx };
    socket.setTimeout(headTimeoutMs);
    socket.on("timeout", () => socket.destroy());
    front.emit("connection", socket);
  }

  // Destroy every live client, tunnel and upstream socket; later connections are refused.
  function close() {
    closed = true;
    for (const socket of live) socket.destroy();
    live.clear();
    httpsAgent.destroy();
    httpAgent.destroy();
  }

  return { serveEgressConnection, close, get liveSockets() { return live.size; } };
}
