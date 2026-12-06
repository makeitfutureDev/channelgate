// The conversation editor of the admin dashboard, in a real page: skill swapping, the
// approved-harness lock and the mode cards follow the settings layer's views through the admin
// door, and the harness and license picker withdraws what the layer does not list under the lock
// as the card shows it (the `policy.approvedHarnesses` draft). Against an answer without the
// views' `accepts` (an older gateway) the editor keeps its own rules. Needs a browser:
// CG_BROWSER_MODULE=<playwright index.mjs>.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
const { serveAdminShell } = await import("./fixtures/ui/admin-shell.ts");
type Json = Record<string, any>;

const REAL = "C_SCREENS_REAL", STUBBED = "C_SCREENS_STUBBED", OLDER = "C_SCREENS_OLDER";

// A layer that says which values it accepts: skill swapping and the lock open (the page's license
// read says neither is entitled, so only the views can open them), Admin mode not listed.
const STUBBED_VIEWS: Record<string, Json[]> = {
  posture: [
    { key: "posture.mode", value: "worker", options: [{ value: "read", label: "Read-only" }, { value: "worker", label: "Worker" }], accepts: ["read", "worker"], editable: true, reason: "" },
    { key: "posture.skillSwap", value: false, options: null, accepts: [true, false], editable: true, reason: "" },
  ],
  policy: [{ key: "policy.approvedHarnesses", value: ["harness:claude", "harness:codex"], options: null, accepts: null, editable: true, reason: "" }],
};
// The same views as a gateway older than `accepts` sends them: open, but nothing says which values.
const OLDER_VIEWS: Record<string, Json[]> = {
  posture: STUBBED_VIEWS.posture.map(({ accepts: _accepts, ...view }) => ({ ...view, options: view.key === "posture.mode" ? [...view.options, { value: "admin", label: "Admin" }] : view.options })),
  policy: STUBBED_VIEWS.policy.map(({ accepts: _accepts, ...view }) => view),
};

