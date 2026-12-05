// Slack's doors onto what a conversation or one of its threads runs on (harness, license, model,
// effort): the /model wizard, the Settings page's runtime controls, the model and effort
// shortcuts typed in a message, and `/resume`. Each is a DOOR of the settings layer
// (src/gateway/settings/): this file builds the door's context — who acts, the door's own proof
// that they are in the conversation right now, whether its surface is private — and hands the
// layer what the door picked. Who may change it, the write itself and its audit row are the
// layer's. (The harness-switch card and the `claude` / `codex` directive are the same on every
// chat system: src/platforms/harness-switch-choice.ts, src/gateway/engine-directive.ts.)
import { effectiveMeta } from "../gateway/effective-meta.js";
import { admittedByIntake, changeRuntime, resolvedChanges, type RuntimePick } from "../gateway/runtime-pick.ts";
import type { DoorContext, DoorPreserve, SettingDoor, SettingOutcome } from "../gateway/settings/types.ts";

export type SlackRuntimeDoor = "wizard" | "settings" | "shortcut" | "resume";

// What each Slack door did before the layer where another door did something else. Every field
// is deleted by the owner decision DoorPreserve names for it. On all of them a change made while
// the session works applies from its next turn, and the check that a named license can run is
// the door's own, made before the pick is handed over (the wizard and the Settings page whenever
// a pick names a license, the pipeline for a shortcut, the session lookup for `/resume`): the
// layer runs no second one, so a pick that names none — a model or an effort on a thread whose
// pin was switched off since — is stored as it always was.
// Every one of these doors hands over what it resolved (runtime-pick.ts): `modelCheck`,
// `effortCheck` and `staleModelList` name the checks the door itself makes of a model and an
// effort and the list it offers, which the layer therefore does not make again.
const KEPT: Record<SlackRuntimeDoor, DoorPreserve> = {
  // The wizard keeps a session's effort while the harness knows it, and takes a model that is
  // one the license lists or a name of a known shape.
  wizard: { effortKeep: "engine", modelCheck: "offered-and-shape", effortCheck: "listed", engineCheck: "door" },
  // The Settings page keeps an effort while it fits the model that will run, and lists models
  // without refreshing them.
  settings: { effortKeep: "model", modelCheck: "belongs", effortCheck: "listed", engineCheck: "door", staleModelList: true },
  // A shortcut names its own model and effort: nothing is kept.
  shortcut: { effortKeep: "replace", modelCheck: "belongs", engineCheck: "door", staleModelList: true },
  // `/resume` pins the license whose directory holds the adopted session, found by the lookup.
  resume: { effortKeep: "engine", modelCheck: "belongs", engineCheck: "door", staleModelList: true },
};
const DOORS: Record<SlackRuntimeDoor, { door: SettingDoor; source: string; surface: DoorContext["surface"] }> = {
  // A wizard card posted in a thread is a message everybody there sees.
  wizard: { door: "menu", source: "slack-runtime-picker", surface: "shared" },
  settings: { door: "menu", source: "slack-settings", surface: "private" },
  shortcut: { door: "command", source: "slack-shortcut", surface: "shared" },
  resume: { door: "command", source: "slack-resume", surface: "shared" },
};

type Admission = () => Promise<void>;
/** A click: the door's own check of the clicker, repeated by the layer right before it writes. */
type Clicked = { actor: string; admission: Admission; ephemeral?: boolean };
/** A message: its author was admitted by the intake that is handling it, in the same call. */
type Typed = { actor: string };

/**
 * The context of one Slack door. A door a click opens (the wizard, the Settings page) must hand
 * over its own check of the clicking person: there is no default, because nothing else has
 * admitted them. A door a message opens was admitted by the intake that is handling that
 * message. `ephemeral`: the wizard as only its owner sees it.
 */
export function slackRuntimeDoor(kind: "wizard" | "settings", who: Clicked): DoorContext;
export function slackRuntimeDoor(kind: "shortcut" | "resume", who: Typed): DoorContext;
export function slackRuntimeDoor(kind: SlackRuntimeDoor, who: Typed & Partial<Clicked>): DoorContext {
  const clicked = kind === "wizard" || kind === "settings";
  if (clicked && typeof who.admission !== "function") throw new TypeError(`The Slack ${kind} door needs its own admission of the clicking person.`);
  return {
    ...DOORS[kind],
    ...(who.ephemeral ? { surface: "private" as const } : {}),
    actor: { accountId: who.actor, principal: "person", trusted: true },
    admission: clicked ? who.admission as Admission : admittedByIntake,
    preserve: KEPT[kind],
  };
}

type Where = { scope: "thread" | "channel"; channelId: string; slug: string; threadKey?: string; meta: Record<string, unknown> };

/**
 * Store what a Slack door picked, exactly as the door resolved it (runtime-pick.ts): a selection
 * replaces the level's license selection, a model or an effort is stored as named, and what the
 * pick does not name is not written — a model picked on a thread with no pin leaves it without
 * one. Throws RuntimeChangeRefused with the layer's own words.
 */
export async function storeSlackRuntime(door: DoorContext, at: Where, picked: RuntimePick): Promise<SettingOutcome[]> {
  const thread = at.scope === "thread";
  return changeRuntime({
    scope: at.scope,
    // A thread is read against what its conversation runs on, the way its turns read it (a
    // template-managed direct message takes its default from the template). The conversation's
    // own default is read from its stored record by the layer.
    // A conversation's default picked from inside a thread names that thread, so the layer
    // applies the default to it too (settings/runtime.ts sessionFollowsDefault).
    target: { channelId: at.channelId, slug: at.slug, ...(thread ? { sessionKey: String(at.threadKey || ""), meta: (effectiveMeta as (meta: unknown) => Record<string, unknown>)(at.meta) }
      : at.threadKey ? { sessionKey: String(at.threadKey) } : {}) },
    changes: resolvedChanges(picked),
  }, door);
}
