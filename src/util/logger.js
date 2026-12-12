// Minimal structured logger: writes one row per event to the `events` table (see ../db) and
// mirrors a short line to the console. channel/author/slug are pulled into their own columns so
// the audit/dashboard views can filter and roll up; everything else lives in a JSON blob. Never
// logs secrets (callers pass only ids, counts, costs — never tokens). Best-effort: a logging
// failure must never break a run.
import { getDb } from "../db/index.js";
import { countDrop } from "./drops.js";

export async function logEvent(event, fields = {}) {
  const ts = new Date().toISOString();
  try {
    const { channel = "", author = "", slug = "", ...rest } = fields;
    getDb()
      .prepare("INSERT INTO events(ts, event, channel, author, slug, data) VALUES(?, ?, ?, ?, ?, ?)")
      .run(ts, event, channel || "", author || "", slug || "", Object.keys(rest).length ? JSON.stringify(rest) : null);
  } catch (err) {
    countDrop("events", err); // logging must never break a run, but drops should be visible
  }
  const brief = Object.entries(fields)
    .filter(([k]) => ["channel", "author", "slug", "costUSD", "durationMs", "error"].includes(k))
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.log(`[run] ${event} ${brief}`);
}

// The same row, for a caller that must not act unless the row is stored (a department manager's
// read of a person's account, src/mcp/composio-exec.js: "every use is audited" holds only if the
// use waits for its row). Throws when the row cannot be written; never swallows.
export function logEventStrict(event, fields = {}) {
  const { channel = "", author = "", slug = "", ...rest } = fields;
  getDb()
    .prepare("INSERT INTO events(ts, event, channel, author, slug, data) VALUES(?, ?, ?, ?, ?, ?)")
    .run(new Date().toISOString(), event, channel || "", author || "", slug || "", Object.keys(rest).length ? JSON.stringify(rest) : null);
  console.log(`[run] ${event} channel=${channel} author=${author} slug=${slug}`);
}

// Recent events, newest-first, flattened back to the { ts, event, ...fields } shape the Audit feed
// expects. Powers GET /api/audit/events.
export function readEvents({ limit = 200 } = {}) {
  try {
    const rows = getDb()
      .prepare("SELECT ts, event, channel, author, slug, data FROM events ORDER BY id DESC LIMIT ?")
      .all(Math.max(0, Number(limit) || 0));
    return rows.map((r) => {
      let extra = {};
      if (r.data) {
        try {
          extra = JSON.parse(r.data);
        } catch {
          extra = {};
        }
      }
      const out = { ts: r.ts, event: r.event, ...extra };
      if (r.channel) out.channel = r.channel;
      if (r.author) out.author = r.author;
      if (r.slug) out.slug = r.slug;
      return out;
    });
  } catch {
    return [];
  }
}

// The newest 500 rows of one event that name an author, newest first, as stored (`data` is the
// JSON text or null). Unlike readEvents() a failure is the caller's to handle.
export function recentAuthoredEventRows(event) {
  return getDb().prepare("SELECT ts, author, data FROM events WHERE event = ? AND author != '' ORDER BY id DESC LIMIT 500")
    .all(event);
}
