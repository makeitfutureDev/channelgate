// Admin → Subscriptions from the versioned dashboard release (ui/admin-pages/subscriptions.ts on
// the shared ui/views/subscriptions.ts), mounted by the admin shell (public/app.js) with its own
// sign-in controls (public/admin-ui-subscription-signin.js), in a real Chromium under the shell's
// narrowed policy:
//   - the page and the view come from /ui/<rev>/ with their stylesheets, with no policy violation;
//   - every license is listed; the sign-in host shows Renew / Sign in only where the license has
//     sign-in facts, a Codex device sign-in opens and cancels, and a renewed login re-reads the list;
//   - Make default asks with the previewed count, posts with the kit's admin markers and the card follows;
//   - a hard-coded conversation names its chat system (none for Slack, Teams, Google Chat, or the
//     label the answer declares);
//   - a hidden page does not read the list on its timer and reads it again when shown;
//   - a release without the page keeps the legacy admin page.
// Synthetic replies only: nothing reaches a provider or a real login.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { cspCollector, launchBrowser, overlaySource, workingTreeUi } = await import("./ui-browser-fixture.ts");
const { uiReleaseFiles } = await import("./ui-release-fixture.ts");
type UiAnchorSource = import("../src/web/ui-assets.ts").UiAnchorSource;

type Json = Record<string, any>;

async function adminApp(t: any, uiSource: UiAnchorSource, user: string) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-kit-subscriptions-fixture", apiKey: "" });
  await setUser(user, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(user));
  const app = createWebApp({ uiSource });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  // The shell's script-src names this origin when it is the configured public address.
  saveSettings({ publicUrl: base });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  const loaded: string[] = [];
  page.on("request", (request: any) => { if (["script", "stylesheet"].includes(request.resourceType())) loaded.push(new URL(request.url()).pathname); });
  return { base, page, errors, csp, loaded };
}

async function eventually(condition: () => boolean, what: string, ms = 5_000) {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) assert.fail(what);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const defaults = (isDefault: boolean, extra: Json = {}) => ({ isDefault, canBeDefault: true, why: "", channels: [], threads: 0, threadChannels: [], ...extra });

