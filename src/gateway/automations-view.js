// The Activity dashboard's Automations page: which conversations a viewer may inspect, the
// automations (schedules, reminders, thread loops) of one of them in plain words, their run
// history, and deletion. Access is the dashboard's own rule (accessContext().allows), re-checked
// on every request; a schedule row is always looked up INSIDE the checked channel.
import { attentionCount } from "./automation-attention.ts";
import { listChannels, getChannelEntry, getChannelMeta, getUser, getUsers, setUser } from "../config/store.js";
import { listForChannel, deleteSchedule, updateSchedule } from "../config/schedules.js";
import { latestScheduleRuns, listScheduleRuns, scheduleRunSummary, visibleScheduleRun, scheduleRunsSince, getScheduleRun, setScheduleRunsAcknowledged, liveApiRunCount, roiRunTotals, runTotalsSince } from "./schedule-runs.js";
import { roiOf, roiTotals, roiAssignments, getDefaultRoiRate, setRoiAssignment, roiMinutes, roiRate, ROI_WINDOWS } from "./roi.js";
import { automationHealth, currentProblem, fixSteps, openProblem, runProblem, runThread } from "./automation-health.js";
import { logEvent } from "../util/logger.js";
import { buildSchedulePatch } from "../config/schedule-patch.js";
import { failureDestination, webhookHost, peopleDirectory } from "./automation-notify.ts";
import { costHistoryStart } from "../ee/cost-history.js";
import { scheduleNextRun } from "../mcp/tools/schedules.js";
import { parseCron } from "../util/cron.js";
import { daemonTimeZone, isUtcZone, zonedStamp } from "../util/timezone.js";
import { activityChannelName } from "./activity-names.ts";
import { isPlatformId, DEFAULT_PLATFORM } from "../platforms/registry.js";
import { isApiPrincipal } from "../config/api-principal.js";
import { apiSourcesForChannel, apiSourceVisible, isApiSource, API_MAX_INFLIGHT } from "./api-run-history.js";
import { conversationViewers, isLiveMember } from "./dashboard-viewers.ts";
import { getPlatformThread, platformThreadUrl } from "./platform-threads.js";
import { parseConversationId, platformOfConversation } from "../platforms/ids.js";
import { conversationSurface, hasConversationSurface } from "../platforms/conversation-surface.ts";

// A run's thread link: the chat system's own stored link where the gateway keeps one (the threads
// it indexes itself, platform-threads.js), else the link the chat system's conversation surface
// derives from the ids alone (threadLink). "" otherwise: the page then shows no link for that run,
// and never builds one in another chat system's shape.
function runThreadLink(channelId, thread, workspaceId = "") {
  if (!thread) return "";
  const stored = platformThreadUrl(getPlatformThread(channelId, String(thread)));
  if (stored) return stored;
  const platform = platformOfConversation(channelId);
  if (!hasConversationSurface(platform)) return "";
  try { return conversationSurface(platform).threadLink?.(parseConversationId(channelId).id, String(thread), { workspaceId }) || ""; } catch { return ""; }
}
const withThreadLink = (channelId, run, workspaceId = "") => { const url = runThreadLink(channelId, run?.thread, workspaceId); return url ? { ...run, url } : run; };

// The synthetic conversation of channel-less API runs (api-runs.js API_CHANNEL_ID). Admin-only.
const API_CHANNEL_ID = "cg-api";
const apiSources = (access, userId, channelId) => apiSourcesForChannel(channelId, { isAdmin: access.user?.isAdmin === true, userId });

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const isDM = (entry) => Boolean(entry?.isDM || entry?.type === "im" || /^D[A-Z0-9]+$/.test(entry?.channelId || ""));

const list = (items) => items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
const clock = (h, m) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
const sorted = (set) => [...set].sort((a, b) => a - b);
const full = (set, min, max) => set.size === max - min + 1;
// Ascending values with one constant gap starting at the field minimum: "every N".
function stepOf(values, min) {
  if (values.length < 2 || values[0] !== min) return 0;
  const step = values[1] - values[0];
  return values.every((v, i) => v === min + i * step) ? step : 0;
}
function dayWords(days) {
  const d = sorted(days);
  if (d.join() === "1,2,3,4,5") return "on weekdays";
  if (d.join() === "0,6") return "on weekends";
  return `on ${list(d.map((x) => DAYS[x]))}`;
}

