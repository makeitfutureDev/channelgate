// The Slack Settings modal's controls: every block action whose id matches
// CHANNEL_SETTINGS_ACTION_PATTERN. Moved out of src/slack/app.js connectAndWire
// (bf-app-settings-actions), which registers it through register() where the inline registration
// stood (test/slack-app-registrations.test.ts pins that order).
//
// SETTINGS_ACTION_ROUTES is the one ordered table of what a click does: the first route whose
// matcher accepts the action id (and, for the menu button and the page dropdown, the command in
// its value) runs, exactly as the if-chain it replaces did. A route's kind says how much of the
// shared preamble it gets:
// - "own": the handler acks and admits the clicker itself (Composio list, VPN row, custom MCP);
// - "menu": acked, then opened as the clicker from a shared message button (no view yet);
// - "page": acked, the view's owner checked and the clicker admitted again (channelSettingsContext).
// A click no route accepts is answered "This channel settings control expired" once admitted.
// test/channel-settings-modal.test.js lists every action id and the route it reaches.
import type { App } from "@slack/bolt";
import { getChannelMeta, getUser, isAdmin, isApproved } from "../../config/store.js";
import { ensureChannelFolder } from "../../gateway/folders.js";
import { effectiveMeta } from "../../gateway/run.js";
import { ApiTokenError } from "../../gateway/api-tokens.js";
import { assignTemplateToChannel, channelSkillGrants } from "../../gateway/skills/templates.js";
import { canSeeSkill, grantSkillsToChannel, grantSkillsToUser, revokeSkillsFromChannel, revokeSkillsFromUser } from "../../gateway/skills/authoring.js";
import { sanitizeSkillGrantNames } from "../../gateway/access-grants.js";
import { listSkills } from "../../gateway/skills/catalog.js";
import { applyChannelSkillSelection } from "../../gateway/skills/channel-picker.js";
import { detachDmTemplateForSkills } from "../../gateway/skills-view.js";
import { addedThroughDepartment } from "../../gateway/user-settings.js";
import { assertNewConnectionSelections, connectionListChoice, connectionListChoices, listAfterToggle, oneConnectionList } from "../../gateway/connection-selection.ts";
import { assertCanManageChannelConnections } from "../../gateway/channel-connections.ts";
import { channelVpnConfigured } from "../../gateway/channel-vpn-control.js";
import { manageAccessOf } from "../../config/channel-settings.ts";
import { POLICY_APPROVED_HARNESSES } from "../../gateway/settings/policy.ts";
import { POSTURE_AUTO, POSTURE_LEAN, POSTURE_MODE } from "../../gateway/settings/posture.ts";
import { logEvent } from "../../util/logger.js";
import { COMPOSIO_INVENTORY_ACTION_ID } from "../composio-inventory-view.js";
import { ACCESS_EDIT_ACTION_ID, accessFieldForm as accessFieldFormJs, accessFieldTarget, memberAccessForm } from "../access-settings.js";
import {
  buildCatalogManagerView as buildCatalogManagerViewJs, buildChannelSettingsErrorView, buildConnectionsEditorView,
  parseActionValue as parseChannelSettingsActionValue, parseEditorMetadata, parseSettingsMetadata,
  readHarnessSelection, runtimeSelectTarget, normalizeTab as normalizeSettingsTab, settingsCommand, offeredModeFlags,
  ACCESS_MEMBER_BLOCK_PREFIX, CHANNEL_SETTINGS_ACTION_PATTERN,
  CHANNEL_SETTINGS_API_TOKEN_REVOKE_ACTION_ID, CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID, CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID,
  CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID, CHANNEL_SETTINGS_CLEAR_MAKE_ACTION_ID,
  CHANNEL_SETTINGS_CLOUD_ENGINE_PREFIX, CHANNEL_SETTINGS_CLOUD_MANAGE_ACTION_ID, CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX,
  CHANNEL_SETTINGS_CLOUD_SELECT_PREFIX, CHANNEL_SETTINGS_CLOUD_TOGGLE_PREFIX,
  CHANNEL_SETTINGS_CONFIRM_ACTION_ID, CHANNEL_SETTINGS_CONFIRM_CANCEL_ACTION_ID, CHANNEL_SETTINGS_CONNECTIONS_EDIT_ACTION_ID,
  CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID,
  CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID, CHANNEL_SETTINGS_DM_MODE_ACTION_ID,
  CHANNEL_SETTINGS_FORM_CANCEL_ACTION_ID, CHANNEL_SETTINGS_FORM_OPEN_ACTION_ID, CHANNEL_SETTINGS_FORM_REMOVE_ACTION_ID,
  CHANNEL_SETTINGS_HARNESSES_ACTION_ID, CHANNEL_SETTINGS_MEMBER_ACTION_ID, CHANNEL_SETTINGS_MEMBER_CLEAR_ACTION_ID,
  CHANNEL_SETTINGS_MEMBER_FIND_ACTION_ID, CHANNEL_SETTINGS_MODE_PREFIX, CHANNEL_SETTINGS_MY_SKILLS_SELECT_ACTION_ID,
  CHANNEL_SETTINGS_OPTION_PREFIX, CHANNEL_SETTINGS_RUNTIME_EDIT_ACTION_ID, CHANNEL_SETTINGS_SCHEDULE_MENU_ACTION_ID,
  CHANNEL_SETTINGS_SECRETS_MANAGE_ACTION_ID, CHANNEL_SETTINGS_SKILLS_MANAGE_ACTION_ID, CHANNEL_SETTINGS_SKILLS_SELECT_ACTION_ID,
  CHANNEL_SETTINGS_SKILL_PAGE_PREFIX, CHANNEL_SETTINGS_SKILL_TOGGLE_PREFIX,
  CHANNEL_SETTINGS_TEMPLATE_EDIT_ACTION_ID, CHANNEL_SETTINGS_TEMPLATE_SELECT_ACTION_ID, CHANNEL_SETTINGS_THREAD_RESET_ACTION_ID,
  CHANNEL_SETTINGS_VAR_MENU_ACTION_ID, CHANNEL_SETTINGS_VPN_REFRESH_ACTION_ID, CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID,
  SETTINGS_DEFAULT_VALUE, SETTINGS_NONE_VALUE,
} from "../channel-settings.js";
import { fileButtonNoticePayload, type MenuCommand } from "../handlers/file-explorer.ts";
import {
  channelSettingsContext, saveAccessSettings, settingsClickAdmission,
  type Admission, type Loose, type SettingsEntry, type SettingsState, type SlackClient, type SlackHandlerArgs,
} from "./access.ts";
import { channelSettingsSnapshot, cloudEngineChoices, cloudManagerItems, mySkillPicker, pickerDiff, settingsRootView, skillManagerItems } from "./snapshot.ts";
import {
  applyChannelRuntimeSelection, applyDmPostureControl, applySettingsConfirm, applyThreadRuntimeSelection, applyVariableMenu,
  assertSettingsFormAllowed, changePostureFromSettings, clearThreadRuntimeSelection, patchAuditedChannelSettings, removeSettingsForm,
  revokeSettingsApiToken,
} from "./save.ts";
import { handleCustomMcpSettingsAction, inlineMcpName } from "./custom-mcp.ts";
import { handleComposioSettingsAction, hydrateComposioSettings } from "./composio.ts";
import { applyAutomationAction, handleChannelVpnSettingsAction, hydrateChannelVpnSettings } from "./vpn-automation.ts";

