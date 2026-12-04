// Permission approvals (extracted from slack/app.js — the 2026-08 restructure notes (internal repo) Phase 2.2).
// A non-admin run can hit a tool that needs permission. Claude's --permission-prompt-tool then
// calls our MCP `permission_prompt` tool, which POSTs to /internal/approval → requestApproval()
// here: we post Approve/Deny buttons in the thread and resolve the awaiting MCP call (→ Claude)
// when an authorized person clicks. "Approve for this thread" remembers the tool so a multi-step
// task isn't re-prompted for the same kind of action.
import { randomUUID } from "node:crypto";

import { logEvent } from "../util/logger.js";
import { getChannelMeta, patchChannelMeta, isAdmin, isAdminPrincipal, isApproved } from "../config/store.js";
import { effectiveMeta } from "../gateway/run.js";
import { postureAutoApproves, postureAllowsRememberedApproval } from "../gateway/approval-posture.ts";
import { permissionRequestedDirectly } from "../gateway/direct-permission-requests.ts";
import { canManage, isApiPrincipal, isAgentPrincipal, agentPrincipalSlug, isAuthorized, isIndividuallyAuthorized } from "../gateway/modes.js";
import { CONTROL_PLANE_ACTION, splitControlPlaneSecrets, stashControlPlaneSecrets } from "../gateway/control-plane-approvals.js";
import { toolTarget } from "../engines/stream.js";
import {
  approvalActionKey,
  createApprovalRequest,
  deleteApprovalRequest,
  findPendingApproval,
  getApprovalRequest,
  listPendingApprovalRequests,
  patchPendingApproval,
  transitionApprovalRequest,
} from "../gateway/approval-requests.js";
import { retireApprovalLinkTokens } from "../gateway/approval-link-tokens.js";
import { approvalLinkBase, approvalLinksMessage, buildApprovalLinks } from "../web/approval-links.js";
import { slackAdapter } from "../platforms/slack.js";
import { approvalDeliveryFor } from "../platforms/approval-delivery.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformOr } from "../platforms/registry.js";
import { postPrivately } from "../platforms/notify.js";
import { INSTRUCTION_ACTION } from "../gateway/instruction-approvals.js";
import { CHANNEL_ACCESS_ACTION } from "../gateway/channel-access-approvals.js";
import { isChannelWorker } from "../gateway/egress-hosts.js";
import { SECRET_HOST_ACTION } from "../gateway/secret-host-approvals.js";

// The live Slack client of the currently-connected app (set from connectAndWire); the approval
// flow is driven by the daemon's /internal/approval route rather than an event, so it can't take
// the client from a Bolt handler argument.
let currentClient = null;
export function setApprovalClient(client) {
  currentClient = client;
}

// Registered by server.js after BackgroundJobs is constructed. Durable approval rows contain
// only the exact narrow action; the executor re-validates live channel mode/identity before spawn.
let durableApprovalExecutor = null;
export function setDurableApprovalExecutor(executor) {
  durableApprovalExecutor = typeof executor === "function" ? executor : null;
}

// ── Permission approvals (interactive buttons) ──────────────────────────────────
// A non-admin run can hit a tool that needs permission. Claude's --permission-prompt-tool then
// calls our MCP `permission_prompt` tool, which POSTs to /internal/approval → requestApproval()
// here: we post Approve/Deny buttons in the thread and resolve the awaiting MCP call (→ Claude)
// when an authorized person clicks. "Approve for this thread" remembers the tool so a multi-step
// task isn't re-prompted for the same kind of action.
const pendingApprovals = new Map(); // id -> { finish, channelId, msgTs, runKey, toolName, authorId, approvalType }
const threadAllow = new Map(); // runKey -> Set(toolName) pre-approved for the rest of the thread
export const APPROVAL_ACTIONS = ["cg_approve_once", "cg_approve_thread", "cg_approve_always", "cg_approve", "cg_deny", "cg_approval_comment"];
const APPROVAL_TIMEOUT_MS = 4 * 60 * 1000;

// How far an "approve" reaches. A Slack button carries it in its action_id; the admin HTTP API
// carries it in the request body. Both hand the same value to applyApprovalDecision().
export const APPROVAL_SCOPES = ["once", "thread", "forever"];
// Remembered grants apply only to native tool permissions. Plans and durable actions
// require a decision about this exact request, even when their titles match an earlier one.
// Nor is a permission request the MODEL made itself ever remembered: its tool name is whatever
// the model wrote, not a tool the harness stopped (gateway/direct-permission-requests.ts).
export function approvalScopesFor({ approvalType, durable = false, modelRequested = false } = {}) {
  return approvalType === "permission" && !durable && !modelRequested ? [...APPROVAL_SCOPES] : ["once"];
}
// Did the model ask for this permission itself? Read from the entry (set when the request came
// in) and from the run's stream record again, because the stream and the control socket are two
// pipes: the mark can land after the card is up. Asked at every point a scope is offered or
// applied, and by the two functions below that write a remembered grant.
export function approvalIsModelRequested(entry) {
  if (!entry || entry.approvalType !== "permission") return false;
  return entry.modelRequested === true || permissionRequestedDirectly({ slug: entry.slug, threadKey: entry.threadKey, toolName: entry.toolName });
}
export const MODEL_REQUESTED_REFUSAL = "This request came from the model itself, not from a tool it tried to run, so it can be approved once or denied — it is never remembered.";
// What every surface's card says about such a request (the Slack blocks, and the details line of
// a Teams or Google Chat card), so it is not mistaken for a tool the harness stopped.
export const MODEL_REQUESTED_NOTE = "Asked for by the model itself — no tool is waiting on it. Approving answers this one request and is never remembered.";
// THE two writers of a remembered grant. Each refuses a model-requested entry itself, so no
// caller — a button, a link, the admin API, another chat system's card — can store one.
function rememberForThread(entry) {
  if (approvalIsModelRequested(entry)) return false;
  if (!threadAllow.has(entry.runKey)) threadAllow.set(entry.runKey, new Set());
  threadAllow.get(entry.runKey).add(entry.toolName);
  return true;
}
async function rememberForever(entry) {
  if (approvalIsModelRequested(entry)) return false;
  await patchChannelMeta(entry.slug, (meta) => ({
    approvedTools: [...new Set([...(meta?.approvedTools || []), entry.toolName])],
  }));
  return true;
}
const SCOPE_BY_ACTION = {
  cg_approve: "once",
  cg_approve_once: "once",
  cg_approve_thread: "thread",
  cg_approve_always: "forever",
};

