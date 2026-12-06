// The Teams and Google Chat settings engine as a door of the settings layer
// (src/gateway/settings/): what the General card, the typed `/settings` commands and the model
// dialog write about a conversation's or one session's harness, license, model and effort goes
// through the layer's one writer from here.
//
// The engine (./settings-general.js) still reads the card and words every refusal itself: it
// resolves what was submitted into the selection, model and effort to store, exactly as it did
// before the layer, and hands over that result as resolved (the layer's one hand-over). The layer
// then repeats its own admission, applies its rules for a model and for what a level keeps,
// compares what is stored with what the change was made on, writes, and adds the
// `thread_setting_changed` audit row a session's change never had from this door.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { isAuthorized } from "../../gateway/modes.js";
import { SettingProblem, refusalOf } from "../../gateway/settings/refusal.ts";
import { resolvedChanges } from "../../gateway/runtime-pick.ts";
import { conversationRuntimeStored } from "../../gateway/settings/runtime.ts";
import { effectiveMeta } from "../../gateway/effective-meta.js";
import { changeSettings, describeSettings, prepareSettingsChange, settingOptions } from "../../gateway/settings/service.ts";
import type { SettingsFilter } from "../../gateway/settings/service.ts";
import type { DoorContext, PreparedChange, SettingChange, SettingOption, SettingRefusal, SettingScope, SettingValue, SettingView } from "../../gateway/settings/types.ts";
import { StaleThreadSettings, threadRuntimeRows } from "../../gateway/thread-engine.js";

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

/** The person may talk in this conversation as its record stands; `ctx` carries their roles as last read. */
export function assertCurrentAuthorized(ctx: SettingsDoorContext, meta: ChannelSettings = ctx.meta): void {
  const who = { authorId: ctx.ownerId, isAdminUser: Boolean(ctx.userIsAdmin), isApprovedUser: Boolean(ctx.userIsApproved) };
  if (!authorized(meta, ctx.ownerId, Boolean(meta.isDM), who)) throw new Error("You are no longer authorized to use this conversation.");
}

/**
 * This door, for the settings layer. Admission is the engine's own proof before every write: the
 * roster check, then the conversation's access as stored right then, each with its own words.
 * The engine has no rule of its own about a model or about what a level keeps (owner decision
 * 15: the layer's). It hands over the SELECTION it resolved (a harness named with no license step
 * takes over the selection of the level above, which no pick of the layer names), having checked
 * itself that the license can be selected, and the effort as it judged it (its form also counts
 * the model a direct message takes from its template): `runtimeChanges` below.
 */
export function settingsDoor(ctx: SettingsDoorContext): DoorContext {
  return admittedDoor(ctx).door;
}

/**
 * The settings layer's views of the conversation for the person this card answers to: which of
 * its settings they may change here, and to which values (src/gateway/settings/service.ts
 * describeSettings). Asked through the very door the card's controls write through (door `menu`,
 * the card's surface, the roster check as admission), so the card offers exactly what an Apply
 * is accepted for. Throws when the admission or the read is refused.
 */
export function describeConversationSettings(ctx: SettingsDoorContext, filter: SettingsFilter = {}): Promise<SettingView[]> {
  return conversationSettingsReader(ctx).describe(filter);
}

/** What one card reads from the settings layer for the person it answers to. */
export interface ConversationSettingsReader {
  /** The views of the conversation's own settings (describeConversationSettings). */
  describe(filter?: SettingsFilter): Promise<SettingView[]>;
  /**
   * The choices of one setting at the conversation's (`channel`) or this session's (`thread`)
   * scope, under the card's draft of the picks so far (settingOptions): the runtime rows'
   * harness, license, model and effort lists.
   */
  options(key: string, scope: "channel" | "thread", draft?: Record<string, SettingValue>): Promise<SettingOption[]>;
}

/**
 * Every read one card makes of the settings layer, through the very door its controls write
 * through. A read only decides what is shown, so the door's admission (the roster check) is made
 * once for all of them; every write asks it again. A session is read against what its
 * conversation runs on, as its write is (storeThreadRuntime).
 */
export function conversationSettingsReader(ctx: SettingsDoorContext): ConversationSettingsReader {
  const { door } = admittedDoor(ctx);
  let admitted: Promise<void> | null = null;
  const reading: DoorContext = { ...door, admission: () => (admitted ||= door.admission()) };
  const conversation = { channelId: ctx.channelId, slug: ctx.entry.slug };
  return {
    describe: (filter = {}) => describeSettings({ ...conversation, meta: ctx.meta }, reading, { scope: "channel", ...filter }),
    options: (key, scope, draft = {}) => settingOptions(key, scope, scope === "thread"
      ? { ...conversation, sessionKey: ctx.sessionKey, meta: (effectiveMeta as (meta: ChannelSettings) => ChannelSettings)(ctx.meta) }
      : { ...conversation, meta: ctx.meta }, reading, draft),
  };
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
  };
  return { door, refused: () => thrown };
}

