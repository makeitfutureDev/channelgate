// The Slack half of approvals: the Slack API calls that post and repaint the approval card, and
// Slack's own words for a click it refuses. The card itself is defined once in the core
// (src/gateway/approval-card.ts) and drawn by Slack's renderer of the card model (./ui-render.ts);
// the decision engine (pending state, scopes, authority, durable kinds, expiry) is
// src/gateway/approvals.ts, shared by every chat system, and every click reaches it through the one
// card action router (src/gateway/card-actions.ts → handlePlatformApproval).
//
// A card's buttons are `cgui:approval.respond:<n>` (./ui-actions.ts routes them); Comment opens the
// card's dialog. The buttons and the comment modal of cards posted before the card model
// (`cg_approve*`, `cg_deny`, `cg_approval_comment`, `cg_approval_comment_modal`) stay registered: a
// durable card lives across restarts indefinitely, and each of them enters the same pipeline with the
// answer its new twin carries, so it decides exactly as it always did.
import { logEvent } from "../util/logger.js";
import { replacedCardNotice } from "../gateway/user-approval-requests.ts";
import { RETIRED_TOOL_CARD_NOTICE } from "../gateway/control-plane-approvals.js";
import {
  APPROVAL_NOT_AUTHORIZED, DURABLE_APPROVALS_UNAVAILABLE, MODEL_REQUESTED_REFUSAL,
  approvalClickMatchesCard, approvalIsModelRequested, approvalScopesFor, canResolveApproval, closedCardNotice, goneCardNotice, lookupApproval, setApprovalCardRenderer,
} from "../gateway/approvals.ts";
import { APPROVAL_ACTION, APPROVAL_COMMENT_INPUT, approvalRequestCard } from "../gateway/approval-card.ts";
import { uiNotice } from "../platforms/ui-intent.ts";
import { isSlackTs } from "../platforms/thread-keys.ts";
import { fencedPreview, renderUiBlocks, renderUiNoticeBlocks, requesterLabel } from "./ui-render.ts";
import { decideSlackClick, decideSlackSubmission, setSlackCardLook, slackClickEnvelope } from "./ui-actions.ts";

// The live Slack client of the currently-connected app (set from connectAndWire); the approval
// flow is driven by the daemon's /internal/approval route rather than an event, so it can't take
// the client from a Bolt handler argument.
let currentClient = null;
export function setApprovalClient(client) {
  currentClient = client;
}

// The buttons of cards posted before the card model, and the answer each one's new twin carries
// (gateway/approval-card.ts): an Approve button its scope, Deny and Comment their decision.
export const APPROVAL_ACTIONS = ["cg_approve_once", "cg_approve_thread", "cg_approve_always", "cg_approve", "cg_deny", "cg_approval_comment"];
const LEGACY_ANSWERS = {
  cg_approve: { scope: "once" },
  cg_approve_once: { scope: "once" },
  cg_approve_thread: { scope: "thread" },
  cg_approve_always: { scope: "forever" },
  cg_deny: { decision: "deny" },
  cg_approval_comment: { decision: "comment" },
};

// The fenced preview of model-controlled text and the requester's label live with the neutral
// card renderer (./ui-render.ts), so Slack has one copy of each.
export { fencedPreview, requesterLabel };

// A card's state as Block Kit: one with something on it (a person, a Check status button) as a
// card, a title and a line as a notice.
function blocksOf(ui) {
  const drawn = ui.body?.length || ui.actions?.length ? renderUiBlocks(ui) : renderUiNoticeBlocks(ui);
  return drawn.blocks;
}

// Post one approval card and return the message ts the decision is anchored to. `threadTs` null
// posts TOP-LEVEL, which is what turns a synthetic session key into a real, replyable thread.
// Fails loudly when Slack answers without a usable ts: an un-updatable card is a request nobody
// can ever resolve or expire, and swallowing that is how scheduled approvals went missing.
async function postSlackApprovalCard(client, { channelId, threadTs, text, ui, context = {} }) {
  const { blocks } = renderUiBlocks(ui);
  const posted = await client.chat.postMessage({ channel: channelId, thread_ts: threadTs || undefined, text, blocks });
  const ts = posted?.ts;
  if (!isSlackTs(ts)) {
    await logEvent("approval_post_bad_ts", { channel: channelId, ts: String(ts ?? ""), ...context }).catch(() => {});
    throw new Error(`Slack returned no usable message ts for the approval card (got ${JSON.stringify(ts ?? null)})`);
  }
  return ts;
}

