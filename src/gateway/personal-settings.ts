// What every door hands the settings layer when a person changes their OWN settings (the
// definitions and the one writer are ./settings/personal.ts). A door names itself, the verified
// account acting, whether its surface is private and its own admission; this file turns that into
// the layer's door and the change into the layer's request, and nothing more. Who may change what
// is the layer's rule (`self`), the same on every door.
import { changeSettings } from "./settings/service.ts";
import type { DoorContext, SettingActor, SettingDoor, SettingRefusal, SettingsChangeResult } from "./settings/types.ts";

export interface PersonalDoor {
  door: SettingDoor;
  /** The audit label of the door ("app_home", "activity_settings", "teams_settings", …). */
  source: string;
  /** The verified account acting. */
  accountId: string;
  principal?: SettingActor["principal"];
  trusted?: boolean;
  origin?: SettingActor["origin"];
  surface: "private" | "shared";
  /** The door's own proof the account may still act here; throws its own refusal. */
  admission?: () => Promise<void>;
}

export function personalDoor(input: PersonalDoor): DoorContext {
  return {
    door: input.door, source: input.source, surface: input.surface,
    actor: { accountId: input.accountId, principal: input.principal || "person", trusted: input.trusted !== false, ...(input.origin ? { origin: input.origin } : {}) },
    admission: input.admission || (async () => {}),
  };
}

/**
 * Change some of a person's own settings, by key. `userId` names the person: the acting account
 * itself unless the admin console acts. A key left `undefined` is not sent.
 */
export function changePersonalSettings(door: DoorContext, changes: Record<string, unknown>, userId = ""): Promise<SettingsChangeResult> {
  const sent = Object.entries(changes).filter(([, value]) => value !== undefined).map(([key, value]) => ({ key, value }));
  return changeSettings({ target: userId ? { userId } : {}, scope: "person", changes: sent }, door);
}

/** A refusal as an Error carrying the setting it is about, for a door that answers by throwing. */
export class PersonalSettingRefused extends Error {
  readonly refusal: SettingRefusal;
  constructor(refusal: SettingRefusal) {
    super(refusal.text);
    this.name = "PersonalSettingRefused";
    this.refusal = refusal;
  }
}

/** The result's change, or the refusal thrown. */
export async function changePersonalSettingsOrThrow(door: DoorContext, changes: Record<string, unknown>, userId = ""): Promise<Extract<SettingsChangeResult, { ok: true }>> {
  const result = await changePersonalSettings(door, changes, userId);
  if (!result.ok) throw new PersonalSettingRefused(result.refusal);
  return result;
}