// A bounded memory of the approvals this process has already decided. The volatile map deletes an
// entry the moment it resolves, so without this an id that was just approved is indistinguishable
// from one that never existed — and the HTTP API has to answer 409 (already resolved) rather than
// 404 (unknown). Never consulted for authorization; it holds no request detail.
const RESOLVED_MEMORY = 500;
const resolvedApprovals = new Map(); // id -> { at, decision, scope }
function rememberResolved(id, info = {}) {
  if (!id) return;
  const key = String(id);
  resolvedApprovals.delete(key);
  resolvedApprovals.set(key, { at: Date.now(), ...info });
  while (resolvedApprovals.size > RESOLVED_MEMORY) resolvedApprovals.delete(resolvedApprovals.keys().next().value);
  // The card is answered, so every UNUSED approval link for it dies with it — whichever surface
  // answered it. A live "Deny" URL sitting in someone's ephemeral after the request was approved
  // is the link equivalent of a dead button that still fires.
  try {
    retireApprovalLinkTokens(key);
  } catch {
    /* best-effort: a decision must never fail because the link ledger is unavailable */
  }
}

// The preview is model-controlled text inside a mrkdwn fence: a ``` in the content would close
// the fence early and let the remainder render as styled prose (disguising what's approved), and
// silent clipping would let a long command's tail execute unseen. Break embedded fences with a
// zero-width space and always SAY when content was cut.
const PREVIEW_MAX = 2800;
function fencedPreview(raw) {
  if (!raw) return "";
  const text = String(raw);
  const safe = text.slice(0, PREVIEW_MAX).replaceAll("```", "`​`​`");
  const hidden = text.length - PREVIEW_MAX;
  return `\n\`\`\`${safe}\`\`\`${hidden > 0 ? `\n⚠️ _+${hidden} more characters NOT shown above._` : ""}`;
}

// Session-key → real Slack thread resolution now lives in slack/thread-keys.js so the MCP tool
// servers (separate processes, which must not import this module's run/engine graph) apply the
// identical rule. Re-exported here because this is where callers and tests already look for it:
// posting an unresolved key as thread_ts is what made every scheduled/background-agent approval
// card fail to appear.
export { isSlackTs, slackThreadFor } from "./thread-keys.js";
import { isSlackTs, slackThreadFor } from "./thread-keys.js";

// Who a card credits with the request. The HTTP run API principal is not a Slack user, so a raw
// `<@api>` would render as broken markup; name the API instead.
// A delivered agent message's turn (gateway/agent-mail.js) is another channel's agent — also no
// Slack user; name the channel it came from.
function requesterLabel(authorId) {
  if (isApiPrincipal(authorId)) return "An HTTP API run";
  if (isAgentPrincipal(authorId)) return `The agent from #${agentPrincipalSlug(authorId)}`;
  return `<@${authorId}>`;
}

// The authority a card needs, stated ON the card: a member who could only ever Deny must learn
// that before clicking, not from the ephemeral refusal after (the Symphonia finding of 2026-10-06).
function tierNotice(requiredTier = "") {
  if (requiredTier === "worker") return " Any authorized channel member with *write access* may approve this; no admin is required.";
  if (requiredTier === "admin") return " Only a gateway *admin* can approve this; anyone eligible may Deny or Comment.";
  if (requiredTier === "manage") return " Only a channel *manager* (or a gateway admin) can approve this; anyone eligible may Deny or Comment.";
  if (requiredTier === "owner") return " Only the requester (or a gateway admin) can approve this; anyone eligible may Deny or Comment.";
  return "";
}

function approvalBlocks(id, toolName, target, authorId, { approvalType = "permission", approveText = "Approve", denyText = "Deny", durable = false, requiredTier = "", modelRequested = false } = {}) {
  const preview = fencedPreview(target);
  if (approvalType === "agent") {
    return [
      { type: "section", text: { type: "mrkdwn", text: `*${toolName}*${preview}\n${requesterLabel(authorId)} asked for approval${durable ? ". This exact request remains actionable across gateway restarts until handled." : " before continuing."}${tierNotice(requiredTier)}` } },
      {
        type: "actions",
        elements: [
          { type: "button", style: "primary", text: { type: "plain_text", text: approveText.slice(0, 75) || "Approve" }, action_id: "cg_approve", value: id },
          { type: "button", style: "danger", text: { type: "plain_text", text: denyText.slice(0, 75) || "Deny" }, action_id: "cg_deny", value: id },
          { type: "button", text: { type: "plain_text", text: "Comment" }, action_id: "cg_approval_comment", value: id },
        ],
      },
    ];
  }
  const requester = isApiPrincipal(authorId) || isAgentPrincipal(authorId) ? requesterLabel(authorId) : `<@${authorId}>'s request`;
  // A request the model made itself gates nothing and offers no remembered scope; the card says
  // so, because it otherwise looks exactly like a tool the harness stopped.
  if (modelRequested) {
    return [
      { type: "section", text: { type: "mrkdwn", text: `🔒 *Permission asked for by the model* — \`${toolName}\`${preview}\n${requester}: ${MODEL_REQUESTED_NOTE}` } },
      {
        type: "actions",
        elements: [
          { type: "button", style: "primary", text: { type: "plain_text", text: "Approve once" }, action_id: "cg_approve_once", value: id },
          { type: "button", style: "danger", text: { type: "plain_text", text: "Deny" }, action_id: "cg_deny", value: id },
        ],
      },
    ];
  }
  return [
    { type: "section", text: { type: "mrkdwn", text: `🔒 *Permission needed* — \`${toolName}\`${preview}\n${requester} wants to do this. Approve?` } },
    {
      type: "actions",
      elements: [
        { type: "button", style: "primary", text: { type: "plain_text", text: "Approve once" }, action_id: "cg_approve_once", value: id },
        { type: "button", text: { type: "plain_text", text: "Approve for this thread" }, action_id: "cg_approve_thread", value: id },
        { type: "button", text: { type: "plain_text", text: "Approve forever" }, action_id: "cg_approve_always", value: id },
        { type: "button", style: "danger", text: { type: "plain_text", text: "Deny" }, action_id: "cg_deny", value: id },
      ],
    },
  ];
}

