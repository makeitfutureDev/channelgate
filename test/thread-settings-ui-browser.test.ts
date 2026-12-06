// One thread's Settings dialog of the versioned dashboard release (ui/views/thread-settings.ts), in
// a real Chromium under the release page's exact policy, against the real Activity router and its
// thread settings routes (src/web/activity-thread-settings.ts) over the real settings service. For
// each of the three signed-in owners, on a thread of their own chat system:
//   - the form renders the thread's harness, model and effort as the server shows them;
//   - a save sends the session's CSRF token and the release it runs, and is stored;
//   - a save on a form that went stale is refused by the server, said in the dialog's words, and
//     the form is filled again from what is stored now;
//   - the conversation's default is shown in its own words behind the Change choice;
//   - a thread the person does not take part in answers 403 and the dialog says how to get back;
//   - no secret of the conversation and no session value appears in the page;
//   - zero policy violations.
// The page is a test harness in the release (the Activity feed composes the dialog in a later
// slice): it opens the dialog through the surface's API client. The harness is never in public/ui.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { saveSettings } = await import("../src/config/settings.js");
const { getChannelEntry, saveChannelMeta, upsertChannelEntry } = await import("../src/config/store.js");
// Loosely typed: the JavaScript module's options are inferred from its defaults.
const { setChannelEnvVar } = await (import("../src/config/channel-env.js") as Promise<Record<string, any>>);
const { recordPlatformThreadRequest } = await import("../src/gateway/platform-threads.js");
const { indexSlackThread } = await import("../src/gateway/slack-threads.js");
const fx = await import("./fixtures/settings-fixture.ts");
const { activityApp, cspCollector, launchBrowser, OWNERS, overlaySource } = await import("./ui-browser-fixture.ts");

saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });

type Owner = "slack" | "teams" | "gchat";
const SECRET = "cg-thread-settings-secret-7f3a91d2c4";
const TARGETS: Record<Owner, { channelId: string; name: string; threadTs: string; others: string }> = {
  slack: { channelId: "CTSET01", name: "general", threadTs: "1700000000.000200", others: "1700000000.000300" },
  teams: { channelId: "teams:19:tset@thread.tacv2", name: "finance", threadTs: "1700000000000", others: "1700000000500" },
  gchat: { channelId: "gchat:spaces/TSET", name: "launch", threadTs: "spaces/TSET/threads/T1", others: "spaces/TSET/threads/T2" },
};
const OTHER_PERSON: Record<Owner, string> = { slack: "U_SOMEBODY", teams: "29:somebody", gchat: "somebody@example.com" };
const OWNER_IDS: Record<Owner, string> = { slack: OWNERS.slack, teams: OWNERS.teams, gchat: OWNERS.gchat };
const TITLE = "Release plan";
const GONE = "You no longer have access to this thread. Reload the page, or open a new dashboard link from your chat with the agent.";
const STALE = "This thread's settings were changed somewhere else while you were choosing. The form now shows the current ones: choose again.";
const CHANNEL_COPY = /^What every thread of this conversation runs on unless it has a choice of its own\./;

// Each owner's conversation, with a secret of its own, the owner's thread and somebody else's.
async function conversations(): Promise<Record<Owner, string>> {
  const slugs = {} as Record<Owner, string>;
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { channelId, name, threadTs, others } = TARGETS[owner];
    await upsertChannelEntry(channelId, { name, type: "channel" });
    const entry = await getChannelEntry(channelId);
    slugs[owner] = entry.slug;
    await saveChannelMeta(entry.slug, { access: "approved", env: setChannelEnvVar({}, { name: "DEPLOY_TOKEN", value: SECRET }) });
    for (const [thread, author] of [[threadTs, OWNER_IDS[owner]], [others, OTHER_PERSON[owner]]]) {
      if (owner === "slack") assert.ok(indexSlackThread({ channelId, slug: entry.slug, root: { ts: thread, user: author, text: TITLE }, agentEngaged: true }));
      else assert.ok(recordPlatformThreadRequest({ channelId, slug: entry.slug, threadKey: thread, userId: author, title: TITLE, opened: true, threaded: true,
        messageId: owner === "gchat" ? thread.replace("/threads/", "/messages/") : thread }));
    }
  }
  return slugs;
}

