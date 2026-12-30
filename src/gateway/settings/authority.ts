// Who may change a setting. The one place the settings layer decides it: a door hands over the
// acting account and its own admission, and every rule below is judged here, on the account's
// LIVE user record and the conversation's STORED record.
//
// The layer never asks "may this account talk here" (modes.js isAuthorized): that is the door's
// `admission`, and for the `participant` rule it is the whole check.
import type { ChannelSettings } from "../../config/channel-settings.ts";
import { userRolesNow } from "../../config/store.js";
import { canManage, ownsDirectMessage } from "../modes.js";
import { originFacts, reachesSettings } from "../origins.ts";
import type { AuthorityRule, DoorContext, DoorEntry, DoorRule, SettingActor, SettingDefinition, SettingScope, SettingTarget, SettingValue } from "./types.ts";

/** The two facts of a user record authority reads. */
export interface Roles { isAdmin: boolean; isApproved: boolean }

/** What one account is, for one target, right now. */
export interface Standing {
  isAdmin: boolean;
  isApproved: boolean;
  isDM: boolean;
  /** May manage the conversation's settings (modes.js canManage). */
  manages: boolean;
  /** The conversation is this account's own direct message. */
  ownsDm: boolean;
  /** The target is this account's own person-scope record. */
  self: boolean;
}

type Meta = ChannelSettings | null | undefined;
const manages = canManage as (meta: ChannelSettings, who: { authorId: string; isAdminUser: boolean; isApprovedUser: boolean }) => boolean;
const ownsDm = ownsDirectMessage as (meta: Meta, authorId: string) => boolean;
const rolesNow = userRolesNow as (userId: string) => Roles;

/** The account's roles as stored at this instant. Read again before every write, never kept. */
export const liveRoles = (actor: SettingActor): Roles => rolesNow(actor.accountId);

/**
 * The synchronous form, for use inside the store's write transaction on the record being
 * replaced. `roles` are read immediately before the write, never taken from an earlier prepare.
 */
export function standingAt(roles: Roles, actor: SettingActor, meta: Meta, target: SettingTarget = {}): Standing {
  const record = meta || {};
  const isAdmin = Boolean(roles.isAdmin), isApproved = Boolean(roles.isApproved || roles.isAdmin);
  return {
    isAdmin,
    isApproved,
    isDM: record.isDM === true || record.type === "im",
    manages: manages(record, { authorId: actor.accountId, isAdminUser: isAdmin, isApprovedUser: isApproved }),
    ownsDm: ownsDm(record, actor.accountId),
    self: actor.principal === "person" && Boolean(actor.accountId) && target.userId === actor.accountId,
  };
}

/** The acting account's standing from its live user record. `meta` is the STORED conversation record. */
export async function settingStanding(actor: SettingActor, target: SettingTarget, meta: Meta): Promise<Standing> {
  return standingAt(liveRoles(actor), actor, meta, target);
}

/** True when `rule` is satisfied without reading anybody's record (the door's admission passed). */
export const needsNoStanding = (rule: AuthorityRule, actor: SettingActor): boolean =>
  rule === "participant" || actor.principal !== "person" || !actor.trusted;

/**
 * Whether the actor satisfies one rule.
 *   - An actor the gateway did not authenticate satisfies nothing, unless it is the run API.
 *   - The admin console satisfies every rule. An agent satisfies none.
 *   - The run API counts as an admin for conversation settings: never as a person (`self`) and
 *     never as the operator.
 */