// Plain-language recurrence for a 5-field cron, in the daemon's zone. Never echoes the
// expression: anything it cannot phrase becomes "On a custom schedule".
export function cronToWords(expr, { tz = daemonTimeZone() } = {}) {
  const sets = parseCron(expr);
  if (!sets) return "On a custom schedule";
  const [min, hour, dom, mon, dow] = sets;
  const mins = sorted(min), hours = sorted(hour);
  let time;
  if (full(min, 0, 59) && full(hour, 0, 23)) time = "Every minute";
  else if (full(hour, 0, 23) && stepOf(mins, 0)) time = `Every ${stepOf(mins, 0)} minutes`;
  else if (full(hour, 0, 23) && mins.length === 1) time = mins[0] === 0 ? "Every hour, on the hour" : `Every hour at ${mins[0]} past`;
  else if (mins.length === 1 && stepOf(hours, 0) > 1) time = `Every ${stepOf(hours, 0)} hours${mins[0] ? ` at ${mins[0]} past` : ""}`;
  else if (hours.length * mins.length <= 6) time = `At ${list(hours.flatMap((h) => mins.map((m) => clock(h, m))))}`;
  else if (mins.length === 1) time = `Every hour from ${clock(hours[0], mins[0])} to ${clock(hours.at(-1), mins[0])}`;
  else return "On a custom schedule";
  const domAll = full(dom, 1, 31), dowAll = dow.size === 7, monAll = full(mon, 1, 12);
  const parts = [time];
  if (!domAll && !dowAll) parts.push(`on day ${list(sorted(dom).map(ordinal))} of the month or ${dayWords(dow).slice(3)}`);
  else if (!domAll) parts.push(`on the ${list(sorted(dom).map(ordinal))} of the month`);
  else if (!dowAll) parts.push(dayWords(dow));
  else if (!/^Every (minute|\d+ minutes|hour|\d+ hours)/.test(time)) parts.push("every day");
  if (!monAll) parts.push(`in ${list(sorted(mon).map((m) => MONTHS[m]))}`);
  const zone = String(tz || "").trim();
  const zoned = /^At|from/.test(time) ? ` (${zone && !isUtcZone(zone) ? zone : "UTC"})` : "";
  return parts.join(" ") + zoned;
}

export function recurrenceWords(s, opts) {
  if (s.loop) return "Repeats in its thread until the loop finishes";
  if (s.intervalDays) return s.intervalDays === 1 ? "Every day" : `Every ${s.intervalDays} days`;
  if (s.once || (!s.cron && s.runAt)) return s.runAt ? `Once, on ${zonedStamp(new Date(s.runAt))}` : "Once";
  return cronToWords(s.cron, opts);
}

