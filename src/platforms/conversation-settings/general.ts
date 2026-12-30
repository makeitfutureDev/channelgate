// The General page of the conversation settings card (Teams and Google Chat): it shares Slack's
// stores and policy. Runtime forms save one complete scope; legacy per-field actions remain valid
// for previously posted cards. Moved here from the Teams folder: no chat system is named, and how
// a chat system lists the conversation's members is the context's (listMembers, isHumanMember).
//
// What runs is chosen as Harness → License → model → effort (src/gateway/license-pool.js). The
// Harness control keeps the input id `<scope>_engine`; the license step is `<scope>_license` and
// `<scope>_also`, and exists only while the harness has several licenses usable here. What is
// stored is unchanged: the first license as `engine`, the rest as `licensePool` beside it.
// Every list the runtime rows offer is the settings layer's answer for the person this card
// answers to (settingOptions, read through ./door.ts on the door the rows write through).
// So are the mode, access and configuration controls and the VPN switch (describeSettings, and
// changeSettings through the same door).
import { assertEngineSelectable as assertEngineSelectableJs } from "../../engines/selection.js";
import { getEngine, getEnginePool, getDefaultModel } from '../../config/settings.js';
import { channelAccessOf, manageAccessOf } from '../../config/channel-settings.ts';
import { notApprovedUserIds } from '../../config/store.js';
import { engineLabel, harnessOf, isEngineId, modelBelongsToEngine, effortBelongsToModel, modelsForEngine, effortsForModel } from '../../engines/registry.js';
import { modelRefreshWithin } from '../../engines/model-refresh.ts';
import { harnessLabel, isHarnessId, storeLicensePool } from '../../engines/license-state.js';
import { describeApprovedEngines, isChannelEngineApproved } from '../../gateway/channel-engines.js';
import { LICENSE_POOL_ANY, describeSelectionText as describeSelectionTextJs, harnessSelection as harnessSelectionJs, readLicensePool, resolveLicensePick as resolveLicensePickJs, selectableHarnesses, selectableLicenses } from '../../gateway/license-pool.js';
import { licenseListText, readLicenseChoice as readLicenseChoiceJs } from '../license-choice.js';
import { effectiveMeta as effectiveMetaJs } from '../../gateway/run.js';
import { channelMode, canManage, isAuthorized, networkLabel } from '../../gateway/modes.js';
import { getThreadEngine, getThreadModel, getThreadEffort, getThreadLicensePool, resolveThreadEngine, threadRuntimeRows } from '../../gateway/thread-engine.js';
import { getSessionEngine } from '../../gateway/sessions.js';
import { RUNTIME_DEFAULT_VALUE, RUNTIME_EFFORT, RUNTIME_FIELDS, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, nextRuntimeTriple, runtimeSettingsPatch } from '../../gateway/settings/runtime.ts';
import { MODEL_REFRESH_BUDGET_MS } from '../../engines/model-refresh.ts';
import { assertCurrentAuthorized, changeConversationSettings, channelRuntimePatch, conversationSettingsReader, prepareChannelRuntime, prepareChannelSettings, runtimeChanges, storeThreadRuntime } from './door.ts';
import { ACCESS_MANAGERS, ACCESS_MANAGE_POLICY, ACCESS_NAMED_USERS, ACCESS_WHO } from '../../gateway/settings/access.ts';
import { authorityRefusal } from '../../gateway/settings/authority.ts';
import { ALL_HARNESSES, POLICY_APPROVED_HARNESSES } from '../../gateway/settings/policy.ts';
import { POSTURE_AUTO, POSTURE_LEAN, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP } from '../../gateway/settings/posture.ts';
import { channelCodexLoginStatus } from '../../gateway/channel-codex-login.js';
import { VPN_ENABLED } from '../../gateway/settings/vpn.ts';
import { WORKSPACE_DRIVE_FOLDER, WORKSPACE_EXTRA_FOLDERS, WORKSPACE_SETTINGS, WORKSPACE_WORK_DIR, workspaceOutcomes } from '../../gateway/settings/workspace.ts';
import { DIRECTORY_DESCRIPTION, DIRECTORY_EXAMPLES, DIRECTORY_HIDDEN, DIRECTORY_SETTINGS, directoryOutcomes } from '../../gateway/settings/directory.ts';
import { acquireKeyedLock } from '../../util/keyed-lock.js';
import { withChannelMembershipLock } from '../membership-lock.ts';
import { answeredWithin, choosable, licenseStep, onLicense } from '../runtime-menu-choices.ts';
import type { LicenseStep } from '../runtime-menu-choices.ts';
import type { ConversationSettingsReader } from './door.ts';
import type { PreparedChange, SettingChange, SettingOption, SettingView } from '../../gateway/settings/types.ts';
import type { ActionData, CardElement, Member, Meta, PageContent, SettingsCardUi, SettingsContext } from './types.ts';

// The JavaScript helpers below take and give more than TypeScript infers from their bodies.
type Selection = { engine: string; licensePool: any };
const effectiveMeta = effectiveMetaJs as (meta: Meta) => Meta;
const describeSelectionText = describeSelectionTextJs as (selection: { engine: string; pool?: unknown; meta: Meta }) => string;
const harnessSelection = harnessSelectionJs as (harness: string, meta: Meta) => Selection;
const resolveLicensePick = resolveLicensePickJs as (pick: { harness: string; meta: Meta; license?: string; also?: string[] }) => Selection;
const assertEngineSelectable = assertEngineSelectableJs as unknown as (engine: string, options: { meta: Meta; channelId: string }) => Promise<void>;
const readLicenseChoice = readLicenseChoiceJs as (value: string, licenses: { id: string; label: string }[]) => { error?: string; license: string; also: string[] };
/** One scope's runtime as the rows show it (generalRuntimeScopes, then runtimeView's choices). */
type ScopeValues = { engine: string; model: string; effort: string; licensePool: string };
type RuntimeScope = { engine: string; pool: any; model: string; inheritedEngine: string; inheritedApproved?: boolean; sessionEngine?: string;
  values: ScopeValues; inherited: { engine: string; model: string; effort: string } };
type ShownScope = RuntimeScope & { choices: { harnesses: { label: string; value: string }[]; license: LicenseStep; models: { label: string; value: string }[]; efforts: string[] } };
type Scope = 'channel' | 'thread';

// The card's words for each value a choice control can carry. Which of them a person is offered
// is the settings layer's answer (generalViews below), never this list.
const choiceLabels: Record<string, Record<string, string>> = {
  mode: { read: 'Read-only', worker: 'Worker', admin: 'Admin (full access)' },
  access: { approved: 'Approved members', admins: 'Admins only', none: 'Locked — named members only' },
  manageAccess: { admins: 'Org admins only', members: 'Approved channel members', custom: 'Named managers' },
};
const choiceFields = Object.keys(choiceLabels);
const labels: Record<string, string> = { mode: 'Mode', access: 'Who can use it here', manageAccess: 'Who can manage this channel', autoMode: 'Auto — automatically approve tool requests', cleanMode: 'Clean — bare model without skills or connectors', allowNetwork: 'Allow network', skillRuntimeSwap: 'Skill model swap — a skill’s preferred engine/model may take over the turn', approvedEngines: 'Approved harnesses (Enterprise) — the harnesses and licenses this conversation may run on', allowedUsers: 'Named members — approved users who can use it whatever the setting above', managers: 'Named managers' };
const flagFields = ['autoMode', 'cleanMode', 'allowNetwork', 'skillRuntimeSwap'];
const namedFields = ['allowedUsers', 'managers'];
// The approved-harness lock: "all", or the harness and license entries it approves.
const HARNESS_LOCK = 'approvedEngines';
// A lock submitted with nothing ticked, in the card's words (the layer's own lists every license).
const EMPTY_HARNESS_LOCK = 'Tick at least one harness or license, or All harnesses (no restriction).';
// The controls a direct message has: its mode, options and harness lock (who may use or manage a
// direct message is its template's).
const DM_FIELDS = ['mode', ...flagFields, HARNESS_LOCK];
// Each card control as the setting it changes (src/gateway/settings/posture.ts, access.ts, policy.ts).
const SETTING_OF: Record<string, string> = { mode: POSTURE_MODE, autoMode: POSTURE_AUTO, cleanMode: POSTURE_LEAN, allowNetwork: POSTURE_NETWORK, skillRuntimeSwap: POSTURE_SKILL_SWAP,
  access: ACCESS_WHO, manageAccess: ACCESS_MANAGE_POLICY, allowedUsers: ACCESS_NAMED_USERS, managers: ACCESS_MANAGERS, approvedEngines: POLICY_APPROVED_HARNESSES };
// The settings the card draws from the settings layer's views: everything but the named lists,
// whose roster the card reads itself.
const GENERAL_SETTING_KEYS = Object.freeze(Object.entries(SETTING_OF).filter(([field]) => !namedFields.includes(field)).map(([, key]) => key));
// A submitted value as the setting takes it.
const settingValue = (field: string, value: string) => namedFields.includes(field) ? value.split(',').filter(Boolean)
  : field === HARNESS_LOCK ? value === ALL_HARNESSES ? ALL_HARNESSES : value.split(',').filter(Boolean)
    : flagFields.includes(field) ? value === 'on' : value;
// A refusal of the settings layer about who may change a control, in this card's own words.
const MANAGER_REFUSALS = new Set((['owner-or-manager', 'manager'] as const).map(rule => authorityRefusal(rule)));
function inCardWords(error: unknown, field: string): unknown {
  const message = error instanceof Error ? error.message : '';
  if (message === authorityRefusal('admin')) return new Error(field === 'mode' ? 'Only administrators can enable Admin mode.' : 'Only organization admins can change that.');
  if (MANAGER_REFUSALS.has(message)) return new Error('Only admins and current channel managers can change access settings.');
  return error;
}
const worded = async <T>(field: string, work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (error) { throw inCardWords(error, field); } };

// ── The conversation's configuration: work folder, additional folders, Drive folder, agent profile ──
// Drawn from the settings layer's views of groups workspace and directory (src/gateway/settings/
// workspace.ts, directory.ts), asked in the same read as the mode and access controls. Each control's
// input id is `config_<field>`; a text whose value is one entry per line is a multiline input on
// both chat systems (Teams `isMultiline`, Google Chat MULTIPLE_LINE), and the layer also takes `;`.
const CONFIG_OF: Readonly<Record<string, string>> = Object.freeze({ workDir: WORKSPACE_WORK_DIR, extraFolders: WORKSPACE_EXTRA_FOLDERS, driveFolder: WORKSPACE_DRIVE_FOLDER,
  agentDescription: DIRECTORY_DESCRIPTION, agentExamples: DIRECTORY_EXAMPLES, agentHidden: DIRECTORY_HIDDEN });