export function mayChange(rule: AuthorityRule, standing: Standing | null, actor: SettingActor): boolean {
  if (actor.principal === "api") return rule !== "self" && rule !== "operator";
  if (!actor.trusted) return false;
  if (actor.principal === "admin-console") return true;
  if (actor.principal !== "person") return false;
  switch (rule) {
    // The door's admission passed: no second admission check, and no user record is read.
    case "participant": return true;
    case "owner-or-manager": return Boolean(standing && (standing.isDM ? standing.ownsDm : standing.manages));
    // In a direct message its owner only when its stored manager rule admits them too (an older
    // record without one reads as admins-only), or an organization admin.
    case "owner-or-manager-strict": return Boolean(standing && (standing.isDM ? standing.isAdmin || (standing.ownsDm && standing.manages) : standing.manages));
    case "manager": return Boolean(standing && !standing.isDM && standing.manages);
    case "owner-or-admin": return Boolean(standing && (standing.isDM ? standing.ownsDm : standing.isAdmin));
    case "admin": return Boolean(standing?.isAdmin);
    case "self": return Boolean(standing?.self);
    case "operator": return false;
    default: { const unknown: never = rule; return unknown; }
  }
}

const NEEDS: Record<AuthorityRule, string> = {
  participant: "Only someone taking part in this conversation can change that.",
  "owner-or-manager": "Only the owner of this direct message, or someone who manages this conversation, can change that.",
  "owner-or-manager-strict": "Only the owner of this direct message, or an organization admin, can change that.",
  manager: "Only someone who manages this conversation can change that.",
  "owner-or-admin": "Only an organization admin, or the owner of this direct message, can change that.",
  admin: "Only organization admins can change that.",
  self: "Only the person it belongs to can change that.",
  operator: "That is changed in the admin dashboard only.",
};
/** `owner-or-admin` outside a direct message: nobody there owns the conversation. */
export const SHARED_ADMIN_REFUSAL = "Only organization admins change a shared conversation's mode, Auto and Clean.";
/** `owner-or-manager-strict` in a direct message stored before its manager rule was recorded. */
export const OLDER_DM_ADMIN_REFUSAL = "Only an organization admin can change that in this older direct message.";
/** `owner-or-manager-strict` in a direct message whose work folder is another conversation's: that one's rule decides. */
export const LINKED_DM_REFUSAL = "This direct message shares another conversation's work folder: only an organization admin, or this direct message's owner when they manage that conversation, can change that.";
/** Whether a direct message's stored manager rule admits its own owner ("members", or a named list holding them). */
const ruleAdmitsOwner = (meta: ChannelSettings): boolean => meta.manageAccess === "members"
  || (meta.manageAccess === "custom" && Boolean(meta.dmUserId) && Array.isArray(meta.managers) && meta.managers.includes(String(meta.dmUserId)));
/**
 * Why `rule` refused, worded for where it was judged: `meta` is the stored conversation record,
 * so a shared conversation is never told about a direct message's owner.
 */
export const authorityRefusal = (rule: AuthorityRule, meta?: Meta): string => {
  const shared = Boolean(meta) && !(meta!.isDM === true || meta!.type === "im");
  if (shared && rule === "owner-or-admin") return SHARED_ADMIN_REFUSAL;
  // Nobody owns a shared conversation: only its managers are left.
  if (shared && (rule === "owner-or-manager" || rule === "owner-or-manager-strict")) return NEEDS.manager;
  if (meta && rule === "owner-or-manager-strict") {
    // The record was projected from the work folder's owner: its manager rule is that conversation's.
    if (meta.workspaceLink) return LINKED_DM_REFUSAL;
    // An older record holds no manager rule, or no owner.
    if (!meta.manageAccess || !meta.dmUserId) return OLDER_DM_ADMIN_REFUSAL;
    // A stored rule that leaves the owner out ("admins", a named list without them): admins only.
    if (!ruleAdmitsOwner(meta)) return NEEDS.admin;
  }
  return NEEDS[rule];
};

// ── Door rules ────────────────────────────────────────────────────────────────────────────────
// Least to most demanding, to name the stricter of two rules.
const AUTHORITY_RANK: Record<AuthorityRule, number> = { participant: 0, self: 1, "owner-or-manager": 2, "owner-or-manager-strict": 3, manager: 4, "owner-or-admin": 5, admin: 6, operator: 7 };
export const stricterAuthority = (a: AuthorityRule, b: AuthorityRule): AuthorityRule => (AUTHORITY_RANK[b] > AUTHORITY_RANK[a] ? b : a);