// The JavaScript view builders below take more than TypeScript infers from their default values
// (`offered = null`, `engines = []`); they are called here as the untyped functions they are.
type Js = (...args: any[]) => any;
const accessFieldForm = accessFieldFormJs as Js;
const buildCatalogManagerView = buildCatalogManagerViewJs as Js;

/** What the controls need from src/slack/app.js, passed in so this module never imports it. */
export interface SettingsActionDeps {
  // app.js openChannelMenuControl: opens Settings for a shared ⚙️ message button as the clicker.
  openMenuControl: (request: { body: Loose; command: MenuCommand; client: SlackClient; kind: string }) => Promise<void>;
}

// A Slack Web API error's message is only its code ("An API error occurred: invalid_arguments");
// the schema path and reason ride in response_metadata.messages. One line with both.
export function slackErrorText(error: unknown, fallback = "Something went wrong."): string {
  const failure = error as Loose | null | undefined;
  const base = String(failure?.message || fallback);
  const messages = failure?.data?.response_metadata?.messages;
  if (!Array.isArray(messages) || !messages.length) return base;
  return `${base} — ${messages.map((m) => String(m)).join("; ")}`.slice(0, 1500);
}

const EXPIRED_CONTROL = "This channel settings control expired. Open Settings again from a recent reply.";

/** One admitted click on a Settings page, with the page's shared ways to answer it. */
export interface SettingsClick {
  action: Loose;
  body: Loose;
  client: SlackClient;
  command: Loose;
  actionId: string;
  clicker: string;
  state: SettingsState;
  entry: SettingsEntry;
  meta: Loose;
  userIsAdmin: boolean;
  userIsApproved: boolean;
  // The same check for a write the settings layer makes, right before it stores.
  admitClicker: Admission;
  // The admitted clicker a form is saved for (save.ts FormContext).
  ctx: { entry: SettingsEntry; meta: Loose; clicker: string; userIsAdmin: boolean; userIsApproved: boolean };
  updateCurrent: (view: unknown, options?: { guardHash?: boolean }) => Promise<Loose>;
  requireTrigger: () => string;
  repaint: (next?: { state?: Loose; meta?: Loose }, options?: { notice?: string }) => Promise<Loose>;
}

type OwnRoute = { branch: string; kind: "own"; match: (actionId: string, command: Loose) => boolean; run: (args: SlackHandlerArgs) => Promise<void> };
type MenuRoute = { branch: string; kind: "menu"; match: (actionId: string, command: Loose) => boolean;
  run: (args: SlackHandlerArgs, command: Loose, deps: SettingsActionDeps) => Promise<void> };
type PageRoute = { branch: string; kind: "page"; match: (actionId: string, command: Loose) => boolean; run: (click: SettingsClick) => Promise<void> };
export type SettingsActionRoute = OwnRoute | MenuRoute | PageRoute;

const is = (...ids: string[]) => (actionId: string) => ids.includes(actionId);
const startsWith = (...prefixes: string[]) => (actionId: string) => prefixes.some((prefix) => actionId.startsWith(prefix));
const selected = (action: Loose) => (action?.selected_options || []).map((entry: Loose) => String(entry.value));

// ── Page navigation, inline forms and confirmations ───────────────────────────────────────────

