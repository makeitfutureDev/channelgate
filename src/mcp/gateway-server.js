import { registerIncomingCallTool, incomingCallProblem } from "./tools/incoming-calls.ts";
// Gateway control MCP server. Injected into every gated run, scoped to the current principal by a
// daemon-signed, expiring capability. Exposes scheduling tools (anyone allowed in the channel) and
// channel-admin tools to manage the channel's MCP allowlist (admins only). Tool registrations live
// in ./tools/* — one module per group, each exporting register(server, ctx).
//
// TWO ENTRIES, ONE SERVER (v0.8). `createGatewayMcpServer(ctx)` is the shared factory:
//   • host backend — this file run as a stdio CHILD of the engine (the entry at the bottom). It
//     builds its ctx from the environment exactly as before (CG_GATEWAY_CAPABILITY, CG_ENGINE,
//     CG_TOOLSET, CG_PROGRESS_REPORT) and talks to the daemon over 127.0.0.1/internal/* with the
//     shared secret. Wire format unchanged.
//   • container backend — the daemon itself serves one instance per connection on its unix socket
//     (src/mcp/socket-server.js). There is no DB, no config dir and no daemon port inside a
//     container, so that path passes the daemon's own handlers in `ctx.daemon` and the identity
//     comes from the bearer alone (ctxFromClaims).
// Everything a tool needs therefore travels in `ctx` — including `ctx.threadKey`, which used to be
// smuggled through `process.env.CG_THREAD_KEY`. A per-connection server cannot own process env.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getChannelMeta, getUser, isAdmin, isApproved } from "../config/store.js";
import { listForChannel } from "../config/schedules.js";
import { buildNotifyPatch, failureWebhookCard, newFailureWebhook } from "../gateway/automation-notify.ts";
import { assertPublicHttpUrl } from "../web/security.js";
import { canManage, channelMode, isApiPrincipal, isAgentPrincipal, isAuthorized } from "../gateway/modes.js";
import { effectiveMeta } from "../gateway/effective-meta.js";
import { reachesSettings } from "../gateway/origins.ts";
import { getEngine as getDefaultEngine } from "../config/settings.js";
import { gatewayRoot } from "../config/paths.js";
import { APPROVAL_HOOK_TOOLSET, verifyGatewayCapability } from "../gateway/mcp-capability.js";
import { decideAgyToolPermission } from "../gateway/agy-tool-policy.ts";
import { z } from "zod";
import { permissionPromptIsModelOnly } from "../gateway/direct-permission-requests.ts";
import { adapterFor, harnessOf } from "../engines/registry.js";
import { HARNESS_IDS } from "../engines/license-state.js";
import { registerRunStatus } from "./tools/run-status.ts";
import { register as registerSchedules } from "./tools/schedules.js";
import { register as registerBackground, registerPermissionPrompt } from "./tools/background.js";
import { register as registerChannelAdmin, registerMemoryTool, registerMemoryReadTools } from "./tools/channel-admin.js";
import { conversationSettingAuthz, conversationSettingRefusal, conversationToolDoor, register as registerSettings, settingsToolScope } from "./tools/settings.ts";
import { doorRuleOf } from "../gateway/settings/authority.ts";
import { SETTINGS } from "../gateway/settings/registry.ts";
import { POSTURE_MODE, parseMode } from "../gateway/settings/posture.ts";
import { DIRECTORY_DESCRIPTION, DIRECTORY_EXAMPLES, DIRECTORY_HIDDEN } from "../gateway/settings/directory.ts";
import { WORKSPACE_EXTRA_FOLDERS, extraFoldersRequestWidens } from "../gateway/settings/workspace.ts";
import { checkCredentialArgs, register as registerCredentials } from "./tools/credentials.ts";
import { register as registerChatReplies } from "./tools/chat-replies.ts";
import { register as registerTeamsNative } from "./tools/teams-native.js";
import { register as registerConversationHistory } from "./tools/conversation-history.js";
import { register as registerLicense } from "./tools/license.js";
import { GATEWAY_SETTINGS_ORIGIN_REFUSAL, gatewaySettingsCard, gatewaySettingsOrigin, gatewaySettingsProblem, register as registerGatewaySettings } from "./tools/gateway-settings.ts";
import { register as registerChannelDatabase } from "./tools/channel-database.js";
import { register as registerWorkspaceRead } from "./tools/workspace-read.js";
import { register as registerSkills } from "./tools/skills.js";
import { getProposal } from "../gateway/skills/catalog.js";
import { proposalDecider } from "../gateway/skills/authoring.js";
import { register as registerAgentDirectory } from "./tools/agent-directory.js";
import { register as registerAgentMail } from "./tools/agent-mail.js";
import { register as registerMyConversations, CONVERSATIONS_IPC } from "./tools/my-conversations.ts";
import { register as registerQuestions } from "./tools/questions.js";
import { register as registerSshAccess } from "./tools/ssh-access.js";
import { register as registerEgressHosts } from "./tools/egress-hosts.js";
import { isChannelWorker, prepareEgressHost, preparePrivateHost } from "../gateway/egress-hosts.js";
import { sshRequestTarget } from "../gateway/ssh-access.js";
import { SSH_SELF_GRANT_TIER, sshSelfGrantCard, sshSelfGrantIsAutomatic, sshSelfGrantProblem } from "../gateway/ssh-self-grant.ts";
import { register as registerFileSharing, describeDuration } from "./tools/file-sharing.js";
import { SHARE_LINK_DEFAULT_MINUTES } from "../gateway/public-file-links.js";
import { register as registerEmail } from "./tools/email.js";
import { register as registerCodeChannels } from "./tools/code-channels.js";
import { register as registerCodeSpaces, codeSpaceOpenProblem } from "./tools/code-spaces.ts";
import { codeChannelKindOf } from "../gateway/code-channels.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformOr } from "../platforms/registry.js";
import { register as registerThreadForks } from "./tools/thread-forks.js";
import { prepareThreadForkApproval, describeThreadForks } from "../gateway/thread-fork-approvals.js";
import { prepareInstructionApproval } from "../gateway/instruction-approvals.js";
import { guideLostPlaceholders, validGuideFile } from "../gateway/guide.js";
import { lostPlaceholderWarning } from "../gateway/guide-placeholders.ts";
import { buildControlPlaneAction, describeControlPlaneTier } from "../gateway/control-plane-approvals.js";
import { CREDENTIAL_NOTICE_IPC } from "../gateway/credential-tools.ts";
import { APP_CONNECTIONS_IPC } from "../gateway/app-connection-tools.ts";
import { CallToolRequestSchema, InitializeRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ownsDirectMessage } from "../gateway/modes.js";
import { NO_STANDING, actionAudiencesOf, audience, audienceOf, audienceStamp, offeredActions, offeredTo } from "./tool-audience.ts";
import { actionToolDescription, checkActionArgs, hiddenFieldValues } from "./tool-actions.ts";
import { retiredTool, retiredToolAnswer, retiredTools } from "./tool-names.ts";
import { logEvent } from "../util/logger.js";

export const text = (t) => ({ content: [{ type: "text", text: t }] });

// ── Daemon IPC ────────────────────────────────────────────────────────────────────────────────
// Four daemon-side effects a tool can ask for: start background work, ask a human in the conversation, queue
// a safe restart, start/inspect a channel's Google Drive sync pass (the pass must run in the daemon
// so it shares the per-channel in-flight guard and outlives the turn). `kind` is also the /internal/<kind> route name, so the two transports stay in
// lockstep. A tool never learns which one it is using.
// `credential-notice` (gateway/credential-tools.ts) posts the thread notice a new self-service
// token is announced with; the daemon writes the text, the tool only names what was created.
// `app-connections` (gateway/app-connection-tools.ts) lists the author's own application
// connections and removes one that no longer works; the provider key stays in the daemon.
export const DAEMON_IPC_KINDS = Object.freeze(["background", "approval", "restart", "drivesync", "agent-directory", "agent-mail", "code-channel", "skill-swap", "capability", "conversations", CREDENTIAL_NOTICE_IPC, APP_CONNECTIONS_IPC]);

// Daemon-IPC credentials for the CHILD-PROCESS transport (the /internal/* endpoints). The Claude
// path forwards CG_APPROVAL_SECRET/CG_PORT via the --mcp-config env; the Codex path can't — its
// MCP config crosses via argv-visible `-c` overrides where a secret must never ride — so the
// daemon writes both to a 0600 internal-auth.json at boot. Env wins when present; the file is the
// lazy-cached fallback for both values (CHANNELGATE_DIR is forwarded on both engine paths).
let internalAuthCache; // undefined = not read yet; null = missing/unreadable
function internalAuth() {
  if (internalAuthCache === undefined) {
    try {
      internalAuthCache = JSON.parse(readFileSync(path.join(gatewayRoot(), "config", "internal-auth.json"), "utf8"));
    } catch {
      internalAuthCache = null;
    }
  }
  return internalAuthCache || {};
}
export const hostApprovalSecret = () => process.env.CG_APPROVAL_SECRET || String(internalAuth().secret || "");
export const hostApprovalPort = () => process.env.CG_PORT || String(internalAuth().port || "") || "4747";

