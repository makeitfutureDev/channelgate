// Which conversations a person is shown as "conversations I work in": Slack App Home's Channels
// tab and the `/home` command of the other chat systems (src/gateway/chat-home.ts) apply the SAME
// two rules, so they live here once.
//
// 1. Authorization decides who may USE a conversation: `isAuthorized()` on its stored access
//    policy, its named members included. Direct messages are never listed — the person's own DM with
//    the bot needs no introduction.
// 2. A conversation's NAME is itself confidential wherever the chat system shows it only to its
//    members (a private Slack channel, a group chat, a Teams channel, a Google Chat space). Each
//    caller hands in its own membership proof; a proof that fails or throws hides the entry —
//    an unverifiable name is never shown. The pass stops once `limit` entries are visible, and
//    at most `maxChecks` proofs are run, so one open never pages every roster a large gateway has.
import { isAuthorized } from "./modes.js";

export const HOME_CONVERSATION_LIST_MAX = 25;

export type HomeConversation = { channelId: string; name?: string; type?: string; isDM?: boolean; meta?: Record<string, unknown> | null; [field: string]: unknown };

/** Rule 1: the non-DM conversations this person may use, in the order given. */
export function usableConversations<T extends HomeConversation>(channels: readonly T[], userId: string, { isAdminUser = false, isApprovedUser = false }: { isAdminUser?: boolean; isApprovedUser?: boolean } = {}): T[] {
  return channels.filter((c) => !c.isDM && c.type !== "im"
    && (isAuthorized as (meta: unknown, userId: string, isDM: boolean, opts: Record<string, boolean>) => boolean)(c.meta || {}, userId, false, { isAdminUser, isApprovedUser }));
}

/** Rule 2: the first `limit` of `candidates` whose names this person may see. `incomplete` is set
 *  when the check budget ran out before the list was settled. */
export async function visibleConversations<T>(candidates: readonly T[], mayShow: (candidate: T) => boolean | Promise<boolean>,
  { limit = Infinity, maxChecks = Infinity }: { limit?: number; maxChecks?: number } = {}): Promise<{ visible: T[]; incomplete: boolean }> {
  const visible: T[] = [];
  let checks = 0;
  for (const candidate of candidates) {
    if (visible.length >= limit) break;
    if (checks >= maxChecks) return { visible, incomplete: true };
    checks += 1;
    let shown = false;
    try { shown = (await mayShow(candidate)) === true; } catch { shown = false; }
    if (shown) visible.push(candidate);
  }
  return { visible, incomplete: false };
}
