// ─────────────────────────────────────────────────────────────────────────────────────────────
// PROPRIETARY — MAKEITFUTURE S.R.L. All rights reserved.
// This file is part of src/ee/ and is NOT covered by the Sustainable Use License in LICENSE.md.
// It is source-visible so operators can audit the license check; use requires a valid license
// key issued by the Licensor. See src/ee/LICENSE-EE.md and LICENSE.md §3.2 / §4.5.
// ─────────────────────────────────────────────────────────────────────────────────────────────
//
// The compiled-in facts of the licensing model: the platform URL, the tier defaults, and the
// canonical JSON encoding the signature is computed over. Signed limits can tighten registration
// caps and set monthly allowances; non-Enterprise registration has a compiled ceiling of 10
// channels and 10 users (docs/LICENSE-KEYS.md, "Changing the limits").
//
// `null` means UNLIMITED for Enterprise. Free keys have a compiled ceiling of 100
// active conversation threads per channel per UTC month. The legacy `conversations`
// field independently counts active channel IDs and keeps its ceiling of 100.
// A deployment without a key retains its one-active-channel evaluation allowance.

// One home for the base URL. Env wins over the compiled default; Settings (`platformUrl`) is
// copied into the env at boot and on save, exactly like the other UI-managed settings.
export const DEFAULT_PLATFORM_URL = "https://channelgate.dev";

// The configured base URL as written, for display. It is NOT necessarily one the daemon will call:
// platformBaseUrl() below is the only way to get an address to send a request to.
export function configuredPlatformUrl() {
  const raw = String(process.env.CHANNELGATE_PLATFORM_URL || "").trim() || DEFAULT_PLATFORM_URL;
  return raw.replace(/\/+$/, "");
}

// The license key itself rides the verification request, so the platform address must be one
// nobody on the path can read: https, or plain http only to this machine's own loopback (a local
// staging platform). Returns "" when the address is acceptable (an empty one means the compiled
// default), otherwise the plain sentence an admin sees. Checked when the setting is saved AND
// again before every request, because the environment can carry it without passing the save.
export function platformUrlProblem(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "The platform URL is not a valid address. Use an https:// address, or leave it empty for the default.";
  }
  if (url.username || url.password) return "The platform URL must not contain a user name or password.";
  if (url.search || url.hash) return "The platform URL must not contain a query (?) or a fragment (#).";
  if (url.protocol === "https:") return "";
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return "";
  return "The platform URL must start with https://, because the license key is sent to it. Plain http:// is accepted only for this machine's own loopback address (localhost, 127.0.0.1 or [::1]), for local testing.";
}

function isLoopbackHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

// The address a request may be sent to. THROWS when the configured one is refused (see
// platformUrlProblem): every caller builds its request inside a try, so a refused address is a
// failed check, never a request carrying the key somewhere it should not go.
export function platformBaseUrl() {
  const url = configuredPlatformUrl();
  const problem = platformUrlProblem(url);
  if (problem) {
    const error = new Error(`platform URL refused: ${problem}`);
    error.code = "PLATFORM_URL_REFUSED";
    throw error;
  }
  return url;
}

// Where an operator without a key goes to get one — shown in every refusal notice and on the
// admin card. Derived from the API base so a staging deployment points at its own site; a refused
// base falls back to the compiled default, because a notice must never throw.
export function signupUrl() {
  let base;
  try {
    base = platformBaseUrl();
  } catch {
    base = DEFAULT_PLATFORM_URL;
  }
  return base.replace(/\/api$/, "") || DEFAULT_PLATFORM_URL.replace(/\/api$/, "");
}

export const TIERS = Object.freeze(["free", "enterprise"]);

// No key at all. Compiled in — there is nobody to ask for these.
export const NO_KEY_LIMITS = Object.freeze({ conversations: 1, conversationsPerChannelPerMonth: 100, messagesPerConversationPerMonth: 500, channels: 10, users: 10 });

// Per-tier fill-ins for fields a signed payload omits.
const TIER_DEFAULTS = Object.freeze({
  free: Object.freeze({ conversations: 100, conversationsPerChannelPerMonth: 100, messagesPerConversationPerMonth: 500, channels: 10, users: 10 }),
  enterprise: Object.freeze({ conversations: null, conversationsPerChannelPerMonth: null, messagesPerConversationPerMonth: null, channels: null, users: null }),
});

export function tierDefaults(tier) {
  return TIER_DEFAULTS[String(tier)] || TIER_DEFAULTS.free;
}

// A limit is a non-negative integer or null (unlimited). Anything else — a string, NaN, a
// negative — is a malformed payload field and falls back to the tier default rather than being
// coerced into 0, which would lock the deployment out of its own conversations.
function normalizeLimit(value, fallback) {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function registrationLimit(value, ceiling) {
  const normalized = normalizeLimit(value, ceiling);
  return ceiling === null ? normalized : Math.min(normalized ?? ceiling, ceiling);
}

export function normalizeLimits(limits, tier) {
  const d = tierDefaults(tier);
  const l = limits && typeof limits === "object" ? limits : {};
  return Object.freeze({
    // Registration caps are compiled product limits. Older signed free payloads granting null
    // cannot bypass them; stricter signed limits still apply. Enterprise keeps signed overrides.
    channels: registrationLimit(l.channels, d.channels),
    users: registrationLimit(l.users, d.users),
    conversations: registrationLimit(l.conversations, d.conversations),
    conversationsPerChannelPerMonth: registrationLimit(l.conversationsPerChannelPerMonth, d.conversationsPerChannelPerMonth),
    messagesPerConversationPerMonth: Object.hasOwn(l, "messagesPerConversationPerMonth")
      ? normalizeLimit(l.messagesPerConversationPerMonth, d.messagesPerConversationPerMonth)
      : d.messagesPerConversationPerMonth,
  });
}

// Canonical JSON: JSON.stringify with object keys sorted recursively and no whitespace. This is
// the exact byte string the platform signs and the daemon verifies — the two sides agree on it or
// nothing verifies, so it lives here rather than being re-derived at each call site. Arrays keep
// their order (order is data); `undefined` members are dropped by JSON.stringify on both sides.
export function canonicalJson(value) {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}

// Grace: how long a deployment keeps its last verified tier while the platform is unreachable.
export const GRACE_DAYS = 14;
export const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;

// How often a running daemon re-verifies, and how often it reports usage.
export const VERIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const USAGE_REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Network calls to the platform are strictly bounded: the license check must never be able to
// hold up a boot, a turn, or a shutdown.
export const PLATFORM_TIMEOUT_MS = 10_000;
