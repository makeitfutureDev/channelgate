// The two limits the Automations board line closed, in a real Chromium:
//   - the release board (ui/views/automation-board.ts) on the admin dashboard: an automation's
//     Settings tab has the legacy board's "When a run fails" section; it shows the saved webhook's
//     host only (never its URL), shows the thread, webhook and person fields only when they apply,
//     and saves a failure route through the same `update` write the legacy board uses;
//   - the admin dashboard WITHOUT a dashboard release (the legacy shell): the sidebar's Automations
//     badge reads GET /api/automation-board/attention with the admin marker, reads "99+" above 99,
//     hides at zero and drops as soon as the open board reports its own count (an acknowledgement).
// The board's answers and the item write are synthetic (route fixtures).
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
delete process.env.ADMIN_PASSWORD;
const { setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { ensureUserAdminAccount } = await import("../src/config/admin-accounts.js");
const { createAdminSession } = await import("../src/web/auth.js");
const { createWebApp } = await import("../src/web/app.js");
const { cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const SECRET_HOOK = "https://hooks.example.com/automation/secret-token-123";
const roi = { minutes: 0, rate: 0, effectiveRate: 0, usesDefaultRate: false, configured: false, counted: 0, hoursSaved: 0, valueUsd: 0, costUsd: 0, netUsd: null, multiple: null };
function board(attention: number) {
  const task = {
    id: "digest", channelId: "C_BOARD", conversation: "#reports", platform: "slack", personal: false, kind: "Task", trigger: "scheduled", title: "Inbox digest",
    instructions: "Summarize the inbox", successCriteria: "", recurrence: "Every day at 09:00",
    timing: { cron: "0 9 * * *", once: false, runAt: null, intervalDays: 0, loop: false }, nextRun: iso(3_600_000), enabled: true,
    delivery: "standard", deliveryWords: "New thread", posting: "", resultPolicy: "always", executionVisibility: "visible",
    notify: "channel", notifyUserId: "", failureNotify: true, hasMatchPrefix: false, deliveryThread: "", sudo: false,
    // What the server sends: the webhook's host, never its URL.
    failureDelivery: "webhook", failureThread: "", failureWebhookHost: "hooks.example.com", failurePing: "none", failurePingUserId: "",
    createdBy: "U_OWNER", createdByName: "Fixture owner", mine: false,
    canEdit: true, canDelete: true, canRunNow: true, canAcknowledge: true, canEditRoi: true, engine: null,
    health: "healthy", group: "healthy", attention: false, streak: 0, problem: null, openErrors: 0, acknowledgement: null,
    lastRun: null, strip: [], stats: { runs: 0, notDelivered: 0, costUsd: 0, successRate: null, failed: 0 }, roi, month: { runs: 0, costUsd: 0 }, fix: [],
  };
  return {
    people: { slack: [{ id: "U_OWNER", name: "Fixture owner", isAdmin: true }, { id: "U_ONCALL", name: "On-call person", isAdmin: false }] },
    viewer: { isAdmin: true, adminConsole: true, userId: "" }, windowDays: 7, generatedAt: new Date().toISOString(), teamId: "",
    kpis: { runs: 0, notDelivered: 0, costUsd: 0, successRate: null, failed: 0 },
    totals: { days: 30, runs: 0, costUsd: 0, costSince: iso(-30 * 86_400_000), costLimited: false },
    roi: { items: 1, configured: 0, counted: 0, hoursSaved: 0, valueUsd: 0, costUsd: 0, unconfiguredCostUsd: 0, costKnown: true, netUsd: 0, multiple: null, defaultRate: 0, since: iso(-7 * 86_400_000), limited: false },
    counts: { broken: 0, degraded: 0, healthy: 1, paused: 0 }, attention,
    conversations: [{ channelId: "C_BOARD", name: "#reports", count: 1, attention }],
    automations: [task],
  };
}

async function adminServer(t: any, uiSource: unknown) {
  saveSettings({ publicUrl: "", adminPassword: "disposable-automation-failure-fixture", apiKey: "" });
  await setUser("UFAILADMIN", { name: "Fixture administrator", isAdmin: true, approved: true });
  let cookie = "";
  createAdminSession({ headers: {} }, { setHeader: (_name: string, value: string) => { cookie = value.split(";")[0]; } }, ensureUserAdminAccount("UFAILADMIN"));
  const app = createWebApp({ uiSource: uiSource as never });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  saveSettings({ publicUrl: base });
  const browser = await launchBrowser(t);
  const context = await browser.newContext();
  await context.addCookies([{ name: "cg_session", value: cookie.split("=")[1], url: base }]);
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  return { base, page, errors, csp: await cspCollector(page) };
}

test("the release board's Settings tab saves a failure route: host only, fields that apply, the legacy board's update body", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const { base, page, errors, csp } = await adminServer(t, overlaySource());
  const writes: { body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  await page.route(/\/api\/automation-board\/board\?days=\d+$/, (route: any) => route.fulfill({ json: board(0) }));
  await page.route(/\/api\/automation-board\/C_BOARD\/digest\/runs$/, (route: any) => route.fulfill({ json: { runs: [] } }));
  await page.route(/\/api\/automation-board\/C_BOARD\/digest\/update$/, (route: any) => {
    writes.push({ body: route.request().postDataJSON(), headers: route.request().headers() });
    return route.fulfill({ json: { ok: true } });
  });
  // Each save is one `update` write.
  let expected = 0;
  const written = async () => {
    expected += 1;
    for (let i = 0; i < 100 && writes.length < expected; i++) await page.waitForTimeout(100);
    assert.equal(writes.length, expected);
    await page.locator(".ab-toast", { hasText: "Saved" }).first().waitFor();
  };

  await page.goto(`${base}/automations#automation=${encodeURIComponent("C_BOARD/digest")}&tab=settings`);
  const form = page.locator("#ab-root form.ab-form");
  await form.waitFor();
  assert.ok(await page.locator("#cg-ui-release").evaluate((node: any) => JSON.parse(node.textContent).rev), "the release shell");
  assert.equal(await form.getByRole("heading", { name: "When a run fails" }).count(), 1);
  assert.equal(await form.getByText("Post a notice in the conversation when a run fails").count(), 0, "the stop-gap checkbox is gone");
  const destination = form.getByLabel("Post the failure");
  assert.equal(await destination.inputValue(), "webhook");
  const webhook = form.getByLabel("Webhook URL");
  assert.equal(await webhook.inputValue(), "", "the saved URL is never put into the page");
  assert.equal(await webhook.getAttribute("placeholder"), "Saved: hooks.example.com (enter a new URL to replace it)");
  assert.equal(await page.evaluate(() => globalThis.document.documentElement.outerHTML.includes("secret-token")), false);
  assert.equal(await form.getByLabel("Failure thread").isVisible(), false, "the thread only for an existing thread");
  assert.equal(await form.getByLabel("Person to ping about failures").isVisible(), false, "the person only for “A person…”");

  // Keep the saved webhook, ping one person from the board's people.
  await form.getByLabel("Ping about the failure").selectOption("user");
  assert.equal(await form.getByLabel("Person to ping about failures").isVisible(), true);
  await form.getByLabel("Person to ping about failures").selectOption("U_ONCALL");
  await form.getByRole("button", { name: "Save changes" }).click();
  await written();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].headers["x-cg-request"], "1");
  assert.deepEqual({ ...writes[0].body, prompt: undefined }, {
    description: "Inbox digest", prompt: undefined, notify: "channel", successCriteria: "", delivery: "standard", resultPolicy: "always",
    executionVisibility: "visible", failureDelivery: "webhook", failurePing: "user", failurePingUserId: "U_ONCALL", cron: "0 9 * * *",
  });
  assert.equal(await form.getByLabel(/On \(runs on its schedule\)/).count(), 0, "the header's switch is the only on/off control");
  assert.equal("failureWebhook" in writes[0].body, false, "an empty webhook field keeps the saved one");
  assert.equal("failureNotify" in writes[0].body, false);

  // An existing thread, then a new webhook URL.
  await page.reload();
  await form.waitFor();
  await form.getByLabel("Post the failure").selectOption("thread");
  assert.equal(await form.getByLabel("Webhook URL").isVisible(), false);
  await form.getByLabel("Failure thread").fill("1700000000.000100");
  await form.getByRole("button", { name: "Save changes" }).click();
  await written();
  assert.equal(writes.at(-1)!.body.failureDelivery, "thread");
  assert.equal(writes.at(-1)!.body.failureThread, "1700000000.000100");
  await page.reload();
  await form.waitFor();
  await form.getByLabel("Webhook URL").fill(SECRET_HOOK);
  await form.getByRole("button", { name: "Save changes" }).click();
  await written();
  assert.equal(writes.at(-1)!.body.failureWebhook, SECRET_HOOK);
  // Don't post: the ping is off.
  await page.reload();
  await form.waitFor();
  await form.getByLabel("Post the failure").selectOption("none");
  assert.equal(await form.getByLabel("Ping about the failure").isDisabled(), true);

  // The Key facts say where failures go, with the host only.
  await page.locator("#ab-root").getByRole("tab", { name: "Overview" }).click();
  assert.match(await page.locator("#ab-root .ab-facts", { hasText: "Notifications" }).first().innerText(), /failures posted to a webhook \(hooks\.example\.com\)/);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
});

