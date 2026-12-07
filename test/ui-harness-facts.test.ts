// The dashboards read engine facts, not harness names. Each browser check that compared a harness
// name is pinned here against the literal expression it replaced, over every manifest
// engineUiManifest() returns (the built-ins and their variants, the provider harnesses, plus one
// license of each kind below) and a list of model ids: the answers are unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings, getSettings } = await import("../src/config/settings.js");
const store = await import("../src/config/engine-licenses.js");
const registry = await import("../src/engines/registry.js");
const { channelLicenseHarness } = await import("../src/engines/license-state.js");
const { subscriptionSignIn } = await import("../src/gateway/subscription-signin.ts");
const { createLicensesRouter } = await import("../src/web/routes/licenses.js");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } });
const KEY = "fixture-ui-harness-facts-key-0001";
const add = (input: Record<string, unknown>) => (store.createLicense(input) as unknown as { id: string }).id;
const licenses = {
  codexLogin: add({ kind: "codex-login", label: "Facts ChatGPT", type: "business" }),
  claudeLogin: add({ kind: "claude-login", label: "Facts Claude", type: "business" }),
  codexApi: add({ kind: "codex-api", label: "Facts OpenAI key", type: "api", apiKey: KEY }),
  claudeApi: add({ kind: "claude-api", label: "Facts server", type: "api", baseUrl: "https://llm.example.com/v1", apiKey: KEY, authScheme: "bearer", models: ["team-large"] }),
  claudeAws: add({ kind: "claude-aws", label: "Facts Bedrock", type: "api", region: "us-east-1", apiKey: KEY }),
  codexAws: add({ kind: "codex-aws", label: "Facts Bedrock OpenAI", type: "api", region: "us-east-1", apiKey: KEY, models: ["openai.gpt-oss-120b-1:0"] }),
};
getSettings();

type Manifest = Record<string, any> & { id: string };
// What /api/settings sends the page, through JSON as the browser receives it.
const manifests: Manifest[] = JSON.parse(JSON.stringify(registry.engineUiManifest()));
const MODELS = [
  "gpt-6.2-sol", "o4", "codex", "opus", "claude-opus-5", "us.anthropic.claude-x", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/x",
  "qwen3.8-flash", "qwen-image", "", "GPT-5.4", "O3-mini", "codex-mini", "sonnet[1m]", "fable", "best", "team-large", "global.anthropic.claude-y",
  "arn:aws-cn:bedrock:x", "arn:aws-us-gov:bedrock:y", "auto", "QWEN3-MAX", "glm-5", "deepseek-v4", "kimi-k2", "minimax-m3", "wan2.7-image",
  "qwen-audio-3.0-tts-plus", "qwen-mt-turbo", "qwen3-ocr", "qwen_x", "llama-4", " opus", "openai.gpt-oss-120b-1:0",
];

// public/app.js modelMatchesEngine as it was before this change.
function oldModelMatchesEngine(ENGINE_MANIFESTS: Manifest[], model: string, engine: string) {
  const QWEN_ENGINE_IDS = ENGINE_MANIFESTS.filter((m) => m.modelFamily === "qwen").map((m) => m.id);
  const manifest = ENGINE_MANIFESTS.find((m) => m.id === engine);
  if (manifest?.modelListClosed) return false;
  const family = manifest?.modelFamily || engine;
  if (family === "codex" || (String(family).startsWith("license:") && manifest?.harness === "codex")) return /^(?:gpt-|o[0-9]|codex)/i.test(model);
  if (family === "claude-extra") return /^(?:best|fable|haiku|opusplan|opus|sonnet|(?:opus|sonnet)\[1m\])$|^claude-|^(?:(?:us|eu|apac|global|us-gov)\.)?anthropic\.claude-|^arn:aws(?:-us-gov)?:bedrock:/i.test(model);
  if (family === "bedrock") return /^(?:opus|sonnet|haiku)$|^(?:(?:us|eu|apac|global|us-gov)\.)?anthropic\.claude-|^arn:aws(?:-us-gov|-cn)?:bedrock:/i.test(model);
  if (QWEN_ENGINE_IDS.includes(engine)) return /^(?:auto|qwen[0-9][\w.-]*|qwen-[\w.-]+|glm-[\w.-]+|deepseek-[\w.-]+|kimi-[\w.-]+|minimax-[\w.-]+)$/i.test(model) && !/(?:^wan|image|video|audio|tts|realtime|t2v|i2v|speech|ocr|(?:^|-)mt-)/i.test(model);
  return /^(?:best|fable|haiku|opusplan|opus|sonnet|(?:opus|sonnet)\[1m\])$|^claude-/i.test(model);
}
// The function the page ships, taken from its source and run over the same manifests.
const appSource = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const shippedSource = appSource.match(/\nfunction modelMatchesEngine\(model, engine\) \{[\s\S]*?\n\}\n/)?.[0] || "";
const newModelMatchesEngine = new Function("ENGINE_MANIFESTS", `${shippedSource}\nreturn modelMatchesEngine;`)(manifests) as (model: string, engine: string) => boolean;

