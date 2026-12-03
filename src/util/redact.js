const SECRET_PATTERNS = [
  /\b(xox[baprse]-)[A-Za-z0-9-]+/gi, // incl. xoxe- rotation/refresh tokens
  /\b(sk-(?:proj-)?)[A-Za-z0-9_-]{12,}/gi,
  /\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi,
  /([?&](?:token|key|secret|signature)=)[^&\s]+/gi,
  // Composio tokens ride the x-consumer-api-key header and have no recognizable value prefix —
  // redact by name association wherever a header/config object gets stringified into a log.
  /((?:x-consumer-api-key|x-api-key)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~-]+/gi,
  /(hooks\.slack\.com\/services\/)[A-Za-z0-9\/]+/gi, // Slack webhook URLs grant post access
  // Bare JWTs: OAuth access/id tokens (the shape every engine credential store holds) carry no
  // prefix and no header name once a CLI echoes one into an error line.
  /\b(eyJ)[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]+/g,
];

export function redactLogValue(value) {
  let text = typeof value === "string" ? value : value instanceof Error ? value.stack || value.message : String(value);
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, "$1[REDACTED]");
  return text;
}

export function installConsoleRedaction(target = console) {
  for (const level of ["log", "warn", "error", "info"]) {
    const original = target[level]?.bind(target);
    if (!original) continue;
    target[level] = (...args) => original(...args.map(redactLogValue));
  }
}

// ── Exact-value redaction ────────────────────────────────────────────────────
// The patterns above redact by SHAPE and by NAME association, which covers the credentials whose
// format we know. A channel's own environment secrets (config/channel-env.js) have no shape we can
// recognise — they are whatever the provider issues — so they are redacted by value instead.
//
// Why this exists at all: the secrets UI is write-only, but write-only in the UI is not write-only
// at runtime. Anyone who can set a secret in a bash/auto channel can also get the agent to
// `printenv` it, and a CLI that fails will happily echo a token into its own error line. This
// closes the accidental case and the lazy deliberate one; it cannot stop a user who base64s the
// value first, and nothing at this layer could.
// Below this length a "secret" is more likely to be a substring of ordinary prose than the thing
// we meant to hide, and replacing it would mangle the answer to protect nothing. Both forms use
// the same floor so the stream and the final content can never disagree about what was redacted —
// finalize() checks that the streamed text is a prefix of the final content.
export const MIN_REDACTABLE_LENGTH = 8;

