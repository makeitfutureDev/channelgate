// The admin Overview's pure half: reading the three answers, the legacy number formats, the
// per-model colour and stacking rules, the chart geometry, the KPI tiles and the notes. No DOM, so
// it is tested in Node as well (test/ui-admin-overview.test.ts); ../dashboard.ts and ./charts.ts
// draw what it computes.
import type {
  ActiveRun, ActiveRunsAnswer, ApprovalsAnswer, DashboardAnswer, DashboardModel, DashboardPoint, ExternalScan, ModelSplit,
  PendingApproval, PendingThreadChoice,
} from "../../contracts/dashboard.ts";
import { type EngineManifest, type HarnessEntry, harnessEntries } from "../../views/engine-names.ts";

// ---------------------------------------------------------------------------------------------
// Reading the answers. Each keeps only what the page shows; a missing list is an empty one.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const records = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

export function readDashboard(value: unknown): DashboardAnswer {
  if (!isRecord(value)) throw new TypeError("The dashboard answer is not an object");
  return {
    start: text(value.start),
    end: text(value.end),
    unit: text(value.unit) || "day",
    totals: isRecord(value.totals) ? value.totals : {},
    series: records(value.series).map(point => ({ ...point, key: text(point.key) })) as unknown as DashboardPoint[],
    models: records(value.models).map(model => ({ ...model, model: text(model.model), label: text(model.label) || text(model.model) })) as unknown as DashboardModel[],
    byUser: records(value.byUser).map(row => ({ ...row, name: text(row.name) || text(row.userId), runs: num(row.runs) })) as unknown as DashboardAnswer["byUser"],
    byChannel: records(value.byChannel).map(row => ({ ...row, name: text(row.name) || text(row.slug) || text(row.channelId), runs: num(row.runs) })) as unknown as DashboardAnswer["byChannel"],
    topSkills: records(value.topSkills).map(row => ({ ...row, name: text(row.name) || text(row.slug), uses: num(row.uses) })) as unknown as DashboardAnswer["topSkills"],
    origins: records(value.origins).map(row => ({ ...row, origin: text(row.origin) })) as unknown as DashboardAnswer["origins"],
    externalScan: isRecord(value.externalScan) ? value.externalScan as ExternalScan : null,
    historyDays: typeof value.historyDays === "number" && value.historyDays > 0 ? value.historyDays : null,
  };
}

export function readActiveRuns(value: unknown): ActiveRunsAnswer {
  if (!isRecord(value)) throw new TypeError("The active sessions answer is not an object");
  return { runs: records(value.runs) as unknown as ActiveRun[] };
}

export function readApprovals(value: unknown): ApprovalsAnswer {
  if (!isRecord(value)) throw new TypeError("The approvals answer is not an object");
  const withId = (row: Record<string, unknown>) => typeof row.id === "string" && row.id !== "";
  return {
    approvals: records(value.approvals).filter(withId).map(row => ({ ...row, scopes: Array.isArray(row.scopes) ? row.scopes.filter(scope => typeof scope === "string") : [] })) as unknown as PendingApproval[],
    threadChoices: records(value.threadChoices).filter(withId) as unknown as PendingThreadChoice[],
  };
}

// ---------------------------------------------------------------------------------------------
// Numbers, as the legacy Overview wrote them.

// Whole dollars from $100, two decimals for ordinary amounts, four below a dollar.
export function usd(value: unknown): string {
  if (value === null || value === undefined) return "—";
  const amount = Number(value);
  if (Math.abs(amount) >= 100) return "$" + Math.round(amount).toLocaleString();
  if (Math.abs(amount) >= 1) return "$" + amount.toFixed(2);
  return "$" + amount.toFixed(4);
}
export const count = (value: unknown) => Number(value || 0).toLocaleString();
// "820 ms" · "4.3 s" · "2m 05s"; nothing measured is an em dash.
export function duration(value: unknown): string {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return Math.round(ms) + " ms";
  const s = ms / 1000;
  if (s < 60) return s.toFixed(1) + " s";
  const m = Math.floor(s / 60);
  return `${m}m ${String(Math.round(s - m * 60)).padStart(2, "0")}s`;
}
// "950", "12k", "4.5M", "2B".
export function compact(value: unknown): string {
  const n = Number(value || 0);
  if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1).replace(/\.0$/, "") + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, "") + "k";
  return String(Math.round(n));
}

