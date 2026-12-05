// The Teams and Google Chat settings engine as a door of the settings layer
// (src/gateway/settings/): what the General card, the typed `/settings` commands and the model
// dialog write about a conversation's or one session's harness, license, model and effort goes
// through the layer's one writer from here.
//
// The engine (./settings-general.js) still reads the card and words every refusal itself: it
// resolves what was submitted into the selection, model and effort to store, exactly as it did
// before the layer, and hands over that result as explicit values. The layer then repeats its
// own admission, compares what is stored with what the change was planned on, writes, and adds
// the `thread_setting_changed` audit row a session's change never had from this door.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { readLicensePool, storeLicensePool } from "../../engines/license-state.js";
import { harnessOf } from "../../engines/registry.js";
import { isAuthorized } from "../../gateway/modes.js";
import { refusalOf } from "../../gateway/settings/refusal.ts";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, resolveSelection } from "../../gateway/settings/runtime.ts";
import { changeSettings, prepareSettingsChange } from "../../gateway/settings/service.ts";
import type { DoorContext, PreparedChange, SettingChange, SettingRefusal, SettingScope } from "../../gateway/settings/types.ts";
import { StaleThreadSettings } from "../../gateway/thread-engine.js";

type Pool = "" | "any" | string[];
/** The part of a settings context (./settings.js createTeamsSettingsContext) this door reads. */
export interface SettingsDoorContext {
  ownerId: string;
  channelId: string;
  sessionKey?: string;
  entry: { slug: string };
  meta: ChannelSettings;
  /** The audit label of the surface: `teams_settings`, `googlechat_settings`, `googlechat_settings_dialog`. */
  source?: string;
  /** A card other people can see: a posted card, or a typed command's reply. */
  publicCredentials?: boolean;
  isShared?: boolean;
  userIsAdmin?: boolean;
  userIsApproved?: boolean;
  /** The roster check: throws when the person may no longer open these settings. */
  authorize(): Promise<SettingsDoorContext>;
}
/** What the engine resolved a submitted form into: the selection, model and effort to store. */
export interface RuntimeValues { engine: string; licensePool: Pool; model: string; effort: string }
/** What a scope stores of its own, the license pool as its stored text. */
export interface OwnSelection { engine: string; licensePool: string }

export const SETTINGS_MOVED = "These settings changed. Reopen General before applying your changes.";
const authorized = isAuthorized as (meta: ChannelSettings, userId: string, isDM: boolean, who: { authorId: string; isAdminUser: boolean; isApprovedUser: boolean }) => boolean;
const poolText = (pool: unknown): string => (storeLicensePool as (pool: unknown) => string)((readLicensePool as (value: unknown) => Pool)(pool));

/** The person may talk in this conversation as its record stands; `ctx` carries their roles as last read. */
export function assertCurrentAuthorized(ctx: SettingsDoorContext, meta: ChannelSettings = ctx.meta): void {
  const who = { authorId: ctx.ownerId, isAdminUser: Boolean(ctx.userIsAdmin), isApprovedUser: Boolean(ctx.userIsApproved) };
  if (!authorized(meta, ctx.ownerId, Boolean(meta.isDM), who)) throw new Error("You are no longer authorized to use this conversation.");
}

/**
 * This door, for the settings layer. Admission is the engine's own proof before every write: the
 * roster check, then the conversation's access as stored right then, each with its own words.
 * `preserve` names what this engine did before the layer where other doors do something else: a
 * change is saved while the session works and applies to its next turn, an effort is kept while
 * it fits the model that will run, a model must belong to the license, the model list is the
 * stored one, and two checks already ran in the engine, before the layer, so each refusal keeps
 * its place and its words: whether the license can be selected, and whether the effort fits the
 * model that will run (the engine's form also counts the model a direct message takes from its
 * template, which the layer's own check does not).
 */
export function settingsDoor(ctx: SettingsDoorContext): DoorContext {
  return {
    door: "menu",
    source: ctx.source || "teams_settings",
    actor: { accountId: ctx.ownerId, principal: "person", trusted: true },
    surface: ctx.publicCredentials || ctx.isShared ? "shared" : "private",
    admission: async () => { assertCurrentAuthorized(await ctx.authorize()); },
    preserve: { whenBusy: "next-turn", effortKeep: "model", modelCheck: "belongs", effortCheck: "door", engineCheck: "door", staleModelList: true },
  };
}

