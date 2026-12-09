// A person's OWN settings, as settings of the layer (./service.ts): quiet-thread reminders,
// pending-decision summaries, reply mentions, voice auto-start, the voice preferences of a call,
// and the personal Composio account (the `composio-user` identity) with its label.
//
// Every door that changes one of them — Slack App Home and Settings → You, the Microsoft Teams
// and Google Chat settings, the Activity page, the admin dashboard, the typed `/my`, the gateway
// tools — hands the change to the layer, and the writer below is the one code that stores these
// fields. The authority is `self`: only the person a setting belongs to changes it (the admin
// console satisfies every rule, and its door is open only for what the admin page changed
// before the layer: reminders, reply mentions and the Composio account). By voice, none of them
// (owner decision: the voice agent changes only what a thread or a conversation runs on).
//
// The personal Composio account behaves the same on every door: a save is refused in Composio's
// SDK mode, a removal takes the label with the token and drops the person's live relays at once,
// and the audit events are `user_connection_updated` / `user_connection_removed` with the door
// named. The token is a secret: the layer never lets its value leave (see ./service.ts).
import { getComposioMode, userNudgesEnabled, voiceProviderState } from "../../config/settings.js";
import { getUser } from "../../config/store.js";
import {
  VOICE_INSTRUCTIONS_MAX, VOICE_LANGUAGE_MAX, VOICE_PATIENCE, VOICE_PHRASES_MAX, VOICE_PROVIDER_CHOICES, VOICE_STYLES, VOICE_TASK_SPEED_CHOICES,
  userFollowupDigestsEnabled, userReplyMentionsEnabled, userVoiceAutoStartEnabled, userVoicePreferences,
} from "../../config/user-preferences.js";
// Daemon-side relay state, not a door: a removed personal token must stop working in the runs
// that hold it now, not when their capability expires.
import { revokeRemoteMcpsForAuthor } from "../../mcp/remote-mcp-registry.js";
// The one parser of a call's phrase list, so a stored list is what a call listens for. A leaf
// module (it imports nothing: test/personal-settings.test.ts keeps it so), never the voice door.
import { parsePhraseList } from "../voice/mute-words.ts";
import { invalid } from "./refusal.ts";
import type { OutcomeDiff, SettingWriter } from "./service.ts";
import type { DoorEntry, DoorRule, ReadContext, SettingDefinition, SettingDoor, SettingOption, SettingValue, SettingView } from "./types.ts";

type UserRecord = Record<string, unknown>;

export const PERSONAL_NUDGES = "personal.nudges";
export const PERSONAL_FOLLOWUP_DIGESTS = "personal.followupDigests";
export const PERSONAL_REPLY_MENTIONS = "personal.replyMentions";
export const PERSONAL_VOICE_AUTO_START = "personal.voiceAutoStart";
export const PERSONAL_COMPOSIO_TOKEN = "personal.composioToken";
export const PERSONAL_COMPOSIO_LABEL = "personal.composioLabel";
/** The four on/off preferences every menu shows. */
export const PERSONAL_TOGGLES: readonly string[] = Object.freeze([PERSONAL_NUDGES, PERSONAL_FOLLOWUP_DIGESTS, PERSONAL_REPLY_MENTIONS, PERSONAL_VOICE_AUTO_START]);

// ── Door rules ────────────────────────────────────────────────────────────────────────────────
export const NOT_BY_VOICE = "Your personal settings are not changed by voice. Change them on your Activity page, or use /my in your personal chat with me (on Slack, type it after a mention of me).";
// The voice entry is also the rule of a request handed on through the agent's tool (a spoken task,
// a request sent from the person's direct message into another conversation), so its words name both.
export const NOT_HANDED_ON = "Your personal settings are changed only by you directly: not by voice, and not through a request handed on to another conversation. Change them on your Activity page, or use /my in your personal chat with me (on Slack, type it after a mention of me).";
const NOT_ON_ADMIN = "The admin dashboard does not change this personal setting: the person changes it in their own settings.";
const NOT_TYPED = "A Composio key is entered only in a private settings window (Slack App Home or Settings → You, your private browser settings or the Activity page), never typed in a message.";
const LABEL_NOT_HERE = "The label of your Composio account is set in your private settings.";
const OPEN: Record<SettingDoor, DoorEntry> = { command: "open", menu: "open", activity: "open", admin: { excluded: NOT_ON_ADMIN }, voice: { excluded: NOT_HANDED_ON, anyIntermediary: true }, tool: "open" };
const ON_ADMIN: Record<SettingDoor, DoorEntry> = { ...OPEN, admin: "open" };
// On the tool the label only goes with a removed key (the writer moves it, and every moved key is
// judged on the door): the agent never sets one, and `list_settings` does not offer it.
const labelOnTool = ({ to }: { to: SettingValue }): DoorRule => (to === "" ? "open" : { excluded: LABEL_NOT_HERE });