test("the manifest table covers each harness, its variants, a provider harness and licenses of several kinds", () => {
  const ids = manifests.map((m) => m.id);
  for (const id of ["claude", "codex", "codex-channel", "codex-eu", ...Object.values(licenses)]) assert.ok(ids.includes(id), `${id} is listed`);
  assert.ok(manifests.some((m) => m.modelFamily === "qwen"), "a provider harness is listed");
  assert.ok(manifests.some((m) => m.modelFamily === "claude-extra"), "Claude Extra is listed");
  assert.ok(manifests.some((m) => m.modelListClosed), "a license with a closed model list is listed");
  assert.ok(shippedSource.includes("manifest?.modelIdPattern"), "the page's own modelMatchesEngine was read");
});

test("modelMatchesEngine keeps and drops the same saved models as the harness-name checks did", () => {
  // Antigravity's template postdates the harness-name checks: its saved models follow its own
  // declared vocabulary (gemini-*), pinned below instead of against the old expression.
  const antigravity = manifests.filter((m) => m.harness === "agy").map((m) => m.id);
  assert.ok(antigravity.length, "the Antigravity template is listed");
  for (const engine of antigravity) {
    assert.equal(newModelMatchesEngine("gemini-3.1-pro-low", engine), true, engine);
    assert.equal(newModelMatchesEngine("opus", engine), false, engine);
  }
  for (const engine of [...manifests.map((m) => m.id).filter((id) => !antigravity.includes(id)), "", "unknown-engine"]) {
    for (const model of MODELS) {
      assert.equal(newModelMatchesEngine(model, engine), oldModelMatchesEngine(manifests, model, engine), `${engine || "(empty)"} / ${JSON.stringify(model)}`);
    }
  }
  // The cases the live check reads: a saved GPT model on a Codex license, a saved alias on Claude.
  assert.equal(newModelMatchesEngine("gpt-6.2-sol", licenses.codexLogin), true);
  assert.equal(newModelMatchesEngine("gpt-6.2-sol", licenses.codexApi), true);
  assert.equal(newModelMatchesEngine("opus", "claude"), true);
  assert.equal(newModelMatchesEngine("opus", "codex"), false);
});

test("the page no longer names a harness or a provider family to decide a saved model", () => {
  assert.doesNotMatch(shippedSource, /"(?:claude|codex|qwen)"/);
  assert.doesNotMatch(appSource, /QWEN_ENGINE_IDS/);
});

// public/admin-licenses.js: "Sign in" on a shipped license's row, before and now.
const harnessOf = (manifest: Manifest) => String(manifest?.harness || manifest?.cli || manifest?.id || "");
const oldShowsSignIn = (login: unknown, manifest: Manifest) => Boolean(login && manifest.defaultLicense && harnessOf(manifest) === "codex");
const newShowsSignIn = (login: unknown, manifest: Manifest) => Boolean(login && manifest.defaultLicense && manifest.gatewaySignIn === "codex-device");
const licensesSource = readFileSync(new URL("../public/admin-licenses.js", import.meta.url), "utf8");

