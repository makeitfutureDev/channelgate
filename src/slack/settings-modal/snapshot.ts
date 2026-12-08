// What the Slack Settings modal shows: the channel snapshot every page is drawn from, the extras
// one page needs (runtime scopes, pickers, the Access page's people, the Composio list's request),
// the settings layer's views of the page's settings, and settingsRootView, the one builder of the
// modal's root view. Moved out of src/slack/app.js (bf-app-settings-helpers); a read here only
// decides what is shown, every write admits the clicker again (./save.ts and its neighbours).
import { getUser, isApproved } from "../../config/store.js";
import { getComposioMode, getComposioSdkApiKey, getComposioSdkPolicy, getDefaultModel, getEngine, getEnginePool, getOrgAccessGrants, getPublicUrl } from "../../config/settings.js";
import { listForChannel } from "../../config/schedules.js";
import { listChannelEnv } from "../../config/channel-env.js";
import { hasComposioSdkEntitlement } from "../../ee/composio-entitlement.js";
import { ENGINE_IDS, effortBelongsToModel, engineLabel, harnessOf, isRemovedLicense, licenseLabel, modelBelongsToEngine, modelsForEngine, offeredHarnessIds } from "../../engines/registry.js";
import { MODEL_REFRESH_BUDGET_MS } from "../../engines/model-refresh.ts";
import { harnessLabel, isHarnessId } from "../../engines/license-state.js";
import { resolveAccessGrants, sharedSkillGrants as sharedSkillGrantsJs } from "../../gateway/access-grants.js";
import { conversationTokensFor as conversationTokensForJs } from "../../gateway/api-tokens.js";
import { harnessPolicyEntry, isChannelEngineApproved, licenseFitsConversation } from "../../gateway/channel-engines.js";
import { canManageChannelConnections } from "../../gateway/channel-connections.ts";
import { channelCodexLoginStatus } from "../../gateway/channel-codex-login.js";
import { unconfiguredChannelVpnStatus } from "../../gateway/channel-vpn-control.js";
import { connectionListChoice, connectionListChoices, connectionListRows, listAfterToggle, oneConnectionList, selectedNames } from "../../gateway/connection-selection.ts";
import { listCustomMcps } from "../../gateway/custom-mcps.js";
import { listUserCustomMcps } from "../../gateway/custom-mcp-store.js";
import { listEmailAccounts } from "../../gateway/email-accounts.js";
import { listUserEmailAccounts } from "../../gateway/email-account-store.js";
import { canManage } from "../../gateway/modes.js";
import { resolveResumeSession } from "../../gateway/resume-session.ts";
import { effectiveMeta as effectiveMetaJs } from "../../gateway/run.js";
import { RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } from "../../gateway/settings/runtime.ts";
import { SETTINGS } from "../../gateway/settings/registry.ts";
import { describeSettings, settingOptions } from "../../gateway/settings/service.ts";
import { VPN_ENABLED } from "../../gateway/settings/vpn.ts";
import { skillModelPreference } from "../../gateway/skill-runtime.js";
import { getSkill } from "../../gateway/skills/catalog.js";
import { channelSkillRows, skillSelectionDiff } from "../../gateway/skills/channel-picker.js";
import { channelSkillGrants, listTemplateSummaries, templateOfMeta } from "../../gateway/skills/templates.js";
import { getThreadEffort, getThreadEngine, getThreadLicensePool, getThreadModel, resolveThreadEngine } from "../../gateway/thread-engine.js";
import { personalSkillPicker } from "../../gateway/user-settings.js";
import { buildChannelSettingsView as buildChannelSettingsViewJs, maskedCredential, normalizeTab as normalizeSettingsTab } from "../channel-settings.js";
import { settingsComposioCache } from "../composio-inventory-cache.js";
import { lapsedComposioAccounts } from "../composio-inventory-view.js";
import { createAccountActivityUrl } from "../../web/activity.js";
import { ACTIVITY_CONNECTIONS_PATH } from "../../web/activity-launch.ts";
import { secretScopeLists } from "../handlers/secrets.ts";
import { choosable as choosableJs, harnessChoices as harnessChoicesJs, licenseChoices as licenseChoicesJs, selectionLabel as selectionLabelJs } from "../license-controls.js";
import {
  accessPeople, admittedByCaller, channelSettingsContext, settingsRuntimeDoor, settingsSlackClient,
  type Loose, type SettingsEntry, type SettingsState,
} from "./access.ts";