async function changeTab({ command, client, entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  const tab = String(command.p || "agent");
  // A page change closes any open form or pending confirmation.
  const updated = await updateCurrent(await settingsRootView(entry, meta, { ...state, tab, form: "", confirm: "", memberFocus: "", composioPage: 0 }, userIsAdmin), { guardHash: false });
  if (normalizeSettingsTab(tab) === "agent" && channelVpnConfigured(meta) && updated.view?.id) {
    await hydrateChannelVpnSettings(client, updated.view, { ...state, tab });
  }
  await hydrateComposioSettings(client, updated?.view, { ...state, tab: normalizeSettingsTab(tab), form: "", composioPage: 0 });
}

async function openForm({ command, ctx, repaint }: SettingsClick) {
  assertSettingsFormAllowed(command.f, ctx);
  await repaint({ state: { form: String(command.f), confirm: "" } });
}

async function cancelForm({ repaint }: SettingsClick) {
  await repaint({ state: { form: "", confirm: "" } });
}

async function removeForm({ command, ctx, entry, repaint }: SettingsClick) {
  const notice = await removeSettingsForm(String(command.f || ""), ctx);
  await repaint({ meta: await getChannelMeta(entry.slug), state: { form: "", confirm: "" } }, { notice });
}

async function variableMenu({ action, ctx, entry, repaint }: SettingsClick) {
  const result = await applyVariableMenu(parseChannelSettingsActionValue(action?.selected_option?.value), ctx);
  await repaint({ meta: await getChannelMeta(entry.slug), state: { form: result.form || "", confirm: result.confirm || "" } }, { notice: result.notice || "" });
}

async function confirm({ command, ctx, entry, state, repaint }: SettingsClick) {
  if (!state.confirm || command.x !== state.confirm) throw new Error("This confirmation expired. Open Settings again.");
  const notice = await applySettingsConfirm(state.confirm, ctx);
  await repaint({ meta: await getChannelMeta(entry.slug), state: { form: "", confirm: "" } }, { notice });
}

async function revokeApiToken({ command, ctx, repaint }: SettingsClick) {
  const notice = await revokeSettingsApiToken(command.id, ctx)
    .catch((error) => { if (error instanceof ApiTokenError) return `⚠️ ${error.message}`; throw error; });
  await repaint({ state: { tab: "api", form: "", confirm: "" } }, { notice });
}

async function scheduleMenu({ action, clicker, entry, state, repaint }: SettingsClick) {
  const choice = parseChannelSettingsActionValue(action?.selected_option?.value);
  if (choice.a === "delete") {
    await repaint({ state: { confirm: `sched-rm:${String(choice.id || "")}`, form: "" } });
    return;
  }
  const notice = await applyAutomationAction({ channelId: state.channelId, slug: entry.slug, actorId: clicker, actionId: CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID, command: { id: choice.id, enabled: Boolean(choice.e) } });
  await repaint({}, { notice });
}

// ── Access page ───────────────────────────────────────────────────────────────────────────────
// Access page navigation: a page of members, or the one member a search picked.

async function clearMemberFocus({ repaint }: SettingsClick) {
  await repaint({ state: { tab: "access", memberFocus: "" } });
}

async function findMember({ action, repaint }: SettingsClick) {
  const picked = String(action?.selected_user || "");
  await repaint({ state: { tab: "access", memberFocus: /^[UW][A-Z0-9]+$/.test(picked) ? picked : "" } });
}

async function memberRow({ action, client, clicker, meta, state, updateCurrent }: SettingsClick) {
  const memberId = String(action?.block_id || "").slice(ACCESS_MEMBER_BLOCK_PREFIX.length);
  if (!/^[UW][A-Z0-9]+$/.test(memberId)) throw new Error("This member row expired. Open Settings again.");
  const picked = new Set((action?.selected_options || []).map((entry: Loose) => entry.value));
  const [memberIsAdmin, memberIsApproved] = await Promise.all([isAdmin(memberId), isApproved(memberId)]);
  const named = manageAccessOf(meta) === "custom";
  const form = memberAccessForm(meta, memberId, { use: picked.has("use"), ...(named ? { manage: picked.has("manage") } : {}) }, { isAdminUser: memberIsAdmin, isApprovedUser: memberIsApproved });
  const saved = await saveAccessSettings(client, state, clicker, form);
  await updateCurrent(await settingsRootView(saved.entry, saved.saved, { ...state, tab: "access" }, saved.userIsAdmin, {
    notice: `✅ <@${memberId}> ${picked.has("use") ? "can use the agent here" : "can't use the agent here"}${named ? (picked.has("manage") ? " and manages it" : "") : ""}.`,
  }), { guardHash: false });
}

async function accessEdit({ entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  // Compatibility with a Settings view opened before the access controls moved onto the
  // page: repaint it, and the controls are simply there.
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { tab: "agent" }));
}

// One access control changed. Only the field that dispatched is taken from the payload; the
// rest of the form is read back from the stored record, so a repainted neighbour can never
// resubmit a stale value. saveAccessSettings still owns the whole guarantee — the membership
// lock, live human-member validation for named users, and a management re-check at the write
// boundary — exactly as it did when a submitted form called it.
async function accessField({ action, actionId, body, client, clicker, meta, state, updateCurrent }: SettingsClick) {
  const field = accessFieldTarget(actionId);
  const form = accessFieldForm(meta, field, action, { offered: offeredModeFlags(body.view) });
  const saved = await saveAccessSettings(client, state, clicker, form);
  // Mode and its options live on Agent; who may use and manage the channel on Access.
  const page = ["mode", "flags"].includes(field) ? "agent" : normalizeSettingsTab(state.tab) === "access" ? "access" : "agent";
  await updateCurrent(await settingsRootView(saved.entry, saved.saved, { ...state, tab: page }, saved.userIsAdmin, {
    tab: page,
    notice: `✅ Saved.${saved.note}`,
  }), { guardHash: false });
}

// ── Agent page: mode, approved harnesses, runtime ─────────────────────────────────────────────

async function dmPosture({ action, actionId, admitClicker, body, clicker, entry, meta, repaint }: SettingsClick) {
  const saved = await applyDmPostureControl({ entry, meta, clicker, admission: admitClicker, actionId, action, view: body.view });
  await repaint({ meta: saved }, { notice: "✅ Saved. Applies to the next turn." });
}

