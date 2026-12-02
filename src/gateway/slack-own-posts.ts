// Which Slack messages did THIS gateway post?
//
// Almost every post the bot makes comes back from Slack with `user` set to the bot's own user id,
// and that is what the gateway compares everywhere. A request posted under a person's name and
// picture (chat.postMessage with a custom `username`) is the exception: Slack returns it as a
// `bot_message` carrying the app's bot id and NO `user` field at all. Read by the user id alone,
// the gateway's own post looks like another app's.
//
// The bot id (`B…`) is assigned by Slack from the token that posted, so another app cannot claim
// it. It is learned from `auth.test` when the workspace connects and kept per bot user id, so the
// callers that already hold the bot's user id need nothing new.
const BOT_USER_ID = /^[UW][A-Z0-9]{2,30}$/;
const BOT_ID = /^B[A-Z0-9]{2,30}$/;

export type SlackAuthoredMessage = { user?: unknown; bot_id?: unknown } | null | undefined;
export type SlackBotAuth = { ok?: boolean; user_id?: unknown; bot_id?: unknown } | null | undefined;
export type SlackThreadMessage = { user?: unknown; bot_id?: unknown; bot_profile?: { id?: unknown; user_id?: unknown } | null } | null | undefined;

const botIds = new Map<string, string>(); // the bot's user id (U…) → its bot id (B…)

/** Keep what `auth.test` said about this gateway's bot. Anything malformed is ignored. */
export function rememberSlackBot(auth: SlackBotAuth): void {
  if (!auth || auth.ok === false) return;
  const userId = String(auth.user_id || ""), botId = String(auth.bot_id || "");
  if (BOT_USER_ID.test(userId) && BOT_ID.test(botId)) botIds.set(userId, botId);
}

/** The bot id Slack stamps on this bot's posts; "" until the workspace has connected. */
export function slackBotIdOf(botUserId: unknown): string {
  return botIds.get(String(botUserId || "")) || "";
}

/**
 * The bot id this bot's OWN replies carry in a page of messages Slack returned, so a reader that
 * holds a whole thread does not depend on this process having seen `auth.test`. Slack sets a
 * message's `user` from the token that posted it, so a message whose `user` is the bot's user id is
 * the bot's, and its `bot_id` is the id Slack stamps on this bot's posts. A message whose
 * `bot_profile` names another bot, or a page that shows two different ids, teaches nothing: "".
 */
export function slackBotIdInMessages(messages: readonly SlackThreadMessage[] | null | undefined, botUserId: unknown): string {
  const bot = String(botUserId || "");
  if (!BOT_USER_ID.test(bot) || !Array.isArray(messages)) return "";
  let found = "";
  for (const message of messages) {
    if (!message || message.user !== bot) continue;
    const id = String(message.bot_id || "");
    if (!BOT_ID.test(id)) continue;
    const profile = message.bot_profile;
    if (profile && (profile.id !== id || profile.user_id !== bot)) continue;
    if (found && found !== id) return "";
    found = id;
  }
  return found;
}

/**
 * Did the bot with this user id post the message? A message that names a user is decided by that
 * user alone. One without a user is the bot's only when it carries the bot's own bot id: the one
 * `auth.test` reported, or else the one the caller read off the bot's own replies in the same thread
 * (`slackBotIdInMessages`). With no known bot id it is never the bot's (another app's bot message
 * has no user either).
 */
export function isOwnSlackPost(message: SlackAuthoredMessage, botUserId: unknown, threadBotId: unknown = ""): boolean {
  const bot = String(botUserId || "");
  if (!message || !bot) return false;
  if (message.user) return message.user === bot;
  const seen = String(threadBotId || "");
  const botId = botIds.get(bot) || (BOT_ID.test(seen) ? seen : "");
  return Boolean(botId) && message.bot_id === botId;
}
