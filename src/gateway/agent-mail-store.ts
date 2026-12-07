// Row access to `agent_messages`: one row per message an agent in one conversation sent to the
// agent of another, with its status and the rest of its record as JSON text in `data`.
//
// Storage only. What a message may carry, which statuses exist, the pair and source limits these
// counts feed, and how a row becomes the record callers see all stay with
// src/gateway/agent-mail.js, which also turns the record into the `data` text handed in here.
import { getDb } from "../db/index.js";

export type AgentMessageRow = {
  id: string; from_channel_id: string; from_slug: string; from_thread_key: string; requested_by: string;
  to_channel_id: string; to_slug: string; to_thread_key: string | null; status: string;
  created_ms: number; updated_ms: number; data: string;
};

export function agentMessageById(id: string): AgentMessageRow | undefined {
  return getDb().prepare("SELECT * FROM agent_messages WHERE id = ?").get(id) as AgentMessageRow | undefined;
}

/** Up to `limit` messages in one status, newest first. */
export function agentMessagesInStatus(status: string, limit: number): AgentMessageRow[] {
  return getDb().prepare("SELECT * FROM agent_messages WHERE status = ? ORDER BY created_ms DESC LIMIT ?").all(status, limit) as AgentMessageRow[];
}

/** Up to `limit` messages in any status, newest first. */
export function recentAgentMessages(limit: number): AgentMessageRow[] {
  return getDb().prepare("SELECT * FROM agent_messages ORDER BY created_ms DESC LIMIT ?").all(limit) as AgentMessageRow[];
}

/** Stores a new message. */
export function insertAgentMessage(message: {
  id: string; fromChannelId: string; fromSlug: string; fromThreadKey: string; requestedBy: string;
  toChannelId: string; toSlug: string; toThreadKey: string; status: string; createdMs: number; updatedMs: number; data: string;
}): void {
  getDb().prepare(`INSERT INTO agent_messages (id, from_channel_id, from_slug, from_thread_key, requested_by, to_channel_id, to_slug, to_thread_key, status, created_ms, updated_ms, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(message.id, message.fromChannelId, message.fromSlug, message.fromThreadKey, message.requestedBy,
    message.toChannelId, message.toSlug, message.toThreadKey, message.status, message.createdMs, message.updatedMs, message.data);
}

/** Rewrites what changes over a message's life: its target thread, status, update time and record. */
export function saveAgentMessageProgress(message: { id: string; toThreadKey: string; status: string; updatedMs: number; data: string }): void {
  getDb().prepare("UPDATE agent_messages SET to_thread_key = ?, status = ?, updated_ms = ?, data = ? WHERE id = ?")
    .run(message.toThreadKey, message.status, message.updatedMs, message.data, message.id);
}

/** How many messages one thread sent to one conversation since a time, refused ones aside. */
export function countAgentMessagesOfPairSince(fromThreadKey: string, toChannelId: string, sinceMs: number): number {
  return (getDb().prepare("SELECT count(*) AS n FROM agent_messages WHERE from_thread_key = ? AND to_channel_id = ? AND created_ms >= ? AND status <> 'refused'")
    .get(fromThreadKey, toChannelId, sinceMs) as { n: number }).n;
}

/** How many messages one thread has with one conversation that are not finished yet. */
export function countAgentMessagesInFlight(fromThreadKey: string, toChannelId: string): number {
  return (getDb().prepare("SELECT count(*) AS n FROM agent_messages WHERE from_thread_key = ? AND to_channel_id = ? AND status IN ('queued', 'running', 'answered', 'awaiting_origin')")
    .get(fromThreadKey, toChannelId) as { n: number }).n;
}

/** How many messages one conversation sent since a time, refused ones aside. */
export function countAgentMessagesOfSourceSince(fromChannelId: string, sinceMs: number): number {
  return (getDb().prepare("SELECT count(*) AS n FROM agent_messages WHERE from_channel_id = ? AND created_ms >= ? AND status <> 'refused'")
    .get(fromChannelId, sinceMs) as { n: number }).n;
}
