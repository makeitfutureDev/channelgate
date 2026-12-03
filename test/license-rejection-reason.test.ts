// OPS-11 (2026-11-25 QA): a license answer that fails its signature check must be reported as
// exactly that — never as an unreachable platform — while the enforcement stays where it was.
//
// The failing fixtures were an ALTERED offline payload, the same payload with no
// CHANNELGATE_LICENSE_PUBLIC_KEY (so it is checked against the embedded production key), and the
// altered payload with no license key at all. Each failed closed correctly, but the admin card said
// "This key has not been verified yet — the ChannelGate platform is unreachable" (or nothing, with
// no key), and PUT /api/settings refused organization instructions with a bare 403 "bad request".
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import test, { beforeEach } from "node:test";
import express from "express";
import { ensureTestEnv, signTestLicense, testLicensePublicKeyPem } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
// Loaded untyped: the helper's defaults infer `null` for fields these fixtures fill in.
const { makeTestLicense } = await load("./helpers.js");
const {
  getLicenseStatus, getEffectiveLimits, offlineLicense, offlinePayloadRejection, verifyLicense, resetLicenseAnnouncements, resolveLicenseState, bannerFor,
} = await load("../src/ee/license.js");
const { enterpriseFeatureEnabled } = await load("../src/ee/feature-entitlements.js");
const { NO_KEY_LIMITS } = await load("../src/ee/tiers.js");
const { saveSettings, getAgentsInstructions } = await load("../src/config/settings.js");
const { metaSet } = await load("../src/db/index.js");
const { createSettingsRouter } = await load("../src/web/routes/settings.js");
const { webErrorHandler, errorBody } = await import("../src/web/error-handler.ts");
const { describeOfflinePayloadRejection } = await import("../src/ee/license-diagnostics.ts");

const ENTERPRISE = { tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } };
const enterpriseFeatures = (status: { features: Record<string, unknown> }) => Object.entries(status.features).filter(([key, value]) => key !== "costHistoryDays" && value === true);

// The QA fixtures, rebuilt in process: signed by the suite's own keypair, then tampered with.
function signedPayload() {
  const license = makeTestLicense({ ...ENTERPRISE, expiresAt: "2027-12-31T00:00:00.000Z" });
  return { license, signature: signTestLicense(license) };
}
function alteredPayload() {
  const payload = signedPayload();
  return JSON.stringify({ ...payload, license: { ...payload.license, expiresAt: "2099-12-31T00:00:00.000Z" } });
}

function fixture({ payload, publicKey = true, licenseKey = "" }: { payload: string; publicKey?: boolean; licenseKey?: string }) {
  process.env.CHANNELGATE_LICENSE_PAYLOAD = payload;
  if (publicKey) process.env.CHANNELGATE_LICENSE_PUBLIC_KEY = testLicensePublicKeyPem();
  else delete process.env.CHANNELGATE_LICENSE_PUBLIC_KEY;
  if (licenseKey) process.env.CHANNELGATE_LICENSE_KEY = licenseKey;
  else delete process.env.CHANNELGATE_LICENSE_KEY;
}

beforeEach(() => {
  saveSettings({ licenseKey: "", agentsInstructions: "" });
  metaSet("license_cache", "");
  metaSet("license_last_check", "");
  resetLicenseAnnouncements();
});

test.after(() => {
  // Leave the suite's standard enterprise environment behind for anything sharing this process.
  process.env.CHANNELGATE_LICENSE_PUBLIC_KEY = testLicensePublicKeyPem();
  process.env.CHANNELGATE_LICENSE_PAYLOAD = JSON.stringify(signedPayload());
});

function assertFailsClosed(status: { tier: string; features: Record<string, unknown>; limits: unknown }) {
  assert.equal(status.tier, "none");
  assert.deepEqual(enterpriseFeatures(status), []);
  assert.deepEqual(status.limits, NO_KEY_LIMITS);
  assert.deepEqual(getEffectiveLimits(), NO_KEY_LIMITS);
  assert.equal(enterpriseFeatureEnabled("organizationInstructions"), false);
}

