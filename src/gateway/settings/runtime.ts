// What a session or a conversation runs on: the four runtime settings — harness, license, model
// and effort — and the one writer that stores them.
//
// A harness is the coding-agent command line; a license is a credential of one harness, with the
// further licenses of that harness a turn may move to (src/gateway/license-pool.js). At thread
// scope they are the session's own pin (`thread_overrides`: engine, license_pool, model, effort);
// at channel scope the conversation's default (`engine`, `licensePool`, `model`, `effort` on its
// record). Everything a door once decided for itself about them is here: how a submitted pick
// becomes a selection (resolveSelection), what a level keeps when its selection or its model
// changes (keepWhatStillFits), and the checks of a model and an effort. The rules are the same on
// every door (owner decision 15); no door carries a rule of its own.
//
// The four are planned TOGETHER: a model belongs to a license and an effort to a model, so a
// change to one decides what happens to the others.
//
// One hand-over is named, not hidden: a door that already resolved which license a pick means
// hands that selection over as resolved (`resolvedByDoor`), and it is stored as it is — see
// "What a door resolved itself" below. The model and the effort beside it follow the rules here.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { getChannelMeta } from "../../config/store.js";
import { getDefaultModel, getEnabledEngines, getEngine } from "../../config/settings.js";
import { harnessLabel, readLicensePool, storeLicensePool } from "../../engines/license-state.js";
import { isValidModel } from "../../engines/model-shape.ts";
import { effortBelongsToModel, effortsForModel, engineSupports, harnessOf, isEngineId, isLicenseListedModel, isLicenseTemplate, isOfferedHarness, licensesOfHarness, modelBelongsToEngine, modelsForEngine, offeredHarnessIds, refreshEngineModels } from "../../engines/registry.js";
import { assertEngineSelectable } from "../../engines/selection.js";
import { channelEngineRefusal, isChannelEngineApproved } from "../channel-engines.js";
import { readLicenseChoice } from "../../platforms/license-choice.js";
import { conversationEngine, effectiveMeta } from "../effective-meta.js";
import { LICENSE_POOL_ANY, describeLicenseSelection, describeSelectionText, harnessSelection, impliedLicensePool, licensePicker, primaryLicenseOf, resolveLicensePick, selectableHarnesses, selectableLicenses } from "../license-pool.js";
import { sessionSelection } from "../session-selection.ts";
import { getSessionEngine } from "../sessions.js";
import { changeThreadRuntime, threadRuntimeRows, threadRuntimeRowsAfter } from "../thread-engine.js";
import { logThreadSettingChange } from "./audit.ts";
import { POLICY_APPROVED_HARNESSES } from "./policy.ts";
import { invalid } from "./refusal.ts";
import type { OutcomeDiff, SettingWriter, ThreadRuntimeRows, ThreadRuntimeWrite, WriterInput, WriterPlan } from "./service.ts";
import type { AuthorityRule, LicenseOption, ReadContext, SessionFollowed, SettingDefinition, SettingOption, SettingValue, SettingView } from "./types.ts";
import { SESSION_NOT_FOLLOWED, panelValueText, sessionFollowedText, sessionStaysText } from "./wording.ts";

type Meta = ChannelSettings;
type Pool = "" | "any" | string[];
export type Selection = { engine: string; licensePool: Pool };

// The selection modules are untyped JavaScript: these are the shapes this file calls them with.
type Loose = Record<string, unknown>;
type Picker = { show: boolean; licenses: LicenseOption[]; selected: string; also: string[] };
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const defaultModel = getDefaultModel as (engine: string) => string;
const gatewayEngine = getEngine as () => string;
const harnessName = harnessLabel as (id: string) => string;
const harnessOfEngine = harnessOf as (engine: unknown) => string;
const engineId = isEngineId as (value: unknown) => boolean;
const modelBelongs = modelBelongsToEngine as (model: unknown, engine: string) => boolean;
const effortFitsModel = effortBelongsToModel as (effort: unknown, engine: string, model?: string) => boolean;
const effortsFor = effortsForModel as (engine: string, model?: string) => readonly string[];
const modelsFor = modelsForEngine as (engine: string) => readonly { value: string; label: string; description?: string }[];
const readPool = readLicensePool as (value: unknown) => Pool;
const storePool = storeLicensePool as (pool: unknown) => string;
const usableLicenses = selectableLicenses as (harness: string, meta: Meta) => string[];
const pickerFor = licensePicker as (input: Loose) => Picker;
const pick = resolveLicensePick as (input: Loose) => Selection;
const describePool = (engine: string, pool: unknown): Pool => (describeLicenseSelection as (selection: Loose) => { pool: Pool })({ engine, pool }).pool;
const selectable = assertEngineSelectable as (engine: string, where: Loose) => Promise<unknown>;

// ── The runtime triple of a settings form ─────────────────────────────────────────────────────
// Callers retain authority; these helpers only resolve inheritance and validate the
// engine-specific runtime triple.
export const RUNTIME_DEFAULT_VALUE = "__default__";
export const RUNTIME_FIELDS: readonly string[] = Object.freeze(["engine", "model", "effort"]);
type Triple = { engine: string; model: string; effort: string };
const clean = (value: unknown): string => (value === RUNTIME_DEFAULT_VALUE ? "" : String(value || "").trim());

export function nextRuntimeTriple(current: Partial<Record<keyof Triple, unknown>> = {}, field: string, value: unknown, inheritedEngine: string): Triple {
  if (!RUNTIME_FIELDS.includes(field)) throw new Error("Unknown runtime control.");
  const next = { engine: clean(current.engine), model: clean(current.model), effort: clean(current.effort), [field]: clean(value) } as Triple;
  const engine = next.engine || inheritedEngine;
  if (!modelBelongs(next.model, engine)) next.model = "";
  if (!effortFitsModel(next.effort, engine, next.model || defaultModel(engine))) next.effort = "";
  return next;
}

export function runtimeSettingsPatch(form: Partial<Record<keyof Triple, unknown>> = {}, { gatewayEngine: fallback = gatewayEngine(), enabledEngines = getEnabledEngines() as string[], retainedEngine = "" } = {}): { patch: Triple; actualEngine: string } {
  const engine = clean(form.engine), actualEngine = engine || fallback;
  const keepsPin = Boolean(engine) && engine === retainedEngine;
  if (!keepsPin && !enabledEngines.includes(actualEngine)) throw new Error("That engine is no longer enabled.");
  const model = clean(form.model), effort = clean(form.effort);
  if (model && !modelBelongs(model, actualEngine)) throw new Error("That model does not belong to the selected engine.");
  if (effort && !effortFitsModel(effort, actualEngine, model || defaultModel(actualEngine))) throw new Error("That effort is not supported by the selected model.");
  return { patch: { engine, model, effort }, actualEngine };
}

// ── A submitted pick → the selection that is stored ───────────────────────────────────────────
export type SelectionInput =
  /** Typed text and the `claude`/`codex` directive: a harness named with no license step behind it. */
  | { kind: "harness-word"; harness: string }
  /** A license step was shown: "any" or the license to run on, and the ones to move to. */
  | { kind: "picked"; harness: string; license: string; also: string[] }
  /** An engine id named directly. "implied": a model shortcut and the switch card; "none": a license id typed as the first word. */
  | { kind: "engine"; engine: string; pool: "implied" | "none" }
  /** No pin: follow the level above. */
  | { kind: "follow" };

