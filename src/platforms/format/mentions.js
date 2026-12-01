// Platform-neutral "@Display Name" → real mention resolution.
//
// This algorithm was written for Slack (src/slack/format.js) and is entirely generic apart from two
// things: the markup a resolved mention renders as, and which control sequences must be defanged
// first. Both are now parameters, so Google Chat (`<users/123>`) and Teams (`<at>Name</at>`) reuse
// the exact same matcher — including the streaming hold-back, which is subtle enough that a second
// copy would drift.
//
// The contract every platform inherits:
//   • only an EXACT directory match is rewritten (longest name wins, so "@Alex Doe" beats "@Alex")
//   • emails (foo@bar), mid-word "@", and text inside `inline code` are never touched
//   • the platform's broadcast words (@here/@channel/@all/@team) are never resolved as people
//   • model-authored control sequences are defanged BEFORE resolution, so the only live mentions in
//     the output are the ones this resolver inserted itself

import { createCodeSplitter, undecidedTail } from "./code-regions.ts";

// Chars that may precede an "@" that STARTS a mention. A word char before "@" means an email
// (foo@bar) or a mid-word "@", never a mention.
const MENTION_BOUNDARY = /[\s(\[{<>"'*_~,;:!?]/;
// A single name word: starts with a letter/number, then letters/numbers and common name punctuation
// (dot, apostrophe, hyphen, underscore). Unicode-aware so "José" / "O'Brien" / "Iuonuț" match.
const NAME_WORD = /^[\p{L}\p{N}][\p{L}\p{N}.'’\-_]*/u;

// Pull up to maxWords leading name-words out of `rest` (the text right after an "@"), returning each
// word's text and end offset so the caller can pick the longest run that matches a real user.
function leadingWords(rest, maxWords) {
  const words = [];
  let idx = 0;
  while (words.length < maxWords) {
    const m = rest.slice(idx).match(NAME_WORD);
    if (!m) break;
    words.push({ text: m[0], end: idx + m[0].length });
    idx += m[0].length;
    const sep = rest.slice(idx).match(/^[  ]/); // exactly one space between name words
    if (!sep) break;
    idx += 1;
  }
  return words;
}

// Index up to which `buf` is safe to emit: everything except a trailing "@…" that could still grow
// into a name. Holds back from the last boundary-"@" unless the name window has clearly closed (a
// newline follows, or enough whitespace-separated words have arrived that no longer name can match).
// The one name normalization every mention directory and matcher uses, on every chat system:
// NFC, whitespace (including no-break space) collapsed, trimmed, lower-cased.
export function normalizeName(s) {
  return String(s || "")
    .normalize("NFC")
    .replace(/[\s\u00a0]+/g, " ")
    .trim()
    .toLowerCase();
}

export function safeCut(buf, maxWords) {
  let p = -1;
  for (let i = buf.length - 1; i >= 0; i--) {
    if (buf[i] !== "@") continue;
    const prev = i === 0 ? "" : buf[i - 1];
    if (i === 0 || MENTION_BOUNDARY.test(prev)) {
      p = i;
      break;
    }
    // a non-boundary "@" (email) can't start a mention — keep scanning left
  }
  if (p === -1) return buf.length; // no pending mention → emit all
  const after = buf.slice(p + 1);
  if (/[\n\r]/.test(after)) return buf.length; // a newline ends the name — safe to resolve + emit
  const parts = after.split(/[  ]+/).filter(Boolean);
  const endsWithSpace = /[  ]$/.test(after);
  const completeWords = endsWithSpace ? parts.length : Math.max(0, parts.length - 1);
  if (completeWords >= maxWords) return buf.length; // no longer name can match → resolve + emit
  return p; // hold back the still-growing "@…"
}

// Build a resolver for one platform.
//   normalizeName  — the directory's name-normalizer (same function that built `dir.map`'s keys)
//   render         — (id, displayName) → the platform's live mention markup
//   defang         — neutralize model-authored control sequences before anything is resolved
//   broadcastNames — normalized names that are platform broadcasts, never people
//   defangProse    — optional: neutralize control sequences in text already known to be PROSE. When
//                    given, the stream splits code from prose across deltas (code-regions.ts) and
//                    leaves code byte-exact; otherwise `defang` sees each emitted slice whole.
/** @param {{ normalizeName: (name: string) => string, render: (id: string, name: string) => string,
 * defang?: (text: string) => string, defangProse?: ((text: string) => string) | null,
 * broadcastNames?: string[] }} options */
export function createMentionResolver({ normalizeName, render, defang = (t) => t, defangProse = null, broadcastNames = [] } = {}) {
  if (typeof normalizeName !== "function") throw new TypeError("createMentionResolver requires normalizeName()");
  if (typeof render !== "function") throw new TypeError("createMentionResolver requires render()");
  const reserved = new Set(broadcastNames.map((n) => normalizeName(n)));

  // Given the text after an "@", return the matched user id + the length consumed, or null. Tries
  // the longest run of words first so "@Alex Doe" beats a user literally named "Alex".
  function matchMention(rest, dir) {
    const words = leadingWords(rest, dir.maxWords);
    for (let k = words.length; k >= 1; k--) {
      const phrase = words.slice(0, k).map((w) => w.text).join(" ");
      // A dot can belong to a name (Dr. Smith, a.b) or end a sentence. Try the
      // exact spelling, then remove terminal dots one at a time, longest alias first.
      for (let candidate = phrase; candidate; candidate = candidate.endsWith(".") ? candidate.slice(0, -1) : "") {
        const key = normalizeName(candidate);
        if (!key || reserved.has(key)) continue;
        const id = dir.map.get(key);
        if (id) return { id, phrase: candidate, len: words[k - 1].end - (phrase.length - candidate.length) };
      }
    }
    return null;
  }

  function resolveSegment(seg, dir) {
    let out = "";
    let i = 0;
    while (i < seg.length) {
      const at = seg.indexOf("@", i);
      if (at === -1) {
        out += seg.slice(i);
        break;
      }
      out += seg.slice(i, at);
      const prev = at === 0 ? "" : seg[at - 1];
      if (at !== 0 && !MENTION_BOUNDARY.test(prev)) {
        out += "@"; // not a mention boundary (e.g. an email) — leave the "@" as-is
        i = at + 1;
        continue;
      }
      const hit = matchMention(seg.slice(at + 1), dir);
      if (hit) {
        out += render(hit.id, hit.phrase);
        i = at + 1 + hit.len;
      } else {
        out += "@";
        i = at + 1;
      }
    }
    return out;
  }

  // Rewrite "@Name" → the platform's mention markup, skipping `inline code` spans. `dir` is a
  // directory snapshot ({ map, maxWords }); with an empty/missing map the text is unchanged.
  function resolve(text, dir) {
    if (!text || !dir?.map?.size) return text || "";
    return text
      .split(/(`[^`]*`)/)
      .map((s) => (s.startsWith("`") && s.endsWith("`") ? s : resolveSegment(s, dir)))
      .join("");
  }

  // Streaming variant: a live stream appends the answer in arbitrary delta slices, so a single
  // "@Name" can straddle a chunk boundary. push() emits everything safe to send now (completed
  // mentions resolved) and keeps only a short trailing run that might still be growing into an
  // "@name"; flush() releases the remainder at the end of the stream.
  function stream(dir) {
    let buf = "";
    const maxWords = dir?.maxWords || 1;
    // Code-aware platforms track fences and code spans across the WHOLE stream, so a fence opened
    // in an earlier delta keeps its later contents byte-exact while prose is still defanged.
    const splitter = defangProse ? createCodeSplitter() : null;
    const render = (text) => splitter
      ? splitter.push(text).map((p) => (p.code ? p.text : resolve(defangProse(p.text), dir))).join("")
      : resolve(defang(text), dir);
    return {
      push(t) {
        buf += t || "";
        let cut = safeCut(buf, maxWords);
        if (splitter) {
          // A backtick run, backslash or "<" at the cut cannot be classified until the next
          // character arrives — hold it back with the rest.
          cut -= undecidedTail(buf.slice(0, cut));
        } else if (cut === buf.length && buf.endsWith("<")) {
          // A trailing "<" may be the start of a control sequence straddling two deltas — hold it
          // back so `defang` sees the full sequence in one piece.
          cut -= 1;
        }
        const emit = render(buf.slice(0, cut));
        buf = buf.slice(cut);
        return emit;
      },
      flush() {
        const out = render(buf);
        buf = "";
        return out;
      },
    };
  }

  return { resolve, stream, matchMention };
}

// A name → id directory built from a plain roster, for platforms whose member list is not Slack's.
//
// The Slack builder (slack/directory.js) applies two anti-mistagging rules that are not optional:
// a name two different people answer to is DROPPED rather than guessed, and a single-word key that
// is several people's first name is dropped too (so "@Sam" resolves to nobody while "@Sam Lee"
// still resolves exactly). Silence beats pinging the wrong colleague. Those rules live here as well
// so a Chat space or a Teams roster inherits them instead of quietly re-introducing the bug.
//
// `people` is [{ id, names: [...] }]; `normalizeName` is the platform's key normalizer (the Slack
// one is already platform-neutral and is what every caller passes).
const MAX_DIRECTORY_WORDS = 5;

export function buildNameDirectory(people, normalizeName) {
  const map = new Map();
  const ambiguous = new Set();
  const firstWords = new Map();
  for (const person of people || []) {
    const id = person?.id;
    if (!id) continue;
    for (const raw of person.names || []) {
      const key = normalizeName(raw);
      if (!key || ambiguous.has(key)) continue;
      const existing = map.get(key);
      if (existing && existing !== id) {
        map.delete(key);
        ambiguous.add(key);
        continue;
      }
      map.set(key, id);
      const first = key.split(" ")[0];
      if (!first) continue;
      if (!firstWords.has(first)) firstWords.set(first, new Set());
      firstWords.get(first).add(id);
    }
  }
  for (const key of [...map.keys()]) {
    if (key.includes(" ")) continue;
    if ((firstWords.get(key)?.size ?? 0) > 1) map.delete(key);
  }
  let maxWords = 1;
  for (const key of map.keys()) maxWords = Math.max(maxWords, key.split(" ").length);
  return { map, maxWords: Math.min(maxWords, MAX_DIRECTORY_WORDS) };
}
