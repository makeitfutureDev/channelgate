import { getChannelEntry, getChannelMeta, getUser, isAdmin, isApproved } from "../config/store.js";
import { isAuthorized } from "./modes.js";
import { platformOr, platformSupports } from "../platforms/registry.js";
import { listConversationMemberIds } from "../slack/members.js";
import { logEvent } from "../util/logger.js";
import { questionPersonName } from "./question-form.ts";

// Rechecked on opening, saving, submitting, queue promotion and restart recovery. A verified
// interaction proves who clicked, but an old card does not prove current conversation access.
// The same rule on every chat system: the conversation still exists, it can show a question form,
// the gateway still admits the requester, and the requester is a member of it right now — read
// from the chat system's own roster (the adapter's `workspaceAccess`, or Slack's member list).
export async function assertQuestionAccess(record, client, { timeoutMs = 0 } = {}) {
  if (timeoutMs > 0) {
    let timer;
    try {
      return await Promise.race([
        assertQuestionAccess(record, client),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Access verification took too long. Please try again.")), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  const entry = await getChannelEntry(record.channelId);
  if (!entry || entry.slug !== record.slug || !record.authorId) throw new Error("This question's conversation is no longer available.");
  const meta = await getChannelMeta(record.slug);
  if (!platformSupports(meta?.platform, "questionForms")) throw new Error("Question forms are not supported on this surface.");
  const [admin, approved] = await Promise.all([isAdmin(record.authorId), isApproved(record.authorId)]);
  if (!isAuthorized(meta, record.authorId, Boolean(entry.isDM), { isAdminUser: admin, isApprovedUser: approved })) throw new Error("You no longer have access to answer questions in this conversation.");
  const adapter = platformOr(meta?.platform);
  if (typeof adapter.workspaceAccess === "function") {
    try { await adapter.workspaceAccess({ channelId: record.channelId, ownerId: record.authorId, slug: record.slug }, client ? { connector: client } : undefined); }
    catch (error) {
      // A roster that could not be read is not a "no", but it is not a "yes" either.
      throw new Error(error?.code === "access_refused" ? "Only current conversation members can answer these questions."
        : "Conversation membership could not be confirmed right now. Try again in a moment.");
    }
    return meta;
  }
  const members = await listConversationMemberIds(client, record.channelId);
  if (!members.includes(record.authorId)) throw new Error("Only current conversation members can answer these questions.");
  return meta;
}

// Who may answer a form, on every chat system: the person it was asked of, or an organization
// admin answering on their behalf. A click or a submitted view proves who acted; this decides
// whether that person may, from their CURRENT role — never from what a card carries.
export const QUESTION_RESPONDER_TEXT = "Only the person who requested these questions or an organization admin can answer them.";

export async function mayAnswerQuestion(record, responderId) {
  return Boolean(record?.authorId && responderId) && (record.authorId === responderId || await isAdmin(responderId));
}

// Who settled a form for somebody else, as the record keeps it: saved with the outcome, so the
// settled card and the requester's turn both say who answered for whom, on every chat system.
// Empty when the requester acted themselves.
export async function questionBehalfFacts(record, responderId) {
  if (!responderId || responderId === record.authorId) return {};
  const [requester, responder] = await Promise.all([record.authorId, responderId].map((id) => getUser(id).catch(() => null)));
  return { answeredBy: responderId, answeredByName: questionPersonName(responder?.name, "an organization admin"),
    requesterName: questionPersonName(requester?.name, "the requester") };
}

// An admin can operate another member's form, but cannot reuse a stale card or modal after leaving
// the conversation or losing rank: the admin passes the same conversation check as the requester
// (the gateway admits them under the conversation's access policy, and they are a member of it
// right now). The requester must also remain eligible, because the answers continue as THEIR turn.
export async function assertQuestionResponderAccess(record, responderId, client, { timeoutMs = 0 } = {}) {
  await Promise.all([
    assertQuestionAccess(record, client, { timeoutMs }),
    ...(responderId !== record.authorId ? [assertQuestionAccess({ ...record, authorId: responderId }, client, { timeoutMs })] : []),
  ]);
  if (responderId !== record.authorId && !await isAdmin(responderId)) throw new Error(QUESTION_RESPONDER_TEXT);
}

// Every step an admin takes on someone else's form is recorded; the requester's own are not.
export function auditQuestionAdminAction(record, responderId, action, extra = {}) {
  if (responderId === record.authorId) return;
  return logEvent("question_admin_action", { channel: record.channelId, slug: record.slug,
    author: responderId, requesterId: record.authorId, questionId: record.id, action, ...extra });
}
