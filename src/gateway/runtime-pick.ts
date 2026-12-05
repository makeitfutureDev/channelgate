// A runtime pick a door already resolved, handed to the settings layer (src/gateway/settings/).
//
// Some doors decide for themselves which license a pick means before anything is written: a
// picker with a license step behind its harness button, a settings page's License and "also use"
// controls, a model shortcut, the harness-switch card, the `claude` / `codex` directive,
// `/resume`. What they hand over is what they resolved — a SELECTION (the license to run on and
// the licenses a turn may move to), and beside it a model and an effort — and the layer stores
// that selection as it is (settings/runtime.ts `resolvedByDoor`, the one hand-over the layer
// has): this file words it as the changes the layer reads (`resolvedChanges`) and turns the
// layer's refusal into an error for doors that answer with one (`changeRuntime`). Nothing here
// decides who may change what, which model a license takes or what a level keeps: that is the
// layer's, the same on every door.
import { RUNTIME_EFFORT, RUNTIME_LICENSE, RUNTIME_MODEL, resolvedByDoor } from "./settings/runtime.ts";
import { changeSettings } from "./settings/service.ts";
import type { DoorContext, SettingChange, SettingDoor, SettingOutcome, SettingRefusal, SettingsChangeRequest } from "./settings/types.ts";

/** What a level stores as its selection: `engine` "" follows the level above. */
export type RuntimeSelection = { engine: string; licensePool?: unknown };
/** What one pick stores: only what it names is handed over, and only that is written. */
export type RuntimePick = { selection?: RuntimeSelection; model?: string; effort?: string };

/**
 * What a door resolved, as the changes that store exactly it. A selection goes where the license
 * goes, whole: its license and its pool as the door resolved them — Any license beside a license
 * that is not the harness's first, a pool naming a license that cannot run right now — never
 * read again against what is usable at this moment. A model or an effort that is not named
 * beside a selection stays while it still fits (the layer's rule, settings/runtime.ts
 * keepWhatStillFits), and a named model must be one the license that will run can serve.
 */
export function resolvedChanges(picked: RuntimePick): SettingChange[] {
  const changes: SettingChange[] = [];
  if (picked.selection) {
    const engine = String(picked.selection.engine || "");
    changes.push({ key: RUNTIME_LICENSE, value: resolvedByDoor({ engine, licensePool: engine ? picked.selection.licensePool ?? "" : "" }) });
  }
  if (picked.model !== undefined) changes.push({ key: RUNTIME_MODEL, value: resolvedByDoor(String(picked.model || "")) });
  if (picked.effort !== undefined) changes.push({ key: RUNTIME_EFFORT, value: resolvedByDoor(String(picked.effort || "")) });
  return changes;
}

/** The layer refused a change: `message` is the refusal's own text, to be shown as it is. */
export class RuntimeChangeRefused extends Error {
  readonly code = "setting_refused";
  readonly refusal: SettingRefusal;
  constructor(refusal: SettingRefusal) {
    super(refusal.text);
    this.name = "RuntimeChangeRefused";
    this.refusal = refusal;
  }
}

/** `changeSettings` for a door that answers a refusal by throwing it. */
export async function changeRuntime(request: SettingsChangeRequest, door: DoorContext): Promise<SettingOutcome[]> {
  const result = await changeSettings(request, door);
  if (!result.ok) throw new RuntimeChangeRefused(result.refusal);
  return result.changed;
}

/**
 * The admission of a door that acts on a message its intake already admitted (authorization,
 * then the conversation's access policy, both before anything in the message is acted on), in
 * the same call: there is nothing left for the door to prove.
 */
export const admittedByIntake = async (): Promise<void> => {};

/**
 * One change to a session's pin made by a message or a card click that an intake admitted for
 * `actor`. `meta` is the conversation's record as that intake resolved it for the message.
 */
export function changeSessionPin(at: { channelId: string; slug: string; threadKey: string; meta: Record<string, unknown>; actor: string }, changes: SettingChange[], door: { door: SettingDoor; source: string }): Promise<SettingOutcome[]> {
  return changeRuntime({ scope: "thread", target: { channelId: at.channelId, slug: at.slug, sessionKey: at.threadKey, meta: at.meta }, changes }, {
    ...door, surface: "shared", admission: admittedByIntake,
    actor: { accountId: at.actor, principal: "person", trusted: true },
  });
}
