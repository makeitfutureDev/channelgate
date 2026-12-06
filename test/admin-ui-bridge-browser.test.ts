// The admin dashboard's bridge to the versioned release (src/web/admin-assets.ts) in a real
// Chromium: its import map maps `cg-ui/` to the served release, the map's CSP hash matches, and a
// release that changes only public/ui moves the map to the new revision while the admin version
// (the `?v=` stamps, health's adminView.revision) stays put.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
const { UI_API_VERSION } = await import("../src/web/ui-contract.ts");
const { cspCollector, harnessOverlay, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const OWN_ADMIN_VIEWS: string[] = (JSON.parse(readFileSync(new URL("../public/ui/release.json", import.meta.url), "utf8")).admin?.pages ?? []).map((page: { view: string }) => page.view);
const adminPage = (view: string, requires: string[]) => ({ view, label: view, order: 1, paths: [view], requires, entry: "activity/pages/harness.js", styles: [] });

test("cg-ui/ resolves to the served release, and a ui-only release moves only the map", { skip: !process.env.CG_BROWSER_MODULE, timeout: 60_000 }, async (t) => {
  saveSettings({ publicUrl: "", adminPassword: "disposable-ui-bridge-fixture", apiKey: "" });
  await setUser("UBRIDGEADMIN", { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("UBRIDGEADMIN"));
  const overlay = (css: string) => harnessOverlay({ files: { "activity/harness.css": css }, admin: [adminPage("ops", ["admin"]), adminPage("voice", ["voiceCalls", "emailAccounts"])] });
  const source = overlaySource(overlay("#cg-app{}\n"));
  const app = createWebApp({ uiSource: source });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  // The shell's script-src names its origin when the Host is the configured public address's.
  saveSettings({ publicUrl: base });
  const health = async () => (await (await fetch(`${base}/api/health`, { headers: { cookie } })).json()) as { adminView: { revision: string }; uiView: { revision: string } };
  // The shell's import map, its CSP and its release block, as served.
  const shell = async () => {
    const response = await fetch(`${base}/`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const html = await response.text(), csp = response.headers.get("content-security-policy") || "";
    const map = /<script type="importmap">([^<]*)<\/script>/.exec(html)![1];
    const block = JSON.parse(/<script type="application\/json" id="cg-ui-release">([^<]*)<\/script>/.exec(html)![1]);
    return { html, csp, map, imports: JSON.parse(map).imports as Record<string, string>, block };
  };

  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  // Imports `cg-ui/kit/dom.js` as an admin module would, and names the URL it was loaded from.
  const resolved = () => page.evaluate(async () => {
    const specifier = "cg-ui/kit/dom.js";
    const module = await import(specifier);
    const entries = globalThis.performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => name.endsWith("/kit/dom.js"));
    return { exported: typeof module.el, url: new URL(entries.at(-1)!).pathname };
  });

  let before: Awaited<ReturnType<typeof health>> | undefined;
  for (const step of ["first", "ui-only"]) {
    if (step === "ui-only") source.set(overlay("#cg-app{outline:1px solid red}\n"));
    const facts = await health(), served = await shell();
    const rev = facts.uiView.revision;
    assert.match(rev, /^[0-9a-f]{64}$/);
    assert.equal(served.imports["cg-ui/"], `/ui/${rev}/`, `${step}: the map names the served release`);
    const hash = `'sha256-${createHash("sha256").update(served.map).digest("base64")}'`;
    assert.ok(served.csp.includes(hash), `${step}: the CSP admits exactly this map`);
    assert.ok(served.csp.includes(`script-src ${base}/ui/${rev}/ `), `${step}: and the served release's path`);
    // The working tree's own admin pages come first (they are tested on their own); then, of the
    // overlay's two, only the admitted one.
    const { adminPages, ...blockFacts } = served.block;
    assert.deepEqual(adminPages.map((page: { view: string }) => page.view).slice(0, OWN_ADMIN_VIEWS.length), OWN_ADMIN_VIEWS, `${step}: the working tree's admin pages`);
    assert.deepEqual({ ...blockFacts, adminPages: adminPages.slice(OWN_ADMIN_VIEWS.length) }, { rev, epoch: 0, api: UI_API_VERSION, adminPages: [adminPage("ops", ["admin"])] }, `${step}: the release block names the page API version and lists the admitted admin pages`);
    for (const [name, url] of Object.entries(served.imports)) if (name !== "cg-ui/") assert.match(url, new RegExp(`\\?v=${facts.adminView.revision}$`), `${step}: ${name} keeps the admin version`);
    await page.goto(`${base}/`);
    assert.deepEqual(await resolved(), { exported: "function", url: `/ui/${rev}/kit/dom.js` }, `${step}: the bare prefix resolves to the current revision`);
    assert.deepEqual(await csp.violations(), [], step);
    assert.deepEqual(csp.console, [], step);
    if (step === "first") before = facts;
    else {
      assert.equal(facts.adminView.revision, before!.adminView.revision, "a ui-only release leaves the admin version unchanged");
      assert.notEqual(rev, before!.uiView.revision, "while the map points at the new revision");
    }
  }
  assert.deepEqual(errors, []);
});
