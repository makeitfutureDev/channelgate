// A person's OWN settings, independent of any chat surface: the masked snapshot the browser
// Settings page renders and the closed set of changes it may make. Every write targets the
// authenticated owner only and goes through the same stores as Slack Settings → You, so
// validation, audit lines and live-relay revocation cannot differ between surfaces. The
// preferences, voice preferences and the Composio account are the settings layer's
// (src/gateway/settings/personal.ts): this page is its "activity" door. Secret
// values are write-only: the snapshot carries configured/last4 facts and never a value.
import { getComposioMode, getEmailAccountsEnabled, getFollowupDigestHours, getFollowupRemindersEnabled, getFollowupTimeZone, userNudgesEnabled } from "../config/settings.js";
import { getUser } from "../config/store.js";
import { userFollowupDigestsEnabled, userReplyMentionsEnabled, userVoiceAutoStartEnabled, userVoicePreferences, VOICE_STYLES, VOICE_PATIENCE, VOICE_LANGUAGE_MAX, VOICE_INSTRUCTIONS_MAX, VOICE_TASK_SPEED_CHOICES, VOICE_PHRASES_MAX } from "../config/user-preferences.js";
import { voiceMinutesView, voiceProviderState } from "../config/settings.js";
import { MIN_MASKABLE_LENGTH, assertValidEnvName, assertValidEnvValue } from "../config/channel-env.js";
import { listUserEnv, patchUserEnv } from "../config/scoped-env.js";
import { changePersonalSettings, personalDoor } from "./personal-settings.ts";
import { COMPOSIO_SDK_REFUSAL } from "./settings/personal.ts";
import { describeSettings } from "./settings/service.ts";
import { CUSTOM_MCP_LIMIT } from "./custom-mcps.js";
import { listUserCustomMcps, removeUserCustomMcp, saveUserCustomMcp } from "./custom-mcp-store.js";
import { listUserEmailAccounts, removeUserEmailAccount, saveUserEmailAccount } from "./email-account-store.js";
import { canSeeSkill, grantSkillsToUser, revokeSkillsFromUser } from "./skills/authoring.js";
import { isForeignPersonalSkill, lapsedDepartmentGrants, sanitizeSkillGrantNames } from "./access-grants.js";
import { departmentSkillsOf } from "./departments.ts";
import { getSkill, listSkills } from "./skills/catalog.js";
import { MAX_KEYS_PER_USER, addSshKey, exportHostAuthorizedKeys, listSshKeys, removeSshKey } from "./ssh-access.js";
import { logEvent } from "../util/logger.js";
import { DEFAULT_MUTE_PHRASES, DEFAULT_UNMUTE_PHRASES } from "./voice/mute-words.ts";
import { unmuteListenerAvailable } from "./voice/unmute-listener.ts";
import { voiceAutoStartReach } from "../platforms/voice-auto-start.ts";

export class UserSettingsError extends Error {
  constructor(message, { status = 400, field = "" } = {}) {
    super(String(message || "That change couldn't be saved.").slice(0, 240));
    this.status = status;
    this.field = field;
  }
}

const masked = (value) => {
  const text = typeof value === "string" ? value : "";
  return { configured: Boolean(text), last4: text.length >= MIN_MASKABLE_LENGTH ? text.slice(-4) : "" };
};
// The providers a person may pick on their Activity settings: only the ones an admin turned on.
function voiceProvidersView() {
  const state = voiceProviderState();
  return { gemini: state.gemini, chatgpt: state.chatgpt, defaultProvider: state.defaultProvider };
}
const str = (value, max = 4096) => typeof value === "string" ? value.trim().slice(0, max) : "";
const fail = (message, field = "") => { throw new UserSettingsError(message, { field }); };

/**
 * The skills a person may add to their own runs, those already added, and what is not loaded.
 *
 *   options    the skills they may switch on: what they can see, including a hidden skill one of
 *              their departments makes available (`departments` names those departments, and
 *              `viaDepartment` says it is visible to them only through that);
 *   selected   their own grants among the options;
 *   foreign    stored grants of someone else's personal skill (never loaded);
 *   lapsed     own grants made through a department's availability that no department offers any
 *              more (access-grants.js lapsedDepartmentGrants): kept, not loaded, loading again if a
 *              department offers the skill again;
 *   departmentActive  the skills their departments make always active, with the departments: on
 *              in every run they start, and not theirs to switch off (never among the options).
 */