async function modeOption({ actionId, admitClicker, clicker, command, entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  if (!meta.isDM) throw new Error("Channel mode controls live under Settings → General Settings → Access. Reopen Settings.");
  let change: Loose;
  if (actionId.startsWith(CHANNEL_SETTINGS_MODE_PREFIX)) {
    change = { mode: actionId.slice(CHANNEL_SETTINGS_MODE_PREFIX.length) };
  } else {
    const key = ({ auto: "autoMode", lean: "cleanMode" } as Loose)[actionId.slice(CHANNEL_SETTINGS_OPTION_PREFIX.length)];
    if (!key || typeof command.enabled !== "boolean") throw new Error("Invalid mode option.");
    change = { [key]: command.enabled };
  }
  const saved = await changePostureFromSettings(entry, clicker, admitClicker, change.mode !== undefined ? [{ key: POSTURE_MODE, value: change.mode }]
    : Object.entries(change).map(([field, value]) => ({ key: field === "autoMode" ? POSTURE_AUTO : POSTURE_LEAN, value })));
  await updateCurrent(await settingsRootView(entry, saved, state, userIsAdmin, { notice: "Mode updated. Applies to the next turn." }));
}

async function runtimeEdit({ entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  // Compatibility with Settings views opened before the inline engine/model dropdowns shipped.
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { tab: "agent" }));
}

async function approvedHarnesses({ action, admitClicker, clicker, entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  if (!(await isAdmin(clicker))) throw new Error("Only organization admins can approve channel harnesses.");
  const value = readHarnessSelection(action, meta);
  const saved = await changePostureFromSettings(entry, clicker, admitClicker, [{ key: POLICY_APPROVED_HARNESSES, value: value == null ? "all" : value }]);
  await updateCurrent(await settingsRootView(entry, saved, { ...state, tab: "agent" }, userIsAdmin, {
    tab: "agent", notice: "Approved harnesses saved. Applies to future engine launches, including fallback.",
  }), { guardHash: false });
}

async function runtimeSelect({ action, actionId, admitClicker, clicker, entry, state, userIsAdmin, updateCurrent, ...click }: SettingsClick) {
  let { meta } = click;
  const { scope, field } = runtimeSelectTarget(actionId)!;
  const value = String(action?.selected_option?.value || SETTINGS_DEFAULT_VALUE);
  // "If it fails, also use" is a multi-select: every dispatch carries the whole list.
  const also = (action?.selected_options || []).map((entry: Loose) => String(entry?.value || "")).filter(Boolean);
  let notice;
  if (scope === "channel") {
    ({ meta, notice } = await applyChannelRuntimeSelection({ entry, meta, state, actorId: clicker, field, value, also, admission: admitClicker }));
  } else {
    notice = await applyThreadRuntimeSelection({ entry, meta, state, actorId: clicker, field, value, also, admission: admitClicker });
  }
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, { tab: "agent", notice }), { guardHash: false });
}

async function threadReset({ admitClicker, clicker, entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  await clearThreadRuntimeSelection({ entry, meta, state, actorId: clicker, admission: admitClicker });
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "agent" }, userIsAdmin, {
    tab: "agent",
    notice: "🗑️ Cleared this thread's pins. It follows the channel default again.",
  }), { guardHash: false });
}

// ── MCP page: connections and Cloud MCP ───────────────────────────────────────────────────────

// The pre-form connections editor and its clear buttons are no longer rendered; a view left
// open from before still reaches them, so they ask the same rule as the inline forms.
function assertConnectionsManager({ clicker, meta, userIsAdmin, userIsApproved }: SettingsClick) {
  assertCanManageChannelConnections(meta, { authorId: clicker, isAdminUser: userIsAdmin, isApprovedUser: userIsApproved });
}

async function connectionsEdit(click: SettingsClick) {
  assertConnectionsManager(click);
  const { client, entry, meta, requireTrigger, state } = click;
  await client.views.push({
    trigger_id: requireTrigger(),
    view: buildConnectionsEditorView(channelSettingsSnapshot(meta).connections, state, { channelName: entry.name }),
  });
}

async function clearConnection(click: SettingsClick) {
  assertConnectionsManager(click);
  const { actionId, clicker, entry, state, userIsAdmin, updateCurrent } = click;
  const patch = actionId === CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID
    ? { composioToken: "" }
    : { makeToolboxUrl: "", makeToolboxKey: "" };
  const meta = await patchAuditedChannelSettings(entry, clicker, patch);
  const connection = actionId === CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID ? "Composio token" : "Make MCP connection";
  await logEvent("channel_connection_removed", { channel: state.channelId, slug: entry.slug, connection, author: clicker });
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "mcp" }, userIsAdmin, { tab: "mcp", notice: `🗑️ Removed the channel's ${connection}.` }));
}

const engineLabelsOf = (meta: Loose) => Object.fromEntries(connectionListChoices(meta).map((choice: Loose) => [choice.id, choice.label]));

async function cloudSelect({ action, actionId, clicker, entry, meta: current, state, repaint }: SettingsClick) {
  // Admin-only: channelSettingsContext enforced it for every cg_channel_settings_cloud_ id.
  const choice = connectionListChoice(current, actionId.slice(CHANNEL_SETTINGS_CLOUD_SELECT_PREFIX.length)) || oneConnectionList();
  const field = choice.field;
  const items = await cloudManagerItems(current, choice.id);
  const picked = selected(action);
  const { added, removed } = pickerDiff(items.filter((item: Loose) => item.direct).map((item: Loose) => item.key), picked);
  let next = Array.isArray(current[field]) ? current[field] : [];
  for (const key of removed) next = listAfterToggle(next, choice, key, { activate: false });
  const selections = [];
  for (const key of added) {
    const item = items.find((row: Loose) => row.key === key);
    const selection = item?.selectable ? item.selection : null;
    if (!selection) throw new Error(`${item?.name || key} can't be enabled: ${item?.admissionReason || "it is no longer in the host catalog"}.`);
    selections.push(selection);
    next = listAfterToggle(next, choice, key, { activate: true, selection });
  }
  await assertNewConnectionSelections(choice, selections, [], { channelId: choice.engine ? current.channelId : "" });
  const meta = await patchAuditedChannelSettings(entry, clicker, { [field]: next });
  await ensureChannelFolder(entry.slug, effectiveMeta(meta));
  await logEvent("channel_cloud_mcp_updated", { channel: state.channelId, slug: entry.slug, list: choice.id, added, removed, author: clicker });
  await repaint({ meta }, { notice: `✅ ${choice.label} saved.` });
}