const CONFIG_FIELD_OF: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(Object.entries(CONFIG_OF).map(([field, key]) => [key, field])));
const CONFIG_KEYS = Object.freeze(Object.values(CONFIG_OF));
const CONFIG_GROUPS: [string, string[]][] = [['Workspace', ['workDir', 'extraFolders', 'driveFolder']], ['Agent directory', ['agentDescription', 'agentExamples', 'agentHidden']]];
const CONFIG_TOGGLES = ['agentHidden'];
const CONFIG_HINTS: Record<string, string> = { extraFolders: 'one rw /path or ro /path per line', agentExamples: 'one per line' };
const CONFIG_INPUT_CHARS = 8000;
const CONFIG_MOVED = 'These settings changed while you were editing. Discard General changes to load the current values.';
const settingLabel = (key: string) => [...WORKSPACE_SETTINGS, ...DIRECTORY_SETTINGS].find(definition => definition.key === key)?.label || key;
// A configuration value as its control carries it: a toggle as on/off, a text as it is.
const configCardValue = (field: string, value: unknown) => CONFIG_TOGGLES.includes(field) ? (value === true ? 'on' : 'off') : String(value ?? '');
// A configuration value as the setting takes it.
const configSettingValue = (field: string, value: string) => CONFIG_TOGGLES.includes(field) ? value === 'on' : value;
// What a configuration setting holds in a stored record, read the way its view reads it.
const storedConfig = (meta: Meta, field: string) => [...workspaceOutcomes(meta, meta), ...directoryOutcomes(meta, meta)].find(item => item.key === CONFIG_OF[field])?.from;
function readConfigInput(field: string, raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > CONFIG_INPUT_CHARS) throw new Error(`${settingLabel(CONFIG_OF[field])}: enter at most ${CONFIG_INPUT_CHARS} characters.`);
  if (CONFIG_TOGGLES.includes(field)) {
    if (!['on', 'off'].includes(raw)) throw new Error('Invalid setting value.');
    return raw;
  }
  return raw.replace(/\r\n?/g, '\n');
}
// A refusal of the settings layer about one of these settings names its field, in the layer's words.
function namedRefusal(error: any): unknown {
  const key = error?.setting;
  if (!(error instanceof Error) || !Object.hasOwn(CONFIG_FIELD_OF, key || '')) return error;
  const named = new Error(`${settingLabel(key)}: ${error.message.replace(/\s+/g, ' ').trim()}`);
  const { code } = error as Error & { code?: string };
  return code ? Object.assign(named, { code }) : named;
}
const naming = async <T>(work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (error) { throw namedRefusal(error); } };

// The human members among the requested ids, by the roster the engine read for this write.
const humanMembers = (fresh: SettingsContext, members: Member[]) => async (ids: string[]) => ids.filter(id => members.some(member => member.id === id
  && isHuman(fresh, member)));
// Full rosters are repeated for two native multi-selects. Bound this to keep the entire card
// below Teams' payload limit; large rosters use the authenticated browser's channel editor.
const MAX_NATIVE_ROSTER = 25;
const MAX_GENERAL_BODY_BYTES = 20_000; // Reserve room for navigation, notices and the attachment.
const actor = (ctx: SettingsContext) => ({ authorId: ctx.ownerId, isAdminUser: Boolean(ctx.userIsAdmin), isApprovedUser: Boolean(ctx.userIsApproved) });
const managed = (meta: Meta, ctx: SettingsContext) => isAuthorized(meta, ctx.ownerId, Boolean(meta.isDM), actor(ctx)) && canManage(meta, actor(ctx));
const defaultChoice = (label: string) => ({ label, value: RUNTIME_DEFAULT_VALUE });
const compatible = (candidates: unknown[], engine: string): string => (candidates.find(value => value && modelBelongsToEngine(value, engine)) as string | undefined) || '';
// A selection is compared and drafted as text: "" | "any" | a JSON list (what a thread row stores).
const poolKey = (pool: unknown): string => storeLicensePool(readLicensePool(pool));
const SELECTION_FIELDS = Object.freeze([...RUNTIME_FIELDS, 'licensePool']);
const usableHere = (meta: Meta, engine: string) => selectableLicenses(harnessOf(engine), meta).includes(engine);
const describe = (meta: Meta, engine: string, pool?: unknown) => describeSelectionText({ engine, pool, meta }) || engineLabel(engine);
// What a scope runs on when it names no harness of its own: the DM template's selection, else the
// gateway default's.
function parentSelection(meta: Meta): { engine: string; pool: any } {
  const parent = effectiveMeta({ ...meta, engine: '', licensePool: '' });
  return parent.engine ? { engine: parent.engine, pool: parent.licensePool || '' } : { engine: getEngine(), pool: getEnginePool() };
}
const parentEngine = (meta: Meta) => parentSelection(meta).engine;
// The level ABOVE each scope, in the shape harnessSelection reads: a channel sits on its parent,
// a session on the conversation.
const aboveChannel = (meta: Meta): Meta => { const parent = parentSelection(meta); return { ...meta, engine: parent.engine, licensePool: parent.pool }; };
const aboveThread = (meta: Meta) => effectiveMeta(meta);
const ownChannel = (meta: Meta): ScopeValues => ({ engine: meta.engine || '', model: meta.model || '', effort: meta.effort || '', licensePool: poolKey(meta.licensePool) });
// A pool row means nothing without a pin.
const ownThread = (engine: string, model: string, effort: string, pool: unknown): ScopeValues => ({ engine, model, effort, licensePool: engine ? poolKey(pool) : '' });

export async function generalRuntimeScopes(ctx: SettingsContext): Promise<{ channel: RuntimeScope; thread: RuntimeScope | null; locked: boolean }> {
  const meta = ctx.meta, effective = effectiveMeta(meta), locked = false;
  const engine = effective.engine || getEngine();
  const pool = effective.engine ? effective.licensePool || '' : getEnginePool();
  const inheritedModel = compatible([effectiveMeta({ ...meta, model: '' }).model, getDefaultModel(engine)], engine);
  const model = compatible([effective.model, inheritedModel], engine);
  const inheritedEffort = effectiveMeta({ ...meta, effort: '' }).effort || '';
  const efforts = effortsForModel(engine, model);
  const parent = parentSelection(meta);
  const channel = {
    engine, pool, model, inheritedEngine: parent.engine,
    // Clearing the channel default hands the channel to the parent's harness; the store refuses
    // that while Approved harnesses leave it out, so the Harness control does not offer it.
    inheritedApproved: isChannelEngineApproved(meta, parent.engine),
    values: ownChannel(meta),
    inherited: { engine: `Inherited default (${describe(meta, parent.engine, parent.pool)})`, model: inheritedModel ? `Inherited default (${inheritedModel})` : 'Engine default', effort: inheritedEffort && efforts.includes(inheritedEffort) ? `Inherited default (${inheritedEffort})` : 'Engine default' },
  };
  // The model lists the card offers are the provider's current ones, as on every door — as far
  // as that can be had in time: a card is the answer to one webhook call, so the refresh is
  // waited for only within a small budget shared by both scopes (engines/model-refresh.ts). A
  // provider that answers later, or not at all, leaves the list the registry held; its answer is
  // what the next card offers.
  const refreshModels = modelRefreshWithin();
  await refreshModels(engine);
  if (!ctx.sessionKey) return { channel, thread: null, locked };
  const [pin, pinModel, pinEffort, pinPool, activeEngine, mintedEngine] = await Promise.all([
    getThreadEngine(ctx.entry.slug, ctx.sessionKey), getThreadModel(ctx.entry.slug, ctx.sessionKey), getThreadEffort(ctx.entry.slug, ctx.sessionKey), getThreadLicensePool(ctx.entry.slug, ctx.sessionKey),
    resolveThreadEngine(ctx.entry.slug, ctx.sessionKey, effective), getSessionEngine(ctx.entry.slug, ctx.sessionKey),
  ]);
  if (activeEngine !== engine) await refreshModels(activeEngine);
  const inheritedThreadModel = compatible([model, getDefaultModel(activeEngine)], activeEngine);
  const threadModel = compatible([pinModel, inheritedThreadModel], activeEngine);
  const threadEffort = effective.effort && effortBelongsToModel(effective.effort, activeEngine, threadModel) ? effective.effort : '';
  const sessionEngine = !pin && activeEngine !== engine ? activeEngine : '';
  const source = sessionEngine ? 'Session default' : 'Follow channel';
  return { channel, locked, thread: {
    engine: activeEngine, pool: pin ? pinPool : pool, model: threadModel, sessionEngine,
    inheritedEngine: mintedEngine || engine,
    values: ownThread(pin, pinModel, pinEffort, pinPool),
    inherited: { engine: `${mintedEngine && mintedEngine !== engine ? 'Session default' : 'Follow channel'} (${describe(meta, mintedEngine || engine, pool)})`, model: inheritedThreadModel ? `${source} (${inheritedThreadModel})` : `${source} (engine default)`, effort: threadEffort ? `${source} (${threadEffort})` : `${source} (engine default)` },
  } };
}

// The conversation's members as its chat system lists them (the context's listMembers), and which
// of them are people rather than the bot (its isHumanMember; without one, anyone but the bot).
const isHuman = (ctx: SettingsContext, member: Member) => ctx.isHumanMember ? ctx.isHumanMember(member) : member.id !== ctx.connector?.botId;
async function roster(ctx: SettingsContext): Promise<Member[]> {
  if (!ctx.listMembers) throw new Error('Current conversation membership is unavailable.');
  const members = await ctx.listMembers();
  return members.filter(member => typeof member.id === 'string' && member.id && member.id.length <= 256 && !member.id.includes(',') &&
    isHuman(ctx, member));
}

