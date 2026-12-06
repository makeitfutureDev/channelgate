// The conversation editor of the admin dashboard, in a real page: its model and effort controls
// offer what the settings layer answers for the license the picker shows — the same choices the
// page's own lists hold — they reload when the license or the model changes, and Save sends the
// body it always sent. Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
// The admin shell as the web app serves it, naming the dashboard release: a view that is one of
// its pages (the Conversations list) is mounted as in production.
const { serveAdminShell } = await import("./fixtures/ui/admin-shell.ts");
type Json = Record<string, any>;

test("the editor's model and effort controls follow the license through the settings layer", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE as string);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { saveSettings } = await import("../src/config/settings.js");
  const { upsertChannelEntry, saveChannelMeta, getChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
  const { engineUiManifest } = await import("../src/engines/registry.js");
  saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });
  const channelId = "C_ADMIN_RUNTIME_PAGE";
  const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(channelId, { name: "admin-runtime-page", type: "channel", isDM: false });
  await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId, name: entry.name, type: "channel", isDM: false }), engine: "claude", model: "claude-sonnet-5-5", effort: "high" });

  const app = express();
  app.use(express.json());
  // This focused router fixture represents an authenticated admin; real login is tested separately.
  app.get("/api/auth/me", (_req, res) => { res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }); });
  app.get("/api/mcp/available", (_req, res) => { res.json({ servers: [] }); });
  app.get("/api/health", (_req, res) => { res.json({ slack: { connected: false, status: "off" }, engines: {} }); });
  app.use("/api", (createAdminRouter as (options: Json) => express.Router)({ slack: { getClient: () => null, snapshot: () => ({ status: "disconnected", connected: false }) } }));
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  app.use(express.static(publicDir, { dotfiles: "allow" }));
  serveAdminShell(app, "/conversations/channel/:id");
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, ...(process.env.CG_BROWSER_EXECUTABLE ? { executablePath: process.env.CG_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  // Every read the page makes of the layer, as it was answered.
  const reads: { url: string; status: number }[] = [];
  page.on("response", (response: { url(): string; status(): number }) => {
    const url = decodeURIComponent(response.url());
    if (url.includes(`/api/channels/${channelId}/settings`)) reads.push({ url, status: response.status() });
  });
  const optionsRead = (key: string, license: string) => page.waitForResponse((response: { url(): string }) => {
    const url = decodeURIComponent(response.url());
    return url.includes(`/settings/options?scope=channel&key=${key}`) && url.includes(`"runtime.license":["${license}"]`);
  });

  // What the page's own lists hold: the engine manifest the settings load carried.
  const manifest = (id: string): Json => (engineUiManifest as () => Json[])().find((item) => item.id === id) as Json;
  const pageModels = (id: string): string[] => ["", ...manifest(id).models.map((model: Json) => model.value)];
  const pageEfforts = (id: string, model: string): string[] => {
    const own = manifest(id).models.find((item: Json) => item.value === model)?.efforts;
    return ["", ...(own?.length ? own : manifest(id).efforts)];
  };
  const shown = (selector: string): Promise<string[]> => page.locator(`${selector} option`).evaluateAll((options: HTMLOptionElement[]) => options.map((option) => option.value));

  const firstModels = optionsRead("runtime.model", "claude"), firstEfforts = optionsRead("runtime.effort", "claude");
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/conversations/channel/${channelId}`);
  await page.locator('[data-pane="runtime"].subtab').click();
  assert.equal((await firstModels).status(), 200);
  assert.equal((await firstEfforts).status(), 200);
  assert.deepEqual(await shown(".ch-model"), pageModels("claude"), "the stored license's models, as the page lists them");
  assert.equal(await page.locator(".ch-model").inputValue(), "claude-sonnet-5-5", "the stored model stays selected");
  assert.deepEqual(await shown(".ch-effort"), pageEfforts("claude", "claude-sonnet-5-5"));
  assert.equal(await page.locator(".ch-effort").inputValue(), "high", "the stored effort stays selected");

  // Another harness: the choices are read again for its license.
  const codexModels = optionsRead("runtime.model", "codex");
  await page.locator(".ch-engine").selectOption("codex");
  assert.equal((await codexModels).status(), 200);
  await page.locator(`.ch-model option[value="${pageModels("codex")[1]}"]`).waitFor({ state: "attached" });
  assert.deepEqual(await shown(".ch-model"), pageModels("codex"));
  assert.equal(await page.locator(".ch-model").inputValue(), "", "a model of another license is not kept");
  assert.deepEqual(await shown(".ch-effort"), pageEfforts("codex", ""), "no model of its own: the harness's whole list");

  // A model with efforts of its own: read for that model.
  const astraEfforts = optionsRead("runtime.effort", "codex");
  await page.locator(".ch-model").selectOption("gpt-6.2-astra");
  assert.equal((await astraEfforts).status(), 200);
  assert.deepEqual(await shown(".ch-effort"), pageEfforts("codex", "gpt-6.2-astra"));
  assert.ok(!(await shown(".ch-effort")).includes("none") && pageEfforts("codex", "").includes("none"), "the fixture: this model takes fewer efforts than the harness lists");
  await page.locator(".ch-effort").selectOption("xhigh");

  // Save is the request it always was.
  const saved = page.waitForResponse((response: { url(): string; request(): { method(): string } }) => response.url().endsWith(`/api/channels/${channelId}/meta`) && response.request().method() === "PUT");
  await page.locator(".save-channel").click();
  const response = await saved;
  assert.equal(response.status(), 200);
  const body = response.request().postDataJSON();
  assert.deepEqual([body.engine, body.licensePool, body.model, body.effort], ["codex", "", "gpt-6.2-astra", "xhigh"]);
  const stored = await getChannelMeta(entry.slug) as Json;
  assert.deepEqual([stored.engine, stored.licensePool, stored.model, stored.effort], ["codex", "", "gpt-6.2-astra", "xhigh"]);

  assert.ok(reads.length && reads.every((read) => read.status === 200), "every read of the layer was answered");
  assert.equal(reads.filter((read) => read.url.includes("/settings?scope=channel&group=runtime")).length, 1, "which settings are served is asked once per editor");
  assert.deepEqual(errors, []);
});