async function cloudManage({ client, entry, meta, requireTrigger, state }: SettingsClick) {
  const engine = oneConnectionList().id;
  const engineLabels = engineLabelsOf(meta);
  const loading = await client.views.push({
    trigger_id: requireTrigger(),
    view: buildCatalogManagerView([], state, { kind: "cloud", engines: cloudEngineChoices(meta), engineLabels, channelName: entry.name, engine, notice: "Loading the live MCP catalog…" }),
  });
  const loadingViewId = loading?.view?.id;
  if (!loadingViewId) throw new Error("Slack couldn't open the Cloud MCP manager. Reopen Settings and try again.");
  const items = await cloudManagerItems(meta, engine);
  await client.views.update({
    view_id: loadingViewId,
    view: buildCatalogManagerView(items, state, { kind: "cloud", engines: cloudEngineChoices(meta), engineLabels, channelName: entry.name, engine }),
  });
}

async function cloudCatalogPage({ actionId, command, entry, meta, state, updateCurrent }: SettingsClick) {
  const engine = (connectionListChoice(meta, command.e) || oneConnectionList()).id;
  const engineLabels = engineLabelsOf(meta);
  const page = actionId.startsWith(CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX) ? Number(command.p) || 0 : 0;
  const items = await cloudManagerItems(meta, engine);
  await updateCurrent(buildCatalogManagerView(items, state, { kind: "cloud", engines: cloudEngineChoices(meta), engineLabels, channelName: entry.name, engine, page }));
}

async function cloudToggle({ clicker, command, entry, meta: current, state, updateCurrent }: SettingsClick) {
  const choice = connectionListChoice(current, command.e) || oneConnectionList();
  const engine = choice.id;
  const field = choice.field;
  const key = String(command.k || "");
  const activate = Boolean(command.a);
  let selection = null;
  if (activate) {
    // What selecting stores is re-read from the live catalog now, never from the button.
    const row = (await cloudManagerItems(current, engine)).find((item: Loose) => item.key === key);
    selection = row?.selectable ? row.selection : null;
    if (!selection) throw new Error(`That MCP capability can't be selected${row?.admissionReason ? `: it ${row.admissionReason}` : ""}. Refresh the catalog or repair its host definition.`);
    await assertNewConnectionSelections(choice, [selection], [], { channelId: choice.engine ? current.channelId : "" });
  }
  const meta = await patchAuditedChannelSettings(entry, clicker, (stored: Loose) => {
    return { [field]: listAfterToggle(stored[field], choice, key, { activate, selection }) };
  });
  const items = await cloudManagerItems(meta, engine);
  const name = items.find((item: Loose) => item.key === key)?.name || key;
  await updateCurrent(buildCatalogManagerView(items, state, {
    kind: "cloud", engines: cloudEngineChoices(meta), engineLabels: engineLabelsOf(meta), channelName: entry.name, engine, page: state.page,
    notice: `${activate ? "✅ Activated" : "🗑️ Deactivated"} *${name}* in ${choice.label}.`,
  }));
}

// ── Skills page ───────────────────────────────────────────────────────────────────────────────

async function skillsSelect({ action, clicker, entry, meta: current, state, userIsAdmin, repaint }: SettingsClick) {
  const picked = selected(action);
  const detached = (await detachDmTemplateForSkills(entry, clicker, "slack-settings")) || current;
  const { added, removed } = await applyChannelSkillSelection(entry.slug, detached, picked, { userId: clicker, userIsAdmin });
  const meta = await getChannelMeta(entry.slug);
  await ensureChannelFolder(entry.slug, effectiveMeta(meta));
  if (added.length) await logEvent("skill_granted", { channel: state.channelId, slug: entry.slug, skills: added, author: clicker });
  if (removed.length) await logEvent("skill_revoked", { channel: state.channelId, slug: entry.slug, skills: removed, author: clicker });
  await repaint({ meta }, { notice: [added.length ? `✅ Added ${added.map(inlineMcpName).join(", ")}` : "", removed.length ? `🗑️ Removed ${removed.map(inlineMcpName).join(", ")}` : ""].filter(Boolean).join(" · ") || "No change." });
}

async function mySkillsSelect({ action, clicker, userIsAdmin, repaint }: SettingsClick) {
  const picked = selected(action);
  const picker = await mySkillPicker(clicker, userIsAdmin);
  // Grants this select does not show stay as they are: a lapsed department grant (it loads again
  // if a department offers the skill again) and a skill a department makes always active.
  const untouched = new Set([...(picker.lapsed || []), ...(picker.departmentActive || []).map((grant: Loose) => grant.key)].map((slug: string) => slug.toLowerCase()));
  const mine = sanitizeSkillGrantNames((await getUser(clicker))?.skills || []).filter((slug: string) => !untouched.has(slug.toLowerCase()));
  const { added, removed } = pickerDiff(mine, picked);
  const allowed = new Set(picker.options.map((option: Loose) => option.key.toLowerCase()));
  const refused = added.find((slug: string) => !allowed.has(slug.toLowerCase()));
  if (refused) throw new Error(`${refused} is not available to you.`);
  if (added.length) await grantSkillsToUser(clicker, added, { throughDepartment: addedThroughDepartment(picker, added) });
  if (removed.length) await revokeSkillsFromUser(clicker, removed);
  await logEvent("user_skills_updated", { user: clicker, added, removed });
  await repaint({}, { notice: "✅ Your skills are saved. They apply to the next run you start." });
}

