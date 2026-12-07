// The HTML, its CSP hash and every module URL must describe the same captured release. Every byte
// comes from the served anchor commit (./dashboard-release.ts), never from the working tree.
//
// The admin shell also reaches the versioned dashboard release (./ui-assets.ts): its import map
// maps the bare prefix `cg-ui/` to `/ui/<rev>/` (a bare specifier, so the relative imports inside
// the release are never remapped), and a data block names the release and its admin pages. Only
// the import map, its CSP hash and that block depend on the release revision: the admin version
// (`?v=` stamps, health's adminView.revision) is the admin files' own, so a release that changes
// only public/ui leaves it unchanged.
import { createHash } from "node:crypto";
import { adminVersion, KEEP_ANCHORS, readDashboardView, recentAdminSources, type AdminSource } from "./dashboard-release.ts";
import { uiAssets, type UiPage, type UiRelease } from "./ui-assets.ts";
import { UI_API_VERSION } from "./ui-contract.ts";

export { adminAssetName, adminVersion } from "./dashboard-release.ts";

// The import-map prefix admin modules (public/*.js, ui/admin/*.ts) use for release modules.
export const ADMIN_UI_PREFIX = "cg-ui/";
const UI_RELEASE_MARKER = "<!--UI_RELEASE-->";

// What the shell tells app.js and the kit about the release: its revision and epoch, the page API
// version this server answers with (the X-CG-API of every authenticated admin answer, so a tab
// learns of a restart onto another version), and the admin pages it may mount and list.
export interface AdminUiRelease { rev: string | null; epoch: number; api: number; adminPages: UiPage[] }

function buildAdminView(source: AdminSource) {
  const version = adminVersion(source);
  const scripts = Object.keys(source).sort().filter(name => name.endsWith(".js"));
  const imports: Record<string, string> = Object.fromEntries(scripts.map(name => ["/" + name, "/" + name + "?v=" + version]));
  // One import map, hash and data block per release revision ("" for none) and admin page list,
  // all from the same release object.
  interface Generation { importMap: string; mapHash: string; block: string; shells: Map<string, string> }
  const generations = new Map<string, Generation>();
  function generation(release: UiRelease | null, adminPages: UiPage[]): Generation {
    const rev = release?.revision ?? "";
    const key = rev + "\0" + adminPages.map(page => page.view).join(",");
    let found = generations.get(key);
    if (!found) {
      const json = JSON.stringify({ imports: release ? { ...imports, [ADMIN_UI_PREFIX]: `/ui/${rev}/` } : imports }).replace(/</g, "\\u003c");
      const data: AdminUiRelease = { rev: rev || null, epoch: release?.epoch ?? 0, api: UI_API_VERSION, adminPages };
      found = {
        importMap: `<script type="importmap">${json}</script>`,
        mapHash: `'sha256-${createHash("sha256").update(json).digest("base64")}'`,
        // A data block is never executed, so it needs no CSP hash.
        block: `<script type="application/json" id="cg-ui-release">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>`,
        shells: new Map(),
      };
      generations.set(key, found);
      // The current release and those of recently served anchors.
      if (generations.size > KEEP_ANCHORS + 1) generations.delete(generations.keys().next().value!);
    }
    return found;
  }
  return {
    source, version, scripts,
    // The import map and its CSP hash for a release (null for a commit without one).
    importMap(release: UiRelease | null = null, adminPages: UiPage[] = []) { return generation(release, adminPages).importMap; },
    mapHash(release: UiRelease | null = null, adminPages: UiPage[] = []) { return generation(release, adminPages).mapHash; },
    shell(file: string, release: UiRelease | null = null, adminPages: UiPage[] = []) {
      const current = generation(release, adminPages);
      let html = current.shells.get(file);
      if (html === undefined) {
        html = source[file].replace("<!--ASSET_IMPORTMAP-->", () => current.importMap).replace(UI_RELEASE_MARKER, () => current.block)
          .replaceAll("{{ASSET_V}}", version);
        current.shells.set(file, html);
      }
      return html;
    },
  };
}

type AdminView = ReturnType<typeof buildAdminView>;