// ── Reading ───────────────────────────────────────────────────────────────────────────────────
/** The person's record, read once per call of the layer. */
async function userOf(ctx: ReadContext): Promise<UserRecord> {
  const id = String(ctx.target.userId || "");
  const key = `person:${id}`;
  if (!ctx.cache.has(key)) ctx.cache.set(key, (getUser as (id: string) => Promise<UserRecord | null>)(id).then((user) => user || {}));
  return ctx.cache.get(key) as Promise<UserRecord>;
}
const prefs = (user: UserRecord) => (userVoicePreferences as (user: unknown) => Record<string, unknown>)(user);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

// What each setting holds in a record, as the layer compares it: also how the writer reads the
// record it replaces. Reminders follow the gateway's default until the person chose ("").
const STORED: Record<string, (user: UserRecord) => SettingValue> = {
  [PERSONAL_NUDGES]: (user) => (typeof user.nudges === "boolean" ? user.nudges : ""),
  [PERSONAL_FOLLOWUP_DIGESTS]: (user) => (userFollowupDigestsEnabled as (user: unknown) => boolean)(user),
  [PERSONAL_REPLY_MENTIONS]: (user) => (userReplyMentionsEnabled as (user: unknown) => boolean)(user),
  [PERSONAL_VOICE_AUTO_START]: (user) => (userVoiceAutoStartEnabled as (user: unknown) => boolean)(user),
  [PERSONAL_COMPOSIO_TOKEN]: (user) => str(user.composioToken),
  [PERSONAL_COMPOSIO_LABEL]: (user) => str(user.composioTokenLabel),
};
// The voice preferences live in one object on the record; each is a setting of its own.
const VOICE_FIELDS: Record<string, string> = {
  "personal.voice.language": "language", "personal.voice.style": "style", "personal.voice.patience": "patience",
  "personal.voice.provider": "provider", "personal.voice.taskSpeed": "taskSpeed", "personal.voice.commands": "voiceCommands",
  "personal.voice.instructions": "instructions", "personal.voice.mutePhrases": "muteWords", "personal.voice.unmutePhrases": "unmuteWords",
};
for (const [key, field] of Object.entries(VOICE_FIELDS)) STORED[key] = (user) => prefs(user)[field] as SettingValue;
/** The stored field of each setting, by the name the layer compares a commit on. */
const FIELD: Record<string, string> = {
  [PERSONAL_NUDGES]: "nudges", [PERSONAL_FOLLOWUP_DIGESTS]: "followupDigests", [PERSONAL_REPLY_MENTIONS]: "replyMentions",
  [PERSONAL_VOICE_AUTO_START]: "voiceAutoStart", [PERSONAL_COMPOSIO_TOKEN]: "composioToken", [PERSONAL_COMPOSIO_LABEL]: "composioTokenLabel",
  ...Object.fromEntries(Object.entries(VOICE_FIELDS).map(([key, field]) => [key, `voicePreferences.${field}`])),
};
const storedValue = (user: UserRecord, key: string): SettingValue => STORED[key](user);

// ── Parsing ───────────────────────────────────────────────────────────────────────────────────
const ON = new Set(["on", "true", "yes", "1", "enable", "enabled"]), OFF = new Set(["off", "false", "no", "0", "disable", "disabled"]);
function toggle(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  const word = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (ON.has(word)) return true;
  if (OFF.has(word)) return false;
  throw invalid("Choose on or off.");
}
const text = (raw: unknown): string => (typeof raw === "string" ? raw.replace(/\r\n/g, "\n").trim() : "");
function closed(choices: readonly string[], problem: string) {
  return (raw: unknown): string => {
    const value = text(raw).slice(0, 40);
    if (!choices.includes(value)) throw invalid(problem);
    return value;
  };
}
function phrases(raw: unknown): string {
  const value = text(raw);
  if (value.length > VOICE_PHRASES_MAX) throw invalid(`Keep the phrases under ${VOICE_PHRASES_MAX} characters.`);
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(value)) throw invalid("The phrases cannot contain control characters.");
  return parsePhraseList(value).join(", ");
}

