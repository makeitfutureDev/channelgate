// Activity → Settings served from the versioned dashboard release (ui/activity/pages/settings.ts
// and its sections under ui/activity/settings/), in a real Chromium under the shell's exact
// policy, for a Slack person with a linked Teams account, a Teams-only and a Google-Chat-only
// person, each signed in through the real link exchange:
//   - every section renders, and every owner gets the same sections (Email accounts only while
//     the gateway has them on, for everyone alike);
//   - a variable is saved with the CSRF token and listed by its last four characters only: its
//     value is in no later answer and nowhere in the page;
//   - one menu: the scope switch ("Your settings" pressed), then the sections both scopes have
//     (Skills, Connections, MCP servers, Variables) and the person's own under "Your account";
//     there is no Channels page or link; the person's own skills are picked in place and saved
//     with the CSRF token; an older link to API tokens opens channel scope;
//   - a 401 in the middle of the session, or a change refused for the session (a 403 naming no
//     field), ends the page with the sign-in prompt, closing the page's own dialogs only;
//   - a refused form keeps the tab from reloading under it when the release is revoked;
//   - the page holds no live stream (it shows no feed);
//   - starting on voice clips is offered to each owner with the chat systems where it works named
//     by their declared labels, and nothing names a chat system the person does not have;
//   - the voice choices and each switch's lock come from the settings layer's views: only the
//     voice providers the gateway set up are offered (a stored one that is not stays shown as the
//     current choice), and a switch the layer holds is disabled with its words;
//   - no policy violation, no page error.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import type { RouteAnswer } from "./ui-browser-fixture.ts";

ensureTestEnv();
// Where a run saves its screenshots, when asked to (CG_SCREENSHOTS=<folder>).
const SHOTS = process.env.CG_SCREENSHOTS || "";
const { getDb } = await import("../src/db/index.js");
const { saveChannelMeta, upsertChannelEntry, getUser } = await import("../src/config/store.js");
// The catalog modules are JavaScript whose inferred parameter types are narrower than their use.
const skillCatalog: any = await import("../src/gateway/skills/catalog.js");
skillCatalog.putSkillRevision({ files: [{ path: "SKILL.md", content: "---\nname: Settings Helper\ndescription: helps with settings\n---\n\n# Settings Helper\n" }], ownerKind: "local", createdBy: "U_ADMIN" });
const { saveSettings } = await import("../src/config/settings.js");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { saveUserCustomMcp } = await import("../src/gateway/custom-mcp-store.js");
const { setUser } = await import("../src/config/store.js");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource, steadyRoutes } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_LIST: Owner[] = ["slack", "teams", "gchat"];
const SECTIONS = ["Skills", "Connections", "MCP servers", "Variables", "General", "Voice calls", "SSH keys"];
const WITH_EMAIL = ["Skills", "Connections", "Email accounts", "MCP servers", "Variables", "General", "Voice calls", "SSH keys"];
// The groups of the section navigation: what is the person's own, then the link to a conversation's setup.
const GROUPS = [["", ["Skills", "Connections", "MCP servers", "Variables"]], ["Your account", ["General", "Voice calls", "SSH keys"]]];
// The first card of each section switched in place.
const FIRST_CARD: Record<string, string> = {
  general: "Account", voice: "How the agent talks to you on a call", connections: "Connections", email: "Email accounts",
  mcps: "Your MCP servers", variables: "Your variables", skills: "Your skills", ssh: "Your SSH keys",
};
// Where starting on voice clips works for each owner: their own chat systems, by declared label.
const REACH: Record<Owner, string> = { slack: "Works on Slack and Microsoft Teams.", teams: "Works on Microsoft Teams.", gchat: "Works on Google Chat." };
const SESSION_ENDED = "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.";
// A conversation of each chat system the owners can make a token in.
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
// Where a server with custom headers is edited: a chat system with native personal settings.
const CUSTOM: Record<Owner, string> = { slack: "Custom headers (edit in Slack Settings)", teams: "Custom headers", gchat: "Custom headers" };
// The URL check's DNS answer: a public address (the store's declared options omit this test hook).
const PUBLIC_DNS: any = { lookup: async () => [{ address: "93.184.215.14", family: 4 }] };
const MCP_TOKEN = "mcp-token-abcdef-9876";
const CHANNELS: Record<Owner, [string, string]> = { slack: ["CSETTINGS1", "slack"], teams: ["teams:19:settings@thread.tacv2", "msteams"], gchat: ["gchat:spaces/SETTINGS", "googlechat"] };