test("the legacy admin shell shows the Automations badge: the count, 99+, hidden at zero, dropped by the board's own count", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  // A shell without a dashboard release: an anchor whose files hold none.
  const { base, page, errors, csp } = await adminServer(t, { current: () => ({ anchor: "legacy", files: new Map() }), previous: () => [] });
  // One answer per page load, set before the load: a page that asks twice (its minute refresh, a
  // visibility change under load) still gets the same count.
  let attention = 140;
  const asked: Record<string, string>[] = [];
  await page.route(/\/api\/automation-board\/attention$/, (route: any) => {
    asked.push(route.request().headers());
    return route.fulfill({ json: { attention } });
  });
  await page.route(/\/api\/automation-board\/board\?days=\d+$/, (route: any) => route.fulfill({ json: board(0) }));
  const badge = page.locator(".sidebar [data-automation-attention]");

  await page.goto(`${base}/`);
  assert.equal(await page.locator("#cg-ui-release").evaluate((node: any) => JSON.parse(node.textContent || "null")?.rev ?? null).catch(() => null), null, "no release");
  await page.waitForFunction(() => globalThis.document.querySelector("[data-automation-attention]")?.textContent === "99+");
  assert.equal(await badge.isVisible(), true);
  assert.equal(await badge.getAttribute("aria-label"), "140 automations need attention");
  assert.equal(asked[0]["x-cg-request"], "1", "the admin marker");

  attention = 0;
  await page.reload();
  // Empty at zero, not "0": a hidden 0 would still be part of the menu item's text.
  await page.waitForFunction(() => { const node = globalThis.document.querySelector("[data-automation-attention]") as HTMLElement | null; return node?.hidden === true && node.textContent === ""; });
  assert.equal(await badge.isVisible(), false, "hidden at zero");

  attention = 4;
  await page.reload();
  await page.waitForFunction(() => globalThis.document.querySelector("[data-automation-attention]")?.textContent === "4");
  assert.equal(await badge.isVisible(), true);
  // The legacy board, opened, reports its own count (0 after an acknowledgement) at once.
  await page.locator('.sidebar .nav-item[data-view="schedules"]').click();
  await page.locator("#ab-root .ab-card, #ab-root .ab-empty").first().waitFor();
  await page.waitForFunction(() => (globalThis.document.querySelector("[data-automation-attention]") as HTMLElement | null)?.hidden === true);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
});

