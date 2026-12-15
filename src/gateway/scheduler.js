// Daemon-side cron runner. Every minute it reads the schedule store (which the scheduler MCP
// server may have just written from a gated AI run) and fires any enabled schedule whose cron
// matches the current minute: it runs the saved prompt as a fresh Claude session in that channel
// (as the schedule's creator) and posts the result to the channel.
import { randomUUID } from "node:crypto";
import { getSchedules, updateSchedule, deleteSchedule, getSchedulerCursor, saveSchedulerCursor, claimScheduleMinute } from "../config/schedules.js";
import { getChannelMeta } from "../config/store.js";
import { getAcks, addAck, updateAck, deleteAck } from "../config/acks.js";
import { plainFailureText } from "../util/process-outcome.js";
import { cronMatches, elapsedMinutes } from "../util/cron.js";
import { runMessage as defaultRunMessage } from "./run.js";
import { applyLoopWakeup, consumeTick, isLoopRow, stopThreadLoops, threadLoops } from "./loops.js";
import { logEvent } from "../util/logger.js";
import { FAILED_OUTCOMES, automationPrompt, classifyScheduleResult, suppressScheduleResult, stripAutomationResult } from "./schedule-outcome.js";
import { createScheduleRun, getScheduleRun, updateScheduleRun, appendScheduleRunEvent } from "./schedule-runs.js";
import { recordTaskOutcome, recordRunEvent, alertFailureStreak } from "./automation-run-recorder.js";
import { redactLogValue } from "../util/redact.js";
import { normalizeUsage, createUsageBank } from "./usage.js";
import { deliverResult, postNoticeWithAutomation, postNoticeWithMenu } from "../platforms/deliver.ts";
import { runQueue } from "./thread-turn-owner.ts";
import { asConnector, postNotice, postDirectMessage, automationTarget } from "../platforms/notify.js";
import { enterConversationLane } from "../platforms/session-controls.ts";
import { platformOr } from "../platforms/registry.js";
import { platformOfConversation } from "../platforms/ids.js";
import { nameConversationMentions } from "../platforms/automation-mentions.ts";
import { ackByCheckmark, newAckId, reminderAckButtons, reminderAckHint, reminderAckUi } from "./reminder-acks.ts";
import { uiCard, uiLinkButton } from "../platforms/ui-intent.ts";
import { notifyMention, noticeWithMention, plainSlackControls, slackNotifyMarkup } from "../platforms/notify-mentions.ts";
import { rememberOwnPost } from "../platforms/own-posts.ts";
import { storedAuthorRefused } from "./stored-author.ts";
import { archivedExplanation, closedByChatSystem } from "./conversation-presence.ts";
import { deliverAutomationFailure, failureDestination, publicWebhookPoster, resultPing } from "./automation-notify.ts";

const MAX_CONCURRENT_SCHED = 5; // most schedules allowed to run at once (runaway fan-out backstop)
// How many times a one-time schedule may actually EXECUTE before we stop retrying it. Only a real
// execution counts: Slack being unreachable never burns an attempt, so an outage postpones the
// schedule instead of consuming it.
const MAX_ONCE_ATTEMPTS = 2;
let slackRef = null;
const running = new Set(); // schedule ids currently executing
const firedThisMinute = new Map(); // id -> minute key, to avoid double-fire within a minute

// A delivery the destination can never accept: the bot is not in the channel any more, or the
// channel is gone or archived. Retrying such a delivery every minute forever is what one archived
// channel's weekly task did for five weeks (54,858 schedule_error events on one deployment).
const PERMANENT_DELIVERY_ERROR = /\b(channel_not_found|not_in_channel|is_archived|channel_is_archived)\b/;
// The paused status names why the channel is archived (gateway/conversation-presence.ts): the bot
// removed, or the channel archived or deleted in its chat system.
const archivedStatus = (meta) => `paused: ${closedByChatSystem(meta) ? "channel archived or deleted in its chat system — unarchive it there to resume" : archivedExplanation(meta, "schedule")}`;

function retireUndeliverable(sched, reason, lastStatus = `undeliverable: ${reason}`) {
  if (sched.activeRunId) {
    updateScheduleRun(sched.activeRunId, { deliveryStatus: "failed", errorKind: "delivery", error: reason });
    appendScheduleRunEvent(sched.activeRunId, { kind: "delivery_abandoned" });
  }
  sched.pendingDelivery = null;
  sched.executionState = "undeliverable";
  sched.activeRunId = null;
  sched.lastStatus = lastStatus;
  updateSchedule(sched.id, { lastRun: new Date().toISOString(), lastStatus,
    executionState: "undeliverable", pendingDelivery: null, executionThread: null, activeRunId: null });
}

// A schedule whose channel is archived (the bot was removed) neither runs nor delivers: there is
// nobody to post to. Its row stays, enabled, so a re-invite resumes it on its next due minute. A
// saved result or an interrupted execution is retired the same way a permanent delivery failure
// is; the status is written once per archival, not once per minute.
async function pauseForArchivedChannel(sched, meta = null) {
  const status = archivedStatus(meta);
  const alreadyPaused = sched.lastStatus === status;
  // The ledger keeps the explicit reason; the row keeps the paused status so the next fire still
  // recognises this archival instead of re-pausing (and re-logging) every other cron minute.
  if (needsRecovery(sched)) retireUndeliverable(sched, closedByChatSystem(meta) ? "channel archived or deleted in its chat system" : "channel archived (bot removed)", status);
  else if (!alreadyPaused) updateSchedule(sched.id, { lastStatus: status });
  if (alreadyPaused) return;
  await logEvent("schedule_paused", { id: sched.id, channel: sched.channelId, slug: sched.slug, reason: "channel_archived" });
}

// A schedule (a loop tick and a reminder included) fires as its creator. When that person may no
// longer talk in the conversation (un-approved, taken off a restricted conversation's named
// members, excluded: stored-author.ts asks the typed door's own rule), the fire does not start and
// the row is PAUSED: disabled, so it does not come due again every minute, with a status an
// operator can search for. Nothing resumes it on its own, not even re-approving the creator: a
// current user re-creates it, or it is resumed by hand once its creator is allowed again.
// A ONE-TIME schedule has no later fire to resume for: its only run was refused, so its row is
// retired like any one-time row whose run is over (it would otherwise stay, disabled, for ever).
// The run ledger and the audit row keep what happened.
export const CREATOR_PAUSED_STATUS = "paused: its creator is no longer allowed to use the agent here";
// The same rule for the other refusal no later fire can get past on its own: the harness its run
// needs (its loop thread's session, a pin) is not approved in this conversation, so every fire
// would post the same refusal until someone changed the approved harnesses or stopped it
// (channel-engines.js). Refused by the run itself (run.ts / admission), so the run did happen.
export const HARNESS_PAUSED_STATUS = "paused: its harness is not approved in this conversation";

const PAUSE_REASONS = Object.freeze({
  creator_not_allowed: {
    status: CREATOR_PAUSED_STATUS, errorKind: "creator_access",
    summary: "its creator is no longer allowed to use the agent in this conversation.",
    why: () => "the person who created it is no longer allowed to use the agent in this conversation.",
    remedy: (once) => (once ? "A current user can create it again." : "A current user can create it again, or an admin can approve its creator again and resume it."),
  },
  harness_not_approved: {
    status: HARNESS_PAUSED_STATUS, errorKind: "engine_disabled",
    summary: "the harness its run needs is not approved in this conversation.",
    why: (refusal) => refusal,
    remedy: (once) => (once ? "Create it again once that is settled." : "Resume it once that is settled."),
  },
});

async function pauseForCreatorAccess(client, sched, run, threadTs) {
  await pauseSchedule(client, sched, run, threadTs, "creator_not_allowed");
}

// The run was refused because its harness is not approved here: paused like a creator who lost
// access, its refusal said once instead of at every fire.
async function pauseForUnapprovedHarness(client, sched, run, threadTs, refusal) {
  await pauseSchedule(client, sched, run, threadTs, "harness_not_approved", String(refusal || "").trim());
}

