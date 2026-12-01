import { effortBelongsToModel, effortsForModel, harnessOf, isEngineId, modelBelongsToEngine } from "../engines/registry.js";
import { getModelShortcuts, isEngineEnabled } from "../config/settings.js";
import { effectiveMeta } from "./effective-meta.js";
import { harnessSelection, impliedLicensePool, LICENSE_POOL_ANY, readLicensePool } from "./license-pool.js";
import { getThreadClean, getThreadEffort, getThreadEngine, getThreadLicensePool, getThreadModel } from "./thread-engine.js";

type LicensePool = "" | "any" | string[];
interface Source {
  slug: string;
  threadKey: string;
  engine: string;
  meta: Record<string, unknown>;
}
export interface ForkSettings {
  engine: string;
  model: string;
  effort: string;
  licensePool: LicensePool;
  clean: boolean;
}

// A moved session starts the fork on its current license, retaining the other licenses in
// source order. A shortcut outside that selection has no claim on the source's license pool.
async function inheritedPool({ slug, threadKey, engine, meta }: Source): Promise<LicensePool> {
  const harness = harnessOf(engine);
  if (!harness || !isEngineId(engine)) return "";
  const pinned = await getThreadEngine(slug, threadKey);
  const selection = pinned
    ? { engine: pinned, licensePool: await getThreadLicensePool(slug, threadKey) }
    : harnessSelection(harness, effectiveMeta(meta));
  if (harnessOf(selection.engine) !== harness) return "";
  const pool = readLicensePool(selection.licensePool);
  if (pool === LICENSE_POOL_ANY) return LICENSE_POOL_ANY;
  const licenses = [selection.engine, ...(Array.isArray(pool) ? pool : [])];
  if (!licenses.includes(engine)) return "";
  const rest = [...new Set(licenses)].filter(id => id !== engine && isEngineId(id) && harnessOf(id) === harness);
  return rest.length ? rest : "";
}

// The runtime a `/fork :name[ :effort]` names, from the administrator's model shortcuts, or an
// error saying why it cannot be used. The wording is Slack's (src/slack/message-pipeline.js).
// Whether the conversation may run the target (approved harnesses, license limits, configured
// license) is the caller's next check, against the conversation's current meta.
export function resolveForkShortcut(shortcut: { name: string; effort?: string }): { engine: string; model: string; effort: string } {
  const shortcuts = getModelShortcuts() as Record<string, { engine: string; model: string }>;
  const target = Object.hasOwn(shortcuts, shortcut.name) ? shortcuts[shortcut.name] : null;
  if (!target) throw new Error(`Unknown model shortcut \`:${shortcut.name}\`. Ask an admin to add it in Settings → Model shortcuts.`);
  if (!isEngineEnabled(target.engine) || !modelBelongsToEngine(target.model, target.engine)) {
    throw new Error(`Model shortcut \`:${shortcut.name}\` needs an enabled engine and valid model. Update it in Settings.`);
  }
  if (shortcut.effort !== undefined && (!shortcut.effort || !effortBelongsToModel(shortcut.effort, target.engine, target.model))) {
    const choices = (effortsForModel(target.engine, target.model) as string[]).map(value => `\`:${value}\``).join(", ");
    throw new Error(`Invalid effort \`:${shortcut.effort}\` for \`${target.model}\`. Choose ${choices}.`);
  }
  return { engine: target.engine, model: target.model, effort: shortcut.effort || "" };
}

export async function resolveForkSettings(source: Source, shortcut?: { model: string; effort: string }): Promise<ForkSettings> {
  const { slug, threadKey, engine, meta } = source;
  const clean = Boolean(meta.cleanMode || await getThreadClean(slug, threadKey));
  if (shortcut) {
    return { engine, model: shortcut.model, effort: shortcut.effort, clean, licensePool: impliedLicensePool(engine, effectiveMeta(meta)) };
  }
  return {
    engine, clean, licensePool: await inheritedPool(source),
    model: await getThreadModel(slug, threadKey), effort: await getThreadEffort(slug, threadKey),
  };
}