/** Why a Composio key cannot be stored as given, or "" (an empty key removes the account). */
export function composioTokenProblem(token: string): string {
  if (!token) return "";
  if (token.length < 6) return "That doesn't look like a valid Composio key.";
  if (/\s/.test(token)) return "The key can't contain spaces or line breaks — paste it exactly as Composio shows it.";
  return "";
}
export const COMPOSIO_SDK_REFUSAL = "Composio runs in SDK mode on this gateway; your session is created automatically.";

// ── Voice providers ───────────────────────────────────────────────────────────────────────────
export const VOICE_PROVIDER_NOT_SET_UP = "That voice provider is not set up on this gateway.";
/** Whether the gateway has `provider` set up; the gateway default ("") always is. */
function providerConfigured(provider: SettingValue): boolean {
  if (provider === "") return true;
  const state = (voiceProviderState as () => Record<string, unknown>)();
  return typeof provider === "string" && (VOICE_PROVIDER_CHOICES as readonly string[]).includes(provider) && state[provider] === true;
}
/**
 * The gateway default and the providers an admin set up. A stored provider that is no longer set
 * up is listed too, so the layer shows it as the person's current choice, locked (it is withheld).
 */
async function voiceProviderOptions(ctx: ReadContext): Promise<SettingOption[]> {
  const stored = storedValue(await userOf(ctx), "personal.voice.provider");
  const listed = (VOICE_PROVIDER_CHOICES as readonly string[]).filter((provider) => provider && (providerConfigured(provider) || provider === stored));
  return [{ value: "default", label: "the gateway default" }, ...choicesOf(listed)];
}

// ── Definitions ───────────────────────────────────────────────────────────────────────────────
type Kind = SettingView["kind"];
interface Spec {
  key: string; label: string; description: string; kind: Kind; doors: Record<SettingDoor, DoorEntry>;
  parse(raw: unknown): SettingValue;
  /** A fixed list, or one read per view (the voice providers this gateway has set up). */
  options?: SettingOption[] | ((ctx: ReadContext) => Promise<SettingOption[]>);
  /** A deployment fact refusing a value whoever asks (./types.ts SettingDefinition.withheld). */
  withheld?(ctx: ReadContext, change: { from: SettingValue; to: SettingValue }): string | null;
  /** Reminders follow the gateway's default until the person chose. */
  inherits?: boolean;
  /** A secret whose removal a shared surface accepts (./types.ts). */
  removableOnShared?: boolean;
}
const self = () => "self" as const;
function definition(spec: Spec): SettingDefinition {
  const { key, label, description, kind, doors, options, inherits, removableOnShared, withheld } = spec;
  return Object.freeze({
    ...(removableOnShared ? { removableOnShared } : {}),
    key, group: "personal", scopes: Object.freeze(["person"]), label, description, kind, writer: "person", doors: Object.freeze({ ...doors }),
    authority: self, readable: self,
    async read(ctx: ReadContext) {
      const user = await userOf(ctx);
      const value = storedValue(user, key);
      if (inherits && value === "") return { value, effective: (userNudgesEnabled as (user: unknown) => boolean)(user), inheritedFrom: "gateway" as const };
      return { value, effective: value, inheritedFrom: null };
    },
    ...(typeof options === "function" ? { options: (ctx: ReadContext) => options(ctx) } : options ? { options: async () => options.map((option) => ({ ...option })) } : {}),
    ...(withheld ? { withheld } : {}),
    parse: (raw: unknown) => spec.parse(raw),
  }) as SettingDefinition;
}
const choicesOf = (values: readonly string[]): SettingOption[] => values.map((value) => ({ value, label: value }));

