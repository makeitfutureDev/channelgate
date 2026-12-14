// Admin → Overview on the kit: usage KPIs and charts for a chosen range, harness and source
// (GET /api/dashboard), the turns running now (a live resource over the admin surface's stream,
// GET /api/active-runs/stream, which also carries the `release` event) with their list in a
// dialog, and the approvals waiting on a human, decided in place (GET /api/approvals and its two
// POSTs). A port of the legacy Overview in public/app.js; the same requests, the same words and
// the same decisions, on any chat system's conversations alike.
//
// The admin shell (public/app.js) mounts it with mountAdmin(root, surface, host): a KPI that drills
// in opens another admin view, which only the shell can switch to (`host.openView`), and a direct
// message's row is named after its person from the shell's user directory (`host.userName`).
// Opened again, the page reads everything afresh (shown()); the chosen range, harness and source
// are kept while the tab is open, as the legacy page kept them.
import type { DashboardAnswer, DashboardPoint } from "../contracts/dashboard.ts";
import type { ActionEvent } from "../kit/actions.ts";
import { type Child, h, svg } from "../kit/dom.ts";
import { definePage, mountPage, type PageContext, resource, type Surface } from "../kit/page.ts";
import { harnessEntries, readEngineManifests } from "../views/engine-names.ts";
import { approvalsCard, decisionErrorDialog } from "./dashboard/approvals.ts";
import { barList, channelBars, modelLegend, modelList, moreNote, note, stackedChartCard } from "./dashboard/charts.ts";
import {
  activeRow, activeRunsFor, approvalPath, bucketLabel, chartData, compact, count, DASH_TOP_N, dashboardPath, externalScanNote,
  harnessChoices, kpis, ORIGIN_LABEL, RANGES, readActiveRuns, readApprovals, readDashboard, SOURCES, threadChoicePath, UNIT_WORD, usd,
} from "./dashboard/model.ts";

export interface OverviewHost {
  // Switch the admin dashboard to another view (a KPI that drills in).
  openView?: (view: string) => void;
  // A person's display name from the admin directory, or "".
  userName?: (id: string) => string;
}

interface State {
  range: string;
  harness: string;
  source: string;
  // Re-render tick while the Active sessions dialog is open (its clocks run).
  tick: number;
  // Approval and thread-choice rows whose decision is in flight.
  deciding: string[];
  // The last refused decision, for its dialog.
  decisionError: string | null;
  // The bucket whose tooltip each stacked chart shows (by chart id), from the pointer or the
  // keyboard; kept in state so a live re-render does not close it.
  tips: Record<string, number>;
}

const data = {
  dashboard: resource((state: State) => dashboardPath(state), { validate: readDashboard }),
  // Each `active-runs` event of the admin stream is a complete snapshot's invalidation: read it.
  runs: resource("/api/active-runs", { validate: readActiveRuns, live: "active-runs" }),
  approvals: resource("/api/approvals", { validate: readApprovals }),
  // Only the engine manifests, for which harness each license belongs to.
  engines: resource("/api/settings", { validate: readEngineManifests }),
};
type Ctx = PageContext<State, typeof data>;

const REFRESH_ICON = () => svg("svg", { attrs: { viewBox: "0 0 24 24", width: 15, height: 15, fill: "none", stroke: "currentColor", "stroke-width": 2,
  "stroke-linecap": "round", "stroke-linejoin": "round" }, aria: { hidden: true } },
  svg("path", { attrs: { d: "M21 12a9 9 0 1 1-2.64-6.36" } }), svg("path", { attrs: { d: "M21 3v6h-6" } }));

function choice(id: string, action: string, title: string, label: string | null, value: string, options: readonly [string, string][]): Child {
  return h("select", { class: "dash-range", attrs: { id, title }, aria: { label }, dataset: { action } },
    options.map(([option, text]) => h("option", { attrs: { value: option, selected: option === value } }, text)));
}

const visibleRuns = (ctx: Ctx) => activeRunsFor(ctx.data.runs.value?.runs ?? [], ctx.state.harness, ctx.data.engines.value);

