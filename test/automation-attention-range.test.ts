// The red "Automations" badge counts what the viewer's own board shows: the board's "Needs
// attention" over the day range the viewer saved (automationPreferences), never the default
// range. A viewer on 1 day with older failures gets the 1-day count, one on 30 days the 30-day
// count, and saving another range changes the badge at once (the cache is keyed by the range),
// on the Activity scope and the admin console's alike.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { upsertChannelEntry, setUser } = await import("../src/config/store.js");
// The JavaScript stores' parameters are inferred from their defaults; take them untyped, as the
// other board tests do.
const load = (name: string): Promise<Record<string, any>> => import(name);
const schedules = await load("../src/config/schedules.js");
const runs = await load("../src/gateway/schedule-runs.js");
const { clearAttentionCounts } = await import("../src/gateway/automation-attention.ts");
const view = await import("../src/gateway/automations-view.js");

const DAY = 86_400_000;

async function fixture() {
  getDb().exec("DELETE FROM schedules; DELETE FROM schedule_runs; DELETE FROM users");
  clearAttentionCounts();
  const team = await upsertChannelEntry("CRANGE1", { name: "#range", type: "channel" });
  // The range decides only the "flaky" verdict (the success rate of the runs inside it), so each
  // automation's latest run succeeded an hour ago and three failures sit at a different age:
  // hours ago (every range), three days ago (7 and 30 days) and twelve days ago (30 days only).
  const add = (scheduleId: string, ageMs: number, status: string) => {
    const run = runs.createAutomationRun({ scheduleId, channelId: "CRANGE1", startedMs: Date.now() - ageMs, description: "Check" });
    runs.updateScheduleRun(run.id, { status, deliveryStatus: "delivered", ...(status === "failed" ? { error: "boom" } : {}), completedAt: new Date(Date.now() - ageMs + 60_000).toISOString() });
  };
  for (const [name, ageMs] of [["today", 3 * 3_600_000], ["this week", 3 * DAY], ["this month", 12 * DAY]] as const) {
    const sched = schedules.addSchedule({ channelId: "CRANGE1", slug: team.slug, cron: "0 9 * * *", prompt: "Check", description: `Flaky ${name}`, createdBy: "U_RANGE" });
    for (let i = 0; i < 3; i += 1) add(sched.id, ageMs + i * 60_000 * 10, "failed");
    add(sched.id, 3_600_000, "succeeded");
  }
}

const boardCount = async (userId: string, days: number, adminConsole: boolean) =>
  (await view.automationBoard(view.ADMIN_CONSOLE_ACCESS, userId, { days, adminConsole })).attention;

test("the badge is the board's count over the viewer's saved range, and follows a saved change at once", async () => {
  await fixture();
  const counts: Record<number, number> = {};
  for (const days of view.BOARD_WINDOWS) counts[days] = await boardCount("U_RANGE", days, false);
  // The fixture is only worth something when the ranges disagree.
  assert.deepEqual(counts, { 1: 1, 7: 2, 30: 3 }, "the board's own counts per range");

  for (const adminConsole of [false, true]) {
    clearAttentionCounts();
    await setUser("U_RANGE", { name: "Range viewer", automationBoardDays: 1 });
    assert.equal(await view.automationAttention(view.ADMIN_CONSOLE_ACCESS, "U_RANGE", { adminConsole }), counts[1], `${adminConsole ? "console" : "activity"}: a 1-day viewer gets the 1-day count`);
    // Saved through the same writer the dashboards call; no cache clear in between.
    await view.saveAutomationPreferences("U_RANGE", { days: 30 });
    assert.equal(await view.automationAttention(view.ADMIN_CONSOLE_ACCESS, "U_RANGE", { adminConsole }), counts[30], `${adminConsole ? "console" : "activity"}: the 30-day range counts at once`);
    await view.saveAutomationPreferences("U_RANGE", { days: 7 });
    assert.equal(await view.automationAttention(view.ADMIN_CONSOLE_ACCESS, "U_RANGE", { adminConsole }), counts[7], `${adminConsole ? "console" : "activity"}: and back to 7 days`);
  }

  // A 30-day viewer next to a 1-day one: each gets their own range's count.
  clearAttentionCounts();
  await setUser("U_WIDE", { name: "Wide viewer", automationBoardDays: 30 });
  await setUser("U_RANGE", { name: "Range viewer", automationBoardDays: 1 });
  assert.equal(await view.automationAttention(view.ADMIN_CONSOLE_ACCESS, "U_WIDE", { adminConsole: true }), counts[30]);
  assert.equal(await view.automationAttention(view.ADMIN_CONSOLE_ACCESS, "U_RANGE", { adminConsole: true }), counts[1]);
  // No record (an unlinked administrator account) reads as the board's default range.
  assert.equal(await view.automationAttention(view.ADMIN_CONSOLE_ACCESS, "", { adminConsole: true }), await boardCount("", view.BOARD_DEFAULT_DAYS, true));
});