export const PERSONAL_SETTINGS: readonly SettingDefinition[] = Object.freeze([
  definition({ key: PERSONAL_NUDGES, label: "Quiet-thread reminders", kind: "toggle", doors: ON_ADMIN, parse: toggle, inherits: true,
    description: "When I answer you and the thread stays quiet, I mention you there once after the reminder window." }),
  definition({ key: PERSONAL_FOLLOWUP_DIGESTS, label: "Pending-decision summaries", kind: "toggle", doors: OPEN, parse: toggle,
    description: "A message to you at the configured hours listing the threads waiting on your decision." }),
  definition({ key: PERSONAL_REPLY_MENTIONS, label: "Mention me in replies", kind: "toggle", doors: ON_ADMIN, parse: toggle,
    description: "Mention you when I deliver your replies in channels and group conversations (direct messages need no mention)." }),
  definition({ key: PERSONAL_VOICE_AUTO_START, label: "Start on voice clips", kind: "toggle", doors: OPEN, parse: toggle,
    description: "A voice clip you reply with in a thread where I answered last starts me without a mention (never on top-level messages, in direct messages, or after another agent)." }),
  definition({ key: "personal.voice.language", label: "Voice language", kind: "text", doors: OPEN,
    description: "The language the voice speaks with you on a call (empty: it follows you).",
    parse(raw) {
      const value = text(raw);
      if (value.length > VOICE_LANGUAGE_MAX) throw invalid(`Keep the language under ${VOICE_LANGUAGE_MAX} characters.`);
      if (/[\u0000-\u001f\u007f]/.test(value)) throw invalid("The language cannot contain control characters.");
      return value;
    } }),
  definition({ key: "personal.voice.style", label: "Voice style", kind: "choice", doors: OPEN, options: choicesOf(VOICE_STYLES),
    description: "How the voice talks with you on a call.", parse: closed(VOICE_STYLES, `Choose a style: ${VOICE_STYLES.join(", ")}.`) }),
  definition({ key: "personal.voice.patience", label: "Voice patience", kind: "choice", doors: OPEN, options: choicesOf(VOICE_PATIENCE),
    description: "How long the voice waits before it answers.", parse: closed(VOICE_PATIENCE, `Choose how long to wait: ${VOICE_PATIENCE.join(", ")}.`) }),
  definition({ key: "personal.voice.provider", label: "Voice provider", kind: "choice", doors: OPEN,
    options: voiceProviderOptions,
    // A provider the gateway has not set up is refused whoever asks; keeping a stored one is no change.
    withheld: (_ctx, { to }) => (providerConfigured(to) ? null : VOICE_PROVIDER_NOT_SET_UP),
    description: "Which voice you call with.",
    parse(raw) {
      const value = text(raw).toLowerCase();
      const chosen = value === "default" ? "" : value;
      if (!(VOICE_PROVIDER_CHOICES as readonly string[]).includes(chosen)) throw invalid("Choose Gemini, ChatGPT or the gateway default.");
      return chosen;
    } }),
  definition({ key: "personal.voice.taskSpeed", label: "Voice task speed", kind: "choice", doors: OPEN, options: choicesOf(VOICE_TASK_SPEED_CHOICES),
    description: "How hard the agent thinks on a task you speak on a call (quick: low effort).", parse: closed(VOICE_TASK_SPEED_CHOICES, `Choose a task speed: ${VOICE_TASK_SPEED_CHOICES.join(", ")}.`) }),
  definition({ key: "personal.voice.commands", label: "Voice commands", kind: "toggle", doors: OPEN, parse: toggle,
    description: "Mute and unmute a call by saying so." }),
  definition({ key: "personal.voice.instructions", label: "Voice instructions", kind: "text", doors: OPEN,
    description: "Your own instructions for the voice on a call.",
    parse(raw) {
      const value = text(raw);
      if (value.length > VOICE_INSTRUCTIONS_MAX) throw invalid(`Keep the instructions under ${VOICE_INSTRUCTIONS_MAX} characters.`);
      // Lines and tabs are text; any other control character is refused, as for the language and
      // the phrases. It was stored as sent and turned into a space each time it was read
      // (config/user-preferences.js), so what a person saved was not what they got back.
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw invalid("The instructions cannot contain control characters.");
      return value;
    } }),
  definition({ key: "personal.voice.mutePhrases", label: "Mute phrases", kind: "text", doors: OPEN, parse: phrases,
    description: "Your own phrases that mute a call, separated by commas." }),
  definition({ key: "personal.voice.unmutePhrases", label: "Unmute phrases", kind: "text", doors: OPEN, parse: phrases,
    description: "Your own phrases that unmute a call, separated by commas." }),
  // Removing it enters nothing: a Google Chat card in the direct message and the agent's tool in a
  // channel removed it before the layer, so a shared surface still may (and never sets one).
  definition({ key: PERSONAL_COMPOSIO_TOKEN, label: "Personal Composio account", kind: "secret", doors: { ...ON_ADMIN, command: { excluded: NOT_TYPED } }, removableOnShared: true,
    description: "Your Composio key (x-consumer-api-key): your own identity (composio-user) whenever you run me.",
    parse(raw) {
      if (raw === null) return "";
      if (typeof raw !== "string") throw invalid("Paste your Composio API key.");
      const token = raw.trim();
      // `default` removes a thread's own choice elsewhere; here it is never taken for the key.
      if (token.toLowerCase() === "default") throw invalid("That isn't a Composio key. To remove your key, send an empty value.");
      const problem = composioTokenProblem(token);
      if (problem) throw invalid(problem);
      return token;
    } }),
  definition({ key: PERSONAL_COMPOSIO_LABEL, label: "Personal Composio label", kind: "text",
    doors: { ...ON_ADMIN, command: { excluded: LABEL_NOT_HERE }, tool: labelOnTool },
    description: "A note telling your Composio accounts apart; never the key itself.",
    parse(raw) {
      if (typeof raw !== "string") throw invalid("The label is text.");
      return raw.trim().slice(0, 80);
    } }),
]);

