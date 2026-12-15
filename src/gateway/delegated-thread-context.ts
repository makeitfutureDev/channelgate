// The earlier messages of a thread, for a delegated request (a voice call's task, a request sent
// from a person's direct message) whose turn starts a session that has not seen them.
//
// A message typed in a thread gets them from its own chat system's intake: the first turn the
// thread ever has replays its earlier messages, and a turn whose session is replaced (another
// lane for this author, a harness switch, a healed session) is handed a lazy fetcher the run core
// calls (`getFallbackContext`). A delegated request reaches the run core through the conversation
// service instead (./conversations.ts), so it gets the same two things here: the eager excerpt
// when the thread has never had a session, otherwise the lazy fetcher. Without them a request
// into another person's thread, or into a thread only people wrote in, starts blind.
//
// The messages are read by the conversation service as the ACTING account, through the target
// chat system's own conversation surface (`readThread`), right after that account's access was
// asked again, so the excerpt is what that person may read there and nothing wider. No delegated
// request runs in a `/sudo` thread (./delegated-sudo.ts), so none of one is ever read here.
//
// Best effort, always: a read that fails, is refused or is slow leaves the turn as it was.
// Replayed text is untrusted and framed by the one shared formatter (formatThreadExcerpt).
import { formatThreadExcerpt as formatExcerpt, HYDRATION_MAX_MESSAGES, HYDRATION_TIMEOUT_MS } from "../platforms/thread-hydration.js";
import { handoffAfterClear } from "./session-handoff.ts";
import { hasThreadSession } from "./sessions.js";
import { getThreadClean } from "./thread-engine.js";

/** Read a few more than are shown: the request and anything after it are cut. */
export const DELEGATED_CONTEXT_FETCH = HYDRATION_MAX_MESSAGES + 10;

/** One earlier message, its sender already named. `id` and `at` are where the request is cut.
 *  `files` are the names of its files, where the chat system's reader gives them. */
export type DelegatedContextRow = { id?: string; at?: number; sender: string; text: string; files?: string[] };

/** Where the request sits in the thread: its own message id when known, else when it was posted. */
export type RequestCut = { messageId?: string; atMs?: number };

/** `text` goes ahead of the request now; `fallback` is handed to the run core for a session it replaces. */
export type DelegatedContext = { text: string; fallback: ((afterMs?: number) => Promise<string>) | null };

export const NO_DELEGATED_CONTEXT: DelegatedContext = Object.freeze({ text: "", fallback: null });

// The shared formatter's JSDoc defaults type its trigger ids as an empty list; this is its shape.
type ExcerptOptions = { label?: string; noun?: string; triggerIds?: string[]; triggerTime?: string; source?: string; afterMs?: number };
const formatThreadExcerpt = formatExcerpt as (rows: unknown[], options: ExcerptOptions) => string;

/** The framed excerpt of the rows before the request, or "" when nothing earlier remains. */
export function delegatedExcerpt(rows: DelegatedContextRow[], { label, cut, afterMs = 0 }: { label: string; cut: RequestCut; afterMs?: number }): string {
  const atMs = Number(cut.atMs);
  return formatThreadExcerpt(rows.map((row) => ({
    id: String(row.id || ""),
    createTime: Number.isFinite(row.at) ? new Date(Number(row.at)).toISOString() : "",
    sender: row.sender,
    text: row.text,
    // Named by the shared formatter, as every chat system's replay names them.
    attachments: (Array.isArray(row.files) ? row.files : []).map((name) => ({ name })),
  })), {
    label, noun: "thread", afterMs,
    triggerIds: cut.messageId ? [String(cut.messageId)] : [],
    triggerTime: Number.isFinite(atMs) && atMs > 0 ? new Date(atMs).toISOString() : "",
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`timed out after ${ms} ms`), { code: "ETIMEDOUT" })), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const logged = new Set<string>();

export type DelegatedContextOptions = {
  slug: string; threadKey: string; label: string; cut: RequestCut;
  /** The thread's recent messages, oldest first, as the acting account reads them. */
  read: () => Promise<DelegatedContextRow[]>;
  hasSession?: (slug: string, threadKey: string) => Promise<boolean> | boolean;
  isClean?: (slug: string, threadKey: string) => Promise<unknown> | unknown;
  timeoutMs?: number;
  log?: Pick<Console, "warn">;
};

/**
 * The context of one delegated turn, decided as the thread's own intake decides it for a typed
 * message: a `/clean` session replays nothing; a thread that has never had a session gets the
 * excerpt now (and no fetcher, so it never arrives twice); any other thread gets only the lazy
 * fetcher, which the run core calls when it does not resume this thread's session.
 */
export async function delegatedThreadContext({ slug, threadKey, label, cut, read, hasSession = hasThreadSession, isClean = getThreadClean,
  timeoutMs = HYDRATION_TIMEOUT_MS, log = console }: DelegatedContextOptions): Promise<DelegatedContext> {
  if (!slug || !threadKey) return NO_DELEGATED_CONTEXT;
  if (await Promise.resolve(isClean(slug, threadKey)).catch(() => false)) return NO_DELEGATED_CONTEXT;
  const excerpt = async (afterMs = 0) => {
    try {
      return delegatedExcerpt(await withTimeout(read(), timeoutMs), { label, cut, afterMs: Math.max(afterMs, handoffAfterClear(slug, threadKey)) });
    } catch (error: any) {
      const reason = error?.code === "ETIMEDOUT" ? "timeout" : "error";
      const key = `${label}:${reason}`;
      if (!logged.has(key)) {
        if (logged.size > 100) logged.clear();
        logged.add(key);
        log?.warn?.(`[gateway] earlier thread messages for a delegated request skipped on ${label} (${reason}): ${String(error?.message || error).replace(/\s+/g, " ").slice(0, 300)} — the turn runs without them; further ${reason} skips are not logged`);
      }
      return "";
    }
  };
  if (await Promise.resolve(hasSession(slug, threadKey)).catch(() => true)) return { text: "", fallback: excerpt };
  const text = await excerpt();
  return { text, fallback: text ? null : excerpt };
}
