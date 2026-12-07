// The context figure `/context` reports: the latest request's input against the harness-reported
// window (the same figure as a reply's footer, never a run's summed input), per session — a chat
// conversation plus the thread or session key its turns run under. Held in memory, so a restart
// forgets it on every chat system alike, and bounded so a busy gateway cannot grow it without limit.
import { contextUsageFor } from "./model-info.js";

const CONTEXT_LIMIT = 2_000;
export type SessionContext = { input: number; window: number | null; percent: number | null; model: string };
const contexts = new Map<string, SessionContext>();
const keyOf = (conversationId: string, sessionKey: string): string => JSON.stringify([conversationId, sessionKey]);

export function recordSessionContext(conversationId: string, sessionKey: string, result: Record<string, unknown> | null | undefined): void {
  if (!conversationId || !sessionKey || !result) return;
  const usage = contextUsageFor(result) as { tokens: number | null; window: number | null; percent: number | null };
  if (!usage.tokens) return;
  const key = keyOf(conversationId, sessionKey);
  contexts.delete(key);
  contexts.set(key, { input: usage.tokens, window: usage.window || null, percent: usage.percent ?? null, model: String(result.model || "") });
  while (contexts.size > CONTEXT_LIMIT) contexts.delete(contexts.keys().next().value as string);
}

export function forgetSessionContext(conversationId: string, sessionKey: string): void {
  contexts.delete(keyOf(conversationId, sessionKey));
}

export function readSessionContext(conversationId: string, sessionKey: string): SessionContext | null {
  return contexts.get(keyOf(conversationId, sessionKey)) || null;
}