async function pauseSchedule(client, sched, run, threadTs, reason, refusal = "") {
  const facts = PAUSE_REASONS[reason];
  const title = (sched.description || sched.prompt || "scheduled task").trim().slice(0, 200);
  const loop = isLoopRow(sched);
  const once = isOneTime(sched);
  sched.enabled = false;
  updateSchedule(sched.id, { enabled: false, lastStatus: facts.status, executionState: "paused", executionThread: null, activeRunId: null });
  updateScheduleRun(run.id, { status: "skipped", outcomeSource: "gateway", errorKind: facts.errorKind, deliveryStatus: "suppressed", completedAt: new Date().toISOString(),
    summary: `${once ? "Cancelled" : "Paused"}: ${facts.summary}` });
  appendScheduleRunEvent(run.id, { kind: reason });
  await logEvent("schedule_paused", { id: sched.id, channel: sched.channelId, slug: sched.slug, author: sched.createdBy, reason, ...(once ? { retired: true } : {}) });
  retireOneTime(sched);
  // A schedule whose failures are silenced (`failureNotify: false`) or that only ever speaks in a
  // direct message on a match is not announced in the conversation, as for every other failure of
  // such a schedule; the pause, the ledger and the audit row stand either way.
  if (sched.failureNotify === false || sched.delivery === "dm-on-match") return;
  // One plain notice where the schedule delivers: its own thread when it has one, else the conversation.
  const what = loop ? "This loop" : sched.kind === "reminder" ? `The reminder *${title}*` : `The scheduled task *${title}*`;
  const then = once ? "was cancelled and did not run" : "was paused and did not run";
  try {
    await postNotice(client, { conversationId: sched.channelId, threadKey: threadTs || "",
      text: `⏸️ ${what} ${then}: ${facts.why(refusal)} ${facts.remedy(once)}` });
  } catch {
    /* the pause and its audit rows stand; the notice is best-effort */
  }
}

// One-time ("run at") schedules delete themselves once they've run; recurring ones never do.
function isOneTime(sched) {
  return Boolean(sched.once || (sched.runAt && !sched.intervalDays));
}

// The prefix is matched on the engine's own answer (`answerContent`), never on gateway notes the
// run put in front of it (a license fallback, a model refusal, a provider retry): a correct
// "FOUND: …" after a failover is still a finding. The DM still carries the delivered `content`.
function isQuietMatch(sched, result) {
  const raw = typeof result?.answerContent === "string" ? result.answerContent : result?.content;
  // A report block the model put before the answer is not part of the answer.
  const answer = typeof raw === "string" ? stripAutomationResult(raw) : raw;
  return sched.delivery === "dm-on-match" && typeof answer === "string" &&
    answer.trimStart().startsWith(sched.matchPrefix || "FOUND:");
}

function loopWasRemoved(sched) {
  return isLoopRow(sched) && sched.resumeThread &&
    !threadLoops(sched.channelId, sched.threadTs).some(row => row.id === sched.id && row.enabled);
}

// `ownPost` marks the posted result (and its thread) as the bot's own unattended report, carrying
// the fire's session binding on surfaces that declare `ownPostReplies` (platforms/own-posts.ts).
// Its reply menu leads with ⏰ Automation (`automationId`), which opens this automation's settings.
async function deliverScheduledResult(client, sched, result, threadTs, deliver, ownPost = { kind: "schedule" }) {
  if (loopWasRemoved(sched)) {
    updateScheduleRun(sched.activeRunId, { deliveryStatus: "suppressed" });
    return;
  }
  const run = getScheduleRun(sched.activeRunId);
  updateScheduleRun(sched.activeRunId, { deliveryAttempts: (run?.deliveryAttempts || 0) + 1, deliveryStatus: "pending" });
  appendScheduleRunEvent(sched.activeRunId, { kind: "delivery_attempt" });
  if (suppressScheduleResult(sched, result)) {
    updateScheduleRun(sched.activeRunId, { deliveryStatus: "suppressed" });
    appendScheduleRunEvent(sched.activeRunId, { kind: "delivery_suppressed" });
    return;
  }
  // Saved checkpoints may predate report stripping; never reclassify a saved valid outcome.
  result = { ...result, content: stripAutomationResult(result.content) };
  // Thread loop ticks use the plain prompt, without an outcome-report instruction.
  if (!(isLoopRow(sched) && sched.resumeThread) && result.automationOutcome?.source === "unreported") {
    const notice = `Automation outcome not reported: ${result.automationOutcome.summary}`;
    result.content = [result.content.trim(), notice].filter(Boolean).join("\n\n");
  }
  if (sched.delivery === "dm-on-match") {
    if (isQuietMatch(sched, result)) {
      const sent = await postDirectMessage(client, { userId: sched.createdBy, text: result.content.trim() });
      if (!sent) throw new Error("conditional schedule could not open or deliver the creator DM");
    }
    updateScheduleRun(sched.activeRunId, { deliveryStatus: isQuietMatch(sched, result) ? "delivered" : "suppressed" });
    await announceReportedFailure(client, sched, result, threadTs, false);
    return;
  }
  // A silent daily-thread schedule creates its day's thread only once useful output exists.
  if (sched.executionVisibility === "silent" && sched.delivery === "daily-thread" && !threadTs) {
    threadTs = await taskDeliveryThread(client, sched, sched.description || "Scheduled task", new Date(), true);
    sched.executionThread = threadTs;
    updateSchedule(sched.id, { executionThread: threadTs });
  }
  const outcome = result.automationOutcome;
  const content = result.content?.trim() || (outcome ? `Automation ${outcome.status}: ${outcome.summary}` : "Automation task outcome was not reported.");
  const direct = sched.delivery === "channel";
  await deliver(client, { channel: sched.channelId, threadKey: threadTs || undefined,
    result: { ...result, content }, trustedPrefix: direct ? notifyPrefix(sched) : "",
    ...(direct && !slackNotifyMarkup(sched.channelId) ? { notifyMention: await surfaceMention(client, sched.channelId, sched) } : {}), ownPost,
    automationId: sched.id });
  // The announcement that roots the result's thread continues the same session.
  if (threadTs && ownPost?.sessionKey) {
    try { rememberOwnPost({ conversationId: sched.channelId, messageId: threadTs, threadKey: threadTs, root: true, ...ownPost }); }
    catch { /* best effort: the result itself is delivered */ }
  }
  updateScheduleRun(sched.activeRunId, { deliveryStatus: "delivered", deliveryThread: threadTs || "" });
  appendScheduleRunEvent(sched.activeRunId, { kind: "delivered" });
  await announceReportedFailure(client, sched, result, threadTs, true);
}

// A run that FINISHED with a failed outcome (FAILED_OUTCOMES: the agent reported `failed`, or the
// gateway classified an engine error without an answer) is announced where the automation's
// failures go, exactly as a run that threw: a new message, an existing thread, the owner's DM or
// the webhook, with the failure ping. When the result was posted in the conversation and failures
// go to the run's own thread, that result already is the notice, so nothing more is posted. "Don't
// post" never reaches here: resultPosts suppressed the result before delivery. Called once, after
// the result's delivery succeeded, so a delivery retry announces it once and a delivery failure
// is announced by runSchedule's own catch instead.
async function announceReportedFailure(client, sched, result, threadTs, resultPosted) {
  const outcome = result?.automationOutcome;
  if (!FAILED_OUTCOMES.has(outcome?.status)) return;
  if (resultPosted && failureDestination(sched) === "run-thread") return;
  const name = String(sched.description || sched.prompt || sched.id || "Scheduled task").trim().slice(0, 200);
  const summary = String(outcome.summary || "").trim() || "The run reported a failure.";
  // One plain text for every destination (a DM gets it as written): no emphasis markup that one
  // surface would show literally, and no Slack control sequence from the saved name or the report.
  const text = `⏰ Scheduled task “${plainSlackControls(name)}” failed: ${plainSlackControls(summary)}`;
  await postAutomationFailure(client, sched, { runThread: threadTs || "", runId: sched.activeRunId, error: summary, slack: text });
}

export function nextIntervalRun(sched, now = Date.now()) {
  const intervalMs = sched.intervalDays * 24 * 60 * 60_000;
  const planned = Date.parse(sched.runAt);
  if (!Number.isFinite(planned) || !intervalMs) return "";
  return new Date(planned + (Math.floor(Math.max(0, now - planned) / intervalMs) + 1) * intervalMs).toISOString();
}

