// Who may use a conversation's agent and who may manage the conversation: its use policy, its
// manage policy, its named managers, its named members and the members it excludes. Declared once
// here and written by the one access writer below, the same on every door.
//
// Every rule a door once kept for itself lives here or in the shared write it goes through:
//   - who may change them: whoever manages the conversation (gateway/modes.js canManage), on every
//     door that offers them; a direct message has none of them (its one person uses it);
//   - a named member or manager added by a save must be a current human member of the
//     conversation, as its chat system reports it (src/platforms/member-roster.ts), or as the door
//     that asked already read it (DoorContext.members);
//   - a named member must be an approved user, tightening the use policy keeps only the people
//     somebody chose and names the person who tightened it, and locking a conversation with nobody
//     named is refused: the audited write's own rules (config/channel-settings-service.ts and
//     config/named-members.ts), applied inside the write transaction on every door.
// The access form's helpers that every chat door renders from (the member row's Use / Manage
// tick, the manager check) live here too; src/slack/access-settings.js re-exports them.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { channelAccessOf, manageAccessOf } from "../../config/channel-settings.ts";
import { namedMembersNote } from "../../config/named-members.ts";
import { conversationGuestIds } from "../../platforms/member-roster.ts";
import { platformOfConversation } from "../../platforms/ids.js";
import { liveConnector } from "../../platforms/live.js";
import { canManage, isAuthorized } from "../modes.js";
import { invalid } from "./refusal.ts";
import type { OutcomeDiff, SettingWriter, WriterInput, WriterPlan } from "./service.ts";
import type { AuthorityRule, DoorEntry, ReadContext, SettingDefinition, SettingDoor, SettingTarget } from "./types.ts";

type Meta = ChannelSettings;
type Who = { authorId?: string; isAdminUser?: boolean; isApprovedUser?: boolean };
const authorized = isAuthorized as (meta: Meta, userId: string, isDM: boolean, who: Who) => boolean;
const manages = canManage as (meta: Meta, who: Who) => boolean;

export const ACCESS_WHO = "access.who";
export const ACCESS_MANAGE_POLICY = "access.managePolicy";
export const ACCESS_MANAGERS = "access.managers";
export const ACCESS_NAMED_USERS = "access.namedUsers";
export const ACCESS_EXCLUDED = "access.excluded";

export const ACCESS_CHOICES = Object.freeze({
  [ACCESS_WHO]: Object.freeze([{ value: "approved", label: "Approved members" }, { value: "admins", label: "Admins only" }, { value: "none", label: "Locked — named members only" }]),
  [ACCESS_MANAGE_POLICY]: Object.freeze([{ value: "admins", label: "Org admins only" }, { value: "members", label: "Approved channel members" }, { value: "custom", label: "Named managers" }]),
});
/** The most people one list holds. */
export const MAX_NAMED = 100;

// ── Who may change them, and where ─────────────────────────────────────────────────────────────
const manager = (): AuthorityRule => "manager";
const participant = (): AuthorityRule => "participant";
const BY_VOICE = "The voice agent changes only what a thread runs on. Who may use or manage a conversation is changed in its settings.";
const BY_AGENT = "Who may use or manage a conversation is changed by a person, in its settings, not by the agent.";
const DOORS: Record<SettingDoor, DoorEntry> = Object.freeze({ command: "open", menu: "open", activity: "open", admin: "open", voice: { excluded: BY_VOICE }, tool: { excluded: BY_AGENT } });
const NO_ACCESS_IN_DM = "A direct message has no access settings: its own person is the one who uses it.";
const appliesTo = (_target: SettingTarget, meta: Meta | null): string | null => (meta?.isDM ? NO_ACCESS_IN_DM : null);

// ── Values ─────────────────────────────────────────────────────────────────────────────────────
function choice(key: keyof typeof ACCESS_CHOICES, label: string) {
  return (raw: unknown): string => {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!ACCESS_CHOICES[key].some((option) => option.value === value)) throw invalid(`Invalid ${label}.`);
    return value;
  };
}
/** A list of people as sent: an array of ids or one comma-separated text. Sorted, without repeats. */
export function parsePeople(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!items) throw invalid("Choose people from the conversation.");
  const ids = [...new Set(items.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean))];
  if (items.some((item) => typeof item !== "string") || ids.some((id) => id.length > 256)) throw invalid("Choose people from the conversation.");
  if (ids.length > MAX_NAMED) throw invalid(`Choose up to ${MAX_NAMED} people per list.`);
  return ids;
}
const people = (field: keyof Meta) => (meta: Meta): string[] => (Array.isArray(meta[field]) ? (meta[field] as unknown[]).map(String) : []);

