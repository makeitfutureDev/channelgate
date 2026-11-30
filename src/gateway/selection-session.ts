// Which license of a pinned thread's SELECTION holds its live session.
//
// A person who pins a thread to a license pins the selection: that license plus the further
// licenses of the same harness it may move to (license-pool.js). When the first license cannot
// answer (its usage limit, a rejected sign-in), the turn moves within the selection and the license
// that answered becomes the owner of the thread's session. A native session id belongs to the exact
// login that minted it, so the NEXT turn must resume it on that license. Treating the move as an
// explicit harness switch instead minted a fresh session on every later turn and replayed only the
// chat transcript (QST-05, 2026-11-30): the harness never changed, so nothing was switched.
import { LICENSE_POOL_ANY, licensePoolCandidates, readLicensePool } from "./license-pool.js";

type LicensePool = string | string[];
type PoolInput = { engine: string; pool: LicensePool; meta?: Record<string, unknown>; model?: string };
// license-pool.js destructures a defaulted object, which TypeScript reads as an empty shape.
const poolCandidates = licensePoolCandidates as unknown as (input: PoolInput) => string[];

// The session's license when it is another usable license of this selection (enabled, approved
// here, available to this conversation and able to serve a model somebody pinned), else "".
export function selectionSessionLicense({ engine, pool, sessionEngine, meta = {}, model = "" }: {
  engine: string; pool: LicensePool; sessionEngine: string; meta?: Record<string, unknown>; model?: string;
}): string {
  if (!sessionEngine || sessionEngine === engine) return "";
  return poolCandidates({ engine, pool, meta, model }).includes(sessionEngine) ? sessionEngine : "";
}

// The licenses a turn that continues on its session's license may still move to: the selection's
// own first license comes back into the list ahead of the rest, so a limited session license hands
// the turn to the license the person picked first. "Any license" already names every license.
export function poolAfterSessionMove(pool: LicensePool, selected: string, moved: string): LicensePool {
  const read = readLicensePool(pool);
  if (read === LICENSE_POOL_ANY || !Array.isArray(read)) return read || LICENSE_POOL_ANY;
  return [selected, ...read.filter((id: string) => id !== selected && id !== moved)];
}
