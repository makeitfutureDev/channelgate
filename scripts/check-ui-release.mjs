#!/usr/bin/env node
// `npm run check:ui-release` (also run by `npm run check:static`): validate the versioned dashboard
// release committed under public/ui with the validator the store and the updater use
// (buildUiRelease in src/web/ui-assets.ts: the manifest, every entry, style and file hash, reserved
// names, ROUTED_VIEWS, the size cap, module specifiers), then parse every module with
// `node --check`. A checkout with no public/ui has no release, which is not a failure.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildUiRelease } from "../src/web/ui-assets.ts";
import { UI_RELEASE_DIR, UI_SERVED_PATH } from "../src/web/ui-release-paths.ts";

/** The check against the tree at `root`: `{ code, out, err }`. */
export function checkUiRelease(root) {
  const dir = path.join(root, UI_RELEASE_DIR);
  if (!existsSync(dir)) return { code: 0, out: ["UI release check: no public/ui, so this checkout has no release."], err: [] };
  const err = [];
  const files = new Map();
  const visit = (rel) => {
    for (const item of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) visit(name);
      else if (!item.isFile()) err.push(`${UI_RELEASE_DIR}/${name}: not a regular file`);
      else if (!UI_SERVED_PATH.test(name)) err.push(`${UI_RELEASE_DIR}/${name}: not a release path, so the server would never serve it`);
      else files.set(name, readFileSync(path.join(dir, name)));
    }
  };
  visit("");
  let release = null;
  try {
    release = buildUiRelease(files);
  } catch (error) {
    err.push(`${UI_RELEASE_DIR}: the release is refused: ${error.message}`);
  }
  for (const name of [...files.keys()].sort()) {
    if (!name.endsWith(".js")) continue;
    const syntax = spawnSync(process.execPath, ["--check", path.join(dir, name)], { cwd: root, encoding: "utf8" });
    if (syntax.status !== 0) err.push(`${UI_RELEASE_DIR}/${name}: ${String(syntax.stderr || syntax.stdout).trim()}`);
  }
  if (err.length || !release) return { code: 1, out: [], err };
  const { activity, admin } = release.manifest;
  return {
    code: 0,
    out: [`UI release check passed: revision ${release.revision.slice(0, 12)}, ${activity.pages.length} Activity and ${admin.pages.length} admin page(s), ${release.files.size} file(s), security epoch ${release.epoch}.`],
    err: [],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const result = checkUiRelease(root);
  if (result.err.length) console.error(result.err.join("\n"));
  if (result.out.length) console.log(result.out.join("\n"));
  process.exit(result.code);
}
