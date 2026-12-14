// Admin → Conversations list as a page of the dashboard release (ui/admin-pages/channels.ts), in a
// real Chromium on the real admin web app with the working tree's release, under the narrowed admin
// script-src:
//
//   - the list opens from /conversations and from a conversation's own address, mounted by the
//     kit with its editor pane, with every request it makes carrying X-CG-Request and the
//     tab's revision: the two lists, the settings and the 30-day costs (read once);
//   - channels and direct messages on three chat systems, sorted by name, each row with its
//     capability dot and sub-line, its address (the shell's own rule, public/admin-routes.js) and
//     its cost; each chat system's channel and direct message renders the same row;
//   - the legacy tests' list assertions carried over (test/workspace-conflict-browser.test.js,
//     test/conversation-templates-browser.test.js, test/admin-navigation.test.js): linked working
//     folders marked on both rows, the Templates segment with its own addresses and no search or
//     source filter, row links that are real links (a modified click opens a tab);
//   - search, the Source filter (offered by the shell) and the All / Channels / DMs segments;
//   - a row opens its editor (test/admin-conversation-detail-browser.test.ts) through the shell's
//     selection, which keeps the address and guards unsaved edits (Cancel keeps the open row,
//     Discard moves); a saved channel re-reads both lists
//     and a saved direct message's template repaints its row in place; Back reopens the previous;
//   - no secret value in the page or in an answer it reads, no inline style in the list, no page
//     error and zero CSP violations.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
const fsRoot = tempDir("cg-conversations-list-");
process.env.CG_FS_ROOT = fsRoot;
const { saveSettings } = await import("../src/config/settings.js");
// Plain JavaScript modules: their inferred parameter types are narrower than what they accept.
const { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta }: Record<string, any> = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { recordUsage }: Record<string, any> = await import("../src/gateway/usage.js");
const { conversationKindForChannel, pathForConversation }: Record<string, any> = await import("../public/admin-routes.js");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const ADMIN = "U_CL_ADMIN";
const RUN_KEY = "cg-run-key-never-shown-7d41a9";
const COMPOSIO_SECRET = "composio-channel-secret-never-shown-31c8";
const MAKE_SECRET = "make-toolbox-secret-never-shown-90af";

const shared = path.join(fsRoot, "shared-project");
mkdirSync(shared);

// Three chat systems' channels (one capability each), a group, an archived channel and two
// channels sharing a working folder; three chat systems' direct messages on each template.
const CHANNELS = [
  { id: "C_CL_GENERAL", name: "general-cl", platform: "slack", type: "channel", meta: { allowBash: true, autoMode: true, allowNetwork: true, composioToken: COMPOSIO_SECRET, makeToolboxUrl: "https://eu1.make.com/mcp/server/toolbox-fixture", makeToolboxKey: MAKE_SECRET }, cost: 12.4 },
  { id: "teams:19:cl-ops@thread.tacv2", name: "ops-cl", platform: "msteams", type: "channel", meta: { allowBash: true, autoMode: true, allowNetwork: true }, cost: 3.2 },
  { id: "gchat:spaces/AAAACLDS", name: "design-cl", platform: "googlechat", type: "channel", meta: { allowBash: true, autoMode: true, allowNetwork: true }, cost: 2.6 },
  { id: "C_CL_ADMINS", name: "admins-cl", platform: "slack", type: "channel", meta: { adminMode: true } },
  { id: "C_CL_GROUP", name: "mpdm-cl", platform: "slack", type: "mpim", meta: {} },
  { id: "C_CL_OLD", name: "old-cl", platform: "slack", type: "channel", meta: { archived: true } },
  { id: "C_CL_SHARED_A", name: "shared-a-cl", platform: "slack", type: "channel", meta: { workDir: shared } },
  { id: "C_CL_SHARED_B", name: "shared-b-cl", platform: "slack", type: "channel", meta: { workDir: shared } },
];
const DMS = [
  { id: "D_CL_ANA", user: "U_CL_ANA", userName: "Ana Member", platform: "slack", template: "user", meta: {}, cost: 1.6 },
  { id: "teams:a:cl-bo", user: "29:cl-bo", userName: "Bo Member", platform: "msteams", template: "user", meta: {}, cost: 1.7 },
  { id: "gchat:spaces/DMCLCY", user: "cl-cy@example.com", userName: "Cy Member", platform: "googlechat", template: "user", meta: {}, cost: 1.8 },
  { id: "D_CL_DEV", user: "U_CL_DEV", userName: "Dev Custom", platform: "slack", template: "custom", meta: { allowBash: true } },
];