export type ChartFormat = "usd" | "num" | "compact";
export const FORMATS: Readonly<Record<ChartFormat, (value: number) => string>> = { usd, num: count, compact };

// A bucket key on the axis and in the tooltip: hour "14:00", day "Jul 3", month "Jul 26".
export function bucketLabel(key: string, unit: string): string {
  if (!key) return "";
  if (unit === "hour") return key.slice(11) + ":00";
  if (unit === "month") return new Date(key + "-01T00:00:00Z").toLocaleDateString(undefined, { month: "short", year: "2-digit" });
  return new Date(key + "T00:00:00Z").toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
export const UNIT_WORD: Readonly<Record<string, string>> = { hour: "hour", day: "day", month: "month" };

// ---------------------------------------------------------------------------------------------
// The filters, as the legacy toolbar offered them.

export const DASH_TOP_N = 12;
// The harness filter: every harness the engine manifests name, a Beta one marked so. Its scope is
// the harness's bucket on the server (its own id and its licenses), the same as its cost card.
export function harnessChoices(manifests: readonly EngineManifest[] | null | undefined): [string, string][] {
  return [["all", "All harnesses"], ...harnessEntries(manifests).map(({ id, label, beta }): [string, string] => [id, beta ? `${label} (Beta)` : label])];
}
export const SOURCES: readonly [string, string][] = [["all", "Gateway + outside"], ["gateway", "Chat gateway only"], ["external", "Outside the gateway"]];
export const RANGES: readonly [string, string][] = [
  ["today", "Today"], ["last7", "Last 7 days"], ["last30", "Last 30 days"], ["month", "This month"], ["lastmonth", "Last month"],
  ["year", "This year"], ["lastyear", "Last year"],
];

export interface Scope { range: string; harness: string; source: string }

export const dashboardPath = (scope: Scope) =>
  `/api/dashboard?range=${encodeURIComponent(scope.range)}&harness=${encodeURIComponent(scope.harness)}&source=${encodeURIComponent(scope.source)}`;

// ---------------------------------------------------------------------------------------------
// The turns running now, in the chosen harness. A run counts under its harness whichever license
// it is on; the manifest says which that is.

const harnessOf = (manifest: EngineManifest | undefined) => String(manifest?.harness || manifest?.cli || manifest?.id || "");

export function activeRunsFor(runs: readonly ActiveRun[], harness: string, manifests: readonly EngineManifest[] | undefined): ActiveRun[] {
  if (harness === "all") return [...runs];
  const list = manifests ?? [];
  const harnessOfRun = (run: ActiveRun) => harnessOf(list.find(manifest => manifest.id === run.engine));
  return runs.filter(run => String(run.engine || run.engineName || "").toLowerCase() === harness || harnessOfRun(run) === harness);
}

export interface ActiveRow { conversation: string; who: string; runtime: string; since: string }

export function activeRow(run: ActiveRun, now: number): ActiveRow {
  return {
    conversation: run.channelName || run.slug || "?",
    who: run.authorName || run.authorId || "?",
    runtime: [run.engineName || run.engine, run.modelName || run.model].filter(Boolean).join(" · ") || "Resolving runtime…",
    since: run.startedAt ? `running ${duration(now - run.startedAt)}` : "running",
  };
}

export const activeSub = (count: number) => (count ? "running now — view" : "none running now");

// ---------------------------------------------------------------------------------------------
// The KPI tiles. Some drill in: value, runs and tokens open the Activity run history (a view),
// "Active sessions" opens the live list (an action). "Active users" is a plain read-only tile.

export interface Kpi {
  label: string;
  value: string;
  sub: string;
  cost?: boolean;
  view?: string;
  action?: "active";
  liveActive?: boolean;
}

// Where a harness's cost comes from, under its card.
const COST_BASIS: Readonly<Record<string, string>> = { reported: "provider-reported", estimated: "Standard API estimate", none: "" };
export const COST_NOT_REPORTED = "cost not reported";

// One cost card per harness in the answer's harnessCost, named from the harness list. A harness
// that used tokens in the window but none of whose runs carries a cost reads "cost not reported",
// with its tokens, never $0; a harness that did not run reads its $0 like any other. A harness with
// no license that can run (only its template is listed) and nothing in the window has no card. An
// older answer without harnessCost still has its two fixed fields.
function harnessCostKpis(t: DashboardAnswer["totals"], harnesses: readonly HarnessEntry[]): Kpi[] {
  const costs = t.harnessCost ?? { claude: num(t.claudeCost), codex: num(t.codexCost) };
  return Object.entries(costs).flatMap(([id, cost]) => {
    const used = t.harnessTokens ? num(t.harnessTokens[id]) > 0 : false;
    const entry = harnesses.find(item => item.id === id);
    if (entry?.licensed === false && !used && !num(cost)) return [];
    const priced = !(used && t.harnessPricedRuns && num(t.harnessPricedRuns[id]) === 0);
    const tokens = t.harnessTokens ? `${compact(t.harnessTokens[id])} tokens` : "";
    const sub = [priced ? COST_BASIS[t.harnessCostBasis?.[id] ?? ""] ?? "" : "", tokens].filter(Boolean).join(" · ");
    const label = entry?.label || id;
    return [{ label: `${label} Cost`, value: priced ? usd(cost) : COST_NOT_REPORTED, cost: priced, sub, view: "audit" }];
  });
}

export function kpis(answer: DashboardAnswer, activeCount: number, harnesses: readonly HarnessEntry[] = []): Kpi[] {
  const t = answer.totals;
  // Rate-per-day only reads sensibly for multi-day ranges; for Today it is just the total.
  const spanDays = Math.max(1, (Date.parse(answer.end) - Date.parse(answer.start)) / 86400000 || 0);
  const multiDay = spanDays >= 1.5;
  const runs = num(t.runs), cost = num(t.cost);
  const avgCost = runs ? cost / runs : 0;
  const pricingCoverage = t.unpricedRuns ? `${count(t.unpricedRuns)} runs unpriced` : "all runs priced";
  const outsideShare = cost > 0 ? Math.round((num(t.externalCost) / cost) * 100) : 0;
  return [
    { label: "Token Est Cost", value: usd(t.cost), cost: true, sub: multiDay ? `≈ ${usd(cost / spanDays)}/day · ${pricingCoverage}` : pricingCoverage, view: "audit" },
    ...harnessCostKpis(t, harnesses),
    // What was spent on these engines WITHOUT going through a conversation. Zero is a real answer,
    // so the tile is always shown.
    { label: "Outside the gateway", value: usd(t.externalCost), cost: true, sub: `${count(t.externalSessions || 0)} session${t.externalSessions === 1 ? "" : "s"} · ${outsideShare}% of spend` },
    { label: "Runs", value: count(t.runs), sub: multiDay ? `≈ ${(runs / spanDays).toFixed(1)}/day · ${usd(avgCost)} avg value` : `${usd(avgCost)} avg value`, view: "audit" },
    { label: "Active users", value: count(t.users), sub: `across ${count(t.channels)} channels` },
    { label: "Active sessions", value: count(activeCount), sub: activeSub(activeCount), action: "active", liveActive: true },
    { label: "Tokens", value: compact(t.tokens), sub: `${compact(t.tokensIn)} in · ${compact(t.tokensOut)} out`, view: "audit" },
  ];
}

// ---------------------------------------------------------------------------------------------
// Per-model stacking.
//
// Eight categorical hues, stepped for the admin surface (--panel #1e3535) and validated as a set:
// lightness band, chroma floor, adjacent CVD separation, normal-vision separation and 3:1 contrast
// all pass (scripts/validate_palette.js from the dataviz skill). The order is the colourblind-safety
// mechanism, not decoration: re-ordering or substituting a hue means re-running that validator.
// MODEL_OTHER is deliberately NOT a ninth category: it is the neutral every series past the
// seventh folds into, because a generated hue is how a stacked chart stops being readable.
export const MODEL_PALETTE = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#48a02b", "#9085e9", "#e66767"];
export const MODEL_OTHER = "#7a9294";
export const MODEL_OTHER_KEY = "__other__";
// How many models get their own band. Seven leaves a slot for "Other"; the Models card still lists
// every model, so nothing is hidden, it just stops being its own colour.
export const MODEL_STACK_MAX = 7;

// Colour belongs to the MODEL, not to its rank in the current window: switching range, harness or
// source never repaints a series that survived the filter. The slot comes from the model id itself
// (a stable string hash), and a collision inside one chart walks to the next free slot, assigned in
// id order, so the same models always draw the same way.
export function modelColorMap(models: readonly string[]): Map<string, string> {
  const hash = (value: string) => {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) {
      h ^= value.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % MODEL_PALETTE.length;
  };
  const taken = new Set<number>();
  const map = new Map<string, string>();
  for (const model of models.slice(0, MODEL_STACK_MAX).sort()) {
    let slot = hash(model || "?");
    while (taken.has(slot)) slot = (slot + 1) % MODEL_PALETTE.length;
    taken.add(slot);
    map.set(model, MODEL_PALETTE[slot]);
  }
  map.set(MODEL_OTHER_KEY, MODEL_OTHER);
  return map;
}

export interface StackKey { key: string; label: string; color: string; rest?: string[] }
export type Metric = "cost" | "runs" | "tokens";

// The models a stacked chart draws, largest first, plus "Other" when there are more. The chart,
// the legend and the tooltip all read this one list.
export function stackKeys(models: readonly DashboardModel[], colors: ReadonlyMap<string, string>): StackKey[] {
  const top = models.slice(0, MODEL_STACK_MAX);
  const keys: StackKey[] = top.map(model => ({ key: model.model, label: model.label, color: colors.get(model.model) || MODEL_OTHER }));
  if (models.length > top.length) {
    keys.push({ key: MODEL_OTHER_KEY, label: `Other (${models.length - top.length})`, color: MODEL_OTHER, rest: models.slice(top.length).map(model => model.model) });
  }
  return keys;
}

// One stack key's value in a row, folding every model past the cap into "Other".
export function stackValue(row: ModelSplit, entry: StackKey, metric: Metric): number {
  const models = row.models || {};
  if (!entry.rest) return Number(models[entry.key]?.[metric]) || 0;
  return entry.rest.reduce((total, model) => total + (Number(models[model]?.[metric]) || 0), 0);
}

// A row counts every run, and a run that ended before a model answered (refused, failed at
// start) belongs to no model: the answer's model list leaves the empty model out, so the stack
// keys add up to less than the row's own count. What they leave out is drawn and named as its own
// part, "No model recorded", in the neutral, so every chart, tooltip and bar adds up to the row's
// total. Cost has no such part: a priced run always has a model, and a sub-cent gap there is
// rounding, not a run.
export const NO_MODEL_LABEL = "No model recorded";
export function noModelRest(row: Partial<Record<Metric, number>>, split: number, metric: Metric): number {
  if (metric === "cost") return 0;
  const rest = Math.round((Number(row[metric]) || 0) - split);
  return rest >= 1 ? rest : 0;
}

// What every chart of one answer shares: the series, the keys and the colours.
// `noModel`: some bucket holds runs or tokens no model accounts for, so the legend names that part.
export interface ChartData { series: DashboardPoint[]; keys: StackKey[]; colors: Map<string, string>; unit: string; noModel: boolean }
const chartCache = new WeakMap<DashboardAnswer, ChartData>();
export function chartData(answer: DashboardAnswer): ChartData {
  let data = chartCache.get(answer);
  if (!data) {
    const colors = modelColorMap(answer.models.map(model => model.model));
    const keys = stackKeys(answer.models, colors);
    const noModel = answer.series.some(point => (["runs", "tokens"] as const).some(metric =>
      noModelRest(point, keys.reduce((sum, entry) => sum + stackValue(point, entry, metric), 0), metric) > 0));
    data = { series: answer.series, keys, colors, unit: answer.unit, noModel };
    chartCache.set(answer, data);
  }
  return data;
}

// ---------------------------------------------------------------------------------------------
// Chart geometry. A stacked chart is a 300-wide viewBox of `height`, one column per time bucket,
// centred within its bucket so the hover target and the visible bar always mean the same bucket.

export const CHART_WIDTH = 300;
export interface Rect { x: number; y: number; width: number; height: number; color: string }

const fixed = (value: number) => Number(value.toFixed(2));

export function columnRects(series: readonly DashboardPoint[], keys: readonly StackKey[], metric: Metric, height: number): Rect[] {
  const n = series.length, pad = 4;
  if (!n || !keys.length) return [];
  const splits = series.map(point => keys.reduce((sum, entry) => sum + stackValue(point, entry, metric), 0));
  const rests = series.map((point, i) => noModelRest(point, splits[i], metric));
  const max = Math.max(1e-9, ...splits.map((split, i) => split + rests[i]));
  const ys = (v: number) => height - pad - (v / max) * (height - pad * 2);
  const step = CHART_WIDTH / n;
  const width = Math.max(1, step - Math.min(2, step * 0.2));
  const running = new Array<number>(n).fill(0);
  const rects: Rect[] = [];
  for (const entry of keys) {
    for (let i = 0; i < n; i++) {
      const value = stackValue(series[i], entry, metric);
      if (value <= 0) continue;
      const bottom = ys(running[i]);
      running[i] += value;
      const top = ys(running[i]);
      rects.push({ x: fixed(i * step + (step - width) / 2), y: fixed(top), width: fixed(width), height: fixed(bottom - top), color: entry.color });
    }
  }
  // The runs no model accounts for, on top of each column, in the neutral.
  for (let i = 0; i < n; i++) {
    if (!rests[i]) continue;
    const bottom = ys(running[i]);
    running[i] += rests[i];
    const top = ys(running[i]);
    rects.push({ x: fixed(i * step + (step - width) / 2), y: fixed(top), width: fixed(width), height: fixed(bottom - top), color: MODEL_OTHER });
  }
  return rects;
}

// The two faint gridlines of the cost chart, at a third and two thirds of its height.
export const gridLines = (height: number) => [1, 2].map(k => Number(((height * k) / 3).toFixed(1)));

// The tooltip of one bucket: its label, its total and each model in it, largest first.
export interface BucketTip { label: string; total: string; rows: { label: string; color: string; value: string }[]; empty: string }
export function bucketTip(data: ChartData, index: number, metric: Metric, format: ChartFormat): BucketTip | null {
  const point = data.series[index];
  if (!point) return null;
  const fmt = FORMATS[format] ?? FORMATS.num;
  const rows: { entry: { label: string; color: string }; value: number }[] = data.keys
    .map(entry => ({ entry, value: stackValue(point, entry, metric) }))
    .filter(row => row.value > 0);
  const rest = noModelRest(point, rows.reduce((sum, row) => sum + row.value, 0), metric);
  if (rest) rows.push({ entry: { label: NO_MODEL_LABEL, color: MODEL_OTHER }, value: rest });
  rows.sort((a, b) => b.value - a.value);
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  return {
    label: bucketLabel(point.key, data.unit),
    total: fmt(total),
    rows: rows.map(row => ({ label: row.entry.label, color: row.entry.color, value: fmt(row.value) })),
    empty: `nothing in this ${data.unit}`,
  };
}

// One bar split by model, in the SAME key order every bar uses, so a colour reads as one legend
// across the whole page. Null when the row has nothing for these keys.
export interface BarStack {
  parts: { label: string; color: string; share: string; value: string }[];
  metricName: string;
  total: string;
  // The bar's accessible name: what it is, the total, and every part.
  label: string;
}
const METRIC_NAMES: Readonly<Record<Metric, string>> = { cost: "Token cost", tokens: "Tokens", runs: "Runs" };
// The readout says the row's total, as the figure beside the bar does, and names the runs no model
// accounts for (noModelRest above).
export function barStack(row: ModelSplit & { name?: string } & Partial<Record<Metric, number>>, keys: readonly StackKey[], metric: Metric): BarStack | null {
  const parts = keys.map(entry => ({ entry: { label: entry.label, color: entry.color }, value: stackValue(row, entry, metric) })).filter(part => part.value > 0);
  const split = parts.reduce((sum, part) => sum + part.value, 0);
  if (!split) return null;
  const rest = noModelRest(row, split, metric);
  if (rest) parts.push({ entry: { label: NO_MODEL_LABEL, color: MODEL_OTHER }, value: rest });
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  const format = metric === "cost" ? usd : metric === "tokens" ? compact : count;
  const metricName = METRIC_NAMES[metric] || metric;
  return {
    parts: parts.map(part => ({ label: part.entry.label, color: part.entry.color, share: `${((part.value / total) * 100).toFixed(2)}%`, value: format(part.value) })),
    metricName,
    total: format(total),
    label: `${row.name || "Usage"}, ${metricName}: ${format(total)}. ${parts.map(part => `${part.entry.label}: ${format(part.value)}`).join(", ")}`,
  };
}

// A bar's length: at least 2% so a small value still shows.
export const barPercent = (value: number, max: number) => Math.max(2, (value / max) * 100);

// ---------------------------------------------------------------------------------------------
// Where usage came from.
//
// How a session was driven. "Headless" is the one that needs saying out loud: a scripted
// `claude -p` / `codex exec` is indistinguishable on disk from the gateway's own invocation, so a
// row there means "not one of ours, but driven the same way", never "a person at a keyboard".
export const ORIGIN_LABEL: Readonly<Record<string, string>> = {
  gateway: "Chat gateway",
  terminal: "Terminal CLI",
  vscode: "VS Code",
  desktop: "Desktop app",
  ssh: "SSH into a container",
  headless: "Headless / scripted",
  other: "Other",
};

// What the outside figure covers, and how much of what was read was recognised as the gateway's
// own work: that second number is what makes the first believable.
export function externalScanNote(scan: ExternalScan | null): string {
  if (!scan) return "Outside-the-gateway usage has not been scanned yet.";
  const parts: string[] = [];
  if (scan.since) parts.push(`Outside usage counted from ${new Date(scan.since).toLocaleString()}.`);
  else if (scan.trackingStartedAt) parts.push(`Outside usage covers all engine history on this host (first scanned ${new Date(scan.trackingStartedAt).toLocaleDateString()}).`);
  else parts.push("Outside usage has not been scanned yet.");
  const attributed = Object.entries(scan.attributed || {})
    .filter(([reason]) => !["terminal", "vscode", "desktop", "headless", "ssh", "other", "empty"].includes(reason))
    .reduce((sum, [, n]) => sum + (Number(n) || 0), 0);
  if (attributed) parts.push(`${count(attributed)} session(s) were recognised as the gateway's own and are not counted here.`);
  if (scan.pending) parts.push("A backlog of sessions is still being read.");
  if (scan.errors) parts.push(`${scan.errors} scope(s) could not be read.`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------------------------
// The Models card: cost sets the bar, tokens and runs ride along as text.

export interface ModelBar { name: string; title: string; percent: number; color: string; cost: string; runs: string; tokens: string }
export function modelBars(models: readonly DashboardModel[], colors: ReadonlyMap<string, string>): { rows: ModelBar[]; more: number } {
  const max = Math.max(1e-9, ...models.map(model => model.cost || 0));
  const totalCost = models.reduce((sum, model) => sum + (model.cost || 0), 0);
  const shown = models.slice(0, DASH_TOP_N);
  const rows = shown.map(model => {
    const share = totalCost > 0 ? Math.round(((model.cost || 0) / totalCost) * 100) : 0;
    const where = (model.externalRuns || 0) > 0 ? ` · ${count(model.externalRuns)} outside` : "";
    // Runs charted here because nothing recorded a model for them (Settings → Agent defaults).
    const guessed = (model.assumedRuns || 0) > 0 ? ` · ${count(model.assumedRuns)} assumed` : "";
    // A model can spend without ever heading a run (a Codex subagent, the auto-review pass).
    const runs = (model.runs || 0) > 0 ? `${count(model.runs)} runs${where}${guessed}` : "inside other runs";
    return {
      name: model.label, title: model.model || model.label, percent: barPercent(model.cost || 0, max), color: colors.get(model.model) || MODEL_OTHER,
      cost: `${(model.cost || 0) > 0 ? usd(model.cost) : "unpriced"} · ${share}%`, runs, tokens: `${compact(model.tokens)} tokens`,
    };
  });
  return { rows, more: models.length - shown.length };
}

// ---------------------------------------------------------------------------------------------
// Approvals.

export const SCOPE_LABEL: Readonly<Record<string, string>> = { once: "Once", thread: "This thread", forever: "Forever" };

// How long a request has waited.
export const waited = (iso: string | undefined, now: number) => (iso ? duration(Math.max(0, now - Date.parse(iso))) : "—");

export const approvalSummary = (approval: PendingApproval) =>
  approval.summary ? approval.summary + (approval.summaryTruncated ? "…" : "") : approval.label || "";

export const approvalPath = (id: string) => `/api/approvals/${encodeURIComponent(id)}`;
export const threadChoicePath = (id: string) => `/api/approvals/thread-choice/${encodeURIComponent(id)}`;
