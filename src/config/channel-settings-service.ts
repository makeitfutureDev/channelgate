// The audited write for a conversation's settings — one home for "patch the record, then write
// down what changed".
//
// Every door (the Slack settings views, the Teams / Google Chat / browser settings engine, the
// admin REST handlers, the agent's channel tools) used to carry its own copy of the same three
// steps: capture the record being replaced INSIDE the store's write transaction, patch through the
// store gate (./store.js patchChannelMeta, which validates policy on every write and stays the
// backstop), then emit one `channel_meta_changed` event listing only the policy keys that moved
// (./channel-audit.js). They are one function now.
//
// What does NOT live here, on purpose: authority. Each door decides who may make the change, where
// it always did, before it calls this — and a door that re-checks inside the write transaction
// passes that check as `admit`. This function trusts its caller and adds its own rules, the same
// on every door, about a conversation's named members (./named-members.ts): they are admins and
// approved users, so nobody else can be ADDED to that list (assertNewNamedMembersApproved);
// tightening the conversation's access drops the seeded roster and the people who are not users,
// keeps the members a manager chose and the person making the change, and never leaves the
// conversation locked with nobody named (narrowedNamedMembers); and which entries are seeded is
// kept beside the list (seededUsersAfter). What a tightening did is in the result, for every door
// to report in the same words (namedMembersNote).
import { notApprovedUserIds, patchChannelMeta } from "./store.js";
import { logChannelPolicyChange } from "./channel-audit.js";
import { narrowedNamedMembersNow, seededUsersAfter } from "./named-members.ts";
import { logEvent } from "../util/logger.js";
import { retiredConnectionLists } from "./connection-list.ts";
import type { ChannelSettings } from "./channel-settings.ts";

type Patch = Partial<ChannelSettings> | null | undefined;

export interface ChannelSettingsChange {
  /** The conversation id, for the audit row. */
  channelId: string;
  /** The record's key in the store. */
  slug: string;
  /** Who made the change: a chat user id, or ADMIN_UI_ACTOR for the shared-password admin UI. */
  actor: string;
  /** The door, as the audit row names it ("slack-settings", "mcp", "teams_settings"…). */
  source?: string;
  /**
   * The keys to change, or a SYNCHRONOUS function of the record being replaced that returns them.
   * Returning null changes nothing: no write, no audit row.
   */
  patch: Patch | ((current: ChannelSettings) => Patch);
  /**
   * Runs first, inside the write transaction, with the stored record (null when the conversation
   * has none). It returns the record the patch applies to and the audit compares against, so it is
   * where a door (a) re-checks its own authority against what is stored at this instant — throwing
   * refuses the write — or (b) supplies the starting record for a conversation that has none yet.
   * Default: the stored record; a conversation without one is left alone.
   */
  admit?: (stored: ChannelSettings | null) => ChannelSettings | null;
}

export interface CommittedChannelSettingsChange {
  /** The record now stored, as the store returns it (projected like every read). */
  settings: ChannelSettings;
  /** The record this write replaced. */
  before: ChannelSettings;
  /** How many named members a tightening of the conversation's access took off its list (0 otherwise). */
  evicted: number;
  /** The tightening named the person who made it, so the new policy does not lock them out. */
  actorNamed: boolean;
  /** Writes the audit rows (nothing when no policy key moved). Call exactly once. */
  audit: () => Promise<unknown>;
}

/** The count-only audit row of a narrowing that took named members off the list. */
export const NAMED_MEMBERS_EVICTED_EVENT = "channel_access_members_evicted";

// A conversation's named members (`allowedUsers`) admit admins and approved users only
// (gateway/modes.js isAuthorized). A person who is neither would sit on the list unadmitted and
// then be let into a restricted conversation the moment an admin approved them somewhere else, a
// consequence nobody chose. So no door may add one; entries already stored stay removable. The
// error carries `statusCode` for the admin REST handler.
function assertNewNamedMembersApproved(current: ChannelSettings, partial: Partial<ChannelSettings>): void {
  if (!Array.isArray(partial.allowedUsers)) return;
  const listed = new Set(Array.isArray(current.allowedUsers) ? current.allowedUsers : []);
  const added = [...new Set(partial.allowedUsers.map(String))].filter((id) => !listed.has(id));
  const refused = added.length ? notApprovedUserIds(added) : [];
  if (!refused.length) return;
  const who = `${refused.slice(0, 5).join(", ")}${refused.length > 5 ? ` and ${refused.length - 5} more` : ""}`;
  throw Object.assign(new Error(`${who} ${refused.length === 1 ? "is not an approved ChannelGate user" : "are not approved ChannelGate users"}, so a conversation's named members cannot include them. An organization admin approves users first (admin dashboard → Users, or the approval card posted when they write to the agent).`),
    { statusCode: 400, code: "named_member_not_approved" });
}

