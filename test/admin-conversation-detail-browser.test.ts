// Admin → Conversations, the open conversation's editors as part of the dashboard release
// (ui/admin-pages/channels/*-editor.ts, on the Conversations page), in a real Chromium on the real
// admin web app with the working tree's release, under the narrowed admin CSP:
//
//   - a channel's editor on three chat systems (Slack, Microsoft Teams, Google Chat) renders the
//     same card, tab for tab and control for control; only the chat system's own name in the
//     Named members help differs, as the roster it reads is that chat system's;
//   - a direct message's editor renders the same on the three chat systems too, and a conversation
//     template's editor saves only what changed against the settings version it painted from;
//   - the legacy browser tests' editor assertions carried over where the release must prove them
//     itself: the working-folder reset and its Save (test/channel-workdir-ui.test.js, whose
//     fixture ran the legacy editor's code), the monthly limit sent and cleared, a failed save
//     keeping the pending edit, the skill picker's own Add and Remove actions
//     (test/skill-assignment-browser.test.js), the lazy Memory and Instructions tabs with their
//     own Save, and the Make toolbox's write-only key;
//   - the agent directory profile is drawn once the settings layer shows its settings and saved
//     with the card; a gateway that answers no workspace or directory views keeps today's
//     controls and sends no profile (src/web/admin-config-door.ts);
//   - per-channel secrets stay write-only: no stored token, Make key or environment value in the
//     page, in an input or in any answer the tab read, only has/last4;
//   - every request the release makes, read or write, carries X-CG-Request; no inline style
//     attribute anywhere in the editor; no page error and zero CSP violations.
// The other legacy editor suites (channel management, budgets, licenses, engine picker, named
// members, templates, MCP selection, skills, linked folders, runtime, VPN) run unchanged against
// this release: their selectors are the editors' class names, which the release keeps.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { ensureTestEnv, tempDir, testLicenseEnv } from "./helpers.js";

ensureTestEnv();
testLicenseEnv();
delete process.env.ADMIN_PASSWORD;
delete process.env.CG_API_KEY;
const fsRoot = tempDir("cg-conversation-detail-");
process.env.CG_FS_ROOT = fsRoot;
const { saveSettings } = await import("../src/config/settings.js");
// Plain JavaScript modules: their inferred parameter types are narrower than what they accept.
const { setUser, upsertChannelEntry, saveChannelMeta, defaultChannelMeta, getChannelMeta, getChannelEntry }: Record<string, any> = await import("../src/config/store.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const ADMIN = "U_CD_ADMIN";
const RUN_KEY = "cg-run-key-never-shown-5e19c2";
const COMPOSIO_SECRET = "composio-detail-secret-never-shown-77b1";
const MAKE_SECRET = "make-detail-secret-never-shown-c4d2";
const ENV_SECRET = "sbp_detail_env_secret_never_shown_0f3e";
const SECRETS = [RUN_KEY, COMPOSIO_SECRET, MAKE_SECRET, ENV_SECRET];

const project = path.join(fsRoot, "detail-project");
mkdirSync(project);
// One catalog skill for the picker to offer, from a folder source.
const skillSource = tempDir("cg-conversation-detail-skills-");
mkdirSync(path.join(skillSource, "detail-picker-skill"));
writeFileSync(path.join(skillSource, "detail-picker-skill", "SKILL.md"), "---\nname: detail-picker-skill\ndescription: Conversation editor browser fixture.\n---\n\n# detail-picker-skill\n");

// One channel per chat system, each with the same settings; the Slack one also holds the shared
// Composio token, a Make toolbox and (written through the editor's own endpoint) an environment
// secret. A direct message per chat system, one custom.
const CHANNELS = [
  { id: "C_CD_SLACK", name: "detail-slack", platform: "slack", label: "Slack", meta: { allowBash: true, allowNetwork: true, workDir: project, composioToken: COMPOSIO_SECRET, makeToolboxUrl: "https://eu1.make.com/mcp/server/detail-fixture", makeToolboxKey: MAKE_SECRET, approvedTools: ["Bash"] } },
  { id: "teams:19:cd-ops@thread.tacv2", name: "detail-teams", platform: "msteams", label: "Microsoft Teams", meta: { allowBash: true, allowNetwork: true, approvedTools: ["Bash"] } },
  { id: "gchat:spaces/AAAACDGC", name: "detail-gchat", platform: "googlechat", label: "Google Chat", meta: { allowBash: true, allowNetwork: true, approvedTools: ["Bash"] } },
];
const DMS = [
  { id: "D_CD_ANA", user: "U_CD_ANA", userName: "Ana Detail", platform: "slack", template: "user", meta: {} },
  { id: "teams:a:cd-bo", user: "29:cd-bo", userName: "Bo Detail", platform: "msteams", template: "user", meta: {} },
  { id: "gchat:spaces/DMCDCY", user: "cd-cy@example.com", userName: "Cy Detail", platform: "googlechat", template: "user", meta: {} },
  { id: "D_CD_DEV", user: "U_CD_DEV", userName: "Dev Detail", platform: "slack", template: "custom", meta: { allowBash: true, model: "" } },
];

async function fixtures() {
  for (const c of CHANNELS) {
    const entry = await upsertChannelEntry(c.id, { name: c.name, type: "channel", isDM: false, platform: c.platform });
    await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: c.id, name: c.name, type: "channel", isDM: false, platform: c.platform }), ...c.meta });
  }
  for (const d of DMS) {
    await setUser(d.user, { name: d.userName, approved: true, platform: d.platform });
    const entry = await upsertChannelEntry(d.id, { name: `dm-${d.user}`, type: "im", isDM: true, platform: d.platform });
    await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId: d.id, name: `dm-${d.user}`, type: "im", isDM: true, platform: d.platform }), dmUserId: d.user, template: d.template, ...d.meta });
  }
}

