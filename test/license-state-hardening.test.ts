// The licence state cannot be talked back into a tier it does not hold (2026-12-05 licensing
// review, owner-approved fixes in src/ee/):
//
//  1. a revoked or invalid key stays refused when a later check cannot reach the platform — a
//     network outage, a firewall, or an admin pointing the platform URL at nowhere and clicking
//     Verify now. Only a new valid signed answer, or a different key, ends the refusal;
//  2. the cached licence is re-verified against the public key on every read, so a row written
//     into gateway.db by hand grants nothing;
//  3. the platform URL the key is sent to is https (http only to loopback), on save and at use;
//  4. licence dates are judged against a high-water mark, so setting the clock back cannot revive
//     an expired licence. These tests run LAST in this file: they raise the process's mark.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import express from "express";
import { ensureTestEnv, signTestLicense, testLicensePublicKeyPem } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
// Loaded untyped: the helper's defaults infer `null` for fields these fixtures fill in.
const { makeTestLicense } = await load("./helpers.js");
const {
  verifyLicense, getLicenseStatus, getEffectiveLimits, readCache, readRefusal, resetLicenseAnnouncements, sha256Hex, licenseNow,
  setLicenseKey, CACHED_LICENSE_REJECTED, CACHED_LICENSE_FROM_THE_FUTURE, resetLicenseClock, licenseEvents, startLicenseVerification, stopLicenseVerification,
} = await load("../src/ee/license.js");
const { NO_KEY_LIMITS, DEFAULT_PLATFORM_URL, platformUrlProblem, platformBaseUrl, configuredPlatformUrl, signupUrl } = await load("../src/ee/tiers.js");
const { saveSettings } = await load("../src/config/settings.js");
const { metaGet, metaSet } = await load("../src/db/index.js");
const { createSettingsRouter } = await load("../src/web/routes/settings.js");

const KEY = "cg-hardening-key";
const ENTERPRISE = { tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } };
const UNLIMITED = { conversations: null, conversationsPerChannelPerMonth: null, messagesPerConversationPerMonth: null, channels: null, users: null };
const AMBIENT_PLATFORM_URL = process.env.CHANNELGATE_PLATFORM_URL;

type Reply = { status: number; json: () => Promise<unknown> };
const reply = (status: number, body: unknown = {}) => async (): Promise<Reply> => ({ status, json: async () => body });
const signedAnswer = (license: Record<string, unknown>) => reply(200, { ok: true, license, signature: signTestLicense(license) });
const unreachable = async () => { throw new Error("ECONNREFUSED"); };

function networkMode(key = KEY) {
  delete process.env.CHANNELGATE_LICENSE_PAYLOAD;
  process.env.CHANNELGATE_LICENSE_PUBLIC_KEY = testLicensePublicKeyPem();
  process.env.CHANNELGATE_LICENSE_KEY = key;
  process.env.CHANNELGATE_PLATFORM_URL = AMBIENT_PLATFORM_URL;
  saveSettings({ licenseKey: "" });
  for (const name of ["license_cache", "license_last_check", "license_refusal"]) metaSet(name, "");
  resetLicenseAnnouncements();
}

function captureWarnings() {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  return { lines, restore: () => { console.warn = original; } };
}

async function verifiedEnterprise(overrides: Record<string, unknown> = {}) {
  const license = makeTestLicense({ ...ENTERPRISE, ...overrides });
  const result = await verifyLicense({ fetchImpl: signedAnswer(license) });
  assert.equal(result.outcome, "verified");
  assert.equal(getLicenseStatus().state, "valid");
  return license;
}

// ── 1. A refusal is sticky ──────────────────────────────────────────────────────────────────

test("a revoked key stays revoked when the next check cannot reach the platform", async () => {
  networkMode();
  await verifiedEnterprise();
  await verifyLicense({ fetchImpl: reply(403) });
  assert.equal(readCache(), null, "the revoked answer deletes the cached licence in the same write");
  assert.equal(readRefusal().outcome, "revoked");

  for (const fetchImpl of [unreachable, reply(500), reply(200, { ok: false }), async () => { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }]) {
    const result = await verifyLicense({ fetchImpl });
    assert.equal(result.outcome, "unreachable");
    const status = getLicenseStatus();
    assert.equal(status.state, "revoked", "an unreachable check cannot bring the tier back");
    assert.equal(status.tier, "none");
    assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
    assert.equal(status.features.composioSdk, false);
    assert.equal(status.features.automaticUpdates, false);
    assert.equal(status.banner.level, "error");
  }
});

