import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { saveSettings } = await import("../src/config/settings.js");
const { setUser } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");

// Real shell, styles, fonts and token renderer; all identities and tokens are disposable.
test("API documentation contains wide tables and examples without moving the page heading", { skip: !process.env.CG_BROWSER_MODULE, timeout: 45_000 }, async (t) => {
  saveSettings({ publicUrl: "https://gateway.example.test", adminPassword: "disposable-api-layout-fixture", apiKey: "" });
  await setUser("UAPILAYOUT", { name: "Fixture administrator", isAdmin: true });
  let cookie;
  createAdminSession({ headers: {} }, { setHeader: (_name, value) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("UAPILAYOUT"));
  const server = await new Promise((resolve) => { const s = createWebApp().listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  await page.route("**/api/api-tokens", (route) => route.fulfill({ json: { tokens: Array.from({ length: 58 }, (_, id) => ({
    id, prefix: "cg_ch", last4: "1234", name: "Layout fixture", channelName: "fixture-channel",
    createdBy: "U_FIXTURE_OWNER", createdAt: "2026-12-01T10:20:00Z", lastUsedAt: "2026-12-04T10:20:00Z", revoked: id !== 0,
  })) } }));
  await page.goto(`${base}/api-docs`);
  await page.locator("#apitok-rows tr").nth(57).waitFor();
  await page.evaluate(() => globalThis.document.fonts.ready);

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const measured = await page.evaluate(() => {
      const doc = globalThis.document, view = doc.querySelector("#view-api"), heading = view.querySelector("h2");
      view.scrollTop = 0;
      view.scrollLeft = 0;
      const headingX = heading.getBoundingClientRect().x;
      view.scrollLeft = view.scrollWidth;
      const result = {
        documentFits: doc.documentElement.scrollWidth <= globalThis.innerWidth,
        viewWidth: view.clientWidth, viewScrollWidth: view.scrollWidth, pageScroll: view.scrollLeft,
        headingStayed: heading.getBoundingClientRect().x === headingX,
        tables: [...view.querySelectorAll("table")].map((table) => {
          const wrap = table.parentElement, card = table.closest(".setcard");
          const box = wrap.getBoundingClientRect(), cardBox = card.getBoundingClientRect();
          wrap.scrollLeft = wrap.scrollWidth;
          const lastCell = table.rows[0].cells[table.rows[0].cells.length - 1].getBoundingClientRect();
          const measuredTable = {
            contained: box.left >= cardBox.left && box.right <= cardBox.right,
            scrollsInternally: globalThis.getComputedStyle(wrap).overflowX === "auto",
            scrollRange: wrap.scrollWidth - wrap.clientWidth,
            lastColumnReachable: lastCell.right <= box.right + 1 && lastCell.right > box.left,
          };
          wrap.scrollLeft = 0;
          return measuredTable;
        }),
        examples: [...view.querySelectorAll("pre")].map((pre) => {
          pre.scrollLeft = pre.scrollWidth;
          const scrollable = globalThis.getComputedStyle(pre).overflowX === "auto" && pre.scrollLeft > 0;
          pre.scrollLeft = 0;
          return { scrollable, wide: pre.scrollWidth > pre.clientWidth };
        }),
      };
      view.scrollLeft = 0;
      return result;
    });
    t.diagnostic(`${width}px: ${JSON.stringify(measured)}`);
    assert.equal(measured.documentFits, true);
    assert.equal(measured.viewScrollWidth, measured.viewWidth, `${width}px: view must not overflow`);
    assert.equal(measured.pageScroll, 0);
    assert.equal(measured.headingStayed, true);
    assert.ok(measured.tables.length > 1, "exercise the reference tables as well as tokens");
    for (const table of measured.tables) {
      assert.equal(table.contained, true);
      assert.equal(table.scrollsInternally, true);
      assert.equal(table.lastColumnReachable, true);
      if (width === 1440) assert.equal(table.scrollRange, 0, "desktop tables still fit without scrolling");
    }
    if (width === 390) {
      assert.ok(measured.tables.some((table) => table.scrollRange > 0));
      assert.ok(measured.examples.some((example) => example.wide && example.scrollable), "wide code examples still scroll internally");
    }
  }
  const desktopUnchanged = await page.evaluate(() => {
    const doc = globalThis.document;
    const nodes = [...doc.querySelectorAll("#view-api .setcard, #view-api table, #view-api pre")];
    const before = nodes.map((node) => node.getBoundingClientRect().toJSON());
    for (const wrap of doc.querySelectorAll("#view-api .apidoc-table-scroll")) wrap.replaceWith(...wrap.childNodes);
    return nodes.every((node, index) => {
      const after = node.getBoundingClientRect();
      return ["x", "y", "width", "height"].every((key) => Math.abs(after[key] - before[index][key]) < 1);
    });
  });
  assert.equal(desktopUnchanged, true, "scroll containers preserve desktop card, table and example geometry");
  assert.deepEqual(errors, []);
});
