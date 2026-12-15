// The approval card, defined once in the neutral card model (../platforms/ui-intent.ts): what a
// pending approval shows and offers, and what its settled card says. Each chat system draws it with
// its own renderer; the decision stays in ./approvals.ts (who may decide, the scopes, the durable
// kinds), which every click reaches through the one card action router (./card-actions.ts).
//
// What a request card carries, in the Block Kit card's words (src/slack/approvals.js):
//   - the title: the tool's name for a plan or action sign-off, the kind ("Permission needed") for
//     a tool the harness stopped;
//   - the fenced preview of the exact request (model-controlled text, never cut silently);
//   - the requester as a person block, or the label of the HTTP API run or another channel's agent
//     (neither is a person a chat system can mention);
//   - the durable note, the tier notice (who may approve) and, for a request the model made itself,
//     MODEL_REQUESTED_NOTE;
//   - one Approve button per scope approvalScopesFor offers, Deny, and Comment on a sign-off card.
// Every button is `approval.respond` naming the request (`r`) and its answer: an Approve button its
// scope, Deny `decision: "deny"`, Comment `decision: "comment"` with the comment input. The click
// decides nothing by itself: handlePlatformApproval re-reads the request and re-checks the clicker
// for that exact scope ("forever" is a channel manager's, and never offered for the model's own
// request).
import { agentPrincipalSlug, isAgentPrincipal, isApiPrincipal } from "../config/api-principal.js";
import { uiActionButton, uiCard, uiLinkButton, uiNotice, uiTextField, type UiBlock, type UiButton, type UiCard } from "../platforms/ui-intent.ts";

export const APPROVAL_ACTION = "approval.respond";
// What every surface's card says about a request the model made itself, so it is not mistaken for
// a tool the harness stopped. Re-exported by ./approvals.ts, where the scopes are decided.
export const MODEL_REQUESTED_NOTE = "Asked for by the model itself — no tool is waiting on it. Approving answers this one request and is never remembered.";
export const DURABLE_NOTE = "This exact request remains actionable across gateway restarts until handled.";
// The comment box of a sign-off card (a Teams and Google Chat click reads it under this name).
export const APPROVAL_COMMENT_INPUT = "comment";
// The comment box's label: only the Comment button sends what is typed, and sending it refuses.
export const COMMENT_LABEL = "Comment (only the Comment button sends it; Approve and Deny ignore this box). A comment refuses this request and passes your feedback on.";
// The longest comment a decision accepts (handlePlatformApproval).
export const APPROVAL_COMMENT_MAX = 4000;
// As much of the request as the Block Kit card shows before it says how much it hid.
const PREVIEW_MAX = 2800;
const SCOPE_LABELS: Record<string, string> = { once: "Approve once", thread: "Approve for this thread", forever: "Approve forever" };

/** The facts of one pending request a card is drawn from (a pending entry or a durable row). */
export interface ApprovalCardRequest {
  id: string;
  toolName?: string;
  target?: string;
  authorId?: string;
  approvalType?: string;
  approveText?: string;
  denyText?: string;
  requiredTier?: string;
  modelRequested?: boolean;
  durable?: boolean;
}
export interface ApprovalRequestCardOptions {
  /** The scopes the request may be approved at (approvals.ts approvalScopesFor). */
  scopes: readonly string[];
  /** Comment opens a dialog holding the comment box; otherwise the box rides the card. */
  commentDialog?: boolean;
}

// What a decided card says, as facts (the same type ./approvals.ts hands the Block Kit surface).
export type ApprovalCardOutcome =
  | { kind: "comment"; toolName?: string; who: string; comment: string }
  | { kind: "denied"; toolName?: string; reason: string }
  // `link`: the conversation the applied action opened (a code channel), as a link button.
  | { kind: "consumed"; toolName?: string; who: string; reason: string; completed?: unknown; message?: string; label?: string; jobId?: string; link?: { label: string; url: string } }
  | { kind: "failed"; toolName?: string; who: string; error?: unknown }
  | { kind: "replaced"; toolName?: string; notice: string }
  // Closed without a decision: the call waiting on it ended (approvals.ts closeOrphanedApproval).
  | { kind: "closed"; toolName?: string; notice: string }
  | { kind: "resolved"; toolName?: string; reason: string; approve: boolean; scope: string };

