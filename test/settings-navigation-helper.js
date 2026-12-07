import { readFileSync } from "node:fs";
import path from "node:path";
import { serveUiRelease } from "../src/web/ui-assets.ts";
import { UI_API_VERSION } from "../src/web/ui-contract.ts";
import { releaseStore } from "./ui-browser-fixture.ts";

// The admin shell as the daemon serves it, for the browser tests that run the admin UI over a
// static copy of public/: index.html carrying the dashboard release's import map and data block,
// and /ui serving that release (the working tree's public/ui). Only the named admin pages are
// listed, so every other view stays the admin shell's own, as it is in these tests today. Returns
// the route handler that answers with the shell.
export function adminShell(app, publicDir, { pages = ["settings"] } = {}) {
  const ui = releaseStore();
  app.use("/ui", serveUiRelease(ui));
  const release = ui.current();
  const adminPages = release.manifest.admin.pages.filter((page) => pages.includes(page.view));
  const map = JSON.stringify({ imports: { "cg-ui/": `/ui/${release.revision}/` } }).replace(/</g, "\\u003c");
  const data = JSON.stringify({ rev: release.revision, epoch: release.epoch, api: UI_API_VERSION, adminPages }).replace(/</g, "\\u003c");
  const html = readFileSync(path.join(publicDir, "index.html"), "utf8")
    .replace("<!--ASSET_IMPORTMAP-->", () => `<script type="importmap">${map}</script>`)
    .replace("<!--UI_RELEASE-->", () => `<script type="application/json" id="cg-ui-release">${data}</script>`);
  return (_req, res) => res.type("html").send(html);
}

// Reach a setting through the same category and disclosure controls as an operator.
// Other feature tests use this when the field they exercise lives in a collapsed card.
export async function openSetting(page, target) {
  const field = typeof target === "string" ? page.locator(target) : target;
  await field.waitFor({ state: "attached" });
  const section = await field.evaluate((el) => el.closest(".setsec").dataset.sec);
  const category = page.locator("#settings-category");
  if (await category.isVisible()) {
    await category.selectOption(section);
  } else {
    await page.locator(`#settings-nav [data-sec="${section}"]`).click();
  }
  const disclosures = field.locator("xpath=ancestor-or-self::details");
  for (const details of await disclosures.all()) {
    if (!(await details.evaluate((el) => el.open))) {
      await details.locator(":scope > summary").click();
    }
  }
}