// The license step of one picker: License ("Any license" + each), then — for a specific license
// that has others beside it — the licenses to move to when it fails. Nothing at all while the
// harness has a single license usable here.
export function licenseStepRows(ui: SettingsCardUi, prefix: string, picker: LicenseStep): CardElement[] {
  if (!picker.show) return [];
  const rows: CardElement[] = [ui.choice(`${prefix}license`, 'License', picker.selected, [{ label: 'Any license', value: LICENSE_POOL_ANY }, ...picker.licenses.map(item => ({ label: item.label, value: item.id }))])];
  if (picker.selected !== LICENSE_POOL_ANY && picker.others.length) {
    rows.push({ type: 'Input.ChoiceSet', id: `${prefix}also`, label: 'If it fails, also use', isMultiSelect: true, style: 'compact',
      value: picker.also.join(','), choices: picker.others.map(item => ({ title: String(item.label).slice(0, 100), value: item.id })) });
  }
  rows.push(ui.text('When a license cannot answer, the turn moves to the next one.'));
  return rows;
}
// Whether any harness offered here has a license step at all — it decides the wording of a staged
// harness change's notice (the rows' own reload button asks the settings layer: anyLicenseStep below).
const hasLicenseStep = (meta: Meta) => selectableHarnesses(meta).some(harness => selectableLicenses(harness, meta).length > 1);
export const loadText = (licenses: boolean) => licenses ? 'Load licenses and models' : 'Load models';

// ── The runtime rows' choices: the settings layer's lists ──────────────────────────────────────
// onLicense, choosable, answeredWithin and licenseStep are the shared helpers of every Teams and
// Google Chat runtime control (../runtime-menu-choices.ts).
// Whether a harness the conversation's row offers has a license step at all: it decides the
// wording of the reload button and the card's steps.
async function anyLicenseStep(reader: ConversationSettingsReader, harnesses: { value: string }[]): Promise<boolean> {
  for (const { value } of harnesses) if (choosable(await listedOr([], reader.options(RUNTIME_LICENSE, 'channel', { [RUNTIME_HARNESS]: value }))).length) return true;
  return false;
}
// A list the settings layer could not give: the rows still draw what is stored, with nothing
// more to choose (as generalViews leaves the other settings read-only); a save is still judged
// by the layer itself.
async function listedOr<T>(fallback: T, pending: Promise<T>): Promise<T> {
  try { return await pending; } catch (error: any) {
    console.warn(`[settings] runtime choices: ${error?.message || error}`);
    return fallback;
  }
}

/**
 * One scope as its rows show it, with the choices they offer. The choices are what the settings
 * layer lists for the person on this card's door, under the row's own picks: the harnesses; the
 * license step of the harness the row names; the models of the license the row is on; the efforts
 * of the model it shows (Default: the model the scope then follows). A batch card's captured
 * model and effort are laid over the row only while those lists still offer them.
 */
async function runtimeView(ctx: SettingsContext, reader: ConversationSettingsReader, scope: Scope, snapshot: RuntimeScope, locked: boolean, deadline: number): Promise<ShownScope> {
  const shown = runtimeDisplay(ctx, scope, snapshot, locked);
  const listed = (key: string, draft = {}, fallback: SettingOption[] | null = []) => listedOr(fallback, reader.options(key, scope, draft) as Promise<SettingOption[] | null>);
  const [harnesses, licenses, models] = await Promise.all([
    listed(RUNTIME_HARNESS),
    shown.values.engine && isHarnessId(harnessOf(shown.values.engine)) ? listed(RUNTIME_LICENSE, onLicense(shown.values.engine)) : [],
    answeredWithin(deadline, listed(RUNTIME_MODEL, onLicense(shown.engine), null)),
  ]);
  const modelChoices: { label: string; value: string }[] = models ? choosable(models).map(({ label, value }) => ({ label, value })) : modelsForEngine(shown.engine);
  const values = { ...shown.values }, inputs = ctx.state.generalDraft?.inputs || {};
  const model = inputs[`${scope}_model`];
  if (model !== undefined) values.model = model === RUNTIME_DEFAULT_VALUE ? '' : modelChoices.some(item => item.value === model) || model === shown.values.model ? model : values.model;
  const efforts = choosable(await listed(RUNTIME_EFFORT, { ...onLicense(shown.engine), [RUNTIME_MODEL]: values.model || '' })).map(({ value }) => value);
  const effort = inputs[`${scope}_effort`];
  if (effort !== undefined) values.effort = effort === RUNTIME_DEFAULT_VALUE ? '' : efforts.includes(effort) ? effort : values.effort;
  return { ...shown, values, choices: {
    harnesses: choosable(harnesses).map(({ label, value }) => ({ label, value })),
    license: licenseStep(licenses, { meta: ctx.meta, engine: shown.values.engine, pool: shown.values.licensePool }),
    models: modelChoices, efforts,
  } };
}

function runtimeRows(scope: Scope, snapshot: ShownScope, ui: SettingsCardUi, { batch = false, load }: { batch?: boolean; load: string }): CardElement[] {
  const body: CardElement[] = [], { choices: offered } = snapshot;
  for (const field of RUNTIME_FIELDS) {
    if (field === 'engine') {
      const harness = snapshot.values.engine ? harnessOf(snapshot.values.engine) : '';
      // An inherited harness the channel's policy does not approve is not a choice while another
      // harness is stored; with nothing stored it stays, so the control still shows what is in force.
      const offerDefault = !(snapshot.inheritedApproved === false && harness);
      body.push(ui.choice(`${scope}_engine`, 'Harness', harness || RUNTIME_DEFAULT_VALUE, [...(offerDefault ? [defaultChoice(snapshot.inherited.engine)] : []), ...offered.harnesses]));
      if (harness) body.push(...licenseStepRows(ui, `${scope}_`, offered.license));
      // Teams ChoiceSets do not send change events. Refresh the dependent lists without saving.
      body.push(ui.buttons([ui.execute(load, 'settings.runtime.models', { scope })]));
      continue;
    }
    let choices: { label: string; value: string }[] = field === 'model' ? offered.models : offered.efforts.map(value => ({ label: value, value }));
    // Keep a saved compatible full model ID visible even if live discovery no longer lists it,
    // and a saved effort the model shown no longer lists, so the control shows what is stored.
    const saved = snapshot.values[field as keyof ScopeValues];
    const selected = field === 'model' && saved && !modelBelongsToEngine(saved, snapshot.engine) ? '' : saved;
    if (selected && (field === 'effort' || modelBelongsToEngine(selected, snapshot.engine)) && !choices.some(item => item.value === selected)) choices = [...choices, { label: `Current: ${selected}`, value: selected }];
    const inherited = field === 'model'
      ? scope === 'thread' ? 'Follow compatible channel model / selected engine default' : 'Default model for selected engine'
      : scope === 'thread' ? 'Follow compatible channel effort / engine default' : 'Engine default';
    body.push(ui.choice(`${scope}_${field}`, field[0].toUpperCase() + field.slice(1), selected || RUNTIME_DEFAULT_VALUE, [defaultChoice(inherited), ...choices]));
  }
  // Batch (Teams) cards save every scope from the one Save area at the end of the section.
  if (!batch) body.push(ui.buttons([ui.execute(scope === 'channel' ? 'Apply to channel' : 'Apply to thread', 'settings.runtime.apply', { scope })]));
  return body;
}

// One scope with its staged Harness/License draft laid over it (runtimeView then lays a batch
// card's captured model and effort over that).
function runtimeDisplay(ctx: SettingsContext, scope: Scope, snapshot: RuntimeScope, locked: boolean): RuntimeScope {
  const draft = ctx.state.runtimeDrafts?.[scope];
  if (!draft) return snapshot;
  const shown = draft.values.engine || snapshot.inheritedEngine;
  if (draft.locked !== locked || draft.inheritedEngine !== snapshot.inheritedEngine ||
    SELECTION_FIELDS.some(field => draft.baseline[field] !== snapshot.values[field as keyof ScopeValues]) || !usableHere(ctx.meta, shown)) {
    delete ctx.state.runtimeDrafts[scope];
    return snapshot;
  }
  return { ...snapshot, engine: shown, values: draft.values };
}

// ── Batch (Teams) General: one Save area for runtime AND access ──────────────────────────────
// The normalized value an access control shows for `field`, from stored meta.
function accessValueOf(meta: Meta, field: string, members: Member[] | null = null): string {
  // The lock is the conversation's own (the settings layer reads the record, not a template).
  if (field === HARNESS_LOCK) return Array.isArray(meta.approvedEngines) ? [...new Set(meta.approvedEngines.map(String))].sort().join(',') : ALL_HARNESSES;
  const effective = effectiveMeta(meta);
  if (namedFields.includes(field)) {
    const ids = Array.isArray(effective[field]) ? effective[field] : [];
    return [...new Set(members ? ids.filter(id => members.some(member => member.id === id)) : ids)].sort().join(',');
  }
  if (field === 'mode') return channelMode(effective);
  if (field === 'access') return channelAccessOf(effective);
  if (field === 'manageAccess') return manageAccessOf(effective);
  return effective[field] ? 'on' : 'off';
}
function readAccessInput(field: string, raw: unknown): string {
  const list = namedFields.includes(field) || field === HARNESS_LOCK;
  if (typeof raw !== 'string' || raw.length > (list ? 100 * 257 : 128)) throw new Error('Select a valid access setting.');
  if (choiceLabels[field] && !Object.hasOwn(choiceLabels[field], raw)) throw new Error('Invalid access setting.');
  if (flagFields.includes(field) && !['on', 'off'].includes(raw)) throw new Error('Invalid access option.');
  if (!list) return raw;
  const ids = [...new Set(raw.split(',').map(id => id.trim()).filter(Boolean))].sort();
  if (ids.length > 100) throw new Error(field === HARNESS_LOCK ? 'Choose up to 100 harnesses and licenses.' : 'Choose up to 100 current members.');
  // "All harnesses" beside other entries is still no restriction.
  return field === HARNESS_LOCK && ids.includes(ALL_HARNESSES) ? ALL_HARNESSES : ids.join(',');
}
// Access controls submitted with a batch Apply that differ from what the card showed.
function submittedAccessChanges(ctx: SettingsContext, data: ActionData): Record<string, string> {
  const baseline = ctx.state.accessBaseline || {};
  const changes: Record<string, string> = {};
  for (const key of Object.keys(data).filter(item => item.startsWith('access_'))) {
    const field = key.slice('access_'.length);
    if (!Object.hasOwn(baseline, field)) throw new Error('That access setting was not on this card. Reopen General.');
    const value = readAccessInput(field, data[key]);
    if (value === baseline[field]) continue;
    if (field === HARNESS_LOCK && !value) throw new Error(EMPTY_HARNESS_LOCK);
    changes[field] = value;
  }
  return changes;
}
// Configuration controls submitted with a batch Apply that differ from what the card showed: an
// unchanged value is never handed to the layer, so a stored value no longer accepted (a work folder
// from before a root was narrowed) is not checked again by an unrelated save.
function submittedConfigChanges(ctx: SettingsContext, data: ActionData): Record<string, string> {
  const baseline = ctx.state.configBaseline || {};
  const changes: Record<string, string> = {};
  for (const key of Object.keys(data).filter(item => item.startsWith('config_'))) {
    const field = key.slice('config_'.length);
    if (!Object.hasOwn(CONFIG_OF, field) || !Object.hasOwn(baseline, field)) throw new Error('That setting was not on this card. Reopen General.');
    const value = readConfigInput(field, data[key]);
    if (value !== baseline[field]) changes[field] = value;
  }
  return changes;
}
// The layer's changes for submitted configuration controls.
const configChanges = (config: Record<string, string>): SettingChange[] => Object.entries(config).map(([field, value]) => ({ key: CONFIG_OF[field], value: configSettingValue(field, value) }));
// Inside the write: a configuration setting somebody changed since the card showed it is refused as moved.
function assertConfigBaseline(ctx: SettingsContext, current: Meta, config: Record<string, string>): void {
  for (const field of Object.keys(config)) {
    if (configCardValue(field, storedConfig(current, field)) !== ctx.state.configBaseline?.[field]) throw new Error(CONFIG_MOVED);
  }
}
// The channel-meta patch for a batch of access changes, built against the record being replaced.
// `after`: `current` with the same Apply's runtime keys on it, which the layer's patch is built on.
// `prepared` also carries the same Apply's configuration changes (the layer checks who may make them).
function accessBatchPatch(ctx: SettingsContext, fresh: SettingsContext, current: Meta, changes: Record<string, string>, members: Member[], prepared: PreparedChange | null, after: Meta = current): Partial<Meta> {
  const fields = Object.keys(changes);
  if (!prepared) return {};
  if (fields.length) {
    if (current.isDM) {
      assertCurrentAuthorized(fresh, current);
      if (fields.some(field => !DM_FIELDS.includes(field))) throw new Error('This setting is managed by the DM template.');
    } else assertManager(fresh, current);
  }
  for (const field of fields) {
    if (accessValueOf(current, field, namedFields.includes(field) ? members : null) !== ctx.state.accessBaseline[field]) {
      throw new Error('These access settings changed while you were editing. Discard General changes to load the current values.');
    }
  }
  for (const field of namedFields.filter(item => Object.hasOwn(changes, item))) {
    const ids = changes[field].split(',').filter(Boolean);
    if (ids.some(id => !members.some(member => member.id === id && isHuman(fresh, member)))) {
      throw new Error('Named users must still be current human conversation members.');
    }
  }
  return channelRuntimePatch(prepared, after);
}

