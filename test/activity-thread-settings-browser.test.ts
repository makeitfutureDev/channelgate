// The thread Settings dialog of the dashboard release (ui/views/thread-settings.ts) against stubbed
// settings answers, in a real Chromium under the release page's policy: it draws what the settings
// core says this person may choose, and decides nothing itself.
//   - an option the server marks `locked` (the stored value this person cannot choose again) is
//     shown as the current value, selected and disabled, so it cannot be chosen back;
//   - an option marked `card` says it needs an approval, with its note;
//   - a setting that is not editable shows its value and the server's reason, with no select;
//   - a save still sends only the moved setting with the stored rows the form was filled from;
//   - an answer from an older server (no `locked`, `card` or `accepts`) renders as it did before;
//   - the "This conversation" section draws the workspace, directory and VPN views (see its test).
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

// "This conversation": the conversation's workspace and directory settings, each group read in a
// request of its own, and the VPN read on its own and drawn when it arrives.
const ADMIN_ONLY = "Only an organization admin can change this conversation's folders.";
const WORKSPACE: View[] = [
  { key: "workspace.workDir", scope: "channel", group: "workspace", label: "Work folder", kind: "text", value: "", effective: "/home/agent/ChannelGate/slack/dev", inheritedFrom: "gateway",
    options: null, accepts: null, editable: false, reason: ADMIN_ONLY, detail: "Default gateway folder (~/ChannelGate/slack/dev)" },
  { key: "workspace.extraFolders", scope: "channel", group: "workspace", label: "Additional folders", kind: "text", value: "ro /srv/shared\nrw /srv/build", effective: "ro /srv/shared\nrw /srv/build", inheritedFrom: null,
    options: null, accepts: null, multiline: true, editable: false, reason: ADMIN_ONLY },
  { key: "workspace.driveFolder", scope: "channel", group: "workspace", label: "Google Drive folder", kind: "text", value: "", effective: "", inheritedFrom: null,
    options: null, accepts: null, editable: false, reason: ADMIN_ONLY, detail: "No Drive folder is linked." },
];
const directory = (description: string, examples: string): View[] => [
  { key: "directory.description", scope: "channel", group: "directory", label: "Agent description", kind: "text", value: description, effective: description, inheritedFrom: null, options: null, accepts: null, editable: true, reason: "" },
  { key: "directory.examples", scope: "channel", group: "directory", label: "Agent examples", kind: "text", value: examples, effective: examples, inheritedFrom: null, options: null, accepts: null, multiline: true, editable: true, reason: "" },
  { key: "directory.hidden", scope: "channel", group: "directory", label: "Hidden from the agent directory", kind: "toggle", value: false, effective: false, inheritedFrom: null, options: null, accepts: [true, false], editable: true, reason: "" },
];
const vpn = (value: boolean, accepts: boolean[], detail: string): View[] => [
  { key: "vpn.enabled", scope: "channel", group: "vpn", label: "VPN", kind: "toggle", value, effective: value, inheritedFrom: null, options: null, accepts, editable: true, reason: "", detail },
];
const EXAMPLE_REFUSAL = "An example is at most 160 characters.";