function kpiRow(ctx: Ctx, answer: DashboardAnswer): Child {
  return h("div", { class: "kpi-row" }, kpis(answer, visibleRuns(ctx).length, harnessEntries(ctx.data.engines.value)).map(kpi => {
    const link = Boolean(kpi.view || kpi.action);
    return h("div", {
      class: ["kpi", link && "kpi-link"],
      attrs: link ? { role: "button", tabindex: 0 } : undefined,
      dataset: kpi.view ? { action: "goto", goto: kpi.view } : kpi.action ? { action: kpi.action } : undefined,
    },
    h("div", { class: "kpi-label" }, kpi.label),
    h("div", { class: ["kpi-value", kpi.cost && "cost"], dataset: kpi.liveActive ? { liveActive: "value" } : undefined }, kpi.value),
    h("div", { class: "kpi-sub", dataset: kpi.liveActive ? { liveActive: "sub" } : undefined }, kpi.sub));
  }));
}

function card(title: string, peak: string, ...children: Child[]): HTMLElement {
  return h("div", { class: "chart-card" }, h("div", { class: "chart-title" }, h("h3", null, title), h("span", { class: "chart-peak" }, peak)), ...children);
}

function body(ctx: Ctx, answer: DashboardAnswer, host: OverviewHost): Child {
  const t = answer.totals;
  const chart = chartData(answer);
  const { series, keys, unit } = chart;
  const per = UNIT_WORD[unit] || "day";
  const axis: [string, string] = series.length ? [bucketLabel(series[0].key, unit), bucketLabel(series[series.length - 1].key, unit)] : ["", ""];
  const peakOf = (metric: "runs" | "tokens") => series.reduce((max, point) => Math.max(max, Number(point[metric]) || 0), 0);
  // The bucket that holds the highest cost dates the cost chart's peak.
  const costPeak = series.reduce<DashboardPoint | null>((best, point) => (best && (best.cost || 0) >= (point.cost || 0) ? best : point), null);
  const costPeakLabel = costPeak && (costPeak.cost || 0) > 0 ? `peak ${usd(costPeak.cost)}${costPeak.key ? " · " + bucketLabel(costPeak.key, unit) : ""}` : "no value yet";

  const users = answer.byUser.slice(0, DASH_TOP_N);
  // A direct message arrives as its "dm-<person>" slug: name it after the person when known.
  const channels = answer.byChannel.slice(0, DASH_TOP_N).map(channel => {
    if (channel.name.startsWith("dm-")) {
      const name = host.userName?.(channel.name.slice(3)) || "";
      if (name) return { ...channel, name: `${name} (DM)` };
    }
    return channel;
  });
  const origins = answer.origins.map(origin => ({ ...origin, name: ORIGIN_LABEL[origin.origin] || origin.origin }));
  const assumedRuns = t.assumedRuns || 0;

  return [
    answer.historyDays ? h("p", { class: "hint" }, `Free cost-tracking history covers the last ${count(answer.historyDays)} days. Enterprise includes unlimited history.`) : null,
    kpiRow(ctx, answer),
    h("div", { attrs: { id: "dash-approvals" } }, approvalsCard(ctx.data.approvals.status === "error" ? undefined : ctx.data.approvals.value, new Set(ctx.state.deciding), Date.now())),
    h("div", { class: "dash-legend" }, modelLegend(keys, chart.noModel)),
    h("div", { class: "dash-grid" },
      stackedChartCard(chart, { id: "cost", title: `Token est. cost per ${per}`, metric: "cost", peak: costPeakLabel, axis, format: "usd", grid: true }, ctx.state.tips.cost),
      stackedChartCard(chart, { id: "runs", title: "Runs", metric: "runs", peak: `peak ${count(peakOf("runs"))}`, axis, format: "num" }, ctx.state.tips.runs),
      stackedChartCard(chart, { id: "tokens", title: "Tokens", metric: "tokens", peak: `peak ${compact(peakOf("tokens"))}`, axis, format: "compact" }, ctx.state.tips.tokens),
      card("Where usage came from", `${origins.length} source${origins.length === 1 ? "" : "s"}`,
        barList(origins, origin => origin.cost || 0,
          origin => [h("span", null, usd(origin.cost)), h("span", null, `${count(origin.runs)} turns`), h("span", null, `${compact(origin.tokens)} tokens`)],
          "#91c9ce", "No usage in this window.", { keys, metric: "cost" }),
        note("ov-note", externalScanNote(answer.externalScan)))),
    h("div", { class: "dash-stack" },
      card("Models — token cost & usage", `${count(answer.models.length)} model${answer.models.length === 1 ? "" : "s"}`,
        modelList(answer.models, chart.colors),
        assumedRuns > 0 ? note("ov-note", `${count(assumedRuns)} run(s) recorded no model and are charted under the fallback for their engine (Settings → Agent defaults). Their cost is what was actually recorded; only the model is assumed.`) : null),
      card("Channels — runs, token cost & tokens", "three bars per channel, split by model",
        channelBars(channels, keys),
        moreNote(answer.byChannel.length - channels.length)),
      card("Runs per user", `${users.length} of ${count(t.users)}`,
        barList(users, user => user.runs,
          user => [h("span", null, `${count(user.runs)} runs`), h("span", null, `${compact(user.tokens)} tokens`), h("span", null, `${usd(user.cost)} est.`)],
          "#91c9ce", "No user activity yet.", { keys, metric: "runs" }),
        moreNote(answer.byUser.length - users.length)),
      card("Top skills — usage", "last 30 days",
        barList(answer.topSkills.slice(0, 10), skill => skill.uses, skill => `${count(skill.uses)} uses`, "#6ea6a1", "No skill usage yet."))),
  ];
}

