// Slack's doors onto what a conversation or one of its threads runs on (harness, license, model,
// effort): the /model wizard, the Settings page's runtime controls, the model and effort
// shortcuts typed in a message, and `/resume`. Each is a DOOR of the settings layer
// (src/gateway/settings/): this file builds the door's context — who acts, the door's own proof
// that they are in the conversation right now, whether its surface is private — and hands the
// layer what the door picked. Who may change it, the write itself and its audit row are the
// layer's. (The harness-switch card and the `claude` / `codex` directive are the same on every
// chat system: src/platforms/harness-switch-choice.ts, src/gateway/engine-directive.ts.)
import { effectiveMeta } from "../gateway/effective-meta.js";
import { admittedByIntake, changeRuntime, selectionChanges, type RuntimeSelection } from "../gateway/runtime-pick.ts";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_MODEL } from "../gateway/settings/runtime.ts";
import type { DoorContext, DoorPreserve, SettingChange, SettingDoor, SettingOutcome } from "../gateway/settings/types.ts";
import { getThreadEngine } from "../gateway/thread-engine.js";

export type SlackRuntimeDoor = "wizard" | "settings" | "shortcut" | "resume";

// What each Slack door did before the layer where another door did something else. Every field
// is deleted by the owner decision DoorPreserve names for it. On all of them a change made while
// the session works applies from its next turn. The wizard and the Settings page check a pick
// against the list they offered before they hand it over, so the layer's own effort check is the
// harness's list: it never refuses a level those doors accepted.
const KEPT: Record<SlackRuntimeDoor, DoorPreserve> = {
  // The wizard keeps a session's effort while the harness knows it, and takes a model that is
  // one the license lists or a name of a known shape.
  wizard: { whenBusy: "next-turn", effortKeep: "engine", modelCheck: "offered-and-shape", effortCheck: "listed" },
  // The Settings page keeps an effort while it fits the model that will run, and lists models
  // without refreshing them.
  settings: { whenBusy: "next-turn", effortKeep: "model", modelCheck: "belongs", effortCheck: "listed", staleModelList: true },
  // A shortcut names its own model and effort: nothing is kept. The pipeline's own engine check
  // ran before the pick was handed over.
  shortcut: { whenBusy: "next-turn", effortKeep: "replace", modelCheck: "belongs", engineCheck: "door", staleModelList: true },
  // `/resume` pins the license whose directory holds the adopted session, found by the lookup.
  resume: { whenBusy: "next-turn", effortKeep: "engine", modelCheck: "belongs", engineCheck: "door", staleModelList: true },
};
const DOORS: Record<SlackRuntimeDoor, { door: SettingDoor; source: string; surface: DoorContext["surface"] }> = {
  // A wizard card posted in a thread is a message everybody there sees.
  wizard: { door: "menu", source: "slack-runtime-picker", surface: "shared" },
  settings: { door: "menu", source: "slack-settings", surface: "private" },
  shortcut: { door: "command", source: "slack-shortcut", surface: "shared" },
  resume: { door: "command", source: "slack-resume", surface: "shared" },
};

/**
 * The context of one Slack door. `admission` is that door's own check of the acting person,
 * repeated by the layer right before it writes; the doors a message opens were admitted by the
 * intake that is handling that message. `ephemeral`: the wizard as only its owner sees it.
 */
export function slackRuntimeDoor(kind: SlackRuntimeDoor, who: { actor: string; admission?: () => Promise<void>; ephemeral?: boolean }): DoorContext {
  return {
    ...DOORS[kind],
    ...(who.ephemeral ? { surface: "private" as const } : {}),
    actor: { accountId: who.actor, principal: "person", trusted: true },
    admission: who.admission || admittedByIntake,
    preserve: KEPT[kind],
  };
}

type Where = { scope: "thread" | "channel"; channelId: string; slug: string; threadKey?: string; meta: Record<string, unknown> };
/** What one click or message stores: only what it names is handed over. */
type Picked = { selection?: RuntimeSelection; model?: string; effort?: string };

/**
 * Store what a Slack door picked. `selection` replaces the level's license selection; a model or
 * an effort named beside it is stored as named. Without a selection the level keeps its own: a
 * conversation its stored default, a thread its pin — and a thread with no pin stays without
 * one (a model picked there must not pin the harness the thread happens to run on).
 * Throws RuntimeChangeRefused with the layer's own words.
 */
export async function storeSlackRuntime(door: DoorContext, at: Where, picked: Picked): Promise<SettingOutcome[]> {
  const thread = at.scope === "thread";
  const changes: SettingChange[] = [];
  if (picked.selection) changes.push(...selectionChanges(picked.selection));
  else if (thread && picked.model !== undefined && !(await (getThreadEngine as (slug: string, key: string) => Promise<string>)(at.slug, String(at.threadKey || "")))) changes.push({ key: RUNTIME_HARNESS, value: "" });
  if (picked.model !== undefined) changes.push({ key: RUNTIME_MODEL, value: picked.model });
  if (picked.effort !== undefined) changes.push({ key: RUNTIME_EFFORT, value: picked.effort });
  return changeRuntime({
    scope: at.scope,
    // A thread is read against what its conversation runs on, the way its turns read it (a
    // template-managed direct message takes its default from the template). The conversation's
    // own default is read from its stored record by the layer.
    target: { channelId: at.channelId, slug: at.slug, ...(thread ? { sessionKey: String(at.threadKey || ""), meta: (effectiveMeta as (meta: unknown) => Record<string, unknown>)(at.meta) } : {}) },
    changes,
  }, door);
}
