// The shared harness of the dashboard release tests (activity-shell, ui-headers, the browser tests).
//
// - A release source read from the working tree's public/ui STRICTLY (its own release.json must
//   verify, so a stale build fails the test), plus an in-memory overlay of harness pages and files
//   the test can change at any time, re-hashed into one release.json.
// - An Activity app over HTTP with that source, whose /ui route serves it, and three owners, each
//   signed in through the real exchange of a private link: one on Slack with a linked Microsoft
//   Teams account, one on Microsoft Teams only, one on Google Chat only.
// - A collector of Content-Security-Policy violations for a Playwright page.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { buildUiRelease, createUiAssets, serveUiRelease, type UiAnchorSource, type UiStore } from "../src/web/ui-assets.ts";
import { type FixturePage, uiReleaseFiles } from "./ui-release-fixture.ts";

type Json = Record<string, any>;
const load = (name: string): Promise<Json> => import(name);

const uiRoot = fileURLToPath(new URL("../public/ui/", import.meta.url));

// Every file below public/ui of the working tree, as release paths.
export function workingTreeUi(): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.set(path.relative(uiRoot, full).split(path.sep).join("/"), readFileSync(full));
    }
  };
  walk(uiRoot);
  // Strict: the working tree's own release must verify as it is.
  buildUiRelease(files);
  return files;
}

export interface Overlay {
  files?: Record<string, string | Uint8Array>;
  activity?: FixturePage[];
  admin?: FixturePage[];
  epoch?: number;
  // Views of the working tree's release to leave out: the server then answers their paths with
  // its server-rendered pages, as it does for any release that lacks them.
  omit?: string[];
}

// The working-tree release with `overlay` added. `set` replaces the overlay: the next read of the
// store serves the new release, as a landed dashboard-only update would.
export function overlaySource(overlay: Overlay = {}) {
  const tree = workingTreeUi();
  const manifest = JSON.parse(tree.get("release.json")!.toString("utf8"));
  let anchor = 0, files: Map<string, Buffer>;
  const set = (next: Overlay) => {
    const own: Record<string, Uint8Array> = {};
    for (const [name, bytes] of tree) if (name !== "release.json") own[name] = bytes;
    const kept = (pages: FixturePage[]) => pages.filter(page => !(next.omit ?? []).includes(page.view));
    const built = uiReleaseFiles({
      files: { ...own, ...(next.files ?? {}) },
      activity: [...kept(manifest.activity.pages), ...(next.activity ?? [])],
      admin: [...kept(manifest.admin.pages), ...(next.admin ?? [])],
      epoch: next.epoch ?? manifest.securityEpoch,
    });
    files = new Map(Object.entries(built).map(([name, bytes]) => [name, Buffer.from(bytes)]));
    anchor++;
  };
  set(overlay);
  const source: UiAnchorSource & { set: typeof set } = {
    current: () => ({ anchor: `fixture-${anchor}`, files }),
    previous: () => [],
    set,
  };
  return source;
}

// A release store of the working tree's release with `overlay` added (a server-rendered page
// test passes `{ omit: [view] }`, and the same store to the /ui route when it mounts one).
export function releaseStore(overlay: Overlay = {}): UiStore {
  return createUiAssets({ anchorSource: overlaySource(overlay) });
}

