// The one sentence a thread gets when the harness about to answer it cannot open some of the
// conversation's selected connections.
//
// A conversation holds ONE list of selected catalog connections (config/connection-list.ts); each
// engine adapter reports which of them it cannot open and why (./connection-availability.ts). The
// person is told once per thread, through postNotice, in neutral words and by NAME only — never a
// URL, a token or a definition — and told again only when the set changes: a failover or a harness
// switch to a harness that opens a different set. Nothing is posted when everything opens, and a
// thread that moves to a harness that opens everything is remembered as told nothing, so a move
// back says it again. The same facts are on /status (connectionStatusLine).
//
// Imports no chat system: the post goes through the conversation's live connector
// (platforms/notify.js), and a session key with no native thread (a schedule's, an API job's)
// gets no notice rather than a top-level post.
import { asConnector, deliveryTargetFor, postNotice } from "../platforms/notify.js";
import { engineDisplayName } from "../engines/registry.js";
import { describeUnavailable } from "./connection-availability.ts";
import type { UnavailableConnection } from "./connection-availability.ts";
import { readConnectionNoticeState, writeConnectionNoticeState } from "./connection-notice-store.ts";

type Connector = { threadFor?: (threadKey: string) => string | null };
export interface ConnectionNoticeDeps {
  read?: (slug: string, threadKey: string) => string | null;
  write?: (slug: string, threadKey: string, signature: string) => void;
  /** Posts the text into the thread; resolves true when it was posted. */
  post?: (input: { conversationId: string; threadKey: string; text: string }) => Promise<boolean>;
}

/** What identifies the set told about: its keys, sorted. "" for nothing unavailable. */
export function unavailableSignature(items: readonly UnavailableConnection[]): string {
  return [...new Set(items.map((item) => item.key || item.name))].sort().join("\n");
}

/** The notice for `engine` and the connections it cannot open. Names and category reasons only. */
export function connectionNoticeText(engine: string, items: readonly UnavailableConnection[]): string {
  const harness = (engineDisplayName as (engine: string) => string)(engine);
  const one = items.length === 1;
  return `ℹ️ ${harness} can't open ${one ? "one of this conversation's selected connections" : `${items.length} of this conversation's selected connections`} in this thread: ${describeUnavailable(items)}. ${one ? "It stays selected" : "They stay selected"} and ${one ? "is" : "are"} used again by a harness that can open ${one ? "it" : "them"}; everything else works as usual.`;
}

async function postIntoThread({ conversationId, threadKey, text }: { conversationId: string; threadKey: string; text: string }): Promise<boolean> {
  const target = (deliveryTargetFor as (client: unknown, conversationId: string) => unknown)(null, conversationId);
  const connector = (asConnector as (target: unknown) => Connector | null)(target);
  if (!connector) return false;
  const native = connector.threadFor?.(threadKey) || "";
  if (!native) return false;
  return Boolean(await (postNotice as (target: unknown, options: Record<string, unknown>) => Promise<unknown>)(target, { conversationId, threadKey: native, text, ownPost: false }));
}

/**
 * Tell the thread, when its set of unopenable connections differs from what it was last told.
 * Returns true when a notice was posted. Never throws: a notice must not be what fails a turn.
 */
export async function noticeUnavailableConnections({ slug, conversationId, threadKey, engine, unavailable }: {
  slug: string; conversationId: string; threadKey: string; engine: string; unavailable: readonly UnavailableConnection[] | null | undefined;
}, deps: ConnectionNoticeDeps = {}): Promise<boolean> {
  try {
    if (!slug || !threadKey || !conversationId) return false;
    const items = Array.isArray(unavailable) ? unavailable : [];
    const read = deps.read || readConnectionNoticeState;
    const write = deps.write || writeConnectionNoticeState;
    const signature = unavailableSignature(items);
    const told = read(slug, threadKey);
    if (told === signature || (told === null && !signature)) return false;
    if (!signature) { write(slug, threadKey, ""); return false; }
    const posted = await (deps.post || postIntoThread)({ conversationId, threadKey, text: connectionNoticeText(engine, items) });
    // Remembered only once said: a thread whose connector was down hears it on its next turn.
    if (posted) write(slug, threadKey, signature);
    return posted;
  } catch (error) {
    console.warn(`[gateway] could not post the connections notice: ${(error as Error)?.message || error}`);
    return false;
  }
}