// The engine's card renderer for the Block Kit surface. Registered at load: every process that
// can show a Slack card imports this module (src/slack/app.js wires its handlers).
setApprovalCardRenderer({
  client: () => currentClient,
  post: postSlackApprovalCard,
  expire: (client, { channelId, msgTs, text, ui }) => client.chat.update({ channel: channelId, ts: msgTs, text, blocks: blocksOf(ui) }),
  update: (client, { channelId, cardTs, text, ui }) => (client?.chat?.update ? client.chat.update({ channel: channelId, ts: cardTs, text, blocks: blocksOf(ui) }) : null),
});

// ── Slack's words for a click ────────────────────────────────────────────────────────────────────
// Checked before the router is asked, so a refusal reads as it always has on Slack: privately, under
// the card. The router's handler (handlePlatformApproval) checks all of it again and decides.

// The clicker alone sees it. Best effort: no ephemeral scope, or not a conversation the bot can post in.
// Addressed to the THREAD the card is in, as every other card's private answer is (ui-actions.ts
// answerPrivately): Slack shows an ephemeral message in a thread only under the thread's first
// message, so one addressed to the card's own timestamp (a reply) was shown to nobody and the
// button looked dead. A card that is itself a top-level message is its own thread.
async function whisper(client, { channel, userId, messageTs, threadTs }, text) {
  try {
    await client.chat.postEphemeral({ channel, user: userId, thread_ts: threadTs || messageTs, text });
    return true;
  } catch (error) {
    // Still best effort, but never silent: a refusal Slack would not deliver looks like a dead
    // button, and without Slack's reason on record nobody can tell why (QA-0925).
    const reason = String(error?.data?.error || error?.message || "unknown").slice(0, 120);
    console.warn(`[slack] approval private answer failed: ${reason}`);
    await logEvent("approval_private_answer_failed", { channel: String(channel || ""), user: String(userId || ""), reason }).catch(() => {});
    return false;
  }
}

// A click this look refuses for who clicked: said privately, and on record. Somebody trying to
// approve what they may not is worth an Audit feed row of its own, and the row is also the only
// proof that the private answer was sent (`delivered`: Slack accepted it; `threaded`: it was
// addressed to a thread) when a person reports a button that "does nothing" (QA-0925).
async function refuse(client, envelope, ref, reason, text) {
  const delivered = await whisper(client, envelope, text);
  await logEvent("approval_click_refused", {
    channel: String(envelope.channel || ""), approvalId: String(ref || ""), user: String(envelope.userId || ""),
    reason, delivered: Boolean(delivered), threaded: Boolean(envelope.threadTs),
  }).catch(() => {});
}

const TIER_WORDS = { worker: "an authorized channel member with write access", admin: "a gateway *admin*", owner: "the requester (or an admin)" };

// What a click or a comment on a request no longer pending is told: retired for a newer card,
// closed by the update for a retired tool name, or handled (a durable row), or expired or handled
// (a request held in memory, a restart included).
const goneTitle = (replaced) => (replaced === RETIRED_TOOL_CARD_NOTICE ? "Closed by the update" : "Replaced by a newer card");
function goneNotice(record, durable) {
  const replaced = replacedCardNotice(record);
  const closed = closedCardNotice(record);
  return replaced ? uiNotice(`↪️ ${goneTitle(replaced)}`, replaced)
    : closed ? uiNotice(`⏹ ${record?.toolName || "Approval"}`, closed)
    : uiNotice("Approval handled", durable ? "✅ This durable approval was already handled and cannot be used twice." : "⏱ This approval expired or was already handled.");
}

