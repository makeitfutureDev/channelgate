// A runtime pick a door already resolved, handed to the settings layer (src/gateway/settings/).
//
// Some doors decide for themselves which license a pick means before anything is stored: a
// picker with a license step behind its harness button, the Settings page's License and "also
// use" controls, a model shortcut, the harness-switch card, `/resume`. What they hand over is a
// SELECTION — the license to run on and the licenses a turn may move to — and the layer stores
// it: this file words that selection as the changes the layer reads (`selectionChanges`) and
// turns the layer's refusal into an error for doors that answer with one (`changeRuntime`).
// Nothing here decides who may change what, or what is kept beside the selection: that is the
// layer's, under the door's own DoorPreserve.
import { isHarnessId, readLicensePool } from "../engines/license-state.js";
import { harnessOf } from "../engines/registry.js";
import { LICENSE_POOL_ANY } from "./license-pool.js";
import { RUNTIME_HARNESS, RUNTIME_LICENSE } from "./settings/runtime.ts";
import { changeSettings } from "./settings/service.ts";
import type { DoorContext, DoorPreserve, SettingChange, SettingDoor, SettingOutcome, SettingRefusal, SettingsChangeRequest } from "./settings/types.ts";

/** What a level stores as its selection: `engine` "" follows the level above. */
export type RuntimeSelection = { engine: string; licensePool?: unknown };

/**
 * A resolved selection as the harness and license changes that store exactly it.
 *   no license          → no pin: the level follows the one above;
 *   "any"               → the harness with Any license;
 *   a harness's license → the harness, that license first and the ones to move to after it;
 *   any other engine id → named where the harness goes: exactly that license, nothing to move to.
 */
export function selectionChanges(selection: RuntimeSelection): SettingChange[] {
  const engine = String(selection.engine || "");
  if (!engine) return [{ key: RUNTIME_HARNESS, value: "" }];
  const pool = (readLicensePool as (value: unknown) => "" | "any" | string[])(selection.licensePool);
  const harness = (harnessOf as (engine: string) => string)(engine);
  if (!isHarnessId(harness) || (!pool && !isHarnessId(engine))) return [{ key: RUNTIME_HARNESS, value: engine }];
  return [
    { key: RUNTIME_HARNESS, value: harness },
    { key: RUNTIME_LICENSE, value: pool === LICENSE_POOL_ANY ? [LICENSE_POOL_ANY] : [engine, ...pool] },
  ];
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
export function changeSessionPin(at: { channelId: string; slug: string; threadKey: string; meta: Record<string, unknown>; actor: string }, changes: SettingChange[], door: { door: SettingDoor; source: string; preserve: DoorPreserve }): Promise<SettingOutcome[]> {
  return changeRuntime({ scope: "thread", target: { channelId: at.channelId, slug: at.slug, sessionKey: at.threadKey, meta: at.meta }, changes }, {
    ...door, surface: "shared", admission: admittedByIntake,
    actor: { accountId: at.actor, principal: "person", trusted: true },
  });
}
