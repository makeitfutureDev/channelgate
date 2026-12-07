import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { createSubscriptionUi } from "../public/subscription-ui.js";
import { ensureTestEnv } from "./helpers.js";

// The renderer reads deployment branding by default. Pin its settings to scratch state before
// importing it so a developer's configured logo cannot change these browser fixtures.
ensureTestEnv();
const { activityPage } = await import("../src/web/activity-page.js");

// Exercise the generated browser script (including asynchronous responses), rather than a second
// implementation of dashboard state. Browser layout/CSP are also covered by manual acceptance.
class Element {
  constructor(tag = "div") {
    this.tag = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.attrs = {};
    this.value = ""; this.disabled = false; this.hidden = false; this.parent = null; this.text = "";
  }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; if (key === "href") delete this.href; }
  append(...items) { for (const item of items) this.insertBefore(item, null); }
  insertBefore(item, before) {
    item.remove(); item.parent = this;
    const index = before ? this.children.indexOf(before) : -1;
    this.children.splice(index < 0 ? this.children.length : index, 0, item);
  }
  remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() { this.focused = true; }
  blur() { this.blurred = true; }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  querySelectorAll(selector) { return this.children.flatMap((c) => [...(c.tag === selector ? [c] : []), ...c.querySelectorAll(selector)]); }
  closest(selector) {
    if (this.tag === "button" && selector.startsWith("button")) return this;
    if (selector.startsWith("a.") && this.tag === "a" && String(this.className).split(" ").includes(selector.slice(2))) return this;
    return this.parent?.closest(selector);
  }
  fire(type, event = {}) {
    let prevented = false;
    this.listeners[type]?.({ target: this, preventDefault() { prevented = true; }, ...event });
    if (type === "cancel" && !prevented) this.close();
    return prevented;
  }
}
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = (data, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
function row(status = "working", title = "Fixture thread", url = "/activity/session/open/C1/1.1") {
  return { channelId: "C1", threadTs: "1.1", dismissed: status === "done", title, channelName: "Engineering", status, lastMessageMs: 1_800_000_000_000, url };
}
function browser(fetchImpl = async () => response({ rows: [] }), csrf = "fixture-csrf", subscriptions = false, { prefersLight = false, teamId = "TWORK", touch = false, responsive = false } = {}) {
  const elements = Object.fromEntries(["pinned-channels", "pinned-section", "pinned-count", "pinned-threads", "group-by", "theme-toggle", "load-history", "threads", "search", "filters", "connection", "connection-text", "updated", "notice", "summary", "table", "empty", "empty-title", "empty-copy", "result-count", "group-order", "order-dialog", "order-list", "order-save", "order-cancel", "order-reset", "order-error", "mark-all-done", "all-done-dialog", "all-done-confirm", "all-done-cancel", "all-done-error", "channel-done-dialog", "channel-done-title", "channel-done-description", "channel-done-confirm", "channel-done-cancel", "channel-done-error", "columns-button", "columns-dialog", "columns-list", "columns-save", "columns-cancel", "columns-reset", "columns-error", "table", "pinned-table"].map((id) => [id, new Element()]));
  for (const filter of ["active", "working", "waiting", "error", "idle", "later", "done", "open"]) {
    const button = new Element("button"); button.dataset.filter = filter; button.append(new Element("span")); elements.filters.append(button);
  }
  if (subscriptions) for (const id of ["subscriptions-cards", "subscription-quick", "subscriptions-notice", "subscriptions-refresh"]) elements[id] = new Element();
  if (responsive) {
    for (const id of ["columns-quick", "columns-device"]) elements[id] = new Element(id === "columns-quick" ? "button" : "p");
    const select = elements["filter-select"] = new Element("select");
    select.options = ["active", "working", "waiting", "error", "idle", "later", "done", "open", "hidden"].map((value) => { const option = new Element("option"); option.value = value; option.dataset.label = value[0].toUpperCase() + value.slice(1); return option; });
  }
  const document = { documentElement: new Element("html"), getElementById: (id) => elements[id], createElement: (tag) => new Element(tag), hidden: false, listeners: {}, addEventListener(type, handler) { this.listeners[type] = handler; } };
  let stream;
  class EventSource extends Element {
    constructor(url) { super(); this.url = url; stream = this; }
    close() { this.closed = true; }
    snapshot(rows, extra = {}) { this.fire("threads", { data: JSON.stringify({ rows, ...extra }) }); }
  }
  const requests = [], timers = [], timeoutDelays = [], browserListeners = {}, opened = [];
  const page = activityPage({ sessionId: "session", csrf, teamId });
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(page.html)?.[1];
  assert.ok(script);
  vm.runInNewContext(script, {
    document,
    fetch: (url, options) => { requests.push({ url, options }); return fetchImpl(url, options); },
    EventSource, URL, Intl, Date, location: { origin: "https://gateway.example" },
    open: (...args) => { opened.push(args); }, matchMedia: (query) => ({ matches: /pointer/.test(query) ? touch : prefersLight, addEventListener() {} }),
    setInterval: (fn) => { timers.push(fn); return 1; }, clearInterval() {}, setTimeout: (fn, delay) => { timers.push(fn); timeoutDelays.push(delay); return timers.length; }, clearTimeout() {}, addEventListener(type, handler) { browserListeners[type] = handler; },
  });
  return { elements, stream, requests, timers, timeoutDelays, page, document, browserListeners, opened };
}

test("activity browser keeps a newer SSE snapshot when the initial fetch resolves later", async () => {
  const initial = deferred();
  const { elements, stream } = browser(() => initial.promise);
  stream.snapshot([row()]);
  assert.equal(elements.threads.children.length, 1);
  initial.resolve(response({ rows: [] }));
  await flush();
  assert.equal(elements.threads.children.length, 1);
  assert.equal(elements.threads.children[0].children[0].textContent, "Fixture thread");
});

test("activity browser safely renders hostile text and restricts links to Slack or this session", () => {
  const { elements, stream, page } = browser(() => new Promise(() => {}), '</script><script>alert(1)</script>');
  assert.equal((page.html.match(/<script nonce=/g) || []).length, 1);
  assert.ok(!page.html.includes('</script><script>alert(1)</script>'));
  const title = '<img src=x onerror="alert(1)">';
  for (const url of ["javascript:alert(1)", "https://slack.com.attacker.example/a", "https://user@team.slack.com/a", "/activity/other/open/C1/1.1", "/api/settings"]) {
    stream.snapshot([row("working", title, url)]);
    const anchor = elements.threads.children[0].children[0].children[0];
    assert.equal(anchor.textContent, title);
    assert.equal(anchor.children.length, 0);
    assert.equal(anchor.href, undefined);
  }
  for (const url of ["https://team.slack.com/archives/C1/p11", "/activity/session/open/C1/1.1"]) {
    stream.snapshot([row("working", title, url)]);
    const anchor = elements.threads.children[0].children[0].children[0];
    assert.ok(anchor.href.startsWith("https://"));
    assert.equal(anchor.rel, "noopener noreferrer");
  }
});

test("Activity has one icon Slack button; Ctrl/⌘-click opens the same thread in the browser", () => {
  const { elements, stream, opened } = browser(() => new Promise(() => {}));
  stream.snapshot([row()]);
  const tr = elements.threads.children[0], title = tr.children[0].children[0];
  const links = tr.children[5].children[0].children;
  assert.equal(links.length, 1, "the separate browser button is gone");
  const [app] = links;
  assert.equal(title.target, "_self");
  assert.equal(app.target, "_self");
  assert.equal(app.textContent, "Open in Slack", "the icon keeps an accessible name");
  assert.equal(app.attrs["aria-label"], "Open in Slack: Fixture thread");
  assert.equal(app.href, title.href);
  let prevented = elements.threads.fire("click", { target: app });
  assert.equal(prevented, false, "a plain click opens Slack");
  assert.equal(opened.length, 0);
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    prevented = elements.threads.fire("click", { target: app, ...modifier });
    assert.equal(prevented, true);
    assert.deepEqual(opened.at(-1), [app.href + "?browser=1", "_blank", "noopener,noreferrer"]);
  }
  stream.snapshot([row("working", "Slack permalink", "https://team.slack.com/archives/C1/p11")]);
  const permalink = elements.threads.children[0].children[5].children[0].children[0];
  assert.equal(elements.threads.fire("click", { target: permalink, ctrlKey: true }), false, "a Slack permalink keeps the browser default");
  for (const url of ["slack://channel?team=attacker&id=C1", "javascript:alert(1)", "https://attacker.example/"]) {
    stream.snapshot([row("working", "unsafe", url)]);
    const anchor = elements.threads.children[0].children[5].children[0].children[0];
    assert.equal(anchor.href, undefined);
    assert.equal(elements.threads.fire("click", { target: anchor, ctrlKey: true }), false);
  }
  assert.equal(opened.length, 2);
});

