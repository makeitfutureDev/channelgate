// The admin Overview's pure half (ui/admin-pages/dashboard/model.ts) in Node: the assertions the
// legacy Overview's source tests made of public/app.js (test/dashboard-chart-layout.test.js,
// test/dashboard-harness-filter.test.js, test/usage-model-breakdown.test.js), now made of the
// release page, plus its readers, KPIs and notes. The page itself runs in Chromium in
// test/admin-overview-browser.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  activeRow, activeRunsFor, barStack, bucketTip, NO_MODEL_LABEL, chartData, columnRects, compact, dashboardPath, externalScanNote, harnessChoices, kpis,
  MODEL_OTHER, MODEL_OTHER_KEY, MODEL_PALETTE, modelBars, modelColorMap, RANGES, readActiveRuns, readApprovals, readDashboard, SOURCES,
  stackKeys, stackValue, usd,
} from "../ui/admin-pages/dashboard/model.ts";
import * as engineNames from "../ui/views/engine-names.ts";

const source = (name: string) => readFileSync(new URL(`../ui/admin-pages/${name}`, import.meta.url), "utf8");

test("time buckets render separate stacked columns with model segments", () => {
  const keys = [{ key: "a", label: "A", color: "#111111" }, { key: "b", label: "B", color: "#222222" }];
  const series = [
    { key: "2026-12-05", models: { a: { cost: 3 }, b: { cost: 2 } } },
    { key: "2026-12-06", models: { a: { cost: 1 }, b: { cost: 4 } } },
  ];
  const rects = columnRects(series, keys, "cost", 110);
  assert.equal(rects.length, 4);
  assert.deepEqual([...new Set(rects.map((r) => r.x))], [1, 151]);
  assert.ok(rects.every((r) => r.width < 150 && r.height > 0));
  for (const x of [1, 151]) {
    const column = rects.filter((r) => r.x === x);
    assert.deepEqual(column.map((r) => r.color), ["#111111", "#222222"]);
    assert.ok(Math.abs(column.reduce((sum, r) => sum + r.height, 0) - 102) < 0.02);
  }
  assert.deepEqual(columnRects([], keys, "cost", 110), []);
});

test("model bars expose the total and the breakdown in their accessible name and readout", () => {
  const split = barStack({ name: "Test channel", models: { a: { runs: 3 }, b: { runs: 2 } } },
    [{ key: "a", label: "Model A", color: "#111111" }, { key: "b", label: "Model B", color: "#222222" }], "runs")!;
  assert.equal(split.label, "Test channel, Runs: 5. Model A: 3, Model B: 2");
  assert.equal(split.metricName, "Runs");
  assert.equal(split.total, "5");
  assert.deepEqual(split.parts.map((part) => [part.label, part.value, part.share, part.color]),
    [["Model A", "3", "60.00%", "#111111"], ["Model B", "2", "40.00%", "#222222"]]);
  // UI-DASH-02 (QA qa073): a row counts runs that reached no model; the readout says the row's
  // own total, as the figure beside the bar does, and names the rest in the neutral colour.
  const short = barStack({ name: "Busy channel", runs: 8, tokens: 900, cost: 1.5, models: { a: { runs: 3, tokens: 600, cost: 1 }, b: { runs: 2, tokens: 300, cost: 0.5 } } },
    [{ key: "a", label: "Model A", color: "#111111" }, { key: "b", label: "Model B", color: "#222222" }], "runs")!;
  assert.equal(short.total, "8");
  assert.equal(short.label, "Busy channel, Runs: 8. Model A: 3, Model B: 2, No model recorded: 3");
  assert.deepEqual(short.parts.map((part) => [part.label, part.value, part.share, part.color]),
    [["Model A", "3", "37.50%", "#111111"], ["Model B", "2", "25.00%", "#222222"], [NO_MODEL_LABEL, "3", "37.50%", MODEL_OTHER]]);
  // A row whose parts already add up, a cost (a run without a model has none) and a row that
  // names no total of its own keep the breakdown as it was.
  const keys2 = [{ key: "a", label: "Model A", color: "#111111" }, { key: "b", label: "Model B", color: "#222222" }];
  const full = { name: "Busy channel", runs: 5, tokens: 900, cost: 1.75, models: { a: { runs: 3, tokens: 600, cost: 1 }, b: { runs: 2, tokens: 300, cost: 0.5 } } };
  assert.deepEqual(barStack(full, keys2, "runs")!.parts.map((part) => part.label), ["Model A", "Model B"]);
  assert.deepEqual(barStack(full, keys2, "cost")!.parts.map((part) => part.label), ["Model A", "Model B"]);
  assert.equal(barStack(full, keys2, "cost")!.total, "$1.50");
  assert.equal(barStack({ name: "Empty", runs: 4, models: {} }, keys2, "runs"), null, "a row with no model at all keeps its single-colour bar");
  assert.equal(barStack({ name: "Empty", models: {} }, [{ key: "a", label: "A", color: "#111111" }], "cost"), null);
  assert.match(barStack({ models: { a: { cost: 0.5 } } }, [{ key: "a", label: "A", color: "#111" }], "cost")!.label, /^Usage, Token cost: \$0\.5000\./);
  // The page draws the readout from this and shows it on hover and focus (admin stylesheet).
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.bar-hover:hover \.bar-tip, \.bar-hover:focus \.bar-tip \{ display: block; \}/);
});

