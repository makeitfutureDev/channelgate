// The "When a run fails" section of an automation's Settings tab on the release board
// (./automation-board.ts) and the words its Key facts use for notifications: where a failed run's
// notice goes, who it pings, and the existing thread or webhook it needs. The same choices and
// wording as the legacy board (src/web/automation-board.js, which the legacy pages keep using);
// test/ui-automation-board-failure.test.ts compares the two so the boards do not drift. The rules
// themselves are the server's (src/gateway/automation-notify.ts buildNotifyPatch): this module
// only shapes what the form sends. The webhook URL never reaches the page: an item carries its
// host, and the form sends a URL only when the person typed a new one. Pure, no DOM.
import type { AutomationFailureDestination, AutomationItem, AutomationPerson } from "../contracts/automations.ts";

/** Where a failure is posted, in the order the select lists them. */
export const FAILURE_DESTINATION_CHOICES: readonly (readonly [AutomationFailureDestination, string])[] = [
  ["run-thread", "In the run’s own thread"], ["channel", "As a new message in the conversation"], ["thread", "In an existing thread"],
  ["dm", "In the owner’s direct message"], ["webhook", "To a webhook"], ["none", "Don’t post (Automations page only)"],
];

/** Who a failure notice pings; the owner's choice names them when the board knows the name. */
export function failurePingChoices(ownerName: string): [string, string][] {
  return [["channel", "The whole conversation (@channel)"], ["owner", "The owner" + (ownerName ? " (" + ownerName + ")" : "")], ["user", "A person…"], ["none", "Nobody"]];
}

export const FAILURE_WEBHOOK_HINT = "Receives a JSON POST for every failure. If it can’t be reached, the failure is posted in the conversation instead (with the ping below).";
export const FAILURE_NOTE = "For a run that could not finish: it errored, timed out or was interrupted by a restart. A finished run whose answer reports a problem is a result and follows “Which results post”. Failures are always kept in the run history. The owner also gets a direct message after three failures in a row, unless failures are set to “Don’t post”.";
export const RESULT_POLICY_HINT = "Filters the agent's answer of a run that finished. A run that could not finish is handled below.";

/** The webhook field's placeholder: the saved host (never the URL), or an example. */
export function failureWebhookPlaceholder(host: string): string {
  return host ? "Saved: " + host + " (enter a new URL to replace it)" : "https://example.com/hooks/automation-failed";
}

/** The destination an item shows: its own, or the run's thread for an item from an older gateway. */
export function failureDestinationOf(a: Pick<AutomationItem, "failureDelivery" | "failureNotify">): AutomationFailureDestination {
  return FAILURE_DESTINATION_CHOICES.some(([value]) => value === a.failureDelivery) ? a.failureDelivery : a.failureNotify === false ? "none" : "run-thread";
}

/** What the section's controls hold when the person saves. */
export interface FailureFormValues { destination: string; ping: string; pingUserId: string; thread: string; webhook: string }

/**
 * The failure fields of the `update` body, as the legacy board sends them: the destination and the
 * ping always; the thread only for "In an existing thread"; a webhook URL only when one was typed
 * (an empty field keeps the saved one); the person only for "A person…".
 */
export function failurePayload(form: FailureFormValues): Record<string, string> {
  const body: Record<string, string> = { failureDelivery: form.destination, failurePing: form.ping };
  if (form.destination === "thread") body.failureThread = form.thread.trim();
  if (form.destination === "webhook" && form.webhook.trim()) body.failureWebhook = form.webhook.trim();
  if (form.ping === "user") body.failurePingUserId = form.pingUserId;
  return body;
}

const FAILURE_PLACE: Record<string, string> = {
  "run-thread": "in the run’s thread", channel: "as a new message", thread: "in an existing thread", dm: "in the owner’s DM", webhook: "to a webhook",
};

/** The Key facts' "Notifications" line, in the legacy board's words. */
export function notificationFacts(a: AutomationItem, people: readonly AutomationPerson[]): string {
  if (a.kind === "API") return "The API caller receives the result";
  const person = (id: string) => people.find(p => p.id === id)?.name || "one person";
  const ping = (mode: string, id: string) => mode === "channel" ? "the conversation" : mode === "owner" ? "the owner" : mode === "user" ? person(id) : "";
  const destination = failureDestinationOf(a);
  const place = destination === "webhook" && a.failureWebhookHost ? FAILURE_PLACE.webhook + " (" + a.failureWebhookHost + ")" : FAILURE_PLACE[destination] || FAILURE_PLACE["run-thread"];
  const failurePing = ping(a.failurePing, a.failurePingUserId);
  return [ping(a.notify, a.notifyUserId) ? "Pings " + ping(a.notify, a.notifyUserId) : "No ping",
    a.kind !== "Task" ? "" : destination === "none" ? "no failure notices" : "failures posted " + place + (failurePing ? ", pinging " + failurePing : "")].filter(Boolean).join("; ");
}
