// Admin → System health and Admin → Activity as pages of the dashboard release
// (ui/admin-pages/system-health.ts, ui/admin-pages/audit.ts), in a real Chromium on the real admin
// web app with the working tree's release, under the narrowed admin script-src:
//
//   - both are in the nav under their labels and open from their own addresses, mounted by the kit;
//   - every request the pages make carries X-CG-Request (the admin marker) and the tab's revision,
//     reads and the one write (the hardware scan) alike;
//   - System health: the legacy view's assertions (test/admin-legacy-token-browser.test.js and
//     test/admin-system-health.test.js) carried over: the bot's handle, metrics, the storage alert,
//     charts with a broken line and a tooltip that follows the pointer and the arrows, the period
//     buttons, pause, refresh with a hardware scan (a refused scan reported until the next tick),
//     nothing asked while another view is shown, a link to a part of the page, and every chat
//     system the gateway runs by the server's own name;
//   - Activity: the run ledger of conversations on three chat systems renders the same row for
//     each, with search, filters, Show more, a run's detail (click, keyboard, Escape, backdrop),
//     the admin & security events and their scope, Refresh, a reload when the view reopens, and
//     an open detail closed when the view is left (Back), so the admin is not left inert;
//   - no secret value in the page or in an answer it reads, no inline style attribute (only CSS
//     custom properties), no page error and zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
const { saveSettings } = await import("../src/config/settings.js");
const { setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
// The ledger module is plain JavaScript: its inferred parameter types are narrower than what it accepts.
const { recordUsage }: Record<string, any> = await import("../src/gateway/usage.js");
const { logEvent } = await import("../src/util/logger.js");
const { stopSystemHealth } = await import("../src/gateway/system-health.js");
const { engineDisplayName, readEngineManifests } = await import("../ui/views/engine-names.ts");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const ADMIN = "USHLADMIN";
const RUN_KEY = "cg-run-key-never-shown-7f3a91";
const BOT = "atlas-fixture";

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-health-and-log-fixture", apiKey: RUN_KEY });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  // The Slack manager's snapshot names the bot (the app is plain JavaScript: its inferred option
  // types are narrower than what it accepts).
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource: overlaySource(), slack: { snapshot: () => ({ connected: true, status: "connected", user: BOT }), getClient: () => null } });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  t.after(() => stopSystemHealth());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });
  const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).json() as Promise<any>;
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  // Every request a release page makes names the revision it runs (X-CG-UI-Client).
  const kit: { method: string; path: string; request: string | undefined }[] = [];
  page.on("request", (request: any) => {
    const headers = request.headers();
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: new URL(request.url()).pathname + new URL(request.url()).search, request: headers["x-cg-request"] });
  });
  return { base, cookie, get, page, errors, violations, kit };
}

// The page's own checks after each scenario: the admin marker on every request, no secret, no
// inline style attribute, no error and no CSP violation.
async function clean(f: Awaited<ReturnType<typeof adminApp>>, section: string) {
  assert.ok(f.kit.length > 0, "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const html = await f.page.content();
  assert.ok(!html.includes(RUN_KEY), "the run key is never in the page");
  const settings = JSON.stringify(await f.get("/api/settings"));
  assert.ok(!settings.includes(RUN_KEY), "nor in the settings answer the page reads its engine names from");
  const styled = await f.page.evaluate((id: string) => [...globalThis.document.querySelectorAll(`#${id} [style]`)]
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))), section);
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

// ---------------------------------------------------------------------------------------------
// System health.