// The turns being processed right now, in the chosen harness.
function activeDialog(ctx: Ctx): HTMLElement {
  const runs = ctx.data.runs;
  const now = Date.now();
  const list = visibleRuns(ctx);
  return h("dialog", { class: "modal-card session-card ov-dialog", attrs: { id: "active-modal" }, aria: { labelledby: "active-title" }, dataset: { action: "backdrop" } },
    h("div", { class: "session-head" },
      h("h3", { attrs: { id: "active-title" } }, "Active sessions"),
      h("button", { class: "ghost icon-btn", attrs: { id: "active-close", type: "button", title: "Close" }, aria: { label: "Close" }, dataset: { action: "close-active" } }, "✕")),
    h("div", { class: "sess-detail", attrs: { id: "active-body" } }, runs.status === "error"
      ? h("p", { class: "hint" }, `Couldn't load active sessions: ${runs.error?.message ?? ""}`)
      : list.length
        ? list.map(run => {
          const row = activeRow(run, now);
          return h("div", { class: "active-item" },
            h("span", { class: "active-main" },
              h("span", { class: "conv" }, h("strong", null, row.conversation), ` · ${row.who}`),
              h("span", { class: "active-runtime" }, row.runtime)),
            h("span", { class: "since" }, row.since));
        })
        : h("p", { class: "hint" }, "No sessions are running right now.")));
}

function view(ctx: Ctx, host: OverviewHost): Child {
  const { state } = ctx;
  const dashboard = ctx.data.dashboard;
  return [
    h("div", { class: "view-head dash-head" },
      h("div", null, h("h2", null, "Overview"),
        h("p", { class: "hint" }, "Usage on this gateway — every interactive, scheduled and background run, plus engine sessions driven outside chat.")),
      h("div", { class: "dash-tools" },
        choice("dash-harness", "harness", "Harness", "Harness", state.harness, harnessChoices(ctx.data.engines.value)),
        choice("dash-source", "source", "Where the usage came from", "Usage source", state.source, SOURCES),
        choice("dash-range", "range", "Date range", null, state.range, RANGES),
        h("button", { class: "ghost icon-btn", attrs: { id: "dash-refresh", type: "button", title: "Refresh" }, aria: { label: "Refresh" }, dataset: { action: "refresh" } }, REFRESH_ICON()))),
    h("div", { attrs: { id: "dash-body" } }, dashboard.status === "error"
      ? h("p", { class: "hint" }, `Couldn't load dashboard: ${dashboard.error?.message ?? ""}`)
      : dashboard.value ? body(ctx, dashboard.value, host) : "Loading…"),
    activeDialog(ctx),
    decisionErrorDialog(state.decisionError),
  ];
}

