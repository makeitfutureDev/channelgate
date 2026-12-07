#!/usr/bin/env node
// `npm run browser:pass`: one read-only crawl of every dashboard page of a running gateway in a
// real Chromium, as an evidence folder an operator can look through before a release.
//
// It signs in with a Playwright storageState file the operator made (an admin session, or a
// person's Activity session), reads the dashboard release the SERVER serves (its live
// /ui/<rev>/release.json, never this working tree's), and visits:
//   - every page of that release, admin and Activity, at each of its paths;
//   - the admin nav views of the admin shell that are not release pages;
//   - each section of the Activity Settings page, and the Activity passkey page;
//   - the two sign-in pages, signed out.
// For each page and variant (width x theme) it keeps a full-page screenshot, the console and page
// errors, the failed requests (status 400 or above; the ones this role is expected to meet are
// listed apart), CSP violations, horizontal overflow at phone width and the time to settle, in
// report.json, plus a static index.html contact sheet.
//
// Read-only by default: every request other than GET is refused in the browser and listed.
// `--allow-writes[=<flow,...>]` lifts that only while one of the named flows below runs, and only
// for that flow's own requests. Nothing a session is made of reaches the output: no cookie or
// token value and no storageState is written, sign-in tokens in URLs are redacted, and the
// finished report is swept for every cookie, storage and CSRF value the run saw.
//
// Playwright and Chromium are found the way `npm run test:browser` finds them.
//
// Usage: node scripts/browser-pass.ts --base <url> --storage <storageState.json> --out <dir>
//          [--as admin|person] [--widths 1440x900,390x844] [--themes light,dark] [--allow-writes[=<flow,...>]]
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cspCollector } from "../test/ui-browser-fixture.ts";
import { playwrightPinMismatch, resolveBrowserEnvironment } from "./run-browser-tests.ts";

export type Role = "admin" | "person";
export type Theme = "light" | "dark";
export interface Variant { width: number; height: number; theme: Theme }

export interface PassOptions {
  base: string;
  storage: string;
  out: string;
  as: Role;
  variants: Variant[];
  allowWrites: string[];
  // Progress lines (stderr by default).
  log?: (line: string) => void;
}

type TargetKind = "admin-page" | "admin-view" | "activity-page" | "activity-settings-section" | "passkeys" | "login";
interface Target {
  kind: TargetKind;
  // The release page's view, the admin nav view, the settings section or the page's own name.
  view: string;
  // Below the base: a path, with a hash for a settings section.
  path: string;
  signedOut?: boolean;
  // A release page the session is offered (the shell's own list); absent for other targets.
  admitted?: boolean;
}

interface FailedRequest { method: string; url: string; status: number; why?: string }
interface WriteRequest { method: string; url: string; flow?: string }
export interface Visit {
  kind: TargetKind;
  view: string;
  path: string;
  variant: string;
  admitted?: boolean;
  status: number | null;
  finalPath: string;
  navigationError?: string;
  settleMs: number;
  settled: boolean;
  theme: string;
  screenshot: string;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: FailedRequest[];
  expectedFailures: FailedRequest[];
  requestErrors: string[];
  csp: string[];
  overflowPx: number;
  overflowAt: string[];
  blockedWrites: WriteRequest[];
  allowedWrites: WriteRequest[];
  flows: { name: string; ran: boolean; note: string; screenshot?: string }[];
  problems: string[];
}

export interface PassReport {
  tool: "browser-pass";
  schema: 1;
  startedAt: string;
  finishedAt: string;
  base: string;
  role: Role;
  variants: string[];
  allowWrites: string[];
  playwright: string;
  release: { revision: string; epoch: number | null; admin: string[]; activity: string[] };
  skipped: { kind: TargetKind; view: string; reason: string }[];
  visits: Visit[];
  summary: { visits: number; withProblems: number; problems: number; blockedWrites: number };
}

