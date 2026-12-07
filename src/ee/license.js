// ─────────────────────────────────────────────────────────────────────────────────────────────
// PROPRIETARY — MAKEITFUTURE S.R.L. All rights reserved.
// This file is part of src/ee/ and is NOT covered by the Sustainable Use License in LICENSE.md.
// It is source-visible so operators can audit the license check; use requires a valid license
// key issued by the Licensor. See src/ee/LICENSE-EE.md and LICENSE.md §3.2 / §4.5.
// ─────────────────────────────────────────────────────────────────────────────────────────────
//
// License key storage, verification, and the state machine the run gate reads.
//
// Three hard rules shape this file, all of them from AGENTS.md:
//
//  1. **The daemon comes up even if the platform does not.** verifyLicense() is never awaited on
//     the boot path — `startLicenseVerification()` kicks it off and returns immediately, so Slack
//     connects while the request is still in flight. Until it lands, the gate reads the CACHED
//     state from `_meta`; a brand-new install with a key it has never verified is in `grace`, not
//     locked out.
//  2. **Unlicensed and unreachable are healthy states.** Nothing here throws into a run. Every
//     failure mode resolves to a state with limits attached.
//  3. **Every waiting state announces itself.** State changes emit on `licenseEvents` and are
//     rendered as a banner on the admin License card; the admin API exposes `nextCheckAt` so a
//     "we are between checks" state is visible rather than inferred.
//
// The state machine (see docs/LICENSE-KEYS.md, "Offline behaviour"):
//
//   state          | when                                                   | limits used
//   ---------------|--------------------------------------------------------|---------------------
//   no_key         | no key in Settings or CHANNELGATE_LICENSE_KEY          | NO_KEY_LIMITS
//   valid          | last verify returned 200 + a good signature            | the signed payload's
//   invalid        | last verify returned 401 invalid_key                   | NO_KEY_LIMITS
//   revoked        | last verify returned 403 revoked                       | NO_KEY_LIMITS
//   expired        | the licence itself passed its own `expiresAt`          | NO_KEY_LIMITS
//   grace          | unreachable, verifiedAt within 14 days (or never yet)  | last verified tier
//   expired_grace  | unreachable, verifiedAt older than 14 days             | last verified tier
//                  |   …until the next UTC month boundary, then             | NO_KEY_LIMITS
//   payload_rejected | CHANNELGATE_LICENSE_PAYLOAD is set but does not      | NO_KEY_LIMITS
//                  |   verify, and nothing else grants a tier (no key, or a |
//                  |   key that has never been verified online)             |
//
// `payload_rejected` only ever REPLACES a resolution that was already no-key limits with no
// licence (`no_key`, or `grace` with nothing cached); it exists so the card names the rejected
// payload instead of blaming an unreachable platform. It never grants or withholds anything the
// older resolution did not.
//
// `invalid`/`revoked` drop to the no-key limits immediately: the platform has positively said the
// key is not valid, which is a §3.2 statement, not a network hiccup. Only the UNREACHABLE path
// gets the month-boundary courtesy, because that failure is usually ours, not the operator's.
// Such an answer is also STICKY: it deletes the cached licence in the same transaction and is kept
// apart from the latest check, so a later check that cannot reach the platform (an outage, a
// firewall, a platform URL pointed at nowhere) cannot bring a tier back. Only a new valid signed
// answer, or a different key, ends it.
//
// Two more rules keep the cached state honest:
//  - The cached licence is re-verified against the public key on every read (memoized per stored
//    bytes), so a row written into gateway.db by hand grants nothing; a row whose (unsigned)
//    verifiedAt is later than licence time is refused too.
//  - Every date judgement (expiry, the grace window, the month fallback) uses licenseNow(): the
//    later of the system clock and a persisted high-water mark of the latest time this install
//    has seen, so setting the clock back cannot revive an expired licence or a lapsed grace. A
//    jump of the system clock far ahead is only remembered once it has held (see the clock).
// `expired` drops immediately for the same reason from the other direction: a licence that ran out
// on its own terms is not a deployment that lost contact, and the term it was sold for is a date
// the operator has known in advance.
import { createHash, createPublicKey, randomUUID, verify as edVerify } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDb, metaGet, metaSet } from "../db/index.js";
import { getLicenseKey, getSettings, saveSettings } from "../config/settings.js";
import { licensePublicKeyPem, isPlaceholderKey } from "./license-public-key.js";
import { describeOfflinePayloadRejection, offlinePayloadBanner, rejectedAnswerGraceBanner } from "./license-diagnostics.ts";
import {
  GRACE_MS,
  NO_KEY_LIMITS,
  PLATFORM_TIMEOUT_MS,
  TIERS,
  VERIFY_INTERVAL_MS,
  canonicalJson,
  configuredPlatformUrl,
  normalizeLimits,
  platformBaseUrl,
  signupUrl,
} from "./tiers.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// ── _meta keys ────────────────────────────────────────────────────────────────────────────────
const META_INSTALLATION_ID = "license_installation_id";
const META_CACHE = "license_cache"; // { license, signature, verifiedAt, keyHash }
const META_LAST_CHECK = "license_last_check"; // { outcome, at, detail, keyHash }
const META_VERIFY_GENERATION = "license_verification_generation";
const META_REFUSAL = "license_refusal"; // { outcome: "invalid"|"revoked", at, detail, keyHash } — sticky
const META_CLOCK_MARK = "license_clock_high_water"; // ms since the epoch: the latest time seen

