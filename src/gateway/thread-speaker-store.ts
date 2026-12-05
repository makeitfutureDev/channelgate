// Which agent spoke last in a thread, from the gateway's own records: what voice auto-start asks
// on chat systems whose native history it does not read for that (src/platforms/voice-auto-start.ts).
//
// Per thread, the time the gateway last posted in it (an answer, a transcript, a working message)
// and the time another app was last seen posting in it. The gateway "answered last" when its own
// post is the newer one. Only what the gateway itself posts, or a transport hands it, is recorded:
// people's messages never count (a person replying after the agent leaves it the last AGENT), and
// another app counts only where the chat system shows the gateway that app's messages.
//
// Ids and times only, scoped to the qualified conversation, bounded per conversation and by age,
// kept in the `_meta` key/value table like the own-post registry (no schema change). A write
// drops its own conversation's aged threads, and at most every THREAD_SPEAKER_SWEEP_MS a write
// also deletes the keys of conversations that went quiet (pruneThreadSpeakers), so a conversation
// nobody posts in again does not keep its record forever.
import { getDb, metaGet, metaSet } from "../db/index.js";

export const THREAD_SPEAKER_LIMIT = 500;
export const THREAD_SPEAKER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const THREAD_SPEAKER_SWEEP_MS = 6 * 60 * 60 * 1000;
const KEY_PREFIX = "thread_speakers:";
let lastSweep = 0;
const ID = /^[^\s]{1,512}$/;

interface ThreadSpeakers { thread: string; self: number; other: number }

const metaKey = (conversationId: string): string => `${KEY_PREFIX}${conversationId}`;
const id = (value: unknown): string => {
  const out = String(value ?? "").trim();
  return ID.test(out) ? out : "";
};
const time = (value: unknown): number => (Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : 0);

function parse(value: string | null): ThreadSpeakers[] {
  let parsed: unknown;
  try { parsed = JSON.parse(value || "[]"); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const list: ThreadSpeakers[] = [];
  for (const raw of parsed) {
    const thread = id(raw?.thread);
    if (thread) list.push({ thread, self: time(raw.self), other: time(raw.other) });
  }
  return list;
}

function read(conversationId: string): ThreadSpeakers[] {
  return parse(metaGet(metaKey(conversationId)));
}

/** Record that the gateway (`self`) or another app posted in a thread at `at`. */
export function noteThreadSpeaker({ conversationId, threadKey, self, at = Date.now() }:
  { conversationId: string; threadKey: string; self: boolean; at?: number }): boolean {
  const conversation = id(conversationId);
  const thread = id(threadKey);
  const when = time(at);
  if (!conversation || !thread || !when) return false;
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const list = read(conversation).filter(item => when - Math.max(item.self, item.other) <= THREAD_SPEAKER_TTL_MS);
    const entry = list.find(item => item.thread === thread) || { thread, self: 0, other: 0 };
    if (self) entry.self = Math.max(entry.self, when);
    else entry.other = Math.max(entry.other, when);
    const last = (item: ThreadSpeakers): number => Math.max(item.self, item.other);
    const next = [...list.filter(item => item !== entry), entry].sort((a, b) => last(a) - last(b)).slice(-THREAD_SPEAKER_LIMIT);
    metaSet(metaKey(conversation), JSON.stringify(next));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (when - lastSweep >= THREAD_SPEAKER_SWEEP_MS) {
    lastSweep = when;
    try { pruneThreadSpeakers(when); } catch { /* best effort: the next sweep retries */ }
  }
  return true;
}

/**
 * Delete the record of every conversation whose newest thread entry is older than the age bound
 * (or that holds nothing readable). Returns how many conversations were dropped.
 */
export function pruneThreadSpeakers(now = Date.now()): number {
  const db = getDb();
  const rows = db.prepare("SELECT key, value FROM _meta WHERE substr(key, 1, ?) = ?").all(KEY_PREFIX.length, KEY_PREFIX) as { key: string; value: string }[];
  const remove = db.prepare("DELETE FROM _meta WHERE key = ? AND value = ?");
  let dropped = 0;
  for (const row of rows) {
    const newest = parse(row.value).reduce((max, item) => Math.max(max, item.self, item.other), 0);
    // `value = ?`: a write that landed since the read keeps its record.
    if (now - newest > THREAD_SPEAKER_TTL_MS && Number(remove.run(row.key, row.value).changes) > 0) dropped++;
  }
  return dropped;
}

/** Did the gateway post in this thread, and more recently than any other app it saw there? */
export function agentSpokeLastInThread(conversationId: string, threadKey: string, now = Date.now()): boolean {
  const thread = id(threadKey);
  if (!id(conversationId) || !thread) return false;
  const entry = read(conversationId).find(item => item.thread === thread);
  return Boolean(entry && entry.self > 0 && entry.self >= entry.other && now - entry.self <= THREAD_SPEAKER_TTL_MS);
}

export function forgetThreadSpeakers(conversationId: string): void {
  getDb().prepare("DELETE FROM _meta WHERE key = ?").run(metaKey(conversationId));
}
