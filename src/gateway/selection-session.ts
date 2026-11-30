// Which license of a pinned thread's SELECTION holds its live session.
//
// A person who pins a thread to a license pins the selection: that license plus the further
// licenses of the same harness it may move to (license-pool.js). When the first license cannot
// answer (its usage limit, a rejected sign-in), the turn moves within the selection and the license
// that answered becomes the owner of the thread's session. A native session id belongs to the exact
// login that minted it, so the NEXT turn must resume it on that license. Treating the move as an
// explicit harness switch instead minted a fresh session on every later turn and replayed only the
// chat transcript (QST-05, 2026-11-30): the harness never changed, so nothing was switched.
//
// Only a MOVE counts. A person who re-picks the thread onto another license (the /model wizard,
// a harness or model shortcut, the Teams settings card, a per-run override) asked for that license,
// and a session another license still holds must not outrank the new pick (license-pool.js: a
// license chosen for where its data is processed is never traded). So the move is recorded when
// the fallback session is promoted, together with the selection it happened under, and honoured
// only while the thread is still pinned to that same selection. Every pin write clears the record
// (thread-engine.js setThreadEngine / setThreadLicensePool).
import { getDb } from "../db/index.js";
import { LICENSE_POOL_ANY, licensePoolCandidates, readLicensePool } from "./license-pool.js";

type LicensePool = string | string[];
type PoolInput = { engine: string; pool: LicensePool; meta?: Record<string, unknown>; model?: string };
// license-pool.js destructures a defaulted object, which TypeScript reads as an empty shape.
const poolCandidates = licensePoolCandidates as unknown as (input: PoolInput) => string[];

// The thread_overrides kind holding the record. Read by nothing else; cleared with the pin.
export const SELECTION_MOVE_KIND = "selection_move";

type SelectionMove = { engine: string; pool: string; license: string };

// One spelling per selection: an empty pool IS "any license" (run.js reads it that way).
function poolKey(pool: LicensePool): string {
  return JSON.stringify(readLicensePool(pool) || LICENSE_POOL_ANY);
}

// Record that the turn pinned to `engine` with `pool` moved to `license`, which now holds the
// thread's session. A move back to the pinned license itself needs no record.
export function recordSelectionMove(slug: string, threadKey: string, { engine, pool, license }: { engine: string; pool: LicensePool; license: string }): void {
  if (!slug || !threadKey) return;
  const db = getDb();
  if (!license || license === engine) {
    db.prepare("DELETE FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?").run(slug, threadKey, SELECTION_MOVE_KIND);
    return;
  }
  const record: SelectionMove = { engine, pool: poolKey(pool), license };
  const value = JSON.stringify(record);
  db.prepare("INSERT INTO thread_overrides(slug, thread_key, kind, value) VALUES(?, ?, ?, ?) ON CONFLICT(slug, thread_key, kind) DO UPDATE SET value = excluded.value")
    .run(slug, threadKey, SELECTION_MOVE_KIND, value);
}

function readSelectionMove(slug: string, threadKey: string): SelectionMove | null {
  if (!slug || !threadKey) return null;
  const row = getDb().prepare("SELECT value FROM thread_overrides WHERE slug = ? AND thread_key = ? AND kind = ?")
    .get(slug, threadKey, SELECTION_MOVE_KIND) as { value?: string } | undefined;
  if (!row?.value) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<SelectionMove>;
    return typeof parsed.engine === "string" && typeof parsed.pool === "string" && typeof parsed.license === "string"
      ? { engine: parsed.engine, pool: parsed.pool, license: parsed.license } : null;
  } catch {
    return null;
  }
}

// The session's license when a pool move under THIS selection put the session there and that
// license is still a usable member of the selection (enabled, approved here, available to this
// conversation and able to serve a model somebody pinned), else "".
export function selectionSessionLicense({ slug, threadKey, engine, pool, sessionEngine, meta = {}, model = "" }: {
  slug: string; threadKey: string; engine: string; pool: LicensePool; sessionEngine: string; meta?: Record<string, unknown>; model?: string;
}): string {
  if (!sessionEngine || sessionEngine === engine) return "";
  const moved = readSelectionMove(slug, threadKey);
  if (!moved || moved.engine !== engine || moved.pool !== poolKey(pool) || moved.license !== sessionEngine) return "";
  return poolCandidates({ engine, pool, meta, model }).includes(sessionEngine) ? sessionEngine : "";
}

// The licenses a turn that continues on its session's license may still move to: the selection's
// own first license comes back ahead of the rest, so a limited session license hands the turn to
// the license the person picked first. "Any license" is expanded here, live, for the same reason —
// left as "any" the walk would follow registry order and the first license could come last.
export function poolAfterSessionMove({ engine, pool, held, meta = {}, model = "" }: {
  engine: string; pool: LicensePool; held: string; meta?: Record<string, unknown>; model?: string;
}): string[] {
  return [engine, ...poolCandidates({ engine, pool, meta, model }).filter((id) => id !== held)];
}