/**
 * The authority a card needs, stated ON the card: a member who could only ever Deny must learn that
 * before clicking, not from the refusal after. The Block Kit card's sentences, in plain words (a
 * Google Chat card shows Markdown emphasis literally).
 */
export function approvalTierNotice(requiredTier = ""): string {
  if (requiredTier === "worker") return "Any authorized channel member with write access may approve this; no admin is required.";
  if (requiredTier === "admin") return "Only a gateway admin can approve this; anyone eligible may Deny or Comment.";
  if (requiredTier === "manage") return "Only a channel manager (or a gateway admin) can approve this; anyone eligible may Deny or Comment.";
  if (requiredTier === "owner") return "Only the requester (or a gateway admin) can approve this; anyone eligible may Deny or Comment.";
  return "";
}

// Who a card credits with the request when that is no person: the HTTP run API principal, or a
// delivered agent message's turn (another channel's agent). Null for a person.
export function approvalPrincipalLabel(authorId = ""): string | null {
  if (isApiPrincipal(authorId)) return "An HTTP API run";
  if (isAgentPrincipal(authorId)) return `The agent from #${agentPrincipalSlug(authorId)}`;
  return null;
}

const text = (md: string): UiBlock => ({ kind: "text", md });

// The requester followed by `rest`: a person block (the chat system's own mention), the principal's
// label, or "Someone" where the request names nobody.
function requesterBlock(authorId: string, possessive: boolean, rest: string): UiBlock {
  const label = approvalPrincipalLabel(authorId);
  if (label) return text(`${label}${rest}`);
  if (!authorId) return text(`Someone${possessive ? "'s request" : ""}${rest}`);
  return { kind: "person", userId: authorId, suffix: `${possessive ? "'s request" : ""}${rest}` };
}
// The same line in plain words, for the card's text (a notification shows no mention).
function requesterWords(authorId: string, possessive: boolean, rest: string): string {
  return `${approvalPrincipalLabel(authorId) || (possessive ? "The requester's request" : "The requester")}${rest}`;
}

/** The card of one pending approval, for every chat system. */
export function approvalRequestCard(request: ApprovalCardRequest, { scopes, commentDialog = false }: ApprovalRequestCardOptions): UiCard {
  const { id, toolName = "", target = "", authorId = "", approvalType = "permission", requiredTier = "" } = request;
  const offered = [...scopes];
  if (!id || !offered.length || offered.some((scope) => !Object.hasOwn(SCOPE_LABELS, scope))) throw new TypeError("An approval card needs its request id and supported scopes.");
  const preview: UiBlock[] = target ? [{ kind: "preview", text: target, max: PREVIEW_MAX }] : [];
  const deny = (label: string): UiButton => uiActionButton({ action: APPROVAL_ACTION, label, style: "danger", data: { decision: "deny" } });
  const approve = (scope: string, label: string, index: number): UiButton =>
    uiActionButton({ action: APPROVAL_ACTION, label, ...(index === 0 ? { style: "primary" as const } : {}), data: { scope } });

  if (approvalType === "agent") {
    // A plan or action sign-off: the request's own button words, and a comment that asks for changes.
    const durable = request.durable === true;
    const asked = durable ? " asked for approval." : " asked for approval before continuing.";
    const notes = [...(durable ? [DURABLE_NOTE] : []), ...(approvalTierNotice(requiredTier) ? [approvalTierNotice(requiredTier)] : [])];
    const title = toolName || "Approval requested";
    return uiCard({
      ref: id, title,
      text: [title, target, requesterWords(authorId, false, asked), ...notes].filter(Boolean).join("\n\n"),
      body: [...preview, requesterBlock(authorId, false, asked), ...notes.map(text)],
      // The box rides the card on Teams and Google Chat (a routed click opens no dialog there yet), so
      // its label says that only Comment sends it: Approve and Deny ignore anything typed in it.
      fields: [uiTextField({ id: APPROVAL_COMMENT_INPUT, label: COMMENT_LABEL,
        required: true, multiline: true, maxLength: APPROVAL_COMMENT_MAX })],
      actions: [
        ...offered.map((scope, index) => approve(scope, offered.length === 1 ? (request.approveText || "Approve") : SCOPE_LABELS[scope], index)),
        deny(request.denyText || "Deny"),
        uiActionButton({ action: APPROVAL_ACTION, label: "Comment", submitsInputs: true, data: { decision: "comment" }, ...(commentDialog ? { opens: "dialog" as const } : {}) }),
      ],
    });
  }
  // A tool the harness stopped, or a permission the model asked for itself (decided once, never remembered).
  const model = request.modelRequested === true;
  const title = `🔒 ${model ? "Permission asked for by the model" : "Permission needed"}${toolName ? ` — ${toolName}` : ""}`;
  const rest = model ? `: ${MODEL_REQUESTED_NOTE}` : " wants to do this. Approve?";
  const possessive = !approvalPrincipalLabel(authorId);
  return uiCard({
    ref: id, title,
    text: [title, target, requesterWords(authorId, possessive, rest)].filter(Boolean).join("\n\n"),
    body: [...preview, requesterBlock(authorId, possessive, rest)],
    actions: [...(model ? ["once"] : offered).map((scope, index) => approve(scope, SCOPE_LABELS[scope], index)), deny("Deny")],
  });
}