export async function personalSkillPicker(userId, isAdmin) {
  const user = (await getUser(userId)) || {};
  const stored = sanitizeSkillGrantNames(user.skills || []);
  const mine = new Set(stored.map((slug) => slug.toLowerCase()));
  const departments = await departmentSkillsOf(userId).catch(() => ({ active: [], available: [] }));
  const activeFrom = new Map(departments.active.map((grant) => [grant.name.toLowerCase(), grant.departments.map((source) => source.name)]));
  const availableFrom = new Map(departments.available.map((grant) => [grant.name.toLowerCase(), grant.departments.map((source) => source.name)]));
  const lapsedKeys = lapsedDepartmentGrants(stored, { ...user, isAdmin: Boolean(isAdmin) }, departments, getSkill);
  const rows = listSkills({ viewer: isAdmin ? "*" : userId })
    .filter((skill) => !activeFrom.has(skill.slug.toLowerCase()))
    .filter((skill) => canSeeSkill(skill, { userId, isAdmin, active: mine.has(skill.slug.toLowerCase()) && !lapsedKeys.has(skill.slug.toLowerCase()), available: availableFrom.has(skill.slug.toLowerCase()) })
      && (skill.visibility !== "personal" || skill.createdBy === userId));
  // Stored grants of someone else's personal skill are never offered; they are named so the
  // person knows why they are not loaded (the run skips them — src/gateway/access-grants.js).
  const offered = new Set(rows.map((skill) => skill.slug.toLowerCase()));
  const foreign = stored.filter((slug) => !offered.has(slug.toLowerCase()) && isForeignPersonalSkill(getSkill(slug), userId));
  const departmentActive = departments.active.map((grant) => {
    const skill = getSkill(grant.name);
    return { key: skill?.slug || grant.name, label: skill?.slug || grant.name, description: skill?.description || "", departments: activeFrom.get(grant.name.toLowerCase()) || [] };
  });
  return {
    options: rows.map((skill) => {
      const key = skill.slug.toLowerCase();
      const viaDepartment = !isAdmin && availableFrom.has(key) && skill.visibility !== "personal" && !skill.discoverable;
      return { key: skill.slug, label: skill.slug, description: skill.description || "", departments: availableFrom.get(key) || [], viaDepartment };
    }),
    selected: rows.filter((skill) => mine.has(skill.slug.toLowerCase())).map((skill) => skill.slug),
    foreign,
    lapsed: stored.filter((slug) => lapsedKeys.has(slug.toLowerCase())),
    departmentActive,
  };
}

/** The names among `added` the person could pick only because a department makes them available (grantSkillsToUser `throughDepartment`). */
export function addedThroughDepartment(picker, added) {
  const via = new Set((picker?.options || []).filter((option) => option.viaDepartment).map((option) => option.key.toLowerCase()));
  return added.filter((slug) => via.has(String(slug).toLowerCase()));
}

/**
 * Make `selected` the person's own skill grants. Only skills `personalSkillPicker` offers can be
 * added; anything else is refused before a write. Grants the picker does not show (another
 * person's personal skill, a lapsed department grant, a skill a department makes always active)
 * are left as they are. `authorize` re-checks the caller right before the write. → `{ added, removed }`.
 */
