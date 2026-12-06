// Activation reactions: which emoji reactions start a turn, one list per chat system.
//
// Each chat system names its reactions differently (Slack shortcodes, Google Chat Unicode emoji,
// Teams reaction IDs or Unicode) and has its own stop and acknowledgement controls, so each one
// declares a rule here and the validation reads the rule. Nothing below compares a chat system's
// id: a new chat system adds a rule.
//
// Pure module: config/settings.js loads it at the root of boot, so it imports only configuration
// (never src/platforms/registry.js, the database or a chat system's folder).
import { gatewaySettingField } from "./gateway-settings.ts";
import { DEFAULT_TEAMS_ACTIVATION_REACTIONS, teamsReactionKey } from "./chat-config/teams-reactions.ts";

/** What a reaction name must look like: a shortcode (`robot_face`), one Unicode emoji, or either. */
export type MentionReactionSyntax = "shortcode" | "unicode" | "shortcode-or-unicode";

export interface MentionReactionRule {
  /** The gateway setting that holds this chat system's list. */
  readonly field: string;
  /** The list used when nothing (valid) is stored. */
  readonly defaults: readonly string[];
  /** How a typed string is split into entries. */
  readonly split: RegExp;
  /** Lower-case the name and unwrap `:shortcode:`. */
  readonly caseFold: boolean;
  readonly syntax: MentionReactionSyntax;
  /** This chat system's own stop/acknowledgement controls, beyond the shared ones. */
  isControl(name: string): boolean;
  /** Read a stored list verbatim (trimmed, unwrapped, lower-cased) instead of re-validating it. */
  readonly preserveStoredList: boolean;
}

// The settings table declares a list's default where it has one (./gateway-settings.ts).
const declaredDefault = (field: string, fallback: readonly string[] = []): readonly string[] => {
  const value = gatewaySettingField(field)?.default;
  return Array.isArray(value) ? value : fallback;
};

const SLACK_STOP_REACTIONS = new Set(["x", "no_entry", "no_entry_sign", "raised_hand", "hand", "raised_back_of_hand", "palm_up_hand", "no_good"]);

// Activation reactions are independent for each chat surface. Keep the existing Slack key
// so older installations and callers retain their own configuration.
export const MENTION_REACTION_RULES: Readonly<Record<string, MentionReactionRule>> = Object.freeze({
  slack: Object.freeze({
    field: "mentionReactions",
    defaults: declaredDefault("mentionReactions"),
    split: /[\s,]+/,
    caseFold: true,
    syntax: "shortcode",
    isControl: (name: string) => SLACK_STOP_REACTIONS.has(name),
    // Preserve existing Slack selections verbatim through an upgrade. New API writes are
    // validated below; its established handler still gives stop/ack controls precedence.
    preserveStoredList: true,
  }),
  msteams: Object.freeze({
    field: "teamsMentionReactions",
    defaults: DEFAULT_TEAMS_ACTIVATION_REACTIONS,
    split: /,/,
    caseFold: true,
    syntax: "shortcode-or-unicode",
    isControl: (name: string) => teamsReactionKey(name).startsWith("control:") || ["stop", "ack"].includes(name) || /^(?:1f6d1|2705)_[a-z0-9_]+$/.test(name),
    preserveStoredList: false,
  }),
  googlechat: Object.freeze({
    field: "googleChatMentionReactions",
    defaults: declaredDefault("googleChatMentionReactions"),
    split: /,/,
    caseFold: false,
    syntax: "unicode",
    isControl: () => false,
    preserveStoredList: false,
  }),
});