// The JavaScript helpers below take more than TypeScript infers from their default values
// (`meta = null`, `options = {}`); they are called here as the untyped functions they are.
type Js = (...args: any[]) => any;
const effectiveMeta = effectiveMetaJs as Js;
const sharedSkillGrants = sharedSkillGrantsJs as Js;
const choosable = choosableJs as Js;
const harnessChoices = harnessChoicesJs as Js;
const licenseChoices = licenseChoicesJs as Js;
const selectionLabel = selectionLabelJs as Js;
const conversationTokensFor = conversationTokensForJs as Js;
const buildChannelSettingsView = buildChannelSettingsViewJs as Js;

const withTimeout = <T, F>(promise: Promise<T>, ms: number, fallback: F) => Promise.race([promise, new Promise<F>((resolve) => setTimeout(() => resolve(fallback), ms).unref?.())]);

// The Cloud MCP pickers: the conversation's ONE list of selected connections (and the own list of
// a license signing in as the channel's account, where it has one), the live catalog as options,
// this channel's own selection as the picked ones, and what the organization adds on top. Each
// option carries its per-harness availability (gateway/connection-selection.ts). The catalog probe
// is slow on a cold cache, so a page render waits at most `waitMs` and otherwise says it is loading.
async function cloudPickerData(meta: Loose, waitMs: number) {
  const out: Loose = {};
  const inherited: Loose = getOrgAccessGrants();
  for (const choice of connectionListChoices(meta)) {
    const items: Loose[] | null = await withTimeout(cloudManagerItems(meta, choice.id).catch(() => null), waitMs, null);
    if (!items) { out[choice.id] = { ready: false, label: choice.label }; continue; }
    out[choice.id] = {
      ready: true,
      label: choice.label,
      options: items.filter((item) => item.selectable || item.direct).map((item) => ({ key: item.key, label: item.name, note: item.note || "" })),
      selected: items.filter((item) => item.direct).map((item) => item.key),
      inherited: selectedNames(inherited[choice.field]),
    };
  }
  return out;
}

// The channel's own skill grants as a picker: every catalog skill this viewer may grant here that
// the organization does not already give every conversation.
function channelSkillPicker(meta: Loose, { userId, userIsAdmin }: { userId: string; userIsAdmin: boolean }) {
  const rows: Loose[] = skillManagerItems(meta, { userId, userIsAdmin }).filter((row: Loose) => row.direct || !row.inherited);
  return {
    options: rows.map((row) => ({ key: row.key, label: row.key, description: row.description })),
    selected: rows.filter((row) => row.direct).map((row) => row.key),
  };
}

// The viewer's own skill grants: every catalog skill they can see, their personal ones included.
// One picker for every surface (Slack Settings → You and the Activity Settings page).
export const mySkillPicker = (userId: string, userIsAdmin: boolean) => personalSkillPicker(userId, userIsAdmin);

// Picked set → added and removed, case-insensitively, against the current one.
export const pickerDiff = skillSelectionDiff;

// The lists the Cloud MCP pages offer: the one list, then a channel account's own (gateway/connection-selection.ts).
export const cloudEngineChoices = (meta: Loose) => connectionListChoices(meta).map((choice) => choice.id);

