import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { KEY_PURPOSES, purposeKey } from "../util/purpose-keys.js";
import { validApprovalPosture } from "./approval-posture.ts";

const VERSION = 2;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
import { RUN_ORIGINS } from "../engines/contract.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformOr } from "../platforms/registry.js";

const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const ORIGINS = new Set(RUN_ORIGINS); // single source: engines/contract.js

const encode = (value) => Buffer.from(value).toString("base64url");
// `secret` is the daemon's master secret; the HMAC key is the run-capability key derived from it
// (src/util/purpose-keys.js), so a capability tag can never be confused with any other signed kind.
const sign = (payload, secret) => createHmac("sha256", purposeKey(secret, KEY_PURPOSES.RUN_CAPABILITY)).update(payload).digest("base64url");

// `toolset` and `progressReport` are part of the SIGNED grant (v0.8): the gateway MCP server used
// to read them from CG_TOOLSET / CG_PROGRESS_REPORT in its own environment, which only works when
// the daemon spawns the server itself. A containerized run reaches the server over the daemon's
// unix socket (src/mcp/socket-server.js), where the only thing the caller presents is this bearer —
// so the bearer alone must fix the tool surface. Both are OPTIONAL claims: a token minted by an
// older build (or by a path that still relies on the env) verifies exactly as before and the
// reader falls back to its environment. Neither can WIDEN anything: an absent/blank toolset is the
// full control plane (today's default) and progressReport only adds one ack-only tool.
//
// `remoteMcps` (optional, P1 of the container-secrets plan) names the header-bearing remote MCP
// servers this run may reach through the daemon's `remote-mcp` socket relay. The names are the
// whole claim — the URL and the credential live only in the daemon's in-memory registry
// (src/mcp/remote-mcp-registry.js), keyed by this token's `jti` — so a container holding the token
// can dial exactly those servers and nothing else, and never sees their headers. `jti` may be
// fixed by the caller so it can register under the same key before handing the token out.
export const REMOTE_MCP_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
export const MAX_REMOTE_MCPS = 16;
const MAX_REMOTE_MCP_NAME = 64;

export function validRemoteMcpName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= MAX_REMOTE_MCP_NAME && REMOTE_MCP_NAME_RE.test(name);
}

function validRemoteMcps(claims) {
  if (claims.remoteMcps === undefined) return true; // older grants authorize no relayed servers
  return Array.isArray(claims.remoteMcps) && claims.remoteMcps.length <= MAX_REMOTE_MCPS &&
    claims.remoteMcps.every(validRemoteMcpName) && new Set(claims.remoteMcps).size === claims.remoteMcps.length;
}

// `scope` names the ONE socket service family a token opens. "gateway-tools" (the default) is the
// run's control-plane grant; "composio-exec" is the narrow grant a container SCRIPT holds for the
// Composio script relay (src/mcp/composio-exec.js) — it opens nothing else, and a gateway-tools
// token does not open the relay. Verification requires the exact scope the caller asks for.
export const CAPABILITY_SCOPES = Object.freeze(["gateway-tools", "composio-exec"]);

// `composioWorkspace` (optional) is the Composio workspace the run's own identities were named in
// (the conversation's Slack team, Entra tenant or Google Cloud project). The script relay names a
// department member's Composio identity from it when that person's account is on the same kind of
// workspace, so the relay never falls back to a deployment-wide default for a person (composio-exec.js).
const MAX_COMPOSIO_WORKSPACE = 256;
function validComposioWorkspace(claims) {
  const value = claims.composioWorkspace;
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= MAX_COMPOSIO_WORKSPACE && !/[\u0000-\u001f\u007f]/.test(value));
}