// Stop and acknowledgement on every chat system: never an activation reaction.
const CONTROL_REACTIONS = new Set([
  "🛑", "✅", "stopsign", "stop_sign", "octagonal_sign", "2705_whiteheavycheckmark", "white_check_mark",
]);
const REACTION_GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });
const UNICODE_REACTION_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u200D\uFE0F\uFE0E\u20E3]|[0-9#*]\uFE0F?\u20E3)+$/u;
const SHORTCODE_RE = /^[a-z0-9_+-]+$/;

function isUnicodeReaction(value: string): boolean {
  return UNICODE_REACTION_RE.test(value) && [...REACTION_GRAPHEMES.segment(value)].length === 1
    && !value.endsWith("\u200D")
    && (/\p{Extended_Pictographic}/u.test(value) || /^(?:\p{Regional_Indicator}){2}$/u.test(value) || /^[0-9#*]\uFE0F?\u20E3$/u.test(value));
}

const SYNTAX_ACCEPTS: Readonly<Record<MentionReactionSyntax, (name: string) => boolean>> = Object.freeze({
  shortcode: (name: string) => SHORTCODE_RE.test(name),
  unicode: (name: string) => isUnicodeReaction(name),
  "shortcode-or-unicode": (name: string) => SHORTCODE_RE.test(name) || isUnicodeReaction(name),
});

function ruleFor(platform: string): MentionReactionRule | undefined {
  return Object.hasOwn(MENTION_REACTION_RULES, platform) ? MENTION_REACTION_RULES[platform] : undefined;
}

/** The admin's list for one chat system, cleaned; throws a message naming the setting. */
export function validateMentionReactions(value: unknown, platform = "slack"): string[] {
  const rule = ruleFor(platform);
  if (!rule) throw new Error("Unknown reaction platform");
  const { field } = rule;
  if (!(Array.isArray(value) || typeof value === "string")) throw new Error(`${field} must be an array of strings or a comma-separated string`);
  // Bound before splitting so a single oversized input cannot inflate the validation work.
  if (typeof value === "string" && (value.length > 2020 || /\p{Cc}/u.test(value))) throw new Error(`${field} is too long or contains a control character`);
  const entries: unknown[] = Array.isArray(value) ? value : value.split(rule.split);
  if (entries.length > 20 || entries.some((entry) => typeof entry !== "string")) throw new Error(`${field} must contain at most 20 strings`);
  const clean: string[] = [];
  for (const entry of entries as string[]) {
    if (entry.length > 100 || /[\p{Cc}<>\x26\x60"'\u200B\u200C\u202A-\u202E\u2060-\u206F]/u.test(entry)) throw new Error(`${field} contains an invalid emoji`);
    let name = entry.trim();
    if (!name) continue;
    if (rule.caseFold) name = name.toLowerCase().replace(/^:([a-z0-9_+-]+):$/, "$1");
    const unicode = name.replace(/[\uFE0F\uFE0E]/g, "");
    if (CONTROL_REACTIONS.has(unicode) || rule.isControl(name)) throw new Error(`${field} cannot use a stop or acknowledgement reaction`);
    if (!SYNTAX_ACCEPTS[rule.syntax](name)) throw new Error(`${field} contains an invalid emoji`);
    clean.push(name);
  }
  return [...new Set(clean)];
}

/** The effective list for one chat system from stored settings; an unknown one reads Slack's. */
export function mentionReactionsFromSettings(storedSettings: Readonly<Record<string, unknown>>, platform = "slack"): string[] {
  const resolved = ruleFor(platform) ? platform : "slack";
  const rule = MENTION_REACTION_RULES[resolved];
  if (rule.preserveStoredList) {
    const stored = storedSettings[rule.field];
    if (Array.isArray(stored)) {
      const clean = stored.map((entry) => String(entry).trim().replace(/^:|:$/g, "").toLowerCase()).filter(Boolean);
      if (clean.length) return clean;
    }
    return [...rule.defaults];
  }
  try {
    const clean = validateMentionReactions(storedSettings[rule.field] ?? [], resolved);
    if (clean.length) return clean;
  } catch { /* Invalid hand-edited configuration falls back to the safe platform default. */ }
  return [...rule.defaults];
}
