// Durable control-plane approvals: the few gateway tool calls that still need a human click are
// saved as an EXACT action (tool + arguments + requester) and applied by the daemon when the card
// is clicked — minutes or days later, after a restart, with no engine process waiting. Same shape
// as the channel-instruction and secret-host approvals; this module is the generic form.
//
// Operator decision 2026-10-07 (minimum second-approval cards): a card survives only where one
// unasked call would silently hand attacker-controlled content or a secret to OTHER channels and a
// later admin message could not undo it — the gateway guide, admitting a skill source, granting a
// skill organization-wide (directly, through a template, or by approving a proposal), approving a
// server for a hidden secret, making a secret readable, Admin mode on/off, and a channel
// raw egress destination (authorized workers may approve that narrow channel grant). Every other
// control-plane change is automatic for the author who holds its authority.
import { getChannelEntry, getChannelMeta, isAdminPrincipal, isApproved } from "../config/store.js";
import { isChannelWorker } from "./egress-hosts.js";
import { canManage, isAuthorized } from "./modes.js";
import { retiredTool } from "../mcp/tool-names.ts";
import { RETIRED_TOOL_CARD_PREFIX } from "../db/retired-tool-cards-migration.ts";

export const CONTROL_PLANE_ACTION = "control_plane";
// A pending card saved under a tool name retired in 0.7.3 was translated to the call that name
// stands for now, or closed (failed, its error starting with this prefix) when the gateway was
// updated (src/db/retired-tool-cards-migration.ts). A click on a closed one is answered with
// RETIRED_TOOL_CARD_NOTICE (user-approval-requests.ts replacedCardNotice) and applies nothing.
export { RETIRED_TOOL_CARD_PREFIX };
export const RETIRED_TOOL_CARD_NOTICE = "This request was made with a tool name retired in 0.7.3 and decides nothing any more. Ask the agent again.";
// Who may click Approve: a gateway admin, a channel manager, the requester themself (a personal
// secret's owner), an authorized worker, or anyone authorized to work in the channel ("").
export const CONTROL_PLANE_TIERS = Object.freeze(["admin", "manage", "owner", "worker", ""]);

// Arguments that must never be persisted with the saved action. They are held in daemon memory
// under the approval id until the click; a restart in between loses them, and the executor then
// says so instead of applying a half-formed call. A value is the list of argument names, or a
// function of the call's arguments returning it, for a tool with actions (src/mcp/tool-actions.ts)
// whose secret belongs to one action only. A retired tool name needs no entry: no card is saved
// under one any more.
export const SECRET_ARGS = Object.freeze({
  // A peer gateway's access token, given when a skill source is added (src/mcp/tools/skills.js).
  skill_sources: (args) => (args.action === "add" ? ["token"] : []),
  // An environment secret's value (src/mcp/tools/credentials.ts, type `secret`). Its gate never
  // posts a card today; should one ever be added, the value still stays off the saved row.
  add_credential: (args) => (args.type === "secret" ? ["value"] : []),
});

/** The arguments of this saved call that must never be persisted. */
export function secretArgNames(tool, args = {}, table = SECRET_ARGS) {
  const declared = Object.hasOwn(table, String(tool || "")) ? table[tool] : [];
  const names = typeof declared === "function" ? declared(args || {}) : declared;
  return Array.isArray(names) ? names.map(String) : [];
}
const secretStash = new Map();
let invoker = null;

// `requesterTier` (optional) is the authority the REQUESTER must still hold when the click is
// applied, for a gate whose card tier is stricter than who may ask (a worker asks, an admin clicks).
export function buildControlPlaneAction(ctx, { tool, args = {}, tier = "", requesterTier } = {}) {
  if (!CONTROL_PLANE_TIERS.includes(tier)) throw new Error(`Unknown approval tier "${tier}".`);
  if (requesterTier !== undefined && !CONTROL_PLANE_TIERS.includes(requesterTier)) throw new Error(`Unknown requester tier "${requesterTier}".`);
  return {
    ...(requesterTier !== undefined && requesterTier !== tier ? { requesterTier } : {}),
    kind: CONTROL_PLANE_ACTION,
    ...(ctx.toolset === "project-work" ? { projectAudience: true } : {}),
    tool: String(tool || ""),
    args: { ...(args || {}) },
    tier,
    channelId: ctx.channelId || "",
    slug: ctx.slug || "",
    authorId: ctx.createdBy || "",
    threadKey: ctx.threadKey || "",
  };
}

// Split the arguments the row may hold from the ones it must not. `secretArgNames` records which
// were given, so a click after a restart can tell "not kept" from "never passed".
export function splitControlPlaneSecrets(action, table = SECRET_ARGS) {
  const args = { ...(action?.args || {}) };
  const names = secretArgNames(action?.tool, args, table);
  const secrets = {};
  const given = [];
  for (const name of names) {
    if (args[name] === undefined || args[name] === "") { delete args[name]; continue; }
    secrets[name] = args[name];
    given.push(name);
    delete args[name];
  }
  return { action: { ...action, args, secretArgNames: given }, secrets: given.length ? secrets : null };
}

export function stashControlPlaneSecrets(approvalId, secrets) {
  if (approvalId && secrets) secretStash.set(approvalId, { ...secrets });
}

export function takeControlPlaneSecrets(approvalId) {
  const held = secretStash.get(approvalId) || null;
  secretStash.delete(approvalId);
  return held;
}

// Registered at boot: runs a saved tool call as its original requester (server.js builds the tool
// context and invokes the handler directly, with the gate already satisfied).
export function setControlPlaneInvoker(fn) {
  invoker = typeof fn === "function" ? fn : null;
}