const RUNTIME_INPUTS = ['engine', 'license', 'also', 'model', 'effort'];
// The runtime inputs of one scope as the card showed them (recorded at render), for "changed?".
function runtimeChanged(ctx: SettingsContext, scope: Scope, data: ActionData): boolean {
  if (ctx.state.runtimeDrafts?.[scope]) return true;
  const shown = ctx.state.generalRendered?.[scope] || {};
  return RUNTIME_INPUTS.some(field => {
    const key = `${scope}_${field}`;
    if (!Object.hasOwn(data, key)) return false;
    const sent = typeof data[key] === 'string' ? data[key] : '';
    return field === 'also' ? sent.split(',').filter(Boolean).sort().join(',') !== String(shown[field] || '').split(',').filter(Boolean).sort().join(',') : sent !== String(shown[field] ?? '');
  });
}

// Navigating away from General keeps its edits pending (validated, never authority): the model,
// effort and access choices, and — through the same reload a Load button does — a changed harness.
export async function captureGeneralDraft(data: ActionData, ctx: SettingsContext): Promise<void> {
  const shown = ctx.state.generalRendered;
  if (!shown) return;
  const inputs: Record<string, string> = {};
  for (const scope of ['channel', 'thread'] as const) {
    if (!shown[scope]) continue;
    const harness = data[`${scope}_engine`], license = data[`${scope}_license`];
    if ((typeof harness === 'string' && harness !== shown[scope].engine) || (typeof license === 'string' && license !== String(shown[scope].license || ''))) {
      try { await stageRuntimeDraft(ctx, scope, data, () => ''); } catch { /* an unusable harness is simply not kept */ }
    }
    for (const field of ['model', 'effort']) {
      const value = data[`${scope}_${field}`];
      if (typeof value === 'string' && value.length <= 128 && value !== String(shown[scope][field] ?? '')) inputs[`${scope}_${field}`] = value;
    }
  }
  for (const key of Object.keys(data).filter(item => item.startsWith('access_'))) {
    const field = key.slice('access_'.length);
    if (!Object.hasOwn(ctx.state.accessBaseline || {}, field)) continue;
    let value;
    try { value = readAccessInput(field, data[key]); } catch { continue; }
    if (value !== ctx.state.accessBaseline[field]) inputs[key] = value;
  }
  for (const key of Object.keys(data).filter(item => item.startsWith('config_'))) {
    const field = key.slice('config_'.length);
    if (!Object.hasOwn(ctx.state.configBaseline || {}, field)) continue;
    let value;
    try { value = readConfigInput(field, data[key]); } catch { continue; }
    if (value !== ctx.state.configBaseline[field]) inputs[key] = value;
  }
  const runtimeKept = Object.keys(ctx.state.runtimeDrafts || {}).length;
  if (!Object.keys(inputs).length && !runtimeKept) { delete ctx.state.generalDraft; return; }
  ctx.state.generalDraft = { inputs, baseline: { runtime: structuredClone(ctx.state.runtimeBaseline || {}), access: { ...(ctx.state.accessBaseline || {}) }, config: { ...(ctx.state.configBaseline || {}) } } };
}
export function generalPending(ctx: SettingsContext): number {
  return Object.keys(ctx.state.generalDraft?.inputs || {}).length + Object.keys(ctx.state.runtimeDrafts || {}).length;
}
function clearGeneralDraft(ctx: SettingsContext, scope = ''): void {
  if (!scope) { delete ctx.state.generalDraft; delete ctx.state.runtimeDrafts; return; }
  if (ctx.state.runtimeDrafts) delete ctx.state.runtimeDrafts[scope];
  const inputs = ctx.state.generalDraft?.inputs;
  if (!inputs) return;
  for (const key of Object.keys(inputs)) if (key.startsWith(`${scope}_`) || (scope === 'channel' && (key.startsWith('access_') || key.startsWith('config_')))) delete inputs[key];
  if (!Object.keys(inputs).length) delete ctx.state.generalDraft;
}

// The settings layer's views of the conversation's mode, options, approved harnesses and access
// policies — and, on a page with the agent's settings, its configuration — for the person this card
// answers to, asked once per card through the door its controls write through (./settings-door.ts).
// A read that fails leaves the mode and access settings shown read-only and draws no configuration.
async function generalViews(ctx: SettingsContext, reader: ConversationSettingsReader, keys: string[]): Promise<SettingView[] | null> {
  try { return await reader.describe({ keys }); } catch (error: any) {
    console.warn(`[settings] settings views for ${ctx.entry?.slug}: ${error?.message || error}`);
    return null;
  }
}
// How the card shows a control's value.
function valueLabel(field: string, value: string): string {
  if (flagFields.includes(field)) return value === 'on' ? 'On' : 'Off';
  if (field === HARNESS_LOCK) return value === ALL_HARNESSES ? 'All harnesses' : describeApprovedEngines(value.split(',').filter(Boolean)) || 'No available harnesses';
  return choiceLabels[field]?.[value] || value;
}
// The choices of one control: the values its view accepts from this person (a choice's stored
// value they could not pick again stays listed, so the control shows the truth; a value only an
// approval card accepts is not offered: this card posts none), or null when the view leaves
// nothing to choose but the stored value. `value` is what the control shows.
function settingChoices(field: string, view: SettingView | undefined, value: string): { label: string; value: string }[] | null {
  if (!view?.editable) return null;
  if (view.kind === 'toggle') {
    const choices = [true, false].filter(item => (Array.isArray(view.accepts) && view.accepts.includes(item)) || item === view.value)
      .map(item => ({ label: item ? 'On' : 'Off', value: item ? 'on' : 'off' }));
    return choices.length > 1 ? choices : null;
  }
  const listed = (view.options || []).filter(option => !option.card);
  if (field === HARNESS_LOCK) {
    // "All harnesses" first, then every entry the layer lists, then an entry the stored lock still
    // names that is no longer listed (a removed license), so it can be read and unticked.
    const stored = value === ALL_HARNESSES ? [] : value.split(',').filter(Boolean);
    const entries = [...listed.filter(option => option.value !== ALL_HARNESSES).map(option => ({ label: option.label, value: option.value })),
      ...stored.filter(id => !listed.some(option => option.value === id)).map(id => ({ label: describeApprovedEngines([id]) || id, value: id }))];
    // A Teams choice set stays under 100 choices; the approved entries are kept first.
    const kept = entries.length > 99 ? [...entries.filter(item => stored.includes(item.value)), ...entries.filter(item => !stored.includes(item.value))].slice(0, 99) : entries;
    return [{ label: 'All harnesses (no restriction)', value: ALL_HARNESSES }, ...kept];
  }
  const choices = listed.map(option => ({ label: choiceLabels[field]?.[option.value] || option.label, value: option.value }));
  return choices.length > 1 ? choices : null;
}

