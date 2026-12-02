// A message the gateway posts FOR a person — a voice-call, direct-message or Activity request — is
// shown under that person's Slack name and picture (`chat:write.customize`) and marked with message
// metadata, so every reader of the thread can attribute it to them instead of to the agent.
// Light on purpose: the connector (src/platforms/slack.js) and the thread readers both import it.
import { isOwnSlackPost } from "../gateway/slack-own-posts.ts";

// The metadata event that marks a message the gateway posted for a person.
export const PERSON_REQUEST_EVENT = "channelgate_person_request";

const USER_ID = /^[UW][A-Z0-9]{2,30}$/;

type PersonaInput = { username?: string; iconUrl?: string; userId?: string };
type SlackMessage = { user?: string; bot_id?: string; metadata?: { event_type?: string; event_payload?: { user_id?: unknown } } } | null | undefined;

/** chat.postMessage fields that show a request under a person's name and picture; null without a name. */
export function slackPersonaPayload({ username = "", iconUrl = "", userId = "" }: PersonaInput = {}) {
  const name = String(username || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) return null;
  return {
    username: name,
    ...(/^https:\/\//.test(String(iconUrl || "")) ? { icon_url: String(iconUrl) } : {}),
    ...(USER_ID.test(String(userId || "")) ? { metadata: { event_type: PERSON_REQUEST_EVENT, event_payload: { user_id: String(userId) } } } : {}),
  };
}

/** The person a message the gateway posted on their behalf belongs to; "" for any other message,
 *  including another app's message that imitates the marker. Slack returns such a post WITHOUT a
 *  `user` field (a custom username makes it a `bot_message`), so "the gateway posted it" is asked
 *  of `isOwnSlackPost`, never of the user id alone; without a known bot nothing is attributed.
 *  `threadBotId` is the bot id read off the bot's own replies in the same page
 *  (`slackBotIdInMessages`), for a reader that has not seen `auth.test`. */
export function slackPersonRequestAuthor(message: SlackMessage, botUserId = "", threadBotId = ""): string {
  if (!message?.bot_id || !isOwnSlackPost(message, botUserId, threadBotId)) return "";
  if (message.metadata?.event_type !== PERSON_REQUEST_EVENT) return "";
  const id = String(message.metadata?.event_payload?.user_id || "");
  return USER_ID.test(id) ? id : "";
}