export function channelSettingsSnapshot(meta: Loose = {}): Loose {
  const effective = effectiveMeta(meta);
  const channelLogin = effective.codexAuthSource === "channel";
  const effectiveEngine = effective.engine || getEngine();
  const gatewayEngine = getEngine();
  const organization: Loose = getOrgAccessGrants();
  const channelTier = { ...effective, skills: channelSkillGrants(effective) };
  const shared = resolveAccessGrants({ organization, channel: channelTier });
  const template = templateOfMeta(effective);
  return {
    isDM: Boolean(meta.isDM),
    workspaceLink: meta.workspaceLink,
    access: meta,
    mode: { adminMode: effective.adminMode, allowBash: effective.allowBash, autoMode: effective.autoMode, cleanMode: effective.cleanMode, allowNetwork: effective.allowNetwork, skillRuntimeSwap: Boolean(effective.skillRuntimeSwap) },
    runtime: {
      approvedEngines: meta.approvedEngines ?? null,
      // What a channel can be locked to: a whole harness (every license of it, including ones
      // added later) or single licenses (channel-engines.js).
      harnessOptions: [
        ...(offeredHarnessIds() as string[]).map((harness) => ({ value: harnessPolicyEntry(harness), label: `${harnessLabel(harness)} (any license)` })),
        // A single license is named with its harness: "Codex · Default sign-in" beside "Codex (any license)".
        // A removed license is offered only while the stored lock still names it (so it can be read
        // and unticked), never as something new to approve.
        // The same goes for a license limited to another conversation: it can never run here.
        ...ENGINE_IDS.filter((id) => (!isRemovedLicense(id) && licenseFitsConversation(meta, id)) || (Array.isArray(meta.approvedEngines) && meta.approvedEngines.includes(id)))
          .map((id) => ({ value: id, label: `${harnessLabel(harnessOf(id))} · ${licenseLabel(id)}` })),
      ],
      channelLogin,
      configuredEngineId: effective.engine || "",
      configuredEngine: effective.engine ? engineLabel(effective.engine) : "",
      effectiveEngineId: effectiveEngine,
      effectiveEngine: engineLabel(effectiveEngine),
      gatewayEngineId: gatewayEngine,
      gatewayEngineLabel: engineLabel(gatewayEngine),
      configuredModel: effective.model || "",
      gatewayModel: getDefaultModel(effectiveEngine),
      configuredEffort: effective.effort || "",
    },
    connections: {
      composioMode: getComposioMode(),
      composioSdkReady: hasComposioSdkEntitlement() && Boolean(getComposioSdkApiKey()),
      composioChannel: maskedCredential(meta.composioToken),
      composioTokenLabel: String(meta.composioTokenLabel || ""),
      makeToolboxUrl: String(meta.makeToolboxUrl || ""),
      makeToolboxKey: maskedCredential(meta.makeToolboxKey),
    },
    // One list of selected connections, and the own list of a channel account where it has one.
    cloudMcp: Object.fromEntries(connectionListChoices(meta).map((choice) => [choice.id, {
      label: choice.label, channel: effective[choice.field] || [], organization: organization[choice.field] || [],
    }])),
    skills: {
      template: template?.name || effective.skillTemplate || "",
      // The slug the picker selects by, and the catalog it picks from — the page edits the
      // template in place, so the options have to travel with the snapshot.
      templateSlug: template?.slug || effective.skillTemplate || "",
      templates: listTemplateSummaries(),
      additional: effective.skills || [],
      channel: channelTier.skills || [],
      organization: organization.skills || [],
      effective: shared.skills || [],
      // Personal skills granted to this conversation or the organization: never loaded here
      // (access-grants.js sharedSkillGrants), so the page names them for removal.
      notLoaded: sharedSkillGrants({ organization: organization.skills || [], channel: channelTier.skills || [], lookupSkill: getSkill }).skipped,
      // Skill slug → preferred model, for the Skills page (only skills that declare one).
      models: Object.fromEntries((shared.skills || []).map((name: string) => [String(name).toLowerCase(), skillModelPreference(getSkill(name))?.model || ""]).filter(([, model]: string[]) => model)),
    },
    // listChannelEnv is the write-only subsystem's public shape: no value/ref can cross this line.
    secrets: listChannelEnv(meta),
  };
}

// What the page lets this person change beyond the settings layer's own settings. The mode, its
// options, the approved harnesses, who may use and manage the conversation, its folders, its agent
// profile and its VPN are drawn from the layer's views instead (settingsModalViews, settingsVpnView).
export function channelSettingsEditOptions(meta: Loose, userIsAdmin: boolean, { authorId = "", isApprovedUser = false } = {}) {
  return {
    canEditSecrets: true,
    // The shared Composio account and the Make toolbox: managers, an admin, or a direct message's
    // owner (gateway/channel-connections.ts). The handlers ask the same rule again before writing.
    canManageConnections: canManageChannelConnections(meta, { authorId, isAdminUser: userIsAdmin, isApprovedUser }),
    // Reaches every conversation, so admin-only even for someone who may edit this channel's own.
    canEditOrgSecrets: Boolean(userIsAdmin),
    canManageCloudMcp: Boolean(userIsAdmin),
    // The conversation's custom MCP servers reach every run here, so they are a manager's call;
    // a person's own (`my-<name>`) are always theirs to edit. The conversation's email accounts
    // follow the same gate (they read and send mail for every run here).
    canManageCustomMcp: canManage(meta, { authorId, isAdminUser: userIsAdmin, isApprovedUser }),
  };
}