beforeEach(async () => {
  for (const table of ["users", "activity_sessions", "channels", "channel_meta", "user_env", "api_tokens"]) {
    try { getDb().exec(`DELETE FROM ${table}`); } catch { /* a table this schema does not have */ }
  }
  forgetListMemberships();
  saveSettings({ emailAccountsEnabled: false });
  for (const [channelId, platform] of Object.values(CHANNELS)) {
    const entry = await upsertChannelEntry(channelId, { name: "settings-room", type: "channel", isDM: false, platform });
    await saveChannelMeta(entry.slug, { channelId, name: "settings-room", type: "channel", isDM: false, access: "approved" });
  }
});

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  page.on("dialog", (dialog: any) => dialog.accept());
  const scripts: string[] = [];
  page.on("request", (request: any) => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, scripts, home: page.url() };
}

const bootOf = (page: any) => page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
const firstCard = (page: any) => page.locator("#settings-panel .settings-card h2").first();
// Everything the page holds: its markup and the live values of its fields.
const pageHolds = (page: any) => page.evaluate(() => [globalThis.document.documentElement.outerHTML,
  ...Array.from(globalThis.document.querySelectorAll("input, textarea")).map((field: any) => String(field.value))].join("\n"));

async function openSection(page: any, label: string, id: string) {
  await page.locator("#settings-nav a", { hasText: label }).click();
  await page.locator(`#settings-panel[data-section="${id}"]`).waitFor();
  await page.waitForFunction((expected: string) => globalThis.document.querySelector("#settings-panel .settings-card h2")?.textContent === expected, FIRST_CARD[id]);
}