/**
 * `pinned` is the selection already stored at the level being changed (a session's pin). A
 * harness word names where a session already is when its pin is a usable license of that
 * harness: the pin is kept, never traded for the conversation's default one. Throws the license
 * pool's own refusal for a license this conversation may not use.
 */
export function resolveSelection(input: SelectionInput, where: { meta: Meta; pinned?: { engine: string; pool: unknown } | null }): Selection {
  const { meta } = where;
  switch (input.kind) {
    case "follow":
      return { engine: "", licensePool: "" };
    case "picked":
      return pick({ harness: input.harness, meta, license: input.license, also: input.also });
    case "engine":
      // The id is fixed by the pick; this decides only what the turn may move to.
      return { engine: input.engine, licensePool: input.pool === "implied" ? (impliedLicensePool as (engine: string, meta: Meta) => Pool)(input.engine, meta) : "" };
    case "harness-word": {
      const pinned = where.pinned;
      if (pinned?.engine && harnessOfEngine(pinned.engine) === input.harness && usableLicenses(input.harness, meta).includes(pinned.engine)) {
        return { engine: pinned.engine, licensePool: describePool(pinned.engine, pinned.pool) };
      }
      // The conversation's own licenses for that harness, or — where the conversation runs on
      // another harness — the harness's own license with its other sign-ins to move to, because a
      // typed word is never asked which license.
      return (harnessSelection as (harness: string, meta: Meta, options: Loose) => Selection)(input.harness, meta, { noLicenseStep: true });
    }
    default: { const unknown: never = input; return unknown; }
  }
}

/**
 * What a level keeps of the model and effort it held once it runs on `engine` (owner decision
 * 15, one rule on every door). The model stays while it belongs to that license. The effort
 * stays while it fits the model that will run: the first model of the chain that belongs to the
 * license — the kept (or just picked) model, then `modelChain` (the session's, the
 * conversation's, the license's default).
 */
export function keepWhatStillFits(input: { engine: string; held: { model: string; effort: string }; modelChain: unknown[] }): { model: string; effort: string } {
  const { engine, held, modelChain } = input;
  const model = held.model && modelBelongs(held.model, engine) ? held.model : "";
  if (!held.effort) return { model, effort: "" };
  return { model, effort: effortFitsModel(held.effort, engine, resolvedModel([model, ...modelChain], engine)) ? held.effort : "" };
}

/** The first candidate that is a model of this license: what a run without a named model resolves to. */
const resolvedModel = (candidates: unknown[], engine: string): string => str(candidates.find((value) => value && modelBelongs(value, engine)));

// ── What a door resolved itself ───────────────────────────────────────────────────────────────
/**
 * A value a door already resolved, handed over to be stored as it is. This is the ONE hand-over
 * the layer has, and it remains for what no rule here can decide for the door:
 *   - the SELECTION. The chat doors each decide which license a pick means in states the layer
 *     has no pick for: a license step behind a harness button, a harness named with no license
 *     step taking over the selection of the level above, a default or a pin naming a license that
 *     was since switched off or removed, a session whose live session another license started.
 *     Such a door also makes its own check that the named license can run, in its own place and
 *     words (the approved-harness lock first, then the sign-in), so the layer makes no second one;
 *   - an EFFORT the door named. The menus that hand one over offer effort lists of their own
 *     and judge the pick on the model their own form resolves, which is not always the model
 *     this writer resolves for a typed, Activity, voice or admin-page change: the picker's
 *     effort step for a session with no model of its own offers the harness's whole list, a
 *     settings page judges on the scope's own model, a card also on the model a direct message
 *     takes from its template. Judging the handed-over effort here would refuse what such a
 *     menu had just offered, so it is stored as the door judged it until those menus read their
 *     choices from the layer (settingOptions). This is the one rule about a NEW value that
 *     still differs by door; FEATURES.md records it as open.
 * Everything else about such a change is the layer's and the same on every door: admission,
 * authority, the comparison with what was stored, the one write and its audit row, and the rules
 * of owner decision 15 — a named model must be one the license that will run can serve
 * (modelAccepted), and the model and effort a level held stay only while they still fit
 * (keepWhatStillFits).
 *
 * Only code can make one: a value that arrived as JSON (a web form, a tool call, a voice
 * argument) or as typed text is never an instance, so no caller outside the process can ask for
 * a value to be stored unchecked.
 */
export class DoorResolved {
  readonly value: unknown;
  constructor(value: unknown) {
    this.value = value;
  }
}
/**
 * A change value a door resolved. Where the license goes it is the whole selection —
 * `{ engine, licensePool }`, the license to run on ("" follows the level above) and what a turn
 * may move to ("" | "any" | license ids, kept even where one of them cannot run right now: run
 * time filters them, as it always did) — where the model or the effort goes, its name. A change
 * made of such values writes what it names: no selection named, none written. A model or an
 * effort that is not named beside a named selection or model stays while it still fits.
 */
export const resolvedByDoor = (value: string | { engine: string; licensePool?: unknown }): DoorResolved => new DoorResolved(value);
const resolvedText = (raw: DoorResolved): string => {
  if (typeof raw.value !== "string") throw new TypeError("A model or an effort a door resolved is its name.");
  return raw.value.trim();
};
const resolvedSelection = (raw: DoorResolved): Selection => {
  const value = raw.value as { engine?: unknown; licensePool?: unknown } | null;
  if (!value || typeof value !== "object" || typeof value.engine !== "string") throw new TypeError("A selection a door resolved names its license: { engine, licensePool }.");
  return { engine: value.engine, licensePool: value.engine ? readPool(value.licensePool) : "" };
};

// ── The four definitions ──────────────────────────────────────────────────────────────────────
export const RUNTIME_HARNESS = "runtime.harness";
export const RUNTIME_LICENSE = "runtime.license";
export const RUNTIME_MODEL = "runtime.model";
export const RUNTIME_EFFORT = "runtime.effort";

/**
 * Why a gateway tool changes one thread and never a conversation's default: an agent acts in the
 * thread it works in (owner decision 6), and a default every other thread follows is a person's
 * to change. Said to the person the agent answers.
 */
export const RUNTIME_TOOL_THREAD_ONLY = "Through this tool only the thread the agent works in is changed. A conversation's default is changed by a person: in chat (/model, /license or /effort with the word channel), in the conversation's settings, on the Activity page or in a voice call.";
const ADMIN_THREAD_SCOPE = "the admin dashboard changes what a conversation runs on, not one session";
// Who may change either scope is one rule on every door (everyParticipant below): whoever the
// conversation admits. A door differs only in which scopes it reaches at all.
const RUNTIME_DOORS = Object.freeze({
  command: "open",
  menu: "open",
  admin: ({ scope }) => (scope === "channel" ? "open" : { excluded: ADMIN_THREAD_SCOPE }),
  activity: "open",
  voice: "open",
  tool: ({ scope }) => (scope === "thread" ? "open" : { excluded: RUNTIME_TOOL_THREAD_ONLY }),
} satisfies SettingDefinition["doors"]);