// The settings the page draws from the settings layer: a conversation's mode and options, who may
// use and manage it, its approved harnesses, its work folder, additional folders and Drive folder,
// and its agent-directory profile. Its VPN is read on its own (settingsVpnView).
const MODAL_SETTING_KEYS = Object.freeze(SETTINGS.all().filter((definition) => ["posture", "access", "policy", "workspace", "directory"].includes(definition.group)).map((definition) => definition.key));

/**
 * The settings layer's answer for one person's Settings page (src/gateway/settings/service.ts
 * describeSettings): which of those settings they may change here, and to which values. Asked
 * through the very door the page's controls write through (settingsRuntimeDoor, the same person),
 * so the page offers exactly what a click is accepted for. One call per page build: Slack gives a
 * modal three seconds to open. Its caller has just admitted the viewer (channelSettingsContext);
 * a read only decides what is shown, and every write admits the clicker again.
 */
export async function settingsModalViews(entry: SettingsEntry, meta: Loose | null | undefined, viewerId: string) {
  return describeSettings({ channelId: String(meta?.channelId || entry.channelId || ""), slug: entry.slug, ...(meta ? { meta } : {}) },
    settingsRuntimeDoor(viewerId, admittedByCaller), { scope: "channel", keys: MODAL_SETTING_KEYS });
}

/**
 * The settings layer's view of the conversation's VPN for one person, through the page's door
 * (src/gateway/settings/vpn.ts). Its status helper can take far longer than Slack's three seconds,
 * so it is never part of a page build: the page opens saying "Checking status…" and the hydration
 * pass (hydrateChannelVpnSettings) asks this. A conversation without a prepared service is answered
 * from its record alone, and no helper runs. Its caller has just admitted the viewer.
 */
export async function settingsVpnView(entry: SettingsEntry, meta: Loose | null | undefined, viewerId: string, { describe = describeSettings }: { describe?: typeof describeSettings } = {}): Promise<Loose> {
  const unconfigured = unconfiguredChannelVpnStatus(meta);
  if (unconfigured) return unconfigured;
  const views = await describe({ channelId: String(meta?.channelId || entry.channelId || ""), slug: entry.slug, ...(meta ? { meta } : {}) },
    settingsRuntimeDoor(viewerId, admittedByCaller), { scope: "channel", keys: [VPN_ENABLED] });
  return views.find((view) => view.key === VPN_ENABLED) || { configured: false };
}

// What a channel field falls back to once its own value is cleared: a DM following an org template
// inherits from the template, every other conversation from the gateway default. Asked of
// effectiveMeta with that one field blank, so the dropdown's "inherited" label and the validation
// that accepts the next pick can never disagree about what an unset field means.
export function inheritedChannelRuntime(meta: Loose = {}) {
  const blank = effectiveMeta({ ...meta, engine: "", licensePool: "" });
  const engine = blank.engine || getEngine();
  return {
    engine,
    // The further licenses travel with the license that names them: the template's, else the gateway's.
    licensePool: blank.engine ? blank.licensePool || "" : getEnginePool(),
    model: effectiveMeta({ ...meta, model: "" }).model || getDefaultModel(engine) || "",
    effort: effectiveMeta({ ...meta, effort: "" }).effort || "",
  };
}

// The effort dropdown's entries for the settings layer's runtime.effort list.
function effortChoices(listed: unknown) {
  return choosable(listed).map(({ value }: { value: string }) => ({ label: value === "xhigh" ? "XHigh" : value[0].toUpperCase() + value.slice(1), value }));
}

