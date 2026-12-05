// How the settings layer says a setting in plain words: one line per setting, the read-back
// sentence a door speaks before it commits, the line posted after a change, and the refusal for
// a change made on stale values. A door with its own cards and wording keeps them; these are for
// the doors that have none (a typed command, the voice agent, a tool's answer).
//
// A secret is never worded from its value: all that is ever said is whether one is set.
import type { SecretState, SettingOutcome, SettingScope, SettingValue, SettingView } from "./types.ts";

const isSecretState = (value: unknown): value is SecretState =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value) && typeof (value as SecretState).configured === "boolean";

/** All that may leave the layer of a secret's value, whatever a definition returned for it. */
export function secretState(value: unknown): SecretState {
  if (isSecretState(value)) return { configured: value.configured };
  return { configured: typeof value === "string" ? value.length > 0 : Boolean(value) };
}

function valueText(value: SettingValue, unset = "default"): string {
  if (isSecretState(value)) return value.configured ? "set" : "not set";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (Array.isArray(value)) return value.length ? value.join(", ") : unset;
  return value || unset;
}

const SOURCES: Record<NonNullable<SettingView["inheritedFrom"]>, string> = { channel: "the conversation", template: "its template", gateway: "the gateway default" };

/** One setting in one line: "Model: gpt-6-sol", "Effort: high (from the conversation)", "API key: set". */
export function settingSaid(setting: Pick<SettingView, "label" | "value" | "effective" | "inheritedFrom">): string {
  if (isSecretState(setting.value) || !setting.inheritedFrom) return `${setting.label}: ${valueText(setting.value)}`;
  return `${setting.label}: ${valueText(setting.effective)} (from ${SOURCES[setting.inheritedFrom]})`;
}

/** What a prepared change would do, as one sentence a door reads back before it commits. */
export function readBack(outcomes: readonly SettingOutcome[]): string {
  if (!outcomes.length) return "Nothing would change.";
  return `Change ${outcomes.map((outcome) => `${outcome.label} from ${valueText(outcome.from)} to ${valueText(outcome.to)}`).join("; ")}.`;
}

/** The settings of one scope, one per line. */
export function settingsStatus(views: readonly SettingView[]): string {
  return views.map((view) => view.said).join("\n");
}

const WHERE: Record<SettingScope, string> = { thread: "this session", channel: "this conversation", person: "your account", gateway: "the gateway" };

/** The line posted in the thread or conversation after a change. */
export function changedNotice(outcomes: readonly SettingOutcome[], scope: SettingScope): string {
  return `Settings changed for ${WHERE[scope]}: ${outcomes.map((outcome) => `${outcome.label} is now ${valueText(outcome.to)}`).join("; ")}.`;
}

/**
 * Said with a change that was stored while its session had work: nothing is refused for that, on
 * any door.
 */
export const WHILE_WORKING = "This session is working: the request that is running finishes on what it started with. Requests already queued here, and every later message, use the new setting.";

/** A change made on values that are no longer the stored ones, where the store has no wording of its own. */
export function staleText(scope: SettingScope): string {
  return `The settings of ${WHERE[scope]} changed while you were choosing. Look at them again before applying your changes.`;
}
