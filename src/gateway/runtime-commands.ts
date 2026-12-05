// The typed runtime commands, the same on every chat system: `/model [channel] [harness]
// [model|default]`, `/license [channel] [any|name[, name…]|default]` and `/effort [channel]
// [level|default]`, declared in the command registry (commands.ts). Without the word `channel`
// they are about one session's pin; with it, about the conversation's default. Without a value
// each reads what the session (or the conversation) runs on the way a turn reads it
// (session-selection.ts). With one it is a DOOR of the settings layer (src/gateway/settings/):
// this file reads the typed text, hands the change to `changeSettings` and turns the result into
// an answer. Whether the session is busy, which license a harness word means, what is kept of a
// model and an effort, who may make the change and the write itself are the layer's. The answers
// are data: each chat surface words them (src/platforms/command-replies.ts,
// src/slack/command-replies.ts).
import { getChannelMeta } from "../config/store.js";
import { harnessLabel, isHarnessId } from "../engines/license-state.js";
import { effortsForModel, harnessOf, isEngineId, modelsForEngine } from "../engines/registry.js";
import type { CommandContext, CommandEmit, CommandReply, SessionKeeps, SessionLane } from "./commands.ts";
import { licensePicker, selectableHarnesses } from "./license-pool.js";
import { conversationSelection, sessionSelection } from "./session-selection.ts";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } from "./settings/runtime.ts";
import { changeSettings } from "./settings/service.ts";
import type { DoorContext, DoorPreserve, LicenseOption, SettingChange, SettingRefusal } from "./settings/types.ts";

export type { LicenseOption };
/** The license step of a native picker: "any" or the license to run on, and the ones to move to. */
export type PickedLicense = { license: string; also: string[] };
type Picker = { show: boolean; licenses: LicenseOption[] };
export type RuntimeCommand = "model" | "license" | "effort";
/** What a typed runtime command is about: one session's pin, or the conversation's default. */
export type RuntimeScope = "thread" | "channel";
/** What a session, or the conversation, runs on (session-selection.ts). */
type Selection = ReturnType<typeof conversationSelection>;

/**
 * The scope word. `channel` as the first word, in any letter case, is always the scope: what
 * follows it is about the conversation's default. Anything else is about the session. (A license
 * whose name is `channel`, or begins with that word, is therefore chosen by its number or its
 * id: see `licenseNamedWithScopeWord`.)
 */
export function readRuntimeScope(arg: string): { scope: RuntimeScope; value: string } {
  const text = String(arg || "").trim();
  const match = /^channel(?:\s+([\s\S]*))?$/i.exec(text);
  return match ? { scope: "channel", value: (match[1] || "").trim() } : { scope: "thread", value: text };
}

// What the typed commands did before the layer where the other doors did something else. Each
// field is deleted by the owner decision DoorPreserve names for it.
const KEPT: Record<RuntimeCommand, DoorPreserve> = {
  // A typed /model keeps the session's effort only when its license did not change.
  model: { whenBusy: "refuse", modelCheck: "belongs", staleModelList: true, effortKeep: "model-if-same-licence" },
  license: { whenBusy: "refuse", modelCheck: "belongs", staleModelList: true, effortKeep: "model" },
  effort: { whenBusy: "refuse", modelCheck: "belongs", staleModelList: true, effortKeep: "model" },
};
// The conversation's default by typed command: the same checks as the typed session commands, an
// effort kept while it fits the model that will run, and no refusal while a session works — the
// running request finishes on what it started with, later ones use the new default.
const KEPT_DEFAULT: DoorPreserve = { whenBusy: "next-turn", modelCheck: "belongs", staleModelList: true, effortKeep: "model" };

/**
 * The intake that dispatched the command already admitted this message's author to the
 * conversation (authorization, then the conversation's access policy) before any command runs,
 * and a control command is answered at once: there is nothing left for this door to prove. A
 * surface that reaches the registry without a message (Slack's native slash commands) hands over
 * its own check instead (CommandContext.admission).
 */
const admittedByIntake = async (): Promise<void> => {};

/**
 * What this session still runs on where the conversation's new default does not reach it: its
 * own pin, or the license its live session started on. Only for what the command changed.
 * `unpinned` is the same read for a session of the conversation that has neither.
 */