/** What a decided card says, for every chat system: the Block Kit card's outcome, in plain words. */
export function approvalOutcomeNotice(outcome: ApprovalCardOutcome): UiCard {
  const tool = outcome.toolName || "Approval";
  switch (outcome.kind) {
    case "comment": return uiNotice(`💬 ${tool}`, `Changes requested by ${outcome.who}:\n${outcome.comment}`);
    case "denied": return uiNotice(`🔒 ${tool}`, `🚫 ${outcome.reason}.`);
    case "replaced": return uiNotice(`↪️ ${tool}`, outcome.notice);
    case "closed": return uiNotice(`⏹ ${tool}`, outcome.notice);
    case "failed": return uiNotice(`⚠️ ${tool}`, `Approved by ${outcome.who}, but the exact action could not complete: ${String(outcome.error || "unknown error").slice(0, 500)}`);
    case "consumed": {
      const said = outcome.completed
        ? `✅ ${outcome.reason}. ${outcome.message || "Action completed."} This exact approval is now consumed.`
        : `✅ Approved by ${outcome.who} and started ${outcome.label || "background job"}. This exact approval is now consumed.`;
      const title = `${outcome.completed ? "✅" : "🔒"} ${tool}`;
      // The conversation the action opened, one click away. The card's text is shown as written on
      // every chat system, so a link is a button, never chat markup in the text.
      let link: UiButton | null = null;
      try { link = outcome.link ? uiLinkButton(outcome.link) : null; } catch { link = null; }
      if (!outcome.jobId) return link ? uiCard({ title, text: said, actions: [link] }) : uiNotice(title, said);
      // The job the approval started, one click away: the background job card's own action
      // (background-status.js BACKGROUND_STATUS_ACTION; not imported, it loads the job runner).
      try {
        return uiCard({ ref: outcome.jobId, title, text: said, body: [text(said)], actions: [uiActionButton({ action: "bgjob.status", label: "Check status" })] });
      } catch { return uiNotice(title, said); }
    }
    case "resolved": {
      const { approve, scope, reason } = outcome;
      const said = !approve ? `🚫 ${reason}.`
        : scope === "thread" ? `✅ ${reason} — won't ask again for ${tool} in this thread.`
          : scope === "forever" ? `✅ ${reason} — ${tool} is now approved forever in this channel.`
            : `✅ ${reason}.`;
      return uiNotice(`🔒 ${tool}`, said);
    }
    default: return uiNotice(tool, "This approval was handled.");
  }
}
