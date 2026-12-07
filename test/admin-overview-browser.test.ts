// Admin → Overview as a page of the dashboard release (ui/admin-pages/dashboard.ts), in a real
// Chromium on the real admin web app with the working tree's release, under the narrowed admin
// script-src:
//
//   - the Overview is the home view and opens from its own address, mounted by the kit, with the
//     legacy toolbar (harness, source, range, refresh) and every request it makes carrying
//     X-CG-Request and the tab's revision, the decisions included;
//   - usage from conversations on three chat systems: the KPIs, the legend, the three stacked time
//     charts with a tooltip that follows the pointer and the arrows, the sources, the models, the
//     conversations (a direct message named after its person), the people and the skills, in the
//     legacy order; each chat system's conversation renders the same row;
//   - the legacy unit tests' assertions carried over (test/dashboard-chart-layout.test.js,
//     test/dashboard-harness-filter.test.js, test/usage-model-breakdown.test.js): stacked columns
//     from the validated palette, bars split by model with a readout on hover and focus, the
//     harness scope sent to the dashboard API and applied to the running turns;
//   - the turns running now are a live resource over the admin stream (opened with the tab's
//     revision, the stream that carries the `release` event): a turn that starts or ends changes
//     the tile and the open list without a reload, and the list's clocks tick;
//   - the approvals waiting on a human from three chat systems, decided in place with the chosen
//     scope; a refused decision is reported in a dialog; a busy thread's choice is sent as chosen;
//   - a KPI that drills in opens the Activity view (click and keyboard), and coming back reads the
//     Overview afresh;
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
// Plain JavaScript modules: their inferred parameter types are narrower than what they accept.
const { recordUsage }: Record<string, any> = await import("../src/gateway/usage.js");
const { recordSkillUsage }: Record<string, any> = await import("../src/gateway/skills/catalog.js");
const { clearActiveRun, recordActiveRun }: Record<string, any> = await import("../src/gateway/active-runs.js");
const { MODEL_PALETTE, MODEL_OTHER } = await import("../ui/admin-pages/dashboard/model.ts");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const ADMIN = "U_OV_ADMIN";
const RUN_KEY = "cg-run-key-never-shown-5c2e07";

const CONVERSATIONS = [
  { id: "C_OV_GENERAL", name: "general-ov", slug: "general-ov", platform: "slack", author: "U_OV_ANA", authorName: "Ana Member" },
  { id: "teams:19:ov-ops@thread.tacv2", name: "ops-ov", slug: "ops-ov", platform: "msteams", author: "29:ov-bo", authorName: "Bo Member" },
  { id: "gchat:spaces/AAAAOVDS", name: "design-ov", slug: "design-ov", platform: "googlechat", author: "ov-cy@example.com", authorName: "Cy Member" },
];

async function adminApp(t: any, uiSource = overlaySource()) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-overview-fixture", apiKey: RUN_KEY });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource, slack: { snapshot: () => ({ connected: true, status: "connected", user: "overview-fixture" }), getClient: () => null } });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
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
  const kit: { method: string; path: string; request: string | undefined; body: string | null }[] = [];
  const streams: string[] = [];
  page.on("request", (request: any) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/active-runs/stream") streams.push(url.search);
    const headers = request.headers();
    if (headers["x-cg-ui-client"]) kit.push({ method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"], body: request.postData() });
  });
  return { base, cookie, get, page, errors, violations, kit, streams };
}

