// A chat system can retry an already completed message after the receiving process has restarted
// (Slack does). Store identifiers only, in a private namespace of the existing indexed transport
// journal; the active-run record that completes a message writes the receipt.
//
// The stored namespace keeps the name it was first written under: rows already in
// `inbound_events` must keep matching after an upgrade, or a redelivered message runs twice.
import type { DatabaseSync } from "node:sqlite";
import { inboundEventCreatedAfter, recordInboundReceipt } from "./inbound-event-store.ts";

const NAMESPACE = "slack-terminal-message";
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 10_000;

export function hasCompletedMessage(channel: string | null | undefined, ts: string | null | undefined): boolean {
  if (!channel || !ts) return false;
  return Boolean(inboundEventCreatedAfter(NAMESPACE, `${channel}:${ts}`, Date.now() - RETENTION_MS));
}

// The caller owns the transaction that retires the corresponding active run.
export function recordCompletedMessage(db: DatabaseSync, channel: string | null | undefined, ts: string | null | undefined): void {
  if (!channel || !ts) return;
  const now = Date.now();
  recordInboundReceipt(db, { namespace: NAMESPACE, eventId: `${channel}:${ts}`, conversationId: channel, now,
    expireThroughMs: now - RETENTION_MS, keep: MAX_RECEIPTS });
}
