// The approval DECISION engine for every chat system (moved out of src/slack/approvals.js without
// a logic change). A non-admin run can hit a tool that needs permission. Claude's
// --permission-prompt-tool then calls our MCP `permission_prompt` tool, which POSTs to
// /internal/approval → requestApproval() here: we post Approve/Deny buttons in the thread and
// resolve the awaiting MCP call (→ Claude) when an authorized person clicks. "Approve for this
// thread" remembers the tool so a multi-step task isn't re-prompted for the same kind of action.
//
// What lives here is platform-neutral: the pending state, the decision with its scopes (once /
// thread / forever), who may decide, the durable kinds and their executor, the expiry and the
// re-post after a restart. The card is defined once (./approval-card.ts). A chat system is reached
// only through its approval delivery (src/platforms/approval-delivery.js) or, for the Block Kit
// surface, through the card renderer that surface registers below (src/slack/approvals.js: the
// Slack API calls that post and repaint the card, and Slack's words for a click it refuses). Every
// card click reaches handlePlatformApproval through the one card action router (./card-actions.ts).
import { randomUUID } from "node:crypto";

import { getChannelMeta, getUser, patchChannelMeta, isAdmin, isApproved } from "../config/store.js";
import { isAdminAuthorNow } from "./principal.ts";
import { effectiveMeta } from "./run.js";
import { postureAutoApproves, postureAllowsRememberedApproval } from "./approval-posture.ts";
import { permissionRequestedDirectly } from "./direct-permission-requests.ts";
import { canManage, isApiPrincipal, isAgentPrincipal, isAuthorized } from "./modes.js";
import { CONTROL_PLANE_ACTION, splitControlPlaneSecrets, stashControlPlaneSecrets } from "./control-plane-approvals.js";
import { toolTarget } from "../engines/stream.js";
import {
  approvalActionKey,
  createApprovalRequest,
  deleteApprovalRequest,
  findPendingApproval,
  getApprovalRequest,
  listPendingApprovalRequests,
  patchPendingApproval,
  sessionNoteDue,
  transitionApprovalRequest,
} from "./approval-requests.js";
import { retireApprovalLinkTokens } from "./approval-link-tokens.js";
import { logEvent } from "../util/logger.js";
import { approvalLinkBase, approvalLinksMessage, buildApprovalLinks } from "../web/approval-links.js";
import { slackAdapter } from "../platforms/slack.js";
import { approvalDeliveryFor } from "../platforms/approval-delivery.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformOr, platformSupports } from "../platforms/registry.js";
import { postPrivately } from "../platforms/notify.js";
import { slackThreadFor } from "../platforms/thread-keys.ts";
import { postsWithoutThread } from "../platforms/conversation-threads.ts";
import { INSTRUCTION_ACTION } from "./instruction-approvals.js";
import { CHANNEL_ACCESS_ACTION } from "./channel-access-approvals.js";
import { REPLACED_CARD_NOTICE, USER_APPROVAL_ACTION, replacedCardNotice } from "./user-approval-requests.ts";
import { isChannelWorker } from "./egress-hosts.js";
import { SECRET_HOST_ACTION } from "./secret-host-approvals.js";
import { AGY_WORKSPACE_CONFIG_ACTION, executeAgyWorkspaceApproval } from "./agy-workspace-guard.ts";
import { APPROVAL_COMMENT_MAX, MODEL_REQUESTED_NOTE, approvalOutcomeNotice, approvalRequestCard, type ApprovalCardOutcome } from "./approval-card.ts";
import { uiCard, uiNotice, type UiCard } from "../platforms/ui-intent.ts";

export { MODEL_REQUESTED_NOTE };
export type { ApprovalCardOutcome };

// What the daemon's `approval` handler answers the waiting tool call with.
export interface ApprovalAnswer {
  allow: boolean;
  reason: string;
  pending?: boolean;
  approvalId?: string;
  decidedBy?: string;
  comment?: string;
  // The tool call that waited on the card ended before anyone decided; the card is closed.
  closed?: boolean;
}

// How the call that waits on a card is held: `signal` aborts when that call ends without a
// decision (the engine cancelled it, or its connection closed).
export interface ApprovalWaitOptions {
  signal?: AbortSignal | null;
}

// The exact narrow action a durable approval row carries; each kind's own module owns its fields.
export interface DurableApprovalAction {
  kind?: string;
  threadKey?: string;
  label?: string;
  [field: string]: unknown;
}

// One request awaiting a decision: an in-memory long-poll entry (`finish` set) or a durable
// `approval_requests` row (`status`, `action` set).
export interface ApprovalEntry {
  channelId?: string;
  slug?: string;
  authorId?: string;
  toolName?: string;
  approvalType?: string;
  requiredTier?: string;
  // The model asked for this permission itself (set when the request came in).
  modelRequested?: boolean;
  msgTs?: string | null;
  runKey?: string;
  threadKey?: string;
  target?: string;
  createdAt?: number;
  expiresAt?: number | null;
  finish?: (decision: ApprovalAnswer) => void;
  deciding?: boolean;
  id?: string;
  status?: string;
  action?: DurableApprovalAction;
  approveText?: string;
  denyText?: string;
}

export interface ApprovalRequestInput {
  channelId?: string;
  slug?: string;
  authorId?: string;
  threadKey?: string;
  toolName?: string;
  toolInput?: Record<string, unknown> | null;
  approvalType?: string;
  approveText?: string;
  denyText?: string;
  requiredTier?: string;
  durableAction?: DurableApprovalAction | null;
  runPosture?: unknown;
  modelRequested?: boolean;
}