test("an altered offline payload is reported as a failed signature, not an unreachable platform", async () => {
  fixture({ payload: alteredPayload(), licenseKey: "cg-qa-license-key-TEST1234" });
  assert.equal(offlineLicense(), null);
  // The key is still checked online; the platform is unreachable in the QA fixture.
  await verifyLicense({ fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  const status = getLicenseStatus();
  assertFailsClosed(status);
  assert.equal(status.state, "payload_rejected");
  assert.match(status.reason, /failed signature verification against the configured CHANNELGATE_LICENSE_PUBLIC_KEY/);
  assert.match(status.reason, /changed after it was signed/);
  assert.equal(status.banner.level, "error");
  assert.match(status.banner.text, /offline license payload was rejected/);
  assert.doesNotMatch(status.banner.text, /unreachable|not been verified yet/);
  assert.notEqual(status.reason, "fetch failed");
  assert.equal(status.offlinePayloadRejected, status.reason);
});

test("an offline payload checked against the embedded key says the public key setting is missing", () => {
  fixture({ payload: JSON.stringify(signedPayload()), publicKey: false, licenseKey: "cg-qa-license-key-TEST1234" });
  const rejection = offlinePayloadRejection();
  assert.deepEqual({ problem: rejection.problem, publicKeySource: rejection.publicKeySource }, { problem: "signature", publicKeySource: "embedded" });
  const status = getLicenseStatus();
  assertFailsClosed(status);
  assert.equal(status.state, "payload_rejected");
  assert.match(status.reason, /CHANNELGATE_LICENSE_PUBLIC_KEY is not set/);
  assert.match(status.banner.text, /Set CHANNELGATE_LICENSE_PUBLIC_KEY to the public key the payload was issued for/);
  assert.doesNotMatch(status.banner.text, /unreachable/);
});

test("without a license key the card names the rejected payload instead of a silent no_key", () => {
  fixture({ payload: alteredPayload() });
  const status = getLicenseStatus();
  assertFailsClosed(status);
  assert.equal(status.hasLicenseKey, false);
  assert.equal(status.state, "payload_rejected");
  assert.notEqual(status.banner, null);
  assert.match(status.banner.text, /failed signature verification/);
});

test("unreadable and malformed payloads each get their own reason", () => {
  fixture({ payload: "not a payload" });
  assert.match(getLicenseStatus().reason, /not readable JSON/);
  const forged = signedPayload();
  fixture({ payload: JSON.stringify({ ...forged, license: { ...forged.license, tier: "platinum" } }) });
  assert.match(getLicenseStatus().reason, /not a well-formed license/);
  assertFailsClosed(getLicenseStatus());
});

test("a payload that verifies is unchanged: valid, enterprise, no rejection", () => {
  fixture({ payload: JSON.stringify(signedPayload()), licenseKey: "cg-qa-license-key-TEST1234" });
  const status = getLicenseStatus();
  assert.equal(status.state, "valid");
  assert.equal(status.tier, "enterprise");
  assert.equal(status.offlinePayloadRejected, "");
  assert.equal(offlinePayloadRejection(), null);
});

test("an online-verified key keeps its tier next to a rejected payload, and the card still names it", async () => {
  fixture({ payload: alteredPayload(), licenseKey: "cg-net-key" });
  const license = makeTestLicense({ tier: "free", limits: { conversations: null, messagesPerConversationPerMonth: 500 } });
  await verifyLicense({ fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, license, signature: signTestLicense(license) }) }) });
  const status = getLicenseStatus();
  assert.equal(status.state, "valid");
  assert.equal(status.tier, "free");
  assert.match(status.offlinePayloadRejected, /failed signature verification/);
});

