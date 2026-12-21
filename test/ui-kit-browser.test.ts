// The dashboard kit (ui/kit) in a real Chromium, under the Activity shell's exact policy, for a
// Slack person with a linked Teams account, a Teams-only and a Google-Chat-only person each signed
// in through the real link exchange. The kit ships no page, so a test-only harness page in the
// fixture's in-memory overlay (never in public/ui) imports every kit module and hands them to
// the test.
// Needs a browser: CG_BROWSER_MODULE=<playwright index.mjs>.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { activityApp, cspCollector, launchBrowser, overlaySource } = await import("./ui-browser-fixture.ts");
const { UI_API_VERSION } = await import("../src/web/ui-contract.ts");

type Owner = "slack" | "teams" | "gchat";
const OWNERS: Owner[] = ["slack", "teams", "gchat"];
// What the kit's platform copy says for "starts a voice clip by itself" from each owner's declared
// chat-system facts (the Slack owner also has a linked Teams account).
const VOICE_AUTO_START_COPY: Record<Owner, string> = { slack: "Slack and Microsoft Teams", teams: "Microsoft Teams", gchat: "Google Chat" };

const LAB_JS = `import * as dom from "../../kit/dom.js";
import * as patch from "../../kit/patch.js";
import * as store from "../../kit/store.js";
import * as page from "../../kit/page.js";
import * as actions from "../../kit/actions.js";
import * as api from "../../kit/api.js";
import * as release from "../../kit/release.js";
import * as modules from "../../kit/modules.js";
import * as styles from "../../kit/styles.js";
import * as boot from "../../kit/boot.js";
import * as format from "../../kit/format.js";
import * as platformCopy from "../../kit/platform-copy.js";
const surface = page.activitySurface();
globalThis.__kit = { dom, patch, store, page, actions, api, release, modules, styles, boot, format, platformCopy, surface };
document.documentElement.dataset.ready = surface.release.ui;
`;
const FILES = {
  "activity/pages/kit-lab.js": LAB_JS,
  "activity/kit-lab.css": "#cg-app{min-height:10px}\n",
  "activity/kit-extra.css": "#cg-app{outline:2px solid rgb(9, 8, 7)}\n",
  "activity/kit-lazy.js": "export const answer = 42;\n",
  "activity/kit-broken.js": "throw new Error(\"broken on purpose\");\n",
};
const LAB_PAGE = { view: "kit-lab", label: "Kit lab", order: 46, paths: ["kit-lab"], entry: "activity/pages/kit-lab.js", styles: ["kit/kit.css", "activity/kit-lab.css"] };
const labOverlay = (extra: { epoch?: number; css?: string } = {}) => ({
  files: { ...FILES, ...(extra.css ? { "activity/kit-lab.css": extra.css } : {}) },
  activity: [LAB_PAGE],
  ...(extra.epoch !== undefined ? { epoch: extra.epoch } : {}),
});

async function signedIn(browser: any, f: Awaited<ReturnType<typeof activityApp>>, owner: Owner) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error: Error) => errors.push(error.message));
  const csp = await cspCollector(page);
  await page.goto(await f.link(owner));
  await page.waitForURL(/\/activity\/[A-Za-z0-9_-]{16}$/);
  const home = page.url();
  await page.goto(`${home}/kit-lab`);
  return { context, page, errors, csp, home };
}
const ready = (page: any, rev: string) => page.waitForFunction((expected: string) => globalThis.document.documentElement.dataset.ready === expected, rev);