export interface ApprovalDecisionInput {
  id?: string;
  entry?: ApprovalEntry | null;
  durable?: boolean;
  decision?: string;
  scope?: string;
  actorId?: string;
  actorLabel?: string;
  comment?: string;
  client?: unknown;
  messageTs?: string;
}

export interface ApprovalDecisionResult {
  ok: boolean;
  code?: number;
  error?: string;
  decision?: string;
  scope?: string;
  outcome?: string;
  started?: boolean;
  jobId?: string;
  jobLabel?: string;
  // A click on a card no longer decidable for a reason of its own (replaced, closed): what that
  // card should now read (goneCardUi), when the click came from the card itself.
  gone?: UiCard;
}

// What a decided card says, as facts (ApprovalCardOutcome, ./approval-card.ts), drawn on every
// surface as approvalOutcomeNotice.

// The Block Kit surface's Slack API calls: its own client, posting a card, and repainting one. The
// card itself is the one definition (./approval-card.ts) the core hands over; the surface only
// draws it. Registered by src/slack/approvals.js when that module loads; the engine never imports
// a chat system.
export interface ApprovalCardRenderer {
  client(): unknown;
  post(client: unknown, card: { channelId?: string; threadTs: string | null | undefined; text: string; ui: UiCard; context?: Record<string, unknown> }): Promise<string>;
  expire(client: unknown, card: { channelId?: string; msgTs: string | null; text: string; ui: UiCard }): Promise<unknown>;
  // The update in flight, or null when this client cannot edit a message.
  update(client: unknown, card: { channelId?: string; cardTs: string; text: string; ui: UiCard }): Promise<unknown> | null;
}

let cardRenderer: ApprovalCardRenderer | null = null;
export function setApprovalCardRenderer(renderer: ApprovalCardRenderer | null) {
  cardRenderer = renderer || null;
}
function nativeRenderer(): ApprovalCardRenderer {
  if (!cardRenderer) throw new Error("no approval card renderer is registered for this chat system");
  return cardRenderer;
}

// A card the Block Kit surface posts: the request as every surface shows it, with Comment opening a
// dialog where the conversation's chat system opens one.
function renderedRequestCard(channelId: string | undefined, approval: Record<string, any>): UiCard {
  return approvalRequestCard({ id: approval.id, toolName: approval.title, target: approval.target, authorId: approval.authorId, approvalType: approval.approvalType,
    approveText: approval.approveText, denyText: approval.denyText, requiredTier: approval.requiredTier, durable: approval.durable === true,
    modelRequested: approval.modelRequested === true }, { scopes: approval.scopes, commentDialog: platformSupports(platformOfConversation(channelId), "modals") });
}

// The surface whose mention syntax is an inline id writes its decider as `<@ID>` (a click names the
// clicker so, a decision link "<@ID> (approval link)"): the decided card draws that person as a
// person block, so the renderer mentions them instead of showing the markup. The decider label is
// the gateway's own text; the first occurrence in the notice is that label, ahead of any comment,
// tool name or error the notice repeats. Only a user id of that surface's shape is a mention.
const DECIDER_MENTION = /^<@([UW][A-Z0-9]{2,63})>/;
const PERSON_TEXT_MAX = 400; // ui-intent.ts: a person block's prefix and suffix are each a label
function mentionDecider(card: UiCard, who: string): UiCard {
  const match = DECIDER_MENTION.exec(who);
  const at = match ? card.text.indexOf(match[0]) : -1;
  if (!match || at < 0 || at > PERSON_TEXT_MAX) return card;
  const after = card.text.slice(at + match[0].length);
  const lineEnd = after.indexOf("\n");
  const cut = Math.min(lineEnd < 0 ? after.length : lineEnd, PERSON_TEXT_MAX);
  const rest = after.slice(cut).replace(/^\n/, "");
  try {
    return uiCard({ ...(card.ref !== undefined ? { ref: card.ref } : {}), title: card.title, text: card.text, actions: card.actions,
      body: [{ kind: "person", userId: match[1], prefix: card.text.slice(0, at), suffix: after.slice(0, cut) }, ...(rest.trim() ? [{ kind: "text" as const, md: rest }] : [])] });
  } catch {
    return card;
  }
}

// The web link of a conversation an applied action opened (control-plane-approvals.js `opened`),
// from its chat system's conversation surface; null when it has none. Loaded on use: the surface
// registry wires every chat system.
async function openedConversationLink(opened: unknown): Promise<{ label: string; url: string } | null> {
  const { conversationId = "", label = "" } = (opened && typeof opened === "object" ? opened : {}) as { conversationId?: string; label?: string };
  if (!conversationId) return null;
  try {
    const { conversationWebLink } = await import("../platforms/conversation-surface.ts");
    const url = await conversationWebLink(conversationId);
    return url ? { label: label || "Open the conversation", url } : null;
  } catch {
    return null;
  }
}

// What an expired volatile card says on the Block Kit surface.
const expiredNotice = (toolName: string | undefined, minutes: number) =>
  uiNotice(`⏱ ${toolName || "Approval"}`, `Nobody clicked within ${minutes} minutes; the request was refused.`);

// ── A card whose waiting call ended ─────────────────────────────────────────────
// A volatile card (a tool permission prompt, `request_approval`) is answered through the tool call
// that waits on it. When that call ends without a decision — a new message steered the turn (the
// gateway interrupts or ends the engine process, which cancels the call or closes its
// connection), a stop, the process dying — nothing is waiting for the card any more. It is
// settled at once: the card says it is closed, a late click gets the same sentence, the event is
// audited (`approval_closed`), and the thread's next turn is told the card was posted and closed
// (approval-decision-notes.ts) so the model never guesses that it "may not have arrived". The
// closed request is kept as an `approval_requests` row with status `closed` (never `pending`), so
// both survive a restart. Durable kinds never hold a call open and are not touched by this.
export const CLOSED_REQUEST_STATUS = "closed";
export const CLOSED_REQUEST_KIND = "closed_request";
export const CLOSED_CARD_NOTICE = "This request was closed because the conversation moved on before anyone decided (a new message steered the turn, the turn was stopped, or its process ended). Nothing was approved; ask again if it is still needed.";
// What the waiting tool call answers, when its caller still reads the answer.
export const CLOSED_CALL_REASON = "The request was closed without a decision because the turn waiting on it was interrupted (a new message steered the turn, the turn was stopped, or its process ended). The card was posted in this thread and is now closed; nothing was approved. Ask again (a new card) only if it is still needed.";