// Which harness this thread's next turn actually starts on: its own pin, else the engine that
// MINTED its live session (a channel default never displaces a session id that cannot resume
// cross-engine), else the channel. The tab offers that engine's model and effort catalogs, so the
// write path has to resolve it the SAME way — validating a pick against the channel's engine
// instead would silently discard a model the user was just offered.
export async function threadRuntimeEngine(slug: string, threadKey: string, meta: Loose) {
  return resolveThreadEngine(slug, threadKey, effectiveMeta(meta));
}

// The settings-layer draft that says which license a scope's row is on: its model and effort lists
// are that license's (settings/runtime.ts draftEngine), and the effort list is under `model` when
// the row has one of its own.
const onLicense = (engine: string, model = "") => ({ [RUNTIME_HARNESS]: harnessOf(engine), [RUNTIME_LICENSE]: [engine], ...(model ? { [RUNTIME_MODEL]: model } : {}) });

/**
 * A model list the settings layer answers within what is left of the page's budget, else null.
 * Its model list is the provider's current one (settings/runtime.ts refreshes it); this view is
 * built inside the three seconds Slack gives a click's trigger_id, so the answer is waited for
 * only until `deadline` (engines/model-refresh.ts: one budget shared by both scopes). A provider
 * that answers later goes on refreshing behind the page; its answer is what the next open offers.
 */
async function modelsWithin<T>(deadline: number, asked: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); timer.unref?.(); });
  // A late answer that then fails changes nothing: the page was built without it.
  asked.catch(() => {});
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