test("Overview orders four compact cards above Models, Channels, Users and Skills", () => {
  const page = source("dashboard.ts");
  const grid = page.slice(page.indexOf('h("div", { class: "dash-grid" }'), page.indexOf('h("div", { class: "dash-stack" }'));
  const gridOrder = ['id: "cost"', 'id: "runs"', 'id: "tokens"', '"Where usage came from"'].map((label) => grid.indexOf(label));
  assert.ok(gridOrder.every((index) => index >= 0));
  assert.deepEqual([...gridOrder].sort((a, b) => a - b), gridOrder);
  const stack = page.slice(page.indexOf('h("div", { class: "dash-stack" }'));
  const order = ['"Models — token cost & usage"', '"Channels — runs, token cost & tokens"', '"Runs per user"', '"Top skills — usage"'].map((label) => stack.indexOf(label));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.dash-grid \{[^}]*repeat\(4, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.dash-stack \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
});

test("Overview exposes the harness selector and sends its scope to the dashboard API", () => {
  // The harness filter lists the harnesses the engine manifests name (a license under its harness).
  const engines = [{ id: "claude", harness: "claude", shippedLabel: "Claude" }, { id: "codex", harness: "codex", shippedLabel: "Codex" }, { id: "codex-lic-1234abcd", harness: "codex" }];
  assert.deepEqual(harnessChoices(engines), [["all", "All harnesses"], ["claude", "Claude"], ["codex", "Codex"]]);
  assert.deepEqual(harnessChoices(undefined), [["all", "All harnesses"]]);
  assert.deepEqual(SOURCES.map(([value]) => value), ["all", "gateway", "external"]);
  assert.deepEqual(RANGES.map(([value]) => value), ["today", "last7", "last30", "month", "lastmonth", "year", "lastyear"]);
  assert.equal(dashboardPath({ range: "last7", harness: "codex", source: "external" }), "/api/dashboard?range=last7&harness=codex&source=external");
  assert.equal(dashboardPath({ range: "a&b", harness: "all", source: "all" }), "/api/dashboard?range=a%26b&harness=all&source=all");
  const answer = readDashboard({ start: "2026-11-06T00:00:00Z", end: "2026-12-06T00:00:00Z", totals: { cost: 30, claudeCost: 20, codexCost: 10, runs: 6 } });
  const labels = kpis(answer, 0, [{ id: "claude", label: "Claude", beta: false }, { id: "codex", label: "Codex", beta: false }]).map((kpi) => kpi.label);
  for (const label of ["Token Est Cost", "Claude Cost", "Codex Cost"]) assert.ok(labels.includes(label), label);
  // A harness that did not run in the window reads its $0 with its basis, never "cost not reported";
  // one that used tokens without a priced run does; a template-only harness with nothing has no card.
  const zero = readDashboard({ start: "2026-12-06T00:00:00Z", end: "2026-12-06T12:00:00Z", totals: { cost: 1,
    harnessCost: { claude: 1, codex: 0, agy: 0 }, harnessTokens: { claude: 2000, codex: 0, agy: 0 },
    harnessPricedRuns: { claude: 1, codex: 0, agy: 0 }, harnessCostBasis: { claude: "reported", codex: "estimated", agy: "none" } } });
  const harnesses = [{ id: "claude", label: "Claude", beta: false, licensed: true }, { id: "codex", label: "Codex", beta: false, licensed: true }, { id: "agy", label: "Antigravity", beta: true, licensed: false }];
  const harnessTiles = (answerIn: typeof zero) => kpis(answerIn, 0, harnesses).filter((tile) => / Cost$/.test(tile.label) && tile.label !== "Token Est Cost").map((tile) => [tile.label, tile.value, tile.sub]);
  assert.deepEqual(harnessTiles(zero), [["Claude Cost", "$1.00", "provider-reported · 2k tokens"], ["Codex Cost", "$0.0000", "Standard API estimate · 0 tokens"]]);
  const unpriced = readDashboard({ ...zero, totals: { ...zero.totals, harnessTokens: { claude: 2000, codex: 0, agy: 3300 } } });
  assert.deepEqual(harnessTiles(unpriced).at(-1), ["Antigravity Cost", "cost not reported", "3.3k tokens"]);
  assert.deepEqual(engineNames.harnessEntries([{ id: "agy", harness: "agy", licenseOnly: true }, { id: "claude", harness: "claude" }]).map((entry) => [entry.id, entry.licensed]), [["agy", false], ["claude", true]]);
  // A run counts under its harness by its own id or, for a license, by its manifest's harness.
  const runs = [{ engine: "claude" }, { engine: "codex" }, { engine: "codex-lic-1234abcd" }, { engineName: "Codex" }];
  const manifests = [{ id: "codex-lic-1234abcd", harness: "codex" }];
  assert.equal(activeRunsFor(runs, "all", manifests).length, 4);
  assert.deepEqual(activeRunsFor(runs, "codex", manifests), [{ engine: "codex" }, { engine: "codex-lic-1234abcd" }, { engineName: "Codex" }]);
  assert.deepEqual(activeRunsFor(runs, "claude", undefined), [{ engine: "claude" }]);
});

test("the Overview ships a stacked-by-model chart, a legend and a dedicated models chart", () => {
  // The validated categorical palette (scripts/validate_palette.js from the dataviz skill). If a
  // hue changes, that validator has to be re-run: this assertion is the reminder.
  assert.deepEqual(MODEL_PALETTE, ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#48a02b", "#9085e9", "#e66767"]);
  const charts = source("dashboard/charts.ts");
  assert.match(charts, /export function modelLegend\(/, "identity is never carried by colour alone");
  assert.match(charts, /export function modelList\(/);
  assert.match(charts, /export function barTrack\(/);
  assert.match(charts, /class: "bar-fill bar-stack ov-w"/);
  // The bar lists stack by the same model keys and colours the charts use.
  const page = source("dashboard.ts");
  assert.match(page, /\{ keys, metric: "runs" \}/, "runs per user stacks by runs");
  assert.match(page, /\{ keys, metric: "cost" \}/, "where-usage-came-from stacks by cost");
  assert.match(page, /channelBars\(channels, keys\)/);
  // Colour follows the model, not its rank in the current window.
  const all = modelColorMap(["m-b", "m-a", "m-c"]);
  const filtered = modelColorMap(["m-a", "m-c"]);
  assert.equal(filtered.get("m-a"), all.get("m-a"));
  assert.ok(!/MODEL_PALETTE\[index % MODEL_PALETTE\.length\]/.test(source("dashboard/model.ts")), "hues must not be cycled by position in a filtered list");
});

test("past seven models the rest fold into Other, in the charts and their tooltip", () => {
  const models = Array.from({ length: 9 }, (_, i) => ({ model: `m${i}`, label: `Model ${i}`, cost: 9 - i }));
  const colors = modelColorMap(models.map((m) => m.model));
  assert.equal(new Set([...colors.values()].filter((c) => c !== MODEL_OTHER)).size, 7, "seven distinct hues");
  const keys = stackKeys(models, colors);
  assert.equal(keys.length, 8);
  assert.deepEqual(keys.at(-1), { key: MODEL_OTHER_KEY, label: "Other (2)", color: MODEL_OTHER, rest: ["m7", "m8"] });
  assert.equal(stackValue({ models: { m7: { runs: 2 }, m8: { runs: 3 } } }, keys.at(-1)!, "runs"), 5);
  const answer = readDashboard({ unit: "day", models, series: [{ key: "2026-12-06", models: { m0: { cost: 2 }, m8: { cost: 0.5 } } }] });
  const tip = bucketTip(chartData(answer), 0, "cost", "usd")!;
  assert.equal(tip.total, "$2.50");
  assert.deepEqual(tip.rows.map((row) => [row.label, row.value]), [["Model 0", "$2.00"], ["Other (2)", "$0.5000"]]);
  assert.equal(bucketTip(chartData(answer), 4, "cost", "usd"), null);
  assert.equal(chartData(answer), chartData(answer), "computed once per answer");
});

test("runs with no model name count in a bucket's tooltip total, its column and the legend", () => {
  // The answer leaves the empty model out of `models`, while the bucket's runs count it (QA: a day
  // read 2,345 in its tooltip against 2,406 in the answer).
  const answer = readDashboard({
    unit: "day",
    models: [{ model: "m-a", label: "Model A", cost: 2, runs: 2345, tokens: 900 }],
    series: [
      { key: "2026-12-12", runs: 2406, tokens: 900, cost: 2, models: { "m-a": { runs: 2345, tokens: 900, cost: 2 }, "": { runs: 61, tokens: 0, cost: 0 } } },
      { key: "2026-12-13", runs: 4, tokens: 0, cost: 0, models: { "": { runs: 4, tokens: 0, cost: 0 } } },
      { key: "2026-12-14", runs: 0, tokens: 0, cost: 0, models: {} },
    ],
  });
  const data = chartData(answer);
  assert.equal(data.noModel, true);
  const tip = bucketTip(data, 0, "runs", "num")!;
  assert.equal(tip.total, (2406).toLocaleString());
  assert.deepEqual(tip.rows.map((row) => [row.label, row.value, row.color]),
    [["Model A", (2345).toLocaleString(), data.colors.get("m-a")], [NO_MODEL_LABEL, "61", MODEL_OTHER]]);
  const only = bucketTip(data, 1, "runs", "num")!;
  assert.equal(only.total, "4");
  assert.deepEqual(only.rows.map((row) => row.label), [NO_MODEL_LABEL]);
  assert.deepEqual(bucketTip(data, 2, "runs", "num")!.rows, []);
  assert.deepEqual(bucketTip(data, 0, "cost", "usd")!.rows.map((row) => row.label), ["Model A"], "cost has no no-model part");
  assert.equal(bucketTip(data, 0, "tokens", "compact")!.rows.length, 1, "tokens all belong to a model here");
  const rects = columnRects(data.series, data.keys, "runs", 110);
  const first = rects.filter((r) => r.x === rects[0].x);
  assert.deepEqual(first.map((r) => r.color), [data.colors.get("m-a"), MODEL_OTHER], "the no-model runs sit on top of the column");
  assert.ok(Math.abs(first.reduce((sum, r) => sum + r.height, 0) - 102) < 0.02, "the tallest column is the bucket's whole count");
  assert.equal(rects.filter((r) => r.color === MODEL_OTHER).length, 2, "a bucket of no-model runs alone still draws");
  assert.match(source("dashboard.ts"), /modelLegend\(keys, chart\.noModel\)/, "the legend names the no-model part when the charts draw it");
  assert.match(source("dashboard/charts.ts"), /noModel \? \[\.\.\.keys, \{ label: NO_MODEL_LABEL, color: MODEL_OTHER \}\]/);
  const plain = chartData(readDashboard({ unit: "day", models: answer.models, series: [{ key: "2026-12-12", runs: 3, models: { "m-a": { runs: 3 } } }] }));
  assert.equal(plain.noModel, false);
});

test("the Models card names a model's runs, its outside and assumed runs, and the rest", () => {
  const models = Array.from({ length: 14 }, (_, i) => ({ model: `m${i}`, label: `M${i}`, cost: i === 0 ? 0 : 1, runs: i === 1 ? 0 : 2, tokens: 12_345, externalRuns: i === 2 ? 1 : 0, assumedRuns: i === 3 ? 1 : 0 }));
  const { rows, more } = modelBars(models, modelColorMap(models.map((m) => m.model)));
  assert.equal(rows.length, 12);
  assert.equal(more, 2);
  assert.equal(rows[0].cost, "unpriced · 0%");
  assert.equal(rows[1].runs, "inside other runs");
  assert.equal(rows[2].runs, "2 runs · 1 outside");
  assert.equal(rows[3].runs, "2 runs · 1 assumed");
  assert.equal(rows[4].tokens, "12k tokens");
  assert.equal(rows[0].percent, 2, "a bar is at least 2%");
});

test("KPIs, the running turns and the outside-usage note read as the legacy Overview did", () => {
  const answer = readDashboard({ start: "2026-12-06T00:00:00Z", end: "2026-12-06T12:00:00Z",
    totals: { cost: 150, claudeCost: 100, codexCost: 50, externalCost: 15, externalSessions: 1, runs: 3, users: 2, channels: 4, tokens: 12_500, tokensIn: 10_000, tokensOut: 2_500, unpricedRuns: 1 } });
  const tiles = kpis(answer, 2, [{ id: "claude", label: "Claude", beta: false }, { id: "codex", label: "Codex", beta: false }]);
  // An older answer without harnessCost: its two fixed fields, without a cost basis.
  assert.deepEqual(tiles.map((tile) => [tile.label, tile.value, tile.sub]), [
    ["Token Est Cost", "$150", "1 runs unpriced"],
    ["Claude Cost", "$100", ""],
    ["Codex Cost", "$50.00", ""],
    ["Outside the gateway", "$15.00", "1 session · 10% of spend"],
    ["Runs", "3", "$50.00 avg value"],
    ["Active users", "2", "across 4 channels"],
    ["Active sessions", "2", "running now — view"],
    ["Tokens", "13k", "10k in · 2.5k out"],
  ]);
  assert.deepEqual(tiles.map((tile) => tile.view ?? tile.action ?? ""), ["audit", "audit", "audit", "", "audit", "", "active", "audit"]);
  const week = kpis(readDashboard({ start: "2026-11-29T00:00:00Z", end: "2026-12-06T00:00:00Z", totals: { cost: 7, runs: 14 } }), 0);
  assert.equal(week[0].sub, "≈ $1.00/day · all runs priced");
  assert.equal(week[4].sub, "≈ 2.0/day · $0.5000 avg value");
  assert.equal(week[6].sub, "none running now");

  const now = Date.parse("2026-12-06T12:00:00Z");
  assert.deepEqual(activeRow({ channelName: "ops", authorName: "Bo", engineName: "Codex", modelName: "GPT-6.2 Sol", startedAt: now - 125_000 }, now),
    { conversation: "ops", who: "Bo", runtime: "Codex · GPT-6.2 Sol", since: "running 2m 05s" });
  assert.deepEqual(activeRow({}, now), { conversation: "?", who: "?", runtime: "Resolving runtime…", since: "running" });

  assert.equal(externalScanNote(null), "Outside-the-gateway usage has not been scanned yet.");
  assert.equal(externalScanNote({ attributed: { gateway: 3, terminal: 9, headless: 1 }, pending: true, errors: 2 }),
    "Outside usage has not been scanned yet. 3 session(s) were recognised as the gateway's own and are not counted here. A backlog of sessions is still being read. 2 scope(s) could not be read.");
  assert.equal(usd(null), "—");
  assert.equal(compact(2_500_000_000), "2.5B");
});

test("the readers keep only what the page shows and tolerate a partial answer", () => {
  assert.throws(() => readDashboard(null), /not an object/);
  const answer = readDashboard({ series: "nope", byChannel: [{ slug: "dm-U1", runs: 2 }, "junk"], historyDays: 0 });
  assert.deepEqual(answer.series, []);
  assert.equal(answer.byChannel[0].name, "dm-U1");
  assert.equal(answer.unit, "day");
  assert.equal(answer.historyDays, null);
  assert.equal(answer.externalScan, null);
  assert.deepEqual(readActiveRuns({ runs: [{ slug: "a" }, 3] }).runs, [{ slug: "a" }]);
  const approvals = readApprovals({ approvals: [{ id: "a1", scopes: ["once", 7, "thread"] }, { tool: "no id" }], threadChoices: [{ id: "" }, { id: "t1" }] });
  assert.deepEqual(approvals.approvals, [{ id: "a1", scopes: ["once", "thread"] }]);
  assert.deepEqual(approvals.threadChoices, [{ id: "t1" }]);
});
