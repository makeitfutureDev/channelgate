// What a thread was last told about the selected connections its harness cannot open
// (./connection-notice.ts). One `thread_overrides` row per thread, like a thread's other small
// facts: the signature of the set it was told about ("" once a harness opened them all). Names
// and keys only; nothing here is a setting and nothing reads it but the notice.
import { getDb } from "../db/index.js";

/** The thread_overrides kind holding the record. */
export const CONNECTION_NOTICE_KIND = "connection_notice";

/** The signature last told in this thread, or null when the thread was never told anything. */
export function readConnectionNoticeState(slug: string, threadKey: string): string | null {
  if (!slug || !threadKey) return null;
  const row = getDb().prepare("SELECT value FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?")
    .get(slug, threadKey, CONNECTION_NOTICE_KIND) as { value?: string } | undefined;
  return typeof row?.value === "string" ? row.value : null;
}

export function writeConnectionNoticeState(slug: string, threadKey: string, signature: string): void {
  if (!slug || !threadKey) return;
  getDb().prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, ?, ?, ?) ON CONFLICT(slug, thread_key, kind) DO UPDATE SET value = excluded.value")
    .run(slug, threadKey, CONNECTION_NOTICE_KIND, signature);
}
