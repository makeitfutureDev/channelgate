// The admin UI with Antigravity (Beta) in the harness list. Settings → Agent draws its harness rows
// from the engine manifests: three harnesses, Antigravity marked Beta and never offered as the
// gateway default (the gateway's own reason beside the picker). Settings → Licenses offers adding
// the first Antigravity license from its template group, offers only the kinds this build can add,
// shows the personal sign-in's notice without blocking the save, asks only for a name, and lists a
// terminal sign-in's state and command. The conversation's own license form shows the notice too.
// The Overview's harness filter and cost cards come from the harness list, Antigravity's card
// reading "cost not reported" with its tokens. Plain Node first, then the browser against the real
// admin API and gateway state (no turns run).
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv } from "./helpers.js";
import { adminShell, openSetting } from "./settings-navigation-helper.js";

ensureTestEnv();
type Loose = Record<string, any>;
const registry: Loose = await import("../src/engines/registry.js");
const store: Loose = await import("../src/config/engine-licenses.js");
const licenses: Loose = await import("../public/admin-licenses.js");
const model: Loose = await import("../ui/admin-pages/dashboard/model.ts");
const names: Loose = await import("../ui/views/engine-names.ts");
const { saveSettings, getSettings }: Loose = await import("../src/config/settings.js");

const BASE_SETTINGS = { engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true } };

test("the manifest names three harnesses, Antigravity in Beta, and the reason it is no gateway default", () => {
  saveSettings(BASE_SETTINGS);
  const manifests = registry.engineUiManifest();
  const harnesses = names.harnessEntries(names.readEngineManifests({ engines: manifests }));
  assert.deepEqual(harnesses.map((entry: Loose) => [entry.id, entry.beta]), [["claude", false], ["codex", false], ["agy", true]]);
  const agy = manifests.find((m: Loose) => m.id === "agy");
  assert.equal(agy.licenseOnly, true);
  assert.match(agy.gatewayDefaultRefusal, /Antigravity/);
  for (const id of ["claude", "codex"]) assert.equal(manifests.find((m: Loose) => m.id === id).gatewayDefaultRefusal, "");
  // The template's group offers adding the first license, never an on/off switch.
  const group = licenses.licenseGroups(manifests).find((entry: Loose) => entry.id === "agy");
  assert.deepEqual([group.template, group.addLabel], [true, "Add an Antigravity license"]);
  assert.equal(licenses.addTitle("Antigravity"), "Add an Antigravity license");
  assert.equal(licenses.addTitle("Codex"), "Add a Codex license");
});

test("the license form's facts: only available kinds, a terminal sign-in, the Gemini key label and an https endpoint", async () => {
  const catalog = store.licenseCatalog();
  const agyKinds = catalog.kinds.filter((kind: Loose) => kind.harness === "agy");
  assert.deepEqual(agyKinds.filter((kind: Loose) => kind.available).map((kind: Loose) => kind.id), ["agy-login"], "the API-key and Cloud kinds are a later release");
  const login = agyKinds.find((kind: Loose) => kind.id === "agy-login");
  assert.equal(login.signIn, "terminal");
  assert.ok(login.notice, "the personal sign-in carries its notice");
  assert.ok(catalog.kinds.filter((kind: Loose) => kind.id !== "agy-login").every((kind: Loose) => !kind.notice), "no other kind has one");
  assert.equal(licenses.AUTH_SCHEME_LABELS["x-goog-api-key"], "Gemini API key (x-goog-api-key)");
  // The form holds an endpoint to the admin API's own rule: https always, localhost included.
  const { LICENSE_BASE_URL_RE }: Loose = await import("../src/engines/license-state.js");
  assert.equal(licenses.BASE_URL_RE.source, LICENSE_BASE_URL_RE.source, "the form and the admin API use one endpoint rule");
  assert.equal(licenses.BASE_URL_RE.flags, LICENSE_BASE_URL_RE.flags);
  assert.equal(licenses.baseUrlProblem("https://gateway.example/v1/"), "");
  assert.equal(licenses.baseUrlProblem("https://localhost:4000"), "");
  for (const url of ["http://localhost:4000/v1", "http://127.0.0.1:4000", "http://gateway.example/v1", "not a url"]) {
    assert.match(licenses.baseUrlProblem(url), /https:\/\/ URL/, url);
  }
  assert.equal(licenses.baseUrlProblem(""), "");
  assert.equal(licenses.terminalSignInText({ signedIn: false }), "Not signed in");
  assert.match(licenses.terminalSignInText({ signedIn: true, signedInAt: "2026-12-07T12:00:00.000Z" }), /^Signed in · since /);
  assert.equal(licenses.terminalSignInText({ signedIn: true }), "Signed in");
});

