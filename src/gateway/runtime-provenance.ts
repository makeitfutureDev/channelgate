// Where the engine, model and effort of ONE attempt come from, for the runtime note every attempt
// carries (./runtime-identity.ts). The question "which are this thread's own and which are
// inherited" is answered by the settings layer, the same read `list_settings` reports
// (settings/runtime.ts readThreadRuntime); this module only adds what a run knows and the layer
// cannot: a per-run override, a skill's preferred model, and an attempt whose value no setting
// names (a takeover, a license move, a recovery retry). It never works the precedence out a
// second way: where the attempt runs exactly what the layer reports, the layer's answer is the
// note's answer.
import { readThreadRuntime, type SessionKeeps, type ThreadRuntimeValue } from "./settings/runtime.ts";

/** The closed vocabulary of the note's `set_by`. */
export type RuntimeSource =
  | "thread"                // this thread's own setting
  | "conversation"          // the conversation's default
  | "conversation template" // the template a direct message follows
  | "gateway default"       // the gateway-wide default
  | "harness default"       // no level sets one: the harness's own default
  | "session"               // kept because the thread's engine session started on it
  | "this run"              // a per-run override (the run API)
  | "skill"                 // a skill's preferred model
  | "failover";             // the gateway's own recovery chose it: no setting names it
export type RuntimeSources = { engine: RuntimeSource; model: RuntimeSource; effort: RuntimeSource };
type Key = keyof RuntimeSources;

/** What a turn knows, once before its first attempt, about where its selection comes from. */
export interface TurnRuntimeFacts {
  /** The layer's read of the thread (null: no read, and the note carries no `set_by`). */
  layer: (Record<Key | "harness", ThreadRuntimeValue> & { keeps?: SessionKeeps | null }) | null;
  /** What the turn itself resolved to run on before any attempt. */
  turn: Record<Key, string>;
  /** A per-run override's values ("" for none). */
  overrides: Record<Key, string>;
  /**
   * The keys the turn's own selection cleared: it named no value and skipped the thread's pin
   * (a queued Slack model shortcut without an effort, run/session.ts resolveModel). Its value then
   * comes from the levels below the thread, whatever the thread holds by the time the turn runs.
   */
  cleared: Record<Key, boolean>;
  /** The conversation's own stored values ("" for none). */
  conversation: Record<Key, string>;
  /** The skill model the turn's model came from, "" for none. */
  skillModel: string;
  /** The values a direct message's template supplies where its own record names none. */
  template: Record<Key, string>;
  gatewayDefault: { model: string; effort: string };
}

type Meta = Record<string, unknown>;
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The turn's facts, read once in the model stage. `stored` is the conversation's record as kept
 * (what `list_settings` reads), `meta` the turn's effective view of it (template and overrides).
 * A read that fails leaves the note without `set_by`, never the turn without an answer.
 */
export async function turnRuntimeFacts(input: {
  slug: string; sessionKey: string; stored: Meta | null; meta: Meta;
  overrides: { engine?: unknown; model?: unknown; effort?: unknown } | null;
  engine: string; model: string; effort: string; skillModel: string;
  gatewayDefault: { model: string; effort: string };
}): Promise<TurnRuntimeFacts> {
  const stored = input.stored || {};
  const layer = await readThreadRuntime(input.slug, input.sessionKey, stored as Parameters<typeof readThreadRuntime>[2]).catch(() => null);
  const templated = (key: string): string => (str(stored[key]) ? "" : str(input.meta[key]));
  return {
    layer,
    turn: { engine: input.engine, model: input.model, effort: input.effort },
    overrides: { engine: str(input.overrides?.engine), model: str(input.overrides?.model), effort: str(input.overrides?.effort) },
    // Only the effort can be cleared: an empty per-run effort skips the thread's pin, an empty
    // engine or model inherits it (run-stages/session.ts resolveModel).
    cleared: { engine: false, model: false, effort: input.overrides?.effort === "" },
    conversation: { engine: str(stored.engine), model: str(stored.model), effort: str(stored.effort) },
    skillModel: input.skillModel,
    template: { engine: templated("engine"), model: templated("model"), effort: templated("effort") },
    gatewayDefault: input.gatewayDefault,
  };
}

