// One-shot context for user-stopped interactive turns.
//
// A Codex turn killed before completion may not record the user's latest request inside Codex's
// resumable thread, while request 2+ in a thread still has the previous Codex thread_id. Keep
// just the stopped user request, then prepend it once to the next message in that same thread.
// This is the store; what a stop saves and what the next message replays, on every chat system,
// is gateway/stopped-turn-context.ts.
import { getDb, toJson, fromJson } from "../db/index.js";

const MAX_STOPPED_PROMPT_CHARS = 20_000;

function key(slug, threadKey) {
  return `${slug || ""}::${threadKey || ""}`;
}

function truncatePrompt(text) {
  const s = String(text || "").trim();
  if (s.length <= MAX_STOPPED_PROMPT_CHARS) return s;
  return `${s.slice(0, MAX_STOPPED_PROMPT_CHARS)}\n...(truncated)`;
}

// `label` names the chat system the thread is in, as its adapter does (default: Slack's).
export function formatStoppedTurnContext(rec, { label = "Slack" } = {}) {
  const text = truncatePrompt(rec?.text);
  if (!text) return "";
  return (
    `[Stopped previous turn context — the previous user request in this ${label} thread was stopped before completion. ` +
    "Treat it as context for what the user may be continuing or revising; the current user message below is authoritative.]\n" +
    "<previous_stopped_request>\n" +
    text +
    "\n</previous_stopped_request>\n" +
    "[End stopped previous turn context.]\n\n"
  );
}

export function saveStoppedTurn({ channelId = "", slug = "", threadKey = "", authorId = "", text = "", attachments = [], projectWork = false } = {}) {
  const clean = truncatePrompt(text);
  if (!slug || !threadKey || !clean) return false;
  try {
    getDb()
      .prepare("INSERT INTO stopped_turns(slug, thread_key, data) VALUES(?, ?, ?) ON CONFLICT(slug, thread_key) DO UPDATE SET data = excluded.data")
      .run(slug, threadKey, toJson({ channelId, slug, threadKey, authorId, text: clean, attachments, projectWork, stoppedAt: Date.now() }));
    return true;
  } catch {
    return false;
  }
}

// `claimant` names the turn taking the request when a restart may re-run that turn (its durable
// intake request id). The row then stays, marked as that turn's, until the turn settles
// (`releaseStoppedTurn`), so the one re-run reads the same request again; to every other turn it
// is already taken. Without a claimant, taking removes it at once.
export function takeStoppedTurn(slug, threadKey, claimant = "", projectWork = false) {
  if (!slug || !threadKey) return null;
  const db = getDb();
  try {
    const row = db.prepare("SELECT data FROM stopped_turns WHERE slug = ? AND thread_key = ?").get(slug, threadKey);
    if (!row) return null;
    const rec = fromJson(row.data, null);
    if (!rec || Boolean(rec.projectWork) !== projectWork) return null;
    if (claimant && (!rec?.takenBy || rec.takenBy === claimant)) {
      if (!rec.takenBy) db.prepare("UPDATE stopped_turns SET data = ? WHERE slug = ? AND thread_key = ?").run(toJson({ ...rec, takenBy: claimant }), slug, threadKey);
      return rec;
    }
    db.prepare("DELETE FROM stopped_turns WHERE slug = ? AND thread_key = ?").run(slug, threadKey);
    // A turn that never settled took it: it is not handed out a second time.
    return rec?.takenBy ? null : rec;
  } catch {
    return null;
  }
}

// The claiming turn settled: the request it took is spent. A request saved since (that turn was
// itself stopped) is not this turn's and stays.
export function releaseStoppedTurn(slug, threadKey, claimant) {
  if (!slug || !threadKey || !claimant) return false;
  const db = getDb();
  try {
    const row = db.prepare("SELECT data FROM stopped_turns WHERE slug = ? AND thread_key = ?").get(slug, threadKey);
    if (fromJson(row?.data, null)?.takenBy !== claimant) return false;
    return db.prepare("DELETE FROM stopped_turns WHERE slug = ? AND thread_key = ?").run(slug, threadKey).changes > 0;
  } catch {
    return false;
  }
}

export function clearStoppedTurn(slug, threadKey) {
  if (!slug || !threadKey) return false;
  try {
    return getDb().prepare("DELETE FROM stopped_turns WHERE slug = ? AND thread_key = ?").run(slug, threadKey).changes > 0;
  } catch {
    return false;
  }
}