// ── Egress placeholders ──────────────────────────────────────────────────────
// A proxy-mode container holds PLACEHOLDERS instead of hidden secrets (gateway/egress/
// placeholders.js: `cgph_<scope letter><32 base32>`, possibly wrapped as `sk-ant-oat01-cgph_…` or
// as a JWT's signature). A placeholder is worthless outside the container, but it still names a
// hidden credential, and the output contract is that a hidden secret reads `[REDACTED]` wherever a
// person sees it — in the stream, the final reply, events, stored answers and job logs — whichever
// form the process held. The run's own placeholders also ride in its exact-value list (grants.js
// resolveEgressRunEnv), which covers the shapes without the `cgph_` text (`sbp_<hex>`); this
// pattern covers every other core — engine relay tokens, a nested CLI login, an older run's — with
// no inventory at all. The boundary is the one the egress detector uses: a core glued to a longer
// alphanumeric run is not a placeholder. Kept inline (no import): this file is also shipped as
// source into a detached container job's log wrapper (background-shell-log.js).
//
// The Supabase hex shape `sbp_c9f0c9f<scope digit><32 hex>` (egress/hex-placeholder.ts) carries no
// `cgph_` text, so it is matched by its marker as well: a hex placeholder of ANY scope is caught,
// not only one in this run's list. A wrapped token keeps its visible wrapper (`sk-ant-oat01-`,
// or a JWT's header and payload — the real token's claims, not a credential); the core is hidden.
const PLACEHOLDER_SOURCE = "(?<![A-Za-z0-9])(?:cgph_[ocpr][a-z2-7]{32}|sbp_c9f0c9f[1-4][0-9a-f]{32})";
const PLACEHOLDER_LENGTH = 44; // the longer form: "sbp_" + 40 hex digits (a core is 38)
// A suffix that could still GROW into a placeholder core: the stream holds it back like a pending
// secret prefix. Only a suffix that starts at a word boundary qualifies, so prose ending in "…c"
// mid-word ("magic") is never held.
const literalThen = (t, literal, rest) => (t.length <= literal.length ? literal.startsWith(t) : t.startsWith(literal) && rest(t.slice(literal.length)));
const corePrefix = (t) => literalThen(t, "cgph_", (r) => /^(?:[ocpr][a-z2-7]{0,31})?$/.test(r));
function couldGrowIntoPlaceholder(t) {
  return corePrefix(t) || literalThen(t, "sbp_c9f0c9f", (r) => /^(?:[1-4][0-9a-f]{0,31})?$/.test(r));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isWordChar = (ch) => /[A-Za-z0-9]/.test(ch || "");

function redactableValues(values) {
  return [...new Set(values)].filter((v) => typeof v === "string" && v.length >= MIN_REDACTABLE_LENGTH).sort((a, b) => b.length - a.length);
}

// One matcher for both forms, so the stream and the whole-text redaction can never disagree about
// what was redacted: exact values longest first, then any placeholder core.
function redactionPattern(secrets) {
  return new RegExp([...secrets.map(escapeRe), PLACEHOLDER_SOURCE].join("|"), "g");
}

// A run redacts every event field with the same values: compile each distinct list once. Keyed by
// CONTENT, never by the array object — a run appends credentials to its list after resolving them.
const patternCache = new Map();
const PATTERN_CACHE_MAX = 32;

function cachedPattern(values) {
  const secrets = redactableValues(Array.isArray(values) ? values : []);
  const key = secrets.join("\u0000");
  let re = patternCache.get(key);
  if (!re) {
    re = redactionPattern(secrets);
    if (patternCache.size >= PATTERN_CACHE_MAX) patternCache.delete(patternCache.keys().next().value);
    patternCache.set(key, re);
  }
  return re;
}

export function redactSecretValues(text, values = []) {
  const out = typeof text === "string" ? text : String(text ?? "");
  if (!out) return out;
  return out.replace(cachedPattern(values), "[REDACTED]");
}

// Streaming form for the delta path. Redacting each chunk independently would miss any value split
// across two chunks — which is the common case, since the model streams a token at a time. Holds
// back ONLY the tail that could still become a match: the longest suffix of the text so far that is
// a proper prefix of some secret (or of a placeholder core). Ordinary prose never begins a
// credential, so the holdback is normally zero and the live reply keeps pace with the model.
//
// It used to hold back a flat (longest secret - 1) characters instead. With a 93-character GitHub
// token in a channel's secrets, every live Slack reply therefore trailed the model by ~92
// characters and only caught up when the run ended — a sentence written just before a tool call
// stayed cut off mid-word for the whole tool run, which read as an answer that had died.
//
// Same algorithm as the egress response scrubber (`gateway/egress/scrub.js`): a match that STARTS
// before the emit boundary is replaced whole even when it reaches past it, so a short secret that
// ends inside a longer secret's pending prefix is never split by the boundary; a complete short
// secret that is itself a prefix of a longer one stays pending until the longer one is decided.
export function createSecretRedactor(values = []) {
  const secrets = redactableValues(values);
  // Longest first in the alternation, so the longer of two overlapping values wins at one index.
  const re = redactionPattern(secrets);
  // The length of the longest suffix of `s` that is a PROPER prefix of some secret or placeholder.
  // `before` is the raw character emitted just ahead of `s` (the placeholder boundary looks at it).
  const holdback = (s, before) => {
    let best = 0;
    for (const secret of secrets) {
      for (let k = Math.min(secret.length - 1, s.length); k > best; k -= 1) {
        if (s.charCodeAt(s.length - k) === secret.charCodeAt(0) && secret.startsWith(s.slice(s.length - k))) {
          best = k;
          break;
        }
      }
    }
    for (let k = Math.min(PLACEHOLDER_LENGTH - 1, s.length); k > best; k -= 1) {
      const start = s.length - k;
      if (s[start] !== "c" && s[start] !== "s") continue;
      if (isWordChar(start ? s[start - 1] : before)) continue;
      if (couldGrowIntoPlaceholder(s.slice(start))) {
        best = k;
        break;
      }
    }
    return best;
  };
  let pending = "";
  // The last raw character already emitted: a placeholder's boundary is decided against it, exactly
  // as whole-text redaction decides it against the character before.
  let before = "";
  const redactOut = (text, final) => {
    const limit = final ? text.length : text.length - holdback(text, before);
    // Match over one character of emitted context so the placeholder lookbehind sees what the
    // whole text would show there; positions below are relative to `text`.
    const scan = before + text;
    const offset = before.length;
    let out = "";
    let last = 0;
    re.lastIndex = offset;
    for (let m = re.exec(scan); m; m = re.exec(scan)) {
      const index = m.index - offset;
      if (index >= limit) break;
      out += text.slice(last, index) + "[REDACTED]";
      last = index + m[0].length;
    }
    const cut = Math.max(last, limit);
    out += text.slice(last, cut);
    if (cut > 0) before = text[cut - 1];
    pending = text.slice(cut);
    return out;
  };
  return {
    push(chunk) {
      return redactOut(pending + (typeof chunk === "string" ? chunk : String(chunk ?? "")), false);
    },
    flush() {
      const rest = redactOut(pending, true);
      pending = "";
      return rest;
    },
  };
}

// Event payloads and provider-error details can contain the same echoed values as reply text.
// Preserve their structure and the original object; redact only strings that can reach a surface.
export function redactSecretFields(value, values = [], seen = new WeakMap()) {
  if (typeof value === "string") return redactSecretValues(value, values);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
  const copy = Array.isArray(value) ? [] : {};
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(copy, key, { value: redactSecretFields(item, values, seen), enumerable: true, writable: true, configurable: true });
  }
  return copy;
}
