// Who set a stored environment secret or variable (`setBy`, config/channel-env.js), in ONE shape.
//
// Writers store the bare actor: a chat user id (`U0123ABCD`) or a plain label such as "admin UI".
// Older Slack form writes stored a ready-made mention (`<@U0123ABCD>`) instead, and those rows stay
// on disk until they are next written — so every reader goes through setterId() first, and a
// surface that wants a Slack mention builds it here, exactly once, from the bare id.

const WRAPPED_MENTION = /^<@([^<>|\s]+)(?:\|[^<>]*)?>$/;
// A Slack user id (U…, or W… on Enterprise Grid). Anything else — a label, a Teams or Google Chat
// id — renders as plain text, never as a mention it cannot be.
const SLACK_USER_ID = /^[UW][A-Z0-9_]+$/;

// The bare actor: `<@U1>` (or `<@U1|name>`) → `U1`; anything else trimmed as is.
export function setterId(value: unknown): string {
  const text = String(value ?? "").trim();
  return WRAPPED_MENTION.exec(text)?.[1] ?? text;
}

// The actor for chat text: exactly one Slack mention for a Slack user id, else the plain label with
// no angle brackets (a stored label must never become a Slack control sequence). "" when unset.
export function setterMention(value: unknown): string {
  const id = setterId(value);
  if (!id) return "";
  return SLACK_USER_ID.test(id) ? `<@${id}>` : id.replace(/[<>]/g, "");
}