// Post one approval card and return the message ts the decision is anchored to. `threadTs` null
// posts TOP-LEVEL, which is what turns a synthetic session key into a real, replyable thread.
// Fails loudly when Slack answers without a usable ts: an un-updatable card is a request nobody
// can ever resolve or expire, and swallowing that is how scheduled approvals went missing.
async function postApprovalCard(client, { channelId, threadTs, text, blocks, approval, context = {} }) {
  if (client?.approvalDelivery) {
    const posted = await client.approvalDelivery.post({ threadKey: threadTs, ...approval });
    if (!posted?.messageId) throw new Error("Approval delivery returned no message identity");
    return posted.messageId;
  }
  const posted = await client.chat.postMessage({ channel: channelId, thread_ts: threadTs || undefined, text, blocks });
  const ts = posted?.ts;
  if (!isSlackTs(ts)) {
    await logEvent("approval_post_bad_ts", { channel: channelId, ts: String(ts ?? ""), ...context }).catch(() => {});
    throw new Error(`Slack returned no usable message ts for the approval card (got ${JSON.stringify(ts ?? null)})`);
  }
  return ts;
}

// ── The same card, as links ─────────────────────────────────────────────────────
// Signed, single-use URLs are the platform-neutral form of this card: they work on a surface whose
// buttons the gateway does not drive (Teams, Google Chat), and they let automation and QA get past
// a permission prompt that otherwise needs a human in a Slack client. On Slack they are strictly
// ADDITIONAL — the Block Kit buttons are unchanged and remain the primary control.
//
// A link is a bearer credential, so the set of links is exactly the set of decisions the RECIPIENT
// could make by clicking: `canResolveApproval` is the same authority function the button handler
// runs, and it is run again on every POST. Nothing is minted that the requester could not click,
// which is why an admin-tier control-plane sign-off gets a Deny link and no Approve link at all.
// "Comment" has no link: it needs free text, and a one-button confirmation page cannot carry it.
async function approvalLinkChoices(entry, { durable = false, approveText = "Approve", denyText = "Deny" } = {}) {
  const requester = entry.authorId || "";
  if (!requester) return [];
  let authority;
  try {
    authority = await canResolveApproval(entry, requester);
  } catch {
    return [];
  }
  if (!authority.allowed) return [];
  const choices = [];
  if (authority.meetsTier) {
    if (entry.approvalType === "permission" && !durable && !approvalIsModelRequested(entry)) {
      choices.push({ action: "approve", scope: "once", label: "Approve once" });
      choices.push({ action: "approve", scope: "thread", label: "Approve for this thread" });
      // Persisting a forever-approval changes the channel's security posture — admins only, on a
      // link exactly as on the button.
      if (authority.canApproveForever) choices.push({ action: "approve", scope: "forever", label: "Approve forever (this channel)" });
    } else {
      choices.push({ action: "approve", scope: "once", label: approveText || "Approve" });
    }
  }
  choices.push({ action: "deny", scope: "", label: denyText || "Deny" });
  return choices;
}

// Mint the links for one card and hand them to the requester privately (Slack ephemeral in the
// same thread; a DM on a surface with no ephemeral). Best-effort by design: a card that posted is
// answerable by its buttons, so a failure here must never fail the approval.
async function deliverApprovalLinks(client, entry, { id, threadKey, durable = false, approveText, denyText } = {}) {
  // Teams cards are resolved by verified in-thread invokes. Supplemental bearer links must not
  // move that interaction into a personal chat, even when approval links are enabled globally.
  if (client?.approvalDelivery?.supportsPrivateLinks === false) return [];
  // A link is minted FOR a person and decides as them; the HTTP run API principal is no person to
  // deliver one to (and could never pass canResolveApproval as a requester). Its card's buttons stay.
  if (isApiPrincipal(entry.authorId) || isAgentPrincipal(entry.authorId)) return [];
  try {
    const baseUrl = approvalLinkBase({ capabilities: client?.approvalDelivery?.capabilities || slackAdapter.capabilities, requester: entry.authorId });
    if (!baseUrl || !client) return [];
    const choices = await approvalLinkChoices(entry, { durable, approveText, denyText });
    if (!choices.length) return [];
    const links = buildApprovalLinks({ baseUrl, id, kind: "approval", requester: entry.authorId || "", choices });
    if (!links.length) return [];
    const text = approvalLinksMessage({ toolName: entry.toolName || "", links, expiresAt: links[0].expiresAt });
    const sent = client?.approvalDelivery
      ? await client.approvalDelivery.privately({ threadKey, userId: entry.authorId, text })
      : await postPrivately(client, {
      conversationId: entry.channelId,
      threadKey: slackThreadFor(threadKey) || "",
      userId: entry.authorId,
      text,
    });
    if (!sent) return [];
    return links;
  } catch {
    return []; // the buttons still work; a link is an addition, never a precondition
  }
}

