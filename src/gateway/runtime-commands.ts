// The typed runtime commands of one session: `/model [harness] [model|default]`,
// `/license [any|name[, name…]|default]` and `/effort [level|default]`, declared in the command
// registry (commands.ts). Without an argument each reads what the session runs on the way a turn
// reads it (session-selection.ts). With one it is a DOOR of the settings layer
// (src/gateway/settings/): this file reads the typed text, hands the change to `changeSettings`
// and turns the result into the same answers as before the layer. Whether the session is busy,
// which license a harness word means, what the session keeps of its model and effort, and the
// write itself are the layer's. The answers are data: each chat surface words them
// (src/platforms/command-replies.ts).
import { harnessLabel, isHarnessId } from "../engines/license-state.js";
import { effortsForModel, harnessOf, isEngineId, modelsForEngine } from "../engines/registry.js";
import type { CommandContext, CommandEmit, CommandReply, SessionLane } from "./commands.ts";
import { licensePicker, selectableHarnesses } from "./license-pool.js";
import { sessionSelection } from "./session-selection.ts";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } from "./settings/runtime.ts";
import { changeSettings } from "./settings/service.ts";
import type { DoorContext, DoorPreserve, LicenseOption, SettingChange, SettingRefusal } from "./settings/types.ts";

export type { LicenseOption };
/** The license step of a native picker: "any" or the license to run on, and the ones to move to. */
export type PickedLicense = { license: string; also: string[] };
type Picker = { show: boolean; licenses: LicenseOption[] };
type RuntimeCommand = "model" | "license" | "effort";

// What the typed commands did before the layer where the other doors did something else. Each
// field is deleted by the owner decision DoorPreserve names for it.
const KEPT: Record<RuntimeCommand, DoorPreserve> = {
  // A typed /model keeps the session's effort only when its license did not change.
  model: { whenBusy: "refuse", modelCheck: "belongs", staleModelList: true, effortKeep: "model-if-same-licence" },
  license: { whenBusy: "refuse", modelCheck: "belongs", staleModelList: true, effortKeep: "model" },
  effort: { whenBusy: "refuse", modelCheck: "belongs", staleModelList: true, effortKeep: "model" },
};

/**
 * The intake that dispatched the command already admitted this message's author to the
 * conversation (authorization, then the conversation's access policy) before any command runs,
 * and a control command is answered at once: there is nothing left for this door to prove.
 */
const admittedByIntake = async (): Promise<void> => {};

/** A refusal of the layer, as the answer the typed commands always gave for it. */
function refused(refusal: SettingRefusal): CommandReply {
  const detail = refusal.detail;
  switch (detail?.kind) {
    case "busy": return { kind: "runtime-busy" };
    case "model-usage": return { kind: "model-usage" };
    case "harness-unlicensed": return { kind: "harness-unlicensed", harness: detail.harness };
    case "license-single": return { kind: "license-single", harness: detail.harness };
    case "license-unknown": return { kind: "license-unknown", problem: detail.problem, harness: detail.harness, licenses: detail.licenses };
    case "effort-unknown": return { kind: "effort-unknown", available: detail.available };
    // A stale write is answered with the store's own text; everything else in the layer's words.
    case "stale": case "worded": case undefined: return { kind: "said", text: refusal.text };
    default: { const unknown: never = detail; return unknown; }
  }
}

export async function runRuntimeCommand(command: RuntimeCommand, context: CommandContext, lane: SessionLane, arg: string, emit: CommandEmit): Promise<void> {
  const { slug, sessionKey, meta } = context;
  const shown = await sessionSelection(slug, sessionKey, meta);
  if (!arg) {
    const { engine, pool, model, effort, described } = shown;
    const harness = harnessOf(engine) as string;
    // The license step exists only when this harness has several licenses usable here.
    const picker = (licensePicker as (input: Record<string, unknown>) => Picker)({ harness, meta, engine, pool });
    if (command === "model") {
      await emit({ kind: "model", selection: described(), model, harnesses: (selectableHarnesses(meta) as string[]).map((id) => ({ id, label: harnessLabel(id) as string })),
        models: (modelsForEngine(engine) as { value: string }[]).map((item) => item.value), licenseStep: picker.show });
    } else if (command === "license") await emit({ kind: "license", selection: described(), harness: harnessLabel(harness) as string, licenses: picker.show ? picker.licenses : null });
    else await emit({ kind: "effort", effort, available: effortsForModel(engine, model) as string[] });
    return;
  }

  // The typed text, as the changes it asks for.
  const changes: SettingChange[] = [];
  let saved: (after: Awaited<ReturnType<typeof sessionSelection>>) => CommandReply;
  if (command === "effort") {
    const level = arg === "default" ? "" : arg.toLowerCase();
    changes.push({ key: RUNTIME_EFFORT, value: arg });
    saved = () => ({ kind: "effort-saved", effort: level });
  } else if (command === "license") {
    // `default` drops the session's pin: it follows the conversation again. Anything else
    // names licenses of the harness the session is on.
    const clearing = arg.toLowerCase() === "default";
    changes.push({ key: RUNTIME_LICENSE, value: arg });
    // An unpinned session is described with the conversation's own selection; where the
    // conversation names no license, with the selection the session held when it was asked.
    saved = (after) => (clearing ? { kind: "license-saved", selection: shown.described(after.engine, shown.inheritedPool), inherited: true }
      : { kind: "license-saved", selection: after.described(), inherited: false });
  } else {
    const parts = arg.split(/\s+/);
    // No harness word: the session stays on its selection and only the model changes. A harness
    // word is a bare harness pick, and a license id pins that one license. The license step a
    // native picker already ran travels beside the harness word; typed text has none.
    if (isHarnessId(parts[0])) {
      changes.push({ key: RUNTIME_HARNESS, value: parts.shift() });
      if (context.picked) changes.push({ key: RUNTIME_LICENSE, value: [context.picked.license, ...context.picked.also] });
    } else if (isEngineId(parts[0])) changes.push({ key: RUNTIME_HARNESS, value: parts.shift() });
    const model = parts.join(" ") === "default" ? "" : parts.join(" ");
    changes.push({ key: RUNTIME_MODEL, value: parts.join(" ") });
    saved = (after) => ({ kind: "model-saved", selection: after.described(), model });
  }

  const door: DoorContext = {
    door: "command", source: "chat-command", surface: "shared",
    actor: { accountId: context.actor, principal: "person", trusted: true },
    admission: admittedByIntake,
    lane,
    preserve: KEPT[command],
  };
  const result = await changeSettings({
    scope: "thread",
    target: { channelId: context.channelId, slug, sessionKey, meta },
    changes,
    // /model and /license replace the selection the session was read with: a write that finds
    // other rows is refused. /effort writes its one row whatever the others hold.
    ...(command === "effort" ? {} : { expected: { engine: shown.rawEngine, model: shown.rawModel, effort: shown.rawEffort } }),
  }, door);
  await emit(result.ok ? saved(await sessionSelection(slug, sessionKey, meta)) : refused(result.refusal));
}