const now = () => Date.now();
const recent = () => [
  { timestamp: now() - 15_000, cpuPercent: 30, memoryPercent: 55 },
  { timestamp: now() - 10_000, cpuPercent: null, memoryPercent: 56 },
  { timestamp: now() - 5_000, cpuPercent: 42.5, memoryPercent: 61.2 },
];
const current = () => ({
  sample: { timestamp: now(), cpuPercent: 42.5, memoryPercent: 61.2, logicalCpus: 8, memoryUsedBytes: 5 * 1024 ** 3, memoryTotalBytes: 8 * 1024 ** 3,
    storagePercent: 91, storageUsedBytes: 910 * 1024 ** 3, storageAvailableBytes: 90 * 1024 ** 3, storagePath: "/srv/gateway", load1: 2, load5: 1.5, load15: 1, swapUsedBytes: 0, swapTotalBytes: 1024 ** 3 },
  recent: recent(),
  collection: { sampleIntervalMs: 5000, aggregateIntervalMs: 60_000, resourceRetentionDays: 30, storageRetentionDays: 186, lastPersistedAt: now() - 30_000, error: null },
});
const HEALTH = {
  warmSessions: 2,
  engines: {
    claude: { available: true, version: "2.1.0", enabled: true },
    codex: { available: true, enabled: true, auth: { known: true, authenticated: false, detail: "Sign in <again>" } },
    "codex-off": { available: true, enabled: false },
  },
  // The chat systems the gateway runs, named by the server (src/web/app.js transportLiveness).
  transports: {
    slack: { label: "Slack", connected: true, status: "connected" },
    msteams: { label: "Microsoft Teams", connected: false, status: "disconnected" },
    googlechat: { label: "Google Chat", connected: true, status: "connected" },
  },
  slack: { connected: true, user: BOT },
};
const HARDWARE = { snapshot: { cpuModel: "<b>Fixture CPU</b>", architecture: "x86_64", logicalCpus: 8, memoryTotalBytes: 8 * 1024 ** 3, disks: [{ name: "nvme0n1", sizeBytes: 1024 ** 4, rotational: false }] },
  collectedAt: Date.UTC(2026, 11, 6), changes: [{ timestamp: Date.UTC(2026, 11, 5), fields: ["disks"] }] };

