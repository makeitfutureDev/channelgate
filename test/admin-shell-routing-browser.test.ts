// The admin shell from the release manifest (src/web/app.js, src/web/admin-assets.ts,
// public/app.js, public/admin-routes.js) in a real Chromium: the server serves the shell for any
// view-shaped path and never for /api, the router shows its not-found state for a path no view
// claims, a page the served release adds appears in the nav and mounts through the release's kit,
// and the narrowed script-src admits exactly the admin modules and the release path, so the page
// loads with no violation while a same-origin script from a public file link is refused.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import http, { type Server } from "node:http";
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
const { UI_API_VERSION } = await import("../src/web/ui-contract.ts");
const { ADMIN_VIEWS } = await import("../public/admin-routes.js");
const { cspCollector, launchBrowser, overlaySource, workingTreeUi } = await import("./ui-browser-fixture.ts");
// The admin pages this checkout's own release ships (listed beside the fixture's).
const OWN_ADMIN_VIEWS = new Set<string>(JSON.parse(workingTreeUi().get("release.json")!.toString("utf8")).admin.pages.map((page: { view: string }) => page.view));

// A stand-in for the kit's loader and page module (ui/kit/modules.ts loadModule, ui/kit/page.ts
// mountPage and adminSurface), with their export shapes: adminSurface is a function of the shell's
// release block that returns a Surface ({ kind, api, release, boot, listen }), and app.js creates one
// per tab. One admin page renders what it was given and counts the surfaces created. Its API client
// answers like the kit's (JSON, the admin marker, a refusal thrown), because the shell reads its
// settings at boot through the release's Settings page on this surface.
const FIXTURE_FILES = {
  "kit/modules.js": "export const loadModule = (spec) => import(spec);\n",
  "kit/page.js": [
    "export let surfaces = 0;",
    "const call = (method) => async (path, body) => {",
    "  const response = await fetch(path, { method, headers: { \"content-type\": \"application/json\", \"x-cg-request\": \"1\" }, body: body === undefined ? undefined : JSON.stringify(body) });",
    "  const answer = await response.json().catch(() => ({}));",
    "  if (!response.ok) throw Object.assign(new Error(answer.error || \"Request failed\"), { status: response.status, body: answer });",
    "  return answer;",
    "};",
    "export function adminSurface() {",
    "  surfaces += 1;",
    "  const block = JSON.parse(document.getElementById(\"cg-ui-release\").textContent);",
    "  const api = { get: call(\"GET\"), post: (path, body = {}) => call(\"POST\")(path, body), put: (path, body = {}) => call(\"PUT\")(path, body), del: call(\"DELETE\") };",
    "  return { kind: \"admin\", api, release: { ui: block.rev, api: block.api, epoch: block.epoch }, boot: null, listen: () => () => {} };",
    "}",
    "export function mountPage(root, page, surface) {",
    "  if (!surface || typeof surface.listen !== \"function\" || !surface.release.ui) throw new TypeError(\"not a surface\");",
    "  root.replaceChildren(page.render(surface));",
    "  return { root };",
    "}",
    "",
  ].join("\n"),
  "admin-pages/ops.js": 'export default {\n  id: "ops",\n  render(surface) {\n    const title = document.createElement("h2");\n    title.id = "fixture-ops";\n    title.textContent = "Operations on the " + surface.kind + " surface";\n    return title;\n  },\n};\n',
  "admin-pages/ops.css": "#fixture-ops { letter-spacing: 3px; }\n",
};
const OPS = { view: "ops", label: "Operations", order: 90, paths: ["ops", "ops/runs"], requires: ["admin"], entry: "admin-pages/ops.js", styles: ["admin-pages/ops.css"] };
// Not admitted: voice calls are not configured on this gateway.
const VOICE = { view: "voice-desk", label: "Voice desk", order: 91, paths: ["voice-desk"], requires: ["voiceCalls"], entry: "admin-pages/ops.js", styles: [] };

