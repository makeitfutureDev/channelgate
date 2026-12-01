// Called only after conversation admission, reactor authorization and the sudo thread gate.
import { findAckByMessage } from '../config/acks.js';
import { getPlatformThread, isPlatformThreadParticipant, platformThreadParticipant, setPlatformThreadDone, setPlatformThreadHidden } from '../gateway/platform-threads.js';
import { markDone, clearDone } from '../gateway/followups.js';
import { acknowledgeReminder, ackByCheckmark, closeReminderCards } from '../gateway/reminder-acks.ts';
import { applyPlatformDigestReaction } from '../gateway/platform-followups.ts';
import { logEvent } from '../util/logger.js';

// ✅ on a message, in this order (Slack's order): close the tracked reminder it carries; dismiss
// every thread a follow-up digest lists (its recipient only); else treat it as the reactor's
// personal "done with this" for the conversation's Activity entry — the follow-up inbox of these
// surfaces — and for their pending-response digest. The person who started the session marks it
// done; another participant dismisses it from their own list only. A new message in the session
// brings it back, and so does removing the ✅ (reopenReaction). Only the ✅ intent reaches here:
// a robot (activation) reaction is a request to work, never an acknowledgement.
export async function acknowledgeReaction({ message, reply, sessionKey = '', connector = null }) {
  const ack = findAckByMessage(message.conversationId, message.replyToId);
  if (ack && ackByCheckmark(ack)) {
    // A second notice is also an acknowledgment target. Removing the reaction cannot reopen it.
    const result = await acknowledgeReminder({ conversationId: message.conversationId, messageId: message.replyToId,
      actorId: message.userId, platform: message.platform, via: 'reaction' });
    if (!result.ok) return;
    await closeReminderCards(connector, result.ack, message.userName || 'a participant');
    await reply('✅ Acknowledged — reminder closed.');
    return;
  }
  if (await applyPlatformDigestReaction({ connector, conversationId: message.conversationId, messageId: message.replyToId, userId: message.userId, done: true })) {
    await logEvent('followup_digest_dismissed', { channel: message.conversationId, author: message.userId, platform: message.platform });
    // A surface that cannot edit the digest says so in a reply instead.
    if (connector?.capabilities?.messageEdit !== true) await reply('✅ Dismissed the threads this digest lists. Remove the ✅ to bring them back.');
    return;
  }
  const thread = sessionKey ? getPlatformThread(message.conversationId, sessionKey) : null;
  if (thread && thread.starter_id === message.userId && setPlatformThreadDone(message.conversationId, sessionKey, message.userId, true)) {
    markDone(message.userId, message.conversationId, sessionKey);
    await logEvent('platform_thread_done_reaction', { channel: message.conversationId, author: message.userId, platform: message.platform, scope: 'starter' });
    await reply('✅ Marked done in your Activity. A new message in this conversation brings it back.');
    return;
  }
  if (thread && isPlatformThreadParticipant(message.conversationId, sessionKey, message.userId)
    && setPlatformThreadHidden(message.conversationId, sessionKey, message.userId, true)) {
    markDone(message.userId, message.conversationId, sessionKey);
    await logEvent('platform_thread_done_reaction', { channel: message.conversationId, author: message.userId, platform: message.platform, scope: 'participant' });
    await reply('✅ Dismissed from your Activity. A new message in this conversation brings it back.');
    return;
  }
  await reply('No pending Tick button reminder on this message, and no Activity entry of yours to mark done.');
}

// ✅ removed: the inverse of the dismissal above, as Slack's reaction_removed. An acknowledged
// reminder stays closed; a digest reopens exactly the dismissals it made; an Activity entry this
// person marked done (or hid) comes back, and so does the thread in their digest. Silent when
// nothing of theirs was dismissed.
export async function reopenReaction({ message, reply, sessionKey = '', connector = null }) {
  if (findAckByMessage(message.conversationId, message.replyToId)) return;
  if (await applyPlatformDigestReaction({ connector, conversationId: message.conversationId, messageId: message.replyToId, userId: message.userId, done: false })) {
    await logEvent('followup_digest_reopened', { channel: message.conversationId, author: message.userId, platform: message.platform });
    if (connector?.capabilities?.messageEdit !== true) await reply('↩️ Reopened the threads this digest lists.');
    return;
  }
  const thread = sessionKey ? getPlatformThread(message.conversationId, sessionKey) : null;
  if (!thread) return;
  let reopened = false;
  if (thread.starter_id === message.userId && thread.done_ms > 0) {
    reopened = setPlatformThreadDone(message.conversationId, sessionKey, message.userId, false) || reopened;
  }
  if (Number(platformThreadParticipant(message.conversationId, sessionKey, message.userId)?.hidden_ms || 0) > 0) {
    reopened = setPlatformThreadHidden(message.conversationId, sessionKey, message.userId, false) || reopened;
  }
  clearDone(message.userId, message.conversationId, sessionKey);
  if (!reopened) return;
  await logEvent('platform_thread_reopen_reaction', { channel: message.conversationId, author: message.userId, platform: message.platform });
  await reply('↩️ Reopened in your Activity.');
}