/**
 * A resolved selection as the layer's harness and license values. A selection that is the scope's
 * own stored one names neither: the layer then keeps it as stored. No license: follow the level
 * above. Anything else is a license step's pick, "any" or the license and the ones to move to.
 *
 * One selection has no pick that names it: a license other than the harness's own with "any"
 * beside it, which a level takes over from the one above when a harness is named with no license
 * step. Where the layer reads the harness word alone as that same selection, the word is what is
 * submitted, so the license that answers first stays the one the level above runs on.
 */
function selectionChanges(selection: { engine: string; licensePool: Pool }, own: OwnSelection, meta: ChannelSettings): SettingChange[] {
  if (!selection.engine) return [{ key: RUNTIME_HARNESS, value: "" }];
  if (selection.engine === own.engine && poolText(selection.licensePool) === own.licensePool) return [];
  const harness = (harnessOf as (engine: string) => string)(selection.engine);
  if (selection.licensePool === "any") {
    const word = resolveSelection({ kind: "harness-word", harness }, { meta, pinned: { engine: own.engine, pool: own.licensePool } });
    if (word.engine === selection.engine && word.licensePool === "any") return [{ key: RUNTIME_HARNESS, value: harness }];
    return [{ key: RUNTIME_HARNESS, value: harness }, { key: RUNTIME_LICENSE, value: ["any"] }];
  }
  return [{ key: RUNTIME_HARNESS, value: harness }, { key: RUNTIME_LICENSE, value: [selection.engine, ...(Array.isArray(selection.licensePool) ? selection.licensePool : [])] }];
}
/**
 * The four runtime settings as explicit values; `own` is what the scope stores now and `meta` the
 * conversation the layer is handed for this change.
 */
export const runtimeChanges = (next: RuntimeValues, own: OwnSelection, meta: ChannelSettings): SettingChange[] =>
  [...selectionChanges(next, own, meta), { key: RUNTIME_MODEL, value: next.model }, { key: RUNTIME_EFFORT, value: next.effort }];

// The engine checked the submitted values before the layer saw them, so the layer refuses only
// what changed in between or what the write itself finds; each refusal reads as this door's own.
function refusalText(refusal: SettingRefusal, scope: SettingScope): string {
  switch (refusal.detail?.kind) {
    case "stale": return scope === "thread" ? new StaleThreadSettings().message : SETTINGS_MOVED;
    case "model-usage": return "That model does not belong to the selected engine.";
    case "effort-unknown": return "That effort is not supported by the selected model.";
    default: return refusal.text;
  }
}

/**
 * Store one session's runtime. `meta` is the conversation as the engine resolved it for this
 * write; `expected` the rows the card showed, when it showed them: a write that finds others is
 * refused in the store's own words. Throws the refusal.
 */
export async function storeThreadRuntime(ctx: SettingsDoorContext, change: { meta: ChannelSettings; changes: SettingChange[]; expected?: { engine: string; model: string; effort: string } }): Promise<void> {
  const result = await changeSettings({
    scope: "thread",
    target: { channelId: ctx.channelId, slug: ctx.entry.slug, sessionKey: ctx.sessionKey, meta: change.meta },
    changes: change.changes,
    ...(change.expected ? { expected: change.expected } : {}),
  }, settingsDoor(ctx));
  if (!result.ok) throw new Error(refusalText(result.refusal, "thread"));
}

/**
 * Plan a change to the conversation's default on the record the engine just read (`ctx.meta`).
 * The write stays the engine's own (`ctx.patch`), so a card that saves access settings in the
 * same Apply still makes one audited write: `channelRuntimePatch` supplies the runtime keys
 * inside it. Throws the refusal.
 */
export async function prepareChannelRuntime(ctx: SettingsDoorContext, changes: SettingChange[]): Promise<PreparedChange> {
  const prepared = await prepareSettingsChange({ scope: "channel", target: { channelId: ctx.channelId, slug: ctx.entry.slug, meta: ctx.meta }, changes }, settingsDoor(ctx));
  if ("refusal" in prepared) throw new Error(refusalText(prepared.refusal, "channel"));
  return prepared;
}
/** The runtime keys to write over `current`, inside the write. A record that is no longer the one planned on is refused as moved. */
export function channelRuntimePatch(prepared: PreparedChange, current: ChannelSettings): Partial<ChannelSettings> {
  try { return prepared.channelPatch(current) || {}; } catch (error) { throw new Error(refusalText(refusalOf(error, ""), "channel")); }
}
