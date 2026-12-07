// Activation-reaction validation moved out of config/settings.js into a rule table
// (src/config/mention-reactions.ts). This pins the move: the PREVIOUS implementation is copied
// below verbatim and every input (the settings tests' fixtures plus generated shortcode, Unicode,
// ZWJ, flag, keycap, skin-tone, control and malformed inputs) must be accepted or refused exactly
// as before, with the same cleaned list or the same message, on all three chat systems. The
// stored-settings reader and the Teams activation fingerprint are compared the same way.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { validateMentionReactions, mentionReactionsFromSettings, MENTION_REACTION_RULES } = await import("../src/config/mention-reactions.ts");
const { teamsReactionKey, teamsActivationFingerprint } = await import("../src/config/chat-config/teams-reactions.ts");
const settings = await import("../src/config/settings.js");

// ── The previous implementation (config/settings.js before the move), copied unchanged ──
const OLD_FIELDS: Record<string, string> = Object.freeze({
  slack: "mentionReactions", msteams: "teamsMentionReactions", googlechat: "googleChatMentionReactions",
});
const OLD_DEFAULTS: Record<string, readonly string[]> = Object.freeze({
  slack: ["robot_face"], msteams: ["hearteyesrobot", "alien", "like", "smilerobot"], googlechat: ["🤖"],
});
const OLD_CONTROL_REACTIONS = new Set([
  "🛑", "✅", "stopsign", "stop_sign", "octagonal_sign", "2705_whiteheavycheckmark", "white_check_mark",
]);
const OLD_SLACK_STOP_REACTIONS = new Set(["x", "no_entry", "no_entry_sign", "raised_hand", "hand", "raised_back_of_hand", "palm_up_hand", "no_good"]);
const OLD_GRAPHEMES = new Intl.Segmenter("en", { granularity: "grapheme" });
const OLD_UNICODE_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u200D\uFE0F\uFE0E\u20E3]|[0-9#*]\uFE0F?\u20E3)+$/u;

function oldIsUnicodeReaction(value: string) {
  return OLD_UNICODE_RE.test(value) && [...OLD_GRAPHEMES.segment(value)].length === 1
    && !value.endsWith("\u200D")
    && (/\p{Extended_Pictographic}/u.test(value) || /^(?:\p{Regional_Indicator}){2}$/u.test(value) || /^[0-9#*]\uFE0F?\u20E3$/u.test(value));
}

function oldValidate(value: any, platform = "slack") {
  if (!Object.hasOwn(OLD_FIELDS, platform)) throw new Error("Unknown reaction platform");
  const field = OLD_FIELDS[platform];
  if (!(Array.isArray(value) || typeof value === "string")) throw new Error(`${field} must be an array of strings or a comma-separated string`);
  if (typeof value === "string" && (value.length > 2020 || /\p{Cc}/u.test(value))) throw new Error(`${field} is too long or contains a control character`);
  const entries = Array.isArray(value) ? value : value.split(platform === "slack" ? /[\s,]+/ : /,/);
  if (entries.length > 20 || entries.some((entry: unknown) => typeof entry !== "string")) throw new Error(`${field} must contain at most 20 strings`);
  const clean = [];
  for (const entry of entries) {
    if (entry.length > 100 || /[\p{Cc}<>\x26\x60"'\u200B\u200C\u202A-\u202E\u2060-\u206F]/u.test(entry)) throw new Error(`${field} contains an invalid emoji`);
    let name = entry.trim();
    if (!name) continue;
    if (platform !== "googlechat") name = name.toLowerCase().replace(/^:([a-z0-9_+-]+):$/, "$1");
    const unicode = name.replace(/[\uFE0F\uFE0E]/g, "");
    if (OLD_CONTROL_REACTIONS.has(unicode) || (platform === "slack" && OLD_SLACK_STOP_REACTIONS.has(name))
      || (platform === "msteams" && (teamsReactionKey(name).startsWith("control:") || ["stop", "ack"].includes(name) || /^(?:1f6d1|2705)_[a-z0-9_]+$/.test(name)))) throw new Error(`${field} cannot use a stop or acknowledgement reaction`);
    const code = /^[a-z0-9_+-]+$/.test(name);
    if ((platform === "slack" && !code) || (platform === "googlechat" && !oldIsUnicodeReaction(name))
      || (platform === "msteams" && !code && !oldIsUnicodeReaction(name))) throw new Error(`${field} contains an invalid emoji`);
    clean.push(name);
  }
  return [...new Set(clean)];
}

function oldFromSettings(storedSettings: Record<string, unknown>, platform = "slack") {
  const resolved = Object.hasOwn(OLD_FIELDS, platform) ? platform : "slack";
  if (resolved === "slack") {
    const stored = storedSettings.mentionReactions;
    if (Array.isArray(stored)) {
      const clean = stored.map((entry) => String(entry).trim().replace(/^:|:$/g, "").toLowerCase()).filter(Boolean);
      if (clean.length) return clean;
    }
    return [...OLD_DEFAULTS.slack];
  }
  try {
    const clean = oldValidate(storedSettings[OLD_FIELDS[resolved]] ?? [], resolved);
    if (clean.length) return clean;
  } catch { /* falls back */ }
  return [...OLD_DEFAULTS[resolved]];
}

// ── Inputs ──
const SHORTCODES = ["robot_face", "rocket", "wave", "alien", "like", "smilerobot", "hearteyesrobot", "heart", "robot", "+1", "-1", "thumbsup",
  "white_check_mark", "octagonal_sign", "stop_sign", "stopsign", "stop", "ack", "x", "no_entry", "no_entry_sign", "raised_hand", "hand",
  "raised_back_of_hand", "palm_up_hand", "no_good", "1f680_rocket", "1f6d1_stopsign", "2705_tick", "2705_whiteheavycheckmark",
  "1f47d_extraterrestrialalien", "1f44d_thumbsup-tone3", "like-tone2", "d800_surrogate", "110000_toobig", "skin-tone-2", "a_b+c-d", "UPPER", "MiXeD_Case"];
const UNICODE = ["🤖", "👽", "🚀", "👍", "👍🏾", "👍🏻", "❤\uFE0F", "❤", "❤\uFE0E", "🛑", "✅", "✅\uFE0F", "🛑\uFE0F", "😍", "🙂", "⭐", "☺", "☺\uFE0F", "🏻", "🇷", "🇷🇴", "🇺🇸", "🇷🇴🇺🇸",
  "🏳\uFE0F\u200D🌈", "🏴\u200D☠\uFE0F", "👨\u200D💻", "👩\u200D👩\u200D👧\u200D👦", "🧑🏽\u200D🚀", "👨\u200D💻\u200D", "\u200D", "\uFE0F", "\uFE0E", "🤖\u200D", "👽🤖", "1\uFE0F\u20E3", "1\u20E3", "#\uFE0F\u20E3", "*\u20E3", "0\uFE0F\u20E3", "9\u20E3", "1", "#",
  "©\uFE0F", "™", "a", "é", "日本", "🤖a", "a🤖", "\u20E3", "🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"];
const WRAPPED = [...SHORTCODES.slice(0, 12).map((name) => `:${name}:`), ":ROCKET:", ":ALIEN:", ":alien", "alien:", ":alien::", "::alien::", ":robot_face:", ":white_check_mark:", ":octagonal_sign:", ":like-tone2:", ":🤖:"];
const MALFORMED = ["", " ", "  ,  ", ",", ",,,", "<script>", "a<b", "a>b", "a&b", "a`b", "a\"b", "a'b", "alien\n", "al\tien", "a\u200Bb", "a\u200Cb", "a\u202Eb", "a\u2060b",
  "x".repeat(100), "x".repeat(101), "\u0007", "robot face", " robot_face ", "robot_face,rocket", "robot_face rocket", "robot_face, rocket", "🤖,🚀", "🤖, 🚀", "🤖 🚀",
  "alien, like", "👍, :ALIEN:, 👽", "rocket,,wave", "a".repeat(2021), `${"a,".repeat(1010)}a`];
const NON_STRINGS: unknown[] = [null, undefined, 5, 0, true, {}, { 0: "alien" }, ["alien", 7], [null], [["alien"]], Array(21).fill("alien"), Array(20).fill("alien"), [], [""], ["  "]];

function* generated(): Generator<unknown> {
  for (const value of [...SHORTCODES, ...UNICODE, ...WRAPPED, ...MALFORMED]) {
    yield value;
    yield [value];
  }
  yield* NON_STRINGS;
  // Combinations: deterministic pseudo-random lists and separated strings mixing every family.
  const pool = [...SHORTCODES, ...UNICODE, ...WRAPPED];
  let seed = 20261206;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
  const separators = [",", ", ", " ", "  ", ", ", "　", ";"];
  for (let i = 0; i < 120; i += 1) {
    const size = 1 + (next() % 6);
    const items = Array.from({ length: size }, () => pool[next() % pool.length]);
    yield i % 2 ? items : items.join(separators[next() % separators.length]);
  }
}

const outcome = (fn: () => string[]) => {
  try { return { ok: true, value: fn() }; } catch (error) { return { ok: false, message: (error as Error).message }; }
};

test("validateMentionReactions accepts and refuses every input exactly as before, on all three chat systems", () => {
  const inputs = [...generated()];
  assert.ok(inputs.length >= 200, `${inputs.length} inputs`);
  let accepted = 0, refused = 0;
  for (const platform of ["slack", "msteams", "googlechat", "teams", "", "__proto__", "toString"]) {
    for (const value of inputs) {
      const before = outcome(() => oldValidate(value, platform));
      const after = outcome(() => validateMentionReactions(value, platform));
      assert.deepEqual(after, before, `${platform}: ${JSON.stringify(value)}`);
      if (before.ok) accepted += 1; else refused += 1;
    }
  }
  // Both outcomes are well represented, so the comparison is not vacuous.
  assert.ok(accepted > 200 && refused > 200, `${accepted} accepted, ${refused} refused`);
  // The default chat system is unchanged too.
  for (const value of inputs) assert.deepEqual(outcome(() => validateMentionReactions(value)), outcome(() => oldValidate(value)));
});

test("the stored-settings reader resolves every chat system's list and default as before", () => {
  const stored: Record<string, unknown>[] = [{}, { mentionReactions: null }, { mentionReactions: [] }, { mentionReactions: ["", " :: "] }];
  const values = [...generated()];
  for (let i = 0; i < values.length; i += 1) {
    stored.push({ mentionReactions: values[i], teamsMentionReactions: values[(i + 7) % values.length], googleChatMentionReactions: values[(i + 13) % values.length] });
  }
  for (const platform of ["slack", "msteams", "googlechat", "unknown", "__proto__"]) {
    for (const entry of stored) assert.deepEqual(mentionReactionsFromSettings(entry, platform), oldFromSettings(entry, platform), `${platform}: ${JSON.stringify(entry)}`);
  }
  for (const entry of stored.slice(0, 20)) assert.deepEqual(mentionReactionsFromSettings(entry), oldFromSettings(entry));
});

test("the defaults, the Teams activation fingerprint and the settings re-exports are unchanged", () => {
  for (const platform of ["slack", "msteams", "googlechat"]) {
    assert.deepEqual([...MENTION_REACTION_RULES[platform].defaults], OLD_DEFAULTS[platform]);
    assert.equal(MENTION_REACTION_RULES[platform].field, OLD_FIELDS[platform]);
  }
  assert.equal(teamsActivationFingerprint(), '["alien","hearteyesrobot","like","smilerobot"]');
  assert.equal(teamsActivationFingerprint(mentionReactionsFromSettings({}, "msteams")), teamsActivationFingerprint(oldFromSettings({}, "msteams")));
  for (const list of [["alien", "like"], ["👍", ":ALIEN:", "👽"], ["🚀"], ["1f680_rocket", "rocket"]]) {
    const stored = { teamsMentionReactions: list };
    assert.equal(teamsActivationFingerprint(mentionReactionsFromSettings(stored, "msteams")), teamsActivationFingerprint(oldFromSettings(stored, "msteams")));
  }
  assert.equal(settings.validateMentionReactions, validateMentionReactions);
  assert.equal(settings.mentionReactionsFromSettings, mentionReactionsFromSettings);
});

test("config/settings.js still loads first in a fresh process (no import cycle through the moved modules)", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('./src/config/settings.js'); process.stdout.write('loaded')"], { cwd: root, env: process.env, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "loaded");
});

test("the reaction rules write invisible characters as escapes, and no source file holds a raw bidirectional control", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  // Zero-width, joiner, variation-selector, keycap, bidi and tag characters are invisible in a
  // review: the validators spell every one as a \u escape so a reader sees what each class holds.
  const invisible = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\u20E3\uFEFF\u{E0000}-\u{E007F}]/u;
  for (const file of ["src/config/mention-reactions.ts", "src/config/chat-config/teams-reactions.ts", "test/mention-reactions-equivalence.test.ts"]) {
    const lines = readFileSync(`${root}/${file}`, "utf8").split("\n");
    const at = lines.findIndex((line) => invisible.test(line));
    assert.equal(at, -1, `${file}:${at + 1} holds a raw invisible character; write it as a \\u escape`);
  }
  const listed = spawnSync("git", ["ls-files", "-z", "--", "src", "test", "scripts", "ui"], { cwd: root, encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const bidi = /[\u202A-\u202E\u2066-\u2069]/u;
  const offenders = listed.stdout.split("\0").filter(Boolean).filter((file) => {
    try { return bidi.test(readFileSync(`${root}/${file}`, "utf8")); } catch { return false; }
  });
  assert.deepEqual(offenders, [], "raw bidirectional control characters (Trojan Source) in tracked source files");
});