// Child-process transport: loopback HTTP + the shared secret (today's behaviour, byte for byte).
export function createHttpDaemonIpc({ secret = hostApprovalSecret, port = hostApprovalPort } = {}) {
  return {
    mode: "http",
    available: () => Boolean(secret()),
    // `signal`: the tool call this IPC serves ended (the engine cancelled it or hung up); the
    // request is dropped, which the daemon's route reads as the waiting call having ended.
    /** @param {string} kind @param {any} body @param {{ timeoutMs?: number, signal?: AbortSignal | null }} [options] */
    async call(kind, body, { timeoutMs = 15_000, signal = null } = {}) {
      if (!DAEMON_IPC_KINDS.includes(kind)) throw new Error(`unknown daemon IPC "${kind}"`);
      const res = await fetch(`http://127.0.0.1:${port()}/internal/${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-cg-secret": secret() },
        body: JSON.stringify(body || {}),
        signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
      });
      return (await res.json().catch(() => ({}))) || {};
    },
  };
}

// In-process transport: the daemon calls its OWN handlers. No port, no shared secret, no loopback
// check — which is the point: a container must never hold CG_APPROVAL_SECRET or CG_PORT, and
// there is no route for it to reach even if it did.
export function createDirectDaemonIpc(handlers = {}) {
  return {
    mode: "direct",
    available: (kind) => typeof handlers?.[kind] === "function",
    // `signal` reaches the handler: the tool call it serves ended (cancelled, or its socket closed).
    /** @param {string} kind @param {any} body @param {{ signal?: AbortSignal | null, timeoutMs?: number }} [options] */
    async call(kind, body, { signal = null } = {}) {
      if (!DAEMON_IPC_KINDS.includes(kind)) throw new Error(`unknown daemon IPC "${kind}"`);
      if (typeof handlers?.[kind] !== "function") throw new Error(`${kind} is unavailable`);
      return (await (signal ? handlers[kind](body || {}, { signal }) : handlers[kind](body || {}))) || {};
    },
  };
}

// ── The per-run context ───────────────────────────────────────────────────────────────────────
// A4: CG_* identity strings are not authority. The daemon signs the complete run identity and the
// MCP server derives every principal field from that grant. Validation is repeated at the tool-call
// chokepoint so an expired/tampered capability cannot retain a live session.
// The harness ids a signed `engine` claim may name as the run's active engine: every harness the
// gateway declares (license-state.js), so a new harness needs no edit here.
const ENGINE_CLAIMS = HARNESS_IDS;

// Only the exact "full" value (or no value at all) exposes the whole control plane; anything else
// is a reduced set, so a typo can never widen a helper. "ssh" is an interactive SSH session's
// surface (gateway/ssh-session.js): everything a turn has EXCEPT the tools that report into, or
// wait on, the chat thread a turn belongs to — background jobs, progress, approval cards — because
// a session has no thread; the developer answers Claude's own prompts in their terminal. The
// background memory review (gateway/memory-review.js) exists only to save what a finished
// conversation taught, so it gets the save tool and nothing else — no schedules, no admin
// switches, no chat writes.
export const SSH_TOOLSET = "ssh";
// A message another channel's agent sent here (gateway/agent-mail.js), answered as that agent's
// own principal: the channel's knowledge (its files, memory, this channel's own chat
// tools, approval cards) and nothing that reaches beyond the thread — no background work, no
// schedules, no admin switches, no directory, no further agent messages. Depth one, structurally.
export const AGENT_MESSAGE_TOOLSET = "agent-message";
export function normalizeToolset(value) {
  return String(value || "full");
}
// Which toolset a verified capability grants: its own `toolset` claim whenever it carries one
// (any string, blank = full), the reader's hint only when it carries none.
export function signedToolset(claims = {}, readerHint = "") {
  return typeof claims?.toolset === "string" ? claims.toolset : String(readerHint || "");
}

// The tool surface of a run with no standing (ctxFromClaims `unvouchedPrincipal`): the surfaces
// that hold settings, schedules and background work narrow to the delivered agent message's.
// `unvouched` is a VERIFIED capability saying so. A capability that failed verification has no
// claims to read: it keeps the reader's tool list, and the chokepoint answers every call with
// the reason it was rejected, which a narrowed list would hide behind "tool not found".
function unvouchedToolset(toolset, unvouched) {
  return unvouched && (toolset === "full" || toolset === SSH_TOOLSET) ? AGENT_MESSAGE_TOOLSET : toolset;
}

/**
 * Build the shared tool ctx from VERIFIED capability claims.
 * `engine` / `toolset` / `progressReport` are the reader's own environment values; the signed
 * claim wins whenever it is present, so a bearer alone fixes the tool surface. A present `toolset`
 * claim is final even when blank (see `signedToolset`).
 */
export function ctxFromClaims(claims = {}, { engine = "", toolset = "", progressReport = false, daemon = /** @type {ReturnType<typeof createDirectDaemonIpc> | ReturnType<typeof createHttpDaemonIpc> | null} */ (null), verifyCapability = null } = {}) {
  const channelId = claims.channelId || "";
  const slug = claims.slug || "";
  const claimedAuthor = claims.authorId || "";
  const threadKey = claims.threadKey || "";
  const origin = claims.origin || "";
  // A verified human (an author the chat system authenticated) versus the HTTP run API's admin key. Every tool
  // in an API run acts as the fixed API principal (config/api-principal.js): an admin of this
  // channel with no personal scope. Only a run whose OWN author is that principal gets its
  // standing: an API run names it, and so do the runs API work later spawns (a schedule, a
  // background agent), which carry the principal as their author.
  // A delivered agent message (gateway/agent-mail.js) runs as `agent:<source slug>`: no person, no
  // rank — never the API principal's admin standing, never a member's. It keeps its own id so the
  // audit trail names the source channel, and every personal/admin/manager check refuses it.
  // Any OTHER run the daemon did not vouch for (principalTrusted false) — a turn nobody typed,
  // such as a meeting-transcript summary attributed to the organizer — has NO standing either. It
  // used to be read as the API principal, an admin of the channel, so text inside a transcript
  // could change the channel's settings. The person it names is attribution only: never an admin,
  // never a manager, no personal scope, whatever that person's own rank. It keeps the id for the
  // audit trail and gets the delivered agent message's tool surface (see `toolset` below), and
  // its permission prompts are never answered by that person's rank (see `approvalBody` below).
  const agentPrincipal = isAgentPrincipal(claimedAuthor);
  const apiPrincipal = !agentPrincipal && isApiPrincipal(claimedAuthor);
  const unvouchedPrincipal = !agentPrincipal && !apiPrincipal && claims.principalTrusted !== true;
  const principalTrusted = !apiPrincipal && !agentPrincipal && !unvouchedPrincipal;
  const createdBy = claimedAuthor;
  const claimedEngine = ENGINE_CLAIMS.includes(claims.engine) ? claims.engine : "";
  const activeEngine = claimedEngine || (ENGINE_CLAIMS.includes(engine) ? engine : getDefaultEngine());
  // Which CLI the daemon SIGNED this run as (a harness id or one of its licenses; never the
  // reader's hint, which a container writes). Only Claude Code calls permission_prompt on its own.
  const signedEngine = typeof claims.engine === "string" ? claims.engine : "";
  const permissionPromptModelOnly = permissionPromptIsModelOnly(harnessOf(signedEngine) || adapterFor(signedEngine)?.cli || "");
  // Whether that license's harness reads files with tools of its own (the engine manifest's
  // `nativeFileRead`, src/engines/contract.js). A token minted before the claim existed is read by
  // the engine above. An unknown engine is read as "no": the confined workspace_* read tools stay
  // offered, which fails open toward read-only tools and never toward a shell. A wrong claim can
  // only narrow the listing; it grants nothing.
  const nativeFileRead = adapterFor(signedEngine || activeEngine)?.nativeFileRead === true;

  const loadMeta = async () => (slug ? await getChannelMeta(slug) : null);
  // requireAdmin: gateway admins only — for the DANGEROUS escalations (admin mode, network,
  // work-dir, host browse, gateway update). requireManage: the SAFE settings (MCP allowlist, bash,
  // auto) — an admin OR, when the channel opts in (manageAccess "members"/"custom"), an approved
  // member / listed manager. The author comes only from the verified run capability.
  // The HTTP run API principal ranks as an admin: its key is an admin credential. Control-plane
  // changes still need a human click on their approval card, exactly as for an admin's message.
  const requireAdmin = async () => Boolean(createdBy) && !agentPrincipal && !unvouchedPrincipal && (apiPrincipal || (await isAdmin(createdBy)));
  const requireManage = async () => {
    if (!createdBy || agentPrincipal || unvouchedPrincipal) return false;
    if (apiPrincipal) return true;
    const meta = await loadMeta();
    return canManage(meta || {}, {
      authorId: createdBy,
      isAdminUser: await isAdmin(createdBy),
      isApprovedUser: await isApproved(createdBy),
    });
  };

  const requireChannelAccess = async () => {
    if (!createdBy) return false;
    // The API key was accepted as this channel's caller; the capability is scoped to it.
    if (apiPrincipal) return Boolean(await loadMeta());
    // The daemon admitted the agent message on the requester's live access; the capability is
    // scoped to this channel.
    if (agentPrincipal) return Boolean(await loadMeta());
    // A person, or the person an unvouched run names: the daemon admitted that turn on their
    // access, and the channel's own tools keep working only while they still have it.
    const meta = await loadMeta();
    return Boolean(meta) && isAuthorized(meta, createdBy, meta.isDM, {
      isAdminUser: await isAdmin(createdBy), isApprovedUser: await isApproved(createdBy),
    });
  };

  return {
    channelId,
    slug,
    createdBy,
    threadKey,
    admissionThreadKey: claims.admissionThreadKey ?? threadKey,
    // The thread whose own settings this run uses (thread-settings.js): its own unless a signed
    // claim names the thread that launched it. Background work inherits exactly this one.
    settingsThreadKey: claims.settingsThreadKey || threadKey,
    questionThreadKey: claims.questionThreadKey,
    sudoSchedule: claims.sudoSchedule === true,
    origin,
    // The capability's own id: the Antigravity hook's run is registered under it (agy-tool-policy.ts).
    capabilityId: typeof claims.jti === "string" ? claims.jti : "",
    // Who clicked the card a saved call is being applied for (server.js's control-plane invoker).
    // Attribution only, never authority, and honored only on that path: a run's own capability
    // naming an approver is not an approval.
    approvedBy: origin === "approval" ? String(claims.approvedBy || "") : "",
    activeEngine,
    permissionPromptModelOnly,
    nativeFileRead,
    principalTrusted,
    apiPrincipal,
    agentPrincipal,
    unvouchedPrincipal,
    // The SIGNED toolset fixes the tool surface, a blank one included (blank IS "full"). Every
    // capability this build mints carries the claim, so the reader's own value — the control
    // socket's hello frame, which a container writes, or CG_TOOLSET of the stdio entry — is read
    // only for a token minted before the claim existed. It used to be read whenever the claim was
    // blank: that let the caller trade the full surface for another toolset, harmless only while
    // every other toolset is a strict subset of it.
    // An unvouched run never gets more than the delivered agent message's surface: every tool
    // beyond it changes settings, acts for a person, or leaves work behind (a schedule, a
    // background agent, a saved approval) that would later run with the named person's rank and
    // personal scope. A toolset that is already reduced stays as signed.
    toolset: unvouchedToolset(normalizeToolset(signedToolset(claims, toolset)), unvouchedPrincipal && claims.principalTrusted === false),
    // Either source may switch the ack-only report_progress tool ON — the claim (new tokens) or
    // CG_PROGRESS_REPORT (the Codex path, which sets it as an argv-visible `-c` override rather
    // than through the capability). It grants no authority: the handler acknowledges a snapshot
    // the daemon has already validated, and rendering is decided daemon-side either way.
    progressReport: claims.progressReport === true || progressReport === true,
    daemon: (() => {
      const transport = daemon || createDirectDaemonIpc({});
      // An approval request carries the run's SIGNED Auto/Admin posture, never one a caller chose:
      // the verified claim overwrites any `runPosture` in the body, and a token without the claim
      // sends none (the daemon then decides from the stored channel, as for older tokens).
      // The daemon reads the AUTHOR's rank from the id on the request (an admin author in an Admin
      // channel is answered without a card). An unvouched run names a person who did not write
      // the turn, so that person's rank must answer nothing: its posture never carries Admin, and
      // a token without the claim carries no Auto either. What is left to answer without a card
      // is what answers any member: the channel's own Auto mode, or a tool a person approved.
      const approvalBody = (body) => {
        const { runPosture: _ignored, ...rest } = body || {};
        if (unvouchedPrincipal) {
          const signed = claims.approvalPosture && typeof claims.approvalPosture === "object" ? claims.approvalPosture : { autoMode: false };
          return { ...rest, runPosture: { ...signed, adminMode: false } };
        }
        return claims.approvalPosture !== undefined ? { ...rest, runPosture: claims.approvalPosture } : rest;
      };
      // The conversation tools carry the run's SIGNED origin, whatever a body says: the daemon sends
      // a request into the person's other conversations only from a turn their message started.
      return { ...transport, call: (kind, body, options) => transport.call(kind,
        kind === "background" ? { ...body, admissionThreadKey: claims.admissionThreadKey ?? threadKey, settingsThreadKey: claims.settingsThreadKey || threadKey }
          : kind === "approval" ? approvalBody(body)
            : kind === CONVERSATIONS_IPC ? { ...body, origin: typeof claims.origin === "string" ? claims.origin : "" }
              // An application connection is listed and removed for the SIGNED author, in the
              // signed conversation, thread, origin and toolset: the daemon decides from these.
              : kind === APP_CONNECTIONS_IPC ? { ...body, createdBy, channelId, threadKey, principalTrusted,
                origin: typeof claims.origin === "string" ? claims.origin : "",
                toolset: unvouchedToolset(normalizeToolset(signedToolset(claims, toolset)), unvouchedPrincipal && claims.principalTrusted === false) }
                : body, options) };
    })(),
    // Re-checked at every tool call. Defaults to "the claims we were built from are still valid",
    // which is only correct for a caller that has no token to re-verify (tests).
    verifyCapability: verifyCapability || (() => ({ ok: true, claims })),
    text,
    requireAdmin,
    requireManage,
    requireChannelAccess,
    loadMeta,
  };
}

// ── Control-plane approval gate (the 2026-08 update plan (internal repo) A3) ───────────────────────
// A tool that changes FUTURE privileges or persistent state — channel modes/network/workdir/runtime,
// the MCP allowlist, standing instructions, connector tokens, schedules, updater/guide operations —
// must never run on the model's authority alone: during a legitimately authorized turn, injected
// content can spend the caller's authority. Every tool listed here additionally requires a human
// click in the conversation, via the "agent" approval type, which is NEVER auto-approved. Read-only tools and
// writes that land visibly in the current thread (charts, tables, snippets, lists) stay un-gated.
// Channel memory is also deliberately un-gated in every workdir: it is a routine, bounded write to
// MEMORY.md / memory/<topic>.md with its own signed-principal, path, action, and budget checks.
// Ordinary schedules (`schedules` create / update / delete) are un-gated — operator decision
// 2026-08-19: "remind me" / "check every hour" is the most ordinary request a Slack channel gets,
// and stalling every one of them on a click made the feature unusable. A schedule cannot escalate
// (it fires with origin "schedule" — A2 — in THIS channel, as its creator, no more often than the
// configured minimum interval), its visibility is configurable and its runs have durable health logs, and its `list` and
// `delete` actions make it inspectable and reversible. Accepted residual risk: injected content can
// create or drop an ordinary schedule inside an already-authorized turn. Explicit sudo tasks are
// different: creating them, enabling sudo, or editing a task that remains sudo needs an admin's
// durable approval because it authorizes future host execution with permission bypass. So is a
// failure webhook the call would newly save: the daemon POSTs it from outside the channel's
// egress proxy, so it is a new outside destination and a write-access member's card (0.7.3).
// `update_gateway` and `restart_gateway` are automatic for an admin author in every mode (decided
// with the minimum second-approval cards, 2026-10-08) and refused for anyone else. `authz` mirrors the
// handler's own check so an unauthorized caller gets the handler refusal instead of an approval
// card (no approval spam). `details(args)` builds the human-readable card; returning null skips the
// gate for that call.
const summarize = (v, n = 200) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

// `change_setting` (./tools/settings.ts) asks per key: who may ask for a conversation setting
// through the agent, as the single-setting tools it replaced asked (an organization admin for the
// mode, Auto, network, approved harnesses, work folder, additional folders and Drive folder; the
// conversation's managers for skill model swap, the VPN and the agent directory profile).
// A thread's and a person's own settings are anyone's to ask for: the settings layer decides.
// A refusal is worded by the settings layer (conversationSettingRefusal), as every other door's.
const changeSettingAuthz = ({ key } = {}) => conversationSettingAuthz(key);

// A secret's scope is an argument (`add_credential` / `remove_credential` with type `secret`); the
// organization scope is the admin tier, everything else the author's own.
export function secretScopeTier(scope) {
  const s = String(scope || "personal").trim().toLowerCase();
  return s === "organization" || s === "org" ? "admin" : "any";
}

// `change_credential` with a `mode`: who may CALL it — the organization's secrets need an admin, a
// conversation's its managers, a personal one its owner.
export function secretModeTier(scope) {
  const s = String(scope || "personal").trim().toLowerCase();
  if (s === "organization" || s === "org") return "admin";
  if (s === "conversation" || s === "channel") return "manage";
  return "any";
}
// Who may APPROVE the card a secret still posts (making it readable, approving a server for it):
// an admin for the organization's, anyone working in the channel for the conversation's, the owner
// for a personal one — the same tiers the proxy's first-use card carries
// (gateway/secret-host-approvals.js secretHostTier).
export function secretCardTier(scope) {
  const s = String(scope || "personal").trim().toLowerCase();
  if (s === "organization" || s === "org") return "admin";
  if (s === "conversation" || s === "channel") return "";
  return "owner";
}
function secretModeLabel(scope) {
  const tier = secretModeTier(scope);
  // With its own determiner: "this conversation's" takes none, so the templates add none.
  return tier === "admin" ? "the ORGANIZATION-WIDE" : tier === "manage" ? "this conversation's" : "YOUR personal";
}

/** A gate's tier: a string, or a function of the call's arguments (see a secret's scope). */
export function gateAuthz(gate, args = {}) {
  return typeof gate?.authz === "function" ? gate.authz(args ?? {}) : gate?.authz;
}

/** Who must click a gate's card: the gate's own `tier` (string or function of the arguments), else its authz. */
export function gateCardTier(gate, args = {}) {
  const own = typeof gate?.tier === "function" ? gate.tier(args ?? {}) : gate?.tier;
  if (typeof own === "string") return own;
  const authz = gateAuthz(gate, args);
  return authz === "any" ? "" : authz;
}

// What a saved call records about its REQUESTER, for a gate whose card is stricter than who may
// ask: the executor (gateway/control-plane-approvals.js) holds the requester to this tier when the
// click is applied, and to the card's own tier when it is absent. A worker who asks for what an
// admin clicks is held to "worker"; someone who asks for what only THEY needed no rank for (their
// own SSH access, which a manager clicks) is held to "" — still authorized here, nothing more.
// Cards anyone or the requester clicks ("" / "owner") never asked a rank of the requester.
export function savedRequesterTier(gate, asked, tier) {
  if (gate?.tier === undefined || typeof asked !== "string" || asked === tier) return {};
  if (asked !== "any") return { requesterTier: asked };
  return ["admin", "manage", "worker"].includes(tier) ? { requesterTier: "" } : {};
}

// What the table says per tool: `authz` is who may CALL it (checked first; a caller without it is
// refused with no card), `details(args)` is the card text — or null, which means the change is
// AUTOMATIC for that caller — and `tier` is who must click the card (defaults to the authz).
// An optional `precheck(args)` returns why the call could not be applied at all ("" when it can):
// the caller gets that reason as an error and NO card is posted. It never replaces the handler's
// own validation, which runs again when the saved call is applied.
//
// Operator decision 2026-10-07 (minimum second-approval cards). A card survives only where one
// unasked call would silently hand attacker-controlled content or a secret to OTHER channels and a
// later admin message could not undo it. Everything that is channel-scoped, visible in the thread
// and reversible — modes, network, folders, MCP servers, sources' settings, grants' removal, the
// license key, the guide's reset, updates and restarts — is automatic for the author who holds its
// authority; it is still refused for anyone else, still audited, and the model still announces it.
// A surviving card is DURABLE: the exact call is saved and applied on the click, with no deadline.
const AUTOMATIC = () => null;

// A pending proposal its skill's owning channel decides (gateway/skills/authoring.js proposalDecider).
function channelDecided(id) {
  try {
    const proposal = getProposal(Number(id));
    return proposal?.status === "pending" && proposalDecider(proposal).tier === "channel";
  } catch {
    return false;
  }
}

// A `public_link` share's card: the file and how long it will be public. An upload link has none.
function publicLinkShareCard({ path: p, purpose, minutes }) {
  if (purpose !== "share") return null;
  let duration;
  if (minutes === undefined || minutes === null || minutes === "") {
    duration = describeDuration(SHARE_LINK_DEFAULT_MINUTES);
  } else {
    const value = Number(minutes);
    duration = Number.isFinite(value) && value > 0 ? describeDuration(Math.ceil(value)) : "an invalid duration (the call will be rejected)";
  }
  return `Publish \`${summarize(p)}\` at a PUBLIC download URL for ${duration}. Anyone holding the link can download the file with no login, from anywhere.`;
}

// The gate fields beyond authz/tier/details/precheck, declared on the entry that needs them (the
// wrapper in createGatewayMcpServer reads them from the entry for the call, never by tool name):
//   prepare        — { run(args) → { args, skipCard }, failure }: validate and canonicalise the
//                    arguments before anything else; the canonical arguments are the ones saved
//                    and applied, and `skipCard` makes the call automatic (already allowed).
//                    A throw is answered as `${failure}: <reason>` and nothing is posted.
//   durablePrepare — { run(args) → { action, details }, failure }: the gate builds the saved
//                    action and the card text itself instead of saving the bare call.
//   inline         — true: the card is answered inside the turn (nothing is saved), because the
//                    model needs the result of the approved call in the same turn.
//   labels         — (durableAction) → { approve, deny }: the card's button texts.
//   subject        — (args) → how the gate's own answers name the call (default: the tool, and its
//                    action for a tool with actions).
//   refused        — (args) → the words of the gate's refusal when its authz check fails, for a
//                    tool that fronts a layer with refusals of its own (change_setting: the settings
//                    layer's words, as on every other door). The decision stays the gate's.
// A tool with an `action` (./tool-actions.ts) declares one entry per action with gateByAction; a
// tool chosen by `type` alone (./tools/credentials.ts) one entry per type with gateByType.
export function buildControlPlane(ctx) {
  const { loadMeta, createdBy, principalTrusted, channelId, threadKey, apiPrincipal, agentPrincipal, origin = "", codeSpaces: codeSpacesOverride } = ctx;
  const ownSsh = ({ user }) => principalTrusted === true && Boolean(createdBy) && sshRequestTarget(user, createdBy) === createdBy;
  // A person's own SSH access (gateway/ssh-self-grant.ts): automatic for an admin, the channel's
  // managers and a direct message's owner; anyone else's waits for a manager's click. Read fresh
  // on every call: the stored record and the person's roles of that moment decide.
  const ownSshState = async () => {
    const [meta, isAdminUser, isApprovedUser, user] = await Promise.all([loadMeta(), isAdmin(createdBy), isApproved(createdBy), getUser(createdBy)]);
    const roles = { isAdminUser: Boolean(isAdminUser), isApprovedUser: Boolean(isApprovedUser) };
    return { meta, roles, name: user?.name || createdBy, automatic: sshSelfGrantIsAutomatic(meta, createdBy, roles) };
  };
  const sudoEdit = (args = {}) => args.sudo === true || (args.sudo !== false && listForChannel(channelId).some((s) => s.id === args.id && s.sudo === true));
  const scheduleOf = (id) => listForChannel(channelId).find((s) => s.id === id) || null;
  // The failure webhook an `update` would newly save: compared with the automation's saved URL
  // (a missing automation saves nothing, and the precheck says so before any card).
  const webhookUpdate = (args = {}) => newFailureWebhook(scheduleOf(args.id), args.failure_webhook);
  // Only a call that would post a webhook card is refused here, in the handler's own words, so a
  // card is never posted for a URL or a requester the saved call would refuse.
  const webhookProblem = async (current, args = {}) => {
    const url = newFailureWebhook(current, args.failure_webhook);
    if (!url) return "";
    if (args.action === "update") {
      if (!current) return "there is no automation with that id in this conversation.";
      if (!createdBy || (current.createdBy !== createdBy && !(await ctx.requireAdmin?.()))) return "only the automation's owner or a gateway admin can send its failures to a webhook.";
    }
    const checked = await buildNotifyPatch(current || { kind: args.kind || "task", channelId }, { failureWebhook: url },
      { checkUrl: (value) => assertPublicHttpUrl(value), validThread: () => true });
    return checked.error ? `${checked.error.replace(/\.$/, "")}.` : "";
  };
  // A conversation's settings change only from a turn a person started and is watching
  // (src/gateway/settings/authority.ts toolDoorRefusal): said before a card is ever posted.
  const postureRun = () => (reachesSettings(origin) ? "" : "Settings can be changed only from a turn a person started and is watching, not from scheduled or background work.");
  // Entering or leaving Admin mode through the agent: what every other approval card relies on, so
  // an organization admin's card decides it (the settings layer asks for the same card,
  // src/gateway/settings/posture.ts). Judged on the conversation as a turn reads its mode; a value
  // that is no mode posts nothing and is refused by the layer in words.
  const adminModeCard = async (value) => {
    let to;
    try { to = parseMode(value); } catch { return null; }
    const from = channelMode(effectiveMeta((await loadMeta()) || {}));
    if ((from === "admin") === (to === "admin")) return null;
    if (to === "admin") return "Turn ADMIN MODE (no sandbox, no prompts for admin authors) ON for this channel.";
    return to === "read"
      ? "Switch this channel to Read-only: this LEAVES Admin mode (no sandbox, no prompts for admin authors) and turns shell access off."
      : "Turn ADMIN MODE (no sandbox, no prompts for admin authors) OFF for this channel: it runs in Worker mode.";
  };
  // An additional folder through the agent WIDENS what the container mounts (same containment as
  // the work folder, but beside it rather than instead of it), so adding one, or turning one
  // read-write, keeps the organization admin's card `add_channel_folder` posted (the settings layer
  // asks for the same card, src/gateway/settings/workspace.ts); removing one only narrows. Read
  // from the stored list without the host: the path is checked when the change is applied.
  // A request this run's door never admits (a spoken task or a request through the person's direct
  // message, for a setting the voice door excludes) posts no card: a click runs as the plain tool
  // door and would apply what the intermediary could not ask for. The handler refuses it in words.
  const doorExcludes = (key) => {
    const definition = SETTINGS.get(key);
    if (!definition) return false;
    try {
      const rule = doorRuleOf(definition, conversationToolDoor(ctx), { scope: "channel", from: "", to: "" });
      return rule !== "open" && "excluded" in rule;
    } catch { return false; }
  };
  const extraFoldersCard = async (value) => {
    if (doorExcludes(WORKSPACE_EXTRA_FOLDERS)) return null;
    const widened = extraFoldersRequestWidens(await loadMeta(), value);
    if (!widened.length) return null;
    return widened.map((entry) => `Mount the host folder ${summarize(entry.path)} into THIS channel's container at the same path, ${entry.mode === "ro" ? "read-only" : "read-write"}, beside its working folder? Every run here (turns, background jobs, schedules, memory reviews) will see it until an admin removes it.`).join("\n");
  };
  // The agent directory profile was never the run API's or another conversation's agent's to edit
  // (set_channel_agent_profile): the settings layer would admit the run API as an admin.
  const profileCaller = () => (apiPrincipal || agentPrincipal ? "Only this channel's authenticated managers or admins with current channel access can edit its agent profile." : "");
  const PROFILE_KEYS = new Set([DIRECTORY_DESCRIPTION, DIRECTORY_EXAMPLES, DIRECTORY_HIDDEN]);
  // Appending a standing rule: the card shows the exact text the saved action will append.
  const instructionDetails = ({ mode, text: t }) => mode === "replace" ? null : `Append to this channel's standing instructions:\n${t}`;
  return new Map([
    // ── Schedules (./tools/schedules.js) ──────────────────────────────────────────────────────
    // An ordinary task is automatic (see above); creating a sudo task, enabling sudo, or editing a
    // task that stays sudo is an organization admin's card. Reading and deleting change no privilege.
    // A failure webhook the call would newly save (automation-notify.ts newFailureWebhook) is a
    // card too, at channel_hosts' tier for a public destination (an authorized member with write
    // access clicks): the daemon POSTs it from outside the channel's network switch.
    ["schedules", gateByAction({
      create: { authz: ({ sudo }) => sudo === true ? "admin" : "any",
        tier: (args) => args.sudo === true ? "admin" : newFailureWebhook(null, args.failure_webhook) ? "worker" : "",
        precheck: (args) => webhookProblem(null, args),
        details: ({ sudo, description, prompt, failure_webhook }) => {
          const url = newFailureWebhook(null, failure_webhook);
          // The destination comes first: a long task text must never push it out of the card.
          const parts = [url ? failureWebhookCard(url, description || prompt) : "",
            sudo === true ? `Create a SUDO schedule that runs directly on the gateway HOST with permission bypass: ${summarize(description || prompt)}.\nTask instructions:\n${String(prompt || "")}` : ""].filter(Boolean);
          return parts.length ? parts.join("\n") : null;
        } },
      update: { authz: (args) => sudoEdit(args) || args.sudo !== undefined ? "admin" : "any",
        tier: (args) => !sudoEdit(args) && webhookUpdate(args) ? "worker" : "admin",
        precheck: (args) => webhookUpdate(args) ? webhookProblem(scheduleOf(args.id), args) : "",
        details: (args) => {
          const url = webhookUpdate(args);
          const current = scheduleOf(args.id);
          const parts = [url ? failureWebhookCard(url, args.description ?? (current?.description || current?.prompt)) : "",
            sudoEdit(args) ? `Update SUDO schedule ${summarize(args.id)}; future runs execute directly on the gateway HOST with permission bypass.\nTask instructions:\n${String(args.prompt ?? args.expected_prompt ?? "Read the complete task before approving.")}` : ""].filter(Boolean);
          return parts.length ? parts.join("\n") : null;
        } },
      list: { authz: "any", details: AUTOMATIC },
      runs: { authz: "any", details: AUTOMATIC },
      delete: { authz: "any", details: AUTOMATIC },
    })],

    // ── Channel configuration: MCP connections (./tools/channel-admin.js) ──────────────────────
    // The VPN, the work folder, the additional folders and the Drive folder are `change_setting`
    // keys since 0.7.3 (below). channel_connections: listing is anyone's; changing the list is
    // the channel's managers' (or an admin's), automatic.
    ["channel_connections", gateByAction({
      available: { authz: "any", details: AUTOMATIC },
      list: { authz: "any", details: AUTOMATIC },
      add: { authz: "manage", details: AUTOMATIC },
      remove: { authz: "manage", details: AUTOMATIC },
    })],

    // ── Egress destinations and SSH access (./tools/egress-hosts.js, ./tools/ssh-access.js) ──
    // channel_hosts: validated before any card, and the canonical destination is what the saved
    // call applies. A public SSH host is a write-access member's card; a private or loopback
    // destination an organization admin's. Removing one only narrows.
    ["channel_hosts", gateByAction({
      allow_ssh: { authz: "worker",
        prepare: { failure: "Couldn't request SSH egress", run: async (args) => {
          const prepared = await prepareEgressHost(ctx, args?.host, { port: args?.port });
          return { args: { host: prepared.host, ...(prepared.port === undefined ? {} : { port: prepared.port }) }, skipCard: prepared.alreadyAllowed };
        } },
        details: ({ host, port }) => `Allow raw TCP connections to ${host} for THIS channel on ${port === undefined ? "ports 22 (SSH), 5432 and 6543 (PostgreSQL)" : `TCP port ${port} only`}? This persists for future channel runs. Network must remain on; private addresses stay blocked. No SSH key or secret access is granted.` },
      allow_private: { authz: "worker", tier: "admin",
        prepare: { failure: "Couldn't request private egress", run: async (args) => {
          const prepared = await preparePrivateHost(ctx, args?.host, { port: args?.port, address: args?.address });
          return { args: { host: prepared.host, port: prepared.port, address: prepared.address }, skipCard: prepared.alreadyAllowed };
        } },
        details: ({ host, port, address }) => `Allow THIS channel to reach the PRIVATE destination ${host}:${port}, pinned to ${address}? Only an organization admin can approve. Traffic is tunnelled through the egress proxy to that exact address and port only (no other port, no other host on that network) and persists for future channel runs until revoked. No SSH key or secret access is granted.` },
      revoke_private: { authz: "worker", details: AUTOMATIC },
    })],
    // channel_ssh: personal keys are self-service (add_credential). A person's OWN SSH grant is
    // automatic for an admin, the channel's managers and a direct message's owner; anyone else's
    // is saved and one of the channel's managers clicks it (security review 2026-12-05,
    // recommendation 7: an interactive shell in the container is never one unapproved sentence
    // away for a member). A grant for ANOTHER person is a manager's own call and automatic for
    // them; removing access only reduces; showing it changes nothing.
    ["channel_ssh", gateByAction({
      show: { authz: "any", details: AUTOMATIC },
      grant: { authz: args => ownSsh(args) ? "any" : "manage", tier: SSH_SELF_GRANT_TIER,
        // Only a request that would post a card is refused here; every other refusal is the tool's own.
        precheck: async (args) => {
          if (!ownSsh(args)) return "";
          const own = await ownSshState();
          return own.automatic ? "" : sshSelfGrantProblem(own.meta, createdBy, own.roles);
        },
        details: async (args) => {
          if (!ownSsh(args)) return null;
          const own = await ownSshState();
          return own.automatic ? null : sshSelfGrantCard(own.name);
        } },
      revoke: { authz: args => ownSsh(args) ? "any" : "manage", details: AUTOMATIC },
    })],

    // ── Agent mail (./tools/agent-mail.js) ─────────────────────────────────────────────────────
    // The agent directory profile is `change_setting` keys since 0.7.3 (below).
    // Agent mail (gateway/agent-mail.js): the message lands in ANOTHER channel, attributed to the
    // requester and answered on their access, so the requester (or an admin) confirms the exact text
    // on a card first. The daemon re-runs the access gate itself; the click is the human factor
    // against an injected "ask #sales for …" — never auto-approved, in Auto mode too.
    ["send_agent_message", { authz: "any", tier: "owner", details: ({ to, message }) =>
      `Send a message to the agent in ${summarize(String(to || ""))} on your behalf:\n${summarize(String(message || ""), 1200)}\nIts reply will be posted back into this thread.` }],

    // ── Skills (./tools/skills.js) ────────────────────────────────────────────────────────────
    // Personal and channel skills are their author's / the channel members' and never wait for
    // anyone (skill `create`, `update`, `delete`, skill_grants at channel and personal scope,
    // skill_templates `apply`, skill_proposals `propose` are OPEN; their handlers enforce the
    // tier). The organization tier keeps a card ONLY where content enters every conversation:
    // admitting a source, granting a skill organization-wide directly or through a template,
    // approving a member's proposal. Reductions, settings and syncs are automatic.
    ["skill", gateByAction({
      create: { authz: "any", details: AUTOMATIC },
      update: { authz: "any", details: AUTOMATIC },
      delete: { authz: "any", details: AUTOMATIC },
      publish: { authz: "manage", details: AUTOMATIC },
      set_scope: { authz: "admin", details: AUTOMATIC },
      set_governance: { authz: "admin", details: AUTOMATIC },
    })],
    // An edit of a channel skill is decided by that channel's members with no card, like their own
    // skill `update` (the handler checks they are members of the OWNING channel); every other
    // proposal reaches past one channel and keeps the admin tier and its card.
    ["skill_proposals", gateByAction({
      propose: { authz: "any", details: AUTOMATIC },
      list: { authz: "any", details: AUTOMATIC },
      decide: {
        authz: ({ id }) => channelDecided(id) ? "any" : "admin",
        details: ({ id, decision }) => decision === "approve" && !channelDecided(id) ? `APPROVE skill proposal #${Number(id) || "?"} — its change becomes part of the shared catalog.` : null,
      },
    })],
    // A template's ADDED skill reaches every conversation that follows it: an admin's card.
    ["skill_templates", gateByAction({
      list: { authz: "any", details: AUTOMATIC },
      preview: { authz: "any", details: AUTOMATIC },
      apply: { authz: "any", details: AUTOMATIC },
      update: { authz: "admin", details: ({ template, add = [], remove = [] }) => add.length
        ? `Add to the "${summarize(template)}" skill template — every conversation following it gets ${summarize(add.join(", "))}.${remove.length ? ` Also remove: ${summarize(remove.join(", "))}.` : ""}`
        : null },
    })],
    // skill_grants: a grant at organization scope is an admin's, and adding one keeps its card
    // (the former add_org_skills); removing one is automatic (remove_org_skills). Channel and
    // personal scope are any member's own, with no card; the handler checks who the author is.
    // Department scope is its managers' and admins' (no card: a manager choosing their own
    // department's skills is the decision itself); gateway/departments.ts setDepartmentSkills
    // checks the author's live standing right before it writes.
    ["skill_grants", gateByAction({
      show: { authz: "any", details: AUTOMATIC },
      add: {
        authz: ({ scope }) => (scope === "organization" ? "admin" : "any"),
        details: ({ scope, slugs }) => (scope === "organization" ? `Grant skill(s) ORGANIZATION-WIDE (every conversation): ${summarize((slugs || []).join(", "))}` : null),
      },
      remove: { authz: ({ scope }) => (scope === "organization" ? "admin" : "any"), details: AUTOMATIC },
    })],
    // skill_sources: admins only. Admitting a source keeps its card; a peer gateway's `token` is
    // never saved with it (SECRET_ARGS in gateway/control-plane-approvals.js).
    ["skill_sources", gateByAction({
      list: { authz: "admin", details: AUTOMATIC },
      add: { authz: "admin", details: ({ kind, url }) => `Add a ${summarize(kind)} skill source and sync it: ${summarize(url)}` },
      set: { authz: "admin", details: AUTOMATIC },
      remove: { authz: "admin", details: AUTOMATIC },
      sync: { authz: "admin", details: AUTOMATIC },
      exclude: { authz: "admin", details: AUTOMATIC },
    })],

    // ── Credentials: tokens, SSH keys, public file links and environment secrets (./tools/credentials.ts) ─
    // One entry per `type` (gateByType). A person's own tokens and SSH keys answer for their
    // author with no card, as the tools they replace did (their handlers decide who may).
    //
    // Publishing bytes: a `public_link` with purpose "share" puts a channel file at an
    // unauthenticated URL for up to 48 hours, which is outward-facing and cannot be taken back
    // once fetched — so it carries a card naming the file and the duration (the 24-hour default
    // when the call names none), answered inline by
    // anyone working in the channel (the model needs the minted URL in the same turn). The
    // "upload" purpose returns null (no card): it lives minutes, is spent by the machine the turn
    // is already talking to, and gating it would stall the very step the user asked for.
    // Listing and revoking a link stay open (a revocation only takes public access away).
    //
    // Environment secrets: the caller's own accounts (or, for the organization scope, an
    // admin's). The value is in the caller's own message; a card would only echo its name back.
    // Never a value in a card or a listing (SECRET_ARGS in gateway/control-plane-approvals.js
    // would keep it off a saved card if one were ever added).
    ["add_credential", gateByType({
      api_token: { authz: "any", details: AUTOMATIC },
      skill_token: { authz: "any", details: AUTOMATIC },
      ssh_key: { authz: "any", details: AUTOMATIC },
      public_link: { authz: "any", inline: true, details: publicLinkShareCard },
      secret: { authz: ({ scope }) => secretScopeTier(scope), details: AUTOMATIC },
    })],
    ["remove_credential", gateByType({
      api_token: { authz: "any", details: AUTOMATIC },
      skill_token: { authz: "any", details: AUTOMATIC },
      ssh_key: { authz: "any", details: AUTOMATIC },
      public_link: { authz: "any", details: AUTOMATIC },
      secret: { authz: ({ scope }) => secretScopeTier(scope), details: AUTOMATIC },
      // The requester's own connection, and only one that no longer works (the daemon decides,
      // in a turn the person started): the request in their own message is the approval.
      app_connection: { authz: "any", details: AUTOMATIC },
    })],
    // `change_credential` takes one of two changes per call. `mode`: making a secret READABLE puts
    // its raw value in containers where people can read it; once read it is out. Hiding one again
    // (or `auto`) is automatic. The card is approved by the organization's admin, anyone working in
    // the conversation, or the personal secret's owner. `allow_host`: an approved server is where a
    // hidden secret's real value may go — the exfiltration guard itself. Same tiers as the proxy's
    // first-use card; the handler enforces who may ask per scope.
    ["change_credential", gateByType({
      secret: {
        authz: ({ scope, allow_host: host }) => (host === undefined ? secretModeTier(scope) : secretCardTier(scope) === "admin" ? "admin" : "any"),
        tier: ({ scope }) => secretCardTier(scope),
        precheck: ({ mode, allow_host: host }) => ((mode === undefined) === (host === undefined) ? "give exactly one of `mode` or `allow_host`." : ""),
        details: ({ name, mode, scope, allow_host: host }) => {
          if (host !== undefined) return `Allow ${secretModeLabel(scope)} secret ${summarize(name)} to be sent to ${summarize(host)} — the egress proxy will swap in its real value on that server.`;
          return mode === "readable" ? `Make ${secretModeLabel(scope)} secret ${summarize(name)} READABLE — containers will receive its RAW value.` : null;
        },
      },
    })],

    // ── Settings: the settings layer's tool door and personal preferences (./tools/settings.ts) ─
    // The settings layer's tool door (./tools/settings.ts): this thread's own harness, license,
    // model and effort, the conversation's posture and approved harnesses, and the requester's own
    // settings (their preferences and personal Composio key: automatic, only ever their own). Who may is the layer's decision, made on the capability's principal and origin and
    // the person's live role; the gate asks first per key (changeSettingAuthz), so a member is
    // refused a conversation switch with no card. A conversation's settings change only from a
    // turn a person started (postureRun), before any card. They are automatic for whoever holds
    // their authority, announced in the thread and audited (channel_meta_changed, source mcp) —
    // except entering or leaving Admin mode, and adding or widening an additional folder, which
    // keep their organization admin's card. The work folder, the Drive folder and the VPN stay
    // open to the run API principal (an admin credential); the agent directory profile does not.
    ["change_setting", {
      authz: changeSettingAuthz,
      precheck: ({ key } = {}) => (settingsToolScope(key) === "channel" ? postureRun() || (PROFILE_KEYS.has(key) ? profileCaller() : "") : ""),
      details: async ({ key, value } = {}) => (key === POSTURE_MODE ? (doorExcludes(key) ? null : adminModeCard(value)) : key === WORKSPACE_EXTRA_FOLDERS ? extraFoldersCard(value) : null),
      subject: ({ key } = {}) => (typeof key === "string" && key ? `\`change_setting\` for \`${summarize(key, 80)}\`` : "`change_setting`"),
      refused: ({ key, value } = {}) => conversationSettingRefusal(ctx, key, value, ctx.settingsService),
    }],

    // ── Standing instructions (./tools/channel-admin.js) ──────────────────────────────────────
    // Appending a standing rule is a durable card anyone working in the channel approves — rules
    // shape every member's turns, so a second pair of eyes sees them land. Replacing the whole
    // section is an admin's call (the handler enforces it) and is automatic: the handler makes
    // the model quote the complete new text in its reply, so the thread shows what changed.
    ["update_channel_instructions", { authz: "any", details: instructionDetails,
      durablePrepare: { failure: "Couldn't request the instruction update", run: async (args) => {
        const action = await prepareInstructionApproval(ctx, args);
        return { action, details: instructionDetails(action) };
      } } }],

    // ── The gateway itself: updates, restarts, the guide, the license (./tools/channel-admin.js, ./tools/license.js) ─
    ["update_gateway", { authz: "admin", details: AUTOMATIC }],
    ["restart_gateway", { authz: "admin", details: AUTOMATIC }],
    // gateway_guide: reading is anyone's. The guide is model-written text that becomes standing
    // instructions in EVERY channel, read by nobody afterwards: `update` is the one call where a
    // wrong call is both silent and global, so it keeps an admin's card. `reset` is safe.
    // `compare` only reads (a diff of shipped manual text and the saved page every turn already
    // receives). `keep` changes no page anywhere — it records that an admin reviewed a saved page
    // against today's shipped one, so it stops being flagged — and is an admin's, automatic like `reset`.
    // An `update` whose text lost a placeholder the shipped page holds (a page built from a
    // folder's filled-in copy) says so on the card, before the click; it is never refused.
    ["gateway_guide", gateByAction({
      get: { authz: "any", details: AUTOMATIC },
      compare: { authz: "any", details: AUTOMATIC },
      update: { authz: "admin", details: async ({ file, content }) => {
        const page = validGuideFile(file || "SKILL.md") || file || "SKILL.md";
        const lost = lostPlaceholderWarning(await guideLostPlaceholders({ file: page, content }), page);
        return `Overwrite gateway-usage guide file ${file || "SKILL.md"} for EVERY channel.${lost ? `\n${lost}` : ""}`;
      } },
      reset: { authz: "admin", details: AUTOMATIC },
      keep: { authz: "admin", details: AUTOMATIC },
    })],
    // gateway_license: the status is anyone's. The license key is in the admin's own message, the
    // admin UI sets it with no second step, and the worst unasked outcome (the no-key limits) is
    // undone by setting it again: `set` and `clear` are an admin's, automatic.
    ["gateway_license", gateByAction({
      status: { authz: "any", details: AUTOMATIC },
      set: { authz: "admin", details: AUTOMATIC },
      clear: { authz: "admin", details: AUTOMATIC },
    })],
    // gateway_settings (./tools/gateway-settings.ts): the gateway's own settings. Reading them is
    // an admin's. `change` moves EVERY conversation at once on text a model wrote, so it is an
    // admin's request from a turn a person is watching AND an admin's click on a durable card
    // that lists every change of the batch — one card for the whole call, however many settings
    // it names. The batch is planned before the card (a wrong key or value, a key closed to
    // agents, or nothing to change posts none) and again when the saved call is applied.
    ["gateway_settings", gateByAction({
      list: { authz: "admin", details: AUTOMATIC },
      change: { authz: "admin", tier: "admin",
        precheck: async ({ settings } = {}) => (gatewaySettingsOrigin(origin) ? "" : GATEWAY_SETTINGS_ORIGIN_REFUSAL) || gatewaySettingsProblem(settings),
        details: ({ settings } = {}) => gatewaySettingsCard(settings),
        labels: () => ({ approve: "Change settings", deny: "Cancel" }) },
    })],

    // ── Code channels and thread forks (./tools/code-channels.js, ./tools/code-spaces.ts, ./tools/thread-forks.js) ─
    // Slack code channels: opening one creates a Slack channel other people are invited into and
    // starts a turn there, so the person who asked for it confirms on a card (the model may only
    // relay the request). Archiving is reversible in Slack and open to anyone working in the
    // channel; the in-channel artifact/context updates are open (they land visibly in that channel).
    ["propose_thread_forks", { authz: "any", tier: "owner", details: () => "",
      durablePrepare: { failure: "Could not propose forks", run: async (args) => {
        const action = await prepareThreadForkApproval(ctx, args);
        return { action, details: describeThreadForks(action.forks) };
      } },
      labels: (durableAction) => ({ approve: `Create ${durableAction.forks.length} forks`, deny: "Cancel" }) }],
    // code_channel (./tools/code-channels.js on Slack, ./tools/code-spaces.ts on a "space" surface).
    // A "space" surface (Google Chat) refuses `open` before the card when it cannot open one at all.
    ["code_channel", gateByAction({
      open: { authz: "any", tier: "owner", precheck: () => codeSpaceOpenProblem({ channelId, codeSpaces: codeSpacesOverride }), details: ({ task, name, mode }) => {
        const files = mode === "in_place" ? "this channel's own files"
          : mode === "worktree" ? "a new task branch in a git worktree inside this channel's folder"
            : "a task branch in a git worktree when the folder is a repository, else this channel's own files";
        if (codeChannelKindOf(channelId) === "space") {
          return `Open a ${platformOr(platformOfConversation(channelId)).label} code space${name ? ` "${summarize(name)}"` : ""} for: ${summarize(task)}\nFiles: ${files}. A new space is created and you are added to it; the agent starts working there once approved.`;
        }
        return `Open a Slack code channel${name ? ` "${summarize(name)}"` : ""} for: ${summarize(task)}\nFiles: ${files}. Members of this channel may join it; the agent starts working there once approved.`;
      } },
      update: { authz: "any", details: AUTOMATIC },
      archive: { authz: "any", tier: "", details: ({ summary }) => `Archive this code channel${summary ? " after posting the wrap-up" : ""}. History and artifact tabs stay readable and searchable; the task branch stays on disk.` },
    })],

    // ── Calls (./tools/incoming-calls.ts) ─────────────────────────────────────────────────────
    // `precheck` answers why the call cannot be placed at all (not configured, no iPhone, one
    // already pending): the caller is told at once and no card asks for a pointless approval.
    ["call_user", { authz: "worker", tier: "owner",
      precheck: ({ reason, in_minutes = 0 }) => incomingCallProblem({ principalTrusted: principalTrusted === true, apiPrincipal, agentPrincipal, channelId, threadKey, createdBy }, reason, in_minutes),
      details: ({ reason, in_minutes = 0 }) =>
      `Ring your registered iPhone ${in_minutes ? `in ${in_minutes} minutes` : "now"} for this conversation: ${summarize(String(reason || ""), 160)}. The call can access only conversations you are currently allowed to open.` }],
  ]);
}

// A tool with an `action` (./tool-actions.ts) keeps ONE entry in the table above, composed from
// one entry per action — or per `action:type` when the type changes the decision. Every field of
// the action's entry applies to the call (authz, tier, details, precheck and the fields declared
// above), so the gate decides an action exactly as it decided the tool it replaced. An action
// with no entry is refused before any card: a new action is never ungated by omission.
export function gateByAction(entries) {
  return composedGate(entries, (byAction, args = {}) => {
    const typed = `${args?.action}:${args?.type}`;
    if (args?.type !== undefined && Object.hasOwn(byAction, typed)) return byAction[typed];
    return Object.hasOwn(byAction, String(args?.action)) ? byAction[String(args.action)] : null;
  }, (args) => `action \`${String(args?.action ?? "")}\``);
}

// A tool chosen by its `type` alone (the credential tools, ./tools/credentials.ts): one entry per
// type, composed the same way. A type with no entry is refused before any card.
export function gateByType(entries) {
  return composedGate(entries, (byType, args = {}) => (Object.hasOwn(byType, String(args?.type)) ? byType[String(args.type)] : null),
    (args) => `type \`${String(args?.type ?? "")}\``);
}

function composedGate(entries, pick, named) {
  const byAction = Object.freeze({ ...entries });
  for (const [key, entry] of Object.entries(byAction)) {
    if (!entry || entry.authz === undefined || entry.details === undefined) throw new Error(`gate entry "${key}" declares no authz or details`);
  }
  const unknown = (args) => ({ authz: "any", details: AUTOMATIC, precheck: () => `the gate has no entry for ${named(args)}.` });
  const entryOf = (args = {}) => pick(byAction, args) || unknown(args);
  return {
    byAction,
    entryOf,
    authz: (args) => gateAuthz(entryOf(args), args),
    tier: (args) => gateCardTier(entryOf(args), args),
    precheck: async (args) => {
      const entry = entryOf(args);
      return typeof entry.precheck === "function" ? entry.precheck(args) : "";
    },
    details: (args) => (typeof entryOf(args).details === "function" ? entryOf(args).details(args) : entryOf(args).details),
  };
}

/** The entry that decides this call: the action's own for a tool with actions, else the tool's. */
export function gateEntryFor(gate, args = {}) {
  return typeof gate?.entryOf === "function" ? gate.entryOf(args ?? {}) : gate;
}

// The server's MCP `instructions`. A harness that DEFERS MCP tools shows the model only a namespace
// line built from them — codex-cli 0.170 always defers and renders `mcp__gateway: <instructions>`,
// FIRST LINE ONLY, cut at 247 characters + "..." — so without them the model saw a bare
// `mcp__gateway`, found no `report_progress` in its visible tools, and told the user the progress
// plan was unavailable. One line, critical clauses first (each ends inside that window): the
// progress tool only when this run registered it, then that a deferred tool is searched for by
// name; the descriptive tool-family list goes last, where truncation is harmless.
export const NAMESPACE_LINE_WINDOW = 247;
/** Which tool reaches another channel, stated where a deferring engine reads it before any tool search. */
export const DM_ASK_ROUTING = "Reaching another channel: in the person's OWN direct message, their \"ask #sales …\", \"ask the <channel> channel …\" or \"tell #dev to …\" "
  + "is their request: call my_conversations with action `send` and `channel` (no card, opens a thread there under their name); there, send_agent_message "
  + "(agent mail, approval card) is only for an answer YOUR task needs or an explicit \"check with the agent in #sales and tell me\". "
  + "Reading one of their threads (\"the planning thread in #sales\") and sending a request into it is also my_conversations (`list` with `query`, `read`, `send`): "
  + "a message posted with their chat account through Composio is not a request to the agent there and brings no answer back, so use Composio's chat tools only when they ask "
  + "to post as themselves or for messages outside their conversations with the agent, and then say the agent there was not asked. "
  + "From a channel thread, my_conversations still works on that channel's own threads (`list`, `read`, `send` into another thread here); "
  + "only another conversation is reached with send_agent_message.";

/**
 * Which tools read and change a setting, where a deferring engine reads it. Claude Code saw only
 * the deferred NAMES and the managed block's switch list, so it answered "which settings does this
 * conversation have?" from that list, ran a `cd` for "work in <folder> from now on" and saved "describe
 * this channel's agent as …" as a channel instruction (SETTINGS-CONV-KEYS-04, SETTINGS-FOLD-01 / -06).
 */
export const SETTINGS_ROUTING = "Settings: to read or change this conversation's settings (mode, Auto, Clean, network, work folder, additional folders, Drive, VPN, "
  + "agent directory profile), this thread's harness, license, model or effort, or the requester's own, call list_settings or change_setting; "
  + "the switches in the instructions are not the full list. Moving this conversation to another folder for good (\"work in <folder> from now on\") is change_setting `workspace.workDir`, never a `cd`; "
  + "describing what this agent handles is `directory.description`, never a channel instruction.";

/**
 * What a missing tool means, where a deferring engine reads it. The list is the requester's own
 * (./tool-audience.ts): without this a member's "restart the gateway" ends in "no such tool",
 * with it in "that needs an admin". The first sentence ends inside the namespace-line window. What
 * it rules out is working around a rank, never asking: a member's request path (the skill
 * proposal) is listed for everyone and is named, so the rule cannot be read as forbidding it.
 */
export const LISTED_FOR_REQUESTER = "Only tools this requester may use are listed. A tool for organization admins or for this conversation's managers "
  + "is listed for them alone: when one is absent, say who can ask for it; do not call it anyway or work around the rank with a shell command. "
  + "A request path that is listed still applies: skill_proposals (action `propose`) files a skill or template request for an admin to decide.";

/**
 * What a requester who is NOT an organization admin is told about the admin-only gateway actions.
 * A tool that is not listed looks like something the gateway cannot do at all: a member's "restart
 * the gateway" was answered with "someone with access to the host" and a `systemctl` line
 * (TOOLLIST-RESTART-01). Words only, never a tool name, so the instructions still name no tool this
 * requester is not offered. Each family it names is held admin-only by
 * test/gateway-tool-audience.test.ts. Added only after the requester's rank is read, at `initialize`
 * (createGatewayMcpServer), and never to an admin.
 */
export const ADMIN_ONLY_FOR_REQUESTER = "For this requester, restarting or updating the gateway, setting or clearing the product license key, "
  + "changing the gateway's own settings and changing the gateway-usage manual are organization-admin actions: asked for one, answer that it needs an organization admin "
  + "and that an admin can ask for it here in this conversation; call nothing, and suggest no shell, systemctl or host command.";

/** The closing sentence of the server instructions while the retired-name table holds a name (./tool-names.ts). */
export const RENAMED_TOOLS_NOTE = "Tool names changed in 0.7.3: an older name is refused; the gateway-usage manual's references/renamed-tools.md names the tool to call.";

/** The two toolsets that register admin and manager tools. */
const registersRankedTools = (ctx) => ctx.toolset === "full" || ctx.toolset === SSH_TOOLSET;

/**
 * `standing` is the requester's audience facts (toolAudienceFacts) once read; without it (the
 * synchronous build at construction) nothing that depends on the rank is said.
 */
export function gatewayServerInstructions(ctx, standing = null) {
  const full = ctx.toolset === "full";
  const parts = ["ChannelGate control plane."];
  if (ctx.progressReport && full) parts.push("`report_progress` (live progress plan) is available this turn.");
  parts.push("Tools here may be deferred: search this namespace by name before calling one unavailable.");
  if (registersRankedTools(ctx)) {
    parts.push(LISTED_FOR_REQUESTER);
    if (standing && standing.admin !== true) parts.push(ADMIN_ONLY_FOR_REQUESTER);
  }
  if (full) {
    parts.push("Also: chat posting, schedules, background work, approvals, memory, settings, skills.");
    // Claude Code defers these tools: before a ToolSearch it sees only their NAMES, so the routing
    // rule in their descriptions arrives too late and "ask the <channel> channel …" reads as agent
    // mail by name alone. The server instructions are in its system prompt every turn. The rule
    // names both places: the instructions are built synchronously, before any (async) conversation
    // metadata read, so one text serves a DM and a channel thread alike. The settings route is the
    // same miss, so it rides here too.
    parts.push(SETTINGS_ROUTING, DM_ASK_ROUTING);
  } else if (ctx.toolset === SSH_TOOLSET) parts.push("Also: chat posting, schedules, memory, settings, skills.");
  else parts.push("Reduced tool set: channel memory and conversation tools.");
  // Last, where the namespace line's truncation is harmless: a skill or guide naming an older
  // tool must call the tool the manual's renamed-tools page names. Said only once a name was retired.
  if (Object.keys(retiredTools()).length) parts.push(RENAMED_TOOLS_NOTE);
  return parts.join(" ");
}

// ── Who is offered which tool ─────────────────────────────────────────────────────────────────
// `tools/list` answers with the tools the CALLER can use; each tool declares its audience next to
// its registration (./tool-audience.ts). The facts are read when a client asks for the list, from
// the same live sources a handler and the gate read at a call — ctx.requireAdmin, ctx.requireManage
// and the stored conversation — never from a claim: a capability names its author, not the
// author's rank. The run API principal therefore ranks here exactly as it does at a call, and an
// agent principal has no standing. A caller whose standing cannot be read is offered what everyone
// is offered and nothing more — after one more try, and on the record (`tool_listing_no_standing`):
// a warm engine process keeps the list it read when it connected, so an admin whose one read
// failed would otherwise be told, with nothing to show why, that an admin tool is not theirs
// until that process is retired. `at` says which read fell back: the list or the warm stamp.
async function readAudienceFacts(ctx) {
  const [admin, manager, meta] = await Promise.all([ctx.requireAdmin(), ctx.requireManage(), ctx.loadMeta()]);
  return {
    admin: admin === true,
    manager: manager === true,
    dmOwner: ctx.principalTrusted === true && ownsDirectMessage(meta, ctx.createdBy),
  };
}

export async function toolAudienceFacts(ctx, at = "list") {
  let failure;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await readAudienceFacts(ctx);
    } catch (error) {
      failure = error;
    }
  }
  // Ids and the reason only; logEvent never throws.
  await logEvent("tool_listing_no_standing", {
    channel: ctx?.channelId, slug: ctx?.slug, author: ctx?.createdBy, at, error: String(failure?.message || failure).slice(0, 200),
  });
  return NO_STANDING;
}

/**
 * The listing stamp of the run whose capability carries these claims: one short value that changes
 * exactly when that author's tool list would. A warm engine process keeps the list it read when it
 * connected, so the stamp is part of the warm pool's fingerprint (gateway/run-engine-mcp.js).
 */
export async function toolAudienceStampFor(claims) {
  try {
    return audienceStamp(await toolAudienceFacts(ctxFromClaims(claims), "stamp"));
  } catch {
    return audienceStamp(NO_STANDING);
  }
}

/**
 * The shared factory. One McpServer per run (host) or per socket connection (container), with the
 * capability chokepoint and the control-plane approval gate wrapped around every registration.
 */
export function createGatewayMcpServer(ctx) {
  const server = new McpServer({ name: "channelgate", version: "1.0.0" }, { instructions: gatewayServerInstructions(ctx) });
  const CONTROL_PLANE = buildControlPlane(ctx);
  // Read at each registration (a test registers a probe tool with an entry of its own).
  server.controlPlane = CONTROL_PLANE;

  // Listing by audience. The SDK installs its own `tools/list` handler at the first registration;
  // it is wrapped as it is installed, so the answer keeps the SDK's exact shape and only loses the
  // tools this caller is not offered. Nothing else changes: a tool that is not listed is still
  // registered, so a call by name reaches the chokepoint, the gate and the handler below and is
  // refused there in their own words ("Only admins can …"). Hiding is never the authorization.
  //
  // A tool with an `action` (./tool-actions.ts) is listed when the caller is offered at least one
  // of its actions, as a copy whose `action` enum and description lines name only those actions;
  // a call with any other action still reaches the gate and the handler and is refused in words.
  //
  // Calls by an older name. The SDK's `tools/call` handler is wrapped the same way: a registered
  // name goes to its handler unchanged; a name that is not registered but retired
  // (./tool-names.ts) is never run, translated or mapped. It is answered with an error naming the
  // tool, action and fields to use now; nothing reaches a handler, the gate or a card. The
  // capability is checked first: a run that no longer verifies gets the capability text and
  // nothing is logged. Any other unknown name keeps the SDK's own answer.
  const audiences = new Map();
  const actionDefinitions = new Map();
  server.toolAudiences = audiences;
  // name → each action's audience, for a tool with actions (read by the audience tests).
  server.toolActionAudiences = new Map();
  let listingByAudience = false;
  let callsRefuseRetiredNames = false;
  const protocol = server.server;
  const setRequestHandler = protocol.setRequestHandler.bind(protocol);
  // The instructions a requester's rank changes are answered at `initialize`, from the same live
  // admin read as the tool list (a warm engine process is retired when the rank changes: the
  // listing stamp). The SDK's own answer is kept and only its `instructions` is replaced. A read
  // that fails says nothing rank-dependent (an admin must never be told an admin action is not
  // theirs); the tool list makes its own read, retry and record. The SDK's own handler is a private
  // method: if an SDK release moves it, the server keeps the instructions it was built with (no
  // rank-dependent sentence) instead of failing every turn, and test/gateway-tool-audience.test.ts
  // fails on the missing sentence.
  if (registersRankedTools(ctx) && typeof protocol._oninitialize === "function") {
    setRequestHandler(InitializeRequestSchema, async (request) => {
      const result = await protocol._oninitialize(request);
      let standing = null;
      try { standing = { admin: (await ctx.requireAdmin()) === true }; } catch { standing = null; }
      return { ...result, instructions: gatewayServerInstructions(ctx, standing) };
    });
  }
  protocol.setRequestHandler = (schema, handler) => {
    if (schema === CallToolRequestSchema) {
      callsRefuseRetiredNames = true;
      return setRequestHandler(schema, async (request, extra) => {
        const name = request?.params?.name;
        if (typeof name !== "string" || audiences.has(name)) return handler(request, extra);
        const retired = retiredTool(name);
        if (!retired) return handler(request, extra);
        const capability = await ctx.verifyCapability({ tool: retired.tool });
        if (!capability.ok) return text(`🚫 Gateway capability rejected (${capability.reason}). Start a fresh run and try again.`);
        // Ids only: which old name is still in use, by whom and where; never the arguments.
        await logEvent("retired_tool_called", { channel: ctx.channelId, slug: ctx.slug, author: ctx.createdBy, name, tool: retired.tool, via: "call" });
        const args = request.params.arguments && typeof request.params.arguments === "object" ? request.params.arguments : {};
        return { ...text(retiredToolAnswer(name, { offered: audiences.has(retired.tool), args })), isError: true };
      });
    }
    if (schema !== ListToolsRequestSchema) return setRequestHandler(schema, handler);
    listingByAudience = true;
    return setRequestHandler(schema, async (request, extra) => {
      const [listed, facts] = await Promise.all([handler(request, extra), toolAudienceFacts(ctx)]);
      const tools = [];
      for (const tool of listed.tools) {
        const definition = actionDefinitions.get(tool.name);
        if (!definition) {
          if (offeredTo(audiences.get(tool.name), facts)) tools.push(tool);
          continue;
        }
        const offered = offeredActions(definition, facts) || [];
        const all = tool.inputSchema?.properties?.action?.enum || [];
        if (!offered.length) continue;
        const hidden = hiddenFieldValues(definition, offered, facts);
        if (offered.length === all.length && !Object.keys(hidden).length) { tools.push(tool); continue; }
        const narrowed = structuredClone(tool);
        if (offered.length !== all.length) {
          narrowed.inputSchema.properties.action.enum = all.filter((action) => offered.includes(action));
          narrowed.description = actionToolDescription(definition, narrowed.inputSchema.properties.action.enum);
        }
        // A value offered to fewer callers than its action (an organization scope): dropped from the
        // field's enum for this caller, as a hidden action is; a call with it still meets the gate.
        for (const [field, values] of Object.entries(hidden)) {
          const property = narrowed.inputSchema.properties?.[field];
          if (Array.isArray(property?.enum)) property.enum = property.enum.filter((value) => !values.includes(value));
        }
        tools.push(narrowed);
      }
      return { ...listed, tools };
    });
  };

  async function passesAuthzPrecheck(authz) {
    if (authz === "worker") return ctx.principalTrusted && isChannelWorker(ctx.channelId, ctx.slug, ctx.createdBy);
    if (authz === "admin") return ctx.requireAdmin();
    if (authz === "manage") return ctx.requireManage();
    return true;
  }

  // Ask the daemon to post Approve/Deny buttons in the conversation and block for the click. Fail closed: no
  // reachable daemon, no secret, or an error means NOT approved.
  async function requireToolApproval(toolName, details, requiredTier = "", durableAction = null, labels = null) {
    if (!ctx.daemon.available("approval")) return { allow: false, reason: "approvals are unavailable right now" };
    try {
      const data = await ctx.daemon.call("approval", {
        approvalType: "agent",
        channelId: ctx.channelId,
        slug: ctx.slug,
        authorId: ctx.createdBy,
        threadKey: ctx.threadKey,
        toolName,
        toolInput: { details },
        approveText: labels?.approve || "Approve",
        denyText: labels?.deny || "Deny",
        requiredTier,
        ...(durableAction ? { durableAction } : {}),
      }, { timeoutMs: 280_000 });
      return { allow: Boolean(data.allow), pending: Boolean(data.pending), approvalId: data.approvalId || "", reason: data.comment || data.reason || "" };
    } catch (e) {
      return { allow: false, reason: e.message };
    }
  }

  // Chokepoint: authenticate every tool invocation, then apply the additional human-approval gate
  // to CONTROL_PLANE calls between the handler's authz check and its effect.
  const realRegisterTool = server.registerTool.bind(server);
  // The handlers behind the gate, for a saved control-plane approval the daemon applies on the
  // click (gateway/control-plane-approvals.js): the card WAS the human factor, so the executor
  // runs the handler directly — the handler's own authz check still runs, as the requester.
  const rawHandlers = new Map();
  // A name that is not registered (a retired one included) is never applied.
  server.invokeApproved = async (name, args) => {
    const handler = rawHandlers.get(name);
    if (!handler) throw new Error(`unknown gateway tool "${name}"`);
    if (!CONTROL_PLANE.has(name)) throw new Error(`"${name}" is not a control-plane tool`);
    const capability = await ctx.verifyCapability({ tool: name });
    if (!capability.ok) throw new Error(`gateway capability rejected (${capability.reason})`);
    const result = await handler(args ?? {}, {});
    const message = (result?.content || []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");
    // A conversation the call opened (code_channel `open`), for the settled card to link.
    const opened = result?._meta?.opened;
    return { ok: result?.isError !== true, text: message, ...(opened && typeof opened === "object" ? { opened: { ...opened } } : {}) };
  };
  server.registerTool = (name, def, handler) => {
    // No default: a tool that is listed for everyone by omission is how a new admin tool would
    // end up offered to members again.
    const who = audienceOf(def);
    if (!who) throw new Error(`gateway tool "${name}" declares no audience: wrap its definition in audience(…) (src/mcp/tool-audience.ts)`);
    audiences.set(name, who);
    if (actionAudiencesOf(def)) {
      actionDefinitions.set(name, def);
      server.toolActionAudiences.set(name, actionAudiencesOf(def));
    }
    const gate = CONTROL_PLANE.get(name);
    rawHandlers.set(name, handler);
    return realRegisterTool(name, def, async (args, extra) => {
      // Claude Code parses permission_prompt's reply as an allow/deny decision, so a refusal
      // there must keep that shape — plain text reads as "invalid permission result" to the CLI.
      const refuse = (message) => name === "permission_prompt" ? text(JSON.stringify({ behavior: "deny", message })) : text(message);
      // The verifier receives the tool name for its audit row. Both verifiers are liveness-aware:
      // the socket's checks in-process, the stdio one asks the daemon (may return a promise).
      const capability = await ctx.verifyCapability({ tool: name });
      if (!capability.ok) {
        return refuse(`🚫 Gateway capability rejected (${capability.reason}). Start a fresh run and try again.`);
      }
      // A tool with actions: the chosen action's own fields, checked strictly BEFORE the gate, so a
      // call that could never apply (a required field missing, another action's field given) is
      // answered in words with no approval card, and the gate and a saved card see only the
      // action and its own fields. The action's handler checks them again. The credential tools,
      // chosen by `type`, are checked the same way per type (./tools/credentials.ts).
      const checked = checkActionArgs(def, args) ?? checkCredentialArgs(def, args);
      if (checked && !checked.ok) return checked.result;
      if (checked) args = checked.args;
      // An HTTP run API capability is honoured like a channel member's: ctxFromClaims already
      // read it as the API principal (and any other run the daemon did not vouch for as nobody),
      // so an author a capability names never becomes authority here — personal tools refuse it,
      // and approvals never auto-pass as an admin.
      let humanApproved = false;
      if (gate) {
        // The entry that decides THIS call: a tool with actions has one per action (gateByAction).
        const entry = gateEntryFor(gate, args);
        const perAction = entry !== gate;
        const subject = typeof entry.subject === "function" ? entry.subject(args ?? {})
          : !perAction ? `\`${name}\``
            : args?.action === undefined ? `\`${name}\` with type \`${String(args?.type)}\`` : `\`${name}\` with action \`${String(args?.action)}\``;
        // Fail CLOSED at the chokepoint. The precheck mirrors the handler's own authz so an
        // unauthorized caller gets one refusal and no approval spam — but if the two ever drift
        // (a handler check relaxed below its gate tier), falling through to the handler would
        // execute a gated change with NO approval at all. Refuse here instead.
        const authz = gateAuthz(entry, args);
        if (!(await passesAuthzPrecheck(authz))) {
          const words = typeof entry.refused === "function" ? await entry.refused(args ?? {}) : "";
          if (words) return text(`🚫 ${words} Nothing was changed.`);
          return text(authz === "admin"
            ? `🚫 Only admins can run ${subject}. Nothing was changed.`
            : authz === "worker" ? `🚫 Only authorized channel members with write access can run ${subject}. Nothing was changed.`
            : `🚫 Only this channel's managers (or an admin) can run ${subject}. Nothing was changed.`);
        }
        // Validate before posting a card, and use canonical args for the exact saved action. A
        // tool with actions keeps the `action` (and `type`) its handler dispatches on.
        let skipCard = false;
        if (entry.prepare) {
          try {
            const prepared = await entry.prepare.run(args ?? {});
            args = perAction ? { action: args.action, ...(args.type === undefined ? {} : { type: args.type }), ...prepared.args } : prepared.args;
            skipCard = prepared.skipCard === true;
          } catch (error) {
            return text(`${entry.prepare.failure}: ${error.message}`);
          }
        }
        // A gate may know the saved call could not be applied: say so now instead of posting a card.
        const problem = typeof entry.precheck === "function" ? await entry.precheck(args ?? {}) : "";
        if (problem) return { ...text(`Couldn't request ${subject}: ${problem} No approval card was posted and nothing was changed.`), isError: true };
        let details = skipCard ? null : await entry.details(args ?? {});
        if (details !== null) {
          // The clicker must independently hold the card's tier ("" needs no extra rank): the
          // human factor for an admin-tier change must come from an admin, never a bystander.
          const tier = gateCardTier(entry, args);
          let durableAction = null;
          if (entry.durablePrepare) {
            try {
              ({ action: durableAction, details } = await entry.durablePrepare.run(args));
            } catch (error) {
              return text(`${entry.durablePrepare.failure}: ${error.message}`);
            }
          } else if (entry.inline !== true) {
            // Every other surviving card is durable: the exact call is saved and applied on the
            // click by the daemon, so no engine waits and no card expires. An `inline` card (the
            // public link's share) stays in the turn because the model needs the minted URL.
            durableAction = buildControlPlaneAction(ctx, { tool: name, args: args ?? {}, tier, ...savedRequesterTier(entry, gateAuthz(entry, args), tier) });
          }
          const labels = typeof entry.labels === "function" && durableAction ? entry.labels(durableAction) : null;
          const d = await requireToolApproval(name, details, tier, durableAction, labels);
          if (d.pending) {
            return text(`⏳ ${subject} is awaiting approval (request ${d.approvalId}). The exact change is saved with no deadline and survives gateway restarts. End your turn; the gateway applies it when ${describeControlPlaneTier(tier)} clicks Approve, and posts the outcome on the card. Deny or Comment cancels it. Nothing has changed yet. You are told the decision at the start of your next turn in this thread; until then, do not assume the card is still open: if the person asks for the same change again, call this tool again.`);
          }
          // Durable actions are applied only by the daemon's single-use executor. An unexpected
          // transport response must never also run the live handler and duplicate the write.
          if (durableAction) return text(`Couldn't save the approval for ${subject}: ${d.reason || "the gateway did not return a pending request"}. Nothing was changed.`);
          if (!d.allow) {
            return text(`🚫 ${subject} needs a human Approve click — and it was not approved${d.reason ? ` (${d.reason})` : ""}. Nothing was changed.`);
          }
          humanApproved = true;
        }
      }
      const result = await handler(args, extra);
      if (!humanApproved) return result;
      // The model does not see the gateway's approval UI while awaiting this tool. Keep the
      // decision visible without conflating it with the handler outcome or naming a UI/actor.
      return {
        ...result,
        content: [...(result.content || []), {
          type: "text",
          text: "Human approval was received before this tool executed. This receipt records an explicit human decision; channel Auto mode did not supply it. The gateway handles the approval UI outside the model transcript; receiving the tool result does not mean approval was bypassed. Approval does not establish whether the requested change succeeded; use the tool outcome above.",
        }],
      };
    });
  };

  // Registration order is stable within each group; the tool names/descriptions/schemas/handlers
  // are unchanged by the two-entry split.
  // workspace_list/read/search exist for a harness with no file tools of its own; one that has them
  // (ctx.nativeFileRead) reads the work folder and its additional folders with those instead. A
  // ctx built without the fact keeps them.
  const offerWorkspaceRead = ctx.nativeFileRead !== true;
  if (ctx.toolset === "full" || ctx.toolset === SSH_TOOLSET) {
    if (offerWorkspaceRead) registerWorkspaceRead(server, ctx);
    registerSchedules(server, ctx);
    if (ctx.toolset === "full") registerRunStatus(server, ctx);
    if (ctx.toolset === "full") { registerBackground(server, ctx); registerIncomingCallTool(server, ctx); }
    registerChannelAdmin(server, ctx);
    // ctx.settingsService is a test's own settings service (ctxFromClaims never sets it): the built-in one otherwise.
    registerSettings(server, ctx, ctx.settingsService);
    registerEgressHosts(server, ctx);
    registerChannelDatabase(server, ctx);
    registerCredentials(server, ctx);
    registerChatReplies(server, ctx);
    registerTeamsNative(server, ctx);
    registerConversationHistory(server, ctx);
    registerLicense(server, ctx);
    registerGatewaySettings(server, ctx);
    registerSkills(server, ctx);
    registerAgentDirectory(server, ctx);
    registerAgentMail(server, ctx);
    // An SSH session too: what the developer types there is their own request (gateway/origins.ts
    // `personMessage`), and a request sent from it reports into the channel's hub thread, never
    // into the session's thread (it has none).
    registerMyConversations(server, ctx);
    registerQuestions(server, ctx);
    registerSshAccess(server, ctx);
    registerFileSharing(server, ctx);
    registerEmail(server, ctx);
    registerCodeChannels(server, ctx);
    registerCodeSpaces(server, ctx);
    registerThreadForks(server, ctx);
  } else if (ctx.toolset === AGENT_MESSAGE_TOOLSET) {
    if (offerWorkspaceRead) registerWorkspaceRead(server, ctx);
    registerMemoryReadTools(server, ctx);
    registerMemoryTool(server, ctx);
    registerChatReplies(server, ctx);
    registerTeamsNative(server, ctx);
    registerConversationHistory(server, ctx);
    registerPermissionPrompt(server, ctx);
  } else if (ctx.toolset === APPROVAL_HOOK_TOOLSET) {
    registerApprovalHookTool(server, ctx);
  } else {
    registerMemoryTool(server, ctx);
  }
  // Fail closed if an SDK change ever installs the listing some other way: every tool listed for
  // every caller must be a failed start, never a silent return to the old surface.
  if (!listingByAudience) throw new Error("the gateway tool listing is not filtered by audience");
  // The same for calls: an older tool name must be answered with its new name, never "Tool not found".
  if (!callsRefuseRetiredNames) throw new Error("the gateway tool calls do not answer older tool names");
  return server;
}

// ── Antigravity's PreToolUse hook (src/gateway/hooks/agy-pretool.ts) ─────────────────────────────
// The ONLY tool of the hook's own capability (signed toolset "approval-hook", minted by the daemon
// beside the run's: mcp-capability.js mintApprovalHookCapability). The run's own capability never
// lists it, so the model cannot ask for a decision with the capability it holds. The decision is
// the daemon's (gateway/agy-tool-policy.ts); an ask goes to requestApproval exactly as Claude's
// permission_prompt does, carrying the run's signed posture (ctxFromClaims). The answer is always
// {"decision":"auto_approve"|"deny","reason":…}, which the hook prints for agy.
// Never offered to a model, so it is in neither of mcp-catalog.js's lists (a channel's Claude
// allow-list names model tools; this one no model capability can list).
export const HOOK_ONLY_TOOLS = Object.freeze(["tool_permission_decision"]);
function registerApprovalHookTool(server, ctx) {
  const { channelId, slug, createdBy, threadKey, text, daemon } = ctx;
  server.registerTool(
    "tool_permission_decision",
    audience("always", {
      description: "Internal — the Antigravity PreToolUse hook's decision request. Not offered to any model.",
      inputSchema: { toolCallId: z.string().max(256).optional(), tool: z.string().max(128), args: z.record(z.string(), z.any()).optional(), conversationId: z.string().max(256).optional(), stepIdx: z.number().int().min(0).optional() },
    }),
    async (args) => {
      const result = await decideAgyToolPermission({ capabilityId: ctx.capabilityId, channelId, slug, call: args || {} }, {
        loadMeta: async () => effectiveMeta((await ctx.loadMeta()) || {}),
        ask: async ({ toolName, toolInput, modelRequested }) => {
          if (!daemon.available("approval")) return { allow: false, reason: "Approvals are unavailable right now." };
          return daemon.call("approval", { channelId, slug, authorId: createdBy, threadKey, toolName, toolInput, ...(modelRequested ? { modelRequested: true } : {}) }, { timeoutMs: 280_000 });
        },
        // The engine's stream did not report the step this request names: a subagent's call, or a
        // request the run made itself. Decided once, never remembered; ids only.
        onUnvouched: (detail) => void logEvent("agy_permission_unvouched", { channel: channelId, slug, author: createdBy, ...detail }),
      });
      return text(JSON.stringify(result));
    }
  );
}

// ── Host-backend entry: this file spawned as the engine's stdio MCP child ──────────────────────
// Identity and the reduced-surface switches come from the environment the daemon put on this
// process; the signed capability is still the only authority (the CG_* strings are hints the
// claims override). Nothing here runs when the module is merely imported — the daemon's socket
// listener imports the factory above in-process.
export const CAPABILITY_UNCONFIRMED_REASON = "the gateway daemon could not confirm that this run is still live";

// The stdio server's per-call verifier: the signature and expiry are checked here, then the DAEMON
// is asked whether the capability's conversation still has live work — the same rule, refusal
// sentence and `capability_refused_idle` audit row the control socket applies
// (gateway/capability-liveness.js). The liveness registry is the daemon's in-memory record, so a
// stdio child cannot read it itself; it asks over the same loopback IPC its other daemon-side
// effects use. Fails CLOSED: an unreachable daemon or an unexpected answer refuses the call.
export function withDaemonCapabilityLiveness(verify, { token, daemon, timeoutMs = 5_000 } = {}) {
  return async ({ tool = "" } = {}) => {
    const checked = verify();
    if (!checked.ok) return checked;
    try {
      if (!daemon?.available?.("capability")) return { ok: false, reason: CAPABILITY_UNCONFIRMED_REASON };
      const answer = await daemon.call("capability", { capability: token, tool: String(tool || "").slice(0, 80) }, { timeoutMs });
      if (answer?.ok === true) return tool === "stage_file_for_composio"
        ? { ...checked, personalComposioPaused: typeof answer.personalComposioPaused === "boolean" ? answer.personalComposioPaused : undefined }
        : checked;
      return { ok: false, reason: typeof answer?.reason === "string" && answer.reason ? answer.reason.slice(0, 200) : CAPABILITY_UNCONFIRMED_REASON };
    } catch {
      return { ok: false, reason: CAPABILITY_UNCONFIRMED_REASON };
    }
  };
}

export function createGatewayMcpServerFromEnv(env = process.env, { daemon = createHttpDaemonIpc() } = {}) {
  const token = env.CG_GATEWAY_CAPABILITY || "";
  const verifySignature = () => verifyGatewayCapability(token, { secret: hostApprovalSecret() });
  const initial = verifySignature();
  const ctx = ctxFromClaims(initial.ok ? initial.claims : {}, {
    engine: env.CG_ENGINE || "",
    toolset: env.CG_TOOLSET || "",
    progressReport: env.CG_PROGRESS_REPORT === "1",
    daemon,
    verifyCapability: withDaemonCapabilityLiveness(verifySignature, { token, daemon }),
  });
  return createGatewayMcpServer(ctx);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await createGatewayMcpServerFromEnv().connect(new StdioServerTransport());
}