async function beforeApprovalClick({ client, envelope, ref, data, openDialog, apply }) {
  const { entry, record, durable } = lookupApproval(ref);
  const { channel, userId: clicker, messageTs: ts } = envelope;
  if (!entry) {
    // A card replaced by a newer one, or closed, on its own message: the router's answer rewrites
    // the card and tells the clicker why (card-action-handlers.ts, `gone`), through the click's
    // response_url where the app has since left the conversation.
    // (Comment opens no dialog for it: the decision would refuse an empty comment before reading the record.)
    if (data.decision !== "comment" && goneCardNotice(record) && approvalClickMatchesCard(record, { channelId: channel, messageTs: ts })) return true;
    // Any other request no longer pending: the clicked card says so. Where Slack refuses the edit
    // (the app left the conversation), it is shown as any routed answer is, which falls back to the
    // click's response_url.
    const replaced = replacedCardNotice(record);
    const notice = goneNotice(record, durable);
    try {
      await client.chat.update({ channel, ts, text: replaced ? goneTitle(replaced) : closedCardNotice(record) ? "Approval closed" : "Approval handled", blocks: blocksOf(notice) });
    } catch {
      await apply({ final: true, text: notice.text, replace: notice });
    }
    return false;
  }
  // The binding rule is the engine's (approvalClickMatchesCard, shared with every chat system's
  // path); this look supplies the refusal and the audit row.
  if (!approvalClickMatchesCard(entry, { channelId: channel, messageTs: ts })) {
    await logEvent("approval_click_mismatch", { channel: String(channel || ""), approvalId: String(ref || ""), user: String(clicker || "") }).catch(() => {});
    await whisper(client, envelope, "This button is not on the card this approval was posted as, so it decides nothing. Use the approval card in the conversation where it was requested.");
    return false;
  }
  // Deciding is scoped to who could have STARTED the run: the run's author plus anyone the
  // channel's own access policy authorizes (same isAuthorized check as message gating — approved
  // members in an access:"approved" channel can approve a teammate's prompt, but in an
  // admins-only/"none" channel a non-admin still can't, because they couldn't run the bot there).
  const { allowed, canApproveForever, meetsTier, tier } = await canResolveApproval(entry, clicker);
  if (!allowed) {
    await refuse(client, envelope, ref, "not-allowed", "You're not allowed to approve actions for this run.");
    return false;
  }
  // Tier applies to APPROVING only — anyone eligible may still Deny or Comment (stopping a job
  // or leaving feedback never escalates anything).
  const deny = data.decision === "deny", comment = data.decision === "comment";
  if (!deny && !comment && !meetsTier) {
    await refuse(client, envelope, ref, `tier-${tier || "manage"}`, `This approval needs ${TIER_WORDS[tier] || "a channel *manager*"} to click Approve — you can still Deny or Comment.`);
    return false;
  }
  if (comment) {
    // The card's own dialog: the request as the card shows it, and the comment box.
    const modelRequested = !durable && approvalIsModelRequested(entry);
    const card = approvalRequestCard({ id: ref, toolName: entry.toolName, target: entry.target, authorId: entry.authorId, approvalType: entry.approvalType,
      approveText: entry.approveText, denyText: entry.denyText, requiredTier: entry.requiredTier, durable, modelRequested },
    { scopes: approvalScopesFor({ approvalType: entry.approvalType, durable, modelRequested }), commentDialog: true });
    await openDialog(card);
    return false;
  }
  // Persisting a forever-approval changes the channel's security posture — managers and admins.
  if (data.scope === "forever" && !canApproveForever) {
    await refuse(client, envelope, ref, "forever", "Only this channel's managers (or an admin) can approve a tool forever — use *Approve once* or *Approve for this thread*.");
    return false;
  }
  return true;
}

// A comment's own checks, as the comment modal has always made them: the request still pending,
// something written, and a clicker who may decide it. The comment to route, or null when answered.
// `gone` is the ack that says a request no longer pending is so (the card's dialog); without it the
// dialog just closes (the modal posted before the card model).
async function commentChecks({ ack, ref, clicker, comment, error, gone = null }) {
  const { entry, record, durable } = lookupApproval(ref);
  if (!entry) {
    await ack(gone ? gone(goneNotice(record, durable).text) : undefined);
    return null;
  }
  if (!comment) {
    await ack(error("Add a comment first."));
    return null;
  }
  const { allowed } = await canResolveApproval(entry, clicker);
  if (!allowed) {
    await ack(error("You're not allowed to decide this approval."));
    return null;
  }
  await ack();
  return comment;
}