test("Settings is a release page for every owner: the same sections, each rendered, the voice-clip card with the person's own chat systems, a write-only variable, the person's own skills, and no violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const rev = f.store.current()!.revision;
  assert.ok(f.store.current()!.manifest.activity.pages.some(page => page.view === "settings"), "the release declares the page");
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    // Two MCP servers of the person's own: one with a bearer token, one with custom headers.
    await saveUserCustomMcp(OWNER_IDS[owner], { name: "notes", url: "https://mcp.example.com/notes", token: MCP_TOKEN, authType: "bearer" }, PUBLIC_DNS);
    await saveUserCustomMcp(OWNER_IDS[owner], { name: "crm", url: "https://mcp.example.com/crm", authType: "custom", headers: [{ name: "X-Api-Key", value: "header-value-5555" }] }, PUBLIC_DNS);
    const { context, page, errors, csp, scripts, home } = await signedIn(browser, f, owner);
    scripts.length = 0;
    const response = await page.goto(`${home}/settings`);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    await firstCard(page).waitFor();
    assert.ok(scripts.includes(`/ui/${rev}/activity/pages/settings.js`), `${owner}: the entry: ${scripts.join(", ")}`);
    assert.deepEqual(scripts.filter(path => !path.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    assert.equal(await page.title(), "Settings · ChannelGate");
    const boot = await bootOf(page);

    // The same sections for every owner, in their groups, under the scope switch: the person's
    // own skills are a section here, and a conversation's setup is the other scope.
    assert.deepEqual(await page.locator("#settings-nav a").evaluateAll((links: any[]) => links.map(link => link.firstChild?.textContent ?? "")), SECTIONS, `${owner}: the sections`);
    assert.equal(await page.locator('#settings-nav a[aria-current="page"]').evaluate((link: any) => link.firstChild?.textContent ?? ""), "General");
    assert.deepEqual(await page.locator("#settings-nav .settings-nav-group").evaluateAll((groups: any[]) => groups.map(group =>
      [group.querySelector(".settings-nav-heading")?.textContent ?? "", Array.from(group.querySelectorAll("a")).map((link: any) => link.firstChild?.textContent ?? "")])), GROUPS, `${owner}: the groups`);
    assert.equal(await page.locator('#settings-nav a[data-section="skills"]').getAttribute("href"), `${new URL(home).pathname}/settings#skills`);
    assert.deepEqual(await page.locator("#settings-menu > .connections-tabs button").evaluateAll((buttons: any[]) => buttons.map(button => button.firstChild?.textContent ?? "")), ["Your settings", "Channel settings"], `${owner}: the scope switch`);
    assert.equal(await page.locator('#settings-menu > .connections-tabs button[aria-pressed="true"]').evaluate((button: any) => button.firstChild?.textContent ?? ""), "Your settings");
    assert.equal(await page.locator("#channels-conversation").count(), 0, `${owner}: no conversation picker in your scope`);
    assert.deepEqual(await page.locator(".page-nav a").evaluateAll((links: any[]) => links.map(link => link.firstChild?.textContent ?? "")).then((labels: string[]) => labels.filter(label => ["Channels", "Settings", "Skills"].includes(label))), ["Settings"], `${owner}: no Channels page`);

    // General: the account, the voice-clip card naming the person's own chat systems, the passkeys
    // page, and no chat system the person does not have.
    assert.equal(await firstCard(page).textContent(), "Account");
    const voiceCard = page.locator('[data-card="voice-auto-start"]');
    assert.equal(await voiceCard.count(), 1, `${owner}: starting on voice clips is offered`);
    assert.equal(await voiceCard.locator("[data-reach]").textContent(), REACH[owner], owner);
    assert.equal(await page.locator('a', { hasText: "Manage passkeys" }).getAttribute("href"), `${new URL(home).pathname}/passkeys`);
    if (owner !== "slack") assert.doesNotMatch(await page.locator("main").innerText(), /Slack/, `${owner}: no Slack claim`);
    assert.doesNotMatch(await page.locator("main").innerText(), owner === "gchat" ? /Teams|Slack/ : /Google Chat/, `${owner}: only the person's own chat systems`);

    // A preference is saved with the session's CSRF token.
    const [toggled] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "POST"),
      page.locator(".settings-card", { hasText: "Quiet-thread reminders" }).locator("button").click(),
    ]);
    assert.equal(toggled.status(), 200, `${owner}: a toggle`);
    assert.equal(toggled.request().headers()["x-cg-csrf"], boot.csrf);
    await page.waitForFunction(() => /Quiet-thread reminders are (?:on|off)\./.test(globalThis.document.getElementById("settings-status")!.textContent!));

    // Every section switched in place renders, and its URL follows.
    for (const [label, id] of [["Voice calls", "voice"], ["Connections", "connections"], ["MCP servers", "mcps"], ["SSH keys", "ssh"], ["Variables", "variables"]]) {
      await openSection(page, label, id);
      assert.equal(await page.locator('#settings-nav a[aria-current="page"]').evaluate((link: any) => link.firstChild?.textContent ?? ""), label);
      assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, `${new URL(home).pathname}${id === "connections" ? "/settings/connections" : `/settings#${id}`}`);
    }

    // MCP servers: a token by its last four characters only; custom headers are edited where a chat
    // system of the person has native personal settings, named by its label, else not named.
    await openSection(page, "MCP servers", "mcps");
    assert.match(await page.locator(".settings-row", { hasText: "my-notes" }).locator(".settings-row-meta").textContent(), new RegExp(`Bearer token · ••${MCP_TOKEN.slice(-4)}$`));
    assert.equal((await page.locator(".settings-row", { hasText: "my-crm" }).locator(".settings-row-meta").textContent())!.split(" · ")[1], CUSTOM[owner], owner);
    const held = await pageHolds(page);
    assert.ok(!held.includes(MCP_TOKEN) && !held.includes("header-value-5555"), `${owner}: no MCP secret in the page`);
    await openSection(page, "Variables", "variables");

    // A variable: a refusal shows beside the form, keeps the typed name and empties the value.
    const secret = `sv-${owner}-${Math.random().toString(36).slice(2)}-WXYZ`;
    const name = `SETTINGS_TEST_${owner.toUpperCase()}`;
    await page.locator('input[name="name"]').fill("CG_RESERVED");
    await page.locator('textarea[name="value"]').fill(secret);
    const [rejected] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Add variable" }).click(),
    ]);
    assert.equal(rejected.status(), 400, `${owner}: a reserved name is refused`);
    await page.waitForFunction(() => /reserved/.test(globalThis.document.querySelector('form[data-form="variable-add"] .settings-error')?.textContent ?? ""));
    assert.equal(await page.locator('input[name="name"]').inputValue(), "CG_RESERVED", "the typed name is kept");
    assert.equal(await page.locator('textarea[name="value"]').inputValue(), "", "the value is emptied");
    assert.ok(!(await pageHolds(page)).includes(secret), `${owner}: a refused value is nowhere in the page`);
    // Saved with the CSRF token, listed by its last four characters only.
    await page.locator('input[name="name"]').fill(name);
    await page.locator('textarea[name="value"]').fill(secret);
    const [saved] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Add variable" }).click(),
    ]);
    assert.equal(saved.status(), 200, `${owner}: the variable is saved: ${await saved.text()}`);
    assert.equal(saved.request().headers()["x-cg-csrf"], boot.csrf, `${owner}: with the CSRF token`);
    assert.ok(!(await saved.text()).includes(secret), "the answer does not hold the value");
    const listed = page.locator(".settings-row", { hasText: name });
    await listed.waitFor();
    assert.match(await listed.locator(".settings-row-meta").textContent(), /··WXYZ|••WXYZ/);
    assert.equal(await page.locator('textarea[name="value"]').inputValue(), "", "the value field is emptied");
    assert.ok(!(await pageHolds(page)).includes(secret), `${owner}: the value is nowhere in the page`);
    const later = await page.evaluate(async (base: string) => (await fetch(`${base}/api/settings`, { cache: "no-store" })).text(), boot.base);
    assert.ok(later.includes(name) && !later.includes(secret), `${owner}: a later read lists the variable without its value`);
    // A write without the CSRF token is refused.
    const refused = await page.evaluate(async (base: string) => (await fetch(`${base}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "nudges", enabled: true }) })).status, boot.base);
    assert.equal(refused, 403, `${owner}: no CSRF token, no write`);

    // Skills: the person's own, picked in place and saved with the CSRF token.
    await openSection(page, "Skills", "skills");
    const skill = page.locator(".skill-card", { hasText: "settings-helper" });
    await skill.waitFor({ state: "attached" });
    // Connections' views: nothing of the person's is on yet, so the picker opens on All.
    assert.equal(await page.locator('#skills-tools .connections-tabs button[aria-pressed="true"]').textContent().then((label: string) => /^All \(\d+\)$/.test(label)), true, `${owner}: opens on All when nothing is on`);
    assert.equal(await page.locator("#skills-tools .connections-tabs button").first().textContent(), "Active (0)");
    assert.equal(await skill.evaluate((node: Element) => node.matches(".connection-app-card") && node.parentElement!.matches(".connections-grid")), true, `${owner}: Connections' card in its grid`);
    await skill.waitFor();
    assert.match(await page.locator("#skills-info").innerText(), /load into every run you start/);
    await skill.locator("input").check();
    assert.equal(await page.locator("#skills-savebar-text").textContent(), "1 to add");
    const [picked] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/skills/me") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Save skills", exact: true }).click(),
    ]);
    assert.equal(picked.status(), 200, `${owner}: saved: ${await picked.text()}`);
    assert.equal(picked.request().headers()["x-cg-csrf"], boot.csrf, `${owner}: with the CSRF token`);
    assert.deepEqual(JSON.parse(picked.request().postData()).selected, ["settings-helper"]);
    await page.waitForFunction(() => globalThis.document.getElementById("skills-status")!.textContent === "Skills saved. They apply to the next run.");
    assert.deepEqual((await getUser(OWNER_IDS[owner]))?.skills, ["settings-helper"], `${owner}: the server keeps it`);
    await page.reload();
    await page.locator('#settings-panel[data-section="skills"]').waitFor();
    await skill.waitFor();
    assert.equal(await skill.locator("input").isChecked(), true, `${owner}: still ticked after a reload`);
    assert.equal(await page.locator('#skills-tools .connections-tabs button[aria-pressed="true"]').textContent(), "Active (1)", `${owner}: with one on, the picker opens on Active`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-skills-active-${owner}.png`, fullPage: true });
    await page.locator("#skills-tools .connections-tabs button").nth(1).click();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-skills-all-${owner}.png`, fullPage: true });
    assert.equal(await skill.locator(".skills-badge").textContent(), "Only me");
    // Unsaved ticks are asked about before another section opens (this test accepts the question).
    await skill.locator("input").uncheck();
    await openSection(page, "Variables", "variables");

    // API tokens moved to the conversation they belong to: an older link opens channel scope.
    await page.goto(`${home}/settings#api`);
    await page.waitForURL(/\/settings\/channels$/);
    await page.locator('#settings-panel[data-scope="channel"][data-section="list"]').waitFor();
    assert.equal(await page.locator('#settings-menu > .connections-tabs button[aria-pressed="true"]').evaluate((button: any) => button.firstChild?.textContent ?? ""), "Channel settings");

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("the voice choices and each switch's lock are the settings layer's: only providers the gateway set up, a held switch disabled with its words, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  // Gemini voice set up, ChatGPT voice not.
  saveSettings({ voiceCallsEnabled: true, geminiApiKey: "AIzaTestKey_0123456789abc", voiceChatgptEnabled: false });
  t.after(() => saveSettings({ voiceCallsEnabled: false, geminiApiKey: "", voiceChatgptEnabled: false }));
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  const providerOptions = (page: any) => page.locator('select[name="provider"] option').evaluateAll((options: any[]) => options.map(option => [option.value, option.textContent]));
  for (const owner of OWNER_LIST) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    await page.goto(`${home}/settings#voice`);
    await page.waitForFunction(() => globalThis.document.querySelector("#settings-panel .settings-card h2")?.textContent === "How the agent talks to you on a call");
    assert.deepEqual((await providerOptions(page)).map(([value]: string[]) => value), ["", "gemini"], `${owner}: only the providers the gateway set up`);
    assert.equal(await page.locator('select[name="provider"]').isDisabled(), false);

    // A provider chosen before ChatGPT voice was turned off stays shown, as the current choice, and
    // saving the other preferences keeps it.
    await setUser(OWNER_IDS[owner], { voicePreferences: { provider: "chatgpt", style: "brief", patience: "normal", taskSpeed: "normal" } });
    await page.reload();
    await page.waitForFunction(() => globalThis.document.querySelector("#settings-panel .settings-card h2")?.textContent === "How the agent talks to you on a call");
    const listed = await providerOptions(page);
    assert.deepEqual(listed.map(([value]: string[]) => value), ["", "gemini", "chatgpt"], owner);
    assert.match(listed[2][1], /\(current, no longer offered\)$/, owner);
    assert.equal(await page.locator('select[name="provider"]').inputValue(), "chatgpt");
    await page.locator('select[name="style"]').selectOption("conversational");
    const [kept] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/settings") && r.request().method() === "POST"),
      page.locator('form[data-form="voice"] button[type="submit"]').click(),
    ]);
    assert.equal(kept.status(), 200, `${owner}: ${await kept.text()}`);
    assert.equal(JSON.parse(kept.request().postData()).provider, "chatgpt");
    // Moving to ChatGPT is refused by the gateway itself, whatever the page sent.
    const refused = await page.evaluate(async ([base, csrf]: string[]) => {
      const response = await fetch(`${base}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json", "X-CG-CSRF": csrf },
        body: JSON.stringify({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "", provider: "gemini", taskSpeed: "normal" }) });
      const back = await fetch(`${base}/api/settings`, { method: "POST", headers: { "Content-Type": "application/json", "X-CG-CSRF": csrf },
        body: JSON.stringify({ action: "voice.save", language: "", style: "brief", patience: "normal", instructions: "", provider: "chatgpt", taskSpeed: "normal" }) });
      return [response.status, back.status, (await back.json()).error];
    }, [(await bootOf(page)).base, (await bootOf(page)).csrf]);
    assert.deepEqual(refused, [200, 400, "That voice provider is not set up on this gateway."], owner);

    // A switch the layer holds (as it would for a rule of the gateway's) is disabled, with its words.
    await page.route("**/api/settings", async (route: any) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const data = await response.json();
      data.settings = data.settings.map((view: any) => (view.key === "personal.replyMentions" ? { ...view, editable: false, accepts: [view.value], reason: "Held by this test." } : view));
      return route.fulfill({ response, json: data });
    });
    await page.goto(`${home}/settings`);
    await firstCard(page).waitFor();
    const mentions = page.locator(".settings-card", { hasText: "Mention me in replies" });
    assert.equal(await mentions.locator("button").isDisabled(), true, `${owner}: the held switch is disabled`);
    assert.equal(await mentions.locator('[data-held="replyMentions"]').textContent(), "Held by this test.");
    assert.equal(await page.locator(".settings-card", { hasText: "Quiet-thread reminders" }).locator("button").isDisabled(), false, `${owner}: the others are not`);
    assert.deepEqual(await csp.violations(), [], owner);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("Email accounts is a section for every owner while the gateway has it on, at its own path", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  saveSettings({ emailAccountsEnabled: true });
  t.after(() => saveSettings({ emailAccountsEnabled: false }));
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    await page.goto(`${home}/settings/email`);
    await page.locator('#settings-panel[data-section="email"]').waitFor();
    assert.equal(await firstCard(page).textContent(), "Email accounts");
    assert.deepEqual(await page.locator("#settings-nav a").evaluateAll((links: any[]) => links.map(link => link.firstChild?.textContent ?? "")), WITH_EMAIL, `${owner}: the sections`);
    assert.equal(await page.locator('#settings-nav a[aria-current="page"]').evaluate((link: any) => link.firstChild?.textContent ?? ""), "Email accounts");
    assert.equal(await page.getByText("No email accounts.").count(), 1);
    // The connections paths open their section.
    await page.goto(`${home}/settings/connections/new`);
    await page.locator('#settings-panel[data-section="connections"]').waitFor();
    assert.deepEqual(await csp.violations(), [], owner);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("a 401 in the middle of the session ends Settings with the sign-in prompt, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    const answers = await steadyRoutes(page, { "**/api/settings": null as RouteAnswer });
    await page.goto(`${home}/settings`);
    await firstCard(page).waitFor();
    await openSection(page, "Variables", "variables");
    assert.equal(await page.locator("#settings-status").isHidden(), true, `${owner}: the session goes on`);
    await page.locator('input[name="name"]').fill("CG_ENDED");
    await page.locator('textarea[name="value"]').fill("ended-value-1234");
    // The session is gone by the time the next change arrives.
    answers["**/api/settings"] = { status: 401, contentType: "application/json", body: JSON.stringify({ error: "Activity is unavailable." }) };
    await page.getByRole("button", { name: "Add variable" }).click();
    await page.waitForFunction((expected: string) => globalThis.document.getElementById("settings-status")!.textContent!.startsWith(expected), SESSION_ENDED);
    assert.equal(await page.locator("#settings-status a").getAttribute("href"), "/activity/login");
    assert.equal(await page.locator("#settings-panel .settings-card").count(), 0, `${owner}: nothing of the ended session stays on screen`);
    assert.equal(await page.locator("#connection").count(), 0, `${owner}: Settings has no live badge`);
    assert.ok(!(await pageHolds(page)).includes("ended-value-1234"), "the typed value is gone");
    assert.deepEqual(await csp.violations(), [], owner);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("a change refused for the session (403 naming no field) ends Settings, keeps the kit's own dialogs, and the page opens no live stream, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    const streams: string[] = [];
    page.on("request", (request: any) => { if (/\/stream(?:\?|$)/.test(new URL(request.url()).pathname + new URL(request.url()).search)) streams.push(request.url()); });
    const answers = await steadyRoutes(page, { "**/api/settings": null as RouteAnswer });
    await page.goto(`${home}/settings#ssh`);
    await page.waitForFunction(() => globalThis.document.querySelector("#settings-panel .settings-card h2")?.textContent === "Your SSH keys");
    // A refusal of the change itself names its field: it stays beside the form.
    answers["**/api/settings"] = (route: any) => (route.request().method() === "POST"
      ? route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Only you can change that.", field: "" }) })
      : route.continue());
    await page.locator('textarea[name="publicKey"], input[name="publicKey"]').first().fill("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIrefused qa");
    await page.getByRole("button", { name: "Add key" }).click();
    await page.waitForFunction(() => Array.from(globalThis.document.querySelectorAll("#settings-panel .settings-error")).some(node => /Only you can change that\./.test(node.textContent ?? "")));
    assert.equal(await page.locator("#settings-status").isHidden(), true, `${owner}: a refused change is not the end of the session`);
    answers["**/api/settings"] = null;
    // A kit message dialog is open when the session ends: it stays.
    await page.evaluate(() => {
      const kit = globalThis.document.createElement("dialog");
      kit.setAttribute("data-cg-kit", "");
      kit.id = "kit-dialog";
      globalThis.document.body.append(kit);
      kit.show();
    });
    // The session is refused for the change (origin, CSRF or access ended): no field.
    answers["**/api/settings"] = (route: any) => (route.request().method() === "POST"
      ? route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Activity is unavailable." }) })
      : route.continue());
    await page.getByRole("button", { name: "Add key" }).click();
    await page.waitForFunction((expected: string) => globalThis.document.getElementById("settings-status")!.textContent!.startsWith(expected), SESSION_ENDED);
    assert.equal(await page.locator("#settings-status a").getAttribute("href"), "/activity/login");
    assert.equal(await page.locator("#settings-panel .settings-card").count(), 0, `${owner}: nothing stays on screen`);
    assert.equal(await page.evaluate(() => (globalThis.document.getElementById("kit-dialog") as HTMLDialogElement).open), true, `${owner}: the kit's dialog stays open`);
    assert.deepEqual(streams, [], `${owner}: Settings opens no live stream`);
    assert.deepEqual(await csp.violations(), [], owner);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});

test("a refused form stays unsaved: a revoked release blocks with the banner instead of reloading the tab, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    await page.goto(`${home}/settings#variables`);
    await page.waitForFunction(() => globalThis.document.querySelector("#settings-panel .settings-card h2")?.textContent === "Your variables");
    await page.evaluate(() => { (globalThis as any).__sameTab = true; });
    await page.locator('input[name="name"]').fill("CG_RESERVED");
    await page.locator('textarea[name="value"]').fill("refused-value-1234");
    await page.getByRole("button", { name: "Add variable" }).click();
    await page.waitForFunction(() => /reserved/.test(globalThis.document.querySelector('form[data-form="variable-add"] .settings-error')?.textContent ?? ""));
    assert.equal(await page.locator('input[name="name"]').inputValue(), "CG_RESERVED", "the typed name is kept");
    // The release this tab runs is revoked (any answer can say so).
    await page.route("**/api/theme", (route: any) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Reload the page.", code: "ui_reload_required" }) }));
    await page.locator("#theme-toggle").click();
    await page.locator("#cg-reload-banner").waitFor();
    assert.equal(await page.evaluate(() => (globalThis as any).__sameTab === true), true, `${owner}: the tab was not reloaded under the refused form`);
    assert.equal(await page.locator('input[name="name"]').inputValue(), "CG_RESERVED", `${owner}: what was typed is still there`);
    assert.deepEqual(await csp.violations(), [], owner);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});
