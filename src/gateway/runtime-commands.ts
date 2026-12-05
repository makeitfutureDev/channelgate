// The typed runtime commands of one session: `/model [harness] [model|default]`,
// `/license [any|name[, name…]|default]` and `/effort [level|default]`, declared in the command
// registry (commands.ts). Each reads what the session runs on the way a turn reads it
// (session-selection.ts), refuses while the session has work, and saves the session's own pin.
// The answers are data: each chat surface words them (src/platforms/command-replies.ts).
import { getDefaultModel, getEngine } from "../config/settings.js";
import { harnessLabel, isHarnessId } from "../engines/license-state.js";
import { effortBelongsToModel, effortsForModel, harnessOf, isEngineId, modelBelongsToEngine, modelsForEngine } from "../engines/registry.js";
import { assertEngineSelectable } from "../engines/selection.js";
import { readLicenseChoice } from "../platforms/license-choice.js";
import type { CommandContext, CommandEmit, SessionLane } from "./commands.ts";
import { describeLicenseSelection, harnessSelection, licensePicker, resolveLicensePick, selectableHarnesses, selectableLicenses } from "./license-pool.js";
import { getSessionEngine } from "./sessions.js";
import { sessionSelection } from "./session-selection.ts";
import { setThreadEffort, setThreadRuntimeOverrides } from "./thread-engine.js";

export type LicenseOption = { id: string; label: string };
/** The license step of a native picker: "any" or the license to run on, and the ones to move to. */
export type PickedLicense = { license: string; also: string[] };
type Selected = { engine: string; licensePool: string };
type Picker = { show: boolean; licenses: LicenseOption[] };
type Choice = { error?: string; license?: string; also?: string[] };

const message = (error: unknown): string => (error as Error).message;
// The selection modules are untyped JavaScript: these are the shapes this file calls them with.
type Loose = Record<string, unknown>;
const selectable = assertEngineSelectable as (engine: string, where: Loose) => Promise<unknown>;
const pickerFor = licensePicker as (input: Loose) => Picker;
const pick = resolveLicensePick as (input: Loose) => Selected;

