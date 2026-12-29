import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

for (const harness of ["claude", "codex"]) {
  test(`Settings refreshes the ${harness} sign-in row after a rename during its first load`, {
    skip: !process.env.CG_BROWSER_MODULE, timeout: 15_000,
  }, async t => {
    const { chromium } = await import(process.env.CG_BROWSER_MODULE!);
    const browser = await chromium.launch({ executablePath: process.env.CG_BROWSER_EXECUTABLE });
    t.after(() => browser.close());
    const page = await browser.newPage();
    // Load the shipped modules from disk. All requests, including the document, stop here.
    await page.route("**/*", async (route: any) => {
      const file = new URL(route.request().url()).pathname;
      if (file === "/") return route.fulfill({ contentType: "text/html", body: "<main></main>" });
      const body = await readFile(new URL(`../public${file}`, import.meta.url));
      await route.fulfill({ contentType: "text/javascript", body });
    });
    await page.goto("https://dashboard.test/");
    for (const [before, input, after] of [
      ["Default sign-in", "Company plan", "Company plan"],
      ["Company plan", "", "Default sign-in"],
    ]) {
      const label = await page.evaluate(async ({ harness, before, input }: Record<string, string>) => {
        const { document } = globalThis;
        const settingsModule = "/ui/admin-pages/settings.js", licensesModule = "/admin-licenses.js";
        const { mountAdmin } = await import(settingsModule);
        const { mountLicensesManager } = await import(licensesModule);
        function deferred() {
          let resolve!: () => void;
          const promise = new Promise<void>(done => { resolve = done; });
          return { promise, resolve };
        }
        const heldHealth = deferred();
        const painted = deferred();
        const saved = deferred();
        let stored = before;
        let manifests: unknown[] = [];
        const rows = document.createElement("section");
        const manager = mountLicensesManager({
          root: rows,
          state: () => ({ manifests }),
          api: async (_path: string, request?: { body: string }) => {
            if (!request) return {};
            stored = JSON.parse(request.body).label || "Default sign-in";
            return { license: { label: stored } };
          },
          reload: async () => {
            const refreshed = settings.reload();
            heldHealth.resolve();
            await refreshed;
            saved.resolve();
          },
        });
        const box = document.querySelector("main")!;
        box.after(rows);
        const settings = mountAdmin(box, {
          api: { async get(path: string) {
            if (path === "/api/health") return heldHealth.promise;
            if (path === "/api/settings") return {
              engines: [{ id: harness, harness, defaultLicense: true, licenseLabel: stored }],
            };
            return {};
          } },
        }, {
          paint(data: { engines: unknown[] }) {
            manifests = data.engines;
            manager.paint();
            painted.resolve();
          },
          loaded: () => manager.load(),
        });
        const mounted = settings.reload();
        await painted.promise;
        rows.querySelector<HTMLButtonElement>(".lic-rename-open")!.click();
        rows.querySelector<HTMLInputElement>(".lic-rename input")!.value = input;
        rows.querySelector<HTMLButtonElement>(".lic-save")!.click();
        await Promise.all([mounted, saved.promise]);
        const label = rows.querySelector(".lic-name")!.textContent;
        settings.unmount();
        rows.remove();
        return label;
      }, { harness, before, input });
      assert.equal(label, after);
    }
  });
}
