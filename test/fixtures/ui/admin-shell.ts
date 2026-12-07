// The admin dashboard's shell as the real web app serves it (src/web/app.js sendAdminShell), for the
// focused admin tests that mount the admin API router on their own express app rather than the
// whole web app: the shell's import map and release block name the working tree's dashboard
// release, and that release's /ui route is mounted beside it. A view that is a page of the release
// (the Conversations list, say) is then mounted as it is in production; a raw copy of
// public/index.html names no release, so such a view could not be shown.
import type { Express, Request, Response } from "express";
import { adminShellResponse } from "../../../src/web/admin-assets.ts";
import { serveUiRelease } from "../../../src/web/ui-assets.ts";
import { releaseStore } from "../../ui-browser-fixture.ts";

// Mount the release route on `app` and answer each of `paths` (express route paths) with the shell.
// Mount it before express.static, which would otherwise answer "/" with the raw index.html.
export function serveAdminShell(app: Express, paths: string | string[]): void {
  const ui = releaseStore();
  app.use("/ui", serveUiRelease(ui));
  app.get(paths, (req: Request, res: Response) => {
    const release = ui.current();
    const { csp, html } = adminShellResponse("index.html", {
      release, adminPages: release?.manifest.admin.pages ?? [], origin: `${req.protocol}://${req.get("host")}`,
    });
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Content-Security-Policy", csp);
    res.type("html").send(html);
  });
}
