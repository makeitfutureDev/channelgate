// The settings registry: every setting a door can show or change is declared ONCE, as a
// definition (./types.ts SettingDefinition), and registered here. Only a setting that has a
// definition exists for any door: nothing lists, reads or changes a stored field by its name.
//
// Registration fails closed. A definition must name what each of the six doors does with it, so
// a new door or a new setting cannot be reachable by omission.
import { ACCESS_SETTINGS } from "./access.ts";
import { POLICY_SETTINGS } from "./policy.ts";
import { POSTURE_SETTINGS } from "./posture.ts";
import { PERSONAL_SETTINGS } from "./personal.ts";
import { RUNTIME_SETTINGS } from "./runtime.ts";
import { WORKSPACE_SETTINGS } from "./workspace.ts";
import { DIRECTORY_SETTINGS } from "./directory.ts";
import { VPN_SETTINGS } from "./vpn.ts";
import type { SettingDefinition, SettingDoor, SettingValue } from "./types.ts";

export const SETTING_DOORS: readonly SettingDoor[] = Object.freeze(["command", "menu", "activity", "admin", "voice", "tool"]);

function assertDefinition(definition: SettingDefinition): void {
  if (!/^[a-z][a-z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/.test(String(definition?.key || ""))) throw new Error(`Invalid setting key: ${JSON.stringify(definition?.key)}`);
  const doors: Partial<Record<string, unknown>> = definition.doors || {};
  const missing = SETTING_DOORS.filter((door) => !Object.hasOwn(doors, door) || doors[door] == null);
  if (missing.length) throw new Error(`Setting ${definition.key} does not say what the ${missing.join(", ")} door${missing.length === 1 ? " does" : "s do"} with it: every definition names all six doors.`);
  const unknown = Object.keys(doors).filter((door) => !(SETTING_DOORS as readonly string[]).includes(door));
  if (unknown.length) throw new Error(`Setting ${definition.key} names a door that does not exist: ${unknown.join(", ")}.`);
  if (!definition.scopes?.length) throw new Error(`Setting ${definition.key} declares no scope.`);
  if (definition.removableOnShared && definition.kind !== "secret") throw new Error(`Setting ${definition.key} is no secret: removableOnShared is for a secret only.`);
}

/** Declare one setting with its own value type; the registry holds them all alike. */
export function defineSetting<V extends SettingValue>(definition: SettingDefinition<V>): SettingDefinition {
  const erased = definition as unknown as SettingDefinition;
  assertDefinition(erased);
  return Object.freeze(erased);
}

export function createSettingsRegistry(definitions: readonly SettingDefinition[]) {
  const byKey = new Map<string, SettingDefinition>();
  const byCommand = new Map<string, SettingDefinition>();
  for (const definition of definitions) {
    assertDefinition(definition);
    if (byKey.has(definition.key)) throw new Error(`Setting ${definition.key} is declared twice.`);
    byKey.set(definition.key, definition);
    for (const name of definition.command ? [definition.command.name, ...(definition.command.aliases || [])] : []) {
      if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(`Invalid command name on setting ${definition.key}: ${name}`);
      if (byCommand.has(name)) throw new Error(`Command /${name} is declared by two settings: ${byCommand.get(name)!.key} and ${definition.key}.`);
      byCommand.set(name, definition);
    }
  }
  const all = Object.freeze([...byKey.values()]);
  return {
    // Own keys only: a key arrives as a string from a request body, and "constructor" is no setting.
    get: (key: string): SettingDefinition | null => byKey.get(String(key ?? "")) || null,
    all: (): readonly SettingDefinition[] => all,
    inGroup: (group: SettingDefinition["group"]): SettingDefinition[] => all.filter((definition) => definition.group === group),
    /** The typed commands the definitions declare, each with the setting it changes. */
    commands: (): { name: string; aliases: readonly string[]; usage: string; setting: string }[] => all.filter((definition) => definition.command)
      .map((definition) => ({ name: definition.command!.name, aliases: definition.command!.aliases || [], usage: definition.command!.usage, setting: definition.key })),
  };
}
export type SettingsRegistry = ReturnType<typeof createSettingsRegistry>;

/** Every setting this build declares. Catalogued settings without a definition exist for no door. */
export const SETTINGS = createSettingsRegistry([...RUNTIME_SETTINGS, ...POSTURE_SETTINGS, ...ACCESS_SETTINGS, ...POLICY_SETTINGS, ...WORKSPACE_SETTINGS, ...DIRECTORY_SETTINGS, ...VPN_SETTINGS, ...PERSONAL_SETTINGS]);