/** The layer's own answer, in the note's words. */
function fromLayer(key: Key, value: string, read: ThreadRuntimeValue, facts: TurnRuntimeFacts): RuntimeSource {
  switch (read.inheritedFrom) {
    case null: return "thread";
    case "channel": return "conversation";
    case "template": return "conversation template";
    case "session": return "session";
    case "gateway": return defaultSource(key, value, facts);
    default: { const unknown: never = read.inheritedFrom; return unknown; }
  }
}

/** A value no level above the thread names: the gateway's default for it, else the harness's own. */
function defaultSource(key: Key, value: string, facts: TurnRuntimeFacts): RuntimeSource {
  if (key === "engine") return "gateway default";
  return value && value === facts.gatewayDefault[key] ? "gateway default" : "harness default";
}

/**
 * The turn's own value for a key its selection cleared: the thread level was skipped, so it is
 * the conversation's, its template's, or the default below them, never the thread's pin (which a
 * later queued message may already have rewritten).
 */
function belowThread(key: Key, value: string, facts: TurnRuntimeFacts): RuntimeSource {
  if (value && value === facts.conversation[key]) return "conversation";
  if (value && value === facts.template[key]) return "conversation template";
  return defaultSource(key, value, facts);
}

function sourceOf(key: Key, value: string, facts: TurnRuntimeFacts, layer: Record<Key, ThreadRuntimeValue>): RuntimeSource {
  if (facts.overrides[key] && facts.overrides[key] === value) return "this run";
  if (key === "model" && value && value === facts.skillModel) return "skill";
  if (facts.cleared[key] && value === facts.turn[key]) return belowThread(key, value, facts);
  const read = layer[key];
  if (value === read.effective) return fromLayer(key, value, read, facts);
  if (value && value === facts.template[key]) return "conversation template";
  // No level names a value (the layer reads none) and the turn filled it from the defaults below
  // the layer's: the gateway's default effort, or the harness's fallback for the model.
  if (key !== "engine" && read.inheritedFrom === "gateway" && value === facts.turn[key]) return defaultSource(key, value, facts);
  return "failover";
}

/**
 * Where this attempt's engine, model and effort come from. An attempt on another license than
 * the turn resolved (a takeover, a license move) runs on no setting's engine, and on no setting's
 * model or effort where those moved with it. `modelBy: "skill"` marks the continuation a skill's
 * preferred model asked for mid-turn.
 */
export function attemptSources(facts: TurnRuntimeFacts | null | undefined, attempt: { engine: string; model: string; effort: string; modelBy?: "skill" }): RuntimeSources | null {
  const layer = facts?.layer;
  if (!facts || !layer) return null;
  const moved = attempt.engine !== facts.turn.engine;
  const keep = (key: "model" | "effort"): RuntimeSource =>
    (moved && attempt[key] !== facts.turn[key] ? "failover" : sourceOf(key, attempt[key], facts, layer));
  return {
    engine: moved ? "failover" : sourceOf("engine", attempt.engine, facts, layer),
    model: attempt.modelBy === "skill" ? "skill" : keep("model"),
    effort: keep("effort"),
  };
}

/**
 * What a new session in this thread would start on, for an attempt whose engine is kept from its
 * session's start (`set_by.engine` "session"): the layer's own answer (readThreadRuntime `keeps`,
 * the one `change_setting` words after a reset), never a second reading. Null otherwise. The
 * layer never reads a model or an effort as "session", so only the engine carries one.
 */
export function newSessionStart(facts: TurnRuntimeFacts | null | undefined, sources: RuntimeSources | null): SessionKeeps | null {
  return sources?.engine === "session" ? facts?.layer?.keeps ?? null : null;
}