export function mintGatewayCapability({ secret, channelId, slug, authorId, threadKey, admissionThreadKey, settingsThreadKey, questionThreadKey, sudoSchedule = false, origin, engine, principalTrusted = true, privateAccess = false, toolset = "", progressReport = false, composioSessions = [], composioWorkspace = undefined, remoteMcps = undefined, approvalPosture = undefined, jti = undefined, scope = "gateway-tools", now = Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!CAPABILITY_SCOPES.includes(scope)) throw new Error("Invalid gateway capability scope");
  if (!secret || !channelId || !slug || !authorId || !threadKey || !ORIGINS.has(origin)) {
    throw new Error("Cannot mint gateway capability without a complete run identity");
  }
  if (jti !== undefined && (typeof jti !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(jti))) {
    throw new Error("Invalid gateway capability id");
  }
  const ttl = Math.min(Math.max(1, Number(ttlMs) || DEFAULT_TTL_MS), MAX_TTL_MS);
  const claims = {
    v: VERSION,
    aud: "channelgate-mcp",
    channelId,
    slug,
    authorId,
    threadKey,
    ...(admissionThreadKey !== undefined ? { admissionThreadKey } : {}),
    ...(settingsThreadKey !== undefined && settingsThreadKey !== threadKey ? { settingsThreadKey } : {}),
    ...(questionThreadKey !== undefined ? { questionThreadKey } : {}),
    ...(sudoSchedule === true ? { sudoSchedule: true } : {}),
    origin,
    engine: String(engine || ""),
    principalTrusted: principalTrusted === true,
    ...(privateAccess === true ? { privateAccess: true } : {}),
    toolset: String(toolset || ""),
    progressReport: progressReport === true,
    composioSessions,
    ...(composioWorkspace !== undefined && composioWorkspace !== "" ? { composioWorkspace } : {}),
    ...(remoteMcps !== undefined ? { remoteMcps } : {}),
    // The run's resolved mode/write posture (src/gateway/approval-posture.ts). Optional: an older
    // token without it leaves the approval decision to the stored channel, as before.
    ...(approvalPosture !== undefined ? { approvalPosture } : {}),
    scope,
    iat: now,
    exp: now + ttl,
    jti: jti || randomUUID(),
  };
  if (!validAdmissionThread(claims)) throw new Error("Invalid admission thread claim");
  if (!validSettingsThread(claims)) throw new Error("Invalid settings thread claim");
  if (!validComposioGrants(claims)) throw new Error("Invalid Composio session grants");
  if (!validComposioWorkspace(claims)) throw new Error("Invalid Composio workspace claim");
  if (!validQuestionRouting(claims)) throw new Error("Invalid question routing claims");
  if (!validRemoteMcps(claims)) throw new Error("Invalid remote MCP grants");
  if (!validApprovalPosture(claims.approvalPosture)) throw new Error("Invalid approval posture claim");
  const payload = encode(JSON.stringify(claims));
  return `${payload}.${sign(payload, secret)}`;
}

function validComposioGrants(claims) {
  if (claims.composioSessions === undefined) return true; // old grants authorize no SDK sessions
  return Array.isArray(claims.composioSessions) && claims.composioSessions.length <= 2 &&
    claims.composioSessions.every((grant) => grant && typeof grant.url === "string" &&
      grant.url.length <= 2048 && ["user", "channel"].includes(grant.kind) &&
      // The Composio user id the session acts as (optional; read by the script relay).
      (grant.id === undefined || (typeof grant.id === "string" && grant.id.length > 0 && grant.id.length <= 400)) &&
      (grant.kind !== "user" || claims.principalTrusted === true));
}

// A schedule's native reply address is separate from its per-fire engine session. Both are
// daemon-signed; a tool's input cannot select another thread or assert host execution. The
// scheduler signs it on every chat system: a scheduled question form is shown there, and the
// run's tables, charts, snippets and shared files are posted there (chat-replies.ts). The address
// is "" (the conversation itself) or a thread of the capability's OWN conversation, as that chat
// system's adapter defines one (`questionFormThread`: a Slack ts, a Teams reply chain, a Google
// Chat thread of that space) — never a synthetic session key.
function validQuestionRouting(claims) {
  const ownThread = (key) => typeof key === "string" && key.length <= 512 &&
    platformOr(platformOfConversation(claims.channelId)).questionFormThread?.(key, claims.channelId) === true;
  return (claims.questionThreadKey === undefined || claims.questionThreadKey === "" || ownThread(claims.questionThreadKey)) &&
    (claims.sudoSchedule === undefined || typeof claims.sudoSchedule === "boolean");
}

export function verifyGatewayCapability(token, { secret, now = Date.now(), scope = "gateway-tools" } = {}) {
  if (!token || !secret) return { ok: false, reason: "missing capability or signing secret" };
  const [payload, signature, extra] = String(token).split(".");
  if (!payload || !signature || extra !== undefined) return { ok: false, reason: "malformed capability" };
  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "invalid capability signature" };
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid capability payload" };
  }
  if (claims?.v !== VERSION || claims.aud !== "channelgate-mcp" || claims.scope !== scope) {
    return { ok: false, reason: "unsupported capability" };
  }
  if (!claims.channelId || !claims.slug || !claims.authorId || !claims.threadKey || !ORIGINS.has(claims.origin) || typeof claims.principalTrusted !== "boolean") {
    return { ok: false, reason: "incomplete capability claims" };
  }
  if (!validAdmissionThread(claims)) return { ok: false, reason: "invalid admission thread claim" };
  if (!validSettingsThread(claims)) return { ok: false, reason: "invalid settings thread claim" };
  if (!validComposioGrants(claims)) return { ok: false, reason: "invalid Composio session grants" };
  if (!validComposioWorkspace(claims)) return { ok: false, reason: "invalid Composio workspace claim" };
  if (!validQuestionRouting(claims)) return { ok: false, reason: "invalid question routing claims" };
  // Optional claims (see mint): validate the SHAPE when present so a tampered payload can't smuggle
  // an object/array into the tool-surface decision, but never require them — an older token that
  // omits both is still a valid grant, and the reader falls back to its environment.
  if (claims.toolset !== undefined && typeof claims.toolset !== "string") return { ok: false, reason: "invalid capability toolset" };
  if (claims.privateAccess !== undefined && claims.privateAccess !== true) return { ok: false, reason: "invalid private access claim" };
  if (claims.progressReport !== undefined && typeof claims.progressReport !== "boolean") return { ok: false, reason: "invalid capability progress claim" };
  if (!validRemoteMcps(claims)) return { ok: false, reason: "invalid remote MCP grants" };
  if (!validApprovalPosture(claims.approvalPosture)) return { ok: false, reason: "invalid approval posture claim" };
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp) || claims.iat > now + 30_000 || claims.exp <= now || claims.exp - claims.iat > MAX_TTL_MS) {
    return { ok: false, reason: "expired or invalid capability lifetime" };
  }
  return { ok: true, claims };
}