async function adminApp(t: any) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-detail-fixture", apiKey: RUN_KEY });
  await setUser(ADMIN, { name: "Fixture administrator", isAdmin: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount(ADMIN));
  const createApp = createWebApp as (options: Record<string, unknown>) => ReturnType<typeof createWebApp>;
  const app = createApp({ uiSource: overlaySource(), slack: { snapshot: () => ({ connected: true, status: "connected", user: "detail-fixture" }), getClient: () => null } });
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
  // A channel's live roster is its chat system's: answered here with the same two people for each,
  // named by the chat system the conversation is on.
  await page.route(/\/api\/channels\/[^/]+\/members$/, (route: any) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/")[3]);
    const channel = CHANNELS.find((c) => c.id === id);
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      platformLabel: channel?.label ?? "",
      members: [{ id: "U_MEMBER_ONE", name: "Member One", approved: true }, { id: "U_STRANGER", name: "Stranger" }],
    }) });
  });
  await page.route(/\/api\/mcp\/available/, (route: any) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ servers: [] }) }));
  // Every API request of the tab with its CSRF marker; the release's carry its revision too. Every
  // JSON answer is kept, to prove no secret value rode one.
  const kit: { method: string; path: string; request: string | undefined }[] = [];
  const all: { method: string; path: string; request: string | undefined; body: string | null }[] = [];
  const answers: string[] = [];
  page.on("request", (request: any) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return;
    const headers = request.headers();
    const entry = { method: request.method(), path: url.pathname + url.search, request: headers["x-cg-request"], body: request.postData() };
    all.push(entry);
    if (headers["x-cg-ui-client"]) kit.push(entry);
  });
  page.on("response", async (response: any) => {
    if (!new URL(response.url()).pathname.startsWith("/api/") || !/json/.test(response.headers()["content-type"] || "")) return;
    try { answers.push(await response.text()); } catch { /* a closed page */ }
  });
  return { base, get, page, errors, violations, kit, all, answers };
}

const detail = "#channel-detail";
const open = async (page: any, key: string) => {
  await page.click(`#channel-list a.conv-item[data-conv="${key}"]`);
};
const waitText = (page: any, selector: string, text: string) =>
  page.waitForFunction(([s, value]: string[]) => globalThis.document.querySelector(s)?.textContent === value, [selector, text]);
