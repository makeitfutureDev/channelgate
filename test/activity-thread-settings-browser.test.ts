// The thread Settings dialog of the dashboard release (ui/views/thread-settings.ts) against stubbed
// settings answers, in a real Chromium under the release page's policy: it draws what the settings
// core says this person may choose, and decides nothing itself.
//   - an option the server marks `locked` (the stored value this person cannot choose again) is
//     shown as the current value, selected and disabled, so it cannot be chosen back;
//   - an option marked `card` says it needs an approval, with its note;
//   - a setting that is not editable shows its value and the server's reason, with no select;
//   - a save still sends only the moved setting with the stored rows the form was filled from;
//   - an answer from an older server (no `locked`, `card` or `accepts`) renders as it did before.
// The routes are stubbed with page.route, so the answers are exactly the ones written here; the
// real routes are covered by test/thread-settings-ui-browser.test.ts. The harness page is a test
// overlay of the release, never in public/ui.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { activityApp, cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const CHANNEL = "CTDLG01", THREAD = "1700000000.000400", TITLE = "Release plan";
const REASON = "Only an organization admin can change this conversation's effort.";
const EXPECTED = { engine: "claude", licensePool: "", model: "opus", effort: "high" };

type View = Record<string, unknown>;
// The four runtime views as the settings core answers them today: the stored model `opus` is
// listed `locked` (an organization admin put it in place), `haiku` only through an approval card,
// and the effort cannot be changed here.
const CURRENT: View[] = [
  { key: "runtime.harness", scope: "thread", label: "Harness", kind: "choice", value: "claude", effective: "claude", inheritedFrom: null,
    options: [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }], accepts: ["claude", "codex"], editable: true, reason: "" },
  { key: "runtime.model", scope: "thread", label: "Model", kind: "choice", value: "opus", effective: "opus", inheritedFrom: null,
    options: [{ value: "opus", label: "Opus", locked: true }, { value: "sonnet", label: "Sonnet" }, { value: "haiku", label: "Haiku", card: true, note: "an organization admin approves it" }],
    accepts: ["sonnet"], editable: true, reason: "" },
  { key: "runtime.effort", scope: "thread", label: "Effort", kind: "choice", value: "high", effective: "high", inheritedFrom: null,
    options: [{ value: "high", label: "High", locked: true }], accepts: [], editable: false, reason: REASON },
];
// The same thread as an older server answered it: no `accepts`, no `locked` or `card`, every row editable.
const OLDER: View[] = [
  { key: "runtime.harness", scope: "thread", label: "Harness", kind: "choice", value: "claude", effective: "claude", inheritedFrom: null,
    options: [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }], editable: true, reason: "" },
  { key: "runtime.model", scope: "thread", label: "Model", kind: "choice", value: "opus", effective: "opus", inheritedFrom: null,
    options: [{ value: "opus", label: "Opus", note: "The largest model" }, { value: "sonnet", label: "Sonnet" }, { value: "haiku", label: "Haiku" }], editable: true, reason: "" },
  { key: "runtime.effort", scope: "thread", label: "Effort", kind: "choice", value: "high", effective: "high", inheritedFrom: null,
    options: [{ value: "high", label: "High" }, { value: "low", label: "Low" }], editable: true, reason: "" },
];

const HARNESS = `import { activitySurface } from "../../kit/page.js";
import { openThreadSettings } from "../../views/thread-settings.js";
const surface = activitySurface();
globalThis.__openSettings = (channelId, threadTs, title) => openThreadSettings(surface.api, { channelId, threadTs, title }).ready;
document.documentElement.dataset.ready = "1";
`;
const PAGE = { view: "settings-dialog-harness", label: "Thread settings harness", order: 45, paths: ["thread-settings-dialog-harness"], requires: [],
  entry: "activity/pages/thread-settings-dialog-harness.js", styles: ["kit/kit.css", "views/thread-settings.css"] };
const OVERLAY = { files: { "activity/pages/thread-settings-dialog-harness.js": HARNESS }, activity: [PAGE] };

const optionsOf = (page: any, key: string) => page.locator(`#thread-setting-runtime-${key} option`).evaluateAll((nodes: HTMLOptionElement[]) =>
  nodes.map(node => ({ value: node.value, text: node.textContent, disabled: node.disabled, selected: node.selected })));

