// Admin → System health on the kit, in Node: what the page says (ui/admin-pages/system-health/
// model.ts) and when it asks (ui/admin-pages/system-health/schedule.ts). The assertions of
// test/admin-system-health.test.js (the legacy module, which stays until it retires) carried over:
// polling stops off the page, hidden or paused; a manual refresh scans the hardware even paused; a
// range change never lets an older batch decide; one failed answer is retried without hiding the
// others; a missing metric breaks a chart line; thresholds and the forecast tell missing evidence
// from zero; and the gateway status names each chat system as the server does.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const model = await import("../ui/admin-pages/system-health/model.ts");
const { createHealthSchedule, FULL_KEYS, LIVE_KEYS } = await import("../ui/admin-pages/system-health/schedule.ts");
const legacy = await import("../public/admin-system-health.js");

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(load?: (keys: readonly string[], scan: boolean) => Promise<boolean>) {
  const calls: { keys: string[]; scan: boolean }[] = [];
  const changes: { paused: boolean; loading: boolean }[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let id = 0, visible = true, clock = 1_000_000;
  const schedule = createHealthSchedule({
    load: (keys, scan) => { calls.push({ keys: [...keys], scan }); return load?.(keys, scan) ?? Promise.resolve(true); },
    onChange: (state) => changes.push({ ...state }),
    visible: () => visible,
    schedule: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    unschedule: (timer) => { timers.delete(timer as number); },
    now: () => clock,
  });
  return {
    schedule, calls, changes, timers,
    setVisible(value: boolean) { visible = value; schedule.visibilityChanged(); },
    advance(ms: number) { clock += ms; },
    tick() { const [key, timer] = timers.entries().next().value!; timers.delete(key); timer.fn(); },
  };
}

test("the schedule asks for the full set on entering, the current sample every tick and the full set each minute", async () => {
  const h = harness();
  h.schedule.enter(); await settle();
  assert.deepEqual(h.calls, [{ keys: [...FULL_KEYS], scan: false }]);
  assert.deepEqual([...h.timers.values()].map((timer) => timer.ms), [5000]);
  h.advance(5000); h.tick(); await settle();
  assert.deepEqual(h.calls.at(-1), { keys: [...LIVE_KEYS], scan: false });
  h.advance(60_000); h.tick(); await settle();
  assert.deepEqual(h.calls.at(-1), { keys: [...FULL_KEYS], scan: false }, "a minute later, the full set again");
  h.schedule.leave();
  assert.equal(h.timers.size, 0);
});

test("polling stops off the page, hidden or paused, and a manual refresh scans the hardware while paused", async () => {
  const h = harness();
  h.schedule.enter(); await settle();
  h.tick(); await settle();
  assert.equal(h.calls.length, 2);
  h.schedule.togglePause();
  assert.equal(h.schedule.paused, true);
  assert.equal(h.timers.size, 0);
  h.schedule.refresh(); await settle();
  assert.deepEqual(h.calls.at(-1), { keys: [...FULL_KEYS], scan: true });
  assert.equal(h.timers.size, 0, "still paused after the manual refresh");
  h.schedule.togglePause(); await settle();
  assert.equal(h.calls.at(-1)!.keys.length, FULL_KEYS.length, "resuming asks for the full set");
  h.setVisible(false);
  assert.equal(h.timers.size, 0);
  const count = h.calls.length;
  h.setVisible(true); await settle();
  assert.equal(h.calls.length, count + 1);
  assert.deepEqual(h.calls.at(-1), { keys: [...FULL_KEYS], scan: false }, "visible again: the full set");
  h.schedule.leave();
  assert.equal(h.timers.size, 0);
  h.setVisible(false); h.setVisible(true); await settle();
  assert.equal(h.calls.length, count + 1, "nothing is asked once the page was left");
});

test("a newer batch decides: an older one finishing late schedules nothing and records nothing", async () => {
  const releases: ((value: boolean) => void)[] = [];
  const h = harness(() => new Promise((resolve) => releases.push(resolve)));
  h.schedule.enter(); await settle();
  assert.equal(h.schedule.loading, true);
  h.schedule.reload(); await settle();
  assert.equal(h.calls.length, 2, "a range change asks again at once, superseding the batch in flight");
  releases[0](true); await settle();
  assert.equal(h.timers.size, 0, "the superseded batch schedules no tick");
  assert.equal(h.schedule.loading, true);
  releases[1](true); await settle();
  assert.equal(h.schedule.loading, false);
  assert.equal(h.timers.size, 1);
  h.schedule.leave();
});

test("pausing a batch in flight leaves nothing scheduled, and an incomplete full set is asked for again", async () => {
  const releases: ((value: boolean) => void)[] = [];
  const h = harness(() => new Promise((resolve) => releases.push(resolve)));
  h.schedule.enter(); await settle();
  h.schedule.togglePause();
  releases[0](true); await settle();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.changes.at(-1), { paused: true, loading: false });
  h.schedule.togglePause(); await settle();
  releases[1](false); await settle();
  h.tick(); await settle();
  assert.deepEqual(h.calls.at(-1)!.keys, [...FULL_KEYS], "a full set that did not all arrive is retried on the next tick");
  releases[2](true); await settle();
  h.tick(); await settle();
  assert.deepEqual(h.calls.at(-1)!.keys, [...LIVE_KEYS]);
  h.schedule.leave();
});