test("the admin conversation editor draws skill swap, the lock, the modes and the picker from the layer", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE as string);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { saveSettings } = await import("../src/config/settings.js");
  const { upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
  const { getLicenseStatus } = await import("../src/ee/license.js");
  // Two harnesses; Codex has two licenses usable in a conversation.
  saveSettings({ engine: "codex", engineEnabled: { claude: true, codex: true, "codex-eu": true, "claude-bedrock": false, qwen: false, "qwen-eu": false } });
  for (const [channelId, extra] of [[REAL, {}], [STUBBED, { approvedEngines: ["harness:claude", "harness:codex"] }], [OLDER, {}]] as const) {
    const entry = await (upsertChannelEntry as (id: string, entry: Json) => Promise<{ slug: string; name: string }>)(channelId, { name: channelId.toLowerCase(), type: "channel", isDM: false });
    await saveChannelMeta(entry.slug, { ...(defaultChannelMeta as unknown as (input: Json) => Json)({ channelId, name: entry.name, type: "channel", isDM: false }), engine: "codex", allowBash: true, ...extra });
  }
  // No Enterprise license from here on: the page's license read entitles nothing.
  (testLicenseEnv as (options: Json) => void)({ tier: "free" });
  assert.equal((getLicenseStatus as () => Json)().features.channelHarnessPolicy, false, "the fixture: no Enterprise license");

  const app = express();
  app.use(express.json());
  // This focused router fixture represents an authenticated admin; real login is tested separately.
  app.get("/api/auth/me", (_req, res) => { res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }); });
  app.get("/api/mcp/available", (_req, res) => { res.json({ servers: [] }); });
  app.get("/api/health", (_req, res) => { res.json({ slack: { connected: false, status: "off" }, engines: {} }); });
  // The stubbed settings answers: posture and policy views of two conversations, and for one of
  // them the harness and license choices (Claude withheld; Codex EU only while the lock names
  // Claude, which the page's own lock rules would never take away). Everything else is the real layer.
  app.get("/api/channels/:channelId/settings", (req, res, next) => {
    const views = req.params.channelId === STUBBED ? STUBBED_VIEWS : req.params.channelId === OLDER ? OLDER_VIEWS : null;
    const group = String(req.query.group || "");
    if (!views || !views[group]) return next();
    res.json({ settings: views[group] });
  });
  app.get("/api/channels/:channelId/settings/options", (req, res, next) => {
    if (req.params.channelId !== STUBBED) return next();
    const draft = JSON.parse(String(req.query.draft || "{}"));
    if (req.query.key === "runtime.harness") return void res.json({ options: [{ value: "codex", label: "Codex" }] });
    if (req.query.key === "runtime.license" && draft["runtime.harness"] === "codex") {
      const lock = draft["policy.approvedHarnesses"];
      const withEu = lock === null || (Array.isArray(lock) && lock.includes("harness:claude"));
      return void res.json({ options: [{ value: "any", label: "Any license" }, { value: "codex", label: "Default sign-in" }, ...(withEu ? [{ value: "codex-eu", label: "Codex EU" }] : [])] });
    }
    next();
  });
  app.use("/api", (createAdminRouter as (options: Json) => express.Router)({ slack: { getClient: () => null, snapshot: () => ({ status: "disconnected", connected: false }) } }));
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url)), { dotfiles: "allow" }));
  serveAdminShell(app, "/conversations/channel/:id");
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, ...(process.env.CG_BROWSER_EXECUTABLE ? { executablePath: process.env.CG_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const open = async (channelId: string) => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    // The layer's option reads, decoded, with their answers.
    const reads: { url: string; status: number }[] = [];
    page.on("response", (response: { url(): string; status(): number }) => {
      const url = decodeURIComponent(response.url());
      if (url.includes(`/api/channels/${channelId}/settings/options`)) reads.push({ url, status: response.status() });
    });
    const posture = page.waitForResponse((response: { url(): string }) => response.url().includes(`/api/channels/${channelId}/settings?scope=channel&group=posture`));
    const policy = page.waitForResponse((response: { url(): string }) => response.url().includes(`/api/channels/${channelId}/settings?scope=channel&group=policy`));
    await page.goto(`${origin}/conversations/channel/${channelId}`);
    await page.locator('[data-pane="runtime"].subtab').click();
    // The lock's help leaves "Loading license…" once the page decided.
    await page.waitForFunction(() => globalThis.document.querySelector(".ch-harness-help")?.textContent !== "Loading license…");
    const viewsOf = async (response: Promise<{ json(): Promise<Json> }>) => ((await (await response).json()).settings as Json[]);
    return { page, errors, reads, views: [...await viewsOf(posture), ...await viewsOf(policy)] };
  };
  const shown = (page: any, selector: string): Promise<string[]> => page.locator(`${selector} option`).evaluateAll((options: HTMLOptionElement[]) => options.map((option) => option.value));
  // A mode card's own `hidden` (the Access pane itself is hidden while Runtime is shown).
  const capHidden = (page: any, cap: string): Promise<boolean> => page.locator(`.cap-card[data-cap="${cap}"]`).evaluate((card: HTMLElement) => card.hidden);
  const optionsRead = (page: any, key: string, needle: string) => page.waitForResponse((response: { url(): string }) => {
    const url = decodeURIComponent(response.url());
    return url.includes(`/settings/options?scope=channel&key=${key}`) && url.includes(needle);
  });

  // ── The real layer, without Enterprise: skill swap and the lock are closed with its reasons ──
  {
    const { page, errors, views } = await open(REAL);
    const swap = views.find((view) => view.key === "posture.skillSwap"), lock = views.find((view) => view.key === "policy.approvedHarnesses");
    assert.ok(swap && lock, "the admin door serves both views");
    assert.deepEqual(swap.accepts, [false]);
    assert.match(swap.reason, /Enterprise/);
    assert.equal(lock.editable, false);
    assert.match(lock.reason, /Enterprise/);
    await page.waitForFunction((reason: string) => (globalThis.document.querySelector(".ch-skillswap") as HTMLInputElement | null)?.title === reason, swap.reason);
    assert.equal(await page.locator(".ch-skillswap").isDisabled(), true, "skill swap cannot be turned on");
    assert.equal(await page.locator(".ch-harness-restrict").isDisabled(), true, "the lock cannot be changed");
    assert.equal(await page.locator(".ch-harness-help").textContent(), lock.reason, "the lock says the layer's reason");
    // The console may choose every mode.
    for (const cap of ["read", "worker", "admin"]) assert.equal(await page.locator(`.cap-card[data-cap="${cap}"]`).isEnabled(), true, cap);
    // The picker is narrowed by the real layer: asked under the card's lock (none here).
    await page.waitForFunction(() => globalThis.document.querySelectorAll(".ch-engine option").length > 1);
    assert.deepEqual(await shown(page, ".ch-engine"), ["", "claude", "codex"], "the layer lists both harnesses");
    assert.deepEqual(errors, []);
    await page.close();
  }

  // ── Stubbed answers that accept: the layer, not the license read, decides ──
  {
    const { page, errors, reads } = await open(STUBBED);
    // Skill swap and the lock are open although the license read says neither is entitled.
    await page.waitForFunction(() => !(globalThis.document.querySelector(".ch-skillswap") as HTMLInputElement).disabled);
    assert.equal(await page.locator(".ch-harness-restrict").isDisabled(), false);
    assert.match(await page.locator(".ch-harness-help").textContent() as string, /^Lock this channel/);
    // The mode cards are the mode view's options: Admin is not listed.
    assert.equal(await capHidden(page, "admin"), true);
    assert.equal(await capHidden(page, "worker"), false);
    assert.equal(await page.locator('.cap-card[data-cap="read"]').isEnabled(), true);
    // A harness the layer does not list is not offered, though the card's lock admits it.
    await page.waitForFunction(() => ![...globalThis.document.querySelectorAll<HTMLOptionElement>(".ch-engine option")].some((option) => option.value === "claude"));
    assert.deepEqual(await shown(page, ".ch-engine"), ["", "codex"]);
    assert.ok(reads.some((read) => read.url.includes("key=runtime.harness") && read.url.includes('"policy.approvedHarnesses":["harness:claude","harness:codex"]')), "asked under the card's lock");
    assert.deepEqual(await shown(page, ".conv-detail .lic-select"), ["any", "codex", "codex-eu"]);
    assert.equal(await page.locator(".ch-engine").inputValue(), "codex", "the stored harness stays");

    // Unchecking a harness in the lock asks again with the unsaved lock, and the licenses narrow.
    const narrowed = optionsRead(page, "runtime.license", '"policy.approvedHarnesses":["harness:codex"]');
    await page.locator('.ch-harness-options input[value="harness:claude"]').uncheck();
    const answer = await narrowed;
    assert.equal(answer.status(), 200);
    assert.ok(decodeURIComponent(answer.url()).includes('"runtime.harness":"codex"'));
    await page.waitForFunction(() => (globalThis.document.querySelector(".conv-detail .lic-field") as HTMLElement).hidden);
    assert.ok(!(await shown(page, ".conv-detail .lic-select")).includes("codex-eu"), "Codex EU withdrawn: the layer no longer lists it");
    assert.equal(await page.locator(".ch-engine").inputValue(), "codex");
    assert.deepEqual(errors, []);
    await page.close();
  }

  // ── An older gateway's answer: no `accepts`, so today's controls stand ──
  {
    const { page, errors, reads } = await open(OLDER);
    assert.equal(await page.locator(".ch-skillswap").getAttribute("title"), "Requires Enterprise; existing configuration can be cleared", "skill swap follows the license read");
    assert.equal(await page.locator(".ch-skillswap").isDisabled(), true);
    assert.equal(await page.locator(".ch-harness-restrict").isDisabled(), true);
    assert.equal(await page.locator(".ch-harness-help").textContent(), "Enterprise is required to change approvals. Any saved restriction remains enforced.");
    for (const cap of ["read", "worker", "admin"]) {
      assert.equal(await capHidden(page, cap), false, cap);
      assert.equal(await page.locator(`.cap-card[data-cap="${cap}"]`).isEnabled(), true, cap);
    }
    assert.deepEqual(await shown(page, ".ch-engine"), ["", "claude", "codex"], "the picker's own list");
    assert.ok(!reads.some((read) => /key=runtime\.(harness|license)/.test(read.url)), "an older gateway is not asked for harness or license choices");
    assert.deepEqual(errors, []);
    await page.close();
  }
});