export async function savePersonalSkills(userId, isAdmin, selected, { authorize = async () => {}, via = "activity_settings" } = {}) {
  if (!Array.isArray(selected) || selected.length > 200 || !selected.every((slug) => typeof slug === "string")) fail("Choose skills from the list.");
  const picker = await personalSkillPicker(userId, Boolean(isAdmin));
  const allowed = new Map(picker.options.map((option) => [option.key.toLowerCase(), option.key]));
  const picked = [...new Set(selected.map((slug) => slug.toLowerCase()))];
  const refused = picked.find((slug) => !allowed.has(slug));
  if (refused) fail(`${refused} is not available to you.`);
  const current = new Set(picker.selected.map((slug) => slug.toLowerCase()));
  const added = picked.filter((slug) => !current.has(slug)).map((slug) => allowed.get(slug));
  const removed = picker.selected.filter((slug) => !picked.includes(slug.toLowerCase()));
  await authorize();
  if (added.length) await grantSkillsToUser(userId, added, { throughDepartment: addedThroughDepartment(picker, added) });
  if (removed.length) await revokeSkillsFromUser(userId, removed);
  await logEvent("user_skills_updated", { user: userId, added, removed, via });
  return { added, removed };
}

// The page's door of the settings layer, as applyUserSettingsChange writes through it.
const activityDoor = (userId, via, admission) => personalDoor({ door: "activity", source: via, accountId: userId, surface: "private", ...(admission ? { admission } : {}) });

/**
 * The layer's views of `userId`'s own settings on this page: which choices they may pick and which
 * toggles they may flip, and why not. A secret's view says only whether one is set (its last four
 * characters are the connections' own, masked as they always were).
 */
async function personalViews(userId) {
  const views = await describeSettings({}, activityDoor(userId, "activity_settings"), { scope: "person" });
  return views.map(({ last4: _last4, ...view }) => view);
}

/** Everything the Settings page shows for `userId`, masked. */
export async function userSettingsSnapshot(userId) {
  const user = (await getUser(userId)) || {};
  const isAdmin = Boolean(user.isAdmin);
  const [variables, mcps, email, skills, keys, settings] = await Promise.all([
    listUserEnv(userId).catch(() => []),
    listUserCustomMcps(userId).catch(() => []),
    listUserEmailAccounts(userId).catch(() => []),
    personalSkillPicker(userId, isAdmin).catch(() => ({ options: [], selected: [], foreign: [], lapsed: [], departmentActive: [] })),
    listSshKeys(userId).catch(() => []),
    personalViews(userId).catch(() => []),
  ]);
  return {
    account: { id: userId, name: str(user.name, 120), role: isAdmin ? "admin" : user.approved ? "member" : "unapproved" },
    general: { nudges: userNudgesEnabled(user),
      followupDigests: userFollowupDigestsEnabled(user),
      followupDigestSchedule: { available: getFollowupRemindersEnabled(), hours: getFollowupDigestHours(), timeZone: getFollowupTimeZone() },
      replyMentions: userReplyMentionsEnabled(user), voiceAutoStart: userVoiceAutoStartEnabled(user),
      // Where starting on voice clips works, said from the chat systems' declared capabilities.
      voiceAutoStartReach: voiceAutoStartReach() },
    // How the voice talks to this person on a call (gateway/voice/calls.js). Plain preferences,
    // nothing secret. The closed sets stay for a page opened before `settings` (below) existed.
    voice: { ...userVoicePreferences(user), styles: [...VOICE_STYLES], patience_options: [...VOICE_PATIENCE], task_speeds: [...VOICE_TASK_SPEED_CHOICES], providers: voiceProvidersView(), minutes: voiceProviderState().chatgpt ? voiceMinutesView({ ownerId: userId }) : null, limits: { language: VOICE_LANGUAGE_MAX, instructions: VOICE_INSTRUCTIONS_MAX, phrases: VOICE_PHRASES_MAX }, defaultPhrases: { mute: [...DEFAULT_MUTE_PHRASES], unmute: [...DEFAULT_UNMUTE_PHRASES] }, unmuteListener: unmuteListenerAvailable() },
    connections: {
      composioMode: getComposioMode() === "sdk" ? "sdk" : "personal",
      composio: { ...masked(user.composioToken), label: str(user.composioTokenLabel, 80) },
      email: !getEmailAccountsEnabled() ? [] : email.map((account) => ({ name: account.name, address: account.address, displayName: account.displayName || "",
        imap: account.imap, smtp: account.smtp, sendEnabled: account.sendEnabled !== false, verifiedAt: account.verifiedAt || "" })),
    },
    mcps: {
      limit: CUSTOM_MCP_LIMIT,
      servers: mcps.map((entry) => ({ name: entry.name, serverName: entry.serverName, url: entry.url, authType: entry.authType,
        tokenLast4: entry.tokenLast4 || "", headers: (entry.headers || []).length, queryParams: (entry.queryParams || []).length, setAt: entry.setAt || "" })),
    },
    variables: variables.map((entry) => ({ name: entry.name, exposure: entry.exposure, hosts: entry.hosts || [],
      last4: entry.last4 || "", provider: entry.provider, setAt: entry.setAt || 0 })),
    skills,
    ssh: { max: MAX_KEYS_PER_USER, keys: keys.map((key) => ({ id: key.id, fingerprint: key.fingerprint, type: key.type,
      label: key.label || "", createdAt: key.createdAt || 0, lastUsedAt: key.lastUsedAt ?? null })) },
    // The settings layer's views (src/gateway/settings/personal.ts): the page draws its choices and
    // each toggle's lock from these, so it offers exactly what a change would be accepted for.
    settings,
  };
}

