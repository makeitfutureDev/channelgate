// Activity → Settings in channel scope (ui/activity/pages/settings.ts, ui/activity/settings/
// channel-scope.ts and ui/activity/channels/), what the separate Channels page held before, in a
// real Chromium under the shell's exact policy, for a Slack person with a linked Teams account, a
// Teams-only and a Google-Chat-only person, each signed in through the real link exchange, against
// the real routes, served from the checkout's own release (ui/activity/pages/settings.page.json):
//   - there is no Channels page in the top navigation: the older address opens Settings in
//     channel scope, at settings/channels; the list shows the person's conversation with its
//     skill count and the skill requests waiting there;
//   - Settings' one menu: the scope switch ("Your settings" | "Channel settings", Connections'
//     tabs), the conversation picker under it, and the conversation's sections (Skills,
//     Connections, MCP servers, Variables | Runs and access: Models, Access, API tokens) with the
//     conversation and the section in the URL; switching scope keeps a section both scopes have,
//     and switching back opens the same conversation again;
//   - Skills: Connections' grid of cards under "Active (N)" / "All (N)" with the search on the
//     right, the organization's skill on and locked, the requests waiting with who decides each
//     (the note as text, never markup), a card's switch and a save with the CSRF token, and
//     unsaved switches asked about before another section opens;
//   - Variables: a value is saved with the CSRF token and listed by its last four characters only;
//   - Models: the default model is chosen from the server's own choices and saved;
//   - Access: a member reads it with the reason they cannot change it; an organization admin
//     changes who can use the agent;
//   - Connections: the conversation's own Composio account as Settings' application cards, each
//     with its provider logo (a failed one shows initials), an application's accounts on its own
//     page, and the conversation's token form; MCP servers: its own servers, the catalog's and the
//     Make toolbox, never mixed into Connections;
//   - API tokens: a token is shown once, in a dialog, and is gone with it; revoking works;
//   - older links: the Skills page's and the Channels page's (`#<conversation>`,
//     `#<conversation>/connections`) open the same conversation and section here, and "Only me"
//     opens your scope's Skills;
//   - a session refused on the list ends the page;
//   - no sideways scroll on a phone, no policy violation, no page error.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";
import type { RouteAnswer } from "./ui-browser-fixture.ts";

ensureTestEnv();
// Where a run saves its screenshots, when asked to (CG_SCREENSHOTS=<folder>).
const SHOTS = process.env.CG_SCREENSHOTS || "";
const { getDb } = await import("../src/db/index.js");
const { saveChannelMeta, getChannelMeta, setUser, upsertChannelEntry } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
// The catalog modules are JavaScript whose inferred parameter types are narrower than their use.
const catalog: any = await import("../src/gateway/skills/catalog.js");
const authoring: any = await import("../src/gateway/skills/authoring.js");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource, steadyRoutes } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_LIST: Owner[] = ["slack", "teams", "gchat"];
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
const CHANNELS: Record<Owner, [string, string]> = { slack: ["CSKILLSUI", "slack"], teams: ["teams:19:skills@thread.tacv2", "msteams"], gchat: ["gchat:spaces/SKILLSUI", "googlechat"] };
const PARTS = ["Skills", "Connections", "MCP servers", "Variables", "Models", "Access", "API tokens"];
const NAV_GROUPS = [["", ["Skills", "Connections", "MCP servers", "Variables"]], ["Runs and access", ["Models", "Access", "API tokens"]]];
const YOUR_GROUPS = [["", ["Skills", "Connections", "MCP servers", "Variables"]], ["Your account", ["General", "Voice calls", "SSH keys"]]];
// A top navigation item's own label, without its red count.
const navLabels = (page: any, selector = ".page-nav a") => page.locator(selector).evaluateAll((links: any[]) => links.map(link => link.firstChild?.textContent ?? ""));
const pressedScope = (page: any) => page.locator('#settings-menu > .connections-tabs button[aria-pressed="true"]').evaluate((button: any) => button.firstChild?.textContent ?? "");
const navGroups = (page: any) => page.locator("#settings-nav .settings-nav-group").evaluateAll((groups: any[]) => groups.map(group =>
  [group.querySelector(".settings-nav-heading")?.textContent ?? "", Array.from(group.querySelectorAll("a")).map((link: any) => link.firstChild?.textContent ?? "")]));
