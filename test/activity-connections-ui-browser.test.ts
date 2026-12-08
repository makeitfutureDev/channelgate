// Activity → Settings → Connections served from the versioned dashboard release
// (ui/activity/settings/connections.ts), in a real Chromium under the shell's exact policy, for a
// Slack person with a linked Teams account, a Teams-only and a Google-Chat-only person, each
// signed in through the real link exchange. The connection routes are the real ones
// (src/web/activity-connections.js); only the provider behind them is a fixture.
//   - settings/connections/new opens the catalog: 24 applications a page, the next page only on
//     Next, logos from the provider's CDN under the page's img-src (a failed one shows initials),
//     search, Back keeps the page, and Connected lists the person's own;
//   - the authorization page's return (settings/connections?status=success) opens the section;
//     an account's text is text, deleting needs a confirmation and shows a refusal, a new account
//     gets a link to the provider's authorization page only, in a new tab, with the CSRF token;
//   - with a personal token the catalog is not offered and the token is set here, named by the
//     person's own chat systems where it is also shown;
//   - an expired account offers Reconnect: its click asks for a new sign-in for that account only
//     and shows the provider's link; on the return the finished sign-in is put in the expired
//     account's place and the list shows one account;
//   - Rename on the person's own account changes its alias in place (a refusal is shown and the
//     typed alias kept); "Reconnect required" filters the applications to those with an account
//     that needs a new sign-in and is offered only while there is one;
//   - a session refused on a connections route ends the page;
//   - no policy violation, no page error.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { saveSettings } = await import("../src/config/settings.js");
const { ActivityConnectionsError } = await import("../src/gateway/activity-connections.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_LIST: Owner[] = ["slack", "teams", "gchat"];
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
const SESSION_ENDED = "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.";
// Where the personal token's label is also shown: a chat system with native personal settings.
const LABEL_HINT: Record<Owner, string> = { slack: "Optional. Shown here and in Slack Settings.", teams: "Optional. Shown here.", gchat: "Optional. Shown here." };
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><rect x="2" y="2" rx="5" width="24" height="24" fill="#4285f4"/></svg>';

// The provider behind the real routes: what each owner has, the catalog, and what was asked of it.
interface Provider {
  mode: "sdk" | "personal";
  accounts: Record<string, unknown>[];
  refuseDelete: boolean;
  catalog: { owner: string; query: string; cursor: string }[];
  created: { owner: string; app: string; alias: string; callbackUrl: string }[];
  deleted: { owner: string; id: string }[];
  reconnected: { owner: string; id: string; callbackUrl: string }[];
  settled: string[];
  renamed: { owner: string; id: string; alias: string }[];
}
const provider: Provider = { mode: "sdk", accounts: [], refuseDelete: false, catalog: [], created: [], deleted: [], reconnected: [], settled: [], renamed: [] };
const FIRST_PAGE = [
  { slug: "gmail", name: "Gmail", description: "Connect your email account", logo: "https://logos.composio.dev/api/gmail", canConnect: true },
  { slug: "slack", name: "Slack", canConnect: true },
  ...Array.from({ length: 22 }, (_, i) => ({ slug: `fixture_${i}`, name: `Application ${i + 1}`, canConnect: true })),
];
const SECOND_PAGE = [{ slug: "linear", name: "Linear", canConnect: true }];
const connectionServices = {
  inventory: async () => ({
    mode: provider.mode, state: "ready", accounts: provider.accounts, canAdd: provider.mode === "sdk", policy: { multiAccount: true, maxAccountsPerToolkit: 5 },
    reconnectPending: provider.accounts.some(account => account.status === "ACTIVE" && typeof account.replaces === "string"),
  }),
  // The provider side of a reconnect: the new sign-in appears beside the expired account, and
  // settling puts it in that account's place under its alias.
  reconnect: async ({ ownerId, connectionId, callbackUrl, authorize }: { ownerId: string; connectionId: string; callbackUrl: string; authorize: () => Promise<void> }) => {
    await authorize();
    provider.reconnected.push({ owner: ownerId, id: connectionId, callbackUrl });
    return { redirectUrl: "https://connect.composio.dev/link/reconnect-fixture" };
  },
  rename: async ({ ownerId, connectionId, alias, authorize }: { ownerId: string; connectionId: string; alias: string; authorize: () => Promise<void> }) => {
    await authorize();
    provider.renamed.push({ owner: ownerId, id: connectionId, alias });
    const account = provider.accounts.find(other => other.id === connectionId);
    if (provider.accounts.some(other => other !== account && other.app === account?.app && other.alias === alias.trim())) {
      throw new ActivityConnectionsError("Another of your accounts of this application already has this alias. Choose a different one.", 409);
    }
    if (account) account.alias = alias.trim();
    return { alias: alias.trim() };
  },
  settle: async ({ ownerId }: { ownerId: string }) => {
    provider.settled.push(ownerId);
    const fresh = provider.accounts.filter(account => account.status === "ACTIVE" && typeof account.replaces === "string");
    for (const account of fresh) {
      const old = provider.accounts.find(other => other.id === account.replaces);
      provider.accounts = provider.accounts.filter(other => other !== old);
      Object.assign(account, { alias: old?.alias ?? "", replaces: undefined });
    }
    return { replaced: fresh.length };
  },
  apps: async ({ query, cursor, ownerId }: { query: string; cursor: string; ownerId: string }) => {
    provider.catalog.push({ owner: ownerId, query, cursor });
    if (query) return { apps: FIRST_PAGE.filter(app => app.name.toLowerCase().includes(query.toLowerCase())), nextCursor: null };
    return cursor ? { apps: SECOND_PAGE, nextCursor: null } : { apps: FIRST_PAGE, nextCursor: "second" };
  },
  create: async ({ ownerId, app, alias, callbackUrl, authorize }: { ownerId: string; app: string; alias: string; callbackUrl: string; authorize: () => Promise<void> }) => {
    await authorize();
    provider.created.push({ owner: ownerId, app, alias, callbackUrl });
    return { redirectUrl: "https://connect.composio.dev/link/browser-fixture" };
  },
  remove: async ({ ownerId, connectionId, authorize }: { ownerId: string; connectionId: string; authorize: () => Promise<void> }) => {
    await authorize();
    provider.deleted.push({ owner: ownerId, id: connectionId });
    if (provider.refuseDelete) throw new ActivityConnectionsError("Provider temporarily unavailable", 503);
    provider.accounts = provider.accounts.filter(account => account.id !== connectionId);
    return { deleted: true };
  },
};

beforeEach(() => {
  for (const table of ["users", "activity_sessions"]) {
    try { getDb().exec(`DELETE FROM ${table}`); } catch { /* a table this schema does not have */ }
  }
  saveSettings({ composioMode: "sdk" });
  Object.assign(provider, { mode: "sdk", accounts: [], refuseDelete: false, catalog: [], created: [], deleted: [], reconnected: [], settled: [], renamed: [] });
});

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  page.on("dialog", (dialog: any) => dialog.accept());
  const logos: string[] = [];
  // The provider's CDN: one logo, one failure.
  await page.route("https://logos.composio.dev/**", (route: any) => {
    logos.push(route.request().url());
    return route.request().url().endsWith("/slack") ? route.abort() : route.fulfill({ contentType: "image/svg+xml", body: LOGO });
  });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, logos, home: page.url() };
}