test("the gateway's own sign-in is offered on exactly the rows it was", () => {
  assert.ok(licensesSource.includes('if (gatewayCodexLogin && manifest.defaultLicense && manifest.gatewaySignIn === "codex-device") {'));
  for (const login of [null, { url: "/api/gateway/codex-login" }]) {
    for (const manifest of manifests) assert.equal(newShowsSignIn(login, manifest), oldShowsSignIn(login, manifest), manifest.id);
  }
  assert.deepEqual(manifests.filter((m) => newShowsSignIn({}, m)).map((m) => m.id), ["codex"]);
});

test("a default license's gatewaySignIn is the flow its sign-in descriptor runs", () => {
  for (const manifest of manifests) {
    if (!manifest.defaultLicense) { assert.equal(manifest.gatewaySignIn, "", manifest.id); continue; }
    const flow = subscriptionSignIn(manifest.id)?.flow;
    if (flow) assert.equal(manifest.gatewaySignIn, flow, manifest.id);
  }
  assert.equal(manifests.find((m) => m.id === "codex")?.gatewaySignIn, "codex-device");
});

test("Add a license for this channel opens on the same harness as before", async () => {
  const kinds = store.licenseCatalog().kinds as { harness: string }[];
  const old = kinds.some((kind) => kind.harness === "codex") ? "codex" : kinds[0]?.harness;
  assert.equal(channelLicenseHarness(), old);
  assert.ok(licensesSource.includes("openForm(catalog?.channelLicenseHarness)"));
  const app = express();
  app.use("/api", createLicensesRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const { port } = server.address() as { port: number };
    const body = await (await fetch(`http://127.0.0.1:${port}/api/engine-licenses`)).json();
    assert.equal(body.catalog.channelLicenseHarness, old);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// The plugin package chips, before and now, in both the hand-written page and the release view.
const oldEngineChips = (engines: unknown[]) => engines.filter((e) => e === "claude" || e === "codex").map((e) => e === "claude" ? "Claude" : "Codex");
const ENGINE_LISTS: unknown[][] = [["claude", "codex"], ["codex"], ["claude", "unknown", "<script>"], ["toString", "constructor", "__proto__"], [1, null, {}, "qwen"], []];

test("the plugin package chips read Claude and Codex exactly as before", async () => {
  const { pluginSummary } = await import("../public/plugin-summary.js");
  for (const engines of ENGINE_LISTS) {
    const html = pluginSummary({ plugin: { kind: "plugin", engines } });
    assert.match(html, new RegExp(`<dt>Plugin manifests</dt><dd>${oldEngineChips(engines).join(", ") || "Unknown"}</dd>`), JSON.stringify(engines));
  }

  // The release view builds nodes; a minimal document is enough to read its text.
  type FakeNode = { text?: string; children: FakeNode[]; appendChild(child: FakeNode): void; setAttribute(): void; hasAttribute(): boolean; getAttribute(): null };
  const node = (text?: string): FakeNode => ({
    text, children: [], appendChild(child) { this.children.push(child); }, setAttribute() {}, hasAttribute: () => false, getAttribute: () => null,
  });
  const textOf = (n: FakeNode): string => n.text ?? n.children.map(textOf).join("");
  const previous = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { createElement: () => node(), createTextNode: (text: string) => node(text) };
  try {
    const view = await import("../ui/views/plugin-summary.ts");
    for (const engines of ENGINE_LISTS) {
      const root = view.pluginSummary({ plugin: { kind: "plugin", engines } }) as unknown as FakeNode;
      const dd = root.children[0].children[1];
      assert.equal(textOf(dd), oldEngineChips(engines).join(", ") || "Unknown", JSON.stringify(engines));
    }
  } finally {
    (globalThis as { document?: unknown }).document = previous;
  }
});