const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><rect width="28" height="28" fill="#ea4335"/></svg>`;
// The conversation's Composio inventory as GET …/apps answers it: two applications.
const INVENTORY = { state: "ready", source: "channel", mode: "personal", message: "", accounts: [
  { app: "gmail", id: "ca_1", alias: "team-inbox", account: "team@example.com", status: "ACTIVE", isDefault: true },
  { app: "gmail", id: "ca_2", alias: "billing", account: "billing@example.com", status: "EXPIRED" },
  { app: "slack", id: "ca_3", alias: "", account: "workspace", status: "ACTIVE" },
] };
const SESSION_ENDED = "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.";

const md = (name: string, description: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n` });
catalog.putSkillRevision({ files: [md("Deploy Helper", "ships the app to production")], ownerKind: "local", createdBy: "U_ADMIN" });
catalog.putSkillRevision({ files: [md("Release Notes", "writes the changelog")], ownerKind: "local", createdBy: "U_ADMIN" });
catalog.putSkillRevision({ files: [md("Org Policy", "always on")], ownerKind: "local", createdBy: "U_ADMIN" });

const slugs: Record<Owner, string> = { slack: "", teams: "", gchat: "" };
beforeEach(async () => {
  for (const table of ["users", "activity_sessions", "channels", "channel_meta", "api_tokens"]) {
    try { getDb().exec(`DELETE FROM ${table}`); } catch { /* a table this schema does not have */ }
  }
  try { getDb().exec("DELETE FROM skill_proposals"); } catch { /* none */ }
  forgetListMemberships();
  saveSettings({ accessGrants: { skills: ["org-policy"] } });
  await setUser("U_OTHER", { name: "Other", approved: true, isAdmin: false, skills: [] });
  for (const owner of OWNER_LIST) {
    const [channelId, platform] = CHANNELS[owner];
    const entry = await upsertChannelEntry(channelId, { name: "skills-room", type: "channel", isDM: false, platform });
    await saveChannelMeta(entry.slug, { channelId, name: "skills-room", type: "channel", isDM: false, access: "approved", skills: [] });
    slugs[owner] = entry.slug;
  }
});

// The requests waiting in the owner's conversation: an edit of the organization's skill (an
// organization admin decides) and one of the conversation's own skill (its members decide), on
// every chat system.
function pendingFor(owner: Owner): { admin: number; here: number | null } {
  const [channelId] = CHANNELS[owner];
  const admin = catalog.createProposal({ slug: "org-policy", kind: "change", files: [md("Org Policy", "stricter")], note: "<b>Tighten</b> the wording", proposedBy: "U_OTHER", channelSlug: slugs[owner] });
  const own = `runbook-${owner}`;
  catalog.putSkillRevision({ slug: own, files: [md("Team Runbook", "steps")], ownerKind: "local", createdBy: "U_ADMIN" });
  catalog.setSkillChannelScope(own, channelId);
  const { proposal } = authoring.proposeSkillChange({ skill: own, kind: "change", files: [md("Team Runbook", "better steps")], note: "Fix step 3", proposedBy: "U_OTHER", channelSlug: "elsewhere" });
  return { admin: admin.id, here: proposal.id };
}

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  // Every question the page asks is accepted unless the test says otherwise.
  const answers = { accept: true };
  page.on("dialog", (dialog: any) => (answers.accept ? dialog.accept() : dialog.dismiss()));
  // The provider's CDN: one logo, one failure.
  const logos: string[] = [];
  await page.route("https://logos.composio.dev/**", (route: any) => {
    logos.push(route.request().url());
    return route.request().url().endsWith("/slack") ? route.abort() : route.fulfill({ contentType: "image/svg+xml", body: LOGO });
  });
  const scripts: string[] = [];
  page.on("request", (request: any) => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, scripts, answers, logos, home: page.url() };
}

const row = (page: any, name: string) => page.locator(".skill-card", { hasText: name });
const shownRows = (page: any) => page.locator(".skill-card:not([hidden])");
const firstCard = (page: any) => page.locator("#settings-panel .settings-card h2").first();
// Everything the page holds: its markup and the live values of its fields.
const pageHolds = (page: any) => page.evaluate(() => [globalThis.document.documentElement.outerHTML,
  ...Array.from(globalThis.document.querySelectorAll("input, textarea")).map((field: any) => String(field.value))].join("\n"));
async function openPart(page: any, label: string, id: string) {
  await page.locator("#settings-nav a", { hasText: label }).click();
  await page.locator(`#settings-panel[data-section="${id}"]`).waitFor();
}

