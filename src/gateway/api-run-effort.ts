// The HTTP run API's `effort`: refused by name when the model that will run does not offer it,
// instead of the turn quietly running on the default (a per-run override is a pin). The rule is the
// settings layer's for a new effort (registry effortBelongsToModel); this module only decides which
// model that is at each point the API can ask, and words the refusal for the API caller.
import { ENGINES, getDefaultModel } from "../config/settings.js";
import { effortBelongsToModel, modelBelongsToEngine, unofferedEffortReason } from "../engines/registry.js";

const belongs = modelBelongsToEngine as (model: unknown, engine: string) => boolean;
const fits = effortBelongsToModel as (effort: unknown, engine: string, model?: string) => boolean;
const reasonFor = unofferedEffortReason as (effort: unknown, engine: string, model?: string | null) => string;
const defaultModelOf = getDefaultModel as (engine: string) => string;
const engineIds = ENGINES as readonly string[];

/** What the API caller is told to do about a refused effort. */
export const EFFORT_REMEDY = "Name an offered effort in `effort`, or omit `effort` to use the default.";

/**
 * The model a run on `engine` resolves to when no thread pin can be in the way — the run's own
 * `model`, else the conversation's, else the gateway default for that license, the first that
 * belongs to it (run-stages/session.ts resolveModel, which drops one of another harness) — or ""
 * (the CLI's own default model).
 */
export function apiRunModel(engine: string, model: unknown, meta: { model?: unknown } | null | undefined): string {
  return [model, meta?.model, defaultModelOf(engine)].map((value) => (typeof value === "string" ? value.trim() : "")).find((value) => value && belongs(value, engine)) || "";
}

/**
 * Why the run API refuses `effort` at admission, with the remedy — "" when it may start.
 * `engine` "" means the license is not known yet (a continued conversation with no `harness`): an
 * effort no license of this gateway offers is refused; `model` null means the thread may hold its own
 * model pin: the license's whole list is asked. Either way the turn asks again, exactly, once its
 * model is known (run-stages/session.ts resolveModel, with the model it resolved).
 */
export function apiRunEffortRefusal(effort: unknown, engine: string, model: string | null): string {
  const value = typeof effort === "string" ? effort.trim() : "";
  if (!value) return "";
  if (!engine) {
    if (engineIds.some((id) => fits(value, id))) return "";
    return `Effort "${value}" is not offered by any harness of this gateway. ${EFFORT_REMEDY}`;
  }
  const reason = reasonFor(value, engine, model);
  return reason ? `${reason} ${EFFORT_REMEDY}` : "";
}