test("the thread Settings dialog draws a 'This conversation' section from the workspace, directory and VPN views, saves only its moved settings, switches the VPN at once, and shows no section for an older answer", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(OVERLAY) });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);

  // Each group answers from its own list; `older` answers as a gateway without these groups. The
  // VPN answer is held until the test releases it. Every request and every POST body is recorded.
  let older = false;
  let directoryViews = directory("Release planning", "Plan a release\nWrite notes");
  let vpnViews = vpn(false, [true, false], "The VPN is off.");
  let releaseVpn: () => void = () => undefined;
  let vpnHeld = new Promise<void>(resolve => { releaseVpn = resolve; });
  const asked: string[] = [];
  const posts: any[] = [];
  const answers: { status: number; body: unknown }[] = [];
  await page.route((url: URL) => /\/api\/conversations\/[^/]+\/settings(?:\/(?:shown|options))?$/.test(url.pathname), async (route: any) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname.endsWith("/shown")) return json({ expected: EXPECTED });
    if (pathname.endsWith("/options")) return json({ options: (CURRENT.find(view => view.key === searchParams.get("key"))?.options) ?? [] });
    if (request.method() === "POST") {
      posts.push(JSON.parse(request.postData()));
      const answer = answers.shift() ?? { status: 200, body: { ok: true, changed: [], notes: [] } };
      return json(answer.body, answer.status);
    }
    const group = searchParams.get("group");
    if (group) asked.push(`${group}:${searchParams.get("scope")}`);
    if (group && older) return json({ error: "Unknown group." }, 400);
    if (group === "workspace") return json({ settings: WORKSPACE });
    if (group === "directory") return json({ settings: directoryViews });
    if (group === "vpn") { await vpnHeld; return json({ settings: vpnViews }); }
    return json({ settings: CURRENT });
  });

  await page.goto(await f.link("slack"));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  await page.goto(`${page.url()}/thread-settings-dialog-harness`);
  await page.waitForFunction(() => globalThis.document.documentElement.dataset.ready === "1");
  const open = () => page.evaluate(([c, th, title]: string[]) => (globalThis as any).__openSettings(c, th, title), [CHANNEL, THREAD, TITLE]);
  const labels = () => page.locator("#thread-settings-conversation-form label").allTextContents();
  const row = (key: string) => page.locator(`#thread-settings-conversation-form .thread-settings-row[data-key="${key}"]`);
  const toggleOptions = (key: string) => row(key).locator("option").evaluateAll((nodes: HTMLOptionElement[]) =>
    nodes.map(node => ({ value: node.value, text: node.textContent, disabled: node.disabled, selected: node.selected })));

  // The dialog is ready while the VPN is still being read: the runtime rows and the two groups are drawn, the VPN is not.
  await open();
  assert.deepEqual(await page.locator("#thread-settings-form label").allTextContents(), ["Harness", "Model", "Effort"], "the runtime rows are unchanged");
  assert.equal(await page.locator("#thread-settings-conversation").isVisible(), true);
  assert.equal(await page.locator("#thread-settings-conversation h3").textContent(), "This conversation");
  assert.deepEqual(await labels(), ["Work folder", "Additional folders", "Google Drive folder", "Agent description", "Agent examples", "Hidden from the agent directory"]);
  assert.deepEqual([...asked].sort(), ["directory:channel", "vpn:channel", "workspace:channel"], "one request per group, at the conversation's scope");

  // A setting this person cannot change: its value (or None), the server's detail and its reason, no control.
  const workDir = row("workspace.workDir");
  assert.equal(await workDir.locator("input, textarea, select").count(), 0);
  assert.equal(await workDir.locator("output").textContent(), "None");
  assert.deepEqual(await workDir.locator(".thread-settings-hint").allTextContents(), ["Default gateway folder (~/ChannelGate/slack/dev)", ADMIN_ONLY]);
  assert.equal(await row("workspace.extraFolders").locator("output").textContent(), "ro /srv/shared\nrw /srv/build");
  assert.deepEqual(await row("workspace.driveFolder").locator(".thread-settings-hint").allTextContents(), ["No Drive folder is linked.", ADMIN_ONLY]);
  // A text that can be changed is an input, a multi-line one a textarea, a toggle a select of what it accepts.
  assert.equal(await row("directory.description").locator("input[type=text]").inputValue(), "Release planning");
  assert.equal(await row("directory.examples").locator("textarea").inputValue(), "Plan a release\nWrite notes");
  assert.deepEqual(await toggleOptions("directory.hidden"), [
    { value: "true", text: "On", disabled: false, selected: false },
    { value: "false", text: "Off", disabled: false, selected: true },
  ]);
  assert.equal(await page.locator("#thread-settings-conversation-save").isDisabled(), true, "nothing moved yet");

  // The VPN is drawn when its answer arrives, acting at once.
  releaseVpn();
  await row("vpn.enabled").waitFor();
  assert.equal((await labels()).at(-1), "VPN");
  assert.deepEqual(await row("vpn.enabled").locator(".thread-settings-hint").allTextContents(), ["The VPN is off.", "Changes at once, without Save."]);

  // Save sends only the moved settings of the section, without the runtime rows' `expected`; the
  // layer's refusal is shown under the setting it names, and the edits stay for another try.
  await row("directory.description").locator("input").fill("Plans releases and writes their notes");
  await row("directory.examples").locator("textarea").fill("Plan a release\nWrite notes\nTag the build");
  answers.push({ status: 400, body: { ok: false, refusal: { code: "invalid", key: "directory.examples", text: EXAMPLE_REFUSAL } } });
  await page.locator("#thread-settings-conversation-save").click();
  await row("directory.examples").locator(".thread-settings-refusal", { hasText: EXAMPLE_REFUSAL }).waitFor();
  const moved = { scope: "channel", changes: [
    { key: "directory.description", value: "Plans releases and writes their notes" },
    { key: "directory.examples", value: "Plan a release\nWrite notes\nTag the build" },
  ] };
  assert.deepEqual(posts, [moved]);
  assert.equal(await row("directory.examples").locator("textarea").inputValue(), "Plan a release\nWrite notes\nTag the build");

  directoryViews = directory("Plans releases and writes their notes", "Plan a release\nWrite notes\nTag the build");
  answers.push({ status: 200, body: { ok: true, changed: [{ key: "directory.description", said: "the agent description is set" }, { key: "directory.examples", said: "the agent examples are set" }], notes: [] } });
  await page.locator("#thread-settings-conversation-save").click();
  await page.locator("#thread-settings-conversation-status", { hasText: "Saved. the agent description is set; the agent examples are set." }).waitFor();
  assert.deepEqual(posts, [moved, moved]);
  assert.equal(await row("directory.examples").locator(".thread-settings-refusal").count(), 0);
  assert.equal(await page.locator("#thread-settings-conversation-save").isDisabled(), true, "the section was read again");
  assert.equal(await page.locator("#thread-settings-save").isDisabled(), true, "the runtime rows did not move");

  // The VPN switch posts on its own, never with a save, and is held until its status is read again.
  vpnHeld = new Promise<void>(resolve => { releaseVpn = resolve; });
  vpnViews = vpn(true, [], "The VPN is changing state. Refresh its status before retrying.");
  answers.push({ status: 200, body: { ok: true, changed: [{ key: "vpn.enabled", said: "the VPN is on" }], notes: ["A starting VPN is not connected yet."] } });
  await row("vpn.enabled").locator("select").selectOption("true");
  await page.locator("#thread-settings-conversation-status", { hasText: "Saved. the VPN is on. A starting VPN is not connected yet." }).waitFor();
  assert.deepEqual(posts.at(-1), { scope: "channel", changes: [{ key: "vpn.enabled", value: true }] });
  assert.equal(await row("vpn.enabled").locator("select").isDisabled(), true, "held while its status is read");
  releaseVpn();
  // A stored value the view no longer accepts is shown as the current one and cannot be chosen.
  await row("vpn.enabled").locator(".thread-settings-detail", { hasText: "changing state" }).waitFor();
  assert.deepEqual(await toggleOptions("vpn.enabled"), [{ value: "true", text: "On (current)", disabled: true, selected: true }]);
  assert.equal(posts.length, 3);

  // A gateway without these groups: no section, and the runtime rows as before.
  older = true;
  await open();
  assert.equal(await page.locator("#thread-settings-conversation").isVisible(), false, "no section");
  assert.equal(await page.locator("#thread-settings-conversation .thread-settings-row").count(), 0);
  assert.deepEqual(await page.locator("#thread-settings-form label").allTextContents(), ["Harness", "Model", "Effort"]);

  assert.deepEqual(await csp.violations(), [], "no policy violation");
  assert.deepEqual(csp.console, [], "no policy message");
  assert.deepEqual(errors, [], "no page error");
  await context.close();
});
