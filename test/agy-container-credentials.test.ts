// The container credential gate (credentialError) for Antigravity's personal Google sign-in
// license: refused before spawn with the terminal command while the license's sign-in file is
// missing, let through once it is there — in every egress mode, with no relay. The Claude and Codex outcomes of the gate are
// pinned below as they were before the Antigravity arm was added, over every registered engine,
// one license of each Claude/Codex kind and a removed one, signed out and signed in.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

process.env.CG_WORKSPACE_DIR ||= tempDir("cg-ws-");
ensureTestEnv();
type AnyModule = Record<string, any>;
const { saveSettings, getSettings }: AnyModule = await import("../src/config/settings.js");
const store: AnyModule = await import("../src/config/engine-licenses.js");
const registry: AnyModule = await import("../src/engines/registry.js");
const state: AnyModule = await import("../src/engines/license-state.js");
const credentials: AnyModule = await import("../src/runtimes/container/credentials.js");
const { resolveRuntime }: AnyModule = await import("../src/runtimes/resolve.js");
const { codexEngineHome }: AnyModule = await import("../src/config/paths.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "" });
const add = (input: Record<string, unknown>) => (store.createLicense(input) as { id: string }).id;
const KEY = "fixture-agy-container-credentials-0001";
const licenses: Record<string, string> = {
  "codex-login": add({ kind: "codex-login", label: "Gate ChatGPT", type: "business" }),
  "claude-login": add({ kind: "claude-login", label: "Gate Claude", type: "business" }),
  "codex-api": add({ kind: "codex-api", label: "Gate OpenAI key", type: "api", apiKey: KEY }),
  "claude-api": add({ kind: "claude-api", label: "Gate server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
};
getSettings();
const AGY = "agy-lic-0a1b2c3d";
const AGY_GONE = "agy-lic-0badc0de";
const agyRecord = state.normalizeLicenseRecord({ id: AGY, kind: "agy-login", label: "Gate Google", type: "subscription" });
// The record is placed in the live snapshot directly, as a stored one would be, so the Claude and
// Codex licenses above stay the store's only records.
const withAgyRecord = <T>(fn: () => T): T => {
  const before = state.licenseRecords();
  state.setLicenseRecords([...before, agyRecord]);
  try { return fn(); } finally { state.setLicenseRecords(before); }
};

const BASE = { cli: "auto", image: "channelgate/runtime:latest", idleMinutes: 10, maxRunning: 8, pidsLimit: 1024, memory: "", cpus: "", hasClaudeOauthToken: false };
const NO_CODEX_ENV = { CODEX_HOME: path.join(os.tmpdir(), "cg-no-such-codex-home") };
const target = (settings: AnyModule) => resolveRuntime("agy-gate-chan", { platform: "slack", channelId: "C1", runtime: "container" }, { settings });

// Readable names for the snapshot: a license by its kind, never its random id.
const name = (id: string) => Object.entries(licenses).find(([, value]) => value === id)?.[0] || id;
const ENGINES = [...registry.ENGINE_IDS.filter((id: string) => registry.harnessOf(id) !== "agy"), "codex-lic-0badc0de", "claude-lic-0badc0de"];
const normalize = (text: string) => text.split(os.tmpdir()).join("<tmp>");
function outcomes(settings: AnyModule) {
  const t = target(settings);
  return Object.fromEntries(ENGINES.map((id: string) => {
    const error = credentials.credentialError(t, id, NO_CODEX_ENV);
    return [name(id), error ? normalize(error.message) : null];
  }));
}

function signInEverything() {
  const file = path.join(codexEngineHome(), "auth.json");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ tokens: { access_token: "a.b.c" } }), { mode: 0o600 });
}