// Failures a role meets on a healthy gateway: listed in the report, never counted as problems.
// `path` is matched against the request's path (query and hash removed).
export const EXPECTED_FAILURES: Record<Role | "signed-out", { status: number[]; path: RegExp; why: string }[]> = {
  admin: [
    { status: [404], path: /^\/favicon\.ico$/, why: "browsers ask for it; the dashboards declare their own icon" },
  ],
  person: [
    { status: [404], path: /^\/favicon\.ico$/, why: "browsers ask for it; the dashboards declare their own icon" },
  ],
  "signed-out": [
    { status: [404], path: /^\/favicon\.ico$/, why: "browsers ask for it; the dashboards declare their own icon" },
    { status: [401, 403], path: /^\/api\//, why: "a signed-out page probes the admin API before it shows the sign-in form" },
    { status: [401, 403], path: /^\/activity\/(?:app\/session|auth\/)/, why: "a signed-out Activity page probes for a session" },
  ],
};

// The only writes a pass may make, and only with --allow-writes: each flow is one click on one
// page, and while it runs exactly its own requests go through.
export const WRITE_FLOWS: Record<string, { about: string; page: TargetKind; view: string; selector: string; requests: { method: string; path: RegExp }[] }> = {
  "feed-more": {
    about: "Activity feed: press Load more (widens this session's feed window)",
    page: "activity-page", view: "activity", selector: "#load-more",
    requests: [{ method: "POST", path: /^\/activity\/[^/]+\/api\/threads\/more$/ }],
  },
  "feed-history": {
    about: "Activity feed: press Load older threads (scans the person's chat history into the gateway's thread index)",
    page: "activity-page", view: "activity", selector: "#load-history",
    requests: [{ method: "POST", path: /^\/activity\/[^/]+\/api\/history$/ }],
  },
};

const NAV_TIMEOUT_MS = 30_000;
const SETTLE_MAX_MS = 15_000;
const QUIET_MS = 500;
const PHONE_MAX_WIDTH = 600;
const SECRET_MIN_LENGTH = 8;
const SIGN_IN_KEY = /token|grant|setup/i;
const ACTIVITY_SESSION_PATH = /^\/activity\/(?!login$|app$|open$|from-admin$|auth$)([A-Za-z0-9_-]{8,})(?:\/|$)/;

// ── Redaction ──────────────────────────────────────────────────────────────────────────────────
// A URL as the report may show it: query values whose key names a token, grant or setup, a
// fragment (sign-in links carry their token there) and the tokens of approval and file links are
// replaced. Anything that does not parse is redacted as text.
export function redactUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return redactText(raw);
  }
  for (const key of [...url.searchParams.keys()]) if (SIGN_IN_KEY.test(key)) url.searchParams.set(key, "REDACTED");
  if (url.hash && url.hash.length > 1 && !/^#[a-z][a-z0-9-]{0,30}$/.test(url.hash)) url.hash = "#REDACTED";
  url.pathname = url.pathname.replace(/^\/(approve|f)\/[^/]+/, "/$1/REDACTED");
  return url.toString();
}