// The harness page: a module that renders the navigation it is booted with, applies its styles,
// listens to its stream and implements the reload contract a kit page will (approach item 7,
// owner default 5; the server half is ui-headers.ts).
//   - `release` naming another revision (a release of the same security epoch): a non-blocking
//     `#reload-notice`; the tab never reloads by itself and keeps working.
//   - `reload-required` on the stream, or a 409 `ui_reload_required` answer (a raised epoch revoked
//     the revision the tab runs): an idle tab reloads; a tab with an open dialog keeps it and shows
//     the blocking `#banner` instead, and its writes stay refused.
//   - The dialog's "Save" posts with the revision the tab runs; its answer status is shown.
export const HARNESS_JS = `const boot = JSON.parse(document.getElementById("cg-boot").textContent);
const app = document.getElementById("cg-app");
const el = (tag, attrs = {}, text = "") => { const node = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v); if (text) node.textContent = text; return node; };
const nav = el("nav", { id: "nav" });
for (const page of boot.pages) nav.append(el("a", { href: page.href, "data-view": page.view, ...(page.current ? { "aria-current": "page" } : {}) }, page.label));
const status = el("output", { id: "status" });
const dialog = el("dialog", { id: "dialog" });
const save = el("button", { id: "save", type: "button" }, "Save");
dialog.append(el("p", {}, "Editing"), save);
const open = el("button", { id: "open-dialog", type: "button" }, "Edit");
open.addEventListener("click", () => dialog.show());
app.append(nav, el("h1", { id: "title" }, boot.view), status, open, dialog);
const notice = (id, text) => { if (!document.getElementById(id)) app.append(el("p", { id, role: "alert" }, text)); };
const revoked = () => {
  if (!dialog.open) { location.reload(); return; }
  notice("banner", "This version of the dashboard is no longer allowed. Reload the page to continue.");
};
save.addEventListener("click", async () => {
  const response = await fetch(boot.base + "/api/theme", { method: "POST", headers: { "Content-Type": "application/json", "X-CG-CSRF": boot.csrf, "X-CG-UI-Client": boot.ui }, body: JSON.stringify({ theme: "dark" }) });
  const code = (await response.json().catch(() => ({}))).code || "";
  status.value = String(response.status) + " " + code;
  if (response.status === 409 && code === "ui_reload_required") revoked();
});
const stream = new EventSource(boot.base + "/stream?ui=" + encodeURIComponent(boot.ui));
stream.addEventListener("release", (event) => {
  const release = JSON.parse(event.data);
  document.documentElement.dataset.served = release.ui;
  if (release.ui !== boot.ui) notice("reload-notice", "A new version of this dashboard is available. Reload when convenient.");
});
stream.addEventListener("reload-required", () => { stream.close(); revoked(); });
document.documentElement.dataset.ready = boot.ui;
`;
export const HARNESS_CSS = `#cg-app{outline:3px solid rgb(1, 2, 3)}\n#title{letter-spacing:3px}\n`;
export const HARNESS_PAGE: FixturePage = { view: "harness", label: "Harness", order: 45, paths: ["harness"], entry: "activity/pages/harness.js", styles: ["activity/harness.css"] };
export const harnessOverlay = (extra: Overlay = {}): Overlay => ({
  ...extra,
  files: { "activity/pages/harness.js": HARNESS_JS, "activity/harness.css": HARNESS_CSS, ...(extra.files ?? {}) },
  activity: [HARNESS_PAGE, ...(extra.activity ?? [])],
});

export const OWNERS = { slack: "U_SHELL", linked: "29:shell-linked", teams: "29:shell", gchat: "shell@example.com" } as const;
const GCHAT_NAME = "users/9876";

export interface ActivityOwnerSession { url: string; base: string; cookie: string; csrf: string; html: string; status: number }