function sessionKeeps(command: RuntimeCommand, session: Selection, unpinned: Selection): SessionKeeps[] {
  const keeps: SessionKeeps[] = [];
  if (command === "effort") {
    if (session.rawEffort && session.effort === session.rawEffort && session.effort !== unpinned.effort) keeps.push({ setting: "effort", value: session.effort, why: "pin" });
    return keeps;
  }
  if (session.described() !== unpinned.described()) keeps.push({ setting: "harness", value: session.described(), why: session.rawEngine ? "pin" : "session" });
  if (command === "model" && session.rawModel && session.model === session.rawModel && session.model !== unpinned.model) keeps.push({ setting: "model", value: session.model, why: "pin" });
  return keeps;
}

/**
 * The license whose whole name is what was typed after `/license`, scope word included
 * ("Channel sales"). The word is the scope, so that text asks for the conversation's default —
 * and what follows the word ("sales") would be read as a part of that same name. A person who
 * typed a license's name to pin their own session must not change everybody's default by it.
 */
function licenseNamedWithScopeWord(text: string, meta: CommandContext["meta"]): LicenseOption | null {
  const typedName = text.trim().replace(/\s+/g, " ").toLowerCase();
  const usable = (selectableHarnesses(meta) as string[]).flatMap((harness) => (licensePicker as (input: Record<string, unknown>) => Picker)({ harness, meta }).licenses);
  return usable.find((item) => String(item.label).trim().replace(/\s+/g, " ").toLowerCase() === typedName) || null;
}

function refused(refusal: SettingRefusal, scope: RuntimeScope): CommandReply {
  const detail = refusal.detail;
  switch (detail?.kind) {
    case "busy": return { kind: "runtime-busy" };
    // The usage line names the form that was typed: with the scope word for the conversation's default.
    case "model-usage": return { kind: scope === "channel" ? "model-default-usage" : "model-usage" };
    case "harness-unlicensed": return { kind: "harness-unlicensed", harness: detail.harness };
    case "license-single": return { kind: "license-single", harness: detail.harness };
    case "license-unknown": return { kind: "license-unknown", problem: detail.problem, harness: detail.harness, licenses: detail.licenses };
    case "effort-unknown": return { kind: "effort-unknown", available: detail.available };
    // A stale write is answered with the store's own text; everything else in the layer's words.
    case "stale": case "worded": case undefined: return { kind: "said", text: refusal.text };
    default: { const unknown: never = detail; return unknown; }
  }
}

