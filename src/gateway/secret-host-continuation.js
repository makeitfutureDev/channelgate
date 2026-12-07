// Approval wakeups are durable, deduplicated by approval ID, and serialized with human turns.
import { createDurableInbox } from "../platforms/durable-inbox.js";
import { automationTarget, postNotice } from "../platforms/notify.js";
import { getChannelEntry, getChannelMeta, isAdminPrincipal, isApproved } from "../config/store.js";
import { isAuthorized } from "./modes.js";
import { runMessage } from "./run.js";
import { runQueue } from "./thread-turn-owner.ts";
import { deliverResult } from "../platforms/deliver.ts";
import { createUsageBank } from "./usage.js";
import { platformOfConversation } from "../platforms/ids.js";
import { platformSupports } from "../platforms/registry.js";
import { isPersonMessageOrigin } from "./origins.ts";

// The origin the continued turn runs with. A turn a person's own message started (its origin
// recorded by the daemon with the approval, secret-host-approvals.js) goes on as that person's
// request, `approved_continuation`; every other turn, and an approval saved before the origin was
// recorded, continues as a plain automatic `continuation` — never guessed.
export function continuationOrigin(action) {
  return isPersonMessageOrigin(action?.origin) ? "approved_continuation" : "continuation";
}

export function createSecretHostContinuation({ slack, runner = runMessage, deliver = deliverResult, bank = (payload) => createUsageBank()(payload), target = (id) => automationTarget(slack, id) } = {}) {
  let timer;
  const inbox = createDurableInbox({
    namespace: "secret-host-continuation",
    isReady: (channelId) => Boolean(target(channelId)),
    async handle(action) {
      const key = `${action.slug}::${action.threadKey}`;
      const origin = continuationOrigin(action);
      const handle = { aborted: false, controller: new AbortController(), authorId: action.authorId, origin, channelId: action.channelId, threadKey: action.threadKey, background: true };
      await runQueue.acquire(key, handle);
      try {
        if (handle.aborted) return;
        // Approval grants a destination, never the approver's identity or runtime privileges.
        const entry = await getChannelEntry(action.channelId);
        const meta = await getChannelMeta(action.slug);
        if (!entry || entry.slug !== action.slug || !meta || !isAuthorized(meta, action.authorId, Boolean(entry.isDM), {
          isAdminUser: await isAdminPrincipal(action.authorId), isApprovedUser: await isApproved(action.authorId),
        })) return;
        if (handle.aborted) return;
        const result = await runner({
          channelId: action.channelId, authorId: action.authorId, threadKey: action.threadKey,
          origin, signal: handle.controller.signal,
          text: `[automatic continuation] Server approval was granted for variable ${action.secretName} on ${action.host}. `
            + "Continue the user's pending task and retry the request that was refused with secret-refused. "
            + "Check prior results before repeating any completed actions. Never display the variable's value.",
        });
        await bank({ channelId: action.channelId, slug: action.slug, authorId: action.authorId, engine: result.engine, taskKind: "background", result });
        if (handle.aborted) return;
        await deliver(target(action.channelId), { channel: action.channelId, threadKey: action.threadKey, result, footer: true });
      } finally { runQueue.release(key, handle); }
    },
    async interrupted(action) {
      const sent = await postNotice(target(action.channelId), { conversationId: action.channelId, threadKey: action.threadKey,
        text: "⚠️ The automatic continuation after server approval was interrupted. Check the previous result before continuing; it was not run again." });
      if (!sent) throw new Error("Continuation interruption notice could not be delivered");
    },
  });
  return {
    start() {
      inbox.start();
      timer ||= setInterval(() => inbox.wake(), 1000);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; inbox.stop(); },
    enqueue(record) {
      const action = record.action;
      if (!record.id || !action?.authorId || !action.threadKey) return false;
      // This continuation waits in the gateway's run queue. A chat system whose transport keeps
      // its own session lanes (`sessionQueue: "transport"`) is not joined: that would bypass their
      // coordination.
      if (platformSupports(platformOfConversation(action.channelId), "sessionQueue") !== "gateway") return false;
      inbox.accept({ id: record.id, conversationId: action.channelId, payload: action });
      return true;
    },
  };
}