/** The words for a click on a card closed because its waiting call ended; "" for any other record. */
export function closedCardNotice(record: { status?: string } | null | undefined): string {
  return record?.status === CLOSED_REQUEST_STATUS ? CLOSED_CARD_NOTICE : "";
}

/** The words for a click on a card no longer decidable for a reason of its own (replaced, closed); "" otherwise. */
export function goneCardNotice(record: { status?: string; error?: string } | null | undefined): string {
  return replacedCardNotice(record) || closedCardNotice(record);
}

/**
 * What a card no longer decidable for a reason of its own reads once it is clicked: the same notice
 * its repaint at retirement or closing writes (replaceApprovalCard, closeOrphanedApproval), so a
 * card that repaint could not reach (the agent was out of the conversation) is rewritten by the
 * click. Null for any other record.
 */
export function goneCardUi(record: { status?: string; error?: string; toolName?: string } | null | undefined): UiCard | null {
  const notice = goneCardNotice(record);
  if (!notice) return null;
  return approvalOutcomeNotice({ kind: closedCardNotice(record) ? "closed" : "replaced", toolName: record?.toolName || "Approval", notice });
}

// Settle a volatile request whose waiting call ended. Synchronous up to the repaint: the closed
// row exists before the thread's next turn reads its notes (a steered message starts at once).
function closeOrphanedApproval(id: string, client: CardClient | null, delivery: ApprovalDelivery | null) {
  const entry = pendingApprovals.get(id);
  if (!entry || entry.deciding) return;
  entry.deciding = true;
  entry.finish!({ allow: false, reason: CLOSED_CALL_REASON, closed: true });
  rememberResolved(id, { decision: "closed", scope: "" });
  try {
    createApprovalRequest({
      id, actionKey: `${CLOSED_REQUEST_KIND}:${id}`, status: CLOSED_REQUEST_STATUS,
      channelId: entry.channelId, msgTs: entry.msgTs || "", runKey: entry.runKey, slug: entry.slug, toolName: entry.toolName,
      authorId: entry.authorId, approvalType: entry.approvalType, target: String(entry.target || "").slice(0, 2800),
      action: { kind: CLOSED_REQUEST_KIND, threadKey: entry.threadKey || "" },
      // A sign-off the model asked for is owed to its thread's next turn; a tool permission the
      // harness asked for is not (the model never called anything).
      ...(entry.approvalType === "agent" && entry.threadKey ? { sessionNote: "due" } : {}),
    });
  } catch {
    /* the card and the audit row still say it; a late click then reads "expired or already handled" */
  }
  void Promise.resolve(logEvent("approval_closed", {
    channel: entry.channelId || "", slug: entry.slug || "", approvalId: id, threadKey: entry.threadKey || "",
    tool: entry.toolName || "", approvalType: entry.approvalType || "", author: entry.authorId || "", reason: "call_ended",
  })).catch(() => {});
  const toolName = entry.toolName || "Approval";
  const ui = approvalOutcomeNotice({ kind: "closed", toolName, notice: CLOSED_CARD_NOTICE });
  const text = `${toolName}: ${CLOSED_CARD_NOTICE}`;
  if (!entry.msgTs) return;
  try {
    const updating = delivery ? delivery.update({ messageId: entry.msgTs, ui, text })
      : cardRenderer ? cardRenderer.update(client || cardRenderer.client(), { channelId: entry.channelId, cardTs: entry.msgTs, text: "Approval closed", ui }) : null;
    void Promise.resolve(updating).catch(() => {});
  } catch {
    /* the message is gone; a late click still gets the sentence */
  }
}

// Refusals a click on a routed card can get, which a chat system may put in its own words.
export const APPROVAL_NOT_AUTHORIZED = "You are not authorized for this conversation";
export const DURABLE_APPROVALS_UNAVAILABLE = "The gateway cannot start durable approvals right now. This request remains pending; try again after a restart.";

// The stored channel facts a permission prompt reads.
interface ApprovalChannelMeta {
  autoMode?: boolean;
  adminMode?: boolean;
  approvedTools?: unknown[];
}

// One decision a link may carry, and the minted link for it.
interface ApprovalLinkChoice {
  action: string;
  scope: string;
  label: string;
}
interface ApprovalLink extends ApprovalLinkChoice {
  url: string;
  expiresAt: number;
}
// These JavaScript helpers take untyped option objects (their `= []` defaults infer as empty
// lists); the shapes the engine hands them are named here.
const buildLinks = buildApprovalLinks as unknown as (options: { baseUrl: string; id?: string; kind: string; requester: string; choices: ApprovalLinkChoice[] }) => ApprovalLink[];
const linksMessage = approvalLinksMessage as unknown as (options: { toolName: string; links: ApprovalLink[]; expiresAt: number }) => string;
const privately = postPrivately as unknown as (target: unknown, message: { conversationId?: string; threadKey: string; userId?: string; text: string }) => Promise<unknown>;

