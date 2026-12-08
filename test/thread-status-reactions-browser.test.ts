// The Settings → Messages card for the thread status reactions, in a real browser against the
// real settings API. Set CG_BROWSER_MODULE to the installed Playwright module.
import { adminShell, openSetting } from "./settings-navigation-helper.js";
import test from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import express from "express";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

test("thread status reactions are chosen, saved, refused in words and reset from the Messages section", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE as string);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const settings = await import("../src/config/settings.js");
  const app = express();
  app.use(express.json());
  // This focused router fixture represents an authenticated admin; real login is tested separately.
  app.get("/api/auth/me", (_req, res) => res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }));
  app.get("/api/skills", (_req, res) => res.json({ skills: [] }));
  app.get("/api/mcp/available", (_req, res) => res.json({ servers: [] }));
  app.get("/api/health", (_req, res) => res.json({ slack: { connected: false, status: "off" }, engines: {} }));
  app.use("/api", createAdminRouter({ slack: { snapshot: () => ({ status: "disconnected", connected: false }) } } as never));
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  app.use(express.static(publicDir, { dotfiles: "allow" }));
  app.get("/settings", adminShell(app, publicDir));
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 1000 } });
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/settings`);
  const box = (state: string) => page.locator(`#set-status-reaction-${state}`);
  await page.waitForFunction(() => (globalThis.document.querySelector("#set-mention-reactions") as HTMLInputElement | null)?.value === "robot_face");
  // On the built-in reactions every box is empty and names its emoji as the placeholder.
  for (const [state, emoji] of [["working", "arrow_forward"], ["waiting", "large_orange_circle"], ["done", "white_check_mark"], ["later", "clock3"]]) {
    assert.equal(await box(state).inputValue(), "", state);
    assert.equal(await box(state).getAttribute("placeholder"), emoji);
  }
  const card = box("waiting").locator("xpath=ancestor::article");
  assert.match(await card.textContent(), /thread status reactions/i);
  assert.match(await card.textContent(), /custom emoji/i);
  await openSetting(page, box("waiting"));
  const save = async () => {
    const response = page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "PUT");
    await page.locator("#save-settings").click();
    return response;
  };
  await box("working").fill(":Loading:");
  await box("waiting").fill("hourglass_flowing_sand");
  const saved = await save();
  assert.equal(saved.status(), 200);
  assert.deepEqual(saved.request().postDataJSON().threadStatusReactions, { working: ":Loading:", waiting: "hourglass_flowing_sand", done: "", later: "" });
  await page.waitForFunction(() => globalThis.document.querySelector("#settings-dirty-msg")?.textContent === "All changes saved");
  assert.equal(await box("working").inputValue(), "loading", "the saved name is repainted as stored");
  assert.deepEqual(settings.getThreadStatusReactions(), { working: "loading", waiting: "hourglass_flowing_sand", done: "white_check_mark", later: "clock3" });
  await page.reload();
  await page.waitForFunction(() => (globalThis.document.querySelector("#set-status-reaction-waiting") as HTMLInputElement | null)?.value === "hourglass_flowing_sand");
  assert.equal(await box("done").inputValue(), "");
  // Two states on one emoji are refused in words and nothing is stored.
  await openSetting(page, box("later"));
  await box("later").fill("loading");
  const refused = await save();
  assert.equal(refused.status(), 400);
  assert.match((await refused.json()).error, /Working and Later cannot use the same reaction \(loading\)/);
  assert.equal(settings.getThreadStatusReactions().later, "clock3");
  // Blank boxes go back to the built-in reactions.
  await box("later").fill("");
  await box("working").fill("");
  await box("waiting").fill("");
  const reset = await save();
  assert.equal(reset.status(), 200);
  assert.deepEqual(settings.getSettings().threadStatusReactions, {});
  await page.setViewportSize({ width: 390, height: 844 });
  await box("later").scrollIntoViewIfNeeded();
  assert.equal(await box("later").isVisible(), true);
  assert.deepEqual(errors, []);
});
