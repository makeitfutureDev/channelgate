// Recover membership events missed during downtime. Absence is evidence only after the calling
// bot's ENTIRE users.conversations listing has been read; errors never archive conversations.
import { listChannels, patchChannelMeta } from "../config/store.js";
import { isSlackMembershipChannel, invalidateSlackMembership, slackMembershipEpoch, confirmSlackMembership, settleSlackMembership } from "../gateway/channel-membership.js";
import { botMembershipActivity, withChannelMembershipLock } from "./members.js";
import { CONVERSATION_CLOSED_REASON, agentPresentPatch, agentRemovedPatch, auditPresenceChange, closedByChatSystem, conversationClosedPatch, lifecycleOf } from "../gateway/conversation-presence.ts";
import { renameConversation } from "../gateway/conversation-name.ts";

// Both sweeps below write every conversation, and nothing in a store write waits on I/O: awaited
// back to back they are ONE uninterrupted block of the event loop that grows with the channel
// count. Slack drops a socket whose ping goes unanswered for five seconds, the reconnect starts
// the sweep again, and the daemon never catches up. Hand the loop back after every conversation;
// the epoch and freshness checks already assume other work runs in between.
const yieldToEventLoop = () => new Promise((resolve) => { setImmediate(resolve); });

// A membership list is valid only when pagination completes. Never infer absence from a partial page.
// Each conversation the bot is in, with what the same listing says about it at no extra call: its
// current name (as the gateway stores Slack names, "#name") and whether Slack archived it. The bot
// stays a member of an archived channel, so only this listing (or the archive event) tells the
// gateway it was closed; a rename without a later message reaches the gateway the same way.
export async function readBotConversations(client) {
  const conversations = new Map();
  const cursors = new Set();
  let cursor = "";
  let pages = 0;
  do {
    if (++pages > 1000) throw new Error("Slack membership listing exceeded its pagination bound");
    const page = await client.users.conversations({ types: "public_channel,private_channel,mpim", exclude_archived: false, limit: 200,
      ...(cursor ? { cursor } : {}) });
    if (page?.ok === false || !Array.isArray(page?.channels)) throw new Error("Slack returned an incomplete membership listing");
    for (const channel of page.channels) {
      if (!channel || !/^[CG][A-Z0-9_]+$/.test(channel.id || "")) throw new Error("Slack returned invalid membership metadata");
      const name = typeof channel.name === "string" && channel.name.trim() ? `#${channel.name.trim()}` : "";
      conversations.set(channel.id, { name, archived: channel.is_archived === true });
    }
    const next = page.response_metadata?.next_cursor ?? "";
    if (typeof next !== "string") throw new Error("Slack returned an invalid membership cursor");
    cursor = next.trim();
    if (cursor && cursors.has(cursor)) throw new Error("Slack repeated a membership cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return conversations;
}

// The ids alone: the conversations the bot is a member of, archived ones included.
export async function readBotMemberships(client) {
  return new Set((await readBotConversations(client)).keys());
}

// The record a sweep wants for one conversation (gateway/conversation-presence.ts): the agent
// removed; in a conversation Slack archived; or present. `current` is the stored record.
function sweptState(current, listed) {
  if (!listed) {
    if (current.botMembership === "absent" && current.archived && current.archivedReason !== CONVERSATION_CLOSED_REASON) return null;
    // A conversation already archived keeps the time it was first seen gone.
    return agentRemovedPatch({ at: current.archived ? current.archivedAt || new Date().toISOString() : new Date().toISOString() });
  }
  if (listed.archived) {
    if (current.botMembership === "member" && closedByChatSystem(current)) return null;
    return { botMembership: "member", ...conversationClosedPatch({ at: closedByChatSystem(current) ? current.archivedAt : new Date().toISOString() }) };
  }
  if (current.botMembership === "member" && !current.archived) return null;
  return agentPresentPatch();
}

export function createBotMembershipRecovery({
  slack, channels = listChannels, patch = patchChannelMeta, rename = renameConversation,
  onArchived = () => {}, onVerified = () => {}, log = console.warn,
  retryMs = 30_000, intervalMs = 5 * 60_000,
} = {}) {
  let preparation = Promise.resolve();
  let running = null;
  let timer = null;
  let stopped = false;
  const schedule = (delay) => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void reconcile(); }, delay);
    timer.unref?.();
  };
  function invalidate() {
    const epoch = invalidateSlackMembership(); // synchronous: no propagation during reconnect
    clearTimeout(timer);
    preparation = preparation.catch(() => {}).then(async () => {
      for (const row of await channels()) {
        if (epoch !== slackMembershipEpoch()) return;
        if (!isSlackMembershipChannel({ ...row.meta, channelId: row.channelId })) continue;
        await patch(row.slug, (current) => current && epoch === slackMembershipEpoch() && current.botMembership !== "pending"
          ? { botMembership: "pending" } : null);
        await yieldToEventLoop();
      }
    });
    return preparation;
  }
  async function pass() {
    await preparation;
    const client = slack?.getClient?.();
    if (!client || !slack?.snapshot?.().connected) {
      schedule(retryMs);
      return { ok: false, deferred: true, reason: "disconnected" };
    }
    const epoch = slackMembershipEpoch();
    const activity = botMembershipActivity();
    const fresh = () => !stopped && epoch === slackMembershipEpoch() && activity === botMembershipActivity();
    try {
      const listed = await readBotConversations(client);
      if (!fresh()) { schedule(retryMs); return { ok: false, deferred: true, reason: "superseded" }; }
      const result = { ok: true, archived: [], restored: [], verified: [], closed: [], renamed: [] };
      for (const row of await channels()) {
        if (!isSlackMembershipChannel({ ...row.meta, channelId: row.channelId })) continue;
        if (!fresh()) { schedule(retryMs); return { ...result, ok: false, deferred: true, reason: "superseded" }; }
        await withChannelMembershipLock(row.channelId, async () => {
          let accepted = false;
          let wasArchived = false;
          let before = null;
          const conversation = listed.get(row.channelId);
          const next = await patch(row.slug, (current) => {
            if (!current || !fresh()) return null;
            accepted = true;
            wasArchived = Boolean(current.archived);
            before = lifecycleOf(current);
            // The record changes every chat system writes (gateway/conversation-presence.ts).
            return sweptState(current, conversation);
          });
          // Audited like Slack's own lifecycle and membership events: an install not subscribed to
          // those learns of an archive, an unarchive or a removal only here. A pass that only
          // confirms the stored state writes nothing (gateway/conversation-presence.ts).
          if (next) await auditPresenceChange(row.channelId, row.slug, before, next, { detail: "membership-sweep", platform: "slack" });
          if (!accepted || !fresh()) return;
          if (conversation) {
            confirmSlackMembership(row.channelId, epoch);
            result.verified.push(row.slug);
            if (conversation.archived) {
              result.closed.push(row.slug);
              if (!wasArchived) await onArchived(row, next);
            } else if (wasArchived) result.restored.push(row.slug);
          } else {
            result.archived.push(row.slug);
            if (!wasArchived) await onArchived(row, next);
          }
        });
        // A rename Slack reported in the listing, outside the membership lock: it writes the
        // registration and may refresh the folder (gateway/conversation-name.ts).
        const current = listed.get(row.channelId);
        if (current?.name && fresh() && current.name !== (row.meta?.name || row.name)) {
          if (await rename(row.channelId, current.name, { platform: "slack", detail: "membership-sweep" }).catch((error) => {
            log(`[slack] ${row.slug}: rename not recorded: ${error?.message || error}`);
            return false;
          })) result.renamed.push(row.slug);
        }
        await yieldToEventLoop();
      }
      if (!fresh()) { schedule(retryMs); return { ...result, ok: false, deferred: true, reason: "superseded" }; }
      settleSlackMembership(epoch);
      await onVerified(result);
      schedule(intervalMs);
      return result;
    } catch (error) {
      // A previously verified connection is no authority for a new failed snapshot. Pause
      // propagation until a complete retry succeeds, without interpreting the failure as absence.
      if (fresh()) await invalidate().catch(() => {});
      log(`[slack] membership verification deferred: ${error?.message || error}`);
      const retryAfter = Number(error?.retryAfter || error?.data?.retry_after || 0) * 1000;
      schedule(Math.max(retryMs, Number.isFinite(retryAfter) ? retryAfter : 0));
      return { ok: false, deferred: true, reason: "verification_failed" };
    }
  }
  function reconcile() {
    if (stopped) return Promise.resolve({ ok: false, deferred: true, reason: "stopped" });
    if (!running) running = pass().catch(async (error) => {
      log(`[slack] membership preparation deferred: ${error?.message || error}`);
      // A rejected preparation promise is not reusable. Retry the persistence step as well as
      // the Slack read, so one transient store failure cannot wedge admission until reconnect.
      await invalidate().catch(() => {});
      schedule(retryMs);
      return { ok: false, deferred: true, reason: "preparation_failed" };
    }).finally(() => { running = null; });
    return running;
  }
  function stop() { stopped = true; clearTimeout(timer); }
  return { invalidate, reconcile, stop };
}
