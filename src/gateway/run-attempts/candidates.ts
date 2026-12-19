// Who may answer a turn instead of its own license, resolved once before the first attempt.
//
// Two kinds of "somewhere else to answer", tried in this order:
//   1. the OTHER LICENSES of this selection (license-pool.js): the same harness, chosen by the
//      same person who chose this license, so moving between them is automatic and applies to a
//      pinned thread too. A license that cannot serve a model somebody picked is not a candidate;
//   2. the other HARNESS (cross-engine failover): only for an unpinned turn, and only when the
//      gateway setting allows it.
//
// A runtime the user PINNED is never quietly traded away. Picking a harness or model for a thread
// (the /model wizard's "just this thread" scope, a `claude`/`codex` directive, or a per-run API
// override) is a specific ask; answering it on the other harness, with a different model,
// different tools and no memory of the pinned session, is a different ask. Such a thread gets the
// real error plus the manual switch hint instead. A CHANNEL or gateway default is not a pin:
// those are defaults, and failover is the whole point of having them.
import { getEngineFallback } from "../../config/settings.js";
import { fallbackTargets, harnessOf, harnessOutsideFailover, modelBelongsToEngine, sameHarness } from "../../engines/registry.js";
import { licensePoolCandidates, selectableLicenses } from "../license-pool.js";
import type { Untyped } from "../run-stages/types.ts";
import { planFailover } from "./failover.ts";
import type { TurnFacts, TurnFailover } from "./types.ts";

export function resolveTurnFailover(ctx: TurnFacts): TurnFailover {
  const { threadModel, overrides, engine, enginePinnedByUser, meta, channelMeta, selectionHarness, licensePool, fallbackPolicy } = ctx;
  // A `/compact` and a side question belong to ONE session on ONE license: nobody else can answer
  // them (another license cannot open, compact or fork that session).
  const nativeCompact = ctx.nativeCompact || ctx.sideQuestion;
  // Only a model that actually applies to this engine counts: a stale override left behind for
  // the other harness never reaches the CLI, so it must not silently disable failover either.
  const modelPinnedByUser = [threadModel, overrides?.model].some((m) => m && modelBelongsToEngine(m, engine));
  const runtimePinned = nativeCompact || enginePinnedByUser || modelPinnedByUser;
  const pickedModel: string = [threadModel, overrides?.model, meta.model].find((m) => m && modelBelongsToEngine(m, engine)) || "";
  const poolEngines: string[] = nativeCompact ? [] : (licensePoolCandidates as Untyped)({ engine, pool: harnessOf(engine) === selectionHarness ? licensePool : "", meta: channelMeta, model: pickedModel });
  // The other harness, license by license: its own default sign-in first, then every other license
  // of it this conversation may use, in registry order (the runner tries limited ones last).
  const crossEngines: string[] = getEngineFallback() && !runtimePinned
    ? [...new Set<string>((fallbackTargets(engine) as string[]).flatMap((id) => {
      const usable: string[] = (selectableLicenses as Untyped)(harnessOf(id), channelMeta);
      return usable.includes(id) ? [id, ...usable] : usable;
    }))].filter((id) => !sameHarness(id, engine))
    : [];
  // A harness with no failover edge at all is never moved away from automatically: its failure
  // ends with its own error and the manual-switch hint, default or not (./failover.ts).
  const outsideFallback = !nativeCompact && harnessOutsideFailover(engine);
  return { modelPinnedByUser, runtimePinned, pickedModel, poolEngines, crossEngines, ...planFailover({ poolEngines, crossEngines, fallbackPolicy, outsideFallback }) };
}
