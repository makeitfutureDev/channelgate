// The admin Settings page moved from the admin shell (public/app.js, public/index.html) to a page of
// the dashboard release (ui/admin-pages/settings.ts). The static checks that read the page's source
// follow it: settingsReleased() says whether this checkout's release serves the admin Settings page,
// and settingsPageSource() is the page's TypeScript (the entry module and its section modules).
import { existsSync, readdirSync, readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);

export function settingsReleased() {
  const release = JSON.parse(readFileSync(new URL("public/ui/release.json", root), "utf8"));
  return Boolean(release.admin?.pages?.some((page) => page.view === "settings"));
}

export function settingsPageSource() {
  const dir = new URL("ui/admin-pages/settings/", root);
  const parts = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".ts")).sort().map((name) => `ui/admin-pages/settings/${name}`) : [];
  return ["ui/admin-pages/settings.ts", ...parts]
    .filter((file) => existsSync(new URL(file, root)))
    .map((file) => readFileSync(new URL(file, root), "utf8"))
    .join("\n");
}
