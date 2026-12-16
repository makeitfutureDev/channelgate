// A real personal Connections page with Composio unavailable: direct Gmail remains usable,
// drafts survive polling and Google receives only the explicitly submitted human response.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();
const { activityApp, cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");
const { saveSettings } = await import("../src/config/settings.js");

test("direct Gmail works without Composio and preserves a human approval while refreshing", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  saveSettings({ composioMode: "personal" });
  const f = await activityApp(t, { source: overlaySource(), options: { connectionServices: {
    inventory: async () => ({ mode: "personal", state: "unconfigured", accounts: [], canAdd: false }),
  } } });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  let approvals: unknown[] = [{ id: "approval-1", connectionId: "direct-1", message: "Allow this Gmail action?", requestedSchema: {
    type: "object", properties: { decision: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE"], enumNames: ["Allow once", "Deny once"] }, note: { type: "string" } }, required: ["decision"],
  } }];
  const calls: { method: string; path: string; body: any; csrf: string }[] = [];
  await page.route("**/api/direct-connections**", async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === "GET") return route.fulfill({ contentType: "application/json", body: JSON.stringify({ providers: [{ id: "gmail", name: "Gmail", configured: true, callbackUrl: "https://gateway.example/activity/direct-connections/callback" }], connections: [{ id: "direct-1", provider: "gmail", account: "work@example.test", alias: "Work", status: "connected", permissions: "read" }], approvals }) });
    calls.push({ method: request.method(), path: url.pathname, body: request.postDataJSON(), csrf: request.headers()["x-cg-csrf"] });
    if (url.pathname.endsWith("/approvals/approval-1")) { approvals = []; return route.fulfill({ contentType: "application/json", body: "{}" }); }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=fixture" }) });
  });
  await page.goto(await f.link("slack"));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  await page.goto(`${home}/settings/connections`);
  await page.getByRole("heading", { name: "Gmail · direct connection", exact: true }).waitFor();
  const direct = page.locator("section.settings-card").filter({ has: page.getByRole("heading", { name: "Gmail · direct connection", exact: true }) });
  const alias = direct.getByRole("textbox", { name: /Account alias/ });
  await alias.fill("Personal");
  const approval = direct.locator('form[data-id="approval-1"]');
  await approval.locator('select[name="approval:decision"]').selectOption("1");
  await approval.locator('input[name="approval:note"]').fill("Please decline");
  await page.waitForTimeout(4500);
  assert.equal(await alias.inputValue(), "Personal", "inventory polling keeps the connection alias draft");
  assert.equal(await approval.locator('select[name="approval:decision"]').inputValue(), "1", "inventory polling keeps the actual human choice");
  assert.equal(await approval.locator('input[name="approval:note"]').inputValue(), "Please decline");
  assert.equal(calls.length, 0, "opening and polling a pending approval never accepts it");
  await approval.getByRole("button", { name: "Submit response to Google", exact: true }).click();
  await direct.locator('form[data-id="approval-1"]').waitFor({ state: "detached" });
  assert.deepEqual(calls[0].body, { action: "accept", content: { decision: "DENY_ONCE", note: "Please decline" } });
  assert.ok(calls[0].csrf, "the human response uses the Activity CSRF token");
  await direct.getByRole("button", { name: "Create Google sign-in link", exact: true }).click();
  const signIn = direct.getByRole("link", { name: "Continue to Google", exact: true });
  await signIn.waitFor();
  assert.equal(await signIn.getAttribute("href"), "https://accounts.google.com/o/oauth2/v2/auth?state=fixture");
  assert.deepEqual(calls[1].body, { provider: "gmail", alias: "Personal", permissions: "read" });
  assert.deepEqual(errors, []);
  assert.deepEqual(await csp.violations(), []);
});
