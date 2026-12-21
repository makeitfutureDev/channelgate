// The channel-memory search index of migration 17, kept only so that migration still runs as it
// was written. Migration 78 drops the table: memory search now reads the conversation's Markdown
// in process (src/gateway/memory-search.ts) and keeps no index. SQLite FTS5 is compiled into
// Node's bundled SQLite only from some 22.x/23.x builds onward, so creating the table was always
// optional and never stopped the database from opening.
const probed = new WeakMap();

export function fts5Available(handle) {
  if (probed.has(handle)) return probed.get(handle);
  let ok = false;
  try {
    handle.exec("CREATE VIRTUAL TABLE temp.__fts5_probe USING fts5(x)");
    handle.exec("DROP TABLE temp.__fts5_probe");
    ok = true;
  } catch {
    ok = false;
  }
  probed.set(handle, ok);
  return ok;
}

export const MEMORY_FTS_TABLE = "channel_memory_fts";

export function ensureMemoryFtsTable(handle) {
  if (!fts5Available(handle)) return false;
  handle.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${MEMORY_FTS_TABLE} USING fts5(
      channel_slug UNINDEXED,
      source UNINDEXED,
      title,
      body,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
  return true;
}