test("the channel name opens the conversation in Slack; Ctrl/⌘-click opens it in the browser", () => {
  const { elements, stream, opened } = browser(() => new Promise(() => {}));
  stream.snapshot([row()]);
  const channel = () => elements.threads.children[0].children[2].children[0];
  assert.equal(channel().textContent, "Engineering");
  assert.equal(channel().href, "slack://channel?team=TWORK&id=C1");
  assert.equal(channel().target, "_self");
  assert.equal(channel().attrs["aria-label"], "Open Engineering in Slack");
  assert.equal(elements.threads.fire("click", { target: channel() }), false, "a plain click opens the Slack app");
  assert.equal(elements.threads.fire("click", { target: channel(), metaKey: true }), true);
  assert.deepEqual(opened.at(-1), ["https://app.slack.com/client/TWORK/C1", "_blank", "noopener,noreferrer"]);
  for (const channelId of ["C1&team=TEVIL", "javascript:alert(1)", "slack:C1", "c1", "", "googlechat:spaces/AAA"]) {
    stream.snapshot([{ ...row(), channelId }]);
    assert.equal(channel().href, undefined, channelId);
    assert.equal(channel().attrs["aria-disabled"], "true");
    assert.equal(elements.threads.fire("click", { target: channel(), ctrlKey: true }), false);
  }
  assert.equal(opened.length, 1);
  const noTeam = browser(() => new Promise(() => {}), "csrf", false, { teamId: "T1\"><script>" });
  noTeam.stream.snapshot([row()]);
  assert.equal(noTeam.elements.threads.children[0].children[2].children[0].href, undefined, "an invalid workspace id links nothing");
  assert.doesNotMatch(noTeam.page.html, /T1\\?"><script>/);
});

test("a channel card's heading opens the channel in Slack; Ctrl/⌘-click opens it in the browser", () => {
  const { elements, stream, opened, page } = browser(() => new Promise(() => {}));
  stream.snapshot([row(), { ...row("idle", "Second"), threadTs: "1.2", lastMessageMs: 1_700_000_000_000 }]);
  const heading = (index) => elements.threads.children[index].children.at(-2);
  assert.equal(elements.threads.children[0].dataset.group, "Engineering · 2");
  assert.equal(heading(0).className, "channel-link group-open");
  assert.equal(heading(0).hidden, false, "the first row's heading link is live");
  assert.equal(heading(0).href, "slack://channel?team=TWORK&id=C1");
  assert.equal(heading(0).target, "_self");
  assert.equal(heading(0).attrs["aria-label"], "Open Engineering in Slack");
  assert.equal(heading(1).hidden, true, "rows under the heading carry no heading link");
  assert.equal(elements.threads.fire("click", { target: heading(0) }), false, "a plain click opens the Slack app");
  assert.equal(elements.threads.fire("click", { target: heading(0), ctrlKey: true }), true);
  assert.deepEqual(opened.at(-1), ["https://app.slack.com/client/TWORK/C1", "_blank", "noopener,noreferrer"]);
  assert.match(page.html, /tbody\[data-cards\] tr:has\(> \.group-open\[href\]:hover\)::before\{text-decoration:underline\}/);
  // Status headings name a status, not a channel; an unlinkable channel id links nothing.
  stream.snapshot([row()], { groupBy: "status", groupByVersion: 1 });
  assert.equal(elements.threads.children[0].dataset.group, "Working · 1");
  assert.equal(heading(0).hidden, true);
  stream.snapshot([{ ...row(), channelId: "googlechat:spaces/AAA" }], { groupBy: "channel", groupByVersion: 2 });
  assert.equal(elements.threads.children[0].dataset.group, "Engineering · 1");
  assert.equal(heading(0).hidden, true);
  assert.equal(heading(0).href, undefined);
});

test("status groups are labelled on their first row, and running work shows a live clock", () => {
  const { elements, stream, timers } = browser(() => new Promise(() => {}));
  const now = Date.now();
  const rows = [
    { ...row("working", "run"), threadTs: "1", workingSinceMs: now - 252_000, lastMessageMs: now - 30_000 },
    { ...row("idle", "old"), threadTs: "2", lastMessageMs: now - 3 * 3_600_000 },
    { ...row("idle", "older"), threadTs: "3", lastMessageMs: now - 2 * 86_400_000 },
    { ...row("waiting", "ask"), threadTs: "4", workingSinceMs: now - 1000, lastMessageMs: now - 5 * 60_000 },
  ];
  stream.snapshot(rows, { groupBy: "status" });
  const trs = elements.threads.children;
  assert.deepEqual(trs.map((tr) => tr.children[0].textContent), ["ask", "run", "old", "older"]);
  assert.deepEqual(trs.map((tr) => tr.dataset.group), ["Waiting · 1", "Working · 1", "Idle · 2", undefined]);
  assert.deepEqual(trs.map((tr) => tr.className), ["row s-waiting", "row s-working", "row s-idle", "row s-idle"]);
  const pill = (tr) => tr.children[3].children[0];
  assert.match(pill(trs[1]).textContent, /^Working4m 1[23]s$/);
  assert.equal(pill(trs[0]).textContent, "Waiting", "only the agent's own running work carries a clock");
  assert.deepEqual(trs.map((tr) => tr.children[4].children[0].textContent), ["5m", "now", "3h", "2d"]);
  assert.equal(trs[1].children[4].children[0].attrs.title, undefined);
  for (const timer of timers) timer();
  assert.match(pill(trs[1]).textContent, /^Working4m 1[2-4]s$/);
  stream.snapshot([{ ...rows[0], status: "idle" }]);
  assert.equal(elements.threads.children[0].children[3].children[0].textContent, "Idle");
});

test("theme switch pins the opposite theme, returns to System when it matches the OS, and saves with CSRF", async () => {
  for (const prefersLight of [false, true]) {
    const { elements, requests, document } = browser(() => Promise.resolve(response({ rows: [] })), "fixture-csrf", false, { prefersLight });
    const button = elements["theme-toggle"], root = document.documentElement;
    const system = prefersLight ? "light" : "dark", other = prefersLight ? "dark" : "light";
    assert.equal(button.dataset.theme, system);
    assert.equal(button.attrs["aria-label"], `Switch to ${other} theme`);
    await button.listeners.click(); await flush();
    assert.equal(root.dataset.theme, other);
    assert.equal(button.attrs["aria-label"], `Switch to ${system} theme`);
    let save = requests.filter((r) => r.url.endsWith("/api/theme")).at(-1);
    assert.equal(save.options.headers["X-CG-CSRF"], "fixture-csrf");
    assert.deepEqual(JSON.parse(save.options.body), { theme: other });
    await button.listeners.click(); await flush();
    assert.equal(root.dataset.theme, undefined, "matching the OS follows the system again");
    save = requests.filter((r) => r.url.endsWith("/api/theme")).at(-1);
    assert.deepEqual(JSON.parse(save.options.body), { theme: "system" });
  }
});

test("page shows the agent name safely and pins only a saved explicit theme", () => {
  const hostile = activityPage({ sessionId: "s", csrf: "c", agent: '<img src=x onerror="alert(1)">Atlas' }).html;
  assert.match(hostile, /<span class="agent-name">&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;Atlas<\/span>/);
  assert.match(hostile, /<span class="agent-mark" aria-hidden="true"><svg viewBox="0 0 48 48"[^>]*><rect[^>]*fill="#ff642f"/, "the ChannelGate gate mark");
  assert.match(activityPage({ sessionId: "s", csrf: "c", logoColor: "#ff0000" }).html,
    /<span class="agent-mark" aria-hidden="true"><svg viewBox="0 0 48 48"[^>]*><rect[^>]*fill="#ff0000"/,
    "an explicit deployment color remains supported");
  assert.match(hostile, /<th scope="col" data-col="actions" draggable="true"[^>]*><span class="col-label">Actions<\/span><span class="col-resize"[^>]*aria-label="Resize the Actions column"/);
  assert.match(activityPage({ sessionId: "s", csrf: "c" }).html, /agent-name">ChannelGate</);
  assert.match(activityPage({ sessionId: "s", csrf: "c", theme: "light" }).html, /<html lang="en" data-theme="light">/);
  assert.match(activityPage({ sessionId: "s", csrf: "c", theme: "dark" }).html, /<html lang="en" data-theme="dark">/);
  for (const theme of ["system", "blue\"><script>", undefined]) assert.match(activityPage({ sessionId: "s", csrf: "c", theme }).html, /<html lang="en">/);
});

test("activity browser filters locally and serializes each completion action with CSRF", async () => {
  const save = deferred();
  let done = false;
  const { elements, stream, requests } = browser((url) => url.endsWith("/completion") ? save.promise : Promise.resolve(response({ rows: [row(done ? "done" : "working")] })));
  await flush();
  const tr = elements.threads.children[0], toggle = tr.children[5].children[1].children[0];
  elements.search.value = "no match"; elements.search.fire("input");
  assert.equal(elements.threads.children.length, 0);
  elements.search.value = "engineering"; elements.search.fire("input");
  assert.equal(elements.threads.children.length, 1);
  const button = elements.threads.children[0].children[5].children[1].children[0];
  elements.threads.fire("click", { target: button });
  elements.threads.fire("click", { target: button });
  assert.equal(elements.threads.children.length, 0, "Done hides the row before the save answers");
  const posts = requests.filter((req) => req.url.endsWith("/completion"));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(posts[0].options.body), { channelId: "C1", threadTs: "1.1", done: true });
  done = true; save.resolve(response({ ok: true })); await flush();
  assert.equal(elements.threads.children.length, 0);
  elements.filters.fire("click", { target: elements.filters.children.find((b) => b.dataset.filter === "done") });
  assert.equal(elements.threads.children[0].children[5].children[1].children[0].textContent, "Reopen");
  assert.equal(toggle.textContent, "Done");
  stream.fire("access-ended");
});

test("Done hides the row on click, survives a mid-flight snapshot, and restores it when saving fails", async () => {
  const first = deferred(), second = deferred();
  let saves = 0;
  const { elements, stream } = browser((url) => url.endsWith("/completion")
    ? (++saves === 1 ? first.promise : second.promise) : Promise.resolve(response({ rows: [row("working")] })));
  await flush();
  const done = () => elements.threads.children[0].children[5].children[1].children[0];
  elements.threads.fire("click", { target: done() });
  assert.equal(elements.threads.children.length, 0, "the row leaves Active before the server answers");
  stream.snapshot([row("working")]);
  assert.equal(elements.threads.children.length, 0, "a snapshot during the save does not bring it back");
  first.resolve(response({ error: "unavailable" }, 503)); await flush();
  assert.equal(elements.threads.children.length, 1, "a failed save restores the row");
  elements.threads.fire("click", { target: done() });
  assert.equal(elements.threads.children.length, 0);
  second.resolve(response({ ok: true })); await flush();
  stream.fire("access-ended");
});

test("activity browser clears private rows on access loss and rejects late fetch or SSE data", async () => {
  const initial = deferred();
  const { elements, stream } = browser(() => initial.promise);
  stream.snapshot([row()]);
  stream.fire("access-ended");
  initial.resolve(response({ rows: [row()] })); await flush();
  stream.snapshot([row()]);
  assert.equal(elements.threads.children.length, 0);
  assert.equal(stream.closed, true);
  assert.equal(elements.search.disabled, true);
  assert.match(elements.notice.textContent, /access has ended/);
  assert.equal(elements.table.hidden, true);
});

test("access loss also clears the server totals shown on status tabs, the summary and the narrow-screen menu", () => {
  const { elements, stream } = browser(async () => new Promise(() => {}), "fixture-csrf", false, { responsive: true });
  stream.snapshot([row()], { counts: { active: 250, open: 250, working: 120, waiting: 30, error: 5, idle: 95, later: 7, done: 40, hidden: 3 }, more: { open: true } });
  const tab = (filter) => elements.filters.children.find((button) => button.dataset.filter === filter).querySelector("span").textContent;
  assert.equal(tab("active"), "250");
  assert.match(elements.summary.textContent, /^250 visible · 40 done/);
  stream.fire("access-ended");
  for (const button of elements.filters.children) assert.equal(button.querySelector("span").textContent, "0", button.dataset.filter);
  assert.equal(elements.summary.textContent, "0 visible · 0 done · 0 later · 0 working · 0 waiting");
  for (const option of elements["filter-select"].options) assert.match(option.textContent, / · 0$/, option.value);
});

test("activity browser handles authorization failures and hides transient server details", async () => {
  for (const status of [401, 403, 500]) {
    const { elements, stream } = browser(async () => response({ error: "private server detail" }, status));
    await flush();
    assert.ok(!elements.notice.textContent.includes("private server detail"));
    if (status !== 500) { assert.equal(stream.closed, true); assert.equal(elements.search.disabled, true); }
    else assert.match(elements.notice.textContent, /try again automatically/);
  }
});

const titles = (elements) => elements.threads.children.map((tr) => tr.children[0].textContent);
const orderLabels = (elements) => elements["order-list"].children.map((li) => li.children[0].textContent);
function moveGroup(elements, status, direction) {
  const button = elements["order-list"].children.flatMap((li) => li.children[1].children)
    .find((b) => b.dataset.status === status && b.dataset.direction === String(direction));
  elements["order-list"].fire("click", { target: button });
}
test("activity groups errors, waiting, working and idle before sorting newest within a group", () => {
  const { elements, stream } = browser(() => new Promise(() => {}));
  const rows = ["idle", "working", "waiting", "error", "error", "done"].map((status, i) =>
    ({ ...row(status, status + i), threadTs: String(i + 1), lastMessageMs: 100 - i }));
  stream.snapshot(rows);
  assert.deepEqual(titles(elements), ["error3", "error4", "waiting2", "working1", "idle0"]);
  stream.snapshot(rows.map((r) => r.title === "idle0" ? { ...r, status: "waiting" } : r));
  assert.deepEqual(titles(elements), ["error3", "error4", "idle0", "waiting2", "working1"]);
  elements.filters.fire("click", { target: elements.filters.children.find((b) => b.dataset.filter === "open") });
  assert.deepEqual(titles(elements), ["error3", "error4", "idle0", "waiting2", "working1"]);
  elements.filters.fire("click", { target: elements.filters.children.find((b) => b.dataset.filter === "error") });
  assert.deepEqual(titles(elements), ["error3", "error4"]);
});

test("group order dialog stages changes, saves once with CSRF, survives live updates, and resets", async () => {
  const save = deferred();
  const { elements, stream, requests } = browser((url) => url.endsWith("/group-order") ? save.promise : new Promise(() => {}));
  const rows = ["idle", "error", "working", "waiting"].map((status, i) => ({ ...row(status, status), threadTs: String(i + 1) }));
  stream.snapshot(rows);
  elements["group-order"].fire("click");
  assert.equal(elements["order-dialog"].open, true);
  moveGroup(elements, "idle", -1); moveGroup(elements, "idle", -1); moveGroup(elements, "idle", -1);
  assert.deepEqual(orderLabels(elements), ["Idle", "Error", "Waiting", "Working"]);
  assert.deepEqual(titles(elements), ["error", "waiting", "working", "idle"], "draft has not been applied");
  elements["order-cancel"].fire("click"); elements["group-order"].fire("click");
  assert.deepEqual(orderLabels(elements), ["Error", "Waiting", "Working", "Idle"]);
  moveGroup(elements, "error", 1);
  elements["order-save"].fire("click"); elements["order-save"].fire("click");
  const posts = requests.filter((req) => req.url.endsWith("/group-order"));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(posts[0].options.body), { groupOrder: ["waiting", "error", "working", "idle"] });
  assert.equal(elements["order-cancel"].disabled, true);
  save.resolve(response({ groupOrder: ["waiting", "error", "working", "idle"], groupOrderVersion: 1 })); await flush();
  assert.equal(elements["order-dialog"].open, false);
  stream.snapshot(rows, { groupOrder: ["error", "waiting", "working", "idle"], groupOrderVersion: 0 });
  assert.deepEqual(titles(elements), ["waiting", "error", "working", "idle"], "buffered pre-save SSE cannot revert the saved order");
  stream.snapshot(rows, { groupOrder: ["waiting", "error", "working", "idle"], groupOrderVersion: 1 });
  assert.deepEqual(titles(elements), ["waiting", "error", "working", "idle"]);
  elements["group-order"].fire("click"); elements["order-reset"].fire("click");
  assert.deepEqual(orderLabels(elements), ["Error", "Waiting", "Working", "Idle"]);
  elements["order-cancel"].fire("click");
  stream.snapshot(rows, { groupOrder: ["unknown"] });
  assert.deepEqual(titles(elements), ["waiting", "error", "working", "idle"]);
});

test("group order failure preserves the draft and access loss closes the dialog", async () => {
  const { elements, stream } = browser((url) => url.endsWith("/group-order") ? Promise.resolve(response({}, 500)) : new Promise(() => {}));
  elements["group-order"].fire("click"); moveGroup(elements, "error", 1);
  elements["order-save"].fire("click"); await flush();
  assert.equal(elements["order-dialog"].open, true);
  assert.match(elements["order-error"].textContent, /couldn’t be saved/);
  assert.equal(elements["order-save"].disabled, false);
  assert.deepEqual(orderLabels(elements), ["Waiting", "Error", "Working", "Idle"]);
  stream.fire("access-ended");
  assert.equal(elements["order-dialog"].open, false);
  assert.equal(elements["group-order"].disabled, true);
});