// The Overview reads its rollups, the running turns and the approvals again (the engine manifests
// are kept for the tab).
const reload = (ctx: Ctx) => Promise.all([ctx.refresh("dashboard"), ctx.refresh("runs"), ctx.refresh("approvals")]).then(() => undefined);

const dialog = (ctx: Ctx, id: string) => ctx.root.querySelector<HTMLDialogElement>(`dialog#${id}`);

let ticker: ReturnType<typeof setInterval> | null = null;
function stopTicking(): void {
  if (ticker !== null) clearInterval(ticker);
  ticker = null;
}

// The live list: its clocks tick each second while it is open, and it is read once more on open.
function openActive(ctx: Ctx): void {
  const modal = dialog(ctx, "active-modal");
  if (!modal) return;
  if (!modal.open) modal.showModal();
  modal.querySelector<HTMLButtonElement>("#active-close")?.focus();
  stopTicking();
  ticker = setInterval(() => ctx.set({ tick: Date.now() }), 1_000);
  void ctx.refresh("runs");
}

// Decide one approval or busy-thread choice, exactly as its card's button would.
async function decide(ctx: Ctx, action: ActionEvent): Promise<void> {
  const id = action.data.id ?? "";
  if (!id) return;
  const row = action.element.closest("[data-approval-row]");
  ctx.set(state => ({ deciding: [...state.deciding, id] }));
  try {
    if (action.name === "decide") {
      // One row carries at most one scope select.
      const scope = row?.querySelector<HTMLSelectElement>("[data-approval-scope]")?.value || "once";
      await ctx.api.post(approvalPath(id), { decision: action.data.decision === "approve" ? "approve" : "deny", scope });
    } else {
      await ctx.api.post(threadChoicePath(id), { choice: action.data.choice });
    }
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "ui_reload_required" && !ctx.signal.aborted) {
      ctx.set({ decisionError: (error as Error)?.message || String(error) });
      queueMicrotask(() => { const modal = dialog(ctx, "ov-approval-error"); if (modal && !modal.open) modal.showModal(); });
    }
  } finally {
    ctx.set(state => ({ deciding: state.deciding.filter(entry => entry !== id) }));
  }
  await ctx.refresh("approvals");
}

// Shown: the admin shell's section of this view is the active one.
const shown = (root: Element) => !root.classList.contains("view") || root.classList.contains("active");

