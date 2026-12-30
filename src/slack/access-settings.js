// Channel access editor. Personal admin status and gateway-wide settings are never writable here.
// The rules are the settings layer's (src/gateway/settings/posture.ts and access.ts): who may
// change each setting, the one mode function, the member form and the manager check. This file
// keeps what is Slack's own: the controls' ids and payloads, and Slack's user-id shape.
import { isAuthorized, channelMode, modeSettingsPatch } from "../gateway/modes.js";
import { channelAccessOf, manageAccessOf } from "../config/channel-settings.ts";
import { SETTINGS } from "../gateway/settings/registry.ts";
import { POSTURE_AUTO, POSTURE_LEAN, POSTURE_MODE, POSTURE_NETWORK, POSTURE_SKILL_SWAP } from "../gateway/settings/posture.ts";
import { ACCESS_EXCLUDED, ACCESS_MANAGERS, ACCESS_MANAGE_POLICY, ACCESS_NAMED_USERS, ACCESS_WHO, assertAccessManager, memberAccessLists } from "../gateway/settings/access.ts";

export { assertAccessManager };

// Retained only for a Settings view opened before the access controls moved onto the page itself:
// the button repaints instead of pushing an editor, and a form left open answers with where its
// controls went. Nothing builds either of them any more.
export const ACCESS_EDIT_ACTION_ID = "cg_channel_settings_access_edit";
export const ACCESS_CALLBACK_ID = "cg_channel_settings_access_form";
// Every access control now lives on General Settings and saves on its own, so each one needs an
// action id the settings handler can route (CHANNEL_SETTINGS_ACTION_PATTERN matches the prefix).
export const ACCESS_FIELD_PREFIX = "cg_channel_settings_access_field_";
const selects = {
  mode: [["Read-only", "read"], ["Worker", "worker"], ["Admin (full access)", "admin"]],
  access: [["Approved members", "approved"], ["Admins only", "admins"], ["Locked — named members only", "none"]],
  manageAccess: [["Org admins only", "admins"], ["Approved channel members", "members"], ["Named managers", "custom"]],
};
const labels = { mode: "Mode", access: "Who can use it here", manageAccess: "Who can manage this channel" };
const flags = [["Auto — automatically approve tool requests", "autoMode"], ["Clean — bare model without skills or connectors", "cleanMode"], ["Network — tell the engine network use is allowed", "allowNetwork"], ["Skill model swap — a skill's preferred engine/model may take over the turn", "skillRuntimeSwap"]];
const userLists = [["allowedUsers", "Named members — approved users who can use it whatever the setting above"], ["managers", "Named managers (when selected above)"]];

// The catalogs the Settings page renders its rows from. Exported rather than duplicated there so
// the options a user is offered and the values accessSettingsPatch accepts can never drift.
export const ACCESS_SELECTS = Object.freeze(Object.fromEntries(
  Object.entries(selects).map(([field, choices]) => [field, Object.freeze(choices.map(([label, value]) => Object.freeze({ label, value })))]),
));
export const ACCESS_FLAGS = Object.freeze(flags.map(([label, key]) => Object.freeze({ label, key })));
export const ACCESS_USER_LISTS = Object.freeze(userLists.map(([field, label]) => Object.freeze({ field, label })));
export const ACCESS_LABELS = Object.freeze({ ...labels });
export const ACCESS_FIELDS = Object.freeze([...Object.keys(selects), "flags", ...userLists.map(([field]) => field)]);

// Which access control dispatched, or "" for anything else on the page.
export function accessFieldTarget(actionId) {
  const id = String(actionId || "");
  if (!id.startsWith(ACCESS_FIELD_PREFIX)) return "";
  const field = id.slice(ACCESS_FIELD_PREFIX.length);
  return ACCESS_FIELDS.includes(field) ? field : "";
}

// One control's payload as the form fragment accessSettingsPatch validates. Only the field that
// dispatched is read: the rest of the form comes from the stored record, so a control repainted
// from a stale view cannot resubmit its own stale neighbours. The checkbox group reports its WHOLE
// selection, which is what makes an unchecked box a false rather than a missing key.
export function readAccessFieldValue(field, action = {}) {
  if (Object.hasOwn(selects, field)) {
    const value = action?.selected_option?.value;
    if (!selects[field].some(([, choice]) => choice === value)) throw new Error(`Invalid ${labels[field]}.`);
    return { [field]: value };
  }
  if (field === "flags") {
    const chosen = action?.selected_options;
    if (!Array.isArray(chosen)) throw new Error("Access option is incomplete. Reopen Settings and try again.");
    if (chosen.some((entry) => !flags.some(([, key]) => key === entry.value))) throw new Error("Unknown access option.");
    return Object.fromEntries(flags.map(([, key]) => [key, chosen.some((entry) => entry.value === key)]));
  }
  if (userLists.some(([name]) => name === field)) {
    const selected = action?.selected_users;
    if (!Array.isArray(selected)) throw new Error("Access option is incomplete. Reopen Settings and try again.");
    return { [field]: selected };
  }
  throw new Error("Unknown access control.");
}

// The whole form one dispatched control saves: its own value over the stored snapshot. Picking
// Read-only never asks for Auto, so the snapshot's Auto is dropped rather than left for
// modeSettingsPatch to judge against a record that may have changed since this one was read.
// `offered`: the option checkboxes the clicked view showed (the ones the settings layer accepts a
// change of from this person); a switch it did not show keeps its stored value. Null: every box.
export function accessFieldForm(meta, field, action, { offered = null } = {}) {
  const stored = accessSettingsSnapshot(meta);
  const read = readAccessFieldValue(field, action);
  if (field === "flags" && Array.isArray(offered)) for (const [, key] of flags) if (!offered.includes(key)) read[key] = stored[key];
  const form = { ...stored, ...read };
  if (field === "mode" && form.mode === "read") form.autoMode = false;
  return form;
}