export async function runRuntimeCommand(command: RuntimeCommand, context: CommandContext, lane: SessionLane | null, arg: string, emit: CommandEmit): Promise<void> {
  const { slug, sessionKey, meta } = context;
  const typed = readRuntimeScope(arg);
  // Outside a session (a native command typed at the top of a conversation) there is only the
  // conversation's default: it is shown, and a value changes it only with the word `channel`.
  if (!sessionKey && typed.scope === "thread" && typed.value) { await emit({ kind: "runtime-needs-session", command }); return; }
  const scope: RuntimeScope = sessionKey ? typed.scope : "channel";
  const inSession = scope === "thread";
  if (inSession && !lane) throw new Error("This command needs the session's lane.");
  if (command === "license" && typed.scope === "channel" && typed.value) {
    const named = licenseNamedWithScopeWord(arg, meta);
    if (named) { await emit({ kind: "license-scope-word", license: named }); return; }
  }
  arg = typed.value;
  const shown = inSession ? await sessionSelection(slug, sessionKey, meta) : conversationSelection(meta);
  if (!arg) {
    const { engine, pool, model, effort } = shown;
    const harness = harnessOf(engine) as string;
    // The license step exists only when this harness has several licenses usable here.
    const picker = (licensePicker as (input: Record<string, unknown>) => Picker)({ harness, meta, engine, pool });
    if (command === "model") {
      await emit({ kind: inSession ? "model" : "model-default", selection: shown.described(), model, harnesses: (selectableHarnesses(meta) as string[]).map((id) => ({ id, label: harnessLabel(id) as string })),
        models: (modelsForEngine(engine) as { value: string }[]).map((item) => item.value), licenseStep: picker.show });
    } else if (command === "license") await emit({ kind: inSession ? "license" : "license-default", selection: shown.described(), harness: harnessLabel(harness) as string, licenses: picker.show ? picker.licenses : null });
    else await emit({ kind: inSession ? "effort" : "effort-default", effort, available: effortsForModel(engine, model) as string[] });
    return;
  }

  // The typed text, as the changes it asks for. `saved` answers a session's change (`after` is
  // the session), `savedDefault` the conversation's (`after` is its default now).
  const changes: SettingChange[] = [];
  let saved: (after: Selection) => CommandReply;
  let savedDefault: (after: Selection, keeps: SessionKeeps[]) => CommandReply;
  if (command === "effort") {
    const level = arg === "default" ? "" : arg.toLowerCase();
    changes.push({ key: RUNTIME_EFFORT, value: arg });
    saved = () => ({ kind: "effort-saved", effort: level });
    savedDefault = (_after, keeps) => ({ kind: "effort-default-saved", effort: level, keeps });
  } else if (command === "license") {
    // `default` drops the pin: the session follows the conversation again, the conversation the
    // level above it. Anything else names licenses of the harness the level is on.
    const clearing = arg.toLowerCase() === "default";
    changes.push({ key: RUNTIME_LICENSE, value: arg });
    // An unpinned session is described with the conversation's own selection; where the
    // conversation names no license, with the selection the session held when it was asked.
    saved = (after) => (clearing ? { kind: "license-saved", selection: shown.described(after.engine, shown.inheritedPool), inherited: true }
      : { kind: "license-saved", selection: after.described(), inherited: false });
    savedDefault = (after, keeps) => ({ kind: "license-default-saved", selection: after.described(), inherited: clearing, keeps });
  } else {
    const parts = arg.split(/\s+/);
    // No harness word: the level stays on its selection and only the model changes. A harness
    // word is a bare harness pick, and a license id pins that one license. The license step a
    // native picker already ran travels beside the harness word; typed text has none.
    if (isHarnessId(parts[0])) {
      changes.push({ key: RUNTIME_HARNESS, value: parts.shift() });
      if (context.picked) changes.push({ key: RUNTIME_LICENSE, value: [context.picked.license, ...context.picked.also] });
    } else if (isEngineId(parts[0])) changes.push({ key: RUNTIME_HARNESS, value: parts.shift() });
    // A conversation that names no license of its own follows the level above it (a template's
    // selection, else the gateway's license and the licenses it moves to). A model alone must
    // leave it there, so the request says so: without it the license that runs now would be
    // stored as the conversation's own, and the default would stop following.
    else if (!inSession && !isEngineId(meta.engine)) changes.push({ key: RUNTIME_HARNESS, value: "" });
    const model = parts.join(" ") === "default" ? "" : parts.join(" ");
    changes.push({ key: RUNTIME_MODEL, value: parts.join(" ") });
    saved = (after) => ({ kind: "model-saved", selection: after.described(), model });
    savedDefault = (after, keeps) => ({ kind: "model-default-saved", selection: after.described(), model, keeps });
  }

  const door: DoorContext = {
    door: "command", source: "chat-command", surface: "shared",
    actor: { accountId: context.actor, principal: "person", trusted: true },
    admission: context.admission || admittedByIntake,
    lane: inSession ? lane : null,
    preserve: inSession ? KEPT[command] : KEPT_DEFAULT,
  };
  if (!inSession) {
    // Every participant may change the conversation's default (the settings' own rule); the
    // write is the layer's one audited write, refused as stale when the default it was planned
    // on is no longer the stored one.
    const result = await changeSettings({ scope: "channel", target: { channelId: context.channelId, slug, meta }, changes }, door);
    if (!result.ok) { await emit(refused(result.refusal, scope)); return; }
    const stored = ((await getChannelMeta(slug)) as CommandContext["meta"] | null) || meta;
    const now = conversationSelection(stored);
    // Asked from inside a session, the answer names what that session keeps of its own: this
    // command never resets a session's pins.
    await emit(savedDefault(now, sessionKey ? sessionKeeps(command, await sessionSelection(slug, sessionKey, stored), await sessionSelection(slug, "", stored)) : []));
    return;
  }
  const result = await changeSettings({
    scope: "thread",
    target: { channelId: context.channelId, slug, sessionKey, meta },
    changes,
    // /model and /license replace the selection the session was read with: a write that finds
    // other rows is refused. /effort writes its one row whatever the others hold.
    ...(command === "effort" ? {} : { expected: { engine: shown.rawEngine, model: shown.rawModel, effort: shown.rawEffort } }),
  }, door);
  await emit(result.ok ? saved(await sessionSelection(slug, sessionKey, meta)) : refused(result.refusal, scope));
}