test("charts: time is the scale, a missing value breaks the line, labels are text", () => {
  const start = Date.UTC(2026, 0, 1), end = start + 3_600_000;
  const chart = model.chartModel([
    { timestamp: start, cpuPercent: 10, memoryPercent: 30 },
    { timestamp: start + 60_000, cpuPercent: 20, memoryPercent: 31 },
    { timestamp: start + 120_000, cpuPercent: null, memoryPercent: 32 },
    { timestamp: start + 180_000, cpuPercent: 15, memoryPercent: 33 },
  ], { start, end })!;
  const cpu = chart.lines.find((line) => line.cls === "cpu")!.d;
  assert.equal((cpu.match(/M/g) || []).length, 2);
  assert.equal((cpu.match(/L/g) || []).length, 1);
  assert.match(chart.targets[0].label, /CPU 10\.0%/);
  assert.equal(chart.targets[2].dots.length, 1, "no dot for the missing CPU value");
  assert.equal(model.chartModel([]), null);
  // The same path as the legacy chart drew.
  const legacyChart = legacy.healthChart as (points: unknown[], options: object) => string;
  const html = legacyChart([{ timestamp: start, cpuPercent: 10, memoryPercent: 30 }, { timestamp: start + 60_000, cpuPercent: 20, memoryPercent: 31 }], { start, end });
  const same = model.chartModel([{ timestamp: start, cpuPercent: 10, memoryPercent: 30 }, { timestamp: start + 60_000, cpuPercent: 20, memoryPercent: 31 }], { start, end })!;
  assert.equal(/class="sh-line sh-cpu" d="([^"]+)"/.exec(html)![1], same.lines[0].d);
  const storage = model.chartModel([{ timestamp: start, storagePercent: 40, storageUsedBytes: 1024 ** 3 }], { storage: true })!;
  assert.match(storage.targets[0].label, /Storage 40\.0% · 1\.0 GiB used/);
  assert.equal(storage.height, 170);
});

test("thresholds, bytes and the forecast tell missing evidence from zero, as before", () => {
  for (const value of [null, 84.99, 85, 95]) assert.equal(model.storageSeverity(value), legacy.storageSeverity(value));
  assert.equal(model.storageSeverity(null), "unknown");
  assert.equal(model.healthBytes(null), "—");
  assert.equal(model.healthBytes(0), "0.0 B");
  for (const forecast of [null, { status: "insufficient_history", observedDays: 1 }, { status: "growing", daysToFull: 10, bytesPerDay: 1024 ** 3, observedDays: 8 },
    { status: "stable", observedDays: 8 }, { status: "full" }, { status: "odd" }]) {
    assert.deepEqual(model.forecastCopy(forecast), legacy.forecastCopy(forecast));
  }
  const alert = model.storageAlert({ timestamp: 1, storagePercent: 96, storageAvailableBytes: 1024 ** 3, storagePath: "/srv" })!;
  assert.equal(alert.critical, true);
  assert.match(alert.text, /^Storage critical · 96\.0% used on \/srv\. 1\.0 GiB available/);
  assert.equal(model.storageAlert({ timestamp: 1, storagePercent: 50 }), null);
  const cards = model.metrics({ timestamp: 1, cpuPercent: 140, logicalCpus: 4, load1: 2, storagePercent: 90 });
  assert.equal(cards[0].meter, 100, "a meter never overflows");
  assert.equal(cards[2].state, "warning");
  assert.equal(cards[3].meter, 50, "load against the logical CPUs");
  assert.deepEqual(model.metrics(null).map((card) => card.value), ["—", "—", "—", "—"]);
});