// How a read-only configuration line shows a value: a toggle as On/Off, a list as its entries.
function configText(field: string, value: string): string {
  if (CONFIG_TOGGLES.includes(field)) return value === 'on' ? 'On' : 'Off';
  const entries = value.split('\n').map(entry => entry.trim()).filter(Boolean);
  return entries.length ? entries.join('; ') : 'Not set';
}
// The configuration controls, by the layer's views: a control where the view is editable (with its
// own Apply on a card that saves each control), else one line with the value and the view's
// reason; the view's detail line under either. What each control showed is recorded for Apply.
function configRows(ctx: SettingsContext, ui: SettingsCardUi, views: SettingView[] | null, batch: boolean): CardElement[] {
  ctx.state.configBaseline = {};
  const rows: CardElement[] = [];
  for (const [heading, fields] of views ? CONFIG_GROUPS : []) {
    const group: CardElement[] = [];
    for (const field of fields) {
      const view = views!.find(item => item.key === CONFIG_OF[field]);
      if (!view) continue;
      const value = configCardValue(field, view.value);
      const choices = view.kind === 'toggle' ? settingChoices(field, view, value) : null;
      if (!view.editable || (view.kind === 'toggle' && !choices)) {
        group.push(ui.text(`${view.label}: ${configText(field, value)}${view.reason ? ` — ${view.reason}` : ''}`));
        if (view.detail) group.push(ui.text(view.detail));
        continue;
      }
      ctx.state.configBaseline[field] = value;
      const shown = batch ? ctx.state.generalDraft?.inputs?.[`config_${field}`] ?? value : value;
      const label = CONFIG_HINTS[field] ? `${view.label} (${CONFIG_HINTS[field]})` : view.label;
      group.push(choices ? ui.choice(`config_${field}`, label, shown, choices)
        : { type: 'Input.Text', id: `config_${field}`, label, value: shown, maxLength: CONFIG_INPUT_CHARS, ...(view.multiline ? { isMultiline: true } : {}) });
      if (view.detail) group.push(ui.text(view.detail));
      if (!batch) group.push(ui.buttons([ui.execute(`Apply ${view.label}`, 'settings.config', { field })]));
    }
    if (group.length) rows.push(ui.heading(heading), ...group);
  }
  return rows;
}
// The layer's view of the conversation's VPN, read on its own (the status helper is slow, so it is
// never part of the card's other read): null when the conversation has no VPN service (nothing is
// run then), undefined when the read failed.
async function vpnView(ctx: SettingsContext, reader: ConversationSettingsReader): Promise<SettingView | null | undefined> {
  try { return (await reader.describe({ keys: [VPN_ENABLED] })).find(view => view.key === VPN_ENABLED) || null; } catch (error: any) {
    console.warn(`[settings] VPN view for ${ctx.entry?.slug}: ${error?.message || error}`);
    return undefined;
  }
}
const VPN_UNCONFIGURED = 'VPN is not configured. An administrator must import the profile and prepare the service first.';

// `part` slices the page the way Slack's modal does: 'agent' is the runtime, the mode with its
// options, the network line and the VPN; 'access' is who may use and manage the conversation and
// the named people. Without one (Teams) the page is everything, as before.
export async function renderGeneral(ctx: SettingsContext, ui: SettingsCardUi, { part = '', batch = false }: { part?: string; batch?: boolean } = {}): Promise<PageContent> {
  // One budget for every model list this card waits for (engines/model-refresh.ts).
  const reader = conversationSettingsReader(ctx), deadline = Date.now() + MODEL_REFRESH_BUDGET_MS;
  const agent = part !== 'access', access = part !== 'agent';
  const [{ channel, thread, locked }, views] = await Promise.all([generalRuntimeScopes(ctx), generalViews(ctx, reader, agent ? [...GENERAL_SETTING_KEYS, ...CONFIG_KEYS] : [...GENERAL_SETTING_KEYS])]);
  const runtimeNow = { channel: { ...channel.values, locked }, ...(thread ? { thread: { ...thread.values, locked } } : {}) };
  // A kept draft was staged against what the card showed then. Anything changed since (another
  // person, card or turn) drops it rather than letting Apply overwrite the newer value.
  if (batch && ctx.state.generalDraft && JSON.stringify(ctx.state.generalDraft.baseline.runtime) !== JSON.stringify(runtimeNow)) {
    clearGeneralDraft(ctx);
    ctx.state.notice = 'General settings changed meanwhile, so your pending General changes were discarded. Nothing was saved.';
  }
  ctx.state.runtimeBaseline = runtimeNow;
  if (batch) ctx.state.accessBaseline = {};
  const meta = effectiveMeta(ctx.meta), manager = managed(ctx.meta, ctx);
  // The runtime rows (and a batch card's record of what they showed) list the settings layer's
  // choices; a page without them (Google Chat's access part) reads none.
  const rows = agent || batch;
  const [shownChannel, shownThread] = rows ? await Promise.all([runtimeView(ctx, reader, 'channel', channel, locked, deadline),
    thread ? runtimeView(ctx, reader, 'thread', thread, locked, deadline) : null]) : [null, null];
  const licenses = agent && await anyLicenseStep(reader, shownChannel!.choices.harnesses);
  const steps = licenses
    ? 'Licenses and models are shown only for the selected harness, efforts only for the selected model. After changing Harness, License or Model, use Load licenses and models, then choose model and effort and Apply for that scope.'
    : 'Models are shown only for the selected harness, efforts only for the selected model. After changing Harness or Model, use Load models, then choose model and effort and Apply for that scope.';
  const intro = batch ? `${steps.replace(/ and Apply for that scope\.$/, '.')} Then save General once below: Apply to channel saves the channel defaults and access; Apply to thread saves this session's runtime.`
    : `${steps} Channel defaults affect new sessions; thread overrides apply to this session.`;
  const load = loadText(licenses);
  const body: CardElement[] = !agent ? [] : [ui.text(intro), ui.heading('Channel defaults'), ...runtimeRows('channel', shownChannel!, ui, { batch, load })];
  if (agent && ctx.meta.codexAuthSource === 'channel') {
    const login = await (channelCodexLoginStatus(ctx.channelId) as Promise<any>).catch((error: any) => {
      if (error.code === "enterprise_required") return { enterpriseRequired: true };
      throw error;
    });
    body.push(ui.text(`Channel Codex login: ${login.enterpriseRequired ? 'Enterprise required; switch to the gateway login in admin Settings to resume runs' : login.authenticated ? 'Signed in' : login.phase === 'pending' ? 'Sign-in in progress' : 'No channel login yet'}.`));
  }
  if (agent && thread) {
    body.push(ui.heading('Current session'), ...runtimeRows('thread', shownThread!, ui, { batch, load }));
    if (thread.sessionEngine) body.push(ui.text(`This session already runs on ${describe(ctx.meta, thread.sessionEngine, thread.pool)}. A channel default does not replace its live engine; choose a harness here to switch it.`));
    body.push(ui.buttons([ui.execute('Follow channel default', 'settings.thread.reset', {}, 'none')]));
  }
  body.push(ui.heading(part === 'agent' ? 'Mode' : ctx.meta.isDM ? 'Mode and network' : 'Access'), ui.text('A setting you cannot change here shows its value and why. Admin tool permissions still require an admin author.'));
  {
    const policy = ['access', 'manageAccess'];
    const fields = (ctx.meta.isDM ? DM_FIELDS : ['mode', ...policy, ...flagFields, HARNESS_LOCK])
      .filter(field => policy.includes(field) ? access : agent);
    for (const field of fields) {
      const value = accessValueOf(ctx.meta, field);
      // What this person may change, and to what, is the settings layer's answer (generalViews):
      // a control holding the values it accepts, else one line with the value and its reason.
      const view = views ? views.find(item => item.key === SETTING_OF[field]) : undefined;
      if (views && !view) continue;
      const choices = settingChoices(field, view, value);
      if (!choices) {
        body.push(ui.text(`${labels[field].split(' — ')[0]}: ${valueLabel(field, value)}${view?.reason ? ` — ${view.reason}` : ''}`));
        continue;
      }
      const shown = batch ? ctx.state.generalDraft?.inputs?.[`access_${field}`] ?? value : value;
      if (batch) ctx.state.accessBaseline[field] = value;
      body.push(field === HARNESS_LOCK
        ? { type: 'Input.ChoiceSet', id: `access_${field}`, label: labels[field], isMultiSelect: true, style: 'compact', value: shown, choices: choices.map(item => ({ title: String(item.label).slice(0, 100), value: item.value })) }
        : ui.choice(`access_${field}`, labels[field], shown, choices));
      if (!batch) body.push(ui.buttons([ui.execute(`Apply ${labels[field].split(' — ')[0]}`, 'settings.access', { field })]));
    }
    // The configuration follows the people, and counts toward the room the member selectors have.
    const config = agent ? configRows(ctx, ui, views, batch) : [];
    if (manager && !ctx.meta.isDM && access) {
      if (part) body.push(ui.heading('People'));
      try {
        const members = await roster(ctx);
        const namedRows: CardElement[] = [];
        for (const field of namedFields) {
          const selected = Array.isArray(meta[field]) ? meta[field] : [];
          if (members.length > MAX_NATIVE_ROSTER) {
            body.push(ui.text(`${labels[field]}: ${selected.length} saved. This conversation has ${members.length} members; edit the complete list in the authenticated channel settings website.`));
            continue;
          }
          if (selected.some(id => !members.some(member => member.id === id))) namedRows.push(ui.text(`${labels[field]} includes former members. Applying this field replaces it with the current members selected below.`));
          const current = [...new Set(selected.filter(id => members.some(member => member.id === id)))].sort().join(',');
          if (batch) ctx.state.accessBaseline[field] = current;
          // Named members are admins and approved users: nobody else is offered, and the shared
          // write refuses one (config/channel-settings-service.ts). A person already on the list
          // who is not approved stays offered, so the list can be cleared of them.
          const unapproved = field === 'allowedUsers' ? notApprovedUserIds(members.map(member => member.id)) : [];
          const offered = members.filter(member => !unapproved.includes(member.id) || selected.includes(member.id));
          if (offered.length < members.length) namedRows.push(ui.text(`${members.length - offered.length} member(s) who are not approved ChannelGate users are not offered as named members. An organization admin approves users first.`));
          namedRows.push({ type: 'Input.ChoiceSet', id: `access_${field}`, label: labels[field], isMultiSelect: true, style: 'compact', value: (batch && ctx.state.generalDraft?.inputs?.[`access_${field}`]) ?? current, choices: offered.map(member => ({ title: String(member.name || member.email || member.id).slice(0, 80), value: member.id })) });
          if (!batch) namedRows.push(ui.buttons([ui.execute(`Apply ${labels[field]}`, 'settings.access', { field })]));
        }
        if (Buffer.byteLength(JSON.stringify([...body, ...config, ...namedRows])) <= MAX_GENERAL_BODY_BYTES) body.push(...namedRows);
        else if (batch) {
          for (const field of namedFields) delete ctx.state.accessBaseline[field];
          body.push(ui.text('The complete member selectors are too large for this conversation card. Edit named members and named managers in the authenticated channel settings website. All saved selections remain unchanged.'));
        } else body.push(ui.text('The complete member selectors are too large for this conversation card. Edit named members and named managers in the authenticated channel settings website. All saved selections remain unchanged.'));
      } catch { body.push(ui.text('Named users cannot be edited until current conversation membership is available.')); }
    }
    body.push(...config);
  }
  if (batch) {
    // A kept access draft whose field changed since it was staged is dropped, like runtime above.
    const baseline = ctx.state.generalDraft?.baseline?.access || {};
    if (Object.keys(ctx.state.generalDraft?.inputs || {}).some(key => key.startsWith('access_') && baseline[key.slice(7)] !== ctx.state.accessBaseline[key.slice(7)])) {
      clearGeneralDraft(ctx);
      ctx.state.notice = 'Access settings changed meanwhile, so your pending General changes were discarded. Nothing was saved.';
      return renderGeneral(ctx, ui, { part, batch });
    }
    // So is a kept configuration draft (a control now read-only has no baseline at all).
    const configBaseline = ctx.state.generalDraft?.baseline?.config || {};
    if (Object.keys(ctx.state.generalDraft?.inputs || {}).some(key => key.startsWith('config_') && configBaseline[key.slice(7)] !== ctx.state.configBaseline?.[key.slice(7)])) {
      clearGeneralDraft(ctx);
      ctx.state.notice = 'General settings changed meanwhile, so your pending General changes were discarded. Nothing was saved.';
      return renderGeneral(ctx, ui, { part, batch });
    }
    const rendered = (scope: ShownScope | null) => scope && { engine: scope.values.engine ? harnessOf(scope.values.engine) : RUNTIME_DEFAULT_VALUE, license: '', also: '',
      model: scope.values.model || RUNTIME_DEFAULT_VALUE, effort: scope.values.effort || RUNTIME_DEFAULT_VALUE };
    ctx.state.generalRendered = { channel: rendered(shownChannel), ...(shownThread ? { thread: rendered(shownThread) } : {}) };
    // The license step as the rows drew it.
    for (const [scope, snapshot] of [['channel', shownChannel], ['thread', shownThread]] as const) {
      const step = snapshot?.values.engine ? snapshot.choices.license : null;
      if (step?.show) Object.assign(ctx.state.generalRendered[scope], { license: step.selected, also: step.selected !== LICENSE_POOL_ANY ? step.also.join(',') : '' });
    }
  }
  const save = batch ? { title: 'General', verb: 'settings.runtime.apply', discard: 'settings.general.discard', data: {}, pending: generalPending(ctx), thread: Boolean(thread), follow: false } : undefined;
  if (!agent) return { body, actions: [], ...(save ? { save } : {}) };
  body.push(ui.text(networkLabel(meta, { detail: true })));
  // The VPN as the settings layer shows it to this person: its status, and the one switch it
  // accepts from them now, else why not.
  const vpn = await vpnView(ctx, reader);
  body.push(ui.heading('VPN'), ui.text(vpn === undefined ? 'VPN status is unavailable for this conversation.' : !vpn ? VPN_UNCONFIGURED : vpn.detail || `VPN: ${vpn.value ? 'On' : 'Off'}`));
  if (vpn) {
    const enabled = vpn.value !== true;
    if (vpn.editable && Array.isArray(vpn.accepts) && vpn.accepts.includes(enabled)) {
      body.push(ui.buttons([ui.execute(enabled ? 'Enable VPN' : 'Disable VPN', 'settings.vpn', { enabled }, 'none')]));
      if (batch) body.push(ui.text('VPN buttons act immediately; they are not part of the pending General changes.'));
    } else if (vpn.reason) body.push(ui.text(vpn.reason));
  }
  return { body, actions: [], ...(save ? { save } : {}) };
}

