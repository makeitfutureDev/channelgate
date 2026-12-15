import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionAudience } from "../runtimes/container/audience.ts";

export function audienceForTurn({ isDM, sudo, ownerId, privateAccess = false }: {
  isDM: boolean; sudo: boolean; ownerId: string; privateAccess?: boolean;
}): SessionAudience | undefined {
  if (isDM || sudo) return undefined;
  if (!privateAccess) return { kind: "project" };
  if (!ownerId?.trim()) throw new Error("Personal access requires an authenticated author.");
  return { kind: "private", ownerId };
}

class PrivateSessionKey {
  readonly thread: string;
  readonly audience: string;
  constructor(thread: string, audience: string) {
    this.thread = thread;
    this.audience = audience;
  }
}

export function audienceSessionKey(thread: string, audience: SessionAudience | undefined, isAdminAuthor: boolean) {
  return audience?.kind === "private"
    ? new PrivateSessionKey(thread, JSON.stringify([audience.ownerId, isAdminAuthor]))
    : thread;
}

// Keep chat keys literal for admission, scheduling and tool authorization. Only native session
// storage consults this binding, including an attempt's fallback and engine-issued ID writes.
type Binding = { slug: string; thread: string; key?: PrivateSessionKey };
const binding = new AsyncLocalStorage<Binding>();
export function withSessionBinding<T>(action: () => T): T {
  return binding.run({ slug: "", thread: "" }, action);
}
export function selectSessionBinding(slug: string, thread: string, audience: SessionAudience | undefined, isAdminAuthor: boolean) {
  const turn = binding.getStore();
  if (!turn) return;
  const key = audienceSessionKey(thread, audience, isAdminAuthor);
  Object.assign(turn, { slug, thread, key: key instanceof PrivateSessionKey ? key : undefined });
}
export function privateSessionKey(slug: string, thread: string | PrivateSessionKey): PrivateSessionKey | null {
  if (thread instanceof PrivateSessionKey) return thread;
  const turn = binding.getStore();
  if (!turn?.key || turn.slug !== slug) return null;
  if (thread === turn.thread) return turn.key;
  const suffix = thread.slice(turn.thread.length);
  if (thread.startsWith(turn.thread) && /^::[a-z0-9_-]+-fallback$/.test(suffix)) {
    return new PrivateSessionKey(thread, turn.key.audience);
  }
  return null;
}
export function logicalSessionThread(key: string | PrivateSessionKey): string {
  return key instanceof PrivateSessionKey ? key.thread : key;
}

// Native forks are an import of the entire parent transcript. Re-check the saved namespace
// when the engine starts, including for a durably queued fork. The caller can replay the
// visible source thread when the parent is legacy, unknown or belongs to a different audience.
export function mayForkNativeAudience(rows: ReadonlyArray<{ runtime: unknown }>, targetAudience: string): boolean {
  const namespaces = rows.map(row => {
    try { return String(JSON.parse(String(row.runtime))?.audience || ""); }
    catch { return ""; }
  });
  return targetAudience
    ? namespaces.length > 0 && namespaces.every(ns => ns === targetAudience)
    : namespaces.every(ns => !ns);
}
