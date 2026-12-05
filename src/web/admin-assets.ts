// The HTML, its CSP hash and every module URL must describe the same captured release. Every byte
// comes from the served anchor commit (./dashboard-release.ts), never from the working tree.
import { createHash } from "node:crypto";
import { KEEP_ANCHORS, readDashboardView, recentAdminSources, type AdminSource } from "./dashboard-release.ts";

export { adminAssetName } from "./dashboard-release.ts";

export function adminVersion(source: AdminSource) {
  const hash = createHash("sha256");
  for (const name of Object.keys(source).sort()) {
    hash.update(name);
    hash.update(source[name]);
  }
  return hash.digest("hex").slice(0, 12);
}

function buildAdminView(source: AdminSource) {
  const version = adminVersion(source);
  const imports = Object.fromEntries(Object.keys(source).sort().filter(name => name.endsWith(".js"))
    .map(name => ["/" + name, "/" + name + "?v=" + version]));
  const json = JSON.stringify({ imports }).replace(/</g, "\\u003c");
  const importMap = `<script type="importmap">${json}</script>`;
  const mapHash = `'sha256-${createHash("sha256").update(json).digest("base64")}'`;
  const shells = new Map<string, string>();
  return {
    source, version, importMap, mapHash,
    shell(file: string) {
      let html = shells.get(file);
      if (html === undefined) {
        html = source[file].replace("<!--ASSET_IMPORTMAP-->", () => importMap).replaceAll("{{ASSET_V}}", version);
        shells.set(file, html);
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

function policy(hashes: string[]) {
  return ["default-src 'self'", `script-src 'self'${hashes.length ? " " + hashes.join(" ") : ""}`,
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self'",
    "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'"].join("; ");
}

export function adminShellResponse(file: string) {
  const view = adminAssets().current();
  return { html: view.shell(file), csp: policy(file === "login.html" ? [] : [view.mapHash]) };
}
export function assetVersion() { return adminAssets().current().version; }
export function importMapFor() { return adminAssets().current().importMap; }
export function renderShell(file: string) { return adminAssets().current().shell(file); }
export function shellContentSecurityPolicy({ inlineScriptHashes }: { inlineScriptHashes?: string[] } = {}) {
  return policy(inlineScriptHashes ?? [adminAssets().current().mapHash]);
}
