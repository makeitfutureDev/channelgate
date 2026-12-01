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
 * Did the bot with this user id post the message? A message that names a user is decided by that
 * user alone. One without a user is the bot's only when it carries the bot's own bot id; with no
 * known bot id it is never the bot's (another app's bot message has no user either).
 */
export function isOwnSlackPost(message: SlackAuthoredMessage, botUserId: unknown): boolean {
  const bot = String(botUserId || "");
  if (!message || !bot) return false;
  if (message.user) return message.user === bot;
  const botId = botIds.get(bot);
  return Boolean(botId) && message.bot_id === botId;
}