function assertManager(ctx: SettingsContext, meta: Meta): void {
  assertCurrentAuthorized(ctx, meta);
  if (meta.isDM || !canManage(meta, actor(ctx))) throw new Error('Only admins and current channel managers can change access settings.');
}
function requireSession(ctx: SettingsContext): string {
  if (!ctx.sessionKey) throw new Error('Open Settings from the session you want to change.');
  return ctx.sessionKey;
}
function readRuntimeInput(data: ActionData, scope: string, field: string): string {
  const value = data[`${scope}_${field}`];
  if (typeof value !== 'string' || value.length > 128) throw new Error('Select a runtime value and try again.');
  return value === RUNTIME_DEFAULT_VALUE ? '' : value.trim();
}
const optionalInput = (data: ActionData, key: string): string => {
  const value = data[key];
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Select a runtime value and try again.');
  return value.trim();
};
// The Harness control and the license step of one scope, as submitted.
const readSelectionInput = (data: ActionData, scope: string): { harness: string; license: string; also: string } => ({ harness: readRuntimeInput(data, scope, 'engine'),
  license: optionalInput(data, `${scope}_license`), also: optionalInput(data, `${scope}_also`) });
// The license step on the card belongs to another harness: Harness was changed and the card was
// not reloaded, so the person never saw the licenses their choice would save.
export const staleLicenseStep = (input: { harness: string; license?: string }) => isHarnessId(input.harness) && Boolean(input.license)
  && input.license !== LICENSE_POOL_ANY && harnessOf(input.license) !== input.harness;
// Say WHY a choice cannot be made (switched off, not configured, unknown) before the picker's own
// refusal: a harness with no usable license is asked as its own license, anything that is not a
// harness as the license id it claims to be.
export async function admitSubmittedHarness(value: string, meta: Meta, channelId: string): Promise<void> {
  if (!value) return;
  if (!isHarnessId(value) || !selectableLicenses(value, meta).length) await assertEngineSelectable(value, { meta, channelId });
}
// A submitted Harness + license step → the `engine` + `licensePool` to store. `own` is the
// scope's stored selection and `above` the level it inherits from: a harness sent WITHOUT a
// license step (one license here, or a card that did not show the step for it) keeps the scope's
// own selection when it is already on that harness, else takes the one the level above runs that
// harness on. A license id in place of a harness — a card posted before the step existed, or a
// typed command — is that one license.
export function submittedSelection(input: { harness: string; license?: string; also?: string }, { meta, own, above }: { meta: Meta; own: ScopeValues; above: Meta }): Selection {
  const { harness, license = '', also = '' } = input;
  if (!harness) return { engine: '', licensePool: '' };
  if (!isHarnessId(harness)) {
    if (!isEngineId(harness)) throw new Error('That engine is no longer enabled.');
    return resolveLicensePick({ harness: harnessOf(harness), meta, license: harness });
  }
  if (staleLicenseStep(input)) throw new Error('The harness changed. Load its licenses and models before applying.');
  if (license) return resolveLicensePick({ harness, meta, license, also: license === LICENSE_POOL_ANY ? [] : also.split(',').map(id => id.trim()).filter(Boolean) });
  // Refuses a harness with nothing usable here.
  if (!selectableLicenses(harness, meta).length) return resolveLicensePick({ harness, meta });
  // Nothing about the licenses was on the card, so nothing about them changes: a selection whose
  // other licenses are switched off for now is kept as it was stored.
  if (own.engine && harnessOf(own.engine) === harness && usableHere(meta, own.engine)) return { engine: own.engine, licensePool: readLicensePool(own.licensePool) };
  return harnessSelection(harness, above);
}
// Asks the license whether it is ready (that check is async, so it runs before a write).
async function admitSelection<T extends { engine: string } | null>(selection: T, meta: Meta, channelId: string): Promise<T> {
  if (selection?.engine) await assertEngineSelectable(selection.engine, { meta, channelId });
  return selection;
}
// A typed license choice (`/settings license …`): names, ids or list numbers of the licenses of
// the harness this scope is on, read against the settings layer's license list for that harness
// (the list the card's license step offers). Empty = follow the inherited default again.
async function typedLicenseSelection(value: string, { meta, own, inheritedEngine, scope, reader }: { meta: Meta; own: ScopeValues; inheritedEngine: string; scope: Scope; reader: ConversationSettingsReader }): Promise<Selection> {
  if (!value) return { engine: '', licensePool: '' };
  const engine = own.engine || inheritedEngine, harness = harnessOf(engine);
  const licenses = choosable(await reader.options(RUNTIME_LICENSE, scope, onLicense(engine)))
    .filter(entry => entry.value !== LICENSE_POOL_ANY).map(({ value: id, label }) => ({ id, label }));
  if (!licenses.length) throw new Error(`${harnessLabel(harness)} has a single license here, so there is nothing to choose.`);
  const choice = readLicenseChoice(value, licenses);
  if (choice.error) {
    // Typed-command replies are one short line; a long list is left to /license.
    const listed = `${choice.error} ${harnessLabel(harness)} licenses here: ${licenseListText(licenses)}.`;
    throw new Error(listed.length <= 300 ? listed : `${choice.error} Send /license to see the licenses here.`);
  }
  return resolveLicensePick({ harness, meta, license: choice.license, also: choice.also });
}
function validatedSelection(current: { engine: string; model: string; effort: string }, field: string, value: string, inheritedEngine: string) {
  // Validate the submitted field before dependent fields are cleared. A forged model must
  // produce an error rather than silently clearing the existing model.
  const selected = { ...current, [field]: value };
  if (field !== 'engine') runtimeSettingsPatch({ ...selected, effort: field === 'model' ? '' : selected.effort }, { gatewayEngine: inheritedEngine });
  const next = nextRuntimeTriple(current, field, value, inheritedEngine);
  return runtimeSettingsPatch(next, { gatewayEngine: inheritedEngine }).patch;
}

function assertRuntimeBaseline(ctx: SettingsContext, scope: Scope, own: ScopeValues, locked: boolean): void {
  const baseline = ctx.state.runtimeBaseline?.[scope];
  if (!baseline || baseline.locked !== locked || SELECTION_FIELDS.some(field => baseline[field] !== own[field as keyof ScopeValues])) {
    throw new Error('These settings changed. Reopen General before applying your changes.');
  }
}
function combinedRuntimeSelection(data: ActionData, scope: Scope, meta: Meta, inheritedEngine: string, engine: string) {
  const form = { engine, model: readRuntimeInput(data, scope, 'model'), effort: readRuntimeInput(data, scope, 'effort') };
  // Resolve defaults against the newly selected engine, including template/channel inheritance.
  const { patch, actualEngine } = runtimeSettingsPatch({ ...form, effort: '' }, { gatewayEngine: inheritedEngine });
  const inherited = scope === 'channel' ? effectiveMeta({ ...meta, engine: actualEngine, model: '', effort: '' }) : effectiveMeta(meta);
  const actualModel = compatible([patch.model, inherited.model, getDefaultModel(actualEngine)], actualEngine);
  if (form.effort && !effortBelongsToModel(form.effort, actualEngine, actualModel)) {
    throw new Error('That effort is not supported by the selected model.');
  }
  return { ...patch, effort: form.effort };
}

