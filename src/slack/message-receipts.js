// Slack can retry an already completed message after the receiving process has restarted.
// Store identifiers only, in a private namespace of the existing indexed transport journal.
import { inboundEventCreatedAfter, recordInboundReceipt } from "../gateway/inbound-event-store.ts";

const NAMESPACE = "slack-terminal-message";
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 10_000;

export function hasCompletedSlackMessage(channel, ts) {
  if (!channel || !ts) return false;
  return Boolean(inboundEventCreatedAfter(NAMESPACE, `${channel}:${ts}`, Date.now() - RETENTION_MS));
}

// The caller owns the transaction that retires the corresponding active run.
export function recordCompletedSlackMessage(db, channel, ts) {
  if (!channel || !ts) return;
  const now = Date.now();
  recordInboundReceipt(db, { namespace: NAMESPACE, eventId: `${channel}:${ts}`, conversationId: channel, now,
    expireThroughMs: now - RETENTION_MS, keep: MAX_RECEIPTS });
}
