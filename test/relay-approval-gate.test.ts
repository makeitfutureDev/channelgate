// The swap gate asks the conversation's approved harnesses about EVERY engine login and provider
// key a proxy-mode container holds a placeholder for (src/gateway/egress/grants.js
// `relayApprovedIn`, catalog-rules.js `relayLicenseOf`). Before, only an admin-added license and the
// gateway's own Claude login were asked; the gateway's own Codex sign-in and API-key relay, the
// channel's own Codex account, Codex EU and the Bedrock/extra Claude login kept swapping in a
// conversation that no longer approved them. A refused relay is paused (exists, no value), never
// revoked: approving the license again makes the same placeholder work.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const grants: any = await import("../src/gateway/egress/grants.js");
const { relayLicenseOf } = await import("../src/gateway/egress/catalog-rules.js");
const { licenseRelaySecretName } = await import("../src/engines/license-state.js");
const store: any = await import("../src/config/engine-licenses.js");
const { saveSettings } = await import("../src/config/settings.js");
const { ENGINE_IDS } = await import("../src/engines/registry.js");

const KEY = "sk-fixture-relay-approval-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as { id: string }).id;
const licenses = {
  codexLogin: add({ kind: "codex-login", label: "Relay gate ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Relay gate Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Relay gate OpenAI key", type: "api", apiKey: KEY }),
  claudeApi: add({ kind: "claude-api", label: "Relay gate Anthropic key", type: "api", apiKey: KEY, authScheme: "x-api-key" }),
};
saveSettings({ engineEnabled: Object.fromEntries(ENGINE_IDS.map((id: string) => [id, true])) });

// The stubbed credential behind each kind: what a swap would hand the upstream when approved.
const deps = (approvedEngines: string[] | null) => ({
  metaFor: async (channelId: string) => ({ channelId, approvedEngines }),
  licenseCodexState: async () => ({ authenticated: true, fingerprint: "codex-lic" }),
  codexRelayToken: async () => ({ token: "real-codex-access", source: "chatgpt" }),
  licenseClaudeState: () => ({ authenticated: true, method: "claude-subscription", fingerprint: "claude-lic" }),
  licenseClaudeRelayToken: async () => ({ token: "real-claude-lic-access" }),
  relayToken: async () => ({ token: "real-claude-access" }),
  env: { ANTHROPIC_API_KEY: "sk-ant-real-key" },
  extraClaudeState: () => ({ authenticated: true, method: "claude-subscription", fingerprint: "extra" }),
  extraClaudeRelayToken: async () => ({ token: "real-extra-access" }),
  bedrockProvider: () => ({ configured: true, bearerToken: "real-bedrock-bearer", endpoint: "https://bedrock-runtime.us-east-1.amazonaws.com" }),
});

// Every relay that carries an engine login, the license it is, the harness entry that approves
// it, and the other harness's entry (which does not).
const CASES: Array<{ name: string; secret: string; license: string; approve: string; other: string; valued: boolean }> = [
  { name: "added Codex sign-in", secret: licenseRelaySecretName(licenses.codexLogin), license: licenses.codexLogin, approve: "harness:codex", other: "harness:claude", valued: true },
  { name: "added Claude sign-in", secret: licenseRelaySecretName(licenses.claudeLogin), license: licenses.claudeLogin, approve: "harness:claude", other: "harness:codex", valued: true },
  { name: "Codex provider key", secret: licenseRelaySecretName(licenses.codexApi), license: licenses.codexApi, approve: "harness:codex", other: "harness:claude", valued: true },
  { name: "Claude provider key", secret: licenseRelaySecretName(licenses.claudeApi), license: licenses.claudeApi, approve: "harness:claude", other: "harness:codex", valued: true },
  { name: "gateway Claude login", secret: "CLAUDE_CODE_OAUTH_TOKEN", license: "claude", approve: "harness:claude", other: "harness:codex", valued: true },
  { name: "gateway Claude API key", secret: "ANTHROPIC_API_KEY", license: "claude", approve: "harness:claude", other: "harness:codex", valued: true },
  { name: "gateway Codex login", secret: "CODEX_ACCESS_TOKEN", license: "codex", approve: "harness:codex", other: "harness:claude", valued: true },
  { name: "gateway Codex API key", secret: "CODEX_API_RELAY_KEY", license: "codex", approve: "harness:codex", other: "harness:claude", valued: false },
  { name: "channel Codex account", secret: "CODEX_CHANNEL_ACCESS_TOKEN", license: "codex-channel", approve: "harness:codex", other: "harness:claude", valued: false },
  { name: "Codex EU", secret: "CODEX_EU_ACCESS_TOKEN", license: "codex-eu", approve: "harness:codex", other: "harness:claude", valued: false },
  { name: "extra Claude login", secret: "CLAUDE_EXTRA_OAUTH_TOKEN", license: "claude-bedrock", approve: "harness:claude", other: "harness:codex", valued: true },
  { name: "Bedrock bearer", secret: "AWS_BEARER_TOKEN_BEDROCK", license: "claude-bedrock", approve: "harness:claude", other: "harness:codex", valued: true },
];