async function clean(f: Awaited<ReturnType<typeof adminApp>>) {
  assert.ok(f.kit.length > 0, "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  const html = await f.page.content();
  assert.ok(!html.includes(RUN_KEY), "the run key is never in the page");
  for (const path of ["/api/settings", "/api/dashboard?range=last30&harness=all&source=all", "/api/active-runs", "/api/approvals"]) {
    assert.ok(!JSON.stringify(await f.get(path)).includes(RUN_KEY), `nor in ${path}`);
  }
  const styled = await f.page.evaluate(() => [...globalThis.document.querySelectorAll("#view-dashboard [style]")]
    .map((element) => element.getAttribute("style") ?? "")
    .filter((style) => style.split(";").map((part) => part.trim()).filter(Boolean).some((part) => !part.startsWith("--"))));
  assert.deepEqual(styled, [], "no inline style but CSS custom properties");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
}

// The approvals waiting on a human: the listing is a fixture (the approval engine is not running
// here); a decision for "ap-teams" reaches the real server, which no longer knows it.
const APPROVALS = {
  approvals: [
    { id: "ap-slack", kind: "permission", tool: "Bash", summary: "npm run deploy -- --prod", summaryTruncated: true, channelId: CONVERSATIONS[0].id, channelName: "general-ov",
      requesterId: "U_OV_ANA", requesterName: "Ana Member", createdAt: new Date(Date.now() - 125_000).toISOString(), scopes: ["once", "thread", "forever"] },
    { id: "ap-teams", kind: "permission", tool: "Write", summary: "<b>notes.md</b>", channelId: CONVERSATIONS[1].id, channelName: "ops-ov",
      requesterId: "29:ov-bo", requesterName: "Bo Member", createdAt: new Date(Date.now() - 4_000).toISOString(), scopes: ["once"] },
    { id: "ap-gchat", kind: "request_approval", label: "Publish the release notes", channelId: CONVERSATIONS[2].id, channelName: "design-ov",
      requesterId: "ov-cy@example.com", requesterName: "Cy Member", createdAt: new Date(Date.now() - 61_000).toISOString(), scopes: ["once", "thread"] },
  ],
  threadChoices: [
    { id: "tc-gchat", channelId: CONVERSATIONS[2].id, channelName: "design-ov", requesterId: "ov-cy@example.com", requesterName: "Cy Member", createdAt: new Date(Date.now() - 30_000).toISOString() },
  ],
};

test("Overview is a release page: usage of every chat system, live sessions, approvals decided in place and KPIs that drill in", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  for (const conversation of CONVERSATIONS) {
    await upsertChannelEntry(conversation.id, { name: conversation.name, type: "channel", isDM: false, platform: conversation.platform });
    await setUser(conversation.author, { name: conversation.authorName, approved: true, platform: conversation.platform });
  }
  // Runs on two harnesses and three models in each chat system's conversation, plus a direct
  // message the admin directory names.
  for (let i = 0; i < 9; i++) {
    const conversation = CONVERSATIONS[i % 3];
    const engine = i % 2 ? "codex" : "claude";
    await recordUsage({ channelId: conversation.id, slug: conversation.slug, authorId: conversation.author, engine, model: engine === "claude" ? (i % 3 ? "claude-opus-5-5" : "claude-sonnet-5-5") : "gpt-6.2-sol",
      result: { usage: { input_tokens: 1000 + i, output_tokens: 200 }, costUSD: 0.5 * (i + 1), durationMs: 3_000 } });
  }
  await recordUsage({ channelId: "D_OV_ANA", slug: "dm-U_OV_ANA", authorId: "U_OV_ANA", engine: "claude", model: "claude-opus-5-5",
    result: { usage: { input_tokens: 10, output_tokens: 5 }, costUSD: 0.25, durationMs: 1_000 } });
  recordSkillUsage({ ts: new Date(Date.now() - 1_000).toISOString(), slug: "release-notes", engine: "claude", signal: "exact" });
  const RUN_IDS = ["general-ov::1.1", "ops-ov::2.2"];
  t.after(() => { for (const id of RUN_IDS) clearActiveRun(id); });

  const f = await adminApp(t);
  const { page } = f;
  let approvals = structuredClone(APPROVALS);
  const decisions: { path: string; body: unknown; request: string | undefined }[] = [];
  await page.route(/\/api\/approvals(?:\/.*)?$/, async (route: any) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!request.headers()["x-cg-ui-client"]) return route.continue();
    if (request.method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...approvals, count: approvals.approvals.length + approvals.threadChoices.length }) });
    decisions.push({ path: url.pathname, body: JSON.parse(request.postData() || "null"), request: request.headers()["x-cg-request"] });
    // The Teams approval is decided by the real server, which does not know it.
    if (url.pathname === "/api/approvals/ap-teams") return route.continue();
    approvals = {
      approvals: approvals.approvals.filter((entry) => url.pathname !== `/api/approvals/${entry.id}`),
      threadChoices: approvals.threadChoices.filter((entry) => url.pathname !== `/api/approvals/thread-choice/${entry.id}`),
    };
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  const answer = await f.get("/api/dashboard?range=last30&harness=all&source=all");
  const reads = (prefix: string) => f.kit.filter((request) => request.method === "GET" && request.path.startsWith(prefix)).length;

  await page.goto(`${f.base}/`);
  await page.waitForSelector("#view-dashboard.active #dash-body .kpi-row");
  assert.equal(await page.title(), "Overview — ChannelGate");
  assert.equal(await page.getAttribute('.nav-item[data-view="dashboard"]', "href"), "/overview");
  assert.equal(await page.locator(".nav-item.active").getAttribute("data-view"), "dashboard");
  assert.equal(await page.locator("#view-dashboard h2").textContent(), "Overview");

  // The toolbar, as the legacy shell carried it.
  assert.deepEqual(await page.locator("#dash-harness option").evaluateAll((options: any[]) => options.map((o) => [o.value, o.textContent, o.selected])),
    [["all", "All harnesses", true], ["claude", "Claude", false], ["codex", "Codex", false], ["agy", "Antigravity (Beta)", false]]);
  assert.deepEqual(await page.locator("#dash-source option").evaluateAll((options: any[]) => options.map((o) => [o.value, o.selected])),
    [["all", true], ["gateway", false], ["external", false]]);
  assert.equal(await page.inputValue("#dash-range"), "last30");
  assert.equal(await page.getAttribute("#dash-harness", "aria-label"), "Harness");
  assert.equal(await page.getAttribute("#dash-refresh", "aria-label"), "Refresh");
  assert.ok(f.kit.some((request) => request.path === "/api/dashboard?range=last30&harness=all&source=all"));

  // KPIs: the labels, values and drill-ins of the legacy page.
  type Tile = { label: string; value: string; link: boolean; role: string | null; tabindex: string | null };
  const kpis: Tile[] = await page.locator("#dash-body .kpi").evaluateAll((tiles: any[]) => tiles.map((tile) => ({
    label: tile.querySelector(".kpi-label").textContent, value: tile.querySelector(".kpi-value").textContent,
    link: tile.classList.contains("kpi-link"), role: tile.getAttribute("role"), tabindex: tile.getAttribute("tabindex"),
  })));
  // One cost card per harness of the harness list. This gateway has no Antigravity license and no
  // Antigravity usage, so its template has no card (test/ui-admin-agy.test.ts covers the card).
  assert.deepEqual(kpis.map((k) => k.label), ["Token Est Cost", "Claude Cost", "Codex Cost", "Outside the gateway", "Runs", "Active users", "Active sessions", "Tokens"]);
  assert.deepEqual(kpis.map((k) => k.link), [true, true, true, false, true, false, true, true], "Outside the gateway and Active users are read-only tiles");
  assert.ok(kpis.filter((k) => k.link).every((k) => k.role === "button" && k.tabindex === "0"));
  assert.equal(kpis[4].value, Number(answer.totals.runs).toLocaleString());
  assert.equal(kpis[6].value, "0");
  assert.equal(await page.textContent('[data-live-active="sub"]'), "none running now");
  assert.equal(await page.locator(".kpi-value.cost").count(), 4);

  // Cards in the legacy order: three stacked time charts and the sources share a row; then Models,
  // Channels, Runs per user and Top skills.
  assert.deepEqual(await page.locator("#dash-body .dash-grid > .chart-card h3").allTextContents(), ["Token est. cost per day", "Runs", "Tokens", "Where usage came from"]);
  assert.deepEqual(await page.locator("#dash-body .dash-stack > .chart-card h3").allTextContents(),
    ["Models — token cost & usage", "Channels — runs, token cost & tokens", "Runs per user", "Top skills — usage"]);
  assert.ok(await page.locator("#dash-body .dash-legend .legend.legend-wrap > span").count() >= 2, "identity is never carried by colour alone");

  // Stacked columns: one band per model, coloured from the validated palette (or Other).
  const fills = await page.locator('#dash-body [data-stack="cost"] rect').evaluateAll((rects: any[]) => rects.map((rect) => rect.getAttribute("fill")));
  assert.ok(fills.length >= 3, "a column segment per model in the bucket");
  assert.ok(fills.every((fill: string) => [...MODEL_PALETTE, MODEL_OTHER].includes(fill)));
  assert.equal(await page.locator('#dash-body [data-stack="cost"] line').count(), 2, "the cost chart's two gridlines");
  const legendColours = await page.locator("#dash-body .dash-legend .dot").evaluateAll((dots: any[]) => dots.map((dot) => dot.style.getPropertyValue("--ov-c")));
  assert.deepEqual(new Set(fills), new Set(legendColours), "one hue means one model across the page");

  // The tooltip follows the pointer and the arrow keys, positioned by a custom property.
  const costChart = page.locator('#dash-body [data-stack="cost"]');
  await costChart.scrollIntoViewIfNeeded();
  const box = (await costChart.boundingBox())!;
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  const tip = costChart.locator(".spark-tip");
  await tip.waitFor({ state: "visible" });
  assert.match(await tip.textContent(), /\$\d/);
  assert.ok(await tip.locator(".spark-tip-row").count() >= 2, "every model in the bucket");
  assert.match(await tip.evaluate((element: any) => element.style.getPropertyValue("--ov-x")), /%$/);
  assert.equal(await tip.evaluate((element: any) => element.classList.contains("flip")), true, "the last bucket anchors left of the cursor");
  await page.mouse.move(5, 5);
  await tip.waitFor({ state: "hidden" });
  await costChart.focus();
  await tip.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await tip.waitFor({ state: "hidden" });

  // Bars split by model expose the total and the breakdown on focus.
  const userBar = page.locator("#dash-body .dash-stack .bar-hover").first();
  assert.equal(await userBar.getAttribute("tabindex"), "0");
  assert.equal(await userBar.getAttribute("role"), "img");
  assert.match((await userBar.getAttribute("aria-label"))!, /, (Runs|Token cost|Tokens): .+\. .+: /);
  assert.ok(await userBar.locator(".bar-stack > .ov-seg").count() >= 1);
  await userBar.focus();
  await userBar.locator(".bar-tip").waitFor({ state: "visible" });

  // Each chat system's conversation renders the same row; a direct message is named after its person.
  const channelRows = await page.locator("#dash-body .bar-row-dual .bar-name").allTextContents();
  for (const conversation of CONVERSATIONS) assert.ok(channelRows.includes(conversation.name), `${conversation.name} is listed`);
  assert.ok(channelRows.includes("Ana Member (DM)"), `a direct message by its person's name: ${JSON.stringify(channelRows)}`);
  const shapes = await page.evaluate((names: string[]) => names.map((name) => {
    const row = [...globalThis.document.querySelectorAll("#dash-body .bar-row-dual")].find((element) => element.querySelector(".bar-name")?.textContent === name)!;
    const shape = (element: Element): string => `${element.localName}.${element.className}[${[...element.children].map(shape).join(",")}]`;
    return shape(row).replace(/ov-seg[^\]]*\]/g, "ov-seg]").replace(/(\[span\.ov-seg ov-w ov-c\[\],?)+/g, "[segments]");
  }), CONVERSATIONS.map((conversation) => conversation.name));
  assert.equal(new Set(shapes).size, 1, "a Slack, a Teams and a Google Chat conversation render alike");
  const people = await page.locator("#dash-body .dash-stack .chart-card:nth-child(3) .bar-name").allTextContents();
  for (const conversation of CONVERSATIONS) assert.ok(people.includes(conversation.authorName), `${conversation.authorName} by name`);
  assert.match(await page.textContent("#dash-body .dash-stack .chart-card:nth-child(4)"), /release-notes.*1 uses/s);
  assert.match(await page.textContent("#dash-body .dash-grid .chart-card:nth-child(4)"), /Chat gateway/);

  // Live sessions: a turn that starts shows on the tile and in the open list without a reload,
  // and a chart's open tooltip stays open under the pointer through that live re-render.
  const stream = f.streams.find((search) => search.startsWith("?ui="));
  assert.ok(stream && /^\?ui=[0-9a-f]{64}$/.test(stream), "the admin stream (with the release event) is opened with the tab's revision");
  await costChart.scrollIntoViewIfNeeded();
  const middle = (await costChart.boundingBox())!;
  await page.mouse.move(middle.x + middle.width / 2, middle.y + middle.height / 2);
  await tip.waitFor({ state: "visible" });
  const reading = await tip.textContent();
  const at = await tip.evaluate((element: any) => element.style.getPropertyValue("--ov-x"));
  recordActiveRun(RUN_IDS[0], { channelId: CONVERSATIONS[0].id, slug: "general-ov", authorId: "U_OV_ANA", threadKey: "1.1", engine: "claude", model: "claude-opus-5-5",
    text: RUN_KEY, startedAt: Date.now() - 65_000 });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-live-active="value"]')?.textContent === "1");
  assert.equal(await tip.isVisible(), true, "the tooltip survives a live re-render");
  assert.equal(await tip.textContent(), reading);
  assert.equal(await tip.evaluate((element: any) => element.style.getPropertyValue("--ov-x")), at);
  assert.equal(await costChart.locator(".spark-cursor").isVisible(), true);
  await page.mouse.move(5, 5);
  await tip.waitFor({ state: "hidden" });
  assert.equal(await page.textContent('[data-live-active="sub"]'), "running now — view");
  await page.locator('.kpi[data-action="active"]').click();
  const activeDialog = page.locator("dialog#active-modal");
  await activeDialog.waitFor({ state: "visible" });
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.id), "active-close");
  assert.match(await page.textContent("#active-body"), /general-ov · Ana Member.*running 1m \d\ds/s);
  const before = await page.textContent("#active-body .since");
  await page.waitForFunction((was: string) => globalThis.document.querySelector("#active-body .since")?.textContent !== was, before);
  recordActiveRun(RUN_IDS[1], { channelId: CONVERSATIONS[1].id, slug: "ops-ov", authorId: "29:ov-bo", threadKey: "2.2", engine: "codex", startedAt: Date.now() });
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#active-body .active-item").length === 2);
  assert.ok(!(await page.content()).includes(RUN_KEY), "a turn's prompt never reaches the page");
  await page.keyboard.press("Escape");
  await activeDialog.waitFor({ state: "hidden" });
  assert.equal(await page.textContent('[data-live-active="value"]'), "2");

  // The harness scope reaches the dashboard API and the running turns.
  await page.selectOption("#dash-harness", "codex");
  await page.waitForFunction(() => globalThis.document.querySelector('[data-live-active="value"]')?.textContent === "1");
  await page.waitForFunction(() => globalThis.document.querySelector("#dash-body h3")?.textContent !== null);
  assert.ok(f.kit.some((request) => request.path === "/api/dashboard?range=last30&harness=codex&source=all"));
  await page.selectOption("#dash-source", "external");
  await page.selectOption("#dash-range", "last7");
  assert.ok(await waitUntil(() => f.kit.some((request) => request.path === "/api/dashboard?range=last7&harness=codex&source=external")));
  await page.selectOption("#dash-harness", "all");
  await page.selectOption("#dash-source", "all");
  await page.selectOption("#dash-range", "last30");
  clearActiveRun(RUN_IDS[1]);
  await page.waitForFunction(() => globalThis.document.querySelector('[data-live-active="value"]')?.textContent === "1");
  clearActiveRun(RUN_IDS[0]);
  await page.waitForFunction(() => globalThis.document.querySelector('[data-live-active="value"]')?.textContent === "0");

  // Pending approvals from three chat systems, decided in place.
  const rows = page.locator("#dash-approvals [data-approval-row]");
  await rows.first().waitFor();
  assert.equal(await page.textContent("#dash-approvals .chart-peak"), "4 waiting");
  assert.deepEqual(await rows.evaluateAll((elements: any[]) => elements.map((row) => row.querySelector(".conv").textContent)),
    ["Bash · general-ov · Ana Member", "Write · ops-ov · Bo Member", "request_approval · design-ov · Cy Member", "Busy thread · design-ov · Cy Member"]);
  assert.equal(await rows.nth(0).locator(".active-runtime").textContent(), "npm run deploy -- --prod…");
  assert.equal(await rows.nth(1).locator(".active-runtime").textContent(), "<b>notes.md</b>", "a summary is text, never markup");
  assert.equal(await rows.nth(2).locator(".active-runtime").textContent(), "Publish the release notes");
  assert.match(await rows.nth(0).locator(".since").textContent(), /^2m \d\ds$/);
  assert.deepEqual(await rows.nth(0).locator("select option").allTextContents(), ["Once", "This thread", "Forever"]);
  assert.equal(await rows.nth(1).locator("select").count(), 0, "one scope: no choice to make");
  assert.deepEqual(await rows.nth(3).locator("button").allTextContents(), ["Steer", "Queue", "Cancel"]);
  assert.match(await page.textContent("#dash-approvals .ov-note"), /recorded as the admin UI\.$/);
  // Every approval row has the same shape whatever chat system it came from (apart from its scopes).
  const approvalShape = await rows.evaluateAll((elements: any[]) => elements.slice(0, 3).map((row) => [...row.children].filter((child: any) => child.localName !== "select").map((child: any) => `${child.localName}.${child.className}`).join(" ")));
  assert.equal(new Set(approvalShape).size, 1);

  // A choice kept through a live re-render, then sent with the decision.
  await rows.nth(0).locator("select").selectOption("thread");
  recordActiveRun(RUN_IDS[0], { channelId: CONVERSATIONS[0].id, slug: "general-ov", authorId: "U_OV_ANA", threadKey: "1.1", engine: "claude", startedAt: Date.now() });
  await page.waitForFunction(() => globalThis.document.querySelector('[data-live-active="value"]')?.textContent === "1");
  assert.equal(await rows.nth(0).locator("select").inputValue(), "thread");
  await rows.nth(0).getByRole("button", { name: "Approve" }).click();
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#dash-approvals [data-approval-row]").length === 3);
  assert.deepEqual(decisions.at(-1), { path: "/api/approvals/ap-slack", body: { decision: "approve", scope: "thread" }, request: "1" });
  clearActiveRun(RUN_IDS[0]);

  // A refused decision (the real server no longer knows it) opens the dialog with its reason.
  await page.locator('[data-approval-row="ap-teams"]').getByRole("button", { name: "Deny" }).click();
  const refused = page.locator("dialog#ov-approval-error");
  await refused.waitFor({ state: "visible" });
  assert.equal(await refused.locator("h3").textContent(), "Couldn't resolve that approval");
  assert.ok((await refused.locator(".ov-dialog-body").textContent())!.length > 0);
  assert.deepEqual(decisions.at(-1), { path: "/api/approvals/ap-teams", body: { decision: "deny", scope: "once" }, request: "1" });
  await refused.getByRole("button", { name: "OK" }).click();
  await refused.waitFor({ state: "hidden" });
  assert.equal(await page.locator('[data-approval-row="ap-teams"] button:disabled').count(), 0, "the row is usable again");

  // The busy thread's choice.
  await page.locator('[data-approval-row="tc-gchat"]').getByRole("button", { name: "Queue" }).click();
  await page.waitForFunction(() => !globalThis.document.querySelector('#dash-approvals [data-approval-row="tc-gchat"]'));
  assert.deepEqual(decisions.at(-1), { path: "/api/approvals/thread-choice/tc-gchat", body: { choice: "queue" }, request: "1" });

  // A KPI drills into the Activity view (click and keyboard); back on the Overview it reads afresh.
  await page.locator(".kpi-link", { hasText: "Runs" }).first().click();
  await page.waitForSelector("#view-audit.active");
  assert.equal(new URL(page.url()).pathname, "/activity");
  const dashboardReads = reads("/api/dashboard?");
  await page.locator('.nav-item[data-view="dashboard"]').click();
  await page.waitForSelector("#view-dashboard.active");
  assert.ok(await waitUntil(() => reads("/api/dashboard?") > dashboardReads), "the Overview reads again when it is opened");
  assert.equal(new URL(page.url()).pathname, "/overview");
  // The Tokens tile by its label: a harness's cost card names its tokens under its figure.
  await page.locator(".kpi-link", { has: page.locator(".kpi-label", { hasText: /^Tokens$/ }) }).focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("#view-audit.active");
  await page.goBack();
  await page.waitForSelector("#view-dashboard.active");

  // Refresh reads the rollups, the running turns and the approvals again.
  const counts = () => [reads("/api/dashboard?"), reads("/api/active-runs"), reads("/api/approvals")];
  const was = counts();
  await page.click("#dash-refresh");
  assert.ok(await waitUntil(() => counts().every((value, index) => value > was[index])));

  assert.ok(f.kit.every((request) => request.path.startsWith("/api/")), "the page asks only the admin API");
  await clean(f);
});

