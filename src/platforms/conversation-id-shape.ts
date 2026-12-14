// The shape of a conversation id the gateway issues, on every chat system (./ids.js): a bare id
// ("C0123", a group conversation's name with a dot) is the reserved Slack namespace, and every
// other chat system's id carries its lowercase prefix ("teams:19:…@thread.tacv2",
// "gchat:spaces/AAA"). A shape check is not a lookup: a caller still resolves the id to a stored
// conversation record before acting on it.
//
// Dependency-free and erasable TypeScript only: the operator VPN helper copies this file into its
// installed bundle (src/gateway/vpn-service.js VPN_HELPER_CLOSURE) and runs it with plain Node.

/** The longest conversation id anything accepts. */
export const CONVERSATION_ID_MAX = 400;

const SHAPE = /^(?:[a-z0-9]+:[A-Za-z0-9._:@/-]+|[A-Za-z0-9._-]+)$/;

/** Whether a value is a bounded string of the conversation id shape (never "." or ".."). */
export function isConversationIdShape(value: unknown): value is string {
  return typeof value === "string" && value.length <= CONVERSATION_ID_MAX && SHAPE.test(value) && !/^\.+$/.test(value);
}
