// This channel's recurring (cron), interval and one-time schedules as one gateway tool,
// `schedules`, whose `action` creates, lists, reads the run history of, updates or deletes one
// (src/mcp/tool-actions.ts). The gate (buildControlPlane in ../gateway-server.js) decides per
// action: a sudo task keeps its organization admin's card; the older names are retired
// (../tool-names.ts).
import { PROJECT_TOOLSET } from "../../gateway/project-tools.ts";
import { z } from "zod";
import { addSchedule, listForChannel, updateSchedule, deleteSchedule, countEnabledForChannel } from "../../config/schedules.js";
import { costHistoryStart } from "../../ee/cost-history.js";
import { listScheduleRuns, getScheduleRun, scheduleRunSummary, visibleScheduleRun } from "../../gateway/schedule-runs.js";
import { apiSourceVisible, isApiSource } from "../../gateway/api-run-history.js";
import { validateScheduleOptions } from "../../config/schedule-options.js";
import { isAdmin } from "../../config/store.js";
import { cronValid, minIntervalMinutes, nextCronRun } from "../../util/cron.js";
import { daemonTimeZone, isUtcZone, zonedStamp } from "../../util/timezone.js";
import { getScheduleMinIntervalMinutes, getScheduleMaxPerChannel } from "../../config/settings.js";
import { roiMinutes, roiRate, ROI_MAX_MINUTES, ROI_MAX_RATE } from "../../gateway/roi.js";
import { nameConversationMentions } from "../../platforms/automation-mentions.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformOr } from "../../platforms/registry.js";
import { actionTool } from "../tool-actions.ts";
import { buildNotifyPatch, failureDestination, webhookHost } from "../../gateway/automation-notify.ts";
import { buildSchedulePatch, scheduleOwnerError } from "../../config/schedule-patch.js";
import { validDeliveryThreadFor } from "../../config/schedule-options.js";
import { assertPublicHttpUrl } from "../../web/security.js";

// Every schedule time in this file is the DAEMON's wall clock (the scheduler tick evaluates crons
// against it). The zone has to travel WITH the time or it gets relabelled on the way to the user:
// the channel container's own clock was Etc/UTC, and a `15 9 * * 1-5` cron was reported live as
// "9:15 UTC" for a schedule that fires 09:15 in Bucharest (QA ART-002). The container runtime now
// exports the daemon's TZ too, but a stated zone is what makes the reply verifiable rather than a
// second thing that has to be configured right. The stamps name the zone; this sentence tells the
// agent to keep the name when it repeats them.
export function zoneHint() {
  const tz = daemonTimeZone();
  if (!tz || isUtcZone(tz)) return "";
  return ` (Times are the gateway's local zone, ${tz} — say the zone when you tell the user, and don't convert it.)`;
}

// A read-time preview, never a new persisted scheduling field. Cron uses the same daemon
// clock/helper as creation; one-time/interval rows retain their stored due time, even if overdue.
// This describes nominal eligibility, not a guarantee of immediate delivery or engine admission.
export function scheduleNextRun(schedule, now) {
  if (!schedule.enabled) return null;
  const next = schedule.once || schedule.intervalDays
    ? new Date(schedule.runAt)
    : nextCronRun(schedule.cron, now);
  return next && Number.isFinite(next.getTime()) ? next : null;
}

// One schema per field, shared by the actions that take it (optional where an action may omit it),
// so the flat listing schema holds one entry per field.
const ID = z.string();
const PROMPT = z.string();
const TITLE = z.string();
const SUCCESS_CRITERIA = z.string().max(2000);
const ROI_MINUTES = z.number().min(0).max(ROI_MAX_MINUTES);
const ROI_RATE = z.number().min(0).max(ROI_MAX_RATE);
const VISIBILITY = z.enum(["visible", "silent"]);
const RESULT_POLICY = z.enum(["always", "on-result", "on-failure"]);
const DELIVERY = z.enum(["standard", "daily-thread", "channel", "dm-on-match", "thread"]);
const PING = z.enum(["channel", "owner", "user", "none"]);
const FAILURE_DELIVERY = z.enum(["run-thread", "channel", "thread", "dm", "webhook", "none"]);