// Called by the daemon's /internal/approval route. Posts buttons, returns { allow, reason } once
// resolved (click or timeout). Pre-approves via the per-thread cache without re-asking.
export async function requestApproval(slack, { channelId, slug, authorId, threadKey, toolName, toolInput, approvalType = "permission", approveText = "Approve", denyText = "Deny", requiredTier = "", durableAction = null, runPosture = undefined, modelRequested = false } = {}) {
  const adapter = platformOr(platformOfConversation(channelId));
  const delivery = approvalDeliveryFor(channelId);
  const client = delivery ? { approvalDelivery: delivery } : adapter.capabilities.richCards === "block-kit" ? slack?.getClient?.() || currentClient : null;
  const cardThread = (key) => delivery ? key : slackThreadFor(key);
  const durable = ["background_shell", INSTRUCTION_ACTION, SECRET_HOST_ACTION, CONTROL_PLANE_ACTION, "thread_forks", CHANNEL_ACCESS_ACTION].includes(durableAction?.kind);
  if (durableAction && !durable) return { allow: false, reason: "unsupported durable approval action" };
  // A saved control-plane call never persists an argument that is a secret (a peer gateway's
  // token): it is held in daemon memory under the approval id until the click.
  let heldSecrets = null;
  if (durableAction?.kind === CONTROL_PLANE_ACTION) {
    const split = splitControlPlaneSecrets(durableAction);
    durableAction = split.action;
    heldSecrets = split.secrets;
  }
  if (!channelId || !threadKey) return { allow: false, reason: `gateway can't reach ${adapter.label} to ask for approval` };
  const runKey = `${slug}::${threadKey}`;
  // Auto mode → approve without asking; tools "approved forever" here → likewise. Still sandboxed.
  if (approvalType === "permission") {
    let reuseRemembered = runPosture === undefined || runPosture === null;
    try {
      const meta = effectiveMeta((await getChannelMeta(slug)) || {});
      const adminAuthor = async () => Boolean(authorId) && (await isAdminPrincipal(authorId));
      // Admin outranks auto (run.js adminUnattendedTier): the admin's own runs in an adminMode
      // channel behave at least like auto mode, so their unattended turns don't stall on a click
      // nobody sees. Non-admin authors in the same channel still get buttons.
      // The AUTHOR's rank: the HTTP run API principal is an admin key (config/api-principal.js).
      const channelReason = meta.autoMode ? "auto mode (auto-approved)"
        : meta.adminMode && (await adminAuthor()) ? "admin mode (auto-approved for the admin author)" : "";
      // `runPosture` is the run's own Auto/Admin posture from its daemon-signed capability (the
      // gateway MCP server sets it from the verified claim; a tool argument cannot). A run narrowed
      // below the channel — the run API's `mode: "read"` on an Auto channel — must not have its
      // prompts answered by the stored channel's Auto or Admin mode. Both halves must agree, so the
      // run's posture only ever narrows (src/gateway/approval-posture.ts).
      if (channelReason && (await postureAutoApproves(runPosture, adminAuthor))) return { allow: true, reason: channelReason };
      // Forever and thread grants cannot restore capabilities this run removed either.
      reuseRemembered = await postureAllowsRememberedApproval(runPosture, meta, adminAuthor);
      if (reuseRemembered && (meta.approvedTools || []).includes(toolName)) return { allow: true, reason: "approved forever for this channel" };
    } catch {
      /* fall through to buttons */
    }
    if (reuseRemembered && threadAllow.get(runKey)?.has(toolName)) return { allow: true, reason: "pre-approved for this thread" };
  }

  let target = "";
  try {
    // Agent approvals carry the full plan/action text in `details` — show it (the card slices to
    // 2800). toolTarget()'s 60-char preview is for short tool-call previews, not sign-off context.
    target = approvalType === "agent" ? String(toolInput?.details || "") : toolTarget(toolName, toolInput) || "";
  } catch {
    /* best-effort preview */
  }
  // Durable shell approvals do not hold the engine/MCP HTTP request open. Persist the exact
  // authority-bearing action, post one reusable card, and return immediately. A click — including
  // after a daemon restart — loads the row and invokes the daemon executor directly.
  if (durable) {
    const actionKey = approvalActionKey(durableAction);
    const existing = findPendingApproval(actionKey);
    if (existing) {
      stashControlPlaneSecrets(existing.id, heldSecrets); // a repeat after a restart re-arms the held argument
      // A crash between INSERT and postMessage can leave a valid row without a visible card.
      // Re-post the same id on the next identical request. A crash after Slack accepted the post
      // but before msgTs was patched may create two cards; the SQLite CAS still lets only one win.
      if (!existing.msgTs && client) {
        try {
          const ts = await postApprovalCard(client, {
            channelId: existing.channelId,
            threadTs: cardThread(existing.action?.threadKey || threadKey),
            approval: { id: existing.id, title: existing.toolName, target: existing.target, authorId: existing.authorId, approvalType: existing.approvalType, scopes: approvalScopesFor({ approvalType: existing.approvalType, durable: true }), approveText: existing.approveText || "", denyText: existing.denyText || "" },
            text: `Approval requested: ${existing.toolName}`,
            blocks: approvalBlocks(existing.id, existing.toolName, existing.target, existing.authorId, {
              approvalType: existing.approvalType,
              approveText: existing.approveText,
              denyText: existing.denyText,
              durable: true,
              requiredTier: existing.requiredTier || "",
            }),
            context: { approvalId: existing.id, toolName: existing.toolName },
          });
          patchPendingApproval(existing.id, { msgTs: ts });
        } catch {
          return { allow: false, pending: true, approvalId: existing.id, reason: "approval is saved but its conversation card could not be restored yet" };
        }
      }
      return {
        allow: false,
        pending: true,
        approvalId: existing.id,
        reason: "approval is still pending; the existing approval button remains active",
      };
    }
    if (!client) return { allow: false, reason: `gateway can't reach ${adapter.label} to ask for approval` };
    const id = randomUUID();
    try {
      createApprovalRequest({
        id,
        actionKey,
        status: "pending",
        channelId,
        msgTs: "",
        runKey,
        slug,
        toolName,
        authorId,
        approvalType,
        requiredTier,
        target,
        approveText,
        denyText,
        action: durableAction,
      });
    } catch (error) {
      // A concurrent duplicate insert loses the partial-unique-index race; reuse the winner.
      const winner = findPendingApproval(actionKey);
      if (winner) return { allow: false, pending: true, approvalId: winner.id, reason: "approval is already pending" };
      return { allow: false, reason: `couldn't persist the approval request: ${error.message}` };
    }
    try {
      const ts = await postApprovalCard(client, {
        channelId,
        threadTs: cardThread(threadKey),
        approval: { id, title: toolName, target, authorId, approvalType, scopes: approvalScopesFor({ approvalType, durable }), approveText, denyText },
        text: `Approval requested: ${toolName}`,
        blocks: approvalBlocks(id, toolName, target, authorId, { approvalType, approveText, denyText, durable: true, requiredTier }),
        context: { approvalId: id, toolName, slug },
      });
      patchPendingApproval(id, { msgTs: ts });
      stashControlPlaneSecrets(id, heldSecrets);
    } catch (error) {
      deleteApprovalRequest(id);
      return { allow: false, reason: `couldn't post the approval prompt: ${error.message}` };
    }
    const deliveredLinks = await deliverApprovalLinks(client, { channelId, slug, authorId, toolName, approvalType, requiredTier }, {
      id,
      threadKey,
      durable: true,
      approveText,
      denyText,
    });
    if (delivery?.requiresLinks && !deliveredLinks.length) {
      deleteApprovalRequest(id);
      rememberResolved(id, { decision: "deny", scope: "" });
      return { allow: false, reason: "Approval refused: private decision links could not be delivered." };
    }
    return {
      allow: false,
      pending: true,
      approvalId: id,
      reason: "approval saved; decide now or after a gateway restart",
    };
  }

  if (!client) return { allow: false, reason: `gateway can't reach ${adapter.label} to ask for approval` };
  const id = randomUUID();
  // The model's own request (the tool said so from the signed engine, or the run's stream showed
  // the model calling the permission tool): one decision about this request, nothing remembered.
  const direct = approvalIsModelRequested({ approvalType, modelRequested: modelRequested === true, slug, threadKey, toolName });
  let msgTs = null;
  try {
    msgTs = await postApprovalCard(client, {
      channelId,
      threadTs: cardThread(threadKey),
        approval: { id, title: toolName, target: direct ? [MODEL_REQUESTED_NOTE, target].filter(Boolean).join("\n") : target, authorId, approvalType, scopes: approvalScopesFor({ approvalType, durable, modelRequested: direct }) },
      text: approvalType === "agent" ? `Approval requested: ${toolName}` : `🔒 Permission needed: ${toolName}`,
      blocks: approvalBlocks(id, toolName, target, authorId, { approvalType, approveText, denyText, requiredTier, modelRequested: direct }),
      context: { approvalId: id, toolName, slug },
    });
  } catch (error) {
    return { allow: false, reason: `couldn't post the approval prompt: ${error.message}` };
  }
  const createdAt = Date.now();
  return new Promise((resolve) => {
    const finish = (decision) => {
      if (!pendingApprovals.has(id)) return;
      clearTimeout(timer);
      pendingApprovals.delete(id);
      resolve(decision);
    };
    const timer = setTimeout(() => {
      finish({ allow: false, reason: "approval timed out (no one clicked)" });
      // Best-effort: flip the card so dead buttons can't be mistaken for a live request. The
      // deny itself already surfaced in-thread via the tool's refusal reply.
      (delivery ? delivery.update({ messageId: msgTs, title: "Approval expired", text: "No decision arrived before the request expired." }) : client.chat
        .update({ channel: channelId, ts: msgTs, text: "Approval expired", blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏱ *${toolName}* — nobody clicked within ${Math.round(APPROVAL_TIMEOUT_MS / 60000)} minutes; the request was refused.` } }] }))
        .catch(() => {});
    }, APPROVAL_TIMEOUT_MS);
    timer.unref?.();
    pendingApprovals.set(id, {
      finish,
      channelId,
      msgTs,
      runKey,
      slug,
      threadKey,
      toolName,
      target,
      authorId,
      approvalType,
      requiredTier,
      modelRequested: direct,
      createdAt,
      expiresAt: createdAt + APPROVAL_TIMEOUT_MS,
    });
    // Deliberately NOT awaited, and deliberately after pendingApprovals.set: the entry has to
    // exist the instant the card does, or a click landing in the gap between the two would find
    // no request and answer "already handled" while the run waits forever. The links are an
    // addition to a card that already works.
    void deliverApprovalLinks(client, { channelId, slug, authorId, threadKey, toolName, approvalType, requiredTier, modelRequested: direct }, { id, threadKey, approveText, denyText }).then((links) => {
      if (delivery?.requiresLinks && !links.length) {
        finish({ allow: false, reason: "Approval refused: private decision links could not be delivered." });
        rememberResolved(id, { decision: "deny", scope: "" });
        void delivery.update({ messageId: msgTs, title: "Approval unavailable", text: "The request was refused because private decision links could not be delivered." }).catch(() => {});
      }
    });
  });
}

// ── One lookup, two homes ───────────────────────────────────────────────────────
// An approval lives either in the in-memory long-poll map (a permission or control-plane card
// whose MCP call is still open) or in the durable `approval_requests` row (a background-shell
// action that outlives the process). `entry` is set only while the request is still decidable;
// `resolved` separates "already decided" from "never existed" so the HTTP API can answer 409 vs
// 404 — and so the Slack card can say which happened.
export function lookupApproval(id) {
  const key = String(id ?? "");
  const volatileEntry = pendingApprovals.get(key);
  const persisted = volatileEntry ? null : getApprovalRequest(key);
  const durable = Boolean(persisted);
  const record = volatileEntry || persisted || null;
  const live = Boolean(record) && (!durable || record.status === "pending");
  return {
    entry: live ? record : null,
    record,
    durable,
    resolved: Boolean((record && !live) || resolvedApprovals.has(key)),
  };
}

const summarize = (text, max = 400) => {
  const value = String(text ?? "");
  return { summary: value.slice(0, max), summaryTruncated: value.length > max };
};

// Everything still awaiting a decision, newest first, in one secret-free shape. Deliberately built
// field by field: the volatile entry holds the `finish` continuation and the durable row holds the
// full authority-bearing action (command, workDir, caps) — neither may leak into an HTTP response.
// The command/plan PREVIEW is the same text the Slack card already shows in the thread.
export function listPendingApprovals() {
  const rows = [];
  for (const [id, entry] of pendingApprovals) {
    rows.push({
      id,
      durable: false,
      kind: entry.approvalType === "permission" ? "permission" : "agent",
      approvalType: entry.approvalType || "permission",
      channelId: entry.channelId || "",
      slug: entry.slug || "",
      threadKey: entry.threadKey || "",
      messageTs: entry.msgTs || "",
      requesterId: entry.authorId || "",
      tool: entry.toolName || "",
      label: "",
      requiredTier: entry.requiredTier || "",
      // A model's own request is decided once and never remembered; the admin API derives the
      // scopes it offers from this row (approvalScopesFor).
      modelRequested: approvalIsModelRequested(entry),
      createdAt: entry.createdAt || 0,
      expiresAt: entry.expiresAt || null,
      ...summarize(entry.target),
    });
  }
  for (const row of listPendingApprovalRequests()) {
    rows.push({
      id: row.id,
      durable: true,
      kind: row.action?.kind || "background_shell",
      approvalType: row.approvalType || "agent",
      channelId: row.channelId || "",
      slug: row.slug || "",
      threadKey: row.action?.threadKey || "",
      messageTs: row.msgTs || "",
      requesterId: row.authorId || "",
      tool: row.toolName || "",
      label: row.action?.label || "",
      requiredTier: row.requiredTier || "",
      createdAt: row.createdAt || 0,
      // Durable approvals deliberately never expire: the whole point is that the button still
      // works after a restart.
      expiresAt: null,
      ...summarize(row.target),
    });
  }
  return rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// ── The decision itself ─────────────────────────────────────────────────────────
// Shared by the Slack button handler and the admin HTTP API. Everything AFTER "who may decide
// this" happens here exactly once — scope semantics (once / thread / forever), the durable
// executor and its state machine, releasing the waiting MCP call, and the card update — so
// resolving from the admin UI is the same event as a click, with a different principal on the
// card and in the audit trail. Callers own their own refusal surface (an ephemeral vs an HTTP
// status), which is why this returns a code instead of posting one.
export async function applyApprovalDecision({
  id,
  entry,
  durable = false,
  decision,
  scope = "once",
  actorId = "",
  actorLabel = "",
  comment = "",
  client = null,
  messageTs = "",
} = {}) {
  if (!entry) return { ok: false, code: 404, error: "no such approval" };
  // A comment is a request for CHANGES: it never approves, whichever button carried it.
  const approve = decision === "approve" && !comment;
  const modelRequested = !durable && approvalIsModelRequested(entry);
  if (approve && !approvalScopesFor({ approvalType: entry.approvalType, durable, modelRequested }).includes(scope)) {
    return { ok: false, code: 400, error: modelRequested ? MODEL_REQUESTED_REFUSAL : "Approval scope is not supported for this request." };
  }
  const who = actorLabel || (actorId ? `<@${actorId}>` : "the admin UI");
  const cardTs = entry.msgTs || messageTs;
  const reason = comment ? `Changes requested by ${who}` : approve ? `Approved by ${who}` : `Denied by ${who}`;
  const updateCard = async (text, blocks) => {
    const delivery = approvalDeliveryFor(entry.channelId);
    if (delivery && cardTs) {
      await delivery.update({ messageId: cardTs, title: text, text: `${entry.toolName}: ${text}. ${reason}${comment ? `: ${comment}` : ""}` }).catch(() => {});
      return;
    }
    if (!client?.chat?.update || !entry.channelId || !cardTs) return;
    try {
      await client.chat.update({ channel: entry.channelId, ts: cardTs, text, blocks });
    } catch {
      /* message gone */
    }
  };
  const commentBlocks = () => [
    { type: "section", text: { type: "mrkdwn", text: `💬 *${entry.toolName}* — changes requested by ${who}:\n>${comment.replace(/\n/g, "\n>")}` } },
  ];

  if (durable) {
    if (!approve) {
      const denied = transitionApprovalRequest(id, "pending", "denied", { decidedBy: actorId, reason, ...(comment ? { comment } : {}) });
      if (!denied) return { ok: false, code: 409, error: "this approval was already handled" };
      rememberResolved(id, { decision: "deny", scope: "" });
      if (comment) await updateCard("Resolved", commentBlocks());
      else await updateCard("Denied", [{ type: "section", text: { type: "mrkdwn", text: `🔒 *${entry.toolName}* — 🚫 ${reason}.` } }]);
      return { ok: true, decision: "deny", scope: "", outcome: reason };
    }
    if (typeof durableApprovalExecutor !== "function") {
      return { ok: false, code: 503, error: "The gateway cannot start durable approvals right now. This request remains pending; try again after a restart." };
    }
    const claimed = transitionApprovalRequest(id, "pending", "executing", { decidedBy: actorId, reason });
    if (!claimed) return { ok: false, code: 409, error: "this approval was already handled" };
    let result;
    try {
      result = await durableApprovalExecutor(claimed);
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    if (result?.ok) {
      transitionApprovalRequest(id, "executing", "consumed", {
        jobId: result.id || "",
        jobLabel: result.label || claimed.action?.label || "background job",
        ...(result.completed ? { result: result.message || "Action completed." } : {}),
      });
      rememberResolved(id, { decision: "approve", scope: "once" });
      const blocks = [
        { type: "section", text: { type: "mrkdwn", text: result.completed
          ? `✅ *${entry.toolName}* — ${reason}. ${result.message || "Action completed."} This exact approval is now consumed.`
          : `🔒 *${entry.toolName}* — ✅ Approved by ${who} and started *${result.label || "background job"}*. This exact approval is now consumed.` } },
      ];
      if (result.id) {
        blocks.push({ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Check status" }, action_id: "cg_bgjob_status", value: result.id }] });
      }
      await updateCard(result.completed ? "Approved and applied" : "Approved and started", blocks);
      return { ok: true, decision: "approve", scope: "once", outcome: reason, jobId: result.id || "", jobLabel: result.label || claimed.action?.label || "" };
    }
    transitionApprovalRequest(id, "executing", "failed", { error: String(result?.error || "the job could not be started").slice(0, 500) });
    rememberResolved(id, { decision: "approve", scope: "once" });
    await updateCard("Approved action could not start", [
      { type: "section", text: { type: "mrkdwn", text: `⚠️ *${entry.toolName}* was approved by ${who}, but the exact action could not complete: ${String(result?.error || "unknown error").slice(0, 500)}` } },
    ]);
    return { ok: false, code: 502, decision: "approve", started: false, error: String(result?.error || "the approved job could not start") };
  }

  // Volatile claims must be atomic too: two callbacks may race during a persisted scope write.
  if (entry.deciding || pendingApprovals.get(String(id)) !== entry) return { ok: false, code: 409, error: "this approval was already handled" };
  entry.deciding = true;
  // Volatile (long-poll) approval: apply the scope, then release the waiting MCP call.
  if (approve && scope === "thread") {
    rememberForThread(entry);
  } else if (approve && scope === "forever") {
    // Persist: this tool is approved forever in this channel (auto-approved on future prompts).
    try {
      await rememberForever(entry);
    } catch {
      /* persist failed — still approve this one */
    }
  }
  entry.finish(
    approve
      ? { allow: true, reason, decidedBy: actorId }
      : { allow: false, reason, decidedBy: actorId, ...(comment ? { comment } : {}) },
  );
  rememberResolved(id, { decision: approve ? "approve" : "deny", scope: approve ? scope : "" });
  if (comment) {
    await updateCard("Resolved", commentBlocks());
  } else {
    const outcome = !approve
      ? `🚫 ${reason}.`
      : scope === "thread"
        ? `✅ ${reason} — won't ask again for \`${entry.toolName}\` in this thread.`
        : scope === "forever"
          ? `✅ ${reason} — \`${entry.toolName}\` is now approved forever in this channel.`
          : `✅ ${reason}.`;
    await updateCard("Resolved", [{ type: "section", text: { type: "mrkdwn", text: `🔒 *${entry.toolName}* — ${outcome}` } }]);
  }
  return { ok: true, decision: approve ? "approve" : "deny", scope: approve ? scope : "", outcome: reason };
}

// Who may decide THIS request, and how far. Exported because it is the one authority rule for an
// approval: the button handler runs it on a click, the link router runs it again on every POST
// (and once more at mint time, so a link that could not be honoured is never handed out).
export async function canResolveApproval(entry, clicker) {
  const clickerIsAdmin = await isAdmin(clicker);
  const clickerIsApproved = await isApproved(clicker);
  const m = await getChannelMeta(entry.slug).catch(() => null);
  const roles = { isAdminUser: clickerIsAdmin, isApprovedUser: clickerIsApproved };
  // Someone admitted only because the channel is open to everyone may answer their OWN untiered
  // request (the tool prompt of the run they started), never decide for anyone else.
  const openOnly = Boolean(m) && isAuthorized(m, clicker, Boolean(m.isDM), roles) && !isIndividuallyAuthorized(m, clicker, Boolean(m.isDM), roles);
  const allowed =
    clickerIsAdmin ||
    (m ? isIndividuallyAuthorized(m, clicker, Boolean(m.isDM), roles) : false) ||
    (openOnly && !entry.requiredTier && Boolean(clicker) && clicker === entry.authorId);
  // The gated action's authority tier. Being eligible to click is NOT the same as being allowed
  // to APPROVE: an admin-tier control-plane change (or an unsandboxed shell job) must get its
  // human factor from someone who could have authorized the action themselves — never from a
  // bystander member or per-channel guest, and never via the author's own click.
  const tier = entry.requiredTier || "";
  const clickerCanManage = clickerIsAdmin || canManage(m || {}, { authorId: clicker, isAdminUser: clickerIsAdmin, isApprovedUser: clickerIsApproved });
  const meetsTier =
    tier === "worker"
      ? await isChannelWorker(entry.channelId, entry.slug, clicker)
      : tier === "admin"
      ? clickerIsAdmin
      : tier === "manage"
        ? clickerCanManage
        : tier === "owner"
          ? clickerIsAdmin || (Boolean(clicker) && clicker === entry.authorId)
          : true;
  // Persisting a forever-approval changes the channel's posture: a channel manager's call (or an
  // admin's), never a bystander member's — operator decision 2026-10-07.
  return { allowed, clickerIsAdmin, clickerCanManage, canApproveForever: clickerCanManage, meetsTier, tier };
}

// Is this click on the card the approval was posted as? The approval id in a button is
// unguessable, so this is defence in depth, and the same binding the other chat systems' path
// enforces (handlePlatformApproval): an id carried by a button in any other message, or in
// another conversation, decides nothing. A durable row whose card id was never recorded (a crash
// between posting the card and saving its id) can only be matched by conversation.
export function approvalClickMatchesCard(entry, { channelId = "", messageTs = "" } = {}) {
  if (!entry?.channelId || String(channelId || "") !== String(entry.channelId)) return false;
  if (!entry.msgTs) return true;
  return String(messageTs || "") === String(entry.msgTs);
}

export async function handleApprovalClick({ ack, body, action, client }) {
  await ack();
  const id = action?.value;
  const { entry, durable } = lookupApproval(id);
  const clicker = body?.user?.id;
  const channel = body?.channel?.id || body?.container?.channel_id;
  const ts = body?.message?.ts || body?.container?.message_ts;
  if (!entry) {
    try {
      await client.chat.update({ channel, ts, text: "Approval handled", blocks: [{ type: "section", text: { type: "mrkdwn", text: durable ? "✅ _This durable approval was already handled and cannot be used twice._" : "⏱ _This approval expired or was already handled._" } }] });
    } catch {
      /* message gone */
    }
    return;
  }
  if (!approvalClickMatchesCard(entry, { channelId: channel, messageTs: ts })) {
    await logEvent("approval_click_mismatch", { channel: String(channel || ""), approvalId: String(id || ""), user: String(clicker || "") }).catch(() => {});
    try {
      await client.chat.postEphemeral({ channel, user: clicker, thread_ts: ts, text: "This button is not on the card this approval was posted as, so it decides nothing. Use the approval card in the conversation where it was requested." });
    } catch {
      /* no ephemeral scope, or not a conversation the bot can post in — ignore */
    }
    return;
  }
  // Deciding is scoped to who could have STARTED the run: the run's author plus anyone the
  // channel's own access policy authorizes (same isAuthorized check as message gating — approved
  // members in an access:"approved" channel can approve a teammate's prompt, but in an
  // admins-only/"none" channel a non-admin still can't, because they couldn't run the bot there).
  const { allowed, canApproveForever, meetsTier, tier } = await canResolveApproval(entry, clicker);
  if (!allowed) {
    try {
      await client.chat.postEphemeral({ channel, user: clicker, thread_ts: ts, text: "You're not allowed to approve actions for this run." });
    } catch {
      /* no ephemeral scope — ignore */
    }
    return;
  }
  // Tier applies to APPROVING only — anyone eligible may still Deny or Comment (stopping a job
  // or leaving feedback never escalates anything).
  const isApproveAction = action.action_id !== "cg_deny" && action.action_id !== "cg_approval_comment";
  if (isApproveAction && !meetsTier) {
    try {
      await client.chat.postEphemeral({
        channel,
        user: clicker,
        thread_ts: ts,
        text: `This approval needs ${tier === "worker" ? "an authorized channel member with write access" : tier === "admin" ? "a gateway *admin*" : tier === "owner" ? "the requester (or an admin)" : "a channel *manager*"} to click Approve — you can still Deny or Comment.`,
      });
    } catch {
      /* no ephemeral scope — ignore */
    }
    return;
  }
  if (action.action_id === "cg_approval_comment") {
    if (!body?.trigger_id) return;
    await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: "modal",
        callback_id: "cg_approval_comment_modal",
        private_metadata: id,
        title: { type: "plain_text", text: "Approval comment" },
        submit: { type: "plain_text", text: "Send" },
        close: { type: "plain_text", text: "Cancel" },
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `Send feedback for *${entry.toolName}*.` } },
          {
            type: "input",
            block_id: "comment",
            element: { type: "plain_text_input", action_id: "text", multiline: true },
            label: { type: "plain_text", text: "Comment" },
          },
        ],
      },
    });
    return;
  }
  // Persisting a forever-approval changes the channel's security posture — managers and admins.
  if (action.action_id === "cg_approve_always" && !canApproveForever) {
    try {
      await client.chat.postEphemeral({ channel, user: clicker, thread_ts: ts, text: "Only this channel's managers (or an admin) can approve a tool forever — use *Approve once* or *Approve for this thread*." });
    } catch {
      /* no ephemeral scope — ignore */
    }
    return;
  }
  const deny = action.action_id === "cg_deny";
  // From here the decision is identical to the admin API's: one shared applier owns the scope
  // semantics, the durable state machine and the card update. This handler keeps only the parts
  // that are genuinely Slack-shaped — the ephemeral refusals.
  const result = await applyApprovalDecision({
    id,
    entry,
    durable,
    decision: deny ? "deny" : "approve",
    scope: SCOPE_BY_ACTION[action.action_id] || "once",
    actorId: clicker,
    client,
    messageTs: ts,
  });
  if (!result.ok && result.code === 503) {
    try {
      await client.chat.postEphemeral({ channel, user: clicker, thread_ts: ts, text: "The gateway cannot start durable approvals right now. This request remains pending; try the button again after restart." });
    } catch { /* no ephemeral scope */ }
  }
  // A card posted before the run's stream showed that the model asked for this itself still
  // carries the two remembered buttons: say why they do nothing; the request stays pending.
  if (!result.ok && result.code === 400 && result.error === MODEL_REQUESTED_REFUSAL) {
    try {
      await client.chat.postEphemeral({ channel, user: clicker, thread_ts: ts, text: `${MODEL_REQUESTED_REFUSAL} Use *Approve once* or *Deny*.` });
    } catch { /* no ephemeral scope */ }
  }
}

