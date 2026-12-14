// How a Slack message's sender is named when it is not a person the reader can look up: another
// app's bot message carries no `user`, so it is called by the username it posted under, else "bot".
// One rule for every reader that names senders (conversation_history in read.js, and a person's
// thread read in conversation-surface.ts), so the two never disagree about the same message.
export type SlackSender = { user?: unknown; username?: unknown } | null | undefined;

/** The name of a message's sender: the person's name through `nameOf`, else the app's username. */
export function slackSenderName(message: SlackSender, nameOf: (userId: string) => string = (id) => id): string {
  if (message?.user) return nameOf(String(message.user));
  return String(message?.username || "") || "bot";
}