export function accessSettingsSnapshot(meta = {}) {
  return {
    mode: channelMode(meta),
    autoMode: Boolean(meta.autoMode), cleanMode: Boolean(meta.cleanMode), allowNetwork: Boolean(meta.allowNetwork),
    skillRuntimeSwap: Boolean(meta.skillRuntimeSwap),
    access: channelAccessOf(meta), manageAccess: manageAccessOf(meta),
    allowedUsers: meta.allowedUsers || [], managers: meta.managers || [],
    excludedUsers: meta.excludedUsers || [],
  };
}

// One member row on Settings → Access: tick or untick Use / Manage for ONE person, returning the
// access form the save path validates (the lists are the settings layer's memberAccessLists).
// `who` is the member's { isAdminUser, isApprovedUser } from the user store.
export function memberAccessForm(meta = {}, userId, ticks = {}, who = {}) {
  return { ...accessSettingsSnapshot(meta), ...memberAccessLists(meta, userId, ticks, who) };
}

// Can this member use the agent here, by the same rule a run is authorized with?
export function memberCanUse(meta = {}, userId, who = {}) {
  return isAuthorized(meta, userId, false, who);
}

// Who stays named when the use policy is narrowed is the audited write's rule, the same on every
// chat system and the dashboard: config/named-members.ts narrowedNamedMembers.

// The form's fields as the settings they are, in the order a save submits them.
const FORM_SETTINGS = [["mode", POSTURE_MODE], ["autoMode", POSTURE_AUTO], ["cleanMode", POSTURE_LEAN], ["allowNetwork", POSTURE_NETWORK], ["skillRuntimeSwap", POSTURE_SKILL_SWAP],
  ["access", ACCESS_WHO], ["manageAccess", ACCESS_MANAGE_POLICY], ["managers", ACCESS_MANAGERS], ["allowedUsers", ACCESS_NAMED_USERS], ["excludedUsers", ACCESS_EXCLUDED]];

/** The whole form as settings-layer changes (src/gateway/settings/service.ts changeSettings). */
export function accessFormChanges(form) {
  return FORM_SETTINGS.map(([field, key]) => ({ key, value: Array.isArray(form[field]) ? [...new Set(form[field])] : form[field] }));
}

const ADMIN_ONLY = { [POSTURE_MODE]: "Only administrators can enable Admin mode." };
const POSTURE_ADMIN_ONLY = "Only organization admins change this channel's mode, Auto, Clean and Internet.";

// What a save of this form would store, checked the way the layer checks it, for a preview and
// for the early answer of the Settings page. The values are validated in Slack's own shape; who
// may change each setting is its definition's rule; the patch is the layer's one mode function.
export function accessSettingsPatch(meta, form, actor) {
  assertAccessManager(meta, actor);
  for (const [key, choices] of Object.entries(selects)) {
    if (!choices.some(([, value]) => form[key] === value)) throw new Error(`Invalid ${labels[key]}.`);
  }
  for (const [, key] of flags) if (typeof form[key] !== "boolean") throw new Error("Invalid access option.");
  for (const key of ["allowedUsers", "managers", "excludedUsers"]) {
    if (!Array.isArray(form[key]) || form[key].length > 100 || form[key].some((id) => typeof id !== "string" || !/^[UW][A-Z0-9]+$/.test(id))) {
      throw new Error("Choose up to 100 valid users per list.");
    }
  }
  // The one mode function every door uses; who may enter Admin mode is judged below, by its definition.
  const posture = modeSettingsPatch(meta, { mode: form.mode, autoMode: form.autoMode, cleanMode: form.cleanMode }, { canEnableAdmin: true });
  const snapshot = accessSettingsSnapshot(meta);
  const after = { ...meta, ...posture, allowNetwork: form.allowNetwork, skillRuntimeSwap: form.skillRuntimeSwap };
  for (const [key, field, from, to] of [[POSTURE_MODE, "mode", snapshot.mode, channelMode(after)], ...[[POSTURE_AUTO, "autoMode"], [POSTURE_LEAN, "cleanMode"], [POSTURE_NETWORK, "allowNetwork"], [POSTURE_SKILL_SWAP, "skillRuntimeSwap"]]
    .map(([setting, flag]) => [setting, flag, snapshot[flag], Boolean(after[flag])])]) {
    if (from === to) continue;
    const rule = SETTINGS.get(key).authority("channel", { from, to });
    if (actor.isAdminUser === true) continue;
    if (rule === "admin") throw new Error(ADMIN_ONLY[key] || (meta.isDM ? "Only organization admins can change that." : POSTURE_ADMIN_ONLY));
    if (rule === "owner-or-admin" && !meta.isDM) throw new Error(POSTURE_ADMIN_ONLY);
  }
  return {
    ...posture,
    allowNetwork: Boolean(after.allowNetwork), skillRuntimeSwap: Boolean(after.skillRuntimeSwap), access: form.access, manageAccess: form.manageAccess,
    allowedUsers: [...new Set(form.allowedUsers)], managers: [...new Set(form.managers)],
    excludedUsers: [...new Set(form.excludedUsers)],
  };
}