test("the status line and its notice say why updates stopped", () => {
  const now = 1_000_000;
  assert.equal(model.isStale({ timestamp: now - 16_000 }, { sampleIntervalMs: 5000 }, now), true);
  assert.equal(model.isStale({ timestamp: now - 1000 }, { sampleIntervalMs: 5000 }, now), false);
  assert.deepEqual(model.problems({ storage: "storage unavailable" }, { error: "disk sensor" }, true),
    ["storage: storage unavailable", "Collector: disk sensor", "The last sample is stale. Displayed values are from the timestamp below."]);
  assert.equal(model.statusText({ paused: true, problems: 1, sample: true, loading: false }), "Paused");
  assert.equal(model.statusText({ paused: false, problems: 1, sample: true, loading: false }), "Updates interrupted");
  assert.equal(model.statusText({ paused: false, problems: 0, sample: true, loading: false }), "Live · every 5s");
  assert.equal(model.statusText({ paused: false, problems: 0, sample: false, loading: true }), "Connecting…");
  assert.equal(model.statusText({ paused: false, problems: 0, sample: false, loading: false }), "Awaiting first sample");
  const peaks = model.peaksOf("live", [{ timestamp: 1, cpuPercent: 10, load1: 3 }, { timestamp: 2, cpuPercent: 30 }], null);
  assert.deepEqual(peaks, { cpuPercent: 30, memoryPercent: null, load1: 3, storagePercent: null });
  assert.deepEqual(model.peaksOf("24h", [], { peaks: { cpuPercent: 99 } }), { cpuPercent: 99 });
});

test("gateway status: every chat system by the server's own name, and the enabled harnesses", () => {
  const health = {
    warmSessions: 0,
    transports: {
      "chat-a": { label: "First chat", connected: true, status: "connected" },
      "chat-b": { label: "Second chat", connected: false, status: "disconnected" },
      "chat-c": { label: "Third chat", connected: true, status: "connected" },
    },
    // A transport that reports its own account carries a snapshot under its id.
    "chat-a": { connected: true, user: "<bot>" },
    engines: {
      active: { available: true, version: "2.1", auth: { expiring: "Expires soon" } },
      lost: { available: true, auth: { known: true, authenticated: false, detail: "Sign in <again>" } },
      missing: { available: false, reason: "CLI missing" },
      disabled: { enabled: false },
    },
  };
  assert.deepEqual(model.connections(health, undefined), [
    { id: "chat-a", text: "First chat · Connected as @<bot>", ok: true },
    { id: "chat-b", text: "Second chat · disconnected", ok: false },
    { id: "chat-c", text: "Third chat · Connected", ok: true },
  ]);
  assert.deepEqual(model.connections(null, undefined), { text: "Checking…" });
  assert.deepEqual(model.connections({}, "Request failed"), { text: "Status unavailable" });
  assert.deepEqual(model.connections({ transports: {} }, undefined), { text: "Status unavailable" });
  const rows = model.harnesses(health, (id) => `License ${id}`);
  assert.deepEqual(rows.map((row) => [row.label, row.status, row.detail, row.ok]), [
    ["License active", "2.1", "Expires soon", true],
    ["License lost", "Signed out", "Sign in <again>", false],
    ["License missing", "Unavailable", "CLI missing", false],
  ]);
  assert.deepEqual(model.harnesses({}, String), []);
});

test("hardware: only what Linux exposes, with explicit unknowns", () => {
  assert.equal(model.hardwareView({ snapshot: null }), null);
  const view = model.hardwareView({
    snapshot: { cpuModel: "<b>CPU</b>", architecture: "x86_64", logicalCpus: 8, memoryTotalBytes: 8 * 1024 ** 3, disks: [{ name: "nvme0n1", sizeBytes: 1024 ** 4, rotational: false }], gpus: [{ vendor: "V", device: "D" }] },
    collectedAt: 0, changes: [{ timestamp: 5, fields: ["disks", "gpus"] }],
  })!;
  assert.equal(view.groups[0].model, "<b>CPU</b>", "a value stays text; the page never parses it");
  assert.deepEqual(view.groups[0].facts[1], ["Sockets", "—"]);
  assert.equal(view.groups[2].model, "Not exposed by Linux");
  assert.deepEqual(view.disks, [{ model: "nvme0n1", detail: "nvme0n1 · 1.0 TiB · SSD" }]);
  assert.equal(view.network, "Network inventory unavailable");
  assert.equal(view.graphics, "V D");
  assert.equal(view.scanned, "—");
  assert.equal(view.changes[0].fields, "disks, gpus");
});
