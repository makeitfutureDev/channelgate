// The paths that make up the versioned dashboard release (public/ui, served at /ui/<rev>/ by
// ./ui-assets.ts) and the sources it is built from, plus the release revision. Node built-ins only,
// on purpose: src/gateway/dashboard-diff.ts imports this, and scripts/update-runner.mjs must load
// with no node_modules at all.
import { createHash } from "node:crypto";

const AREA = "(?:kit|views|activity|admin-pages|contracts)";
const MODULE = `${AREA}(?:/[a-z0-9][a-z0-9-]*)+`;

// The committed release folder, and its manifest (below that folder).
export const UI_RELEASE_DIR = "public/ui";
export const UI_MANIFEST = "release.json";

// A file of a release as served at /ui/<rev>/<path>: a browser module, a stylesheet or the manifest.
export const UI_SERVED_PATH = new RegExp(`^(?:${MODULE}\\.(?:js|css)|release\\.json)$`);

// A typed source and the browser module compiled from it, ui/<m>.ts and public/ui/<m>.js.
const SOURCE = new RegExp(`^ui/(${MODULE})\\.ts$`);
const OUTPUT = new RegExp(`^public/ui/(${MODULE})\\.js$`);
// The other half of a source pair, or null when `file` is neither half.
export function uiModulePair(file: string): string | null {
  const source = SOURCE.exec(file);
  if (source) return `public/ui/${source[1]}.js`;
  const output = OUTPUT.exec(file);
  return output ? `ui/${output[1]}.ts` : null;
}

// Release files committed as written: stylesheets, page declarations, the security epoch and the
// generated manifest.
export const UI_DATA_FILE = new RegExp(`^(?:public/ui/${MODULE}\\.css|ui/${MODULE}\\.page\\.json|ui/security\\.json|public/ui/release\\.json)$`);
// The data files a release may delete; the manifest and the epoch always stay.
export const UI_DELETABLE_FILE = new RegExp(`^(?:public/ui/${MODULE}\\.css|ui/${MODULE}\\.page\\.json)$`);

// Tests a dashboard-only release may add or change beside its pages (the daemon never imports
// them; the updater runs the whole suite), and the fixtures they read.
export const UI_TEST_FILE = /^test\/(?:ui-[a-z0-9-]+\.test\.ts|[a-z0-9-]+-browser\.test\.(?:js|ts))$/;
export const UI_TEST_FIXTURE = /^test\/fixtures\/ui\/(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*$/;

// A release's revision: sha256 over its files' paths and bytes, in path order. The store computes
// it from verified Git objects, the updater again from the bytes the daemon serves.
export function uiRevision(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash("sha256");
  for (const name of [...files.keys()].sort()) {
    const bytes = files.get(name)!;
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return hash.digest("hex");
}
