// Lazy modules and the release's own manifest.
//
// loadModule(entry) imports a module of the release this tab runs, named as the manifest names it
// (`activity/pages/x.js`, or `cg-ui/activity/pages/x.js` from the admin shell's import map). It is
// the one computed import() a release may contain: the name must be a module path the release's
// release.json lists, and it is imported relative to this file, so it can only ever resolve below
// `/ui/<revision>/` (which is also all the page's policy admits). When the import fails (a revision
// the server no longer keeps after a restart, a network error), the page shows the Reload notice
// and the promise rejects, so the caller can show its own error state.
// The caller may ask again (the admin shell does on the next visit of the view): that attempt
// fetches the module again instead of meeting the failure the browser kept.
import { showReloadNotice } from "./release.ts";

const MODULE_PATH = /^(?:kit|views|activity|admin-pages|contracts)(?:\/[a-z0-9][a-z0-9-]*)+\.js$/;
const STYLE_PATH = /^(?:kit|views|activity|admin-pages|contracts)(?:\/[a-z0-9][a-z0-9-]*)+\.css$/;
const ADMIN_PREFIX = "cg-ui/";
const LOAD_FAILED = "Part of this page could not be loaded. Reload to get the current version of the dashboard.";

export interface ReleaseManifest { files: Readonly<Record<string, string>> }

// The URL of the release this module was loaded from: `<origin>/ui/<revision>/`.
export function releaseBase(): string {
  const url = import.meta.url;
  const at = url.lastIndexOf("/kit/");
  if (at < 0) throw new Error("The dashboard kit is not loaded from a release");
  return url.slice(0, at + 1);
}

let manifest: Promise<ReleaseManifest> | null = null;

// This release's release.json (immutable for its revision, so read once).
export function releaseManifest(): Promise<ReleaseManifest> {
  manifest ??= (async () => {
    const response = await fetch(`${releaseBase()}release.json`, { credentials: "same-origin", redirect: "error" });
    if (!response.ok) throw new Error(`The release manifest could not be read (${response.status})`);
    const data: unknown = await response.json();
    const files = data && typeof data === "object" ? (data as Record<string, unknown>).files : undefined;
    if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("The release manifest has no file list");
    return { files: files as Record<string, string> };
  })();
  manifest.catch(() => { manifest = null; });
  return manifest;
}

// Whether `path` is a file of this release of the given kind.
export async function isReleaseFile(path: string, kind: "module" | "style"): Promise<boolean> {
  if (!(kind === "module" ? MODULE_PATH : STYLE_PATH).test(path)) return false;
  const { files } = await releaseManifest();
  return Object.hasOwn(files, path);
}

// How often each module's import has failed in this tab. A browser remembers a module whose fetch
// failed by its address for as long as the page lives, so asking for the same address again fails
// at once without a request, even when the file can be read by then. A later attempt therefore
// asks under an address of its own: the same release file (the server reads the path only), the
// query naming the attempt and nothing else.
const failedImports = new Map<string, number>();

export async function loadModule<T = Record<string, unknown>>(spec: string): Promise<T> {
  const entry = typeof spec === "string" && spec.startsWith(ADMIN_PREFIX) ? spec.slice(ADMIN_PREFIX.length) : spec;
  try {
    if (!(await isReleaseFile(entry, "module"))) throw new TypeError(`${JSON.stringify(spec)} is not a module of this release`);
  } catch (error) {
    showReloadNotice(LOAD_FAILED);
    throw error;
  }
  const failed = failedImports.get(entry) ?? 0;
  try {
    return await import("../" + entry + (failed ? `?retry=${failed}` : "")) as T;
  } catch (error) {
    failedImports.set(entry, failed + 1);
    showReloadNotice(LOAD_FAILED);
    throw error;
  }
}
