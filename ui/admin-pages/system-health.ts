// Admin → System health on the kit: live host resources, 30 days of performance history, six months
// of storage trend with a capacity forecast, the gateway's chat system connections and engine
// harnesses, and the server's hardware. A port of public/admin-system-health.js (which stays until
// the legacy admin modules retire). Read-only; the one POST asks the server to scan the hardware
// again.
//
// Every answer is a kit resource; ./system-health/schedule.ts decides when each is asked for (5 s
// for the current sample, a minute for the rest, nothing while paused, hidden or on another admin
// view), and ./system-health/model.ts what each card says. The admin shell keeps a release page
// mounted when another view is opened, so the page follows its own section's `active` class.
//
// Charts are SVG built with svg(); the tooltip of an observation follows the pointer, and the left
// and right arrows walk the observations of a focused chart. Its position is a CSS custom property,
// never an inline style.
import type { GatewayHealth, HealthCurrent, HealthHardware, HealthHistory, HealthStorage } from "../contracts/system-health.ts";
import { type Child, h, svg } from "../kit/dom.ts";
import { definePage, type PageContext, resource } from "../kit/page.ts";
import { engineDisplayName, readEngineManifests } from "../views/engine-names.ts";
import {
  axisEnds, chartModel, collectionFacts, connections, forecastCopy, hardwareView, harnesses, isRange, isStale, metrics, peakFacts,
  peaksOf, problems, RANGES, type Range, statusText, storageAlert, time,
} from "./system-health/model.ts";
import { createHealthSchedule, FULL_KEYS, type HealthKey, type HealthSchedule } from "./system-health/schedule.ts";