// Retire a one-time schedule at its DELIVERY boundary. It used to be deleted up front, before
// runSchedule even started — so a restart (or a Slack outage) in the middle of the run destroyed
// the only record that the task was ever supposed to happen. The row now survives until its output
// is actually in the channel; `running`/`firedThisMinute`/`runAttempts` handle double-firing.
function retireOneTime(sched) {
  if (isOneTime(sched)) deleteSchedule(sched.id);
}

function minuteKey(d) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
}

// The notify ping prefix: @channel, @person, or nothing ("none" = quiet, no notification). This is
// Slack mrkdwn; every other surface gets its own native mention through surfaceMention().
// A schedule's "owner" ping resolves to its CURRENT owner (automation-notify.ts); a ping object
// that is already resolved (an ack row, a failure ping) passes through unchanged.
const pingOf = (setting) => (setting && "createdBy" in setting ? resultPing(setting) : setting);
function notifyPrefix(setting) {
  const ping = pingOf(setting) || {};
  if (ping.notify === "channel") return "<!channel> ";
  if (ping.notify === "user" && ping.notifyUserId) return `<@${ping.notifyUserId}> `;
  return "";
}

// The person a Slack reminder card mentions (its renderer writes Slack's own mention): the notify
// user, whose ping the message text also carries.
const notifyPerson = (setting) => (setting.notify === "user" && setting.notifyUserId ? String(setting.notifyUserId) : "");
// The reaction a Slack reminder card offers beside its button: Slack takes the reminder's own emoji.
const slackAckReaction = (emoji) => `:${emoji || "white_check_mark"}:`;

// The same ping on a non-Slack surface (platforms/notify-mentions.ts): a Google Chat inline mention
// (`users/all` for the space), a Teams mention entity, or null — Teams bots cannot mention a whole
// channel, so a channel-wide notify posts there without a ping rather than with fake markup.
async function surfaceMention(client, conversationId, setting) {
  try { return await notifyMention(conversationId, pingOf(setting), { connector: asConnector(client) }); } catch { return null; }
}

// Where a failure notice goes and whom it pings: the automation's failure settings
// (automation-notify.ts). A webhook or DM that cannot be reached falls back to the conversation.
// In the run's thread the notice carries the reply menu led by ⏰ Automation; posted anywhere else
// in the conversation it carries ⏰ Automation alone.
let webhookPoster = null;
async function postAutomationFailure(client, sched, notice) {
  try {
    return await deliverAutomationFailure(sched, notice, {
      post: async ({ threadKey, slack, markdown, ping, runThread }) => {
        const notice = slackNotifyMarkup(sched.channelId) ? { text: `${notifyPrefix(ping)}${slack}` }
          : noticeWithMention(sched.channelId, markdown, await surfaceMention(client, sched.channelId, ping));
        const post = runThread ? postNoticeWithMenu : postNoticeWithAutomation;
        return post(client, { channel: sched.channelId, threadKey, ...notice, automationId: sched.id });
      },
      dm: (userId, text) => postDirectMessage(client, { userId, text }),
      webhook: async (url, payload, key) => {
        if (!webhookPoster) webhookPoster = publicWebhookPoster((await import("./api-runs.js")).fetchPublicUrl);
        const result = await webhookPoster(url, payload, key);
        await logEvent(result.ok ? "schedule_failure_webhook" : "schedule_failure_webhook_error", { id: sched.id, channel: sched.channelId, ...(result.ok ? {} : { error: result.error }) }).catch(() => {});
        return result;
      },
    });
  } catch {
    return null; // a failure notice never turns into a second failure
  }
}

// A gateway notice in the destination's own form: Slack mrkdwn with the inline prefix, or standard
// Markdown run through the surface formatter (which defangs any control sequence in the saved text)
// with the native mention in front.
async function notifyNotice(client, setting, conversationId, { slack, markdown }) {
  if (slackNotifyMarkup(conversationId)) return { text: `${notifyPrefix(setting)}${slack}` };
  return noticeWithMention(conversationId, markdown, await surfaceMention(client, conversationId, setting));
}

// "React ✅ to acknowledge." on a surface without the Acknowledge button. Slack keeps its emoji code.
const plainAckHint = (emoji) => (ackByCheckmark({ ackEmoji: emoji }) ? "✅" : `:${emoji}:`);

// The text of a reminder post, without the label the renderer is about to add. People (and agents
// writing a `schedules` `create` prompt) naturally phrase a reminder as "Reminder: review the QA
// results", and the "⏰ *Reminder:*" prefix then stuttered — "⏰ *Reminder:* Reminder: review the
// QA results" (QA ART-001). Exactly ONE leading label is removed, so a deliberate
// "Reminder: Reminder: …" still shows one and text that merely mentions the word keeps it.
export function reminderBody(text) {
  return String(text || "").trim().replace(/^reminders?\s*:\s*/i, "").trim();
}

