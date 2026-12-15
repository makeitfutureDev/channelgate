// Schedule store — cron jobs / reminders per channel. Backed by SQLite (see ../db). Written by
// both the daemon (admin edits, run bookkeeping) and the scheduler MCP server (a separate
// process the gated AI calls) — SQLite's file locking (WAL + busy_timeout) makes that safe, which
// the old shared JSON file was not. Full record is stored as a JSON blob; channel_id + enabled are
// mirrored into columns so the hot filters index. Row order (rowid) preserves insertion order.
// Shape: { id, channelId, slug, cron, runAt, once, prompt, description, createdBy, kind, ack,
//          ackEmoji, escalateAfterMin, dmAfterMin, escalationStyle, notify, notifyUserId,
//          delivery, dailyThreadDate, dailyThreadTs, enabled, createdAt, lastRun, lastStatus,
//          cronEligibleSince, lastCronFireMs, lastFireMinute, executionState, pendingDelivery, sudo,
//          roiMinutes, roiHourlyRate, failureDelivery, failureThread, failureWebhook, failurePing,
//          failurePingUserId } — the notification fields are read through gateway/automation-notify.ts.
// Thread-loop rows (see ../gateway/loops.js) add: { loop, loopId, threadTs, resumeThread,
//          ticksRemaining, loopReason, loopNoop }. They live in this same table on purpose — one
//          tick loop, one concurrency cap, one per-channel ceiling — and are declared here so the
//          record shape stays defined in exactly one place.
import { randomUUID } from "node:crypto";
import { getDb, toJson, fromJson, metaGet, metaSet } from "../db/index.js";

export function getSchedules() {
  return getDb().prepare("SELECT data FROM schedules ORDER BY rowid").all().map((r) => fromJson(r.data, {}));
}

export function addSchedule({ channelId, slug, privateAccess, cron, prompt, description, createdBy, notify, notifyUserId, delivery, executionVisibility, resultPolicy, failureNotify, failureDelivery, failureThread, failureWebhook, failurePing, failurePingUserId, deliveryThread, runAt, once, intervalDays, matchPrefix, kind, ack, ackEmoji, escalateAfterMin, dmAfterMin, escalationStyle, loop, loopId, threadTs, resumeThread, ticksRemaining, loopReason, loopNoop, sudo, successCriteria, roiMinutes, roiHourlyRate }) {
  const sched = {
    id: randomUUID().slice(0, 8),
    channelId,
    slug: slug || "",
    cron: cron || "", // recurring schedules use cron; one-time schedules use runAt instead
    runAt: runAt || "", // ISO timestamp for a one-time ("run at") schedule
    once: Boolean(once), // fire a single time, then auto-delete
    intervalDays: Number.isInteger(intervalDays) && intervalDays > 0 ? intervalDays : 0,
    matchPrefix: typeof matchPrefix === "string" ? matchPrefix : "",
    prompt,
    description: description || "",
    // Optional "goal": what must be true for a fire to count as succeeded (schedule-outcome.js).
    successCriteria: typeof successCriteria === "string" ? successCriteria.trim() : "",
    // ROI inputs (gateway/roi.js): minutes one successful run saves, and the hourly rate of that
    // work in USD. 0 = not set (the rate then falls back to the gateway default).
    roiMinutes: Number(roiMinutes) > 0 ? Number(roiMinutes) : 0,
    roiHourlyRate: Number(roiHourlyRate) > 0 ? Number(roiHourlyRate) : 0,
    createdBy: createdBy || "",
    ...(typeof privateAccess === "boolean" ? { privateAccess } : {}),
    // Explicit host execution, authorized by the creation/edit surface and rechecked at every
    // spawn. Never infer this from the launching thread's /sudo flag or channel admin mode.
    sudo: sudo === true,
    // "task" (default): announce + run a Claude session. "reminder": post a single message (the
    // reminder text) with no Claude run — and, when ack is set, require a ✅ and escalate if missing.
    kind: kind === "reminder" ? "reminder" : "task",
    ack: Boolean(ack), // require acknowledgment (reminder kind only)
    ackEmoji: ackEmoji || "white_check_mark", // the reaction that acknowledges
    escalateAfterMin: escalateAfterMin ?? 120, // 1st reminder → 2nd reminder delay (minutes)
    dmAfterMin: dmAfterMin ?? 60, // 2nd reminder → DM-the-creator delay (minutes)
    escalationStyle: escalationStyle === "toplevel" ? "toplevel" : "thread",
    // Who the run's announcement/result pings: "channel" (@channel), "owner" (the automation's
    // current owner), "user" (@person), "none" (quiet).
    notify: ["channel", "owner", "user", "none"].includes(notify) ? notify : "channel",
    notifyUserId: notifyUserId || "",
    // Ordinary tasks announce every run at the top level. Opt-in daily-thread delivery creates one
    // anchor per server-local day and sends every run result beneath it. The anchor state lives in
    // the JSON record so a daemon restart cannot create a second thread for the same day.
    delivery: kind !== "reminder" && ["daily-thread", "channel", "dm-on-match", "thread"].includes(delivery) && (!once || delivery !== "daily-thread") ? delivery : "standard",
    executionVisibility: executionVisibility === "silent" ? "silent" : "visible",
    resultPolicy: ["on-result", "on-failure"].includes(resultPolicy) ? resultPolicy : "always",
    failureNotify: failureNotify !== false && failureDelivery !== "none",
    // Where a failure notice goes and whom it pings (gateway/automation-notify.ts). Empty = the
    // run's own thread (or nowhere when failureNotify is false) and no ping.
    ...(["run-thread", "channel", "thread", "dm", "webhook", "none"].includes(failureDelivery) ? { failureDelivery } : {}),
    ...(typeof failureThread === "string" && failureThread ? { failureThread } : {}),
    ...(typeof failureWebhook === "string" && failureWebhook ? { failureWebhook } : {}),
    ...(["channel", "owner", "user", "none"].includes(failurePing) ? { failurePing } : {}),
    ...(typeof failurePingUserId === "string" && failurePingUserId ? { failurePingUserId } : {}),
    deliveryThread: typeof deliveryThread === "string" ? deliveryThread : "",
    dailyThreadDate: "",
    dailyThreadTs: "",
    // Thread-loop binding (all falsy/empty for an ordinary schedule). `resumeThread` is what makes
    // the scheduler run the tick under the THREAD's session and reply in-thread instead of
    // announcing a new top-level run; `ticksRemaining` is the runaway budget.
    loop: Boolean(loop),
    loopId: loopId || "",
    threadTs: threadTs || "",
    resumeThread: Boolean(resumeThread),
    ticksRemaining: Number.isFinite(Number(ticksRemaining)) ? Number(ticksRemaining) : null,
    loopReason: loopReason || "",
    loopNoop: Boolean(loopNoop),
    enabled: true,
    createdAt: new Date().toISOString(),
    lastRun: null,
    lastStatus: null,
  };
  getDb()
    .prepare("INSERT INTO schedules(id, channel_id, enabled, data) VALUES(?, ?, ?, ?)")
    .run(sched.id, sched.channelId || "", sched.enabled ? 1 : 0, toJson(sched));
  return sched;
}