function exportSshKeys() {
  try { return exportHostAuthorizedKeys(); } catch (error) { return { written: false, reason: String(error?.message || error) }; }
}

// The page's toggle actions and voice form fields, as the settings layer's keys.
const TOGGLE_KEYS = { nudges: "personal.nudges", followupDigests: "personal.followupDigests", replyMentions: "personal.replyMentions", voiceAutoStart: "personal.voiceAutoStart" };
const TOGGLE_NOTICES = {
  nudges: (on) => `Quiet-thread reminders are ${on ? "on" : "off"}.`,
  followupDigests: (on) => `Pending-decision summaries are ${on ? "on" : "off"}.`,
  replyMentions: (on) => `Reply mentions are ${on ? "on" : "off"}.`,
  voiceAutoStart: (on) => `Starting on voice clips is ${on ? "on" : "off"}.`,
};
const PERSONAL_FIELDS = {
  "personal.voice.language": "language", "personal.voice.style": "style", "personal.voice.patience": "patience", "personal.voice.instructions": "instructions",
  "personal.voice.provider": "provider", "personal.voice.taskSpeed": "taskSpeed", "personal.voice.commands": "voiceCommands",
  "personal.voice.mutePhrases": "muteWords", "personal.voice.unmutePhrases": "unmuteWords", "personal.composioToken": "token", "personal.composioLabel": "label",
};

const EMAIL_FIELDS = ["address", "displayName", "imapHost", "imapPort", "imapUser", "imapPassword", "smtpHost", "smtpPort", "smtpUser", "smtpPassword"];

/**
 * Apply ONE change to `userId`'s own settings. `input.action` picks it from a closed set; any
 * other field (an owner, a role, a scope) is ignored. `authorize` re-checks the caller's
 * authority after slow work (DNS, mail logins) right before the write. → `{ notice }`.
 */