// The conversations the viewer may open, DM first. Sudo schedules are admin-only. A conversation
// on another chat system is opened by the account the viewer holds there (dashboard-viewers.ts),
// and what is counted in it is what THAT account may see.
export async function automationChannels(access, userId, { viewers } = {}) {
  const out = [];
  const who = viewers || await conversationViewers(access, userId);
  const rowsFor = (viewer, entry) => ({ shown: listForChannel(entry.channelId).filter((s) => visible(s, viewer.access)), sources: apiSources(viewer.access, viewer.userId, entry.channelId) });
  // Count first: a conversation without automations is never listed, and skipping it here
  // also spares its (possibly chat-system-backed) membership check.
  const candidates = [];
  for (const entry of await listChannels()) {
    if (entry.channelId === API_CHANNEL_ID) {
      const sources = access.user?.isAdmin === true ? apiSources(access, userId, API_CHANNEL_ID) : [];
      if (sources.length) out.push({ channelId: API_CHANNEL_ID, name: "API runs without a conversation", personal: false, count: sources.length, failing: failingCount([], sources, API_CHANNEL_ID) });
      continue;
    }
    const own = who.own(entry);
    // Which linked account opens another chat system's conversation is known only after its
    // check, so there the count before it is of every row, whoever may see it.
    const rows = own ? rowsFor(own, entry) : null;
    const some = rows ? rows.shown.length + rows.sources.length : listForChannel(entry.channelId).length + apiSourcesForChannel(entry.channelId, { isAdmin: true }).length;
    if (some) candidates.push({ entry, rows });
  }
  await access.prefetch?.(candidates.filter((c) => c.rows).map((c) => c.entry));
  for (const { entry, rows } of candidates) {
    const viewer = await who.in(entry, { list: true });
    if (!viewer) continue;
    const { shown, sources } = rows || rowsFor(viewer, entry);
    const count = shown.length + sources.length;
    if (!count) continue;
    const dm = isDM(entry);
    const meta = dm ? await getChannelMeta(entry.slug) : null;
    if (dm && meta?.dmUserId && meta.dmUserId !== viewer.userId) continue; // only the viewer's OWN DM
    const name = String(await activityChannelName(entry)).replace(/^#+/, "");
    out.push({ channelId: entry.channelId, name: `${dm ? "Your direct messages (personal)" : `#${name}`}${who.suffix(entry)}`, personal: dm, count, failing: failingCount(shown, sources, entry.channelId) });
  }
  return out.sort((a, b) => Number(b.personal) - Number(a.personal) || b.count - a.count || a.name.localeCompare(b.name));
}

// Automations with a problem right now — the board's own verdict (automation-health.js
// currentProblem) over each one's latest settled run, schedules and API sources alike.
function failingCount(schedules, sources, channelId) {
  const latest = latestScheduleRuns(channelId);
  return schedules.filter((s) => currentProblem(s, latest.get(s.id) || null)).length +
    sources.filter((src) => currentProblem(null, latest.get(src.id) || null)).length;
}

const visible = (s, access) => !s.sudo || access.user?.isAdmin === true;

// Throws 403 unless the viewer may see this conversation right now. Returns the conversation and
// the account that opened it: on the signed-in account's own chat system that is the caller's own
// `access` and `userId`; on another one it is the account the viewer holds there, and every
// decision inside the conversation is made as that account.
export async function checkedConversation(access, userId, channelId, { viewers } = {}) {
  const denied = () => Object.assign(new Error("Conversation denied"), { status: 403 });
  if (channelId === API_CHANNEL_ID) {
    if (access.user?.isAdmin !== true) throw denied();
    return { entry: { channelId, slug: "api", name: "API runs", synthetic: true }, access, userId };
  }
  if (typeof channelId !== "string" || !channelId || channelId.length > 200) throw denied();
  const who = viewers || await conversationViewers(access, userId);
  // The signed-in account's own chat system keeps a strict id shape: the default system's one
  // fixed form for an id without a prefix, and for any other system an id that system's prefix
  // and conversation surface recognize. Another chat system's id is only ever a lookup key for a
  // stored conversation. Either way `who.in` below is what decides access.
  const parsed = parseConversationId(channelId);
  const shaped = parsed.id === channelId ? /^[A-Z0-9]{1,32}$/.test(channelId) : Boolean(parsed.id) && hasConversationSurface(parsed.platform);
  const stored = !who.own({ channelId }) || shaped ? await getChannelEntry(channelId) : null;
  const entry = stored ? { ...stored, channelId } : null;
  const viewer = entry ? await who.in(entry) : null;
  if (!viewer) throw denied();
  if (isDM(entry)) {
    const meta = await getChannelMeta(entry.slug);
    if (meta?.dmUserId && meta.dmUserId !== viewer.userId) throw denied();
  }
  return { entry, access: viewer.access, userId: viewer.userId };
}

// A conversation opened for its SETUP (its skills, its API tokens): the rule above, then the
// account in the conversation's live member list. The rule alone admits a conversation anyone in
// the workspace can join, which shows a thread and must not change what the conversation runs
// with or who can start runs in it. The run API's own channel has no members and stays an
// organization admin's.
export async function setupConversation(access, userId, channelId, options) {
  const opened = await checkedConversation(access, userId, channelId, options);
  if (!opened.entry.synthetic && !await isLiveMember(opened.access, opened.entry)) throw Object.assign(new Error("Conversation denied"), { status: 403 });
  return opened;
}

// The conversation alone, for a caller that decides nothing more inside it.
export async function checkedChannel(access, userId, channelId, options) {
  return (await checkedConversation(access, userId, channelId, options)).entry;
}

const canDelete = (s, access, userId, entry) => access.user?.isAdmin === true || s.createdBy === userId || isDM(entry);

export function channelAutomations(access, userId, entry, now = new Date()) {
  const historyStart = costHistoryStart();
  // One summary for both triggers: the same ledger, the same counting rule.
  const counts = (id) => {
    const summary = scheduleRunSummary(id, entry.channelId, historyStart);
    return { total: summary.total, running: summary.live, lastStatus: summary.lastStatus, lastStartedAt: summary.lastStartedAt, successRate: summary.successRate, costUsd: summary.totalCostUsd ?? 0 };
  };
  const api = apiSources(access, userId, entry.channelId).map((src) => ({ id: src.id, title: src.title,
    instructions: "", kind: "API", trigger: "api", recurrence: apiRecurrence(src),
    enabled: true, nextRun: null, createdBy: src.createdBy, mine: Boolean(userId) && src.createdBy === userId, canDelete: false, runs: counts(src.id) }));
  if (entry.synthetic) return api;
  return api.concat(listForChannel(entry.channelId).filter((s) => visible(s, access)).map((s) => {
    const next = scheduleNextRun(s, now);
    return { id: s.id, title: s.description || (s.kind === "reminder" ? "Reminder" : "Scheduled task"),
      instructions: String(s.prompt || "").slice(0, 4000), successCriteria: String(s.successCriteria || "").slice(0, 2000), kind: kindOf(s), trigger: "scheduled",
      recurrence: recurrenceWords(s), posting: postingWords(s), enabled: s.enabled !== false, nextRun: next ? zonedStamp(next) : null,
      createdBy: s.createdBy || "", mine: s.createdBy === userId, canDelete: canDelete(s, access, userId, entry), runs: counts(s.id) };
  }));
}
const apiRecurrence = (src) => `Started by HTTP API calls · ${src.credential}${src.revoked ? " (revoked)" : ""}`;

// How a task shows in chat, in words (schedule options executionVisibility + resultPolicy).
function postingWords(s) {
  if (s.kind === "reminder" || s.loop) return "";
  const start = s.executionVisibility === "silent" ? "Silent start" : "";
  const result = s.resultPolicy === "on-failure" ? "posts only failures" : s.resultPolicy === "on-result" ? "posts only results" : "";
  return [start, result].filter(Boolean).join(", ");
}

const RUN_FIELDS = ["id", "status", "startedAt", "completedAt", "durationMs", "summary", "error", "engine", "model", "costUsd", "deliveryStatus", "taskStatus",
  "errorKind", "deliveryAttempts", "tokensIn", "tokensOut", "toolUseCount", "trigger", "scheduledAt", "engineStatus", "outcomeSource", "connections", "events", "eventsDropped",
  "acknowledgedAt", "acknowledgedByName", "deliveryError", "duplicates", "rejectedCount", "request"];
const apiVisible = (access, userId, entry, sourceId) => apiSourceVisible(entry.channelId, sourceId, { isAdmin: access.user?.isAdmin === true, userId });
export function automationRuns(access, entry, scheduleId, userId = "") {
  if (isApiSource(scheduleId)) {
    if (!apiVisible(access, userId, entry, scheduleId)) throw Object.assign(new Error("Automation denied"), { status: 403 });
  } else {
    const s = listForChannel(entry.channelId).find((x) => x.id === scheduleId);
    if (s && !visible(s, access)) throw Object.assign(new Error("Automation denied"), { status: 403 });
  }
  return listScheduleRuns({ scheduleId, channelId: entry.channelId, limit: 30 })
    .map((r) => visibleScheduleRun(r)).map((r) => ({ ...Object.fromEntries(RUN_FIELDS.map((k) => [k, r[k] ?? null])), thread: runThread(r) || null, problem: runProblem(r) }))
    .map((r) => withThreadLink(entry.channelId, r));
}

// The automation a viewer may CHANGE: visible to them, and theirs to change. An automation runs as
// its creator, so letting anyone else rewrite or start it would run their words with the
// creator's identity and connections. Admins, the creator, and the owner of a DM may.
function ownedSchedule(access, userId, entry, scheduleId) {
  if (isApiSource(scheduleId)) throw Object.assign(new Error("API runs are started by their API token; revoke the token to stop them."), { status: 400, userFacing: true });
  const s = listForChannel(entry.channelId).find((x) => x.id === scheduleId);
  if (!s || !visible(s, access)) throw Object.assign(new Error("Not found"), { status: 404 });
  if (!canDelete(s, access, userId, entry)) throw Object.assign(new Error("Only the person who created this automation, or an admin, can change it."), { status: 403, userFacing: true });
  return s;
}

export function deleteAutomation(access, userId, entry, scheduleId) {
  if (isApiSource(scheduleId)) throw Object.assign(new Error("API runs are not deletable; revoke the token instead"), { status: 404 });
  return deleteSchedule(ownedSchedule(access, userId, entry, scheduleId).id, entry.channelId);
}

// Edit or pause/resume. Same validator as the admin console, without the host-access switch
// unless the caller is the admin console itself.
export async function updateAutomation(access, userId, entry, scheduleId, body, { allowSudo = false } = {}) {
  const current = ownedSchedule(access, userId, entry, scheduleId);
  const { patch, error } = await buildSchedulePatch(current, body, { allowSudo, allowOwner: access.user?.isAdmin === true });
  if (error) throw Object.assign(new Error(error), { status: 400, userFacing: true });
  if (!Object.keys(patch).length) return current;
  const updated = updateSchedule(current.id, patch, current);
  if (!updated) throw Object.assign(new Error("The automation changed while it was being edited. Reload and try again."), { status: 409, userFacing: true });
  return updated;
}

// Acknowledge errors: a person looked at them and handled them (fixed the cause, turned the
// automation back on), so the board shows it healthy again. `runId` acknowledges ONE run;
// without it every open error of the automation is acknowledged, plus a schedule-level verdict
// (undeliverable, interrupted). `undo` clears one run's acknowledgement. Same rule as editing:
// hiding an error from the creator is a change to their automation. An API source follows its
// own visibility rule: whoever may see its runs (an admin, or the token's creator) may
// acknowledge them; it has no schedule row, so there is no schedule-level verdict to mark.
export async function acknowledgeAutomation(access, userId, entry, scheduleId, body = {}) {
  const api = isApiSource(scheduleId);
  if (api && !apiVisible(access, userId, entry, scheduleId)) throw Object.assign(new Error("Not found"), { status: 404 });
  const s = api ? { id: scheduleId } : ownedSchedule(access, userId, entry, scheduleId);
  const runId = body?.runId === undefined || body?.runId === null || body?.runId === "" ? "" : body.runId;
  if (typeof runId !== "string" || runId.length > 64) throw Object.assign(new Error("Invalid run."), { status: 400, userFacing: true });
  const undo = body?.undo === true;
  if (undo && !runId) throw Object.assign(new Error("Choose the run to restore."), { status: 400, userFacing: true });
  const users = await getUsers();
  const by = { id: userId || "", name: users[userId]?.name || (access.user?.isAdmin === true ? "An admin" : "") };
  const newest = listScheduleRuns({ scheduleId: s.id, channelId: entry.channelId, limit: 30 }).find((r) => !["queued", "running"].includes(r.status));
  let ids;
  if (runId) {
    const run = getScheduleRun(runId, entry.channelId);
    if (!run || run.scheduleId !== s.id) throw Object.assign(new Error("That run no longer exists."), { status: 404, userFacing: true });
    if (!undo && !runProblem(run)) throw Object.assign(new Error("That run has no error to acknowledge."), { status: 400, userFacing: true });
    ids = [run.id];
  } else {
    ids = scheduleRunsSince({ scheduleId: s.id, channelId: entry.channelId, sinceMs: 0, limit: 2000 }).filter((r) => openProblem(r)).map((r) => r.id);
  }
  const changed = setScheduleRunsAcknowledged({ scheduleId: s.id, channelId: entry.channelId, runIds: ids, by: undo ? null : by });
  // The schedule-level verdict follows the newest run: acknowledged with "all", or with that run.
  const touchesState = !runId || runId === newest?.id;
  if (touchesState && !api) {
    const acknowledgedStatus = undo ? null : String(s.lastStatus || "") || null;
    if ((s.acknowledgedStatus ?? null) !== acknowledgedStatus) updateSchedule(s.id, { acknowledgedStatus });
  }
  await logEvent(undo ? "schedule_error_unacknowledged" : "schedule_errors_acknowledged", { id: s.id, channel: entry.channelId, by: by.id.slice(0, 64), runs: changed, scope: runId ? "run" : "all" }).catch(() => {});
  return { ok: true, acknowledged: undo ? 0 : changed, restored: undo ? changed : 0 };
}

// The ROI inputs of one automation: minutes of work a successful run saves, and what an hour of
// that work costs. A schedule's are part of the schedule (the same owner rule as any edit); an
// API source has no row, so whoever may see it — an admin or the token's creator — sets them.
export async function setAutomationRoi(access, userId, entry, scheduleId, body = {}) {
  const input = { minutes: roiMinutes(body?.minutesSaved), rate: roiRate(body?.hourlyRate) };
  if (isApiSource(scheduleId)) {
    if (!apiVisible(access, userId, entry, scheduleId)) throw Object.assign(new Error("Not found"), { status: 404 });
    setRoiAssignment("api", entry.channelId, scheduleId, input, userId);
  } else {
    await updateAutomation(access, userId, entry, scheduleId, { roiMinutes: input.minutes, roiHourlyRate: input.rate });
  }
  await logEvent("automation_roi_set", { id: String(scheduleId).slice(0, 64), channel: entry.channelId, by: String(userId || "").slice(0, 64), minutes: input.minutes, rate: input.rate }).catch(() => {});
  return { ok: true, minutesSaved: input.minutes, hourlyRate: input.rate };
}

export async function runAutomationNow(access, userId, entry, scheduleId) {
  const s = ownedSchedule(access, userId, entry, scheduleId);
  const { runScheduleNow } = await import("./scheduler.js");
  runScheduleNow(s.id, { by: userId || "dashboard" });
  return { started: true };
}

// ── The health board ──────────────────────────────────────────────────────────────────────────
const isOneTime = (s) => Boolean(s.once || (s.runAt && !s.intervalDays && !s.cron));
const DELIVERY_WORDS = { standard: "New thread", "daily-thread": "Daily thread", channel: "Channel post", "dm-on-match": "DM on match", thread: "Existing thread" };
export const BOARD_WINDOWS = [1, 7, 30];
// The board's fixed headline totals ("last 30 days"), whatever window is selected.
export const BOARD_TOTAL_DAYS = 30;

function kindOf(s) { return s.loop ? "Thread loop" : s.kind === "reminder" ? "Reminder" : "Task"; }

// What only a SCHEDULE knows about itself: its timing, its chat delivery, who may change it.
function scheduleFacts(s, { access, userId, users, now, entry }) {
  const next = scheduleNextRun(s, now);
  const may = canDelete(s, access, userId, entry);
  const kind = kindOf(s);
  return {
    schedule: s, id: s.id, kind, trigger: "scheduled", once: isOneTime(s), platform: platformOfConversation(s.channelId),
    title: s.description || (s.kind === "reminder" ? "Reminder" : "Scheduled task"),
    instructions: String(s.prompt || "").slice(0, 20_000), successCriteria: String(s.successCriteria || "").slice(0, 2000),
    recurrence: recurrenceWords(s),
    timing: { cron: s.cron || "", once: isOneTime(s), runAt: s.runAt || null, intervalDays: s.intervalDays || 0, loop: Boolean(s.loop) },
    nextRun: next ? next.toISOString() : null, nextRunText: next ? zonedStamp(next) : null,
    enabled: s.enabled !== false,
    delivery: s.delivery || "standard", deliveryWords: kind === "Reminder" ? "Channel post" : DELIVERY_WORDS[s.delivery || "standard"] || "New thread", posting: postingWords(s),
    resultPolicy: s.resultPolicy || "always", executionVisibility: s.executionVisibility || "visible",
    notify: s.notify || "channel", notifyUserId: s.notifyUserId || "", failureNotify: failureDestination(s) !== "none",
    // The failure settings. The webhook URL itself never leaves the gateway (it may carry a token):
    // the page sees its host and replaces it by entering a new one.
    failureDelivery: failureDestination(s), failureThread: s.failureThread || "", failureWebhookHost: webhookHost(s.failureWebhook),
    failurePing: s.failurePing || "none", failurePingUserId: s.failurePingUserId || "",
    hasMatchPrefix: Boolean(s.matchPrefix), deliveryThread: s.deliveryThread || "", sudo: s.sudo === true,
    createdBy: s.createdBy || "", createdByName: users[s.createdBy]?.name || "", mine: Boolean(userId) && s.createdBy === userId,
    canEdit: may, canDelete: may, canRunNow: may && !s.loop, canAcknowledge: may, canEditRoi: may,
    roiInput: { minutes: s.roiMinutes, rate: s.roiHourlyRate },
  };
}

// What only an API SOURCE knows: the credential behind it. It has no schedule to edit, run or
// delete; whoever may see it (an admin, or the token's creator) may acknowledge its errors.
function apiFacts(src, { userId, users, entry, apiRoi }) {
  return {
    schedule: null, id: src.id, kind: "API", trigger: "api", once: false,
    title: src.title, instructions: "", successCriteria: "", recurrence: apiRecurrence(src),
    timing: { cron: "", once: false, runAt: null, intervalDays: 0, loop: false }, nextRun: null, nextRunText: null,
    enabled: true, delivery: "", deliveryWords: "API caller", posting: "", resultPolicy: "always", executionVisibility: "visible",
    notify: "none", notifyUserId: "", failureNotify: Boolean(src.createdBy), failureDelivery: "none", failureThread: "", failureWebhookHost: "", failurePing: "none", failurePingUserId: "", hasMatchPrefix: false, deliveryThread: "", sudo: false,
    createdBy: src.createdBy, createdByName: users[src.createdBy]?.name || "", mine: Boolean(userId) && src.createdBy === userId,
    canEdit: false, canDelete: false, canRunNow: false, canAcknowledge: true, canEditRoi: true, revoked: src.revoked,
    roiInput: apiRoi.get(`${entry.channelId}\n${src.id}`) || { minutes: 0, rate: 0 },
  };
}

// The ONE board item, whatever starts the automation: a per-trigger facts block (above) over the
// same ledger reads, the same health verdict and the same fix steps.
function boardItem(facts, conv, ctx) {
  const { schedule, once, roiInput, ...shown } = facts;
  const runs = listScheduleRuns({ scheduleId: facts.id, channelId: conv.channelId, limit: 30 }).map((r) => visibleScheduleRun(r, ctx.historyStart));
  const windowRuns = scheduleRunsSince({ scheduleId: facts.id, channelId: conv.channelId, sinceMs: ctx.sinceMs }).map((r) => visibleScheduleRun(r, ctx.historyStart));
  const health = automationHealth(schedule, runs, windowRuns);
  const engineRun = runs.find((r) => r.engine || r.model);
  const sum = (key) => windowRuns.reduce((n, r) => n + (Number(r[key]) || 0), 0);
  const worth = roiRunTotals({ scheduleId: facts.id, channelId: conv.channelId, sinceMs: ctx.roiSinceMs });
  const month = runTotalsSince({ scheduleId: facts.id, channelId: conv.channelId, sinceMs: ctx.monthSinceMs, historyStart: ctx.historyStart });
  return {
    ...shown, channelId: conv.channelId, conversation: conv.name, personal: conv.personal,
    engine: engineRun ? { engine: engineRun.engine || "", model: engineRun.model || "" } : null,
    ...health,
    roi: roiOf({ minutes: roiInput.minutes, rate: roiInput.rate, defaultRate: ctx.defaultRate, counted: worth.counted, costUsd: worth.costUsd }),
    month,
    fix: health.problem ? fixSteps(health.problem.key, { kind: facts.kind, once, botName: ctx.botName }) : [],
    // The run API's limits as this source met them inside the window. The cap is gateway-wide.
    ...(facts.trigger === "api" ? { limits: { cap: API_MAX_INFLIGHT, inFlight: runs.filter((r) => ["queued", "running"].includes(r.status)).length,
      inFlightAll: ctx.liveApiRuns(), rejected: sum("rejectedCount"), deduplicated: sum("duplicates") } } : {}),
  };
}

// A schedule shown from a conversation the agent was removed from (automationBoard, to the person
// who created it): its own settings and its verdict, read only, because changing, running or
// acknowledging it needs the conversation, and every such request is refused by the endpoint's own
// conversation check (checkedConversation) whatever the page sends. What its runs left in the
// conversation is not shown: no thread to open, no run's own text, and a problem keeps its label
// and fix steps without the run's words. `agentAbsent` tells the page why it is read only.
function heldItem(item) {
  return {
    ...item, agentAbsent: true, canEdit: false, canDelete: false, canRunNow: false, canAcknowledge: false, canEditRoi: false,
    problem: item.problem ? { ...item.problem, message: item.problem.key === "undeliverable" ? item.problem.message : item.problem.label } : null,
    lastRun: item.lastRun ? { ...item.lastRun, summary: "", error: "", thread: null, url: undefined } : null,
  };
}

// Every automation the viewer may see, with its health verdict, plus the board's totals.
// `adminConsole` is the admin UI: every conversation on every platform, every DM, sudo rows.
// Otherwise it is exactly the Activity dashboard's rule (automationChannels above), with one
// addition: in a conversation the agent was removed from, the viewer's OWN schedules, read only
// (heldItem). Opening such a conversation (its runs, any change) stays refused.
export async function automationBoard(access, userId, { days = 7, now = new Date(), adminConsole = false, botName = "", teamId = "", windows = BOARD_WINDOWS, viewers } = {}) {
  const windowDays = windows.includes(Number(days)) ? Number(days) : windows.includes(7) ? 7 : windows[0];
  const sinceMs = now.getTime() - windowDays * 86400_000;
  const users = await getUsers();
  const historyStart = costHistoryStart();
  // ROI never sets value against spend it may not show: where the plan's cost history starts
  // inside the window, ROI counts from there (and says so) instead of from the window's start.
  const roiSinceMs = historyStart ? Math.max(sinceMs, historyStart.getTime()) : sinceMs;
  const monthSinceMs = now.getTime() - BOARD_TOTAL_DAYS * 86400_000;
  const defaultRate = getDefaultRoiRate();
  const apiRoi = roiAssignments("api");
  const automations = [];
  const conversations = [];
  let live = null;
  const liveApiRuns = () => live ?? (live = liveApiRunCount(now.getTime()));
  // The admin console sees everything as itself; the dashboard opens another chat system's
  // conversation as the account the viewer holds there (dashboard-viewers.ts).
  const who = adminConsole ? null : viewers || await conversationViewers(access, userId);
  for (const entry of await listChannels()) {
    const isApi = entry.channelId === API_CHANNEL_ID;
    if (isApi && access.user?.isAdmin !== true) continue;
    const signedIn = { access, userId };
    // Known before the membership check only on the signed-in account's own chat system.
    let viewer = isApi || adminConsole ? signedIn : who.own(entry);
    const rowsFor = (as) => ({ shown: isApi ? [] : listForChannel(entry.channelId).filter((s) => visible(s, as.access)), sources: apiSources(as.access, as.userId, entry.channelId) });
    let rows = viewer ? rowsFor(viewer) : null;
    if (rows ? !rows.shown.length && !rows.sources.length : !listForChannel(entry.channelId).length && !apiSourcesForChannel(entry.channelId, { isAdmin: true }).length) continue;
    let held = false;
    if (!adminConsole && !isApi) {
      const admitted = await who.in(entry, { list: true });
      if (admitted) {
        viewer = admitted;
        rows = rows || rowsFor(viewer);
      } else {
        // The agent was removed from this conversation, so its member list cannot be read and the
        // rule above never admits it. Its schedules stop being delivered, and the person who
        // created one must still be able to see that and how to fix it: the board shows each
        // viewer the schedules THEIR account created there, while the gateway's own stored rule
        // still admits that account, read only (heldItem). Nothing else of the conversation.
        viewer = await who.agentRemoved?.(entry);
        if (!viewer) continue;
        held = true;
        rows = { shown: listForChannel(entry.channelId).filter((s) => visible(s, viewer.access) && Boolean(viewer.userId) && s.createdBy === viewer.userId), sources: [] };
      }
    }
    const { shown, sources } = rows;
    if (!shown.length && !sources.length) continue;
    const dm = !isApi && isDM(entry);
    const meta = dm ? await getChannelMeta(entry.slug) : null;
    if (dm && !adminConsole && meta?.dmUserId && meta.dmUserId !== viewer.userId) continue;
    let name;
    if (isApi) name = "API runs without a conversation";
    else if (dm) {
      const owner = meta?.dmUserId || entry.userId || "";
      name = adminConsole ? (users[owner]?.name ? `DM · ${users[owner].name}` : "Direct message") : "Your direct messages";
    } else name = `#${String(await activityChannelName(entry)).replace(/^#+/, "")}`;
    if (who && !isApi) name += who.suffix(entry);
    const conv = { channelId: entry.channelId, name, personal: dm };
    const ctx = { access: viewer.access, userId: viewer.userId, users, now, sinceMs, historyStart, entry: isApi ? { ...entry, channelId: API_CHANNEL_ID } : entry, botName, liveApiRuns, roiSinceMs, monthSinceMs, defaultRate, apiRoi };
    const items = [...sources.map((src) => boardItem(apiFacts(src, ctx), conv, ctx)), ...shown.map((s) => boardItem(scheduleFacts(s, ctx), conv, ctx))]
      .map((item) => (held ? heldItem(item) : item.lastRun ? { ...item, lastRun: withThreadLink(entry.channelId, item.lastRun, teamId) } : item));
    automations.push(...items);
    conversations.push({ ...conv, count: items.length, attention: items.filter((a) => a.attention).length });
  }
  const totals = automations.reduce((t, a) => {
    t.runs += a.stats.runs; t.finished += a.stats.finished; t.judged += a.stats.judged; t.succeeded += a.stats.succeeded; t.failed += a.stats.failed;
    t.notDelivered += a.stats.notDelivered; t.costUsd += a.stats.costUsd; return t;
  }, { runs: 0, finished: 0, judged: 0, succeeded: 0, failed: 0, notDelivered: 0, costUsd: 0 });
  // Last 30 days across every automation in scope; cost counts only where the plan's cost history shows it.
  const month = automations.reduce((t, a) => { t.runs += a.month.runs; t.costUsd += a.month.costUsd; return t; }, { runs: 0, costUsd: 0 });
  const costSinceMs = historyStart ? Math.max(monthSinceMs, historyStart.getTime()) : monthSinceMs;
  const counts = { broken: 0, degraded: 0, healthy: 0, paused: 0 };
  for (const a of automations) counts[a.health] += 1;
  // The people the settings can name (owner, who to ping), for the chat systems on this board only.
  const platforms = new Set(automations.map((a) => a.platform).filter(Boolean));
  const directory = peopleDirectory(users, { isPlatform: isPlatformId, defaultPlatform: DEFAULT_PLATFORM, skip: isApiPrincipal });
  const people = Object.fromEntries(Object.entries(directory).filter(([platform]) => platforms.has(platform))
    .map(([platform, list]) => [platform, list.map(({ id, name, isAdmin }) => ({ id, name, isAdmin }))]));
  return {
    people,
    viewer: { isAdmin: access.user?.isAdmin === true, adminConsole, userId: userId || "" },
    windowDays, generatedAt: now.toISOString(), botName,
    // The Slack workspace, so a row can open its conversation or its last run in the Slack app.
    // A run on another chat system carries that system's own stored thread link (`lastRun.url`), or none.
    teamId: /^[A-Z0-9]{2,32}$/.test(String(teamId || "")) ? String(teamId) : "",
    kpis: { ...totals, costUsd: Math.round(totals.costUsd * 100) / 100, successRate: totals.judged ? totals.succeeded / totals.judged : null },
    totals: { days: BOARD_TOTAL_DAYS, runs: month.runs, costUsd: Math.round(month.costUsd * 100) / 100,
      costSince: new Date(costSinceMs).toISOString(), costLimited: costSinceMs > monthSinceMs },
    roi: { ...roiTotals(automations.map((a) => a.roi)), defaultRate, since: new Date(roiSinceMs).toISOString(), limited: roiSinceMs > sinceMs },
    counts, attention: automations.filter((a) => a.attention).length,
    conversations: conversations.sort((a, b) => b.attention - a.attention || a.name.localeCompare(b.name)),
    automations,
  };
}

// The red badge on the dashboards' Automations menu item: the board's own "Needs attention" count
// for this viewer and scope, over the board range the viewer saved (`automationPreferences`, the
// same record both dashboards open the board with; no record reads as the default), cached for a
// minute per viewer, scope AND range (automation-attention.ts), so a newly saved range is counted
// at once.
export async function automationAttention(access, userId, { adminConsole = false } = {}) {
  const days = automationPreferences(userId ? await getUser(userId) : null).automationDays;
  return attentionCount(`${adminConsole ? "console" : "activity"}:${userId || ""}:${days}`,
    async () => (await automationBoard(access, userId, { days, adminConsole })).attention);
}

// The admin console's conversation lookup: any stored conversation, on any platform.
export async function consoleChannel(channelId) {
  if (channelId === API_CHANNEL_ID) return { channelId, slug: "api", name: "API runs", synthetic: true };
  const entry = typeof channelId === "string" && channelId.length <= 200 ? await getChannelEntry(channelId) : null;
  if (!entry) throw Object.assign(new Error("Unknown conversation"), { status: 404 });
  return { ...entry, channelId };
}

// The admin console's access: every conversation, every row, sudo included.
export const ADMIN_CONSOLE_ACCESS = Object.freeze({ user: Object.freeze({ isAdmin: true }), allows: async () => true });

// ── A person's day ranges ─────────────────────────────────────────────────────────────────────
// The board's and the ROI page's selected ranges live on the person's own user record
// (`automationBoardDays`, `automationRoiDays`), never in the browser. A stored value outside its
// set reads as the default, so a record never hands a page a range the server would not serve.
export const BOARD_DEFAULT_DAYS = 7;
export const ROI_DEFAULT_DAYS = 30;
export function automationPreferences(user) {
  const days = user?.automationBoardDays, roiDays = user?.automationRoiDays;
  return { automationDays: BOARD_WINDOWS.includes(days) ? days : BOARD_DEFAULT_DAYS, roiDays: ROI_WINDOWS.includes(roiDays) ? roiDays : ROI_DEFAULT_DAYS };
}
const PREFERENCE_FIELDS = Object.freeze({ days: ["automationBoardDays", BOARD_WINDOWS], roiDays: ["automationRoiDays", ROI_WINDOWS] });
const badPreferences = () => Object.assign(new Error("Choose 1, 7 or 30 days for the board and 7, 30 or 90 days for ROI."), { status: 400, userFacing: true });
// The record fields a request body sets: one or both ranges as numbers of their set, nothing else.
// Never an owner, and never a field merged from the body.
export function automationPreferencesPatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badPreferences();
  const keys = Object.keys(body);
  if (!keys.length || keys.some((key) => !Object.hasOwn(PREFERENCE_FIELDS, key))) throw badPreferences();
  const patch = {};
  for (const key of keys) {
    const [field, allowed] = PREFERENCE_FIELDS[key];
    if (typeof body[key] !== "number" || !allowed.includes(body[key])) throw badPreferences();
    patch[field] = body[key];
  }
  return patch;
}
// Saves the ranges on `userId`'s existing record and returns what it now holds. A record that is
// gone is never re-created for a display choice: that is a 404.
export async function saveAutomationPreferences(userId, body) {
  const patch = automationPreferencesPatch(body);
  const user = userId ? await setUser(userId, (current) => (current ? patch : null)) : null;
  if (!user) throw Object.assign(new Error("Unknown user"), { status: 404 });
  return automationPreferences(user);
}
