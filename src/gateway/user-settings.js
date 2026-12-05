// A person's OWN settings, independent of any chat surface: the masked snapshot the browser
// Settings page renders and the closed set of changes it may make. Every write targets the
// authenticated owner only and goes through the same stores as Slack Settings → You, so
// validation, audit lines and live-relay revocation cannot differ between surfaces. Secret
// values are write-only: the snapshot carries configured/last4 facts and never a value.
import { getComposioMode, getEmailAccountsEnabled, getFollowupDigestHours, getFollowupRemindersEnabled, getFollowupTimeZone, userNudgesEnabled } from "../config/settings.js";
import { getUser, setUser } from "../config/store.js";
import { userFollowupDigestsEnabled, userReplyMentionsEnabled, userVoiceAutoStartEnabled, userVoicePreferences, VOICE_STYLES, VOICE_PATIENCE, VOICE_LANGUAGE_MAX, VOICE_INSTRUCTIONS_MAX, VOICE_PROVIDER_CHOICES, VOICE_TASK_SPEED_CHOICES, VOICE_PHRASES_MAX } from "../config/user-preferences.js";
import { voiceMinutesView, voiceProviderState } from "../config/settings.js";
import { MIN_MASKABLE_LENGTH, assertValidEnvName, assertValidEnvValue } from "../config/channel-env.js";
import { listUserEnv, patchUserEnv } from "../config/scoped-env.js";
import { revokeRemoteMcpsForAuthor } from "../mcp/remote-mcp-registry.js";
import { CUSTOM_MCP_LIMIT } from "./custom-mcps.js";
import { listUserCustomMcps, removeUserCustomMcp, saveUserCustomMcp } from "./custom-mcp-store.js";
import { listUserEmailAccounts, removeUserEmailAccount, saveUserEmailAccount } from "./email-account-store.js";
import { canSeeSkill, grantSkillsToUser, revokeSkillsFromUser } from "./skills/authoring.js";
import { isForeignPersonalSkill, sanitizeSkillGrantNames } from "./access-grants.js";
import { getSkill, listSkills } from "./skills/catalog.js";
import { MAX_KEYS_PER_USER, addSshKey, exportHostAuthorizedKeys, listSshKeys, removeSshKey } from "./ssh-access.js";
import { logEvent } from "../util/logger.js";
import { DEFAULT_MUTE_PHRASES, DEFAULT_UNMUTE_PHRASES, parsePhraseList } from "./voice/mute-words.ts";
import { unmuteListenerAvailable } from "./voice/unmute-listener.ts";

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

/** The skills a person may add to their own runs, those already added, and stale foreign grants. */
export async function personalSkillPicker(userId, isAdmin) {
  const stored = sanitizeSkillGrantNames((await getUser(userId))?.skills || []);
  const mine = new Set(stored.map((slug) => slug.toLowerCase()));
  const rows = listSkills({ viewer: isAdmin ? "*" : userId })
    .filter((skill) => canSeeSkill(skill, { userId, isAdmin, active: mine.has(skill.slug.toLowerCase()) }) && (skill.visibility !== "personal" || skill.createdBy === userId));
  // Stored grants of someone else's personal skill are never offered; they are named so the
  // person knows why they are not loaded (the run skips them — src/gateway/access-grants.js).
  const offered = new Set(rows.map((skill) => skill.slug.toLowerCase()));
  const foreign = stored.filter((slug) => !offered.has(slug.toLowerCase()) && isForeignPersonalSkill(getSkill(slug), userId));
  return {
    options: rows.map((skill) => ({ key: skill.slug, label: skill.slug, description: skill.description || "" })),
    selected: rows.filter((skill) => mine.has(skill.slug.toLowerCase())).map((skill) => skill.slug),
    foreign,
  };
}

