// The HTTP run API's per-run overrides, applied by the settings stage (./settings.ts) and by the run
// API itself. gateway/run.js re-exports applyRunOverrides for the callers that import it there.
import { ENGINES } from "../../config/settings.js";
import { PROFILE_FLAGS } from "../modes.js";
import type { RunOverrides } from "../turn-request.ts";
import type { Meta } from "./types.ts";

// Merge the HTTP run API's per-request overrides into the channel meta. An override may only
// REDUCE capability, never introduce adminMode: an API run, like an admin's message, works within
// the channel's configured mode, and only the channel's own settings change that mode. A channel
// that is ALREADY adminMode keeps its own setting.
//
// It also never picks a runtime BACKEND or the container's mounts. Which machine boundary a
// channel's turns run behind, and what that container can see, is durable configuration; letting a
// request body change either would be an API caller choosing its own confinement (and would force
// a container rebuild). So `runtime` is not copied here, and runMessage resolves the runtime target
// with the CHANNEL's adminMode rather than this overridden view's.
export function applyRunOverrides(meta: Meta, overrides: RunOverrides | null | undefined): Meta {
  if (!overrides) return meta;
  const o: Meta = {};
  if (overrides.model) o.model = String(overrides.model);
  if (overrides.effort) o.effort = String(overrides.effort);
  if (overrides.engine && ENGINES.includes(overrides.engine)) o.engine = overrides.engine;
  const profiles: Record<string, Record<string, boolean | undefined>> = PROFILE_FLAGS;
  if (overrides.mode && profiles[overrides.mode]) {
    const requested = profiles[overrides.mode];
    // Modes express capabilities, not independent booleans: Full and Auto also permit shell
    // tools. Intersect with the stored maximum, and keep clean mode sticky because disabling it
    // would restore connectors/skills that the channel deliberately removed.
    o.adminMode = Boolean(requested.adminMode && meta.adminMode);
    o.allowBash = Boolean(requested.allowBash && (meta.allowBash || meta.autoMode || meta.adminMode));
    o.autoMode = Boolean(requested.autoMode && (meta.autoMode || meta.adminMode));
    o.cleanMode = Boolean(meta.cleanMode || requested.cleanMode);
    o.profile = Object.entries(profiles).find(([, flags]) =>
      Object.keys(flags).every((key) => Boolean(o[key]) === flags[key]))?.[0] || "custom";
  }
  delete o.runtime; // a mode profile must never carry a backend pin into a run
  return { ...meta, ...o };
}