// ── The writer ────────────────────────────────────────────────────────────────────────────────
const TOGGLE_EVENTS: Record<string, string> = {
  [PERSONAL_NUDGES]: "user_nudges_changed", [PERSONAL_FOLLOWUP_DIGESTS]: "user_followup_digests_changed",
  [PERSONAL_REPLY_MENTIONS]: "user_reply_mentions_changed", [PERSONAL_VOICE_AUTO_START]: "user_voice_auto_start_changed",
};

/** Plans and stores every personal setting: the one code that writes these fields. */
export const personalWriter: SettingWriter = {
  async plan({ changes, target, door, ctx }) {
    const userId = String(target.userId || "");
    const user = await userOf(ctx);
    const values = new Map<string, SettingValue>(changes.map((change) => [change.definition.key, change.value]));
    const token = values.get(PERSONAL_COMPOSIO_TOKEN);
    if (typeof token === "string" && token && (getComposioMode as () => string)() === "sdk") throw invalid(COMPOSIO_SDK_REFUSAL);
    // The label goes with the token: a removed account leaves no note behind.
    const removing = values.has(PERSONAL_COMPOSIO_TOKEN) && token === "";
    if (removing) values.set(PERSONAL_COMPOSIO_LABEL, "");
    const keys = [...values.keys()];
    const diffs = (before: UserRecord, after: UserRecord): OutcomeDiff[] => keys.map((key) => ({ key, from: storedValue(before, key), to: storedValue(after, key) }));
    // Who changed it, when that is not the person (the admin dashboard).
    const actor = door.actor.accountId === userId ? {} : { actor: door.actor.accountId || "admin-ui" };
    return {
      stored: keys.map((key) => ({ field: FIELD[key], setting: key, value: storedValue(user, key) })),
      storedIn: (current) => Object.fromEntries(keys.map((key) => [FIELD[key], storedValue(current, key)])),
      preview: keys.map((key) => ({ key, from: storedValue(user, key), to: values.get(key) })),
      person: {
        patch(current) {
          if (!keys.length) return null;
          const patch: UserRecord = {};
          const voice: Record<string, unknown> = {};
          for (const [key, value] of values) {
            if (VOICE_FIELDS[key]) voice[VOICE_FIELDS[key]] = value;
            else patch[FIELD[key]] = value;
          }
          if (Object.keys(voice).length) patch.voicePreferences = { ...prefs(current), ...voice };
          return patch;
        },
        outcomes: diffs,
        events(_before, after) {
          const rows: { event: string; fields: Record<string, unknown> }[] = [];
          for (const key of keys) if (TOGGLE_EVENTS[key]) rows.push({ event: TOGGLE_EVENTS[key], fields: { author: userId, enabled: storedValue(after, key) === true, ...actor } });
          if (keys.some((key) => VOICE_FIELDS[key])) {
            const voice = prefs(after);
            rows.push({ event: "user_voice_preferences_changed", fields: { author: userId, language: Boolean(voice.language), style: voice.style, patience: voice.patience,
              instructions: str(voice.instructions).length, provider: voice.provider || "default", taskSpeed: voice.taskSpeed, voiceCommands: voice.voiceCommands,
              muteWords: Boolean(voice.muteWords), unmuteWords: Boolean(voice.unmuteWords), ...actor } });
          }
          if (values.has(PERSONAL_COMPOSIO_TOKEN) || values.has(PERSONAL_COMPOSIO_LABEL)) {
            rows.push({ event: removing ? "user_connection_removed" : "user_connection_updated", fields: { user: userId, connection: "composio", ...actor } });
          }
          return rows;
        },
      },
      // A removed token stops working now in every run that relays it, not when its capability expires.
      ...(removing ? { effects: async () => { (revokeRemoteMcpsForAuthor as (authorId: string) => void)(userId); } } : {}),
    };
  },
};