export function countEnabledForChannel(channelId) {
  return getDb().prepare("SELECT COUNT(*) AS n FROM schedules WHERE channel_id = ? AND enabled = 1").get(channelId).n;
}

export function listForChannel(channelId) {
  return getDb().prepare("SELECT data FROM schedules WHERE channel_id = ? ORDER BY rowid").all(channelId).map((r) => fromJson(r.data, {}));
}

export function updateSchedule(id, patch, expected = null) {
  const row = getDb().prepare("SELECT data FROM schedules WHERE id = ?").get(id);
  if (!row) return null;
  const previous = fromJson(row.data, {});
  if (expected && Object.entries(expected).some(([key, value]) => JSON.stringify(previous[key]) !== JSON.stringify(value))) return null;
  // A scoped schedule stays in its original conversation and container across later edits.
  if (Object.hasOwn(patch, "privateAccess") && patch.privateAccess !== previous.privateAccess) return null;
  if (typeof previous.privateAccess === "boolean" && ((patch.createdBy !== undefined && patch.createdBy !== previous.createdBy)
    || (patch.channelId !== undefined && patch.channelId !== previous.channelId) || patch.sudo === true)) return null;
  const next = { ...previous, ...patch };
  // Re-enabling or changing a cron is a new eligibility boundary, never permission to replay
  // minutes that passed while disabled or under a different expression.
  if ((!previous.enabled && next.enabled) || previous.cron !== next.cron) {
    next.cronEligibleSince = new Date().toISOString();
  }
  // Content edits compare the exact row too: another MCP process or scheduler can update it
  // between the read and write. Refuse a lost race rather than dropping their changes.
  const statement = getDb().prepare("UPDATE schedules SET channel_id = ?, enabled = ?, data = ? WHERE id = ?" + (expected ? " AND data = ?" : ""));
  const args = [next.channelId || "", next.enabled ? 1 : 0, toJson(next), id];
  if (expected) args.push(row.data);
  if (!statement.run(...args).changes) return null;
  return next;
}

export function deleteSchedule(id, channelId = null) {
  const info = channelId
    ? getDb().prepare("DELETE FROM schedules WHERE id = ? AND channel_id = ?").run(id, channelId)
    : getDb().prepare("DELETE FROM schedules WHERE id = ?").run(id);
  return info.changes > 0;
}

// The scheduler's cursor and per-schedule claim are operational JSON state, not a new schema.
// Re-read the last evaluated minute at boot: it might have been only partially processed when
// the daemon died. Per-fire high-water marks make that overlap safe.
export function getSchedulerCursor() {
  const value = Number(metaGet("scheduler:last-tick-ms"));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function saveSchedulerCursor(value) {
  metaSet("scheduler:last-tick-ms", value);
}

// CAS on the complete row avoids overwriting a concurrent MCP/admin edit. The caller retries a
// lost race on a later tick. Epoch minutes distinguish the two occurrences of a DST-fold minute.
export function claimScheduleMinute(id, minuteMs, legacyMinuteKey, expected) {
  const db = getDb();
  const row = db.prepare("SELECT data FROM schedules WHERE id = ?").get(id);
  if (!row) return null;
  const sched = fromJson(row.data, {});
  if (expected && (sched.cron !== expected.cron ||
    sched.runAt !== expected.runAt || sched.intervalDays !== expected.intervalDays ||
    (sched.cronEligibleSince || sched.createdAt) !== (expected.cronEligibleSince || expected.createdAt))) return null;
  if (!sched.enabled || Number(sched.lastCronFireMs || 0) >= minuteMs || (!sched.lastCronFireMs && sched.lastFireMinute === legacyMinuteKey)) return null;
  const next = { ...sched, lastCronFireMs: minuteMs, lastFireMinute: legacyMinuteKey,
    ...(sched.kind !== "reminder" ? { executionState: "queued", activeRunId: null } : {}) };
  const result = db.prepare("UPDATE schedules SET data = ? WHERE id = ? AND data = ?")
    .run(toJson(next), id, row.data);
  return result.changes ? next : null;
}