// Repaint one scope for the submitted Harness and License without saving anything: Teams
// ChoiceSets send no change events, so this is how the dependent lists follow a choice.
async function stageRuntimeDraft(ctx: SettingsContext, scope: Scope, data: ActionData, notice: (licenses: boolean) => string): Promise<boolean> {
  const fresh = await ctx.authorize(); assertCurrentAuthorized(fresh);
  const scopes = await generalRuntimeScopes(fresh), snapshot = scopes[scope] as RuntimeScope;
  assertRuntimeBaseline(ctx, scope, snapshot.values, scopes.locked);
  const submitted = readSelectionInput(data, scope);
  // A license step left over from the previous harness says nothing about the new one.
  const input = staleLicenseStep(submitted) ? { harness: submitted.harness } : submitted;
  await admitSubmittedHarness(input.harness, fresh.meta, fresh.channelId);
  const selection = await admitSelection(submittedSelection(input, { meta: fresh.meta, own: snapshot.values,
    above: scope === 'channel' ? aboveChannel(fresh.meta) : aboveThread(fresh.meta) }), fresh.meta, fresh.channelId);
  runtimeSettingsPatch({ engine: selection.engine }, { gatewayEngine: snapshot.inheritedEngine });
  const triple = nextRuntimeTriple({ engine: selection.engine, model: readRuntimeInput(data, scope, 'model'), effort: readRuntimeInput(data, scope, 'effort') },
    'engine', selection.engine, snapshot.inheritedEngine);
  ctx.state.runtimeDrafts ||= {};
  ctx.state.runtimeDrafts[scope] = { values: { ...triple, licensePool: poolKey(selection.licensePool) }, baseline: { ...snapshot.values }, locked: scopes.locked, inheritedEngine: snapshot.inheritedEngine };
  ctx.state.tab = 'general';
  ctx.state.notice = notice(hasLicenseStep(fresh.meta));
  return true;
}

// The channel half of a runtime Apply. Before the write: the submitted form is resolved and
// checked on the record this action just read, and handed to the settings layer as a planned
// change. Inside the write: the card's baseline again, then the layer's keys for the record being
// replaced — a record whose runtime is no longer the one planned on is refused as moved.
async function planChannelRuntime(ctx: SettingsContext, data: ActionData, input: { harness: string; license: string; also: string }): Promise<PreparedChange> {
  await admitSubmittedHarness(input.harness, ctx.meta, ctx.channelId);
  const own = ownChannel(ctx.meta);
  const selection = await admitSelection(submittedSelection(input, { meta: ctx.meta, own, above: aboveChannel(ctx.meta) }), ctx.meta, ctx.channelId);
  assertRuntimeBaseline(ctx, 'channel', own, false);
  const next = combinedRuntimeSelection(data, 'channel', ctx.meta, parentEngine(ctx.meta), selection.engine);
  return prepareChannelRuntime(ctx, runtimeChanges({ ...next, licensePool: selection.licensePool }));
}
function plannedChannelPatch(ctx: SettingsContext, prepared: PreparedChange, current: Meta): Partial<Meta> {
  assertRuntimeBaseline(ctx, 'channel', ownChannel(current), false);
  return channelRuntimePatch(prepared, current);
}
async function applyThreadRuntime(ctx: SettingsContext, data: ActionData, input: { harness: string; license: string; also: string }): Promise<void> {
  const session = requireSession(ctx), release = await acquireKeyedLock('teams-settings-runtime', `${ctx.entry.slug}:${session}`);
  try {
    const fresh = await ctx.authorize(); assertCurrentAuthorized(fresh);
    const [engine, model, effort, pool] = await Promise.all([
      getThreadEngine(ctx.entry.slug, session), getThreadModel(ctx.entry.slug, session), getThreadEffort(ctx.entry.slug, session), getThreadLicensePool(ctx.entry.slug, session),
    ]);
    // The same rows as they are stored, further licenses included: a pin whose license was since
    // removed reads as no pin above, and is still the row the write below replaces.
    const stored = threadRuntimeRows(ctx.entry.slug, session);
    const latest = await ctx.authorize(); assertCurrentAuthorized(latest);
    const locked = false, own = ownThread(engine, model, effort, pool);
    assertRuntimeBaseline(ctx, 'thread', own, locked);
    // The roster check above can outlive a turn that creates/replaces this live session.
    const mintedEngine = await getSessionEngine(ctx.entry.slug, session);
    const inheritedEngine = mintedEngine || effectiveMeta(latest.meta).engine || getEngine();
    await admitSubmittedHarness(input.harness, latest.meta, ctx.channelId);
    const selection = submittedSelection(input, { meta: latest.meta, own, above: aboveThread(latest.meta) });
    const next = combinedRuntimeSelection(data, 'thread', latest.meta, inheritedEngine, selection.engine);
    await admitSelection(next, latest.meta, ctx.channelId);
    // The settings layer writes the rows; one that finds other rows than the card showed refuses.
    await storeThreadRuntime(ctx, { meta: effectiveMeta(latest.meta), changes: runtimeChanges({ ...next, licensePool: selection.licensePool }), expected: stored });
  } finally { release(); }
}

// Apply to channel: the channel runtime, the access controls and the configuration in one write.
async function applyChannelBatch(ctx: SettingsContext, data: ActionData, input: { harness: string; license: string; also: string }, access: Record<string, string>, runtime: boolean, config: Record<string, string> = {}): Promise<void> {
  let members: Member[] = [];
  if (namedFields.some(field => Object.hasOwn(access, field))) {
    const fresh = await ctx.authorize(); assertManager(fresh, fresh.meta);
    members = await roster(fresh);
  }
  const planned = runtime ? await planChannelRuntime(ctx, data, input) : null;
  // The access controls go through the settings layer: the one mode function, a direct message
  // made custom when it followed a template, and who may change each (src/gateway/settings/).
  // The configuration joins the same prepared change, so the Apply stays one write.
  const accessChanges = [...Object.entries(access).map(([field, value]) => ({ key: SETTING_OF[field], value: settingValue(field, value) })), ...configChanges(config)];
  const preparedAccess = accessChanges.length ? await worded(accessChanges.some(change => change.key === POSTURE_MODE) ? 'mode' : '', () => naming(() => prepareChannelSettings(ctx, accessChanges, async ids => humanMembers(await ctx.authorize(), members)(ids)))) : null;
  ctx.meta = await worded(Object.hasOwn(access, 'mode') ? 'mode' : '', () => ctx.patch((current, fresh) => {
    assertCurrentAuthorized(fresh, current);
    assertConfigBaseline(ctx, current, config);
    // The access keys are written over the record with this Apply's runtime already on it, so a
    // harness lock narrowed to the harness chosen beside it is checked against that harness.
    const runtimePatch = planned ? plannedChannelPatch(ctx, planned, current) : {};
    const accessPatch = accessBatchPatch(ctx, fresh, current, access, members, preparedAccess, { ...current, ...runtimePatch });
    return { ...accessPatch, ...runtimePatch };
  }));
  if (preparedAccess && ctx.meta) await preparedAccess.settled(ctx.meta);
  if (planned && ctx.meta) await planned.settled(ctx.meta);
}

// Batch Apply (Teams): Apply to channel saves the channel runtime AND the access controls in one
// write; Apply to thread saves this session's runtime and refuses changed access controls, which
// belong to the whole conversation. Only what differs from the card is written.
async function applyGeneralBatch(data: ActionData, ctx: SettingsContext): Promise<boolean> {
  const { scope } = data;
  if (!['channel', 'thread'].includes(scope)) throw new Error('Unknown runtime control.');
  const access = submittedAccessChanges(ctx, data), config = submittedConfigChanges(ctx, data);
  const runtime = runtimeChanged(ctx, scope, data);
  if (scope === 'thread') {
    requireSession(ctx);
    if (Object.keys(access).length || Object.keys(config).length) throw new Error('Access settings apply to the whole conversation. Use Apply to channel, or discard General changes before applying to the thread.');
  }
  if (!runtime && !Object.keys(access).length && !Object.keys(config).length) {
    ctx.state.tab = 'general'; ctx.state.notice = `No General changes for ${scope === 'thread' ? 'this thread' : 'the channel'}.`;
    return true;
  }
  const input = readSelectionInput(data, scope);
  if (runtime && staleLicenseStep(input)) {
    return stageRuntimeDraft(ctx, scope, data, () => 'Harness changed, so its licenses and models were loaded. Nothing was saved yet — check the selection, then Apply.');
  }
  if (scope === 'thread') await applyThreadRuntime(ctx, data, input);
  // An Apply that changes access settings runs inside the conversation's membership lock, from
  // the roster read to the write, as every door's access write does (../membership-lock.ts).
  else if (Object.keys(access).length) await withChannelMembershipLock(ctx.channelId, () => applyChannelBatch(ctx, data, input, access, runtime, config));
  else await applyChannelBatch(ctx, data, input, access, runtime, config);
  clearGeneralDraft(ctx, scope);
  ctx.state.tab = 'general';
  const saved = [runtime ? 'defaults' : '', Object.keys(access).length ? 'access' : '', Object.keys(config).length ? 'configuration' : ''].filter(Boolean);
  ctx.state.notice = `${scope === 'channel' ? `Channel ${saved.length > 2 ? `${saved.slice(0, -1).join(', ')} and ${saved.at(-1)}` : saved.join(' and ')}` : 'Thread overrides'} saved. Applies to the next turn.${scope === 'channel' ? ctx.namedMembersNote || '' : ''}`;
  // The audit rows are the store's (`channel_meta_changed`) and the settings layer's
  // (`thread_setting_changed`), as for every door: this engine writes none of its own.
  return true;
}

