// The Slack half of approvals: the Block Kit cards, the Slack API calls that post and retire them,
// and the Bolt button / modal handlers. The decision engine itself — pending state, scopes,
// authority, durable kinds, expiry — is src/gateway/approvals.ts, shared by every chat system; this
// module registers as its card renderer and calls it on a click.
import { logEvent } from "../util/logger.js";
import { replacedCardNotice } from "../gateway/user-approval-requests.ts";
import { isApiPrincipal, isAgentPrincipal, agentPrincipalSlug } from "../gateway/modes.js";
import { MODEL_REQUESTED_NOTE, MODEL_REQUESTED_REFUSAL, applyApprovalDecision, approvalClickMatchesCard, canResolveApproval, lookupApproval, setApprovalCardRenderer } from "../gateway/approvals.ts";
import { isSlackTs } from "../platforms/thread-keys.ts";

// The live Slack client of the currently-connected app (set from connectAndWire); the approval
// flow is driven by the daemon's /internal/approval route rather than an event, so it can't take
// the client from a Bolt handler argument.
let currentClient = null;
export function setApprovalClient(client) {
  currentClient = client;
}

export const APPROVAL_ACTIONS = ["cg_approve_once", "cg_approve_thread", "cg_approve_always", "cg_approve", "cg_deny", "cg_approval_comment"];
const SCOPE_BY_ACTION = {
  cg_approve: "once",
  cg_approve_once: "once",
  cg_approve_thread: "thread",
  cg_approve_always: "forever",
};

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
async function postSlackApprovalCard(client, { channelId, threadTs, text, blocks, context = {} }) {
  const posted = await client.chat.postMessage({ channel: channelId, thread_ts: threadTs || undefined, text, blocks });
  const ts = posted?.ts;
  if (!isSlackTs(ts)) {
    await logEvent("approval_post_bad_ts", { channel: channelId, ts: String(ts ?? ""), ...context }).catch(() => {});
    throw new Error(`Slack returned no usable message ts for the approval card (got ${JSON.stringify(ts ?? null)})`);
  }
  return ts;
}

// What a decided card says. The engine hands over the facts of the outcome; the wording is here.
function decisionBlocks(outcome) {
  const { toolName, who, reason } = outcome;
  if (outcome.kind === "comment") {
    return [
      { type: "section", text: { type: "mrkdwn", text: `💬 *${toolName}* — changes requested by ${who}:\n>${outcome.comment.replace(/\n/g, "\n>")}` } },
    ];
  }
  if (outcome.kind === "denied") return [{ type: "section", text: { type: "mrkdwn", text: `🔒 *${toolName}* — 🚫 ${reason}.` } }];
  if (outcome.kind === "consumed") {
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: outcome.completed
        ? `✅ *${toolName}* — ${reason}. ${outcome.message || "Action completed."} This exact approval is now consumed.`
        : `🔒 *${toolName}* — ✅ Approved by ${who} and started *${outcome.label || "background job"}*. This exact approval is now consumed.` } },
    ];
    if (outcome.jobId) {
      blocks.push({ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Check status" }, action_id: "cg_bgjob_status", value: outcome.jobId }] });
    }
    return blocks;
  }
  if (outcome.kind === "replaced") return [{ type: "section", text: { type: "mrkdwn", text: `↪️ *${toolName}* — ${outcome.notice}` } }];
  if (outcome.kind === "failed") {
    return [
      { type: "section", text: { type: "mrkdwn", text: `⚠️ *${toolName}* was approved by ${who}, but the exact action could not complete: ${String(outcome.error || "unknown error").slice(0, 500)}` } },
    ];
  }
  const { approve, scope } = outcome;
  const text = !approve
    ? `🚫 ${reason}.`
    : scope === "thread"
      ? `✅ ${reason} — won't ask again for \`${toolName}\` in this thread.`
      : scope === "forever"
        ? `✅ ${reason} — \`${toolName}\` is now approved forever in this channel.`
        : `✅ ${reason}.`;
  return [{ type: "section", text: { type: "mrkdwn", text: `🔒 *${toolName}* — ${text}` } }];
}

// The engine's card renderer for the Block Kit surface. Registered at load: every process that
// can show a Slack card imports this module (src/slack/app.js wires its handlers).
setApprovalCardRenderer({
  client: () => currentClient,
  requestBlocks: approvalBlocks,
  post: postSlackApprovalCard,
  expire: (client, { channelId, msgTs, toolName, minutes }) => client.chat
    .update({ channel: channelId, ts: msgTs, text: "Approval expired", blocks: [{ type: "section", text: { type: "mrkdwn", text: `⏱ *${toolName}* — nobody clicked within ${minutes} minutes; the request was refused.` } }] }),
  decisionBlocks,
  update: (client, { channelId, cardTs, text, blocks }) => (client?.chat?.update ? client.chat.update({ channel: channelId, ts: cardTs, text, blocks }) : null),
});

export async function handleApprovalClick({ ack, body, action, client }) {
  await ack();
  const id = action?.value;
  const { entry, record, durable } = lookupApproval(id);
  const clicker = body?.user?.id;
  const channel = body?.channel?.id || body?.container?.channel_id;
  const ts = body?.message?.ts || body?.container?.message_ts;
  if (!entry) {
    // A card that was retired for a newer one says so; it was not "handled" by anyone.
    const replaced = replacedCardNotice(record);
    try {
      await client.chat.update({ channel, ts, text: replaced ? "Replaced by a newer card" : "Approval handled", blocks: [{ type: "section", text: { type: "mrkdwn", text: replaced ? `↪️ _${replaced}_` : durable ? "✅ _This durable approval was already handled and cannot be used twice._" : "⏱ _This approval expired or was already handled._" } }] });
    } catch {
      /* message gone */
    }
    return;
  }
  // The binding rule is the engine's (approvalClickMatchesCard, shared with the other chat systems'
  // path); this handler supplies the click's own conversation and message and the refusal.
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