/**
 * The write, with its audit row still owed. Only for a door whose own follow-up has always run
 * between the commit and the audit row (the admin REST handlers re-provision the folder and sync
 * workspace skills there); everything else calls `changeChannelSettings`.
 * Returns null when nothing was written.
 */
export async function commitChannelSettingsChange(change: ChannelSettingsChange): Promise<CommittedChannelSettingsChange | null> {
  const { channelId, slug, actor, source = "", patch, admit } = change;
  // Captured inside the store's write transaction, so the audit diff is against what this write
  // really replaced even when another writer lands between a door's read and the commit.
  const replaced: { record: ChannelSettings | null; evicted: number; actorNamed: boolean; retiredLists: Record<string, unknown[]> | null } = { record: null, evicted: 0, actorNamed: false, retiredLists: null };
  const settings: ChannelSettings | null = await (patchChannelMeta as (slug: string, patch: unknown, options: unknown) => Promise<ChannelSettings | null>)(slug, (stored: ChannelSettings | null) => {
    const current = admit ? admit(stored) : stored;
    if (!current) return null; // no record to change — nothing written, nothing audited
    const partial = typeof patch === "function" ? patch(current) : patch;
    if (partial == null) return null;
    assertNewNamedMembersApproved(current, partial);
    // Decided here, against the record this write replaces, so no door can tighten a conversation
    // and leave the roster the open policy had built up, lock its own actor out, or leave it
    // locked with nobody named (that last one throws, and nothing is written).
    const narrowed = narrowedNamedMembersNow(current, partial, actor);
    const next = narrowed ? { ...partial, allowedUsers: narrowed.allowedUsers } : partial;
    const seeded = seededUsersAfter(current, next);
    replaced.record = current;
    replaced.evicted = narrowed?.dropped || 0;
    replaced.actorNamed = narrowed?.actorNamed || false;
    return seeded ? { ...next, seededUsers: seeded } : next;
  }, {
    // A record that still stores the retired per-harness connection list is read as ONE list
    // (./connection-list.ts) and this write stores it that way. The lists as they were stored are
    // kept for the audit row, which names both.
    onStored: (raw: unknown) => { replaced.retiredLists = retiredConnectionLists(raw); },
  });
  const before = replaced.record;
  if (!settings || !before) return null;
  const { evicted, actorNamed } = replaced;
  // A conversation that follows another one's work-folder setup reads the owner's list: its own
  // stored lists were not what applied, so there is nothing of its own to name.
  const auditedBefore = replaced.retiredLists && !(before as { workspaceLink?: unknown }).workspaceLink ? { ...before, ...replaced.retiredLists } : before;
  return {
    settings,
    before,
    evicted,
    actorNamed,
    audit: async () => {
      const changes = await logChannelPolicyChange({ channelId, slug, actor, before: auditedBefore, after: settings, source });
      // Count only, as before: who was on the list is in the `channel_meta_changed` row above.
      if (evicted) await logEvent(NAMED_MEMBERS_EVICTED_EVENT, { channel: channelId, slug, access: settings.access, count: evicted, author: actor, source }).catch(() => {});
      return changes;
    },
  };
}

/**
 * Change a conversation's settings and audit it. Returns the stored record, or null when nothing
 * was written (no record and no `admit` supplying one, or a patch that returned null).
 */
export async function changeChannelSettings(change: ChannelSettingsChange): Promise<ChannelSettings | null> {
  const committed = await commitChannelSettingsChange(change);
  if (!committed) return null;
  await committed.audit();
  return committed.settings;
}
