// Google's Antigravity CLI (`agy`) declared as a third harness, as facts only: its HARNESSES entry,
// its three license kinds (the personal Google sign-in available, signed in from the server
// terminal; the API-key and Cloud kinds unavailable until a later release), and the
// harness/kind facts that replaced the two-way Claude-or-Codex branches of license-state.js. The
// Claude and Codex answers of those facts are pinned against the expressions they replaced.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { ensureTestEnv } from "./helpers.js";
import type { HarnessId } from "../src/engines/events.ts";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const state = await import("../src/engines/license-state.js");
const adapters: Record<string, any> = await import("../src/engines/license-adapters.js");
const { isValidModel } = await import("../src/engines/model-shape.ts");
const { runtimeSwitchHint } = await import("../src/gateway/runtime-switch-hint.ts");
type Loose = Record<string, any>;
const KINDS = state.LICENSE_KINDS as Record<string, Loose>;

const AGY_KINDS = ["agy-login", "agy-api", "agy-gcp"];
// The kinds that come in a later release: unavailable, with that reason.
const LATER = ["agy-api", "agy-gcp"];
const laterText = (id: string) => `${KINDS[id].label} licenses are not available in this build yet (later release).`;
const reset = () => saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });

test("Antigravity is the third harness, declared with its own facts, and a Beta one", () => {
  assert.deepEqual([...state.HARNESS_IDS], ["claude", "codex", "agy"]);
  const agy: Loose = state.HARNESSES.find((harness: Loose) => harness.id === "agy")!;
  assert.deepEqual({ ...agy, modelAliases: [...agy.modelAliases], legacyPickerModels: [...agy.legacyPickerModels], modelIdPattern: { ...agy.modelIdPattern }, planPatterns: agy.planPatterns.map((entry: Loose) => ({ ...entry })) }, {
    id: "agy", label: "Antigravity", historyDir: "conversations", tokenShape: "google", cumulativeSessionCost: false, defaultModel: "reported",
    modelAliases: [], legacyPickerModels: [], modelIdPattern: { source: "^gemini-", flags: "i" }, gatewaySignIn: "", channelLicenseFirst: false,
    beta: true, vendorApiHost: "generativelanguage.googleapis.com",
    planPatterns: [{ source: "enterprise", flags: "", type: "enterprise" }, { source: "\\b(?:free|plus|pro|ultra)\\b", flags: "", type: "subscription" }],
  });
  assert.ok(Object.isFrozen(agy));
  assert.deepEqual(state.HARNESSES.map((harness: Loose) => [harness.id, harness.beta]), [["claude", false], ["codex", false], ["agy", true]]);
  assert.equal(state.harnessLabel("agy"), "Antigravity");
  assert.ok(state.isHarnessId("agy"));
  // "gemini" is not the harness id: the voice ledger writes "gemini-live".
  assert.equal(state.isHarnessId("gemini"), false);
});

test("Antigravity's approval hook is not the CLI calling permission_prompt: only Claude Code is", () => {
  for (const [cli, calls] of [["claude", true], ["codex", false], ["agy", false], ["", false]] as const) {
    assert.equal(state.harnessCallsPermissionPrompt(cli), calls, cli);
  }
});

