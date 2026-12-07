// In-memory versioned dashboard releases for tests: the files below public/ui, with a release.json
// that lists every file's hash, as the build will generate it.
import { createHash } from "node:crypto";

export interface FixturePage {
  view: string;
  label?: string;
  order?: number;
  paths?: string[];
  requires?: string[];
  entry?: string;
  styles?: string[];
}

export const fixtureModules: Record<string, string> = {
  "kit/dom.js": 'export const el = (tag) => document.createElement(tag);\n',
  "activity/pages/x.js": 'import { el } from "../../kit/dom.js";\nexport const mount = (root) => root.append(el("div"));\n',
  "activity/x.css": ".x { color: inherit; }\n",
};

export function fixturePage(page: FixturePage) {
  return {
    view: page.view, label: page.label ?? page.view.toUpperCase(), order: page.order ?? 1, paths: page.paths ?? [page.view],
    requires: page.requires ?? [], entry: page.entry ?? "activity/pages/x.js", styles: page.styles ?? ["activity/x.css"],
  };
}

// Files of a release (paths below public/ui). `manifest` overrides fields of the generated one.
export function uiReleaseFiles({ files = fixtureModules, activity = [{ view: "x" }], admin = [], epoch = 0, manifest = {} }: {
  files?: Record<string, string | Uint8Array>;
  activity?: FixturePage[];
  admin?: FixturePage[];
  epoch?: number;
  manifest?: Record<string, unknown>;
} = {}): Record<string, string | Uint8Array> {
  const hashes = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")]));
  const release = { schema: 1, securityEpoch: epoch, activity: { pages: activity.map(fixturePage) }, admin: { pages: admin.map(fixturePage) },
    files: hashes, ...manifest };
  return { ...files, "release.json": JSON.stringify(release, null, 2) + "\n" };
}

export function asMap(files: Record<string, string | Uint8Array>) {
  return new Map(Object.entries(files).map(([name, bytes]) => [name, Buffer.from(bytes)]));
}