test("the kit builds safe DOM, patches in place, delegates actions, polls only while visible and names its release, for every owner", { skip: !process.env.CG_BROWSER_MODULE, timeout: 180_000 }, async (t) => {
  const f = await activityApp(t, { source: overlaySource(labOverlay()) });
  const rev = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  for (const owner of OWNERS) {
    const { context, page, errors, csp } = await signedIn(browser, f, owner);
    await ready(page, rev);
    const requests: { url: string; method: string; headers: Record<string, string> }[] = [];
    page.on("request", (request: any) => requests.push({ url: request.url(), method: request.method(), headers: request.headers() }));
    let settled = 0; // requests that finished or failed, for the polling checks below
    page.on("requestfinished", () => { settled++; });
    page.on("requestfailed", () => { settled++; });

    // h() and svg(): text stays text; refused elements, attributes and URLs throw; target forces noopener.
    const dom = await page.evaluate(() => {
      const { h, svg } = (globalThis as any).__kit.dom;
      const throws = (run: () => unknown) => { try { run(); return false; } catch (error) { return error instanceof TypeError; } };
      const markup = "<img src=x onerror=\"globalThis.__ran=1\"><b>bold</b>";
      const p = h("p", null, markup, 7, null, false, ["!"]);
      const refusedTags = ["script", "iframe", "use", "foreignObject", "animate", "set", "link", "style", "base", "meta", "object", "embed", "template", "image"];
      const refusedAttributes = ["onclick", "onload", "OnMouseOver", "style", "action", "formaction", "srcdoc", "srcset", "xlink:href", "attributeName", "ping", "is", "method"];
      const badUrls = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,x", "//example.invalid/x", "/\\example.invalid", "http://example.invalid/", "vbscript:x"];
      const goodUrls = ["/activity/x", "settings", "./a", "../b", "?q=1", "#top", "https://example.invalid/path", ""];
      const blank = h("a", { attrs: { href: "https://example.invalid/", target: "_blank", rel: "external" } }, "out");
      const circle = svg("svg", { attrs: { viewBox: "0 0 10 10" } }, svg("circle", { attrs: { cx: 5, cy: 5, r: 4 } }));
      const vars = h("div", { vars: { "--cg-width": "40px" }, class: { on: true, off: false }, dataset: { rowId: "r1" }, aria: { expanded: false } });
      return {
        text: p.textContent, children: p.children.length, ran: (globalThis as any).__ran ?? null,
        tags: refusedTags.filter((tag) => !throws(() => h(tag)) || !throws(() => svg(tag))),
        attributes: refusedAttributes.filter((name) => !throws(() => h("div", { attrs: { [name]: "x" } })) || !throws(() => svg("g", { attrs: { [name]: "x" } }))),
        badUrls: badUrls.filter((url) => !throws(() => h("a", { attrs: { href: url } })) || !throws(() => h("img", { attrs: { src: url } }))),
        goodUrls: goodUrls.filter((url) => throws(() => h("a", { attrs: { href: url } }))),
        rel: blank.getAttribute("rel"),
        svg: circle.namespaceURI === "http://www.w3.org/2000/svg" && circle.firstChild.namespaceURI === "http://www.w3.org/2000/svg",
        vars: [vars.style.getPropertyValue("--cg-width"), vars.className, vars.dataset.rowId, vars.getAttribute("aria-expanded"), vars.getAttribute("style") !== null],
        unknownProp: throws(() => h("div", { onclick: () => 1 } as any)),
        classAttr: throws(() => h("div", { attrs: { class: "x" } })),
      };
    });
    assert.equal(dom.text, "<img src=x onerror=\"globalThis.__ran=1\"><b>bold</b>7!", `${owner}: markup is text`);
    assert.equal(dom.children, 0);
    assert.equal(dom.ran, null);
    assert.deepEqual(dom.tags, [], `${owner}: every refused element throws`);
    assert.deepEqual(dom.attributes, [], `${owner}: every refused attribute throws`);
    assert.deepEqual(dom.badUrls, [], `${owner}: every unsafe URL throws`);
    assert.deepEqual(dom.goodUrls, [], `${owner}: relative, same-origin and https URLs are accepted`);
    assert.equal(dom.rel, "external noopener noreferrer");
    assert.equal(dom.svg, true);
    assert.deepEqual(dom.vars, ["40px", "on", "r1", "false", true]);
    assert.equal(dom.unknownProp, true);
    assert.equal(dom.classAttr, true);

    // A form's named controls shadow its properties: in a form holding a field named "style" (the
    // voice preferences form), `form.style` is that field. Building and re-rendering such a form
    // with vars reads and writes the form's own declaration, and the re-render keeps the form.
    const shadowed = await page.evaluate(() => {
      const kit = (globalThis as any).__kit;
      const { h } = kit.dom;
      const root = h("div");
      const view = (width: string, chosen: string) => h("form", { vars: { "--cg-width": width }, dataset: { form: "voice" } },
        h("select", { attrs: { name: "style" } }, ...["brief", "conversational"].map((value) => h("option", { attrs: { value, selected: value === chosen } }, value))),
        h("input", { attrs: { name: "length", value: chosen } }));
      kit.patch.patch(root, view("1px", "brief"));
      const form = root.firstElementChild as HTMLFormElement;
      const ownStyle = (element: Element) => Object.getOwnPropertyDescriptor(globalThis.HTMLElement.prototype, "style")!.get!.call(element) as CSSStyleDeclaration;
      const first = ownStyle(form).getPropertyValue("--cg-width");
      let error = "";
      try { kit.patch.patch(root, view("2px", "conversational")); } catch (thrown) { error = String(thrown); }
      return { error, first, second: ownStyle(form).getPropertyValue("--cg-width"), same: root.firstElementChild === form,
        shadowed: (form as any).style instanceof globalThis.HTMLSelectElement, chosen: (form.elements.namedItem("style") as HTMLSelectElement).value };
    });
    assert.deepEqual(shadowed, { error: "", first: "1px", second: "2px", same: true, shadowed: true, chosen: "conversational" }, `${owner}: a form with a field named "style" re-renders`);

    // patch keeps focus and the caret through re-renders, for a field the page controls and one it does not.
    await page.evaluate(() => {
      const kit = (globalThis as any).__kit;
      const { h } = kit.dom;
      const app = globalThis.document.getElementById("cg-app")!;
      const host = h("div", { attrs: { id: "lab" } });
      app.append(host);
      (globalThis as any).__mounted = kit.page.mountPage(host, kit.page.definePage({
        id: "lab", data: {}, initial: { count: 0, text: "hello world", clicks: 0, checked: false, submitted: null as any, slow: 0 },
        view: (ctx: any) => h("div", null,
          h("output", { attrs: { id: "count" } }, String(ctx.state.count)),
          h("input", { attrs: { id: "free", type: "text" } }),
          h("input", { attrs: { id: "controlled", type: "text", value: ctx.state.text }, dataset: { action: "type" } }),
          h("button", { attrs: { id: "click", type: "button" }, dataset: { action: "click", extra: "e1" } }, "Click ", h("span", null, String(ctx.state.clicks))),
          h("button", { attrs: { id: "slow", type: "button" }, dataset: { action: "slow" } }, "Slow"),
          h("output", { attrs: { id: "slow-count" } }, String(ctx.state.slow)),
          h("input", { attrs: { id: "check", type: "checkbox", checked: ctx.state.checked }, dataset: { action: "check" } }),
          h("form", { attrs: { id: "form" }, dataset: { action: "save" } },
            h("input", { attrs: { name: "title", value: "Weekly report" } }),
            h("input", { attrs: { name: "tag", value: "a" } }), h("input", { attrs: { name: "tag", value: "b" } }),
            h("button", { attrs: { id: "submit", type: "submit" } }, "Save")),
          h("output", { attrs: { id: "submitted" } }, ctx.state.submitted ? JSON.stringify(ctx.state.submitted) : ""),
          h("details", { attrs: { id: "details" } }, h("summary", null, "More"), h("p", null, "Body"))),
        actions: {
          type: (ctx: any, action: any) => ctx.set({ text: action.value }),
          click: (ctx: any, action: any) => ctx.set((state: any) => ({ clicks: state.clicks + 1, lastData: action.data.extra })),
          check: (ctx: any, action: any) => ctx.set({ checked: action.checked }),
          save: (ctx: any, action: any) => ctx.set({ submitted: action.values }),
          slow: (ctx: any) => new Promise((resolve) => { (globalThis as any).__finishSlow = () => { ctx.set((state: any) => ({ slow: state.slow + 1 })); resolve(undefined); }; }),
        },
      }), kit.surface);
    });
    await page.locator("#free").click();
    await page.keyboard.type("abcdef");
    await page.evaluate(() => { const field = globalThis.document.getElementById("free") as HTMLInputElement; field.setSelectionRange(2, 4); });
    const free = await page.evaluate(async () => {
      const kit = (globalThis as any).__kit, mounted = (globalThis as any).__mounted;
      const field = globalThis.document.getElementById("free") as HTMLInputElement;
      for (let i = 1; i <= 5; i++) { mounted.ctx.set({ count: i }); await new Promise((resolve) => setTimeout(resolve, 0)); }
      return { same: globalThis.document.getElementById("free") === field, focused: globalThis.document.activeElement === field, value: field.value,
        selection: [field.selectionStart, field.selectionEnd], count: globalThis.document.getElementById("count")!.textContent, kit: typeof kit.patch.patch };
    });
    assert.deepEqual(free, { same: true, focused: true, value: "abcdef", selection: [2, 4], count: "5", kit: "function" }, `${owner}: an uncontrolled field keeps focus, value and selection`);
    // The controlled field: every keystroke re-renders it with the new value; the caret stays where the person types.
    await page.locator("#controlled").click();
    await page.evaluate(() => { (globalThis.document.getElementById("controlled") as HTMLInputElement).setSelectionRange(5, 5); });
    await page.keyboard.type("XY");
    await page.waitForFunction(() => (globalThis as any).__mounted.ctx.state.text === "helloXY world");
    const controlled = await page.evaluate(() => {
      const field = globalThis.document.getElementById("controlled") as HTMLInputElement;
      return { value: field.value, attr: field.getAttribute("value"), caret: [field.selectionStart, field.selectionEnd], focused: globalThis.document.activeElement === field };
    });
    assert.deepEqual(controlled, { value: "helloXY world", attr: "helloXY world", caret: [7, 7], focused: true }, `${owner}: a controlled field keeps the caret`);

    // data-action delegation: click (with data), change, submit (prevented, values), busy state; an open <details> survives.
    await page.locator("#details summary").click();
    await page.locator("#click").click();
    await page.locator("#click span").click();
    await page.locator("#check").check();
    await page.locator("#submit").click();
    await page.waitForFunction(() => globalThis.document.getElementById("submitted")!.textContent !== "");
    const delegated = await page.evaluate(() => ({
      clicks: (globalThis as any).__mounted.ctx.state.clicks, extra: (globalThis as any).__mounted.ctx.state.lastData,
      checked: (globalThis as any).__mounted.ctx.state.checked, box: (globalThis.document.getElementById("check") as HTMLInputElement).checked,
      submitted: JSON.parse(globalThis.document.getElementById("submitted")!.textContent!), path: globalThis.location.pathname,
      details: (globalThis.document.getElementById("details") as HTMLDetailsElement).open,
    }));
    assert.deepEqual(delegated, { clicks: 2, extra: "e1", checked: true, box: true, submitted: { title: "Weekly report", tag: ["a", "b"] },
      path: new URL(page.url()).pathname, details: true }, `${owner}: delegated actions`);
    assert.match(delegated.path, /\/kit-lab$/, "the form never navigated");
    await page.locator("#slow").click();
    const busy = await page.evaluate(() => { const button = globalThis.document.getElementById("slow") as HTMLButtonElement; return [button.disabled, button.getAttribute("aria-busy")]; });
    assert.deepEqual(busy, [true, "true"], `${owner}: a running action is busy`);
    // A re-render while busy keeps the busy state; a second trigger is ignored.
    await page.evaluate(() => { (globalThis as any).__mounted.ctx.set({ count: 99 }); (globalThis.document.getElementById("slow") as HTMLButtonElement).click(); });
    await page.waitForFunction(() => globalThis.document.getElementById("count")!.textContent === "99");
    assert.equal(await page.locator("#slow").getAttribute("aria-busy"), "true");
    await page.evaluate(() => (globalThis as any).__finishSlow());
    await page.waitForFunction(() => globalThis.document.getElementById("slow-count")!.textContent === "1");
    await page.waitForFunction(() => !(globalThis.document.getElementById("slow") as HTMLButtonElement).disabled);
    assert.equal(await page.locator("#slow").getAttribute("aria-busy"), null);
    // The submitted form is clean again, so nothing keeps the tab from reloading.
    assert.equal(await page.evaluate(() => (globalThis as any).__kit.release.isIdle()), true);
    await page.evaluate(() => (globalThis as any).__mounted.unmount());

    // A 1,000-row keyed table re-renders within a frame, keeping every row element. "A frame" is
    // 16 ms on a machine that is not busy; on a loaded one (a parallel suite) every measurement
    // slows down alike, so the budget also scales with the browser's own cost of building the same
    // 1,000 rows with plain DOM calls, timed in between (no kit code in it): on a quiet machine the
    // keyed re-render takes about 1.7 times that, so three times it is the frame's headroom.
    // Up to three samples are taken; the first that fits its budget is kept.
    const perf = await page.evaluate(() => {
      const { h } = (globalThis as any).__kit.dom, { patch } = (globalThis as any).__kit.patch;
      const doc = globalThis.document;
      const host = h("div");
      doc.getElementById("cg-app")!.append(host);
      const table = (generation: number) => h("table", null, h("tbody", null, Array.from({ length: 1000 }, (_, i) =>
        h("tr", { dataset: { key: `row-${i}` } }, h("td", null, String(i)), h("td", null, `Thread ${i}${i % 100 === 0 ? ` (${generation})` : ""}`),
          h("td", null, h("button", { attrs: { type: "button" }, dataset: { action: "open", id: String(i) } }, "Open"))))));
      const plain = (generation: number) => {
        const built = doc.createElement("table"), body = doc.createElement("tbody");
        for (let i = 0; i < 1000; i++) {
          const row = doc.createElement("tr"), id = doc.createElement("td"), name = doc.createElement("td"), cell = doc.createElement("td"), button = doc.createElement("button");
          row.dataset.key = `row-${i}`;
          id.textContent = String(i);
          name.textContent = `Thread ${i}${i % 100 === 0 ? ` (${generation})` : ""}`;
          button.type = "button";
          button.dataset.action = "open";
          button.dataset.id = String(i);
          button.textContent = "Open";
          cell.append(button);
          row.append(id, name, cell);
          body.append(row);
        }
        built.append(body);
        return built;
      };
      const median = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
      patch(host, table(0));
      const first = host.querySelector("tr");
      const samples: { median: number; plain: number; budget: number }[] = [];
      for (let sample = 0; sample < 3; sample++) {
        const times: number[] = [], plainTimes: number[] = [];
        for (let generation = 1; generation <= 11; generation++) {
          let started = globalThis.performance.now();
          patch(host, table(generation));
          times.push(globalThis.performance.now() - started);
          started = globalThis.performance.now();
          const built = plain(generation);
          host.after(built);
          built.remove();
          plainTimes.push(globalThis.performance.now() - started);
        }
        const keyed = median(times), reference = median(plainTimes);
        samples.push({ median: keyed, plain: reference, budget: Math.max(16, 3 * reference) });
        if (keyed < samples[sample].budget) break;
      }
      // A reorder moves rows without rebuilding them.
      const reversed = h("table", null, h("tbody", null, Array.from({ length: 1000 }, (_, k) => { const i = 999 - k; return h("tr", { dataset: { key: `row-${i}` } }, h("td", null, String(i)), h("td", null, `Thread ${i}${i % 100 === 0 ? " (11)" : ""}`), h("td", null, h("button", { attrs: { type: "button" }, dataset: { action: "open", id: String(i) } }, "Open"))); })));
      patch(host, reversed);
      const rows = host.querySelectorAll("tr");
      const result = { samples, kept: host.querySelector("tr") !== first && rows[999] === first, label: rows[0].children[1].textContent, count: rows.length };
      host.remove();
      return result;
    });
    const samples: { median: number; plain: number; budget: number }[] = perf.samples;
    const timed = samples.at(-1)!;
    t.diagnostic(`${owner}: 1,000-row keyed re-render, median ${samples.map((s) => `${s.median.toFixed(1)} ms (plain DOM build ${s.plain.toFixed(1)} ms)`).join(", then ")}`);
    assert.equal(perf.kept, true, "the keyed path moves the same row elements");
    assert.equal(perf.label, "Thread 999");
    assert.equal(perf.count, 1000);
    assert.ok(timed.median < timed.budget, `${owner}: a 1,000-row keyed re-render takes ${timed.median.toFixed(1)} ms (median, the last of ${samples.length} samples), over both a 16 ms frame and three times the ${timed.plain.toFixed(1)} ms plain DOM build of the same rows`);

    // A keyed move touches only the row that moved: a focused field in a row that stays keeps its
    // focus and caret; where the browser has moveBefore, so does a focused field in the moved row.
    await page.evaluate(() => {
      const { h } = (globalThis as any).__kit.dom, { patch } = (globalThis as any).__kit.patch;
      const host = h("ul", { attrs: { id: "moves" } });
      globalThis.document.getElementById("cg-app")!.append(host);
      (globalThis as any).__rows = (order: number[]) => patch(host, order.map((i) => h("li", { dataset: { key: `m${i}` } }, h("input", { attrs: { id: `move-${i}`, type: "text" } }))));
      (globalThis as any).__rows([0, 1, 2, 3, 4, 5]);
    });
    await page.locator("#move-3").click();
    await page.keyboard.type("typed");
    const moved = await page.evaluate(() => {
      const doc = globalThis.document, host = doc.getElementById("moves")!, field = doc.getElementById("move-3") as HTMLInputElement;
      field.setSelectionRange(1, 3);
      const observer = new (globalThis as any).MutationObserver(() => {});
      observer.observe(host, { childList: true });
      (globalThis as any).__rows([1, 2, 3, 4, 5, 0]);
      const touched = observer.takeRecords().flatMap((record: MutationRecord) => [...record.addedNodes, ...record.removedNodes].map((node) => (node as Element).getAttribute("data-key")));
      const stays = { touched: [...new Set(touched)],
        order: Array.from(host.children).map((row) => row.getAttribute("data-key")).join(), focused: doc.activeElement === field, value: field.value, selection: [field.selectionStart, field.selectionEnd] };
      // Now the focused row itself moves up.
      (globalThis as any).__rows([3, 1, 2, 4, 5, 0]);
      observer.disconnect();
      const movesItself = { order: Array.from(host.children).map((row) => row.getAttribute("data-key")).join(), same: doc.getElementById("move-3") === field, focused: doc.activeElement === field,
        moveBefore: typeof (host as any).moveBefore === "function" };
      host.remove();
      return { stays, movesItself };
    });
    assert.deepEqual(moved.stays, { touched: ["m0"], order: "m1,m2,m3,m4,m5,m0", focused: true, value: "typed", selection: [1, 3] }, `${owner}: only the moved row is touched; focus stays`);
    assert.equal(moved.movesItself.order, "m3,m1,m2,m4,m5,m0");
    assert.equal(moved.movesItself.same, true);
    if (moved.movesItself.moveBefore) assert.equal(moved.movesItself.focused, true, `${owner}: moveBefore keeps a moved row's focus`);
    else t.diagnostic(`${owner}: this browser has no moveBefore; a moved row's own focus is not kept`);

    // checked: false is a state the view controls, like a value; a box the view says nothing about keeps the click.
    const boxes = await page.evaluate(() => {
      const { h } = (globalThis as any).__kit.dom, { patch } = (globalThis as any).__kit.patch;
      const host = h("div");
      globalThis.document.getElementById("cg-app")!.append(host);
      const render = () => patch(host, [h("input", { attrs: { id: "box-controlled", type: "checkbox", checked: false } }), h("input", { attrs: { id: "box-free", type: "checkbox" } })]);
      render();
      const controlled = globalThis.document.getElementById("box-controlled") as HTMLInputElement, free = globalThis.document.getElementById("box-free") as HTMLInputElement;
      controlled.click();
      free.click();
      const clicked = [controlled.checked, free.checked];
      render();
      const result = { clicked, rendered: [controlled.checked, free.checked], same: globalThis.document.getElementById("box-controlled") === controlled };
      host.remove();
      return result;
    });
    assert.deepEqual(boxes, { clicked: [true, true], rendered: [false, true], same: true }, `${owner}: the view's checked: false wins on the next render`);

    // Polling pauses while the tab is hidden and resumes with a fetch when it is shown.
    await page.evaluate(() => {
      const kit = (globalThis as any).__kit;
      const host = kit.dom.h("div");
      globalThis.document.getElementById("cg-app")!.append(host);
      (globalThis as any).__poll = kit.page.mountPage(host, kit.page.definePage({
        id: "poll", initial: {},
        data: { boot: kit.page.resource("/api/boot", { poll: 100, validate: (value: any) => { if (typeof value?.ui !== "string") throw new Error("not a boot"); return value; } }) },
        view: (ctx: any) => kit.dom.h("output", { attrs: { id: "poll-status" } }, ctx.data.boot.status),
      }), kit.surface);
    });
    // The positive checks wait for what they expect (up to a deadline far beyond a 100 ms poll)
    // instead of counting after a fixed sleep, which a loaded machine overran; the quiet windows
    // start only once every request already sent has finished, so a slow in-flight answer is not
    // mistaken for a poll.
    const bootCalls = () => requests.filter((entry) => new URL(entry.url).pathname.endsWith("/api/boot")).length;
    const until = async (done: () => boolean, deadlineMs = 15_000): Promise<boolean> => {
      const end = Date.now() + deadlineMs;
      while (!done()) { if (Date.now() > end) return false; await new Promise((resolve) => setTimeout(resolve, 20)); }
      return true;
    };
    const quiet = async () => { await until(() => settled >= requests.length); await page.waitForTimeout(150); await until(() => settled >= requests.length); };
    await page.waitForFunction(() => globalThis.document.getElementById("poll-status")!.textContent === "ready");
    assert.ok(await until(() => bootCalls() >= 3), `${owner}: polls while visible (${bootCalls()})`);
    await page.evaluate(() => {
      Object.defineProperty(globalThis.document, "hidden", { configurable: true, get: () => true });
      Object.defineProperty(globalThis.document, "visibilityState", { configurable: true, get: () => "hidden" });
      globalThis.document.dispatchEvent(new Event("visibilitychange"));
    });
    await quiet(); // a request already running finishes
    const hiddenAt = bootCalls();
    await page.waitForTimeout(600);
    assert.equal(bootCalls(), hiddenAt, `${owner}: no poll while hidden`);
    await page.evaluate(() => {
      Object.defineProperty(globalThis.document, "hidden", { configurable: true, get: () => false });
      Object.defineProperty(globalThis.document, "visibilityState", { configurable: true, get: () => "visible" });
      globalThis.document.dispatchEvent(new Event("visibilitychange"));
    });
    assert.ok(await until(() => bootCalls() > hiddenAt), `${owner}: polling resumes when shown`);
    await page.evaluate(() => (globalThis as any).__poll.unmount());
    await quiet();
    const afterLeave = bootCalls();
    await page.waitForTimeout(300);
    assert.equal(bootCalls(), afterLeave, `${owner}: leaving the page stops its polling`);

    // Every kit request names the release it runs; Activity sends its CSRF token, admin its request marker.
    const boots = requests.filter((entry) => new URL(entry.url).pathname.endsWith("/api/boot"));
    assert.ok(boots.every((entry) => entry.headers["x-cg-ui-client"] === rev && entry.headers["x-cg-csrf"]?.length > 0), `${owner}: X-CG-UI-Client and X-CG-CSRF on Activity`);
    let admin: Record<string, string> = {};
    await page.route("**/api/kit-admin-probe", async (route: any) => { admin = route.request().headers(); await route.fulfill({ status: 200, contentType: "application/json", body: "{\"ok\":true}" }); });
    const adminAnswer = await page.evaluate(async (ui: string) => (globalThis as any).__kit.api.createApi({ kind: "admin", ui }).post("/api/kit-admin-probe", { a: 1 }), rev);
    assert.deepEqual(adminAnswer, { ok: true });
    assert.equal(admin["x-cg-ui-client"], rev, `${owner}: X-CG-UI-Client on admin`);
    assert.equal(admin["x-cg-request"], "1");
    assert.equal(admin["x-cg-csrf"], undefined);
    const apiErrors = await page.evaluate(async () => {
      const api = (globalThis as any).__kit.surface.api;
      const outcome = async (run: () => Promise<unknown>) => { try { await run(); return "resolved"; } catch (error: any) { return `${error.name} ${error.status ?? ""} ${error.code ?? ""}`.trim(); } };
      return { missing: await outcome(() => api.get("/api/nothing-here")), absolute: await outcome(() => api.get("//example.invalid/x")), owned: await outcome(() => api.get("/api/boot", { headers: { "X-CG-UI-Client": "x" } })) };
    });
    assert.equal(apiErrors.missing, "ApiError 404");
    assert.equal(apiErrors.absolute, "TypeError");
    assert.equal(apiErrors.owned, "TypeError");

    // Lazy modules and stylesheets: only files of this release; a failed import shows the notice.
    const lazy = await page.evaluate(async () => {
      const { loadModule } = (globalThis as any).__kit.modules, { ensureStyles } = (globalThis as any).__kit.styles;
      const outcome = async (run: () => Promise<unknown>) => { try { const value: any = await run(); return value?.answer ?? "loaded"; } catch (error: any) { return error.name; } };
      const notice = () => Boolean(globalThis.document.getElementById("cg-reload-notice"));
      const loaded = { plain: await outcome(() => loadModule("activity/kit-lazy.js")), prefixed: await outcome(() => loadModule("cg-ui/activity/kit-lazy.js")), notice: notice() };
      const refused = { outside: await outcome(() => loadModule("https://example.invalid/x.js")), climbing: await outcome(() => loadModule("../../login.js")),
        absolute: await outcome(() => loadModule("/login.js")), unlisted: await outcome(() => loadModule("activity/pages/missing.js")), notice: notice() };
      globalThis.document.getElementById("cg-reload-notice")?.remove();
      const broken = { result: await outcome(() => loadModule("activity/kit-broken.js")), notice: notice(), text: globalThis.document.getElementById("cg-reload-notice")?.textContent ?? "" };
      const before = globalThis.getComputedStyle(globalThis.document.getElementById("cg-app")!).outlineColor;
      const styles = { added: await outcome(() => ensureStyles(["activity/kit-extra.css"])), again: await outcome(() => ensureStyles(["activity/kit-extra.css", "kit/kit.css"])),
        outside: await outcome(() => ensureStyles(["/styles.css"])), unlisted: await outcome(() => ensureStyles(["activity/nope.css"])), script: await outcome(() => ensureStyles(["kit/dom.js"])) };
      const links = Array.from(globalThis.document.querySelectorAll("link[rel=stylesheet]")).map((link: any) => new URL(link.href).pathname.split("/").slice(3).join("/"));
      return { loaded, refused, broken, styles, before, after: globalThis.getComputedStyle(globalThis.document.getElementById("cg-app")!).outlineColor, links };
    });
    assert.deepEqual(lazy.loaded, { plain: 42, prefixed: 42, notice: false }, `${owner}: a module of the release loads`);
    assert.deepEqual(lazy.refused, { outside: "TypeError", climbing: "TypeError", absolute: "TypeError", unlisted: "TypeError", notice: true }, `${owner}: anything else is refused before an import`);
    assert.equal(lazy.broken.result, "Error");
    assert.equal(lazy.broken.notice, true, `${owner}: a failed lazy import shows the notice`);
    assert.match(lazy.broken.text, /Reload/);
    assert.deepEqual(lazy.styles, { added: "loaded", again: "loaded", outside: "TypeError", unlisted: "TypeError", script: "TypeError" });
    assert.notEqual(lazy.before, "rgb(9, 8, 7)");
    assert.equal(lazy.after, "rgb(9, 8, 7)", `${owner}: an added stylesheet applies`);
    assert.equal(lazy.links.filter((name: string) => name === "activity/kit-extra.css").length, 1, "linked once");
    assert.equal(lazy.links.filter((name: string) => name === "kit/kit.css").length, 1, "the shell's own link is reused");

    // The boot block and the platform copy over it.
    const facts = await page.evaluate(() => {
      const kit = (globalThis as any).__kit, boot = kit.boot.readActivityBoot();
      return { ui: boot.ui, view: boot.view, platforms: Array.isArray(boot.platforms), copy: kit.platformCopy.platformCopy(boot.platforms).labelsWith("voiceClipAutoStart"),
        surface: kit.surface.kind, release: kit.release.ownRelease() };
    });
    assert.deepEqual(facts, { ui: rev, view: "kit-lab", platforms: true, copy: VOICE_AUTO_START_COPY[owner], surface: "activity", release: { ui: rev, api: UI_API_VERSION, epoch: 0 } }, `${owner}: the boot block, its platform copy and the page API version`);

    // The admin surface runs the page API version its shell block names (the X-CG-API every
    // authenticated admin answer carries): the same revision and version is no new release;
    // another X-CG-API (a restart onto another version) or another X-CG-UI is.
    let adminRelease = rev, adminApi = "1";
    await page.route("**/api/kit-admin-release", (route: any) => route.fulfill({ status: 200, contentType: "application/json", body: "{}",
      headers: { "X-CG-UI": adminRelease, "X-CG-API": adminApi, "X-CG-UI-Epoch": "0" } }));
    // The admin shell's release block as readAdminRelease returns it (this page is under Trusted
    // Types, so the test hands the block over rather than writing a data block into the page).
    const adminNotice = async () => page.evaluate(async (ui: string) => {
      const kit = (globalThis as any).__kit;
      (globalThis as any).__admin ??= kit.page.adminSurface({ rev: ui, epoch: 0, api: 1, adminPages: [] });
      await (globalThis as any).__admin.api.get("/api/kit-admin-release");
      return { notice: Boolean(globalThis.document.getElementById("cg-reload-notice")), release: kit.release.ownRelease() };
    }, rev);
    const dismiss = () => page.evaluate(() => globalThis.document.getElementById("cg-reload-notice")?.remove());
    await dismiss();
    assert.deepEqual(await adminNotice(), { notice: false, release: { ui: rev, api: 1, epoch: 0 } }, `${owner}: an unchanged admin release shows no notice`);
    adminApi = "2";
    assert.equal((await adminNotice()).notice, true, `${owner}: another admin page API version shows the notice`);
    await dismiss();
    adminApi = "1";
    adminRelease = "f".repeat(64);
    assert.equal((await adminNotice()).notice, true, `${owner}: another admin revision shows the notice`);
    await page.evaluate(() => globalThis.document.getElementById("cg-reload-notice")?.remove());
    assert.deepEqual(await csp.violations(), [], `${owner}: no policy violation before the reloads`);

    // A revoked tab with unsaved input: a cancelled dialog's form no longer counts, and the banner
    // leaves a dialog that closes while the tab still holds something.
    const mountEditor = () => page.evaluate(() => {
      (globalThis as any).__loaded = "before";
      const kit = (globalThis as any).__kit, { h } = kit.dom;
      const host = h("div");
      globalThis.document.getElementById("cg-app")!.append(host);
      kit.page.mountPage(host, kit.page.definePage({
        id: "revoke", data: {}, initial: {},
        view: () => h("div", null,
          h("form", { attrs: { id: "page-form" }, dataset: { action: "keep" } }, h("input", { attrs: { id: "page-field", name: "note" } }), h("button", { attrs: { id: "page-submit", type: "submit" } }, "Save")),
          h("button", { attrs: { id: "open-dialog", type: "button" }, dataset: { action: "open" } }, "Edit"),
          h("dialog", { attrs: { id: "edit-dialog" } },
            h("form", { attrs: { id: "dialog-form" }, dataset: { action: "keep" } }, h("input", { attrs: { id: "dialog-field", name: "title" } }),
              h("button", { attrs: { id: "cancel", type: "button" }, dataset: { action: "cancel" } }, "Cancel")))),
        actions: {
          keep: () => undefined,
          open: () => (globalThis.document.getElementById("edit-dialog") as HTMLDialogElement).showModal(),
          cancel: () => (globalThis.document.getElementById("edit-dialog") as HTMLDialogElement).close(),
        },
      }), kit.surface);
    });
    const reloaded = () => page.waitForFunction((expected: string) => (globalThis as any).__loaded === undefined && globalThis.document.documentElement.dataset.ready === expected, rev);
    const bannerPlace = () => page.evaluate(() => {
      const banner = globalThis.document.getElementById("cg-reload-banner");
      return { loaded: (globalThis as any).__loaded ?? null, inDialog: Boolean(banner?.closest("dialog")), visible: Boolean(banner && banner.getClientRects().length > 0), idle: (globalThis as any).__kit.release.isIdle() };
    });
    // The page form and the dialog form both hold input: the banner shows in the dialog, then in
    // the page once the dialog is cancelled, and the tab reloads when the page form is saved.
    await mountEditor();
    await page.locator("#page-field").fill("kept");
    await page.locator("#open-dialog").click();
    await page.locator("#dialog-field").fill("draft");
    await page.evaluate(() => (globalThis as any).__kit.release.reloadRequired());
    assert.deepEqual(await bannerPlace(), { loaded: "before", inDialog: true, visible: true, idle: false }, `${owner}: blocked inside the dialog`);
    await page.locator("#cancel").click();
    await page.waitForFunction(() => !globalThis.document.getElementById("cg-reload-banner")?.closest("dialog"));
    assert.deepEqual(await bannerPlace(), { loaded: "before", inDialog: false, visible: true, idle: false }, `${owner}: the banner leaves the closed dialog`);
    await page.locator("#page-submit").click();
    await reloaded();
    // Only the dialog form holds input: cancelling the dialog reloads the revoked tab.
    await mountEditor();
    await page.locator("#open-dialog").click();
    await page.locator("#dialog-field").fill("draft");
    await page.evaluate(() => (globalThis as any).__kit.release.reloadRequired());
    assert.deepEqual(await bannerPlace(), { loaded: "before", inDialog: true, visible: true, idle: false });
    await page.locator("#cancel").click();
    await reloaded();

    assert.deepEqual(await csp.violations(), [], `${owner}: no policy violation`);
    assert.deepEqual(csp.console, [], `${owner}: no policy message`);
    assert.deepEqual(errors, [], `${owner}: no page error`);
    await context.close();
  }
});