test("System health is a release page: live metrics, charts, chat systems, harnesses, pause, refresh and periods", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await adminApp(t);
  const settingsAnswer = await f.get("/api/settings");
  const label = (id: string) => engineDisplayName(readEngineManifests(settingsAnswer), id);
  // The telemetry and the health answer the page asks for are fixtures (the real collector is not
  // running here); every other request reaches the real server.
  const scans: string[] = [];
  let scanFails = false;
  await f.page.route(/\/api\/(?:system-health\/|health$)/, async (route: any) => {
    const request = route.request();
    if (!request.headers()["x-cg-ui-client"]) return route.continue();
    const url = new URL(request.url());
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/api/health") return json(HEALTH);
    if (url.pathname === "/api/system-health/current") return json(current());
    if (url.pathname === "/api/system-health/history") {
      const range = url.searchParams.get("range");
      return json(range === "live" ? { points: [] } : { points: [{ timestamp: now() - 3_600_000, cpuPercent: 12, memoryPercent: 40 }, { timestamp: now() - 60_000, cpuPercent: 77, memoryPercent: 41 }],
        peaks: { cpuPercent: 77, memoryPercent: 41, load1: 3.5, storagePercent: 91 }, start: now() - 86_400_000, end: now() });
    }
    if (url.pathname === "/api/system-health/storage") {
      return json({ points: [{ timestamp: now() - 10 * 86_400_000, storagePercent: 80, storageUsedBytes: 800 * 1024 ** 3 }, { timestamp: now(), storagePercent: 91, storageUsedBytes: 910 * 1024 ** 3 }],
        forecast: { status: "growing", daysToFull: 9.4, bytesPerDay: 10 * 1024 ** 3, observedDays: 10 } });
    }
    if (url.pathname === "/api/system-health/hardware") return json(HARDWARE);
    if (url.pathname === "/api/system-health/hardware/refresh" && request.method() === "POST") {
      scans.push(request.headers()["x-cg-request"]);
      if (scanFails) return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "scan broke" }) });
      return json(HARDWARE);
    }
    return route.fulfill({ status: 404, contentType: "application/json", body: "{}" });
  });
  const { page } = f;
  const currents = () => f.kit.filter((request) => request.path === "/api/system-health/current").length;

  await page.goto(`${f.base}/overview`);
  const item = page.locator('.nav-item[data-view="system-health"]');
  assert.equal(await item.getAttribute("href"), "/system-health");
  await item.click();
  await page.waitForSelector("#view-system-health.active #sh-status");
  await page.waitForFunction(() => globalThis.document.getElementById("sh-status")?.textContent === "Live · every 5s");
  assert.equal(new URL(page.url()).pathname, "/system-health");
  assert.equal(await page.title(), "System health — ChannelGate");

  // Metrics, the storage alert and the meters' fill as custom properties.
  assert.match(await page.textContent("#sh-metrics"), /CPU usage.*42\.5%.*8 logical CPUs.*Memory.*61\.2%.*5\.0 GiB of 8\.0 GiB.*Storage.*warning.*91\.0%/s);
  assert.equal(await page.isVisible("#sh-storage-alert"), true);
  assert.match(await page.textContent("#sh-storage-alert"), /^Storage above 85% · 91\.0% used on \/srv\/gateway\. 90\.0 GiB available/);
  assert.equal(await page.evaluate(() => globalThis.getComputedStyle(globalThis.document.querySelector(".sh-meter span")!).getPropertyValue("--sh-meter").trim()), "42.5%");
  assert.equal(await page.isVisible("#sh-error"), false);

  // Gateway status: every chat system the server names, the bot's handle, and the harnesses.
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#sh-chat-status .statuschip").length === 3);
  assert.deepEqual(await page.locator("#sh-chat-status .statuschip").allTextContents(),
    [`Slack · Connected as @${BOT}`, "Microsoft Teams · disconnected", "Google Chat · Connected"]);
  assert.deepEqual(await page.locator("#sh-chat-status .statuschip .dot").evaluateAll((dots: Element[]) => dots.map((dot) => dot.className)), ["dot ok", "dot off", "dot ok"]);
  assert.equal(await page.textContent("#sh-harness-status > p"), "Warm sessions · 2");
  await page.waitForFunction((expected: string) => globalThis.document.querySelector("#sh-harness-status li strong")?.textContent === expected, label("claude"));
  assert.deepEqual(await page.locator("#sh-harness-status li strong").allTextContents(), [label("claude"), label("codex")], "enabled harnesses only, by their manifest names");
  assert.match(await page.textContent("#sh-harness-status"), /2\.1\.0.*Signed out.*Sign in <again>/s);
  assert.doesNotMatch(await page.innerHTML("#sh-harness-status"), /<again>/, "diagnostic text is text");

  // Hardware values are text, never markup.
  assert.match(await page.textContent("#sh-hardware-body"), /<b>Fixture CPU<\/b>/);
  assert.equal(await page.locator("#sh-hardware-body b").count(), 0);
  assert.match(await page.textContent("#sh-hardware-body"), /nvme0n1 · 1\.0 TiB · SSD/);
  assert.match(await page.textContent(".sh-changes summary"), /Recent hardware changes \(1\)/);

  // The live chart: the missing CPU value breaks the line; the tooltip follows the pointer and the
  // arrows, positioned by a custom property.
  const cpu = await page.getAttribute("#sh-resource-chart path.sh-cpu", "d");
  assert.equal((cpu!.match(/M/g) || []).length, 2);
  const first = page.locator("#sh-resource-chart svg > g").first();
  await first.hover();
  const tip = page.locator("#sh-resource-chart .sh-tooltip");
  await tip.waitFor({ state: "visible" });
  assert.match(await tip.textContent(), /CPU 30\.0% · RAM 55\.0%/);
  assert.match(await tip.getAttribute("style") ?? "", /^--sh-tip-x: \d+px;?$/);
  await page.mouse.move(0, 0);
  await tip.waitFor({ state: "hidden" });
  await page.focus("#sh-resource-chart svg");
  await page.keyboard.press("ArrowLeft");
  assert.match(await tip.textContent(), /CPU — · RAM 56\.0%/);
  await page.keyboard.press("Escape");
  assert.equal(await tip.isVisible(), false);
  assert.match(await page.textContent("#sh-forecast-title"), /About 9 days to capacity/);

  // One tick later the current sample is asked for again.
  const before = currents();
  await waitFor(() => currents() > before, 9_000, "a 5-second tick");

  // A period: its own history, its peaks, and the button pressed.
  await page.click('[data-range="24h"]');
  await waitFor(() => f.kit.some((request) => request.path === "/api/system-health/history?range=24h"), 5_000, "the 24h history");
  await page.waitForFunction(() => globalThis.document.getElementById("sh-period")?.textContent === "24h period · aggregated observations");
  assert.equal(await page.getAttribute('[data-range="24h"]', "aria-pressed"), "true");
  assert.equal(await page.getAttribute('[data-range="live"]', "aria-pressed"), "false");
  await page.waitForFunction(() => /CPU77\.0%/.test(globalThis.document.getElementById("sh-peaks")?.textContent ?? ""));

  // Pause: nothing more is asked; Refresh still scans the hardware (the one write) and asks once.
  await page.click("#sh-pause");
  await page.waitForFunction(() => globalThis.document.getElementById("sh-status")?.textContent === "Paused");
  assert.equal(await page.getAttribute("#sh-pause", "aria-pressed"), "true");
  assert.equal(await page.textContent("#sh-pause"), "Resume");
  const paused = currents();
  await page.waitForTimeout(6_000);
  assert.equal(currents(), paused, "nothing is asked while paused");
  await page.click("#sh-refresh");
  await waitFor(() => scans.length === 1, 5_000, "the hardware scan");
  assert.deepEqual(scans, ["1"], "the scan is a POST with X-CG-Request");
  await waitFor(() => currents() === paused + 1, 5_000, "one refresh");
  await page.click("#sh-pause");
  await page.waitForFunction(() => globalThis.document.getElementById("sh-status")?.textContent === "Live · every 5s");

  // A refused scan is reported until the next tick reads the hardware without one.
  scanFails = true;
  await page.click("#sh-refresh");
  await page.waitForFunction(() => /hardware: scan broke/.test(globalThis.document.getElementById("sh-error")?.textContent ?? ""));
  assert.equal(await page.isVisible("#sh-error"), true);
  assert.equal(scans.length, 2);
  scanFails = false;
  await page.waitForFunction(() => globalThis.document.getElementById("sh-error")?.hidden === true, null, { timeout: 12_000 });
  await page.waitForFunction(() => globalThis.document.getElementById("sh-status")?.textContent === "Live · every 5s");

  // On another view nothing is asked; back on the page it asks at once.
  await page.locator('.nav-item[data-view="users"]').click();
  await page.waitForFunction(() => globalThis.document.getElementById("view-users")?.classList.contains("active"));
  const away = currents();
  await page.waitForTimeout(6_000);
  assert.equal(currents(), away, "nothing is asked while another view is shown");
  await page.locator('.nav-item[data-view="system-health"]').click();
  await waitFor(() => currents() > away, 5_000, "back on the page");

  // A link to a part of the page lands on it: in a short window the hardware is far below the fold
  // until the page scrolls to it, on a fresh load and when the view is opened again by an address
  // (Back or Forward: no fragment navigation of the browser's own).
  await page.setViewportSize({ width: 1280, height: 420 });
  const landed = () => page.waitForFunction(() => {
    const box = globalThis.document.getElementById("sh-hardware-body")!.getBoundingClientRect();
    return box.top >= 0 && box.top < globalThis.innerHeight / 2;
  }, null, { timeout: 5_000 });
  await page.goto(`${f.base}/system-health#sh-hardware-body`);
  await page.waitForSelector("#view-system-health.active #sh-hardware-body .sh-hardware-grid");
  await landed();
  // Back at the top (while shown: a hidden section keeps its scroll position), then another view.
  await page.evaluate(() => { for (const element of globalThis.document.querySelectorAll("*")) element.scrollTop = 0; });
  assert.ok(await page.evaluate(() => globalThis.document.getElementById("sh-hardware-body")!.getBoundingClientRect().top > globalThis.innerHeight), "the hardware is below the fold");
  await page.locator('.nav-item[data-view="users"]').click();
  await page.waitForFunction(() => globalThis.document.getElementById("view-users")?.classList.contains("active"));
  await page.evaluate(() => {
    globalThis.history.pushState({}, "", "/system-health#sh-hardware-body");
    globalThis.dispatchEvent(new globalThis.PopStateEvent("popstate"));
  });
  await page.waitForSelector("#view-system-health.active");
  await landed();

  assert.ok(f.kit.every((request) => request.path.startsWith("/api/")), "the page asks only the admin API");
  await clean(f, "view-system-health");
});