function overviewPage(host: OverviewHost) {
  const scope = (field: "range" | "harness" | "source") => (ctx: Ctx, action: ActionEvent) => {
    ctx.set({ [field]: action.value } as Partial<State>);
    void reload(ctx);
  };
  return definePage({
    id: "dashboard",
    data,
    initial: { range: "last30", harness: "all", source: "all", tick: 0, deciding: [], decisionError: null, tips: {} } as State,
    view: ctx => view(ctx, host),
    actions: {
      range: scope("range"),
      harness: scope("harness"),
      source: scope("source"),
      refresh: ctx => { void reload(ctx); },
      goto: (_ctx, action) => { if (action.data.goto) host.openView?.(action.data.goto); },
      active: ctx => openActive(ctx),
      "close-active": ctx => dialog(ctx, "active-modal")?.close(),
      decide: (ctx, action) => decide(ctx, action),
      choose: (ctx, action) => decide(ctx, action),
      "close-error": ctx => dialog(ctx, "ov-approval-error")?.close(),
      // A click on a dialog's backdrop (outside its card) closes it.
      backdrop: (_ctx, action) => {
        const event = action.event as MouseEvent;
        if (event.target !== action.element) return;
        const box = action.element.getBoundingClientRect();
        const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) (action.element as HTMLDialogElement).close();
      },
    },
    enter(ctx) {
      const { root, signal } = ctx;
      const chart = () => (ctx.data.dashboard.value ? chartData(ctx.data.dashboard.value) : null);
      const hostOf = (target: EventTarget | null) => {
        const node = target as Node | null;
        return node?.nodeType === Node.ELEMENT_NODE ? (node as Element).closest<HTMLElement>(".spark-hover") : null;
      };
      // The bucket each chart's tooltip shows (page state, read by the arrow keys); the state
      // changes only when the bucket does, so a pointer moving within one bucket renders nothing.
      const idOf = (element: HTMLElement) => element.dataset.stack ?? "";
      const current = (element: HTMLElement): number | undefined => ctx.state.tips[idOf(element)];
      const show = (element: HTMLElement, index: number) => {
        const n = chart()?.series.length ?? 0;
        if (!n) return;
        const at = Math.max(0, Math.min(n - 1, index));
        if (current(element) !== at) ctx.set(state => ({ tips: { ...state.tips, [idOf(element)]: at } }));
      };
      const hide = (element: HTMLElement) => {
        if (current(element) === undefined) return;
        ctx.set(state => { const tips = { ...state.tips }; delete tips[idOf(element)]; return { tips }; });
      };
      // Crosshair and tooltip for the stacked time charts: pointer-driven and keyboard-reachable
      // (the chart is focusable and the arrow keys step buckets), so the reading is not mouse-only.
      root.addEventListener("pointermove", event => {
        const element = hostOf(event.target);
        const n = chart()?.series.length ?? 0;
        if (!element || !n) return;
        const rect = element.getBoundingClientRect();
        if (!rect.width) return;
        show(element, Math.floor((((event as PointerEvent).clientX - rect.left) / rect.width) * n));
      }, { signal });
      root.addEventListener("pointerout", event => {
        const element = hostOf(event.target);
        const into = (event as PointerEvent).relatedTarget;
        if (element && !(into instanceof Node && element.contains(into))) hide(element);
      }, { signal });
      root.addEventListener("focusin", event => {
        const element = hostOf(event.target);
        if (element && event.target === element) show(element, current(element) ?? (chart()?.series.length ?? 0) - 1);
      }, { signal });
      root.addEventListener("focusout", event => {
        const element = hostOf(event.target);
        if (element && event.target === element) hide(element);
      }, { signal });
      root.addEventListener("keydown", event => {
        const key = (event as KeyboardEvent).key;
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (!target) return;
        // A KPI that drills in answers Enter and Space as a click.
        if (target.matches(".kpi-link") && (key === "Enter" || key === " ")) {
          event.preventDefault();
          target.click();
          return;
        }
        if (!target.matches(".spark-hover")) return;
        const n = chart()?.series.length ?? 0;
        const at = current(target);
        if (key === "ArrowLeft") { event.preventDefault(); show(target, (at === undefined ? n : at) - 1); }
        else if (key === "ArrowRight") { event.preventDefault(); show(target, (at ?? -1) + 1); }
        else if (key === "Escape") hide(target);
      }, { signal });
      // A dialog's `close` does not bubble: the live list stops ticking when it closes.
      root.addEventListener("close", event => { if ((event.target as Element)?.id === "active-modal") stopTicking(); }, { capture: true, signal });
      // Hidden (another view, Back): an open dialog closes, or its hidden modal would leave the rest
      // of the admin inert.
      const closeAll = () => { for (const open of root.querySelectorAll<HTMLDialogElement>("dialog[open]")) open.close(); stopTicking(); };
      let wasShown = shown(root);
      const observer = new MutationObserver(() => {
        const now = shown(root);
        if (now === wasShown) return;
        wasShown = now;
        if (!now) closeAll();
      });
      observer.observe(root, { attributes: true, attributeFilter: ["class"] });
      signal.addEventListener("abort", () => { observer.disconnect(); closeAll(); }, { once: true });
    },
  });
}

export interface MountedOverview {
  refresh(): Promise<void>;
  // The page is shown again: read it afresh.
  shown(): Promise<void>;
  unmount(): void;
}

export function mountAdmin(root: Element, surface: Surface, host: OverviewHost = {}): MountedOverview {
  const mounted = mountPage(root, overviewPage(host), surface);
  return { refresh: () => reload(mounted.ctx), shown: () => reload(mounted.ctx), unmount: () => mounted.unmount() };
}