test("a new release of the same epoch shows the notice; a revoked one reloads an idle tab and blocks a tab with an open dialog until it closes", { skip: !process.env.CG_BROWSER_MODULE, timeout: 120_000 }, async (t) => {
  const source = overlaySource(labOverlay());
  const f = await activityApp(t, { source });
  const first = f.store.current()!.revision;
  const browser = await launchBrowser(t);
  const tabs = [];
  for (const owner of OWNERS) {
    const tab = await signedIn(browser, f, owner);
    await ready(tab.page, first);
    await tab.page.evaluate(() => {
      (globalThis as any).__loaded = "first";
      const kit = (globalThis as any).__kit, { h } = kit.dom;
      const host = h("div");
      globalThis.document.getElementById("cg-app")!.append(host);
      (globalThis as any).__mounted = kit.page.mountPage(host, kit.page.definePage({
        id: "editor", data: {}, initial: { saved: "" },
        view: (ctx: any) => h("div", null,
          h("button", { attrs: { id: "edit", type: "button" }, dataset: { action: "edit" } }, "Edit"),
          h("dialog", { attrs: { id: "dialog" } }, h("p", null, "Editing"), h("button", { attrs: { id: "close", type: "button" }, dataset: { action: "close" } }, "Close")),
          h("button", { attrs: { id: "save", type: "button" }, dataset: { action: "save" } }, "Save"),
          h("output", { attrs: { id: "saved" } }, ctx.state.saved)),
        actions: {
          edit: () => (globalThis.document.getElementById("dialog") as HTMLDialogElement).showModal(),
          close: () => (globalThis.document.getElementById("dialog") as HTMLDialogElement).close(),
          save: async (ctx: any) => {
            try { await ctx.api.post("/api/theme", { theme: "dark" }); ctx.set({ saved: "200" }); } catch (error: any) { ctx.set({ saved: `${error.status} ${error.code}` }); }
          },
        },
      }), kit.surface);
    });
    tabs.push(tab);
  }
  const [idle, editing, listening] = tabs.map((tab) => tab.page);
  const sameDocument = (page: any) => page.evaluate(() => (globalThis as any).__loaded === "first");
  // The Google Chat tab listens to the stream through a live resource; the others only make requests.
  await listening.evaluate(() => {
    const kit = (globalThis as any).__kit;
    (globalThis as any).__stop = kit.surface.listen("kit-never-sent", () => {});
  });

  // Same epoch: the stream-only tab learns it from its stream, the others from the headers of their next answer.
  source.set(labOverlay({ css: "#cg-app{min-height:11px}\n" }));
  const second = f.store.current()!.revision;
  assert.notEqual(second, first);
  await listening.locator("#cg-reload-notice").waitFor();
  for (const page of [idle, editing]) {
    assert.equal(await page.locator("#cg-reload-notice").count(), 0, "nothing told this tab yet");
    await page.locator("#save").click();
    await page.waitForFunction(() => globalThis.document.getElementById("saved")!.textContent === "200");
    await page.locator("#cg-reload-notice").waitFor();
  }
  for (const page of [idle, editing, listening]) {
    assert.equal(await sameDocument(page), true, "a release of the same epoch never reloads a tab");
    assert.equal(await page.locator("#cg-reload-banner").count(), 0);
    assert.match(await page.locator("#cg-reload-notice").textContent() ?? "", /new version/);
    assert.equal(await page.locator("#cg-reload-notice").getAttribute("role"), "status");
  }
  // The notice can be dismissed and stays out of the page's own re-renders.
  await idle.locator("#cg-reload-notice .cg-release-dismiss").click();
  assert.equal(await idle.locator("#cg-reload-notice").count(), 0);

  // A raised epoch revokes the first revision.
  await editing.locator("#edit").click();
  assert.equal(await editing.locator("#dialog").evaluate((dialog: HTMLDialogElement) => dialog.open), true);
  source.set(labOverlay({ epoch: 1, css: "#cg-app{min-height:12px}\n" }));
  const third = f.store.current()!.revision;
  // The stream tab is told on its stream and, idle, reloads onto the new revision.
  await ready(listening, third);
  // The idle tab's next write is refused with 409 and the tab reloads.
  await idle.locator("#save").click();
  await ready(idle, third);
  assert.equal(await sameDocument(idle), false);
  // The tab with an open dialog keeps it, shows the blocking banner inside it, and its write stays refused.
  await editing.evaluate(() => (globalThis.document.getElementById("save") as HTMLButtonElement).click());
  await editing.waitForFunction(() => globalThis.document.getElementById("saved")!.textContent === "409 ui_reload_required");
  await editing.locator("#dialog #cg-reload-banner").waitFor();
  assert.equal(await editing.locator("#cg-reload-banner").getAttribute("role"), "alert");
  assert.equal(await sameDocument(editing), true, "the tab with an open dialog does not reload");
  assert.equal(await editing.locator("#dialog").evaluate((dialog: HTMLDialogElement) => dialog.open), true, "the dialog stays open");
  // Re-rendering the page keeps the banner.
  await editing.evaluate(() => (globalThis as any).__mounted.ctx.set({ saved: "again" }));
  await editing.waitForFunction(() => globalThis.document.getElementById("saved")!.textContent === "again");
  assert.equal(await editing.locator("#dialog #cg-reload-banner").count(), 1);
  // Closing the dialog leaves nothing to lose: the tab reloads onto the new revision.
  await editing.locator("#close").click();
  await ready(editing, third);
  for (const tab of tabs) {
    assert.deepEqual(await tab.csp.violations(), []);
    assert.deepEqual(tab.errors, []);
    await tab.context.close();
  }
});