async function fixtures() {
  for (const c of CHANNELS) {
    const entry = await upsertChannelEntry(c.id, { name: c.name, type: c.type, isDM: false, platform: c.platform });
    await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: c.id, name: c.name, type: c.type, isDM: false, platform: c.platform }), ...c.meta });
    if (c.cost) await recordUsage({ channelId: c.id, slug: entry.slug, authorId: ADMIN, engine: "claude", model: "claude-opus-5-5", result: { usage: { input_tokens: 10, output_tokens: 5 }, costUSD: c.cost, durationMs: 1_000 } });
  }
  for (const d of DMS) {
    await setUser(d.user, { name: d.userName, approved: true, platform: d.platform });
    const entry = await upsertChannelEntry(d.id, { name: `dm-${d.user}`, type: "im", isDM: true, platform: d.platform });
    await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: d.id, name: `dm-${d.user}`, type: "im", isDM: true, platform: d.platform }), dmUserId: d.user, template: d.template, ...d.meta });
    if (d.cost) await recordUsage({ channelId: d.id, slug: entry.slug, authorId: d.user, engine: "codex", model: "gpt-6.2-sol", result: { usage: { input_tokens: 10, output_tokens: 5 }, costUSD: d.cost, durationMs: 1_000 } });
  }
}

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-conversations-fixture", apiKey: RUN_KEY });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource: overlaySource(), slack: { snapshot: () => ({ connected: true, status: "connected", user: "conversations-fixture" }), getClient: () => null } });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });
  const get = async (pathName: string) => (await fetch(`${base}${pathName}`, { headers: { cookie } })).json() as Promise<any>;
  const browser = await launchBrowser(t);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const violations = await cspCollector(page);
  // Members of a channel and the connection catalog are the editor's, not the list's: answered here.
  await page.route(/\/api\/channels\/[^/]+\/members$/, (route: any) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ members: [] }) }));
  await page.route(/\/api\/mcp\/available/, (route: any) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ servers: [] }) }));
  // Every request a release page makes names the revision it runs (X-CG-UI-Client); every API
  // request of the tab is recorded with its CSRF marker.
  const kit: { method: string; path: string; request: string | undefined }[] = [];
  const all: { method: string; path: string; request: string | undefined }[] = [];
  page.on("request", (request: any) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return;
    const headers = request.headers();
    const entry = { method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"] };
    all.push(entry);
    if (headers["x-cg-ui-client"]) kit.push(entry);
  });
  return { base, cookie, get, page, context, errors, violations, kit, all };
}

const LIST_READS = ["/api/channels", "/api/dms", "/api/settings", "/api/dashboard?range=last30"];
const isListRead = (request: { method: string; path: string }) => request.method === "GET" && LIST_READS.includes(request.path);
const rowOf = (page: any, key: string) => page.locator(`#channel-list a.conv-item[data-conv="${key}"]`);
const listRows = (page: any) => page.locator("#channel-list > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.matches("a.conv-item")
  ? { row: node.querySelector(".conv-nm strong").textContent, sub: node.querySelector(".conv-nm small:not(.conv-conflict-text)")?.textContent ?? "",
      dot: [...node.querySelector(".capdot").classList].find((name: string) => name.startsWith("cap-")), href: node.getAttribute("href"),
      cost: node.querySelector(".conv-cost")?.textContent ?? "", active: node.classList.contains("active"), conflict: node.classList.contains("workdir-conflict") }
  : { [node.classList.contains("list-group") ? "group" : "empty"]: node.textContent }));