const doorRank = (rule: DoorRule): number => (rule === "open" ? 0 : "stricter" in rule ? 1 : "card" in rule ? 2 : 3);
/**
 * Both door rules at once: excluded over a card, a card over a stricter authority, that over
 * open, and whichever kind remains demands the stricter authority of the two. A card one rule
 * asks for never lowers the authority the other one names: a manager's card beside "only an
 * organization admin" is a card only an organization admin's click satisfies.
 */
export function stricterDoorRule(a: DoorRule, b: DoorRule): DoorRule {
  // The lower kind first; of one kind `a` stays unless `b` demands more.
  const [low, high] = doorRank(b) > doorRank(a) ? [a, b] : [b, a];
  if (low === "open" || high === "open" || "excluded" in low || "excluded" in high) return high;
  const lowNeeds = "stricter" in low ? low.stricter : low.needs, highNeeds = "stricter" in high ? high.stricter : high.needs;
  const needs = stricterAuthority(highNeeds, lowNeeds);
  if ("stricter" in high) return needs === highNeeds ? high : low;
  // A card beside a stricter authority: the card, for whoever both rules accept.
  if ("stricter" in low) return needs === highNeeds ? high : { ...high, needs };
  // Two cards: the more demanding one, and an organization admin's card whenever either asks for one.
  const chosen = needs === highNeeds ? high : low;
  return chosen.card !== "admin" && (low.card === "admin" || high.card === "admin") ? { ...chosen, card: "admin" } : chosen;
}

const entryRule = (entry: DoorEntry, at: { scope: SettingScope; from: SettingValue; to: SettingValue }): DoorRule => (typeof entry === "function" ? entry(at) : entry);
/** True when the rule of this definition on a door depends on the change (it cannot be read without the values). */
export const doorRuleNeedsChange = (definition: SettingDefinition, door: DoorContext): boolean =>
  typeof definition.doors[door.door] === "function" || (isDelegatedTool(door) && typeof definition.doors.voice === "function");

const isDelegatedTool = (door: DoorContext): boolean => door.door === "tool" && originFacts(door.actor.origin)?.delegated === true;

/**
 * Why the tool door is shut for this actor, or "" when it is open. A tool acts from a run, so the
 * run's signed origin decides: only a turn a person is watching may change a setting. A tool-door
 * actor without an origin is a wiring error, not a refusal.
 */
export function toolDoorRefusal(door: DoorContext): string {
  if (door.door !== "tool") return "";
  // A saved approval card applied by the daemon after a person's click: that click is the human
  // factor, and the card was posted only from a run a person started (the gate's precheck).
  if (door.cardApproved) return "";
  if (!door.actor.origin) throw new TypeError("A settings change through the tool door needs the run's signed origin (DoorContext.actor.origin).");
  // A side question (an interactive origin that only reads) never reaches a setting either.
  return reachesSettings(door.actor.origin) ? "" : "Settings can be changed only from a turn a person started and is watching, not from scheduled or background work.";
}

/**
 * What this door does with one setting for one change. A request a person asked through an
 * intermediary (a voice task, a direct-message request) reaches the tool door with a delegated
 * origin: it gets the stricter of the tool entry and the voice entry.
 */
export function doorRuleOf<V>(definition: SettingDefinition<V>, door: DoorContext, at: { scope: SettingScope; from: SettingValue; to: SettingValue }): DoorRule {
  const rule = entryRule(definition.doors[door.door], at);
  if (!isDelegatedTool(door)) return rule;
  const delegated = stricterDoorRule(rule, entryRule(definition.doors.voice, at));
  // The voice entry's words speak of a voice call; a delegated turn may come from a direct
  // message, so the refusal it borrows is worded for any intermediary — unless the setting's own
  // words already are (`anyIntermediary`).
  return delegated !== rule && delegated !== "open" && "excluded" in delegated && !delegated.anyIntermediary ? { excluded: DELEGATED_REFUSAL } : delegated;
}
export const DELEGATED_REFUSAL = "A request made through another conversation or a call cannot change this setting. Change it in the conversation itself.";
