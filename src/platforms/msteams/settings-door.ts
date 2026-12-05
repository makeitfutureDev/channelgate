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
import { LICENSE_POOL_ANY, readLicensePool } from "../../engines/license-state.js";
import { harnessOf } from "../../engines/registry.js";
import { isAuthorized } from "../../gateway/modes.js";
import { SettingProblem, refusalOf } from "../../gateway/settings/refusal.ts";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } from "../../gateway/settings/runtime.ts";
import { changeSettings, prepareSettingsChange } from "../../gateway/settings/service.ts";
import type { DoorContext, PreparedChange, SettingChange, SettingRefusal, SettingScope } from "../../gateway/settings/types.ts";
import { StaleThreadSettings } from "../../gateway/thread-engine.js";

/** A selection's further licenses: none, "any", the ids, or a session row's stored text of them. */
type Pool = string | string[];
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

export const SETTINGS_MOVED = "These settings changed. Reopen General before applying your changes.";
const authorized = isAuthorized as (meta: ChannelSettings, userId: string, isDM: boolean, who: { authorId: string; isAdminUser: boolean; isApprovedUser: boolean }) => boolean;
const readPool = readLicensePool as (value: unknown) => "" | "any" | string[];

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
 * stored one, and three things the engine already did itself, before the layer, so each refusal
 * keeps its place and its words and what is stored is what it always stored: whether the license
 * can be selected, whether the effort fits the model that will run (the engine's form also counts
 * the model a direct message takes from its template, which the layer's own check does not), and
 * the selection a submitted harness and license step come to (a harness named with no license
 * step takes over the selection of the level above, which no pick of the layer names).
 */
export function settingsDoor(ctx: SettingsDoorContext): DoorContext {
  return admittedDoor(ctx).door;
}

/**
 * The door, and what its admission last threw. The layer words a refused admission as text; the
 * engine's callers decide what a person may be shown by the error itself (Google Chat shows a
 * deliberate refusal and keeps a failed request to the chat system to itself), so the door hands
 * back the very error.
 */
function admittedDoor(ctx: SettingsDoorContext): { door: DoorContext; refused(): { error: unknown } | null } {
  let thrown: { error: unknown } | null = null;
  const door: DoorContext = {
    door: "menu",
    source: ctx.source || "teams_settings",
    actor: { accountId: ctx.ownerId, principal: "person", trusted: true },
    surface: ctx.publicCredentials || ctx.isShared ? "shared" : "private",
    admission: async () => {
      thrown = null;
      try { assertCurrentAuthorized(await ctx.authorize()); } catch (error) { thrown = { error }; throw error; }
    },
    preserve: { whenBusy: "next-turn", effortKeep: "model", modelCheck: "belongs", effortCheck: "door", engineCheck: "door", selection: "door", staleModelList: true },
  };
  return { door, refused: () => thrown };
}

/**
 * The selection the engine resolved, handed to the layer as it is (`selection: "door"`): no
 * license follows the level above; otherwise the license to run on, then "any" or the ones to
 * move to. The layer stores it as handed over, so a selection the scope already holds is written
 * back unchanged, a license that was since removed in its list included.
 */
function selectionChanges(selection: { engine: string; licensePool: Pool }): SettingChange[] {
  if (!selection.engine) return [{ key: RUNTIME_HARNESS, value: "" }];
  const pool = readPool(selection.licensePool);
  return [
    { key: RUNTIME_HARNESS, value: (harnessOf as (engine: string) => string)(selection.engine) },
    { key: RUNTIME_LICENSE, value: [selection.engine, ...(pool === LICENSE_POOL_ANY ? [LICENSE_POOL_ANY] : pool || [])] },
  ];
}
/** The four runtime settings as explicit values: the selection, model and effort the engine resolved. */
export const runtimeChanges = (next: RuntimeValues): SettingChange[] =>
  [...selectionChanges(next), { key: RUNTIME_MODEL, value: next.model }, { key: RUNTIME_EFFORT, value: next.effort }];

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
 * What to throw for a refusal of the layer. A refused admission is the error the roster check or
 * the access check threw, itself. A refusal the layer decided is guidance, in this door's words.
 * Anything else was thrown inside the layer by something that is no refusal (a failed read or
 * write) and reached this door as its message only: it is marked, so a surface that shows a
 * person only deliberate guidance keeps it to itself, as it did when the error arrived whole.
 */
function refusalError(refusal: SettingRefusal, scope: SettingScope, refused: { error: unknown } | null): unknown {
  if (refusal.detail?.kind !== "worded") return new Error(refusalText(refusal, scope));
  if (refused && refusal.code === "authority") return refused.error;
  return Object.assign(new Error(refusal.text), { code: "settings_write_failed" });
}

/**
 * Store one session's runtime. `meta` is the conversation as the engine resolved it for this
 * write; `expected` the session's four rows as stored when the engine read them for this Apply
 * (the further licenses included): a write that finds others is refused, in this card's words.
 * Throws the refusal.
 */
export async function storeThreadRuntime(ctx: SettingsDoorContext, change: { meta: ChannelSettings; changes: SettingChange[]; expected?: { engine: string; licensePool: string; model: string; effort: string } }): Promise<void> {
  const { door, refused } = admittedDoor(ctx);
  const result = await changeSettings({
    scope: "thread",
    target: { channelId: ctx.channelId, slug: ctx.entry.slug, sessionKey: ctx.sessionKey, meta: change.meta },
    changes: change.changes,
    ...(change.expected ? { expected: change.expected } : {}),
  }, door);
  if (!result.ok) throw refusalError(result.refusal, "thread", refused());
}

/**
 * Plan a change to the conversation's default on the record the engine just read (`ctx.meta`).
 * The write stays the engine's own (`ctx.patch`), so a card that saves access settings in the
 * same Apply still makes one audited write: `channelRuntimePatch` supplies the runtime keys
 * inside it. Throws the refusal.
 */
export async function prepareChannelRuntime(ctx: SettingsDoorContext, changes: SettingChange[]): Promise<PreparedChange> {
  const { door, refused } = admittedDoor(ctx);
  const prepared = await prepareSettingsChange({ scope: "channel", target: { channelId: ctx.channelId, slug: ctx.entry.slug, meta: ctx.meta }, changes }, door);
  if ("refusal" in prepared) throw refusalError(prepared.refusal, "channel", refused());
  return prepared;
}
/**
 * The runtime keys to write over `current`, inside the write. A record that is no longer the one
 * planned on is refused as moved; an error that is no refusal of the layer is thrown as it is.
 */
export function channelRuntimePatch(prepared: PreparedChange, current: ChannelSettings): Partial<ChannelSettings> {
  try { return prepared.channelPatch(current) || {}; } catch (error) {
    if (!(error instanceof SettingProblem)) throw error;
    throw new Error(refusalText(refusalOf(error, ""), "channel"));
  }
}