const bootOf = (page: any) => page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
const appCard = (page: any, name: string) => page.getByRole("button", { name: `View ${name} connections`, exact: true });

test("settings/connections/new opens the catalog for every owner: pages of 24, logos from the provider's CDN, search, Back keeps the page, and no violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(), options: { connectionServices } });
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    provider.catalog = [];
    provider.accounts = [{ id: "ca_mine", app: "gmail", alias: "", account: "work@example.test", status: "ACTIVE", isDefault: false, canDelete: true }];
    const { context, page, errors, csp, logos, home } = await signedIn(browser, f, owner);
    const response = await page.goto(`${home}/settings/connections/new`);
    assert.equal(response.status(), 200);
    const policy = response.headers()["content-security-policy"];
    assert.match(policy, new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    assert.match(policy, /img-src 'self' data: https:\/\/logos\.composio\.dev https:\/\/assets\.composio\.dev;/, `${owner}: logos may load from the provider's CDN`);
    assert.equal((await bootOf(page)).sub.connectionsNew, true);
    await page.locator('#settings-panel[data-section="connections"]').waitFor();
    assert.equal(await page.locator('#settings-nav a[aria-current="page"]').textContent(), "Connections");
    await appCard(page, "Gmail").waitFor();
    const cards = page.locator(".connection-app-card");
    assert.equal(await cards.count(), 24, `${owner}: one page of the catalog`);
    assert.deepEqual(provider.catalog, [{ owner: OWNER_IDS[owner], query: "", cursor: "" }], `${owner}: no eager next-page request`);
    assert.equal(await page.getByRole("link", { name: "Add connection", exact: true }).count(), 0, "the catalog is already open");
    // Logos: the catalog's own on the CDN, a failed one as initials.
    const logo = appCard(page, "Gmail").locator("img");
    await logo.waitFor();
    assert.equal(await logo.getAttribute("src"), "https://logos.composio.dev/api/gmail");
    assert.equal(await logo.getAttribute("loading"), "lazy");
    assert.equal(await logo.getAttribute("referrerpolicy"), "no-referrer");
    await page.waitForFunction(() => (globalThis.document.querySelector('[data-key="app:gmail"] img') as HTMLImageElement | null)?.complete === true);
    assert.ok((await logo.evaluate((image: HTMLImageElement) => image.naturalWidth)) > 0, `${owner}: the logo loaded`);
    await appCard(page, "Slack").locator("img").waitFor({ state: "detached" });
    assert.equal(await appCard(page, "Slack").locator(".connection-app-icon").innerText(), "S");
    assert.ok(logos.some(url => url.endsWith("/gmail")) && logos.some(url => url.endsWith("/slack")), `${owner}: the CDN was asked`);
    assert.match(await appCard(page, "Gmail").innerText(), /1 account · 1 active/);
    // The next page only on Next; Back from an application keeps the page.
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await appCard(page, "Linear").waitFor();
    assert.equal(await cards.count(), 1);
    assert.equal(await page.getByRole("button", { name: "Next", exact: true }).isDisabled(), true);
    assert.deepEqual(provider.catalog.at(-1), { owner: OWNER_IDS[owner], query: "", cursor: "second" });
    await appCard(page, "Linear").click();
    await page.getByText("You have no connected accounts for this application.").waitFor();
    const before = provider.catalog.length;
    await page.getByRole("button", { name: "Back to apps", exact: true }).click();
    await page.getByText("Page 2", { exact: true }).waitFor();
    assert.equal(provider.catalog.length, before, `${owner}: Back asks nothing again`);
    await page.getByRole("button", { name: "Previous", exact: true }).click();
    await appCard(page, "Gmail").waitFor();
    assert.equal(await cards.count(), 24);
    // Search waits for a pause, then asks the catalog from its first page.
    await page.getByLabel("Search applications", { exact: true }).fill("gmail");
    await page.waitForFunction(() => globalThis.document.querySelectorAll(".connection-app-card").length === 1);
    assert.deepEqual(provider.catalog.at(-1), { owner: OWNER_IDS[owner], query: "gmail", cursor: "" });
    assert.equal(await page.locator(".connections-pagination").isVisible(), false);
    // Connected: the person's own applications.
    await page.getByRole("button", { name: "Connected (1)", exact: true }).click();
    await appCard(page, "Gmail").waitFor();
    assert.equal(await cards.count(), 1);
    assert.equal(await page.locator(".connections-pagination").isVisible(), false);
    for (const theme of ["light", "dark"]) for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value: string) => globalThis.document.documentElement.setAttribute("data-theme", value), theme);
      assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, `${owner}: no sideways scroll at ${width}px`);
    }
    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("the authorization page's return opens Connections for every owner: accounts as text, confirmed deletion, a new account's link, the personal token, and the end of the session", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(), options: { connectionServices } });
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    saveSettings({ composioMode: "sdk" });
    Object.assign(provider, { mode: "sdk", refuseDelete: true, created: [], deleted: [], accounts: [
      { id: "ca_work", app: "gmail", alias: "work", account: "<img src=x onerror=alert(1)>", status: "ACTIVE", isDefault: true, canDelete: true },
      { id: "ca_shared", app: "gmail", alias: "Team shared", account: "shared@example.test", status: "ACTIVE", isDefault: false, canDelete: false },
      { id: "ca_hub", app: "hubspot", alias: "crm", account: "Sales", status: "ACTIVE", isDefault: false, canDelete: true },
    ] });
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    const boot = { csrf: "" };
    // The provider sends the person back here once they approved access.
    await page.goto(`${home}/settings/connections?status=success`);
    boot.csrf = (await bootOf(page)).csrf;
    await page.locator('#settings-panel[data-section="connections"]').waitFor();
    assert.equal(await page.locator('#settings-nav a[aria-current="page"]').textContent(), "Connections", `${owner}: the section the return opens`);
    await page.getByRole("button", { name: "Connected (2)", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "All apps", exact: true }).count(), 1);
    assert.match(await appCard(page, "Gmail").innerText(), /2 accounts · 2 active/);
    assert.equal(await page.getByText(/<img src=x/).count(), 0, "the overview names no account");
    assert.equal(await page.getByRole("heading", { name: "Composio · your account" }).count(), 0, "no personal token in SDK mode");

    // An application: its accounts as text; only a verified private one can be deleted.
    await appCard(page, "Gmail").click();
    await page.getByText("<img src=x onerror=alert(1)>").waitFor();
    assert.equal(await page.locator(".connections-card img[src=x]").count(), 0, "markup in an answer is text");
    assert.equal(await page.getByText("Default account", { exact: false }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "Delete connection", exact: true }).count(), 1, "a shared account has no delete action");
    await page.getByRole("button", { name: "Delete connection", exact: true }).click();
    await page.getByRole("button", { name: "Cancel deletion", exact: true }).click();
    assert.equal(provider.deleted.length, 0);
    await page.getByRole("button", { name: "Delete connection", exact: true }).click();
    const [refused] = await Promise.all([
      page.waitForResponse((r: any) => r.request().method() === "DELETE"),
      page.getByRole("button", { name: "Confirm deletion", exact: true }).click(),
    ]);
    assert.equal(refused.status(), 503);
    assert.equal(refused.request().headers()["x-cg-csrf"], boot.csrf, `${owner}: with the CSRF token`);
    await page.getByText("Provider temporarily unavailable", { exact: true }).waitFor();
    provider.refuseDelete = false;
    await page.getByRole("button", { name: "Confirm deletion", exact: true }).click();
    await page.getByText("<img src=x onerror=alert(1)>").waitFor({ state: "detached" });
    await page.getByText(/shared@example.test/).waitFor();
    assert.deepEqual(provider.deleted, [{ owner: OWNER_IDS[owner], id: "ca_work" }, { owner: OWNER_IDS[owner], id: "ca_work" }]);

    // A new account: from the catalog, by alias, to the provider's authorization page in a new tab.
    await page.getByRole("button", { name: "Back to apps", exact: true }).click();
    await page.getByRole("link", { name: "Add connection", exact: true }).click();
    await page.waitForURL(/\/settings\/connections\/new$/);
    await appCard(page, "Gmail").click();
    await page.getByRole("button", { name: "Connect new", exact: true }).click();
    await page.getByRole("button", { name: "Create connection link", exact: true }).click();
    await page.getByText("Enter an account alias.").waitFor();
    assert.equal(provider.created.length, 0, "no alias, no request");
    await page.getByLabel("Account alias", { exact: false }).fill("personal");
    const [created] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/connections") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Create connection link", exact: true }).click(),
    ]);
    assert.equal(created.request().headers()["x-cg-csrf"], (await bootOf(page)).csrf);
    const authorize = page.getByRole("link", { name: "Continue to Gmail", exact: true });
    await authorize.waitFor();
    assert.equal(await authorize.getAttribute("href"), "https://connect.composio.dev/link/browser-fixture");
    assert.equal(await authorize.getAttribute("target"), "_blank");
    assert.equal(await authorize.getAttribute("rel"), "noopener noreferrer");
    assert.equal(provider.created.length, 1);
    assert.deepEqual({ ...provider.created[0], callbackUrl: new URL(provider.created[0].callbackUrl).pathname },
      { owner: OWNER_IDS[owner], app: "gmail", alias: "personal", callbackUrl: `${new URL(home).pathname}/settings/connections` }, `${owner}: the return path`);
    assert.equal(await page.getByRole("link", { name: "View your connections", exact: true }).getAttribute("href"), `${new URL(home).pathname}/settings/connections`);

    // A personal token: no catalog, and the token is set here.
    saveSettings({ composioMode: "personal" });
    provider.mode = "personal";
    const asked = provider.catalog.length;
    await page.goto(`${home}/settings/connections`);
    await page.getByText(/Your personal Composio token provides/).waitFor();
    assert.equal(provider.catalog.length, asked, "the catalog is not asked");
    assert.equal(await page.getByRole("button", { name: "All apps", exact: true }).count(), 0);
    assert.equal(await page.getByRole("link", { name: "Add connection", exact: true }).count(), 0);
    const token = page.locator(".settings-card", { hasText: "Composio · your account" });
    await token.waitFor();
    assert.equal(await token.locator(".settings-row-title").textContent(), "Not connected");
    assert.equal(await token.locator(".settings-hint").textContent(), LABEL_HINT[owner], `${owner}: the label's reach, by the person's own chat systems`);
    if (owner !== "slack") assert.doesNotMatch(await page.locator("main").innerText(), /Slack|Teams|Google Chat/, `${owner}: no chat system named`);
    await appCard(page, "HubSpot").click();
    assert.equal(await page.getByRole("button", { name: "Connect new", exact: true }).count(), 0, "no new account with a personal token");
    await page.getByRole("button", { name: "Back to apps", exact: true }).click();

    // The session is gone when the next connections request arrives.
    await page.route("**/api/connections", (route: any) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Your Activity session has ended." }) }));
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.getByText(SESSION_ENDED).first().waitFor();
    assert.equal(await page.locator(".connection-app-card").count(), 0, `${owner}: nothing of the accounts stays on screen`);
    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("a refused new account keeps its alias unsaved, and a 403 on a connections route ends only Connections, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(), options: { connectionServices } });
  const browser = await launchBrowser(t);
  // Refuses the next creates until the returned function lifts the refusal; the route itself stays
  // (see steadyRoutes in ui-browser-fixture.ts: a route is never removed while the page runs).
  const refuseCreate = async (page: any, status: number, error: string) => {
    let refusing = true;
    await page.route("**/api/connections", (route: any) => refusing && route.request().method() === "POST"
      ? route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error }) })
      : route.continue());
    return () => { refusing = false; };
  };
  const connectForm = async (page: any, home: string) => {
    await page.goto(`${home}/settings/connections/new`);
    await appCard(page, "Gmail").click();
    await page.getByRole("button", { name: "Connect new", exact: true }).click();
    await page.getByLabel("Account alias", { exact: false }).fill("kept-alias");
  };
  for (const owner of OWNER_LIST) {
    // A refused create: the form keeps the alias and stays unsaved, so a revoked release blocks
    // with the banner instead of reloading the tab under it.
    {
      const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
      await connectForm(page, home);
      await refuseCreate(page, 503, "Provider temporarily unavailable");
      await page.getByRole("button", { name: "Create connection link", exact: true }).click();
      await page.getByText("Provider temporarily unavailable", { exact: true }).waitFor();
      assert.equal(await page.getByLabel("Account alias", { exact: false }).inputValue(), "kept-alias", `${owner}: the alias is kept`);
      await page.evaluate(() => { (globalThis as any).__sameTab = true; });
      await page.route("**/api/theme", (route: any) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Reload the page.", code: "ui_reload_required" }) }));
      await page.locator("#theme-toggle").click();
      await page.locator("#cg-reload-banner").waitFor();
      assert.equal(await page.evaluate(() => (globalThis as any).__sameTab === true), true, `${owner}: the tab was not reloaded under the refused form`);
      assert.equal(await page.getByLabel("Account alias", { exact: false }).inputValue(), "kept-alias", `${owner}: what was typed is still there`);
      assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
      assert.deepEqual(errors, [], owner);
      await context.close();
    }
    // A 403 on a connections route (the CSRF refusal) ends the Connections section; the rest of
    // Settings stays usable. Only a 401 ends the page.
    {
      const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
      await connectForm(page, home);
      const lift = await refuseCreate(page, 403, "Refresh your Activity session and try again.");
      await page.getByRole("button", { name: "Create connection link", exact: true }).click();
      await page.locator("#settings-panel", { hasText: SESSION_ENDED }).waitFor();
      assert.equal(await page.locator(".connection-app-card").count(), 0, `${owner}: nothing of the accounts stays on screen`);
      assert.equal(provider.created.length, 0, "the refused create reached no provider");
      lift();
      await page.locator("#settings-nav a", { hasText: "Variables" }).click();
      await page.waitForFunction(() => globalThis.document.querySelector("#settings-panel .settings-card h2")?.textContent === "Your variables");
      assert.equal(await page.getByText(SESSION_ENDED).count(), 0, `${owner}: the page itself did not end`);
      assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
      assert.deepEqual(errors, [], owner);
      await context.close();
    }
  }
});