export function redactText(text: string): string {
  return String(text)
    .replace(/([?&](?:[^=&#\s"']*(?:token|grant|setup)[^=&#\s"']*)=)[^&#\s"']+/gi, "$1REDACTED")
    .replace(/(\/activity\/open#)[A-Za-z0-9_-]+/g, "$1REDACTED")
    .replace(/\/(approve|f)\/[A-Za-z0-9_-]{16,}/g, "/$1/REDACTED");
}

// Every value the session is made of, from the storageState file: cookie values and stored values.
export function storageSecrets(storage: unknown): string[] {
  const out: string[] = [];
  const state = storage as { cookies?: { value?: unknown }[]; origins?: { localStorage?: { value?: unknown }[] }[] };
  for (const cookie of state?.cookies ?? []) out.push(String(cookie?.value ?? ""));
  for (const origin of state?.origins ?? []) for (const item of origin?.localStorage ?? []) out.push(String(item?.value ?? ""));
  return out;
}

// The serialized report with every known secret value replaced (longest first, so a value that
// contains another is replaced whole).
export function sweep(text: string, secrets: Iterable<string>): string {
  const values = [...new Set([...secrets].filter(value => value.length >= SECRET_MIN_LENGTH))].sort((a, b) => b.length - a.length);
  let out = redactText(text);
  for (const value of values) out = out.split(value).join("[REDACTED]");
  for (const value of values) {
    const encoded = encodeURIComponent(value);
    if (encoded !== value) out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

// ── Options ────────────────────────────────────────────────────────────────────────────────────
const USAGE = `Usage: node scripts/browser-pass.ts --base <url> --storage <storageState.json> --out <dir>
         [--as admin|person] [--widths 1440x900,390x844] [--themes light,dark] [--allow-writes[=<flow,...>]]
Write flows: ${Object.entries(WRITE_FLOWS).map(([name, flow]) => `${name} (${flow.about})`).join("; ")}`;

export function parseVariants(widths: string, themes: string): Variant[] {
  const sizes = widths.split(",").map(item => item.trim()).filter(Boolean).map((item) => {
    const match = /^(\d{3,4})x(\d{3,4})$/.exec(item);
    if (!match) throw new Error(`--widths: "${item}" is not <width>x<height>`);
    return { width: Number(match[1]), height: Number(match[2]) };
  });
  const looks = themes.split(",").map(item => item.trim()).filter(Boolean).map((item) => {
    if (item !== "light" && item !== "dark") throw new Error(`--themes: "${item}" is neither light nor dark`);
    return item as Theme;
  });
  if (!sizes.length || !looks.length) throw new Error("--widths and --themes each need at least one value");
  return sizes.flatMap(size => looks.map(theme => ({ ...size, theme })));
}

export function parseArgs(argv: string[]): PassOptions {
  const values: Record<string, string> = {};
  let allowWrites: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") throw Object.assign(new Error(USAGE), { help: true });
    if (arg === "--allow-writes" || arg.startsWith("--allow-writes=")) {
      const named = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1).split(",").map(item => item.trim()).filter(Boolean) : Object.keys(WRITE_FLOWS);
      const unknown = named.filter(name => !Object.hasOwn(WRITE_FLOWS, name));
      if (unknown.length) throw new Error(`--allow-writes: no flow named ${unknown.join(", ")}\n${USAGE}`);
      allowWrites = named;
      continue;
    }
    const match = /^--(base|storage|out|as|widths|themes)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`Unknown argument: ${arg}\n${USAGE}`);
    const value = match[2] ?? argv[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${match[1]} needs a value\n${USAGE}`);
    values[match[1]] = value;
  }
  for (const name of ["base", "storage", "out"]) if (!values[name]) throw new Error(`--${name} is required\n${USAGE}`);
  let base: URL;
  try {
    base = new URL(values.base);
  } catch {
    throw new Error(`--base: not a URL: ${values.base}`);
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("--base: an http or https URL");
  const role = values.as ?? "admin";
  if (role !== "admin" && role !== "person") throw new Error("--as: admin or person");
  const storage = path.resolve(values.storage), out = path.resolve(values.out);
  if (!existsSync(storage)) throw new Error(`--storage names no file: ${values.storage}`);
  // The evidence folder is shared; the session file must never be inside it.
  if (storage === out || storage.startsWith(out + path.sep)) throw new Error("--storage is inside --out: keep the session file out of the evidence folder");
  return {
    base: base.origin, storage, out, as: role,
    variants: parseVariants(values.widths ?? "1440x900,390x844", values.themes ?? "light,dark"),
    allowWrites,
  };
}

// ── The crawl ──────────────────────────────────────────────────────────────────────────────────
const variantName = (variant: Variant) => `${variant.width}x${variant.height}-${variant.theme}`;
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "home";
const pathOf = (raw: string) => {
  try {
    return new URL(raw).pathname;
  } catch {
    return "";
  }
};

function expectedFailure(role: Role | "signed-out", status: number, url: string) {
  const at = pathOf(url);
  return EXPECTED_FAILURES[role].find(entry => entry.status.includes(status) && entry.path.test(at));
}

// Waits until the page has had no request in flight (event streams aside) for QUIET_MS.
async function settle(page: any, inflight: () => number, started: number): Promise<{ settleMs: number; settled: boolean }> {
  let quietSince = 0;
  while (Date.now() - started < SETTLE_MAX_MS) {
    const now = Date.now();
    if (inflight() === 0) {
      quietSince ||= now;
      if (now - quietSince >= QUIET_MS) {
        await page.evaluate(() => (globalThis as any).document.fonts?.ready).catch(() => {});
        return { settleMs: quietSince - started, settled: true };
      }
    } else quietSince = 0;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return { settleMs: Date.now() - started, settled: false };
}

// Horizontal overflow of the document, and up to five elements that reach past the viewport.
async function overflow(page: any): Promise<{ overflowPx: number; overflowAt: string[] }> {
  return page.evaluate(() => {
    const doc = (globalThis as any).document, width = (globalThis as any).innerWidth as number;
    const overflowPx = Math.max(0, Math.max(doc.documentElement.scrollWidth, doc.body?.scrollWidth ?? 0) - width);
    const overflowAt: string[] = [];
    if (overflowPx > 1) {
      for (const node of doc.querySelectorAll("body *")) {
        const rect = node.getBoundingClientRect();
        if (rect.width && rect.height && rect.right > width + 1) {
          const id = node.id ? `#${node.id}` : "";
          const cls = typeof node.className === "string" && node.className.trim() ? `.${node.className.trim().split(/\s+/).slice(0, 2).join(".")}` : "";
          overflowAt.push(`${node.tagName.toLowerCase()}${id}${cls} (right ${Math.round(rect.right)}px)`);
          if (overflowAt.length >= 5) break;
        }
      }
    }
    return { overflowPx, overflowAt };
  });
}

interface Discovery {
  revision: string;
  epoch: number | null;
  manifest: { admin: { pages: { view: string; paths: string[] }[] }; activity: { pages: { view: string; paths: string[] }[] } } | null;
  targets: Target[];
  skipped: PassReport["skipped"];
  secrets: string[];
}

// The release the server serves and the pages to visit, read through the signed-in session.
async function discover(context: any, opts: PassOptions, log: (line: string) => void): Promise<Discovery> {
  const { base } = opts;
  const page = await context.newPage();
  page.setDefaultTimeout(NAV_TIMEOUT_MS);
  const secrets: string[] = [];
  const targets: Target[] = [];
  const skipped: PassReport["skipped"] = [];
  let revision = "", adminAdmitted: string[] = [], navViews: { view: string; href: string }[] = [];
  // Read-only here too: discovery only navigates.
  await page.route("**/*", (route: any) => (route.request().method() === "GET" ? route.continue() : route.abort("blockedbyclient")));
  const json = async (selector: string) => {
    const text = await page.locator(selector).first().textContent({ timeout: 2_000 }).catch(() => null);
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };

  if (opts.as === "admin") {
    await page.goto(`${base}/overview`, { waitUntil: "load" });
    if (pathOf(page.url()).startsWith("/login")) throw new Error("The storage state is not a signed-in admin session (the admin dashboard answered with its sign-in page).");
    const block = await json("#cg-ui-release");
    revision = typeof block?.rev === "string" ? block.rev : "";
    adminAdmitted = Array.isArray(block?.adminPages) ? block.adminPages.map((entry: { view: string }) => entry.view) : [];
    await page.locator(".nav .nav-item[data-view]").first().waitFor({ timeout: NAV_TIMEOUT_MS }).catch(() => {});
    navViews = await page.$$eval(".nav .nav-item[data-view]", (items: any[]) => items.map(item => ({ view: item.dataset.view, href: item.getAttribute("href") || "" })));
  }

  // The Activity session: a person's own, or the one an admin's dashboard hands over.
  const entry = opts.as === "admin" ? "/activity/from-admin" : "/activity/app";
  await page.goto(`${base}${entry}`, { waitUntil: "load" });
  const session = ACTIVITY_SESSION_PATH.exec(pathOf(page.url()));
  let activityBase = "", activityAdmitted: string[] = [];
  if (session) {
    activityBase = `/activity/${session[1]}`;
    secrets.push(session[1]);
    const boot = await json("#cg-boot");
    if (typeof boot?.csrf === "string") secrets.push(boot.csrf);
    activityAdmitted = Array.isArray(boot?.pages) ? boot.pages.map((entry: { view: string }) => entry.view) : [];
    if (!revision) {
      const src = await page.locator('script[type="module"][src^="/ui/"]').first().getAttribute("src", { timeout: 2_000 }).catch(() => null);
      revision = /^\/ui\/([0-9a-f]{64})\//.exec(String(src || ""))?.[1] ?? "";
    }
  } else if (opts.as === "person") {
    throw new Error("The storage state carries no Activity session (/activity/app answered with the sign-in page).");
  }

  let manifest: Discovery["manifest"] = null, epoch: number | null = null;
  if (revision) {
    const answer = await context.request.get(`${base}/ui/${revision}/release.json`);
    if (answer.ok()) {
      manifest = await answer.json();
      epoch = typeof (manifest as any)?.securityEpoch === "number" ? (manifest as any).securityEpoch : null;
    } else log(`The served release.json answered ${answer.status()}.`);
  }
  if (!manifest) throw new Error("The server serves no dashboard release this session can read (no /ui/<rev>/release.json).");

  const releaseAdminViews = new Set(manifest.admin.pages.map(entry => entry.view));
  for (const entry of manifest.admin.pages) {
    if (opts.as !== "admin") {
      skipped.push({ kind: "admin-page", view: entry.view, reason: "an admin page: run the pass with --as admin" });
      continue;
    }
    for (const at of entry.paths) targets.push({ kind: "admin-page", view: entry.view, path: at ? `/${at}` : "/", admitted: adminAdmitted.includes(entry.view) });
  }
  for (const item of navViews) {
    if (releaseAdminViews.has(item.view) || !item.href.startsWith("/")) continue;
    targets.push({ kind: "admin-view", view: item.view, path: item.href });
  }
  if (activityBase) {
    for (const entry of manifest.activity.pages) {
      for (const at of entry.paths) targets.push({ kind: "activity-page", view: entry.view, path: at ? `${activityBase}/${at}` : activityBase, admitted: activityAdmitted.includes(entry.view) });
    }
    // The Settings page's own sections, as its nav links them.
    await page.goto(`${base}${activityBase}/settings`, { waitUntil: "load" });
    await page.locator("#settings-nav a[href]").first().waitFor({ timeout: NAV_TIMEOUT_MS }).catch(() => {});
    const sections: { section: string; href: string }[] = await page.$$eval("#settings-nav a[href]", (links: any[]) =>
      links.map(link => ({ section: link.dataset.section || "", href: link.getAttribute("href") || "" })));
    const known = new Set(targets.map(target => target.path));
    for (const { section, href } of sections) {
      if (!href.startsWith("/") || known.has(href)) continue;
      known.add(href);
      targets.push({ kind: "activity-settings-section", view: section || href, path: href });
    }
    if (!sections.length) skipped.push({ kind: "activity-settings-section", view: "settings", reason: "the Settings page showed no section navigation" });
    targets.push({ kind: "passkeys", view: "activity-passkeys", path: `${activityBase}/passkeys` });
  } else {
    for (const entry of manifest.activity.pages) skipped.push({ kind: "activity-page", view: entry.view, reason: "this admin account opens no Activity dashboard (no linked chat account)" });
  }
  targets.push({ kind: "login", view: "admin-login", path: "/login.html", signedOut: true });
  targets.push({ kind: "login", view: "activity-login", path: "/activity/login", signedOut: true });
  await page.close();
  return { revision, epoch, manifest, targets, skipped, secrets };
}

async function visit(context: any, target: Target, variant: Variant, opts: PassOptions, shots: string): Promise<Visit> {
  const role: Role | "signed-out" = target.signedOut ? "signed-out" : opts.as;
  const name = variantName(variant);
  const page = await context.newPage();
  page.setDefaultTimeout(NAV_TIMEOUT_MS);
  await page.setViewportSize({ width: variant.width, height: variant.height });
  await page.emulateMedia({ colorScheme: variant.theme });
  const result: Visit = {
    kind: target.kind, view: target.view, path: target.path, variant: name, ...(target.admitted === undefined ? {} : { admitted: target.admitted }),
    status: null, finalPath: "", settleMs: 0, settled: false, theme: "", screenshot: "",
    consoleErrors: [], pageErrors: [], failedRequests: [], expectedFailures: [], requestErrors: [], csp: [],
    overflowPx: 0, overflowAt: [], blockedWrites: [], allowedWrites: [], flows: [], problems: [],
  };
  // Writes: refused unless the running flow names them.
  let flow: string | null = null;
  const blocked = new WeakSet<object>();
  await page.route("**/*", (route: any) => {
    const request = route.request(), method = request.method();
    if (method === "GET") return route.continue();
    const entry = { method, url: redactUrl(request.url()) };
    const at = pathOf(request.url());
    if (flow && WRITE_FLOWS[flow].requests.some(rule => rule.method === method && rule.path.test(at))) {
      result.allowedWrites.push({ ...entry, flow });
      return route.continue();
    }
    blocked.add(request);
    result.blockedWrites.push(entry);
    return route.abort("blockedbyclient");
  });
  const inflight = new Set<object>();
  page.on("request", (request: any) => { if (!["eventsource", "websocket"].includes(request.resourceType())) inflight.add(request); });
  page.on("requestfinished", (request: any) => inflight.delete(request));
  page.on("requestfailed", (request: any) => {
    inflight.delete(request);
    if (blocked.has(request)) return;
    const failure = String(request.failure()?.errorText || "failed");
    if (request.resourceType() === "eventsource" && /ERR_ABORTED/.test(failure)) return;
    result.requestErrors.push(`${request.method()} ${redactUrl(request.url())}: ${failure}`);
  });
  page.on("response", (response: any) => {
    const status = response.status();
    if (status < 400) return;
    const request = response.request();
    const entry: FailedRequest = { method: request.method(), url: redactUrl(response.url()), status };
    const known = expectedFailure(role, status, response.url());
    if (known) result.expectedFailures.push({ ...entry, why: known.why });
    else result.failedRequests.push(entry);
  });
  page.on("console", (message: any) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (/Content Security Policy|Trusted Type/i.test(text)) return; // the CSP collector keeps these
    if (/^Failed to load resource:/.test(text)) return; // the network listeners keep these, with their URL
    result.consoleErrors.push(redactText(text));
  });
  page.on("pageerror", (error: Error) => result.pageErrors.push(redactText(error.message)));
  const csp = await cspCollector(page);

  const started = Date.now();
  try {
    const response = await page.goto(`${opts.base}${target.path}`, { waitUntil: "load", timeout: NAV_TIMEOUT_MS });
    result.status = response ? response.status() : null;
  } catch (error) {
    result.navigationError = redactText((error as Error).message.split("\n")[0]);
  }
  Object.assign(result, await settle(page, () => inflight.size, started));
  try {
    const at = new URL(page.url());
    result.finalPath = redactUrl(`${opts.base}${at.pathname}${at.hash}`).slice(opts.base.length);
  } catch { /* about:blank after a failed navigation */ }
  result.theme = await page.evaluate(() => (globalThis as any).document.documentElement.dataset.theme || "").catch(() => "") || `(${variant.theme} preference)`;
  Object.assign(result, await overflow(page).catch(() => ({ overflowPx: 0, overflowAt: [] })));
  const file = `${slug(`${target.kind}-${target.view}-${target.path.replace(/^\/activity\/[^/]+/, "/activity")}`)}-${name}.png`;
  await page.screenshot({ path: path.join(shots, file), fullPage: true }).catch((error: Error) => result.problems.push(`no screenshot: ${error.message.split("\n")[0]}`));
  result.screenshot = `shots/${file}`;

  for (const name of opts.allowWrites) {
    const wanted = WRITE_FLOWS[name];
    if (wanted.page !== target.kind || wanted.view !== target.view) continue;
    const button = page.locator(wanted.selector).first();
    const ready = await button.isVisible().catch(() => false) && await button.isEnabled().catch(() => false);
    if (!ready) {
      result.flows.push({ name, ran: false, note: `${wanted.selector} is not shown or not enabled` });
      continue;
    }
    flow = name;
    const flowStarted = Date.now();
    await button.click();
    await settle(page, () => inflight.size, flowStarted);
    flow = null;
    const after = file.replace(/\.png$/, `-after-${name}.png`);
    await page.screenshot({ path: path.join(shots, after), fullPage: true }).catch(() => {});
    result.flows.push({ name, ran: true, note: wanted.about, screenshot: `shots/${after}` });
  }

  result.csp = [...new Set([...(await csp.violations().catch(() => [])), ...csp.console])].map(redactText);
  await page.close();

  const phone = variant.width < PHONE_MAX_WIDTH;
  if (result.navigationError) result.problems.push(`navigation failed: ${result.navigationError}`);
  if (result.status !== null && result.status >= 400 && !expectedFailure(role, result.status, `${opts.base}${target.path}`)) result.problems.push(`page answered ${result.status}`);
  if (!result.settled) result.problems.push(`did not settle within ${SETTLE_MAX_MS} ms`);
  if (result.consoleErrors.length) result.problems.push(`${result.consoleErrors.length} console error(s)`);
  if (result.pageErrors.length) result.problems.push(`${result.pageErrors.length} page error(s)`);
  if (result.failedRequests.length) result.problems.push(`${result.failedRequests.length} failed request(s)`);
  if (result.requestErrors.length) result.problems.push(`${result.requestErrors.length} request error(s)`);
  if (result.csp.length) result.problems.push(`${result.csp.length} CSP violation(s)`);
  if (phone && result.overflowPx > 1) result.problems.push(`horizontal overflow of ${result.overflowPx}px at phone width`);
  return result;
}

const escapeHtml = (value: unknown) => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

// A static contact sheet: no script, images from the folder only.
export function contactSheet(report: PassReport): string {
  const groups = new Map<string, Visit[]>();
  for (const item of report.visits) {
    const key = `${item.kind} · ${item.view} · ${item.path}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const card = (item: Visit) => `<figure class="${item.problems.length ? "bad" : "ok"}"><a href="${escapeHtml(item.screenshot)}"><img src="${escapeHtml(item.screenshot)}" alt="${escapeHtml(`${item.view} ${item.variant}`)}" loading="lazy"></a>
<figcaption><b>${escapeHtml(item.variant)}</b> · ${item.status ?? "no answer"} · ${item.settled ? `${item.settleMs} ms` : "not settled"}${item.admitted === false ? " · not offered to this session" : ""}${item.blockedWrites.length ? ` · ${item.blockedWrites.length} write(s) blocked` : ""}
${item.problems.length ? `<ul>${item.problems.map(problem => `<li>${escapeHtml(problem)}</li>`).join("")}</ul>` : ""}</figcaption></figure>`;
  const sections = [...groups].map(([key, items]) => `<section><h2>${escapeHtml(key)}</h2><div class="row">${items.map(card).join("\n")}</div></section>`).join("\n");
  const skipped = report.skipped.length ? `<h2>Not visited</h2><ul>${report.skipped.map(item => `<li>${escapeHtml(`${item.kind} ${item.view}: ${item.reason}`)}</li>`).join("")}</ul>` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'">
<title>Browser pass · ${escapeHtml(report.role)} · ${escapeHtml(report.base)}</title>
<style>body{font:14px system-ui,sans-serif;margin:24px}h2{font-size:15px;margin:24px 0 8px}.row{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;width:320px;border:2px solid #9c9;border-radius:6px;padding:6px}figure.bad{border-color:#d66}img{width:100%;max-height:420px;object-fit:cover;object-position:top}figcaption{font-size:12px}ul{margin:4px 0;padding-left:18px}</style>
</head><body><h1>Browser pass as ${escapeHtml(report.role)}</h1>
<p>${escapeHtml(report.base)} · release ${escapeHtml(report.release.revision.slice(0, 12))} · ${report.summary.visits} visits · ${report.summary.withProblems} with problems · ${report.summary.blockedWrites} writes blocked · ${escapeHtml(report.startedAt)}</p>
${skipped}
${sections}
</body></html>
`;
}

export async function runBrowserPass(opts: PassOptions): Promise<PassReport> {
  const log = opts.log ?? ((line: string) => console.error(line));
  const storage = JSON.parse(readFileSync(opts.storage, "utf8"));
  const secrets = new Set(storageSecrets(storage));
  const environment = await resolveBrowserEnvironment();
  const mismatch = playwrightPinMismatch(environment.module);
  if (mismatch) log(`Note: ${mismatch}`);
  const { chromium } = await import(pathToFileURL(environment.module).href);
  const browser = await chromium.launch({ headless: true, executablePath: environment.executable });
  const shots = path.join(opts.out, "shots");
  rmSync(shots, { recursive: true, force: true });
  mkdirSync(shots, { recursive: true });
  const startedAt = new Date().toISOString();
  try {
    const signedIn = await browser.newContext({ storageState: opts.storage, ignoreHTTPSErrors: false });
    const signedOut = await browser.newContext();
    const found = await discover(signedIn, opts, log);
    for (const value of found.secrets) secrets.add(value);
    const visits: Visit[] = [];
    const total = found.targets.length * opts.variants.length;
    for (const target of found.targets) {
      for (const variant of opts.variants) {
        const item = await visit(target.signedOut ? signedOut : signedIn, target, variant, opts, shots);
        visits.push(item);
        log(`[${visits.length}/${total}] ${item.kind} ${item.view} ${item.variant} ${item.settleMs} ms ${item.problems.length ? item.problems.join("; ") : "ok"}`);
      }
    }
    // Anything the run itself was handed (an Activity session issued to the admin, say).
    for (const context of [signedIn, signedOut]) for (const cookie of await context.cookies()) secrets.add(String(cookie.value));
    const report: PassReport = {
      tool: "browser-pass", schema: 1, startedAt, finishedAt: new Date().toISOString(), base: opts.base, role: opts.as,
      variants: opts.variants.map(variantName), allowWrites: opts.allowWrites, playwright: path.basename(path.dirname(environment.module)),
      release: {
        revision: found.revision, epoch: found.epoch,
        admin: found.manifest?.admin.pages.map(entry => entry.view) ?? [], activity: found.manifest?.activity.pages.map(entry => entry.view) ?? [],
      },
      skipped: found.skipped, visits,
      summary: {
        visits: visits.length, withProblems: visits.filter(item => item.problems.length).length,
        problems: visits.reduce((sum, item) => sum + item.problems.length, 0), blockedWrites: visits.reduce((sum, item) => sum + item.blockedWrites.length, 0),
      },
    };
    const text = sweep(JSON.stringify(report, null, 2) + "\n", secrets);
    const clean = JSON.parse(text) as PassReport;
    writeFileSync(path.join(opts.out, "report.json"), text);
    writeFileSync(path.join(opts.out, "index.html"), sweep(contactSheet(clean), secrets));
    return clean;
  } finally {
    await browser.close();
  }
}

async function main(argv: string[]): Promise<number> {
  let opts: PassOptions;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error((error as Error).message);
    return (error as { help?: boolean }).help ? 0 : 2;
  }
  mkdirSync(opts.out, { recursive: true });
  try {
    const report = await runBrowserPass(opts);
    console.error(`Browser pass: ${report.summary.visits} visits, ${report.summary.withProblems} with problems, ${report.summary.blockedWrites} writes blocked. ${path.join(opts.out, "index.html")}`);
    return report.summary.withProblems ? 1 : 0;
  } catch (error) {
    console.error(`Browser pass failed: ${redactText((error as Error).message)}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