// The two runtime scopes the Engine & model tab edits in place: the channel default, and — when
// Settings was opened from a reply inside a thread — that thread's own pins (thread-engine.js).
// Each scope's model/effort catalogs follow the engine THAT scope resolves to, so a Codex-pinned
// thread inside a Claude channel offers Codex models rather than the channel's.
// Every list the rows offer — harness, license, model, effort — is the settings layer's answer
// (settingOptions) for `viewerId` on the door the page's runtime controls write through
// (settingsRuntimeDoor), so the page offers what a pick is accepted for. A stored value the list
// no longer holds is still shown by the row (channel-settings.js runtimeRow).
export async function runtimeScopes(slug: string, meta: Loose, snapshot: Loose, threadKey: string, viewerId = "") {
  const runtime = snapshot.runtime;
  const effective = effectiveMeta(meta);
  // Its caller has admitted the viewer (channelSettingsContext); a read only decides what is shown.
  const door = settingsRuntimeDoor(viewerId, admittedByCaller);
  const channelId = String(meta?.channelId || "");
  // A thread is read against what its conversation runs on, as its write is (runtime-door.ts).
  const listed = (key: string, scope: "channel" | "thread", draft: Loose = {}) => settingOptions(key, scope, scope === "thread"
    ? { channelId, slug, sessionKey: threadKey, meta: effective } : { channelId, slug, meta }, door, draft);
  // The license step of a row: the layer's license list for its stored harness, none without one.
  const licenseOf = async (scope: "channel" | "thread", engine: string, pool: unknown) => licenseChoices({
    engine, pool, meta: effective, listed: engine && isHarnessId(harnessOf(engine)) ? await listed(RUNTIME_LICENSE, scope, onLicense(engine)) : [],
  });
  const deadline = Date.now() + MODEL_REFRESH_BUDGET_MS;
  // What the registry holds for the license: the layer's own list before its refresh is in. The
  // layer's entries are offered as the other rows' are: only those a pick here is accepted for.
  const modelsOf = async (scope: "channel" | "thread", engine: string) => {
    const models = await modelsWithin(deadline, listed(RUNTIME_MODEL, scope, onLicense(engine)));
    return models ? choosable(models).map(({ label, value }: { label: string; value: string }) => ({ label, value })) : modelsForEngine(engine);
  };
  const channelPool = runtime.configuredEngineId ? effective.licensePool || "" : "";
  const channelEngine = runtime.effectiveEngineId;
  const channelModel = runtime.configuredModel || getDefaultModel(channelEngine) || "";
  const channelModels = await modelsOf("channel", channelEngine);
  const parent = inheritedChannelRuntime(meta);
  // An unset MODEL falls back to what the harness that actually runs this channel would use: its
  // template's model when that belongs to it, else THAT harness's gateway default. `parent.model`
  // falls back to the GATEWAY engine's default, so under a channel pinned to the non-default
  // harness it named the other harness's default ("Inherited default (gpt-6-sol)" on a Claude
  // channel) — misleading, though the run itself used the right one. Effort follows the same rule.
  const parentModel = [parent.model, getDefaultModel(channelEngine)].find((m) => m && modelBelongsToEngine(m, channelEngine)) || "";
  const parentEffort = parent.effort && effortBelongsToModel(parent.effort, channelEngine, runtime.configuredModel || parentModel) ? parent.effort : "";
  const channel = {
    values: { engine: runtime.configuredEngineId, model: runtime.configuredModel, effort: runtime.configuredEffort },
    license: await licenseOf("channel", runtime.configuredEngineId, channelPool),
    selection: runtime.configuredEngineId ? selectionLabel({ engine: runtime.configuredEngineId, pool: channelPool, meta: effective }) : "",
    inherited: {
      engine: `Inherited default (${selectionLabel({ engine: parent.engine, pool: parent.licensePool, meta: effective })})`,
      model: parentModel ? `Inherited default (${parentModel})` : "Engine default",
      effort: parentEffort ? `Inherited default (${parentEffort})` : "Engine default",
    },
    // Clearing the channel default hands the channel to what it inherits. When Approved harnesses
    // leaves that out, the save is refused (assertChannelEngineApproved), so the row must not
    // offer it as a choice either (QA LICENSE-30: "Inherited default (Claude Code)" offered under
    // a Codex-only policy).
    inheritedApproved: isChannelEngineApproved(meta, parent.engine),
    options: {
      engines: harnessChoices(effective, await listed(RUNTIME_HARNESS, "channel")),
      models: channelModels,
      efforts: effortChoices(await listed(RUNTIME_EFFORT, "channel", onLicense(channelEngine, channelModel))),
    },
  };
  if (!slug || !threadKey) return { channel, thread: null };
  const [engine, licensePool, model, effort, activeEngine] = await Promise.all([
    getThreadEngine(slug, threadKey),
    getThreadLicensePool(slug, threadKey),
    getThreadModel(slug, threadKey),
    getThreadEffort(slug, threadKey),
    threadRuntimeEngine(slug, threadKey, meta),
  ]);
  // A pinned harness cannot inherit the channel's model: the stored value becomes that engine's
  // --model flag, and run.js drops one that belongs to the other harness.
  const threadModels = activeEngine === channelEngine ? channelModels : await modelsOf("thread", activeEngine);
  const inheritedModel = modelBelongsToEngine(channelModel, activeEngine) ? channelModel : getDefaultModel(activeEngine) || "";
  const inheritedEffort = effortBelongsToModel(runtime.configuredEffort, activeEngine, model || inheritedModel) ? runtime.configuredEffort : "";
  return {
    channel,
    thread: {
      values: { engine, model, effort },
      license: await licenseOf("thread", engine, licensePool),
      selection: engine ? selectionLabel({ engine, pool: licensePool, meta: effective }) : "",
      pinned: Boolean(engine || model || effort),
      // Named only when it is the reason this thread differs from the channel, so the tab explains
      // a surprising engine instead of repeating what the dropdown already says.
      sessionEngineLabel: !engine && activeEngine !== channelEngine ? engineLabel(activeEngine) : "",
      inherited: {
        engine: `Follow channel (${selectionLabel({ engine: channelEngine, pool: runtime.configuredEngineId ? channelPool : parent.licensePool, meta: effective })})`,
        model: inheritedModel ? `Follow channel (${inheritedModel})` : "Follow channel (engine default)",
        effort: inheritedEffort ? `Follow channel (${inheritedEffort})` : "Follow channel (engine default)",
      },
      options: {
        engines: harnessChoices(effective, await listed(RUNTIME_HARNESS, "thread")),
        models: threadModels,
        efforts: effortChoices(await listed(RUNTIME_EFFORT, "thread", onLicense(activeEngine, model || inheritedModel))),
      },
    },
  };
}

// `list` is a list id of gateway/connection-selection.ts (the one list, or a channel account's own);
// a retired per-harness id on a stale view reads as the one list.
export function cloudSelectionsAfterToggle(current: unknown[] = [], list: string, key: string, { activate = false, selection = null }: { activate?: boolean; selection?: unknown } = {}) {
  return listAfterToggle(current, connectionListChoice(null, list) || oneConnectionList(), key, { activate, selection });
}

