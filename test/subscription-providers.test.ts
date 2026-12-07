// The subscription-provider table is complete over what the engine adapters declare: every
// provider id a registered adapter names in `subscriptionUsage` (the built-ins plus one license of
// every kind) has an entry in SUBSCRIPTION_PROVIDERS and in the sign-in record, and every entry is
// declared by some adapter. Dispatch goes through own properties only.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Provider networking is disabled in this fixture"); };
const { SUBSCRIPTION_PROVIDERS, subscriptionProvider } = await import("../src/gateway/subscription-providers.ts");
const { SUBSCRIPTION_SIGN_INS } = await import("../src/gateway/subscription-signin.ts");
const { normalizeSubscriptionUsage } = await import("../src/gateway/subscription-usage.js");
globalThis.fetch = realFetch;
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { LICENSE_KIND_IDS, LICENSE_KINDS } = await import("../src/engines/license-state.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-subscription-providers-key-0001";
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const serviceAccount = JSON.stringify({ type: "service_account", project_id: "fixture-project-1", private_key_id: "kid-fixture", private_key: PEM, client_email: "runner@fixture-project-1.iam.gserviceaccount.com" });
const INPUTS: Record<string, Record<string, unknown>> = {
  "codex-login": { type: "business" },
  "claude-login": { type: "business" },
  "codex-api": { type: "api", apiKey: KEY },
  "codex-aws": { type: "api", region: "eu-central-1", apiKey: KEY, models: ["openai.gpt-6.2-sol"] },
  "codex-gcp": { type: "api", region: "global", serviceAccount, models: ["gpt-6.2-sol"] },
  "codex-azure": { type: "enterprise", baseUrl: "https://acme.openai.azure.com/openai/v1", apiKey: KEY, authScheme: "api-key", apiVersion: "2025-04-01-preview", models: ["gpt-deploy"] },
  "claude-api": { type: "api", baseUrl: "https://llm.example.com", apiKey: KEY, authScheme: "bearer", models: ["team-large"] },
  "claude-aws": { type: "api", region: "eu-central-1", apiKey: KEY },
  "claude-gcp": { type: "api", region: "europe-west1", serviceAccount },
  "claude-azure": { type: "enterprise", baseUrl: "https://acme.services.ai.azure.com/anthropic", apiKey: KEY },
  "agy-login": {},
};
// Every kind a license can be added of (Antigravity's API-key and Cloud kinds come in a later release).
const licensed = (LICENSE_KIND_IDS as readonly string[]).filter((kind) => (LICENSE_KINDS as Record<string, { available?: boolean }>)[kind].available !== false).map((kind) => {
  assert.ok(INPUTS[kind], `the fixture creates a license of kind ${kind}`);
  return (store.createLicense({ kind, label: `Providers ${kind}`, ...INPUTS[kind] }) as unknown as { id: string }).id;
});
getSettings();

type Usage = { provider?: unknown } | undefined;
const declared = () => new Map((registry.ENGINE_IDS as readonly string[])
  .map((engine) => [engine, (registry.adapterFor(engine)?.subscriptionUsage as Usage)?.provider] as const)
  .filter(([, provider]) => provider !== undefined));

test("the engine table holds the built-ins and one license of every kind", () => {
  for (const id of licensed) assert.ok(registry.ENGINE_IDS.includes(id), `${id} is registered`);
  assert.ok(registry.ENGINE_IDS.includes("claude") && registry.ENGINE_IDS.includes("codex"));
});

test("every provider an adapter declares has a provider entry and a sign-in entry", () => {
  for (const [engine, provider] of declared()) {
    assert.equal(typeof provider, "string", `${engine} declares a provider id`);
    assert.ok(Object.hasOwn(SUBSCRIPTION_PROVIDERS, provider as string), `${engine}: SUBSCRIPTION_PROVIDERS has ${String(provider)}`);
    assert.ok(Object.hasOwn(SUBSCRIPTION_SIGN_INS, provider as string), `${engine}: SUBSCRIPTION_SIGN_INS has ${String(provider)}`);
  }
});

test("every table entry is declared by some adapter, and the two records share their keys", () => {
  const providers = new Set(declared().values());
  for (const id of Object.keys(SUBSCRIPTION_PROVIDERS)) assert.ok(providers.has(id), `some adapter declares ${id}`);
  assert.deepEqual(Object.keys(SUBSCRIPTION_SIGN_INS).sort(), Object.keys(SUBSCRIPTION_PROVIDERS).sort());
});

test("each entry declares the whole protocol and the table is frozen", () => {
  assert.ok(Object.isFrozen(SUBSCRIPTION_PROVIDERS) && Object.isFrozen(SUBSCRIPTION_SIGN_INS));
  for (const [id, entry] of Object.entries(SUBSCRIPTION_PROVIDERS)) {
    assert.ok(Object.isFrozen(entry), id);
    assert.match(entry.endpoint, /^https:\/\//, id);
    for (const method of ["userAgent", "headers", "normalize", "enrich", "credentials"] as const) assert.equal(typeof entry[method], "function", `${id}.${method}`);
    assert.equal(typeof entry.userAgent(), "string");
  }
});

test("lookups are own-property only: inherited names and unknown providers find nothing", () => {
  for (const name of ["", "toString", "__proto__", "constructor", "hasOwnProperty", "qwen", "unknown", undefined, null, 7]) {
    assert.equal(subscriptionProvider(name), null, String(name));
  }
  // An unknown provider still normalizes to no windows, no plan and the generic reset count.
  assert.deepEqual(normalizeSubscriptionUsage("toString", { plan_type: "pro", rate_limit_reset_credits: { available_count: 2 } }),
    { windows: [], plan: "", resetCredits: { available: 2, resets: [] } });
});