// The harness page: the dialog opened through the Activity surface's own API client.
const HARNESS = `import { activitySurface } from "../../kit/page.js";
import { openThreadSettings } from "../../views/thread-settings.js";
const surface = activitySurface();
globalThis.__openSettings = (channelId, threadTs, title) => openThreadSettings(surface.api, { channelId, threadTs, title }).ready;
document.documentElement.dataset.ready = "1";
`;
const PAGE = { view: "settings-harness", label: "Thread settings harness", order: 45, paths: ["thread-settings-harness"], requires: [],
  entry: "activity/pages/thread-settings-harness.js", styles: ["kit/kit.css", "views/thread-settings.css"] };
const OVERLAY = { files: { "activity/pages/thread-settings-harness.js": HARNESS }, activity: [PAGE] };

const bootOf = (page: any) => page.evaluate(() => JSON.parse(globalThis.document.getElementById("cg-boot")!.textContent!));
const settingsCall = (method: string, sub = "") => (response: any) => response.request().method() === method
  && new RegExp(`/api/conversations/[^/]+/settings${sub}\\?`).test(response.url());

test("the thread Settings dialog in the release: renders, saves with CSRF, surfaces a stale form and a lost thread, shows no secret, for every owner on their own chat system", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const slugs = await conversations();
  const f = await activityApp(t, { source: overlaySource(OVERLAY) });
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);

  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { channelId, threadTs, others } = TARGETS[owner];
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
    const home = page.url();
    scripts.length = 0;
    const response = await page.goto(`${home}/thread-settings-harness`);
    assert.equal(response.status(), 200, owner);
    assert.match(response.headers()["content-security-policy"], new RegExp(`script-src [^;]*/ui/${rev}/;`), `${owner}: the release's policy`);
    await page.waitForFunction(() => globalThis.document.documentElement.dataset.ready === "1");
    assert.ok(scripts.includes(`/ui/${rev}/views/thread-settings.js`), `${owner}: the view is the release's: ${scripts.join(", ")}`);
    assert.deepEqual(scripts.filter(path => !path.startsWith(`/ui/${rev}/`)), [], `${owner}: nothing from outside the release`);
    const boot = await bootOf(page);

    // The form renders as the server shows the thread: harness, model and effort (one license per
    // harness here, so no license row), each following the default.
    const opened = page.evaluate(([c, th, title]: string[]) => (globalThis as any).__openSettings(c, th, title), [channelId, threadTs, TITLE]);
    await opened;
    const dialog = page.locator("#thread-settings-dialog");
    assert.equal(await dialog.evaluate((node: HTMLDialogElement) => node.open), true, `${owner}: the dialog is open`);
    assert.equal(await page.locator("#thread-settings-thread").textContent(), TITLE);
    assert.deepEqual(await page.locator("#thread-settings-form label").allTextContents(), ["Harness", "Model", "Effort"], `${owner}: the rows (${await page.locator("#thread-settings-error").textContent()})`);
    assert.equal(await page.locator("#thread-setting-runtime-license").count(), 0);
    assert.match(await page.locator("#thread-setting-runtime-model option").first().textContent(), /^Default: .+ \(from the gateway default\)$/, owner);
    const efforts = await page.locator("#thread-setting-runtime-effort option").evaluateAll((nodes: HTMLOptionElement[]) => nodes.map(node => node.value));
    assert.ok(efforts.includes("high") && efforts.includes("low"), `${owner}: the effort choices: ${efforts.join(", ")}`);
    assert.equal(await page.locator("#thread-settings-save").isDisabled(), true, `${owner}: nothing to save yet`);
    assert.equal(await page.locator("#thread-settings-error").textContent(), "");

    // A save sends the session's CSRF token and the release it runs, and is stored.
    await page.selectOption("#thread-setting-runtime-effort", "high");
    assert.equal(await page.locator("#thread-settings-save").isDisabled(), false);
    const [saved] = await Promise.all([page.waitForResponse(settingsCall("POST")), page.locator("#thread-settings-save").click()]);
    assert.equal(saved.status(), 200, `${owner}: saved`);
    const sentHeaders = saved.request().headers();
    assert.equal(sentHeaders["x-cg-csrf"], boot.csrf, `${owner}: the session's CSRF token`);
    assert.equal(sentHeaders["x-cg-ui-client"], boot.ui, `${owner}: the release the tab runs`);
    assert.deepEqual(JSON.parse(saved.request().postData()), { scope: "thread", changes: [{ key: "runtime.effort", value: "high" }], expected: { engine: "", licensePool: "", model: "", effort: "" } });
    await page.locator("#thread-settings-status", { hasText: /^Saved\. .+ It applies from the next message in this thread\.$/ }).waitFor();
    assert.deepEqual(fx.threadRows(slugs[owner], threadTs), { effort: "high" }, `${owner}: stored`);
    assert.equal(await page.locator("#thread-setting-runtime-effort").inputValue(), "high", `${owner}: filled again from what is stored`);

    // Somebody changes the thread elsewhere while the form is open: the next save is refused as
    // stale, said in the dialog's words, and the form shows what is stored now.
    const elsewhere = await page.evaluate(async ({ base, csrf, path }: { base: string; csrf: string; path: string }) => {
      const at = `${base}/api/conversations/${path}`;
      const shown = await (await fetch(`${at.replace("/settings?", "/settings/shown?")}`)).json();
      const answer = await fetch(at, { method: "POST", headers: { "Content-Type": "application/json", "X-CG-CSRF": csrf },
        body: JSON.stringify({ scope: "thread", changes: [{ key: "runtime.effort", value: "low" }], expected: shown.expected }) });
      return answer.status;
    }, { base: boot.base, csrf: boot.csrf, path: `${encodeURIComponent(channelId)}/settings?thread=${encodeURIComponent(threadTs)}` });
    assert.equal(elsewhere, 200, `${owner}: the change made elsewhere`);
    await page.selectOption("#thread-setting-runtime-effort", "");
    const [stale] = await Promise.all([page.waitForResponse(settingsCall("POST")), page.locator("#thread-settings-save").click()]);
    assert.equal(stale.status(), 409, `${owner}: refused as stale`);
    await page.locator("#thread-settings-error", { hasText: STALE }).waitFor();
    await page.waitForFunction(() => (globalThis.document.getElementById("thread-setting-runtime-effort") as HTMLSelectElement | null)?.value === "low");
    assert.deepEqual(fx.threadRows(slugs[owner], threadTs), { effort: "low" }, `${owner}: the stale form overwrote nothing`);

    // The conversation's default, behind the Change choice, in its own words.
    await page.selectOption("#thread-settings-scope", "channel");
    await page.locator("#thread-settings-copy", { hasText: CHANNEL_COPY }).waitFor();
    await page.locator("#thread-setting-runtime-effort").waitFor();
    assert.equal(await page.locator("#thread-setting-runtime-effort").inputValue(), "", `${owner}: the conversation has no default of its own`);

    // A thread the person does not take part in: every route answers 403, and the dialog says how to get back.
    const [refused] = await Promise.all([page.waitForResponse(settingsCall("GET", "/shown")),
      page.evaluate(([c, th]: string[]) => (globalThis as any).__openSettings(c, th, "Theirs"), [channelId, others])]);
    assert.equal(refused.status(), 403, `${owner}: not a participant`);
    assert.equal(await page.locator("#thread-settings-error").textContent(), GONE, `${owner}: the way back`);
    assert.equal(await page.locator("#thread-settings-form select").count(), 0, `${owner}: no form for that thread`);
    assert.equal(await page.locator("#thread-settings-scope").inputValue(), "thread", `${owner}: opened on the thread again`);

    // Nothing secret in the page: not the conversation's secret, and no session value outside the boot block.
    const sessionId = new URL(home).pathname.split("/").pop()!;
    const shownHtml = await page.evaluate(() => {
      const copy = globalThis.document.documentElement.cloneNode(true) as HTMLElement;
      copy.querySelector("#cg-boot")?.remove();
      return copy.outerHTML;
    });
    for (const secret of [SECRET, boot.csrf, sessionId]) assert.ok(!shownHtml.includes(secret), `${owner}: the page shows no secret`);
    assert.ok(!(await dialog.innerText()).includes("DEPLOY_TOKEN"), `${owner}: no secret's name either`);

    await page.locator("#thread-settings-cancel").click();
    assert.equal(await dialog.evaluate((node: HTMLDialogElement) => node.open), false, `${owner}: Close closes`);
    assert.deepEqual(await csp.violations(), [], `${owner}: no policy violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], `${owner}: no page error`);
    await context.close();
  }
});