test("its three license kinds round-trip through their ids and carry their facts; only the personal sign-in is available", () => {
  const prefixes: Record<string, string> = { "agy-login": "agy-lic-", "agy-api": "agy-api-", "agy-gcp": "agy-gcp-" };
  for (const id of AGY_KINDS) {
    const kind: Loose = KINDS[id];
    assert.equal(kind.harness, "agy", id);
    assert.equal(kind.prefix, prefixes[id], id);
    assert.equal(kind.available, !LATER.includes(id), `${id} availability`);
    assert.equal(kind.unavailableReason, LATER.includes(id) ? "later release" : "", id);
    const licenseId = `${kind.prefix}0123abcd`;
    assert.ok(state.isLicenseShapedId(licenseId), licenseId);
    assert.equal(state.licenseKindOfId(licenseId)?.id, id);
    assert.equal(state.harnessOfLicenseId(licenseId), "agy");
    assert.equal(registry.harnessOf(licenseId), "agy", "a stored id names its harness without an adapter");
    assert.deepEqual(state.licenseOfRelaySecret(state.licenseRelaySecretName(licenseId)), { id: licenseId, kind: id });
  }
  assert.ok(state.isLicenseShapedId("agy-api-0123abcd"));
  assert.equal(state.isLicenseShapedId("agy-0123abcd"), false);
  assert.equal(state.isLicenseShapedId("agy-api-0123ABCD"), false);
  for (const id of state.LICENSE_KIND_IDS.filter((kind: string) => !AGY_KINDS.includes(kind))) assert.equal(KINDS[id].available, true, id);

  const login: Loose = KINDS["agy-login"];
  assert.equal(login.relay, "AGY_LICENSE_ACCESS_TOKEN:");
  assert.equal(login.label, "Google sign-in (personal)");
  assert.deepEqual([...login.types], ["subscription", "business", "enterprise"]);
  assert.equal(login.provider, "");
  assert.equal(login.signIn, "terminal");
  const api: Loose = KINDS["agy-api"];
  assert.deepEqual({ relay: api.relay, label: api.label, provider: api.provider, credential: api.credential, fields: [...api.fields], authSchemes: [...api.authSchemes], relayHeaders: [...api.relayHeaders], defaultBaseUrl: api.defaultBaseUrl, modelsOptional: api.modelsOptional, types: [...api.types] }, {
    relay: "AGY_LICENSE_API_KEY:", label: "Gemini API key or model gateway", provider: "custom", credential: "key", fields: ["baseUrl", "apiKey", "authScheme", "models"],
    authSchemes: ["x-goog-api-key", "bearer"], relayHeaders: ["x-goog-api-key", "authorization"], defaultBaseUrl: "https://generativelanguage.googleapis.com", modelsOptional: true, types: ["api", "business", "enterprise"],
  });
  const gcp: Loose = KINDS["agy-gcp"];
  assert.deepEqual({ relay: gcp.relay, label: gcp.label, provider: gcp.provider, credential: gcp.credential, fields: [...gcp.fields], authSchemes: [...gcp.authSchemes], relayHeaders: [...gcp.relayHeaders], modelsOptional: gcp.modelsOptional, region: gcp.hints.region }, {
    relay: "AGY_LICENSE_GCP_TOKEN:", label: "Google Cloud project (Vertex AI / Gemini Enterprise)", provider: "vertex", credential: "service-account",
    fields: ["projectId", "region", "serviceAccount", "models"], authSchemes: ["bearer"], relayHeaders: ["authorization"], modelsOptional: true, region: "global",
  });
  assert.ok(state.API_AUTH_SCHEMES.includes("x-goog-api-key"));
});