const metaOf = (ctx: ReadContext): Meta => ctx.meta || {};
const isThread = (ctx: ReadContext): boolean => ctx.scope === "thread";
type SessionRead = Awaited<ReturnType<typeof sessionSelection>>;
/** What the session runs on, read the way a turn reads it; shared by the definitions of one call. */
async function sessionOf(ctx: ReadContext): Promise<SessionRead> {
  if (!ctx.cache.has("runtime.session")) ctx.cache.set("runtime.session", await sessionSelection(str(ctx.target.slug), str(ctx.target.sessionKey), metaOf(ctx)));
  return ctx.cache.get("runtime.session") as SessionRead;
}
/** The conversation's own default (a record naming a license that was since removed names none). */
function conversationOf(ctx: ReadContext): { own: Selection & Triple; effective: Triple & { pool: Pool }; templated: boolean } {
  const meta = metaOf(ctx), projected = (effectiveMeta as (meta: Meta) => Meta)(meta);
  const engine = engineId(meta.engine) ? str(meta.engine) : "";
  const runs = (conversationEngine as (meta: Meta) => string)(meta);
  const model = resolvedModel([projected.model, defaultModel(runs)], runs);
  return {
    own: { engine, licensePool: engine ? readPool(meta.licensePool) : "", model: str(meta.model), effort: str(meta.effort) },
    effective: { engine: runs, pool: readPool(projected.licensePool), model, effort: effortFitsModel(projected.effort, runs, model) ? str(projected.effort) : "" },
    templated: Boolean(projected.engine) && !engine,
  };
}

/** A stored selection as the license setting's value: [] (none), ["any"], or the license and the ones to move to. */
const licenseValue = (engine: string, pool: Pool): string[] => (!engine ? [] : pool === LICENSE_POOL_ANY ? [LICENSE_POOL_ANY] : [engine, ...(Array.isArray(pool) ? pool : [])]);
/** A registered license reads as its harness; an id nothing answers to any more reads as itself. */
const harnessValue = (engine: string): string => (!engine ? "" : harnessOfEngine(engine) || engine);
// What a person typed, as text. The word `default` (or nothing) means "no value of its own at
// this level". How the word is matched is each command's own rule from before the layer, kept
// exactly: /model and /effort read it as typed, /license in any case.
const typed = (raw: unknown): string => {
  if (raw != null && typeof raw !== "string") throw invalid("That value is not text.");
  return str(raw).trim();
};
const orDefault = (text: string): string => (text === "default" ? "" : text);

type Inherited = "channel" | "template" | "gateway" | "session" | null;
/**
 * The license a session with no pin and no live session of its own runs on, and where it comes
 * from: resolveThreadEngine's order below the pin and the minted session (see sessionFollows).
 */
const unpinnedDefault = (meta: Meta): { engine: string; from: "channel" | "gateway" } =>
  (engineId(meta.engine) ? { engine: str(meta.engine), from: "channel" } : { engine: gatewayEngine(), from: "gateway" });
/**
 * A session's read: its own value (`own`), else what it inherits. `keeps`: the value a session
 * with no pin would follow from the level above, given only when the live engine session the
 * thread already has keeps another one (a session stays on the license that started it).
 */
type ThreadRead<V> = { value: V; effective: V; own: boolean; keeps?: V };
async function readRuntime<V>(ctx: ReadContext, of: { thread(session: SessionRead, unpinned: ReturnType<typeof unpinnedDefault>): ThreadRead<V>; channel(conversation: ReturnType<typeof conversationOf>): { value: V; effective: V; own: boolean } }, inheritsFromChannel: (meta: Meta, session: SessionRead) => boolean): Promise<{ value: V; effective: V; inheritedFrom: Inherited; levelDefault?: { effective: V & SettingValue; from: "channel" | "gateway" } }> {
  if (isThread(ctx)) {
    const session = await sessionOf(ctx), unpinned = unpinnedDefault(metaOf(ctx));
    const { value, effective, own, keeps } = of.thread(session, unpinned);
    if (own) return { value, effective, inheritedFrom: null };
    if (keeps !== undefined) return { value, effective, inheritedFrom: "session", levelDefault: { effective: keeps as V & SettingValue, from: unpinned.from } };
    return { value, effective, inheritedFrom: inheritsFromChannel(metaOf(ctx), session) ? "channel" : "gateway" };
  }
  const conversation = conversationOf(ctx);
  const { value, effective, own } = of.channel(conversation);
  return { value, effective, inheritedFrom: own ? null : conversation.templated ? "template" : "gateway" };
}
const namesLicense = (meta: Meta): boolean => engineId(meta.engine);

/** The license that will run under a draft of the form, else the one that runs now. */
async function draftEngine(ctx: ReadContext, draft: Record<string, SettingValue>): Promise<{ engine: string; pool: unknown; harness: string }> {
  const meta = metaOf(ctx);
  const current = isThread(ctx) ? await sessionOf(ctx) : { engine: conversationOf(ctx).effective.engine, pool: conversationOf(ctx).effective.pool };
  const license = Array.isArray(draft[RUNTIME_LICENSE]) ? (draft[RUNTIME_LICENSE] as string[])[0] || "" : "";
  const harness = str(draft[RUNTIME_HARNESS]);
  if (engineId(license) && (!harness || harnessOfEngine(license) === harness)) return { engine: license, pool: "", harness: harnessOfEngine(license) };
  if (isOfferedHarness(harness) && harness !== harnessOfEngine(current.engine)) {
    const first = (primaryLicenseOf as (harness: string, meta: Meta) => string)(harness, meta);
    return { engine: first || current.engine, pool: "", harness };
  }
  return { engine: current.engine, pool: current.pool, harness: harnessOfEngine(current.engine) };
}

/**
 * The record a harness or license list is drawn from: the stored one, or — when the form's draft
 * holds an unsaved approved-harness list (`policy.approvedHarnesses`: entries, or null or "all"
 * for no restriction) — the stored one under that list, so an editor can show what its unsaved
 * lock would leave. For LISTING only: what is checked and planned still reads the stored record.
 */
function listedUnder(ctx: ReadContext, draft: Record<string, SettingValue>): Meta {
  const meta = metaOf(ctx);
  if (!Object.hasOwn(draft, POLICY_APPROVED_HARNESSES)) return meta;
  const lock: unknown = draft[POLICY_APPROVED_HARNESSES];
  if (Array.isArray(lock)) return { ...meta, approvedEngines: lock.map(String) };
  if (lock !== null && lock !== "all") return meta;
  const { approvedEngines: _unrestricted, ...rest } = meta;
  return rest;
}

// ── How a text names the harnesses ──────────────────────────────────────────────────────────────
// A chat or agent-facing sentence that lists harnesses reads them here: the harnesses this gateway
// offers (a license-only harness only once a license of it exists, registry.js isOfferedHarness,
// and that license is usable — switched on, gateway-wide: the same test the setting's options
// apply), by their declared labels, and — where the sentence is about a capability — split by the
// harness adapter's own `supports` fact. Never a harness name written into the sentence.

/** The harnesses this gateway offers anyone, in declaration order. */
export const offeredHarnesses = (): string[] => (offeredHarnessIds as () => string[])()
  .filter((id) => !(isLicenseTemplate as (engine: string) => boolean)(id) || (selectableLicenses as (harness: string, meta: Meta) => string[])(id, {}).length > 0);

