// The context figure `/context` reports: the latest request's input against the harness-reported
// window (the same figure as a reply's footer, never a run's summed input), per session — a chat
// conversation plus the thread or session key its turns run under. Held in memory, so a restart
// forgets it on every chat system alike, and bounded so a busy gateway cannot grow it without limit.
import { contextUsageFor } from "./model-info.js";
const CONTEXT_LIMIT = 2_000;
const contexts = new Map();
const keyOf = (conversationId, sessionKey) => JSON.stringify([conversationId, sessionKey]);
export function recordSessionContext(conversationId, sessionKey, result) {
  if (!conversationId || !sessionKey || !result)
    return;
  const usage = contextUsageFor(result);
  if (!usage.tokens)
    return;
  const key = keyOf(conversationId, sessionKey);
  contexts.delete(key);
  contexts.set(key, { input: usage.tokens, window: usage.window || null, percent: usage.percent ?? null, model: String(result.model || "") });
  while (contexts.size > CONTEXT_LIMIT)
    contexts.delete(contexts.keys().next().value);
}
export function forgetSessionContext(conversationId, sessionKey) {
  contexts.delete(keyOf(conversationId, sessionKey));
}
export function readSessionContext(conversationId, sessionKey) {
  return contexts.get(keyOf(conversationId, sessionKey)) || null;
}
