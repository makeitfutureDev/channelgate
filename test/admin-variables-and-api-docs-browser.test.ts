// Admin → Variables and Admin → API as pages of the dashboard release (ui/admin-pages/variables.ts
// on the shared ui/views/secret-editor.ts, ui/admin-pages/api.ts with its reference), in a real
// Chromium on the real admin web app with the working tree's release, under the narrowed admin
// script-src:
//
//   - both open from the nav and from their own addresses, mounted by the kit, under the legacy
//     views' titles;
//   - Variables: the legacy view's assertions (test/organization-destinations-browser.test.js)
//     carried over: a saved variable lists ••••<last4> and clears the value box, survives a reload,
//     and without the Enterprise feature the add row is gone while Remove stays. Also: the name
//     folds to UPPER_SNAKE as it is typed, a missing value is refused in place, secret ↔ readable
//     asks before handing programs the raw value, Remove asks first, and the people who set
//     variables are named the same way whichever chat system they are on;
//   - API: the legacy view's assertions (test/admin-legacy-token-browser.test.js) carried over: no
//     organization-wide token card until one exists, then masked, copied and revealed only through
//     the shell's re-check (POST /api/secrets/reveal, which re-checks the sign-in itself), a stale revoke refused with the current token shown, an environment
//     token that cannot be revoked here, and the card emptied when the view is left. Also: the
//     base URL, channel tokens of conversations on three chat systems rendered alike, a token
//     revoke, and the run API's chat system named by the shell;
//   - every request the pages make carries X-CG-Request (the admin marker) and the tab's revision,
//     reads and writes alike; no secret value is in the page or in a listing it reads; no inline
//     style attribute; no page error and zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { RouteAnswer } from "./ui-browser-fixture.ts";
import test from "node:test";
import { ensureTestEnv, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
testLicenseEnv();
const { saveSettings, getApiKey } = await import("../src/config/settings.js");
const { setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { patchOrgEnv } = await import("../src/config/scoped-env.js");
const { createApiToken } = await import("../src/gateway/api-tokens.js");
const { cspCollector, launchBrowser, overlaySource, steadyRoutes } = await import("./ui-browser-fixture.ts");
// Plain JavaScript stores: their option types are inferred from defaults narrower than they accept.
const setOrgVariable = patchOrgEnv as unknown as (options: { set: { name: string; value: string }; actor: string }) => unknown;
const mintToken = createApiToken as unknown as (options: { name: string; channelId: string; slug: string; createdBy: string }) => { token: string };

const ADMIN = "UVARAPIADMIN";
const PASSWORD = "disposable-variables-api-fixture";

// The same three people and conversations, one on each chat system.
const PEOPLE = [
  { id: "U_VAR_ANA", name: "Ana Member", platform: "slack", variable: "ANA_TOKEN", value: "ana-variable-value-never-shown-1a2b" },
  { id: "29:var-bo", name: "Bo Member", platform: "msteams", variable: "BO_TOKEN", value: "bo-variable-value-never-shown-3c4d" },
  { id: "var-cy@example.com", name: "Cy Member", platform: "googlechat", variable: "CY_TOKEN", value: "cy-variable-value-never-shown-5e6f" },
];
const CONVERSATIONS = [
  { id: "C_VAR_GENERAL", name: "general", slug: "general", platform: "slack", owner: PEOPLE[0].id },
  { id: "teams:19:var-ops@thread.tacv2", name: "ops-room", slug: "ops-room", platform: "msteams", owner: PEOPLE[1].id },
  { id: "gchat:spaces/AAAAVAR", name: "design-space", slug: "design-space", platform: "googlechat", owner: PEOPLE[2].id },
];

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: PASSWORD, apiKey: "" });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  // The app is plain JavaScript: its inferred option types are narrower than what it accepts.
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource: overlaySource(), slack: { snapshot: () => ({ connected: true, status: "connected", user: "atlas-fixture", botUserId: "UBOTFIXTURE" }), getClient: () => null } });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  // The shell's script-src names this origin when it is the configured public address.
  saveSettings({ publicUrl: base });
  const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
  const browser = await launchBrowser(t);
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  // Every request a release page makes names the revision it runs (X-CG-UI-Client).
  const kit: { method: string; path: string; request: string | undefined; body: string | null }[] = [];
  page.on("request", (request: any) => {
    const headers = request.headers();
    const url = new URL(request.url());
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"], body: request.postData() });
  });
  return { base, get, page, errors, violations, kit };
}

type Fixture = Awaited<ReturnType<typeof adminApp>>;