test("an invalid key stays invalid through an unreachable check, and a signed answer with a forged signature does not end it", async () => {
  networkMode();
  await verifiedEnterprise();
  await verifyLicense({ fetchImpl: reply(401) });
  await verifyLicense({ fetchImpl: unreachable });
  assert.equal(getLicenseStatus().state, "invalid");
  const forged = makeTestLicense(ENTERPRISE);
  await verifyLicense({ fetchImpl: reply(200, { ok: true, license: forged, signature: signTestLicense(forged, generateKeyPairSync("ed25519").privateKey) }) });
  assert.equal(getLicenseStatus().state, "invalid");
  assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
});

test("only a new valid signed answer, or a different key, ends a refusal", async () => {
  networkMode();
  await verifiedEnterprise();
  await verifyLicense({ fetchImpl: reply(403) });
  await verifyLicense({ fetchImpl: unreachable });
  await verifiedEnterprise();
  assert.equal(readRefusal(), null, "the valid answer clears the refusal in the same write");
  assert.deepEqual(getEffectiveLimits(), UNLIMITED);

  await verifyLicense({ fetchImpl: reply(403) });
  process.env.CHANNELGATE_LICENSE_KEY = "cg-hardening-other-key";
  setLicenseKey("", { verify: false });
  assert.equal(metaGet("license_refusal"), "", "the refusal was bound to the previous key and is deleted with it");
  assert.equal(getLicenseStatus().state, "grace", "a different key starts unverified, on the no-key limits");
  assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
});

test("an install already refused before this fix keeps the refusal when the next check is unreachable", async () => {
  networkMode();
  const license = makeTestLicense(ENTERPRISE);
  const keyHash = sha256Hex(KEY);
  // The state an older build left: the refusal only in the last check, the licence still cached.
  metaSet("license_cache", JSON.stringify({ license, signature: signTestLicense(license), verifiedAt: new Date().toISOString(), keyHash }));
  metaSet("license_last_check", JSON.stringify({ outcome: "revoked", at: new Date().toISOString(), detail: "revoked", keyHash }));
  await verifyLicense({ fetchImpl: unreachable });
  assert.equal(getLicenseStatus().state, "revoked");
  assert.equal(readCache(), null);
  assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
  // A refusal next to a hand-written "verified" last check and a genuine signed cache row still
  // wins: only verifyLicense ends a refusal, and it deletes the record when it does.
  metaSet("license_cache", JSON.stringify({ license, signature: signTestLicense(license), verifiedAt: new Date().toISOString(), keyHash }));
  metaSet("license_last_check", JSON.stringify({ outcome: "verified", at: new Date().toISOString(), detail: "", keyHash }));
  assert.equal(getLicenseStatus().state, "revoked");
  assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
});

test("pointing the platform URL at nowhere and clicking Verify now cannot restore a revoked key", async () => {
  networkMode();
  await verifiedEnterprise();
  await verifyLicense({ fetchImpl: reply(403) });
  // An unreachable loopback address is accepted by the URL rule, so the check really is made.
  process.env.CHANNELGATE_PLATFORM_URL = "http://127.0.0.1:9/nowhere";
  const result = await verifyLicense({ fetchImpl: unreachable });
  assert.equal(result.outcome, "unreachable");
  assert.equal(result.state, "revoked");
  assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
  process.env.CHANNELGATE_PLATFORM_URL = AMBIENT_PLATFORM_URL;
});

// ── 2. The cached licence is re-verified ────────────────────────────────────────────────────