export function register(server, ctx) {
  const { channelId, slug, createdBy, text } = ctx;
  // A run the gateway did not vouch for (ctxFromClaims `unvouchedPrincipal`) names a person who
  // did not write the turn. A schedule it created or edited would later fire as that person,
  // with their rank and personal scope. The control server does not register these tools for
  // such a run; this is the second refusal behind that.
  const project = ctx.toolset === PROJECT_TOOLSET;
  const unvouched = ctx.unvouchedPrincipal === true && !project;
  const visibleSchedules = () => listForChannel(channelId).filter(s => !project || s.privateAccess === false);
  const UNVOUCHED = "Schedules can only be created or changed from a message a person wrote in this conversation; this turn was started by the gateway.";
  // Whom `notify:'user'` pings: a member of this conversation's own chat system.
  const memberId = `the person's ${platformOr(platformOfConversation(channelId)).label} member id`;

  // ── Scheduling (any allowed user) ──────────────────────────────────────────────
  const create = async ({ execution_visibility, result_policy, failure_notify, sudo, delivery_thread, cron, interval_days, in_minutes, run_at, prompt, description, success_criteria, roi_minutes_saved, roi_hourly_rate, notify, notify_user, failure_delivery, failure_thread, failure_webhook, failure_ping, failure_ping_user, owner, delivery, match_prefix, kind, ack, ack_escalate_minutes, ack_dm_minutes }) => {
    if (!channelId) return text("No channel context — cannot schedule here.");
    if (unvouched) return text(UNVOUCHED);
    // A raw provider mention token saved here would be replayed verbatim by the run and posted
    // as escaped text; save the sanctioned "@Name" form the outbound resolver turns into a ping.
    prompt = await nameConversationMentions(prompt, channelId);
    if (description) description = await nameConversationMentions(description, channelId);
    // The owner an automation runs as: the requester, or — an organization admin's choice only —
    // another approved person of this conversation.
    let scheduleOwner = createdBy;
    if (owner !== undefined && String(owner).replace(/[<@>]/g, "").trim() !== createdBy) {
      if (!(await ctx.requireAdmin?.())) return text("Only organization admins can create an automation owned by someone else.");
      const ownerId = String(owner).replace(/[<@>]/g, "").trim();
      const problem = await scheduleOwnerError({ channelId }, ownerId);
      if (problem) return text(problem);
      scheduleOwner = ownerId;
    }
    if (sudo === true && (!(await ctx.requireAdmin?.()) || !(await isAdmin(scheduleOwner)))) return text("Only organization admins can create sudo schedules under their own admin identity.");
    const deliveryThread = delivery === "thread" ? String(delivery_thread || ctx.threadKey || "").trim() : "";
    const failureInput = Object.fromEntries(Object.entries({ failureDelivery: failure_delivery, failureThread: failure_delivery === "thread" ? String(failure_thread || ctx.threadKey || "").trim() : failure_thread,
      failureWebhook: failure_webhook, failurePing: failure_ping, failurePingUserId: failure_ping_user }).filter(([, v]) => v !== undefined));
    const failure = await buildNotifyPatch({ kind: kind || "task", channelId, createdBy: scheduleOwner }, failureInput,
      { checkUrl: (url) => assertPublicHttpUrl(url), validThread: (key) => validDeliveryThreadFor(channelId, key) });
    if (failure.error) return text(failure.error);
    const optionError = validateTaskOptions({ ...argumentsToOptions({ execution_visibility, result_policy, failure_notify, sudo, delivery_thread: deliveryThread }), ...failure.patch, delivery }, kind || "task", channelId);
    if (optionError) return text(optionError);
    if (project && (sudo === true || scheduleOwner !== createdBy)) return text("A project schedule must use the project container and its requester.");
    const taskOptions = { ...(project ? { privateAccess: false } : {}), executionVisibility: execution_visibility, resultPolicy: result_policy, failureNotify: failure_notify, deliveryThread, sudo, successCriteria: String(success_criteria || "").trim(), roiMinutes: roiMinutes(roi_minutes_saved), roiHourlyRate: roiRate(roi_hourly_rate), ...failure.patch };
    const mode = notify || "channel";
    if (mode === "owner" && !scheduleOwner) return text("notify \"owner\" needs an owner; name the person with notify:\"user\" and notify_user instead.");
    // The HTTP run API principal is not a person to ping: an API-created user-mode schedule must
    // name its recipient.
    const notifyUserId = mode === "user" ? String(notify_user || "").replace(/[<@>]/g, "").trim() || (ctx.apiPrincipal ? "" : scheduleOwner) : "";
    if (mode === "user" && !notifyUserId) return text(`notify "user" needs notify_user (${memberId}) when the schedule is created from an HTTP API run.`);
    const who = mode === "channel" ? "@channel" : mode === "user" ? `<@${notifyUserId}>` : mode === "owner" ? `the owner <@${scheduleOwner}>` : "(quiet, no ping)";

    // Reminder-kind fields (no-op for a plain task): a single posted message + optional ✅ chain.
    const reminderFields = {
      kind: kind || "task",
      ack: kind === "reminder" ? Boolean(ack) : false,
      escalateAfterMin: ack_escalate_minutes ?? 120,
      dmAfterMin: ack_dm_minutes ?? 60,
      escalationStyle: "thread",
    };

    // Per-channel ceiling on enabled schedules (runaway backstop).
    const maxPer = getScheduleMaxPerChannel();
    if (countEnabledForChannel(channelId) >= maxPer) {
      return text(`This channel already has ${maxPer} enabled schedules (the limit). Delete one first with \`schedules\` action \`delete\`.`);
    }

    if (delivery === "dm-on-match" && (kind === "reminder" || !scheduleOwner || !String(match_prefix || "").trim())) {
      return text("dm-on-match requires a task, a requesting user, and a nonempty match_prefix. Only matching results are DM'd; routine checks and errors stay in the schedule status.");
    }
    if (interval_days !== undefined) {
      if (!Number.isInteger(interval_days) || interval_days < 1 || interval_days > 365 || cron || in_minutes || run_at || kind === "reminder" || delivery === "daily-thread") {
        return text("interval_days requires 1–365 days, a task, and no cron, in_minutes, run_at, or daily-thread delivery.");
      }
      const when = new Date(Date.now() + interval_days * 24 * 60 * 60_000);
      const s = addSchedule({ channelId, slug, prompt, description, createdBy: scheduleOwner, notify: mode, notifyUserId, delivery,
        matchPrefix: String(match_prefix || "").trim(), intervalDays: interval_days, runAt: when.toISOString(), ...reminderFields, ...taskOptions });
      return text(`${optionsHint(s)}✅ Scheduled (id ${s.id}): "${description || prompt}" — every ${interval_days} days, next run ${zonedStamp(when)}${delivery === "dm-on-match" ? `; only results beginning with ${JSON.stringify(s.matchPrefix)} are DM'd to the creator, then checks stop` : `, notifies ${who}`}.${zoneHint()}`);
    }

    // One-time mode: in_minutes or run_at given → fire once, then auto-delete.
    const oneTime = (typeof in_minutes === "number" && in_minutes > 0) || (typeof run_at === "string" && run_at.trim());
    if (oneTime) {
      if (delivery === "daily-thread") return text("Daily-thread delivery is only available for recurring task schedules.");
      let when;
      if (typeof in_minutes === "number" && in_minutes > 0) when = new Date(Date.now() + in_minutes * 60_000);
      else when = new Date(run_at);
      if (!Number.isFinite(when.getTime())) return text(`Couldn't parse the time. Use \`in_minutes\` (e.g. 120) or \`run_at\` ISO like "2026-06-26T15:30".`);
      if (when.getTime() <= Date.now() - 60_000) return text("That time is in the past — pick a future time.");
      const s = addSchedule({ channelId, slug, prompt, description, createdBy: scheduleOwner, notify: mode, notifyUserId, delivery, matchPrefix: String(match_prefix || "").trim(), runAt: when.toISOString(), once: true, ...reminderFields, ...taskOptions });
      const what = reminderFields.kind === "reminder" ? "One-time reminder" : "One-time task";
      // The stamp NAMES the zone and gives the UTC equivalent, so the reply cannot be relabelled
      // by an agent that formats the instant against some other clock (QA ART-002).
      return text(`${optionsHint(s)}✅ ${what} scheduled (id ${s.id}) for ${zonedStamp(when)}: "${description || prompt}", notifies ${who}${reminderFields.ack ? " · requires ✅" : ""}.${zoneHint()}`);
    }

    // Recurring mode: require a valid cron and enforce the minimum-interval floor.
    if (!cron || !cronValid(cron)) return text(`Invalid cron "${cron || ""}". Use 5 fields (e.g. "0 9 * * *"), or pass in_minutes/run_at for a one-time task.`);
    if (delivery === "daily-thread" && kind === "reminder") return text("Daily-thread delivery is only available for task schedules, not reminders.");
    const floor = getScheduleMinIntervalMinutes();
    const gap = minIntervalMinutes(cron);
    if (gap !== null && gap < floor) {
      return text(`That cron fires every ~${gap} min, which is more often than the ${floor}-min minimum for gateway schedules. For a short-interval check that stays in THIS thread ("every few minutes until X"), use your harness's own loop pacing (the /loop skill: ScheduleWakeup or CronCreate — the gateway re-arms the thread; see the gateway-usage reference loops.md). Otherwise use a less frequent schedule (e.g. hourly "0 * * * *") or a one-time task.`);
    }
    const s = addSchedule({ channelId, slug, cron, prompt, description, createdBy: scheduleOwner, notify: mode, notifyUserId, delivery, matchPrefix: String(match_prefix || "").trim(), ...reminderFields, ...taskOptions });
    const what = reminderFields.kind === "reminder" ? "Reminder" : "Scheduled";
    const next = nextCronRun(cron);
    const nextText = next ? ` · next run ${zonedStamp(next)}` : "";
    return text(`${optionsHint(s)}✅ ${what} (id ${s.id}): "${description || prompt}" — cron \`${cron}\`${nextText}, notifies ${who}${s.delivery === "daily-thread" ? " · one thread per day" : s.delivery === "channel" ? " · posts directly in channel" : ""}${reminderFields.ack ? " · requires ✅" : ""}.${zoneHint()}`);
  };

  const show = async ({ id } = {}) => {
    const list = visibleSchedules();
    const now = new Date();
    if (id) {
      const schedule = list.find((s) => s.id === id);
      if (!schedule) return text("No schedule in this channel.");
      const keys = ["id", "prompt", "description", "successCriteria", "roiMinutes", "roiHourlyRate", "createdBy", "kind", "cron", "runAt", "once", "intervalDays", "enabled", "notify", "notifyUserId", "delivery", "deliveryThread", "executionVisibility", "resultPolicy", "failureNotify", "failureDelivery", "failureThread", "failurePing", "failurePingUserId", "matchPrefix", "loop", "sudo"];
      const next = scheduleNextRun(schedule, now);
      return text(JSON.stringify({ ...Object.fromEntries(keys.map((key) => [key, schedule[key]])), failureWebhookHost: webhookHost(schedule.failureWebhook) || null,
        nextRun: next?.toISOString() ?? null, nextRunLocal: next ? zonedStamp(next) : null }));
    }
    if (!list.length) return text("No schedules in this channel.");
    return text(
      list
        .map((s) => {
          const next = scheduleNextRun(s, now);
          const cadence = cadenceOf(s);
          return `• ${s.id} [${s.enabled ? "on" : "off"}]${s.sudo ? " [sudo · gateway host]" : ""} ${cadence} · next run ${next ? zonedStamp(next) : "unavailable"} — ${s.description || s.prompt} (${s.executionVisibility || "visible"}; ${s.resultPolicy || "always"}; last ${s.lastStatus || "not run"}; ${s.delivery === "dm-on-match" ? `DM creator only on ${JSON.stringify(s.matchPrefix)}` : `notifies ${s.notify === "user" ? `<@${s.notifyUserId}>` : s.notify || "channel"}${s.delivery === "daily-thread" ? ", one thread/day" : s.delivery === "channel" ? ", direct in channel" : ""}`})`;
        })
        .join("\n") + (zoneHint() ? `\n${zoneHint().trim()}` : "")
    );
  };

  const runs = async ({ schedule_id, run_id, limit, before }) => {
    if (!channelId) return text("No channel context.");
    if (project) {
      if (!run_id && !schedule_id) return text("Supply the id of a project schedule to read its runs.");
      const id = run_id ? getScheduleRun(run_id, channelId)?.scheduleId : schedule_id;
      if (!visibleSchedules().some(row => row.id === id)) return text("No project schedule with that id in this channel.");
    }
    const historyStart = costHistoryStart();
    // HTTP API runs share this ledger but keep their own visibility rule: an organization
    // admin, or the person who created the token behind the run. Nobody else reads them here,
    // and a channel-wide listing never includes them.
    const apiDenied = async (sourceId) => isApiSource(sourceId) && !apiSourceVisible(channelId, sourceId, { isAdmin: Boolean(await ctx.requireAdmin?.()), userId: createdBy });
    if (run_id) {
      const run = getScheduleRun(run_id, channelId);
      if (run && await apiDenied(run.scheduleId)) return text(JSON.stringify({ error: "No run in this channel." }));
      return text(JSON.stringify(visibleScheduleRun(run, historyStart) || { error: "No run in this channel." }));
    }
    if (schedule_id && await apiDenied(schedule_id)) return text(JSON.stringify({ summary: null, runs: [] }));
    const scheduledOnly = !schedule_id;
    return text(JSON.stringify({ summary: scheduleRunSummary(schedule_id, channelId, historyStart, { scheduledOnly }), runs: listScheduleRuns({ scheduleId: schedule_id, channelId, limit, before, scheduledOnly }).map((run) => visibleScheduleRun(run, historyStart)) }));
  };

  const update = async ({ id, prompt, expected_prompt, description, success_criteria, roi_minutes_saved, roi_hourly_rate, notify, notify_user, failure_delivery, failure_thread, failure_webhook, failure_ping, failure_ping_user, owner, ...options }) => {
    if (unvouched) return text(UNVOUCHED);
    const current = visibleSchedules().find(s => s.id === id);
    if (!channelId || !current) return text("No schedule in this channel.");
    const editingSudo = current.sudo === true || options.sudo !== undefined;
    if (editingSudo && !(await ctx.requireAdmin?.())) return text("Only organization admins can configure or edit sudo schedules.");
    const nextSudo = options.sudo ?? current.sudo;
    if (nextSudo && !(await isAdmin(current.createdBy))) return text("Couldn't change this task: its creator must currently be an organization admin to own a sudo schedule.");
    if (nextSudo && expected_prompt === undefined) return text("Couldn't change this sudo schedule. Read `schedules` action `list` with id and pass its exact prompt as expected_prompt before retrying.");
    const editingContent = prompt !== undefined || description !== undefined || success_criteria !== undefined;
    if (editingContent) {
      if (!createdBy || (current.createdBy !== createdBy && !(await ctx.requireAdmin?.()))) return text("Only the schedule creator or a gateway admin can change its instructions, title or success criteria.");
      if (current.loop) return text("Use the thread loop controls to change a loop; this tool edits ordinary schedules.");
      if (expected_prompt === undefined) return text("Read `schedules` action `list` with id and pass its exact prompt as expected_prompt before editing instructions or title.");
      if (prompt !== undefined && !prompt.trim()) return text("The task prompt cannot be empty.");
    }
    const patch = argumentsToOptions(options);
    if (prompt !== undefined) patch.prompt = await nameConversationMentions(prompt, current.channelId || channelId);
    if (description !== undefined) patch.description = await nameConversationMentions(description, current.channelId || channelId);
    if (success_criteria !== undefined) patch.successCriteria = success_criteria.trim();
    // ROI inputs are the creator's or an admin's estimate, like the title: nobody else rewrites them.
    if (roi_minutes_saved !== undefined || roi_hourly_rate !== undefined) {
      if (!createdBy || (current.createdBy !== createdBy && !(await ctx.requireAdmin?.()))) return text("Only the schedule creator or a gateway admin can change its ROI values.");
      if (roi_minutes_saved !== undefined) patch.roiMinutes = roiMinutes(roi_minutes_saved);
      if (roi_hourly_rate !== undefined) patch.roiHourlyRate = roiRate(roi_hourly_rate);
    }
    if (patch.delivery === "thread" && !patch.deliveryThread) patch.deliveryThread = ctx.threadKey || "";
    // Who is pinged and where failures go: the same validator as the Automations page. A failure
    // webhook sends this automation's errors outside the gateway, and a new owner runs it with
    // their accounts, so neither is open to everyone in the channel.
    const notifyBody = Object.fromEntries(Object.entries({ notify, notifyUserId: notify_user, failureDelivery: failure_delivery,
      failureThread: failure_delivery === "thread" && failure_thread === undefined && !current.failureThread ? ctx.threadKey || "" : failure_thread,
      failureWebhook: failure_webhook, failurePing: failure_ping, failurePingUserId: failure_ping_user, owner: owner === undefined ? undefined : String(owner).replace(/[<@>]/g, "").trim() })
      .filter(([, v]) => v !== undefined));
    if (Object.keys(notifyBody).length) {
      if (notifyBody.failureWebhook !== undefined && (!createdBy || (current.createdBy !== createdBy && !(await ctx.requireAdmin?.())))) return text("Only the automation's owner or a gateway admin can send its failures to a webhook.");
      const built = await buildSchedulePatch({ ...current, ...patch }, notifyBody, { allowOwner: Boolean(await ctx.requireAdmin?.()) });
      if (built.error) return text(built.error);
      Object.assign(patch, built.patch);
    }
    const next = { ...current, ...patch };
    const error = validateTaskOptions(next, current.kind, channelId);
    if (error) return text(error);
    if (next.delivery === "daily-thread" && current.once) return text("Daily-thread delivery requires a recurring task.");
    if (next.delivery === "dm-on-match" && (!next.createdBy || !current.matchPrefix)) return text("DM on match requires a creator and match prefix.");
    if (patch.delivery && patch.delivery !== current.delivery) Object.assign(patch, { dailyThreadDate: "", dailyThreadTs: "" });
    const updated = updateSchedule(id, patch, { ...current, ...((editingContent || nextSudo) ? { prompt: expected_prompt } : {}) });
    if (!updated) return text("Couldn't update the schedule: it changed or was deleted. Read `schedules` action `list` with id again and retry without dropping other changes.");
    return text(`Updated ${id}: ${editingContent ? "instructions/title saved for future fires; " : ""}${patch.roiMinutes !== undefined || patch.roiHourlyRate !== undefined ? `ROI ${updated.roiMinutes || 0} min/run at ${updated.roiHourlyRate ? `$${updated.roiHourlyRate}/h` : "the default rate"}; ` : ""}${updated.sudo ? "sudo on gateway host; " : ""}${updated.executionVisibility || "visible"}, ${updated.resultPolicy || "always"}, delivery ${updated.delivery}, pings ${updated.notify || "channel"}, failures → ${failureDestination(updated)}${updated.failurePing && updated.failurePing !== "none" ? ` (pings ${updated.failurePing})` : ""}${patch.createdBy ? `; owner now <@${updated.createdBy}>` : ""}.`
      + storedReadBack(updated, { promptChanged: prompt !== undefined }));
  };

  const remove = async ({ id }) => {
    if (unvouched) return text(UNVOUCHED);
    if (project && !visibleSchedules().some(row => row.id === id)) return text("No project schedule with that id in this channel.");
    const ok = deleteSchedule(id, channelId);
    return text(ok ? `🗑️ Deleted schedule ${id}.` : `No schedule ${id} in this channel.`);
  };

  actionTool(server, ctx, {
    name: "schedules",
    header: "This channel's scheduled tasks — RECURRING (cron), every N days, or ONE-TIME — and their run history. "
      + "Times are the GATEWAY's local zone — never assume UTC.",
    actions: {
      create: {
        audience: "everyone",
        fields: {
          execution_visibility: VISIBILITY.optional(), result_policy: RESULT_POLICY.optional(), failure_notify: z.boolean().optional(), sudo: z.boolean().optional(),
          delivery_thread: z.string().optional(), cron: z.string().optional(), interval_days: z.number().int().positive().optional(), in_minutes: z.number().optional(),
          run_at: z.string().optional(), prompt: PROMPT, description: TITLE.optional(), success_criteria: SUCCESS_CRITERIA.optional(),
          roi_minutes_saved: ROI_MINUTES.optional(), roi_hourly_rate: ROI_RATE.optional(), notify: PING.optional(),
          notify_user: z.string().optional(), failure_delivery: FAILURE_DELIVERY.optional(), failure_thread: z.string().optional(), failure_webhook: z.string().max(2000).optional(),
          failure_ping: PING.optional(), failure_ping_user: z.string().optional(), owner: z.string().optional(), delivery: DELIVERY.optional(), match_prefix: z.string().optional(), kind: z.enum(["task", "reminder"]).optional(),
          ack: z.boolean().optional(), ack_escalate_minutes: z.number().optional(), ack_dm_minutes: z.number().optional(),
        },
        line:
          "schedule a task in THIS channel — either RECURRING (cron) or ONE-TIME (run once, then it " +
          "auto-deletes). For a fixed interval, pass `interval_days` (1–365; first run after that many days). " +
          "For recurring cron, pass `cron`, a 5-field expression 'minute hour day-of-month " +
          "month day-of-week' (e.g. '0 9 * * *' = every day 09:00; '0 9 * * 1' = Mondays 09:00). Times are " +
          "the GATEWAY's local zone — never assume UTC: the reply names the zone and the next fire " +
          "time, and that is what you quote to the user. For a one-time reminder/task, pass " +
          "`in_minutes` (run N minutes from now — e.g. " +
          "120 for 'in 2 hours') OR `run_at` (an ISO-8601 local datetime like '2026-06-26T15:30'); leave " +
          "`cron` empty. `prompt` is what to do (for a reminder, the person's own words, unembellished); `description` is the title in the 'Running:' " +
          "announcement. It runs as YOU (your tokens/mode) in this channel's folder. " +
          `A reminder someone asks for THEMSELF ('remind me …') pings that person: \`kind:'reminder'\`, \`notify:'user'\` with ${memberId} in \`notify_user\`. ` +
          "Otherwise LEAVE `notify` AND `delivery` UNSET unless the user explicitly asked for them: the defaults (`notify:'channel'` = " +
          "@channel in the run's own thread; `delivery:'standard'` = a 'Running:' announcement with the " +
          "result threaded beneath it) are what 'remind the channel/us/everyone …' and 'every morning do X' mean. " +
          `\`notify:'user'\` for another person (their id in \`notify_user\`) or \`notify:'none'\` only when the user ` +
          "asked for that person or for silence. `delivery:'channel'` (result posted top-level, no thread) " +
          "and `delivery:'daily-thread'` (one top-level Running message per server-local day, every run " +
          "threaded beneath it; recurring tasks only) are opt-in, only when the user asked for them. " +
          "`delivery:'dm-on-match'` needs `match_prefix`: no routine messages or failure posts; only a result beginning with that prefix is DM'd to the creator, then the schedule stops. Failures remain visible in schedule status. " +
          "Use execution_visibility:'silent' to omit startup announcements, independently of the destination. " +
          "Use result_policy:'on-result' to suppress only explicitly reported healthy no-op checks; unreported outcomes are never success. " +
          "Use result_policy:'on-failure' (usually with execution_visibility:'silent') to post NOTHING while runs succeed and only a failed, blocked, interrupted or unreported run. " +
          "failure_notify:false hides failure posts but keeps errors in run history. delivery:'thread' sends results to delivery_thread (defaults to THIS thread), with a fresh agent session per fire. " +
          "`notify:'owner'` pings the automation's owner (follows an ownership change). Failures are a separate setting, only when the user asked: " +
          "`failure_delivery` = 'run-thread' (default: the run's own thread) | 'channel' (a new top-level message) | 'thread' (failure_thread, defaults to THIS thread) | 'dm' (the owner's direct message) | 'webhook' (failure_webhook, a public http(s) URL that receives a JSON POST; when it cannot be reached the notice is posted in the conversation instead; a URL the automation does not already hold is saved only after an approval card a member with write access clicks, so tell the person a card will ask) | 'none'; " +
          "`failure_ping` = 'channel' | 'owner' | 'user' (failure_ping_user) | 'none' (default). " +
          "`owner` (organization admins only) makes another approved person of this conversation the owner: the automation then runs as THEM, with their accounts. " +
          "When the user says what a run is worth, pass `roi_minutes_saved` (minutes of manual work ONE successful run saves) and `roi_hourly_rate` (what an hour of that work costs, USD; omit to use the gateway default) — the Automations and ROI dashboards compute time saved, value and ROI from them; never invent these numbers. " +
          "Every task receives a structured outcome-report instruction automatically; pass `success_criteria` (optional goal, e.g. 'a draft reply exists in Gmail for every unread client email') when the user states what a successful run must produce — the agent then checks and reports against it; history exposes engine completion separately from agent-reported task success and connections. " +
          "schedules must fire no more often than the configured minimum interval (default 60 min). " +
          "NOT for a short repeat in THIS thread ('check every minute, three times', 'keep checking until X'): that is a loop — " +
          "Claude Code's native pacing tools (`ScheduleWakeup`/`CronCreate`), which the gateway re-arms in this thread. Never chain " +
          "one-time `in_minutes` schedules to emulate a repeat. Without pacing tools, say so and only OFFER a schedule (fresh " +
          "context-less session per fire, the channel's engine, the configured recurring floor); create it only after the user accepts. " +
          "Only when the user explicitly requests host execution, set `sudo:true`: an organization admin can create an ordinary task that runs directly on the gateway host with permission bypass. It needs an admin approval and the creator must still be an admin at every fire; sudo is never inherited from this thread. " +
          "Set `kind:'reminder'` to post a SINGLE reminder message instead of running a Claude session " +
          "(no token cost, no restatement). With `ack:true` the reminder requires a ✅: if nobody reacts " +
          "within `ack_escalate_minutes` (default 120) a 2nd notice is posted, then after `ack_dm_minutes` " +
          "(default 60) more the creator is DM'd and the chain closes; a ✅ at any time closes it",
        handler: create,
      },
      list: {
        audience: "everyone",
        fields: { id: ID.optional() },
        line: "list the scheduled tasks in this channel, with read-time next-run previews in the gateway timezone. "
          + "Pass `id` to read one task's complete prompt and configuration before updating it; nextRun (UTC ISO) and nextRunLocal are derived, not stored. "
          + "Disabled or unresolvable schedules have null previews; one-time/interval previews retain the stored due time, including overdue times. "
          + "A preview is not a delivery guarantee",
        handler: show,
      },
      runs: {
        audience: "everyone",
        fields: { schedule_id: z.string().optional(), run_id: z.string().optional(), limit: z.number().int().min(1).max(100).optional(), before: z.string().optional() },
        line: "read this channel's automation health history and logs (including deleted/one-time schedules); narrow it with `schedule_id`, read one run with `run_id`, page with `limit` and `before`. "
          + "Engine facts and agent-reported task/connection outcomes are separate. "
          + "Operational history is retained for 90 days; structured costs follow the plan cost-history window. No historical backfill",
        handler: runs,
      },
      update: {
        audience: "everyone",
        fields: {
          id: ID, prompt: PROMPT.optional(), expected_prompt: z.string().optional(), description: TITLE.optional(), success_criteria: SUCCESS_CRITERIA.optional(),
          roi_minutes_saved: ROI_MINUTES.optional(), roi_hourly_rate: ROI_RATE.optional(), execution_visibility: VISIBILITY.optional(),
          result_policy: RESULT_POLICY.optional(), failure_notify: z.boolean().optional(), delivery: DELIVERY.optional(), delivery_thread: z.string().optional(), sudo: z.boolean().optional(),
          notify: PING.optional(), notify_user: z.string().optional(), failure_delivery: FAILURE_DELIVERY.optional(), failure_thread: z.string().optional(),
          failure_webhook: z.string().max(2000).optional(), failure_ping: PING.optional(), failure_ping_user: z.string().optional(), owner: z.string().optional(),
        },
        line: "update an existing task (`id`) in THIS channel. To change its instructions, first read action `list` with `id`, then pass the complete replacement prompt and expected_prompt (the exact old prompt); preserve unrelated instructions. "
          + "Prompt/title/success_criteria changes require the creator or a gateway admin and apply to future fires. Never delete/recreate the task to edit its prompt. "
          + "The answer reads the saved task back (id, title, when, the stored prompt): report those values as stored. "
          + "Visibility, result filtering, error notifications and delivery can also be changed, and so can who is pinged: notify ('channel' | 'owner' | 'user' + notify_user | 'none'), failure_delivery ('run-thread' | 'channel' | 'thread' + failure_thread | 'dm' | 'webhook' + failure_webhook | 'none'; a webhook that cannot be reached falls back to a post in the conversation) and failure_ping ('channel' | 'owner' | 'user' + failure_ping_user | 'none'). A failure webhook needs the owner or an admin, and a new URL is saved only after an approval card a member with write access clicks. owner (organization admins only) hands the automation to another approved person of this conversation; it then runs as them, with their accounts. "
          + "roi_minutes_saved / roi_hourly_rate set the ROI inputs (creator or admin; 0 clears). "
          + "sudo:true opts an admin-owned ordinary task into gateway-host execution with permission bypass and an admin approval; sudo:false returns it to the container. "
          + "Sudo configuration and edits require an admin. Supply expected_prompt for every edit that leaves sudo enabled. Sessions remain fresh per fire",
        handler: update,
      },
      delete: {
        audience: "everyone",
        fields: { id: ID },
        line: "delete a scheduled task in this channel by its `id`",
        handler: remove,
      },
    },
  });
}

function cadenceOf(s) {
  return s.intervalDays ? `every ${s.intervalDays} days` : s.once ? "one-time" : `cron \`${s.cron}\``;
}

// The update's answer IS the read-back: the values as the store now holds them, read from the row
// updateSchedule returned (never from the call's arguments), so the reply to the person can be a
// read-back of stored state without a second `list` call. A long prompt is shown up to
// READ_BACK_PROMPT characters; a prompt this call did not change is only counted.
const READ_BACK_PROMPT = 1500;
export function storedReadBack(s, { promptChanged = false, now = new Date() } = {}) {
  const next = scheduleNextRun(s, now);
  const prompt = String(s.prompt || "");
  const shown = prompt.length > READ_BACK_PROMPT ? `${prompt.slice(0, READ_BACK_PROMPT)}… (${prompt.length - READ_BACK_PROMPT} more characters)` : prompt;
  return "\nStored now (read back from the saved task; report these values as stored):"
    + `\n- id: ${s.id} [${s.enabled ? "on" : "off"}]`
    + `\n- title: ${s.description ? JSON.stringify(s.description) : "(none)"}`
    + `\n- when: ${cadenceOf(s)} · next run ${next ? zonedStamp(next) : "unavailable"}`
    + (promptChanged ? `\n- prompt: ${JSON.stringify(shown)}` : `\n- prompt: unchanged (${prompt.length} characters)`)
    + "\nEvery field this call did not set is as it was.";
}

function argumentsToOptions(o) {
  const mapping = { execution_visibility: "executionVisibility", result_policy: "resultPolicy", failure_notify: "failureNotify", delivery_thread: "deliveryThread", delivery: "delivery", sudo: "sudo" };
  return Object.fromEntries(Object.entries(o).filter(([key, value]) => Object.hasOwn(mapping, key) && value !== undefined).map(([key, value]) => [mapping[key], value]));
}

function validateTaskOptions(options, kind, channelId) {
  return validateScheduleOptions({ ...options, kind, channelId });
}

function optionsHint(s) {
  if (s.sudo) return `Run options: sudo on the gateway host with permission bypass; ${s.executionVisibility}, ${s.resultPolicy}, ${s.delivery}.\n`;
  if (s.executionVisibility !== "silent" && s.resultPolicy === "always" && s.delivery !== "thread" && s.failureNotify !== false) return "";
  return `Run options: ${s.executionVisibility}, ${s.resultPolicy}, ${s.delivery}${s.deliveryThread ? ` (${s.deliveryThread})` : ""}; failure messages ${s.failureNotify ? "on" : "off"}.\n`;
}