// The page's own checks after each scenario.
async function clean(f: Fixture, section: string, secrets: readonly string[], listings: readonly string[]) {
  assert.ok(f.kit.length > 0, "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const html = await f.page.content();
  for (const secret of secrets) assert.ok(!html.includes(secret), "no secret value is in the page");
  for (const path of listings) {
    const answer = await f.get(path);
    for (const secret of secrets) assert.ok(!answer.includes(secret), `nor in ${path}`);
  }
  const styled = await f.page.evaluate((id: string) => [...globalThis.document.querySelectorAll(`#${id} [style]`)]
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))), section);
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

const nav = (f: Fixture, view: string) => f.page.locator(`.nav-item[data-view="${view}"]`).click();
// The kit's confirm dialog of a release page (ui/views/confirm-dialog.ts).
const dialog = (f: Fixture) => f.page.locator("dialog.cg-dialog[open]");

test("Variables is a release page: write-only organization variables, set by people on every chat system", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  testLicenseEnv();
  for (const person of PEOPLE) {
    await setUser(person.id, { name: person.name, approved: true, platform: person.platform });
    setOrgVariable({ set: { name: person.variable, value: person.value }, actor: person.id });
  }
  const f = await adminApp(t);
  const { page } = f;
  const card = page.locator("#org-secrets-card");
  const values = [...PEOPLE.map((person) => person.value), "dummy-variable-fixture-abcd", "second-variable-fixture-wxyz"];

  await page.goto(`${f.base}/overview`);
  const item = page.locator('.nav-item[data-view="variables"]');
  assert.equal(await item.getAttribute("href"), "/variables");
  await item.click();
  await card.locator("tbody tr").nth(2).waitFor();
  assert.equal(new URL(page.url()).pathname, "/variables");
  assert.equal(await page.title(), "Variables — ChannelGate");
  assert.equal(await card.locator(".secret-state").textContent(), "3 set");
  assert.equal(await page.locator("#org-secrets-status").textContent(), "");

  // The three people render alike: name shown, id as its title, the same cells and actions.
  type Row = { name: string | null; value: string | null; type: string | null; who: string | null; title: string | null; classes: string; actions: (string | null)[] };
  const rows: Row[] = await card.locator("tbody tr").evaluateAll((trs: Element[]) => trs.map((tr) => {
    const cells = [...tr.querySelectorAll("td")];
    return { name: cells[0].textContent, value: cells[1].textContent, type: cells[2].textContent, who: cells[4].textContent, title: cells[4].getAttribute("title"),
      classes: cells.map((cell) => cell.className).join("|"), actions: [...cells[6].querySelectorAll("button")].map((button) => button.textContent) };
  }));
  assert.deepEqual(rows.map((row) => [row.name, row.who, row.title]), PEOPLE.map((person) => [person.variable, person.name, person.id]));
  for (const row of rows) {
    assert.match(row.value!, /^••••[0-9a-f]{4}$/);
    assert.equal(row.classes, rows[0].classes, "the same cells whichever chat system the setter is on");
    assert.deepEqual(row.actions, rows[0].actions);
  }

  // Add: the name folds as it is typed, a value is required, and the saved row shows only last4.
  const name = card.locator(".secret-name"), value = card.locator(".secret-value");
  await name.pressSequentially("example_token");
  assert.equal(await name.inputValue(), "EXAMPLE_TOKEN");
  await card.locator(".secret-save").click();
  await card.locator(".secret-hint").getByText("Both a name and a value are required.").waitFor();
  await value.fill("dummy-variable-fixture-abcd");
  await card.locator(".secret-save").click();
  await card.getByText("••••abcd", { exact: true }).waitFor();
  assert.equal(await value.inputValue(), "");
  assert.equal(await name.inputValue(), "");
  assert.equal(await card.locator(".secret-hint").textContent(), "Saved EXAMPLE_TOKEN. Every conversation's next run receives it.");
  assert.equal(await card.locator(".secret-state").textContent(), "4 set");
  const put = f.kit.find((request) => request.method === "PUT" && request.path === "/api/org-secrets/EXAMPLE_TOKEN");
  assert.deepEqual(JSON.parse(put!.body!), { value: "dummy-variable-fixture-abcd", exposure: "hidden" });

  // A readable one, restricted hosts make it a secret again.
  await name.fill("REGION_NAME");
  await value.fill("second-variable-fixture-wxyz");
  await card.locator(".secret-is-secret").uncheck();
  await card.locator(".secret-save").click();
  await card.locator('tr[data-key="REGION_NAME"]').getByText("👁 Readable").waitFor();
  assert.equal(await card.locator(".secret-is-secret").isChecked(), true, "the Secret box is ticked again for the next one");

  // Secret → readable asks first; Cancel keeps it secret.
  const ana = card.locator('tr[data-key="ANA_TOKEN"]');
  await ana.getByRole("button", { name: "Make readable" }).click();
  await dialog(f).getByText("Make ANA_TOKEN readable?").waitFor();
  await dialog(f).getByRole("button", { name: "Cancel" }).click();
  await dialog(f).waitFor({ state: "detached" });
  assert.equal(f.kit.filter((request) => request.method === "PATCH").length, 0);
  await ana.getByRole("button", { name: "Make readable" }).click();
  await dialog(f).getByRole("button", { name: "Make readable" }).click();
  await ana.getByText("👁 Readable").waitFor();
  assert.equal(await card.locator(".secret-hint").textContent(), "ANA_TOKEN is readable. The next run receives the real value.");
  await ana.getByRole("button", { name: "Make secret" }).click();
  await ana.getByText("🔒 Secret").waitFor();

  // Remove asks first.
  await card.locator('tr[data-key="REGION_NAME"]').getByRole("button", { name: "Remove" }).click();
  await dialog(f).getByText("Remove REGION_NAME?").waitFor();
  await dialog(f).getByRole("button", { name: "Remove" }).click();
  await card.locator('tr[data-key="REGION_NAME"]').waitFor({ state: "detached" });
  assert.equal(await card.locator(".secret-hint").textContent(), "Removed REGION_NAME.");
  assert.ok(f.kit.some((request) => request.method === "DELETE" && request.path === "/api/org-secrets/REGION_NAME"));
  assert.ok(f.kit.some((request) => request.method === "PATCH" && request.path === "/api/org-secrets/ANA_TOKEN"));

  // A reload lists what was saved, never its value.
  await page.reload();
  await card.getByText("EXAMPLE_TOKEN", { exact: true }).waitFor();
  assert.doesNotMatch(await card.textContent() ?? "", /dummy-variable-fixture/);

  // Without the feature: no add row, Remove still there; opening the view again reads afresh.
  testLicenseEnv({ tier: "free" });
  await nav(f, "users");
  await nav(f, "variables");
  await card.getByText("Enterprise is required", { exact: false }).waitFor();
  assert.equal(await card.locator(".secret-add").isVisible(), false);
  assert.equal(await card.locator(".secret-save").isDisabled(), true);
  assert.equal(await card.locator(".secret-remove").first().isEnabled(), true, "existing variables can be removed after a downgrade");
  assert.equal(await card.locator(".secret-mode").count(), 0);
  testLicenseEnv();

  await clean(f, "view-variables", values, ["/api/org-secrets"]);
});