// One row per connection of the list, with its per-harness availability as `note`.
export async function cloudManagerItems(meta: Loose, list: string) {
  const choice = connectionListChoice(meta, list) || oneConnectionList();
  return connectionListRows(meta, choice, { organization: getOrgAccessGrants(), channelId: meta?.channelId || "" });
}

// Rows are computed on the EFFECTIVE record: a template-managed DM loads its template's skills.
export const skillManagerItems = (meta: Loose | null | undefined, opts: { userId: string; userIsAdmin: boolean }) => channelSkillRows(meta ? effectiveMeta(meta) : meta, opts);

// The one builder for the Settings modal's root view. Thread pins and this thread's session are
// store reads, so General Settings' two runtime scopes and the Diagnostics page's command are
// resolved here rather than inside the synchronous snapshot. A resume lookup that fails must not
// take the other pages down with it — it then reads as "no session" instead of an error card.
// The VPN row is the one fact a subprocess owns: a conversation with no provisioned service is
// answered here and now, and only a provisioned one is left saying "Checking status…" for the
// hydration pass to fill in.
export async function settingsRootView(entry: SettingsEntry, meta: Loose, state: SettingsState, userIsAdmin: boolean,
  { tab = state.tab, notice = "", vpn, quick = false }: { tab?: string; notice?: string; vpn?: unknown; quick?: boolean } = {}): Promise<Loose> {
  const snapshot = channelSettingsSnapshot(meta);
  const threadTs = state.threadTs || "";
  const [scopes, resume, secretScopes, settings] = await Promise.all([
    runtimeScopes(entry.slug, meta, snapshot, threadTs, state.ownerId),
    resolveResumeSession({ entry, meta: effectiveMeta(meta), isAdminAuthor: userIsAdmin }, threadTs)
      .catch(() => ({ inThread: Boolean(threadTs), sessionId: "", engine: "", workDir: "", command: "" })),
    // The other two credential scopes, so the Secrets tab shows what a run will ACTUALLY receive.
    // `personal` is the VIEWER's own — state.ownerId is the only person this modal answers to.
    secretScopeLists(meta, state.ownerId).catch(() => ({ organization: [], personal: [], channel: [] })),
    // What the mode, option, approved-harness and access controls offer this person. A read that
    // fails leaves those settings shown read-only rather than taking the page down.
    settingsModalViews({ ...entry, channelId: state.channelId }, meta, state.ownerId).catch((error) => {
      console.warn(`[slack] settings views for ${entry.slug}: ${error?.message || error}`);
      return null;
    }),
  ]);
  snapshot.runtime.scopes = scopes;
  if (snapshot.runtime.channelLogin) {
    const login: Loose = await channelCodexLoginStatus(meta.channelId).catch((error: Loose) => {
      if (error.code === "enterprise_required") return { enterpriseRequired: true };
      throw error;
    });
    snapshot.runtime.channelLoginStatus = login.enterpriseRequired ? "Dedicated sign-in requires Enterprise; switch to the gateway login in admin Settings to resume runs" : login.authenticated
      ? `Signed in with ${login.method === "chatgpt" ? "ChatGPT" : "an API key"}`
      : login.phase === "pending" ? "ChatGPT sign-in in progress" : "No channel login yet";
  }
  snapshot.resume = resume;
  snapshot.automations = listForChannel(state.channelId);
  snapshot.orgSecrets = secretScopes.organization;
  snapshot.personalSecrets = secretScopes.personal;
  // Masked only (name, server name, URL, last4). `personal` is the VIEWER's own, like the secrets.
  snapshot.customMcps = {
    channel: listCustomMcps(meta.customMcps, "channel"),
    personal: await listUserCustomMcps(state.ownerId).catch(() => []),
  };
  // Email accounts, masked (no password ever): the conversation's and the VIEWER's own.
  snapshot.emailAccounts = {
    channel: listEmailAccounts(meta.emailAccounts, "channel"),
    personal: await listUserEmailAccounts(state.ownerId).catch(() => []),
  };
  // The viewer's own connection tokens, masked, for the You page.
  const viewer: Loose = (await getUser(state.ownerId).catch(() => null)) || {};
  snapshot.my = {
    composio: maskedCredential(viewer.composioToken),
    composioLabel: String(viewer.composioTokenLabel || ""),
  };
  // What only one page needs is resolved only for that page: the member roster costs Slack API
  // calls, the Cloud MCP catalog a slow probe on a cold cache.
  const page = normalizeSettingsTab(tab);
  const inventoryInput = page === "you" || page === "mcp"
    ? await settingsComposioRequest(entry, meta, { ...state, tab: page }) : null;
  const inventoryIdentity = inventoryInput ? settingsComposioCache.key(inventoryInput) : "";
  if (inventoryInput) snapshot.composioInventory = settingsComposioCache.peek(inventoryInput);
  if (page === "access") {
    const { people, focus } = await accessPeople(meta, state.channelId, state.memberFocus || "");
    snapshot.people = people;
    snapshot.focusMember = focus;
  }
  if (page === "mcp" && userIsAdmin) snapshot.cloudMcp = await cloudPickerData(meta, quick ? 600 : 2500);
  if (page === "skills") snapshot.skillPicker = channelSkillPicker(meta, { userId: state.ownerId, userIsAdmin });
  if (page === "you") snapshot.mySkillPicker = await mySkillPicker(state.ownerId, userIsAdmin);
  const viewerApproved = await isApproved(state.ownerId);
  if (page === "api") {
    const manager = canManage(meta, { authorId: state.ownerId, isAdminUser: userIsAdmin, isApprovedUser: viewerApproved });
    snapshot.apiTokens = { manager, tokens: conversationTokensFor({ channelId: state.channelId, userId: state.ownerId, manager, includeRevoked: false }) };
  }
  const editOptions = channelSettingsEditOptions(meta, userIsAdmin, { authorId: state.ownerId, isApprovedUser: viewerApproved });
  // A cached list is private too. Recheck local authority after other async page work and omit
  // it if the credential/scope changed during rendering. Membership was checked by the caller.
  const settingsClient = settingsSlackClient();
  if (inventoryInput && settingsClient) {
    const fresh = await channelSettingsContext(settingsClient, { channelId: state.channelId,
      userId: state.ownerId, expectedSlug: entry.slug });
    const current = await settingsComposioRequest(fresh.entry, fresh.meta, { ...state, tab: page });
    if (settingsComposioCache.key(current) !== inventoryIdentity) snapshot.composioInventory = undefined;
  }
  // An expired account of the viewer's own is reconnected on their Activity page: the You page
  // carries their own sign-in link there, minted for the account this view belongs to and only
  // while that account is an approved user (createAccountActivityUrl). This view is private to
  // its owner, like App Home, which carries the same kind of link; nothing is minted while no
  // account needs it.
  if (page === "you") {
    const allowedApps = getComposioSdkPolicy().allowedApps ?? null;
    snapshot.connectionsAllowedApps = allowedApps;
    if (lapsedComposioAccounts(snapshot.composioInventory, { allowedApps })) {
      snapshot.connectionsUrl = await createAccountActivityUrl({ platform: "slack", userId: state.ownerId, baseUrl: getPublicUrl(), next: ACTIVITY_CONNECTIONS_PATH }).catch(() => "");
    }
  }
  return buildChannelSettingsView({ ...snapshot, vpn: vpn ?? unconfiguredChannelVpnStatus(meta) }, { ...state, tab }, {
    channelName: entry.name,
    tab,
    notice,
    settings,
    ...editOptions,
  });
}

// Scope comes only from the admitted modal and its owner, never a browser-supplied account id.
export async function settingsComposioRequest(entry: SettingsEntry, meta: Loose, state: SettingsState, { user = getUser }: { user?: (id: string) => Promise<unknown> } = {}) {
  if (state.tab === "you") return { kind: "user", id: state.ownerId, record: (await user(state.ownerId)) || {} };
  if (state.tab !== "mcp") throw new Error("Open You or MCP to view Composio connections.");
  return { kind: "channel", id: state.channelId,
    record: { ...entry, ...meta, isDM: Boolean(entry?.isDM || meta?.isDM || entry?.type === "im" || meta?.type === "im") } };
}