export async function handleApprovalCommentSubmit({ ack, body, view, client }) {
  const id = view?.private_metadata;
  const { entry, durable } = lookupApproval(id);
  const clicker = body?.user?.id;
  const comment = view?.state?.values?.comment?.text?.value?.trim() || "";
  if (!entry) {
    await ack();
    return;
  }
  if (!comment) {
    await ack({ response_action: "errors", errors: { comment: "Add a comment first." } });
    return;
  }
  const { allowed } = await canResolveApproval(entry, clicker);
  if (!allowed) {
    await ack({ response_action: "errors", errors: { comment: "You're not allowed to decide this approval." } });
    return;
  }
  await ack();
  // Request-changes is a DENY that carries feedback — same shared applier, same card update.
  await applyApprovalDecision({ id, entry, durable, decision: "deny", comment, actorId: clicker, client });
}

// Only verified platform invoke handlers may supply these transport-derived identity fields.
export async function handlePlatformApproval({ id, conversationId, messageId, actorId, decision, scope = "once", comment = "" } = {}) {
  if (!["approve", "deny"].includes(decision) || typeof comment !== "string" || comment.length > 4000) return { ok: false, code: 400, error: "Invalid approval decision" };
  const { entry, durable, resolved } = lookupApproval(id);
  if (!entry) return { ok: false, code: resolved ? 409 : 404, error: "Approval expired or already handled" };
  if (!actorId || !messageId || entry.channelId !== conversationId || entry.msgTs !== messageId) return { ok: false, code: 403, error: "Approval does not belong to this message" };
  const meta = await getChannelMeta(entry.slug).catch(() => null);
  const admin = await isAdmin(actorId);
  const approved = await isApproved(actorId);
  if (!meta || !isAuthorized(meta, actorId, Boolean(meta.isDM), { isAdminUser: admin, isApprovedUser: approved })) return { ok: false, code: 403, error: "You are not authorized for this conversation" };
  const authority = await canResolveApproval(entry, actorId);
  if (!authority.allowed || (decision === "approve" && !comment && (!authority.meetsTier || (scope === "forever" && !authority.canApproveForever)))) return { ok: false, code: 403, error: "You cannot approve this action at the requested scope" };
  return applyApprovalDecision({ id, entry, durable, decision, scope, comment, actorId, actorLabel: actorId });
}
