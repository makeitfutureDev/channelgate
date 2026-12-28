// The release board's "When a run fails" section (ui/views/automation-failure.ts, drawn by
// ui/views/automation-board.ts): the server's destinations in the server's order, the pings and
// words, a save body the server's own validator (src/gateway/automation-notify.ts
// buildNotifyPatch) decides, the webhook URL never shown (only its host), and the stop-gap
// checkbox, note and hint gone. The legacy board (src/web/automation-board.js) is frozen in
// scripts/ui-legacy-baseline.json and is no longer compared with the release section: a change
// to the section is built in ui/ only and not mirrored into the frozen board. The section runs in
// Chromium in test/automation-board-browser.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  FAILURE_DESTINATION_CHOICES, FAILURE_NOTE, FAILURE_WEBHOOK_HINT, RESULT_POLICY_HINT, failureDestinationOf, failurePayload, failurePingChoices,
  failureWebhookPlaceholder, notificationFacts, ownerField,
} from "../ui/views/automation-failure.ts";
import { buildNotifyPatch, FAILURE_DESTINATIONS } from "../src/gateway/automation-notify.ts";
import { ApiError, createApi } from "../ui/kit/api.ts";
import { failureText } from "../ui/views/automation-board.ts";
import type { AutomationItem } from "../ui/contracts/automations.ts";

const release = readFileSync(new URL("../ui/views/automation-board.ts", import.meta.url), "utf8");
const quoted = (text: string) => JSON.stringify(text);

test("Run now shows the disconnected chat reason from the reminder POST", async t => {
  const reason = "The chat platform for this conversation is not connected right now.";
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: reason }, { status: 503 }));
  const api = createApi({ kind: "admin", ui: "" });
  await assert.rejects(api.post("/api/automation-board/C_TEST/reminder/run"), error => {
    assert.equal(failureText(error), reason);
    return true;
  });
});

test("the board keeps its fallback for other 503 responses and network failures", () => {
  const fallback = "Couldn’t reach the gateway. Try again.";
  for (const body of [undefined, { error: "unavailable" }, { error: "upstream socket closed" }]) {
    assert.equal(failureText(new ApiError(503, "", body, "Request failed (503)")), fallback);
  }
  assert.equal(failureText(new TypeError("fetch failed")), fallback);
});

test("the release section offers the server's destinations, the pings and the words", () => {
  assert.deepEqual(FAILURE_DESTINATION_CHOICES.map(([value]) => value), [...FAILURE_DESTINATIONS], "every server destination, in the server's order");
  const pings = failurePingChoices("Ana");
  assert.deepEqual(pings.map(([v]) => v), ["channel", "owner", "user", "none"]);
  assert.equal(pings[1][1], "The owner (Ana)");
  assert.equal(failurePingChoices("")[1][1], "The owner");
  for (const text of [FAILURE_NOTE, FAILURE_WEBHOOK_HINT, RESULT_POLICY_HINT]) assert.ok(text.trim().length > 0, "a note or hint is written");
  for (const text of ["Post the failure", "Ping about the failure", "Person to ping about failures", "When a run fails", "Which results post", "Webhook URL", "Failure thread"]) {
    assert.ok(release.includes(quoted(text)), `release: ${text}`);
  }
  assert.equal(failureWebhookPlaceholder("hooks.example.com"), "Saved: hooks.example.com (enter a new URL to replace it)");
  assert.equal(failureWebhookPlaceholder(""), "https://example.com/hooks/automation-failed");
});