// An Activity app with the given release store, and the three owners. `options` are more router
// options.
export async function activityApp(t: any, { ui, source, options = {} }: { ui?: UiStore; source?: UiAnchorSource; options?: Json } = {}) {
  const { setUser } = await load("../src/config/store.js");
  const { setActivityIdentities } = await load("../src/config/activity-identities.js");
  const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
  const { createActivityRouter, createActivityGrantUrl, createAccountActivityUrl, resetActivityStateForTests } = await load("../src/web/activity.js");
  const store = ui ?? createUiAssets({ anchorSource: source ?? overlaySource(harnessOverlay()) });
  await setUser(OWNERS.slack, { approved: true, isAdmin: false, name: "Shell person" });
  await setUser(OWNERS.linked, { approved: true, isAdmin: false, name: "Shell person", platform: "msteams" });
  await setUser(OWNERS.teams, { approved: true, isAdmin: false, name: "Teams person", platform: "msteams" });
  await setUser(OWNERS.gchat, { approved: true, isAdmin: false, name: "Chat person", platform: "googlechat", googleChatUserName: GCHAT_NAME });
  await setActivityIdentities(OWNERS.slack, [OWNERS.linked]);
  const teamsConnector = { platform: "msteams", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => [{ id: OWNERS.teams }, { id: OWNERS.linked }] } };
  const chatConnector = { platform: "googlechat", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => [{ id: GCHAT_NAME }] } };
  registerTransport("msteams", { getConnector: () => teamsConnector });
  registerTransport("googlechat", { getConnector: () => chatConnector });

  let base = "";
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, conversations: { members: async () => ({ members: [OWNERS.slack] }) } };
  const app = express();
  app.use("/ui", serveUiRelease(store));
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base, voiceAvailable: () => true,
    incoming: { start() {}, stop() {} }, readSubscriptions: async () => ({ subscriptions: [] }), snapshot: async () => ({ rows: [], total: 0 }),
    pollMs: 50, ui: store, ...options }));
  const server = await new Promise<Server>((resolve) => { const started = app.listen(0, "127.0.0.1", () => resolve(started)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise((resolve) => { resetActivityStateForTests(); resetTransports(); server.closeAllConnections(); server.close(resolve); }));

  const links: Record<keyof typeof OWNERS | string, () => Promise<string>> = {
    slack: async () => createActivityGrantUrl({ baseUrl: base, ownerId: OWNERS.slack, teamId: "T_WORK" }),
    teams: () => createAccountActivityUrl({ platform: "msteams", userId: OWNERS.teams, baseUrl: base }),
    gchat: () => createAccountActivityUrl({ platform: "googlechat", userId: OWNERS.gchat, baseUrl: base }),
  };
  // A session through the real exchange, and its home page.
  async function signIn(owner: "slack" | "teams" | "gchat" = "slack"): Promise<ActivityOwnerSession> {
    const link = await links[owner]();
    assert.match(link, /\/activity\/open#[A-Za-z0-9_-]{43}$/, `${owner}: a sign-in link`);
    const exchanged = await fetch(`${base}/activity/exchange`, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ token: new URL(link).hash.slice(1) }) });
    assert.equal(exchanged.status, 200, `${owner}: exchange`);
    const { url } = await exchanged.json() as { url: string };
    const cookie = exchanged.headers.get("set-cookie")!.split(";")[0];
    const page = await fetch(`${base}${url}`, { headers: { cookie } });
    const html = await page.text();
    const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(html)?.[1] || "";
    return { url: url.split("?")[0], base: `${base}${url.split("?")[0]}`, cookie, csrf, html, status: page.status };
  }
  const get = (session: ActivityOwnerSession, pathName: string, headers: Json = {}) =>
    fetch(`${session.base}${pathName}`, { headers: { cookie: session.cookie, ...headers }, redirect: "manual" });
  const post = (session: ActivityOwnerSession, pathName: string, body: unknown = {}, headers: Json = {}) =>
    fetch(`${session.base}${pathName}`, { method: "POST", redirect: "manual",
      headers: { cookie: session.cookie, Origin: base, "Content-Type": "application/json", "X-CG-CSRF": session.csrf, ...headers }, body: JSON.stringify(body) });
  return { get base() { return base; }, store, signIn, get, post, link: (owner: "slack" | "teams" | "gchat") => links[owner]() };
}

// Collects every CSP violation a page reports, from the document's own event (installed before any
// page script runs) and from the console.
export async function cspCollector(page: any) {
  const console: string[] = [];
  page.on("console", (message: any) => { if (/Content Security Policy|Trusted Type/i.test(message.text())) console.push(message.text()); });
  await page.addInitScript(() => {
    const seen: string[] = [];
    (globalThis as any).__cspViolations = seen;
    globalThis.document.addEventListener("securitypolicyviolation", (event: any) => seen.push(`${event.effectiveDirective} ${event.blockedURI}`));
  });
  return {
    console,
    async violations(): Promise<string[]> { return page.evaluate(() => [...((globalThis as any).__cspViolations ?? [])]); },
  };
}

// What a steady route answers: the options of route.fulfill, a handler of its own, or null to let
// the request through as if the route were not there (route.fallback).
export type RouteAnswer = Record<string, unknown> | ((route: any) => unknown) | null | undefined;

// Routes kept for the whole life of the page, each answering as `answers[pattern]` says at the
// time of the request: a test switches an answer by assigning to it, never by removing the route.
// In the full Chromium, a request the interception has paused when the page's last route is
// removed (page.unroute) can stay unsent for good; that once left a list read that never reached
// the server and a button busy forever. scripts/static-check.mjs refuses page.unroute in the
// browser tests. Install them before the page loads when the test can.
export async function steadyRoutes<T extends Record<string, RouteAnswer>>(page: any, answers: T): Promise<T> {
  for (const pattern of Object.keys(answers)) {
    await page.route(pattern, (route: any) => {
      const answer = answers[pattern];
      if (typeof answer === "function") return answer(route);
      return answer ? route.fulfill(answer) : route.fallback();
    });
  }
  return answers;
}

// A browser, or the test's skip reason.
export async function launchBrowser(t: any) {
  const { chromium } = await import(process.env.CG_BROWSER_MODULE as string);
  const browser = await chromium.launch({ headless: true, ...(process.env.CG_BROWSER_EXECUTABLE ? { executablePath: process.env.CG_BROWSER_EXECUTABLE } : {}) });
  t.after(() => browser.close());
  return browser;
}