test("the Overview's harness filter and cost cards come from the harness list; Antigravity reads cost not reported", async () => {
  saveSettings(BASE_SETTINGS);
  const manifests = names.readEngineManifests({ engines: registry.engineUiManifest() });
  assert.deepEqual(model.harnessChoices(manifests), [["all", "All harnesses"], ["claude", "Claude"], ["codex", "Codex"], ["agy", "Antigravity (Beta)"]]);
  const { getDb }: Loose = await import("../src/db/index.js");
  const usage: Loose = await import("../src/gateway/usage.js");
  const db = getDb();
  db.exec("DELETE FROM usage_components; DELETE FROM usage; DELETE FROM external_usage;");
  const at = new Date(Date.now() - 1_000).toISOString();
  const add = db.prepare(`INSERT INTO usage(id, ts, channel_id, slug, author_id, engine, model, task_kind, tokens_in, tokens_out, cost_usd, cost_estimated, runtime_model)
    VALUES(?, ?, 'C_AGY_UI', 'agy-ui', 'U_A', ?, ?, 'interactive', ?, ?, ?, 0, ?)`);
  add.run(1, at, "claude", "claude-opus-5", 1000, 100, 0.5, "claude-opus-5");
  add.run(2, at, "agy-login-0123abcd", "gemini-3.1-pro-low", 3000, 300, null, "gemini-3.1-pro-low");
  try {
    const answer = model.readDashboard(usage.usageDashboard({ range: "today", source: "gateway" }));
    const tiles = model.kpis(answer, 0, names.harnessEntries(manifests));
    const cost = (label: string) => tiles.find((tile: Loose) => tile.label === label);
    assert.deepEqual(tiles.filter((tile: Loose) => / Cost$/.test(tile.label) && tile.label !== "Token Est Cost").map((tile: Loose) => tile.label), ["Claude Cost", "Codex Cost", "Antigravity Cost"]);
    assert.deepEqual([cost("Antigravity Cost").value, cost("Antigravity Cost").cost, cost("Antigravity Cost").sub], ["cost not reported", false, "3.3k tokens"]);
    assert.deepEqual([cost("Claude Cost").value, cost("Claude Cost").sub], ["$0.5000", "provider-reported · 1.1k tokens"]);
    // The harness scope is the same bucket: Antigravity's license run is in it.
    const scoped = usage.usageDashboard({ range: "today", source: "gateway", harness: "agy" });
    assert.deepEqual([scoped.totals.runs, scoped.totals.tokens], [1, 3300]);
  } finally {
    db.exec("DELETE FROM usage;");
  }
});