async function skillManager({ actionId, client, clicker, command, entry, meta, requireTrigger, state, userIsAdmin, updateCurrent }: SettingsClick) {
  const page = actionId.startsWith(CHANNEL_SETTINGS_SKILL_PAGE_PREFIX) ? Number(command.p) || 0 : 0;
  const items = skillManagerItems(meta, { userId: clicker, userIsAdmin });
  const view = buildCatalogManagerView(items, state, { kind: "skills", channelName: entry.name, page });
  if (actionId === CHANNEL_SETTINGS_SKILLS_MANAGE_ACTION_ID) await client.views.push({ trigger_id: requireTrigger(), view });
  else await updateCurrent(view);
}

async function skillToggle({ clicker, command, entry, meta: current, state, userIsAdmin, updateCurrent }: SettingsClick) {
  const key = String(command.k || "");
  const activate = Boolean(command.a);
  const detached = (await detachDmTemplateForSkills(entry, clicker, "slack-settings")) || current;
  if (activate) {
    const skill = listSkills({ viewer: userIsAdmin ? "*" : clicker }).find((item: Loose) => item.slug.toLowerCase() === key.toLowerCase());
    const active = new Set(channelSkillGrants(detached).map((item: string) => item.toLowerCase()));
    if (!skill || skill.visibility === "personal" || !canSeeSkill(skill, { userId: clicker, isAdmin: userIsAdmin, active: active.has(skill.slug.toLowerCase()) })) {
      throw new Error("That skill is no longer available to this channel.");
    }
    await grantSkillsToChannel(entry.slug, [skill.slug]);
  } else {
    await revokeSkillsFromChannel(entry.slug, [key], { deactivate: true });
  }
  const meta = await getChannelMeta(entry.slug);
  await ensureChannelFolder(entry.slug, effectiveMeta(meta));
  await logEvent(activate ? "skill_granted" : "skill_revoked", { channel: state.channelId, slug: entry.slug, skills: [key], author: clicker });
  const items = skillManagerItems(meta, { userId: clicker, userIsAdmin });
  await updateCurrent(buildCatalogManagerView(items, state, {
    kind: "skills", channelName: entry.name, page: state.page,
    notice: `${activate ? "✅ Activated" : "🗑️ Deactivated"} *${key}*.`,
  }));
}

// One template picked in place, exactly like the runtime dropdowns: no second modal, and the
// pick is saved before the page repaints. The value is read only from the select that
// dispatched; everything else in the record is left alone.
async function templateSelect({ action, clicker, entry, state, userIsAdmin, updateCurrent }: SettingsClick) {
  const picked = String(action?.selected_option?.value || SETTINGS_NONE_VALUE);
  const assigned = await assignTemplateToChannel(entry.slug, picked === SETTINGS_NONE_VALUE ? "" : picked);
  if (!assigned) throw new Error("That skill template is no longer available.");
  const meta = await getChannelMeta(entry.slug);
  await ensureChannelFolder(entry.slug, effectiveMeta(meta));
  await logEvent("skill_template_assigned", { channel: state.channelId, slug: entry.slug, template: assigned.template?.slug || "none", author: clicker });
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "skills" }, userIsAdmin, {
    tab: "skills",
    notice: assigned.template
      ? `✅ This channel now follows the *${assigned.template.name}* skill template.`
      : "✅ The channel no longer follows a skill template.",
  }), { guardHash: false });
}

async function templateEdit({ entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  // Compatibility with a Settings view opened before the template dropdown moved onto the
  // page: repaint it, and the control is simply there.
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "skills" }, userIsAdmin, { tab: "skills" }));
}

// ── Schedules and Variables pages ─────────────────────────────────────────────────────────────

async function automation({ actionId, clicker, command, entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  const notice = await applyAutomationAction({ channelId: state.channelId, slug: entry.slug, actorId: clicker, actionId, command });
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "schedules" }, userIsAdmin, { tab: "schedules", notice }), { guardHash: false });
}

async function secretsManage({ entry, meta, state, userIsAdmin, updateCurrent }: SettingsClick) {
  // Compatibility with Settings views opened before the inline Secrets controls shipped.
  await updateCurrent(await settingsRootView(entry, meta, { ...state, tab: "variables" }, userIsAdmin));
}

// ── The table ─────────────────────────────────────────────────────────────────────────────────