/**
 * Make `selected` the person's own skill grants. Only skills `personalSkillPicker` offers can be
 * added; anything else is refused before a write. `authorize` re-checks the caller right before
 * the write. → `{ added, removed }`.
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
  if (added.length) await grantSkillsToUser(userId, added);
  if (removed.length) await revokeSkillsFromUser(userId, removed);
  await logEvent("user_skills_updated", { user: userId, added, removed, via });
  return { added, removed };
}

/** Everything the Settings page shows for `userId`, masked. */
export async function userSettingsSnapshot(userId) {
  const user = (await getUser(userId)) || {};
  const isAdmin = Boolean(user.isAdmin);
  const [variables, mcps, email, skills, keys] = await Promise.all([
    listUserEnv(userId).catch(() => []),
    listUserCustomMcps(userId).catch(() => []),
    listUserEmailAccounts(userId).catch(() => []),
    personalSkillPicker(userId, isAdmin).catch(() => ({ options: [], selected: [], foreign: [] })),
    listSshKeys(userId).catch(() => []),
  ]);
  return {
    account: { id: userId, name: str(user.name, 120), role: isAdmin ? "admin" : user.approved ? "member" : "unapproved" },
    general: { nudges: userNudgesEnabled(user),
      followupDigests: userFollowupDigestsEnabled(user),
      followupDigestSchedule: { available: getFollowupRemindersEnabled(), hours: getFollowupDigestHours(), timeZone: getFollowupTimeZone() },
      replyMentions: userReplyMentionsEnabled(user), voiceAutoStart: userVoiceAutoStartEnabled(user) },
    // How the voice talks to this person on a call (gateway/voice/calls.js). Plain preferences,
    // nothing secret; the closed sets travel with the values so the page offers exactly them.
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
  };
}

function exportSshKeys() {
  try { return exportHostAuthorizedKeys(); } catch (error) { return { written: false, reason: String(error?.message || error) }; }
}

const EMAIL_FIELDS = ["address", "displayName", "imapHost", "imapPort", "imapUser", "imapPassword", "smtpHost", "smtpPort", "smtpUser", "smtpPassword"];

/**
 * Apply ONE change to `userId`'s own settings. `input.action` picks it from a closed set; any
 * other field (an owner, a role, a scope) is ignored. `authorize` re-checks the caller's
 * authority after slow work (DNS, mail logins) right before the write. → `{ notice }`.
 */
