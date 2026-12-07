// `/delete`: an organization admin removes this thread's messages. Irreversible, so approved users
// and conversation managers do not get it (the registry's `may: "admin"`, read from the gateway's
// own user records by the intake that admitted the message). Declared once in the command registry
// (commands.ts) and the same decision on every chat system: a message outside any thread is
// refused, a thread with work in it is refused until it is stopped, and the thread is the one
// the triggering message belongs to — never one named in the command text, which is ignored.
//
// The deletion itself is the chat system's (its `deleteThreadMessages` service and the
// `threadDelete` capability, src/platforms/contract.js): Slack removes the bot's messages and,
// with the admin user token, everyone's; Microsoft Teams and Google Chat let an app remove only
// its own messages, so there only the bot's messages the gateway recorded in that session go (an
// owner-approved limit) and the answer says so every time.
//
// The session is reset (its engine session dropped, the stopped request forgotten, a warm process
// retired, the context figure forgotten) when the thread's root is gone, and always where only the
// bot's own messages can be removed: what people wrote stays, so the agent starts fresh instead.
import { abortPooled } from "../engines/session-pool.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel, platformService, platformSupports } from "../platforms/registry.js";
import { logEvent } from "../util/logger.js";
import type { CommandContext, CommandEmit, SessionLane } from "./commands.ts";
import { forgetSessionContext } from "./session-context.ts";
import { clearSession } from "./sessions.js";
import { forgetStoppedTurn } from "./stopped-turn-context.ts";

/** What an intake hands `/delete` about the message that asked for it. */
export type DeletionTarget = {
  /** The message belongs to a thread or session it can name (see each intake for its rule). */
  inThread: boolean;
  /** The chat system's client or connector the message came through. */
  connection: unknown;
  /** The bot's own user id where the chat system's deletion needs it (Slack). */
  botUserId?: string;
};
type Deletion = { deleted: number; left: number; threadGone: boolean };
type DeleteService = (request: { conversationId: string; sessionKey: string; connection: unknown; botUserId: string; announce: (count: number) => Promise<void> }) => Promise<Deletion>;

const failureText = (error: unknown): string => {
  const failure = error as { data?: { error?: string }; message?: string } | null;
  return String(failure?.data?.error || failure?.message || error);
};

export async function runDeleteCommand(context: CommandContext, lane: SessionLane | null, emit: CommandEmit): Promise<void> {
  const { channelId, slug, sessionKey, actor } = context;
  const target = context.deletion;
  if (!target?.inThread || !sessionKey) { await emit({ kind: "delete-outside-thread" }); return; }
  // Requests accepted for this session but not yet in its lane are its work too.
  const waiting = lane ? (await lane.waiting()).count : 0;
  // Read and held with no await in between. Where the lane holds a clear (Microsoft Teams and
  // Google Chat), a request that arrives during the deletion is asked to send it again once it
  // ends. Slack's lane does not hold one: there a message sent during the deletion is queued like
  // any other, as it was before `/delete` moved here.
  if (lane && (waiting > 0 || lane.work().active.length > 0 || lane.isClearing() || !lane.beginClear())) {
    await emit({ kind: "delete-working" });
    return;
  }
  try {
    const platform = platformOfConversation(channelId);
    const reach = platformSupports(platform, "threadDelete") as "none" | "own" | "everyone";
    let result: Deletion;
    try {
      const service = platformService(platform, "deleteThreadMessages") as DeleteService;
      // A deletion that will take a while says so first (a waiting state announces itself).
      const announce = async (count: number) => { await emit({ kind: "delete-started", count }); };
      result = await service({ conversationId: channelId, sessionKey, connection: target.connection, botUserId: target.botUserId || "", announce });
    } catch (error) {
      await emit({ kind: "delete-failed", error: failureText(error) });
      return;
    }
    const reset = result.threadGone || reach === "own";
    if (reset) {
      await clearSession(slug, sessionKey);
      forgetStoppedTurn(slug, sessionKey);
      abortPooled(`${slug}::${sessionKey}`);
      forgetSessionContext(channelId, sessionKey);
    }
    await logEvent("thread_deleted", { channel: channelId, author: actor, slug, deleted: result.deleted, left: result.left });
    await emit({ kind: "deleted", deleted: result.deleted, left: result.left, othersKept: reach === "own", sessionReset: reset, chatSystem: platformLabel(platform) });
  } finally {
    lane?.endClear();
  }
}