export function describeControlPlaneTier(tier = "") {
  if (tier === "admin") return "a gateway admin";
  if (tier === "manage") return "one of this channel's managers (or an admin)";
  if (tier === "worker") return "an authorized channel member with write access";
  if (tier === "owner") return "you (the requester)";
  return "anyone working in this channel";
}

async function rank(userId, meta, isDM) {
  const admin = await isAdminPrincipal(userId);
  const approved = await isApproved(userId);
  return {
    admin,
    approved,
    // Admitted to this conversation by the one rule (an admin, or an approved user its policy admits).
    member: Boolean(meta) && isAuthorized(meta, userId, Boolean(isDM), { isAdminUser: admin, isApprovedUser: approved }),
    manager: admin || canManage(meta || {}, { authorId: userId, isAdminUser: admin, isApprovedUser: approved }),
  };
}

// The conversation a saved call opened (code_channel `open`), handed to the settled card to link:
// a bare conversation id and a short label, or nothing.
function openedConversation(value) {
  const conversationId = typeof value?.conversationId === "string" ? value.conversationId.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,199}$/.test(conversationId)) return null;
  const label = typeof value?.label === "string" && value.label.trim() ? value.label.trim().slice(0, 80) : "Open the conversation";
  return { conversationId, label };
}

// The durable executor (server.js setDurableApprovalExecutor) for a CONTROL_PLANE_ACTION row.
export async function executeControlPlaneApproval(record) {
  const action = record?.action;
  try {
    if (record?.status !== "executing" || action?.kind !== CONTROL_PLANE_ACTION || !action.tool || typeof action.args !== "object"
        || !CONTROL_PLANE_TIERS.includes(action.tier || "")
        || (action.requesterTier !== undefined && !CONTROL_PLANE_TIERS.includes(action.requesterTier))
        || action.channelId !== record.channelId || action.slug !== record.slug || action.authorId !== record.authorId) {
      throw new Error("Invalid saved control-plane approval.");
    }
    // A card saved under a tool name retired since (cards never expire) is never applied under
    // the old name: the update's migration translated or closed every pending one, and any other
    // fails here and nothing runs (src/mcp/tool-names.ts).
    const retired = retiredTool(action.tool);
    if (retired) {
      throw new Error(`This request was saved under \`${action.tool}\`, which became \`${retired.tool}\` in ${retired.retiredIn}, and is no longer applied under the old name. Ask again; nothing was changed.`);
    }
    if (typeof invoker !== "function") throw new Error("The gateway cannot apply saved control-plane approvals right now.");
    const entry = await getChannelEntry(action.channelId);
    const meta = await getChannelMeta(action.slug);
    if (!entry || entry.slug !== action.slug || !meta || (meta.channelId && meta.channelId !== action.channelId)) {
      throw new Error("The approval's channel no longer matches its original destination.");
    }
    // The requester's authority TODAY: an admin tool needs an admin requester, a manager tool a
    // manager, anything else someone still allowed to work here. Being eligible when the card was
    // posted is not evidence of holding the authority now.
    const requester = await rank(action.authorId, meta, entry.isDM);
    const tier = action.tier || "";
    const asked = action.requesterTier ?? tier;
    if (asked === "worker" && !(await isChannelWorker(action.channelId, action.slug, action.authorId))) throw new Error("The requester no longer has write access in this channel.");
    if (asked === "admin" && !requester.admin) throw new Error("The requester is no longer an admin.");
    if (asked === "manage" && !requester.manager) throw new Error("The requester no longer manages this channel.");
    if (!requester.admin && !requester.member) throw new Error("The requester is no longer authorized in this channel.");
    // The human factor: the admin UI's session IS an admin; a decision link is bound to the
    // requester and its route re-validates them on every POST; a chat click is checked here.
    if (record.decidedBy !== "admin UI" && record.decidedBy !== "link") {
      const clicker = await rank(record.decidedBy, meta, entry.isDM);
      const meets = tier === "worker" ? await isChannelWorker(action.channelId, action.slug, record.decidedBy)
        : tier === "admin" ? clicker.admin
        : tier === "manage" ? clicker.manager
          : tier === "owner" ? clicker.admin || record.decidedBy === action.authorId
            : clicker.admin || clicker.member;
      if (!meets) throw new Error(`Only ${describeControlPlaneTier(tier)} can approve this.`);
    }
    const secrets = takeControlPlaneSecrets(record.id) || {};
    for (const name of action.secretArgNames || []) {
      if (secrets[name] === undefined) {
        throw new Error(`The \`${name}\` given with this request was not kept across a gateway restart. Call ${action.tool}${typeof action.args?.action === "string" ? ` (action \`${action.args.action}\`)` : ""} again.`);
      }
    }
    const tool = action.tool;
    const outcome = await invoker({
      tool,
      args: { ...action.args, ...secrets },
      channelId: action.channelId,
      slug: action.slug,
      authorId: action.authorId,
      ...(action.projectAudience === true ? { projectAudience: true } : {}),
      threadKey: action.threadKey,
      // Who clicked ("admin UI", "link" or a user id): the call still runs AS the requester, and
      // a handler that audits its change names both (mcp/tools/tokens.js auditSecret).
      approvedBy: String(record.decidedBy || ""),
    });
    const message = String(outcome?.text ?? outcome ?? "").trim();
    if (outcome?.ok === false || /^(🚫|❌|Only |Couldn't|Could not|Channel isn't|No channel)/u.test(message)) {
      throw new Error(message || `${tool} refused the saved call.`);
    }
    const opened = openedConversation(outcome?.opened);
    const applied = message || "Applied.";
    return opened ? { ok: true, completed: true, label: tool, message: applied, opened } : { ok: true, completed: true, label: tool, message: applied };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export function __resetControlPlaneApprovals() {
  secretStash.clear();
  invoker = null;
}