export async function handleGeneral(action: string, data: ActionData, ctx: SettingsContext, _ui?: unknown): Promise<boolean> {
  if (action === 'settings.general.discard') {
    clearGeneralDraft(ctx);
    ctx.state.tab = 'general'; ctx.state.notice = 'Pending General changes discarded. Other sections keep theirs.';
    return true;
  }
  if (action === 'settings.runtime.apply' && ctx.batch) return applyGeneralBatch(data, ctx);
  if (action === 'settings.runtime.models') {
    const { scope } = data;
    if (!['channel', 'thread'].includes(scope)) throw new Error('Unknown runtime control.');
    if (scope === 'thread') requireSession(ctx);
    return stageRuntimeDraft(ctx, scope, data, licenses => `${licenses ? 'License and model' : 'Model'} choices refreshed. Use Apply to save your selection.`);
  }
  if (action === 'settings.runtime.apply') {
    const { scope } = data;
    if (!['channel', 'thread'].includes(scope)) throw new Error('Unknown runtime control.');
    if (scope === 'thread') requireSession(ctx);
    const input = readSelectionInput(data, scope);
    // Harness was changed without reloading, so the card still shows the previous harness's
    // licenses. Saving would store licenses the person never saw — show them instead.
    if (staleLicenseStep(input)) {
      return stageRuntimeDraft(ctx, scope, data, () => 'Harness changed, so its licenses and models were loaded. Nothing was saved yet — check the selection, then Apply.');
    }
    if (scope === 'channel') {
      const planned = await planChannelRuntime(ctx, data, input);
      ctx.meta = await ctx.patch((current, fresh) => {
        assertCurrentAuthorized(fresh, current);
        return plannedChannelPatch(ctx, planned, current);
      });
      if (ctx.meta) await planned.settled(ctx.meta);
    } else await applyThreadRuntime(ctx, data, input);
    if (ctx.state.runtimeDrafts) delete ctx.state.runtimeDrafts[scope];
    ctx.state.tab = 'general';
    ctx.state.notice = `${scope === 'channel' ? 'Channel defaults' : 'Thread overrides'} updated. Applies to the next turn.`;
    return true;
  }
  if (action === 'settings.runtime') {
    // One field at a time: cards posted before the combined form, and the typed settings commands.
    // `engine` takes a harness (or one license id); `license` takes typed license names for the
    // harness the scope is on.
    const { scope, field } = data;
    if (!['channel', 'thread'].includes(scope) || ![...RUNTIME_FIELDS, 'license'].includes(field)) throw new Error('Unknown runtime control.');
    const typed = field === 'license' ? optionalInput(data, `${scope}_license`) : '';
    const value = field !== 'license' ? readRuntimeInput(data, scope, field) : typed === RUNTIME_DEFAULT_VALUE ? '' : typed;
    // → the selection this field names, or null when the field is the model or the effort.
    const selectionFor = async ({ meta, own, above, inheritedEngine }: { meta: Meta; own: ScopeValues; above: Meta; inheritedEngine: string }): Promise<Selection | null> => field === 'engine' ? submittedSelection({ harness: value }, { meta, own, above })
      : field === 'license' ? typedLicenseSelection(value, { meta, own, inheritedEngine, scope, reader: conversationSettingsReader(ctx) }) : null;
    if (field === 'engine') await admitSubmittedHarness(value, ctx.meta, ctx.channelId);
    if (scope === 'channel') {
      const own = ownChannel(ctx.meta), inheritedEngine = parentEngine(ctx.meta);
      const selection = await admitSelection(await selectionFor({ meta: ctx.meta, own, above: aboveChannel(ctx.meta), inheritedEngine }), ctx.meta, ctx.channelId);
      const next = validatedSelection(own, selection ? 'engine' : field, selection ? selection.engine : value, inheritedEngine);
      const planned = await prepareChannelRuntime(ctx, runtimeChanges({ ...next, licensePool: selection ? selection.licensePool : own.licensePool }));
      ctx.meta = await ctx.patch((current, fresh) => {
        assertCurrentAuthorized(fresh, current);
        const { licensePool, ...triple } = channelRuntimePatch(planned, current);
        // A model or an effort alone leaves the licenses as they are stored.
        return selection ? { ...triple, licensePool } : triple;
      });
      if (ctx.meta) await planned.settled(ctx.meta);
    } else {
      const session = requireSession(ctx), release = await acquireKeyedLock('teams-settings-runtime', `${ctx.entry.slug}:${session}`);
      try {
        const fresh = await ctx.authorize(); assertCurrentAuthorized(fresh);
        const [engine, model, effort, pool, mintedEngine] = await Promise.all([getThreadEngine(ctx.entry.slug, session), getThreadModel(ctx.entry.slug, session), getThreadEffort(ctx.entry.slug, session), getThreadLicensePool(ctx.entry.slug, session), getSessionEngine(ctx.entry.slug, session)]);
        const latest = await ctx.authorize(); assertCurrentAuthorized(latest);
        const inheritedEngine = mintedEngine || effectiveMeta(latest.meta).engine || getEngine();
        const own = ownThread(engine, model, effort, pool);
        const selection = await selectionFor({ meta: latest.meta, own, above: aboveThread(latest.meta), inheritedEngine });
        const next = validatedSelection({ engine, model, effort }, selection ? 'engine' : field, selection ? selection.engine : value, inheritedEngine);
        if (selection) await admitSelection(next, latest.meta, ctx.channelId);
        // A model or effort change leaves the pin's licenses as they are.
        await storeThreadRuntime(ctx, { meta: effectiveMeta(latest.meta), changes: runtimeChanges({ ...next, licensePool: selection ? selection.licensePool : pool }) });
      } finally { release(); }
    }
    if (ctx.state.runtimeDrafts) delete ctx.state.runtimeDrafts[scope];
    ctx.state.notice = `${scope === 'channel' ? 'Channel default' : 'Current session'} ${field} updated. Applies to the next turn.`;
    return true;
  }
  if (action === 'settings.thread.reset') {
    const session = requireSession(ctx), release = await acquireKeyedLock('teams-settings-runtime', `${ctx.entry.slug}:${session}`);
    try {
      // No harness, model or effort of its own; the layer's admission is the roster check.
      await storeThreadRuntime(ctx, { meta: effectiveMeta(ctx.meta), changes: runtimeChanges({ engine: '', licensePool: '', model: '', effort: '' }) });
    } finally { release(); }
    if (ctx.state.runtimeDrafts) delete ctx.state.runtimeDrafts.thread;
    ctx.state.notice = 'Session overrides cleared. Its model and effort follow channel defaults; an existing session retains its engine until you explicitly switch it.';
    return true;
  }
  if (action === 'settings.access') {
    const field = data.field;
    if (![...choiceFields, ...flagFields, ...namedFields, HARNESS_LOCK].includes(field)) throw new Error('Unknown access control.');
    const raw = data[`access_${field}`];
    if (typeof raw !== 'string' && !((namedFields.includes(field) || field === HARNESS_LOCK) && raw === undefined)) throw new Error('Select an access value and try again.');
    let value: any = raw;
    if (choiceLabels[field] && !Object.hasOwn(choiceLabels[field], value)) throw new Error('Invalid access setting.');
    if (flagFields.includes(field)) { if (!['on', 'off'].includes(value)) throw new Error('Invalid access option.'); value = value === 'on'; }
    if (field === HARNESS_LOCK) {
      value = readAccessInput(field, raw || '');
      if (!value) throw new Error(EMPTY_HARNESS_LOCK);
      value = settingValue(field, value);
    }
    // Inside the conversation's membership lock, from the roster read to the write, as every
    // door's access write does (../membership-lock.ts).
    await withChannelMembershipLock(ctx.channelId, async () => {
      if (namedFields.includes(field)) {
        value = [...new Set(String(raw || '').split(',').map(id => id.trim()).filter(Boolean))];
        if (value.length > 100) throw new Error('Choose up to 100 current members.');
        const fresh = await ctx.authorize(); assertManager(fresh, fresh.meta);
        const members = await roster(fresh);
        if (value.some((id: string) => !members.some(member => member.id === id))) throw new Error('Named users must be current conversation members.');
      }
      // Through the settings layer (src/gateway/settings/posture.ts and access.ts): the one mode
      // function, a direct message made custom when it followed a template, and who may change it.
      if (ctx.meta?.isDM && !DM_FIELDS.includes(field)) throw new Error('This setting is managed by the DM template.');
      const prepared = await worded(field, () => prepareChannelSettings(ctx, [{ key: SETTING_OF[field], value }], namedFields.includes(field) ? async ids => { const fresh = await ctx.authorize(); return humanMembers(fresh, fresh.members || await roster(fresh))(ids); } : undefined));
      ctx.meta = await worded(field, () => ctx.patch((current, fresh) => {
        if (current.isDM) {
          assertCurrentAuthorized(fresh, current);
          if (!DM_FIELDS.includes(field)) throw new Error('This setting is managed by the DM template.');
        } else assertManager(fresh, current);
        // Revalidate against the roster obtained at this write's authorization boundary.
        if (namedFields.includes(field) && Array.isArray(fresh.members) && value.some((id: string) =>
          !fresh.members!.some(member => member.id === id && isHuman(fresh, member)))) {
          throw new Error('Named users must still be current human conversation members.');
        }
        return channelRuntimePatch(prepared, current);
      }));
      if (ctx.meta) await prepared.settled(ctx.meta);
    });
    ctx.state.notice = `Access setting saved. Applies to this conversation’s next runs.${ctx.namedMembersNote || ''}`;
    return true;
  }
  if (action === 'settings.config') {
    // One configuration control, from a card that saves each control on its own (Google Chat).
    const field = data.field;
    if (!Object.hasOwn(CONFIG_OF, field)) throw new Error('Unknown setting.');
    if (!Object.hasOwn(ctx.state.configBaseline || {}, field)) throw new Error('That setting was not on this card. Reopen General.');
    // An emptied text input may not be submitted at all.
    const value = readConfigInput(field, data[`config_${field}`] ?? (CONFIG_TOGGLES.includes(field) ? undefined : ''));
    const label = settingLabel(CONFIG_OF[field]);
    // What the card showed is not handed to the layer again (a stored value is not re-checked).
    if (value === ctx.state.configBaseline[field]) { ctx.state.notice = `${label} is unchanged.`; return true; }
    await naming(() => changeConversationSettings(ctx, configChanges({ [field]: value })));
    ctx.state.notice = `${label} saved. Applies to this conversation’s next runs.`;
    return true;
  }
  if (action === 'settings.vpn') {
    if (typeof data.enabled !== 'boolean') throw new Error('Invalid VPN setting.');
    // Through the settings layer, which hands the change to the VPN control with an authorize
    // judged again at that instant. The control's own refusals carry its words, as from this card
    // before: they are guidance, not a failed write to keep to itself.
    try { await changeConversationSettings(ctx, [{ key: VPN_ENABLED, value: data.enabled }]); } catch (error: any) {
      throw error?.code === 'settings_write_failed' && error.setting === VPN_ENABLED ? new Error(error.message) : error;
    }
    ctx.state.notice = 'VPN request completed. Status reflects the current service state.';
    return true;
  }
  return false;
}