test("Settings in channel scope for every owner: the list, a conversation's parts, skills, variables, models, access, connections, API tokens, older links, the end of the session, and no violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 240_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource() });
  const rev = f.store.current()!.revision;
  assert.ok(!f.store.current()!.manifest.activity.pages.some(page => page.view === "channels"), "no Channels page any more");
  assert.ok(f.store.current()!.manifest.activity.pages.some(page => page.view === "settings" && page.paths.includes("settings/channels") && page.paths.includes("channels")), "Settings answers the channel scope and the older address");
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const ids = pendingFor(owner);
    const [channelId] = CHANNELS[owner];
    const { context, page, errors, csp, scripts, answers, logos, home } = await signedIn(browser, f, owner);
    scripts.length = 0;
    const response = await page.goto(`${home}/settings/channels`);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    const listed = page.locator(`.channel-row[data-channel="${channelId}"]`);
    await listed.waitFor();
    assert.ok(scripts.includes(`/ui/${rev}/activity/pages/settings.js`), `${owner}: the entry: ${scripts.join(", ")}`);
    assert.deepEqual(scripts.filter(path => !path.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    assert.equal(await page.title(), "Settings · ChannelGate");
    const boot = await page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));

    // Settings is the page; there is no Channels or Skills page in the top navigation.
    assert.deepEqual(await navLabels(page, '.page-nav a[aria-current="page"]'), ["Settings"]);
    assert.deepEqual((await navLabels(page)).filter((label: string) => ["Channels", "Settings", "Skills"].includes(label)), ["Settings"]);
    assert.equal(await pressedScope(page), "Channel settings", `${owner}: opened in channel scope`);
    assert.equal(await page.locator("#settings-nav a").count(), 0, `${owner}: no sections before a conversation is picked`);
    assert.equal(await page.locator("#channels-conversation .conversation-picker-name").textContent(), "Choose a conversation", `${owner}: the selector offers the list`);
    assert.equal(await page.locator("#channels-conversation").getAttribute("aria-expanded"), "false");

    // The list: the conversation, its skills and what waits there.
    const waiting = ids.here === null ? 1 : 2;
    const waits = `${waiting} skill ${waiting === 1 ? "request" : "requests"} waiting for approval`;
    await listed.locator(".channel-row-meta", { hasText: waits }).waitFor();
    assert.match(await listed.locator(".channel-row-name").textContent(), /^#skills-room/);
    assert.equal(await listed.evaluate((node: Element) => node.closest(".settings-card")?.querySelector("h2")?.textContent), "Channels and group conversations", `${owner}: listed in a Settings card`);
    assert.match(await listed.locator(".channel-row-meta").textContent(), /\d+ skills?/);
    assert.equal(await listed.getAttribute("href"), `${new URL(home).pathname}/settings/channels#${encodeURIComponent(channelId)}`);

    // Opening it: its parts, Skills first, the conversation in the URL.
    await listed.click();
    await page.locator("#settings-nav").waitFor();
    assert.deepEqual(await page.locator("#settings-nav a").evaluateAll((links: any[]) => links.map(link => link.firstChild?.textContent ?? "")), PARTS, `${owner}: the parts`);
    assert.deepEqual(await navGroups(page), NAV_GROUPS, `${owner}: Settings' grouped navigation`);
    assert.match(await page.locator("#channels-conversation .conversation-picker-name").textContent(), /^#skills-room/, `${owner}: the selector under the switch names it`);
    assert.equal(await page.locator("#channels-conversation .conversation-mark").textContent(), "#", `${owner}: a channel's mark`);
    assert.equal(await page.locator("#settings-menu > *").evaluateAll((nodes: Element[]) => nodes.map(node => node.matches(".connections-tabs") ? "switch" : node.matches(".conversation-picker") ? "picker" : node.localName)).then(String), "switch,picker,nav", `${owner}: switch, selector, sections`);
    assert.equal(await page.locator("#settings-panel .settings-card h2").first().textContent(), "This conversation’s skills", `${owner}: the skills card of Settings`);
    assert.deepEqual(await navLabels(page, '#settings-nav a[aria-current="page"]'), ["Skills"]);
    assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), channelId, `${owner}: the URL keeps the conversation`);
    assert.match(await page.locator(".channels-title h2").textContent(), /^#skills-room/);

    // Skills: the requests waiting there, and the organization's skill on and locked.
    const box = page.locator("#skills-pending");
    await box.locator("li").first().waitFor();
    const text = await box.innerText();
    assert.match(text, new RegExp(`Waiting for approval · ${waiting}`));
    assert.match(text, /Org Policy/);
    assert.match(text, /Decided by an organization admin\./);
    if (ids.here !== null) assert.match(text, new RegExp(`Members of this conversation decide it: ask the agent here to approve or reject request #${ids.here}\\.`));
    assert.match(text, new RegExp(`Request #${ids.admin} · by Other · `));
    assert.match(text, /<b>Tighten<\/b> the wording/, "the note is text, never markup");
    assert.equal(await box.locator("b").count(), 0);
    const policy = row(page, "org-policy");
    assert.equal(await policy.locator("input").isChecked(), true);
    assert.equal(await policy.locator("input").isDisabled(), true);
    assert.equal(await policy.locator("input").getAttribute("role"), "switch");
    assert.match(await policy.innerText(), /Organization\s*Always on/);
    assert.match(await policy.getAttribute("title"), /Always on for the whole organization\./);
    assert.equal(await policy.evaluate((node: Element) => node.matches(".connection-app-card") && node.parentElement!.matches(".connections-grid")), true, `${owner}: Connections' card in its grid`);
    assert.equal(await policy.locator(".connection-app-icon").textContent(), "OP", `${owner}: the initials, as a connection without a logo`);
    assert.match(await page.locator("#skills-info").innerText(), /load for everyone’s runs in this conversation/);

    // The views (Connections' tabs) and the search on their right.
    const tabs = page.locator("#skills-tools .connections-tabs button");
    const [activeTab, allTab] = await tabs.allTextContents();
    const on = await page.locator(".skill-card .skill-switch:checked").count();
    assert.ok(on >= 1, `${owner}: the organization's skill at least`);
    assert.equal(activeTab, `Active (${on})`, `${owner}: Active, with its count`);
    const total = Number(/^All \((\d+)\)$/.exec(allTab)?.[1]);
    assert.ok(total >= 3, `${owner}: All, with its count: ${allTab}`);
    assert.equal(await page.locator('#skills-tools .connections-tabs button[aria-pressed="true"]').textContent(), activeTab, `${owner}: opens on what loads here`);
    assert.equal(await shownRows(page).count(), on, `${owner}: only the skills that are on`);
    await page.getByRole("button", { name: allTab, exact: true }).click();
    await page.waitForFunction((count: number) => globalThis.document.querySelectorAll(".skill-card:not([hidden])").length === count, total);
    await page.locator("#skills-search").fill("release");
    await page.waitForFunction(() => globalThis.document.querySelectorAll(".skill-card:not([hidden])").length === 1);
    assert.match(await shownRows(page).innerText(), /release-notes/);
    await page.locator("#skills-search").fill("");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/channels-skills-all-${owner}.png`, fullPage: true }).catch(() => undefined);

    // A skill is ticked and saved for the conversation, with the CSRF token.
    await row(page, "deploy-helper").locator("input").check();
    assert.equal(await page.locator("#skills-savebar-text").textContent(), "1 to add");
    const [saved] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith(`/api/skills/${encodeURIComponent(channelId)}`) && r.request().method() === "POST"),
      page.getByRole("button", { name: "Save skills", exact: true }).click(),
    ]);
    assert.equal(saved.status(), 200, `${owner}: saved: ${await saved.text()}`);
    assert.equal(saved.request().headers()["x-cg-csrf"], boot.csrf, `${owner}: with the CSRF token`);
    assert.deepEqual(JSON.parse(saved.request().postData()).selected, ["deploy-helper"]);
    await page.waitForFunction(() => globalThis.document.getElementById("skills-savebar")!.hidden === true);
    assert.deepEqual(((await getChannelMeta(slugs[owner])) as any).skills, ["deploy-helper"], `${owner}: the server keeps it`);
    assert.match(await row(page, "deploy-helper").innerText(), /Added here\s*On/);
    assert.equal(await page.locator('#skills-tools .connections-tabs button[aria-pressed="true"]').textContent(), allTab, `${owner}: a save keeps the view`);
    await page.getByRole("button", { name: `Active (${on + 1})`, exact: true }).click();
    await page.waitForFunction((count: number) => globalThis.document.querySelectorAll(".skill-card:not([hidden])").length === count, on + 1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/channels-skills-active-${owner}.png`, fullPage: true }).catch(() => undefined);
    await page.getByRole("button", { name: allTab, exact: true }).click();

    // Unsaved ticks are asked about before another part opens.
    await row(page, "release-notes").locator("input").check();
    answers.accept = false;
    await page.locator("#settings-nav a", { hasText: "Variables" }).click();
    await page.waitForFunction(() => globalThis.document.querySelector('#settings-nav a[aria-current="page"]')!.firstChild?.textContent === "Skills");
    assert.equal(await row(page, "release-notes").locator("input").isChecked(), true, `${owner}: the ticks stay`);
    answers.accept = true;

    // Variables: saved with the CSRF token, listed by its last four characters only.
    await openPart(page, "Variables", "variables");
    assert.equal(new URL(page.url()).hash, `#${encodeURIComponent(channelId)}/variables`, `${owner}: the URL keeps the part`);
    assert.equal(await firstCard(page).textContent(), "This conversation’s variables");
    const VALUE = `channel-secret-${owner}-9f8e7d6c5b4a`;
    await page.locator('input[name="name"]').fill("ROOM_API_KEY");
    await page.locator('textarea[name="value"]').fill(VALUE);
    const [added] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith(`/api/channels/${encodeURIComponent(channelId)}`) && r.request().method() === "POST"),
      page.getByRole("button", { name: "Add variable" }).click(),
    ]);
    assert.equal(added.status(), 200, `${owner}: ${await added.text()}`);
    assert.equal(added.request().headers()["x-cg-csrf"], boot.csrf);
    assert.ok(!(await added.text()).includes(VALUE), `${owner}: the answer holds no value`);
    const variable = page.locator(".settings-row", { hasText: "ROOM_API_KEY" });
    await variable.waitFor();
    assert.match(await variable.innerText(), new RegExp(VALUE.slice(-4)));
    assert.match(await variable.innerText(), /set by \S/, `${owner}: the row says who set it`);
    assert.ok(!(await pageHolds(page)).includes(VALUE), `${owner}: the value is nowhere in the page`);
    assert.equal(await page.locator("#settings-status").textContent(), "Added ROOM_API_KEY. It reaches the next run here.");
    const unsigned = await page.evaluate(async ([base, id]: string[]) => (await fetch(`${base}/api/channels/${encodeURIComponent(id)}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "variable.remove", name: "ROOM_API_KEY" }) })).status, [boot.base, channelId]);
    assert.equal(unsigned, 403, `${owner}: no CSRF token, no write`);

    // Models: the server's own choices; a model is chosen and saved as the conversation's default.
    await openPart(page, "Models", "models");
    await page.locator("#channel-models select, #channel-models output").first().waitFor();
    assert.equal(await firstCard(page).textContent(), "Default model");
    assert.deepEqual(await page.locator("#channel-models .settings-label").allTextContents().then((labels: string[]) => labels.length >= 3), true, `${owner}: harness, model and effort`);
    const model = page.locator("#channel-setting-runtime-model");
    const choice = await model.locator("option").evaluateAll((options: any[]) => options.map(option => option.value).find(value => value) || "");
    assert.ok(choice, `${owner}: a model is offered`);
    assert.equal(await page.locator("#channel-models-save").isDisabled(), true, "nothing moved yet");
    await model.selectOption(choice);
    await page.waitForFunction(() => (globalThis.document.getElementById("channel-models-save") as HTMLButtonElement).disabled === false);
    const [stored] = await Promise.all([
      page.waitForResponse((r: any) => /\/settings\?/.test(r.url()) && r.request().method() === "POST"),
      page.locator("#channel-models-save").click(),
    ]);
    assert.equal(stored.status(), 200, `${owner}: ${await stored.text()}`);
    assert.equal(stored.request().headers()["x-cg-csrf"], boot.csrf);
    await page.waitForFunction(() => globalThis.document.getElementById("channel-models-status")?.textContent?.startsWith("Saved"));
    assert.equal(((await getChannelMeta(slugs[owner])) as any).model, choice, `${owner}: the conversation's default`);
    assert.match(await page.locator("#settings-panel").innerText(), /Mode and options/);

    // Access: a member reads it, with the reason they cannot change it.
    await openPart(page, "Access", "access");
    await page.locator("#channel-setting-access-who").waitFor();
    assert.equal(await page.locator("output#channel-setting-access-who").count(), 1, `${owner}: shown, not offered`);
    assert.equal(await page.locator("#channel-access-save").count(), 0);
    // An organization admin changes who can use the agent.
    await setUser(OWNER_IDS[owner], { isAdmin: true });
    await page.reload();
    await page.locator("select#channel-setting-access-who").waitFor();
    await page.locator("select#channel-setting-access-who").selectOption("admins");
    const [access] = await Promise.all([
      page.waitForResponse((r: any) => /\/settings\?/.test(r.url()) && r.request().method() === "POST"),
      page.locator("#channel-access-save").click(),
    ]);
    assert.equal(access.status(), 200, `${owner}: ${await access.text()}`);
    assert.deepEqual(JSON.parse(access.request().postData()).changes, [{ key: "access.who", value: "admins" }], "only what moved");
    await page.waitForFunction(() => globalThis.document.getElementById("channel-access-status")?.textContent?.startsWith("Saved"));
    assert.equal(((await getChannelMeta(slugs[owner])) as any).access, "admins");

    // Connections: the conversation's own Composio account (no token yet: the reader says so),
    // and its token form for an admin.
    await openPart(page, "Connections", "connections");
    await page.locator("#channel-apps h2", { hasText: "Connections" }).waitFor();
    await page.locator("#channel-apps", { hasText: "No Composio connection is configured for this identity." }).waitFor();
    assert.equal(await page.locator('form[data-form="shared-composio"]').count(), 1, `${owner}: an admin may set the conversation's token`);
    let cards = await page.locator("#settings-panel .settings-card h2").allTextContents();
    for (const title of ["Servers from the catalog", "This conversation’s MCP servers", "Make toolbox"]) assert.ok(!cards.includes(title), `${owner}: ${title} is not a connection: ${cards.join(", ")}`);
    // With applications: Settings' cards, each with its provider's logo (a failed one, initials).
    const apps = await steadyRoutes<Record<string, RouteAnswer>>(page, { "**/api/channels/*/apps*": { contentType: "application/json", body: JSON.stringify(INVENTORY) } });
    await page.locator('#channel-apps [data-action="apps-refresh"]').click();
    const gmail = page.locator('#channel-apps .connection-app-card[data-slug="gmail"]');
    await gmail.waitFor();
    assert.equal(await gmail.locator("img.connection-app-logo").getAttribute("src"), "https://logos.composio.dev/api/gmail");
    assert.match(await gmail.innerText(), /Gmail\s+2 accounts · 1 active/);
    await page.waitForFunction(() => {
      const icon = globalThis.document.querySelector('#channel-apps .connection-app-card[data-slug="slack"] .connection-app-icon');
      return icon?.textContent === "S" && !icon.querySelector("img");
    });
    assert.ok(logos.some(url => url.endsWith("/gmail")), `${owner}: the CDN was asked`);
    await page.locator("#channel-apps .connections-search").fill("gma");
    await page.waitForFunction(() => globalThis.document.querySelectorAll("#channel-apps .connection-app-card").length === 1);
    await gmail.click();
    await page.locator("#channel-apps .connection-detail h2", { hasText: "Gmail" }).waitFor();
    assert.equal(await page.locator("#channel-apps .connection-account-row").count(), 2, `${owner}: the application's accounts`);
    assert.match(await page.locator("#channel-apps").innerText(), /team-inbox[\s\S]*Active[\s\S]*Default account/);
    assert.equal(await page.locator("#channel-apps .connection-account-row button").count(), 0, `${owner}: nothing to change on an account here`);
    await page.getByRole("button", { name: "Back to apps" }).click();
    await gmail.waitFor();
    apps["**/api/channels/*/apps*"] = null;

    // MCP servers: the conversation's own, the catalog's and the Make toolbox.
    await openPart(page, "MCP servers", "mcps");
    await page.locator("#settings-panel .settings-card h2", { hasText: "Make toolbox" }).waitFor();
    cards = await page.locator("#settings-panel .settings-card h2").allTextContents();
    for (const title of ["This conversation’s MCP servers", "Servers from the catalog", "Make toolbox"]) assert.ok(cards.includes(title), `${owner}: ${title} in ${cards.join(", ")}`);
    assert.equal(await page.locator('form[data-form="shared-make"]').count(), 1, `${owner}: an admin may set the toolbox`);

    // API tokens: minted once into a dialog, gone with it; revoke.
    await openPart(page, "API tokens", "tokens");
    await page.getByText(/You have no tokens in this conversation\.|No tokens in this conversation\./).waitFor();
    await page.locator('form[data-form="token-create"] input[name="name"]').fill("Nightly export");
    const [minted] = await Promise.all([
      page.waitForResponse((r: any) => /\/api\/api-tokens\/[^/]+$/.test(r.url()) && r.request().method() === "POST"),
      page.getByRole("button", { name: "Create token" }).click(),
    ]);
    assert.equal(minted.status(), 200, `${owner}: a token is minted`);
    assert.equal(minted.request().headers()["x-cg-csrf"], boot.csrf);
    const dialog = page.locator("dialog.settings-token-dialog[open]");
    await dialog.waitFor();
    const token = await dialog.locator("input").inputValue();
    assert.ok(token.length > 20, `${owner}: the token is shown`);
    const tokenRow = page.locator(".settings-row", { hasText: "Nightly export" });
    await tokenRow.waitFor();
    assert.ok(!(await tokenRow.innerText()).includes(token), "the list shows the token's prefix and last four only");
    await dialog.getByRole("button", { name: "I’ve copied it" }).click();
    await page.locator("dialog.settings-token-dialog").waitFor({ state: "detached" });
    assert.ok(!(await pageHolds(page)).includes(token), `${owner}: the token is gone with the dialog`);
    const [revoked] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/revoke") && r.request().method() === "POST"),
      tokenRow.getByRole("button", { name: "Revoke" }).click(),
    ]);
    assert.equal(revoked.status(), 200, `${owner}: revoke`);
    await tokenRow.waitFor({ state: "detached" });

    // No sideways scroll on a phone.
    await page.setViewportSize({ width: 390, height: 800 });
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, `${owner}: no sideways scroll at phone width`);
    await page.setViewportSize({ width: 1280, height: 800 });

    // The scope switch: a section both scopes have stays shown, and switching back opens the same
    // conversation again.
    const base = new URL(home).pathname;
    const scopeTab = (label: string) => page.locator("#settings-menu > .connections-tabs button", { hasText: label });
    await openPart(page, "Connections", "connections");
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-channel-connections-${owner}.png`, fullPage: true });
    if (SHOTS) await page.locator("#settings-menu").screenshot({ path: `${SHOTS}/settings-scope-switch-channel-${owner}.png` });
    await scopeTab("Your settings").click();
    await page.locator('#settings-panel[data-scope="you"][data-section="connections"]').waitFor();
    assert.equal(new URL(page.url()).pathname, `${base}/settings/connections`, `${owner}: your own Connections`);
    assert.equal(await pressedScope(page), "Your settings");
    assert.deepEqual(await navGroups(page), YOUR_GROUPS, `${owner}: your sections, the shared ones in the same place`);
    assert.equal(await page.locator("#channels-conversation").count(), 0, `${owner}: no picker in your scope`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-your-scope-${owner}.png`, fullPage: true });
    if (SHOTS) await page.locator("#settings-menu").screenshot({ path: `${SHOTS}/settings-scope-switch-you-${owner}.png` });
    await scopeTab("Channel settings").click();
    await page.locator('#settings-panel[data-scope="channel"][data-section="connections"]').waitFor();
    assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), `${channelId}/connections`, `${owner}: the same conversation and section`);
    assert.match(await page.locator("#channels-conversation .conversation-picker-name").textContent(), /^#skills-room/);
    // A section only one scope has: API tokens gives way to General, and General to Skills.
    await openPart(page, "API tokens", "tokens");
    await scopeTab("Your settings").click();
    await page.locator('#settings-panel[data-scope="you"][data-section="general"]').waitFor();
    await scopeTab("Channel settings").click();
    await page.locator('#settings-panel[data-scope="channel"][data-section="skills"]').waitFor();

    // What needs attention: a red count on the top navigation's Settings item, on the scope switch,
    // on the conversation in the picker and the list, and on the menu's Connections and Skills.
    const ATTENTION = { you: { connections: 1, skills: 0 }, channels: [{ channelId, connections: 2, skills: 1 }], total: 4 };
    const attention = await steadyRoutes<Record<string, RouteAnswer>>(page, { "**/api/settings/attention*": { contentType: "application/json", body: JSON.stringify(ATTENTION) } });
    await page.reload();
    const topBadge = page.locator('.page-nav a[data-view="settings"] .nav-attention');
    await page.waitForFunction(() => globalThis.document.querySelector('.page-nav a[data-view="settings"] .nav-attention')?.textContent === "4");
    assert.equal(await topBadge.getAttribute("aria-label"), "4 need attention");
    const badgeOf = (locator: any) => locator.locator(".settings-attention").evaluateAll((items: any[]) => items.map(item => [item.textContent, item.getAttribute("aria-label")]));
    await page.locator('#settings-nav a[data-section="connections"] .settings-attention').waitFor();
    assert.deepEqual(await badgeOf(scopeTab("Your settings")), [["1", "1 needs attention"]], `${owner}: your scope's count`);
    assert.deepEqual(await badgeOf(scopeTab("Channel settings")), [["3", "3 need attention"]], `${owner}: every conversation's count`);
    assert.deepEqual(await badgeOf(page.locator('#settings-nav a[data-section="connections"]')), [["2", "2 need attention"]]);
    assert.deepEqual(await badgeOf(page.locator('#settings-nav a[data-section="skills"]')), [["1", "1 needs attention"]]);
    assert.deepEqual(await badgeOf(page.locator('#settings-nav a[data-section="variables"]')), []);
    assert.deepEqual(await badgeOf(page.locator("#channels-conversation")), [["3", "3 need attention"]], `${owner}: the selector's count`);
    // The selector's list: what needs attention first, said in words; search; Escape and an outside click close it.
    await page.locator("#channels-conversation").click();
    await page.locator("#channels-conversation-list").waitFor();
    assert.equal(await page.locator("#channels-conversation").getAttribute("aria-expanded"), "true");
    await page.waitForFunction(() => globalThis.document.activeElement?.id === "channels-picker-search");
    const urgent = page.locator('#channels-conversation-list [data-key="group:attention"]');
    assert.equal(await urgent.locator(".conversation-group-heading").textContent(), "Needs attention");
    const option = urgent.locator(`.conversation-option[data-channel="${channelId}"]`);
    assert.equal(await option.locator(".conversation-picker-meta").textContent(), "2 connections need reconnecting · 1 skill request waiting", `${owner}: the selector says it in words`);
    assert.equal(await option.getAttribute("aria-selected"), "true");
    assert.deepEqual(await badgeOf(option), [["3", "3 need attention"]]);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-conversation-picker-${owner}.png`, fullPage: true });
    await page.locator("#channels-picker-search").fill("no-such-room");
    await page.getByText("No conversation matches your search.", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#channels-conversation-list").waitFor({ state: "detached" });
    await page.waitForFunction(() => globalThis.document.activeElement?.id === "channels-conversation");
    await page.locator("#channels-conversation").click();
    await page.locator("#channels-conversation-list").waitFor();
    assert.equal(await page.locator("#channels-picker-search").inputValue(), "", `${owner}: the search starts empty again`);
    await page.mouse.click(900, 600);
    await page.locator("#channels-conversation-list").waitFor({ state: "detached" });
    const red = await page.locator('#settings-nav a[data-section="connections"] .settings-attention').evaluate((item: any) => globalThis.getComputedStyle(item).backgroundColor);
    const danger = await page.evaluate(() => { const probe = globalThis.document.createElement("span"); probe.style.color = "var(--danger)"; globalThis.document.body.append(probe); const color = globalThis.getComputedStyle(probe).color; probe.remove(); return color; });
    assert.equal(red, danger, `${owner}: the page's alert colour`);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-attention-channel-${owner}.png`, fullPage: true });
    await page.locator(".channels-back").click();
    await page.locator('#settings-panel[data-section="list"]').waitFor();
    assert.deepEqual(await badgeOf(page.locator(".channel-row", { hasText: "#" }).filter({ has: page.locator(".settings-attention") })), [["3", "3 need attention"]]);
    await scopeTab("Your settings").click();
    await page.locator('#settings-panel[data-scope="you"]').waitFor();
    assert.deepEqual(await badgeOf(page.locator('#settings-nav a[data-section="connections"]')), [["1", "1 needs attention"]]);
    assert.deepEqual(await badgeOf(page.locator('#settings-nav a[data-section="skills"]')), []);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-attention-you-${owner}.png`, fullPage: true });
    attention["**/api/settings/attention*"] = null;

    // The older Channels page's links open the same conversation and section here.
    await page.goto(`${home}/channels#${encodeURIComponent(channelId)}/connections`);
    await page.waitForURL((url: URL) => url.pathname.endsWith("/settings/channels"));
    assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), `${channelId}/connections`, `${owner}: the older link's section`);
    await page.locator('#settings-panel[data-scope="channel"][data-section="connections"]').waitFor();
    assert.deepEqual(await navLabels(page, '.page-nav a[aria-current="page"]'), ["Settings"]);

    // An older link to the Skills page opens the same conversation here; "Only me" opens your scope.
    await page.goto(`${home}/skills#${encodeURIComponent(channelId)}`);
    await page.waitForURL((url: URL) => url.pathname.endsWith("/settings/channels"));
    assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), channelId, `${owner}: the link's own conversation`);
    await row(page, "deploy-helper").waitFor();
    assert.equal(await row(page, "deploy-helper").locator("input").isChecked(), true);
    await page.goto(`${home}/skills#me`);
    await page.waitForURL((url: URL) => url.pathname.endsWith("/settings") && url.hash === "#skills");
    await page.locator('#settings-panel[data-section="skills"]').waitFor();

    // The session is gone when the list is asked for again.
    await page.route("**/api/channels", (route: any) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Activity is unavailable." }) }));
    await page.goto(`${home}/settings/channels`);
    await page.waitForFunction((expected: string) => globalThis.document.getElementById("settings-status")?.textContent?.startsWith(expected), SESSION_ENDED);
    assert.equal(await page.locator("#settings-status a").getAttribute("href"), "/activity/login");
    assert.equal(await page.locator(".channel-row").count(), 0, `${owner}: nothing of the conversations stays on screen`);

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});