// The current view, plus those of the anchors served recently, so a tab opened before a release
// or a restart can still import its own version.
export function createAdminAssets(read: () => AdminSource = () => readDashboardView(view => view.admin()),
  previous: () => AdminSource[] = () => recentAdminSources()) {
  const views = new Map<string, AdminView>();
  const built = new WeakMap<AdminSource, AdminView>();
  function viewOf(source: AdminSource) {
    let view = built.get(source);
    if (!view) {
      view = views.get(adminVersion(source)) ?? buildAdminView(source);
      built.set(source, view);
    }
    return view;
  }
  function remember(view: AdminView) {
    views.delete(view.version);
    views.set(view.version, view);
    if (views.size > KEEP_ANCHORS + 1) views.delete(views.keys().next().value!);
    return view;
  }
  function current() { return remember(viewOf(read())); }
  function retained(version: string) {
    if (views.has(version)) return views.get(version);
    current();
    if (views.has(version)) return views.get(version);
    for (const source of previous()) {
      const view = viewOf(source);
      if (view.version === version) return remember(view);
    }
    return undefined;
  }
  return {
    current,
    asset(name: string, version?: string): string | undefined {
      const view = version ? retained(version) : current();
      if (!view || !Object.hasOwn(view.source, name)) return undefined;
      return view.source[name];
    },
  };
}

let store: ReturnType<typeof createAdminAssets> | undefined;
export function adminAssets() {
  return (store ??= createAdminAssets());
}

// The release the served anchor carries, or null when it has none or it is refused (the admin
// shell then simply has no `cg-ui/` prefix).
function servedRelease(): UiRelease | null {
  try { return uiAssets().current(); } catch { return null; }
}

function policy(hashes: string[], sources: string[] = ["'self'"]) {
  return ["default-src 'self'", `script-src ${[...sources, ...hashes].join(" ")}`,
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self'",
    "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'"].join("; ");
}

// The page origin a narrowed admin script-src names: `scheme://host[:port]`, or null for anything
// that is not plainly one (the caller passes it only after its Host/Origin guard accepted it).
const ORIGIN = /^https?:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/;
export function shellOrigin(value: unknown): string | null {
  const origin = typeof value === "string" ? value.toLowerCase() : "";
  return ORIGIN.test(origin) ? origin : null;
}

// The admin shell's script sources for one origin: the served release's path, one exact URL per
// admin module of the served view (CSP ignores the `?v=` query when it matches), the sign-in
// passkey helper and the Automations board module the server builds. A same-origin script outside
// these, a public `/f/` file say, is refused by the browser. Without a usable origin the shell
// keeps 'self'.
function scriptSources(view: AdminView, release: UiRelease | null, origin: string | null) {
  if (!origin) return ["'self'"];
  const names = new Set([...view.scripts, "passkeys.js", "automation-board.js"]);
  return [...(release ? [`${origin}/ui/${release.revision}/`] : []), ...[...names].map(name => `${origin}/${name}`)];
}

// The shell of `file` with the given release (by default the served anchor's), the admin pages
// this session may see and, for the admin shell, the page origin its script-src is narrowed to.
export function adminShellResponse(file: string, { release = servedRelease(), adminPages = [], origin = null }:
  { release?: UiRelease | null; adminPages?: UiPage[]; origin?: string | null } = {}) {
  const view = adminAssets().current();
  if (file === "login.html") return { html: view.shell(file, release, adminPages), csp: policy([]) };
  return { html: view.shell(file, release, adminPages), csp: policy([view.mapHash(release, adminPages)], scriptSources(view, release, shellOrigin(origin))) };
}
export function assetVersion() { return adminAssets().current().version; }
export function importMapFor() { return adminAssets().current().importMap(servedRelease()); }
export function renderShell(file: string) { return adminAssets().current().shell(file, servedRelease()); }
export function shellContentSecurityPolicy({ inlineScriptHashes }: { inlineScriptHashes?: string[] } = {}) {
  return policy(inlineScriptHashes ?? [adminAssets().current().mapHash(servedRelease())]);
}