// A row's shape: its elements and classes, without the capability and state classes.
const shapeOf = (page: any, key: string) => rowOf(page, key).evaluate((row: any) => {
  const shape = (node: any): any => ({ tag: node.localName, classes: [...node.classList].filter((name: string) => !/^cap-|^active$/.test(name)), children: [...node.children].map(shape) });
  return shape(row);
});

test("Conversations list is a release page: three chat systems' channels and direct messages, filters, templates, the shell's editor and selection", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  await fixtures();
  const f = await adminApp(t);
  const { page } = f;
  const settings = await f.get("/api/settings");
  const templateDot = (template: string) => (settings.dmTemplates?.[template]?.adminMode ? "cap-full" : settings.dmTemplates?.[template]?.allowBash || settings.dmTemplates?.[template]?.autoMode ? "cap-worker" : "cap-read");

  await page.goto(`${f.base}/conversations`);
  await page.waitForSelector("#view-channels.active #channel-list a.conv-item");
  assert.equal(await page.title(), "Conversations — ChannelGate");
  assert.equal(await page.getAttribute('.nav-item[data-view="channels"]', "href"), "/conversations");
  // The list leads the section; the shell's editor pane is beside it, saying nothing is open.
  assert.deepEqual(await page.locator("#view-channels > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.className)), ["list-pane", "detail-pane"]);
  assert.match(await page.textContent("#channel-detail"), /Select a conversation on the left to edit its settings\./);
  // The toolbar, as the legacy section carried it.
  assert.equal(await page.getAttribute("#channel-search", "placeholder"), "Search conversations…");
  assert.equal(await page.getAttribute("#conv-seg", "aria-label"), "Conversation filter");
  assert.deepEqual(await page.locator("#conv-seg button").evaluateAll((buttons: any[]) => buttons.map((b) => [b.dataset.seg, b.textContent, b.classList.contains("on"), b.getAttribute("aria-pressed")])),
    [["all", "All", true, "true"], ["channels", "Channels", false, "false"], ["dms", "DMs", false, "false"], ["templates", "Templates", false, "false"]]);
  assert.deepEqual(await page.locator("#conv-source option").evaluateAll((options: any[]) => options.map((o) => [o.value, o.textContent, o.selected])),
    [["all", "All sources", true], ["googlechat", "Google Chat", false], ["slack", "Slack", false], ["msteams", "Teams", false]]);
  assert.equal(await page.textContent('label[for="conv-source"]'), "Source");

  // The costs arrive after the lists (read once, best-effort).
  await page.waitForSelector(`#channel-list a[data-conv="ch:C_CL_GENERAL"] .conv-cost`);
  const answer = await f.get("/api/channels");
  const kindOf = (id: string) => conversationKindForChannel(answer.channels.find((c: any) => c.channelId === id));
  assert.deepEqual(await listRows(page), [
    { group: "Channels" },
    { row: "#admins-cl", sub: "Admin · unrestricted network", dot: "cap-full", href: "/conversations/channel/C_CL_ADMINS", cost: "", active: false, conflict: false },
    { row: "#design-cl", sub: "Worker · Auto · approved-domain network", dot: "cap-worker", href: pathForConversation(kindOf(CHANNELS[2].id), CHANNELS[2].id), cost: "$3", active: false, conflict: false },
    { row: "#general-cl", sub: "Worker · Auto · approved-domain network", dot: "cap-worker", href: "/conversations/channel/C_CL_GENERAL", cost: "$12", active: false, conflict: false },
    { row: "#mpdm-cl", sub: "Read-only", dot: "cap-read", href: "/conversations/group/C_CL_GROUP", cost: "", active: false, conflict: false },
    { row: "#old-cl", sub: "Archived", dot: "cap-read", href: "/conversations/channel/C_CL_OLD", cost: "", active: false, conflict: false },
    { row: "#ops-cl", sub: "Worker · Auto · approved-domain network", dot: "cap-worker", href: pathForConversation(kindOf(CHANNELS[1].id), CHANNELS[1].id), cost: "$3", active: false, conflict: false },
    { row: "#shared-a-cl", sub: "Read-only", dot: "cap-read", href: "/conversations/channel/C_CL_SHARED_A", cost: "", active: false, conflict: true },
    { row: "#shared-b-cl", sub: "Read-only", dot: "cap-read", href: "/conversations/channel/C_CL_SHARED_B", cost: "", active: false, conflict: true },
    { group: "Direct messages" },
    { row: "Ana Member", sub: "User template", dot: templateDot("user"), href: "/conversations/dm/D_CL_ANA", cost: "$2", active: false, conflict: false },
    { row: "Bo Member", sub: "User template", dot: templateDot("user"), href: pathForConversation("dm", DMS[1].id), cost: "$2", active: false, conflict: false },
    { row: "Cy Member", sub: "User template", dot: templateDot("user"), href: pathForConversation("dm", DMS[2].id), cost: "$2", active: false, conflict: false },
    { row: "Dev Custom", sub: "Custom", dot: "cap-worker", href: "/conversations/dm/D_CL_DEV", cost: "", active: false, conflict: false },
  ]);
  // Each chat system's channel, and each one's direct message, renders the same row.
  const channelShape = await shapeOf(page, "ch:C_CL_GENERAL");
  for (const id of [CHANNELS[1].id, CHANNELS[2].id]) assert.deepEqual(await shapeOf(page, `ch:${id}`), channelShape, id);
  const dmShape = await shapeOf(page, "dm:D_CL_ANA");
  for (const id of [DMS[1].id, DMS[2].id]) assert.deepEqual(await shapeOf(page, `dm:${id}`), dmShape, id);
  // The capability dot is drawn by the release's stylesheet, in the shell's colours.
  const colour = (key: string) => rowOf(page, key).locator(".capdot").evaluate((dot: any) => globalThis.getComputedStyle(dot).backgroundColor);
  const vars = await page.evaluate(() => Object.fromEntries(["--cap-read", "--cap-worker", "--cap-full"].map((name) => {
    const probe = globalThis.document.createElement("span");
    probe.style.setProperty("background-color", `var(${name})`);
    globalThis.document.body.append(probe);
    const value = globalThis.getComputedStyle(probe).backgroundColor;
    probe.remove();
    return [name, value];
  })));
  assert.equal(await colour("ch:C_CL_GENERAL"), vars["--cap-worker"]);
  assert.equal(await colour("ch:C_CL_ADMINS"), vars["--cap-full"]);
  assert.equal(await colour("ch:C_CL_OLD"), vars["--cap-read"]);

  // Linked working folders: both rows say so, by title, words and mark.
  for (const [key, other] of [["ch:C_CL_SHARED_A", "#shared-b-cl"], ["ch:C_CL_SHARED_B", "#shared-a-cl"]]) {
    assert.equal(await rowOf(page, key).getAttribute("title"), `Working folder setup is linked with ${other}`);
    assert.equal(await rowOf(page, key).locator(".conv-conflict-text").textContent(), "Linked folder setup");
    assert.equal(await rowOf(page, key).locator(".conv-conflict-mark").getAttribute("aria-label"), "Linked working folder");
  }
  assert.equal(await rowOf(page, "ch:C_CL_GENERAL").getAttribute("class"), "list-item conv-item");

  // Search: by channel name, by a person's name, and nothing.
  await page.fill("#channel-search", "OPS");
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#channel-list a.conv-item").length === 1);
  assert.deepEqual(await listRows(page).then((rows: any[]) => rows.map((row) => row.row ?? row.group ?? row.empty)), ["Channels", "#ops-cl", "Direct messages", "No DMs match."]);
  await page.fill("#channel-search", "cy mem");
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#channel-list a.conv-item").length === 1);
  assert.deepEqual(await listRows(page).then((rows: any[]) => rows.map((row) => row.row ?? row.group ?? row.empty)), ["Channels", "No channels match.", "Direct messages", "Cy Member"]);
  await page.fill("#channel-search", "");
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#channel-list a.conv-item").length === 12);

  // Source: one chat system's channels and direct messages at a time.
  const names = async () => (await listRows(page)).filter((row: any) => row.row).map((row: any) => row.row);
  for (const [source, expected] of [["msteams", ["#ops-cl", "Bo Member"]], ["googlechat", ["#design-cl", "Cy Member"]]] as const) {
    await page.selectOption("#conv-source", source);
    await page.waitForFunction((count: number) => globalThis.document.querySelectorAll("#channel-list a.conv-item").length === count, expected.length);
    assert.deepEqual(await names(), expected, source);
  }
  await page.selectOption("#conv-source", "slack");
  await page.waitForFunction(() => globalThis.document.querySelectorAll("#channel-list a.conv-item").length === 8);
  await page.selectOption("#conv-source", "all");

  // Segments: Channels, DMs, then Templates (their own addresses, no search or source filter).
  await page.click('#conv-seg [data-seg="channels"]');
  await page.waitForFunction(() => globalThis.document.querySelector('#conv-seg [data-seg="channels"]')?.classList.contains("on"));
  assert.deepEqual((await listRows(page)).filter((row: any) => row.group).map((row: any) => row.group), ["Channels"]);
  await page.click('#conv-seg [data-seg="dms"]');
  await page.waitForFunction(() => globalThis.document.querySelector('#conv-seg [data-seg="dms"]')?.getAttribute("aria-pressed") === "true");
  assert.deepEqual((await listRows(page)).filter((row: any) => row.group).map((row: any) => row.group), ["Direct messages"]);
  await page.click('#conv-seg [data-seg="templates"]');
  await page.waitForURL("**/conversations/template/channel");
  await page.locator(".conversation-template").waitFor();
  assert.deepEqual(await listRows(page), [
    { row: "New channel template", sub: "", dot: "cap-accent", href: "/conversations/template/channel", cost: "", active: true, conflict: false },
    { row: "User DM template", sub: "", dot: "cap-accent", href: "/conversations/template/user", cost: "", active: false, conflict: false },
    { row: "Admin DM template", sub: "", dot: "cap-accent", href: "/conversations/template/admin", cost: "", active: false, conflict: false },
  ]);
  assert.equal(await page.locator("#conv-source").isVisible(), false);
  assert.equal(await page.locator("#channel-search").isVisible(), false);
  await rowOf(page, "tpl:admin").click();
  await page.waitForURL("**/conversations/template/admin");
  await page.waitForFunction(() => globalThis.document.querySelector(".conversation-template h2")?.textContent === "Admin DM template");
  assert.equal(await rowOf(page, "tpl:admin").getAttribute("class"), "list-item conv-item active");
  // Leaving Templates closes the template and shows the chosen kind.
  await page.click('#conv-seg [data-seg="all"]');
  await page.waitForURL(/\/conversations$/);
  assert.equal(await page.locator("#conv-source").isVisible(), true);
  assert.match(await page.textContent("#channel-detail"), /Select a conversation on the left/);
  assert.equal((await listRows(page)).filter((row: any) => row.group).length, 2);

  // A row opens the shell's editor at the row's address, and is the active row.
  await rowOf(page, "ch:C_CL_GENERAL").click();
  await page.waitForURL("**/conversations/channel/C_CL_GENERAL");
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail .ch-name")?.textContent === "#general-cl");
  assert.equal(await rowOf(page, "ch:C_CL_GENERAL").getAttribute("class"), "list-item conv-item active");
  // A modified click is the browser's: the row opens in a new tab, this one stays.
  const opened = f.context.waitForEvent("page");
  await rowOf(page, "dm:D_CL_ANA").click({ modifiers: ["Control"] });
  const tab = await opened;
  await tab.close();
  assert.equal(new URL(page.url()).pathname, "/conversations/channel/C_CL_GENERAL");

  // Unsaved edits: Cancel keeps the open conversation, Discard moves.
  await page.click('#channel-detail .subtab[data-pane="runtime"]');
  await page.selectOption("#channel-detail .ch-effort", "low");
  await page.locator("#channel-detail .detail-savebar").waitFor();
  await rowOf(page, "ch:C_CL_ADMINS").click();
  await page.locator("#confirm-modal:not([hidden])").waitFor();
  assert.equal(await page.textContent("#confirm-title"), "Discard unsaved changes?");
  await page.click("#confirm-cancel");
  assert.equal(new URL(page.url()).pathname, "/conversations/channel/C_CL_GENERAL");
  assert.equal(await rowOf(page, "ch:C_CL_GENERAL").getAttribute("class"), "list-item conv-item active");
  assert.equal(await page.inputValue("#channel-detail .ch-effort"), "low");

  // A saved channel re-reads both lists (the folder warnings may move).
  const before = f.kit.length;
  const saved = page.waitForResponse((response: any) => response.url().endsWith("/api/channels/C_CL_GENERAL/meta") && response.request().method() === "PUT");
  await page.click("#channel-detail .save-channel");
  const savedResponse = await saved;
  assert.equal(savedResponse.status(), 200, await savedResponse.text());
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail .detail-savebar .msg")?.textContent === "Saved");
  await page.waitForFunction((count: number) => (globalThis as any).document.querySelectorAll("#channel-list a.conv-item").length === count, 12);
  // The list's own reads (the open editor reads and writes its conversation's addresses too).
  const reread = () => f.kit.slice(before).filter(isListRead).map((request) => request.path);
  for (let i = 0; i < 50 && !(reread().includes("/api/channels") && reread().includes("/api/dms")); i++) await page.waitForTimeout(100);
  assert.deepEqual(reread().sort(), ["/api/channels", "/api/dms"], "only the two lists, no settings and no second cost read");

  // Discard moves; Back reopens the previous conversation.
  await page.click('#channel-detail .subtab[data-pane="runtime"]');
  await page.selectOption("#channel-detail .ch-effort", "high");
  await rowOf(page, "ch:C_CL_ADMINS").click();
  await page.locator("#confirm-modal:not([hidden])").waitFor();
  await page.click("#confirm-ok");
  await page.waitForURL("**/conversations/channel/C_CL_ADMINS");
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail .ch-name")?.textContent === "#admins-cl");
  await page.goBack();
  await page.waitForURL("**/conversations/channel/C_CL_GENERAL");
  await page.waitForFunction(() => globalThis.document.querySelector('#channel-list a[data-conv="ch:C_CL_GENERAL"]')?.classList.contains("active"));

  // A namespaced id (Teams, Google Chat) has its own address too, and a reload reopens it.
  await rowOf(page, `ch:${CHANNELS[1].id}`).click();
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail .ch-name")?.textContent === "#ops-cl");
  assert.equal(await rowOf(page, `ch:${CHANNELS[1].id}`).getAttribute("class"), "list-item conv-item active");
  assert.equal(new URL(page.url()).pathname, "/conversations/channel/teams:19:cl-ops@thread.tacv2");
  await page.reload();
  await page.waitForFunction((key: string) => globalThis.document.querySelector(`#channel-list a[data-conv="${key}"]`)?.classList.contains("active"), `ch:${CHANNELS[1].id}`);
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail .ch-name")?.textContent === "#ops-cl");
  assert.equal(new URL(page.url()).pathname, "/conversations/channel/teams:19:cl-ops@thread.tacv2");
  await rowOf(page, `dm:${DMS[2].id}`).click();
  await page.waitForURL("**/conversations/dm/gchat:spaces%2FDMCLCY");
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail h2")?.textContent === "Cy Member");
  await page.goto(`${f.base}/conversations/dm/${encodeURIComponent(DMS[1].id)}`);
  await page.waitForFunction((key: string) => globalThis.document.querySelector(`#channel-list a[data-conv="${key}"]`)?.classList.contains("active"), `dm:${DMS[1].id}`);
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail h2")?.textContent === "Bo Member");
  assert.equal(new URL(page.url()).pathname, "/conversations/dm/teams:a:cl-bo", "the address is written back in its canonical form");

  // A direct message's template saved in the editor repaints its row in place.
  await rowOf(page, "dm:D_CL_ANA").click();
  await page.waitForURL("**/conversations/dm/D_CL_ANA");
  await page.selectOption("#channel-detail .dm-template", "admin");
  const dmSaved = page.waitForResponse((response: any) => response.url().endsWith("/api/dms/D_CL_ANA") && response.request().method() === "PUT");
  await page.click("#channel-detail .save-changes");
  assert.equal((await dmSaved).status(), 200);
  await page.waitForFunction(() => globalThis.document.querySelector('#channel-list a[data-conv="dm:D_CL_ANA"] small')?.textContent === "Admin template");
  assert.equal((await listRows(page)).find((row: any) => row.row === "Ana Member").dot, templateDot("admin"));

  // A conversation's own address opens the list with that row active and its editor.
  await page.goto(`${f.base}/conversations/dm/D_CL_DEV`);
  await page.waitForFunction(() => globalThis.document.querySelector('#channel-list a[data-conv="dm:D_CL_DEV"]')?.classList.contains("active"));
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail h2")?.textContent === "Dev Custom");

  // Every request of the page carries the CSRF marker and its revision; the costs were read once
  // per load; the editors' writes carry the marker too.
  assert.ok(f.kit.length > 0, "the page made its own requests");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  assert.deepEqual([...new Set(f.kit.filter(isListRead).map((request) => request.path))].sort(), ["/api/channels", "/api/dashboard?range=last30", "/api/dms", "/api/settings"]);
  assert.equal(f.kit.filter((request) => request.path === "/api/dashboard?range=last30").length, 4, "once per page load (four loads)");
  for (const request of f.all.filter((entry) => entry.method !== "GET")) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);

  // No secret in the page or in an answer the list reads; no inline style in the list.
  const html = await page.content();
  for (const secret of [RUN_KEY, COMPOSIO_SECRET, MAKE_SECRET]) {
    assert.ok(!html.includes(secret), "a secret is never in the page");
    for (const pathName of ["/api/channels", "/api/dms", "/api/settings", "/api/dashboard?range=last30"]) {
      assert.ok(!JSON.stringify(await f.get(pathName)).includes(secret), `nor in ${pathName}`);
    }
  }
  const general = (await f.get("/api/channels")).channels.find((c: any) => c.channelId === "C_CL_GENERAL");
  assert.equal(general.meta.hasComposioToken, true, "a listing says only that the secret is set");
  assert.deepEqual(await page.locator("#view-channels .list-pane [style], #view-channels .list-pane[style]").count(), 0, "no inline style in the list");
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
});

