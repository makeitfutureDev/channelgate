import { capabilitiesFor, platformOr } from "../platforms/registry.js";
import { platformOfConversation } from "../platforms/ids.js";

// Shared validation for MCP and admin edits. An invalid fixed-thread key must never degrade
// into a top-level post. Platform-specific target shapes belong to the platform adapter.
export function validateScheduleOptions(s) {
  if (s.sudo !== undefined && typeof s.sudo !== "boolean") return "sudo must be a boolean.";
  if (s.sudo && (s.kind === "reminder" || s.loop)) return "Sudo execution requires an ordinary agent task, not a reminder or thread loop.";
  if (s.kind === "reminder" && (s.executionVisibility === "silent" || (s.resultPolicy === "on-result" || s.resultPolicy === "on-failure") || s.failureNotify === false || s.delivery === "thread")) {
    return "Silent/result-only/thread options are for agent tasks, not reminders.";
  }
  if (s.resultPolicy === "on-failure" && (s.failureDelivery ? s.failureDelivery === "none" : s.failureNotify === false)) return "Result messages \"only on failure\" needs failure notifications on; otherwise nothing would ever be posted.";
  if (s.delivery !== "thread") return "";
  if (!validDeliveryThreadFor(s.channelId, s.deliveryThread)) {
    return "Thread delivery requires a valid existing thread ID in THIS conversation; synthetic session keys are not delivery threads.";
  }
  return "";
}

// Whether `key` names a real thread of this conversation an automation may post into.
export function validDeliveryThreadFor(channelId, key) {
  const platform = platformOfConversation(channelId);
  return typeof key === "string" && Boolean(key) && key.length <= 500 && !/[\s<>]/.test(key) &&
    capabilitiesFor(platform).threading === "native" && Boolean(platformOr(platform).validDeliveryThread?.(key, channelId));
}
