// The red "Automations" menu badge: the board's own attention count, cached a minute per viewer
// (gateway/automation-attention.ts), the server-rendered Activity page's browser function
// (web/automation-attention-badge.ts) and the release module the Activity chrome and the admin
// console mount (ui/views/automation-attention.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { attentionCount, clearAttentionCounts } = await import("../src/gateway/automation-attention.ts");
const { automationAttentionBrowser } = await import("../src/web/automation-attention-badge.ts");

test("the count is cached a minute per viewer, shared while computing, and cleared on demand", async () => {
  clearAttentionCounts();
  let calls = 0;
  const compute = async () => { calls += 1; return 3; };
  const [a, b] = await Promise.all([attentionCount("activity:U1", compute, { now: 0 }), attentionCount("activity:U1", compute, { now: 0 })]);
  assert.deepEqual([a, b, calls], [3, 3, 1]);
  assert.equal(await attentionCount("activity:U1", async () => 9, { now: 59_000 }), 3);
  assert.equal(await attentionCount("activity:U2", async () => 5, { now: 59_000 }), 5, "another viewer never sees this one's count");
  assert.equal(await attentionCount("activity:U1", async () => 4, { now: 61_000 }), 4);
  clearAttentionCounts();
  assert.equal(await attentionCount("activity:U1", async () => -2, { now: 61_000 }), 0, "never negative");
  await assert.rejects(attentionCount("activity:U3", async () => { throw new Error("down"); }));
  assert.equal(await attentionCount("activity:U3", async () => 1), 1, "a failure is not cached");
});

function fakeWindow(answers) {
  const listeners = new Map();
  const badge = { hidden: true, textContent: "", title: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const fetched = [];
  const win = {
    document: { visibilityState: "visible", querySelector: (sel) => (sel === "[data-automation-attention]" ? badge : null), addEventListener() {} },
    addEventListener: (name, fn) => listeners.set(name, fn),
    setInterval: () => 0,
    fetch: async (url, init) => { fetched.push({ url, init }); const next = answers.shift(); return { ok: next !== undefined, json: async () => ({ attention: next }) }; },
  };
  return { win, badge, fetched, emit: (name, detail) => listeners.get(name)?.({ detail }) };
}

test("the badge shows the count, hides at zero, caps at 99+ and follows the board's own event", async () => {
  const { win, badge, fetched, emit } = fakeWindow([2]);
  automationAttentionBrowser({ attentionUrl: "/activity/abc/api/automations/attention" }, win);
  await new Promise((r) => setImmediate(r));
  assert.equal(fetched[0].url, "/activity/abc/api/automations/attention");
  assert.equal(fetched[0].init.credentials, "same-origin");
  assert.deepEqual([badge.hidden, badge.textContent, badge.attrs["aria-label"]], [false, "2", "2 automations need attention"]);
  emit("cg-automation-attention", 0);
  assert.deepEqual([badge.hidden, badge.textContent], [true, ""], "hidden and empty at zero: no stray 0 in the menu item's text");
  emit("cg-automation-attention", 140);
  assert.deepEqual([badge.hidden, badge.textContent], [false, "99+"]);
  // Serialized into the Activity page: it must survive toString() as plain JavaScript.
  assert.doesNotThrow(() => new Function(`return (${automationAttentionBrowser.toString()})`));
});

test("the legacy badge asks again every minute while the page is visible, so a new failure shows within a minute", async () => {
  const { win, badge, fetched } = fakeWindow([0, 2, 5]);
  const intervals = [];
  win.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
  automationAttentionBrowser({ attentionUrl: "/api/automation-board/attention", attentionHeaders: { "X-CG-Request": "1" } }, win);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([fetched.length, badge.hidden], [1, true], "asked once on load: nothing needs attention yet");
  assert.deepEqual(intervals.map((i) => i.ms), [60_000], "one periodic refresh, every minute");
  await intervals[0].fn();
  assert.equal(fetched.length, 2);
  assert.equal(fetched[1].url, "/api/automation-board/attention");
  assert.equal(fetched[1].init.headers["X-CG-Request"], "1");
  assert.deepEqual([badge.hidden, badge.textContent], [false, "2"], "the next minute's answer is shown");
  win.document.visibilityState = "hidden";
  await intervals[0].fn();
  assert.equal(fetched.length, 2, "a hidden page does not ask");
});

test("the release badge asks again every minute until it is stopped", async (t) => {
  const { mountAutomationAttention } = await import("../ui/views/automation-attention.ts");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const saved = { document: globalThis.document, add: globalThis.addEventListener, remove: globalThis.removeEventListener };
  globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  t.after(() => { Object.assign(globalThis, { document: saved.document, addEventListener: saved.add, removeEventListener: saved.remove }); });
  const badge = { hidden: false, textContent: "", title: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const answers = [0, 3];
  let asked = 0;
  const api = { get: async () => { asked += 1; return { attention: answers.shift() ?? 9 }; } };
  const mounted = mountAutomationAttention(badge, { api, path: "/api/automation-board/attention" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([asked, badge.hidden], [1, true]);
  t.mock.timers.tick(59_999);
  await new Promise((r) => setImmediate(r));
  assert.equal(asked, 1, "not before the minute");
  t.mock.timers.tick(1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([asked, badge.hidden, badge.textContent], [2, false, "3"]);
  mounted.stop();
  t.mock.timers.tick(120_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(asked, 2, "a stopped badge no longer asks");
});

// The release pages (the Activity chrome) and the admin console draw the same badge through the
// release module, on their own API client. Run here against a minimal window.
test("the release badge asks its surface's own path, follows the board's event and stops with the page", async (t) => {
  const { mountAutomationAttention, reportAutomationAttention, paintAttention } = await import("../ui/views/automation-attention.ts");
  const listeners = new Map();
  const saved = { document: globalThis.document, add: globalThis.addEventListener, remove: globalThis.removeEventListener, dispatch: globalThis.dispatchEvent };
  globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
  globalThis.addEventListener = (name, fn) => listeners.set(name, fn);
  globalThis.removeEventListener = (name) => listeners.delete(name);
  globalThis.dispatchEvent = (event) => { listeners.get(event.type)?.(event); return true; };
  t.after(() => { Object.assign(globalThis, { document: saved.document, addEventListener: saved.add, removeEventListener: saved.remove, dispatchEvent: saved.dispatch }); });
  const badge = { hidden: false, textContent: "x", title: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const asked = [];
  const api = { get: async (path) => { asked.push(path); return { attention: 4 }; } };
  const mounted = mountAutomationAttention(badge, { api, path: "/api/automation-board/attention" });
  assert.equal(badge.hidden, true, "hidden until a count arrives");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, ["/api/automation-board/attention"]);
  assert.deepEqual([badge.hidden, badge.textContent, badge.attrs["aria-label"], mounted.count], [false, "4", "4 automations need attention", 4]);
  reportAutomationAttention(1);
  assert.deepEqual([badge.textContent, badge.attrs["aria-label"]], ["1", "1 automation needs attention"]);
  reportAutomationAttention(0);
  assert.deepEqual([badge.hidden, badge.textContent], [true, ""]);
  assert.equal(paintAttention(badge, 250), 250);
  assert.equal(badge.textContent, "99+");
  mounted.stop();
  assert.equal(listeners.has("cg-automation-attention"), false, "a stopped badge no longer listens");
  reportAutomationAttention(7);
  assert.equal(badge.textContent, "99+");
});
