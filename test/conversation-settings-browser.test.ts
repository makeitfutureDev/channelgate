// The browser's private conversation settings page (src/web/conversation-settings.js) in a real
// Chromium: a one-use link opens it, its forms save through the shared conversation settings
// engine (src/platforms/conversation-settings/catalog.ts), and a saved value is never shown again.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { AddressInfo } from "node:net";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createConversationSettingsGrantUrl, createConversationSettingsRouter, resetConversationSettingsStateForTests } = await load("../src/web/conversation-settings.js");
const store = await load("../src/config/store.js");
const { patchChannelEnv } = await load("../src/config/channel-env.js");

const SECRET = "browser-variable-value-never-shown";
let counter = 0;

/** A conversation, the private settings router in front of it, and a Chromium page on a fresh link. */
async function openPage(t: any) {
  resetConversationSettingsStateForTests();
  t.after(resetConversationSettingsStateForTests);
  const n = ++counter;
  const channelId = `gchat:spaces/browser-settings-${n}`, ownerId = `browser-owner-${n}@example.com`;
  const entry = await store.upsertChannelEntry(channelId, { name: `browser settings ${n}`, platform: "googlechat", isDM: false, type: "channel" });
  await store.saveChannelMeta(entry.slug, store.defaultChannelMeta({ channelId, name: entry.name, platform: "googlechat", isDM: false, type: "channel" }));
  await store.setUser(ownerId, { approved: true, isAdmin: false });
  const app = express();
  app.use("/conversation-settings", createConversationSettingsRouter({ authorize: async () => ({ entry, meta: await store.getChannelMeta(entry.slug), userId: ownerId, members: [{ id: ownerId }] }) }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { chromium } = await import(process.env.CG_BROWSER_MODULE as string);
  const browser = await chromium.launch({ headless: true, ...(process.env.CG_BROWSER_EXECUTABLE ? { executablePath: process.env.CG_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const problems: string[] = [];
  page.on("console", (message: { type(): string; text(): string }) => { if (message.type() === "error") problems.push(message.text()); });
  const link = () => createConversationSettingsGrantUrl({ baseUrl: base, channelId, slug: entry.slug, ownerId });
  const open = (url = link()) => page.goto(url);
  return { entry, page, problems, link, open };
}

test("the private settings page opens from its one-use link in a real browser and lists what the shared engine stores, never a value", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const { entry, page, problems, link, open } = await openPage(t);
  await store.patchChannelMeta(entry.slug, (current: Record<string, any>) => ({ env: patchChannelEnv(current.env, { set: { name: "BROWSER_TOKEN", value: SECRET }, actor: "test" }) }));
  const url = link();
  await open(url);
  assert.match(page.url(), /\/conversation-settings\/[A-Za-z0-9_-]+$/);
  assert.equal(await page.locator("h1").innerText(), `Private settings ${entry.slug}`);
  assert.deepEqual(await page.locator("section h2").allInnerTexts(), ["Variables", "Channel connections", "My connections"]);
  assert.match(await page.locator("section").first().innerText(), /BROWSER_TOKEN/);
  for (const name of ["variableValue", "personalComposioToken"]) assert.equal(await page.locator(`input[name=${name}]`).getAttribute("type"), "password");
  assert.ok(!(await page.content()).includes(SECRET), "a stored value is never on the page");
  // The link was used up by the first visit.
  const again = await open(url);
  assert.equal(again.status(), 410);
  assert.deepEqual(problems.filter((problem) => !/410/.test(problem)), []);
});

// Chromium posts a form with `Origin: null` from a page served with `Referrer-Policy: no-referrer`,
// and the router's origin check refuses a null origin (403). The page is served `same-origin`, so its
// own forms carry the real Origin and save; a foreign or null Origin is still refused.
test("a variable saved and removed from the page in a real browser; a second use of the link, a foreign and a null Origin are still refused", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const { entry, page, problems, link, open } = await openPage(t);
  const url = link();
  const opened = await open(url);
  assert.equal(opened.headers()["referrer-policy"], "same-origin");
  // A form posts to the page's own address and is redirected back to it: wait for that page.
  const origins: string[] = [];
  page.on("request", (request: { method(): string; headers(): Record<string, string> }) => { if (request.method() === "POST") origins.push(request.headers().origin); });
  const submit = async (selector: string) => {
    const at = page.url();
    await Promise.all([page.waitForResponse((response: { url(): string; request(): { method(): string } }) => response.url() === at && response.request().method() === "GET", { timeout: 10_000 }), page.click(selector)]);
    await page.waitForLoadState();
  };
  await page.fill("input[name=variableName]", "BROWSER_TOKEN");
  await page.fill("input[name=variableValue]", SECRET);
  await submit("button:has-text('Save variable')");
  assert.equal(await page.locator("[role=status]").innerText(), "Saved. Credential values remain hidden.");
  assert.ok(!(await page.content()).includes(SECRET), "the stored value is never on the page");
  assert.equal((await store.getChannelMeta(entry.slug)).env?.BROWSER_TOKEN?.value, SECRET);
  await submit("li.row:has-text('BROWSER_TOKEN') button:has-text('Remove')");
  assert.match(await page.locator("section").first().innerText(), /No variables yet\./);
  assert.ok(!Object.hasOwn((await store.getChannelMeta(entry.slug)).env || {}, "BROWSER_TOKEN"));
  const action = page.url(), own = new URL(action).origin;
  assert.deepEqual(origins, [own, own], "the browser sent the page's own origin on both posts");
  // The one-use link stays spent.
  assert.equal((await open(url)).status(), 410);
  // The same session cookie and csrf field, posted with a foreign or a null Origin (a sandboxed
  // frame or a data: page sends null): refused, and nothing is stored.
  await page.goto(action);
  const csrf = await page.locator("input[name=csrf]").first().getAttribute("value");
  for (const origin of ["https://hostile.example", "null"]) {
    const refused = await page.request.post(action, { headers: { origin }, form: { csrf: csrf as string, action: "settings.variable.save", variableScope: "channel", variableName: "FOREIGN_TOKEN", variableValue: SECRET }, maxRedirects: 0 });
    assert.equal(refused.status(), 403, origin);
  }
  assert.ok(!Object.hasOwn((await store.getChannelMeta(entry.slug)).env || {}, "FOREIGN_TOKEN"));
  assert.deepEqual(problems.filter((problem) => !/410/.test(problem)), []);
});
