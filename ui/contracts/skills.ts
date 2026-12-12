// Activity → Skills (type-only): the skills a conversation's runs load, or the person's own ("Only
// me"). The routes are in src/web/activity.js over src/gateway/skills-view.js:
//
//   GET  /activity/<id>/api/skills               SkillConversations
//   GET  /activity/<id>/api/skills/<channelId>   SkillsView ("me" is the person's own)
//   POST /activity/<id>/api/skills/<channelId>   {selected: string[]} → SkillsSaved (with X-CG-CSRF)
//
// A refusal of a save the person can act on is `{ error }` (400, 404, 409). Every field a page reads
// is checked again in ui/activity/skill-picker.ts (drawn by Channels for a conversation and by
// Settings for the person's own), so an older or partial answer renders rather than breaks.

/**
 * Where an active skill comes from. "" for one that is not on. In the person's own view,
 * "department" is a skill their departments make always active (locked on) and
 * "department-available" one a department makes available to them (theirs to switch on or off).
 */
export type SkillSource = "channel" | "organization" | "template" | "repository" | "personal" | "department" | "department-available" | "";

/** One conversation the person may configure. The first is always "Only me". */
export interface SkillConversation {
  channelId: string;
  name: string;
  personal: boolean;
  /** Skills picked there. */
  count: number;
  /** It shares another conversation's setup, edited there. */
  linked: boolean;
  /** Skill requests waiting for a decision. */
  pending: number;
}

export interface SkillConversations { channels: SkillConversation[] }

/** One skill of the picker. A locked one is on and comes from elsewhere (organization, template, repository). */
export interface SkillRow {
  key: string;
  name: string;
  description: string;
  selected: boolean;
  locked: boolean;
  source: SkillSource | string;
  /** For a department skill: the department(s) it comes from, by name ("Sales, Support"). */
  department?: string;
}

/** A skill request waiting for approval. */
export interface PendingSkillApproval {
  id: number;
  kind: string;
  /** In words ("Edit a skill"). */
  action: string;
  skill: string;
  key: string;
  target: string;
  note: string;
  /** Who asked, by name. */
  by: string;
  createdAt: string;
  /** Who decides: members of this conversation, of another conversation, or an organization admin. */
  decider: "here" | "channel" | "admin" | string;
  deciderChannel: string;
}

export interface SkillsView {
  kind: "personal" | "channel" | string;
  editable: boolean;
  linked: { name: string } | null;
  /** The skill template the conversation follows, "" for none. */
  template?: string;
  /** A direct message following the organization's default setup. */
  dmTemplate?: boolean;
  /** Skills picked there that are another person's personal skill, so not loaded. */
  notLoaded?: string[];
  /**
   * The person's own view: skills they added while a department made them available, which no
   * department does now. Kept, not loaded; they load again if a department offers them again.
   */
  lapsed?: string[];
  pending: PendingSkillApproval[];
  skills: SkillRow[];
}

export interface SkillsSaved { added: string[]; removed: string[]; notice: string }