test("Overview reports a dashboard it cannot read and keeps the rest of the admin usable", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const f = await adminApp(t);
  const { page } = f;
  // The page's reads that fail, switched on one route kept for the whole test (see steadyRoutes in
  // ui-browser-fixture.ts: a route is never removed while the page runs).
  const broken = new Set(["/api/dashboard", "/api/approvals"]);
  await page.route(/\/api\/(?:dashboard\?|approvals$)/, (route: any) => {
    const path = new URL(route.request().url()).pathname;
    if (!route.request().headers()["x-cg-ui-client"] || !broken.has(path)) return route.continue();
    if (path === "/api/approvals") return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "approvals broke" }) });
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "rollups broke" }) });
  });
  await page.goto(`${f.base}/overview`);
  await page.waitForFunction(() => /Couldn't load dashboard: rollups broke/.test(globalThis.document.getElementById("dash-body")?.textContent ?? ""));
  broken.delete("/api/dashboard");
  await page.click("#dash-refresh");
  await page.waitForSelector("#dash-body .kpi-row");
  // An Overview that cannot list approvals still renders everything else, with no empty card.
  assert.equal(await page.locator("#dash-approvals > *").count(), 0);
  assert.match(await page.textContent("#dash-body .dash-stack .chart-card:nth-child(1)"), /No model usage in this window\.|Models/);
  await page.locator('.nav-item[data-view="users"]').click();
  await page.waitForSelector("#view-users.active");
  await clean(f);
});

test("Overview says so when the served release names no Overview page", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const f = await adminApp(t, overlaySource({ omit: ["dashboard"] }));
  const { page } = f;
  await page.goto(`${f.base}/`);
  await page.waitForSelector("#view-dashboard.active");
  const notice = page.locator('#view-dashboard [role="alert"]');
  await notice.waitFor();
  assert.equal(await notice.textContent(), "This page could not be loaded. Reload the dashboard to try again.");
  // A legacy view still works, and coming back says the same once.
  await page.locator('.nav-item[data-view="users"]').click();
  await page.waitForSelector("#view-users.active");
  await page.locator('.nav-item[data-view="dashboard"]').click();
  await page.waitForSelector("#view-dashboard.active");
  assert.equal(await page.locator("#view-dashboard > *").count(), 1);
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.errors, []);
});

async function waitUntil(check: () => boolean, ms = 5_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}