// The release board's two follow-ups: "Who gets pinged" offers the owner and a person picked by name
// from the board's people (an unknown saved id is shown as the legacy board shows it), and a
// reminder or thread loop has its failure switch again (a loop's turns off; a reminder's stays on).
test("the release board: who gets pinged by name, and the reminder and thread loop failure switch", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const { base, page, errors, csp } = await adminServer(t, overlaySource());
  const fixture = board(0);
  const [task] = fixture.automations;
  const loop = { ...task, id: "watch", kind: "Thread loop", title: "Deploy watch", recurrence: "Self-paced", notify: "user", notifyUserId: "U_GONE",
    timing: { cron: "", once: false, runAt: null, intervalDays: 0, loop: true } };
  const reminder = { ...task, id: "nudge", kind: "Reminder", title: "Stand-up nudge", notify: "owner" };
  fixture.automations = [task, loop, reminder] as typeof fixture.automations;
  const writes: Record<string, Record<string, unknown>[]> = { digest: [], watch: [], nudge: [] };
  await page.route(/\/api\/automation-board\/board\?days=\d+$/, (route: any) => route.fulfill({ json: fixture }));
  await page.route(/\/api\/automation-board\/C_BOARD\/\w+\/runs$/, (route: any) => route.fulfill({ json: { runs: [] } }));
  await page.route(/\/api\/automation-board\/C_BOARD\/(\w+)\/update$/, (route: any) => {
    writes[/\/C_BOARD\/(\w+)\/update$/.exec(route.request().url())![1]].push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  const open = async (id: string) => {
    await page.goto(`${base}/automations#automation=${encodeURIComponent(`C_BOARD/${id}`)}&tab=settings`);
    const form = page.locator("#ab-root form.ab-form");
    await form.waitFor();
    return form;
  };
  const save = async (form: any, id: string) => {
    const before = writes[id].length;
    await form.getByRole("button", { name: "Save changes" }).click();
    for (let i = 0; i < 100 && writes[id].length === before; i++) await page.waitForTimeout(100);
    assert.equal(writes[id].length, before + 1);
    await page.locator(".ab-toast", { hasText: "Saved" }).first().waitFor();
    return writes[id].at(-1)!;
  };
  const options = (select: any) => select.locator("option").evaluateAll((nodes: any[]) => nodes.map((n) => [n.value, n.textContent]));

  // A task: the owner and a person by name, never a typed id.
  let form = await open("digest");
  const who = form.getByLabel("Who gets pinged");
  assert.deepEqual(await options(who), [["channel", "The whole conversation (@channel)"], ["owner", "The owner (Fixture owner)"], ["user", "A person…"], ["none", "Nobody"]]);
  assert.equal(await form.getByLabel(/^Person to ping(?! about)/).isVisible(), false);
  assert.equal(await form.getByText("Post a notice in the conversation when a run fails").count(), 0, "a task has its failure section instead");
  await who.selectOption("user");
  const person = form.getByLabel(/^Person to ping(?! about)/);
  assert.equal(await person.evaluate((node: any) => node.tagName), "SELECT");
  assert.deepEqual(await options(person), [["", "Choose a person"], ["U_OWNER", "Fixture owner (owner)"], ["U_ONCALL", "On-call person"]]);
  await person.selectOption("U_ONCALL");
  let body = await save(form, "digest");
  assert.deepEqual([body.notify, body.notifyUserId, "failureNotify" in body], ["user", "U_ONCALL", false]);
  form = await open("digest");
  await form.getByLabel("Who gets pinged").selectOption("owner");
  body = await save(form, "digest");
  assert.deepEqual([body.notify, "notifyUserId" in body], ["owner", false]);

  // A thread loop: an unknown saved person is shown as on the legacy board; its failure switch turns off.
  form = await open("watch");
  assert.equal(await form.getByLabel(/^Person to ping(?! about)/).inputValue(), "U_GONE");
  assert.deepEqual((await options(form.getByLabel(/^Person to ping(?! about)/)))[1], ["U_GONE", "Unknown person (U_GONE)"]);
  const loopSwitch = form.getByLabel("Post a notice in the conversation when a run fails");
  assert.deepEqual([await loopSwitch.isChecked(), await loopSwitch.isDisabled()], [true, false]);
  body = await save(form, "watch");
  assert.equal("failureNotify" in body, false, "unchanged: not sent");
  form = await open("watch");
  await form.getByLabel("Post a notice in the conversation when a run fails").uncheck();
  body = await save(form, "watch");
  assert.equal(body.failureNotify, false);
  assert.equal("failureDelivery" in body, false, "a loop has no destination to send");

  // A reminder: the notice is on for good, and the page says so.
  form = await open("nudge");
  const reminderSwitch = form.getByLabel("Post a notice in the conversation when a run fails");
  assert.deepEqual([await reminderSwitch.isChecked(), await reminderSwitch.isDisabled()], [true, true]);
  assert.equal(await form.getByText("A reminder always posts this notice; only thread loops can turn it off.").count(), 1);
  body = await save(form, "nudge");
  assert.deepEqual([body.notify, "failureNotify" in body], ["owner", false]);
  assert.deepEqual(await csp.violations(), []);
  assert.deepEqual(errors, []);
});