test("every engine relay names the license it is; the research session names none", () => {
  for (const { name, secret, license } of CASES) assert.equal(relayLicenseOf(secret), license, name);
  assert.equal(relayLicenseOf("PERPLEXITY_SESSION_TOKEN"), "");
  assert.equal(relayLicenseOf("GITHUB_TOKEN"), "");
});

test("Codex's failure once its license's login stops swapping is read as the mid-turn refusal", async () => {
  // The proxy forwards an unapproved placeholder unswapped, so OpenAI answers 401 and Codex ends
  // the turn with `turn.failed` (codex-events.ts). The license adapter stamps the license id on it
  // (license-adapters.js), and the recovery reads it as the approved-harness refusal
  // (run-attempts/revoked-harness.ts), exactly as for Claude.
  const { testLicenseEnv } = await import("./helpers.js");
  testLicenseEnv({ tier: "enterprise" });
  const { upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
  const { codexTurnError } = await import("../src/engines/codex-events.ts");
  const { revokedHarnessRefusal } = await import("../src/gateway/run-attempts/revoked-harness.ts");
  const entry: any = await upsertChannelEntry("D_RELAY_CODEX_401", { name: "relay-codex-401", type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId: "D_RELAY_CODEX_401", name: entry.name, type: "im", isDM: true, template: "custom", engine: "claude", approvedEngines: ["harness:claude"] });
  const failed = codexTurnError({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header" } } as any);
  assert.equal(failed.details.providerKind, "authentication");
  const error: any = Object.assign(new Error(failed.message), { details: { ...failed.details, engine: licenses.codexLogin } });
  const refusal: any = await revokedHarnessRefusal(error, { engine: licenses.codexLogin, slug: entry.slug, fallbackMeta: {} });
  assert.ok(refusal, "read as the refusal");
  assert.match(String(refusal.message), /^This turn stopped part-way: Relay gate ChatGPT is not approved for this conversation\. Approved here: Claude Code \(any license\)\./);
  assert.equal(refusal.details.channelEngineRefused, true);
});

for (const { name, secret, approve, other, valued } of CASES) {
  test(`${name}: swapped while the conversation approves it, paused once it does not`, async () => {
    const row = { scope: "relay", secretName: secret, channelId: "C_RELAY_GATE" };
    grants.__resetGrantCaches();
    const approved = await grants.resolveGrantMaterial(row, deps([approve]));
    assert.notEqual(approved.notApproved, true, "approved: not paused by the list");
    if (valued) assert.match(String(approved.value), /^(real-|sk-)/, "approved: the live value");
    grants.__resetGrantCaches();
    const unrestricted = await grants.resolveGrantMaterial(row, deps(null));
    assert.notEqual(unrestricted.notApproved, true, "no list: every license");
    grants.__resetGrantCaches();
    const refused = await grants.resolveGrantMaterial(row, deps([other]));
    assert.equal(refused.notApproved, true, "the other harness only: paused");
    assert.equal(refused.value, "", "no value is handed out");
    assert.equal(refused.exists, true, "paused, not revoked");
  });
}