interface State {
  range: Range;
  // The range the shown history was asked for (a new range shows no history until its own arrives).
  historyFor: Range | null;
  // False until the page first asks: the kit's own first load then fetches nothing.
  armed: boolean;
  paused: boolean;
  loading: boolean;
  // Why the last hardware scan was refused ("" when it was not).
  scanError: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const answer = <T>(what: string) => (value: unknown): T => {
  if (!isRecord(value)) throw new TypeError(`The ${what} answer is not an object`);
  return value as T;
};
const armed = (path: string | ((state: State) => string)) => (state: State) => (state.armed ? (typeof path === "string" ? path : path(state)) : null);

const data = {
  current: resource<HealthCurrent, State>(armed("/api/system-health/current"), { validate: answer("current") }),
  history: resource<HealthHistory, State>(armed(state => `/api/system-health/history?range=${state.range}`), { validate: answer("history") }),
  harnesses: resource<GatewayHealth, State>(armed("/api/health"), { validate: answer("health") }),
  storage: resource<HealthStorage, State>(armed("/api/system-health/storage"), { validate: answer("storage") }),
  hardware: resource<HealthHardware, State>(armed("/api/system-health/hardware"), { validate: answer("hardware") }),
  // Only the engine manifests, for the harnesses' names.
  engines: resource("/api/settings", { validate: readEngineManifests }),
};
type Ctx = PageContext<State, typeof data>;

// The page's schedule and listeners, per mount.
const schedules = new WeakMap<Ctx["root"], HealthSchedule>();

// ---------------------------------------------------------------------------------------------
// View.

function facts(rows: readonly (readonly [string, string])[]): Child {
  return h("dl", { class: "sh-facts" }, rows.map(([label, value]) => [h("dt", null, label), h("dd", null, value)]));
}

function chart(points: Parameters<typeof chartModel>[0], options: Parameters<typeof chartModel>[1] & { storage: boolean }): Child {
  const model = chartModel(points, options);
  if (!model) return h("p", { class: "sh-chart-empty" }, "No observations in this period yet.");
  const { width, height, left, right, top, bottom } = model;
  const [from, to] = axisEnds(model);
  return [
    svg("svg", { class: "sh-chart-svg", attrs: { viewBox: `0 0 ${width} ${height}`, role: "img", tabindex: 0 },
      aria: { label: `${options.storage ? "Storage" : "CPU and RAM"} usage. Use left and right arrows for observations.` } },
      model.grid.map(line => [
        svg("line", { class: "sh-grid-line", attrs: { x1: left, x2: width - right, y1: line.y, y2: line.y } }),
        svg("text", { class: "sh-axis-label", attrs: { x: 0, y: line.y + 3 } }, `${line.value}%`),
      ]),
      model.lines.map(line => svg("path", { class: `sh-line sh-${line.cls}`, attrs: { d: line.d } })),
      model.targets.map(target => svg("g", null,
        svg("title", null, target.label),
        target.dots.map(dot => svg("circle", { class: `sh-dot sh-${dot.cls}`, attrs: { cx: dot.cx, cy: dot.cy, r: 2.2 } })),
        svg("rect", { attrs: { x: target.x - 4, y: top, width: 8, height: height - top - bottom, fill: "transparent" } })))),
    h("div", { class: "sh-axis-foot" }, h("span", null, from), h("span", null, to)),
    h("div", { class: "sh-tooltip", attrs: { hidden: true } }),
  ];
}

function hardware(value: HealthHardware | undefined): Child {
  const view = hardwareView(value);
  if (!view) return h("p", { class: "sh-muted" }, "Hardware inventory has not been collected yet.");
  return [
    h("div", { class: "sh-hardware-grid" }, view.groups.map(group => h("div", { class: "sh-hardware-group" },
      h("span", { class: "sh-kicker" }, group.label), h("strong", null, group.model), facts(group.facts)))),
    h("div", { class: "sh-device-grid" },
      h("div", null, h("h4", null, "Storage devices"), view.disks.length
        ? view.disks.map(disk => h("div", { class: "sh-device" }, h("strong", null, disk.model), h("span", null, disk.detail)))
        : h("p", { class: "sh-muted" }, "No physical disk details exposed by Linux.")),
      h("div", null, h("h4", null, "Network & graphics"), h("p", { class: "sh-muted" }, view.network), h("p", { class: "sh-muted" }, view.graphics))),
    h("p", { class: "sh-muted" }, `Scanned ${view.scanned}. Inventory refreshes every 5 minutes and on manual refresh. Only devices exposed by Linux are shown.`),
    view.changes.length
      ? h("details", { class: "sh-changes" }, h("summary", null, `Recent hardware changes (${view.changes.length})`),
        h("ul", null, view.changes.map(change => h("li", null, `${change.when} · ${change.fields}`))))
      : h("p", { class: "sh-muted" }, "No hardware changes recorded."),
  ];
}

function view(ctx: Ctx): Child {
  const { state, data: answers } = ctx;
  const current = answers.current.value, sample = current?.sample ?? null, collection = current?.collection;
  const errors: Record<string, string> = {};
  for (const key of FULL_KEYS) {
    const entry = answers[key];
    if (entry.status === "error") errors[key] = entry.error?.message || "Request failed";
  }
  if (state.scanError && !errors.hardware) errors.hardware = state.scanError;
  const notices = problems(errors, collection, isStale(sample, collection, Date.now()));
  const alert = storageAlert(sample);
  const history = state.range !== "live" && state.historyFor === state.range ? answers.history.value : undefined;
  const points = state.range === "live" ? current?.recent ?? [] : history?.points ?? [];
  const storage = answers.storage.value;
  const forecast = forecastCopy(storage?.forecast);
  const manifests = answers.engines.value;
  const label = (id: string) => engineDisplayName(manifests, id);
  const chats = connections(answers.harnesses.value, errors.harnesses);
  const rows = errors.harnesses ? null : answers.harnesses.value ? harnesses(answers.harnesses.value, label) : undefined;

  return [
    h("div", { class: "view-head sh-head" },
      h("div", null, h("p", { class: "sh-eyebrow" }, "Infrastructure"), h("h2", null, "System health"),
        h("p", { class: "hint" }, "Live host resources, 30-day performance history, and six months of storage trends.")),
      h("div", { class: "sh-actions" },
        h("span", { class: ["sh-status", (state.paused || notices.length > 0) && "sh-status-warn"], attrs: { id: "sh-status", role: "status" } },
          statusText({ paused: state.paused, problems: notices.length, sample: !!sample, loading: state.loading })),
        h("button", { class: "ghost", attrs: { type: "button", id: "sh-pause" }, aria: { pressed: state.paused }, dataset: { action: "pause" } }, state.paused ? "Resume" : "Pause"),
        h("button", { class: "ghost", attrs: { type: "button", id: "sh-refresh", disabled: state.loading }, dataset: { action: "refresh" } }, "Refresh"))),
    h("div", { class: "sh-notice", attrs: { id: "sh-error", role: "status", hidden: !notices.length } }, notices.join(" · ")),
    h("div", { class: "sh-metrics", attrs: { id: "sh-metrics" } }, metrics(sample).map(metric => h("article", { class: "sh-metric" },
      h("div", { class: "sh-metric-top" }, h("span", null, metric.label), h("small", { class: metric.tone }, metric.state)),
      h("strong", { class: "sh-metric-value" }, metric.value),
      h("div", { class: "sh-metric-detail" }, metric.detail),
      h("div", { class: ["sh-meter", metric.tone] }, h("span", { vars: { "--sh-meter": `${metric.meter}%` } }))))),
    h("div", { class: ["sh-notice", alert?.critical && "sh-critical"], attrs: { id: "sh-storage-alert", role: "status", hidden: !alert } }, alert?.text ?? ""),
    h("article", { class: "sh-panel sh-harnesses" },
      h("h3", null, "Gateway status"),
      h("div", { attrs: { id: "sh-chat-status" } }, Array.isArray(chats)
        ? chats.map(chat => h("p", { class: "statuschip", dataset: { transport: chat.id } }, h("span", { class: ["dot", chat.ok ? "ok" : "off"], aria: { hidden: true } }), chat.text))
        : h("p", { class: "statuschip" }, h("span", { class: "dot off", aria: { hidden: true } }), `Chat systems · ${chats.text}`)),
      h("h4", null, "Engine harnesses"),
      h("div", { attrs: { id: "sh-harness-status" } }, rows === null
        ? h("p", { class: "sh-muted" }, "Harness status unavailable.")
        : rows === undefined
          ? h("p", { class: "sh-muted" }, "Checking harnesses…")
          : [h("p", { class: "sh-muted" }, `Warm sessions · ${answers.harnesses.value?.warmSessions ?? "—"}`),
            rows.length
              ? h("ul", { class: "sh-harness-list" }, rows.map(row => h("li", { dataset: { key: row.id } },
                h("span", { class: ["dot", row.ok ? "ok" : "off"], aria: { hidden: true } }),
                h("div", null, h("strong", null, row.label), h("span", null, row.status), row.detail ? h("small", null, row.detail) : null))))
              : h("p", { class: "sh-muted" }, "No enabled harnesses reported.")])),
    h("div", { class: "sh-toolbar" },
      h("div", { class: "sh-ranges", attrs: { role: "group" }, aria: { label: "Resource history period" } },
        RANGES.map(range => h("button", { attrs: { type: "button" }, dataset: { range, action: "range" }, aria: { pressed: range === state.range } }, range === "live" ? "Live" : range))),
      h("span", { class: "sh-muted", attrs: { id: "sh-updated" } }, sample ? `Sample: ${time(sample.timestamp)}${state.paused ? " · paused" : ""}` : "Waiting for the first sample…")),
    h("div", { class: "sh-charts" },
      h("article", { class: "sh-panel sh-resource-panel" },
        h("div", { class: "sh-card-head" },
          h("div", null, h("h3", null, "Resource usage"), h("p", { class: "sh-muted", attrs: { id: "sh-period" } },
            state.range === "live" ? "Recent live samples · 5-second observations" : `${state.range} period · aggregated observations`)),
          h("div", { class: "sh-legend" }, h("span", { class: "sh-cpu" }, "CPU"), h("span", { class: "sh-memory" }, "RAM"))),
        h("div", { class: "sh-chart", attrs: { id: "sh-resource-chart" } }, chart(points, { storage: false, start: history?.start, end: history?.end }))),
      h("article", { class: "sh-panel" },
        h("div", { class: "sh-card-head" },
          h("div", null, h("h3", null, "Storage trend"), h("p", { class: "sh-muted" }, "Last six months · recorded observations")),
          h("span", { class: "sh-legend sh-disk" }, "Used")),
        h("div", { class: "sh-chart sh-chart-small", attrs: { id: "sh-storage-chart" } }, chart(storage?.points ?? [], { storage: true, start: storage?.start, end: storage?.end }))),
      h("article", { class: "sh-panel sh-forecast" },
        h("span", { class: "sh-kicker" }, "Capacity forecast"),
        h("h3", { attrs: { id: "sh-forecast-title" } }, forecast.title),
        h("p", { class: "sh-muted", attrs: { id: "sh-forecast-detail" } }, forecast.detail))),
    h("div", { class: "sh-detail-grid" },
      h("article", { class: "sh-panel" }, h("h3", null, "Selected-period peaks"), h("div", { attrs: { id: "sh-peaks" } }, facts(peakFacts(peaksOf(state.range, points, history))))),
      h("article", { class: "sh-panel" }, h("h3", null, "Collection"), h("div", { attrs: { id: "sh-collection" } }, facts(collectionFacts(collection, sample))))),
    h("article", { class: "sh-panel sh-hardware" },
      h("div", { class: "sh-card-head" }, h("div", null, h("h3", null, "Server hardware"), h("p", { class: "sh-muted" }, "Inventory detected on the gateway host"))),
      h("div", { attrs: { id: "sh-hardware-body" } }, hardware(answers.hardware.value))),
  ];
}

// ---------------------------------------------------------------------------------------------
// The chart tooltip: the observation under the pointer, or the one the arrows chose.

const TOOLTIP_WIDTH = 220;

function tooltipOf(chartSvg: Element): HTMLElement | null {
  return chartSvg.closest(".sh-chart")?.querySelector<HTMLElement>(".sh-tooltip") ?? null;
}

function showTip(tip: HTMLElement, text: string, left: number): void {
  tip.textContent = text;
  tip.hidden = false;
  tip.style.setProperty("--sh-tip-x", `${Math.round(left)}px`);
}

// The element an event came from, or null.
const elementOf = (target: EventTarget | null): Element | null => ((target as Node | null)?.nodeType === Node.ELEMENT_NODE ? target as Element : null);

function attachTooltips(root: Element, signal: AbortSignal): void {
  const selected = new WeakMap<Element, number>();
  const observation = (event: Event) => elementOf(event.target)?.closest("svg.sh-chart-svg g") ?? null;
  root.addEventListener("pointermove", event => {
    const target = observation(event);
    const chartSvg = target?.closest("svg.sh-chart-svg");
    const tip = chartSvg ? tooltipOf(chartSvg) : null;
    const host = tip?.parentElement;
    if (!target || !tip || !host) return;
    const rect = host.getBoundingClientRect();
    const pointerX = (event as PointerEvent).clientX || rect.left + rect.width / 2;
    showTip(tip, target.querySelector("title")?.textContent ?? "", Math.max(0, Math.min(rect.width - Math.min(TOOLTIP_WIDTH, rect.width), pointerX - rect.left)));
  }, { signal });
  root.addEventListener("pointerout", event => {
    const target = observation(event);
    const next = (event as PointerEvent).relatedTarget;
    if (!target || (next instanceof Node && target.contains(next))) return;
    const tip = tooltipOf(target);
    if (tip) tip.hidden = true;
  }, { signal });
  root.addEventListener("keydown", event => {
    const element = elementOf(event.target);
    const chartSvg = element?.matches("svg.sh-chart-svg") ? element : null;
    const key = (event as KeyboardEvent).key;
    if (!chartSvg || !["ArrowLeft", "ArrowRight", "Escape"].includes(key)) return;
    event.preventDefault();
    const tip = tooltipOf(chartSvg);
    if (!tip) return;
    if (key === "Escape") { tip.hidden = true; return; }
    const targets = Array.from(chartSvg.querySelectorAll(":scope > g"));
    if (!targets.length) return;
    const at = Math.max(0, Math.min(targets.length - 1, (selected.get(chartSvg) ?? targets.length - 1) + (key === "ArrowLeft" ? -1 : 1)));
    selected.set(chartSvg, at);
    showTip(tip, targets[at].querySelector("title")?.textContent ?? "", 38);
  }, { signal });
  root.addEventListener("focusout", event => {
    const element = elementOf(event.target);
    if (element?.matches("svg.sh-chart-svg")) {
      const tip = tooltipOf(element);
      if (tip) tip.hidden = true;
    }
  }, { signal });
}

// ---------------------------------------------------------------------------------------------
// The page.

// Shown: the admin shell's section of this view is the active one (a page mounted anywhere else is
// always shown).
const shown = (root: Element) => !root.classList.contains("view") || root.classList.contains("active");

// A link to a part of the page (/system-health#sh-harness-status) scrolls to it.
function scrollToHash(root: Element): void {
  const id = location.hash.slice(1);
  const target = id ? document.getElementById(id) : null;
  if (target && root.contains(target)) target.scrollIntoView();
}

async function load(ctx: Ctx, keys: readonly HealthKey[], scan: boolean): Promise<boolean> {
  if (!ctx.state.armed) ctx.set({ armed: true });
  let scanned = true;
  if (scan) {
    try {
      await ctx.api.post("/api/system-health/hardware/refresh", undefined, { signal: ctx.signal });
      ctx.set({ scanError: "" });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") return false;
      scanned = false;
      ctx.set({ scanError: (error as Error)?.message || "Request failed" });
    }
  }
  const range = ctx.state.range;
  await Promise.all(keys.map(key => ctx.refresh(key)));
  // A refused scan is reported until the hardware is next read without one (as the legacy poller
  // did: the next full set whose hardware arrived drops it).
  if (!scan && ctx.state.scanError && keys.includes("hardware") && ctx.data.hardware.status === "ready") ctx.set({ scanError: "" });
  if (keys.includes("history") && ctx.data.history.status === "ready" && ctx.state.range === range) ctx.set({ historyFor: range });
  return scanned && keys.every(key => ctx.data[key].status === "ready");
}

export default definePage({
  id: "system-health",
  data,
  initial: { range: "live", historyFor: null, armed: false, paused: false, loading: false, scanError: "" } as State,
  view,
  actions: {
    pause: ctx => schedules.get(ctx.root)?.togglePause(),
    refresh: ctx => schedules.get(ctx.root)?.refresh(),
    range: (ctx, action) => {
      const range = action.data.range;
      if (!isRange(range) || range === ctx.state.range) return;
      ctx.set({ range, historyFor: null });
      schedules.get(ctx.root)?.reload();
    },
  },
  enter(ctx) {
    const { root, signal } = ctx;
    const schedule = createHealthSchedule({
      load: (keys, scan) => load(ctx, keys, scan),
      onChange: ({ paused, loading }) => ctx.set({ paused, loading }),
      visible: () => !document.hidden && shown(root),
    });
    schedules.set(root, schedule);
    attachTooltips(root, signal);
    document.addEventListener("visibilitychange", () => schedule.visibilityChanged(), { signal });
    let wasShown = shown(root);
    const observer = new MutationObserver(() => {
      const now = shown(root);
      if (now === wasShown) return;
      wasShown = now;
      if (now) { void ctx.refresh("engines"); schedule.enter(); scrollToHash(root); } else schedule.leave();
    });
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    signal.addEventListener("abort", () => { observer.disconnect(); schedule.leave(); }, { once: true });
    if (wasShown) { schedule.enter(); scrollToHash(root); }
  },
});