test("Admin Subscriptions renders through the kit: sign-in controls, Make default, chat-system labels, no read while hidden, no violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const source = overlaySource();
  assert.ok(source.current().files.has("admin-pages/subscriptions.js"), "the checkout's release ships the admin page");
  const { base, page, errors, csp, loaded } = await adminApp(t, source, "UKITSUBSADMIN");
  await page.clock.install();
  let defaultId = "claude", reads = 0, codexPhase = "idle", renewed = false, signedOut = false;
  const made: { id: string; headers: Json }[] = [];
  const unauthorized = { status: 401, json: { error: "unauthorized" } };
  await page.route("**/api/subscriptions", (route: any) => {
    reads += 1;
    if (signedOut) return route.fulfill(unauthorized);
    return route.fulfill({ json: { refreshAfterSeconds: 600, subscriptions: [
      { provider: "claude", harness: "claude", name: "Claude Code · operator", account: { email: "a@example.com" }, kind: "subscription", plan: "Max 20x", status: "ok",
        windows: [{ label: "Weekly · all models", usedPercent: 54 }], signIn: null, defaults: defaults(defaultId === "claude") },
      { provider: "claude-lic-0000cccc", harness: "claude", name: "Claude Code · Second", account: { email: "b@example.com" }, kind: "subscription", plan: "Max 20x", status: "ok",
        windows: [{ label: "Weekly · all models", usedPercent: 10 }], signIn: null,
        defaults: defaults(defaultId === "claude-lic-0000cccc", { channels: [
          { channelId: "C1", name: "sales", isDM: false, platform: "slack" },
          { channelId: "19:ops", name: "ops", isDM: false, platform: "msteams" },
          { channelId: "spaces/room", name: "room", isDM: false, platform: "googlechat" },
          { channelId: "X1", name: "elsewhere", isDM: false, platform: "other", platformLabel: "Declared Chat" },
        ] }) },
      { provider: "codex-lic-0000bbbb", harness: "codex", name: "Codex · second", account: {}, kind: "subscription", plan: "Pro", status: renewed ? "ok" : "expired", windows: [],
        signIn: { flow: "codex-device", command: "codex login --device-auth", note: "Signs this license in with ChatGPT.", renewable: true }, defaults: defaults(false) },
      { provider: "codex-api-00000001", harness: "codex", name: "Codex · API", kind: "api-key", status: "api-key", windows: [], message: "Billed per use by its provider." },
    ] } });
  });
  await page.route("**/api/subscriptions/codex-lic-0000bbbb/renew", (route: any) => { renewed = true; return route.fulfill({ json: { renewed: true, message: "Renewed." } }); });
  await page.route("**/api/subscriptions/codex-lic-0000bbbb/login", (route: any) => {
    const method = route.request().method();
    if (method === "POST") codexPhase = "pending";
    if (method === "DELETE") { codexPhase = "idle"; return route.fulfill({ json: { cancelled: true } }); }
    return route.fulfill({ json: codexPhase === "pending" ? { flow: "codex-device", phase: "pending", url: "https://auth.openai.com/codex/device", code: "WXYZ-1234" } : { flow: "codex-device", phase: "idle" } });
  });
  // Make default's preview: the count the question names before anything moves.
  await page.route("**/api/engine-licenses/*/default-preview", (route: any) => route.fulfill(signedOut ? unauthorized
    : { json: { ok: true, engine: "claude-lic-0000cccc", previous: "claude", threadsMoving: 2, conversationsFollowing: 1 } }));
  await page.route("**/api/engine-licenses/*/make-default", (route: any) => {
    const id = decodeURIComponent(route.request().url().split("/engine-licenses/")[1].split("/")[0]);
    made.push({ id, headers: route.request().headers() });
    defaultId = id;
    return route.fulfill({ json: { ok: true, engine: id, previous: "claude", threadsMoving: 2 } });
  });

  await page.goto(`${base}/subscriptions`);
  const view = page.locator("#view-subscriptions");
  await view.locator(".subscriptions-page .subscription-card").nth(2).waitFor();
  const block = JSON.parse(await page.locator("#cg-ui-release").textContent());
  // Rendered by the release: its page module, the shared view and their stylesheets, of this revision.
  for (const file of ["admin-pages/subscriptions.js", "views/subscriptions.js", "kit/page.js", "views/subscriptions.css", "admin-pages/subscriptions.css"]) {
    assert.ok(loaded.includes(`/ui/${block.rev}/${file}`), `${file} from the release: ${loaded.filter(path => path.startsWith("/ui/")).join(", ")}`);
  }
  assert.equal(await page.locator("#subscriptions-default-notice").count(), 0, "not the legacy page");
  assert.equal(await page.title(), "Subscriptions — ChannelGate");
  assert.equal(await page.locator('.nav-item[data-view="subscriptions"]').getAttribute("href"), "/subscriptions");
  assert.equal(await page.locator('.nav-item[data-view="subscriptions"]').count(), 1, "the legacy nav entry, pointed at the page");
  assert.equal(await page.locator("#subscriptions-refresh").evaluate((el: Element) => globalThis.getComputedStyle(el).fontWeight), "500", "Refresh is a secondary button");
  // Every license with a quota is a card; the pay-per-use one is a note under them.
  assert.deepEqual(await view.locator(".subscription-card h3").allTextContents(), ["Claude Code · operator", "Claude Code · Second", "Codex · second"]);
  assert.deepEqual(await view.locator(".subscription-notes li strong").allTextContents(), ["Codex · API"]);

  // The sign-in host: hidden where the license has no sign-in facts, the controls where it has.
  const claude = view.locator('.subscription-card[data-license="claude"]');
  const codex = view.locator('.subscription-card[data-license="codex-lic-0000bbbb"]');
  assert.equal(await claude.locator(".subscription-signin[data-signin]").evaluate((el: Element) => globalThis.getComputedStyle(el).display), "none");
  assert.equal(await claude.locator(".subscription-actions").count(), 0);
  await codex.locator(".subscription-actions").waitFor();
  assert.equal(await codex.locator(".subscription-signin[data-signin]").evaluate((el: Element) => globalThis.getComputedStyle(el).borderTopStyle), "none", "the host draws no panel of its own");
  await codex.getByRole("button", { name: "Sign in again" }).click();
  await codex.locator(".signin-code").waitFor();
  assert.equal(await codex.locator(".signin-code").innerText(), "WXYZ-1234");
  // A refresh repaints the cards; the open sign-in survives it.
  const before = reads;
  await page.locator("#subscriptions-refresh").click();
  await page.waitForFunction(() => globalThis.document.querySelector("#subscriptions-refresh")?.textContent === "Refresh");
  assert.ok(reads > before);
  assert.equal(await codex.locator(".signin-code").innerText(), "WXYZ-1234");
  await codex.getByRole("button", { name: "Cancel" }).click();
  await codex.locator(".subscription-signin[data-engine]").waitFor({ state: "detached" });
  // Renew: the list is read again and the card follows the license's new state.
  const beforeRenew = reads;
  await codex.getByRole("button", { name: "Renew" }).click();
  await codex.getByText("Renewed.").waitFor();
  await page.waitForFunction(() => !/Login expired/.test(globalThis.document.querySelector('.subscription-card[data-license="codex-lic-0000bbbb"]')?.textContent ?? "Login expired"));
  assert.ok(reads > beforeRenew, "a renewed login re-reads the list");

  // Where a license is hard-coded, with each conversation's chat system.
  const second = view.locator('.subscription-card[data-license="claude-lic-0000cccc"]');
  await second.locator(".subscription-hardcoded summary").click();
  assert.deepEqual(await second.locator(".subscription-hardcoded li").allInnerTexts(), ["#sales", "#ops Teams", "#room Google Chat", "#elsewhere Declared Chat"]);

  // Make default, through the kit's admin API (its write marker and the release it runs).
  const questions: string[] = [];
  page.on("dialog", (dialog: any) => { questions.push(dialog.message()); return dialog.accept(); });
  await second.getByRole("button", { name: "Make default" }).click();
  await page.locator(".subscriptions-default-notice", { hasText: "is now the default license. 2 existing threads move to it on the next message." }).waitFor();
  assert.match(questions[0] ?? "", /2 existing threads that follow the default start a fresh session on it/, "the question names the count");
  assert.deepEqual(made.map(entry => entry.id), ["claude-lic-0000cccc"]);
  assert.equal(made[0].headers["x-cg-request"], "1");
  assert.equal(made[0].headers["x-cg-ui-client"], block.rev);
  await second.locator(".subscription-default-badge").waitFor();
  assert.equal(await claude.getByRole("button", { name: "Make default" }).count(), 1);

  // A page that is not shown does not read the list on its timer; showing it reads it again.
  await page.locator('.nav-item[data-view="dashboard"]').click();
  await page.waitForFunction(() => globalThis.document.getElementById("view-dashboard")?.classList.contains("active"));
  const hiddenReads = reads;
  await page.clock.fastForward("10:05");
  assert.equal(reads, hiddenReads, "no read while another view is shown");
  await page.locator('.nav-item[data-view="subscriptions"]').click();
  await eventually(() => reads === hiddenReads + 1, "showing the page reads the list again");
  await page.locator("#subscriptions-refresh", { hasText: /^Refresh$/ }).waitFor();
  await page.clock.fastForward("10:05");
  await eventually(() => reads === hiddenReads + 2, "a shown page reads it on its timer");

  assert.deepEqual(await csp.violations(), [], "no CSP violation under the narrowed admin policy");
  assert.deepEqual(csp.console, []);
  assert.deepEqual(errors, []);

  // A sign-in revoked while the page is open (the admin console answers 401): the refused preview
  // asks nothing and writes nothing, and the list read that follows ends the page, so no card and
  // no Make default stay up to be refused again.
  signedOut = true;
  const asked = questions.length, written = made.length;
  await claude.getByRole("button", { name: "Make default" }).click();
  await page.locator("#subscriptions-notice.ended", { hasText: "Your sign-in has ended. Sign in again to see subscriptions." }).waitFor();
  assert.equal(questions.length, asked, "nothing asked once the sign-in is gone");
  assert.equal(made.length, written, "nothing written");
  assert.equal(await view.locator(".subscription-card").count(), 0);
  assert.equal(await view.locator(".subscription-make-default").count(), 0);
  assert.equal(await page.locator("#subscriptions-refresh").isDisabled(), true);
  assert.deepEqual(errors, []);
});

