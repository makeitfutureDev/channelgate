// What a Teams or Google Chat runtime control offers, read from the settings layer
// (src/gateway/settings/service.ts settingOptions for runtime.harness, runtime.license,
// runtime.model and runtime.effort): the General card's runtime rows
// (conversation-settings/general.ts), the Teams /model card (msteams/controls.js) and the Google Chat
// /model dialog (googlechat/model-dialog.ts). Each asks through the door its own save goes
// through, under a draft of the picks made so far; none decides a list of its own.
import { harnessOf, modelsForEngine } from "../engines/registry.js";
import { MODEL_REFRESH_BUDGET_MS } from "../engines/model-refresh.ts";
import { LICENSE_POOL_ANY, licensePicker } from "../gateway/license-pool.js";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } from "../gateway/settings/runtime.ts";
import type { SettingOption, SettingValue } from "../gateway/settings/types.ts";

type Json = Record<string, any>;
export interface Choice { label: string; value: string }
export interface LicenseEntry { id: string; label: string }
/** The license step of one control, in the shape conversation-settings/general.ts licenseStepRows draws. */
export interface LicenseStep { show: boolean; licenses: LicenseEntry[]; selected: string; also: string[]; others: LicenseEntry[] }
/** One setting's list at the control's scope, under `draft`, on the control's door. */
export type ReadRuntimeOptions = (key: string, draft: Record<string, SettingValue>) => Promise<SettingOption[]>;

// license-pool.js and registry.js are JavaScript whose defaulted parameters TypeScript reads as empty shapes.
const picker = licensePicker as unknown as (input: { harness: string; meta: Json; engine: string; pool: unknown }) => { selected: string; also: string[] };
const registryModels = modelsForEngine as unknown as (engine: string) => Choice[];

/** The draft that says which license a control is on: its model and effort lists are that license's (settings/runtime.ts draftEngine). */
export const onLicense = (engine: string): Record<string, SettingValue> => ({ [RUNTIME_HARNESS]: harnessOf(engine), [RUNTIME_LICENSE]: [engine] });

/**
 * The entries of a layer's list a control offers: never one only an approval card accepts (these
 * controls post none), nor a stored value the person could not choose again (`locked`): each
 * control shows its stored value itself.
 */
export const choosable = (listed: unknown): SettingOption[] => (Array.isArray(listed) ? listed as SettingOption[] : []).filter((entry) => entry && !entry.card && !entry.locked);

/**
 * A list the layer answers before `deadline`, else null. The layer's model list is the provider's
 * current one (it refreshes it); a card is the answer to one webhook call, so that answer is waited
 * for only until the deadline (engines/model-refresh.ts) and a late one leaves the list the
 * registry holds. The refresh goes on behind the card.
 */
export async function answeredWithin<T>(deadline: number, asked: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); timer.unref?.(); });
  asked.catch(() => {});
  try { return await Promise.race([asked, late]); } finally { clearTimeout(timer); }
}

/**
 * The license step of a control from the layer's license list for its harness ("Any license"
 * first, then the license ids; empty while the harness has a single license usable here, and then
 * there is no step). What the License control holds and the further licenses beside it keep the
 * meaning of the selection stored at that level (`engine`, `pool`).
 */
export function licenseStep(listed: unknown, { meta, engine, pool }: { meta: Json; engine: string; pool: unknown }): LicenseStep {
  const licenses = choosable(listed).filter((entry) => entry.value !== LICENSE_POOL_ANY).map(({ value, label }) => ({ id: value, label }));
  if (!licenses.length) return { show: false, licenses: [], selected: "", also: [], others: [] };
  const stored = picker({ harness: harnessOf(engine), meta, engine, pool }), ids = licenses.map((item) => item.id);
  const selected = stored.selected === LICENSE_POOL_ANY || ids.includes(stored.selected) ? stored.selected : ids[0];
  return { show: true, licenses, selected, also: stored.also.filter((id) => ids.includes(id) && id !== selected),
    others: selected === LICENSE_POOL_ANY ? [] : licenses.filter((item) => item.id !== selected) };
}

/** The lists a /model menu offers at each of its steps. */
export interface MenuRuntimeChoices {
  harnesses(): Promise<Choice[]>;
  /** The license step of `harness`, holding the selection `stored` names. */
  licenseStep(harness: string, stored: { meta: Json; engine: string; pool: unknown }): Promise<LicenseStep>;
  /** Whether any of `harnesses` has a license step at all: it decides the menu's wording. */
  anyLicenseStep(harnesses: Choice[]): Promise<boolean>;
  /** The models of `engine` (the license the menu shows them for). */
  models(engine: string): Promise<Choice[]>;
  /** The efforts of `model` on `engine`; "" is the model the scope then follows. */
  efforts(engine: string, model: string): Promise<string[]>;
}

/**
 * A /model menu's lists, read with `read` (the menu's door and scope), under the picks it holds so
 * far. A model list is waited for only until `deadline`; a late one leaves the registry's list.
 */
export function menuRuntimeChoices(read: ReadRuntimeOptions, deadline: number = Date.now() + MODEL_REFRESH_BUDGET_MS): MenuRuntimeChoices {
  const licensesOf = (harness: string) => read(RUNTIME_LICENSE, { [RUNTIME_HARNESS]: harness });
  return {
    harnesses: async () => choosable(await read(RUNTIME_HARNESS, {})).map(({ label, value }) => ({ label, value })),
    licenseStep: async (harness, stored) => licenseStep(await licensesOf(harness), stored),
    async anyLicenseStep(harnesses) {
      for (const { value } of harnesses) if (choosable(await licensesOf(value)).length) return true;
      return false;
    },
    async models(engine) {
      const listed = await answeredWithin(deadline, read(RUNTIME_MODEL, onLicense(engine)));
      return listed ? choosable(listed).map(({ label, value }) => ({ label, value })) : [...registryModels(engine)];
    },
    efforts: async (engine, model) => choosable(await read(RUNTIME_EFFORT, { ...onLicense(engine), [RUNTIME_MODEL]: model })).map(({ value }) => value),
  };
}