export const LICENSE_STATES = Object.freeze(["no_key", "valid", "invalid", "revoked", "expired", "grace", "expired_grace", "payload_rejected"]);

// In-process state-change notifications for the UI/tools ("license" event with { from, to,
// status }). An EventEmitter, not a callback list, so more than one consumer can listen without
// them having to know about each other.
export const licenseEvents = new EventEmitter();
licenseEvents.setMaxListeners(20);

let lastAnnouncedState = "";

export function gatewayVersion() {
  try {
    return JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const sha256Hex = (value) => createHash("sha256").update(String(value), "utf8").digest("hex");

// ── Key storage ───────────────────────────────────────────────────────────────────────────────
// The resolution rule (UI-managed settings.json wins; CHANNELGATE_LICENSE_KEY is the bootstrap
// source, exactly like ADMIN_PASSWORD and CG_API_KEY) lives in config/settings.js, so the settings
// listing and the secrets allowlist can apply it without importing this proprietary directory.
// Re-exported here because this module is where the key is USED.
export { getLicenseKey };

export function hasLicenseKey() {
  return Boolean(getLicenseKey());
}

export function licenseKeyLast4() {
  const key = getLicenseKey();
  return key ? key.slice(-4) : "";
}

// Called after the stored key changes (admin PUT /api/settings, or the MCP tools below). Saving a
// DIFFERENT key invalidates the cached verification immediately: the cached payload is bound to a
// key hash, and serving the old tier under the new key would be exactly the key pooling §3.2
// forbids. A fresh verification is kicked off but NOT awaited — the admin save must not block on
// the platform, and the state machine already has an answer for "not verified yet" (grace).
export function onLicenseKeyChanged({ fetchImpl = globalThis.fetch, verify = true } = {}) {
  metaSet(META_VERIFY_GENERATION, randomUUID());
  clearCacheIfKeyChanged();
  if (!hasLicenseKey()) {
    metaSet(META_CACHE, "");
    metaSet(META_LAST_CHECK, "");
    metaSet(META_REFUSAL, "");
  }
  const status = announceState();
  if (verify && hasLicenseKey()) {
    verifyLicense({ fetchImpl }).catch((e) => console.warn(`[license] verification after key change failed: ${e?.message || e}`));
  }
  return status;
}

export function setLicenseKey(key, options = {}) {
  const next = String(key ?? "").trim();
  saveSettings({ licenseKey: next });
  onLicenseKeyChanged(options);
  return next;
}

export function clearLicenseKey(options = {}) {
  saveSettings({ licenseKey: "" });
  onLicenseKeyChanged({ ...options, verify: false });
}

// ── Installation id ───────────────────────────────────────────────────────────────────────────
// A random uuid v4, minted once and kept in `_meta`. It identifies the INSTALL, not the operator:
// it is not derived from the hostname, the MAC address, the workspace, or anything else that
// would let the platform infer who is running it (docs/PRIVACY-AND-DATA-FLOW.md).
export function installationId() {
  const existing = metaGet(META_INSTALLATION_ID);
  if (existing) return existing;
  const id = randomUUID();
  metaSet(META_INSTALLATION_ID, id);
  return id;
}

// ── Cache ─────────────────────────────────────────────────────────────────────────────────────
function readJsonMeta(key) {
  try {
    const raw = metaGet(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// ── Offline (air-gapped) license ──────────────────────────────────────────────────────────────
// A deployment with no route to the platform at all — an air-gapped network, a locked-down
// enterprise egress policy — can be handed the SIGNED payload directly in
// CHANNELGATE_LICENSE_PAYLOAD (the JSON `{ "license": …, "signature": … }` the verify endpoint
// would have returned, raw or base64url).
//
// This is not a bypass: the payload is checked against the SAME Ed25519 public key as a live
// response, so it can only ever say what the Licensor signed, and an expired one stops working on
// its own. It removes the network, never the license. An install running on one makes no outbound
// request at all — which is also why the test suite uses it (test/helpers.js).
function decodePayload(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    /* not raw JSON — try base64url */
  }
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

let offlineWarned = false;

// Which public key a payload was checked against. "embedded" is the compiled-in production key a
// deployment falls back to when CHANNELGATE_LICENSE_PUBLIC_KEY is unset.
function publicKeySource() {
  return String(process.env.CHANNELGATE_LICENSE_PUBLIC_KEY || "").trim() ? "configured" : "embedded";
}

// The one place the environment payload is judged: `null` when none is set, `{ parsed }` when it
// verifies, `{ rejection }` (the reason, never the payload) when it is set but cannot be trusted.
function inspectOfflinePayload() {
  const raw = String(process.env.CHANNELGATE_LICENSE_PAYLOAD || "").trim();
  if (!raw) return null;
  const parsed = decodePayload(raw);
  let problem = "";
  if (!parsed || typeof parsed !== "object") problem = "unreadable";
  else if (!isWellFormedLicense(parsed.license)) problem = "malformed";
  else if (!verifySignature(parsed.license, parsed.signature)) problem = "signature";
  else if (licenseBindingProblem(parsed.license)) problem = "binding";
  if (!problem) return { parsed };
  const rejection = describeOfflinePayloadRejection(problem, publicKeySource());
  if (!offlineWarned) {
    offlineWarned = true;
    console.warn(`[license] CHANNELGATE_LICENSE_PAYLOAD is present but was rejected — ${rejection.reason}; ignoring it`);
  }
  return { rejection };
}

// Why the configured offline payload was rejected, or null when there is none or it verifies. The
// rejected payload still grants nothing; this only feeds the reason the admin card shows.
export function offlinePayloadRejection() {
  return inspectOfflinePayload()?.rejection || null;
}

export function offlineLicense(now = Date.now()) {
  const parsed = inspectOfflinePayload()?.parsed;
  if (!parsed) return null;
  const key = getLicenseKey();
  return {
    license: parsed.license,
    signature: parsed.signature,
    // Stamped at READ time on purpose: an offline license never ages into the grace window,
    // because there is nothing for it to be out of contact with. Its own `expiresAt` is the clock
    // that matters — and it is resolveLicenseState()'s `expired` branch that honours it. That
    // branch is load-bearing HERE, not just tidy: a verifiedAt of "now" makes every offline
    // payload look freshly checked, so without it an expired one fell through to the unreachable
    // lane, where `now < verifiedAt + 14 days` is true forever and the dead licence kept serving
    // its own tier and limits indefinitely.
    verifiedAt: new Date(now).toISOString(),
    keyHash: key ? sha256Hex(key) : "",
    offline: true,
  };
}

export function readCache(now = Date.now()) {
  return readCacheVerdict(now).cache;
}

// The cached licence, re-checked: `{ cache }` when it may be used, `{ cache: null, rejected }`
// with the reason when a stored licence for this key does not verify against the public key (or
// names another installation or key), or claims to have been verified later than `now`. The cache
// is only a copy of a signed answer; trusting it without the signature would let anyone who can
// write gateway.db grant themselves a tier. The signature covers the licence, not `verifiedAt` —
// that is stamped locally — so a verification time in the future is refused too: it would keep a
// restored row inside the grace window for as long as the date is ahead.
function readCacheVerdict(now = Date.now()) {
  const offline = offlineLicense(now);
  if (offline) return { cache: offline, rejected: false };
  let raw = "";
  let cache = null;
  try {
    raw = metaGet(META_CACHE) || "";
    cache = raw ? JSON.parse(raw) : null;
  } catch {
    cache = null;
  }
  if (!cache || !cache.license || !cache.verifiedAt || cache.keyHash !== currentKeyHash()) return { cache: null, rejected: false };
  if (!cachedSignatureHolds(raw, cache) || licenseBindingProblem(cache.license)) return { cache: null, rejected: CACHED_LICENSE_REJECTED };
  if (cachedVerificationAhead(raw, cache, now)) return { cache: null, rejected: CACHED_LICENSE_FROM_THE_FUTURE };
  return { cache, rejected: false };
}

// How far a cached `verifiedAt` may sit ahead of licence time before it is refused. The daemon and
// the MCP processes share one host clock and one stored mark; this only absorbs the up-to-a-minute
// lag of the batched mark between them.
const VERIFIED_AT_TOLERANCE_MS = 5 * 60 * 1000;
let futureRowWarned = "";

function cachedVerificationAhead(raw, cache, now) {
  const at = Date.parse(cache.verifiedAt);
  if (Number.isFinite(at) && at <= now + VERIFIED_AT_TOLERANCE_MS) return false;
  if (futureRowWarned !== raw) {
    futureRowWarned = raw;
    console.warn(`[license] the cached license in the database says it was verified at ${cache.verifiedAt}, later than the current license time (${new Date(now).toISOString()}) — ignoring it; the no-key limits apply until the platform verifies the key again`);
  }
  return true;
}

// Verifying an Ed25519 signature on every turn's admission would be wasteful, so the verdict is
// memoized per (public key, stored bytes): any change to the row is a new entry and is verified
// again. A rejected row is logged once per distinct bytes, not on every read.
const cacheVerdicts = new Map();
const CACHE_VERDICT_LIMIT = 32;

function rememberCacheVerdict(raw, ok, pem = licensePublicKeyPem()) {
  if (cacheVerdicts.size >= CACHE_VERDICT_LIMIT) cacheVerdicts.clear();
  cacheVerdicts.set(`${pem}\n${raw}`, ok);
}

function cachedSignatureHolds(raw, cache) {
  const pem = licensePublicKeyPem();
  const known = cacheVerdicts.get(`${pem}\n${raw}`);
  if (known !== undefined) return known;
  const ok = isWellFormedLicense(cache.license) && verifySignature(cache.license, cache.signature, pem);
  rememberCacheVerdict(raw, ok, pem);
  if (!ok) console.warn("[license] the cached license in the database failed its signature check — ignoring it; the no-key limits apply until the platform verifies the key again");
  return ok;
}

// The reasons a resolution carries when the stored licence was rejected on read.
export const CACHED_LICENSE_REJECTED = "cached license failed signature verification";
export const CACHED_LICENSE_FROM_THE_FUTURE = "cached license verification time is in the future";

export function readLastCheck(now = Date.now()) {
  if (offlineLicense(now)) return { outcome: "verified", at: new Date(now).toISOString(), detail: "offline payload", keyHash: "" };
  const last = readJsonMeta(META_LAST_CHECK);
  return last?.keyHash === currentKeyHash() ? last : null;
}

function currentKeyHash() {
  const key = getLicenseKey();
  return key ? sha256Hex(key) : "";
}

// The platform's last positive "this key is not valid" for the CURRENT key, or null. Kept apart
// from the last check so a later unreachable check cannot overwrite it (see the header).
export function readRefusal(now = Date.now()) {
  if (offlineLicense(now)) return null;
  const refusal = readJsonMeta(META_REFUSAL);
  if (!refusal || !["invalid", "revoked"].includes(refusal.outcome)) return null;
  return refusal.keyHash === currentKeyHash() ? refusal : null;
}

function clearCacheIfKeyChanged() {
  if (offlineLicense()) return; // the offline payload lives in the environment, not in _meta
  const key = getLicenseKey();
  const hash = key ? sha256Hex(key) : "";
  const cache = readJsonMeta(META_CACHE);
  if (cache && cache.keyHash !== hash) metaSet(META_CACHE, "");
  const last = readJsonMeta(META_LAST_CHECK);
  if (last && last.keyHash !== hash) metaSet(META_LAST_CHECK, "");
  const refusal = readJsonMeta(META_REFUSAL);
  if (refusal && refusal.keyHash !== hash) metaSet(META_REFUSAL, "");
}

// ── Signature verification ────────────────────────────────────────────────────────────────────
// Ed25519 over the canonical JSON of the `license` object, base64url. Anything that is not a
// clean verification — a malformed key, a malformed signature, a tampered payload — returns
// false; it never throws, because a thrown error here would land in the middle of a boot.
export function verifySignature(license, signature, pem = licensePublicKeyPem()) {
  try {
    if (!license || typeof license !== "object" || !signature) return false;
    const key = createPublicKey(pem);
    const sig = Buffer.from(String(signature), "base64url");
    if (sig.length !== 64) return false; // Ed25519 signatures are exactly 64 bytes
    return edVerify(null, Buffer.from(canonicalJson(license), "utf8"), key, sig);
  } catch {
    return false;
  }
}

// A payload the daemon is willing to cache. A tier it has never heard of is refused rather than
// defaulted: an unknown tier with an unlimited `limits` blob would otherwise be a free upgrade
// for anyone who can forge a response (they cannot — see verifySignature — but the two checks are
// independent on purpose).
export function isWellFormedLicense(license) {
  if (!license || typeof license !== "object") return false;
  if (!TIERS.includes(license.tier)) return false;
  if (typeof license.keyId !== "string" || !license.keyId) return false;
  if (license.expiresAt != null && typeof license.expiresAt !== "string") return false;
  return true;
}

// ── Binding ───────────────────────────────────────────────────────────────────────────────────
// A signature says what the Licensor granted, not to whom the answer was sent: on its own, the
// answer one deployment received verifies on every other. The license object may therefore carry
// two optional signed fields, and a daemon that finds one requires it to name itself:
//   installationId — this install's id, which every verification request already sends;
//   keyHash        — lowercase hex SHA-256 of the license key the answer is for.
// A license with neither is accepted exactly as before: every license issued before these fields
// existed carries none, and refusing those would switch paying deployments off. Returns "" when
// the license is not bound to anything else, otherwise which binding failed.
export function licenseBindingProblem(license, { key = getLicenseKey(), installation = installationId } = {}) {
  if (!license || typeof license !== "object") return "";
  if (license.installationId != null && license.installationId !== installation()) return "installation";
  if (license.keyHash != null && (!key || String(license.keyHash).toLowerCase() !== sha256Hex(key))) return "key";
  return "";
}

// ── The licence clock ─────────────────────────────────────────────────────────────────────────
// Expiry, the grace window and its month fallback are dates, and a date is only as honest as the
// clock it is read against: setting the system clock back used to keep an expired licence valid.
// The install therefore keeps a high-water mark of the latest time it has seen — from the system
// clock, and from the platform's signed `issuedAt` — and judges every date against the later of
// the two. The mark lives in `_meta`, so it survives a restart; writes are batched to one a minute.
// A system clock more than a day behind the mark is logged once per episode.
//
// The mark is never lowered, so the system clock must not be able to fling it into the future: a
// clock that ran years ahead for a few minutes (a bad RTC or NTP after a reboot, a VM restored with
// a wrong clock) would otherwise expire every licence for good. A system clock MORE than a day
// ahead of the mark is therefore used as it is (licence time is never behind the system clock) but
// only remembered once it has held: the wall clock kept advancing with this process's monotonic
// clock for a full day of uptime. A clock that is corrected, or jumps again, in the meantime is
// forgotten. This weakens nothing: the mark only lags after a gap the clock could already have been
// set back across while the gateway was stopped, and a clock set back stays judged against it.
// The hourly verification reads the clock, so a running gateway never sees a legitimate day-long
// step. If a wrong clock did hold for a day, the recovery is to stop the gateway and delete the
// `license_clock_high_water` row from `_meta` (docs/LICENSE-KEYS.md).
const CLOCK_MARK_STEP_MS = 60 * 1000;
const CLOCK_BEHIND_WARN_MS = 24 * 60 * 60 * 1000;
const CLOCK_JUMP_MS = 24 * 60 * 60 * 1000; // a step further ahead than this is held, not remembered
const CLOCK_JUMP_CONFIRM_MS = 24 * 60 * 60 * 1000; // …until it has kept pace for a day of uptime
const CLOCK_JUMP_DRIFT_MS = 5 * 60 * 1000; // how far wall and monotonic time may disagree meanwhile
let processClockMark = 0;
let clockBehindWarned = false;
let heldJump = null; // { wall, mono }: the first sighting of a system clock far ahead of the mark
const processUptimeNow = () => performance.now();
let monotonicNow = processUptimeNow;

function storedClockMark() {
  try {
    const value = Number(metaGet(META_CLOCK_MARK));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

// Raise the mark to `ts` (never lower it). `step` batches the routine clock observations; a signed
// timestamp is written at once. Never throws: a failed write only leaves the in-process mark.
function raiseClockMark(ts, { step = 0 } = {}) {
  if (!Number.isFinite(ts) || ts <= 0) return;
  processClockMark = Math.max(processClockMark, ts);
  try {
    const stored = storedClockMark();
    if (ts > stored && ts >= stored + step) metaSet(META_CLOCK_MARK, String(Math.floor(ts)));
  } catch {
    /* the in-process mark still holds */
  }
}

function observeSignedTime(license) {
  const issuedAt = Date.parse(license?.issuedAt || "");
  if (Number.isFinite(issuedAt)) raiseClockMark(issuedAt);
}

// One reading of the system clock against the mark: remember it, hold it, or confirm a held jump.
function observeSystemClock(real, mark) {
  if (real <= mark) {
    heldJump = null;
    return;
  }
  // A first mark (a new install, or one upgraded from before the mark existed) has nothing to be
  // ahead of; an ordinary reading is within a day of it.
  if (mark === 0 || real <= mark + CLOCK_JUMP_MS) {
    heldJump = null;
    raiseClockMark(real, { step: CLOCK_MARK_STEP_MS });
    return;
  }
  const mono = monotonicNow();
  if (heldJump && Math.abs(real - heldJump.wall - (mono - heldJump.mono)) <= CLOCK_JUMP_DRIFT_MS) {
    if (mono - heldJump.mono < CLOCK_JUMP_CONFIRM_MS) return;
    console.warn(`[license] the system clock (${new Date(real).toISOString()}) has held more than a day ahead of the latest time this gateway had seen (${new Date(mark).toISOString()}) for a day of uptime; it is now the latest time seen`);
    heldJump = null;
    raiseClockMark(real);
    return;
  }
  if (!heldJump) {
    console.warn(`[license] the system clock (${new Date(real).toISOString()}) is more than a day ahead of the latest time this gateway has seen (${new Date(mark).toISOString()}); license dates use it, but it is only remembered once it has held for a day of uptime`);
  }
  heldJump = { wall: real, mono };
}

// The time every licence judgement uses: the later of `clock` (the caller's "now", by default the
// system clock), the system clock and the high-water mark. Only the REAL system clock raises the
// mark; a caller's clock only takes part in the max, so a test's future date is not remembered as a
// time seen. Exported for the usage ledger, whose month must not be movable by the clock either.
export function licenseNow(clock = Date.now()) {
  const real = Date.now();
  const mark = Math.max(storedClockMark(), processClockMark);
  if (real + CLOCK_BEHIND_WARN_MS < mark) {
    if (!clockBehindWarned) {
      clockBehindWarned = true;
      console.warn(`[license] the system clock (${new Date(real).toISOString()}) is more than a day behind the latest time this gateway has seen (${new Date(mark).toISOString()}); license dates are judged against the later time. If that later time is wrong (the clock once ran ahead for a day or more), stop the gateway and delete the license_clock_high_water row from the _meta table of gateway.db`);
    }
  } else {
    clockBehindWarned = false;
  }
  observeSystemClock(real, mark);
  const requested = Number(clock);
  return Math.max(Number.isFinite(requested) ? requested : real, real, mark);
}

// Test seam: forget the clock's in-process memory, as a restart would, and optionally replace the
// monotonic source a held jump is measured with.
export function resetLicenseClock({ monotonic = processUptimeNow } = {}) {
  processClockMark = 0;
  clockBehindWarned = false;
  heldJump = null;
  monotonicNow = monotonic;
}

// ── The state machine ─────────────────────────────────────────────────────────────────────────
export function utcMonth(at = Date.now()) {
  const d = new Date(at);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

// The first instant of the UTC month AFTER the one `at` falls in. The grace fallback waits for
// this: docs/LICENSE-KEYS.md promises the drop happens at the start of the next calendar month,
// "never mid-month, never silently".
export function nextUtcMonthStart(at) {
  const d = new Date(at);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

// Has the cached payload passed its OWN expiry? A missing or unparseable `expiresAt` means "no
// end date" — a perpetual licence — and never expires it: an unreadable field must not be able to
// switch a paying deployment off.
function cachedLicenseExpired(cache, now) {
  const expiresAt = cache?.license?.expiresAt;
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts <= now;
}

// The whole gate, as a pure function of (key present?, cache, last check, clock). Exported so the
// tests can drive it with a fake clock instead of waiting fourteen days.
//
// `offlineRejection` (from offlinePayloadRejection()) only renames the two resolutions that already
// carry the no-key limits and no licence — see `payload_rejected` in the table above.
//
// `refusal` (from readRefusal()) is the platform's last positive invalid/revoked answer; it holds
// whatever an unreachable check said after it. A check that VERIFIES deletes it in the same
// transaction (verifyLicense), so a refusal next to a verified last check means the records were
// edited, and the refusal wins. `cacheRejected` says a stored licence was there but was refused on
// read (true, or the reason: CACHED_LICENSE_REJECTED / CACHED_LICENSE_FROM_THE_FUTURE), so the
// reason names that instead of an outage.
export function resolveLicenseState({ keyPresent, cache, lastCheck, now = Date.now(), offlineRejection = null, refusal = null, cacheRejected = false } = {}) {
  if (!keyPresent) {
    if (offlineRejection) return payloadRejected(offlineRejection);
    return { state: "no_key", limits: NO_KEY_LIMITS, license: null, verifiedAt: "", reason: "" };
  }

  let outcome = lastCheck?.outcome || "";
  let refusedBy = lastCheck;
  if (outcome !== "invalid" && outcome !== "revoked" && ["invalid", "revoked"].includes(refusal?.outcome)) {
    outcome = refusal.outcome;
    refusedBy = refusal;
  }
  if (outcome === "invalid") {
    return { state: "invalid", limits: NO_KEY_LIMITS, license: null, verifiedAt: cache?.verifiedAt || "", reason: refusedBy?.detail || "invalid_key" };
  }
  if (outcome === "revoked") {
    return { state: "revoked", limits: NO_KEY_LIMITS, license: null, verifiedAt: cache?.verifiedAt || "", reason: refusedBy?.detail || "revoked" };
  }

  const verifiedAtMs = cache?.verifiedAt ? Date.parse(cache.verifiedAt) : NaN;
  const haveCache = Boolean(cache?.license) && Number.isFinite(verifiedAtMs);

  // The happy path: the most recent check succeeded and the cached payload is still in date.
  if (outcome === "verified" && haveCache && !cachedLicenseExpired(cache, now)) {
    return {
      state: "valid",
      limits: normalizeLimits(cache.license.limits, cache.license.tier),
      license: cache.license,
      verifiedAt: cache.verifiedAt,
      reason: "",
    };
  }

  // The licence ran out on its own terms. This is checked BEFORE the unreachable lane and never
  // routed into it: grace exists to cover a platform we cannot reach, and an expiry date is not a
  // network condition — the deployment knew it was coming. Routing it into grace is how an expired
  // payload used to keep its tier forever (an offline payload is stamped verifiedAt = now, so
  // `now < verifiedAt + 14 days` never stopped being true). Fail closed: the no-key limits, and the
  // licence itself is not returned, so nothing downstream reports a tier this deployment no longer
  // holds. `expiredAt` keeps the date visible on the admin card and in the banner.
  if (cache?.license && cachedLicenseExpired(cache, now)) {
    return {
      state: "expired",
      limits: NO_KEY_LIMITS,
      license: null,
      verifiedAt: cache.verifiedAt || "",
      expiredAt: cache.license.expiresAt,
      reason: "license expired",
    };
  }

  // Everything below is the UNREACHABLE lane (including "reachable but the response did not
  // verify"). A payload that is still in date but could not be re-checked keeps its tier here.
  // No cache at all — a key we have never managed to verify. Grace, so a first boot behind a
  // proxy outage is not a lockout; the banner says the check has not landed yet.
  if (!haveCache) {
    if (offlineRejection) return payloadRejected(offlineRejection);
    return { state: "grace", limits: NO_KEY_LIMITS, license: null, verifiedAt: "", reason: cacheRejected ? (typeof cacheRejected === "string" ? cacheRejected : CACHED_LICENSE_REJECTED) : lastCheck?.detail || "never verified" };
  }

  const lastTier = normalizeLimits(cache.license.limits, cache.license.tier);
  const graceEndsAt = verifiedAtMs + GRACE_MS;
  if (now < graceEndsAt) {
    return { state: "grace", limits: lastTier, license: cache.license, verifiedAt: cache.verifiedAt, reason: lastCheck?.detail || "platform unreachable" };
  }

  // Beyond 14 days. Keep the last tier until the month in which grace ran out is over — the
  // fallback lands on a UTC month boundary, never mid-month.
  const fallbackAt = nextUtcMonthStart(graceEndsAt);
  const fellBack = now >= fallbackAt;
  return {
    state: "expired_grace",
    limits: fellBack ? NO_KEY_LIMITS : lastTier,
    license: cache.license,
    verifiedAt: cache.verifiedAt,
    reason: lastCheck?.detail || "platform unreachable",
    graceEndedAt: new Date(graceEndsAt).toISOString(),
    fallbackAt: new Date(fallbackAt).toISOString(),
    fellBack,
  };
}

function payloadRejected(rejection) {
  return { state: "payload_rejected", limits: NO_KEY_LIMITS, license: null, verifiedAt: "", reason: rejection.reason, offlineRejection: rejection };
}

// "Is this deployment licensed at all?" — a key in Settings/env, or a signed offline payload.
// Only used to word the refusal notices ("get a free key" vs "raise the limit"); the LIMITS
// always come from the state machine.
export function isLicensed(now = Date.now()) {
  return hasLicenseKey() || Boolean(offlineLicense(now));
}

function currentResolution(clock = Date.now()) {
  const now = licenseNow(clock);
  const { cache, rejected } = readCacheVerdict(now);
  if (cache) observeSignedTime(cache.license);
  return resolveLicenseState({
    keyPresent: isLicensed(now), cache, lastCheck: readLastCheck(now), now, offlineRejection: offlinePayloadRejection(),
    refusal: readRefusal(now), cacheRejected: rejected,
  });
}

// The one function the run gate calls. Reads only cached state — no network, no await on a check.
export function getEffectiveLimits(now = Date.now()) {
  return currentResolution(now).limits;
}

// Everything the admin UI and the MCP tools render.
export function getLicenseStatus(clock = Date.now()) {
  const now = licenseNow(clock);
  const r = currentResolution(now);
  const enterprise = r.license?.tier === "enterprise" && !r.fellBack && ["valid", "grace", "expired_grace"].includes(r.state);
  const lastCheck = readLastCheck();
  const lastCheckAt = lastCheck?.at || "";
  const lastCheckMs = lastCheckAt ? Date.parse(lastCheckAt) : NaN;
  return {
    state: r.state,
    tier: r.license?.tier || (r.state === "no_key" ? "none" : "none"),
    organization: r.license?.organization || "",
    keyId: r.license?.keyId || "",
    issuedAt: r.license?.issuedAt || "",
    // An expired resolution deliberately withholds the payload (see resolveLicenseState), so the
    // date it expired on comes from the resolution itself — the card must still say WHEN.
    expiresAt: r.license?.expiresAt || r.expiredAt || null,
    limits: r.limits,
    features: {
      costHistoryDays: enterprise ? null : 30, composioSdk: enterprise,
      automaticUpdates: enterprise, channelHarnessPolicy: enterprise,
      skillModelRouting: enterprise, companyDomainApproval: enterprise,
      channelCodexLogin: enterprise, skillCatalogMcp: enterprise,
      organizationVariables: enterprise, driveSync: enterprise,
      mandatoryOrgSkills: enterprise, organizationInstructions: enterprise,
      skillTemplates: enterprise, channelSpendingLimits: enterprise,
    },
    hasLicenseKey: hasLicenseKey(),
    licenseKeyLast4: licenseKeyLast4(),
    licenseKeySource: getSettings().licenseKey ? "settings" : hasLicenseKey() ? "env" : "",
    offline: Boolean(offlineLicense(now)),
    // A configured offline payload that was rejected, in every state — a key verified online can
    // still be running next to a broken payload, and the card says so instead of staying silent.
    offlinePayloadRejected: offlinePayloadRejection()?.reason || "",
    verifiedAt: r.verifiedAt || "",
    lastCheckAt,
    lastCheckOutcome: lastCheck?.outcome || "",
    nextCheckAt: Number.isFinite(lastCheckMs) ? new Date(lastCheckMs + VERIFY_INTERVAL_MS).toISOString() : "",
    graceEndedAt: r.graceEndedAt || "",
    fallbackAt: r.fallbackAt || "",
    fellBack: Boolean(r.fellBack),
    reason: r.reason || "",
    installationId: installationId(),
    platformUrl: configuredPlatformUrl(),
    signupUrl: signupUrl(),
    placeholderPublicKey: isPlaceholderKey(),
    banner: bannerFor(r),
    version: gatewayVersion(),
  };
}

// The one-line banner the admin card shows. `valid` and `no_key` are quiet states — a green
// install should not carry a warning strip — but every other state says what happened and what
// the operator can do about it.
export function bannerFor(r) {
  switch (r.state) {
    case "invalid":
      return { level: "error", text: "This license key was rejected by the ChannelGate platform. The no-key limits apply until a valid key is saved." };
    case "revoked":
      return { level: "error", text: "This license key has been revoked. The no-key limits apply until a valid key is saved." };
    case "expired":
      return {
        level: "error",
        text: `This license expired${r.expiredAt ? ` on ${String(r.expiredAt).slice(0, 10)}` : ""}. The no-key limits apply until a renewed key is saved.`,
      };
    case "payload_rejected":
      return offlinePayloadBanner(r.offlineRejection);
    case "grace":
      if (r.reason === CACHED_LICENSE_REJECTED) {
        return { level: "error", text: "The cached license in this gateway's database failed its signature check, so it was ignored. The no-key limits apply until the ChannelGate platform verifies the key again." };
      }
      if (r.reason === CACHED_LICENSE_FROM_THE_FUTURE) {
        return { level: "error", text: "The cached license in this gateway's database says it was verified later than the current time, so it was ignored. The no-key limits apply until the ChannelGate platform verifies the key again." };
      }
      return rejectedAnswerGraceBanner(r.reason, Boolean(r.license)) || {
        level: "warn",
        text: r.license
          ? "The ChannelGate platform is unreachable — running on the last verified tier. This lasts 14 days from the last successful check."
          : "This key has not been verified yet — the ChannelGate platform is unreachable. The no-key limits apply until a check succeeds.",
      };
    case "expired_grace":
      return {
        level: "error",
        text: r.fellBack
          ? "The 14-day offline grace period ended and the no-key limits are now in force. Reconnect the deployment to the ChannelGate platform to restore your tier."
          : "The 14-day offline grace period has ended. Your tier is kept until the start of the next UTC month, then the no-key limits apply.",
      };
    default:
      return null;
  }
}

function announceState(now = Date.now()) {
  const status = getLicenseStatus(now);
  if (status.state === lastAnnouncedState) return status;
  const from = lastAnnouncedState;
  lastAnnouncedState = status.state;
  try {
    licenseEvents.emit("license", { from, to: status.state, status });
  } catch (e) {
    console.warn(`[license] state listener threw (ignored): ${e?.message || e}`);
  }
  return status;
}

// Test seam: the "did the state change?" memo is module state.
export function resetLicenseAnnouncements() {
  lastAnnouncedState = "";
}

// ── Verification ──────────────────────────────────────────────────────────────────────────────
// One round trip to POST {base}/v1/license/verify. NEVER throws: every outcome is recorded in
// `_meta` and reflected by the state machine above.
//
//   200 + good signature → cached, state `valid`
//   200 + bad signature  → NOT cached, treated as unreachable. A response we cannot authenticate
//                          is not evidence of anything, in either direction: caching it would let
//                          a hostile network mint a tier, and treating it as `invalid` would let
//                          the same network downgrade a paying deployment.
//   401 invalid_key      → state `invalid`, the cached licence deleted, the refusal kept (sticky)
//   403 revoked          → state `revoked`, likewise
//   anything else / throw/ timeout / refused platform URL → unreachable (grace, or the sticky refusal)
export async function verifyLicense({ fetchImpl = globalThis.fetch, now: clock = () => Date.now() } = {}) {
  const now = () => licenseNow(clock());
  // An offline payload is already a verified license. Never make the request — the whole point of
  // that mode is that this install has no route to the platform.
  if (offlineLicense(now())) return { ...announceState(now()), outcome: "verified", detail: "offline payload" };
  const generation = randomUUID();
  metaSet(META_VERIFY_GENERATION, generation);
  const key = getLicenseKey();
  if (!key) {
    metaSet(META_LAST_CHECK, JSON.stringify({ outcome: "no_key", at: new Date(now()).toISOString(), detail: "", keyHash: "" }));
    return { ...announceState(now()), outcome: "no_key" };
  }
  clearCacheIfKeyChanged();
  const keyHash = sha256Hex(key);
  const at = new Date(now()).toISOString();
  let outcome = "unreachable";
  let detail = "";
  let verifiedCache = null;

  try {
    const res = await fetchImpl(`${platformBaseUrl()}/v1/license/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ key, installationId: installationId(), version: gatewayVersion() }),
      signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
    });
    if (res.status === 401) {
      outcome = "invalid";
      detail = "invalid_key";
    } else if (res.status === 403) {
      outcome = "revoked";
      detail = "revoked";
    } else if (res.status === 200) {
      const body = await res.json().catch(() => null);
      if (!body?.ok || !isWellFormedLicense(body.license)) {
        detail = "malformed response";
      } else if (!verifySignature(body.license, body.signature)) {
        // Loud on purpose: on a correctly deployed install this is either a MITM or a key rollout
        // that has not reached this checkout (see license-public-key.js).
        console.warn("[license] platform response failed signature verification — ignoring it and staying on the cached state");
        detail = "signature verification failed";
      } else if (licenseBindingProblem(body.license, { key })) {
        // Genuinely signed, but for someone else: an answer captured from another deployment and
        // replayed here. Treated like any other answer that cannot be trusted.
        console.warn("[license] platform response was issued for a different installation or license key — ignoring it and staying on the cached state");
        detail = "issued for another installation";
      } else {
        outcome = "verified";
        verifiedCache = { license: body.license, signature: body.signature, verifiedAt: at, keyHash };
        observeSignedTime(body.license);
      }
    } else {
      detail = `HTTP ${res.status}`;
    }
  } catch (e) {
    detail = e?.name === "TimeoutError" ? "timeout" : String(e?.message || e);
  }

  // The daemon and MCP processes verify concurrently. Compare the durable request generation
  // and commit both records under one SQLite write lock; a module-local counter cannot order
  // another process's verification. No network or other await is allowed inside this transaction.
  const db = getDb();
  let superseded = false;
  db.exec("BEGIN IMMEDIATE");
  try {
    superseded = metaGet(META_VERIFY_GENERATION) !== generation || keyHash !== currentKeyHash() || Boolean(offlineLicense(now()));
    if (!superseded) {
      const check = { outcome, at, detail, keyHash };
      if (verifiedCache) {
        // A new valid signed answer is the one thing that ends a refusal.
        const raw = JSON.stringify(verifiedCache);
        metaSet(META_CACHE, raw);
        metaSet(META_REFUSAL, "");
        rememberCacheVerdict(raw, true);
      } else if (outcome === "invalid" || outcome === "revoked") {
        metaSet(META_CACHE, "");
        metaSet(META_REFUSAL, JSON.stringify(check));
      } else {
        // An install upgraded while its last check was already a refusal has no refusal record
        // yet: carry that refusal over before this unreachable check replaces it.
        const previous = readJsonMeta(META_LAST_CHECK);
        if (["invalid", "revoked"].includes(previous?.outcome) && previous.keyHash === keyHash && !readJsonMeta(META_REFUSAL)) {
          metaSet(META_CACHE, "");
          metaSet(META_REFUSAL, JSON.stringify(previous));
        }
      }
      metaSet(META_LAST_CHECK, JSON.stringify(check));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (superseded) return { ...getLicenseStatus(now()), outcome: "superseded", detail: "verification superseded" };
  const status = announceState(now());
  if (outcome !== "verified" && outcome !== "invalid" && outcome !== "revoked") {
    console.warn(`[license] platform check failed (${detail || "unreachable"}) — state: ${status.state}`);
  }
  return { ...status, outcome, detail };
}

// ── Boot wiring ───────────────────────────────────────────────────────────────────────────────
let verifyTimer = null;

// Fire-and-forget. Called from src/server.js BEFORE Slack connects and deliberately NOT awaited:
// a platform that is slow, unroutable, or black-holing packets must cost the boot nothing. The
// run gate uses the cached state until this lands.
export function startLicenseVerification({ fetchImpl = globalThis.fetch, intervalMs = VERIFY_INTERVAL_MS } = {}) {
  announceState();
  const tick = () => {
    verifyLicense({ fetchImpl }).catch((e) => console.warn(`[license] verification failed: ${e?.message || e}`));
  };
  tick();
  stopLicenseVerification();
  verifyTimer = setInterval(tick, intervalMs);
  verifyTimer.unref?.();
  return () => stopLicenseVerification();
}

export function stopLicenseVerification() {
  if (verifyTimer) clearInterval(verifyTimer);
  verifyTimer = null;
}