const READS: Record<string, (meta: Meta) => string | string[]> = {
  [ACCESS_WHO]: (meta) => channelAccessOf(meta),
  [ACCESS_MANAGE_POLICY]: (meta) => manageAccessOf(meta),
  [ACCESS_MANAGERS]: people("managers"),
  [ACCESS_NAMED_USERS]: people("allowedUsers"),
  [ACCESS_EXCLUDED]: people("excludedUsers"),
};
const FIELDS: Record<string, keyof Meta> = { [ACCESS_WHO]: "access", [ACCESS_MANAGE_POLICY]: "manageAccess", [ACCESS_MANAGERS]: "managers", [ACCESS_NAMED_USERS]: "allowedUsers", [ACCESS_EXCLUDED]: "excludedUsers" };

const read = (key: string) => async (ctx: ReadContext) => {
  const value = READS[key](ctx.meta || {});
  return { value, effective: value, inheritedFrom: null };
};

const base = { group: "access", scopes: ["channel"], writer: "access", authority: manager, readable: participant, doors: DOORS, appliesTo } as const;

export const ACCESS_SETTINGS: readonly SettingDefinition[] = Object.freeze([
  { ...base, key: ACCESS_WHO, label: "Who can use it here", description: "Approved members, admins only, or only the people named here.", kind: "choice", read: read(ACCESS_WHO),
    options: async () => [...ACCESS_CHOICES[ACCESS_WHO]], parse: choice(ACCESS_WHO, "use policy") },
  { ...base, key: ACCESS_MANAGE_POLICY, label: "Who can manage it", description: "Organization admins only, every approved member, or the named managers.", kind: "choice", read: read(ACCESS_MANAGE_POLICY),
    options: async () => [...ACCESS_CHOICES[ACCESS_MANAGE_POLICY]], parse: choice(ACCESS_MANAGE_POLICY, "manage policy") },
  { ...base, key: ACCESS_MANAGERS, label: "Named managers", description: "The people who manage the conversation when its manage policy names them.", kind: "multi-choice", read: read(ACCESS_MANAGERS), parse: parsePeople },
  { ...base, key: ACCESS_NAMED_USERS, label: "Named members", description: "Approved users who may use the agent here whatever the use policy.", kind: "multi-choice", read: read(ACCESS_NAMED_USERS), parse: parsePeople },
  { ...base, key: ACCESS_EXCLUDED, label: "Excluded members", description: "Members the use policy would admit who may not use the agent here.", kind: "multi-choice", read: read(ACCESS_EXCLUDED), parse: parsePeople },
].map((definition) => Object.freeze(definition) as unknown as SettingDefinition));

// ── The access form's helpers ──────────────────────────────────────────────────────────────────
export const ACCESS_MANAGER_REFUSAL = "Only admins and current channel managers can change access settings.";

/** Throws unless `actor` may change this conversation's access settings now. */
export function assertAccessManager(meta: Meta, actor: Who): void {
  if (meta.isDM || !authorized(meta, String(actor.authorId || ""), false, actor) || !manages(meta, actor)) throw new Error(ACCESS_MANAGER_REFUSAL);
}

/**
 * One member's Use / Manage tick as the three lists it leaves. "Use" is the effective answer to
 * "can this person talk to the agent here": ticking removes an exclusion and, when the policy
 * would not already admit them, names them; unticking removes them from the named members and,
 * when the policy would still admit them, excludes them. Admins are never excluded, and only an
 * admin or approved user can be ticked: no list admits anyone else. "Manage" is the named-managers
 * list. `who` is the member's standing from the user store.
 *
 * A tick that already says what the person has leaves its lists exactly as they are: a member row
 * hands over BOTH of its boxes whichever one was clicked, so a Manage click carries the unchanged
 * Use box (and a Use click the unchanged Manage box). Only the box that moved writes, so ticking
 * Manage never takes a person off the named members (who keep them in if the policy is narrowed
 * later) and ticking Use never reorders the managers. Ticking Use keeps an existing name. An
 * unticked Use still takes off a name that admits nobody (a person who is not a user any more):
 * such a name is a way in the moment they are approved again, and nobody chose that.
 */
