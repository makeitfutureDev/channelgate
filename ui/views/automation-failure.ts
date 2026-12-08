// The "When a run fails" section of an automation's Settings tab on the release board
// (./automation-board.ts), its "Who gets pinged" choices, and the words its Key facts use for
// notifications: where a failed run's notice goes, who it pings, and the existing thread or webhook
// it needs; for a reminder or a thread loop, the one failure switch they have. The legacy board
// (src/web/automation-board.js, the fallback when no release can be served) is frozen in
// scripts/ui-legacy-baseline.json: a change here is not mirrored into it. The rules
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

/** Who a run's own post pings: the same choices as a failure notice's ping, as on the legacy board. */
export const notifyChoices = failurePingChoices;

/**
 * A people dropdown's choices (who to ping, the owner), picked by name from the board's `people`,
 * never a typed id: a disabled placeholder, a saved id the board does not list (named when it is the
 * owner, otherwise "Unknown person", with the id), then everyone, the owner marked. As the legacy
 * board's personSelect.
 */
export function personChoices(people: readonly AutomationPerson[], current: string, owner: { createdBy: string; createdByName: string },
  placeholder = "Choose a person"): { value: string; label: string; selected: boolean; disabled?: boolean }[] {
  const nameOf = (id: string) => people.find(p => p.id === id)?.name || (id === owner.createdBy && owner.createdByName) || "";
  const choices: { value: string; label: string; selected: boolean; disabled?: boolean }[] = [{ value: "", label: placeholder, selected: !current, disabled: true }];
  if (current && !people.some(p => p.id === current)) choices.push({ value: current, label: unknownPersonLabel(current, nameOf(current)), selected: true });
  for (const p of people) choices.push({ value: p.id, label: p.name + (p.id === owner.createdBy ? " (owner)" : ""), selected: p.id === current });
  return choices;
}

/**
 * The Owner dropdown of an automation's settings: who may be picked and what the field says under
 * it. An organization admin changes the owner of anything but a thread loop; a host-access
 * automation offers admins only; everyone else sees the owner read-only. As the legacy board.
 */
export function ownerField(a: Pick<AutomationItem, "createdBy" | "createdByName" | "sudo"> & { timing: { loop: boolean } },
  people: readonly AutomationPerson[], viewer: { isAdmin: boolean } | undefined, readOnly: boolean,
): { editable: boolean; choices: ReturnType<typeof personChoices>; hint: string } {
  const editable = !readOnly && viewer?.isAdmin === true && !a.timing.loop;
  const hint = a.timing.loop ? "A thread loop belongs to the thread that started it."
    : editable ? "The automation runs as its owner, with their accounts." + (a.sudo ? " Host-access automations need an admin owner." : "")
      : "It runs as " + (a.createdByName || "its owner") + ", with their accounts. Only an organization admin can change the owner.";
  return { editable, choices: personChoices(a.sudo ? people.filter(p => p.isAdmin) : people, a.createdBy, a, "Choose the owner"), hint };
}

/** A saved person the board does not list: their name when known, otherwise "Unknown person", with the id. */
export function unknownPersonLabel(id: string, name: string): string {
  return (name || "Unknown person") + " (" + id + ")";
}

/** The "Failure thread" field's placeholder on both boards: neutral, every chat system's thread ids differ. */
export const FAILURE_THREAD_PLACEHOLDER = "Thread id in this conversation";

/**
 * A reminder's and a thread loop's failure setting: the one switch they have (the server's
 * `failureNotify`; the destination and ping are an agent task's). A thread loop turns it off and on;
 * a reminder always posts it (the server refuses it off), so its switch only turns a stored "off"
 * back on.
 */
export const SIMPLE_FAILURE_LABEL = "Post a notice in the conversation when a run fails";
export const REMINDER_FAILURE_HINT = "A reminder always posts this notice; only thread loops can turn it off.";

export const FAILURE_WEBHOOK_HINT = "Receives a JSON POST for every failure. If it can’t be reached, the failure is posted in the conversation instead (with the ping below).";
export const FAILURE_NOTE = "For a run that could not finish (it errored, timed out or was interrupted by a restart) and for a finished run whose agent reported it failed; that run’s answer is still posted as its result, so in the run’s own thread the answer is the notice. Other problems an answer reports (blocked, no report) are results and follow “Which results post”. Failures are always kept in the run history. The owner also gets a direct message after three failures in a row, unless failures are set to “Don’t post”.";
/** "Announce the start": the stored execution visibility as the two choices a person reads. */
export const START_CHOICES: ReadonlyArray<readonly [string, string]> = [
  ["visible", "Yes, post “Running…” when it starts"],
  ["silent", "No, silent start (only the result posts)"],
];
export const RESULT_POLICY_HINT = "Filters the agent's answer of a run that finished. A run that could not finish, or whose agent reported it failed, is also announced as set below.";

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