export async function applyUserSettingsChange(userId, input = {}, { authorize = async () => {} } = {}) {
  if (!userId) throw new UserSettingsError("No user to change.", { status: 403 });
  const action = typeof input?.action === "string" ? input.action : "";
  const user = (await getUser(userId)) || {};
  switch (action) {
    case "nudges": {
      if (typeof input.enabled !== "boolean") fail("Choose on or off.");
      await authorize();
      await setUser(userId, { nudges: input.enabled });
      await logEvent("user_nudges_changed", { author: userId, enabled: input.enabled, via: "activity_settings" });
      return { notice: `Quiet-thread reminders are ${input.enabled ? "on" : "off"}.` };
    }
    case "followupDigests": {
      if (typeof input.enabled !== "boolean") fail("Choose on or off.");
      await authorize();
      await setUser(userId, { followupDigests: input.enabled });
      await logEvent("user_followup_digests_changed", { author: userId, enabled: input.enabled, via: "activity_settings" });
      return { notice: `Pending-decision summaries are ${input.enabled ? "on" : "off"}.` };
    }
    case "replyMentions": {
      if (typeof input.enabled !== "boolean") fail("Choose on or off.");
      await authorize();
      await setUser(userId, { replyMentions: input.enabled });
      await logEvent("user_reply_mentions_changed", { author: userId, enabled: input.enabled, via: "activity_settings" });
      return { notice: `Reply mentions are ${input.enabled ? "on" : "off"}.` };
    }
    case "voiceAutoStart": {
      if (typeof input.enabled !== "boolean") fail("Choose on or off.");
      await authorize();
      await setUser(userId, { voiceAutoStart: input.enabled });
      await logEvent("user_voice_auto_start_changed", { author: userId, enabled: input.enabled, via: "activity_settings" });
      return { notice: `Starting on voice clips is ${input.enabled ? "on" : "off"}.` };
    }
    case "voice.save": {
      // Only the person's own voice preferences change; every field is bounded or closed-set.
      const language = str(input.language, VOICE_LANGUAGE_MAX + 1);
      if (language.length > VOICE_LANGUAGE_MAX) fail(`Keep the language under ${VOICE_LANGUAGE_MAX} characters.`, "language");
      if (/[\u0000-\u001f\u007f]/.test(language)) fail("The language cannot contain control characters.", "language");
      const style = str(input.style, 40);
      if (!VOICE_STYLES.includes(style)) fail(`Choose a style: ${VOICE_STYLES.join(", ")}.`, "style");
      const patience = str(input.patience, 40);
      if (!VOICE_PATIENCE.includes(patience)) fail(`Choose how long to wait: ${VOICE_PATIENCE.join(", ")}.`, "patience");
      const instructions = typeof input.instructions === "string" ? input.instructions.replace(/\r\n/g, "\n").trim() : "";
      if (instructions.length > VOICE_INSTRUCTIONS_MAX) fail(`Keep the instructions under ${VOICE_INSTRUCTIONS_MAX} characters.`, "instructions");
      // Older clients send neither field: keep what is stored rather than resetting it.
      const stored = userVoicePreferences(user);
      const provider = input.provider === undefined ? stored.provider : str(input.provider, 20);
      if (!VOICE_PROVIDER_CHOICES.includes(provider)) fail("Choose Gemini, ChatGPT or the gateway default.", "provider");
      const taskSpeed = input.taskSpeed === undefined ? stored.taskSpeed : str(input.taskSpeed, 20);
      if (!VOICE_TASK_SPEED_CHOICES.includes(taskSpeed)) fail(`Choose a task speed: ${VOICE_TASK_SPEED_CHOICES.join(", ")}.`, "taskSpeed");
      const voiceCommands = input.voiceCommands === undefined ? stored.voiceCommands : input.voiceCommands === true || input.voiceCommands === "on";
      const phrases = (name) => {
        if (input[name] === undefined) return stored[name];
        const value = typeof input[name] === "string" ? input[name].replace(/\r\n/g, "\n").trim() : "";
        if (value.length > VOICE_PHRASES_MAX) fail(`Keep the phrases under ${VOICE_PHRASES_MAX} characters.`, name);
        if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(value)) fail("The phrases cannot contain control characters.", name);
        return parsePhraseList(value).join(", ");
      };
      const muteWords = phrases("muteWords"), unmuteWords = phrases("unmuteWords");
      await authorize();
      await setUser(userId, { voicePreferences: { language, style, patience, instructions, provider, taskSpeed, voiceCommands, muteWords, unmuteWords } });
      await logEvent("user_voice_preferences_changed", { author: userId, language: Boolean(language), style, patience, instructions: instructions.length, provider: provider || "default", taskSpeed, voiceCommands, muteWords: Boolean(muteWords), unmuteWords: Boolean(unmuteWords), via: "activity_settings" });
      return { notice: "Voice preferences saved. They apply to your next call." };
    }
    case "composio.save": {
      if (getComposioMode() === "sdk") fail("Composio runs in SDK mode on this gateway; your session is created automatically.");
      const token = str(input.token), label = input.label === undefined ? undefined : str(input.label, 80);
      if (token && token.length < 6) fail("That doesn't look like a valid Composio token.", "token");
      if (!token && !user.composioToken) fail("Enter the token.", "token");
      await authorize();
      await setUser(userId, { ...(token ? { composioToken: token } : {}), ...(label !== undefined ? { composioTokenLabel: label } : {}) });
      await logEvent("user_connection_updated", { user: userId, connection: "composio", via: "activity_settings" });
      return { notice: "Saved your Composio account. Your next run uses it." };
    }
    case "composio.remove": {
      await authorize();
      await setUser(userId, { composioToken: "", composioTokenLabel: "" });
      revokeRemoteMcpsForAuthor(userId);
      await logEvent("user_connection_removed", { user: userId, connection: "composio", via: "activity_settings" });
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