// Recorded from the gate as it was before the Antigravity arm (release/0.7.3 at 2ca8c0db).
const SIGNED_OUT: Record<string, string | null> = {
  claude: null,
  codex: "Codex is not signed in — run `codex login` on the gateway host. Container channels use the gateway's Codex sign-in (relayed through the egress proxy; the login file itself is never mounted there).",
  "codex-channel": "Codex (channel account) requires the container egress proxy. Enable proxy egress or use an authorized /sudo host thread.",
  "codex-eu": "Codex EU requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.",
  "claude-bedrock": null,
  "qwen": null,
  "qwen-eu": null,
  "codex-login": "Gate ChatGPT requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.",
  "claude-login": null,
  "codex-api": null,
  "claude-api": null,
  "codex-lic-0badc0de": "This Codex license no longer exists. Choose another license for this conversation.",
  "claude-lic-0badc0de": null,
};
const SIGNED_IN: Record<string, string | null> = {
  claude: null,
  codex: null,
  "codex-channel": "Codex (channel account) requires the container egress proxy. Enable proxy egress or use an authorized /sudo host thread.",
  "codex-eu": "Codex EU requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.",
  "claude-bedrock": null,
  "qwen": null,
  "qwen-eu": null,
  "codex-login": "Gate ChatGPT requires the container egress proxy to relay its isolated ChatGPT login. Enable proxy egress or use an authorized /sudo host thread.",
  "claude-login": null,
  "codex-api": null,
  "claude-api": null,
  "codex-lic-0badc0de": "This Codex license no longer exists. Choose another license for this conversation.",
  "claude-lic-0badc0de": null,
};

test("an Antigravity personal sign-in license fails closed before spawn until its sign-in file is there", async () => {
  const { agyTokenFile, agyLoginState } = await import("../src/gateway/agy-login.ts");
  assert.equal(registry.signInKindOf(AGY), "agy-license");
  assert.equal(agyLoginState(AGY), "missing");
  for (const settings of [BASE, { ...BASE, hasClaudeOauthToken: true }]) {
    const error = withAgyRecord(() => credentials.credentialError(target(settings), AGY, NO_CODEX_ENV));
    assert.ok(error instanceof Error);
    assert.equal(error.message, `This Antigravity license is not signed in: an admin runs \`npm run agy-login -- ${AGY}\` on the gateway server.`);
    assert.equal(error.message, credentials.agyLoginMissingMessage(AGY));
  }
  // A file that is not a sign-in (not JSON) is still missing.
  const file = agyTokenFile(AGY);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, "not json", { mode: 0o600 });
  assert.ok(withAgyRecord(() => credentials.credentialError(target(BASE), AGY, NO_CODEX_ENV)) instanceof Error);
  // Signed in: let through in the proxy mode and in the legacy bridge mode alike — no relay asked.
  writeFileSync(file, JSON.stringify({ access_token: "fixture-agy-access-0001", refresh_token: "fixture-agy-refresh-0001", expiry: "2030-01-01T00:00:00Z" }), { mode: 0o600 });
  for (const settings of [BASE, { ...BASE, egressMode: "bridge" }]) {
    assert.equal(withAgyRecord(() => credentials.credentialError(target(settings), AGY, NO_CODEX_ENV)), null);
  }
  rmSync(file);
  // A removed license is refused as one, with the choice it leaves.
  const gone = credentials.credentialError(target(BASE), AGY_GONE, NO_CODEX_ENV);
  assert.equal(gone?.message, "This Antigravity license no longer exists. Choose another license for this conversation.");
});

test("the Antigravity arm adds no create-time credential mode", () => {
  assert.deepEqual(Object.keys(credentials.intendedCredentialModes(BASE, { egressActive: true })), ["claude", "codex"]);
  assert.deepEqual(Object.keys(credentials.settleCredentialModes(BASE, NO_CODEX_ENV, { egressActive: true }).modes), ["claude", "codex"]);
  assert.deepEqual(Object.keys(target(BASE).container.credentialMode), ["claude", "codex"]);
});

test("Claude and Codex outcomes of the gate are unchanged", () => {
  const signedOut = outcomes(BASE);
  signInEverything();
  const signedIn = outcomes({ ...BASE, hasClaudeOauthToken: true });
  if (process.env.RECORD_GATE_SNAPSHOT) {
    console.log(JSON.stringify({ signedOut, signedIn }, null, 2));
    return;
  }
  assert.deepEqual(signedOut, SIGNED_OUT);
  assert.deepEqual(signedIn, SIGNED_IN);
});