test("the admin shell routes every view, shows not-found, mounts a release page and narrows script-src", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-shell-routing-fixture", apiKey: "" });
  await setUser("USHELLADMIN", { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("USHELLADMIN"));
  const source = overlaySource({ files: FIXTURE_FILES, admin: [OPS, VOICE] });
  const app = createWebApp({ uiSource: source });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  // The browser's origin is known from the configured public address (src/web/app.js shellOriginFor).
  saveSettings({ publicUrl: base });
  const get = (path: string) => fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
  const isShell = (html: string) => /id="view-dashboard"/.test(html) && /id="cg-ui-release"/.test(html);

  // Deep links: every legacy view, a conversation, the release page's paths and an unknown view.
  const views = Object.entries(ADMIN_VIEWS as Record<string, { path: string }>).map(([view, { path }]) => ({ view, path }));
  const deep = [...views.map(({ path }) => path), "/conversations/channel/C123", "/conversations/group/mpdm-a.b-1", "/conversations/template/user", "/ops", "/ops/runs",
    "/no-such-view", "/settings/nowhere"];
  for (const path of deep) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.ok(isShell(await response.text()), `${path} serves the shell`);
  }
  // Signed out, a deep link goes to the sign-in page, not the shell.
  const signedOut = await fetch(`${base}/ops`, { redirect: "manual" });
  assert.equal(signedOut.status, 302);
  assert.equal(signedOut.headers.get("location"), "/login.html");
  // The API, the release route and the other routers never answer with the shell.
  for (const path of ["/api", "/api/", "/api/no-such-route", "/api/health", "/ui", "/ui/x", "/f", "/approve", "/resume/x", "/file-editor", "/conversation-settings", "/activity/x",
    "/internal/x", "/mcp/x"]) {
    const response = await get(path);
    assert.ok(!isShell(await response.text()), `${path} never gets the shell (${response.status})`);
  }

  const shell = await get("/ops");
  const csp = shell.headers.get("content-security-policy") || "";
  const block = JSON.parse(/<script type="application\/json" id="cg-ui-release">([^<]*)<\/script>/.exec(await shell.text())![1]);
  assert.deepEqual(block.adminPages.map((page: { view: string }) => page.view).filter((view: string) => !OWN_ADMIN_VIEWS.has(view)), ["ops"], "only the admitted page is offered");
  assert.equal(block.api, UI_API_VERSION, "the block names the page API version the admin answers carry");
  const scriptSrc = /script-src ([^;]*)/.exec(csp)![1].split(" ");
  assert.ok(scriptSrc.includes(`${base}/ui/${block.rev}/`), "the release path");
  assert.ok(scriptSrc.includes(`${base}/app.js`) && scriptSrc.includes(`${base}/admin-routes.js`) && scriptSrc.includes(`${base}/passkeys.js`), "exact admin modules");
  assert.ok(!scriptSrc.includes("'self'") && !scriptSrc.some((item) => item.endsWith("/f/") || item === `${base}/`), "no whole-origin source");

  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  const activeView = () => page.evaluate(() => globalThis.document.querySelector(".view.active")?.id ?? "");

  // Each legacy view opens from its own deep link.
  for (const { view, path } of views) {
    await page.goto(`${base}${path}`);
    await page.waitForFunction((id: string) => globalThis.document.getElementById(id)?.classList.contains("active"), `view-${view}`);
    assert.equal(new URL(page.url()).pathname, path, `${path} keeps its address`);
  }

  // An unknown view: the not-found state at the address that was asked for, not Overview.
  await page.goto(`${base}/no-such-view`);
  await page.waitForFunction(() => globalThis.document.getElementById("view-not-found")?.classList.contains("active"));
  assert.equal(new URL(page.url()).pathname, "/no-such-view");
  assert.equal(await page.title(), "Page not found — ChannelGate");
  assert.match(await page.textContent("#view-not-found"), /Page not found/);
  assert.equal(await page.locator(".nav-item.active").count(), 0);
  await page.click("#view-not-found a");
  await page.waitForFunction(() => globalThis.document.getElementById("view-dashboard")?.classList.contains("active"));
  assert.equal(new URL(page.url()).pathname, "/overview");

  // The release page: in the nav with its label, not the unadmitted one, and mounted by the kit.
  const item = page.locator('.nav-item[data-view="ops"]');
  assert.equal(await item.textContent(), "Operations");
  assert.equal(await item.getAttribute("href"), "/ops");
  assert.equal(await page.locator('.nav-item[data-view="voice-desk"]').count(), 0);
  await item.click();
  await page.waitForSelector("#view-ops #fixture-ops");
  assert.equal(await page.textContent("#fixture-ops"), "Operations on the admin surface");
  assert.equal(new URL(page.url()).pathname, "/ops");
  assert.equal(await activeView(), "view-ops");
  assert.equal(await page.title(), "Operations — ChannelGate");
  assert.equal(await page.evaluate(() => globalThis.getComputedStyle(globalThis.document.getElementById("fixture-ops")!).letterSpacing), "3px", "the page's stylesheet applies");
  // Its second path, by direct visit, and back through history.
  await page.goto(`${base}/ops/runs`);
  await page.waitForSelector("#view-ops #fixture-ops");
  assert.equal(await activeView(), "view-ops");
  await page.goBack();
  await page.waitForFunction(() => globalThis.document.getElementById("view-ops")?.classList.contains("active"));

  assert.deepEqual(await violations.violations(), [], "no CSP violation under the narrowed script-src");
  assert.deepEqual(violations.console, []);

  // A same-origin script outside the admin modules (a public file link) is refused by the browser.
  const refused = await page.evaluate(() => new Promise<string>((resolve) => {
    const document = globalThis.document;
    document.addEventListener("securitypolicyviolation", (event) => resolve(`${event.effectiveDirective} ${new URL(event.blockedURI).pathname}`), { once: true });
    const script = document.createElement("script");
    script.src = "/f/x.js";
    document.head.append(script);
  }));
  assert.equal(refused, "script-src-elem /f/x.js");
  assert.deepEqual(errors, []);

  // Behind a reverse proxy that rewrites the Host to its upstream address (nginx's default without
  // `proxy_set_header Host`), the Host names no origin the browser is on: the shell keeps 'self'
  // and the dashboard still runs.
  const upstream = new URL(base);
  const proxy = http.createServer((incoming, outgoing) => {
    const forwarded = http.request({ host: "127.0.0.1", port: upstream.port, path: incoming.url, method: incoming.method,
      headers: { ...incoming.headers, host: `127.0.0.1:${upstream.port}` } }, (answer) => { outgoing.writeHead(answer.statusCode!, answer.headers); answer.pipe(outgoing); });
    // Open streams (the active-runs stream) are cut when the servers close at the end.
    forwarded.on("error", () => outgoing.destroy());
    incoming.pipe(forwarded);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { proxy.closeAllConnections(); proxy.close(resolve); }));
  const proxied = `http://localhost:${(proxy.address() as AddressInfo).port}`;
  const viaProxy = await fetch(`${proxied}/overview`, { headers: { cookie } });
  assert.match(viaProxy.headers.get("content-security-policy") || "", /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'(;|$)/);
  const behindProxy = await context.newPage();
  behindProxy.setDefaultTimeout(15_000);
  const proxyViolations = await cspCollector(behindProxy);
  await behindProxy.goto(`${proxied}/ops`);
  await behindProxy.waitForSelector("#view-ops #fixture-ops");
  assert.deepEqual(await proxyViolations.violations(), [], "no CSP violation behind the Host-rewriting proxy");
  assert.deepEqual(proxyViolations.console, []);
});