export async function runRuntimeCommand(command: "model" | "license" | "effort", context: CommandContext, lane: SessionLane, arg: string, emit: CommandEmit): Promise<void> {
  const { slug, sessionKey, meta } = context;
  const { rawEngine, rawModel, rawEffort, rawPool, engine, inheritedPool, pool, model, effort, compatibleModel, described } = await sessionSelection(slug, sessionKey, meta);
  const expected = { engine: rawEngine, model: rawModel, effort: rawEffort };
  const harness = harnessOf(engine) as string;
  const admit = async (selectedEngine: string) => selectable(selectedEngine, { channelId: meta.channelId || context.channelId, meta });
  // The session's work is read at once after the wait for what is queued outside the lane, so a
  // caller that then saves with no await in between cannot race a request that is just starting.
  const idle = async (): Promise<boolean> => {
    const waiting = await lane.waiting();
    const work = lane.work();
    return !(work.active.length || work.clearing || waiting.count);
  };
  // The license step exists only when this harness has several licenses usable here.
  const picker = pickerFor({ harness, meta, engine, pool });
  const harnessName = harnessLabel(harness) as string;
  if (!arg) {
    if (command === "model") {
      await emit({ kind: "model", selection: described(), model, harnesses: (selectableHarnesses(meta) as string[]).map((id) => ({ id, label: harnessLabel(id) as string })),
        models: (modelsForEngine(engine) as { value: string }[]).map((item) => item.value), licenseStep: picker.show });
    } else if (command === "license") await emit({ kind: "license", selection: described(), harness: harnessName, licenses: picker.show ? picker.licenses : null });
    else await emit({ kind: "effort", effort, available: effortsForModel(engine, model) as string[] });
    return;
  }
  if (!await idle()) { await emit({ kind: "runtime-busy" }); return; }
  if (command === "effort") {
    const selected = arg === "default" ? "" : arg.toLowerCase();
    if (!effortBelongsToModel(selected, engine, model)) { await emit({ kind: "effort-unknown", available: effortsForModel(engine, model) as string[] }); return; }
    await setThreadEffort(slug, sessionKey, selected);
    await emit({ kind: "effort-saved", effort: selected });
    return;
  }
  if (command === "license") {
    // `default` drops the session's pin: it follows the conversation again. Anything else
    // names licenses of the harness the session is on.
    const clearing = arg.toLowerCase() === "default";
    let next: Selected = { engine: "", licensePool: "" };
    if (!clearing) {
      if (!picker.show) { await emit({ kind: "license-single", harness: harnessName }); return; }
      const choice = readLicenseChoice(arg, picker.licenses) as Choice;
      if (choice.error) { await emit({ kind: "license-unknown", problem: choice.error, harness: harnessName, licenses: picker.licenses }); return; }
      try { next = pick({ harness, meta, license: choice.license, also: choice.also }); } catch (error) { await emit({ kind: "said", text: message(error) }); return; }
      try { await admit(next.engine); } catch (error) { await emit({ kind: "said", text: message(error) }); return; }
    }
    // Without a pin the session keeps the engine its live session was born under, else the
    // conversation's (resolveThreadEngine's order below the pin).
    const minted = clearing ? await (getSessionEngine(slug, sessionKey) as Promise<string>).catch(() => "") : "";
    const runs = next.engine || (isEngineId(minted) ? minted : isEngineId(meta.engine) ? meta.engine as string : getEngine() as string);
    if (!await idle()) { await emit({ kind: "runtime-busy" }); return; }
    // Model and effort stay only while they still belong to the license that will run.
    const keptModel = rawModel && modelBelongsToEngine(rawModel, runs) ? rawModel : "";
    const actualModel = compatibleModel([keptModel, meta.model, getDefaultModel(runs)], runs);
    const keptEffort = rawEffort && effortBelongsToModel(rawEffort, runs, actualModel) ? rawEffort : "";
    try { setThreadRuntimeOverrides(slug, sessionKey, { engine: next.engine, model: keptModel, effort: keptEffort, licensePool: next.licensePool }, { expected }); }
    catch (error) { await emit({ kind: "said", text: message(error) }); return; }
    await emit(clearing ? { kind: "license-saved", selection: described(runs, inheritedPool), inherited: true }
      : { kind: "license-saved", selection: described(next.engine, next.licensePool), inherited: false });
    return;
  }
  const parts = arg.split(/\s+/);
  // No harness word: the session stays on its selection and only the model changes. A harness
  // word is a bare harness pick: the conversation's own licenses for it, or — where the
  // conversation runs on the other harness — the harness's own license with its other
  // sign-ins to move to, because a typed word is never asked which license. A license id
  // pins that one license.
  let selected: Selected = { engine, licensePool: (describeLicenseSelection({ engine, pool }) as { pool: string }).pool };
  if (isHarnessId(parts[0])) {
    const wanted = parts.shift() as string;
    if (!(selectableLicenses(wanted, meta) as string[]).length) {
      // No license of that harness can run here. Its own sign-in says why when it is the reason.
      try { await admit(wanted); } catch (error) { await emit({ kind: "said", text: message(error) }); return; }
      await emit({ kind: "harness-unlicensed", harness: harnessLabel(wanted) as string });
      return;
    }
    // A session somebody already pinned to a usable license of that harness keeps it: the
    // harness word names where it already is, not a request to trade its license for the
    // conversation's default one.
    const picked = context.picked || null;
    const keepsPin = !picked && rawEngine && harnessOf(rawEngine) === wanted && (selectableLicenses(wanted, meta) as string[]).includes(rawEngine);
    try {
      selected = (picked ? pick({ harness: wanted, meta, license: picked.license, also: picked.also })
        : keepsPin ? { engine: rawEngine, licensePool: (describeLicenseSelection({ engine: rawEngine, pool: rawPool }) as { pool: string }).pool }
          : harnessSelection(wanted, meta, { noLicenseStep: true })) as Selected;
    } catch (error) { await emit({ kind: "said", text: message(error) }); return; }
  } else if (isEngineId(parts[0])) selected = { engine: parts.shift() as string, licensePool: "" };
  const selectedEngine = selected.engine;
  const selectedModel = parts.join(" ") === "default" ? "" : parts.join(" ");
  if (parts.length > 1 || !modelBelongsToEngine(selectedModel, selectedEngine)) { await emit({ kind: "model-usage" }); return; }
  try { await admit(selectedEngine); } catch (error) { await emit({ kind: "said", text: message(error) }); return; }
  if (!await idle()) { await emit({ kind: "runtime-busy" }); return; }
  const actualModel = compatibleModel([selectedModel, meta.model, getDefaultModel(selectedEngine)], selectedEngine);
  const selectedEffort = selectedEngine === engine && effortBelongsToModel(rawEffort, selectedEngine, actualModel) ? rawEffort : "";
  try { setThreadRuntimeOverrides(slug, sessionKey, { engine: selectedEngine, model: selectedModel, effort: selectedEffort, licensePool: selected.licensePool }, { expected }); }
  catch (error) { await emit({ kind: "said", text: message(error) }); return; }
  await emit({ kind: "model-saved", selection: described(selectedEngine, selected.licensePool), model: selectedModel });
}