type ApprovalDelivery = NonNullable<ReturnType<typeof approvalDeliveryFor>>;
// What a card is posted with: another surface's approval delivery, or the Block Kit surface's own
// client (opaque here; only its renderer uses it).
type CardClient = { approvalDelivery?: ApprovalDelivery };

// Registered by server.js after BackgroundJobs is constructed. Durable approval rows contain
// only the exact narrow action; the executor re-validates live channel mode/identity before spawn.
type DurableApprovalExecutor = (record: any) => any;
let durableApprovalExecutor: DurableApprovalExecutor | null = null;
export function setDurableApprovalExecutor(executor: DurableApprovalExecutor | null) {
  durableApprovalExecutor = typeof executor === "function" ? executor : null;
}

// ── Permission approvals (interactive buttons) ──────────────────────────────────
// A non-admin run can hit a tool that needs permission. Claude's --permission-prompt-tool then
// calls our MCP `permission_prompt` tool, which POSTs to /internal/approval → requestApproval()
// here: we post Approve/Deny buttons in the thread and resolve the awaiting MCP call (→ Claude)
// when an authorized person clicks. "Approve for this thread" remembers the tool so a multi-step
// task isn't re-prompted for the same kind of action.
const pendingApprovals = new Map<string, ApprovalEntry>(); // id -> { finish, channelId, msgTs, runKey, toolName, authorId, approvalType }
const threadAllow = new Map<string, Set<string | undefined>>(); // runKey -> Set(toolName) pre-approved for the rest of the thread
const APPROVAL_TIMEOUT_MS = 4 * 60 * 1000;

// How far an "approve" reaches. A Slack button carries it in its action_id; the admin HTTP API
// carries it in the request body. Both hand the same value to applyApprovalDecision().
export const APPROVAL_SCOPES = ["once", "thread", "forever"];
// Remembered grants apply only to native tool permissions. Plans and durable actions
// require a decision about this exact request, even when their titles match an earlier one.
// Nor is a permission request the MODEL made itself ever remembered: its tool name is whatever
// the model wrote, not a tool the harness stopped (gateway/direct-permission-requests.ts).
export function approvalScopesFor({ approvalType, durable = false, modelRequested = false }: { approvalType?: string; durable?: boolean; modelRequested?: boolean } = {}) {
  return approvalType === "permission" && !durable && !modelRequested ? [...APPROVAL_SCOPES] : ["once"];
}
// Did the model ask for this permission itself? Read from the entry (set when the request came
// in) and from the run's stream record again, because the stream and the control socket are two
// pipes: the mark can land after the card is up. Asked at every point a scope is offered or
// applied, and by the two functions below that write a remembered grant.
export function approvalIsModelRequested(entry: ApprovalEntry | null | undefined): boolean {
  if (!entry || entry.approvalType !== "permission") return false;
  return entry.modelRequested === true || permissionRequestedDirectly({ slug: entry.slug, threadKey: entry.threadKey, toolName: entry.toolName });
}
export const MODEL_REQUESTED_REFUSAL = "This request came from the model itself, not from a tool it tried to run, so it can be approved once or denied — it is never remembered.";
// What every surface's card says about such a request is MODEL_REQUESTED_NOTE (./approval-card.ts,
// re-exported above), so it is not mistaken for a tool the harness stopped.
// THE two writers of a remembered grant. Each refuses a model-requested entry itself, so no
// caller — a button, a link, the admin API, another chat system's card — can store one.
function rememberForThread(entry: ApprovalEntry): boolean {
  if (approvalIsModelRequested(entry)) return false;
  if (!threadAllow.has(entry.runKey!)) threadAllow.set(entry.runKey!, new Set());
  threadAllow.get(entry.runKey!)!.add(entry.toolName);
  return true;
}
async function rememberForever(entry: ApprovalEntry): Promise<boolean> {
  if (approvalIsModelRequested(entry)) return false;
  await patchChannelMeta(entry.slug, (meta: { approvedTools?: unknown[] } | null) => ({
    approvedTools: [...new Set([...(meta?.approvedTools || []), entry.toolName])],
  }));
  return true;
}

// A bounded memory of the approvals this process has already decided. The volatile map deletes an
// entry the moment it resolves, so without this an id that was just approved is indistinguishable
// from one that never existed — and the HTTP API has to answer 409 (already resolved) rather than
// 404 (unknown). Never consulted for authorization; it holds no request detail.
const RESOLVED_MEMORY = 500;
const resolvedApprovals = new Map<string, { at: number; decision?: string; scope?: string }>(); // id -> { at, decision, scope }
function rememberResolved(id: string | undefined, info: { decision?: string; scope?: string } = {}) {
  if (!id) return;
  const key = String(id);
  resolvedApprovals.delete(key);
  resolvedApprovals.set(key, { at: Date.now(), ...info });
  while (resolvedApprovals.size > RESOLVED_MEMORY) resolvedApprovals.delete(resolvedApprovals.keys().next().value!);
  // The card is answered, so every UNUSED approval link for it dies with it — whichever surface
  // answered it. A live "Deny" URL sitting in someone's ephemeral after the request was approved
  // is the link equivalent of a dead button that still fires.
  try {
    retireApprovalLinkTokens(key);
  } catch {
    /* best-effort: a decision must never fail because the link ledger is unavailable */
  }
}