test("an expired account is reconnected for every owner: one click asks for a new sign-in, and the return puts it in the expired account's place", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(), options: { connectionServices } });
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    saveSettings({ composioMode: "sdk" });
    Object.assign(provider, { mode: "sdk", reconnected: [], settled: [], deleted: [], accounts: [
      { id: "ca_ok", app: "gmail", alias: "personal", account: "me@example.test", status: "ACTIVE", isDefault: true, canDelete: true, canReconnect: false },
      { id: "ca_old", app: "gmail", alias: "work", account: "work@example.test", status: "EXPIRED", isDefault: false, canDelete: true, canReconnect: true },
      { id: "ca_shared", app: "gmail", alias: "Team shared", account: "shared@example.test", status: "EXPIRED", isDefault: false, canDelete: false, canReconnect: false },
    ] });
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    await page.goto(`${home}/settings/connections`);
    const csrf = (await bootOf(page)).csrf;
    await page.getByText("One connection needs a new sign-in. Open the application and choose Reconnect.", { exact: true }).waitFor();
    assert.equal(provider.settled.length, 0, `${owner}: nothing is settled while no sign-in is finished`);
    await appCard(page, "Gmail").click();
    await page.getByText("work@example.test · Expired · Needs a new sign-in", { exact: true }).waitFor();
    assert.equal(await page.getByText("me@example.test · Active · Default account", { exact: true }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "Reconnect", exact: true }).count(), 1, `${owner}: only the person's own expired account`);

    const [asked] = await Promise.all([
      page.waitForResponse((r: any) => r.request().method() === "POST" && /\/api\/connections\/ca_old\/reconnect$/.test(r.url())),
      page.getByRole("button", { name: "Reconnect", exact: true }).click(),
    ]);
    assert.equal(asked.status(), 200);
    assert.equal(asked.request().headers()["x-cg-csrf"], csrf, `${owner}: with the CSRF token`);
    assert.equal(asked.request().postData() || "{}", "{}", "the request names the account in its path and nothing else");
    assert.deepEqual(provider.reconnected.map(entry => entry.id), ["ca_old"]);
    assert.match(provider.reconnected[0].callbackUrl, /\/activity\/[A-Za-z0-9_-]{16}\/settings\/connections$/);
    const link = page.getByRole("link", { name: "Continue to Gmail", exact: true });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), "https://connect.composio.dev/link/reconnect-fixture");
    assert.equal(await link.getAttribute("target"), "_blank");
    await page.getByText(/sign in with the same account/).waitFor();
    assert.equal(provider.accounts.length, 3, "nothing changed on the expired account");

    // The person signed in at the provider: the new account is active under its marker, and the
    // provider sends them back to their connections.
    provider.accounts.push({ id: "ca_new", app: "gmail", alias: "reconnect-ca_old", account: "work@example.test", status: "ACTIVE", isDefault: false, canDelete: true, canReconnect: false, replaces: "ca_old" });
    const [settled] = await Promise.all([
      page.waitForResponse((r: any) => r.request().method() === "POST" && /\/api\/connections\/reconnects$/.test(r.url())),
      page.goto(`${home}/settings/connections?status=success`),
    ]);
    assert.equal(settled.status(), 200);
    assert.equal(settled.request().headers()["x-cg-csrf"], (await bootOf(page)).csrf);
    await page.getByText("Reconnected. The new sign-in replaced the expired connection.", { exact: true }).waitFor();
    assert.deepEqual(provider.accounts.map(account => [account.id, account.alias]), [["ca_ok", "personal"], ["ca_shared", "Team shared"], ["ca_new", "work"]]);
    await appCard(page, "Gmail").click();
    await page.getByText("work@example.test · Active", { exact: true }).waitFor();
    assert.equal(await page.getByText("reconnect-ca_old").count(), 0, `${owner}: the marker is never shown`);
    assert.equal(await page.getByRole("button", { name: "Reconnect", exact: true }).count(), 0);
    assert.deepEqual(errors, [], `${owner}: no page error`);
    assert.deepEqual(await csp.violations(), [], `${owner}: no policy violation`);
    await context.close();
  }
});

