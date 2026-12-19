import { getDefaultEffort, getDefaultModel } from "../config/settings.js";
import { effortBelongsToModel, fallbackEffortFor, modelBelongsToEngine } from "../engines/registry.js";
import { getThreadModel, getThreadEffort, getThreadSkillModel, resolveThreadEngine } from "./thread-engine.js";

export async function sessionSelection(slug, key, meta) {
  const engine = await resolveThreadEngine(slug, key, meta);
  const model = [await getThreadModel(slug, key), await getThreadSkillModel(slug, key), meta.model, getDefaultModel(engine)]
    .find(m => m && modelBelongsToEngine(m, engine)) || "";
  const inherited = [meta.effort, getDefaultEffort(engine)].find(e => e && effortBelongsToModel(e, engine, model)) || fallbackEffortFor(engine, model);
  const rawEffort = await getThreadEffort(slug, key);
  const effort = rawEffort && effortBelongsToModel(rawEffort, engine, model) ? rawEffort : inherited;
  return { engine, model, effort, inherited, rawEffort };
}
