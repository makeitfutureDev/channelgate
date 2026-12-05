// What one session runs on right now, read the way a turn reads it (src/gateway/run.js): the
// session's own pin, else the conversation's selection, else the gateway's. `/status` reports it
// and the runtime commands (`/model`, `/license`, `/effort`) start from it.
import { getDefaultModel, getEnginePool } from "../config/settings.js";
import { effortBelongsToModel, isEngineId, modelBelongsToEngine } from "../engines/registry.js";
import { conversationEngine, effectiveMeta } from "./effective-meta.js";
import { describeSelectionText } from "./license-pool.js";
import { getThreadEffort, getThreadEngine, getThreadLicensePool, getThreadModel, resolveThreadEngine } from "./thread-engine.js";

type Meta = Record<string, unknown>;
/** A session's own pin as stored ("" where it has none). */
type Pin = { rawEngine: string; rawModel: string; rawEffort: string; rawPool: string };

function selectionOf({ rawEngine, rawModel, rawEffort, rawPool }: Pin, engine: string, meta: Meta) {
  // A selection is a license plus the licenses to move to when it fails, read from the level
  // that named it — the session's pin, else the conversation, else the gateway — in the
  // order a turn reads them (src/gateway/run.js).
  const inheritedPool = (isEngineId(meta.engine) ? meta.licensePool : getEnginePool()) as string;
  const pool = rawEngine ? rawPool : inheritedPool;
  const compatibleModel = (candidates: unknown[], selectedEngine: string): string =>
    (candidates.find((value) => value && modelBelongsToEngine(value, selectedEngine)) as string | undefined) || "";
  const model = compatibleModel([rawModel, meta.model, getDefaultModel(engine)], engine);
  const effort = ([rawEffort, meta.effort].find((value) => value && effortBelongsToModel(value, engine, model)) as string | undefined) || "";
  const described = (selectedEngine: string = engine, selectedPool: string = pool): string =>
    (describeSelectionText as (selection: { engine: string; pool: string; meta: Meta }) => string)({ engine: selectedEngine, pool: selectedPool, meta }) || selectedEngine;
  return { rawEngine, rawModel, rawEffort, rawPool, engine, inheritedPool, pool, model, effort, compatibleModel, described };
}

export async function sessionSelection(slug: string, sessionKey: string, meta: Meta) {
  const [rawEngine, rawModel, rawEffort, rawPool] = await Promise.all([
    getThreadEngine(slug, sessionKey), getThreadModel(slug, sessionKey), getThreadEffort(slug, sessionKey), getThreadLicensePool(slug, sessionKey),
  ]) as [string, string, string, string];
  return selectionOf({ rawEngine, rawModel, rawEffort, rawPool }, await resolveThreadEngine(slug, sessionKey, meta) as string, meta);
}

/**
 * The conversation's own default: what a session of it runs on before it has a pin or a live
 * session of its own. A direct message that follows a template reads the template's values, and
 * a default naming a license that was since removed reads as none (effective-meta.js).
 */
export function conversationSelection(meta: Meta) {
  const projected = (effectiveMeta as (meta: Meta) => Meta)(meta);
  return selectionOf({ rawEngine: "", rawModel: "", rawEffort: "", rawPool: "" }, (conversationEngine as (meta: Meta) => string)(meta), projected);
}
