// How the `events` table reads on the admin Activity page (GET /api/audit/events). Pure
// presentation, no DOM and no fetch, so the wording of an audit row is tested in Node
// (test/ui-admin-events.test.ts) as well as in the browser.
//
// The run table on Activity is the usage ledger; this is the trail of WHO CHANGED WHAT: channel
// policy changes, secret reveals (granted and refused), skill grants, platform connections. The
// legacy admin module public/admin-events.js keeps the same table until it retires; the test holds
// the two to it.
import type { AuditEvent } from "../contracts/audit.ts";

// An unknown kind still renders: eventLabel falls back to the raw kind with its underscores opened
// up, so a newly added event is readable here the day it ships rather than invisible until someone
// remembers to extend this map.
export const EVENT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  channel_meta_changed: "Channel settings changed",
  // Who is a user, and what that decision did to conversations' named members: `namedIn` (the
  // restricted conversations that already named an approved person and admit them from then on)
  // and `removedFrom` (the lists a person who stopped being a user was taken off).
  user_approved: "User approved",
  user_unapproved: "User un-approved",
  channel_access_members_evicted: "Named members removed (conversation restricted)",
  channel_env_set: "Channel secret set",
  channel_env_removed: "Channel secret removed",
  user_env_set: "Personal secret set",
  user_env_removed: "Personal secret removed",
  org_env_set: "Organization secret set",
  org_env_removed: "Organization secret removed",
  secret_mode_set: "Secret mode changed",
  secret_hosts_changed: "Secret hosts changed",
  secret_host_approved: "Secret server approved",
  channels_access_reset: "All channel access reset",
  users_nudges_reset: "All user reminders reset",
  user_nudges_changed: "User reminder preference changed",
  user_reply_mentions_changed: "User reply mention preference changed",
  channels_runtime_reset: "All channel runtimes reset",
  secret_revealed: "Secret revealed",
  secret_reveal_denied: "Secret reveal refused (wrong password)",
  secret_reveal_rejected: "Secret reveal refused (not revealable)",
  skill_granted: "Skills granted",
  skill_revoked: "Skills revoked",
  skill_template_assigned: "Skill template assigned",
  // A catalog skill's Enabled, Discoverable or Mandatory switch moved (admin Skills page or the
  // agent's skill tools; src/gateway/skills/governance-audit.ts).
  skill_governance_changed: "Skill governance changed",
  gateway_update_started: "Gateway update started",
  // A saved page of the chat operating manual (admin Settings): reviewed against today's shipped
  // page and kept, or replaced by the shipped page.
  gateway_guide_kept: "Chat operating manual page kept",
  gateway_guide_reset: "Chat operating manual page reset",
  // Departments (admin Departments page): named groups of people with managers and members.
  department_created: "Department added",
  department_renamed: "Department renamed",
  department_deleted: "Department deleted",
  department_people_changed: "Department people changed",
  department_skills_changed: "Department skills changed",
  // A department's manager reading one of its people's connected accounts through the Composio
  // script relay (read only; the person is not notified), and an attempt the relay refused.
  department_account_read: "Department account read by a manager",
  department_account_refused: "Department account read refused",
  platform_connect: "Platform connected",
  platform_disconnect: "Platform disconnected",
  unauthorized_message: "Unauthorized message",
  api_run_refused: "Run API start refused",
  license_run_refused: "Run refused (license limit)",
});

// Own-property lookup, not truthiness: `EVENT_LABELS["constructor"]` inherits a FUNCTION from
// Object.prototype and would render as one.
export function eventLabel(kind: unknown): string {
  const key = String(kind ?? "");
  return (Object.hasOwn(EVENT_LABELS, key) ? EVENT_LABELS[key] : "") || key.replace(/_/g, " ");
}

// The kinds worth an operator's attention, what the table opens on. Everything else (the
// run/schedule/background firehose) stays one click away behind "Show all events".
export function isAdminEvent(event: Partial<AuditEvent> | null | undefined): boolean {
  return Object.hasOwn(EVENT_LABELS, String(event?.event || ""));
}

// Already shown in their own columns, or structural.
const SKIP_FIELDS = new Set(["ts", "event", "channel", "author", "slug", "actor", "keys", "changes"]);

// An element of a list that is itself an object (a session's `changed` entries, the egress row's
// `swapped` / `refused` secrets, `ssh_session_start`'s `secrets`, `run_mcp_dropped`'s `dropped`)
// reads the way a lone object does. A plain `join` would print each as "[object Object]".
export function eventValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (Array.isArray(value)) {
    return value.length ? value.map((item) => eventValue(item)).join(", ") : "(none)";
  }
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

interface Change { from?: unknown; to?: unknown; fromCount?: unknown; toCount?: unknown; truncated?: unknown }

// One setting's move, `key: before → after`, or the counts of a list the writer truncated.
function changeLine(key: string, change: Change | null | undefined): string {
  return change && typeof change === "object" && "truncated" in change
    ? `${key}: ${change.fromCount} → ${change.toCount} entries`
    : `${key}: ${eventValue(change?.from)} → ${eventValue(change?.to)}`;
}

// The one-line "what happened" for a row. A channel policy change gets the real detail,
// `key: before → after`, because that IS the event; everything else falls back to its own fields.
export function describeEvent(event: Partial<AuditEvent> = {}): string {
  const changes = event.changes;
  if (event.event === "channel_meta_changed" && changes && typeof changes === "object") {
    return Object.entries(changes as Record<string, Change | null>)
      .map(([key, change]) => changeLine(key, change))
      .join(" · ");
  }
  // One session's runtime (src/gateway/settings/audit.ts): `changed` is a list of
  // { key, from, to }, read the same way, then the row's own fields (thread, door, source).
  const changed = event.changed;
  if (event.event === "thread_setting_changed" && Array.isArray(changed)) {
    const moved = changed
      .filter((change): change is Change & { key?: unknown } => Boolean(change) && typeof change === "object")
      .map((change) => changeLine(String(change.key ?? ""), change));
    const rest = Object.entries(event).filter(([key]) => key !== "changed" && !SKIP_FIELDS.has(key))
      .map(([key, value]) => `${key}: ${eventValue(value)}`);
    return [...moved, ...rest].join(" · ");
  }
  // A skill's governance switches: `skill: flag before → after, …` per skill, then the door.
  if (event.event === "skill_governance_changed" && changes && typeof changes === "object") {
    const moved = Object.entries(changes as Record<string, Record<string, Change | null> | null>)
      .map(([skill, flags]) => `${skill}: ${Object.entries(flags || {}).map(([flag, change]) => `${flag} ${eventValue(change?.from)} → ${eventValue(change?.to)}`).join(", ")}`);
    return [...moved, ...(event.source ? [`source: ${String(event.source)}`] : [])].join(" · ");
  }
  const bits: string[] = [];
  for (const [key, value] of Object.entries(event)) {
    if (SKIP_FIELDS.has(key)) continue;
    bits.push(`${key}: ${eventValue(value)}`);
  }
  return bits.join(" · ");
}