test("an account is renamed in place and the Reconnect required filter lists only what needs a sign-in, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(), options: { connectionServices } });
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    saveSettings({ composioMode: "sdk" });
    Object.assign(provider, { mode: "sdk", renamed: [], reconnected: [], settled: [], deleted: [], accounts: [
      { id: "ca_work", app: "gmail", alias: "work", account: "work@example.test", status: "ACTIVE", isDefault: true, canDelete: true, canRename: true },
      { id: "ca_home", app: "gmail", alias: "home", account: "home@example.test", status: "EXPIRED", isDefault: false, canDelete: true, canRename: true, canReconnect: true },
      { id: "ca_shared", app: "gmail", alias: "Team shared", account: "shared@example.test", status: "ACTIVE", isDefault: false, canDelete: false, canRename: false },
      { id: "ca_hub", app: "hubspot", alias: "crm", account: "Sales", status: "ACTIVE", isDefault: false, canDelete: true, canRename: true },
    ] });
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    await page.goto(`${home}/settings/connections`);
    const csrf = (await bootOf(page)).csrf;

    // The filter: offered while an account needs a sign-in, and it lists that application only.
    await page.getByRole("button", { name: "Connected (2)", exact: true }).waitFor();
    assert.match(await appCard(page, "Gmail").innerText(), /3 accounts · 2 active · 1 needs a new sign-in/);
    assert.doesNotMatch(await appCard(page, "HubSpot").innerText(), /sign-in/);
    await page.getByRole("button", { name: "Reconnect required (1)", exact: true }).click();
    await appCard(page, "Gmail").waitFor();
    assert.equal(await appCard(page, "HubSpot").count(), 0, `${owner}: an application with nothing expired is filtered out`);
    assert.equal(await page.getByRole("button", { name: "Reconnect required (1)", exact: true }).getAttribute("aria-pressed"), "true");

    // Rename: only on the person's own accounts; the field starts with the alias it has.
    await appCard(page, "Gmail").click();
    await page.getByText("work@example.test · Active · Default account", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Rename", exact: true }).count(), 2, `${owner}: a shared account has no Rename`);
    await page.getByRole("button", { name: "Rename", exact: true }).first().click();
    const field = page.getByLabel("Account alias");
    await field.waitFor();
    assert.equal(await field.inputValue(), "work");
    await page.getByText("Your agent chooses this account by its alias.", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await field.count(), 0);
    assert.equal(provider.renamed.length, 0);

    // A refusal is shown and what was typed stays; then a free alias is saved.
    await page.getByRole("button", { name: "Rename", exact: true }).first().click();
    await field.fill("home");
    const [refused] = await Promise.all([
      page.waitForResponse((r: any) => r.request().method() === "PUT" && /\/api\/connections\/ca_work\/alias$/.test(r.url())),
      page.getByRole("button", { name: "Save alias", exact: true }).click(),
    ]);
    assert.equal(refused.status(), 409);
    assert.equal(refused.request().headers()["x-cg-csrf"], csrf, `${owner}: with the CSRF token`);
    assert.deepEqual(JSON.parse(refused.request().postData() || "{}"), { alias: "home" });
    await page.getByText("Another of your accounts of this application already has this alias. Choose a different one.", { exact: true }).waitFor();
    assert.equal(await field.inputValue(), "home", "the typed alias is kept");
    await field.fill("  Work mail <b>  ");
    await page.getByRole("button", { name: "Save alias", exact: true }).click();
    await page.getByText("Work mail <b>", { exact: true }).waitFor();
    assert.equal(await page.locator(".connections-accounts b").count(), 0, "an alias is text");
    assert.equal(await field.count(), 0, "the form closes once saved");
    assert.deepEqual(provider.accounts.map(account => [account.id, account.alias]), [["ca_work", "Work mail <b>"], ["ca_home", "home"], ["ca_shared", "Team shared"], ["ca_hub", "crm"]]);
    assert.equal(provider.deleted.length + provider.reconnected.length, 0, "nothing but the alias changed");

    // With nothing left to reconnect the filter is gone and the list is the connected one.
    provider.accounts[1] = { ...provider.accounts[1], status: "ACTIVE", canReconnect: false };
    await page.getByRole("button", { name: "Back to apps", exact: true }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await appCard(page, "HubSpot").waitFor();
    assert.equal(await page.getByRole("button", { name: /^Reconnect required/ }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Connected (2)", exact: true }).getAttribute("aria-pressed"), "true");
    assert.deepEqual(errors, [], `${owner}: no page error`);
    assert.deepEqual(await csp.violations(), [], `${owner}: no policy violation`);
    await context.close();
  }
});