// The same shell with the BUILT kit (public/ui/kit, no stand-in): app.js loads cg-ui/kit/modules.js
// and cg-ui/kit/page.js, creates the admin surface from the shell's release block and mounts a page
// declared with definePage, whose resource is a real admin answer carrying X-CG-UI / X-CG-API.
const KIT_OPS_JS = [
  'import { h } from "../kit/dom.js";',
  'import { definePage, resource } from "../kit/page.js";',
  'import { ownRelease } from "../kit/release.js";',
  "export default definePage({",
  '  id: "kit-ops",',
  '  data: { users: resource("/api/users", { validate: (value) => { if (!value || typeof value !== "object") throw new TypeError("not users"); return value; } }) },',
  "  initial: {},",
  '  view: (ctx) => h("h2", { attrs: { id: "kit-ops" }, dataset: { status: ctx.data.users.status, api: String(ownRelease()?.api ?? "") } },',
  '    "Operations on the " + ctx.surface.kind + " surface"),',
  "});",
  "",
].join("\n");
const KIT_OPS = { view: "kit-ops", label: "Kit operations", order: 92, paths: ["kit-ops"], requires: ["admin"], entry: "admin-pages/kit-ops.js", styles: [] };

test("the built kit mounts an admin release page on the admin surface, and an unchanged release shows no notice", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-shell-routing-fixture", apiKey: "" });
  await setUser("USHELLADMIN", { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("USHELLADMIN"));
  const source = overlaySource({ files: { "admin-pages/kit-ops.js": KIT_OPS_JS }, admin: [KIT_OPS] });
  const app = createWebApp({ uiSource: source });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });

  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  const answers: { api: string | null; ui: string | null }[] = [];
  page.on("response", (response: any) => {
    // The kit's own request names the release it runs (the legacy views fetch /api/users too).
    if (new URL(response.url()).pathname === "/api/users" && response.request().headers()["x-cg-ui-client"]) {
      answers.push({ api: response.headers()["x-cg-api"] ?? null, ui: response.headers()["x-cg-ui"] ?? null });
    }
  });

  await page.goto(`${base}/kit-ops`);
  await page.waitForSelector('#view-kit-ops #kit-ops[data-status="ready"]');
  assert.equal(await page.textContent("#kit-ops"), "Operations on the admin surface");
  assert.equal(await page.getAttribute("#kit-ops", "data-api"), String(UI_API_VERSION), "the surface runs the page API version the shell block names");
  // The kit-ops page reads /api/users, and so does the Settings page the shell reads its settings
  // through at boot: every such answer carries the same X-CG-API.
  assert.ok(answers.length >= 1, "the kit's admin answer was seen");
  for (const answer of answers) assert.equal(answer.api, String(UI_API_VERSION), "the kit's admin answer carries the same X-CG-API");
  assert.match(answers[0].ui ?? "", /^[0-9a-f]{64}$/);
  assert.equal(await page.locator("#cg-reload-notice").count(), 0, "an unchanged release shows no Reload notice");
  assert.deepEqual(await violations.violations(), [], "no CSP violation");
  assert.deepEqual(violations.console, []);
  assert.deepEqual(errors, []);
});
