// Activity → Skills built on the dashboard kit (ui/activity/pages/skills.ts), in a real Chromium
// under the shell's exact policy, for a Slack person with a linked Teams account, a Teams-only and
// a Google-Chat-only person, each signed in through the real link exchange, against the real
// skills routes and catalog. The checkout's release does not claim `skills` yet (FEATURES.md), so
// the test serves the page from the same release with a page declaration added in memory.
//   - the conversations: "Only me" first, then the person's own conversation, with its count and
//     the requests waiting for approval; the Settings sections around it, Skills current;
//   - ticking a skill under "Only me" and saving it, with the CSRF token: the save bar counts it,
//     the server keeps it, the picker's count follows, and it is still ticked after a reload;
//   - search and the On/Off filter; a conversation's organization skill is on and locked;
//   - the requests waiting in a conversation, with who decides each (an organization admin, or the
//     conversation's own members) and the request's note as text, never markup;
//   - unsaved ticks are asked about before another conversation opens;
//   - a session refused on the list ends the page;
//   - no sideways scroll on a phone, no policy violation, no page error.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { saveChannelMeta, setUser, upsertChannelEntry, getUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
// The catalog modules are JavaScript whose inferred parameter types are narrower than their use.
const catalog: any = await import("../src/gateway/skills/catalog.js");
const authoring: any = await import("../src/gateway/skills/authoring.js");
const { forgetListMemberships } = await import("../src/gateway/dashboard-viewers.ts");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNER_LIST: Owner[] = ["slack", "teams", "gchat"];
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
const CHANNELS: Record<Owner, [string, string]> = { slack: ["CSKILLSUI", "slack"], teams: ["teams:19:skills@thread.tacv2", "msteams"], gchat: ["gchat:spaces/SKILLSUI", "googlechat"] };
const SECTIONS = ["General", "Voice calls", "Connections", "MCP servers", "Variables", "Skills", "SSH keys", "API tokens"];
const SESSION_ENDED = "Your session has ended. Sign in with a passkey or open the Dashboard again from your chat with the agent.";
// The page as a page declaration will claim it.
const SKILLS_PAGE = { view: "skills", label: "Skills", order: 61, paths: ["skills"], entry: "activity/pages/skills.js", styles: ["kit/kit.css", "activity/chrome.css", "activity/pages/skills.css"] };

