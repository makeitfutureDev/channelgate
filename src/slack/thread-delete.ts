// Slack's half of `/delete` (the decision is src/gateway/delete-command.ts): remove every message
// in ONE thread. Hard-scoped — channelId/threadTs come from the triggering event, never from
// command text, so it cannot touch any other conversation. The bot token can only delete the bot's
// OWN messages (a hard Slack API rule); when an admin USER token (`userToken`, xoxp — Settings →
// Slack credentials) is configured, non-bot messages are attempted with THAT token instead — a
// workspace admin's chat.delete can remove other people's messages where workspace preferences
// allow it. Without a userToken, non-bot posts are tallied as `left` without attempting the doomed
// API call; with one, Slack's refusals (cant_delete_message, compliance locks) are tallied the same
// way. Replies are deleted before the parent so the thread stays rooted while it empties; a
// `message_not_found` (raced a manual delete) counts as already gone, not as a failure.
// Moved out of src/slack/message-pipeline.js, which re-exports it.

export type SlackThreadMessage = { ts?: string; user?: string; bot_id?: string };
export type SlackDeleteClient = {
  conversations: { replies: (args: { channel: string; ts: string; limit: number; cursor?: string }) => Promise<{ messages?: SlackThreadMessage[]; response_metadata?: { next_cursor?: string } }> };
  chat: { delete: (args: { channel: string; ts: string; token?: string }) => Promise<unknown> };
};
export type SlackThreadDeletion = { deleted: number; left: number; total: number; parentDeleted: boolean; usedUserToken: boolean };

export async function deleteThreadMessages(client: SlackDeleteClient, { channelId, threadTs, botUserId, userToken = "" }:
  { channelId: string; threadTs: string; botUserId: string; userToken?: string }): Promise<SlackThreadDeletion> {
  const msgs: SlackThreadMessage[] = [];
  let cursor: string | undefined;
  do {
    const r = await client.conversations.replies({ channel: channelId, ts: threadTs, limit: 200, cursor });
    for (const m of r.messages ?? []) if (m.ts) msgs.push(m);
    cursor = r.response_metadata?.next_cursor || "";
  } while (cursor);

  const parent = msgs.find((m) => m.ts === threadTs);
  const ordered = [...msgs.filter((m) => m.ts !== threadTs), ...(parent ? [parent] : [])];
  let deleted = 0;
  let left = 0;
  let parentDeleted = false;
  for (const m of ordered) {
    const ours = m.user === botUserId || m.bot_id;
    if (!ours && !userToken) {
      left++;
      continue;
    }
    try {
      // Per-call token override: bot token (implicit) for the bot's posts, admin user token for
      // everyone else's — the WebClient sends `token` in the body over the client's default.
      await client.chat.delete({ channel: channelId, ts: String(m.ts), ...(ours ? {} : { token: userToken }) });
      deleted++;
      if (m.ts === threadTs) parentDeleted = true;
    } catch (err) {
      if ((err as { data?: { error?: string } })?.data?.error !== "message_not_found") left++;
    }
  }
  return { deleted, left, total: ordered.length, parentDeleted, usedUserToken: Boolean(userToken) };
}