/**
 * The four runtime values the engine resolved, handed to the layer as resolved (the layer's one
 * hand-over, runtime-pick.ts): the selection is stored as it is — no license follows the level
 * above; otherwise the license to run on and "any" or the ones to move to, so a selection the
 * scope already holds is written back unchanged, a license that was since removed in its list
 * included — and the model and effort beside it by the layer's rule.
 */
export const runtimeChanges = (next: RuntimeValues): SettingChange[] =>
  resolvedChanges({ selection: { engine: next.engine, licensePool: next.engine ? next.licensePool : "" }, model: next.model, effort: next.effort });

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
  // `setting`: the setting the refusal is about, so a card can name its field.
  if (refusal.detail?.kind !== "worded") return Object.assign(new Error(refusalText(refusal, scope)), { setting: refusal.key });
  if (refused && refusal.code === "authority") return refused.error;
  return Object.assign(new Error(refusal.text), { code: "settings_write_failed", setting: refusal.key });
}

/**
 * Store one session's runtime. `meta` is the conversation as the engine resolved it for this
 * write; `expected` the session's four rows as stored when the engine read them for this Apply
 * (the further licenses included): a write that finds others is refused, in this card's words.
 * Throws the refusal.
 */
export async function storeThreadRuntime(ctx: SettingsDoorContext, change: { meta: ChannelSettings; changes: SettingChange[]; expected?: { engine: string; licensePool: string; model: string; effort: string } }): Promise<void> {
  const { door, refused } = admittedDoor(ctx);
  // A hand-over is written beside whatever is stored by then, so the rows this write was made
  // on are named: the ones the engine read for this Apply, else the ones stored right now.
  const expected = change.expected || (threadRuntimeRows as (slug: string, key: string) => { engine: string; licensePool: string; model: string; effort: string })(ctx.entry.slug, String(ctx.sessionKey || ""));
  const result = await changeSettings({
    scope: "thread",
    target: { channelId: ctx.channelId, slug: ctx.entry.slug, sessionKey: ctx.sessionKey, meta: change.meta },
    changes: change.changes,
    expected,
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
  // A hand-over is written beside whatever is stored by then, so the record this Apply was made
  // on is named: a default somebody else changed since is refused as moved.
  const prepared = await prepareSettingsChange({ scope: "channel", target: { channelId: ctx.channelId, slug: ctx.entry.slug, meta: ctx.meta }, changes, expected: conversationRuntimeStored(ctx.meta) }, door);
  if ("refusal" in prepared) throw refusalError(prepared.refusal, "channel", refused());
  return prepared;
}
/**
 * A conversation's posture or access settings from the General card (mode, Auto, Lean, network,
 * skill model swap, who may use and manage it) and its configuration (work folder, additional
 * folders, Drive folder, agent profile), prepared through the layer for this door's own write: fold `channelRuntimePatch(prepared, current)` into it, then `prepared.settled(after)`.
 * `members`: the current human members among the requested ids, from the roster the engine read.
 */
export async function prepareChannelSettings(ctx: SettingsDoorContext, changes: SettingChange[], members?: (ids: string[]) => Promise<string[]>): Promise<PreparedChange> {
  const { door, refused } = admittedDoor(ctx);
  const prepared = await prepareSettingsChange({ scope: "channel", target: { channelId: ctx.channelId, slug: ctx.entry.slug, meta: ctx.meta }, changes }, { ...door, ...(members ? { members } : {}) });
  if ("refusal" in prepared) throw refusalError(prepared.refusal, "channel", refused());
  return prepared;
}

/**
 * Change settings of the conversation through the layer's own write, on this door: the VPN (kept
 * outside the record, so it changes alone) and the card's single-field Applies. Throws the refusal,
 * which names the setting it is about (`setting`).
 */
export async function changeConversationSettings(ctx: SettingsDoorContext, changes: SettingChange[]): Promise<void> {
  const { door, refused } = admittedDoor(ctx);
  const result = await changeSettings({ scope: "channel", target: { channelId: ctx.channelId, slug: ctx.entry.slug, meta: ctx.meta }, changes }, door);
  if (!result.ok) throw refusalError(result.refusal, "channel", refused());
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
