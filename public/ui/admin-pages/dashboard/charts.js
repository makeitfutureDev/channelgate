// Generated from ui/admin-pages/dashboard/charts.ts by npm run build:ui.
import { h, svg } from "../../kit/dom.js";
import { barPercent, barStack, bucketTip, CHART_WIDTH, columnRects, compact, count, gridLines, MODEL_OTHER, modelBars, usd, } from "./model.js";
const swatch = (color) => h("span", { class: "dot ov-c", vars: { "--ov-c": color } });
// Identity is never carried by colour alone: a legend whenever there is more than one series.
export function modelLegend(keys) {
    if (keys.length < 2)
        return null;
    return h("span", { class: "legend legend-wrap" }, keys.map(entry => h("span", null, swatch(entry.color), entry.label)));
}
const HEIGHT = 110;
function columns(data, metric, grid) {
    const chart = svg("svg", { class: "spark spark-tall", attrs: { viewBox: `0 0 ${CHART_WIDTH} ${HEIGHT}`, preserveAspectRatio: "none" } });
    if (!data.series.length || !data.keys.length)
        return chart;
    if (grid) {
        for (const y of gridLines(HEIGHT)) {
            chart.append(svg("line", { attrs: { x1: 0, y1: y.toFixed(1), x2: CHART_WIDTH, y2: y.toFixed(1), stroke: "var(--line-soft)", "stroke-width": 1, "vector-effect": "non-scaling-stroke" } }));
        }
    }
    for (const rect of columnRects(data.series, data.keys, metric, HEIGHT)) {
        chart.append(svg("rect", { attrs: { x: rect.x.toFixed(2), y: rect.y.toFixed(2), width: rect.width.toFixed(2), height: rect.height.toFixed(2), fill: rect.color } }));
    }
    return chart;
}
// A stacked chart card with a hover layer for the model totals in each time bucket.
export function stackedChartCard(data, chart) {
    return h("div", { class: "chart-card" }, h("div", { class: "chart-title" }, h("h3", null, chart.title), h("span", { class: "chart-peak" }, chart.peak)), h("div", { class: "spark-hover", attrs: { tabindex: 0 }, dataset: { stack: chart.id, metric: chart.metric, fmt: chart.format } }, columns(data, chart.metric, chart.grid === true), h("span", { class: "spark-cursor", attrs: { hidden: true } }), h("div", { class: "spark-tip", attrs: { role: "status", hidden: true } })), h("div", { class: "spark-axis" }, h("span", null, chart.axis[0] || ""), h("span", null, chart.axis[1] || "")));
}
// Show one bucket's tooltip in a chart's hover layer: the crosshair and the tip at the bucket's
// centre (a custom property), anchored left of it past 60% so the last buckets stay on the card.
export function showBucket(host, data, index) {
    const tip = bucketTip(data, index, host.dataset.metric, host.dataset.fmt);
    const tipEl = host.querySelector(".spark-tip");
    const cursor = host.querySelector(".spark-cursor");
    if (!tip || !tipEl || !cursor)
        return;
    const pct = ((index + 0.5) / data.series.length) * 100;
    for (const element of [cursor, tipEl]) {
        element.style.setProperty("--ov-x", `${pct}%`);
        element.hidden = false;
    }
    tipEl.classList.toggle("flip", pct > 60);
    tipEl.replaceChildren(h("div", { class: "spark-tip-head" }, `${tip.label} · `, h("strong", null, tip.total)), ...(tip.rows.length
        ? tip.rows.map(row => h("div", { class: "spark-tip-row" }, swatch(row.color), row.label, h("strong", { class: "ov-val" }, row.value)))
        : [h("div", { class: "spark-tip-row" }, tip.empty)]));
}
export function hideBucket(host) {
    for (const element of host.querySelectorAll(".spark-tip, .spark-cursor"))
        element.hidden = true;
}
// One bar's track. With a stack (the row's per-model split), the fill is divided into per-model
// segments in the shared key order, with a readout on hover and keyboard focus. Without one it is
// a single-hue fill, which a metric with no model dimension (skill uses) still wants.
export function barTrack(percent, color, stack) {
    const width = `${percent}%`;
    const split = stack && stack.keys.length ? barStack(stack.row, stack.keys, stack.metric) : null;
    if (!split) {
        return h("span", { class: "bar-track" }, h("span", { class: "bar-fill ov-w ov-c", vars: { "--ov-w": width, "--ov-c": stack && stack.keys.length ? color || MODEL_OTHER : color } }));
    }
    return h("span", { class: "bar-hover", attrs: { role: "img", tabindex: 0 }, aria: { label: split.label } }, h("span", { class: "bar-track" }, h("span", { class: "bar-fill bar-stack ov-w", vars: { "--ov-w": width } }, split.parts.map(part => h("span", { class: "ov-seg ov-w ov-c", attrs: { title: part.label }, vars: { "--ov-w": part.share, "--ov-c": part.color } })))), h("span", { class: "spark-tip bar-tip" }, h("span", { class: "spark-tip-head" }, `${split.metricName} · `, h("strong", null, split.total)), split.parts.map(part => h("span", { class: "spark-tip-row" }, swatch(part.color), part.label, h("strong", { class: "ov-val" }, part.value)))));
}
const note = (className, ...children) => h("p", { class: ["hint", className] }, ...children);
export const moreNote = (more) => (more > 0 ? note("ov-more", `+ ${more} more`) : null);
// A single-metric horizontal bar list, descending: name · bar (length ∝ value) · value. With
// `stack` every bar is split by model, as the charts above are.
export function barList(items, valueOf, value, color, empty, stack = null) {
    if (!items.length)
        return note("ov-empty", empty);
    const max = Math.max(1, ...items.map(valueOf));
    return items.map(item => h("div", { class: "bar-row" }, h("span", { class: "bar-name", attrs: { title: item.name } }, item.name), barTrack(barPercent(valueOf(item), max), color, stack ? { ...stack, row: item } : null), h("span", { class: "bar-val" }, value(item))));
}
// Per conversation: runs over cost over tokens, each normalized to its own maximum and each split
// by the models that produced it, so the composition is comparable down the column.
export function channelBars(items, keys) {
    if (!items.length)
        return note("ov-empty", "No channel activity yet.");
    const maxRuns = Math.max(1, ...items.map(item => item.runs));
    const maxCost = Math.max(1e-6, ...items.map(item => item.cost || 0));
    const maxTokens = Math.max(1, ...items.map(item => item.tokens || 0));
    return items.map(item => {
        const track = (percent, metric, fallback) => barTrack(percent, fallback, keys.length ? { keys, metric, row: item } : null);
        return h("div", { class: "bar-row bar-row-dual" }, h("span", { class: "bar-name", attrs: { title: item.name } }, item.name), h("span", { class: "bar-dual" }, track(barPercent(item.runs, maxRuns), "runs", "#91c9ce"), track(barPercent(item.cost || 0, maxCost), "cost", "var(--orange)"), track(barPercent(item.tokens || 0, maxTokens), "tokens", "#317b80")), h("span", { class: "bar-val" }, `${count(item.runs)} · ${usd(item.cost)} · ${compact(item.tokens)}`));
    });
}
// Models, largest spend first: every model is listed, the readout the stacked charts' cap does
// not limit.
export function modelList(models, colors) {
    if (!models.length)
        return note("ov-empty", "No model usage in this window.");
    const { rows, more } = modelBars(models, colors);
    return [
        rows.map(row => h("div", { class: "bar-row" }, h("span", { class: "bar-name", attrs: { title: row.title } }, row.name), h("span", { class: "bar-track" }, h("span", { class: "bar-fill ov-w ov-c", vars: { "--ov-w": `${row.percent}%`, "--ov-c": row.color } })), h("span", { class: "bar-val" }, h("span", null, row.cost), h("span", null, row.runs), h("span", null, row.tokens)))),
        moreNote(more),
    ];
}
export { note };