test("a release without the admin Subscriptions page keeps the legacy page", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  const tree = workingTreeUi();
  const manifest = JSON.parse(tree.get("release.json")!.toString("utf8"));
  const own: Record<string, Uint8Array> = {};
  for (const [name, bytes] of tree) if (name !== "release.json") own[name] = bytes;
  const files = new Map(Object.entries(uiReleaseFiles({ files: own, activity: manifest.activity.pages,
    admin: manifest.admin.pages.filter((entry: { view: string }) => entry.view !== "subscriptions"), epoch: manifest.securityEpoch }))
    .map(([name, bytes]) => [name, Buffer.from(bytes)]));
  const source: UiAnchorSource = { current: () => ({ anchor: "without-admin-subscriptions", files }), previous: () => [] };
  const { base, page, errors, csp, loaded } = await adminApp(t, source, "UKITSUBSLEGACY");
  await page.route("**/api/subscriptions", (route: any) => route.fulfill({ json: { refreshAfterSeconds: 600, subscriptions: [
    { provider: "claude", harness: "claude", name: "Claude Code · operator", account: { email: "a@example.com" }, kind: "subscription", plan: "Max", status: "ok", windows: [{ label: "Weekly", usedPercent: 12 }] },
  ] } }));
  await page.goto(`${base}/subscriptions`);
  await page.locator("#view-subscriptions .subscription-card").waitFor();
  assert.equal(await page.locator("#subscriptions-default-notice").count(), 1, "the legacy page's own markup");
  assert.equal(await page.locator(".subscriptions-page").count(), 0);
  assert.ok(!loaded.some(path => path.endsWith("/admin-pages/subscriptions.js")), "the release page is not loaded");
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
});
