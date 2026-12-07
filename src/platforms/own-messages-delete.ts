// `/delete` where the chat system lets an app remove only its OWN messages (`threadDelete: "own"`:
// Microsoft Teams and Google Chat): the messages the gateway recorded posting in that one session
// (src/gateway/own-messages-store.ts), removed through the live connector's `remove`, newest
// first. What it cannot see: anything the gateway did not record there (a person's message, a
// message posted before the record began, a notice posted outside a turn), which stays. A message
// already gone counts as neither removed nor left; a refusal for one message does not stop the
// rest and is counted as left. The decision is the registry's (src/gateway/delete-command.ts).
import { forgetOwnMessage, ownMessagesOf } from "../gateway/own-messages-store.ts";
import { parseConversationId } from "./ids.js";

type Remover = { remove?: (args: { conversationId: string; messageId: string }) => Promise<unknown> };
export type ThreadDeletion = { deleted: number; left: number; threadGone: boolean };

const alreadyGone = (error: unknown): boolean => {
  const failure = error as { status?: number; statusCode?: number } | null;
  return failure?.status === 404 || failure?.statusCode === 404;
};

export async function deleteOwnSessionMessages({ conversationId, sessionKey, connection }: { conversationId: string; sessionKey: string; connection: unknown }): Promise<ThreadDeletion> {
  const connector = connection as Remover | null;
  if (typeof connector?.remove !== "function") throw new Error("this connection cannot remove messages right now");
  const native = String(parseConversationId(conversationId).id || "");
  let deleted = 0, left = 0;
  for (const messageId of ownMessagesOf(conversationId, sessionKey)) {
    try {
      await connector.remove({ conversationId: native, messageId });
      deleted += 1;
      forgetOwnMessage(conversationId, messageId);
    } catch (error) {
      if (alreadyGone(error)) forgetOwnMessage(conversationId, messageId);
      else left += 1;
    }
  }
  // The thread's root is a person's message or the conversation itself: it is never removed here.
  return { deleted, left, threadGone: false };
}