export async function applyUserSettingsChange(userId, input = {}, { authorize = async () => {}, via = "activity_settings" } = {}) {
  if (!userId) throw new UserSettingsError("No user to change.", { status: 403 });
  const action = typeof input?.action === "string" ? input.action : "";
  const user = (await getUser(userId)) || {};
  // A person's own preferences and Composio account are settings of the settings layer: this page
  // is its "activity" door, and `authorize` is the door's admission (asked again at the write).
  // A refusal of the page's own session is thrown as it was; the layer's refusals as a field error.
  const personal = async (changes) => {
    let refusedSession = null;
    const door = activityDoor(userId, via, async () => { try { await authorize(); } catch (error) { refusedSession = error; throw error; } });
    const result = await changePersonalSettings(door, changes);
    if (result.ok) return result;
    if (refusedSession) throw refusedSession;
    throw new UserSettingsError(result.refusal.text, { status: result.refusal.code === "authority" ? 403 : 400, field: PERSONAL_FIELDS[result.refusal.key] || "" });
  };
  switch (action) {
    case "nudges":
    case "followupDigests":
    case "replyMentions":
    case "voiceAutoStart": {
      if (typeof input.enabled !== "boolean") fail("Choose on or off.");
      await personal({ [TOGGLE_KEYS[action]]: input.enabled });
      return { notice: TOGGLE_NOTICES[action](input.enabled) };
    }
    case "voice.save": {
      // Only the person's own voice preferences change; every field is bounded or closed-set
      // (the layer's definitions, src/gateway/settings/personal.ts). Older clients send neither
      // provider nor task speed, nor the mute fields: those keep what is stored.
      await personal({
        "personal.voice.language": typeof input.language === "string" ? input.language : "",
        "personal.voice.style": typeof input.style === "string" ? input.style : "",
        "personal.voice.patience": typeof input.patience === "string" ? input.patience : "",
        "personal.voice.instructions": typeof input.instructions === "string" ? input.instructions : "",
        "personal.voice.provider": input.provider === undefined ? undefined : typeof input.provider === "string" ? input.provider || "default" : "",
        "personal.voice.taskSpeed": input.taskSpeed === undefined ? undefined : typeof input.taskSpeed === "string" ? input.taskSpeed : "",
        "personal.voice.commands": input.voiceCommands === undefined ? undefined : input.voiceCommands === true || input.voiceCommands === "on",
        "personal.voice.mutePhrases": input.muteWords === undefined ? undefined : typeof input.muteWords === "string" ? input.muteWords : "",
        "personal.voice.unmutePhrases": input.unmuteWords === undefined ? undefined : typeof input.unmuteWords === "string" ? input.unmuteWords : "",
      });
      return { notice: "Voice preferences saved. They apply to your next call." };
    }
    case "composio.save": {
      if (getComposioMode() === "sdk") fail(COMPOSIO_SDK_REFUSAL);
      const token = str(input.token), label = input.label === undefined ? undefined : str(input.label, 80);
      if (!token && !user.composioToken) fail("Enter the token.", "token");
      await personal({ "personal.composioToken": token || undefined, "personal.composioLabel": label });
      return { notice: "Saved your Composio account. Your next run uses it." };
    }
    case "composio.remove": {
      // The label goes with the token, and the person's live relays are dropped (the layer's writer).
      await personal({ "personal.composioToken": "" });
      return { notice: "Removed your Composio account. Runs in progress stop using it." };
    }
    case "mcp.save": {
      const name = str(input.name, 80), url = str(input.url, 2048), token = str(input.token);
      const authType = input.authType === undefined ? undefined : str(input.authType, 20);
      if (authType !== undefined && !["bearer", "composio"].includes(authType)) fail("Choose Bearer token or Composio consumer key.", "authType");
      // Same write-only field semantics as Slack Settings → You and the admin route: an OMITTED
      // headers/queryParams list keeps the stored rows, an explicit [] clears them, given rows replace
      // them (a blank value keeps that row's stored value). Validation is patchCustomMcps' own.
      // `query` is accepted as another name for `queryParams` (so `query: []` clears too, instead of
      // being silently ignored); sending both with different contents is refused, never guessed.
      const fields = {};
      for (const key of ["headers", "queryParams"]) if (input[key] !== undefined) fields[key] = input[key];
      if (input.query !== undefined) {
        if (input.queryParams !== undefined && JSON.stringify(input.query) !== JSON.stringify(input.queryParams)) {
          fail("Send the query parameters once, as queryParams.", "queryParams");
        }
        fields.queryParams = input.query;
      }
      try {
        const servers = await saveUserCustomMcp(userId, { name, url, token, ...(authType ? { authType } : {}), ...fields }, { actor: userId, authorize });
        const saved = servers.find((item) => item.name === name.toLowerCase());
        return { notice: `Saved ${saved?.serverName || name}. Its tools reach your next run.` };
      } catch (error) {
        if (error instanceof UserSettingsError || error?.status) throw error;
        fail(error.message, /^Headers?\b/.test(error.message) ? "headers" : /^Query param/i.test(error.message) ? "queryParams"
          : /token|key/i.test(error.message) ? "token" : /url|address|host/i.test(error.message) ? "url" : "name");
      }
      break;
    }
    case "mcp.remove": {
      const name = str(input.name, 80);
      if (!name) fail("Choose a server.");
      await authorize();
      try { await removeUserCustomMcp(userId, name, { actor: userId }); } catch (error) { fail(error.message); }
      return { notice: `Removed my-${name.toLowerCase()}. Runs stop receiving it, including any in progress.` };
    }
    case "email.save": {
      if (!getEmailAccountsEnabled()) fail("Email accounts are turned off on this gateway.");
      const fields = { name: str(input.name, 80) };
      for (const key of EMAIL_FIELDS) if (input[key] !== undefined && input[key] !== null) fields[key] = String(input[key]).slice(0, 1024);
      if (input.sendEnabled !== undefined) fields.sendEnabled = input.sendEnabled === true;
      try {
        await saveUserEmailAccount(userId, fields, { actor: userId, authorize });
        return { notice: `Email account ${fields.name.toLowerCase()} saved (IMAP and SMTP logins verified).` };
      } catch (error) {
        if (error?.status) throw error;
        fail(error.message);
      }
      break;
    }
    case "email.remove": {
      const name = str(input.name, 80);
      if (!name) fail("Choose an account.");
      await authorize();
      try { await removeUserEmailAccount(userId, name, { actor: userId }); } catch (error) { fail(error.message); }
      return { notice: `Removed email account ${name.toLowerCase()}. Runs stop using it, including any in progress.` };
    }
    case "variable.save": {
      let name;
      try { name = assertValidEnvName(input.name); } catch (error) { fail(error.message, "name"); }
      if (typeof input.value !== "string" || !input.value) fail("Enter a value.", "value");
      try { assertValidEnvValue(input.value); } catch (error) { fail(error.message, "value"); }
      const exists = (await listUserEnv(userId)).some((entry) => entry.name === name);
      await authorize();
      // A replaced value keeps its type and allowed servers; a new one is hidden unless the
      // person says it must be readable (a password or connection string used outside HTTPS).
      const set = exists ? { name, value: input.value } : { name, value: input.value, exposure: input.readable === true ? "readable" : "hidden" };
      try { await patchUserEnv(userId, { set }); } catch (error) { fail(error.message, "name"); }
      await logEvent("user_env_set", { user: userId, name, actor: userId, via: "activity_settings" });
      return { notice: exists ? `Replaced ${name}. The old value stops working now.` : `Added ${name}. It reaches your next run.` };
    }
    case "variable.remove": {
      const name = str(input.name, 80);
      if (!(await listUserEnv(userId)).some((entry) => entry.name === name)) fail(`${name || "That variable"} no longer exists.`);
      await authorize();
      await patchUserEnv(userId, { remove: name });
      await logEvent("user_env_removed", { user: userId, name, actor: userId, via: "activity_settings" });
      return { notice: `Removed ${name}.` };
    }
    case "skills.save": {
      const { added, removed } = await savePersonalSkills(userId, Boolean(user.isAdmin), input.selected, { authorize });
      return { notice: added.length || removed.length ? "Your skills are saved. They apply to the next run you start." : "No skill changes." };
    }
    case "ssh.add": {
      const key = str(input.publicKey, 16_384), label = str(input.label, 80);
      if (!key) fail("Paste your public key.", "publicKey");
      await authorize();
      let result;
      try { result = await addSshKey(userId, key, { label }); } catch (error) { fail(error.message, "publicKey"); }
      const exported = exportSshKeys();
      return { notice: `${result.created ? "Registered" : "Already registered"} ${result.key.fingerprint}.${exported.written ? "" : " The gateway host is not set up for SSH yet; the key is stored and exported once it is."}` };
    }
    case "ssh.remove": {
      const id = str(input.id, 200);
      await authorize();
      const removed = await removeSshKey(userId, id);
      if (!removed) fail("That key is no longer registered.");
      exportSshKeys();
      return { notice: `Removed ${removed.fingerprint}. Channel grants stop working for it now.` };
    }
    default:
      fail("Unknown setting.");
  }
  return { notice: "" };
}