// The decision's own refusals that Slack says in its own words; any other is the card's to show.
const AFTER_WORDS = new Map([
  [DURABLE_APPROVALS_UNAVAILABLE, "The gateway cannot start durable approvals right now. This request remains pending; try the button again after restart."],
  // A card posted before the run's stream showed that the model asked for this itself still
  // carries the two remembered buttons: say why they do nothing; the request stays pending.
  [MODEL_REQUESTED_REFUSAL, `${MODEL_REQUESTED_REFUSAL} Use *Approve once* or *Deny*.`],
  [APPROVAL_NOT_AUTHORIZED, "You're not allowed to approve actions for this run."],
]);

setSlackCardLook(APPROVAL_ACTION, {
  before: beforeApprovalClick,
  submit: async ({ ack, envelope, ref, values, fieldError, notice }) => {
    const raw = values[APPROVAL_COMMENT_INPUT];
    const written = String((Array.isArray(raw) ? raw[0] : raw) ?? "").trim();
    const comment = await commentChecks({ ack, ref, clicker: envelope.userId, comment: written,
      error: (message) => fieldError(APPROVAL_COMMENT_INPUT, message), gone: notice });
    return comment === null ? null : { [APPROVAL_COMMENT_INPUT]: comment };
  },
  // A decision repaints its own card (gateway/approvals.ts); a refusal Slack has words for is said privately.
  after: async (result, { client, envelope, apply }) => {
    // A card no longer decidable was repainted by no decision: shown as any routed answer is.
    if (result.gone) return apply();
    if (result.final) return;
    const words = AFTER_WORDS.get(result.text);
    if (words) await whisper(client, envelope, words);
  },
});

// ── Cards posted before the card model ───────────────────────────────────────────────────────────

/**
 * A button of a card posted before the card model: the same pipeline, with its twin's answer.
 * @param {{ ack: any, body: any, action: any, client: any, respond?: any }} args
 */
export async function handleApprovalClick({ ack, body, action, client, respond }) {
  await ack();
  const answer = LEGACY_ANSWERS[action?.action_id];
  if (!answer) return;
  // A click Slack reports without a conversation still names its clicker, who is told it decides nothing.
  const envelope = slackClickEnvelope(body) || { channel: String(body?.channel?.id || body?.container?.channel_id || ""), userId: String(body?.user?.id || ""),
    messageTs: String(body?.container?.message_ts || body?.message?.ts || ""), threadTs: "", ephemeral: false };
  return decideSlackClick(client, envelope, { action: APPROVAL_ACTION, data: { r: String(action?.value ?? ""), ...answer }, values: {} },
    { respond, triggerId: typeof body?.trigger_id === "string" ? body.trigger_id : "" });
}

/**
 * The comment modal of a card posted before the card model. The modal names its request
 * (private_metadata, written by this app when a checked click opened it) and no conversation, so the
 * request's own card is where the click is answered.
 */
export async function handleApprovalCommentSubmit({ ack, body, view, client }) {
  const id = String(view?.private_metadata || "");
  const clicker = body?.user?.id;
  const comment = await commentChecks({ ack, ref: id, clicker, comment: view?.state?.values?.comment?.text?.value?.trim() || "",
    error: (message) => ({ response_action: "errors", errors: { comment: message } }) });
  const { entry } = lookupApproval(id);
  if (comment === null || !entry || !clicker) return;
  // Request-changes is a DENY that carries feedback — same router, same decision, same card update.
  const envelope = { channel: String(entry.channelId || ""), userId: String(clicker), messageTs: String(entry.msgTs || ""), threadTs: "", ephemeral: false };
  await decideSlackSubmission(client, envelope, { action: APPROVAL_ACTION, data: { r: id, decision: "comment" }, values: { [APPROVAL_COMMENT_INPUT]: comment } });
}
