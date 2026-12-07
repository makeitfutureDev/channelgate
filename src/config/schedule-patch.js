// One validator for every automation edit, so the admin console and the Activity dashboard
// accept exactly the same changes. Returns { patch } or { error } and never mutates `current`.
// `allowSudo` is the admin console only: a member's dashboard can never flip the host posture.
// `allowOwner` is an organization admin only: an automation runs as its owner, with their accounts,
// so handing it to someone else is never a member's (or the current owner's) decision.
import { isAdmin, getUser, getChannelEntry, getChannelMeta } from "./store.js";
import { isPlatformId, DEFAULT_PLATFORM } from "../platforms/registry.js";
import { platformOfConversation } from "../platforms/ids.js";
import { isApiPrincipal } from "./api-principal.js";
import { isAuthorized } from "../gateway/modes.js";
import { buildNotifyPatch, failureDestination } from "../gateway/automation-notify.ts";
import { assertPublicHttpUrl } from "../web/security.js";
import { validDeliveryThreadFor } from "./schedule-options.js";
import { cronValid, minIntervalMinutes } from "../util/cron.js";
import { settingsForApi } from "./settings.js";
import { validateScheduleOptions } from "./schedule-options.js";
import { normalizeSuccessCriteria } from "../gateway/schedule-outcome.js";
import { roiMinutes, roiRate } from "../gateway/roi.js";

const isLoopRow = (s) => Boolean(s.loop);
const DELIVERIES = ["standard", "daily-thread", "channel", "dm-on-match", "thread"];
const has = (body, key) => Object.hasOwn(body, key);

// A new owner must be a person who could run this automation themselves: an approved user (or
// admin) of the same chat system, admitted to this conversation — and, in a direct message, the
// person whose direct message it is.
export async function scheduleOwnerError(current, ownerId) {
  if (typeof ownerId !== "string" || !ownerId.trim() || ownerId.length > 256 || isApiPrincipal(ownerId)) return "choose the new owner";
  const user = await getUser(ownerId);
  if (!user || !(user.approved || user.isAdmin)) return "The new owner must be an approved user.";
  const platform = isPlatformId(user.platform) ? user.platform : DEFAULT_PLATFORM;
  if (platform !== platformOfConversation(current.channelId)) return "The new owner must be a user of the same chat system as this conversation.";
  const entry = await getChannelEntry(current.channelId);
  const meta = entry ? await getChannelMeta(entry.slug) : null;
  if (entry?.isDM) {
    const dmOwner = meta?.dmUserId || entry.userId || "";
    if (dmOwner && dmOwner !== ownerId) return "An automation in a direct message can only belong to the person whose direct message it is.";
  } else if (meta && !isAuthorized(meta, ownerId, false, { isAdminUser: Boolean(user.isAdmin), isApprovedUser: Boolean(user.approved) })) {
    return "The new owner is not allowed to use this conversation.";
  }
  return "";
}