export function memberAccessLists(meta: Meta, userId: string, { use, manage }: { use?: boolean; manage?: boolean }, who: Who = {}) {
  const without = (list: string[]) => list.filter((id) => id !== userId);
  const lists = { allowedUsers: people("allowedUsers")(meta), excludedUsers: people("excludedUsers")(meta), managers: people("managers")(meta) };
  const canUse = authorized(meta, userId, false, who);
  const inertName = !who.isAdminUser && !who.isApprovedUser && lists.allowedUsers.includes(userId);
  const alreadySaid = use ? canUse : !canUse && !inertName;
  if (typeof use === "boolean" && !alreadySaid) {
    if (use && !who.isAdminUser && !who.isApprovedUser) {
      throw new Error("This person is not a ChannelGate user yet, so no channel setting can let them in. An organization admin approves users (admin dashboard → Users, or the approval card posted when they write to the agent).");
    }
    const policyAdmits = authorized({ ...meta, allowedUsers: [], excludedUsers: [] }, userId, false, who);
    lists.excludedUsers = without(lists.excludedUsers);
    if (use && !policyAdmits && !lists.allowedUsers.includes(userId)) lists.allowedUsers.push(userId);
    if (!use) lists.allowedUsers = without(lists.allowedUsers);
    if (!use && policyAdmits && !who.isAdminUser) lists.excludedUsers.push(userId);
  }
  if (typeof manage === "boolean" && manage !== lists.managers.includes(userId)) {
    lists.managers = without(lists.managers);
    if (manage) lists.managers.push(userId);
  }
  return lists;
}

// ── The writer ─────────────────────────────────────────────────────────────────────────────────
/** Every access setting the write moved. */
export function accessOutcomes(before: Meta, after: Meta): OutcomeDiff[] {
  return Object.entries(READS).map(([key, of]) => ({ key, from: of(before), to: of(after) }));
}

const STRICTNESS: Record<string, number> = { approved: 0, admins: 1, none: 2 };

/**
 * What a write that tightened the use policy did to the named members (the shared write narrows
 * them, config/named-members.ts): how many who were named are not any more, and whether the
 * person who tightened it was named so they keep access. `asked`: the list the change submitted,
 * or null when it left the list alone.
 */
export function namedMembersChange(before: Meta, after: Meta, asked: string[] | null, actor: string): { evicted: number; actorNamed: boolean } {
  if (STRICTNESS[channelAccessOf(after)] <= STRICTNESS[channelAccessOf(before)]) return { evicted: 0, actorNamed: false };
  const was = people("allowedUsers")(before), now = people("allowedUsers")(after);
  const requested = asked || was;
  return { evicted: was.filter((id) => !now.includes(id)).length, actorNamed: Boolean(actor) && now.includes(actor) && !requested.includes(actor) };
}

const NOT_MEMBERS = "Named users and managers must be current human members of this conversation.";

/** The requested ids that are current human members, by the door's own roster or the chat system's. */
async function currentMembers(input: WriterInput, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  if (input.door.members) return input.door.members(ids);
  const channelId = String(input.target.channelId || input.ctx.meta?.channelId || "");
  const platform = (platformOfConversation as (id: string) => string)(channelId);
  return conversationGuestIds(channelId, ids, { platform, connector: (liveConnector as (platform: string) => never)(platform) });
}

export const accessWriter: SettingWriter = {
  async plan(input: WriterInput): Promise<WriterPlan> {
    if (input.scope !== "channel") throw invalid("Access settings belong to the conversation.");
    const meta = input.ctx.meta || {};
    const changes = new Map(input.changes.map((change) => [change.definition.key, change.value as unknown]));
    // Every person a save names must be in the conversation now (one roster read for both lists).
    const named = [...new Set([ACCESS_NAMED_USERS, ACCESS_MANAGERS].flatMap((key) => (changes.has(key) ? changes.get(key) as string[] : [])))];
    const present = new Set(await currentMembers(input, named));
    if (named.some((id) => !present.has(id))) throw invalid(NOT_MEMBERS);
    const patch: Partial<Meta> = {};
    for (const [key, value] of changes) (patch as Record<string, unknown>)[FIELDS[key] as string] = value;
    const requested = changes.has(ACCESS_NAMED_USERS) ? changes.get(ACCESS_NAMED_USERS) as string[] : null;
    const actor = input.door.actor.accountId;
    // What the shared write did to the named members (it narrows them inside the transaction).
    let said = "";
    return {
      stored: input.changes.map((change) => ({ field: FIELDS[change.definition.key] as string, setting: change.definition.key, value: change.from })),
      comparesStored: false,
      preview: accessOutcomes(meta, { ...meta, ...patch }),
      channel: {
        patch: () => ({ ...patch }),
        outcomes: (before, after) => {
          said = namedMembersNote({ ...namedMembersChange(before, after, requested, actor), settings: after }).trim();
          return accessOutcomes(before, after);
        },
      },
      effects: async () => (said ? { notes: [said] } : undefined),
    };
  },
};