test("only the personal Google sign-in carries a notice, and it states Google's terms", () => {
  for (const id of state.LICENSE_KIND_IDS) {
    const notice = KINDS[id].notice;
    if (id === "agy-login") {
      assert.match(notice, /^Google's Antigravity terms say that sharing, pooling or reselling individual entitlements across multiple users is not permitted/);
      assert.match(notice, /OAuth tokens may not be used directly inside third-party software; Google recommends a Gemini API key for that\./);
      assert.match(notice, /Violations may result in suspension of your Antigravity access\.$/);
    } else assert.equal(notice, "", id);
  }
  const catalog = store.licenseCatalog();
  const listed = Object.fromEntries(catalog.kinds.map((kind: Loose) => [kind.id, kind]));
  for (const id of state.LICENSE_KIND_IDS) {
    assert.equal(listed[id].available, !LATER.includes(id), `${id} reports whether it can be added`);
    assert.equal(listed[id].notice, KINDS[id].notice);
  }
  assert.deepEqual(catalog.harnesses.map((harness: Loose) => harness.id), ["claude", "codex", "agy"]);
  assert.ok(catalog.authSchemes.includes("x-goog-api-key"));
  // The catalog is what a browser receives: plain data, no function rides it.
  assert.deepEqual(JSON.parse(JSON.stringify(catalog)), catalog);
});

test("no Antigravity API-key or Cloud license can be added, edited or verified: they come in a later release", async () => {
  reset();
  const inputs: Record<string, Loose> = {
    "agy-api": { kind: "agy-api", label: "Gemini key", type: "api", apiKey: "fixture-gemini-key-0001" },
    "agy-gcp": { kind: "agy-gcp", label: "Gemini project", type: "api", projectId: "agy-fixture-project", region: "global" },
  };
  for (const id of LATER) {
    assert.throws(() => store.createLicense(inputs[id]), (error: Loose) => error.status === 400 && error.message === laterText(id), id);
  }
  assert.deepEqual(store.listLicenseRecords(), [], "nothing was stored");

  // A record somebody wrote into settings.json by hand is kept, read for what it is, and inert.
  const handWritten = { id: "agy-api-0123abcd", kind: "agy-api", label: "Hand-written Gemini key", type: "api", baseUrl: "https://generativelanguage.googleapis.com", apiKey: "fixture-gemini-key-0002", authScheme: "x-goog-api-key", models: [] };
  saveSettings({ engineLicenses: [handWritten], engineEnabled: { claude: true, codex: true, [handWritten.id]: true } });
  getSettings();
  assert.equal(store.listLicenseRecords().length, 1);
  assert.equal(registry.adapterFor(handWritten.id), null, "no adapter: it can never run");
  assert.ok(!registry.ENGINE_IDS.includes(handWritten.id));
  const status = await store.licenseStatusFor(handWritten.id);
  assert.deepEqual(status, { ready: false, signedIn: false, method: "", plan: null, detail: laterText("agy-api") });
  assert.deepEqual(state.licenseApiHosts(), [], "it opens no engine destination");
  assert.throws(() => store.updateLicense(handWritten.id, { label: "Renamed" }), (error: Loose) => error.message === laterText("agy-api"));
  await assert.rejects(store.verifyLicense(handWritten.id, { fetchImpl: () => { throw new Error("must not be called"); } }), /not available in this build yet/);
  const verdict = await adapters.verifyProviderLicense(state.normalizeLicenseRecord(handWritten), { fetchImpl: () => { throw new Error("must not be called"); }, credentialValue: () => { throw new Error("must not be resolved"); } });
  assert.deepEqual(verdict, { ok: false, verified: false, detail: laterText("agy-api") });
  // …and it can still be deleted.
  await store.deleteLicense(handWritten.id);
  assert.deepEqual(store.listLicenseRecords(), []);
  reset();
});

test("a kind with no factory of its harness gets no adapter, never Claude's provider factory", () => {
  // The personal sign-in has its own factory, which needs the Antigravity template as its base.
  assert.equal(typeof adapters.licenseFactoryFor(KINDS["agy-login"]), "function");
  for (const id of LATER) {
    assert.equal(adapters.licenseFactoryFor(KINDS[id]), null, id);
    // Even once a kind were declared available, a harness with no factory has none.
    assert.equal(adapters.licenseFactoryFor({ ...KINDS[id], available: true }), null, `${id} without its availability gate`);
  }
  for (const id of state.LICENSE_KIND_IDS.filter((kind: string) => !LATER.includes(kind))) assert.equal(typeof adapters.licenseFactoryFor(KINDS[id]), "function", id);
  const records = [
    state.normalizeLicenseRecord({ id: "agy-lic-0123abcd", kind: "agy-login", label: "A", type: "subscription" }),
    state.normalizeLicenseRecord({ id: "agy-api-0123abcd", kind: "agy-api", label: "B", type: "api", apiKey: "fixture-gemini-key-0003" }),
    state.normalizeLicenseRecord({ id: "agy-gcp-0123abcd", kind: "agy-gcp", label: "C", type: "api", projectId: "agy-fixture-project", region: "europe-west4" }),
  ];
  assert.ok(records.every(Boolean), "the records themselves are well-formed");
  assert.deepEqual(adapters.buildLicenseAdapters({ claude: {}, codex: {} }, records), [], "no Antigravity base, no adapter");
  assert.deepEqual(adapters.buildLicenseAdapters({ claude: {}, codex: {}, agy: { id: "agy" } }, records).map((adapter: Loose) => adapter.id), ["agy-lic-0123abcd"]);
});

test("Antigravity is in no failover route, by id or by license", () => {
  for (const id of ["agy", "agy-api-0123abcd", "agy-lic-0123abcd", "agy-gcp-0123abcd"]) assert.deepEqual([...registry.fallbackTargets(id)], [], id);
  assert.deepEqual([...registry.fallbackTargets("claude")], ["codex"]);
  assert.deepEqual([...registry.fallbackTargets("codex")], ["claude"]);
});

test("the registry names its personal sign-in kind for the container credential gate", () => {
  assert.equal(registry.signInKindOf("agy-lic-0123abcd"), "agy-license");
  assert.equal(registry.signInKindOf("agy-api-0123abcd"), "");
  assert.equal(registry.signInKindOf("codex-lic-0123abcd"), "codex-license");
});

test("the engine event type's harness ids are HARNESS_IDS", () => {
  // Keyed by the union, so type-checking fails on a missing or extra id; compared with the facts.
  const declared: Record<HarnessId, true> = { claude: true, codex: true, agy: true };
  assert.deepEqual(Object.keys(declared), [...state.HARNESS_IDS]);
});

test("gemini-* model ids have a valid shape", () => {
  for (const model of ["gemini-4-neon-high", "gemini-3.1-pro-low", "gemini-3.8-flash-medium", "GEMINI-3.1-PRO-LOW"]) assert.ok(isValidModel(model), model);
  for (const model of ["gemini-", "gemini-live now", "gemini_3"]) assert.equal(isValidModel(model), false, model);
});

test("a harness declared before it can run is offered nowhere a choice is made", async () => {
  assert.deepEqual(registry.offeredHarnessIds(), ["claude", "codex"]);
  // The one test a word or a click is held to before it is read as a harness: a declared harness
  // without an adapter is not one (the settings layer and /model then refuse or read it as before).
  assert.deepEqual(["claude", "codex", "agy", "agy-api-0123abcd", "gemini", ""].map((id) => registry.isOfferedHarness(id)), [true, true, false, false, false, false]);
  const { approvedHarnessOptions } = await import("../src/gateway/approved-harnesses.js");
  const { normalizeApprovedEngines } = await import("../src/gateway/channel-engines.js");
  const values = approvedHarnessOptions().map((option: Loose) => option.value);
  assert.ok(values.includes("harness:codex") && !values.some((value: string) => value.includes("agy")), values.join(", "));
  assert.deepEqual(normalizeApprovedEngines(["harness:codex"]), ["harness:codex"]);
  assert.throws(() => normalizeApprovedEngines(["harness:agy"]), /harnesses \(harness:claude, harness:codex\)/);
  assert.equal(registry.engineLabel("agy"), "Antigravity", "named by its harness label, not its id");
});

test("a failed turn's switch hint offers only the harnesses the directive answers to", () => {
  const error = { details: { providerError: true, providerKind: "usage_limit", engine: "claude" } };
  const hint = runtimeSwitchHint(error);
  assert.match(hint, /say `codex` in this session/);
  assert.doesNotMatch(hint, /agy/);
});

test("no test runs the real Antigravity CLI", () => {
  const run = spawnSync("agy", ["--version"], { encoding: "utf8" });
  assert.equal(run.status, 127);
  assert.match(run.stderr, /not run by the test suite/);
});

// ── The facts that replaced the two-way branches: Claude and Codex answer exactly as before ────
// The expressions below are license-state.js's before the harness and kind facts, verbatim.
const shellQuote = (value: string) => `'${String(value).replace(/'/g, "'\\''")}'`;
function legacyLoginCommand(record: Loose) {
  if (!record || state.isProviderKind(record.kind)) return "";
  const home = shellQuote(state.licenseLoginHome(record.id));
  return record.kind === "codex-login"
    ? `install -d -m 700 ${home} && CODEX_HOME=${home} codex -c cli_auth_credentials_store='"file"' login --device-auth`
    : `install -d -m 700 ${home} && CLAUDE_CONFIG_DIR=${home} claude`;
}
function legacyEndpoint(record: Loose) {
  const kind: Loose = KINDS[record?.kind];
  if (!kind?.provider) return "";
  if (kind.provider === "bedrock") {
    if (!record.region) return "";
    return kind.harness === "codex" ? `https://bedrock-mantle.${record.region}.api.aws/openai/v1` : `https://bedrock-runtime.${record.region}.amazonaws.com`;
  }
  if (kind.provider === "vertex") {
    if (!record.region || !record.projectId) return "";
    const host = record.region === "global" || kind.harness === "codex" ? "aiplatform.googleapis.com" : `${record.region}-aiplatform.googleapis.com`;
    return kind.harness === "codex"
      ? `https://${host}/v1/projects/${record.projectId}/locations/${record.region}/publishers/openai/v1`
      : `https://${host}/v1`;
  }
  return record.baseUrl || "";
}
const LEGACY_VENDOR_API_HOSTS: Record<string, string> = { claude: "api.anthropic.com", codex: "api.openai.com" };
function legacyIsVendorApi(record: Loose) {
  const kind: Loose = KINDS[record?.kind];
  return kind?.provider === "custom" && state.licenseHosts(record)[0] === LEGACY_VENDOR_API_HOSTS[kind.harness];
}
function legacyTypeFromPlan(harness: string, plan: unknown) {
  const value = String(plan || "").trim().toLowerCase();
  if (!value) return "";
  if (/enterprise/.test(value)) return "enterprise";
  if (/^(?:edu|education|k12)/.test(value)) return "education";
  if (/^(?:team|business)/.test(value)) return "business";
  if (harness === "codex" && /^(?:free|go|plus|pro|prolite|pro_lite)$/.test(value)) return "subscription";
  if (harness === "claude" && /^(?:free|pro|max)/.test(value)) return "subscription";
  return "";
}

const OLD_KINDS = state.LICENSE_KIND_IDS.filter((id: string) => !AGY_KINDS.includes(id));
const recordsOf = (kind: string): Loose[] => {
  const id = `${KINDS[kind].prefix}0a1b2c3d`;
  return [
    { id, kind },
    { id, kind, region: "eu-central-1" }, { id, kind, region: "global", projectId: "fixture-project" },
    { id, kind, region: "europe-west1", projectId: "fixture-project" }, { id, kind, region: "europe-west1" }, { id, kind, projectId: "fixture-project" },
    { id, kind, baseUrl: "https://api.anthropic.com" }, { id, kind, baseUrl: "https://api.openai.com/v1" }, { id, kind, baseUrl: "https://llm.example.com/v1" },
    { id, kind, baseUrl: "" },
  ];
};

test("Claude and Codex: login command, endpoint, vendor host and hosts answer exactly as the replaced branches did", () => {
  let compared = 0;
  for (const kind of OLD_KINDS) {
    for (const record of recordsOf(kind)) {
      const what = `${kind} ${JSON.stringify(record)}`;
      assert.equal(state.licenseLoginCommand(record), legacyLoginCommand(record), `login command ${what}`);
      assert.equal(state.licenseEndpoint(record), legacyEndpoint(record), `endpoint ${what}`);
      assert.equal(state.licenseIsVendorApi(record), legacyIsVendorApi(record), `vendor ${what}`);
      compared += 1;
    }
  }
  assert.equal(compared, OLD_KINDS.length * 10);
  assert.equal(state.licenseLoginCommand(null), "");
  // A few answers spelled out, so the table cannot pass by both sides drifting together.
  assert.match(state.licenseLoginCommand({ id: "codex-lic-0a1b2c3d", kind: "codex-login" }), /&& CODEX_HOME='.*codex-lic-0a1b2c3d' codex -c cli_auth_credentials_store='"file"' login --device-auth$/);
  assert.match(state.licenseLoginCommand({ id: "claude-lic-0a1b2c3d", kind: "claude-login" }), /&& CLAUDE_CONFIG_DIR='.*claude-lic-0a1b2c3d' claude$/);
  assert.equal(state.licenseEndpoint({ kind: "claude-gcp", region: "europe-west1", projectId: "p-roject" }), "https://europe-west1-aiplatform.googleapis.com/v1");
  assert.equal(state.licenseEndpoint({ kind: "codex-gcp", region: "europe-west1", projectId: "p-roject" }), "https://aiplatform.googleapis.com/v1/projects/p-roject/locations/europe-west1/publishers/openai/v1");
  assert.equal(state.licenseEndpoint({ kind: "claude-aws", region: "eu-central-1" }), "https://bedrock-runtime.eu-central-1.amazonaws.com");
  assert.equal(state.licenseEndpoint({ kind: "codex-aws", region: "eu-central-1" }), "https://bedrock-mantle.eu-central-1.api.aws/openai/v1");
});

test("Claude and Codex: a reported plan maps to the type the replaced branches gave", () => {
  const plans = ["", "  ", null, undefined, "free", "Free", "pro", "PRO", "max", "max_5x", "pro_lite", "prolite", "plus", "go", "team", "Team Plan", "business",
    "enterprise", "ChatGPT Enterprise", "edu", "education", "k12", "k12-school", "ultra", "proton", "free-trial", "unknown", "claude_max", "self-serve enterprise"];
  for (const harness of ["claude", "codex"]) {
    for (const plan of plans) assert.equal(state.licenseTypeFromPlan(harness, plan), legacyTypeFromPlan(harness, plan), `${harness} ${JSON.stringify(plan)}`);
  }
  assert.equal(state.licenseTypeFromPlan("claude", "max_20x"), "subscription");
  assert.equal(state.licenseTypeFromPlan("codex", "pro_lite"), "subscription");
  assert.equal(state.licenseTypeFromPlan("codex", "max"), "");
});

test("Antigravity's own answers: the terminal sign-in command, Google's endpoints and vendor host, and its plans", () => {
  assert.equal(state.licenseLoginCommand({ id: "agy-lic-0a1b2c3d", kind: "agy-login" }), "npm run agy-login -- agy-lic-0a1b2c3d", "signed in from the server terminal");
  assert.equal(state.licenseEndpoint({ kind: "agy-gcp", region: "global", projectId: "fixture-project" }), "https://aiplatform.googleapis.com");
  assert.equal(state.licenseEndpoint({ kind: "agy-gcp", region: "europe-west4", projectId: "fixture-project" }), "https://europe-west4-aiplatform.googleapis.com");
  assert.equal(state.licenseEndpoint({ kind: "agy-gcp", region: "global" }), "", "no project, no endpoint");
  assert.equal(state.licenseEndpoint({ kind: "agy-api", baseUrl: "https://generativelanguage.googleapis.com" }), "https://generativelanguage.googleapis.com");
  assert.equal(state.licenseIsVendorApi({ kind: "agy-api", baseUrl: "https://generativelanguage.googleapis.com" }), true);
  assert.equal(state.licenseIsVendorApi({ kind: "agy-api", baseUrl: "https://gateway.example.com" }), false);
  assert.equal(state.licenseIsVendorApi({ kind: "agy-api" }), false);
  for (const [plan, type] of [["Free", "subscription"], ["plus", "subscription"], ["Pro", "subscription"], ["ULTRA", "subscription"], ["Google AI Pro", "subscription"],
    ["Enterprise", "enterprise"], ["business", ""], ["professional", ""], ["", ""]] as const) {
    assert.equal(state.licenseTypeFromPlan("agy", plan), type, plan);
  }
  // A harness that declares no plan patterns maps nothing.
  assert.equal(state.licenseTypeFromPlan("qwen", "enterprise"), "");
});