/** `ids` by their labels, as one phrase: "Claude Code", "Claude Code or Codex", "Claude Code, Codex or Antigravity". */
export function harnessListText(ids: readonly string[], conjunction = "or"): string {
  const labels = ids.map((id) => harnessName(id)).filter(Boolean);
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} ${conjunction} ${labels.at(-1)}` : labels[0] || "";
}

/** The offered harnesses whose adapter declares `capability` (or, with `has` false, does not). */
export function harnessesSupporting(capability: string, has = true): string[] {
  return offeredHarnesses().filter((id) => (engineSupports as (engine: string, capability: string) => boolean)(id, capability) === has);
}

const everyParticipant = (): AuthorityRule => "participant";
const base = { group: "runtime", scopes: ["thread", "channel"], writer: "runtime", doors: RUNTIME_DOORS, authority: everyParticipant, readable: everyParticipant } as const;

const harness: SettingDefinition<string> = {
  ...base,
  key: RUNTIME_HARNESS,
  label: "Harness",
  // Read when shown: a license-only harness is named once a license of it exists.
  get description() { return `The coding agent that answers: ${harnessListText(offeredHarnesses())}.`; },
  kind: "choice",
  read: (ctx) => readRuntime(ctx, {
    thread: (session, unpinned) => ({ value: harnessValue(session.rawEngine), effective: harnessOfEngine(session.engine), own: Boolean(session.rawEngine),
      ...(harnessOfEngine(session.engine) !== harnessOfEngine(unpinned.engine) ? { keeps: harnessOfEngine(unpinned.engine) } : {}) }),
    channel: ({ own, effective }) => ({ value: harnessValue(own.engine), effective: harnessOfEngine(effective.engine), own: Boolean(own.engine) }),
  }, namesLicense),
  options: async (ctx, draft) => (selectableHarnesses as (meta: Meta) => string[])(listedUnder(ctx, draft)).map((id) => ({ value: id, label: harnessName(id) })),
  // A harness id, or a license id named where the harness goes.
  parse: (raw) => orDefault(typed(raw)),
};

const license: SettingDefinition<string | string[]> = {
  ...base,
  key: RUNTIME_LICENSE,
  label: "License",
  description: "Which license of the harness answers, and the licenses a turn moves to when that one cannot.",
  kind: "multi-choice",
  dependsOn: [RUNTIME_HARNESS],
  read: (ctx) => readRuntime<string | string[]>(ctx, {
    thread: (session, unpinned) => ({ value: licenseValue(session.rawEngine, readPool(session.rawPool)), effective: licenseValue(session.engine, describePool(session.engine, session.pool)), own: Boolean(session.rawEngine),
      ...(session.engine !== unpinned.engine ? { keeps: licenseValue(unpinned.engine, describePool(unpinned.engine, readPool(session.inheritedPool))) } : {}) }),
    channel: ({ own, effective }) => ({ value: licenseValue(own.engine, own.licensePool), effective: licenseValue(effective.engine, describePool(effective.engine, effective.pool)), own: Boolean(own.engine) }),
  }, namesLicense),
  async options(ctx, draft) {
    const at = await draftEngine(ctx, draft);
    const picker = pickerFor({ harness: at.harness, meta: listedUnder(ctx, draft), engine: at.engine, pool: at.pool });
    // The license step exists only when this harness has several licenses usable here.
    return picker.show ? [{ value: LICENSE_POOL_ANY, label: "Any license" }, ...picker.licenses.map((item) => ({ value: item.id, label: item.label }))] : [];
  },
  // A list is a license step's pick: "any" or the license to run on, then the ones to move to;
  // an empty list is no pin. Its items are ids, never typed words: `default` in a list is a
  // license nobody has. Text is what a person typed (names, numbers or ids of the list a surface
  // printed): it is read against the harness's licenses when the change is planned. No text, or
  // the word `default`: no pin.
  parse(raw) {
    // A selection a door resolved reads as the value it stores (see resolvedByDoor).
    if (raw instanceof DoorResolved) {
      const selection = resolvedSelection(raw);
      return licenseValue(selection.engine, selection.licensePool);
    }
    if (Array.isArray(raw)) {
      if (raw.some((item) => typeof item !== "string")) throw invalid("A license selection is a list of license ids.");
      return [...raw];
    }
    const text = typed(raw);
    return text && text.toLowerCase() !== "default" ? text : [];
  },
};

const model: SettingDefinition<string> = {
  ...base,
  key: RUNTIME_MODEL,
  label: "Model",
  description: "The model the harness runs, when not its default.",
  kind: "choice",
  dependsOn: [RUNTIME_HARNESS, RUNTIME_LICENSE],
  read: (ctx) => readRuntime(ctx, {
    thread: (session) => ({ value: str(session.rawModel), effective: session.model, own: Boolean(session.rawModel) }),
    channel: ({ own, effective }) => ({ value: own.model, effective: effective.model, own: Boolean(own.model) }),
  }, (meta, session) => Boolean(meta.model) && session.model === meta.model),
  async options(ctx, draft) {
    const { engine } = await draftEngine(ctx, draft);
    // The list a person chooses from is the provider's current one, on every door.
    await (refreshEngineModels as (engine: string) => Promise<unknown>)(engine);
    return modelsFor(engine).map((item): SettingOption => ({ value: item.value, label: item.label || item.value, ...(item.description ? { note: item.description } : {}) }));
  },
  // Never refreshes anything: whether the name is a model of the license is judged when the change is planned.
  parse: (raw) => (raw instanceof DoorResolved ? resolvedText(raw) : orDefault(typed(raw))),
};

const effort: SettingDefinition<string> = {
  ...base,
  key: RUNTIME_EFFORT,
  label: "Effort",
  description: "How much reasoning the model spends, when not its default.",
  kind: "choice",
  dependsOn: [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL],
  read: (ctx) => readRuntime(ctx, {
    thread: (session) => ({ value: str(session.rawEffort), effective: session.effort, own: Boolean(session.rawEffort) }),
    channel: ({ own, effective }) => ({ value: own.effort, effective: effective.effort, own: Boolean(own.effort) }),
  }, (meta, session) => Boolean(meta.effort) && session.effort === meta.effort),
  async options(ctx, draft) {
    const { engine } = await draftEngine(ctx, draft);
    const chosen = str(draft[RUNTIME_MODEL]);
    // A draft that CLEARS the model ("" chosen) is judged, like the save, against the model the
    // level then follows: the conversation's for a session, the template's for a conversation,
    // then the license's default. Without a model in the draft, against the one that runs now.
    const cleared = Object.hasOwn(draft, RUNTIME_MODEL) && !chosen;
    const below = isThread(ctx) ? str(metaOf(ctx).model) : str((effectiveMeta as (meta: Meta) => Meta)({ ...metaOf(ctx), model: "" }).model);
    const current = cleared ? below : isThread(ctx) ? (await sessionOf(ctx)).model : conversationOf(ctx).effective.model;
    return effortsFor(engine, chosen && modelBelongs(chosen, engine) ? chosen : resolvedModel([current, defaultModel(engine)], engine)).map((value) => ({ value, label: value }));
  },
  // An effort is matched in lower case; `Default` is therefore an effort nobody offers. One a
  // door judged itself is stored as it judged it, in the letters it was handed over in.
  parse: (raw) => (raw instanceof DoorResolved ? resolvedText(raw) : orDefault(typed(raw)).toLowerCase()),
};

/**
 * What a thread (or, at scope channel, a conversation's default) runs on, in one sentence a door
 * can say as it is: harness, model and effort, each as the Activity page's Settings panel shows
 * it (panelValueText). Empty when the views hold none of the three.
 */
export function runtimeSummaryText(views: readonly SettingView[], scope: "thread" | "channel"): string {
  const parts = ([[RUNTIME_HARNESS, "harness"], [RUNTIME_MODEL, "model"], [RUNTIME_EFFORT, "effort"]] as const)
    .flatMap(([key, word]) => { const view = views.find((item) => item.key === key); return view ? [`${word} ${panelValueText(view)}`] : []; });
  if (!parts.length) return "";
  return `${scope === "thread" ? "This thread runs on" : "This conversation's default is"} ${parts.join(", ")}.`;
}

export const RUNTIME_SETTINGS: readonly SettingDefinition[] = Object.freeze([harness, license, model, effort].map((definition) => Object.freeze(definition) as unknown as SettingDefinition));

/**
 * What a session with no harness or license of its own keeps, and what a NEW session here would
 * start on instead, when the two differ: named as the harness where the harness differs, else
 * as the license. Null when the session has its own or runs on what it would follow anyway (the
 * same condition under which the read says inheritedFrom "session"). One answer for the runtime
 * note (readThreadRuntime) and the answer to a reset (sessionStays).
 */
export type SessionKeeps = { kept: string; startsOn: string; from: "channel" | "gateway" };
function sessionKeeps(now: SessionRead, meta: Meta): SessionKeeps | null {
  const unpinned = unpinnedDefault(meta);
  if (now.rawEngine || now.engine === unpinned.engine) return null;
  const otherHarness = harnessOfEngine(now.engine) !== harnessOfEngine(unpinned.engine);
  const named = (engine: string): string => (otherHarness ? harnessOfEngine(engine) : engine);
  return { kept: named(now.engine), startsOn: named(unpinned.engine), from: unpinned.from };
}

/** One runtime value of a session as the layer reads it: what runs, and where it comes from. */
export type ThreadRuntimeValue = { effective: string; inheritedFrom: Inherited };
/**
 * What one session runs on and where each value comes from, read by the SAME definitions
 * `list_settings` reads at thread scope (no door, no authority: the caller is the gateway itself,
 * for its own runtime note, gateway/runtime-provenance.ts). `engine` is the license the session
 * runs on with the license setting's provenance; `harness` is the harness setting's. `keeps`:
 * what a new session here would start on, when the live one keeps another (sessionKeeps).
 */
export async function readThreadRuntime(slug: string, sessionKey: string, meta: Meta): Promise<Record<"harness" | "engine" | "model" | "effort", ThreadRuntimeValue> & { keeps: SessionKeeps | null }> {
  const ctx = { scope: "thread", target: { slug, sessionKey }, meta, cache: new Map<string, unknown>() } as unknown as ReadContext;
  // In order, so the four share the one session read the first one caches.
  const harnessRead = await harness.read(ctx), licenseRead = await license.read(ctx);
  const modelRead = await model.read(ctx), effortRead = await effort.read(ctx);
  const session = await sessionOf(ctx);
  return {
    keeps: sessionKeeps(session, metaOf(ctx)),
    harness: { effective: str(harnessRead.effective), inheritedFrom: harnessRead.inheritedFrom },
    engine: { effective: session.engine, inheritedFrom: licenseRead.inheritedFrom },
    model: { effective: str(modelRead.effective), inheritedFrom: modelRead.inheritedFrom },
    effort: { effective: str(effortRead.effective), inheritedFrom: effortRead.inheritedFrom },
  };
}

// ── The writer ────────────────────────────────────────────────────────────────────────────────
type Given = { harness?: string; license?: string | string[]; model?: string; effort?: string };

/**
 * Everything the door submitted about the runtime, changed or not. A submitted value that equals
 * the stored one is no change for the service, yet it still says what the person asked for: a
 * harness word in a session already on that harness is how today's `/model codex` re-resolves a
 * pin that stopped being usable. The service hands over an unchanged value only from an actor
 * who could have changed that setting through this door, and judges every setting the plan
 * moves again at the write (./service.ts WriterInput.unchanged).
 */
function given(input: WriterInput): Given {
  const values = new Map<string, SettingValue>([...input.unchanged, ...input.changes].map((change) => [change.definition.key, change.value]));
  const out: Given = {};
  if (values.has(RUNTIME_HARNESS)) out.harness = values.get(RUNTIME_HARNESS) as string;
  if (values.has(RUNTIME_LICENSE)) out.license = values.get(RUNTIME_LICENSE) as string | string[];
  if (values.has(RUNTIME_MODEL)) out.model = values.get(RUNTIME_MODEL) as string;
  if (values.has(RUNTIME_EFFORT)) out.effort = values.get(RUNTIME_EFFORT) as string;
  return out;
}

/** What the door resolved itself, when the change is made of such values; null for a change the layer reads. */
function resolvedByDoorIn(input: WriterInput): { selection?: Selection; model?: string; effort?: string } | null {
  const submitted = [...input.unchanged, ...input.changes];
  const resolved = submitted.filter((change) => change.raw instanceof DoorResolved);
  if (!resolved.length) return null;
  if (resolved.length !== submitted.length) throw new TypeError("A runtime change is either resolved by its door or read by the layer, never both in one request.");
  const out: { selection?: Selection; model?: string; effort?: string } = {};
  for (const change of resolved) {
    const raw = change.raw as DoorResolved;
    if (change.definition.key === RUNTIME_LICENSE) out.selection = resolvedSelection(raw);
    else if (change.definition.key === RUNTIME_MODEL) out.model = resolvedText(raw);
    else if (change.definition.key === RUNTIME_EFFORT) out.effort = resolvedText(raw);
    else throw new TypeError("A door hands a resolved selection over where the license goes: the harness is part of it.");
  }
  return out;
}

/**
 * The values to write over what a level holds (`held`) for a change its door resolved: what it
 * names, and — beside a named selection or model — the model and effort the level held, kept only
 * while they still fit what will run (`runs`).
 */
function resolvedWrite(asked: { selection?: Selection; model?: string; effort?: string }, held: { model: string; effort: string }, keep: { runs: string; modelChain: unknown[] }): { engine?: string; licensePool?: Pool; model?: string; effort?: string } {
  const out: { engine?: string; licensePool?: Pool; model?: string; effort?: string } = {};
  if (asked.selection || asked.model !== undefined) {
    const kept = keepWhatStillFits({ engine: keep.runs, held: { model: asked.model !== undefined ? asked.model : held.model, effort: held.effort }, modelChain: keep.modelChain });
    if (asked.selection) Object.assign(out, { engine: asked.selection.engine, licensePool: asked.selection.licensePool, model: kept.model, effort: kept.effort });
    // A model alone: the effort beside it is written only when it no longer fits.
    else if (kept.effort !== held.effort) out.effort = kept.effort;
  }
  if (asked.model !== undefined) out.model = asked.model;
  if (asked.effort !== undefined) out.effort = asked.effort;
  return out;
}

/**
 * The refusal for a harness the conversation's Approved harnesses list leaves out entirely, in the
 * one sentence every other door gives for it ("… is not approved for this conversation. Approved
 * here: …"); "" when the list admits one of its licenses, so something else keeps them from running.
 */
function notApprovedHere(harnessId: string, meta: Meta): string {
  const ids = (licensesOfHarness as (harness: string) => string[])(harnessId);
  const approved = isChannelEngineApproved as (meta: Meta, engine: string) => boolean;
  if (!ids.length || ids.some((id) => approved(meta, id))) return "";
  return (channelEngineRefusal as (meta: Meta, engine: string) => string)(meta, ids.includes(harnessId) ? harnessId : ids[0]);
}
const unlicensed = (harnessId: string) => invalid(`${harnessName(harnessId)} has no license this conversation can use.`, { kind: "harness-unlicensed", harness: harnessName(harnessId) });
const modelUsage = () => invalid("That model does not belong to the selected harness.", { kind: "model-usage" });
const effortUnknown = (available: readonly string[]) => invalid(`Choose an effort from: ${available.join(", ")}, default.`, { kind: "effort-unknown", available: [...available] });

/** The licenses a person named, read against the harness's own list. */
function namedLicenses(text: string, harnessId: string, at: { meta: Meta; engine: string; pool: unknown }): { license: string; also: string[] } {
  const name = harnessName(harnessId);
  // The license step exists only when this harness has several licenses usable here.
  const picker = pickerFor({ harness: harnessId, meta: at.meta, engine: at.engine, pool: at.pool });
  if (!picker.show) throw invalid(`${name} has a single license here, so there is nothing to choose.`, { kind: "license-single", harness: name });
  const choice = (readLicenseChoice as (text: string, licenses: LicenseOption[]) => { error?: string; license?: string; also?: string[] })(text, picker.licenses);
  if (choice.error) throw invalid(choice.error, { kind: "license-unknown", problem: choice.error, harness: name, licenses: picker.licenses });
  return { license: str(choice.license), also: choice.also || [] };
}

/**
 * A model name against the license that will run it, on every door (owner decision 15): one
 * that license can serve, and either a name of a known shape or one that license lists.
 */
function modelAccepted(name: string, engine: string): boolean {
  if (/\s/.test(name)) return false;
  if (!name) return true;
  const listed = isLicenseListedModel as (model: string, engine?: string) => boolean;
  return (isValidModel(name) || listed(name, engine)) && modelBelongs(name, engine);
}

type Level = {
  /** The license that runs here now, and the selection it runs under. */
  engine: string;
  pool: unknown;
  /** What is stored at this level ("" where nothing is). */
  own: { engine: string; pool: unknown; model: string; effort: string };
  /** The model a turn here resolves to now. */
  model: string;
  /** The models below a level's own, in the order a run tries them, before the license's default. */
  inheritedModels: unknown[];
  /** The license that runs once this level names none. */
  follows(): Promise<string>;
  /**
   * What a model alone leaves stored as the selection. A session stores the license it runs on
   * beside the model (its rows are a pin). A conversation's default keeps what it stores itself:
   * one that names no license follows the level above, and a model must leave it following.
   */
  modelAloneKeeps: "running" | "own";
};

/** The selection, model and effort to store for what the door submitted. Throws the refusal. */
async function planLevel(input: WriterInput, level: Level): Promise<(Selection & Triple) | { effort: string }> {
  const meta = input.ctx.meta || {};
  const asked = given(input);
  const admit = (engine: string): Promise<unknown> => selectable(engine, { channelId: str(meta.channelId) || str(input.target.channelId), meta });
  // An effort alone changes nothing else: it is judged against the model that runs now.
  if (asked.harness === undefined && asked.license === undefined && asked.model === undefined) {
    const level_ = str(asked.effort);
    if (!effortFitsModel(level_, level.engine, level.model)) throw effortUnknown(effortsFor(level.engine, level.model));
    return { effort: level_ };
  }

  let next: Selection;
  const picked = Array.isArray(asked.license) && asked.license.length ? asked.license : null;
  if (asked.harness) {
    const wanted = asked.harness;
    if (isOfferedHarness(wanted)) {
      if (!usableLicenses(wanted, meta).length) {
        // No license of that harness can run here. The Approved harnesses list says so in its own
        // sentence when it is the reason, its own sign-in when that is.
        const locked = notApprovedHere(wanted, meta);
        if (locked) throw invalid(locked, { kind: "worded", text: locked });
        await admit(wanted);
        throw unlicensed(wanted);
      }
      const named = typeof asked.license === "string" && asked.license ? namedLicenses(asked.license, wanted, { meta, engine: level.engine, pool: level.pool }) : null;
      next = named ? resolveSelection({ kind: "picked", harness: wanted, ...named }, { meta })
        : picked ? resolveSelection({ kind: "picked", harness: wanted, license: picked[0], also: picked.slice(1) }, { meta })
          : resolveSelection({ kind: "harness-word", harness: wanted }, { meta, pinned: { engine: level.own.engine, pool: level.own.pool } });
    } else if (engineId(wanted)) next = resolveSelection({ kind: "engine", engine: wanted, pool: "none" }, { meta });
    else throw invalid("That harness is not one this conversation can run on.");
  } else if (asked.harness === "" || (Array.isArray(asked.license) && !asked.license.length)) {
    // No pin: this level follows the one above again.
    next = resolveSelection({ kind: "follow" }, { meta });
  } else if (asked.license !== undefined) {
    // Licenses of the harness this level is on.
    const on = harnessOfEngine(level.engine);
    const named = picked ? { license: picked[0], also: picked.slice(1) } : namedLicenses(str(asked.license), on, { meta, engine: level.engine, pool: level.pool });
    next = resolveSelection({ kind: "picked", harness: on, ...named }, { meta });
  } else {
    // A model alone: the level stays on its selection and only the model changes.
    next = level.modelAloneKeeps === "own"
      ? { engine: level.own.engine, licensePool: level.own.engine ? describePool(level.own.engine, level.own.pool) : "" }
      : { engine: level.engine, licensePool: describePool(level.engine, level.pool) };
  }

  // "Any license" names no license to run on first: the pick resolves it to the harness's own.
  // A level that already stores a license of that harness keeps it as the first one — the
  // layer's one reading of "this license first, then any other" — so choosing Any license, or
  // saving a form that shows it, never trades the stored license for the harness's own.
  if (next.licensePool === LICENSE_POOL_ANY && level.own.engine && level.own.engine !== next.engine
    && harnessOfEngine(level.own.engine) === harnessOfEngine(next.engine) && usableLicenses(harnessOfEngine(next.engine), meta).includes(level.own.engine)) {
    next = { engine: level.own.engine, licensePool: LICENSE_POOL_ANY };
  }

  const runs = next.engine || await level.follows();
  if (asked.model !== undefined && !modelAccepted(asked.model, runs)) throw modelUsage();
  if (next.engine) await admit(next.engine);
  // Model and effort stay only while they still belong to the license that will run. A model the
  // door named replaces the one that was held.
  const kept = keepWhatStillFits({
    engine: runs,
    held: { model: asked.model !== undefined ? asked.model : level.own.model, effort: level.own.effort },
    modelChain: [...level.inheritedModels, defaultModel(runs)],
  });
  let level_ = kept.effort;
  if (asked.effort !== undefined) {
    const runsModel = resolvedModel([kept.model, ...level.inheritedModels, defaultModel(runs)], runs);
    if (!effortFitsModel(asked.effort, runs, runsModel)) throw effortUnknown(effortsFor(runs, runsModel));
    level_ = asked.effort;
  }
  return { engine: next.engine, licensePool: next.licensePool, model: asked.model !== undefined ? asked.model : kept.model, effort: level_ };
}

const diff = (pairs: [string, unknown, unknown][]): OutcomeDiff[] =>
  pairs.filter(([, from, to]) => JSON.stringify(from) !== JSON.stringify(to)).map(([key, from, to]) => ({ key, from, to }));
const selectionDiff = (before: Selection & { model: string; effort: string }, after: Selection & { model: string; effort: string }): OutcomeDiff[] => diff([
  [RUNTIME_HARNESS, harnessValue(before.engine), harnessValue(after.engine)],
  [RUNTIME_LICENSE, licenseValue(before.engine, before.licensePool), licenseValue(after.engine, after.licensePool)],
  [RUNTIME_MODEL, before.model, after.model],
  [RUNTIME_EFFORT, before.effort, after.effort],
]);
const storedFields = (values: { engine: unknown; licensePool: unknown; model: unknown; effort: unknown }): WriterPlan["stored"] => [
  { field: "engine", setting: RUNTIME_LICENSE, value: values.engine },
  { field: "licensePool", setting: RUNTIME_LICENSE, value: values.licensePool },
  { field: "model", setting: RUNTIME_MODEL, value: values.model },
  { field: "effort", setting: RUNTIME_EFFORT, value: values.effort },
];

/** Without a pin a session keeps the engine its live session was born under, else the conversation's (resolveThreadEngine's order below the pin). */
async function sessionFollows(slug: string, sessionKey: string, meta: Meta): Promise<string> {
  const minted = await (getSessionEngine as (slug: string, key: string) => Promise<string>)(slug, sessionKey).catch(() => "");
  return engineId(minted) ? minted : engineId(meta.engine) ? str(meta.engine) : gatewayEngine();
}
const asSelection = (stored: ThreadRuntimeRows) => ({ engine: stored.engine, licensePool: readPool(stored.licensePool), model: stored.model, effort: stored.effort });
const threadOutcomes = (before: ThreadRuntimeRows, after: ThreadRuntimeRows) => selectionDiff(asSelection(before), asSelection(after));
const ownOf = (record: ChannelSettings) => ({ engine: str(record.engine), licensePool: readPool(record.licensePool), model: str(record.model), effort: str(record.effort) });
const channelOutcomes = (before: ChannelSettings, after: ChannelSettings) => selectionDiff(ownOf(before), ownOf(after));
/**
 * A conversation's own four stored fields, as a change at conversation scope compares them: what
 * a door that shows a form sends back as `expected`, so a form filled before somebody else
 * changed the default is refused as stale. (A session's are thread-engine.js threadRuntimeRows.)
 */
export const conversationRuntimeStored = (record: ChannelSettings | null | undefined): { engine: string; licensePool: Pool; model: string; effort: string } => ownOf(record || {});

/**
 * A session's rows for a change its door resolved. The write is decided inside its transaction,
 * on the rows it replaces, and names only the kinds the door named: it is each row written
 * beside whatever the others hold by then, which is what these doors' own writes always were, so
 * nothing is compared with what the change was planned on.
 */
async function planThreadResolved(input: WriterInput, asked: NonNullable<ReturnType<typeof resolvedByDoorIn>>): Promise<WriterPlan> {
  const meta = input.ctx.meta || {};
  const slug = str(input.target.slug), sessionKey = str(input.target.sessionKey);
  const session = await sessionSelection(slug, sessionKey, meta);
  const runs = asked.selection ? asked.selection.engine || await sessionFollows(slug, sessionKey, meta) : session.engine;
  if (asked.model && !modelAccepted(asked.model, runs)) throw modelUsage();
  const write = (rows: ThreadRuntimeRows): ThreadRuntimeWrite => resolvedWrite(asked, rows, { runs, modelChain: [meta.model, defaultModel(runs)] });
  const rows = (threadRuntimeRows as (slug: string, key: string) => ThreadRuntimeRows)(slug, sessionKey);
  return {
    stored: storedFields({ ...rows, licensePool: readPool(rows.licensePool) }),
    comparesStored: false,
    preview: threadOutcomes(rows, (threadRuntimeRowsAfter as (before: ThreadRuntimeRows, write: ThreadRuntimeWrite) => ThreadRuntimeRows)(rows, write(rows))),
    thread: { write, outcomes: threadOutcomes },
  };
}

/** A conversation's default for a change its door resolved: see planThreadResolved. */
async function planChannelResolved(input: WriterInput, asked: NonNullable<ReturnType<typeof resolvedByDoorIn>>): Promise<WriterPlan> {
  const meta = input.ctx.meta || {};
  const runs = asked.selection ? asked.selection.engine || conversationFollows(meta) : (conversationEngine as (meta: Meta) => string)(meta);
  if (asked.model && !modelAccepted(asked.model, runs)) throw modelUsage();
  const patch = (current: ChannelSettings): Partial<ChannelSettings> => resolvedWrite(asked, { model: str(current.model), effort: str(current.effort) }, { runs, modelChain: [defaultModel(runs)] });
  const planned = { ...meta, ...patch(meta) };
  return {
    stored: storedFields(ownOf(meta)),
    storedIn: (current) => ownOf(current as ChannelSettings),
    comparesStored: false,
    preview: channelOutcomes(meta, planned),
    channel: { patch, outcomes: channelOutcomes },
    ...sessionFollowsDefault(input, { selection: asked.selection !== undefined }, planned),
  };
}

/**
 * A conversation's default changed from inside a session applies to that session too (owner
 * decision 7): the rule the chat wizard had by a second write of its own, here once for every
 * door that names the session the change was made from (SettingTarget.sessionKey).
 *   - The harness or the license was submitted: the session's own harness, license, model and
 *     effort are dropped, so nothing shadows the default just stored. A session whose live
 *     engine session was started on another license than the default now names (the same harness
 *     included) is set to the new selection itself instead: left unpinned it would stay where it
 *     started, because a changed default never moves a live session by itself.
 *   - Only a model or an effort was submitted: the session's own model and effort are dropped.
 *     Its own license stays, as it did through the wizard's later steps.
 * Decided on what was SUBMITTED, whether or not it changed the default (a person who picks, from
 * inside a thread, the default the conversation already has still asks for it here), and on the
 * record as it is stored after the conversation's write. One `thread_setting_changed` row names
 * what the session lost.
 *
 * `planned` is the conversation's record as the change would leave it: what a read-back says the
 * session would lose before anything is written (`sessionPreview`). The effect itself decides
 * again on what is stored then. A reset that fails leaves the stored default as it is; the
 * answer then says the session kept its own choice (`effectsFailed`).
 */
function sessionFollowsDefault(input: WriterInput, submitted: { selection: boolean }, planned: ChannelSettings): Pick<WriterPlan, "effects" | "sessionPreview" | "effectsFailed"> {
  const slug = str(input.target.slug), sessionKey = str(input.target.sessionKey);
  if (!slug || !sessionKey) return {};
  /** The rows the rule writes for a default stored as `record`, and whether the session is set to the selection itself. */
  const decide = async (record: ChannelSettings): Promise<{ now: ReturnType<typeof ownOf>; moves: boolean; write: ThreadRuntimeWrite }> => {
    const now = ownOf(record);
    const names = engineId(now.engine);
    const minted = submitted.selection && names ? await (getSessionEngine as (slug: string, key: string) => Promise<string>)(slug, sessionKey).catch(() => "") : "";
    const moves = Boolean(minted) && minted !== now.engine;
    const write: ThreadRuntimeWrite = !submitted.selection ? { model: "", effort: "" }
      : moves ? { engine: now.engine, licensePool: now.licensePool, model: "", effort: "" }
        : { engine: "", licensePool: "", model: "", effort: "" };
    return { now, moves, write };
  };
  const followedOf = (moves: boolean, selection: string): SessionFollowed => (!submitted.selection ? { kind: "values" } : moves ? { kind: "moved", selection } : { kind: "follows" });
  return {
    effectsFailed: SESSION_NOT_FOLLOWED,
    async sessionPreview() {
      const { now, moves, write } = await decide(planned);
      const rows = (threadRuntimeRows as (slug: string, key: string) => ThreadRuntimeRows)(slug, sessionKey);
      if (!threadOutcomes(rows, (threadRuntimeRowsAfter as (before: ThreadRuntimeRows, write: ThreadRuntimeWrite) => ThreadRuntimeRows)(rows, write)).length) return undefined;
      return followedOf(moves, (describeSelectionText as (selection: Loose) => string)({ engine: now.engine, pool: now.licensePool, meta: planned }) || now.engine);
    },
    async effects() {
      const record = (await getChannelMeta(slug) as ChannelSettings | null) || {};
      const { moves, write } = await decide(record);
      const rows = (changeThreadRuntime as (slug: string, key: string, plan: (rows: ThreadRuntimeRows) => ThreadRuntimeWrite | null) => { before: ThreadRuntimeRows; after: ThreadRuntimeRows })(slug, sessionKey, () => write);
      const changed = threadOutcomes(rows.before, rows.after);
      if (!changed.length) return;
      await logThreadSettingChange({ channelId: str(input.target.channelId) || str(record.channelId), slug, sessionKey, actor: input.door.actor.accountId, door: input.door.door, source: input.door.source,
        changed: changed.map(({ key, from, to }) => ({ key, from: from as SettingValue, to: to as SettingValue })) });
      const followed = followedOf(moves, moves ? (await sessionSelection(slug, sessionKey, record)).described() : "");
      return { notes: [sessionFollowedText(followed)], session: followed };
    },
  };
}

/** What clearing a conversation's default hands it to: a template's license, else the gateway's. */
const conversationFollows = (meta: Meta): string => (conversationEngine as (meta: Meta) => string)({ ...meta, engine: "", licensePool: "" });

async function planThread(input: WriterInput): Promise<WriterPlan> {
  const resolved = resolvedByDoorIn(input);
  if (resolved) return planThreadResolved(input, resolved);
  const meta = input.ctx.meta || {};
  const slug = str(input.target.slug), sessionKey = str(input.target.sessionKey);
  // The rows the change is planned on, read before anything is awaited: a save that lands while
  // the plan is being made (while a license is checked for being usable) is then a stale write.
  const rows = (threadRuntimeRows as (slug: string, key: string) => ThreadRuntimeRows)(slug, sessionKey);
  const session = await sessionSelection(slug, sessionKey, meta);
  const planned = await planLevel(input, {
    engine: session.engine, pool: session.pool, model: session.model,
    own: { engine: session.rawEngine, pool: session.rawPool, model: str(session.rawModel), effort: str(session.rawEffort) },
    inheritedModels: [meta.model],
    modelAloneKeeps: "running",
    follows: () => sessionFollows(slug, sessionKey, meta),
  });
  // The rows are decided here, on what the session held when the change was planned, and written
  // as decided. A selection therefore holds only on those rows: the store refuses the write when
  // the rows the door showed (the request's `expected`) or, without one, the rows planned on are
  // no longer the stored ones. An effort alone is one row written beside whatever the others
  // hold by then, as `/effort` always was.
  const write: ThreadRuntimeWrite = planned;
  const outcomes = threadOutcomes;
  const after: ThreadRuntimeRows = "engine" in planned
    ? { engine: planned.engine, licensePool: planned.engine ? storePool(readPool(planned.licensePool)) : "", model: planned.model.trim(), effort: planned.effort.trim() }
    : { ...rows, effort: planned.effort.trim() };
  return {
    stored: storedFields({ ...rows, licensePool: readPool(rows.licensePool) }),
    preview: outcomes(rows, after),
    ...("engine" in planned ? {} : { comparesStored: false }),
    thread: { write: () => write, outcomes },
    ...("engine" in planned && !planned.engine ? { effects: () => sessionStays(slug, sessionKey, meta) } : {}),
  };
}

/**
 * After a change that leaves a session without a harness or license of its own: when the live
 * engine session the thread already has keeps it on another license than the default it would
 * follow, the answer says so (a session with no pin stays where it started, resolveThreadEngine),
 * so a reset never reads as a move it did not make.
 */
async function sessionStays(slug: string, sessionKey: string, meta: Meta): Promise<{ notes: string[] } | undefined> {
  const keeps = sessionKeeps(await sessionSelection(slug, sessionKey, meta), meta);
  return keeps ? { notes: [sessionStaysText(keeps.kept, keeps.startsOn, keeps.from)] } : undefined;
}

async function planChannel(input: WriterInput): Promise<WriterPlan> {
  const resolved = resolvedByDoorIn(input);
  if (resolved) return planChannelResolved(input, resolved);
  const meta = input.ctx.meta || {};
  const conversation = conversationOf(input.ctx);
  const planned = await planLevel(input, {
    engine: conversation.effective.engine, pool: conversation.effective.pool, model: conversation.effective.model,
    own: { engine: conversation.own.engine, pool: conversation.own.licensePool, model: conversation.own.model, effort: conversation.own.effort },
    inheritedModels: [],
    modelAloneKeeps: "own",
    follows: async () => conversationFollows(meta),
  });
  const next = "engine" in planned ? planned : { engine: conversation.own.engine, licensePool: conversation.own.licensePool, model: conversation.own.model, effort: planned.effort };
  // The same last check every settings form makes of the triple it is about to store, against
  // the license that will run it: the one it names, else the one the conversation falls back to
  // (never the one a cleared default is leaving, which may be the very reason it is cleared).
  const { patch } = runtimeSettingsPatch(next, { gatewayEngine: next.engine || conversationFollows(meta) });
  const stored = { ...patch, licensePool: patch.engine ? next.licensePool : "" as Pool };
  const own = ownOf;
  const outcomes = channelOutcomes;
  // Written as decided here: the service refuses the write as stale when the conversation's four
  // fields are no longer what the door showed or, without that, what this plan was made on.
  return {
    stored: storedFields(own(meta)),
    storedIn: (current) => own(current as ChannelSettings),
    preview: outcomes(meta, { ...meta, ...stored }),
    channel: { patch: () => stored, outcomes },
    ...sessionFollowsDefault(input, { selection: "engine" in planned && (given(input).harness !== undefined || given(input).license !== undefined) }, { ...meta, ...stored }),
  };
}

export const runtimeWriter: SettingWriter = {
  plan: (input) => (input.scope === "thread" ? planThread(input) : planChannel(input)),
};
