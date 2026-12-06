// GET /api/settings is generated from the gateway settings table (src/config/gateway-settings.ts
// `listing`, values through src/config/settings.js GATEWAY_SETTING_READERS). What this proves on
// top of the characterization golden (test/gateway-settings-characterization.test.ts), generated
// from the table so a new secret is covered without editing this file:
//   - with every secret set to a unique marker, no marker appears anywhere in the listing, and
//     every declared presence path says the secret is set;
//   - a secret declared with a `path` (a value in the listing) is refused when the table loads;
//   - a secret with no listing declared is still listed as presence and last four only;
//   - every listed key has a place in the listing order and a getter.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { gatewaySettingsSeed } from "./fixtures/gateway-settings-fixture.ts";

ensureTestEnv();

type Json = Record<string, any>;
const table = await import("../src/config/gateway-settings.ts");
const { GATEWAY_SETTINGS_FIELDS: FIELDS, GATEWAY_SETTINGS_LISTING_ORDER: ORDER, gatewaySettingListing } = table;
type Field = (typeof FIELDS)[number];
const settings = await import("../src/config/settings.js");
const { saveSettings, settingsForApi, listedGatewaySettings, GATEWAY_SETTING_READERS } = settings;
const { QWEN_PROVIDERS } = await import("../src/engines/qwen.js");

const at = (value: Json, path: string): unknown => path.split(".").reduce<any>((node, key) => (node == null ? undefined : node[key]), value);
// A marker each secret getter accepts as a value (the Gemini key's shape is checked on read).
const marker = (name: string, index: number) => `cg-sweep-${name}-${String(1000 + index)}`;
const base = (): Json => gatewaySettingsSeed({ adminPasswordHash: "scrypt$hash", fsRoot: tempDir("cg-gwset-listing-") });

test("every secret set to a marker: no marker leaves, every declared presence path is true", () => {
  const seed = base();
  const markers: Record<string, string> = {};
  let index = 0;
  for (const field of FIELDS.filter((f) => f.secret && f.type === "string")) {
    // A family's live keys (the provider credentials) each get their own marker.
    const keys = field.family ? QWEN_PROVIDERS.map((provider: Json) => provider.settings.apiKey).filter((key: string) => field.family!.pattern?.test(key)) : [field.name];
    assert.ok(keys.length > 0, `${field.name}: no live key to sweep`);
    for (const key of keys) seed[key] = markers[key] = marker(key, index++);
  }
  saveSettings(seed);
  const listing = settingsForApi() as Json;
  const text = JSON.stringify(listing);
  for (const [key, value] of Object.entries(markers)) assert.equal(text.includes(value), false, `${key}'s value is listed`);
  // The structured secrets keep the fixture's markers (a license's key, an organization secret).
  assert.equal(text.includes("cg-marker-"), false, "a fixture secret marker is listed");
  assert.equal(text.includes("cg-sweep-"), false);

  for (const field of FIELDS.filter((f) => f.secret)) {
    const listed = gatewaySettingListing(field);
    if (listed === "omitted") continue;
    assert.ok(!("path" in listed), `${field.name}: a secret listed at a path`);
    assert.equal(at(listing, listed.has), true, `${field.name}: ${listed.has} says it is set`);
    if (listed.last4 && Object.hasOwn(markers, field.name)) assert.equal(at(listing, listed.last4), markers[field.name].slice(-4), `${field.name}: ${listed.last4}`);
  }
  for (const provider of QWEN_PROVIDERS as Json[]) {
    const card = (listing.qwenProviders as Json[]).find((entry) => entry.id === provider.id);
    if (card) assert.equal(card.hasApiKey, true, `${provider.id}: the provider card says its key is set`);
  }
});

test("a secret declared at a path is refused when the table loads", () => {
  const field = { name: "vendorToken", type: "string", secret: "revealable", writer: "form", authority: "admin", applies: "live", section: "internal" } as const;
  assert.throws(() => gatewaySettingListing({ ...field, listing: { path: "vendorToken" } }), /never at a path/);
  assert.throws(() => gatewaySettingListing({ ...field, secret: "write-only", listing: { path: "vendor.token" } }), /never at a path/);
  assert.throws(() => gatewaySettingListing({ ...field, secret: "hash", listing: { has: "hasVendorToken", path: "vendorToken" } as never }), /never at a path/);
  // Presence only for secrets; a family is listed by the derived part.
  assert.throws(() => gatewaySettingListing({ ...field, secret: undefined, listing: { has: "hasVendorToken" } }), /only a secret/);
  assert.throws(() => gatewaySettingListing({ ...field, family: { prefix: "vendorToken:" }, listing: { has: "hasVendor" } }), /family/);
  assert.throws(() => gatewaySettingListing({ ...field, listing: { has: "has vendor" } }), /not a dotted path/);
  // Every entry of the real table passed the same check when the module loaded.
  for (const entry of FIELDS) assert.doesNotThrow(() => gatewaySettingListing(entry), entry.name);
});

test("a secret with no listing declared is still masked: presence and last four at the top level", () => {
  const seed = base();
  seed.vendorToken = "cg-sweep-vendorToken-4321";
  saveSettings(seed);
  const fields = [{ name: "vendorToken", type: "string", secret: "write-only", writer: "form", authority: "admin", applies: "live", section: "internal" }] as unknown as Field[];
  assert.deepEqual(gatewaySettingListing(fields[0]), { has: "hasVendorToken", last4: "vendorTokenLast4" });
  assert.deepEqual(listedGatewaySettings(fields), { hasVendorToken: true, vendorTokenLast4: "4321" });
  const plain = [{ ...fields[0], secret: undefined }] as unknown as Field[];
  assert.deepEqual(listedGatewaySettings(plain), { vendorToken: "cg-sweep-vendorToken-4321" }, "a plain key lists its stored value under its name");
  delete seed.vendorToken;
  saveSettings({ ...seed, vendorToken: undefined });
});

test("every listed key has a place in the listing order and a getter; every getter belongs to a listed key", () => {
  const order = new Set(ORDER);
  const listedNames = new Set<string>();
  for (const field of FIELDS) {
    const listed = gatewaySettingListing(field);
    if (listed === "omitted") continue;
    listedNames.add(field.name);
    const paths = "path" in listed ? [listed.path] : [listed.has, ...(listed.last4 ? [listed.last4] : [])];
    for (const path of paths) assert.ok(order.has(path), `${field.name}: ${path} has no place in the listing order`);
    assert.ok(Object.hasOwn(GATEWAY_SETTING_READERS, field.name), `${field.name}: no getter in GATEWAY_SETTING_READERS`);
  }
  for (const name of Object.keys(GATEWAY_SETTING_READERS)) assert.ok(listedNames.has(name), `GATEWAY_SETTING_READERS.${name} is no listed key`);
  // The order is the answer's order: settingsForApi lists exactly its paths (the spread slots are
  // the per-engine default keys).
  saveSettings(base());
  const listing = settingsForApi() as Json;
  const top = ORDER.filter((path) => !path.startsWith("...")).map((path) => path.split(".")[0]);
  assert.deepEqual(Object.keys(listing).filter((key) => !/^default\w+(?:Model|Effort)$|^licenseDefault(?:Model|Effort):/.test(key)), [...new Set(top)]);
});