// ── In the browser ───────────────────────────────────────────────────────────────────────────────
async function settingsFixture(t: Loose) {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE as string);
  const { createAdminRouter }: Loose = await import("../src/web/routes/admin.js");
  const app = express();
  app.use(express.json());
  app.get("/api/auth/me", (_req, res) => res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }));
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  app.use("/api", createAdminRouter({ slack: { getClient: () => null, snapshot: () => ({ status: "disconnected" }) } }));
  app.use(express.static(publicDir, { dotfiles: "allow" }));
  app.get("/settings", adminShell(app, publicDir));
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1150, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  return { page, errors, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("Settings → Agent lists three harnesses, Antigravity Beta and never the gateway default; Licenses adds its first license", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  saveSettings(BASE_SETTINGS);
  const { page, errors, base } = await settingsFixture(t);
  await page.goto(`${base}/settings`);
  await openSetting(page, "#set-engine");

  // The default harness offers no Antigravity license, and says why beside it.
  const options = async () => page.locator("#set-engine option").evaluateAll((items: any[]) => items.map((item) => item.value));
  assert.ok(!(await options()).some((value: string) => value === "agy" || value.startsWith("agy-")), "no Antigravity license as the gateway default");
  const refusal = page.locator("#set-engine-refusals");
  assert.equal(await refusal.isVisible(), true);
  assert.match(await refusal.textContent(), /Antigravity runs through an added license/);
  // A default model and effort row per harness, Antigravity's marked Beta.
  const labels = await page.locator("#set-default-models label > span").evaluateAll((spans: any[]) => spans.map((span) => span.textContent.replace(/\s+/g, " ").trim()));
  for (const label of ["Default Claude model", "Default Claude effort", "Default Codex model", "Default Codex effort", "Default Antigravity model Beta", "Default Antigravity effort Beta"]) {
    assert.ok(labels.includes(label), `${label} in ${JSON.stringify(labels)}`);
  }
  assert.equal(await page.locator("#set-default-models .harness-beta").count(), 2);
  assert.equal(await page.locator("#set-default-agy-model").count(), 1);

  // Settings → Licenses: Antigravity's template group offers its first license, with no switch.
  await openSetting(page, "#engine-enabled-box");
  const group = page.locator('#engine-enabled-box .lic-group[data-harness="agy"]');
  const add = group.locator(".lic-add");
  await add.waitFor();
  assert.equal(await add.textContent(), "Add an Antigravity license");
  assert.equal(await group.locator(".engine-toggle").count(), 0, "a template has no on/off switch");
  await add.click();
  const form = group.locator(".lic-form");
  await form.waitFor();
  assert.equal(await form.locator("strong").first().textContent(), "Add an Antigravity license");
  // Only the kind this build can add; its notice shown plainly; a name is all it asks for.
  assert.deepEqual(await form.locator(".lic-kind option").evaluateAll((items: any[]) => items.map((item) => item.value)), ["agy-login"]);
  const notice = form.locator(".lic-kind-notice");
  assert.equal(await notice.isVisible(), true);
  assert.equal(await notice.getAttribute("role"), "note");
  assert.ok(((await notice.textContent()) || "").length > 20);
  assert.equal(await form.locator(".lic-type-select").isVisible(), false, "no sign-in type to pick");
  // The notice never blocks saving.
  await form.locator(".lic-label").fill("Operator Google");
  await form.locator(".lic-save").click();
  const row = page.locator('#engine-enabled-box .lic-group[data-harness="agy"] .lic-row').first();
  await row.waitFor();
  const saved = (getSettings().engineLicenses as Loose[]).find((entry) => entry.label === "Operator Google");
  assert.equal(saved?.kind, "agy-login");

  // The row: Not signed in, the terminal command in a code block with a copy button, no browser sign-in.
  const terminal = row.locator(".lic-terminal-signin");
  await terminal.waitFor();
  assert.equal(await terminal.locator(".lic-terminal-state").textContent(), "Not signed in");
  assert.match(await terminal.locator("pre.lic-terminal-command code").textContent(), new RegExp(`npm run agy-login -- ${saved.id}`));
  assert.equal(await terminal.locator(".lic-copy-command").count(), 1);
  assert.equal(await row.locator(".lic-signin").count(), 0, "no browser sign-in button");

  // Still no Antigravity license as the gateway default, now that one exists.
  await openSetting(page, "#set-engine");
  assert.ok(!(await options()).some((value: string) => value === saved.id || value === "agy"), "the added license is not offered as the default either");
  assert.deepEqual(errors, []);
});

test("the conversation's own license form shows the Antigravity notice too", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  saveSettings(BASE_SETTINGS);
  const { page, errors, base } = await settingsFixture(t);
  await page.goto(`${base}/settings`);
  await page.locator("#set-engine").waitFor({ state: "attached" });
  // The manager as a conversation's settings mount it: scoped to that conversation.
  await page.evaluate(async () => {
    const { mountLicensesManager } = await import("/admin-licenses.js" as string);
    const manifests = (await (await fetch("/api/settings")).json()).engines || [];
    const root = globalThis.document.createElement("div");
    root.id = "scoped-licenses";
    globalThis.document.body.prepend(root);
    const api = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(path, { ...init, headers: { "content-type": "application/json" } });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || response.statusText);
      return body;
    };
    const manager = mountLicensesManager({
      root, api, confirm: async () => true, copyText: async () => true, mountCodexLogin: () => null,
      state: () => ({ manifests, enabled: {} }), scope: { channelId: "C_AGY_SCOPED", label: "#agy-scoped" },
    });
    await manager.load();
  });
  const root = page.locator("#scoped-licenses");
  await root.locator(".lic-add").click();
  const form = root.locator(".lic-form");
  await form.waitFor();
  const harness = form.locator(".lic-harness");
  assert.ok((await harness.locator("option").evaluateAll((items: any[]) => items.map((item) => item.value))).includes("agy"));
  await harness.selectOption("agy");
  const reopened = root.locator(".lic-form");
  await reopened.locator('.lic-kind option[value="agy-login"]').waitFor({ state: "attached" });
  assert.deepEqual(await reopened.locator(".lic-kind option").evaluateAll((items: any[]) => items.map((item) => item.value)), ["agy-login"]);
  assert.equal(await reopened.locator(".lic-kind-notice").isVisible(), true);
  assert.equal(await reopened.locator(".lic-type-select").isVisible(), false);
  // Another harness's kinds carry no notice.
  await reopened.locator(".lic-harness").selectOption("codex");
  await root.locator('.lic-form .lic-kind option[value="codex-login"]').waitFor({ state: "attached" });
  assert.equal(await root.locator(".lic-form .lic-kind-notice").isVisible(), false);
  assert.deepEqual(errors, []);
});