export function scheduleDayKey(now = new Date()) {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// Resolve the Slack thread used by an ordinary scheduled task. Daily-thread schedules keep one
// visible top-level anchor per server-local calendar day; later fires reuse it without another
// channel-level banner. Persist immediately after Slack accepts the anchor, before the engine run,
// so a daemon restart mid-run still finds the correct thread.
export async function taskDeliveryThread(client, sched, title, now = new Date(), resultAnchor = false) {
  if (sched.delivery === "thread") return sched.deliveryThread || null;
  if (sched.executionVisibility === "silent" && !resultAnchor) {
    return sched.delivery === "daily-thread" && sched.dailyThreadDate === scheduleDayKey(now) ? sched.dailyThreadTs || null : null;
  }
  // Channel delivery intentionally skips the "Running" anchor. The result is posted top-level
  // after the run, giving admins a true channel-vs-thread choice rather than a cosmetic label.
  if (["channel", "dm-on-match"].includes(sched.delivery)) return null;
  if (sched.delivery === "daily-thread") {
    const date = scheduleDayKey(now);
    if (sched.dailyThreadDate === date && sched.dailyThreadTs) return sched.dailyThreadTs;
    const anchor = await postNotice(client, {
      conversationId: sched.channelId,
      ...(resultAnchor ? { text: `⏰ *Automation reports:* ${title}` }
        : await notifyNotice(client, sched, sched.channelId, { slack: `⏰ *Running:* ${title}`, markdown: `⏰ **Running:** ${title}` })),
    });
    const anchorThread = anchor?.threadKey || anchor?.messageId || null;
    if (anchorThread) {
      updateSchedule(sched.id, { dailyThreadDate: date, dailyThreadTs: anchorThread });
      sched.dailyThreadDate = date;
      sched.dailyThreadTs = anchorThread;
    }
    return anchorThread;
  }

  const announcement = await postNotice(client, {
    conversationId: sched.channelId,
    ...await notifyNotice(client, sched, sched.channelId, { slack: `⏰ *Running:* ${title}`, markdown: `⏰ **Running:** ${title}` }),
  });
  return announcement?.threadKey || announcement?.messageId || null;
}

// The session key for ONE fire of a schedule. Two properties, both deliberate:
//
//  1. It is SYNTHETIC — never a Slack thread_ts, so it can never collide with a human thread's
//     session (platforms/thread-keys.ts resolves it to "there is no thread; post top-level").
//  2. It is unique per FIRE, because a scheduled run is contractually a fresh, context-less
//     session every time (gateway-usage/references/reminders.md, and the `schedules` tool's `create`
//     description say so in as many words).
//
// It used to be built from the run's delivery thread, which only LOOKED per-fire: `standard`
// delivery announces every run, so each fire brought a new announcement ts — but `daily-thread`
// delivery reuses ONE anchor for the whole server-local day, so every later fire of that day
// landed on the previous fire's key and RESUMED its session (QA AUT-DAILY-THREAD-01: fire 1
// isNewSession:true, fire 2 isNewSession:false, same key). Threading the delivery is `threadTs`'s
// job and only `threadTs`'s job; the session key must not be derived from it.
//
// The stamp is monotonic rather than a bare `Date.now()` so that two fires landing in the same
// millisecond (one tick catching up several minutes at once) still get different keys.
let lastFireStamp = 0;
export function scheduleSessionKey(sched, now = Date.now()) {
  const stamp = Number(now);
  lastFireStamp = Math.max(Number.isFinite(stamp) ? stamp : Date.now(), lastFireStamp + 1);
  return `sched-${sched.id}-${lastFireStamp}`;
}

export async function runSchedule(sched, { runner: runMessage = defaultRunMessage, deliver = deliverResult } = {}) {
  if (running.has(sched.id)) return;
  if (isOneTime(sched) && sched.executionState === "delivered") { retireOneTime(sched); return; }
  running.add(sched.id);
  const client = automationTarget(slackRef, sched.channelId);
  let threadTs = sched.executionThread || (sched.delivery === "thread" ? sched.deliveryThread : null) || null;
  // Reuse the same run for recovery/delivery; a new fire gets a distinct immutable history id.
  const recovering = Boolean(sched.pendingDelivery || ["queued", "running"].includes(sched.executionState));
  let run;
  try {
    const scheduleMeta = await getChannelMeta(sched.slug).catch(() => null);
    if (scheduleMeta?.archived) {
      await pauseForArchivedChannel(sched, scheduleMeta);
      return;
    }
    run = recovering && sched.activeRunId ? getScheduleRun(sched.activeRunId) : null;
    if (!run) run = createScheduleRun(sched);
    sched.activeRunId = run.id;
    updateSchedule(sched.id, { activeRunId: run.id });
    if (!client) {
      // No destination transport = no delivery. A one-time schedule keeps its durable row (and its full attempt
      // budget) so the next tick after the outage still runs it, instead of being deleted unrun.
      updateScheduleRun(run.id, sched.pendingDelivery
        ? { deliveryStatus: "failed", errorKind: "delivery", error: "Destination transport is not connected." }
        : { status: "skipped", completedAt: new Date().toISOString(), summary: "Destination transport is not connected.", deliveryStatus: "failed" });
      appendScheduleRunEvent(run.id, { kind: "transport_unavailable" });
      await logEvent("schedule_skip", { id: sched.id, reason: "destination transport not connected" });
      return;
    }
    if (isOneTime(sched) && sched.executionState === "delivered") {
      retireOneTime(sched);
      return;
    }
    // A completed output can be retried without re-running its tools. A previous execution
    // without that checkpoint has unknown external effects and requires a human reconciliation.
    if (sched.pendingDelivery) {
      // Older checkpoints have no task report: classify conservatively without rerunning tools.
      if (!sched.pendingDelivery.automationOutcome) sched.pendingDelivery = classifyScheduleResult(sched.pendingDelivery);
      recordTaskOutcome(run.id, sched.pendingDelivery);
      await deliverScheduledResult(client, sched, sched.pendingDelivery, threadTs, deliver);
      await finishScheduleDelivery(client, sched, sched.pendingDelivery, threadTs);
      return;
    }
    if (sched.executionState === "running" || (isOneTime(sched) && sched.runAttempts > 0 && !sched.executionState && sched.kind !== "reminder")) {
      updateSchedule(sched.id, { enabled: false, executionState: "interrupted", lastStatus: "interrupted: external actions unknown; inspect before retrying" });
      updateScheduleRun(run.id, { status: "interrupted", taskStatus: "interrupted", engineStatus: "interrupted", deliveryStatus: "suppressed", completedAt: new Date().toISOString(), summary: "Interrupted before result checkpoint; external actions unknown. Inspect before retrying." });
      appendScheduleRunEvent(run.id, { kind: "interrupted" });
      await postAutomationFailure(client, sched, { runThread: threadTs || "", runId: run.id, error: "interrupted",
        slack: "⏰ A scheduled task was interrupted before its result was saved. It was paused without running again because external actions may already have happened. Inspect the task before explicitly retrying." });
      return;
    }
    // A NEW execution is about to start as the schedule's creator (a saved result above was
    // produced while they were still allowed, so it is delivered). Ask again whether that person
    // may talk here before anything is counted, announced, posted or run.
    if (await storedAuthorRefused({ channelId: sched.channelId, authorId: sched.createdBy, origin: "schedule", id: sched.id })) {
      await pauseForCreatorAccess(client, sched, run, isLoopRow(sched) && sched.resumeThread ? sched.threadTs : sched.delivery === "thread" ? sched.deliveryThread : "");
      return;
    }
    // Only now, with a client in hand, does this count as an execution of a one-time schedule.
    // Persisting the bumped counter first is the durable claim that keeps a schedule which crashes
    // (or fails) mid-run from re-firing every minute forever.
    if (isOneTime(sched)) {
      const attempts = (sched.runAttempts || 0) + 1;
      if (attempts > MAX_ONCE_ATTEMPTS) {
        updateScheduleRun(run.id, { status: "failed", taskStatus: "failed", engineStatus: "not-started", outcomeSource: "gateway", completedAt: new Date().toISOString(), deliveryStatus: "suppressed", summary: "One-time execution attempt budget exhausted.", errorKind: "attempt_budget" });
        appendScheduleRunEvent(run.id, { kind: "attempt_budget_exhausted" });
        deleteSchedule(sched.id);
        await logEvent("schedule_giveup", { id: sched.id, channel: sched.channelId, attempts });
        const name = (sched.description || sched.prompt || sched.id).trim();
        await postAutomationFailure(client, sched, { runId: run.id, error: `failed ${MAX_ONCE_ATTEMPTS} times and was cancelled`,
          slack: `⏰ Scheduled task *${name}* failed ${MAX_ONCE_ATTEMPTS} times and was cancelled. Schedule it again when you're ready.`,
          markdown: `⏰ Scheduled task **${name}** failed ${MAX_ONCE_ATTEMPTS} times and was cancelled. Schedule it again when you're ready.` });
        return;
      }
      updateSchedule(sched.id, { runAttempts: attempts });
    }
    await logEvent("schedule_run", { id: sched.id, channel: sched.channelId, slug: sched.slug });
    // Saved text may predate create-time naming (or come from another author surface): a raw
    // provider mention token replayed to the run or posted here would arrive as escaped text.
    const named = async (value) => (value ? nameConversationMentions(value, sched.channelId) : value);
    const savedPrompt = await named(sched.prompt);
    const title = ((await named(sched.description)) || savedPrompt || "scheduled task").trim();

    // Reminder schedules post a SINGLE message (the reminder text) — no Claude run, no token cost,
    // no duplicate restatement. When ack is set, track the message so the escalation chain runs if
    // nobody reacts ✅.
    if (sched.kind === "reminder") {
      const raw = (savedPrompt || (await named(sched.description)) || "").trim() || title;
      // Strip a leading "Reminder:" the author already wrote — the renderer adds its own label.
      // The ack title travels into the 2nd notice ("🔔 *Reminder — 2nd notice:* …") and the
      // creator's DM, so it is stripped on the same rule rather than stuttering one step later.
      const body = reminderBody(raw) || raw;
      const ackTitle = reminderBody(title) || title;
      const ackHint = sched.ack ? `\n\n_React :${sched.ackEmoji || "white_check_mark"}: to acknowledge._` : "";
      // Every chat system whose cards carry buttons acknowledges with the Acknowledge button (and
      // ✅ where the reaction reaches the gateway); the card names the ack row, so its id is minted first.
      const ackId = sched.ack && reminderAckButtons(sched.channelId) ? newAckId() : "";
      const shown = plainSlackControls(body); // card text is not run through the formatter
      let notice;
      if (slackNotifyMarkup(sched.channelId)) {
        // Slack: the message's own line, its ping and the author's live mentions, is what the card
        // shows (keepText: Slack would hide the text behind the blocks); the card adds its button.
        const reaction = slackAckReaction(sched.ackEmoji);
        notice = { text: `${notifyPrefix(sched)}⏰ *Reminder:* ${body}${ackId ? `\n\n_${reminderAckHint(sched.ackEmoji, reaction)}_` : ackHint}`,
          ...(ackId ? { keepText: true, ui: reminderAckUi({ ackId, heading: "⏰ Reminder", body: shown, ackEmoji: sched.ackEmoji,
            reaction, person: notifyPerson(sched) }) } : {}) };
      } else {
        // Teams/Google Chat: the notify ping in the surface's own mention form. A Teams mention
        // entity rides the Acknowledge card (the card's person); an inline Chat mention the text.
        const mention = await surfaceMention(client, sched.channelId, sched);
        const cardMention = ackId && mention?.mentions.length ? mention : null;
        const plainHint = sched.ack ? `\n\n_React ${plainAckHint(sched.ackEmoji || "white_check_mark")} to acknowledge._` : "";
        notice = {
          ...noticeWithMention(sched.channelId, ackId ? `⏰ Reminder: ${body}` : `⏰ **Reminder:** ${body}${plainHint}`, cardMention ? null : mention),
          ...(ackId ? {
            ui: reminderAckUi({ ackId, heading: "⏰ Reminder", body: shown, ackEmoji: sched.ackEmoji, person: cardMention?.mentions[0]?.mentioned?.id || "" }),
            ...(cardMention ? { mentions: cardMention.mentions } : {}),
          } : {}),
        };
      }
      // ⏰ Automation leads the reminder's controls (alone, or first in its Acknowledge card where
      // the chat system can put it there: deliver.ts postNoticeWithAutomation).
      const posted = await postNoticeWithAutomation(client, { channel: sched.channelId, ...notice, automationId: sched.id, ownPost: { kind: "reminder" } });
      if (sched.ack && posted?.messageId) {
        const escalateAfterMin = sched.escalateAfterMin ?? 120;
        const ack = addAck({
          ...(ackId ? { id: ackId } : {}),
          scheduleId: sched.id,
          channelId: sched.channelId,
          slug: sched.slug,
          messageTs: posted.messageId,
          threadTs: posted.messageId,
          text: body,
          title: ackTitle,
          createdBy: sched.createdBy,
          // Resolved now: an "owner" ping names the owner at the time the reminder was posted.
          notifyUserId: resultPing(sched).notifyUserId,
          notify: resultPing(sched).notify,
          ackEmoji: sched.ackEmoji || "white_check_mark",
          nextAt: new Date(Date.now() + escalateAfterMin * 60_000).toISOString(),
          escalateAfterMin,
          dmAfterMin: sched.dmAfterMin ?? 60,
          escalationStyle: sched.escalationStyle || "thread",
        });
        wakeForAck(Date.parse(ack.nextAt));
      }
      updateScheduleRun(run.id, { status: "succeeded", taskStatus: "succeeded", deliveryStatus: "delivered", outcomeSource: "gateway", completedAt: new Date().toISOString(), summary: "Reminder delivered.",
        ...(posted?.messageId ? { thread: String(posted.messageId) } : {}) });
      appendScheduleRunEvent(run.id, { kind: "delivered" });
      updateSchedule(sched.id, { lastRun: new Date().toISOString(), lastStatus: "ok" });
      retireOneTime(sched); // the reminder is posted — that IS this schedule's delivery
      return;
    }

    // A LOOP tick (gateway/loops.js) is not a standalone task: its thread is already open and
    // someone is reading it. So it skips the top-level announcement entirely and — unlike every
    // other schedule, which gets a deliberately synthetic session key — runs under the THREAD's
    // own session, which is what lets a loop accumulate context across ticks the way `/loop` does
    // in a terminal instead of restarting blind every time.
    const loopTick = isLoopRow(sched) && Boolean(sched.resumeThread);
    if (loopTick) {
      threadTs = sched.threadTs;
    } else {
      // 1. Announce the run (with the configured @channel / @person ping), then thread the result.
      try {
        threadTs = await taskDeliveryThread(client, sched, title);
      } catch {
        /* announce failed (e.g. missing scope) — still run + post the result */
      }
    }

    // 2. Run the saved prompt in the channel's folder, as the schedule's creator (its tokens/mode).
    // Ordinary schedules retain their unattended permission ceiling. Explicit sudo tasks carry
    // their ID so run.js can reload the row and check the creator's current admin rank before
    // selecting host execution; a stored channel sudoMode flag grants nothing.
    // The session key is deliberately synthetic and per-FIRE (scheduleSessionKey) — it is NOT a
    // Slack thread_ts, and it is NOT derived from the delivery thread. Anything that needs to POST
    // into the run's thread (approval cards) takes the announcement's real ts from
    // gateway/approvals.ts instead.
    // The ONE exception is a loop tick, which is defined by continuing a human thread: it uses that
    // thread's real key on purpose, and therefore has to take the per-thread queue below.
    const bankUsage = createUsageBank();
    // A loop tick is the ONE schedule that runs on a real thread key, so it is the one that can
    // collide with live Slack work: two processes resuming the same session id at once, the second
    // replacing the first's warm process mid-turn. Restart recovery hit exactly this and solved it
    // by joining the foreground per-thread FIFO — a tick joins the same queue, for the same reason.
    // Every other schedule keeps its synthetic key, which by construction collides with nothing.
    const loopRunKey = loopTick ? `${sched.slug}::${sched.threadTs}` : "";
    const loopHandle = loopTick ? { aborted: false, controller: new AbortController(), authorId: sched.createdBy, runId: `loop:${sched.activeRunId}`,
      origin: "loop_tick", channelId: sched.channelId, threadKey: sched.threadTs, loop: true } : null;
    // A surface whose ingest owns its session lanes (Teams, Google Chat) serializes the tick in that
    // same lane instead, which is where its people's turns run and where its /stop looks.
    const sessionLanes = loopTick ? asConnector(client)?.conversationLanes : null;
    let leaveLane = null;
    if (loopTick && typeof sessionLanes?.execute === "function") {
      leaveLane = await enterConversationLane(sessionLanes, { conversationId: sched.channelId, sessionKey: sched.threadTs, authorId: sched.createdBy || "", handle: loopHandle });
    } else if (loopTick) await runQueue.acquire(loopRunKey, loopHandle);
    let result;
    let stopDetails;
    let fireSessionKey = "";
    try {
      // A `stop` in the thread while this tick waited its turn already deleted the loop row and
      // marked the handle aborted. Honor it rather than spending a turn nobody is waiting for.
      if (loopHandle?.aborted || loopWasRemoved(sched)) {
        updateScheduleRun(run.id, { status: "skipped", completedAt: new Date().toISOString(), deliveryStatus: "suppressed", summary: "Loop cancelled before execution." });
        await logEvent("loop_tick_aborted", { id: sched.id, loopId: sched.loopId, channel: sched.channelId });
        return;
      }
      sched.executionState = "running";
      updateSchedule(sched.id, { executionState: "running", executionThread: threadTs });
      // Where this run talks in its conversation (the announcement or loop thread), so the board can
      // open it even when the run fails before anything is delivered.
      updateScheduleRun(run.id, { status: "running", engineStatus: "running", ...(threadTs ? { thread: String(threadTs) } : {}) });
      appendScheduleRunEvent(run.id, { kind: "agent_requested" });
      fireSessionKey = loopTick ? sched.threadTs : scheduleSessionKey(sched);
      result = await runMessage({
        privateAccess: sched.privateAccess,
        channelId: sched.channelId,
        authorId: sched.createdBy,
        text: loopTick ? savedPrompt : automationPrompt(savedPrompt, { successCriteria: sched.successCriteria }),
        onRuntimeResolved: (runtime) => updateScheduleRun(run.id, { engine: runtime.engine || "", model: runtime.model || "" }),
        onEvent: (event) => recordRunEvent(run.id, event),
        threadKey: fireSessionKey,
        // Session keys stay fresh per fire; billing follows a known delivery thread.
        // Silent first fires have no chat root yet: retain one logical identity per run.
        admissionThreadKey: threadTs || `schedule-fire-${run.id}`,
        signal: loopHandle?.controller.signal ?? null,
        origin: "schedule",
        // The run's own thread in its conversation, signed into its capability on every chat
        // system: the delivery thread when it is a real thread of the chat system (its adapter
        // says so), otherwise "" — the conversation itself. A question form is shown there (where
        // the chat system has scheduled forms), and the run's tables, charts, snippets and shared
        // files are posted there (src/mcp/tools/chat-replies.ts postThreadKey).
        questionThreadKey: threadTs && platformOr(platformOfConversation(sched.channelId)).questionFormThread?.(String(threadTs), sched.channelId) === true ? String(threadTs) : "",
        sudoScheduleId: sched.sudo === true ? sched.id : "",
      });
    } catch (err) {
      if (!loopHandle?.aborted) throw err;
      stopDetails = err.details;
    } finally {
      if (leaveLane) leaveLane();
      else if (loopTick) runQueue.release(loopRunKey, loopHandle);
    }

    if (loopHandle?.aborted) {
      // A Stop can race either the engine error or its final result. Retain any usage already
      // incurred, but never deliver a stale answer, report a scheduled failure or re-arm the loop.
      const partial = result || stopDetails?.result || stopDetails || {};
      const started = getScheduleRun(run.id);
      const stopped = { ...partial,
        engine: partial.engine || stopDetails?.engine || started.engine,
        model: partial.runtimeModel || partial.model || started.model,
        durationMs: partial.durationMs ?? Date.now() - Date.parse(started.startedAt),
        interrupted: true,
        automationOutcome: { status: "skipped", source: "gateway", summary: "Loop stopped by request." },
      };
      recordTaskOutcome(run.id, stopped);
      updateScheduleRun(run.id, { deliveryStatus: "suppressed" });
      // runMessage marks failures it already banked. Other interrupted runners can return
      // partial accounting data without having written a usage row themselves.
      if (!stopDetails?.usageRecorded && (result || partial.usage || partial.usageAccounting || partial.costUSD != null)) {
        await bankUsage({ channelId: sched.channelId, slug: sched.slug, authorId: sched.createdBy, engine: stopped.engine, taskKind: "scheduled", result: stopped });
      }
      return;
    }
    result = classifyScheduleResult(result);
    recordTaskOutcome(run.id, result);
    // Refused because the harness it needs is not approved here, before anything ran: no later
    // fire gets past that on its own, so it is paused and said once (pauseForUnapprovedHarness).
    if (result.channelEngineRefused === true && result.engineStarted !== true) {
      await pauseForUnapprovedHarness(client, sched, run, threadTs || (loopTick ? sched.threadTs : ""), result.content);
      return;
    }
    sched.executionState = "completed";
    sched.pendingDelivery = result;
    updateSchedule(sched.id, { executionState: "completed", pendingDelivery: result, executionThread: threadTs });

    // 3. The AI's reply, in the announcement's thread — through the same sanitize/chunk pipeline
    // as every unattended reply (deliverResult). The tokens are already spent, so the ledger is
    // written before delivery: a Slack failure must not erase the spend.
    await bankUsage({ channelId: sched.channelId, slug: sched.slug, authorId: sched.createdBy, engine: result.engine, taskKind: "scheduled", result });
    // A reply under the result continues this fire's session for its creator (loop ticks already
    // run on the thread's own session).
    await deliverScheduledResult(client, sched, result, threadTs, deliver,
      loopTick ? { kind: "schedule" } : { kind: "schedule", sessionKey: fireSessionKey, ownerId: sched.createdBy || "" });
    await finishScheduleDelivery(client, sched, result, threadTs);

  } catch (err) {
    const safeError = redactLogValue(plainFailureText(err.message) || "The run failed.");
    const deliveryFailure = sched.executionState === "completed" || Boolean(sched.pendingDelivery);
    if (deliveryFailure && PERMANENT_DELIVERY_ERROR.test(safeError)) {
      // The saved result cannot be delivered to this destination, now or on any later minute.
      retireUndeliverable(sched, safeError);
      await logEvent("schedule_error", { id: sched.id, error: safeError, retired: true });
      return;
    }
    const failedResult = err.details?.result || { engine: err.details?.engine, usage: err.details?.usage, costUSD: err.details?.costUSD };
    const usage = normalizeUsage(failedResult);
    updateScheduleRun(run?.id, { ...(deliveryFailure ? { deliveryStatus: "failed" } : {
      status: "failed", taskStatus: "failed", engineStatus: "failed", deliveryStatus: "suppressed", completedAt: new Date().toISOString(),
      engine: failedResult.engine || err.details?.engine || run?.engine || "", model: failedResult.runtimeModel || failedResult.model || run?.model || "", durationMs: failedResult.durationMs || (run ? Date.now() - Date.parse(run.startedAt) : 0), toolUseCount: Number(failedResult.toolUseCount || err.details?.toolUseCount) || 0,
      tokensIn: usage.inTok, tokensOut: usage.outTok, costUsd: usage.costUSD, effectsUnknown: sched.executionState === "running" && err.details?.replaySafe !== true }),
      error: safeError, errorKind: deliveryFailure ? "delivery" : err.details?.providerKind || "execution" });
    appendScheduleRunEvent(run?.id, { kind: deliveryFailure ? "delivery_failed" : "execution_failed" });
    updateSchedule(sched.id, { lastRun: new Date().toISOString(), lastStatus: `error: ${safeError}`,
      ...(sched.executionState === "running" ? err.details?.replaySafe === true ? { executionState: "failed" } : { enabled: false, executionState: "interrupted" } : {}) });
    await logEvent("schedule_error", { id: sched.id, error: safeError });
    if (client && !loopWasRemoved(sched)) await postAutomationFailure(client, sched, { runThread: threadTs || "", runId: run?.id, error: safeError, slack: `⏰ Scheduled run failed: ${safeError}` });
  } finally {
    running.delete(sched.id);
    // Three failures in a row: tell the creator once, by DM (the same rule API runs use).
    if (run && client && sched.createdBy && !isLoopRow(sched)) {
      await alertFailureStreak({ scheduleId: sched.id, channelId: sched.channelId, title: sched.description || sched.prompt || "Scheduled task",
        enabled: sched.failureNotify !== false, notify: (text) => postDirectMessage(client, { userId: sched.createdBy, text }) });
    }
    // Release the DURABLE claim too. runDueForMinute stamps `running: true` on a one-time schedule
    // before starting it, but nothing ever cleared it: a failure, or a postpone because Slack was
    // down, left the surviving row flagged as running forever — a task the UI shows as permanently
    // in-flight. (updateSchedule is a no-op once retireOneTime has deleted the row.)
    if (isOneTime(sched)) {
      try {
        updateSchedule(sched.id, { running: false, runningSince: "" });
      } catch {
        /* row already gone — nothing to release */
      }
    }
  }
}

async function finishScheduleDelivery(client, sched, result, threadTs) {
  const run = getScheduleRun(sched.activeRunId);
  if (run?.errorKind === "delivery") updateScheduleRun(sched.activeRunId, { error: "", errorKind: "" });
  const loopTick = isLoopRow(sched) && Boolean(sched.resumeThread);
  const matched = isQuietMatch(sched, result);
  updateSchedule(sched.id, { lastRun: new Date().toISOString(), lastStatus: matched ? "found" : result.automationOutcome?.status || "unreported", executionState: "delivered", pendingDelivery: null, executionThread: null, activeRunId: null,
    ...(matched ? { enabled: false } : {}),
    ...(sched.intervalDays ? { runAt: nextIntervalRun(sched) } : {}) });
  // A loop spends one tick of its budget per delivered fire, then re-arms from whatever pacing
  // decision the model made during THIS tick. `armLoop` replaces the thread's pending row, so a
  // dynamic loop hands off cleanly; a loop that decided to stop (or ran out of budget) leaves
  // nothing armed. Silence would be indistinguishable from "the loop finished on purpose", so a
  // budget stop always says so in the thread.
  if (loopTick) {
    const left = consumeTick(sched);
    // Stop (or a new loop) may have removed this tick while Slack was delivering its result.
    // Only the surviving tick owns the right to schedule another turn or exhaust its budget.
    if (left === null) return;
    const outcome = left === 0 ? null : await applyLoopWakeup({
      privateAccess: sched.privateAccess,
      client,
      channelId: sched.channelId,
      slug: sched.slug,
      threadTs: sched.threadTs,
      authorId: sched.createdBy,
      wakeup: result.loopWakeup,
    });
    if (left === 0) {
      stopThreadLoops(sched.channelId, sched.threadTs);
      await logEvent("loop_budget_exhausted", { id: sched.id, loopId: sched.loopId, channel: sched.channelId });
      try {
        await postNotice(client, { conversationId: sched.channelId, threadKey: sched.threadTs, text: "🔁 _Loop stopped — it reached its tick budget. Say what you'd like next to start another._" });
      } catch {
        /* the answer itself already landed — the notice is best-effort */
      }
    } else if (outcome?.action === "armed") {
      await logEvent("loop_rearmed", { id: outcome.schedule?.id, loopId: outcome.loopId, channel: sched.channelId, ticksLeft: left });
    }
  }
  retireOneTime(sched); // executed AND delivered — only now may the durable row go
}

// Escalation pass for reminder acknowledgments. An unacknowledged reminder steps stage1 → (2nd
// notice in the channel/thread) → stage2 → (DM the creator) → close. Each step reschedules the
// next via `nextAt`; a ✅ (handled in slack/handlers/reactions.ts) deletes the entry, ending the chain.
// The minute scan recovers persisted deadlines. Between scans only the nearest deadline
// needs a timer. Its callback rereads the store so a reaction can still cancel the notice.
let ackTimer;
let ackWakeAt = Infinity;
function wakeForAck(at) {
  const delay = at - Date.now();
  if (at >= ackWakeAt || delay <= 0 || delay > 60_000) return;
  clearTimeout(ackTimer);
  ackWakeAt = at;
  ackTimer = setTimeout(() => {
    ackWakeAt = Infinity;
    processAcks(new Date()).catch(error => console.error("[scheduler] ack check failed:", error.message));
  }, delay);
  ackTimer.unref?.();
}

let acksTicking = false;
let ackCheckPending = false;
async function processAcks(now) {
  if (acksTicking) {
    ackCheckPending = true;
    return;
  }
  const due = [];
  let earliest = Infinity;
  for (const ack of getAcks()) {
    const at = Date.parse(ack.nextAt);
    if (at <= now.getTime()) due.push(ack);
    else if (at < earliest) earliest = at;
  }
  wakeForAck(earliest);
  if (!due.length) return;
  acksTicking = true;
  try {
    for (const ack of due) {
      const client = automationTarget(slackRef, ack.channelId);
      if (!client) continue;
      try {
        // A reaction may have closed this row while the preceding reminder was in flight.
        // Persist the Slack request ID before posting so a restart can retry the same stage.
        const clientMessageId = ack.deliveryRequestId || randomUUID();
        if (!updateAck(ack.id, { deliveryRequestId: clientMessageId })) continue;
        if (ack.stage === "sent1") {
          const what = ack.title || ack.text;
          let notice;
          const buttons = reminderAckButtons(ack.channelId);
          const second = { ackId: ack.id, heading: "🔔 Reminder — 2nd notice", body: `${plainSlackControls(what)} — still not acknowledged.`, ackEmoji: ack.ackEmoji };
          if (slackNotifyMarkup(ack.channelId)) {
            const prefix = ack.notify === "channel" ? "<!channel> " : ack.notify === "user" && ack.notifyUserId ? `<@${ack.notifyUserId}> ` : "";
            const reaction = slackAckReaction(ack.ackEmoji);
            notice = { text: `${prefix}🔔 *Reminder — 2nd notice:* ${what} — still not acknowledged. ${buttons ? reminderAckHint(ack.ackEmoji, reaction) : `React :${ack.ackEmoji}: when done.`}`,
              ...(buttons ? { keepText: true, ui: reminderAckUi({ ...second, reaction, person: notifyPerson(ack) }) } : {}) };
          } else {
            const mention = await surfaceMention(client, ack.channelId, ack);
            const cardMention = buttons && mention?.mentions.length ? mention : null;
            notice = {
              ...noticeWithMention(ack.channelId, buttons ? `🔔 Reminder — 2nd notice: ${what}`
                : `🔔 **Reminder — 2nd notice:** ${what} — still not acknowledged. React ${plainAckHint(ack.ackEmoji || "white_check_mark")} when done.`, cardMention ? null : mention),
              ...(buttons ? {
                ui: reminderAckUi({ ...second, person: cardMention?.mentions[0]?.mentioned?.id || "" }),
                ...(cardMention ? { mentions: cardMention.mentions } : {}),
              } : {}),
            };
          }
          const repost = await postNotice(client, {
            conversationId: ack.channelId,
            clientMessageId,
            threadKey: ack.escalationStyle === "toplevel" ? "" : ack.threadTs,
            ...notice,
            ownPost: { kind: "reminder" },
          });
          // The 2nd notice invites a ✅, so make reacting on IT acknowledge too — not just the original.
          if (!repost?.messageId) throw new Error("Second reminder notice returned no message ID");
          const messageTsList = [...(ack.messageTsList || [ack.messageTs]), repost.messageId];
          const nextAt = new Date(Date.now() + (ack.dmAfterMin ?? 60) * 60_000).toISOString();
          const pending = updateAck(ack.id, { stage: "sent2", messageTsList, deliveryRequestId: "", retryCount: 0, nextAt });
          if (pending) wakeForAck(Date.parse(nextAt));
          await logEvent("ack_escalate", { id: ack.id, stage: "sent2" });
        } else if (ack.stage === "sent2") {
          if (ack.createdBy) {
            let permalink = "";
            try { const p = await client.chat.getPermalink({ channel: ack.channelId, message_ts: ack.messageTs }); permalink = p?.permalink || ""; } catch { /* optional */ }
            const body = `👋 Your reminder — *${ack.title || ack.text}* — still hasn't been acknowledged after two notices.`;
            // With a link to the conversation the DM is a card with a button; without one, its line.
            let link = null;
            try { link = permalink ? uiLinkButton({ label: "View conversation", url: permalink }) : null; } catch { /* not a web address */ }
            const receipt = await postDirectMessage(client, { userId: ack.createdBy, text: body, clientMessageId,
              ...(link ? { ui: uiCard({ title: "⏰ Reminder not acknowledged", text: body,
                body: [{ kind: "text", md: `👋 Your reminder — **${plainSlackControls(ack.title || ack.text || "Reminder")}** — still hasn't been acknowledged after two notices.` }],
                actions: [link] }) } : {}),
            });
            if (!receipt?.messageId) throw new Error("Reminder DM returned no message ID");
          }
          deleteAck(ack.id);
          await logEvent("ack_escalate", { id: ack.id, stage: ack.createdBy ? "dm_done" : "no_creator" });
        } else {
          deleteAck(ack.id);
        }
      } catch (e) {
        // Keep the stage for recovery, spacing repeated delivery failures up to an hour apart.
        const retryCount = Math.min((ack.retryCount || 0) + 1, 7);
        const minutes = Math.min(2 ** (retryCount - 1), 60);
        updateAck(ack.id, { retryCount, nextAt: new Date(now.getTime() + minutes * 60_000).toISOString() });
        await logEvent(ack.stage === "sent2" ? "ack_dm_error" : "ack_error", { id: ack.id, error: e.message });
      }
    }
  } finally {
    acksTicking = false;
    if (ackCheckPending) {
      ackCheckPending = false;
      await processAcks(new Date());
    }
  }
}

// Is this schedule due right now? One-time ("run at") schedules fire once their runAt has passed;
// recurring schedules fire when their cron matches the current minute.
function isDue(sched, now) {
  if (needsRecovery(sched)) return true;
  if (sched.once || sched.runAt) {
    const t = Date.parse(sched.runAt);
    return Number.isFinite(t) && t <= now.getTime();
  }
  return cronMatches(sched.cron, now);
}

function needsRecovery(sched) {
  return Boolean(sched.pendingDelivery || ["queued", "running"].includes(sched.executionState));
}

// Evaluate one minute's due schedules against a shared per-tick snapshot (`scheds`) — the table
// is read once per tick, not once per caught-up minute. `now` is the wall-clock the cron/runAt
// checks run against — the live minute keeps full seconds precision; caught-up (past) minutes use
// the minute start. `firedOnce` collects schedule ids already started THIS tick: their rows
// may already be gone, but the snapshot still contains them, so a later caught-up minute in the
// same tick must skip them (firedThisMinute is keyed per minute and won't).
// Returns { deferred, started }: `deferred` is true when the concurrency cap cut the minute short,
// which the caller MUST NOT treat as "this minute is done".
function recordDeferral(sched, minuteMs, reason) {
  // This is an observed missed attempt, not a claim. A transport recovery may still execute
  // the same due minute inside the scheduler's bounded catch-up window.
  const key = `${minuteMs}:${reason}`;
  if (sched.lastDeferralKey === key) return;
  const run = createScheduleRun({ ...sched, lastCronFireMs: minuteMs });
  updateScheduleRun(run.id, { status: "skipped", outcomeSource: "gateway", summary: reason, errorKind: "deferred", deliveryStatus: "suppressed", completedAt: new Date().toISOString() });
  appendScheduleRunEvent(run.id, { kind: "deferred" });
  updateSchedule(sched.id, { lastDeferralKey: key, lastDeferredAt: new Date().toISOString(), lastStatus: `deferred: ${reason}` });
  sched.lastDeferralKey = key;
}

function runDueForMinute(now, scheds, firedOnce, runOptions) {
  const mk = minuteKey(now);
  const started = [];
  let deferred = false;
  for (const sched of scheds) {
    if (!sched.enabled) continue;
    if (firedOnce.has(sched.id)) continue;
    if (running.has(sched.id)) continue; // never claim a minute for work that cannot start
    if (!isDue(sched, now)) continue;
    const recurring = !isOneTime(sched);
    const recovering = needsRecovery(sched);
    const minuteMs = Math.floor(now.getTime() / 60_000) * 60_000;
    if (!recovering) {
      if (firedThisMinute.get(sched.id) === minuteMs) continue;
      if (!sched.lastCronFireMs && sched.lastFireMinute === mk) continue;
      if (recurring) {
        // Minute precision preserves existing cron semantics for newly created schedules in
        // the current minute, while preventing startup catch-up before creation/re-enable.
        const eligible = Date.parse(sched.cronEligibleSince || sched.createdAt);
        if (Number.isFinite(eligible) && minuteMs < Math.floor(eligible / 60_000) * 60_000) continue;
        if (Number(sched.lastCronFireMs || 0) >= minuteMs) continue;
        // Upgrade bridge: older daemons wrote lastRun but had no epoch claim. Conservatively
        // exclude already executed minutes before enabling bounded startup catch-up.
        if (!sched.lastCronFireMs && Date.parse(sched.lastRun) >= minuteMs) continue;
      }
    }
    // Fan-out ceiling: if too many schedules are already executing, leave the rest for the next
    // tick rather than stampeding the host.
    if (running.size >= MAX_CONCURRENT_SCHED) {
      if (!recovering) recordDeferral(sched, minuteMs, `Scheduler concurrency cap ${MAX_CONCURRENT_SCHED}`);
      logEvent("schedule_deferred", { id: sched.id, reason: `concurrency cap ${MAX_CONCURRENT_SCHED}` });
      deferred = true;
      break;
    }
    if (recurring && !recovering) {
      // No connected transport means no attempt: leave the cursor behind this minute so a
      // brief outage recovers it within the same bounded catch-up window.
      if (!automationTarget(slackRef, sched.channelId)) {
        recordDeferral(sched, minuteMs, "Destination transport is not connected");
        deferred = true;
        continue;
      }
      const claimed = claimScheduleMinute(sched.id, minuteMs, mk, sched);
      if (!claimed) { deferred = true; continue; }
      Object.assign(sched, claimed);
    } else if (!recovering) {
      updateSchedule(sched.id, { lastFireMinute: mk });
    }
    firedThisMinute.set(sched.id, minuteMs);
    // A schedule can start only once per tick. A catch-up snapshot must not pretend a busy
    // run started again, overwrite its checkpoint, or consume another cron minute's claim.
    firedOnce.add(sched.id);
    if (isOneTime(sched)) {
      updateSchedule(sched.id, { running: true, runningSince: new Date().toISOString() });
    }
    started.push(runSchedule(sched, runOptions));
  }
  return { deferred, started };
}

let lastTickMs = null; // when the previous tick ran — lets a late tick catch up skipped minutes

// Run one scheduler tick. Returns a promise that settles when every schedule this tick started has
// finished (used by tests; the interval ignores it).
export function tick(nowMs = Date.now(), runOptions = {}) {
  // Evaluate every minute elapsed since the last tick, not just "now": setInterval drifts, and a
  // tick pair at 08:59:58 / 09:01:02 would otherwise never test 09:00, silently skipping a
  // "0 9 * * *" cron for the whole day. elapsedMinutes caps the catch-up window (5 min) so a long
  // sleep doesn't replay hours of crons, and firedThisMinute guards double-fires per minute key.
  if (lastTickMs === null) {
    const saved = getSchedulerCursor();
    // First upgraded boot has no cursor; consider only the same five-minute bounded window.
    lastTickMs = saved > 0 ? Math.min(saved, nowMs) - 60_000 : nowMs - 5 * 60_000;
  }
  const scheds = getSchedules(); // one table read per tick, shared across caught-up minutes
  const firedOnce = new Set();
  const started = [];
  let nextTickFrom = nowMs;
  for (const minuteMs of elapsedMinutes(lastTickMs, nowMs)) {
    const outcome = runDueForMinute(nowMs - minuteMs < 60_000 ? new Date(nowMs) : new Date(minuteMs), scheds, firedOnce, runOptions);
    started.push(...outcome.started);
    if (outcome.deferred) {
      // The cap left due schedules unprocessed in THIS minute. Advancing lastTickMs past it would
      // retire the minute unevaluated — and a cron that matches only that minute (say "0 9 * * *")
      // is then lost for the whole day. Rewind the watermark into the previous minute so the next
      // tick re-evaluates this one (and every later minute) from scratch; firedThisMinute keeps
      // the schedules that DID start from firing twice.
      nextTickFrom = minuteMs - 60_000;
      break;
    }
  }
  saveSchedulerCursor(nextTickFrom);
  lastTickMs = nextTickFrom;
  // Drive any due reminder-acknowledgment escalations (independent of schedule firing).
  processAcks(new Date(nowMs));
  // prune old minute markers
  if (firedThisMinute.size > 500) firedThisMinute.clear();
  return Promise.allSettled(started);
}

// "Run now" from a dashboard: one immediate execution outside the cron, recorded with trigger
// "manual". It is the same runSchedule path (same author, same delivery, same attempt budget for a
// one-time task), so it never bypasses a gate the cron path applies. Refuses — never queues —
// while the automation is already executing or holding an undelivered result, and respects the
// fan-out ceiling. Returns at once; the run continues in the background.
export function runScheduleNow(id, { by = "", runOptions = {} } = {}) {
  const sched = getSchedules().find((s) => s.id === id);
  const refuse = (status, message) => { throw Object.assign(new Error(message), { status, userFacing: true }); };
  if (!sched) refuse(404, "That automation no longer exists.");
  if (isLoopRow(sched) || sched.loop) refuse(400, "A thread loop runs in its own thread and can't be started from here.");
  if (running.has(sched.id) || needsRecovery(sched)) refuse(409, "This automation is already running or still delivering its last result.");
  if (running.size >= MAX_CONCURRENT_SCHED) refuse(429, `${MAX_CONCURRENT_SCHED} automations are already running. Try again in a minute.`);
  if (!automationTarget(slackRef, sched.channelId)) refuse(503, "The chat platform for this conversation is not connected right now.");
  logEvent("schedule_run_now", { id: sched.id, channel: sched.channelId, by: String(by || "").slice(0, 64) });
  const started = runSchedule({ ...sched, trigger: "manual", triggeredBy: by }, runOptions)
    .catch((error) => console.error("[scheduler] run-now failed:", error.message));
  return { started: true, done: started };
}

// Reset the module's tick bookkeeping (tests only — the daemon has exactly one scheduler).
export function resetSchedulerState() {
  clearTimeout(ackTimer);
  ackWakeAt = Infinity;
  lastTickMs = null;
  firedThisMinute.clear();
  running.clear();
}

// Start immediately after restart recovery, rather than waiting another minute. Catch-up reads
// the durable cursor, and claims are saved before any reminder post or task execution begins.
// `immediate:false` lets deterministic tests supply their own clock through tick().
export function startScheduler({ slack, immediate = true } = {}) {
  slackRef = slack;
  const runTick = async () => {
    try { await tick(); }
    catch (error) { console.error("[scheduler] tick failed:", error.message); }
  };
  const timer = setInterval(runTick, 60_000);
  timer.unref?.();
  if (immediate) runTick();
  console.log("[scheduler] cron loop started (checks every minute)");
  return timer;
}
