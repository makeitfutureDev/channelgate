import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, clearTestLicense, testLicenseEnv, makeTestLicense, signTestLicense } from "./helpers.js";

ensureTestEnv();
const { hasComposioSdkEntitlement } = await import("../src/ee/composio-entitlement.js");
const { sha256Hex } = await import("../src/ee/license.js");
const { metaSet } = await import("../src/db/index.js");

test("SDK entitlement requires Enterprise, honors expiry, and retains the published outage grace", () => {
  // Future dates: licence dates are judged against the later of the supplied clock and the latest
  // time this install has seen, so a fixture in the past would read as today.
  const year = new Date().getUTCFullYear() + 1;
  const at = (month, day) => Date.UTC(year, month - 1, day);
  const iso = (month, day) => new Date(at(month, day)).toISOString();
  try {
    clearTestLicense();
    assert.equal(hasComposioSdkEntitlement(), false);
    testLicenseEnv({ tier: "free" });
    assert.equal(hasComposioSdkEntitlement(), false);
    testLicenseEnv();
    assert.equal(hasComposioSdkEntitlement(), true);
    testLicenseEnv({ expiresAt: iso(2, 1) });
    assert.equal(hasComposioSdkEntitlement(at(2, 2)), false);

    clearTestLicense();
    process.env.CHANNELGATE_LICENSE_KEY = "outage-test-key";
    const license = makeTestLicense();
    const keyHash = sha256Hex(process.env.CHANNELGATE_LICENSE_KEY);
    metaSet("license_cache", JSON.stringify({ license, signature: signTestLicense(license), keyHash, verifiedAt: iso(2, 1) }));
    metaSet("license_last_check", JSON.stringify({ outcome: "unreachable", keyHash, at: iso(2, 2), detail: "fixture outage" }));
    assert.equal(hasComposioSdkEntitlement(at(2, 3)), true);
    assert.equal(hasComposioSdkEntitlement(at(2, 20)), true);
    assert.equal(hasComposioSdkEntitlement(at(3, 1)), false);
    for (const outcome of ["invalid", "revoked"]) {
      metaSet("license_last_check", JSON.stringify({ outcome, keyHash, at: iso(2, 2) }));
      assert.equal(hasComposioSdkEntitlement(at(2, 3)), false, outcome);
    }
  } finally { testLicenseEnv(); }
});
