// Channel access editor. Personal admin status and gateway-wide settings are never writable here.
import { canManage, isAuthorized, modeSettingsPatch, channelMode } from "../gateway/modes.js";
import { channelAccessOf, manageAccessOf } from "../config/channel-settings.ts";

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
const flags = [["Auto — automatically approve tool requests", "autoMode"], ["Lean — bare model without skills or connectors", "cleanMode"], ["Network — tell the engine network use is allowed", "allowNetwork"], ["Skill model swap — a skill's preferred engine/model may take over the turn", "skillRuntimeSwap"]];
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
export function accessFieldForm(meta, field, action) {
  const form = { ...accessSettingsSnapshot(meta), ...readAccessFieldValue(field, action) };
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
// access form the save path validates. "Use" is the effective answer to "can this person talk to
// the agent here": ticking removes an exclusion and, when the channel's policy would not already
// admit them, names them on the channel's members list; unticking removes them from it and, when
// the policy would still admit them (an approved member of an "approved" channel), records an
// exclusion. Admins are never excluded. Only an admin or approved user can be ticked: no list
// admits anyone else, and making a person a user is an organization admin's decision. "Manage" is
// the named-managers list. `who` is the member's { isAdminUser, isApprovedUser } from the user store.
export function memberAccessForm(meta = {}, userId, { use, manage } = {}, who = {}) {
  const form = accessSettingsSnapshot(meta);
  const without = (list) => list.filter((id) => id !== userId);
  if (typeof use === "boolean") {
    form.allowedUsers = without(form.allowedUsers);
    form.excludedUsers = without(form.excludedUsers);
    const policyAdmits = isAuthorized({ ...meta, allowedUsers: [], excludedUsers: [] }, userId, false, who);
    if (use && !who.isAdminUser && !who.isApprovedUser) {
      throw new Error("This person is not a ChannelGate user yet, so no channel setting can let them in. An organization admin approves users (admin dashboard → Users, or the approval card posted when they write to the agent).");
    }
    if (use && !policyAdmits) form.allowedUsers.push(userId);
    if (!use && policyAdmits && !who.isAdminUser) form.excludedUsers.push(userId);
  }
  if (typeof manage === "boolean") {
    form.managers = without(form.managers);
    if (manage) form.managers.push(userId);
  }
  return form;
}

// Can this member use the agent here, by the same rule a run is authorized with?
export function memberCanUse(meta = {}, userId, who = {}) {
  return isAuthorized(meta, userId, false, who);
}

// Narrowing the use policy must actually narrow it. Under the "approved" policy every approved
// member of the channel is seeded into `allowedUsers` (message-pipeline.js syncAllowedFromMembers)
// so the Access page can show them; `isAuthorized` honours that list before the policy, so a later
// switch to "admins" or "none" would leave every seeded member admitted. When a save moves the
// policy from "approved" to a narrower one, drop the approved NON-admin users (the seed) from the
// list and keep the admins: under "admins" their role admits them anyway, and under "none" (where
// even admins must be named) the admin who locks the channel must not lock themselves out of its
// Slack controls. Un-approved ids are left as they are: the list admits none of them. Returns null when nothing is to be dropped.
// `users` is the user store map (read before the metadata transaction; approval does not change
// inside it).
export function restrictedAccessAllowedUsers(current = {}, patch = {}, users = {}) {
  const before = channelAccessOf(current);
  const after = patch.access || before;
  if (before !== "approved" || !["admins", "none"].includes(after)) return null;
  const list = Array.isArray(patch.allowedUsers) ? patch.allowedUsers : Array.isArray(current.allowedUsers) ? current.allowedUsers : [];
  const seededMember = (id) => Boolean(users?.[id]?.approved) && !users?.[id]?.isAdmin;
  const kept = list.filter((id) => !seededMember(id));
  if (kept.length === list.length) return null;
  return { allowedUsers: kept, dropped: list.length - kept.length };
}

export function assertAccessManager(meta, actor) {
  if (meta.isDM || !isAuthorized(meta, actor.authorId, false, actor) || !canManage(meta, actor)) {
    throw new Error("Only admins and current channel managers can change access settings.");
  }
}

// Validate both UI values and the latest policy inside the metadata transaction. A stale editor
// cannot restore its own revoked management grant or overwrite unrelated channel settings.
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
  // Admin mode is the posture every approval card relies on (permission prompts off for admin
  // authors), so only an organization admin may switch a channel INTO it — the same rule `/mode
  // admin` and the `set_channel_admin_mode` tool enforce. A manager may still leave it, and may
  // change Auto/Lean in a channel that is already in Admin mode: keeping the current mode is not
  // enabling it.
  const canEnableAdmin = actor.isAdminUser === true || channelMode(meta) === "admin";
  const patch = {
    ...modeSettingsPatch(meta, { mode: form.mode, autoMode: form.autoMode, cleanMode: form.cleanMode }, { canEnableAdmin }),
    allowNetwork: form.allowNetwork, skillRuntimeSwap: form.skillRuntimeSwap, access: form.access, manageAccess: form.manageAccess,
    allowedUsers: [...new Set(form.allowedUsers)], managers: [...new Set(form.managers)],
    excludedUsers: [...new Set(form.excludedUsers)],
  };
  return patch;
}