async function waitFor(check: () => boolean, ms: number, what: string) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ---------------------------------------------------------------------------------------------
// Activity.

const CONVERSATIONS = [
  { id: "C_SHL_GENERAL", name: "general", slug: "general", platform: "slack", author: "U_SHL_ANA", authorName: "Ana Member" },
  { id: "teams:19:ops@thread.tacv2", name: "ops-room", slug: "ops-room", platform: "msteams", author: "29:shl-bo", authorName: "Bo Member" },
  { id: "gchat:spaces/AAAASHL", name: "design-space", slug: "design-space", platform: "googlechat", author: "shl-cy@example.com", authorName: "Cy Member" },
];

test("Activity is a release page: the run ledger of every chat system, filters, a run's detail and the admin events", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  for (const conversation of CONVERSATIONS) {
    await upsertChannelEntry(conversation.id, { name: conversation.name, type: "channel", isDM: false, platform: conversation.platform });
    await setUser(conversation.author, { name: conversation.authorName, approved: true, platform: conversation.platform });
  }
  // 55 runs: one page of 50 and a Show more.
  for (let i = 0; i < 55; i++) {
    const conversation = CONVERSATIONS[i % 3];
    await recordUsage({ channelId: conversation.id, slug: conversation.slug, authorId: conversation.author, engine: i % 2 ? "codex" : "claude", model: "fixture-model",
      result: { usage: { input_tokens: 1000 + i, output_tokens: 200 }, costUSD: 0.0125 * (i + 1), durationMs: 4_200 + i } });
  }
  await logEvent("channel_meta_changed", { slug: "ops-room", actor: "admin-ui", keys: ["allowNetwork"], changes: { allowNetwork: { from: true, to: false } } });
  await logEvent("secret_reveal_denied", { actor: "admin-ui", scope: "settings", field: "apiKey" });
  await logEvent("platform_connect", { actor: "admin-ui", platform: "msteams" });
  await logEvent("run_done", { channel: "gchat:spaces/AAAASHL", slug: "design-space", author: "shl-cy@example.com", note: "a run firehose row" });

  const f = await adminApp(t);
  const audit = await f.get("/api/audit?limit=1000");
  const settingsAnswer = await f.get("/api/settings");
  const label = (id: string) => engineDisplayName(readEngineManifests(settingsAnswer), id);
  const { page } = f;
  const reads = (path: string) => f.kit.filter((request) => request.path === path).length;

  await page.goto(`${f.base}/activity`);
  await page.waitForSelector("#view-audit.active #audit-runs tbody tr.audit-row");
  assert.equal(await page.title(), "Activity — ChannelGate");
  assert.equal(await page.getAttribute('.nav-item[data-view="audit"]', "href"), "/activity");
  const total = audit.usage.length;
  assert.ok(total >= 55);
  assert.equal(await page.textContent("#audit-summary"),
    `${Number(audit.summary.totalRuns || 0).toLocaleString()} runs all-time · ${Number(audit.summary.totalTokens || 0).toLocaleString()} tokens · ${(() => {
      const n = Number(audit.summary.totalCostUSD); return Math.abs(n) >= 100 ? "$" + Math.round(n).toLocaleString() : Math.abs(n) >= 1 ? "$" + n.toFixed(2) : "$" + n.toFixed(4);
    })()} estimated standard API-equivalent`);
  assert.equal(await page.locator("#audit-runs tr.audit-row").count(), 50);
  assert.match(await page.textContent(".audit-count"), new RegExp(`^Showing 50 of ${total} runs`));
  await page.click("#audit-more");
  await page.waitForFunction((count: number) => globalThis.document.querySelectorAll("#audit-runs tr.audit-row").length === count, Math.min(100, total));

  // One row per chat system: the same cells, classes and kinds of value; only the data differs.
  const shapes = await page.evaluate((names: string[]) => names.map((name) => {
    const row = [...globalThis.document.querySelectorAll("#audit-runs tr.audit-row")].find((tr) => tr.children[1]?.textContent === name)!;
    return [...row.children].map((cell) => `${cell.className}|${[...cell.children].map((child) => child.localName).join(",")}`).join(" ");
  }), CONVERSATIONS.map((conversation) => conversation.name));
  assert.equal(new Set(shapes).size, 1, "a Slack, a Teams and a Google Chat run render alike");
  const authors = await page.locator("#audit-runs tr.audit-row td:nth-child(3)").allTextContents();
  for (const conversation of CONVERSATIONS) assert.ok(authors.includes(conversation.authorName), `${conversation.authorName} by name`);
  const engines = await page.locator("#audit-runs tr.audit-row td:nth-child(4)").allTextContents();
  assert.ok(engines.includes(label("claude")) && engines.includes(label("codex")), "engines by their manifest names");
  assert.ok(await page.locator("#audit-runs [style]").count() === 0, "right-aligned numbers by class, not inline style");

  // Filters: each chat system's conversation is offered by name; a choice and a search narrow.
  assert.deepEqual((await page.locator("#audit-channel option").allTextContents()).slice(1).sort(), CONVERSATIONS.map((conversation) => conversation.name).sort());
  assert.deepEqual(await page.locator("#audit-engine option").allTextContents(), ["All engines", ...[...new Set(audit.usage.map((run: any) => run.engine))].sort().map((id) => label(id as string))]);
  await page.selectOption("#audit-channel", "ops-room");
  await page.waitForFunction(() => [...globalThis.document.querySelectorAll("#audit-runs tr.audit-row td:nth-child(2)")].every((cell) => cell.textContent === "ops-room"));
  const opsRuns = audit.usage.filter((run: any) => run.slug === "ops-room").length;
  assert.match(await page.textContent(".audit-count"), new RegExp(`^Showing ${Math.min(50, opsRuns)} of ${opsRuns} runs`));
  await page.selectOption("#audit-channel", "");
  await page.fill("#audit-q", "cy mem");
  await page.waitForFunction(() => [...globalThis.document.querySelectorAll("#audit-runs tr.audit-row td:nth-child(3)")].every((cell) => cell.textContent === "Cy Member"));
  assert.equal(await page.inputValue("#audit-q"), "cy mem", "the search keeps what was typed");
  await page.fill("#audit-q", "no such conversation");
  await page.waitForSelector("#audit-runs .audit-empty");
  assert.equal(await page.textContent("#audit-runs .audit-empty"), "No runs match.");
  await page.fill("#audit-q", "");
  await page.waitForSelector("#audit-runs tr.audit-row");

  // A run's detail: click opens it, Escape and the backdrop close it, the keyboard opens it.
  const run = audit.usage[0];
  await page.locator("#audit-runs tr.audit-row").first().click();
  const dialog = page.locator("dialog#session-modal");
  await dialog.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.id), "session-close");
  const detail = await page.locator("#session-detail .sd-row").evaluateAll((rows: Element[]) => rows.map((row) => [row.children[0].textContent, row.children[1].textContent]));
  assert.deepEqual(detail.map(([key]: string[]) => key), ["Time", "Conversation", "Author", "Engine", "Task", "Tokens", "Estimated API value", "Duration"]);
  assert.equal(detail[2][1], `${run.authorName} · ${run.authorId}`);
  assert.equal(detail[3][1], `${label(run.engine)} · ${run.model}`);
  assert.match(detail[7][1], /^\d+\.\d s$/);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#audit-runs tr.audit-row").nth(1).focus();
  await page.keyboard.press("Enter");
  await dialog.waitFor({ state: "visible" });
  assert.equal(await page.locator("#session-detail .sd-row").first().locator(".sd-v").textContent(), new Date(audit.usage[1].ts).toLocaleString());
  await page.mouse.click(5, 5);
  await dialog.waitFor({ state: "hidden" });
  await page.locator("#audit-runs tr.audit-row").first().click();
  await dialog.waitFor({ state: "visible" });
  await page.click("#session-close");
  await dialog.waitFor({ state: "hidden" });

  // The admin & security events: a policy change reads as before → after; the run firehose is one
  // click away.
  await page.waitForSelector("#audit-events tbody tr");
  const kinds = await page.locator("#audit-events td.audit-kind").allTextContents();
  assert.ok(kinds.includes("Channel settings changed") && kinds.includes("Secret reveal refused (wrong password)") && kinds.includes("Platform connected"));
  assert.ok(!kinds.includes("run done"), "the run firehose is not in the admin & security slice");
  assert.ok((await page.locator("#audit-events td.audit-what").allTextContents()).includes("allowNetwork: on → off"));
  assert.equal(await page.textContent("#events-scope"), "Show all events");
  await page.click("#events-scope");
  await page.waitForFunction(() => [...globalThis.document.querySelectorAll("#audit-events td.audit-kind")].some((cell) => cell.textContent === "run done"));
  assert.equal(await page.textContent("#events-scope"), "Admin & security only");
  assert.ok((await page.locator("#audit-events td.audit-what").allTextContents()).some((text: string) => text.includes("note: a run firehose row")));

  // Refresh asks again; so does opening the view again.
  const before = reads("/api/audit");
  const fetches = () => reads("/api/audit?limit=1000");
  const first = fetches();
  await page.click("#audit-refresh");
  await waitFor(() => fetches() === first + 1, 5_000, "Refresh");
  await page.locator('.nav-item[data-view="users"]').click();
  await page.waitForFunction(() => globalThis.document.getElementById("view-users")?.classList.contains("active"));
  await page.locator('.nav-item[data-view="audit"]').click();
  await waitFor(() => fetches() === first + 2, 5_000, "the view opened again");
  assert.equal(before, 0, "the page asks with its limits");
  assert.ok(reads("/api/audit/events?limit=500") >= 3);

  // Leaving the view with a run's detail open (Back) closes it: the admin stays usable.
  await page.locator("#audit-runs tr.audit-row").first().click();
  await dialog.waitFor({ state: "visible" });
  await page.goBack();
  await page.waitForFunction(() => globalThis.document.getElementById("view-users")?.classList.contains("active"));
  assert.equal(await page.evaluate(() => (globalThis.document.getElementById("session-modal") as HTMLDialogElement).open), false, "the detail closed");
  await page.locator('.nav-item[data-view="audit"]').click({ timeout: 3_000 });
  await page.waitForSelector("#view-audit.active #audit-runs tbody tr.audit-row");

  await clean(f, "view-audit");
});
