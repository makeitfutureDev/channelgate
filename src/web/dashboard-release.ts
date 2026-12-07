// Which commit the dashboards are served from. Every served dashboard byte (the admin shell, its
// modules and styles, the Activity layout, the Calls view and the versioned release under
// public/ui) is read from verified Git objects of an ANCHOR commit (./git-objects.ts), never from
// the working tree: in a channel whose work folder is this checkout, the channel's containers can
// write that tree.
//
// The anchor is the commit this process booted from (runningRevision), or a commit the
// dashboard-only updater pinned for this process. A pin is accepted only when it is a
// dashboard-only change of the boot commit (src/gateway/dashboard-diff.ts) and every surface reads
// back verified, so the served UI always runs against its own commit's server. Otherwise the boot
// commit is served and health says why the pin was refused.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gatewayRoot } from "../config/runtime-root.ts";
import { activityLayoutFile, activityThemeFile, callsFiles, dashboardChanges } from "../gateway/dashboard-diff.ts";
import { runningRevision } from "../gateway/updater.js";
import { readAnchoredTree } from "./git-objects.ts";
import { UI_RELEASE_DIR, UI_SERVED_PATH, uiRevision } from "./ui-release-paths.ts";

export { callsFiles };
export interface CallsSource { html: string; css: string; ts: string }
export type AdminSource = Record<string, string>;

// The admin dashboard is the top level of public/. Sign-in stays on the restart path: whichever
// anchor is served, these come from the boot commit.
export const adminAssetName = /^[a-z][a-z0-9-]*\.(?:js|css|html)$/;
export const signInAssets: readonly string[] = ["login.html", "login.js", "passkeys.js"];

// The version an admin page stamps on its module URLs: every served admin file, names and bytes.
export function adminVersion(admin: AdminSource) {
  const hash = createHash("sha256");
  for (const name of Object.keys(admin).sort()) {
    hash.update(name);
    hash.update(admin[name]);
  }
  return hash.digest("hex").slice(0, 12);
}

// A replacement process always serves its own boot commit; a pin names the process it is for.
export const callsReleaseSession = randomUUID();
const selector = (root: string) => path.join(root, "activity-calls-release.json");
const anchorsFile = (root: string) => path.join(root, "dashboard-anchors.json");
// Open tabs keep importing their own version across releases and a restart.
export const KEEP_ANCHORS = 4;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UNVERIFIABLE = "This gateway's checkout cannot be verified, so its dashboards are not served.";

// Where anchors are read: the daemon's own checkout and boot commit. Tests point it elsewhere.
export interface DashboardSource { repo: string; boot: string }
let source: DashboardSource = { repo: fileURLToPath(new URL("../../", import.meta.url)), boot: runningRevision };

// One anchor's surfaces, each read and verified on first use and then kept: a commit never changes.
export interface DashboardView {
  readonly anchor: string;
  calls(): CallsSource;
  admin(): AdminSource;
  activityLayout(): string;
  // The shared Activity theme (public/ui/activity/theme.css). Both stylesheets are read on their
  // own, so the legacy pages and health depend on these two files only, not on the whole release.
  activityTheme(): string;
  // The files of public/ui keyed by their path below it; empty when the commit has no release.
  ui(): ReadonlyMap<string, Buffer>;
}

function once<T>(read: () => T): () => T {
  let value: { v: T } | undefined;
  return () => (value ??= { v: read() }).v;
}

const callsDir = path.posix.dirname(callsFiles.html);
const callsNames = new RegExp(`^(?:${Object.values(callsFiles).map(file => path.posix.basename(file).replaceAll(".", "\\.")).join("|")})$`);
// The two shared Activity stylesheets sit in one folder of the release.
const activityStyleDir = path.posix.dirname(activityLayoutFile);
if (path.posix.dirname(activityThemeFile) !== activityStyleDir) throw new Error("The Activity stylesheets must share a folder");
// Read through public/, so a commit without a release folder simply has none.
const uiBelow = path.posix.basename(UI_RELEASE_DIR) + "/";
const uiNames = new RegExp(`^${uiBelow}(?:${UI_SERVED_PATH.source.slice(1, -1)})$`);

