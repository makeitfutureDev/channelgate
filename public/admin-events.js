// How the `events` table reads in the Activity view. Pure presentation — no DOM, no fetch — so the
// wording of an audit row is unit-testable (test/admin-events-view.test.js) instead of only being
// visible by eye in a browser.
//
// The run table on Activity is the usage ledger; this is the trail of WHO CHANGED WHAT: channel
// policy changes, secret reveals (granted and refused), skill grants, platform connections.

// An unknown kind still renders: eventLabel falls back to the raw kind with its underscores opened
// up, so a newly added event is readable here the day it ships rather than invisible until someone
// remembers to extend this map.
export const EVENT_LABELS = Object.freeze({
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
// Object.prototype and would render as one. Same discipline as every other name→handler map here.
export const eventLabel = (kind) =>
  (Object.hasOwn(EVENT_LABELS, String(kind)) ? EVENT_LABELS[String(kind)] : "") || String(kind || "").replace(/_/g, " ");

// The kinds worth an operator's attention — what the feed opens on. Everything else (the
// run/schedule/background firehose) stays one click away behind "Show all events".
export const isAdminEvent = (e) => Object.hasOwn(EVENT_LABELS, String(e?.event || ""));

// Already shown in their own columns, or structural.
const SKIP_FIELDS = new Set(["ts", "event", "channel", "author", "slug", "actor", "keys", "changes"]);

export function eventValue(v) {
  if (v === null || v === undefined || v === "") return "—";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "(none)";
  if (typeof v === "boolean") return v ? "on" : "off";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// The one-line "what happened" for a row. A channel policy change gets the real detail —
// `key: before → after` — because that IS the event; everything else falls back to its own fields.
export function describeEvent(e = {}) {
  if (e.event === "channel_meta_changed" && e.changes && typeof e.changes === "object") {
    return Object.entries(e.changes)
      .map(([k, c]) => (c && "truncated" in c ? `${k}: ${c.fromCount} → ${c.toCount} entries` : `${k}: ${eventValue(c?.from)} → ${eventValue(c?.to)}`))
      .join(" · ");
  }
  if (e.event === "skill_governance_changed" && e.changes && typeof e.changes === "object") {
    const moved = Object.entries(e.changes).map(([skill, flags]) => `${skill}: ${Object.entries(flags || {}).map(([flag, c]) => `${flag} ${eventValue(c?.from)} → ${eventValue(c?.to)}`).join(", ")}`);
    return [...moved, ...(e.source ? [`source: ${e.source}`] : [])].join(" · ");
  }
  const bits = [];
  for (const [k, v] of Object.entries(e)) {
    if (SKIP_FIELDS.has(k)) continue;
    bits.push(`${k}: ${eventValue(v)}`);
  }
  return bits.join(" · ");
}