export async function buildSchedulePatch(current, rawBody, { allowSudo = false, allowOwner = false } = {}) {
  const body = rawBody && typeof rawBody === "object" ? rawBody : {};
  const patch = {};
  if (has(body, "owner") && body.owner !== (current.createdBy || "")) {
    if (!allowOwner) return { error: "Only an organization admin can change who owns an automation." };
    if (isLoopRow(current)) return { error: "A thread loop belongs to the thread that started it; its owner cannot change." };
    const problem = await scheduleOwnerError(current, body.owner);
    if (problem) return { error: problem };
    patch.createdBy = body.owner.trim();
  }
  if (has(body, "sudo")) {
    if (!allowSudo) return { error: "Only an organization admin can change host access from the admin console." };
    if (typeof body.sudo !== "boolean") return { error: "sudo must be a boolean" };
    patch.sudo = body.sudo;
  }
  if ((patch.sudo ?? current.sudo) && !(await isAdmin(patch.createdBy ?? current.createdBy))) {
    return { error: patch.createdBy ? "A host-access (/sudo) automation must be owned by an organization admin." : "A sudo schedule's creator must currently be an organization admin." };
  }
  if (has(body, "enabled")) {
    if (typeof body.enabled !== "boolean") return { error: "enabled must be a boolean" };
    patch.enabled = body.enabled;
  }
  if (has(body, "cron")) {
    if (typeof body.cron !== "string" || !cronValid(body.cron)) return { error: "enter a valid five-field cron schedule" };
    const floor = settingsForApi().scheduleMinIntervalMinutes;
    const gap = minIntervalMinutes(body.cron);
    if (gap !== null && gap < floor) return { error: `cron fires every ~${gap} min; minimum is ${floor} min` };
    patch.cron = body.cron;
  }
  if (has(body, "runAt")) {
    if (!current.once) return { error: "run time can only be changed for one-time schedules" };
    const parsed = new Date(body.runAt);
    if (typeof body.runAt !== "string" || !body.runAt || Number.isNaN(parsed.getTime())) return { error: "enter a valid run date and time" };
    patch.runAt = parsed.toISOString();
  }
  if (has(body, "prompt")) {
    if (typeof body.prompt !== "string" || !body.prompt.trim()) return { error: "prompt cannot be empty" };
    if (body.prompt.length > 20_000) return { error: "instructions are too long (20,000 characters at most)" };
    patch.prompt = body.prompt;
  }
  if (has(body, "description")) {
    if (typeof body.description !== "string" || body.description.length > 1000) return { error: "enter a name of at most 1,000 characters" };
    patch.description = body.description;
  }
  if (has(body, "successCriteria")) {
    try { patch.successCriteria = normalizeSuccessCriteria(body.successCriteria); }
    catch (error) { return { error: error.message }; }
  }
  // ROI inputs (gateway/roi.js): minutes of work one successful run saves, and what an hour of
  // that work costs. Empty or 0 clears the value.
  for (const [key, parse] of [["roiMinutes", roiMinutes], ["roiHourlyRate", roiRate]]) {
    if (!has(body, key)) continue;
    try { patch[key] = parse(body[key]); }
    catch (error) { return { error: error.message }; }
  }
  const notify = await buildNotifyPatch(current, body, {
    checkUrl: (url) => assertPublicHttpUrl(url),
    validThread: (key) => validDeliveryThreadFor(current.channelId, key),
  });
  if (notify.error) return { error: notify.error };
  Object.assign(patch, notify.patch);
  for (const [key, allowed] of [["executionVisibility", ["visible", "silent"]], ["resultPolicy", ["always", "on-result", "on-failure"]]]) {
    if (has(body, key)) {
      if (!allowed.includes(body[key])) return { error: `invalid ${key}` };
      patch[key] = body[key];
    }
  }
  if (has(body, "failureNotify") && !has(body, "failureDelivery")) {
    if (typeof body.failureNotify !== "boolean") return { error: "failureNotify must be a boolean" };
    patch.failureNotify = body.failureNotify;
    // The legacy switch maps onto the destination: off = nowhere; on keeps a chosen destination,
    // or turns "nowhere" back into the run's own thread.
    if (!body.failureNotify) patch.failureDelivery = "none";
    else if (failureDestination(current) === "none") patch.failureDelivery = "run-thread";
  }
  if (has(body, "deliveryThread")) {
    if (typeof body.deliveryThread !== "string" || body.deliveryThread.length > 500 || /[\r\n\x00]/.test(body.deliveryThread)) return { error: "enter a valid delivery thread ID" };
    patch.deliveryThread = body.deliveryThread;
  }
  if (has(body, "delivery")) {
    if (!DELIVERIES.includes(body.delivery)) return { error: "invalid delivery setting" };
    if (body.delivery === "thread" && current.kind === "reminder") return { error: "existing-thread delivery requires a task schedule" };
    if (body.delivery === "daily-thread" && (current.kind === "reminder" || current.once)) return { error: "daily-thread delivery requires a recurring task schedule" };
    if (body.delivery === "dm-on-match" && (current.kind === "reminder" || !(patch.createdBy ?? current.createdBy) || !current.matchPrefix)) {
      return { error: "DM on match requires a task with a creator and a match prefix" };
    }
    if (body.delivery !== (current.delivery || "standard")) {
      patch.delivery = body.delivery;
      patch.dailyThreadDate = "";
      patch.dailyThreadTs = "";
    }
  }
  const optionsError = validateScheduleOptions({ ...current, ...patch });
  if (optionsError) return { error: optionsError };
  return { patch };
}