test("API is a release page: the run API reference, channel tokens of every chat system and the organization-wide token", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  delete process.env.CG_API_KEY;
  const minted: string[] = [];
  for (const conversation of CONVERSATIONS) {
    await upsertChannelEntry(conversation.id, { name: conversation.name, type: "channel", isDM: false, platform: conversation.platform });
    minted.push(mintToken({ name: `${conversation.slug} flow`, channelId: conversation.id, slug: conversation.slug, createdBy: conversation.owner }).token);
  }
  const f = await adminApp(t);
  const { page } = f;
  const view = page.locator("#view-api");
  const card = page.locator("#api-legacy-token");
  const field = card.locator("input");

  await page.goto(`${f.base}/api-docs`);
  await view.locator("#apitok-rows tr").nth(2).waitFor();
  assert.equal(await page.title(), "HTTP run API — ChannelGate");
  assert.equal(await page.locator('.nav-item[data-view="api"]').getAttribute("aria-current"), "page");
  // The base URL from settings, in the overview, the curl example and the Make URL.
  await page.waitForFunction((base: string) => [...globalThis.document.querySelectorAll("#view-api .apidoc-base")].every((el) => el.textContent === base), f.base);
  assert.equal(await view.locator(".apidoc-base").count(), 3);
  // The shell names the chat system the run API threads on, and the bot's member id.
  await view.getByText("Make.com → Slack message trigger").waitFor();
  assert.match(await view.textContent() ?? "", /the Slack channel ID, slug, or name/);
  assert.match(await view.textContent() ?? "", /"module": "slack:CreateMessage"/);
  assert.match(await view.textContent() ?? "", /<@UBOTFIXTURE>/);
  assert.ok((await view.locator(".apidoc-table-scroll").count()) >= 4, "every reference table scrolls in its own region");

  // Channel tokens on three chat systems render alike.
  const tokens: { cells: string[]; classes: string; revoke: number }[] = await view.locator("#apitok-rows tr").evaluateAll((trs: Element[]) => trs.map((tr) => ({
    cells: [...tr.querySelectorAll("td")].map((td) => td.textContent ?? ""), classes: tr.className,
    revoke: tr.querySelectorAll("button.apitok-revoke").length })));
  assert.deepEqual(tokens.map((row) => row.cells[1]).sort(), CONVERSATIONS.map((conversation) => conversation.name).sort());
  for (const row of tokens) {
    assert.match(row.cells[0], /^cgk_.{4}…[A-Za-z0-9_-]{4} [a-z-]+ flow$/);
    assert.equal(row.cells[4], "never");
    assert.equal(row.revoke, 1);
    assert.equal(row.classes, "");
  }
  // No organization-wide token: no card.
  assert.equal(await card.isVisible(), false);
  assert.equal(await view.getByText(/organization-wide token/i).count(), 0);

  // Revoke a channel token.
  const ops = view.locator("#apitok-rows tr", { hasText: "ops-room" });
  await ops.getByRole("button", { name: "Revoke" }).click();
  await ops.locator("em", { hasText: "(revoked)" }).waitFor();
  assert.equal(await ops.getAttribute("class"), "muted");
  assert.ok(f.kit.some((request) => request.method === "POST" && /^\/api\/api-tokens\/\d+\/revoke$/.test(request.path)));

  // A stored organization-wide token: masked, copied and revealed through the shell's re-check.
  const stored = "mock-gateway-token-7129";
  saveSettings({ apiKey: stored });
  await nav(f, "users");
  await page.waitForFunction(() => globalThis.document.getElementById("view-users")?.classList.contains("active"));
  await nav(f, "api");
  await field.waitFor();
  assert.equal(await field.inputValue(), "••••••••7129");
  assert.equal(await field.getAttribute("value"), null, "the field's value is never an attribute");
  // Both go through the shell's re-check (its identity read, then the reveal route).
  const revealed: string[] = [];
  page.on("request", (request: any) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/secrets/reveal" || path === "/api/auth/me") revealed.push(path);
  });
  // This fixture signs in with the admin password and no passkey: the shell asks for the password,
  // once, and the reveal route verifies it.
  const identity = await steadyRoutes(page, { "**/api/auth/me": (async (route: any) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), bootstrap: true } });
  }) as RouteAnswer });
  await card.getByRole("button", { name: "Copy token" }).click();
  await page.locator("#confirm-password").fill(PASSWORD);
  await page.locator("#confirm-ok").click();
  await card.getByText("Token copied.").waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), stored);
  await card.getByRole("button", { name: "Reveal" }).click();
  await page.waitForFunction((value: string) => (globalThis.document.querySelector("#api-legacy-token input") as HTMLInputElement | null)?.value === value, stored);
  assert.equal(revealed.filter((path) => path === "/api/secrets/reveal").length, 2, "one reveal for Copy, one for Reveal");
  assert.equal(revealed[0], "/api/auth/me", "the shell checks the sign-in before revealing");
  identity["**/api/auth/me"] = null;
  assert.ok(!(await page.content()).includes(stored), "a revealed value is a property, never markup");
  await card.getByRole("button", { name: "Hide" }).click();
  assert.equal(await field.inputValue(), `moc${"•".repeat(12)}7129`);

  // A revoke against a replaced token is refused and shows the current one.
  const replacement = "replacement-gateway-token-2571";
  saveSettings({ apiKey: replacement });
  await card.getByRole("button", { name: "Revoke token" }).click();
  await dialog(f).getByText("Revoke the organization-wide token?").waitFor();
  await dialog(f).getByRole("button", { name: "Revoke" }).click();
  await dialog(f).getByText("Settings changed", { exact: true }).waitFor();
  await dialog(f).getByRole("button", { name: "OK" }).click();
  assert.equal(getApiKey(), replacement);
  await page.waitForFunction(() => (globalThis.document.querySelector("#api-legacy-token input") as HTMLInputElement | null)?.value === "••••••••2571");
  const revoke = f.kit.find((request) => request.method === "PUT" && request.path === "/api/settings");
  assert.deepEqual(Object.keys(JSON.parse(revoke!.body!)).sort(), ["clearApiKey", "connectSlack", "settingsVersion"]);

  // An environment token cannot be revoked here.
  process.env.CG_API_KEY = "environment-only-fixture-6054";
  await card.getByRole("button", { name: "Revoke token" }).click();
  await dialog(f).getByRole("button", { name: "Revoke" }).click();
  await card.getByText(/remove CG_API_KEY/).waitFor();
  assert.equal(await card.getByRole("button").count(), 0);
  assert.equal((await card.textContent() ?? "").includes(process.env.CG_API_KEY), false);
  delete process.env.CG_API_KEY;
  assert.equal(getApiKey(), "");

  // Leaving the view empties the card; opening it again reads settings, then the tokens.
  await nav(f, "users");
  await page.waitForFunction(() => globalThis.document.getElementById("api-legacy-token")?.textContent === "");
  await Promise.all([
    page.waitForResponse((response: any) => response.url().endsWith("/api/api-tokens")),
    nav(f, "api"),
  ]);
  assert.equal(await card.isVisible(), false);

  await clean(f, "view-api", [...minted, stored, replacement, "environment-only-fixture-6054"], ["/api/api-tokens", "/api/settings"]);
});