// The two access cards are decided by someone other than the person they are about: no decision
// link is ever minted for them (approvalLinkChoices: the requester cannot resolve them). Where a
// chat connection shows no approval buttons (Google Chat over Pub/Sub) the request is therefore
// saved and announced with this note, and the admin dashboard's Approvals page decides it, rather
// than refused for want of links it could never have had.
const DECIDED_ELSEWHERE_KINDS: unknown[] = [USER_APPROVAL_ACTION, CHANNEL_ACCESS_ACTION];
// The cards about a person's access to the agent: posted for the person, not for a thread's work.
const ACCESS_CARD_KINDS: unknown[] = [USER_APPROVAL_ACTION, CHANNEL_ACCESS_ACTION];
const NO_BUTTONS_NOTE = "This chat connection shows no approval buttons: an organization admin decides this on the admin dashboard's Approvals page.";
const decidedElsewhereNote = (action: { kind?: unknown } | null | undefined) => DECIDED_ELSEWHERE_KINDS.includes(action?.kind) ? NO_BUTTONS_NOTE : "";

// Post one approval card and return the message ts the decision is anchored to. `threadTs` null
// posts TOP-LEVEL, which is what turns a synthetic session key into a real, replyable thread.
// Fails loudly when Slack answers without a usable ts: an un-updatable card is a request nobody
// can ever resolve or expire, and swallowing that is how scheduled approvals went missing.
// Not an async function itself: each branch is one, so the card's entry is registered as soon
// after the post as it was before the move (a click can follow the card at once).
function postApprovalCard(
  client: CardClient,
  { channelId, threadTs, text, approval, context = {} }: { channelId?: string; threadTs: string | null | undefined; text: string; approval: Record<string, unknown>; context?: Record<string, unknown> },
): Promise<string> {
  if (client?.approvalDelivery) return postThroughDelivery(client.approvalDelivery, { threadKey: threadTs, ...approval });
  if (!cardRenderer) return Promise.reject(new Error("no approval card renderer is registered for this chat system"));
  let ui: UiCard;
  try {
    ui = renderedRequestCard(channelId, approval);
  } catch (error) {
    return Promise.reject(error);
  }
  return cardRenderer.post(client, { channelId, threadTs, text, ui, context });
}
async function postThroughDelivery(delivery: ApprovalDelivery, approval: Record<string, unknown>): Promise<string> {
  const posted = await delivery.post(approval as Parameters<ApprovalDelivery["post"]>[0]);
  if (!posted?.messageId) throw new Error("Approval delivery returned no message identity");
  return posted.messageId;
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
async function approvalLinkChoices(entry: ApprovalEntry, { durable = false, approveText = "Approve", denyText = "Deny" }: { durable?: boolean; approveText?: string; denyText?: string } = {}) {
  const requester = entry.authorId || "";
  if (!requester) return [];
  let authority;
  try {
    authority = await canResolveApproval(entry, requester);
  } catch {
    return [];
  }
  if (!authority.allowed) return [];
  const choices: ApprovalLinkChoice[] = [];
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
async function deliverApprovalLinks(
  client: CardClient,
  entry: ApprovalEntry,
  { id, threadKey, durable = false, approveText, denyText }: { id?: string; threadKey?: string; durable?: boolean; approveText?: string; denyText?: string } = {},
) {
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
    const links = buildLinks({ baseUrl, id, kind: "approval", requester: entry.authorId || "", choices });
    if (!links.length) return [];
    const text = linksMessage({ toolName: entry.toolName || "", links, expiresAt: links[0].expiresAt });
    const sent = client?.approvalDelivery
      ? await client.approvalDelivery.privately({ threadKey, userId: entry.authorId, text })
      : await privately(client, {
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

// A card that was retired while still pending (user-approval-requests.ts: the conversation it was
// posted in is no longer served) keeps showing its buttons. Rewrite its message to say a newer
// card replaced it, where the chat system can edit a message at all (the `messageEdit`
// capability, never a platform id). Best effort: the agent may no longer reach that conversation.
// True when an edit was sent.
export async function replaceApprovalCard(record: ApprovalEntry | null | undefined, { client = null }: { client?: unknown } = {}): Promise<boolean> {
  const channelId = String(record?.channelId || ""), cardTs = String(record?.msgTs || "");
  if (!channelId || !cardTs) return false;
  const adapter = platformOr(platformOfConversation(channelId));
  if (!platformSupports(adapter.id, "messageEdit")) return false;
  const toolName = record?.toolName || "Approval";
  try {
    const delivery = approvalDeliveryFor(channelId);
    if (delivery) {
      await delivery.update({ messageId: cardTs, ui: approvalOutcomeNotice({ kind: "replaced", toolName, notice: REPLACED_CARD_NOTICE }), text: `${toolName}: ${REPLACED_CARD_NOTICE}` });
      return true;
    }
    if (adapter.capabilities.richCards !== "block-kit" || !cardRenderer) return false;
    const updating = cardRenderer.update(client || cardRenderer.client(), { channelId, cardTs, text: "Replaced by a newer card", ui: approvalOutcomeNotice({ kind: "replaced", toolName, notice: REPLACED_CARD_NOTICE }) });
    if (!updating) return false;
    await updating;
    return true;
  } catch {
    return false; // the conversation or the message is gone
  }
}

// Called by the daemon's /internal/approval route. Posts buttons, returns { allow, reason } once
// resolved (click or timeout). Pre-approves via the per-thread cache without re-asking.
// `slack` is the Block Kit surface's connection manager (its live client), as before the move.
export async function requestApproval(
  slack: { getClient?: () => unknown } | null | undefined,
  { channelId, slug, authorId, threadKey, toolName, toolInput, approvalType = "permission", approveText = "Approve", denyText = "Deny", requiredTier = "", durableAction = null, runPosture = undefined, modelRequested = false }: ApprovalRequestInput = {},
  { signal = null }: ApprovalWaitOptions = {},
): Promise<ApprovalAnswer> {
  const adapter = platformOr(platformOfConversation(channelId));
  const delivery = approvalDeliveryFor(channelId);
  const client: CardClient | null = delivery ? { approvalDelivery: delivery } : adapter.capabilities.richCards === "block-kit" ? ((slack?.getClient?.() || cardRenderer?.client()) as CardClient | null) : null;
  const cardThread = (key: string | undefined) => delivery ? key : slackThreadFor(key);
  const durable = (["background_shell", INSTRUCTION_ACTION, SECRET_HOST_ACTION, CONTROL_PLANE_ACTION, "thread_forks", CHANNEL_ACCESS_ACTION, USER_APPROVAL_ACTION, AGY_WORKSPACE_CONFIG_ACTION] as unknown[]).includes(durableAction?.kind);
  if (durableAction && !durable) return { allow: false, reason: "unsupported durable approval action" };
  // A saved control-plane call never persists an argument that is a secret (a peer gateway's
  // token): it is held in daemon memory under the approval id until the click.
  let heldSecrets = null;
  if (durableAction?.kind === CONTROL_PLANE_ACTION) {
    const split = splitControlPlaneSecrets(durableAction);
    durableAction = split.action;
    heldSecrets = split.secrets;
  }
  // An approval belongs to the thread that asked for it, and one that names none cannot be
  // addressed. The two cards about a PERSON's access are the exception: they are about the
  // person, not a piece of work, and the message that caused them may have no thread to carry (a
  // Teams group chat has no reply chains). They are posted at the conversation's top level where
  // the surface has thread-less conversations (platforms/conversation-threads.ts); every other
  // kind, and every surface whose conversations are all threaded, is refused as before.
  const topLevel = !threadKey && Boolean(channelId) && ACCESS_CARD_KINDS.includes(durableAction?.kind) && postsWithoutThread(channelId);
  if (!channelId || (!threadKey && !topLevel)) return { allow: false, reason: `gateway can't reach ${adapter.label} to ask for approval` };
  // The card's own stable key where there is no thread: per person, never a session's key.
  const runKey = `${slug}::${threadKey || `access-request:${authorId || ""}`}`;
  // Auto mode → approve without asking; tools "approved forever" here → likewise. Still sandboxed.
  if (approvalType === "permission") {
    let reuseRemembered = runPosture === undefined || runPosture === null;
    try {
      const meta: ApprovalChannelMeta = effectiveMeta((await getChannelMeta(slug)) || {});
      const adminAuthor = async () => Boolean(authorId) && (await isAdminAuthorNow(authorId));
      // Admin outranks auto (run-stages/escalation.ts adminUnattendedTier): the admin's own runs in an adminMode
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
    const actionKey = approvalActionKey(durableAction!);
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
            approval: { id: existing.id, title: existing.toolName, target: existing.target, authorId: existing.authorId, approvalType: existing.approvalType, scopes: approvalScopesFor({ approvalType: existing.approvalType, durable: true }), approveText: existing.approveText || "", denyText: existing.denyText || "", requiredTier: existing.requiredTier || "", durable: true, decidedElsewhere: decidedElsewhereNote(existing.action) },
            text: `Approval requested: ${existing.toolName}`,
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
      return { allow: false, reason: `couldn't persist the approval request: ${(error as Error).message}` };
    }
    try {
      const ts = await postApprovalCard(client, {
        channelId,
        threadTs: cardThread(threadKey),
        approval: { id, title: toolName, target, authorId, approvalType, scopes: approvalScopesFor({ approvalType, durable }), approveText, denyText, requiredTier, durable: true, decidedElsewhere: decidedElsewhereNote(durableAction) },
        text: `Approval requested: ${toolName}`,
        context: { approvalId: id, toolName, slug },
      });
      patchPendingApproval(id, { msgTs: ts });
      stashControlPlaneSecrets(id, heldSecrets);
    } catch (error) {
      deleteApprovalRequest(id);
      return { allow: false, reason: `couldn't post the approval prompt: ${(error as Error).message}` };
    }
    // `action` is what the link rule reads to keep the user card an admin's decision
    // (canResolveApproval): without it a requester the conversation admits would be minted a link.
    const deliveredLinks = await deliverApprovalLinks(client, { channelId, slug, authorId, toolName, approvalType, requiredTier, action: durableAction || undefined }, {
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
  // The call ended before a card was posted: there is nothing to close, and nothing to post.
  if (signal?.aborted) return { allow: false, reason: "The request was not posted: the turn that asked for it was interrupted first.", closed: true };
  const id = randomUUID();
  // The model's own request (the tool said so from the signed engine, or the run's stream showed
  // the model calling the permission tool): one decision about this request, nothing remembered.
  const direct = approvalIsModelRequested({ approvalType, modelRequested: modelRequested === true, slug, threadKey, toolName });
  let msgTs: string | null = null;
  try {
    msgTs = await postApprovalCard(client, {
      channelId,
      threadTs: cardThread(threadKey),
      approval: { id, title: toolName, target, authorId, approvalType, scopes: approvalScopesFor({ approvalType, durable, modelRequested: direct }), approveText, denyText, requiredTier, modelRequested: direct },
      text: approvalType === "agent" ? `Approval requested: ${toolName}` : `🔒 Permission needed: ${toolName}`,
      context: { approvalId: id, toolName, slug },
    });
  } catch (error) {
    return { allow: false, reason: `couldn't post the approval prompt: ${(error as Error).message}` };
  }
  const createdAt = Date.now();
  return new Promise((resolve) => {
    // The waiting call ended without a decision (closeOrphanedApproval above).
    const onCallEnded = () => closeOrphanedApproval(id, client, delivery);
    const finish = (decision: ApprovalAnswer) => {
      if (!pendingApprovals.has(id)) return;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onCallEnded);
      pendingApprovals.delete(id);
      resolve(decision);
    };
    const timer = setTimeout(() => {
      finish({ allow: false, reason: "approval timed out (no one clicked)" });
      // Best-effort: flip the card so dead buttons can't be mistaken for a live request. The
      // deny itself already surfaced in-thread via the tool's refusal reply.
      (delivery ? delivery.update({ messageId: msgTs, title: "Approval expired", text: "No decision arrived before the request expired." })
        : nativeRenderer().expire(client, { channelId, msgTs, text: "Approval expired", ui: expiredNotice(toolName, Math.round(APPROVAL_TIMEOUT_MS / 60000)) }))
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
    // After the entry exists, so a call that ended while the card was being posted closes it too.
    if (signal) {
      if (signal.aborted) onCallEnded();
      else signal.addEventListener("abort", onCallEnded, { once: true });
    }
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
export function lookupApproval(id: unknown): { entry: ApprovalEntry | null; record: ApprovalEntry | null; durable: boolean; resolved: boolean } {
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

const summarize = (text: unknown, max = 400) => {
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
}: ApprovalDecisionInput = {}): Promise<ApprovalDecisionResult> {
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
  // The decided card: the outcome's facts, drawn by the Block Kit renderer or as the shared notice.
  const updateCard = async (text: string, outcome: ApprovalCardOutcome) => {
    const delivery = approvalDeliveryFor(entry.channelId);
    if (delivery && cardTs) {
      await delivery.update({ messageId: cardTs, ui: approvalOutcomeNotice(outcome), text: `${entry.toolName}: ${text}. ${reason}${comment ? `: ${comment}` : ""}` }).catch(() => {});
      return;
    }
    if (!cardRenderer || !entry.channelId || !cardTs) return;
    try {
      // A click routed through the card action router carries no client: the surface's live one.
      const updating = cardRenderer.update(client || cardRenderer.client(), { channelId: entry.channelId, cardTs, text, ui: mentionDecider(approvalOutcomeNotice(outcome), who) });
      if (!updating) return;
      await updating;
    } catch {
      /* message gone */
    }
  };
  const commentOutcome = (): ApprovalCardOutcome => ({ kind: "comment", toolName: entry.toolName, who, comment });

  if (durable) {
    // The turn that asked for this card ended waiting on it. Its outcome is owed to that thread's
    // next turn (approval-decision-notes.ts), unless the executor itself told the session (a
    // continuation turn that carries the approval, `sessionTold`).
    const owed = sessionNoteDue(entry.action);
    if (!approve) {
      const denied = transitionApprovalRequest(id, "pending", "denied", { decidedBy: actorId, reason, ...(comment ? { comment } : {}), ...owed });
      if (!denied) return { ok: false, code: 409, error: "this approval was already handled" };
      rememberResolved(id, { decision: "deny", scope: "" });
      if (comment) await updateCard("Resolved", commentOutcome());
      else await updateCard("Denied", { kind: "denied", toolName: entry.toolName, reason });
      return { ok: true, decision: "deny", scope: "", outcome: reason };
    }
    // Antigravity workspace configuration is recorded by its own module (gateway/agy-workspace-guard.ts),
    // so it does not wait for the daemon's executor registration.
    const executor = entry.action?.kind === AGY_WORKSPACE_CONFIG_ACTION ? (executeAgyWorkspaceApproval as DurableApprovalExecutor) : durableApprovalExecutor;
    if (typeof executor !== "function") {
      return { ok: false, code: 503, error: DURABLE_APPROVALS_UNAVAILABLE };
    }
    const claimed = transitionApprovalRequest(id, "pending", "executing", { decidedBy: actorId, reason });
    if (!claimed) return { ok: false, code: 409, error: "this approval was already handled" };
    let result;
    try {
      result = await executor(claimed);
    } catch (error) {
      result = { ok: false, error: (error as Error).message };
    }
    if (result?.ok) {
      transitionApprovalRequest(id, "executing", "consumed", {
        jobId: result.id || "",
        jobLabel: result.label || claimed.action?.label || "background job",
        ...(result.completed ? { result: result.message || "Action completed." } : {}),
        ...(result.sessionTold === true ? {} : owed),
      });
      rememberResolved(id, { decision: "approve", scope: "once" });
      const link = await openedConversationLink(result.opened);
      await updateCard(result.completed ? "Approved and applied" : "Approved and started",
        { kind: "consumed", toolName: entry.toolName, who, reason, completed: result.completed, message: result.message, label: result.label, jobId: result.id, ...(link ? { link } : {}) });
      return { ok: true, decision: "approve", scope: "once", outcome: reason, jobId: result.id || "", jobLabel: result.label || claimed.action?.label || "" };
    }
    transitionApprovalRequest(id, "executing", "failed", { error: String(result?.error || "the job could not be started").slice(0, 500), ...owed });
    rememberResolved(id, { decision: "approve", scope: "once" });
    await updateCard("Approved action could not start", { kind: "failed", toolName: entry.toolName, who, error: result?.error });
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
  entry.finish!(
    approve
      ? { allow: true, reason, decidedBy: actorId }
      : { allow: false, reason, decidedBy: actorId, ...(comment ? { comment } : {}) },
  );
  rememberResolved(id, { decision: approve ? "approve" : "deny", scope: approve ? scope : "" });
  if (comment) {
    await updateCard("Resolved", commentOutcome());
  } else {
    await updateCard("Resolved", { kind: "resolved", toolName: entry.toolName, reason, approve, scope });
  }
  return { ok: true, decision: approve ? "approve" : "deny", scope: approve ? scope : "", outcome: reason };
}

// Who may decide THIS request, and how far. Exported because it is the one authority rule for an
// approval: the button handler runs it on a click, the link router runs it again on every POST
// (and once more at mint time, so a link that could not be honoured is never handed out).
export async function canResolveApproval(entry: ApprovalEntry, clicker: string | undefined) {
  const clickerIsAdmin = await isAdmin(clicker);
  const clickerIsApproved = await isApproved(clicker);
  const m = await getChannelMeta(entry.slug).catch(() => null);
  const roles = { isAdminUser: clickerIsAdmin, isApprovedUser: clickerIsApproved };
  // Making a person a ChannelGate user is an organization admin's decision in BOTH directions:
  // a member's Deny would start the person's cooling-off period for the whole gateway.
  // So is letting Antigravity load a work folder's MCP servers and hooks, which run as code.
  const adminOnly = entry.action?.kind === USER_APPROVAL_ACTION || entry.action?.kind === AGY_WORKSPACE_CONFIG_ACTION;
  const allowed =
    clickerIsAdmin ||
    (!adminOnly && (m ? isAuthorized(m, clicker, Boolean(m.isDM), roles) : false));
  // The gated action's authority tier. Being eligible to click is NOT the same as being allowed
  // to APPROVE: an admin-tier control-plane change (or an unsandboxed shell job) must get its
  // human factor from someone who could have authorized the action themselves — never from a
  // bystander member, and never via the author's own click.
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
export function approvalClickMatchesCard(entry: ApprovalEntry | null | undefined, { channelId = "", messageTs = "" }: { channelId?: string; messageTs?: string } = {}): boolean {
  if (!entry?.channelId || String(channelId || "") !== String(entry.channelId)) return false;
  if (!entry.msgTs) return true;
  return String(messageTs || "") === String(entry.msgTs);
}

// What a card click answers. A card drawn from ./approval-card.ts names an Approve button by its
// scope alone (`{ scope }`), Deny by `{ decision: "deny" }` and Comment by `{ decision: "comment" }`
// with the comment box. A card posted before it carries `{ decision, scope }` (the Teams scope
// dropdown's value) and an optional comment, and answers exactly as it always did. Nothing here
// grants anything: the scope is still checked against the request and the clicker below.
function platformAnswer(decision: unknown, scope: unknown, comment: unknown): { decision: string; scope: string } | null {
  const given = typeof decision === "string" && decision ? decision : typeof scope === "string" && scope ? "approve" : "";
  if (given === "comment") return typeof comment === "string" && comment.trim() ? { decision: "deny", scope: "" } : null;
  if (given !== "approve" && given !== "deny") return null;
  return { decision: given, scope: typeof scope === "string" && scope ? scope : "once" };
}

// Only verified platform invoke handlers may supply these transport-derived identity fields.
export async function handlePlatformApproval({ id, conversationId, messageId, actorId, decision: clicked, scope: clickedScope, comment = "" }: { id?: string; conversationId?: string; messageId?: string; actorId?: string; decision?: string; scope?: string; comment?: string } = {}): Promise<ApprovalDecisionResult> {
  if (typeof comment !== "string" || comment.length > APPROVAL_COMMENT_MAX) return { ok: false, code: 400, error: "Invalid approval decision" };
  if (clicked === "comment" && !comment.trim()) return { ok: false, code: 400, error: "Write your comment in the box first, then choose Comment." };
  const answer = platformAnswer(clicked, clickedScope, comment);
  if (!answer) return { ok: false, code: 400, error: "Invalid approval decision" };
  const { decision, scope } = answer;
  const { entry, record, durable, resolved } = lookupApproval(id);
  if (!entry) {
    // A replaced or closed card is rewritten only when the click came from that card itself.
    const gone = approvalClickMatchesCard(record, { channelId: conversationId, messageTs: messageId }) ? goneCardUi(record) : null;
    return { ok: false, code: resolved ? 409 : 404, error: goneCardNotice(record) || "Approval expired or already handled", ...(gone ? { gone } : {}) };
  }
  // The one binding rule of a click and its card (approvalClickMatchesCard), on every chat system:
  // the card's own message, or, for a durable row whose card id was never recorded, its conversation.
  if (!actorId || !approvalClickMatchesCard(entry, { channelId: conversationId, messageTs: messageId })) return { ok: false, code: 403, error: "Approval does not belong to this message" };
  const meta = await getChannelMeta(entry.slug).catch(() => null);
  const admin = await isAdmin(actorId);
  const approved = await isApproved(actorId);
  // An organization admin decides a card wherever it was posted, a locked conversation that does
  // not name them included (canResolveApproval, Slack's rule since approvals began; the channel's
  // access executor admits an admin's decision the same way). Everyone else decides only where they
  // may talk.
  if (!admin && (!meta || !isAuthorized(meta, actorId, Boolean(meta.isDM), { isAdminUser: admin, isApprovedUser: approved }))) return { ok: false, code: 403, error: APPROVAL_NOT_AUTHORIZED };
  const authority = await canResolveApproval(entry, actorId);
  if (!authority.allowed || (decision === "approve" && !comment && (!authority.meetsTier || (scope === "forever" && !authority.canApproveForever)))) return { ok: false, code: 403, error: "You cannot approve this action at the requested scope" };
  // The settled card names the clicker by their ChannelGate name (a raw Teams or Google Chat id means
  // nothing to the thread); the audit trail keeps the id (decidedBy). Where the chat system mentions
  // a person by an inline id, the decision names them so (`<@ID>`), in the card and in the answer
  // the waiting run receives, as a click on that surface always has.
  const inlineMention = platformOr(platformOfConversation(conversationId)).capabilities.mentionSyntax === "inline-id";
  const actorLabel = inlineMention ? "" : String((await getUser(actorId).catch(() => null) as { name?: unknown } | null)?.name || "").trim() || actorId;
  return applyApprovalDecision({ id, entry, durable, decision, scope, comment, actorId, actorLabel, messageTs: messageId });
}