test("Conversations list: a failed read says so in the list, and the rest of the dashboard still works", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const f = await adminApp(t);
  const { page } = f;
  await page.route(/\/api\/dms$/, (route: any) => route.request().headers()["x-cg-ui-client"]
    ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "the store is unavailable" }) })
    : route.continue());
  await page.goto(`${f.base}/conversations`);
  await page.waitForSelector('#channel-list [role="alert"]');
  assert.match(await page.textContent("#channel-list"), /^Could not load conversations: /);
  await page.click('.nav-item[data-view="users"]');
  await page.waitForFunction(() => globalThis.document.getElementById("view-users")?.classList.contains("active"));
  assert.deepEqual(await f.violations.violations(), []);
  assert.deepEqual(f.errors, []);
});

test("Conversations list: a first mount that fails once is retried into a working list beside the shell's editor", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  await fixtures();
  const f = await adminApp(t);
  const { page } = f;
  // The release manifest the kit loads the page from answers 503 once (a restart or network blip).
  let failed = 0;
  await page.route(/\/ui\/[^/]+\/release\.json$/, (route: any) => (failed++ === 0 ? route.fulfill({ status: 503, body: "" }) : route.continue()));
  await page.goto(`${f.base}/conversations`);
  await page.waitForSelector("#view-channels.active #channel-list a.conv-item");
  assert.ok(failed >= 2, "the first mount failed and a later one loaded the page");
  // The retried page sits where the failed one would have, beside the shell's editor pane, and the
  // notice the failure left is gone.
  await page.waitForFunction(() => !globalThis.document.querySelector("#view-channels > [data-page-unavailable]"));
  assert.deepEqual(await page.locator("#view-channels > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.className)), ["list-pane", "detail-pane"]);
  // A row opens the editor and is the active row; the list repaints for the shell.
  await rowOf(page, "ch:C_CL_GENERAL").click();
  await page.waitForURL("**/conversations/channel/C_CL_GENERAL");
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail .ch-name")?.textContent === "#general-cl");
  assert.equal(await rowOf(page, "ch:C_CL_GENERAL").getAttribute("class"), "list-item conv-item active");
  await page.click('#conv-seg [data-seg="templates"]');
  await page.waitForURL("**/conversations/template/channel");
  assert.equal(await rowOf(page, "tpl:channel").getAttribute("class"), "list-item conv-item active");
  assert.deepEqual(await f.violations.violations(), []);
  assert.deepEqual(f.errors, []);
});

// ADMIN-CONVS-RELEASE-06 (QA qa073): the page's own MODULE fails to load, not the manifest. A
// browser remembers a module whose fetch failed by its address for the life of the tab, so the next
// visit must ask for it under a fresh one or the notice never goes.
test("Conversations list: a page module that could not be fetched loads on the next visit, without a reload", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  await fixtures();
  const f = await adminApp(t);
  const { page } = f;
  let blocking = true;
  const asked: string[] = [];
  await page.route(/\/ui\/[^/]+\/admin-pages\/channels\.js(?:\?.*)?$/, (route: any) => {
    asked.push(new URL(route.request().url()).search);
    return blocking ? route.abort("blockedbyclient") : route.continue();
  });
  await page.goto(`${f.base}/users`);
  await page.click('.nav-item[data-view="channels"]');
  await page.waitForSelector('#view-channels > [data-page-unavailable]', { state: "attached" });
  assert.deepEqual(await page.locator("#view-channels > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.id || node.className)), ["hint"]);
  blocking = false;
  await page.click('.nav-item[data-view="users"]');
  await page.click('.nav-item[data-view="channels"]');
  await page.waitForSelector("#view-channels.active #channel-list a.conv-item");
  await page.waitForFunction(() => !globalThis.document.querySelector("#view-channels > [data-page-unavailable]"));
  assert.deepEqual(await page.locator("#view-channels > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.className)), ["list-pane", "detail-pane"]);
  assert.equal(asked[0], "", "the first request is the module's own address");
  assert.match(asked.at(-1) ?? "", /^\?retry=\d+$/, "a later one names its attempt, so the browser fetches it again");
  await rowOf(page, "ch:C_CL_GENERAL").click();
  await page.waitForURL("**/conversations/channel/C_CL_GENERAL");
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail .ch-name")?.textContent === "#general-cl");
  assert.equal(await rowOf(page, "ch:C_CL_GENERAL").getAttribute("class"), "list-item conv-item active");
});

test("Conversations list: a failed mount says so, and the next visit mounts the list and its editor pane", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  await fixtures();
  const f = await adminApp(t);
  const { page } = f;
  // The release manifest fails while the dashboard boots on another view, then answers.
  let failing = true;
  await page.route(/\/ui\/[^/]+\/release\.json$/, (route: any) => (failing ? route.fulfill({ status: 503, body: "" }) : route.continue()));
  await page.goto(`${f.base}/users`);
  await page.waitForSelector('#view-channels > [data-page-unavailable]', { state: "attached" });
  assert.deepEqual(await page.locator("#view-channels > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.id || node.className)), ["hint"]);
  failing = false;
  await page.click('.nav-item[data-view="channels"]');
  await page.waitForSelector("#view-channels.active #channel-list a.conv-item");
  await page.waitForFunction(() => !globalThis.document.querySelector("#view-channels > [data-page-unavailable]"));
  assert.deepEqual(await page.locator("#view-channels > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.className)), ["list-pane", "detail-pane"]);
  await rowOf(page, "dm:D_CL_ANA").click();
  await page.waitForURL("**/conversations/dm/D_CL_ANA");
  await page.waitForFunction(() => globalThis.document.querySelector("#channel-detail h2")?.textContent === "Ana Member");
  assert.equal(await rowOf(page, "dm:D_CL_ANA").getAttribute("class"), "list-item conv-item active");
  assert.deepEqual(await f.violations.violations(), []);
  assert.deepEqual(f.errors, []);
});