test("the thread Settings dialog draws locked and card choices and a read-only reason from the server's views, and an older answer as before", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(OVERLAY) });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);

  // The settings routes answer from `views`; every save is recorded and answered as stored.
  let views = CURRENT;
  const saves: unknown[] = [];
  await page.route((url: URL) => /\/api\/conversations\/[^/]+\/settings(?:\/(?:shown|options))?$/.test(url.pathname), (route: any) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname.endsWith("/shown")) return json({ expected: EXPECTED });
    if (pathname.endsWith("/options")) return json({ options: (views.find(view => view.key === searchParams.get("key"))?.options) ?? [] });
    if (request.method() === "POST") {
      saves.push(JSON.parse(request.postData()));
      return json({ ok: true, changed: [{ key: "runtime.model", label: "Model", said: "the model is now Sonnet" }], notes: [] });
    }
    return json({ settings: views });
  });

  await page.goto(await f.link("slack"));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  await page.goto(`${page.url()}/thread-settings-dialog-harness`);
  await page.waitForFunction(() => globalThis.document.documentElement.dataset.ready === "1");
  const open = () => page.evaluate(([c, th, title]: string[]) => (globalThis as any).__openSettings(c, th, title), [CHANNEL, THREAD, TITLE]);

  await open();
  assert.deepEqual(await page.locator("#thread-settings-form label").allTextContents(), ["Harness", "Model", "Effort"]);
  // The locked option is the current value, shown and selected, and cannot be chosen; the card
  // option says it needs an approval, with its note.
  assert.deepEqual(await optionsOf(page, "model"), [
    { value: "", text: "Default (follow the conversation)", disabled: false, selected: false },
    { value: "opus", text: "Opus (current)", disabled: true, selected: true },
    { value: "sonnet", text: "Sonnet", disabled: false, selected: false },
    { value: "haiku", text: "Haiku (needs an approval; an organization admin approves it)", disabled: false, selected: false },
  ]);
  assert.equal(await page.locator("#thread-setting-runtime-model").inputValue(), "opus");
  // The effort cannot be changed: its value and the server's reason, no select.
  const effort = page.locator('.thread-settings-row[data-key="runtime.effort"]');
  assert.equal(await effort.locator("select").count(), 0, "no select for a setting that cannot be changed");
  assert.equal(await effort.locator("output").textContent(), "High");
  assert.equal(await effort.locator(".thread-settings-hint").textContent(), REASON);
  assert.equal(await effort.locator("label").getAttribute("for"), await effort.locator("output").getAttribute("id"), "the label names the value");

  // Moving off the locked value: it cannot be chosen back, and the save sends only the moved
  // setting with the stored rows the form was filled from.
  await page.selectOption("#thread-setting-runtime-model", "sonnet");
  await assert.rejects(page.selectOption("#thread-setting-runtime-model", "opus", { timeout: 1_000 }), "the locked option is not choosable");
  assert.equal(await page.locator("#thread-setting-runtime-model").inputValue(), "sonnet");
  await page.locator("#thread-settings-save").click();
  await page.locator("#thread-settings-status", { hasText: /^Saved\. the model is now Sonnet\./ }).waitFor();
  assert.deepEqual(saves, [{ scope: "thread", changes: [{ key: "runtime.model", value: "sonnet" }], expected: EXPECTED }]);

  // An older server's answer: every row a select, no option disabled, labels as before.
  views = OLDER;
  await open();
  assert.equal(await page.locator("#thread-settings-form select").count(), 3, "every row is a select");
  assert.equal(await page.locator("#thread-settings-form output").count(), 0);
  assert.deepEqual(await optionsOf(page, "model"), [
    { value: "", text: "Default (follow the conversation)", disabled: false, selected: false },
    { value: "opus", text: "Opus", disabled: false, selected: true },
    { value: "sonnet", text: "Sonnet", disabled: false, selected: false },
    { value: "haiku", text: "Haiku", disabled: false, selected: false },
  ]);
  assert.deepEqual((await optionsOf(page, "effort")).map((option: { text: string }) => option.text), ["Default (follow the conversation)", "High", "Low"]);
  assert.equal(await page.locator("#thread-settings-form .thread-settings-hint").allTextContents().then((all: string[]) => all.every(hint => hint === "This thread's own choice.")), true);

  assert.deepEqual(await csp.violations(), [], "no policy violation");
  assert.deepEqual(csp.console, [], "no policy message");
  assert.deepEqual(errors, [], "no page error");
  await context.close();
});