// The editor card's shape: its elements, classes and the attributes a control is told by, never
// its words (each chat system names itself), the live roster's rows, what a stored token's
// inventory answered or the rows of the stored environment secrets.
const cardShape = (page: any) => page.locator(`${detail} > .card`).evaluate((card: any) => {
  const shape = (node: any): any => ({
    tag: node.localName,
    classes: [...node.classList].filter((name: string) => name !== "active"),
    // A token field shows a stored token's mask as text: the stored state, not the chat system.
    attrs: ["type", "data-pane", "data-cap", "placeholder"].map((name) => (name === "type" && node.parentElement?.querySelector(":scope > .reveal-btn") ? null : node.getAttribute(name))),
    children: node.matches(".ch-users, .ch-skills, .ch-licenses, .ch-harness-options, .cfg-skills, .ch-composio-inventory, .secret-list") ? [] : [...node.children].map(shape),
  });
  return shape(card);
});
// Where two shapes first differ, for a readable failure.
const difference = (a: any, b: any, at = "card"): string => {
  if (JSON.stringify(a) === JSON.stringify(b)) return "";
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return `${at}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const found = difference(a[key], b[key], `${at}.${key}`);
    if (found) return found;
  }
  return at;
};
const noInlineStyle = (page: any) => page.locator(`${detail} [style], ${detail}[style]`).count();

test("conversation editors are the release's: three chat systems, write-only secrets, saves, CSRF marker, no inline style and no CSP violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 300_000 }, async (t) => {
  await fixtures();
  const f = await adminApp(t);
  const { page } = f;

  await page.goto(`${f.base}/conversations`);
  await page.waitForSelector("#view-channels.active #channel-list a.conv-item");
  assert.deepEqual(await page.locator("#view-channels > *").evaluateAll((nodes: any[]) => nodes.map((node) => node.className)), ["list-pane", "detail-pane"]);
  assert.match(await page.textContent(detail), /Select a conversation on the left to edit its settings\./);
  assert.equal(await page.locator("template#channel-card").count(), 0, "the shell no longer carries the editor's template");

  // The Slack channel's environment secret, written through the editor's own write-only endpoint.
  const envStatus = await page.evaluate(async ({ id, value }: { id: string; value: string }) => (await fetch(`/api/channels/${encodeURIComponent(id)}/env/CD_TOKEN`, {
    method: "PUT", headers: { "content-type": "application/json", "x-cg-request": "1" }, body: JSON.stringify({ value }),
  })).status, { id: CHANNELS[0].id, value: ENV_SECRET });
  assert.equal(envStatus, 200);
  const sourceStatus = await page.evaluate(async (dir: string) => (await fetch("/api/skills/sources", {
    method: "POST", headers: { "content-type": "application/json", "x-cg-request": "1" }, body: JSON.stringify({ kind: "folder", url: dir, label: "Detail fixture source", mode: "auto" }),
  })).status, skillSource);
  assert.equal(sourceStatus, 201);
  // The list read its rows before that write: read them again, as an admin opening the page would.
  await page.reload();
  await page.waitForSelector("#view-channels.active #channel-list a.conv-item");

  // ── A channel on each chat system renders the same card ────────────────────────────────────
  const shapes: unknown[] = [];
  for (const channel of CHANNELS) {
    await open(page, `ch:${channel.id}`);
    await waitText(page, `${detail} .ch-name`, `#${channel.name}`);
    await page.waitForFunction(() => (globalThis.document.querySelector("#channel-detail .ch-users") as HTMLElement | null)?.dataset.ready === "1");
    assert.deepEqual(await page.locator(`${detail} .subtab`).evaluateAll((tabs: any[]) => tabs.map((tab) => [tab.dataset.pane, tab.textContent])), [
      ["access", "Access"], ["connections", "MCP Connections"], ["mcps", "Cloud MCP"], ["environment", "Environment tokens"],
      ["skills", "Skills"], ["runtime", "Runtime"], ["instructions", "Instructions"], ["memory", "Memory"],
    ]);
    // The mode pill, by class in the capability colours.
    assert.equal(await page.textContent(`${detail} .ch-mode`), "Worker · approved-domain network");
    assert.equal(await page.getAttribute(`${detail} .ch-mode`, "data-cap"), "worker");
    // The Named members help names the conversation's own chat system; the roster is its own.
    assert.match(await page.textContent(`${detail} .ch-users-help`), new RegExp(`Only current human members of this ${channel.label} conversation are shown\\.`));
    assert.deepEqual(await page.locator(`${detail} .ch-users input`).evaluateAll((inputs: any[]) => inputs.map((input) => [input.value, input.disabled])),
      [["U_MEMBER_ONE", false], ["U_STRANGER", true]]);
    for (const pane of ["connections", "mcps", "environment", "skills", "runtime", "access"]) {
      await page.click(`${detail} .subtab[data-pane="${pane}"]`);
      assert.equal(await page.locator(`${detail} .subpane.active`).getAttribute("data-pane"), pane);
    }
    assert.equal(await noInlineStyle(page), 0, `no inline style in ${channel.label}'s editor`);
    shapes.push(await cardShape(page));
  }
  // The Slack channel holds the shared token (its state line differs, not its controls).
  assert.equal(difference(shapes[1], shapes[2]), "", "Teams and Google Chat render the same card");
  assert.equal(difference(shapes[0], shapes[1]), "", "Slack renders the same card");

  // ── Write-only secrets: has/last4 only ─────────────────────────────────────────────────────
  await open(page, `ch:${CHANNELS[0].id}`);
  await waitText(page, `${detail} .ch-name`, "#detail-slack");
  await page.click(`${detail} .subtab[data-pane="connections"]`);
  assert.equal(await page.inputValue(`${detail} .ch-composio`), `••••••••${COMPOSIO_SECRET.slice(-4)}`);
  assert.equal(await page.inputValue(`${detail} .ch-make-toolbox-key`), `••••••••${MAKE_SECRET.slice(-4)}`);
  assert.equal(await page.inputValue(`${detail} .ch-make-toolbox-url`), "https://eu1.make.com/mcp/server/detail-fixture");
  assert.equal(await page.textContent(`${detail} .ch-make-toolbox-state`), "saved");
  await page.click(`${detail} .subtab[data-pane="environment"]`);
  await page.waitForFunction(() => /CD_TOKEN/.test(globalThis.document.querySelector("#channel-detail .ch-env-editor")?.textContent || ""));
  assert.equal(await page.textContent(`${detail} .channel-env-card .secret-state`), "1 set");
  const inputs = await page.locator(`${detail} input, ${detail} textarea`).evaluateAll((nodes: any[]) => nodes.map((node) => node.value));
  const html = await page.content();
  for (const secret of SECRETS) {
    assert.ok(!html.includes(secret), "a secret is never in the page");
    assert.ok(!inputs.some((value: string) => value.includes(secret)), "nor in a field");
  }
  const listed = (await f.get("/api/channels")).channels.find((c: any) => c.channelId === CHANNELS[0].id);
  assert.equal(listed.meta.hasComposioToken, true);
  assert.equal(listed.meta.hasMakeToolboxKey, true);

  // ── Runtime: the folder reset, the monthly limit and a failed save ─────────────────────────
  await page.click(`${detail} .subtab[data-pane="runtime"]`);
  assert.equal(await page.inputValue(`${detail} .ch-workdir`), project);
  assert.equal(await page.getAttribute(`${detail} .ch-workdir`, "placeholder"), "Default gateway folder");
  await page.click(`${detail} .ch-workdir-reset`);
  assert.equal(await page.inputValue(`${detail} .ch-workdir`), "");
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.classList.contains("ch-workdir")), true, "the reset field keeps focus");
  await page.locator(`${detail} .detail-savebar:not([hidden])`).waitFor();
  assert.equal(await page.textContent(`${detail} .detail-savebar .msg`), "Unsaved changes");
  assert.equal((await getChannelMeta((await getChannelEntry(CHANNELS[0].id)).slug)).workDir, project, "reset waits for Save");
  // A failed save keeps the saved folder and the pending edit.
  await page.route(/\/api\/channels\/C_CD_SLACK\/meta$/, (route: any) => (route.request().method() === "PUT"
    ? route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "connection lost" }) }) : route.continue()), { times: 1 });
  await page.click(`${detail} .save-channel`);
  await page.waitForFunction(() => /^Couldn't save: /.test(globalThis.document.querySelector("#channel-detail .detail-savebar .msg")?.textContent || ""));
  assert.equal(await page.inputValue(`${detail} .ch-workdir`), "");
  assert.equal((await getChannelMeta((await getChannelEntry(CHANNELS[0].id)).slug)).workDir, project);
  // Save sends the reset with the monthly limit and every runtime option as they stand.
  await page.fill(`${detail} .ch-monthly-spending-limit`, "2.50");
  const saved = page.waitForRequest((request: any) => request.url().endsWith("/api/channels/C_CD_SLACK/meta") && request.method() === "PUT");
  await page.click(`${detail} .save-channel`);
  const body = JSON.parse((await saved).postData());
  assert.equal(body.workDir, "");
  assert.equal(body.monthlySpendingLimitUSD, 2.5);
  assert.equal(body.allowNetwork, true);
  assert.equal(body.profile, "worker");
  for (const key of ["engine", "licensePool", "model", "effort", "skillRuntimeSwap", "memory", "extraFolders", "syncDriveFolder", "makeToolboxUrl", "composioTokenLabel"]) assert.ok(Object.hasOwn(body, key), key);
  for (const key of ["composioToken", "makeToolboxKey", "clearMakeToolbox", "allowedUsers", "env", "envVars"]) assert.ok(!Object.hasOwn(body, key), `${key} is not sent unless changed`);
  await waitText(page, `${detail} .detail-savebar .msg`, "Saved");
  const stored = await getChannelMeta((await getChannelEntry(CHANNELS[0].id)).slug);
  assert.equal(stored.workDir, "", "the accepted reset is stored");
  assert.equal(stored.monthlySpendingLimitUSD, 2.5);
  // "Saved" stays a moment, then the bar hides; resetting a folder that is already the default
  // stages nothing.
  await page.locator(`${detail} .detail-savebar`).waitFor({ state: "hidden" });
  await page.click(`${detail} .ch-workdir-reset`);
  await page.waitForTimeout(200);
  assert.equal(await page.locator(`${detail} .detail-savebar`).isHidden(), true);
  // The limit clears again without reopening.
  await page.fill(`${detail} .ch-monthly-spending-limit`, "");
  const cleared = page.waitForRequest((request: any) => request.url().endsWith("/api/channels/C_CD_SLACK/meta") && request.method() === "PUT");
  await page.click(`${detail} .save-channel`);
  assert.equal(JSON.parse((await cleared).postData()).monthlySpendingLimitUSD, null);
  await waitText(page, `${detail} .detail-savebar .msg`, "Saved");
  await page.locator(`${detail} .detail-savebar`).waitFor({ state: "hidden" });

  // ── The agent directory profile: drawn from the settings layer's views, saved with the card ─
  await page.locator(`${detail} .ch-agent-profile:not([hidden])`).waitFor();
  assert.equal(await page.inputValue(`${detail} .ch-agent-description`), "");
  assert.equal(await page.isChecked(`${detail} .ch-agent-hidden`), false);
  assert.equal(await page.getAttribute(`${detail} .ch-workdir`, "readonly"), null, "the layer lets the console change the work folder");
  await page.fill(`${detail} .ch-agent-description`, "Answers questions about the detail fixture.");
  await page.fill(`${detail} .ch-agent-examples`, "summarize the fixture\n\nlist its folders\n");
  await page.click(`${detail} .ch-agent-profile .togglerow .switch`);
  assert.equal(await page.textContent(`${detail} .detail-savebar .msg`), "Unsaved changes", "a profile edit is an unsaved edit");
  const profileSaved = page.waitForRequest((request: any) => request.url().endsWith("/api/channels/C_CD_SLACK/meta") && request.method() === "PUT");
  await page.click(`${detail} .save-channel`);
  const profile = { description: "Answers questions about the detail fixture.", examples: ["summarize the fixture", "list its folders"], hidden: true };
  assert.deepEqual(JSON.parse((await profileSaved).postData()).agentDirectory, profile);
  await waitText(page, `${detail} .detail-savebar .msg`, "Saved");
  assert.deepEqual((await getChannelMeta((await getChannelEntry(CHANNELS[0].id)).slug)).agentDirectory, profile);
  assert.equal(await page.inputValue(`${detail} .ch-agent-examples`), "summarize the fixture\nlist its folders");
  await page.locator(`${detail} .detail-savebar`).waitFor({ state: "hidden" });

  // ── "Approved forever … clear" after the saves read the lists again ───────────────────────
  // The card was painted from the row the saves replaced: the repaint must not bring it back.
  await page.click(`${detail} .subtab[data-pane="access"]`);
  assert.equal(await page.textContent(`${detail} .ch-approved`), "Approved forever: Bash — clear");
  const approvalsCleared = page.waitForRequest((request: any) => request.url().endsWith("/api/channels/C_CD_SLACK/meta") && request.method() === "PUT");
  await page.click(`${detail} .ch-clear-approved`);
  assert.deepEqual(JSON.parse((await approvalsCleared).postData()), { approvedTools: [] });
  await waitText(page, `${detail} .ch-approved`, "");
  assert.equal(await page.locator(`${detail} .ch-clear-approved`).count(), 0);
  assert.deepEqual((await getChannelMeta((await getChannelEntry(CHANNELS[0].id)).slug)).approvedTools, []);

  // ── The Cloud MCP catalog is read once, and again after the gateway's Codex sign-in ────────
  const catalogReads = () => f.all.filter((entry) => entry.method === "GET" && entry.path === "/api/mcp/available?engine=connections").length;
  const catalogBefore = catalogReads();
  assert.ok(catalogBefore > 0, "an editor read the catalog");
  await open(page, `ch:${CHANNELS[1].id}`);
  await waitText(page, `${detail} .ch-name`, `#${CHANNELS[1].name}`);
  await page.waitForTimeout(300);
  assert.equal(catalogReads(), catalogBefore, "another editor reuses it");
  await page.evaluate(() => globalThis.document.dispatchEvent(new CustomEvent("mcp-catalog-changed")));
  await open(page, `ch:${CHANNELS[0].id}`);
  await waitText(page, `${detail} .ch-name`, "#detail-slack");
  for (let i = 0; i < 50 && catalogReads() === catalogBefore; i++) await page.waitForTimeout(100);
  assert.equal(catalogReads(), catalogBefore + 1, "the shell's sign-in signal drops the cached catalog");
  await open(page, `ch:${CHANNELS[2].id}`);
  await waitText(page, `${detail} .ch-name`, `#${CHANNELS[2].name}`);
  await open(page, `ch:${CHANNELS[0].id}`);
  await waitText(page, `${detail} .ch-name`, "#detail-slack");
  await page.waitForTimeout(300);
  assert.equal(catalogReads(), catalogBefore + 1, "and the new answer is kept");

  // ── An older gateway's answer (no workspace or directory views) leaves today's controls ─────
  const configReads = /\/api\/channels\/[^/]+\/settings\?scope=channel&group=(?:workspace|directory)$/;
  // Switched off below, never removed while the page runs (see steadyRoutes in ui-browser-fixture.ts).
  let olderGateway = true;
  await page.route(configReads, (route: any) => (olderGateway
    ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ settings: [] }) })
    : route.fallback()));
  const directoryRead = `/api/channels/${encodeURIComponent(CHANNELS[1].id)}/settings?scope=channel&group=directory`;
  const readsBefore = f.all.filter((entry) => entry.path === directoryRead).length;
  await open(page, `ch:${CHANNELS[1].id}`);
  await waitText(page, `${detail} .ch-name`, `#${CHANNELS[1].name}`);
  for (let i = 0; i < 50 && f.all.filter((entry) => entry.path === directoryRead).length === readsBefore; i++) await page.waitForTimeout(100);
  await page.waitForTimeout(200);
  await page.click(`${detail} .subtab[data-pane="runtime"]`);
  assert.equal(await page.isHidden(`${detail} .ch-agent-profile`), true, "no profile without the layer's views");
  assert.equal(await page.getAttribute(`${detail} .ch-workdir`, "readonly"), null);
  assert.equal(await page.isDisabled(`${detail} .ch-browse`), false);
  assert.equal(await page.isDisabled(`${detail} .ch-extrafolder-add`), false);
  await page.fill(`${detail} .ch-monthly-spending-limit`, "3");
  const olderSaved = page.waitForRequest((request: any) => request.url().endsWith(`/api/channels/${encodeURIComponent(CHANNELS[1].id)}/meta`) && request.method() === "PUT");
  await page.click(`${detail} .save-channel`);
  const olderBody = JSON.parse((await olderSaved).postData());
  assert.ok(!Object.hasOwn(olderBody, "agentDirectory"), "the save sends no profile");
  for (const key of ["workDir", "extraFolders", "syncDriveFolder"]) assert.ok(Object.hasOwn(olderBody, key), key);
  await waitText(page, `${detail} .detail-savebar .msg`, "Saved");
  olderGateway = false;
  await open(page, `ch:${CHANNELS[0].id}`);
  await waitText(page, `${detail} .ch-name`, "#detail-slack");

  // ── Skills: the picker's own Add and Remove ────────────────────────────────────────────────
  await page.click(`${detail} .subtab[data-pane="skills"]`);
  await page.locator(`${detail} .ch-skills .skill-assignment`).waitFor();
  assert.equal(await page.locator(`${detail} .ch-skills [data-picker-action]`).count(), 0, "the legacy picker's attributes are gone");
  const add = page.locator(`${detail} .ch-skills button[data-action="picker-add"]`).first();
  assert.ok(await add.count(), "the bundled catalog offers a skill to add");
  const slug = await add.getAttribute("data-slug");
  await add.click();
  await page.locator(`${detail} .ch-skills button[data-action="picker-remove"][data-slug="${slug}"]`).waitFor();
  assert.equal(await page.textContent(`${detail} .detail-savebar .msg`), "Unsaved changes", "adding a skill is an unsaved edit");
  await page.click(`${detail} .ch-skills button[data-action="picker-remove"][data-slug="${slug}"]`);
  await page.locator(`${detail} .ch-skills button[data-action="picker-add"][data-slug="${slug}"]`).waitFor();
  // Discard paints the editor again from the saved record.
  await page.click(`${detail} .detail-savebar .discard`);
  await page.locator(`${detail} .detail-savebar`).waitFor({ state: "hidden" });
  await waitText(page, `${detail} .ch-name`, "#detail-slack");

  // ── Memory and Instructions: read when their tab opens, saved by their own button ──────────
  const reads = () => f.all.filter((entry) => entry.method === "GET" && /\/api\/channels\/C_CD_SLACK\/(?:memory|instructions)$/.test(entry.path)).length;
  assert.equal(reads(), 0, "neither file is read before its tab opens");
  await page.click(`${detail} .subtab[data-pane="memory"]`);
  await page.waitForFunction(() => !/^Loading/.test(globalThis.document.querySelector("#channel-detail .ch-memory-hint")?.textContent || "Loading"));
  await page.fill(`${detail} .ch-memory-text`, "- The detail fixture remembers one fact.\n");
  assert.equal(await page.locator(`${detail} .detail-savebar`).isHidden(), true, "the memory file is not part of the card's Save");
  const memorySaved = page.waitForRequest((request: any) => request.url().endsWith("/api/channels/C_CD_SLACK/memory") && request.method() === "PUT");
  await page.click(`${detail} .ch-memory-save`);
  assert.deepEqual(JSON.parse((await memorySaved).postData()), { content: "- The detail fixture remembers one fact.\n" });
  await waitText(page, `${detail} .ch-memory-saved`, "✓ saved");
  await page.click(`${detail} .subtab[data-pane="instructions"]`);
  await page.waitForFunction(() => !/^Loading/.test(globalThis.document.querySelector("#channel-detail .ch-instructions-hint")?.textContent || "Loading"));
  assert.match(await page.getAttribute(`${detail} .ch-instructions-text`, "placeholder"), /ask the agent in Slack to add a rule here/, "the shell names the chat system");
  await page.fill(`${detail} .ch-instructions-text`, "Answer in short sentences.");
  const instructionsSaved = page.waitForRequest((request: any) => request.url().endsWith("/api/channels/C_CD_SLACK/instructions") && request.method() === "PUT");
  await page.click(`${detail} .ch-instructions-save`);
  assert.equal(JSON.parse((await instructionsSaved).postData()).channel, "Answer in short sentences.");
  await waitText(page, `${detail} .ch-instructions-saved`, "✓ saved");
  assert.equal(await noInlineStyle(page), 0);

  // ── A direct message on each chat system renders the same editor ───────────────────────────
  const dmShapes: unknown[] = [];
  for (const dm of DMS.slice(0, 3)) {
    await open(page, `dm:${dm.id}`);
    await waitText(page, `${detail} h2`, dm.userName);
    assert.equal(await page.inputValue(`${detail} .dm-template`), "user");
    assert.equal(await page.textContent(`${detail} a.hint`), "Edit user DM template");
    await page.waitForFunction(() => /UTC: \$/.test(globalThis.document.querySelector("#channel-detail .dm-budget-status")?.textContent || ""));
    dmShapes.push(await cardShape(page));
  }
  assert.equal(difference(dmShapes[1], dmShapes[0]), "");
  assert.equal(difference(dmShapes[2], dmShapes[0]), "");
  // Custom shows the shared config editor; a save sends the mode by name.
  await page.selectOption(`${detail} .dm-template`, "custom");
  await page.locator(`${detail} .cfg-editor`).waitFor();
  assert.equal(await page.isHidden(`${detail} a.hint`), true);
  await page.click(`${detail} .cfg-capcards .cap-card[data-cap="worker"]`);
  await page.fill(`${detail} .dm-budget`, "4");
  const dmSaved = page.waitForRequest((request: any) => request.url().endsWith(`/api/dms/${encodeURIComponent(DMS[2].id)}`) && request.method() === "PUT");
  await page.click(`${detail} .save-changes`);
  const dmBody = JSON.parse((await dmSaved).postData());
  assert.equal(dmBody.template, "custom");
  assert.equal(dmBody.monthlySpendingLimitUSD, 4);
  assert.equal(dmBody.profile, "worker");
  assert.ok(!Object.hasOwn(dmBody, "adminMode") && !Object.hasOwn(dmBody, "allowBash"), "the mode goes by name");
  await waitText(page, `${detail} .detail-savebar .msg`, "Saved");
  await page.waitForFunction(() => globalThis.document.querySelector('#channel-list a[data-conv="dm:gchat:spaces/DMCDCY"] small')?.textContent === "Custom");
  assert.equal(await noInlineStyle(page), 0);
  // A custom direct message's editor asks the settings layer for its runtime choices when it
  // opens, before any license change.
  const runtimeRead = `/api/channels/${encodeURIComponent(DMS[3].id)}/settings?scope=channel&group=runtime`;
  assert.ok(!f.all.some((entry) => entry.path === runtimeRead));
  await open(page, `dm:${DMS[3].id}`);
  await waitText(page, `${detail} h2`, DMS[3].userName);
  await page.locator(`${detail} .cfg-editor`).waitFor();
  for (let i = 0; i < 50 && !f.all.some((entry) => entry.path === runtimeRead); i++) await page.waitForTimeout(100);
  assert.ok(f.all.some((entry) => entry.method === "GET" && entry.path === runtimeRead), "the custom DM reads its runtime choices on open");

  // ── A conversation template saves only what changed, against its settings version ──────────
  await page.click('#conv-seg [data-seg="templates"]');
  await page.waitForURL("**/conversations/template/channel");
  await waitText(page, `${detail} h2`, "New channel template");
  await page.locator(`${detail} .cfg-editor`).waitFor();
  const before = await f.get("/api/settings");
  const version = before.settingsVersion;
  const network = !(await page.isChecked(`${detail} .cfg-network`));
  await page.click(`${detail} .cfg-network-wrap .switch`);
  assert.equal(await page.isChecked(`${detail} .cfg-network`), network);
  const templateSaved = page.waitForRequest((request: any) => request.url().endsWith("/api/settings") && request.method() === "PUT");
  await page.click(`${detail} .save-changes`);
  const templateBody = JSON.parse((await templateSaved).postData());
  assert.equal(templateBody.settingsVersion, version);
  assert.equal(templateBody.connectSlack, false);
  assert.equal(templateBody.channelTemplate.allowNetwork, network);
  assert.equal(templateBody.dmTemplates, undefined, "only the open template is sent");
  await waitText(page, `${detail} .detail-savebar .msg`, "Saved");
  assert.equal((await f.get("/api/settings")).channelTemplate.allowNetwork, network);
  assert.equal(await noInlineStyle(page), 0);

  // ── Every request the release made carries the CSRF marker; no secret rode an answer ───────
  assert.ok(f.kit.some((entry) => entry.method === "GET" && entry.path.startsWith("/api/channels/C_CD_SLACK/")), "the editors' reads are the release's");
  assert.ok(f.kit.some((entry) => entry.method === "PUT"), "and so are their writes");
  for (const request of f.kit) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  for (const request of f.all.filter((entry) => entry.method !== "GET")) assert.equal(request.request, "1", `${request.method} ${request.path} carries X-CG-Request`);
  for (const secret of SECRETS) {
    assert.ok(!f.answers.some((answer) => answer.includes(secret)), "no answer the tab read carries a secret value");
    for (const pathName of ["/api/channels", "/api/dms", "/api/settings"]) assert.ok(!JSON.stringify(await f.get(pathName)).includes(secret), `nor ${pathName}`);
  }
  assert.deepEqual(await f.violations.violations(), [], "no CSP violation");
  assert.deepEqual(f.violations.console, []);
  assert.deepEqual(f.errors, []);
});
