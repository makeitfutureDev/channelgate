// Real admin form + router acceptance in a disposable store and Chromium profile.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
// The admin shell as the web app serves it, naming the dashboard release: a view that is one of
// its pages (the Conversations list) is mounted as in production.
const { serveAdminShell } = await import("./fixtures/ui/admin-shell.ts");

test("unrelated channel saves preserve undisplayed named members while explicit edits remain validated", { skip: !process.env.CG_BROWSER_MODULE }, async (t) => {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const { createAdminRouter } = await import("../src/web/routes/admin.js");
  const { upsertChannelEntry, defaultChannelMeta, saveChannelMeta, getChannelMeta, setUser } = await import("../src/config/store.js");
  const channelId = "C_GUEST_BROWSER";
  const channel = await upsertChannelEntry(channelId, { name: "guest-browser", type: "channel", isDM: false });
  const saved = ["U_VISIBLE", "U_SAVED_ONLY", "U_APPROVED"];
  await saveChannelMeta(channel.slug, { ...defaultChannelMeta({ channelId, name: channel.name, type: "channel", isDM: false }), allowedUsers: saved, allowNetwork: false, cleanMode: false });
  // U_VISIBLE and U_SAVED_ONLY were named by an earlier release and are not approved users;
  // U_APPROVED and U_ADD are approved users; U_STRANGER is a member who is neither named nor a user.
  await setUser("U_APPROVED", { approved: true });
  await setUser("U_ADD", { approved: true });
  let rosterFails = false;
  let saveFails = false;
  const members = ["U_VISIBLE", "U_ADD", "U_APPROVED", "U_STRANGER"];
  const client = {
    chat: { postMessage: async () => ({}) },
    conversations: { members: async () => {
      if (rosterFails) throw new Error("controlled unavailable roster");
      return { members, response_metadata: { next_cursor: "" } };
    } },
    users: { info: async ({ user }) => ({ user: { id: user, name: user, profile: { display_name: user } } }) },
  };
  const app = express();
  app.use(express.json());
  // This focused router fixture represents an authenticated admin; real login is tested separately.
  app.get("/api/auth/me", (_req, res) => res.json({ bootstrap: false, linkRequired: false, fresh: true, account: { userId: "U_BROWSER_ADMIN" }, passkeys: [] }));
  const payloads = [];
  app.put(`/api/channels/${channelId}/meta`, (req, res, next) => {
    payloads.push(req.body);
    if (saveFails) return res.status(503).json({ error: "controlled save failure" });
    next();
  });
  app.get("/api/mcp/available", (_req, res) => res.json({ servers: [] }));
  app.get("/api/health", (_req, res) => res.json({ slack: { connected: true }, engines: {} }));
  const slack = { getClient: () => client, snapshot: () => ({ connected: true, teamId: "T_FIXTURE" }) };
  // The production seam (src/platforms/boot.js): the roster is read through the live Slack connector.
  const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");
  const { requirePlatform } = await import("../src/platforms/registry.js");
  const adapter = requirePlatform("slack");
  registerTransport("slack", { snapshot: () => slack.snapshot(), getConnector: () => adapter.createConnector(client, { capabilities: adapter.capabilities, teamId: "T_FIXTURE" }) });
  t.after(() => unregisterTransport("slack"));
  app.use("/api", createAdminRouter({ slack }));
  const publicDir = fileURLToPath(new URL("../public", import.meta.url));
  app.use(express.static(publicDir, { dotfiles: "allow" }));
  serveAdminShell(app, `/conversations/channel/${channelId}`);
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const open = async () => {
    await page.goto(`http://127.0.0.1:${server.address().port}/conversations/channel/${channelId}`);
    await page.waitForFunction(() => globalThis.document.querySelector(".ch-users")?.dataset.ready === "1");
  };
  const toggle = async (selector) => page.locator(selector).locator("xpath=..").click();
  const save = async (status = 200) => {
    const pending = page.waitForResponse((r) => r.url().endsWith(`/channels/${channelId}/meta`) && r.request().method() === "PUT");
    await page.locator(".save-channel").click();
    const response = await pending;
    assert.equal(response.status(), status, await response.text());
    await page.locator(".detail-savebar .msg").filter({ hasText: status === 200 ? /^Saved$/ : /Couldn't save/ }).waitFor();
  };
  await open();
  assert.equal(await page.locator('.ch-users input[value="U_SAVED_ONLY"]').count(), 0);
  assert.equal(await page.locator('.ch-users input[value="U_APPROVED"]').isChecked(), true);
  // A listed person who is not an approved user is ticked and can be unticked; one who is not
  // listed cannot be named at all.
  assert.equal(await page.locator('.ch-users input[value="U_VISIBLE"]').isChecked(), true);
  assert.equal(await page.locator('.ch-users input[value="U_VISIBLE"]').isDisabled(), false);
  assert.match(await page.locator('.ch-users label').filter({ has: page.locator('input[value="U_VISIBLE"]') }).innerText(), /listed, not admitted until an admin approves them as a user \(untick to remove\)/);
  assert.equal(await page.locator('.ch-users input[value="U_STRANGER"]').isChecked(), false);
  assert.equal(await page.locator('.ch-users input[value="U_STRANGER"]').isDisabled(), true);
  await toggle(".ch-network");
  await save();
  assert.equal(Object.hasOwn(payloads.at(-1), "allowedUsers"), false, "unrelated Network save omits even a successfully loaded partial member roster");
  assert.deepEqual((await getChannelMeta(channel.slug)).allowedUsers, saved);
  assert.equal(await page.locator('.ch-users input[value="U_APPROVED"]').isChecked(), true, "a named member stays visibly checked after save");
  await toggle(".ch-clean");
  await save();
  assert.equal(Object.hasOwn(payloads.at(-1), "allowedUsers"), false);
  assert.deepEqual((await getChannelMeta(channel.slug)).allowedUsers, saved);
  await open();
  assert.equal(await page.locator('.ch-users input[value="U_VISIBLE"]').isChecked(), true);
  await toggle('.ch-users input[value="U_VISIBLE"]');
  await toggle('.ch-users input[value="U_ADD"]');
  saveFails = true;
  await save(503);
  assert.deepEqual(payloads.at(-1).allowedUsers, ["U_ADD", "U_APPROVED"]);
  assert.deepEqual((await getChannelMeta(channel.slug)).allowedUsers, saved, "failed edit keeps the saved list");
  saveFails = false;
  await save();
  assert.deepEqual(payloads.at(-1).allowedUsers, ["U_ADD", "U_APPROVED"], "retry retains the pending edit");
  assert.deepEqual((await getChannelMeta(channel.slug)).allowedUsers, ["U_ADD", "U_APPROVED"], "explicit replacement retains current-member validation");
  // Once removed, the person who is not an approved user cannot be ticked again.
  assert.equal(await page.locator('.ch-users input[value="U_VISIBLE"]').isChecked(), false);
  assert.equal(await page.locator('.ch-users input[value="U_VISIBLE"]').isDisabled(), true);
  assert.equal(await page.locator('.ch-users input[value="U_ADD"]').isChecked(), true);
  await toggle(".ch-network");
  await save();
  assert.equal(Object.hasOwn(payloads.at(-1), "allowedUsers"), false, "successful save resets the list's dirty state");
  rosterFails = true;
  await page.reload();
  await page.locator(".ch-users").filter({ hasText: /Member list unavailable/ }).waitFor();
  await toggle(".ch-network");
  await save();
  assert.equal(Object.hasOwn(payloads.at(-1), "allowedUsers"), false);
  assert.deepEqual((await getChannelMeta(channel.slug)).allowedUsers, ["U_ADD", "U_APPROVED"]);
  assert.deepEqual(errors, []);
});