test("Mark All Done describes its full scope, requires confirmation, and cancels without saving", async () => {
  const { elements, requests, page } = browser(async () => response({ rows: [row()] }));
  assert.equal(elements["mark-all-done"].disabled, true);
  await flush();
  assert.match(page.html, /aria-labelledby="all-done-title" aria-describedby="all-done-description"/);
  assert.match(page.html, /tracked agent threads you started done and removes them from your Active view across all channels/);
  assert.match(page.html, /outside the current filter, search, or page/);
  assert.match(page.html, /Slack main messages get ✅; Google Chat and Teams completion is saved in Activity. Running work continues/);
  elements.search.value = "not visible"; elements.search.fire("input");
  assert.equal(elements.threads.children.length, 0);
  assert.equal(elements["mark-all-done"].disabled, false, "scope is independent of filtered visible rows");
  elements["all-done-confirm"].fire("click");
  elements["mark-all-done"].fire("click");
  assert.equal(elements["all-done-dialog"].open, true);
  assert.equal(elements["all-done-cancel"].focused, true);
  elements["all-done-cancel"].fire("click");
  assert.equal(elements["all-done-dialog"].open, false);
  elements["mark-all-done"].fire("click");
  assert.equal(elements["all-done-dialog"].fire("cancel"), false, "Escape closes an unsent confirmation");
  assert.equal(elements["all-done-dialog"].open, false);
  assert.equal(requests.filter((req) => req.url.endsWith("/completion-all")).length, 0);
});