test("a forged cache row grants nothing, says why, and is logged once", async () => {
  networkMode();
  const keyHash = sha256Hex(KEY);
  const forged = { tier: "enterprise", keyId: "forged", limits: {} };
  metaSet("license_cache", JSON.stringify({ license: forged, signature: "not-a-signature", verifiedAt: new Date().toISOString(), keyHash }));
  metaSet("license_last_check", JSON.stringify({ outcome: "verified", at: new Date().toISOString(), detail: "", keyHash }));
  const warnings = captureWarnings();
  try {
    for (let i = 0; i < 3; i++) {
      const status = getLicenseStatus();
      assert.equal(status.state, "grace");
      assert.equal(status.tier, "none");
      assert.equal(status.reason, CACHED_LICENSE_REJECTED);
      assert.equal(status.banner.level, "error");
      assert.match(status.banner.text, /failed its signature check/);
      assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
    }
  } finally { warnings.restore(); }
  assert.equal(warnings.lines.filter((line) => line.includes("cached license")).length, 1, "one log line per distinct row, not one per read");
  assert.equal(readCache(), null);
});

test("a genuine cache row altered after signing is rejected; the genuine row is accepted", async () => {
  networkMode();
  const keyHash = sha256Hex(KEY);
  const license = makeTestLicense({ tier: "free" });
  const signature = signTestLicense(license);
  const row = (body: Record<string, unknown>) => JSON.stringify({ license: body, signature, verifiedAt: new Date().toISOString(), keyHash });
  metaSet("license_last_check", JSON.stringify({ outcome: "verified", at: new Date().toISOString(), detail: "", keyHash }));
  metaSet("license_cache", row({ ...license, tier: "enterprise" }));
  const warnings = captureWarnings();
  try {
    assert.equal(getLicenseStatus().tier, "none");
    assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
  } finally { warnings.restore(); }
  metaSet("license_cache", row(license));
  assert.equal(getLicenseStatus().state, "valid");
  assert.equal(getLicenseStatus().tier, "free");
  // A cached row signed for another installation is refused on read too.
  const bound = { ...makeTestLicense(ENTERPRISE), installationId: "another-installation" };
  metaSet("license_cache", JSON.stringify({ license: bound, signature: signTestLicense(bound), verifiedAt: new Date().toISOString(), keyHash }));
  assert.equal(readCache(), null);
  assert.equal(getLicenseStatus().tier, "none");
});

test("a cache row verified against one public key is checked again when the public key changes", async () => {
  networkMode();
  await verifiedEnterprise();
  assert.deepEqual(getEffectiveLimits(), UNLIMITED);
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  process.env.CHANNELGATE_LICENSE_PUBLIC_KEY = String(other);
  const warnings = captureWarnings();
  try {
    assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
  } finally { warnings.restore(); process.env.CHANNELGATE_LICENSE_PUBLIC_KEY = testLicensePublicKeyPem(); }
  assert.deepEqual(getEffectiveLimits(), UNLIMITED);
});

test("a genuine row restored with a verification time in the future grants nothing, even offline a year later", async () => {
  networkMode();
  const license = await verifiedEnterprise();
  await verifyLicense({ fetchImpl: reply(403) });
  assert.equal(getLicenseStatus().state, "revoked");
  // Someone with write access to gateway.db restores the genuine signed row with an unsigned,
  // far-future verifiedAt, drops the refusal, and keeps the platform out of reach.
  const keyHash = sha256Hex(KEY);
  const row = (verifiedAt: string) => JSON.stringify({ license, signature: signTestLicense(license), verifiedAt, keyHash });
  metaSet("license_cache", row("2100-01-01T00:00:00.000Z"));
  metaSet("license_refusal", "");
  metaSet("license_last_check", JSON.stringify({ outcome: "unreachable", at: new Date().toISOString(), detail: "platform unreachable", keyHash }));
  const warnings = captureWarnings();
  try {
    await verifyLicense({ fetchImpl: unreachable });
    for (const at of [Date.now(), Date.now() + 365 * 24 * 60 * 60 * 1000]) {
      const status = getLicenseStatus(at);
      assert.equal(status.state, "grace");
      assert.equal(status.tier, "none");
      assert.equal(status.features.composioSdk, false);
      assert.equal(status.reason, CACHED_LICENSE_FROM_THE_FUTURE);
      assert.equal(status.banner.level, "error");
      assert.match(status.banner.text, /verified later than the current time/);
      assert.deepEqual(getEffectiveLimits(at), NO_KEY_LIMITS);
    }
  } finally { warnings.restore(); }
  assert.equal(warnings.lines.filter((line) => line.includes("says it was verified at")).length, 1, "logged once per distinct row");
  // A verification time a minute ahead (the batched mark between processes) is still accepted.
  metaSet("license_cache", row(new Date(Date.now() + 60_000).toISOString()));
  assert.equal(getLicenseStatus().state, "grace");
  assert.deepEqual(getEffectiveLimits(), UNLIMITED);
});