test("the stop-gap is gone for tasks: no failure checkbox, no old note or hint, no failureNotify in a task's save body", () => {
  // Only a reminder or thread loop keeps the old switch (test/automation-followups.test.ts); a task's
  // failures are the section above, so the switch is never drawn or sent for one.
  assert.equal(release.match(/failureNotify/g)?.length, 5, "only the reminder/loop switch: its state and lock, the !task save line (twice) and the hint");
  assert.ok(release.includes("if (!task && failureSwitch.checked !== a.failureNotify) body.failureNotify = failureSwitch.checked;"));
  assert.ok(release.includes("!task ? el(\"label\", { class: \"ab-field ab-inline\" }, failureSwitch, el(\"span\", { text: SIMPLE_FAILURE_LABEL })) : null,"));
  assert.doesNotMatch(release, /A run that could not finish is a failure: see below/);
  assert.doesNotMatch(release, /posts a notice when a run fails/);
  // The webhook input starts empty: the saved URL is never put into the page.
  assert.match(release, /const failWebhook = el\("input", \{ type: "url", value: "",/);
});

test("the save body: destination and ping always, the thread, a typed webhook and the person only when they apply", () => {
  const base = { destination: "run-thread", ping: "none", pingUserId: "U2", thread: " 1700000000.000100 ", webhook: " https://hooks.example.com/x " };
  assert.deepEqual(failurePayload(base), { failureDelivery: "run-thread", failurePing: "none" });
  assert.deepEqual(failurePayload({ ...base, destination: "thread" }), { failureDelivery: "thread", failurePing: "none", failureThread: "1700000000.000100" });
  assert.deepEqual(failurePayload({ ...base, destination: "webhook" }), { failureDelivery: "webhook", failurePing: "none", failureWebhook: "https://hooks.example.com/x" });
  assert.deepEqual(failurePayload({ ...base, destination: "webhook", webhook: "  " }), { failureDelivery: "webhook", failurePing: "none" }, "an empty field keeps the saved webhook");
  assert.deepEqual(failurePayload({ ...base, ping: "user" }), { failureDelivery: "run-thread", failurePing: "user", failurePingUserId: "U2" });
  assert.deepEqual(failurePayload({ ...base, destination: "none", ping: "owner" }), { failureDelivery: "none", failurePing: "owner" });
});

test("the server's validator decides the release body", async () => {
  const deps = { checkUrl: async (url: string) => { if (/internal/.test(url)) throw new Error("resolves to a private address"); }, validThread: (key: string) => /^\d+\.\d+$/.test(key) };
  const task = { kind: "task", channelId: "C1", createdBy: "U1" };
  const body = (form: Partial<Parameters<typeof failurePayload>[0]>) => failurePayload({ destination: "run-thread", ping: "none", pingUserId: "", thread: "", webhook: "", ...form });
  assert.deepEqual((await buildNotifyPatch(task, body({ destination: "channel", ping: "owner" }), deps)).patch,
    { failurePing: "owner", failureDelivery: "channel", failureNotify: true });
  assert.equal((await buildNotifyPatch(task, body({ ping: "user" }), deps)).error, "choose a person to notify about failures");
  assert.equal((await buildNotifyPatch(task, body({ destination: "thread", thread: "" }), deps)).error, "Posting failures in an existing thread needs a valid thread ID in THIS conversation.");
  assert.equal((await buildNotifyPatch(task, body({ destination: "thread", thread: "1700000000.000100" }), deps)).patch?.failureThread, "1700000000.000100");
  assert.equal((await buildNotifyPatch(task, body({ destination: "webhook" }), deps)).error, "enter the webhook URL failures are sent to");
  assert.match((await buildNotifyPatch(task, body({ destination: "webhook", webhook: "https://internal.example/x" }), deps)).error!, /private address/);
  // A saved webhook stays when the field is left empty.
  const saved = await buildNotifyPatch({ ...task, failureWebhook: "https://hooks.example.com/secret-token" }, body({ destination: "webhook" }), deps);
  assert.deepEqual(saved.patch, { failurePing: "none", failureDelivery: "webhook", failureNotify: true });
  assert.equal((await buildNotifyPatch({ kind: "reminder", channelId: "C1" }, body({}), deps)).error, "Failure settings are for agent tasks, not reminders or thread loops.");
});

const item = (extra: Partial<AutomationItem>) => ({
  kind: "Task", notify: "channel", notifyUserId: "", failureNotify: true, failureDelivery: "run-thread", failureThread: "", failureWebhookHost: "",
  failurePing: "none", failurePingUserId: "", ...extra,
}) as AutomationItem;

test("Key facts name where failures go and who is pinged, with the webhook's host only", () => {
  const people = [{ id: "U2", name: "Bo", isAdmin: false }];
  assert.equal(notificationFacts(item({}), people), "Pings the conversation; failures posted in the run’s thread");
  assert.equal(notificationFacts(item({ notify: "user", notifyUserId: "U2", failureDelivery: "webhook", failureWebhookHost: "hooks.example.com", failurePing: "owner" }), people),
    "Pings Bo; failures posted to a webhook (hooks.example.com), pinging the owner");
  assert.equal(notificationFacts(item({ notify: "none", failureDelivery: "none" }), people), "No ping; no failure notices");
  assert.equal(notificationFacts(item({ failureDelivery: "dm", failurePing: "user", failurePingUserId: "U9" }), people), "Pings the conversation; failures posted in the owner’s DM, pinging one person");
  assert.equal(notificationFacts(item({ kind: "Reminder", notify: "owner" }), people), "Pings the owner");
  assert.equal(notificationFacts(item({ kind: "API" }), people), "The API caller receives the result");
  // An item from a gateway that predates the destination reads from the old switch.
  assert.equal(failureDestinationOf({ failureDelivery: undefined as never, failureNotify: false }), "none");
  assert.equal(failureDestinationOf({ failureDelivery: undefined as never, failureNotify: true }), "run-thread");
});

test("the legacy admin page's badge: the module the admin shell imports carries the same badge as Activity's legacy page", async () => {
  const { automationBoardModuleSource } = await import("../src/web/automation-board.js");
  const mod = await import("data:text/javascript," + encodeURIComponent(automationBoardModuleSource()));
  const listeners = new Map<string, (event: { detail: unknown }) => void>();
  const badge = { hidden: true, textContent: "", title: "", attrs: {} as Record<string, string>, setAttribute(k: string, v: string) { this.attrs[k] = v; } };
  const fetched: { url: string; init: { headers: Record<string, string> } }[] = [];
  const answers = [0, 5];
  const win = {
    document: { visibilityState: "visible", querySelector: (sel: string) => (sel === "[data-automation-attention]" ? badge : null), addEventListener() {} },
    addEventListener: (name: string, fn: (event: { detail: unknown }) => void) => listeners.set(name, fn),
    setInterval: () => 0,
    fetch: async (url: string, init: { headers: Record<string, string> }) => { fetched.push({ url, init }); return { ok: true, json: async () => ({ attention: answers.shift() }) }; },
  };
  mod.automationAttentionBrowser({ attentionUrl: "/api/automation-board/attention", attentionHeaders: { "X-CG-Request": "1" } }, win);
  await new Promise((r) => setImmediate(r));
  assert.equal(fetched[0].url, "/api/automation-board/attention");
  assert.equal(fetched[0].init.headers["X-CG-Request"], "1");
  assert.equal(badge.hidden, true, "hidden at zero");
  listeners.get("cg-automation-attention")!({ detail: 3 });
  assert.deepEqual([badge.hidden, badge.textContent, badge.attrs["aria-label"]], [false, "3", "3 automations need attention"]);
  listeners.get("cg-automation-attention")!({ detail: 100 });
  assert.equal(badge.textContent, "99+");
  // The legacy shell takes this path when it has no release; the release shell keeps its module.
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /if \(!UI_RELEASE\.rev\) \{\s*const \{ automationAttentionBrowser \} = await import\("\/automation-board\.js"\);\s*automationAttentionBrowser\(\{ attentionUrl: "\/api\/automation-board\/attention", attentionHeaders: \{ "X-CG-Request": "1" \} \}, window\);/);
});

test("the Owner field: an organization admin picks a person, a host-access automation offers admins only, everyone else and a thread loop read it", () => {
  const people = [{ id: "U_ANA", name: "Ana", isAdmin: true }, { id: "U_BOB", name: "Bob", isAdmin: false }];
  const a = { createdBy: "U_BOB", createdByName: "Bob", sudo: false, timing: { loop: false } };
  const admin = ownerField(a, people, { isAdmin: true }, false);
  assert.equal(admin.editable, true);
  assert.deepEqual(admin.choices.map(c => [c.value, c.label, c.selected]), [["", "Choose the owner", false], ["U_ANA", "Ana", false], ["U_BOB", "Bob (owner)", true]]);
  assert.equal(admin.hint, "The automation runs as its owner, with their accounts.");
  // Host access: only admins are offered; the current owner stays listed even when no longer one.
  const host = ownerField({ ...a, sudo: true }, people, { isAdmin: true }, false);
  assert.deepEqual(host.choices.map(c => c.value), ["", "U_BOB", "U_ANA"]);
  assert.match(host.hint, /Host-access automations need an admin owner\.$/);
  // A member, a read-only form and a missing viewer: shown, never editable.
  for (const [viewer, readOnly] of [[{ isAdmin: false }, false], [{ isAdmin: true }, true], [undefined, false]] as const) {
    const member = ownerField(a, people, viewer, readOnly);
    assert.equal(member.editable, false);
    assert.equal(member.hint, "It runs as Bob, with their accounts. Only an organization admin can change the owner.");
    assert.equal(member.choices.find(c => c.selected)?.value, "U_BOB");
  }
  const loop = ownerField({ ...a, timing: { loop: true } }, people, { isAdmin: true }, false);
  assert.equal(loop.editable, false);
  assert.equal(loop.hint, "A thread loop belongs to the thread that started it.");
  assert.ok(release.includes(quoted("Owner")) && release.includes("body.owner = owner.value"), "the release form draws the field and sends the change");
});