const md = (name: string, description: string) => ({ path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n` });
catalog.putSkillRevision({ files: [md("Deploy Helper", "ships the app to production")], ownerKind: "local", createdBy: "U_ADMIN" });
catalog.putSkillRevision({ files: [md("Release Notes", "writes the changelog")], ownerKind: "local", createdBy: "U_ADMIN" });
catalog.putSkillRevision({ files: [md("Org Policy", "always on")], ownerKind: "local", createdBy: "U_ADMIN" });

const slugs: Record<Owner, string> = { slack: "", teams: "", gchat: "" };
beforeEach(async () => {
  for (const table of ["users", "activity_sessions", "channels", "channel_meta"]) {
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
// organization admin decides) and, where the catalog can scope a skill to the conversation, one of
// the conversation's own skill (its members decide). The catalog's channel scope takes only an id
// of letters, digits, `_` and `-` (src/gateway/skills/catalog.js normalizeChannelScope), which a
// Teams or Google Chat conversation id is not.
function pendingFor(owner: Owner): { admin: number; here: number | null } {
  const [channelId] = CHANNELS[owner];
  const admin = catalog.createProposal({ slug: "org-policy", kind: "change", files: [md("Org Policy", "stricter")], note: "<b>Tighten</b> the wording", proposedBy: "U_OTHER", channelSlug: slugs[owner] });
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(channelId)) return { admin: admin.id, here: null };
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
  const scripts: string[] = [];
  page.on("request", (request: any) => { if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname); });
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, scripts, home: page.url() };
}

const row = (page: any, name: string) => page.locator(".skills-row", { hasText: name });
const shownRows = (page: any) => page.locator(".skills-row:not([hidden])");

test("Skills on the kit for every owner: the conversations, saving 'Only me', search and filters, the requests waiting for approval, unsaved ticks, the end of the session, and no violation", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource({ activity: [SKILLS_PAGE] }) });
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  for (const owner of OWNER_LIST) {
    const ids = pendingFor(owner);
    const [channelId] = CHANNELS[owner];
    const { context, page, errors, csp, scripts, home } = await signedIn(browser, f, owner);
    scripts.length = 0;
    const response = await page.goto(`${home}/skills`);
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    await row(page, "deploy-helper").waitFor();
    assert.ok(scripts.includes(`/ui/${rev}/activity/pages/skills.js`), `${owner}: the entry: ${scripts.join(", ")}`);
    assert.deepEqual(scripts.filter(path => !path.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    assert.equal(await page.title(), "Skills · ChannelGate");
    const boot = await page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));

    // The Settings sections around it, Skills current; Settings is the dashboard's current page.
    assert.deepEqual(await page.locator(".settings-nav a").allTextContents(), SECTIONS, `${owner}: the sections`);
    assert.equal(await page.locator('.settings-nav a[aria-current="page"]').textContent(), "Skills");
    assert.equal(await page.locator('.settings-nav a[data-section="connections"]').getAttribute("href"), `${new URL(home).pathname}/settings/connections`);
    assert.equal(await page.locator('.page-nav a[aria-current="page"]').textContent(), "Settings");

    // The conversations: Only me first, then the person's own, with what waits there.
    const options = page.locator("#skills-channel option");
    assert.equal(await options.first().textContent(), "Only me — every conversation · 0 skills");
    assert.equal(await page.locator("#skills-channel").inputValue(), "me");
    const own = page.locator(`#skills-channel option[value="${channelId}"]`);
    const waiting = ids.here === null ? 1 : 2;
    assert.match(await own.textContent(), new RegExp(`^#skills-room.* · \\d+ skills? · ${waiting} waiting for approval$`), `${owner}: the conversation's own requests`);
    assert.equal(await page.locator("#skills-pending").isVisible(), false, "nothing waiting under Only me");
    assert.match(await page.locator("#skills-info").innerText(), /load into every run you start/);

    // Search and the On/Off filter.
    await page.locator("#skills-search").fill("release");
    await page.waitForFunction(() => globalThis.document.querySelectorAll(".skills-row:not([hidden])").length === 1);
    assert.match(await shownRows(page).innerText(), /release-notes/);
    await page.locator("#skills-search").fill("");
    await page.getByRole("button", { name: "On", exact: true }).click();
    await page.getByText("No skills match your search.").waitFor();
    await page.getByRole("button", { name: "All", exact: true }).click();

    // Only me: tick a skill and save it.
    await row(page, "deploy-helper").locator("input").check();
    await page.locator("#skills-savebar").waitFor();
    assert.equal(await page.locator("#skills-savebar-text").textContent(), "1 to add");
    assert.equal(await page.locator("#skills-count").textContent(), `1 on · ${await page.locator(".skills-row").count()} available`);
    const [saved] = await Promise.all([
      page.waitForResponse((r: any) => r.url().endsWith("/api/skills/me") && r.request().method() === "POST"),
      page.getByRole("button", { name: "Save skills", exact: true }).click(),
    ]);
    assert.equal(saved.status(), 200, `${owner}: saved: ${await saved.text()}`);
    assert.equal(saved.request().headers()["x-cg-csrf"], boot.csrf, `${owner}: with the CSRF token`);
    assert.deepEqual(JSON.parse(saved.request().postData()).selected, ["deploy-helper"]);
    await page.waitForFunction(() => globalThis.document.getElementById("skills-status")!.textContent === "Skills saved. They apply to the next run.");
    assert.equal(await page.locator("#skills-savebar").isVisible(), false);
    assert.equal(await options.first().textContent(), "Only me — every conversation · 1 skill");
    assert.deepEqual((await getUser(OWNER_IDS[owner]))?.skills, ["deploy-helper"], `${owner}: the server keeps it`);
    await page.reload();
    await row(page, "deploy-helper").waitFor();
    assert.equal(await row(page, "deploy-helper").locator("input").isChecked(), true, `${owner}: still ticked after a reload`);
    assert.equal(await row(page, "deploy-helper").locator(".skills-badge").textContent(), "Only me");

    // A conversation: the organization's skill on and locked, and the requests waiting there.
    await page.selectOption("#skills-channel", channelId);
    const box = page.locator("#skills-pending");
    await box.locator("li").first().waitFor();
    assert.equal(decodeURIComponent(new URL(page.url()).hash.slice(1)), channelId, `${owner}: the URL keeps the conversation`);
    const text = await box.innerText();
    assert.match(text, new RegExp(`Waiting for approval · ${waiting}`));
    assert.match(text, /Org Policy/);
    assert.match(text, /Edit a skill/);
    assert.match(text, /Decided by an organization admin\./);
    if (ids.here !== null) assert.match(text, new RegExp(`Members of this conversation decide it: ask the agent here to approve or reject request #${ids.here}\\.`));
    assert.match(text, new RegExp(`Request #${ids.admin} · by Other · `));
    assert.match(text, /<b>Tighten<\/b> the wording/, "the note is text, never markup");
    assert.equal(await box.locator("b").count(), 0);
    const policy = row(page, "org-policy");
    assert.equal(await policy.locator("input").isChecked(), true);
    assert.equal(await policy.locator("input").isDisabled(), true);
    assert.match(await policy.innerText(), /Always on for the whole organization\./);
    assert.match(await page.locator("#skills-info").innerText(), /load for everyone’s runs in this conversation/);

    // Unsaved ticks are asked about before another conversation opens.
    await row(page, "release-notes").locator("input").check();
    page.once("dialog", (dialog: any) => dialog.dismiss());
    await page.selectOption("#skills-channel", "me");
    await page.waitForFunction((id: string) => (globalThis.document.getElementById("skills-channel") as HTMLSelectElement).value === id, channelId);
    assert.equal(await row(page, "release-notes").locator("input").isChecked(), true, `${owner}: the ticks stay`);
    page.once("dialog", (dialog: any) => dialog.accept());
    await page.selectOption("#skills-channel", "me");
    await box.waitFor({ state: "hidden" });
    await row(page, "deploy-helper").waitFor();
    assert.equal(await page.locator("#skills-savebar").isVisible(), false);

    // No sideways scroll on a phone.
    await page.setViewportSize({ width: 390, height: 800 });
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true, `${owner}: no sideways scroll at phone width`);

    // The session is gone when the list is asked for again.
    await page.route("**/api/skills", (route: any) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Activity is unavailable." }) }));
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.waitForFunction((expected: string) => globalThis.document.getElementById("skills-status")!.textContent!.startsWith(expected), SESSION_ENDED);
    assert.equal(await page.locator(".skills-row").count(), 0, `${owner}: nothing of the skills stays on screen`);
    assert.equal(await page.locator("#skills-channel option").count(), 0);
    await page.unroute("**/api/skills");

    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);
    await context.close();
  }
});