/** Every Settings control, in the order a click is matched (first match wins). */
export const SETTINGS_ACTION_ROUTES: readonly SettingsActionRoute[] = Object.freeze([
  { branch: "composioInventory", kind: "own", match: is(COMPOSIO_INVENTORY_ACTION_ID), run: (args) => handleComposioSettingsAction(args) },
  { branch: "vpn", kind: "own", match: is(CHANNEL_SETTINGS_VPN_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_VPN_REFRESH_ACTION_ID), run: (args) => handleChannelVpnSettingsAction(args) },
  { branch: "customMcp", kind: "own", match: is(CHANNEL_SETTINGS_CUSTOM_MCP_ADD_ACTION_ID, CHANNEL_SETTINGS_CUSTOM_MCP_REMOVE_ACTION_ID), run: (args) => handleCustomMcpSettingsAction(args) },
  // A shared message's ⚙️ button (any matching id whose value asks to open).
  { branch: "open", kind: "menu", match: (_id, command) => command.o === "open",
    run: ({ body, client }, command, deps) => deps.openMenuControl({ body, command: command as MenuCommand, client, kind: "settings" }) },
  // The page dropdown, and the per-page buttons of views opened before it.
  { branch: "tab", kind: "page", match: (_id, command) => command.o === "tab", run: changeTab },
  // ── Redesigned pages (2026-10) ──
  { branch: "formOpen", kind: "page", match: is(CHANNEL_SETTINGS_FORM_OPEN_ACTION_ID), run: openForm },
  { branch: "formCancel", kind: "page", match: is(CHANNEL_SETTINGS_FORM_CANCEL_ACTION_ID, CHANNEL_SETTINGS_CONFIRM_CANCEL_ACTION_ID), run: cancelForm },
  { branch: "formRemove", kind: "page", match: is(CHANNEL_SETTINGS_FORM_REMOVE_ACTION_ID), run: removeForm },
  { branch: "variableMenu", kind: "page", match: is(CHANNEL_SETTINGS_VAR_MENU_ACTION_ID), run: variableMenu },
  { branch: "confirm", kind: "page", match: is(CHANNEL_SETTINGS_CONFIRM_ACTION_ID), run: confirm },
  { branch: "apiTokenRevoke", kind: "page", match: is(CHANNEL_SETTINGS_API_TOKEN_REVOKE_ACTION_ID), run: revokeApiToken },
  { branch: "scheduleMenu", kind: "page", match: is(CHANNEL_SETTINGS_SCHEDULE_MENU_ACTION_ID), run: scheduleMenu },
  { branch: "memberClear", kind: "page", match: is(CHANNEL_SETTINGS_MEMBER_CLEAR_ACTION_ID), run: clearMemberFocus },
  { branch: "memberFind", kind: "page", match: is(CHANNEL_SETTINGS_MEMBER_FIND_ACTION_ID), run: findMember },
  { branch: "member", kind: "page", match: is(CHANNEL_SETTINGS_MEMBER_ACTION_ID), run: memberRow },
  { branch: "cloudSelect", kind: "page", match: startsWith(CHANNEL_SETTINGS_CLOUD_SELECT_PREFIX), run: cloudSelect },
  { branch: "skillsSelect", kind: "page", match: is(CHANNEL_SETTINGS_SKILLS_SELECT_ACTION_ID), run: skillsSelect },
  { branch: "mySkillsSelect", kind: "page", match: is(CHANNEL_SETTINGS_MY_SKILLS_SELECT_ACTION_ID), run: mySkillsSelect },
  { branch: "dmPosture", kind: "page", match: is(CHANNEL_SETTINGS_DM_MODE_ACTION_ID, CHANNEL_SETTINGS_DM_FLAGS_ACTION_ID), run: dmPosture },
  { branch: "accessEdit", kind: "page", match: is(ACCESS_EDIT_ACTION_ID), run: accessEdit },
  { branch: "accessField", kind: "page", match: (actionId) => Boolean(accessFieldTarget(actionId)), run: accessField },
  { branch: "modeOption", kind: "page", match: startsWith(CHANNEL_SETTINGS_MODE_PREFIX, CHANNEL_SETTINGS_OPTION_PREFIX), run: modeOption },
  { branch: "runtimeEdit", kind: "page", match: is(CHANNEL_SETTINGS_RUNTIME_EDIT_ACTION_ID), run: runtimeEdit },
  { branch: "harnesses", kind: "page", match: is(CHANNEL_SETTINGS_HARNESSES_ACTION_ID), run: approvedHarnesses },
  { branch: "runtimeSelect", kind: "page", match: (actionId) => Boolean(runtimeSelectTarget(actionId)), run: runtimeSelect },
  { branch: "threadReset", kind: "page", match: is(CHANNEL_SETTINGS_THREAD_RESET_ACTION_ID), run: threadReset },
  { branch: "connectionsEdit", kind: "page", match: is(CHANNEL_SETTINGS_CONNECTIONS_EDIT_ACTION_ID), run: connectionsEdit },
  { branch: "clearConnection", kind: "page", match: is(CHANNEL_SETTINGS_CLEAR_COMPOSIO_ACTION_ID, CHANNEL_SETTINGS_CLEAR_MAKE_ACTION_ID), run: clearConnection },
  { branch: "cloudManage", kind: "page", match: is(CHANNEL_SETTINGS_CLOUD_MANAGE_ACTION_ID), run: cloudManage },
  { branch: "cloudCatalogPage", kind: "page", match: startsWith(CHANNEL_SETTINGS_CLOUD_ENGINE_PREFIX, CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX), run: cloudCatalogPage },
  { branch: "cloudToggle", kind: "page", match: startsWith(CHANNEL_SETTINGS_CLOUD_TOGGLE_PREFIX), run: cloudToggle },
  { branch: "skillManager", kind: "page", match: (actionId) => actionId === CHANNEL_SETTINGS_SKILLS_MANAGE_ACTION_ID || actionId.startsWith(CHANNEL_SETTINGS_SKILL_PAGE_PREFIX), run: skillManager },
  { branch: "skillToggle", kind: "page", match: startsWith(CHANNEL_SETTINGS_SKILL_TOGGLE_PREFIX), run: skillToggle },
  { branch: "templateSelect", kind: "page", match: is(CHANNEL_SETTINGS_TEMPLATE_SELECT_ACTION_ID), run: templateSelect },
  { branch: "templateEdit", kind: "page", match: is(CHANNEL_SETTINGS_TEMPLATE_EDIT_ACTION_ID), run: templateEdit },
  { branch: "automation", kind: "page", match: is(CHANNEL_SETTINGS_AUTOMATION_TOGGLE_ACTION_ID, CHANNEL_SETTINGS_AUTOMATION_DELETE_ACTION_ID), run: automation },
  { branch: "secretsManage", kind: "page", match: is(CHANNEL_SETTINGS_SECRETS_MANAGE_ACTION_ID), run: secretsManage },
] satisfies SettingsActionRoute[]);

