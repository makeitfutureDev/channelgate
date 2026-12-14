// How the settings layer says a setting in plain words: one line per setting, the read-back
// sentence a door speaks before it commits, the line posted after a change, and the refusal for
// a change made on stale values. A door with its own cards and wording keeps them; these are for
// the doors that have none (a typed command, the voice agent, a tool's answer).
//
// A secret is never worded from its value: all that is ever said is whether one is set.
import type { LevelDefault, SecretState, SessionFollowed, SettingOutcome, SettingScope, SettingValue, SettingView } from "./types.ts";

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

const SOURCES: Record<Exclude<NonNullable<SettingView["inheritedFrom"]>, "session">, string> = { channel: "the conversation", template: "its template", gateway: "the gateway default" };
const DEFAULTS: Record<LevelDefault["from"], string> = { channel: "the conversation’s default", template: "its template’s default", gateway: "the gateway default" };

/**
 * Said of a value a session keeps from the engine session it already has (inheritedFrom
 * "session"): a session with no pin stays on the license that started it, so the default above
 * it is named beside it, never as where the value comes from.
 */
export function sessionKeepsText(levelDefault?: LevelDefault, session = "session"): string {
  return `this ${session} started on it and keeps it${levelDefault ? `; ${DEFAULTS[levelDefault.from]} is ${valueText(levelDefault.effective)}` : ""}`;
}

/**
 * One setting in one line: "Model: gpt-6-sol", "Effort: high (from the conversation)", "API key: set",
 * "Harness: codex (this session started on it and keeps it; the conversation’s default is claude)".
 */
export function settingSaid(setting: Pick<SettingView, "label" | "value" | "effective" | "inheritedFrom" | "levelDefault">): string {
  if (isSecretState(setting.value) || !setting.inheritedFrom) return `${setting.label}: ${valueText(setting.value)}`;
  if (setting.inheritedFrom === "session") return `${setting.label}: ${valueText(setting.effective)} (${sessionKeepsText(setting.levelDefault)})`;
  return `${setting.label}: ${valueText(setting.effective)} (from ${SOURCES[setting.inheritedFrom]})`;
}

const SESSION_STAYS_LEAD = "This session has no harness or license of its own now, but it started on";
/**
 * Said with a change that left a session without a harness or license of its own while its live
 * engine session keeps another one than the default: the change is stored, the session does not
 * move by it. `kept` and `default_` are the harness or license as a setting says them.
 */
export function sessionStaysText(kept: string, default_: string, from: LevelDefault["from"]): string {
  return `${SESSION_STAYS_LEAD} ${kept} and keeps it: its next message still runs on ${kept}, not on ${DEFAULTS[from]} (${default_}). To move it, set its harness or license to ${default_} for this session.`;
}
/** Whether a note is sessionStaysText's: a door that leads with what the person must hear reads it. */
export const isSessionStaysNote = (note: string): boolean => note.startsWith(SESSION_STAYS_LEAD);

/**
 * What a prepared change would do, as one sentence a door reads back before it commits.
 * `session`: what a conversation's change would do to the session it is made from, which is
 * said also when the conversation's default itself would stay as it is.
 */
export function readBack(outcomes: readonly SettingOutcome[], session?: SessionFollowed): string {
  const would = session ? sessionWouldFollowText(session) : "";
  if (!outcomes.length) return would ? `The conversation’s default already is that. ${would}` : "Nothing would change.";
  return [`Change ${outcomes.map((outcome) => `${outcome.label} from ${valueText(outcome.from)} to ${valueText(outcome.to)}`).join("; ")}.`, would].filter(Boolean).join(" ");
}

const PANEL_FROM: Record<Exclude<NonNullable<SettingView["inheritedFrom"]>, "session">, string> = { channel: "the conversation", template: "the conversation's template", gateway: "the gateway" };
const PANEL_FOLLOW: Record<SettingScope, string> = { thread: "the conversation", channel: "the gateway", person: "the gateway", gateway: "the gateway" };
/**
 * One setting's value as the Activity page's thread Settings panel shows it
 * (src/web/activity-settings-panel.ts), in words a voice can say: the chosen option's label (a
 * harness's display name, a model's display label) rather than its id, "(default from …)" for an
 * inherited value, and "default (follows …)" where nothing is stored and nothing is inherited
 * (an effort left to the model). A value no option lists is said as it is stored.
 */
export function panelValueText(view: Pick<SettingView, "scope" | "value" | "effective" | "inheritedFrom" | "options">): string {
  const labelOf = (value: SettingValue): string => (Array.isArray(value) ? value : typeof value === "string" ? [value] : [])
    .filter(Boolean).map((part) => (view.options || []).find((option) => option.value === part)?.label || String(part)).join(", ");
  if (!view.inheritedFrom) {
    const own = labelOf(view.value);
    return own || `default (follows ${PANEL_FOLLOW[view.scope]})`;
  }
  const effective = labelOf(view.effective);
  if (!effective) return `default (follows ${PANEL_FOLLOW[view.scope]})`;
  if (view.inheritedFrom === "session") return `${effective} (this thread started on it and keeps it)`;
  return `${effective} (default from ${PANEL_FROM[view.inheritedFrom]})`;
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

/**
 * What a changed conversation default did to the session it was made from, as one sentence.
 * `session` is the surface's word for a session (Slack: thread).
 */
export function sessionFollowedText(followed: SessionFollowed, session = "session"): string {
  switch (followed.kind) {
    case "follows": return `This ${session}’s own harness, license, model and effort were cleared: it follows the conversation’s default now.`;
    case "values": return `This ${session}’s own model and effort were cleared: it follows the conversation’s default for them now.`;
    case "moved": return `This ${session} was started on another license, so it is now set to ${followed.selection} itself and starts a fresh session there with its next message.`;
    default: { const unknown: never = followed; return unknown; }
  }
}

/** The same three, before the change is made: what a read-back says the session would lose. */
export function sessionWouldFollowText(followed: SessionFollowed, session = "session"): string {
  switch (followed.kind) {
    case "follows": return `This ${session}’s own harness, license, model and effort would be cleared, so it follows the conversation’s default.`;
    case "values": return `This ${session}’s own model and effort would be cleared, so it follows the conversation’s default for them.`;
    case "moved": return `This ${session} was started on another license, so it would be set to ${followed.selection} itself and start a fresh session there with its next message.`;
    default: { const unknown: never = followed; return unknown; }
  }
}

/**
 * Said in place of the above when the conversation's default was stored and the session's own
 * rows could not be written after it: the answer is the stored change, never a failure.
 */
export const SESSION_NOT_FOLLOWED = "This session could not be set to follow the new default: it keeps its own choice for now. Change it for this session to make it follow.";

/** The same for a side effect whose writer has no words of its own. */
export const EFFECT_FAILED = "The change is stored, but a step that follows it failed.";

/** A change made on values that are no longer the stored ones, where the store has no wording of its own. */
export function staleText(scope: SettingScope): string {
  return `The settings of ${WHERE[scope]} changed while you were choosing. Look at them again before applying your changes.`;
}