const views = new Map<string, DashboardView>();
function anchorView(from: DashboardSource, anchor: string): DashboardView {
  const key = [from.repo, from.boot, anchor].join("\0");
  let view = views.get(key);
  if (view) return view;
  const read = (dir: string, nameRe: RegExp) => readAnchoredTree(from.repo, anchor, dir, { nameRe });
  const activityStyle = (file: string) => {
    const name = path.posix.basename(file);
    const bytes = read(activityStyleDir, new RegExp(`^${name.replaceAll(".", "\\.")}$`)).get(name);
    if (!bytes) throw new Error(`${file} is missing at this commit`);
    return bytes.toString("utf8");
  };
  const own = once(() => Object.fromEntries([...read("public", adminAssetName)].map(([name, bytes]) => [name, bytes.toString("utf8")])));
  view = {
    anchor,
    calls: once(() => {
      const files = read(callsDir, callsNames);
      const text = (file: string) => {
        const bytes = files.get(path.posix.basename(file));
        if (!bytes) throw new Error(`${file} is missing at this commit`);
        return bytes.toString("utf8");
      };
      return { html: text(callsFiles.html), css: text(callsFiles.css), ts: text(callsFiles.ts) };
    }),
    admin: once(() => {
      const admin: AdminSource = { ...own() };
      const boot = anchor === from.boot ? admin : anchorView(from, from.boot).admin();
      for (const name of signInAssets) {
        if (Object.hasOwn(boot, name)) admin[name] = boot[name];
        else delete admin[name];
      }
      return admin;
    }),
    activityLayout: once(() => activityStyle(activityLayoutFile)),
    activityTheme: once(() => activityStyle(activityThemeFile)),
    ui: once(() => new Map([...readAnchoredTree(from.repo, anchor, path.posix.dirname(UI_RELEASE_DIR), { recursive: true, nameRe: uiNames })]
      .map(([name, bytes]) => [name.slice(uiBelow.length), bytes]))),
  };
  views.set(key, view);
  // The boot view, the served one and the retained anchors fit; older ones are read again if asked.
  if (views.size > 2 * KEEP_ANCHORS) views.delete(views.keys().next().value!);
  return view;
}

// The three surfaces of one commit as a daemon booted from `boot` would serve them. The updater
// computes the revisions it expects to see in health from these.
export function readDashboardSources(repo: string, boot: string, anchor: string) {
  const view = anchorView({ repo, boot }, anchor);
  return { calls: view.calls(), admin: view.admin(), activityLayout: view.activityLayout(), activityTheme: view.activityTheme(), ui: view.ui() };
}

export interface DashboardState { session: string; anchor: string; refused?: true; error?: string }

// A pin is a dashboard-only descendant of the boot commit whose surfaces all verify.
function refusal(from: DashboardSource, anchor: string) {
  if (!COMMIT.test(anchor)) return "The dashboard pin does not name a commit.";
  if (!dashboardChanges(from.repo, from.boot, anchor)) {
    return "The pinned dashboard commit is not a dashboard-only change of the running revision.";
  }
  try {
    const view = anchorView(from, anchor);
    // The legacy Activity pages inline the release's shared theme and layout (activity-layout.ts).
    view.calls(); view.admin(); view.activityLayout(); view.activityTheme();
  } catch (error) {
    return `The pinned dashboard commit failed verification: ${String((error as Error)?.message ?? error).split("\n", 1)[0]}`;
  }
  return "";
}