// The claims of a token THIS process just minted, without re-checking the signature — for the
// minting caller that needs the exp/jti it has to register under (src/gateway/mcp.js). Never an
// authorization decision: anything arriving from outside goes through verifyGatewayCapability.
export function mintedCapabilityClaims(token) {
  const [payload] = String(token || "").split(".");
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

export const GATEWAY_CAPABILITY_TTL_MS = DEFAULT_TTL_MS;

// The signed toolset of an Antigravity run's PreToolUse hook (src/gateway/hooks/agy-pretool.ts):
// the decision tool and nothing else (src/mcp/gateway-server.js). Only the daemon mints it.
export const APPROVAL_HOOK_TOOLSET = "approval-hook";

// The hook's own capability, derived from the run's VERIFIED one: the same identity and the same
// signed approval posture, the hook toolset, a fresh id, no Composio or relayed-server grant, and
// never a longer life than the run's. Throws when the run's capability does not verify.
/** @param {string} runCapability @param {{ secret?: string, now?: number }} [options] */
export function mintApprovalHookCapability(runCapability, { secret, now = Date.now() } = {}) {
  const verified = verifyGatewayCapability(runCapability, { secret, now });
  if (!verified.ok) throw new Error(`the run's capability does not verify: ${verified.reason}`);
  const c = verified.claims;
  const { token, jti } = mintApprovalHookCapabilityFor({ ...c, ttlMs: Math.max(1, c.exp - now) }, { secret, now });
  return { token, jti, claims: c };
}

// The same hook capability straight from a run's identity, for a run that has no capability of
// its own to derive it from: a Lean run serves no MCP server, so nothing is minted for the model
// (run-engine-mcp.js), yet its tool calls still pass the hook. The caller is the daemon, holding
// the turn's resolved identity; the token never reaches the model's MCP configuration.
/**
 * @param {{ channelId: string, slug: string, authorId: string, threadKey: string, admissionThreadKey?: string, settingsThreadKey?: string, questionThreadKey?: string, sudoSchedule?: boolean, origin: string, engine: string, principalTrusted?: boolean, approvalPosture?: object, ttlMs?: number }} identity
 * @param {{ secret?: string, now?: number }} [options]
 */
export function mintApprovalHookCapabilityFor(identity, { secret, now = Date.now() } = {}) {
  const jti = randomUUID();
  const token = mintGatewayCapability({
    secret, channelId: identity.channelId, slug: identity.slug, authorId: identity.authorId, threadKey: identity.threadKey,
    admissionThreadKey: identity.admissionThreadKey, settingsThreadKey: identity.settingsThreadKey, questionThreadKey: identity.questionThreadKey,
    sudoSchedule: identity.sudoSchedule === true, origin: identity.origin, engine: identity.engine, principalTrusted: identity.principalTrusted === true,
    toolset: APPROVAL_HOOK_TOOLSET, approvalPosture: identity.approvalPosture, jti, now, ...(identity.ttlMs ? { ttlMs: identity.ttlMs } : {}),
  });
  return { token, jti };
}

// The thread whose own settings a background launch from this run resolves (thread-settings.js).
// Present only when it differs from threadKey, and then only as the thread that launched this
// run's synthetic `<thread>::…` key — a capability can never name an unrelated thread's settings.
function validSettingsThread(claims) {
  if (claims.settingsThreadKey === undefined) return true;
  const value = claims.settingsThreadKey;
  return typeof value === "string" && value.length > 0 && value.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(value)
    && typeof claims.threadKey === "string" && claims.threadKey.startsWith(`${value}::`);
}

// Billing metadata is optional for older capabilities and never changes tool authorization.
function validAdmissionThread(claims) {
  return claims.admissionThreadKey === undefined ||
    (typeof claims.admissionThreadKey === "string" && claims.admissionThreadKey.length <= 2048);
}