// ── 3. The platform URL ─────────────────────────────────────────────────────────────────────

test("the platform URL is https, or http only to loopback", () => {
  for (const ok of ["", "https://channelgate.dev", "https://staging.example.test/channelgate/api", "http://127.0.0.1:9/channelgate/api", "http://localhost:8080", "http://[::1]:4000/api", "HTTPS://Example.test"]) {
    assert.equal(platformUrlProblem(ok), "", ok);
  }
  for (const [bad, pattern] of [
    ["http://staging.example.test", /https:\/\//],
    ["http://10.0.0.5/api", /https:\/\//],
    ["http://127.example.test", /https:\/\//],
    ["ftp://channelgate.dev", /https:\/\//],
    ["file:///etc/passwd", /https:\/\//],
    ["channelgate.dev", /not a valid address/],
    ["https://user:pass@channelgate.dev", /user name or password/],
    ["https://channelgate.dev/?x=1", /query/],
    ["https://channelgate.dev/#frag", /fragment/],
  ] as const) {
    assert.match(platformUrlProblem(bad), pattern, bad);
  }
});

test("a refused platform URL is re-checked at use: no request carries the key, and notices still render", async () => {
  networkMode();
  process.env.CHANNELGATE_PLATFORM_URL = "http://staging.example.test/api";
  try {
    assert.throws(() => platformBaseUrl(), /platform URL refused/);
    assert.equal(configuredPlatformUrl(), "http://staging.example.test/api");
    assert.equal(signupUrl(), DEFAULT_PLATFORM_URL, "a notice falls back to the compiled-in site instead of throwing");
    const calls: unknown[] = [];
    const result = await verifyLicense({ fetchImpl: async (...args: unknown[]) => { calls.push(args); return { status: 200, json: async () => ({}) }; } });
    assert.equal(calls.length, 0, "the key was never sent");
    assert.equal(result.outcome, "unreachable");
    assert.match(result.detail, /^platform URL refused: /);
    assert.equal(getLicenseStatus().platformUrl, "http://staging.example.test/api", "the card still shows what is configured");
  } finally {
    process.env.CHANNELGATE_PLATFORM_URL = AMBIENT_PLATFORM_URL;
  }
});

test("saving a refused platform URL is a 400 with a plain message, and nothing is saved", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api", createSettingsRouter({}));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/api`;
  const put = async (body: unknown) => {
    const res = await fetch(`${base}/settings`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) as { error?: string } };
  };
  try {
    const before = configuredPlatformUrl();
    const refused = await put({ platformUrl: "http://staging.example.test/api" });
    assert.equal(refused.status, 400);
    assert.match(String(refused.body.error), /must start with https:\/\/, because the license key is sent to it/);
    assert.equal(configuredPlatformUrl(), before);
    assert.equal((await put({ platformUrl: "https://staging.example.test/api/" })).status, 200);
    assert.equal(platformBaseUrl(), "https://staging.example.test/api");
    assert.equal((await put({ platformUrl: "http://127.0.0.1:9/channelgate/api" })).status, 200);
    assert.equal((await put({ platformUrl: "" })).status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    process.env.CHANNELGATE_PLATFORM_URL = AMBIENT_PLATFORM_URL;
  }
});

// ── Boot and edge paths ─────────────────────────────────────────────────────────────────────

test("boot verification returns at once, verifies in the background, and stops cleanly", async () => {
  networkMode();
  const license = makeTestLicense(ENTERPRISE);
  let answered!: () => void;
  const done = new Promise<void>((resolve) => { answered = resolve; });
  const stop = startLicenseVerification({
    intervalMs: 60 * 60 * 1000,
    fetchImpl: async () => { setImmediate(answered); return { status: 200, json: async () => ({ ok: true, license, signature: signTestLicense(license) }) }; },
  });
  await done;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getLicenseStatus().state, "valid");
  stop();
  stopLicenseVerification();
});

test("a check with no key records no_key; a throwing state listener and a corrupt cache row change nothing", async () => {
  networkMode();
  delete process.env.CHANNELGATE_LICENSE_KEY;
  assert.equal((await verifyLicense({ fetchImpl: unreachable })).outcome, "no_key");
  process.env.CHANNELGATE_LICENSE_KEY = KEY;
  metaSet("license_cache", "{not json");
  const listener = () => { throw new Error("listener bug"); };
  licenseEvents.on("license", listener);
  const warnings = captureWarnings();
  try {
    resetLicenseAnnouncements();
    const result = await verifyLicense({ fetchImpl: unreachable });
    assert.equal(result.state, "grace");
  } finally {
    warnings.restore();
    licenseEvents.off("license", listener);
  }
  assert.ok(warnings.lines.some((line) => line.includes("state listener threw")));
  assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
});

// ── 4. The licence clock (last: these raise this process's high-water mark) ──────────────────

const DAY = 24 * 60 * 60 * 1000;

test("licence time never runs behind the system clock and the mark is persisted", () => {
  const before = Date.now();
  const t = licenseNow();
  assert.ok(t >= before);
  assert.ok(Number(metaGet("license_clock_high_water")) >= before - 60_000, "the mark is in _meta, so it survives a restart");
  assert.equal(licenseNow(before + 5 * DAY), before + 5 * DAY, "a later supplied clock is used as given");
  assert.ok(Number(metaGet("license_clock_high_water")) < before + DAY, "a supplied clock is not remembered as a time seen");
});

test("setting the clock back cannot revive an expired licence or a lapsed grace window", async () => {
  networkMode();
  // The license expired yesterday by the real clock.
  const expired = makeTestLicense({ ...ENTERPRISE, expiresAt: new Date(Date.now() - DAY).toISOString() });
  const keyHash = sha256Hex(KEY);
  metaSet("license_cache", JSON.stringify({ license: expired, signature: signTestLicense(expired), verifiedAt: new Date(Date.now() - 3 * DAY).toISOString(), keyHash }));
  metaSet("license_last_check", JSON.stringify({ outcome: "verified", at: new Date(Date.now() - 3 * DAY).toISOString(), detail: "", keyHash }));
  assert.equal(getLicenseStatus().state, "expired");
  assert.equal(getLicenseStatus(Date.now() - 2 * DAY).state, "expired", "a clock two days back is judged against the latest time seen");
  assert.deepEqual(getEffectiveLimits(Date.now() - 2 * DAY), NO_KEY_LIMITS);

  // Grace: the last good check was 20 days ago (grace ended 6 days ago); an unreachable check now.
  const live = makeTestLicense(ENTERPRISE);
  metaSet("license_cache", JSON.stringify({ license: live, signature: signTestLicense(live), verifiedAt: new Date(Date.now() - 20 * DAY).toISOString(), keyHash }));
  metaSet("license_last_check", JSON.stringify({ outcome: "unreachable", at: new Date().toISOString(), detail: "platform unreachable", keyHash }));
  assert.equal(getLicenseStatus(Date.now() - 10 * DAY).state, "expired_grace", "ten days back would have been inside grace");
});

test("a signed issuedAt raises the mark, and a clock more than a day behind it is logged once", async () => {
  networkMode();
  const issuedAt = Date.now() + 2 * DAY;
  const warnings = captureWarnings();
  try {
    await verifiedEnterprise({ issuedAt: new Date(issuedAt).toISOString() });
    assert.ok(Number(metaGet("license_clock_high_water")) >= issuedAt, "the platform's signed time is a time seen");
    assert.ok(licenseNow() >= issuedAt, "the system clock is now two days behind the mark");
    licenseNow();
    getLicenseStatus();
  } finally { warnings.restore(); }
  assert.equal(warnings.lines.filter((line) => line.includes("more than a day behind")).length, 1);
  // A verification made while the clock is behind is stamped with the later time.
  await verifiedEnterprise({ issuedAt: new Date(issuedAt).toISOString() });
  assert.ok(Date.parse(getLicenseStatus().verifiedAt) >= issuedAt);
});

// A forward excursion of the system clock must not be remembered for good: the mark is never
// lowered, so remembering it would expire every licence permanently.
test("a system clock that ran years ahead for a moment is used but not remembered", async () => {
  networkMode();
  metaSet("license_clock_high_water", "");
  resetLicenseClock();
  const base = licenseNow();
  const markBefore = Number(metaGet("license_clock_high_water"));
  const license = await verifiedEnterprise({ expiresAt: new Date(base + 365 * DAY).toISOString() });
  const realNow = Date.now;
  const warnings = captureWarnings();
  try {
    Date.now = () => realNow() + 3 * 365 * DAY;
    assert.ok(licenseNow() >= base + 3 * 365 * DAY - DAY, "licence time is never behind the system clock");
    assert.equal(getLicenseStatus().state, "expired", "while the clock is ahead, the licence is judged against it");
  } finally {
    Date.now = realNow;
    warnings.restore();
  }
  assert.ok(warnings.lines.some((line) => line.includes("only remembered once it has held")));
  assert.ok(Number(metaGet("license_clock_high_water")) < base + DAY, "the excursion was not written into the mark");
  assert.ok(Number(metaGet("license_clock_high_water")) >= markBefore);
  assert.ok(licenseNow() < base + DAY);
  // The clock is corrected: a fresh valid signed answer restores the licence.
  await verifyLicense({ fetchImpl: signedAnswer(license) });
  assert.equal(getLicenseStatus().state, "valid");
  assert.deepEqual(getEffectiveLimits(), UNLIMITED);
});

test("a clock that holds far ahead for a day of uptime is remembered, and deleting the mark recovers", async () => {
  networkMode();
  metaSet("license_clock_high_water", "");
  let mono = 0;
  resetLicenseClock({ monotonic: () => mono });
  const base = licenseNow();
  const license = await verifiedEnterprise({ expiresAt: new Date(base + 365 * DAY).toISOString() });
  const realNow = Date.now;
  let wall = base + 3 * 365 * DAY;
  const stored = () => Number(metaGet("license_clock_high_water"));
  const warnings = captureWarnings();
  try {
    Date.now = () => wall;
    licenseNow();
    mono += 12 * 60 * 60 * 1000; wall += 12 * 60 * 60 * 1000;
    licenseNow();
    assert.ok(stored() < base + DAY, "half a day is not enough");
    // The wall clock jumps again (it no longer keeps pace with the monotonic clock): start over.
    mono += 60_000; wall += DAY;
    licenseNow();
    mono += 23 * 60 * 60 * 1000; wall += 23 * 60 * 60 * 1000;
    licenseNow();
    assert.ok(stored() < base + DAY, "the day is counted from the last jump");
    mono += 60 * 60 * 1000; wall += 60 * 60 * 1000;
    licenseNow();
    assert.equal(stored(), wall, "a clock that kept pace for a day of uptime is the latest time seen");
  } finally {
    Date.now = realNow;
    warnings.restore();
  }
  assert.ok(warnings.lines.some((line) => line.includes("has held more than a day ahead")));
  // The clock is put right afterwards: the remembered time stays, so the licence reads expired.
  const behind = captureWarnings();
  try {
    resetLicenseClock({ monotonic: () => mono });
    await verifyLicense({ fetchImpl: signedAnswer(license) });
    assert.equal(getLicenseStatus().state, "expired");
  } finally { behind.restore(); }
  assert.ok(behind.lines.some((line) => line.includes("delete the license_clock_high_water row")), "the log line names the recovery");
  // The documented recovery: stop the gateway (the in-process memory goes), delete the row.
  metaSet("license_clock_high_water", "");
  resetLicenseClock();
  await verifyLicense({ fetchImpl: signedAnswer(license) });
  assert.equal(getLicenseStatus().state, "valid");
  assert.ok(stored() < base + DAY);
});