let resolved: { key: string; state: DashboardState } | undefined;
// The anchor this process serves now. Re-evaluated only when the pin file is replaced (it is
// always replaced by rename) or the session or source changes.
export function dashboardState(root = gatewayRoot(), session: string = callsReleaseSession): DashboardState {
  const from = source;
  const file = selector(root);
  let fd: number | undefined;
  try { fd = openSync(file, "r"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    const stat = fd === undefined ? null : fstatSync(fd, { bigint: true });
    const key = JSON.stringify([file, session, from.repo, from.boot, stat ? [String(stat.ino), String(stat.ctimeNs)] : null]);
    if (resolved?.key === key) return resolved.state;
    let state: DashboardState;
    if (!from.boot) state = { session, anchor: "", refused: true, error: UNVERIFIABLE };
    else {
      let pinned: string | null = null, problem = "";
      if (fd !== undefined) {
        try {
          // Both identity and bytes come from the same open file description.
          const data = JSON.parse(readFileSync(fd, "utf8"));
          // An older pin held bytes, never served: only an anchor for this process counts.
          if (data?.session === session) pinned = typeof data.anchor === "string" ? data.anchor : null;
        } catch {
          problem = "The dashboard pin cannot be read.";
        }
      }
      if (!problem && pinned && pinned !== from.boot) problem = refusal(from, pinned);
      state = problem ? { session, anchor: from.boot, refused: true, error: problem } : { session, anchor: pinned ?? from.boot };
    }
    resolved = { key, state };
    recordServed(root, from, state.anchor);
    return state;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeAtomic(file: string, value: unknown) {
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// One served admin version and how to rebuild it: the anchor and the boot commit whose sign-in
// files it was served with. Both decide the version, so it is rebuilt from the pair, never from
// the anchor alone, and the list keeps distinct versions. `ui` is the anchor's release revision
// ("" for none), so a release that changes only public/ui is kept as well.
export interface ServedAnchor { anchor: string; boot: string; version: string; ui: string }

// The last versions this gateway served, most recent first, kept across restarts.
export function servedAnchors(root = gatewayRoot()): ServedAnchor[] {
  try {
    const data = JSON.parse(readFileSync(anchorsFile(root), "utf8"));
    if (!Array.isArray(data?.served)) return [];
    return data.served.filter((entry: Partial<ServedAnchor> | null) => typeof entry?.anchor === "string" && COMMIT.test(entry.anchor) &&
      typeof entry.boot === "string" && COMMIT.test(entry.boot) && typeof entry.version === "string")
      .map(({ anchor, boot, version, ui }: Partial<ServedAnchor>) => ({ anchor, boot, version, ui: typeof ui === "string" ? ui : "" }))
      .slice(0, KEEP_ANCHORS) as ServedAnchor[];
  } catch {
    return [];
  }
}

// Only the process that serves the dashboards (src/web/app.js) records what it served; a process
// that merely renders a page, such as a test, leaves the list alone.
let recording = false;
export function recordServedAnchors() { recording = true; }

let recorded: string | undefined;
function recordServed(root: string, from: DashboardSource, anchor: string) {
  const file = anchorsFile(root);
  const key = [file, from.repo, from.boot, anchor].join("\0");
  if (!recording || !anchor || !from.boot || recorded === key) return;
  try {
    const view = anchorView(from, anchor);
    const version = adminVersion(view.admin());
    let ui = "";
    try { ui = view.ui().size ? uiRevision(view.ui()) : ""; } catch { /* a refused release keeps no version of its own */ }
    const others = servedAnchors(root).filter(entry => entry.version !== version || entry.ui !== ui);
    writeAtomic(file, { served: [{ anchor, boot: from.boot, version, ui }, ...others].slice(0, KEEP_ANCHORS) });
    recorded = key;
  } catch {
    // Retention only: a missing list costs an old tab its reload, never the current view.
  }
}

// The admin sources of the versions served before, each rebuilt as its own boot commit served
// it, for tabs still importing their version.
export function recentAdminSources(root = gatewayRoot()): AdminSource[] {
  return servedAnchors(root).flatMap(({ anchor, boot }) => {
    try { return [anchorView({ repo: source.repo, boot }, anchor).admin()]; } catch { return []; }
  });
}

// The public/ui files of the commits served before, most recent first, for tabs still importing
// their release.
export function recentUiSources(root = gatewayRoot()): { anchor: string; files: ReadonlyMap<string, Buffer> }[] {
  return servedAnchors(root).flatMap(({ anchor, boot }) => {
    try { return [{ anchor, files: anchorView({ repo: source.repo, boot }, anchor).ui() }]; } catch { return []; }
  });
}

// Every dashboard part a response uses comes from the one anchor served when it started.
export function readDashboardView<T>(load: (view: DashboardView) => T, root = gatewayRoot(), session: string = callsReleaseSession): T {
  const { anchor } = dashboardState(root, session);
  if (!anchor) throw new Error(UNVERIFIABLE);
  return load(anchorView(source, anchor));
}

// Sign-in files, from the boot commit whatever is pinned.
export function bootSignInAsset(name: string): string {
  if (!signInAssets.includes(name) || !source.boot) throw new Error(UNVERIFIABLE);
  const admin = anchorView(source, source.boot).admin();
  if (!Object.hasOwn(admin, name)) throw new Error(`public/${name} is missing at the running revision`);
  return admin[name];
}

export function pinDashboardAnchor(root: string, session: string, anchor: string) {
  if (!COMMIT.test(anchor)) throw new Error("A dashboard pin must name a commit.");
  writeAtomic(selector(root), { session, anchor });
}

// Tests serve a fixture repository instead of this checkout; the returned function restores it.
export function useDashboardSource(next: DashboardSource) {
  const previous = source;
  source = next;
  resolved = undefined;
  return () => { source = previous; resolved = undefined; };
}

export function dashboardHealth(readView: () => { revision: string }, session: string) {
  try {
    return { session, revision: readView().revision };
  } catch {
    // An invalid UI bundle must not turn the daemon health endpoint into a 500.
    return null;
  }
}
