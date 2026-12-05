import { getChannelEntry, getChannelMeta, isAdmin, isApproved } from "../config/store.js";
import { isAuthorized } from "./modes.js";
import { platformOr, platformSupports } from "../platforms/registry.js";
import { listConversationMemberIds } from "../slack/members.js";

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
