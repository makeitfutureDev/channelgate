// Generated from ui/kit/modules.ts by npm run build:ui.
var __rewriteRelativeImportExtension = (this && this.__rewriteRelativeImportExtension) || function (path, preserveJsx) {
    if (typeof path === "string" && /^\.\.?\//.test(path)) {
        return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function (m, tsx, d, ext, cm) {
            return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : (d + ext + "." + cm.toLowerCase() + "js");
        });
    }
    return path;
};
// Lazy modules and the release's own manifest.
//
// loadModule(entry) imports a module of the release this tab runs, named as the manifest names it
// (`activity/pages/x.js`, or `cg-ui/activity/pages/x.js` from the admin shell's import map). It is
// the one computed import() a release may contain: the name must be a module path the release's
// release.json lists, and it is imported relative to this file, so it can only ever resolve below
// `/ui/<revision>/` (which is also all the page's policy admits). When the import fails (a revision
// the server no longer keeps after a restart, a network error), the page shows the Reload notice
// and the promise rejects, so the caller can show its own error state.
import { showReloadNotice } from "./release.js";
const MODULE_PATH = /^(?:kit|views|activity|admin-pages|contracts)(?:\/[a-z0-9][a-z0-9-]*)+\.js$/;
const STYLE_PATH = /^(?:kit|views|activity|admin-pages|contracts)(?:\/[a-z0-9][a-z0-9-]*)+\.css$/;
const ADMIN_PREFIX = "cg-ui/";
const LOAD_FAILED = "Part of this page could not be loaded. Reload to get the current version of the dashboard.";
// The URL of the release this module was loaded from: `<origin>/ui/<revision>/`.
export function releaseBase() {
    const url = import.meta.url;
    const at = url.lastIndexOf("/kit/");
    if (at < 0)
        throw new Error("The dashboard kit is not loaded from a release");
    return url.slice(0, at + 1);
}
let manifest = null;
// This release's release.json (immutable for its revision, so read once).
export function releaseManifest() {
    manifest ??= (async () => {
        const response = await fetch(`${releaseBase()}release.json`, { credentials: "same-origin", redirect: "error" });
        if (!response.ok)
            throw new Error(`The release manifest could not be read (${response.status})`);
        const data = await response.json();
        const files = data && typeof data === "object" ? data.files : undefined;
        if (!files || typeof files !== "object" || Array.isArray(files))
            throw new Error("The release manifest has no file list");
        return { files: files };
    })();
    manifest.catch(() => { manifest = null; });
    return manifest;
}
// Whether `path` is a file of this release of the given kind.
export async function isReleaseFile(path, kind) {
    if (!(kind === "module" ? MODULE_PATH : STYLE_PATH).test(path))
        return false;
    const { files } = await releaseManifest();
    return Object.hasOwn(files, path);
}
export async function loadModule(spec) {
    const entry = typeof spec === "string" && spec.startsWith(ADMIN_PREFIX) ? spec.slice(ADMIN_PREFIX.length) : spec;
    try {
        if (!(await isReleaseFile(entry, "module")))
            throw new TypeError(`${JSON.stringify(spec)} is not a module of this release`);
        return await import(__rewriteRelativeImportExtension("../" + entry, true));
    }
    catch (error) {
        showReloadNotice(LOAD_FAILED);
        throw error;
    }
}