/** The route a control reaches, or undefined when the click is answered "expired". */
export function settingsActionRoute(actionId: string, command: Loose = {}): SettingsActionRoute | undefined {
  return SETTINGS_ACTION_ROUTES.find((route) => route.match(actionId, command));
}

/** The branch name a control reaches ("expired" when none): what the route table test reads. */
export function settingsActionBranch(actionId: string, command: Loose = {}): string {
  return settingsActionRoute(actionId, command)?.branch || "expired";
}

// The editor views (Cloud MCP and skill catalog managers) carry their own metadata.
const EDITOR_PREFIXES = [
  CHANNEL_SETTINGS_CLOUD_ENGINE_PREFIX, CHANNEL_SETTINGS_CLOUD_TOGGLE_PREFIX, CHANNEL_SETTINGS_CLOUD_PAGE_PREFIX,
  CHANNEL_SETTINGS_SKILL_TOGGLE_PREFIX, CHANNEL_SETTINGS_SKILL_PAGE_PREFIX,
];

/** The dispatcher: the shared preamble a route's kind asks for, then the route, then one error answer. */
export async function handleChannelSettingsAction(args: SlackHandlerArgs, deps: SettingsActionDeps) {
  const { ack, body, client } = args;
  const action = args.action || {};
  const actionId = String(action?.action_id || "");
  const command = settingsCommand(action);
  const route = settingsActionRoute(actionId, command);
  if (route?.kind === "own") {
    await route.run(args);
    return;
  }
  await ack();
  const clicker = body?.user?.id;
  try {
    if (route?.kind === "menu") {
      await route.run(args, command, deps);
      return;
    }
    const state: SettingsState = EDITOR_PREFIXES.some((prefix) => actionId.startsWith(prefix))
      ? parseEditorMetadata(body?.view?.private_metadata)
      : parseSettingsMetadata(body?.view?.private_metadata);
    if (!clicker || state.ownerId !== clicker) throw new Error("This channel settings view isn't yours. Open your own from a recent reply.");
    const { entry, meta, userIsAdmin, userIsApproved } = await channelSettingsContext(client, {
      channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true,
      cloudMcp: actionId.startsWith("cg_channel_settings_cloud_"),
    });
    // The same check for a write the settings layer makes, right before it stores: a clicker
    // who left the conversation while the click was being handled changes nothing.
    const admitClicker = settingsClickAdmission(async () => {
      await channelSettingsContext(client, { channelId: state.channelId, userId: clicker, expectedSlug: state.slug, verifyMembership: true });
    });
    // The hash guards against replacing a view the user has already moved past. The runtime
    // dropdowns opt out: picking engine then model in quick succession makes the second click
    // carry the hash from before the first repaint, and each repaint is rebuilt from the store
    // anyway — so honoring the hash there turns an ordinary second pick into an error card.
    const updateCurrent: SettingsClick["updateCurrent"] = (view, { guardHash = true } = {}) => client.views.update({
      view_id: body.view.id,
      ...(guardHash && body.view.hash ? { hash: body.view.hash } : {}),
      view,
    });
    const requireTrigger = () => {
      if (!body?.trigger_id) throw new Error("Slack didn't provide a trigger for this editor. Reopen Settings and try again.");
      return body.trigger_id as string;
    };
    const repaint: SettingsClick["repaint"] = async (next = {}, { notice = "" } = {}) => {
      const nextState = { ...state, ...next.state };
      const updated = await updateCurrent(await settingsRootView(entry, next.meta || meta, nextState, userIsAdmin, { notice }), { guardHash: false });
      await hydrateComposioSettings(client, updated?.view, nextState);
      return updated;
    };
    if (!route) throw new Error(EXPIRED_CONTROL);
    await route.run({
      action, body, client, command, actionId, clicker, state, entry, meta, userIsAdmin, userIsApproved, admitClicker,
      ctx: { entry, meta, clicker, userIsAdmin, userIsApproved }, updateCurrent, requireTrigger, repaint,
    });
  } catch (e) {
    // A Slack API refusal names the offending block in response_metadata.messages; carry it
    // into the log and the notice, or "invalid_arguments" alone is undiagnosable from chat.
    const detail = slackErrorText(e);
    console.warn(`[slack] channel settings error: ${detail}`);
    if (body?.view?.id) {
      await client.views.update({
        view_id: body.view.id,
        ...(body.view.hash ? { hash: body.view.hash } : {}),
        view: buildChannelSettingsErrorView(detail),
      }).catch(() => {});
    } else if (!(e as Loose)?.shownInView && (body?.channel?.id || command?.c) && clicker) {
      // A Settings window that opened already shows this refusal (app.js openChannelSettings);
      // only a click that never got a window is answered privately in the thread.
      const words = (e as Loose)?.data?.error === "expired_trigger_id"
        ? "Slack took too long to open Settings. Click Settings again." : detail;
      await client.chat.postEphemeral(fileButtonNoticePayload(body, command, clicker, words)).catch(() => {});
    }
  }
}

/** Registers the Settings controls' one listener, where app.js connectAndWire registered it inline. */
export function register(app: App, deps: SettingsActionDeps) {
  app.action(CHANNEL_SETTINGS_ACTION_PATTERN, (args) => handleChannelSettingsAction(args as unknown as SlackHandlerArgs, deps));
}