test("the rejected state only renames resolutions that already carried the no-key limits", () => {
  const offlineRejection = describeOfflinePayloadRejection("signature", "configured");
  const now = Date.parse("2026-06-10T00:00:00Z");
  const check = (outcome: string) => ({ outcome, at: "2026-06-09T00:00:00Z", detail: "fetch failed", keyHash: "hash" });
  const cache = { license: { tier: "enterprise", limits: ENTERPRISE.limits, keyId: "k1", expiresAt: null }, signature: "s", verifiedAt: "2026-06-05T00:00:00Z", keyHash: "hash" };
  for (const input of [
    { keyPresent: false, cache: null, lastCheck: null },
    { keyPresent: true, cache: null, lastCheck: check("unreachable") },
  ]) {
    const before = resolveLicenseState({ ...input, now });
    const after = resolveLicenseState({ ...input, now, offlineRejection });
    assert.equal(after.state, "payload_rejected");
    assert.deepEqual(after.limits, before.limits);
    assert.equal(after.license, null);
    assert.equal(before.license, null);
  }
  // A key the platform positively judged, or a cached tier, keeps its own state and limits.
  for (const input of [
    { keyPresent: true, cache, lastCheck: check("verified") },
    { keyPresent: true, cache, lastCheck: check("unreachable") },
    { keyPresent: true, cache: null, lastCheck: check("invalid") },
    { keyPresent: true, cache: null, lastCheck: check("revoked") },
  ]) {
    const before = resolveLicenseState({ ...input, now });
    const after = resolveLicenseState({ ...input, now, offlineRejection });
    assert.equal(after.state, before.state);
    assert.deepEqual(after.limits, before.limits);
  }
});

test("a platform answer that fails its signature is named in the grace banner, with the same limits", async () => {
  fixture({ payload: "", licenseKey: "cg-net-key" });
  delete process.env.CHANNELGATE_LICENSE_PAYLOAD;
  const forged = makeTestLicense(ENTERPRISE);
  await verifyLicense({ fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, license: forged, signature: signTestLicense(forged, generateKeyPairSync("ed25519").privateKey) }) }) });
  const status = getLicenseStatus();
  assert.equal(status.state, "grace");
  assert.equal(status.reason, "signature verification failed");
  assert.deepEqual(status.limits, NO_KEY_LIMITS);
  assert.match(status.banner.text, /platform's answer failed signature verification/);
  assert.doesNotMatch(status.banner.text, /unreachable/);
  // A genuinely unreachable platform keeps the old wording.
  assert.match(bannerFor({ state: "grace", license: null, reason: "fetch failed" }).text, /platform is unreachable/);
});

test("PUT /api/settings answers an Enterprise refusal with its real reason and code", async (t) => {
  fixture({ payload: alteredPayload(), licenseKey: "cg-qa-license-key-TEST1234" });
  const app = express();
  app.use(express.json());
  app.use("/api", createSettingsRouter({}));
  app.use(webErrorHandler);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const res = await fetch(`http://127.0.0.1:${address.port}/api/settings`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ agentsInstructions: "Organization rule from QA." }),
  });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Organization-wide agent instructions requires an active Enterprise license.", code: "enterprise_required" });
  assert.equal(getAgentsInstructions(), "", "the refusal still stores nothing");
  // …and the admin card's own endpoint names the rejected payload.
  const card = await (await fetch(`http://127.0.0.1:${address.port}/api/license`)).json();
  assert.equal(card.state, "payload_rejected");
  assert.match(card.banner.text, /failed signature verification/);
  assert.doesNotMatch(card.banner.text, /unreachable/);
});

test("the error handler still masks anything not marked exposable", () => {
  assert.deepEqual(errorBody({ status: 403, message: "internal detail", code: "enterprise_required" }), { error: "bad request" });
  assert.deepEqual(errorBody({ message: "boom" }), { error: "internal error" });
  assert.deepEqual(errorBody({ status: 400, expose: true, message: "Unexpected token", code: "Not A Code!" }), { error: "Unexpected token" });
});
