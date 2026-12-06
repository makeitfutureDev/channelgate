// The Activity shell in a real Chromium (src/web/activity-shell.ts): a page of the versioned
// release renders under its path-scoped policy with no violation, appears in the navigation of the
// release pages and the legacy pages alike, gets the shared theme and layout plus its own styles,
// and follows the reload contract when the served release changes (src/web/ui-headers.ts).
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { activityApp, cspCollector, harnessOverlay, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

type Owner = "slack" | "teams" | "gchat";

// A fresh browser context signed in through the real exchange of `owner`'s private link: the
// link page posts the secret and lands on the (legacy) home page.
async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  return { context, page, errors, csp, home: page.url() };
}

test("a release page renders for every owner under its policy, in both navigations, with its styles, and the policy refuses the rest", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const f = await activityApp(t);
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  for (const owner of ["slack", "teams", "gchat"] as Owner[]) {
    const { context, page, errors, csp, home } = await signedIn(browser, f, owner);
    // The legacy home page lists the release's page, by its declared order.
    const legacyNav = await page.locator(".page-nav a").allTextContents();
    assert.deepEqual(legacyNav.slice(3, 6), ["ROI", "Harness", "Subscriptions"], `${owner}: the legacy navigation`);
    csp.console.length = 0;
    await page.locator('.page-nav a[href$="/harness"]').click();
    await page.waitForURL(`${home}/harness`);
    await page.waitForFunction((expected: string) => globalThis.document.documentElement.dataset.ready === expected, rev);
    // The release page's own navigation, from its boot block.
    assert.deepEqual(await page.locator("#nav a").allTextContents(), legacyNav, `${owner}: one navigation for both kinds of page`);
    assert.equal(await page.locator('#nav a[aria-current="page"]').textContent(), "Harness");
    // The page's stylesheet, and the shared theme ahead of it.
    const styles = await page.evaluate(() => {
      const css = (selector: string) => globalThis.getComputedStyle(globalThis.document.querySelector(selector)!);
      return { outline: css("#cg-app").outlineColor, spacing: css("#title").letterSpacing, margin: css("body").margin, background: css("body").backgroundColor };
    });
    assert.equal(styles.outline, "rgb(1, 2, 3)", `${owner}: the page's styles apply`);
    assert.equal(styles.spacing, "3px");
    assert.equal(styles.margin, "0px", `${owner}: the shared theme applies`);
    assert.notEqual(styles.background, "rgba(0, 0, 0, 0)");
    assert.deepEqual(await csp.violations(), [], `${owner}: no violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], owner);

    if (owner === "slack") {
      // Negative probes: every other way to run code or load a resource is refused.
      const probes = await page.evaluate(async (current: string) => {
        const outcome = async (run: () => unknown) => { try { await run(); return "allowed"; } catch (error) { return (error as Error).name; } };
        const loaded = (element: HTMLLinkElement) => new Promise<string>((resolve) => {
          element.addEventListener("load", () => resolve("allowed")); element.addEventListener("error", () => resolve("refused"));
          globalThis.document.head.append(element);
        });
        const link = (href: string) => { const node = globalThis.document.createElement("link"); node.rel = "stylesheet"; node.href = href; return loaded(node); };
        const other = "0".repeat(64);
        return {
          inlineScript: await outcome(() => { const node = globalThis.document.createElement("script"); node.textContent = "globalThis.__ran = 1"; globalThis.document.head.append(node); }),
          innerHtml: await outcome(() => { globalThis.document.body.innerHTML = "<img src=x>"; }),
          otherRevision: await outcome(() => import(`/ui/${other}/kit/dom.js`)),
          outsideRelease: await outcome(() => import(["", "login.js"].join("/"))),
          sameRevision: await outcome(() => import(`/ui/${current}/kit/dom.js`)),
          styleOutside: await link("/styles.css"),
          styleOther: await link(`/ui/${other}/activity/harness.css`),
          worker: await outcome(() => new globalThis.Worker(`/ui/${current}/kit/dom.js`)),
          ran: (globalThis as any).__ran ?? null,
        };
      }, rev);
      assert.deepEqual(probes, { inlineScript: "TypeError", innerHtml: "TypeError", otherRevision: "TypeError", outsideRelease: "TypeError",
        sameRevision: "allowed", styleOutside: "refused", styleOther: "refused", worker: "TypeError", ran: null });
      const violations = await csp.violations();
      for (const directive of ["script-src-elem", "style-src-elem", "require-trusted-types-for"]) {
        assert.ok(violations.some((entry) => entry.startsWith(directive)), `${directive} reported: ${violations.join(", ")}`);
      }
    }
    await context.close();
  }
});

test("a release change reloads an idle tab, banners a tab with an open dialog, and tells a stream-only tab to reload", { skip: !process.env.CG_BROWSER_MODULE, timeout: 90_000 }, async (t) => {
  const source = overlaySource(harnessOverlay());
  const f = await activityApp(t, { source });
  const first = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  // One tab per owner: a session keeps at most two live streams.
  const ready = (page: any, rev: string) => page.waitForFunction((expected: string) => globalThis.document.documentElement.dataset.ready === expected, rev);
  const tabs = [];
  for (const [owner, hash] of [["slack", ""], ["teams", ""], ["gchat", "#sse-only"]] as [Owner, string][]) {
    const tab = await signedIn(browser, f, owner);
    await tab.page.goto(`${tab.home}/harness${hash}`);
    await ready(tab.page, first);
    tabs.push(tab);
  }
  const [idle, editing, listening] = tabs.map((tab) => tab.page);
  await editing.locator("#open-dialog").click();
  assert.equal(await editing.locator("#dialog").evaluate((dialog: HTMLDialogElement) => dialog.open), true);

  // A dashboard-only change of the same epoch: the idle tab reloads onto it, the others stay.
  source.set(harnessOverlay({ files: { "activity/harness.css": "#cg-app{outline:3px solid rgb(4, 5, 6)}\n#title{letter-spacing:3px}\n" } }));
  const second = f.store.current()!.revision;
  await ready(idle, second);
  assert.equal(await idle.locator("#cg-app").evaluate((node: Element) => globalThis.getComputedStyle(node).outlineColor), "rgb(4, 5, 6)");
  await editing.locator("#banner").waitFor();
  assert.equal(await editing.locator("#dialog").evaluate((dialog: HTMLDialogElement) => dialog.open), true, "the dialog stays open");
  await listening.waitForFunction((expected: string) => globalThis.document.documentElement.dataset.served === expected, second);
  assert.equal(await listening.locator("#reload-notice").count(), 0, "a release of the same epoch does not revoke the tab");

  // A raised epoch revokes the first revision: the stream-only tab is told to reload, and the
  // editing tab's save is refused with 409.
  source.set(harnessOverlay({ epoch: 1, files: { "activity/harness.css": "#cg-app{outline:3px solid rgb(7, 8, 9)}\n#title{letter-spacing:3px}\n" } }));
  const third = f.store.current()!.revision;
  await listening.locator("#reload-notice").waitFor();
  assert.equal(await listening.evaluate(() => globalThis.document.documentElement.dataset.ready), first, "the stream-only tab did not reload by itself");
  await editing.locator("#save").click();
  await editing.waitForFunction(() => globalThis.document.getElementById("status")!.textContent !== "");
  assert.equal(await editing.locator("#status").textContent(), "409 ui_reload_required");
  await ready(idle, third);
  for (const tab of tabs) await tab.context.close();
});
