// Plain-text triggers: words a person types to address the agent without the surface's own
// mention control ("@atlas", "#atlas"). Platform-neutral matching only; a surface decides which of
// its messages are checked (src/platforms/googlechat/text-triggers.js reads Google Chat's).
const MAX_TRIGGERS = 10;
const MAX_TRIGGER_LENGTH = 60;

// The configured trigger words: "@atlas, #atlas". Each must carry its own prefix; a bare word would
// fire on every sentence that names the app. Normalized to lower case, deduplicated and bounded.
export function parseTextTriggers(value) {
  const list = Array.isArray(value) ? value : String(value || "").split(/[,\n]/);
  const out = [];
  for (const raw of list) {
    const word = String(raw || "").trim().toLowerCase();
    if (!/^[@#]\S/.test(word) || word.length > MAX_TRIGGER_LENGTH || /[\u0000-\u001f]/.test(word)) continue;
    if (!out.includes(word)) out.push(word);
    if (out.length >= MAX_TRIGGERS) break;
  }
  return out;
}

// "@<name>" and "#<name>" for an app display name ("Atlas" → "@atlas", "#atlas").
export function defaultTextTriggers(appDisplayName) {
  const name = String(appDisplayName || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!name || name.length > MAX_TRIGGER_LENGTH - 1) return [];
  return [`@${name}`, `#${name}`];
}

const escapeRe = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Whole word, case-insensitive: "@atlas," and "(#Atlas)" match; "@atlassian", "me@atlas.io" and
// "x#atlas" do not. A word character, "@", "#" or "." before the trigger means it is inside
// another token; a letter, digit, "_" or "-" after it — or a "." followed by one — means the name
// continues ("@atlas." at the end of a sentence still counts).
function triggerPattern(word) {
  return new RegExp(`(^|[^\\p{L}\\p{N}_@#.])${escapeRe(word)}(?![\\p{L}\\p{N}_-])(?!\\.[\\p{L}\\p{N}_])`, "iu");
}

export function matchTextTrigger(text, triggers = []) {
  const value = String(text || "");
  if (!value) return "";
  for (const word of triggers) if (triggerPattern(word).test(value)) return word;
  return "";
}

// The prompt the model reads: the text with every trigger occurrence removed and spacing tidied.
export function stripTextTriggers(text, triggers = []) {
  let value = String(text || "");
  for (const word of triggers) value = value.replace(new RegExp(triggerPattern(word).source, "giu"), "$1");
  return value.replace(/[ \t]{2,}/g, " ").replace(/^[\s,:;-]+/, "").trim();
}