test("Mark All Done sends once with CSRF, blocks row changes while saving, and reports server totals", async () => {
  const save = deferred();
  let saved = false;
  const { elements, requests, stream } = browser((url) => url.endsWith("/completion-all") ? save.promise
    : Promise.resolve(response({ rows: [row(saved ? "done" : "working")] })));
  await flush();
  const toggle = elements.threads.children[0].children[5].children[1].children[0];
  elements["mark-all-done"].fire("click");
  elements["all-done-confirm"].fire("click"); elements["all-done-confirm"].fire("click");
  elements.threads.fire("click", { target: toggle });
  assert.equal(elements["mark-all-done"].disabled, true);
  assert.equal(elements["all-done-confirm"].disabled, true);
  assert.equal(elements["all-done-cancel"].disabled, true);
  assert.equal(toggle.disabled, true);
  assert.equal(elements["all-done-dialog"].attrs["aria-busy"], "true");
  assert.equal(elements["all-done-dialog"].fire("cancel"), true, "Escape cannot hide an in-flight mutation");
  elements["all-done-cancel"].fire("click");
  assert.equal(elements["all-done-dialog"].open, true);
  const posts = requests.filter((req) => req.options?.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/activity/session/api/completion-all");
  assert.equal(posts[0].options.credentials, "same-origin");
  assert.equal(posts[0].options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(posts[0].options.body), { confirmed: true });
  saved = true; save.resolve(response({ marked: 351, skipped: 2, failed: 0 })); await flush();
  assert.equal(elements["all-done-dialog"].open, false);
  assert.equal(elements["all-done-confirm"].disabled, false);
  assert.equal(elements.threads.children.length, 0);
  assert.equal(elements.notice.textContent, "Marked 351 threads done. 2 skipped. 0 failed.");
  assert.equal(requests.filter((req) => req.url.endsWith("/threads")).length, 2);
  stream.fire("access-ended");
});

test("Mark All Done waits for pending row actions and allows a safe retry after partial failures", async () => {
  const save = deferred(); let bulkPosts = 0;
  const { elements, requests } = browser((url) => {
    if (url.endsWith("/completion")) return save.promise;
    if (url.endsWith("/completion-all")) { bulkPosts++; return Promise.resolve(response({ marked: 1, skipped: 3, failed: 2 })); }
    return Promise.resolve(response({ rows: [row()] }));
  });
  await flush();
  elements.threads.fire("click", { target: elements.threads.children[0].children[5].children[1].children[0] });
  assert.equal(elements["mark-all-done"].disabled, true);
  elements["mark-all-done"].fire("click");
  assert.notEqual(elements["all-done-dialog"].open, true);
  save.resolve(response({ ok: true })); await flush();
  elements["mark-all-done"].fire("click"); elements["all-done-confirm"].fire("click"); await flush();
  assert.match(elements.notice.textContent, /^Marked 1 thread done. 3 skipped. 2 failed./);
  assert.match(elements.notice.textContent, /retry Mark All Done/);
  assert.equal(elements["mark-all-done"].disabled, false);
  elements["mark-all-done"].fire("click"); elements["all-done-confirm"].fire("click"); await flush();
  assert.equal(bulkPosts, 2);
  assert.equal(requests.filter((req) => req.url.endsWith("/completion-all")).length, 2);
});

test("Mark All Done retains confirmation on transient or malformed results without exposing server details", async () => {
  for (const result of [response({ error: "private server detail" }, 500), response({ marked: -1, skipped: 0, failed: 0 })]) {
    let attempt = 0;
    const { elements } = browser((url) => url.endsWith("/completion-all")
      ? Promise.resolve(++attempt === 1 ? result : response({ marked: 0, skipped: 0, failed: 0 }))
      : Promise.resolve(response({ rows: [] })));
    await flush();
    elements["mark-all-done"].fire("click"); elements["all-done-confirm"].fire("click"); await flush();
    assert.equal(elements["all-done-dialog"].open, true);
    assert.match(elements["all-done-error"].textContent, /safely try again/);
    assert.ok(!elements["all-done-error"].textContent.includes("private server detail"));
    assert.equal(elements["all-done-confirm"].disabled, false);
    elements["all-done-confirm"].fire("click"); await flush();
    assert.equal(elements["all-done-dialog"].open, false);
    assert.equal(elements.notice.textContent, "Marked 0 threads done. 0 skipped. 0 failed.");
  }
});

test("Mark All Done authorization failures end access, and access loss rejects late bulk results", async () => {
  for (const status of [401, 403, "stream"]) {
    const save = deferred();
    const { elements, stream } = browser((url) => url.endsWith("/completion-all") ? save.promise
      : Promise.resolve(response({ rows: [row()] })));
    await flush();
    elements["mark-all-done"].fire("click"); elements["all-done-confirm"].fire("click");
    if (status === "stream") stream.fire("access-ended");
    save.resolve(response({ marked: 17, skipped: 0, failed: 0 }, status === "stream" ? 200 : status)); await flush();
    assert.equal(elements["all-done-dialog"].open, false);
    assert.equal(elements["mark-all-done"].disabled, true);
    assert.equal(elements["all-done-confirm"].disabled, true);
    assert.equal(elements["all-done-error"].textContent, "");
    assert.equal(elements.threads.children.length, 0);
    assert.match(elements.notice.textContent, /access has ended/);
    assert.ok(!elements.notice.textContent.includes("17"));
    assert.equal(stream.closed, true);
  }
});


test("browser history action is explicit, deduplicated, refreshes rows and preserves filters", async () => {
  const pending = deferred();
  const b = browser(async (url) => url.endsWith("/api/history") ? pending.promise : response({ rows: [row("idle")] }));
  await flush();
  const idle = b.elements.filters.children.find((item) => item.dataset.filter === "idle");
  b.elements.filters.fire("click", { target: idle });
  b.elements.search.value = "Fixture";
  const button = b.elements["load-history"];
  button.fire("click"); button.fire("click");
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Loading older threads…");
  assert.equal(b.requests.filter((r) => r.url.endsWith("/api/history")).length, 1);
  const req = b.requests.at(-1);
  assert.equal(req.options.method, "POST");
  assert.equal(req.options.headers["X-CG-CSRF"], "fixture-csrf");
  pending.resolve(response({ rows: [], history: { scanned: 100, moreHistory: true, unavailable: false } }));
  await flush();
  assert.equal(button.disabled, false);
  assert.equal(b.elements.search.value, "Fixture");
  assert.equal(idle.attrs["aria-pressed"], "true");
  assert.equal(b.elements.threads.children.length, 1, "fresh snapshot beats history response rows");
});

test("history exhaustion, retryable failure and session expiry have distinct browser states", async () => {
  for (const status of [200, 503, 401]) {
    const b = browser(async (url) => url.endsWith("/api/history")
      ? response({ history: { scanned: 0, moreHistory: false } }, status) : response({ rows: [row()] }));
    await flush();
    b.elements["load-history"].fire("click");
    await flush();
    assert.equal(b.elements["load-history"].disabled, status !== 503);
    if (status === 200) assert.equal(b.elements["load-history"].textContent, "History loaded");
    if (status === 503) assert.match(b.elements.notice.textContent, /try again/);
    if (status === 401) assert.equal(b.elements.threads.children.length, 0);
  }
});

const subscription = (name = "Codex EU") => ({ name, kind: "subscription", status: "ok", windows: [{ label: "Weekly", usedPercent: 24 }] });
test("Activity has compact subscription navigation without the removed heading or admin dependencies", () => {
  for (const view of ["activity", "subscriptions"]) {
    const { html } = activityPage({ sessionId: "session", csrf: "fixture", view });
    assert.match(html, /href="\/activity\/session\/subscriptions"/);
    assert.doesNotMatch(html, /<h1>My Activity|Your conversations, with the latest status|src="\/admin/);
    assert.match(html, /<title>(Activity|Subscriptions) · ChannelGate/);
    if (view === "subscriptions") assert.match(html, /id="activity-view" hidden/);
  }
});
test("Activity quotas poll only while visible and reject hidden or expired late replies", async () => {
  let next = deferred();
  const fixture = browser((url) => url.endsWith("/subscriptions") ? next.promise : Promise.resolve(response({ rows: [row()] })), "csrf", true);
  const { elements, document, stream, requests, timers, timeoutDelays } = fixture;
  await flush();
  next.resolve(response({ subscriptions: [subscription()] })); await flush();
  assert.match(elements["subscription-quick"].innerHTML, /Codex EU/);
  assert.match(elements["subscription-quick"].innerHTML, /24%/);
  assert.equal(elements["subscription-quick"].hidden, false);
  assert.equal(timeoutDelays.at(-1), 600_000, "subscription polling waits ten minutes");
  assert.equal(requests.filter((r) => r.url.endsWith("/subscriptions")).length, 1);
  next = deferred();
  timers.at(-1)(); await flush();
  document.hidden = true; document.listeners.visibilitychange();
  next.resolve(response({ subscriptions: [subscription("Hidden late response")] })); await flush();
  assert.doesNotMatch(elements["subscription-quick"].innerHTML, /Hidden late response/);
  next = deferred(); document.hidden = false; document.listeners.visibilitychange();
  stream.fire("access-ended");
  next.resolve(response({ subscriptions: [subscription("Expired late response")] })); await flush();
  assert.equal(elements["subscription-quick"].innerHTML, "");
  assert.equal(elements["subscriptions-cards"].innerHTML, "");
  assert.equal(elements.threads.children.length, 0);
});
test("Activity subscription authorization loss clears both quotas and private conversations", async () => {
  const { elements, stream } = browser((url) => Promise.resolve(url.endsWith("/subscriptions") ? response({}, 403) : response({ rows: [row()] })), "csrf", true);
  await flush();
  assert.equal(elements["subscription-quick"].innerHTML, "");
  assert.equal(elements.threads.children.length, 0);
  assert.equal(elements.search.disabled, true);
  assert.equal(stream.closed, true);
});

test("shared subscription UI excludes API, missing and unsupported harnesses from quick view", () => {
  const ui = createSubscriptionUi();
  const rows = [subscription(), { name: "API fixture", kind: "api-key", status: "api-key", windows: [] }, { name: "Not connected fixture", kind: "none", status: "not-connected", windows: [] }, { name: "Unsupported fixture", kind: "unsupported", status: "unsupported", windows: [] }];
  const quick = ui.summary(rows);
  assert.match(quick, /Codex EU/);
  assert.match(quick, /<progress max="100" value="24"/, "a short usage line for wide windows");
  assert.match(quick, /<circle class="ring-value" cx="10" cy="10" r="7.5" pathLength="100" stroke-dasharray="24 100"\/>/, "a ring for narrow windows");
  assert.doesNotMatch(quick, /style=/, "no inline style: the page CSP is nonce-only");
  assert.match(ui.summary([{ ...subscription(), windows: [{ label: "Weekly", usedPercent: 96 }] }]), /subscription-quick critical/);
  assert.match(ui.summary([{ ...subscription(), windows: [] , status: "ok" }]), /subscription-quick unavailable[^>]*>.*<strong>—<\/strong>/);
  assert.doesNotMatch(quick, /API fixture|Not connected fixture|Unsupported fixture/);
  const card = ui.card({ ...subscription(), resetCredits: { available: 2, resets: [{ label: "Full reset", expiresAt: "2099-01-01T00:00:00Z", remaining: 2, paused: true }] }, expiresAt: "2099-02-01T00:00:00Z" });
  assert.match(card, /2 remaining/);
  assert.match(card, /Full reset \(2 remaining\) \(paused\) expires in/);
  assert.match(card, /Subscription expires in/);
  assert.doesNotMatch(ui.card(subscription()), /Subscription expires/);
  const missing = ui.card({ ...subscription(), resetCredits: { available: 1, resets: [{ label: "Banked credit", remaining: 1, usableNow: false }] } });
  assert.match(missing, /1 remaining/);
  assert.match(missing, /Banked credit \(when limit reached\) · expiry unavailable/);
});

test("subscription strip groups meters by harness and carries every window in its tooltip", () => {
  const ui = createSubscriptionUi();
  const quick = ui.summary([
    { name: "Claude Code · tsocaci", harness: "claude", kind: "subscription", status: "ok", windows: [{ label: "5-hour", usedPercent: 20, resetsAt: "2099-01-01T00:00:00Z" }, { label: "Weekly", usedPercent: 41 }] },
    { name: "Codex · tibi's", harness: "codex", kind: "subscription", status: "ok", windows: [{ label: "Weekly", usedPercent: 12 }] },
    { name: "Codex · apps eu", harness: "codex", kind: "subscription", status: "ok", stale: true, windows: [] },
  ]);
  const groups = [...quick.matchAll(/<div class="subscription-quick-group" data-harness="(\w+)"><span class="subscription-quick-harness" aria-hidden="true">(\w+)<\/span>/g)].map((m) => m.slice(1).join(":"));
  assert.deepEqual(groups, ["claude:Claude", "codex:Codex"], "one Claude and one Codex group, in first-seen order");
  assert.equal(quick.match(/class="subscription-quick-group" data-harness="codex"/g).length, 1, "both Codex meters share one group");
  assert.match(quick, /data-tip="Claude Code · tsocaci\nWeekly 41% · Reset time unavailable\n5-hour 20% · Resets in [^"]+"/, "the tooltip lists every window, highest first");
  assert.match(quick, /data-tip="Codex · tibi&#39;s\nWeekly 12%/, "names are escaped in the tooltip");
  assert.match(quick, /data-tip="Codex · apps eu\nStale data\nUsage unavailable"/);
  assert.match(quick, /tabindex="0" role="img" aria-label="Claude Code · tsocaci · Weekly 41%/, "keyboard and screen readers reach the same details");
  assert.doesNotMatch(quick, / title="/, "the page's own tooltip replaces the slow native one");
});

test("the legacy page inlines the shared theme and layout of the served release, in that order, and lists its navigation", () => {
  const theme = readFileSync(new URL("../public/ui/activity/theme.css", import.meta.url), "utf8");
  const layout = readFileSync(new URL("../public/ui/activity/layout.css", import.meta.url), "utf8");
  const { html } = activityPage({ sessionId: "s", csrf: "c", view: "roi" });
  const style = /<style nonce="[^"]+">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
  assert.ok(style.startsWith("\n" + theme), "the theme opens the page's stylesheet");
  assert.ok(style.indexOf(layout) > style.indexOf(theme), "the layout follows it");
  assert.match(html, /<nav class="page-nav" aria-label="Dashboard"><a href="\/activity\/s">Activity<\/a><a href="\/activity\/s\/calls">Calls<\/a><a href="\/activity\/s\/automations">Automations<span class="nav-attention" data-automation-attention hidden><\/span><\/a><a href="\/activity\/s\/roi" aria-current="page">ROI<\/a><a href="\/activity\/s\/subscriptions">Subscriptions<\/a><a href="\/activity\/s\/settings">Settings<\/a><\/nav>/);
});

test("Close all stays on screen and absent row actions keep their slot", () => {
  // Layout itself is verified in Chromium (TEST-PLAN); these pin the rules that produce it.
  const css = readFileSync(new URL("../public/ui/activity/layout.css", import.meta.url), "utf8");
  assert.match(css, /tbody tr \.group-close\{grid-row:1;grid-column:1\/-1;justify-self:end;align-self:start;position:sticky;right:10px;/,
    "sticks to the table's visible right edge when wide columns scroll it sideways");
  assert.doesNotMatch(css, /\.group-close\{position:absolute/);
  assert.match(css, /tbody\[data-cards\] tr\[data-group\]::before\{grid-row:1\}/, "the heading keeps row 1 beside the button");
  assert.match(css, /--head:38px;--head-lift:9px;/, "phones lift the button by the row's top padding");
  assert.match(css, /@media\(min-width:1101px\)\{\.actions \.action-state>\.toggle\[hidden\]\{display:inline-grid!important;visibility:hidden;pointer-events:none\}\}/);
  assert.match(css, /@media\(max-width:1100px\)\{tbody tr:not\(\[data-more\]\) \.actions \.action-state>\.toggle:not\(\[data-operation\]\)\[hidden\]\{display:inline-grid!important;visibility:hidden;pointer-events:none\}\}/);
});

test("subscription strip switches to compact rings only when the header does not fit on one row", () => {
  const source = activityPage({ sessionId: "s", csrf: "c" }).html;
  assert.match(source, /quickRoot\.dataset\.fit = "full"/);
  assert.match(source, /if \(!oneRow \|\| !oneLine\) quickRoot\.dataset\.fit = "compact"/);
  assert.match(source, /node\.classList\?\.contains\("page-menu"\) \? \[\.\.\.node\.children\]/, "measures the nav and theme switch inside the display:contents menu");
  const css = readFileSync(new URL("../public/ui/activity/layout.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /@media\(max-width:1500px\)/, "no fixed breakpoint decides it");
  assert.match(css, /\[data-fit=compact\] :is\(progress,\.subscription-quick-name,strong\)\{display:none\}/, "compact shows circles only");
  assert.match(css, /\[data-fit=compact\] \.subscription-quick-harness\{display:inline/, "compact shows the Claude / Codex label");
});

test("Activity pagehide stops late requests from restarting quota polling", async () => {
  const quota = deferred();
  const { browserListeners, requests, elements } = browser((url) => url.endsWith("/subscriptions") ? quota.promise : Promise.resolve(response({ rows: [] })), "csrf", true);
  const before = requests.length;
  browserListeners.pagehide();
  quota.resolve(response({ subscriptions: [subscription()] })); await flush();
  assert.equal(requests.length, before);
  assert.equal(elements["subscription-quick"].innerHTML, undefined);
});


test("Later hides postponed work from Active, retains it in All open, and serializes Delay/Resume", async () => {
  let status = "working";
  const save = deferred();
  const b = browser((url) => url.endsWith("/later") ? save.promise : Promise.resolve(response({ rows: [row(status)] })));
  await flush();
  const delay = b.elements.threads.children[0].children[5].children[1].children[1];
  assert.equal(delay.textContent, "Later");
  assert.equal(delay.dataset.state, "later");
  b.elements.threads.fire("click", { target: delay });
  b.elements.threads.fire("click", { target: delay });
  assert.equal(b.elements.threads.children.length, 0, "Later hides the row before the save answers");
  const posts = b.requests.filter((r) => r.url.endsWith("/later"));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(posts[0].options.body), { channelId: "C1", threadTs: "1.1", later: true });
  status = "later"; save.resolve(response({ ok: true })); await flush();
  assert.equal(b.elements.threads.children.length, 0);
  assert.match(b.elements.summary.textContent, /0 visible · 0 done · 1 later/);
  const select = (filter) => b.elements.filters.fire("click", { target: b.elements.filters.children.find((t) => t.dataset.filter === filter) });
  select("later");
  const resume = b.elements.threads.children[0].children[5].children[1].children[1];
  assert.equal(resume.textContent, "Resume");
  assert.equal(resume.dataset.state, "resume");
  b.elements.threads.fire("click", { target: resume }); await flush();
  assert.deepEqual(JSON.parse(b.requests.filter((r) => r.url.endsWith("/later")).at(-1).options.body), { channelId: "C1", threadTs: "1.1", later: false });
  select("open"); assert.equal(b.elements.threads.children.length, 1);
  b.stream.fire("access-ended");
  b.elements.threads.fire("click", { target: resume });
  assert.equal(b.requests.filter((r) => r.url.endsWith("/later")).length, 2);
});

test("Activity text stays legible: WCAG AA contrast for secondary text and visible row bands in both themes", () => {
  const { html } = activityPage({ sessionId: "s", csrf: "c" });
  const block = (marker) => html.slice(html.indexOf(marker)).split("}")[0];
  const themes = { dark: block(":root{color-scheme:dark"), light: block("color-scheme:light") };
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const [name, css] of Object.entries(themes)) {
    const token = (key) => css.match(new RegExp(`--${key}:([^;]+);`))?.[1];
    const alpha = (key) => Number(token(key).match(/,\s*([.\d]+)\)$/)[1]);
    for (const surface of ["bg", "panel", "panel-2"]) {
      for (const text of ["ink-2", "muted", "faint", "s-idle"]) {
        assert.ok(contrast(token(text), token(surface)) >= 4.5, `${name}: --${text} on --${surface} is ${contrast(token(text), token(surface)).toFixed(2)}:1`);
      }
    }
    assert.ok(alpha("band") >= (name === "dark" ? 0.05 : 0.035), `${name}: alternate rows are visibly banded`);
    assert.ok(alpha("hover") > alpha("band"), `${name}: hover stays stronger than the band`);
  }
  assert.doesNotMatch(html, /\.s-idle \.thread-title/, "idle titles use the full text colour");
  assert.match(html, /\.channel-cell\{[^}]*color:var\(--muted\)/);
  assert.match(html, /th\{[^}]*color:var\(--muted\)/);
});

test("Activity defaults to Channel before snapshots and preserves an explicit Status preference", () => {
  const { elements, stream, page } = browser(() => new Promise(() => {}));
  assert.equal(elements["group-by"].value, "channel");
  assert.match(page.html, /<option value="channel">Channel<\/option><option value="status">Status<\/option>/);
  stream.snapshot([row()]);
  assert.equal(elements.threads.dataset.groupBy, "channel");
  assert.equal(elements.threads.children[0].dataset.group, "Engineering · 1");
  stream.snapshot([row()], { groupBy: "status", groupByVersion: 1 });
  assert.equal(elements["group-by"].value, "status");
  assert.equal(elements.threads.children[0].dataset.group, "Working · 1");
});

test("Completed defaults to one ungrouped list sorted by completion, including pins and live updates", async () => {
  const { elements: e, stream, requests } = browser(() => new Promise(() => {}));
  const fixtures = [
    { ...row("done", "older completion"), channelId: "C2", threadTs: "2", lastMessageMs: 9000, completedMs: 200, dismissed: false, pinned: true },
    { ...row("done", "latest completion"), threadTs: "3", lastMessageMs: 1000, completedMs: 400 },
    { ...row("done", "middle completion"), threadTs: "4", lastMessageMs: 5000, completedMs: 300 },
    { ...row("done", "legacy completion"), threadTs: "5", lastMessageMs: 10000 },
    { ...row("idle", "active work"), threadTs: "6" },
  ];
  const select = (filter) => e.filters.fire("click", { target: e.filters.children.find((b) => b.dataset.filter === filter) });
  const titles = () => e.threads.children.map((tr) => tr.children[0].textContent);
  stream.snapshot(fixtures, { groupBy: "channel", groupByVersion: 1, pinnedChannels: [{ channelId: "C2", channelName: "Pinned channel" }] });
  select("done");
  assert.equal(e["group-by"].value, "none");
  assert.equal(e.threads.dataset.groupBy, "none");
  assert.equal(e.threads.dataset.cards, undefined);
  assert.deepEqual(titles(), ["latest completion", "middle completion", "older completion", "legacy completion"]);
  assert.ok(e.threads.children.every((tr) => tr.dataset.group === undefined));
  assert.equal(e["pinned-threads"].children.length, 0);
  assert.equal(e["pinned-section"].hidden, true);
  e.search.value = "middle"; e.search.fire("input");
  assert.deepEqual(titles(), ["middle completion"]);
  e.search.value = ""; e.search.fire("input");
  stream.snapshot(fixtures.map((r) => r.threadTs === "2" ? { ...r, completedMs: 500 } : r), { groupBy: "status", groupByVersion: 2 });
  assert.equal(e["group-by"].value, "none", "saved grouping snapshots do not replace the Completed default");
  assert.equal(titles()[0], "older completion", "re-completing moves a conversation first");
  e["group-by"].value = "channel"; e["group-by"].fire("change"); await flush();
  assert.equal(e.threads.dataset.groupBy, "channel", "grouping remains optional within Completed");
  assert.equal(requests.filter((r) => r.url.endsWith("/group-by")).length, 0, "Completed grouping does not overwrite other views");
  select("active");
  assert.equal(e["group-by"].value, "status", "other views keep the viewer's saved preference");
});

test("channel cards offer Close all, confirm with the server's thread count and close only that channel", async () => {
  const close = deferred(); let closed = false;
  const fixtures = [
    { ...row("idle", "alpha one"), channelId: "C1", channelName: "Alpha", threadTs: "1" },
    { ...row("idle", "alpha two"), channelId: "C1", channelName: "Alpha", threadTs: "2" },
    { ...row("idle", "beta theirs"), channelId: "C2", channelName: "Beta", threadTs: "3", canComplete: false },
  ];
  const { elements: e, stream, requests } = browser((url, options) => {
    if (url.endsWith("/completion-channel")) return JSON.parse(options.body).preview ? Promise.resolve(response({ count: 5 })) : close.promise;
    return Promise.resolve(response({ rows: closed ? fixtures.slice(2) : fixtures }));
  });
  await flush();
  stream.snapshot(fixtures, { groupBy: "channel", groupByVersion: 1 });
  const heads = () => e.threads.children.filter((tr) => tr.dataset.group !== undefined);
  const closeOf = (tr) => tr.children.find((c) => c.className === "group-close");
  assert.deepEqual(heads().map((tr) => [tr.dataset.group, closeOf(tr).hidden]), [["Alpha · 2", false], ["Beta · 1", true]]);
  assert.ok(e.threads.children.filter((tr) => tr.dataset.group === undefined).every((tr) => closeOf(tr).hidden), "only card headings carry the button");
  const button = closeOf(heads()[0]);
  assert.equal(button.attrs["aria-label"], "Close all threads in Alpha");
  assert.equal(button.dataset.channelId, undefined, "Close all never doubles as the row's channel-pin button");
  e.threads.fire("click", { target: button });
  button.fire("click");
  assert.equal(e["channel-done-dialog"].open, true);
  assert.equal(e["channel-done-cancel"].focused, true);
  assert.equal(e["channel-done-confirm"].disabled, true, "confirmation waits for the count");
  await flush();
  assert.equal(e["channel-done-title"].textContent, "Close 5 threads in Alpha?");
  assert.match(e["channel-done-description"].textContent, /^This will close 5 threads you started in Alpha/);
  assert.equal(e["channel-done-confirm"].textContent, "Close 5 threads");
  assert.equal(e["channel-done-confirm"].disabled, false);
  e["channel-done-confirm"].fire("click"); e["channel-done-confirm"].fire("click");
  assert.equal(e["channel-done-cancel"].disabled, true);
  assert.equal(e["mark-all-done"].disabled, true, "the two bulk actions never overlap");
  assert.equal(e["channel-done-dialog"].fire("cancel"), true, "Escape cannot hide an in-flight close");
  const posts = requests.filter((r) => r.url.endsWith("/completion-channel")).map((r) => JSON.parse(r.options.body));
  assert.deepEqual(posts, [{ channelId: "C1", preview: true }, { channelId: "C1", confirmed: true }]);
  assert.equal(requests.filter((r) => r.url.endsWith("/channel-pin")).length, 0);
  assert.equal(requests.at(-1).options.headers["X-CG-CSRF"], "fixture-csrf");
  closed = true; close.resolve(response({ marked: 4, skipped: 1, failed: 0 })); await flush();
  assert.equal(e["channel-done-dialog"].open, false);
  assert.equal(e.notice.textContent, "Closed 4 threads in Alpha. 1 skipped. 0 failed.");
  assert.deepEqual(e.threads.children.map((tr) => tr.children[0].textContent), ["beta theirs"]);
});

test("Close all skips pinned conversations: no button on the Pinned card or for a fully pinned channel", async () => {
  const fixtures = [
    { ...row("idle", "alpha pinned"), channelId: "C1", channelName: "Alpha", threadTs: "1", pinned: true },
    { ...row("idle", "alpha open"), channelId: "C1", channelName: "Alpha", threadTs: "2" },
    { ...row("idle", "beta pinned only"), channelId: "C2", channelName: "Beta", threadTs: "3", pinned: true },
    { ...row("idle", "gamma channel pin"), channelId: "C3", channelName: "Gamma", threadTs: "4", channelPinned: true },
  ];
  const { elements: e, stream } = browser(() => new Promise(() => {}));
  stream.snapshot(fixtures, { groupBy: "channel", groupByVersion: 1, pinnedChannels: [{ channelId: "C3", channelName: "Gamma" }] });
  const closeOf = (tr) => tr.children.find((c) => c.className === "group-close");
  const heads = (body) => body.children.filter((tr) => tr.dataset.group !== undefined).map((tr) => [tr.dataset.group, closeOf(tr).hidden]);
  assert.deepEqual(heads(e["pinned-threads"]), [["Alpha · 1", true], ["Beta · 1", true], ["Gamma · 1", true]], "pinned cards never offer Close all");
  assert.deepEqual(heads(e.threads), [["Alpha · 1", false]], "the ordinary card offers it for its unpinned thread");
  closeOf(e.threads.children[0]).fire("click");
  assert.match(e["channel-done-description"].textContent, /Counting/);
});

test("channel Close all says when nothing is left, keeps the dialog on errors and hides in Completed", async () => {
  let preview = response({ count: 0 });
  const fixtures = [{ ...row("idle", "alpha one"), channelId: "C1", channelName: "Alpha", threadTs: "1" }];
  const { elements: e, stream, requests } = browser((url) => url.endsWith("/completion-channel") ? Promise.resolve(preview)
    : Promise.resolve(response({ rows: fixtures })));
  await flush();
  stream.snapshot(fixtures, { groupBy: "channel", groupByVersion: 1 });
  const button = () => e.threads.children[0].children.find((c) => c.className === "group-close");
  button().fire("click"); await flush();
  assert.equal(e["channel-done-title"].textContent, "Nothing to close in Alpha");
  assert.equal(e["channel-done-confirm"].hidden, true);
  e["channel-done-cancel"].fire("click");
  assert.equal(e["channel-done-dialog"].open, false);
  preview = response({ error: "private server detail" }, 500);
  button().fire("click"); await flush();
  assert.match(e["channel-done-error"].textContent, /couldn’t be counted/);
  assert.ok(!e["channel-done-error"].textContent.includes("private"));
  assert.equal(e["channel-done-confirm"].disabled, true);
  e["channel-done-cancel"].fire("click");
  assert.equal(requests.filter((r) => r.url.endsWith("/completion-channel")).every((r) => JSON.parse(r.options.body).preview), true);
  e.filters.fire("click", { target: e.filters.children.find((b) => b.dataset.filter === "done") });
  e["group-by"].value = "channel"; e["group-by"].fire("change");
  stream.snapshot([{ ...fixtures[0], status: "done", dismissed: true }], { groupBy: "channel", groupByVersion: 1 });
  assert.ok(e.threads.children.every((tr) => tr.children.find((c) => c.className === "group-close").hidden));
});

test("channel grouping keeps channel ids distinct, sorts within channels and filters group counts", async () => {
  const { elements, stream, requests } = browser((url, options) => url.endsWith("/group-by")
    ? Promise.resolve(response({ groupBy: JSON.parse(options.body).groupBy, groupByVersion: 1 })) : new Promise(() => {}));
  const rows = [
    { ...row("idle", "beta idle"), channelId: "C2", channelName: "Beta", threadTs: "1" },
    { ...row("working", "alpha run"), channelId: "C1", channelName: "Alpha", threadTs: "2" },
    { ...row("error", "beta error"), channelId: "C2", channelName: "Beta", threadTs: "3" },
    { ...row("idle", "alpha old"), channelId: "C1", channelName: "Alpha", threadTs: "4", lastMessageMs: 100 },
    { ...row("idle", "alpha new"), channelId: "C1", channelName: "Alpha", threadTs: "5" },
    { ...row("waiting", "duplicate name"), channelId: "C3", channelName: "Alpha", threadTs: "6" },
    { ...row("done", "completed"), channelId: "C1", channelName: "Alpha", threadTs: "7" },
  ];
  const titles = () => elements.threads.children.map((tr) => tr.children[0].textContent);
  const groups = () => elements.threads.children.map((tr) => tr.dataset.group);
  stream.snapshot(rows, { groupBy: "status" });
  assert.equal(elements["group-by"].value, "status");
  elements["group-by"].value = "channel"; elements["group-by"].fire("change"); await flush();
  assert.deepEqual(titles(), ["alpha run", "alpha new", "alpha old", "duplicate name", "beta error", "beta idle"]);
  assert.deepEqual(groups(), ["Alpha · 3", undefined, undefined, "Alpha · 1", "Beta · 2", undefined]);
  // Channel groups render as cards: the body opts in, each group's last row closes its card,
  // a group shares one hue and adjacent cards never share one.
  assert.equal(elements.threads.dataset.cards, "");
  assert.deepEqual(elements.threads.children.map((tr) => tr.dataset.groupEnd), [undefined, undefined, "", "", undefined, ""]);
  const hues = elements.threads.children.map((tr) => tr.dataset.hue);
  assert.ok(hues.every((hue) => /^[0-7]$/.test(hue)));
  assert.equal(new Set(hues.slice(0, 3)).size, 1);
  assert.notEqual(hues[2], hues[3]); assert.notEqual(hues[3], hues[4]);
  assert.equal(requests.at(-1).options.headers["X-CG-CSRF"], "fixture-csrf");
  stream.snapshot(rows, { groupBy: "status", groupByVersion: 0, groupOrder: ["idle", "error", "waiting", "working"], groupOrderVersion: 1 });
  assert.equal(elements["group-by"].value, "channel", "stale preference cannot undo a save");
  assert.deepEqual(titles().slice(0, 3), ["alpha new", "alpha old", "alpha run"]);
  elements.search.value = "beta"; elements.search.fire("input");
  assert.deepEqual(titles(), ["beta idle", "beta error"]);
  assert.deepEqual(groups(), ["Beta · 2", undefined]);
  elements.search.value = ""; elements.search.fire("input");
  elements.filters.fire("click", { target: elements.filters.children.find((b) => b.dataset.filter === "done") });
  assert.deepEqual(titles(), ["completed"]); assert.deepEqual(groups(), [undefined]);
  stream.snapshot(rows, { groupBy: "status", groupByVersion: 2 });
  assert.deepEqual(groups(), [undefined]);
  assert.equal(elements.threads.dataset.cards, undefined, "status grouping keeps the flat table");
  assert.equal(elements.threads.children[0].dataset.hue, undefined);
  assert.equal(elements.threads.children[0].dataset.groupEnd, undefined);
  stream.fire("access-ended"); assert.equal(elements["group-by"].disabled, true);
});

test("failed grouping save restores the view, serializes writes and safely labels hostile channel names", async () => {
  const save = deferred();
  const { elements, stream, requests } = browser((url) => url.endsWith("/group-by") ? save.promise : new Promise(() => {}));
  stream.snapshot([row()]);
  elements["group-by"].value = "status"; elements["group-by"].fire("change"); elements["group-by"].fire("change");
  assert.equal(elements["group-by"].disabled, true);
  assert.equal(requests.filter((r) => r.url.endsWith("/group-by")).length, 1);
  save.resolve(response({}, 500)); await flush();
  assert.equal(elements["group-by"].value, "channel"); assert.equal(elements["group-by"].disabled, false);
  assert.match(elements.notice.textContent, /grouping couldn’t be saved/);
  const name = '<img src=x onerror="alert(1)">';
  stream.snapshot([{ ...row(), channelName: name }], { groupBy: "channel", groupByVersion: 1 });
  assert.equal(elements.threads.children[0].dataset.group, name + " · 1");
  assert.equal(elements.threads.children[0].children.length, 8, "six cells, the heading link and Close all");
  const heading = elements.threads.children[0].children.at(-2);
  assert.equal(elements.threads.children[0].children.at(-1).attrs["aria-label"], "Close all threads in " + name, "a hostile name stays text in Close all's label");
  assert.equal(heading.className, "channel-link group-open");
  assert.equal(heading.children.length, 0, "a hostile name stays text in the heading link");
  assert.equal(heading.textContent, name);
});

test("pins move rows to a matching top table, survive status tabs, filter by search and clear on access loss", () => {
  const b = browser(() => new Promise(() => {})), e = b.elements;
  assert.equal(e["pinned-section"].hidden, true);
  const pinned = { ...row("done", "Saved task"), dismissed: false, pinned: true };
  const ordinary = { ...row("idle", "Regular task"), threadTs: "2.2" };
  b.stream.snapshot([pinned, ordinary], { groupBy: "status" });
  const tr = e["pinned-threads"].children[0];
  assert.equal(e["pinned-section"].hidden, false);
  assert.equal(e["pinned-count"].textContent, "1");
  assert.equal(e.threads.children.length, 1);
  assert.equal(tr.dataset.group, undefined);
  assert.equal(e.threads.children[0].dataset.group, "Idle · 1");
  const pin = tr.children[5].children[1].children[2];
  assert.equal(pin.textContent, "Unpin"); assert.equal(pin.attrs["aria-pressed"], "true");
  e.filters.fire("click", { target: e.filters.children.find((button) => button.dataset.filter === "working") });
  assert.equal(e["pinned-threads"].children[0], tr);
  assert.equal(e.table.hidden, true);
  e.search.value = "Regular"; e.search.fire("input");
  assert.equal(e["pinned-section"].hidden, true);
  e.search.value = ""; e.search.fire("input");
  b.stream.snapshot([{ ...pinned, status: "later" }, ordinary], { groupBy: "channel", groupByVersion: 1 });
  assert.equal(e["pinned-threads"].children.length, 1);
  b.stream.fire("access-ended");
  assert.equal(e["pinned-section"].hidden, true);
  assert.equal(e["pinned-threads"].children.length, 0);
  assert.equal(e.threads.children.length, 0);
  b.stream.snapshot([pinned]); assert.equal(e["pinned-threads"].children.length, 0);
});

test("pin and unpin serialize CSRF writes, reuse rows and preserve controls in the pinned table", async () => {
  let pinned = false;
  const save = deferred(); let changes = 0;
  const b = browser(async (url, options) => {
    if (url.endsWith("/pin")) {
      changes++; if (changes === 1) await save.promise;
      pinned = JSON.parse(options.body).pinned;
      return response({ ok: true });
    }
    if (url.endsWith("/threads")) return response({ rows: [{ ...row("idle"), pinned }] });
    return response({ ok: true });
  });
  await flush();
  const tr = b.elements.threads.children[0], pin = tr.children[5].children[1].children[2];
  b.elements.threads.fire("click", { target: pin });
  b.elements.threads.fire("click", { target: pin });
  assert.equal(changes, 1); assert.equal(pin.disabled, true);
  const request = b.requests.find((r) => r.url.endsWith("/pin"));
  assert.equal(request.options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(request.options.body), { channelId: "C1", threadTs: "1.1", pinned: true });
  save.resolve(); await flush();
  assert.equal(b.elements["pinned-threads"].children[0], tr);
  assert.equal(b.elements.threads.children.length, 0);
  const done = tr.children[5].children[1].children[0];
  b.elements["pinned-threads"].fire("click", { target: done }); await flush();
  assert.ok(b.requests.some((r) => r.url.endsWith("/completion")));
  // Done hid the row optimistically; this fixture's server keeps it open, so it returns as a fresh row.
  const reopened = b.elements["pinned-threads"].children[0], unpin = reopened.children[5].children[1].children[2];
  b.elements["pinned-threads"].fire("click", { target: unpin }); await flush();
  assert.equal(b.elements.threads.children[0], reopened, "unpin moves the same row back");
  assert.equal(b.elements["pinned-section"].hidden, true);
  assert.equal(unpin.attrs["aria-pressed"], "false");
  assert.deepEqual(JSON.parse(b.requests.filter((r) => r.url.endsWith("/pin")).at(-1).options.body), { channelId: "C1", threadTs: "1.1", pinned: false });
});

test("failed pin save leaves rows in place and access denial clears both tables", async () => {
  let status = 503;
  const b = browser(async (url) => url.endsWith("/pin") ? response({}, status) : response({ rows: [row("idle")] }));
  await flush();
  const pin = b.elements.threads.children[0].children[5].children[1].children[2];
  b.elements.threads.fire("click", { target: pin }); await flush();
  assert.equal(b.elements["pinned-section"].hidden, true);
  assert.equal(pin.disabled, false);
  assert.match(b.elements.notice.textContent, /couldn’t be saved/);
  status = 403;
  b.elements.threads.fire("click", { target: pin }); await flush();
  assert.equal(b.elements.threads.children.length, 0);
  assert.equal(b.elements["pinned-section"].hidden, true);
});

test("channel grouping groups multi-channel pins separately with filtered counts and stable row controls", () => {
  const b = browser(() => new Promise(() => {})), e = b.elements;
  const pinned = [
    { ...row("idle", "Beta pinned"), pinned: true, channelId: "C2", channelName: "Beta", threadTs: "2", lastMessageMs: 300 },
    { ...row("idle", "Alpha idle pinned"), pinned: true, channelId: "C1", channelName: "Alpha", threadTs: "3", lastMessageMs: 200 },
    { ...row("error", "Alpha error pinned"), pinned: true, channelId: "C1", channelName: "Alpha", threadTs: "4", lastMessageMs: 100 },
    { ...row("waiting", "Same name pinned"), pinned: true, channelId: "C3", channelName: "Alpha", threadTs: "5", lastMessageMs: 50 },
  ];
  const ordinary = { ...row("idle", "Alpha regular"), threadTs: "6", channelName: "Alpha" };
  const titles = () => e["pinned-threads"].children.map((tr) => tr.children[0].textContent);
  const groups = () => e["pinned-threads"].children.map((tr) => tr.dataset.group);
  b.stream.snapshot([...pinned, ordinary], { groupBy: "status" });
  const originalNodes = new Set(e["pinned-threads"].children);
  assert.deepEqual(titles(), ["Beta pinned", "Alpha idle pinned", "Alpha error pinned", "Same name pinned"]);
  assert.deepEqual(groups(), [undefined, undefined, undefined, undefined]);
  b.stream.snapshot([...pinned, ordinary], { groupBy: "channel", groupByVersion: 1 });
  assert.equal(e["pinned-threads"].dataset.groupBy, "channel");
  assert.deepEqual(titles(), ["Beta pinned", "Alpha error pinned", "Alpha idle pinned", "Same name pinned"], "the newer ordinary Alpha row does not lift the pinned Alpha card");
  assert.deepEqual(groups(), ["Beta · 1", "Alpha · 2", undefined, "Alpha · 1"]);
  assert.equal(e.threads.children[0].dataset.group, "Alpha · 1", "regular counts exclude pins");
  assert.ok(e["pinned-threads"].children.every((tr) => originalNodes.has(tr)), "grouping reuses existing row controls");
  e.search.value = "pinned"; e.search.fire("input");
  assert.deepEqual(groups(), ["Beta · 1", "Alpha · 2", undefined, "Alpha · 1"]);
  e.search.value = "Alpha"; e.search.fire("input");
  assert.deepEqual(groups(), ["Alpha · 2", undefined, "Alpha · 1"], "same-named channel ids stay distinct");
  e.search.value = "Beta"; e.search.fire("input");
  assert.deepEqual(groups(), ["Beta · 1"], "a single visible pinned channel retains its card heading");
  e.search.value = ""; e.search.fire("input");
  b.stream.snapshot([{ ...pinned[0], pinned: false }, ...pinned.slice(1), ordinary], { groupBy: "channel", groupByVersion: 1 });
  assert.deepEqual(groups(), ["Alpha · 2", undefined, "Alpha · 1"]);
  assert.equal(e["pinned-count"].textContent, "3");
  b.stream.snapshot(pinned, { groupBy: "status", groupByVersion: 2 });
  assert.deepEqual(titles(), ["Beta pinned", "Alpha idle pinned", "Alpha error pinned", "Same name pinned"]);
  assert.deepEqual(groups(), [undefined, undefined, undefined, undefined], "switching back removes pinned channel headings");
});

test("channel pins promote all open conversations once across status filters, retain empty channels and preserve explicit thread pins", () => {
  const b = browser(() => new Promise(() => {})), e = b.elements;
  const channel = { channelId: "C1", channelName: "Engineering" };
  const fixtures = [
    { ...row("idle", "Open task"), channelPinned: true },
    { ...row("later", "Later task"), threadTs: "2", channelPinned: true },
    { ...row("done", "Done task"), threadTs: "3", channelPinned: true },
    { ...row("done", "Saved task"), dismissed: false, threadTs: "4", channelPinned: true, pinned: true },
    { ...row("idle", "Regular task"), threadTs: "5", channelId: "C2", channelName: "Other" },
  ];
  b.stream.snapshot(fixtures, { pinnedChannels: [channel] });
  assert.equal(e["pinned-channels"].children[0].children[0].textContent, "Engineering");
  assert.equal(e["pinned-channels"].children[0].children[1].textContent, "3 visible");
  assert.equal(e["pinned-channels"].hidden, true, "populated channel uses its full card instead of a duplicate chip");
  assert.equal(e["pinned-threads"].dataset.cards, "");
  assert.equal(e["pinned-threads"].children[0].dataset.group, "Engineering · 3");
  assert.equal(e["pinned-threads"].children[2].dataset.groupEnd, "");
  assert.ok(e["pinned-threads"].children.every((tr) => tr.dataset.hue !== undefined));
  assert.deepEqual(e["pinned-threads"].children.map((tr) => tr.children[0].textContent), ["Saved task", "Open task", "Later task"]);
  assert.equal(e.threads.children.length, 1);
  const inherited = e["pinned-threads"].children[1];
  assert.equal(inherited.children[5].children[1].children[2].textContent, "Pin", "inherited placement preserves the individual Pin action");
  assert.equal(inherited.children[2].children[1].attrs["aria-label"], "Unpin channel: Engineering");
  e.filters.fire("click", { target: e.filters.children.find((button) => button.dataset.filter === "open") });
  assert.equal(e["pinned-threads"].children.length, 3, "All open includes Later inherited work plus the explicit Done pin");
  e.filters.fire("click", { target: e.filters.children.find((button) => button.dataset.filter === "done") });
  assert.equal(e["pinned-threads"].children.length, 0, "Completed combines pinned and ordinary Done rows");
  assert.equal(e.threads.children.length, 2, "Completed excludes pinned open work");
  assert.equal(e.threads.children[0].children[0].textContent, "Done task");
  e.search.value = "absent"; e.search.fire("input");
  assert.equal(e["pinned-section"].hidden, true);
  e.search.value = ""; e.search.fire("input");
  e.filters.fire("click", { target: e.filters.children.find((button) => button.dataset.filter === "active") });
  b.stream.snapshot([], { pinnedChannels: [channel] });
  assert.equal(e["pinned-section"].hidden, false);
  assert.equal(e["pinned-channels"].hidden, false, "empty pinned channels retain an accessible unpin control");
  assert.equal(e["pinned-channels"].children[0].children[1].textContent, "No visible conversations");
  assert.equal(e["pinned-channels"].children[0].children[2].textContent, "Unpin channel");
  b.stream.fire("access-ended");
  assert.equal(e["pinned-section"].hidden, true);
  assert.equal(e["pinned-channels"].children.length, 0);
});

test("individual pins lead inherited channel pins without splitting channel groups", () => {
  const b = browser(() => new Promise(() => {})), e = b.elements;
  const fixtures = [
    { ...row("error", "Alpha error"), threadTs: "2", channelPinned: true, channelName: "Alpha", lastMessageMs: 500 },
    { ...row("idle", "Alpha saved"), threadTs: "3", channelPinned: true, channelName: "Alpha", pinned: true, lastMessageMs: 100 },
    { ...row("idle", "Alpha recent"), threadTs: "4", channelPinned: true, channelName: "Alpha", lastMessageMs: 400 },
    { ...row("idle", "Beta saved"), threadTs: "5", channelId: "C2", channelName: "Beta", pinned: true, lastMessageMs: 200 },
  ];
  const titles = () => e["pinned-threads"].children.map((tr) => tr.children[0].textContent);
  b.stream.snapshot(fixtures, { groupBy: "channel" });
  assert.deepEqual(titles(), ["Alpha saved", "Alpha error", "Alpha recent", "Beta saved"]);
  assert.deepEqual(e["pinned-threads"].children.map((tr) => tr.dataset.group), ["Alpha · 3", undefined, undefined, "Beta · 1"]);
  const nodes = new Set(e["pinned-threads"].children);
  b.stream.snapshot(fixtures.map((r) => r.threadTs === "3" ? { ...r, pinned: false } : r), { groupBy: "channel" });
  assert.deepEqual(titles(), ["Alpha error", "Alpha recent", "Alpha saved", "Beta saved"], "unpin restores status and recency ordering within the channel");
  assert.ok(e["pinned-threads"].children.every((tr) => nodes.has(tr)), "reordering preserves controls");
  b.stream.snapshot(fixtures, { groupBy: "status", groupByVersion: 1 });
  assert.equal(e["pinned-threads"].dataset.cards, undefined);
  assert.deepEqual(titles(), ["Beta saved", "Alpha saved", "Alpha error", "Alpha recent"], "status view leads with explicit pins, newest first within each tier");
  e.search.value = "Alpha"; e.search.fire("input");
  assert.deepEqual(titles(), ["Alpha saved", "Alpha error", "Alpha recent"]);
});

test("pinning inside a pinned channel promotes the existing row and unpinning restores its position", async () => {
  let pinned = false;
  const fixtures = () => [
    { ...row("error", "Urgent task"), threadTs: "2", channelPinned: true },
    { ...row("idle", "Saved task"), channelPinned: true, pinned },
  ];
  const b = browser(async (url, options) => {
    if (url.endsWith("/pin")) { pinned = JSON.parse(options.body).pinned; return response({ ok: true }); }
    return response({ rows: fixtures(), groupBy: "channel" });
  });
  await flush();
  const e = b.elements, tr = e["pinned-threads"].children[1], pin = tr.children[5].children[1].children[2];
  e["pinned-threads"].fire("click", { target: pin }); await flush();
  assert.equal(e["pinned-threads"].children[0], tr);
  assert.equal(e["pinned-count"].textContent, "2");
  b.stream.snapshot(fixtures(), { groupBy: "channel" });
  assert.equal(e["pinned-threads"].children[0], tr, "live refresh preserves priority");
  e["pinned-threads"].fire("click", { target: pin }); await flush();
  assert.equal(e["pinned-threads"].children[1], tr);
  assert.equal(e["pinned-count"].textContent, "2");
});

test("channel pin controls save once with CSRF, retain row focus and report failed saves", async () => {
  const saving = deferred(); let pinned = false;
  const channel = { channelId: "C1", channelName: "Engineering" };
  const b = browser(async (url, options) => {
    if (url.endsWith("/channel-pin")) { const result = await saving.promise; pinned = true; return result; }
    return response({ rows: [{ ...row("idle"), channelPinned: pinned }], pinnedChannels: pinned ? [channel] : [] });
  });
  await flush();
  const tr = b.elements.threads.children[0], button = tr.children[2].children[1];
  b.elements.threads.fire("click", { target: button });
  b.elements.threads.fire("click", { target: button });
  assert.equal(b.requests.filter((req) => req.url.endsWith("/channel-pin")).length, 1);
  assert.equal(button.disabled, true);
  const request = b.requests.find((req) => req.url.endsWith("/channel-pin"));
  assert.deepEqual(JSON.parse(request.options.body), { channelId: "C1", pinned: true });
  assert.equal(request.options.headers["X-CG-CSRF"], "fixture-csrf");
  saving.resolve(response({ ok: true })); await flush();
  assert.equal(b.elements["pinned-threads"].children[0], tr);
  assert.equal(button.disabled, false);
  const failed = browser(async (url) => url.endsWith("/channel-pin") ? response({}, 503) : response({ rows: [row("idle")] }));
  await flush();
  failed.elements.threads.fire("click", { target: failed.elements.threads.children[0].children[2].children[1] }); await flush();
  assert.match(failed.elements.notice.textContent, /channel pin couldn’t be saved/);
  assert.equal(failed.elements["pinned-section"].hidden, true);
});


test("Activity renders personal conversation labels in channel groups and pinned cards", () => {
  const { elements, stream } = browser(() => new Promise(() => {}));
  const name = "Personal conversation with Alex Example";
  stream.snapshot([{ ...row("idle"), channelId: "D12345678", channelName: name }], {
    groupBy: "channel", groupByVersion: 1,
    pinnedChannels: [{ channelId: "D87654321", channelName: "Personal conversation" }],
  });
  assert.equal(elements.threads.children[0].dataset.group, name + " · 1");
  assert.match(elements.threads.textContent, /Personal conversation with Alex Example/);
  assert.match(elements["pinned-channels"].textContent, /Personal conversation/);
  assert.doesNotMatch(elements.threads.textContent + elements["pinned-channels"].textContent, /D12345678|D87654321|#Personal/);
});


const cellsByClass = (tr) => Object.fromEntries(tr.children.filter((cell) => cell.tag === "td").map((cell) => [cell.className, cell]));

test("Comment column shows the saved note, saves an edit once with CSRF and is searchable", async () => {
  const save = deferred();
  const { elements, stream, requests } = browser((url) => url.endsWith("/api/comment") ? save.promise : new Promise(() => {}));
  stream.snapshot([{ ...row(), comment: "Ask Ana about pricing" }, { ...row("idle", "Second"), threadTs: "2.2" }]);
  const [first, second] = elements.threads.children;
  assert.deepEqual(first.children.filter((cell) => cell.tag === "td").map((cell) => cell.className), ["thread-cell", "comment-cell", "channel-cell", "status-cell", "time-cell", "actions"]);
  const input = cellsByClass(first)["comment-cell"].children[0];
  assert.equal(input.value, "Ask Ana about pricing");
  assert.equal(input.attrs.maxlength, "500");
  assert.equal(input.attrs["aria-label"], "Comment on: Fixture thread");
  assert.equal(cellsByClass(second)["comment-cell"].children[0].value, "");
  elements.search.value = "pricing"; elements.search.fire("input");
  assert.equal(elements.threads.children.length, 1, "search matches comment text");
  elements.search.value = ""; elements.search.fire("input");
  input.value = "Ask Ana about pricing"; input.fire("change");
  assert.equal(requests.filter((r) => r.url.endsWith("/api/comment")).length, 0, "an unchanged comment saves nothing");
  input.value = "  Call Ana\ttomorrow "; input.fire("change"); input.fire("change");
  const posts = requests.filter((r) => r.url.endsWith("/api/comment"));
  assert.equal(posts.length, 1, "one save at a time");
  assert.equal(posts[0].options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(posts[0].options.body), { channelId: "C1", threadTs: "1.1", comment: "Call Ana tomorrow" });
  assert.equal(input.dataset.state, "saving");
  stream.snapshot([{ ...row(), comment: "Ask Ana about pricing" }]);
  assert.equal(input.value, "  Call Ana\ttomorrow ", "a live update never overwrites a comment being saved");
  save.resolve(response({ comment: "Call Ana tomorrow" })); await flush();
  assert.equal(input.value, "Call Ana tomorrow");
  assert.equal(input.dataset.state, undefined);
  input.value = "draft"; input.fire("keydown", { key: "Escape" });
  assert.equal(input.value, "Call Ana tomorrow", "Escape restores the saved comment");
  assert.equal(input.blurred, true);
});

test("a failed comment save keeps the typed text and an expired session ends access", async () => {
  let status = 500;
  const { elements, stream } = browser((url) => url.endsWith("/api/comment") ? Promise.resolve(response({}, status)) : new Promise(() => {}));
  stream.snapshot([row()]);
  const input = cellsByClass(elements.threads.children[0])["comment-cell"].children[0];
  input.value = "Keep me"; input.fire("change"); await flush();
  assert.equal(input.dataset.state, "error");
  assert.equal(input.value, "Keep me");
  assert.match(elements.notice.textContent, /comment couldn’t be saved/);
  stream.snapshot([row()]);
  assert.equal(input.value, "Keep me", "a failed comment is not replaced by the old value");
  status = 401; input.fire("change"); await flush();
  assert.equal(elements.threads.children.length, 0);
  assert.match(elements.notice.textContent, /access has ended/);
});

// QA UI-ACTIVITY-COMMENTS-01: an edit made while an earlier save is still in flight is sent after
// it, and the earlier save's reply never puts the older text back over it.
test("an edit made while a comment save is in flight is saved next and its text is kept", async () => {
  const saves = [];
  const { elements, stream, requests } = browser((url) => {
    if (!url.endsWith("/api/comment")) return new Promise(() => {});
    const save = deferred(); saves.push(save); return save.promise;
  });
  stream.snapshot([row()]);
  const input = cellsByClass(elements.threads.children[0])["comment-cell"].children[0];
  const posts = () => requests.filter((r) => r.url.endsWith("/api/comment")).map((r) => JSON.parse(r.options.body).comment);
  input.value = "edit A delayed"; input.fire("change");
  input.value = "edit B latest"; input.fire("change");
  assert.deepEqual(posts(), ["edit A delayed"], "still one save at a time");
  saves[0].resolve(response({ comment: "edit A delayed" })); await flush();
  assert.equal(input.value, "edit B latest", "the earlier save never restores its older text");
  assert.deepEqual(posts(), ["edit A delayed", "edit B latest"], "the newest edit is sent after the first save");
  assert.equal(input.dataset.state, "saving");
  stream.snapshot([{ ...row(), comment: "edit A delayed" }]);
  assert.equal(input.value, "edit B latest", "a live update cannot bring back the older comment");
  saves[1].resolve(response({ comment: "edit B latest" })); await flush();
  assert.equal(input.value, "edit B latest");
  assert.equal(input.dataset.state, undefined);
  assert.equal(posts().length, 2);

  // A → B → A while the first save is in flight leaves nothing more to send.
  input.value = "edit C"; input.fire("change");
  input.value = "edit D"; input.fire("change");
  input.value = "edit C"; input.fire("change");
  saves[2].resolve(response({ comment: "edit C" })); await flush();
  assert.deepEqual(posts().slice(2), ["edit C"]);
  assert.equal(input.value, "edit C");
  assert.equal(input.dataset.state, undefined);

  // A failed save still shows its error, and an edit waiting behind it is then sent.
  input.value = "edit E"; input.fire("change");
  input.value = "edit F"; input.fire("change");
  saves[3].resolve(response({}, 500)); await flush();
  assert.deepEqual(posts().slice(3), ["edit E", "edit F"]);
  assert.equal(input.value, "edit F");
  assert.equal(input.dataset.state, "saving");
  saves[4].resolve(response({}, 500)); await flush();
  assert.equal(input.dataset.state, "error");
  assert.equal(input.value, "edit F");
  assert.match(elements.notice.textContent, /comment couldn’t be saved/);
});

test("queued edit, then row hidden → latest edit still saved and shown when the row returns", async () => {
  const saves = [];
  const { elements, stream, requests } = browser((url) => {
    if (!url.endsWith("/api/comment")) return new Promise(() => {});
    const save = deferred(); saves.push(save); return save.promise;
  });
  stream.snapshot([{ ...row(), comment: "saved X" }]);
  const field = () => elements.threads.children[0] && cellsByClass(elements.threads.children[0])["comment-cell"].children[0];
  const posts = () => requests.filter((r) => r.url.endsWith("/api/comment")).map((r) => JSON.parse(r.options.body).comment);
  const hide = () => { elements.search.value = "no such conversation"; elements.search.fire("input"); assert.equal(elements.threads.children.length, 0); };
  const show = () => { elements.search.value = ""; elements.search.fire("input"); assert.equal(elements.threads.children.length, 1); };
  field().value = "edit A"; field().fire("change");
  field().value = "edit B"; field().fire("change");
  hide();
  saves[0].resolve(response({ comment: "edit A" })); await flush();
  assert.deepEqual(posts(), ["edit A", "edit B"], "the newest edit is sent even though its row left the view");
  show();
  assert.equal(field().value, "edit B", "a rebuilt row shows the edit being saved, not an empty or older text");
  assert.equal(field().dataset.state, "saving");
  saves[1].resolve(response({ comment: "edit B" })); await flush();
  assert.equal(field().value, "edit B");
  assert.equal(field().dataset.state, undefined);

  // A save that fails while its row is out of view still shows the typed text and error on return.
  field().value = "edit C"; field().fire("change");
  hide();
  saves[2].resolve(response({}, 500)); await flush();
  show();
  assert.equal(field().value, "edit C");
  assert.equal(field().dataset.state, "error");
  assert.match(elements.notice.textContent, /comment couldn’t be saved/);

  // Editing back to the saved text while a save fails clears the error and its notice.
  field().value = "edit D"; field().fire("change");
  field().value = "edit B"; field().fire("change");
  saves[3].resolve(response({}, 500)); await flush();
  assert.deepEqual(posts().slice(2), ["edit C", "edit D"]);
  assert.equal(field().value, "edit B");
  assert.equal(field().dataset.state, undefined);
  assert.doesNotMatch(elements.notice.textContent, /comment couldn’t be saved/);
});

test("a comment that failed to save keeps its red border while the row is hovered", () => {
  const css = activityPage({ sessionId: "session", csrf: "x" }).html;
  const hover = css.indexOf("tbody tr:hover .comment-input,");
  const rule = /([^{}]*\.comment-input\[data-state=error\][^{}]*)\{border-color:var\(--danger\)\}/.exec(css);
  assert.ok(hover >= 0 && rule);
  assert.ok(rule[1].split(",").includes("tbody tr:hover .comment-input[data-state=error]"), "the error border outranks the hover border");
  assert.ok(rule.index > hover);
});

test("saved column order reorders every row, and the Columns dialog saves a staged order once", async () => {
  const save = deferred();
  const { elements, stream, requests } = browser((url) => url.endsWith("/api/columns") ? save.promise : new Promise(() => {}));
  const order = ["status", "conversation", "actions", "last", "comment", "channel"];
  stream.snapshot([row()], { columns: { order, widths: { conversation: 300, actions: 999, comment: 10 } }, columnsVersion: 3 });
  const classes = () => elements.threads.children[0].children.filter((cell) => cell.tag === "td").map((cell) => cell.className);
  assert.deepEqual(classes(), ["status-cell", "thread-cell", "actions", "time-cell", "comment-cell", "channel-cell"]);
  stream.snapshot([{ ...row("idle", "Other"), threadTs: "2.2" }, row()], { columns: { order: ["conversation"], widths: {} }, columnsVersion: 4 });
  assert.deepEqual(elements.threads.children.map((tr) => tr.children[0].className), ["status-cell", "status-cell"], "a malformed layout is ignored");
  stream.snapshot([row()], { columns: { order: [...order].reverse(), widths: {} }, columnsVersion: 2 });
  assert.deepEqual(classes()[0], "status-cell", "an older layout version is ignored");
  elements["columns-button"].fire("click");
  assert.equal(elements["columns-dialog"].open, true);
  const labels = () => elements["columns-list"].children.map((li) => li.children[0].textContent);
  assert.deepEqual(labels(), ["Status", "Conversation", "Actions", "Last", "Comment", "Channel"]);
  const move = (label, direction) => elements["columns-list"].children.find((li) => li.children[0].textContent === label).children[1].children[direction < 0 ? 0 : 1];
  elements["columns-list"].fire("click", { target: move("Comment", -1) });
  elements["columns-list"].fire("click", { target: move("Comment", -1) });
  assert.deepEqual(labels(), ["Status", "Conversation", "Comment", "Actions", "Last", "Channel"]);
  assert.deepEqual(classes()[2], "actions", "nothing changes before Save");
  const staged = ["status", "conversation", "comment", "actions", "last", "channel"];
  elements["columns-save"].fire("click"); elements["columns-save"].fire("click");
  const posts = requests.filter((r) => r.url.endsWith("/api/columns"));
  assert.equal(posts.length, 1, "one save while saving");
  assert.equal(posts[0].options.headers["X-CG-CSRF"], "fixture-csrf");
  assert.deepEqual(JSON.parse(posts[0].options.body), { device: "desktop", order: staged, widths: { conversation: 300, actions: 999 }, hidden: [] }, "invalid stored widths are dropped, valid ones kept");
  assert.equal(elements["columns-save"].textContent, "Saving…");
  stream.snapshot([row()], { columns: { order: [...order], widths: {} }, columnsVersion: 9 });
  assert.deepEqual(classes()[2], "comment-cell", "a live snapshot cannot undo a layout being saved");
  save.resolve(response({ columns: { order: staged, widths: { conversation: 300 } }, columnsVersion: 10 })); await flush();
  assert.equal(elements["columns-dialog"].open, false);
  assert.deepEqual(classes(), ["status-cell", "thread-cell", "comment-cell", "actions", "time-cell", "channel-cell"]);
  stream.snapshot([row()], { columns: { order: [...order], widths: {} }, columnsVersion: 9 });
  assert.deepEqual(classes()[2], "comment-cell", "older versions stay ignored after the save");
});

test("a touch screen keeps its own column layout, hides columns and saves them for touch only", async () => {
  const save = deferred();
  const { elements, stream, requests } = browser((url) => url.endsWith("/api/columns") ? save.promise : new Promise(() => {}), "fixture-csrf", false, { touch: true, responsive: true });
  const desktop = { order: ["status", "conversation", "comment", "channel", "last", "actions"], widths: {}, hidden: [] };
  const classes = () => elements.threads.children[0].children.filter((cell) => cell.tag === "td").map((cell) => cell.className);
  const hidden = () => elements.threads.children[0].children.filter((cell) => cell.tag === "td").filter((cell) => cell.hidden).map((cell) => cell.className);
  stream.snapshot([row()], { columns: desktop, columnsVersion: 5, columnsTouch: null, columnsTouchVersion: 0 });
  assert.equal(classes()[0], "status-cell", "without its own layout a touch screen starts from the computer layout");
  const touch = { order: ["conversation", "status", "last", "actions", "comment", "channel"], widths: {}, hidden: ["comment"] };
  stream.snapshot([row()], { columns: desktop, columnsVersion: 5, columnsTouch: touch, columnsTouchVersion: 1 });
  assert.deepEqual(classes(), ["thread-cell", "status-cell", "time-cell", "actions", "comment-cell", "channel-cell"], "its own layout wins over a newer computer layout");
  assert.deepEqual(hidden(), ["comment-cell"]);
  stream.snapshot([row()], { columns: desktop, columnsVersion: 6, columnsTouch: null, columnsTouchVersion: 0 });
  assert.equal(classes()[0], "thread-cell", "a snapshot without the touch layout never brings the computer one back");
  assert.match(elements["columns-device"].textContent, /phones and tablets/);
  elements["columns-quick"].fire("click");
  assert.equal(elements["columns-dialog"].open, true, "the toolbar button opens the Columns dialog");
  const item = (label) => elements["columns-list"].children.find((li) => li.children[0].textContent === label);
  assert.equal(item("Conversation").children.length, 2, "the conversation cannot be hidden");
  assert.equal(item("Actions").children.length, 2, "the actions cannot be hidden");
  assert.equal(item("Comment").children[2].textContent, "Hidden");
  elements["columns-list"].fire("click", { target: item("Channel").children[2] });
  assert.equal(item("Channel").children[2].attrs["aria-pressed"], "false");
  assert.deepEqual(hidden(), ["comment-cell"], "nothing changes before Save");
  elements["columns-save"].fire("click");
  const posts = requests.filter((r) => r.url.endsWith("/api/columns"));
  assert.deepEqual(JSON.parse(posts[0].options.body), { device: "touch", order: touch.order, widths: {}, hidden: ["comment", "channel"] });
  save.resolve(response({ device: "touch", columns: { ...touch, hidden: ["comment", "channel"] }, columnsVersion: 2 })); await flush();
  assert.deepEqual(hidden(), ["comment-cell", "channel-cell"]);
});

test("narrow screens pick the status from a menu and unfold a row's extra actions", () => {
  const { elements, stream } = browser(() => new Promise(() => {}), "fixture-csrf", false, { responsive: true });
  stream.snapshot([row("working", "Running"), { ...row("waiting", "Blocked"), threadTs: "2.2" }]);
  const select = elements["filter-select"];
  assert.equal(select.value, "active");
  assert.equal(select.options.find((option) => option.value === "waiting").textContent, "Waiting · 1");
  select.value = "waiting"; select.fire("change", { target: select });
  assert.deepEqual(elements.threads.children.map((tr) => tr.children[0].children[0].textContent), ["Blocked"]);
  assert.equal(elements.filters.children.find((button) => button.dataset.filter === "waiting").attrs["aria-pressed"], "true", "the tabs follow the menu");
  const tr = elements.threads.children[0], more = tr.children.find((cell) => cell.className === "actions").children[2];
  assert.equal(more.textContent, "More actions");
  more.fire("click");
  assert.equal(more.attrs["aria-expanded"], "true"); assert.equal(tr.dataset.more, ""); assert.equal(more.textContent, "Fewer actions");
  more.fire("click");
  assert.equal(Object.hasOwn(tr.dataset, "more"), false);
});

test("a failed Columns save restores the previous layout and Reset stages the defaults", async () => {
  const { elements, stream } = browser((url) => url.endsWith("/api/columns") ? Promise.resolve(response({}, 500)) : new Promise(() => {}));
  stream.snapshot([row()], { columns: { order: ["channel", "conversation", "comment", "status", "last", "actions"], widths: {} }, columnsVersion: 1 });
  const classes = () => elements.threads.children[0].children.filter((cell) => cell.tag === "td").map((cell) => cell.className);
  elements["columns-button"].fire("click");
  elements["columns-reset"].fire("click");
  assert.deepEqual(elements["columns-list"].children.map((li) => li.children[0].textContent), ["Conversation", "Comment", "Channel", "Status", "Last", "Actions"]);
  elements["columns-save"].fire("click"); await flush(); await flush();
  assert.equal(elements["columns-dialog"].open, true);
  assert.match(elements["columns-error"].textContent, /couldn’t be saved/);
  assert.equal(classes()[0], "channel-cell", "the previous layout comes back");
});


test("channel cards follow newest activity across live updates, filters and pinned sections", () => {
  const { elements: e, stream } = browser(() => new Promise(() => {}));
  const a = { ...row("error", "Alpha old"), channelName: "Alpha", lastMessageMs: 100 };
  const aNew = { ...a, status: "idle", title: "Alpha newest", threadTs: "2", lastMessageMs: 400 };
  const b = { ...a, channelId: "C2", channelName: "Beta", title: "Beta", lastMessageMs: 300 };
  const titles = (id = "threads") => e[id].children.map((tr) => tr.children[0].textContent);
  stream.snapshot([b, a, aNew], { groupBy: "channel" });
  assert.deepEqual(titles(), ["Alpha old", "Alpha newest", "Beta"], "newest member ranks the card regardless of status priority");
  const betaNode = e.threads.children[2];
  stream.snapshot([{ ...b, lastMessageMs: 500 }, a, aNew]);
  assert.deepEqual(titles(), ["Beta", "Alpha old", "Alpha newest"], "live activity moves the whole channel first");
  assert.equal(e.threads.children[0], betaNode, "moving a card preserves row controls");
  stream.snapshot([b, a, aNew]);
  e.filters.fire("click", { target: e.filters.children.find((button) => button.dataset.filter === "error") });
  assert.deepEqual(titles(), ["Beta", "Alpha old"], "filtered cards rank by visible activity");
  e.filters.fire("click", { target: e.filters.children.find((button) => button.dataset.filter === "active") });
  stream.snapshot([a, aNew, b].map((item) => ({ ...item, pinned: true })));
  assert.deepEqual(titles("pinned-threads"), ["Alpha old", "Alpha newest", "Beta"]);
  stream.snapshot([a, aNew, { ...b, lastMessageMs: 500 }].map((item) => ({ ...item, pinned: true })));
  assert.deepEqual(titles("pinned-threads"), ["Beta", "Alpha old", "Alpha newest"]);
  stream.snapshot([a, aNew, { ...b, lastMessageMs: 500 }], { groupBy: "status", groupByVersion: 1 });
  assert.deepEqual(titles(), ["Beta", "Alpha old", "Alpha newest"], "status grouping retains its existing status priority");
});

test("pinned and ordinary channel cards rank by their own section's visible activity only", () => {
  const { elements: e, stream } = browser(() => new Promise(() => {}));
  const aardPinned = { ...row("idle", "Aardvark pinned"), channelId: "C_AARD", channelName: "aardvark", threadTs: "1", pinned: true, lastMessageMs: 500 };
  const betaPinned = { ...row("idle", "Beta pinned"), channelId: "C_BETA", channelName: "beta", threadTs: "2", pinned: true, lastMessageMs: 200 };
  const betaOrdinary = { ...row("idle", "Beta ordinary newer"), channelId: "C_BETA", channelName: "beta", threadTs: "3", lastMessageMs: 900 };
  const alphaOrdinary = { ...row("idle", "Alpha ordinary"), channelId: "C_ALPHA", channelName: "alpha", threadTs: "4", lastMessageMs: 400 };
  const aardOrdinary = { ...row("idle", "Aardvark ordinary"), channelId: "C_AARD", channelName: "aardvark", threadTs: "5", lastMessageMs: 100 };
  const titles = (id) => e[id].children.map((tr) => tr.children[0].textContent);
  stream.snapshot([betaPinned, aardPinned, alphaOrdinary, aardOrdinary], { groupBy: "channel" });
  assert.deepEqual(titles("pinned-threads"), ["Aardvark pinned", "Beta pinned"]);
  assert.deepEqual(titles("threads"), ["Alpha ordinary", "Aardvark ordinary"], "a newer pinned aardvark row does not lift its ordinary card");
  stream.snapshot([betaPinned, aardPinned, betaOrdinary, alphaOrdinary, aardOrdinary]);
  assert.deepEqual(titles("pinned-threads"), ["Aardvark pinned", "Beta pinned"], "a newer ordinary beta row does not reorder pinned cards");
  assert.deepEqual(titles("threads"), ["Beta ordinary newer", "Alpha ordinary", "Aardvark ordinary"]);
  stream.snapshot([{ ...betaPinned, lastMessageMs: 600 }, aardPinned, betaOrdinary, alphaOrdinary, aardOrdinary]);
  assert.deepEqual(titles("pinned-threads"), ["Beta pinned", "Aardvark pinned"], "pinned activity itself still reorders pinned cards");
});

test("another person's Done remains in Active and pinned; my Done only appears under Completed", async () => {
  const { elements, stream } = browser(() => new Promise(() => {}));
  const shared = { ...row("done", "Completed by someone else"), dismissed: false, channelPinned: true };
  const mine = { ...row("done", "Completed by me"), threadTs: "2.2", dismissed: true, pinned: true };
  stream.snapshot([shared, mine]);
  assert.equal(elements["pinned-threads"].children.length, 1);
  assert.match(elements["pinned-threads"].children[0].textContent, /Completed by someone else/);
  assert.equal(elements.threads.children.length, 0, "my completion cannot be promoted by an explicit pin");
  assert.equal(elements.filters.children.find((b) => b.dataset.filter === "active").children[0].textContent, "1");
  elements.filters.fire("click", { target: elements.filters.children.find((b) => b.dataset.filter === "done") });
  assert.equal(elements.threads.children.length, 2);
  assert.equal(elements["pinned-threads"].children.length, 0);
  const mineRow = elements.threads.children.find((tr) => tr.textContent.includes("Completed by me"));
  assert.equal(mineRow.children[5].children[1].children[0].textContent, "Reopen");
});

test("acknowledging an already shared-Done row sends Done true and dismisses only my Active row", async () => {
  const shared = { ...row("done", "Shared completion"), dismissed: false };
  const { elements, stream, requests } = browser(async (url) => url.endsWith("/api/completion")
    ? response({ ok: true }) : response({ rows: [{ ...shared, dismissed: true }] }));
  stream.snapshot([shared]);
  const button = elements.threads.children[0].children[5].children[1].children[0];
  assert.equal(button.textContent, "Done");
  elements.threads.fire("click", { target: button });
  await flush(); await flush();
  const save = requests.find((r) => r.url.endsWith("/api/completion"));
  assert.equal(JSON.parse(save.options.body).done, true, "acknowledgement must not reopen shared completion");
  assert.equal(elements.threads.children.length, 0);
});

test('combined Activity labels native platform links and keeps opaque thread addresses', async () => {
  const b = browser();
  for (const [platform, channelId, threadTs, label] of [
    ['googlechat', 'gchat:spaces/ABC', 'spaces/ABC/threads/ROOT', 'Google Chat'],
    ['msteams', 'teams:19:ABC@thread.tacv2', '1720000000000', 'Microsoft Teams'],
  ]) {
    const url = '/activity/session/open/' + encodeURIComponent(channelId) + '/' + encodeURIComponent(threadTs);
    // The row as the server sends it: with its chat system's facts (feedPlatformFacts).
    b.stream.fire('threads', { data: JSON.stringify({ rows: [{ ...row('idle', 'Native work', url), platform, channelId, threadTs, platformLabel: label, canOpenInBrowser: false }] }) });
    const open = b.elements.threads.children[0].querySelectorAll('a').find(a => String(a.className).includes('open-link'));
    assert.equal(open.textContent, 'Open in ' + label);
    assert.match(open.href, /\/activity\/session\/open\//);
    assert.equal(open.target, '_blank');
    assert.equal(open.dataset.app, '');
  }
});
