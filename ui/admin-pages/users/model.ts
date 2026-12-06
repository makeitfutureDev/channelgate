// Admin → Users: the facts the page reads and the pure rules over them (the user directory as the
// masked listing gives it, the grant counts of the table, the approval outcome sentence), and what
// the admin shell hands the page.
import type { CustomMcpServer } from "../../views/custom-mcp-editor.ts";
import { readCustomMcps } from "../../views/custom-mcp-editor.ts";
import type { EmailAccount } from "../../views/email-account-editor.ts";
import { readEmailAccounts } from "../../views/email-account-editor.ts";
import type { DialogOptions } from "../../views/confirm-dialog.ts";
import { readSecretVars, type SecretVar } from "../../views/secret-editor.ts";

// One person as GET /api/users lists them: flags, labels, names and last four characters only.
export interface UserRecord {
  name: string;
  // The chat system of a linkable account ("" for a main account), as the server names it.
  activityPlatform: string;
  activityIdentities: string[];
  isAdmin: boolean;
  approved: boolean;
  nudges: boolean;
  replyMentions: boolean;
  hasComposioToken: boolean;
  composioTokenLast4: string;
  composioTokenLabel: string;
  secrets: SecretVar[];
  customMcps: CustomMcpServer[];
  emailAccounts: EmailAccount[];
  skills: string[];
  // The rest of the person's grants (connectors, MCP selections), handed to the grants editor as
  // the listing gave them.
  grants: Record<string, unknown>;
}

export type Directory = Record<string, UserRecord>;

// What only the admin shell has (public/app.js usersHost).
export interface AdminUsersHost {
  // The full directory the page read: the shell's own pickers and names read it.
  usersChanged?: (users: Readonly<Record<string, unknown>>) => void;
  // Personal catalog skills with their author, for the table's grant counts.
  personalSkills?: () => readonly { slug: string; createdBy?: string }[];
  // The gateway's Composio mode ("sdk" or "personal").
  composioMode?: () => string;
  // The grants editor (the same one Conversations and Skills use) over a person's grants.
  grantsEditor?: (grants: Record<string, unknown>, ownerId: string) => { el: Element; getValues(): unknown };
  // Go to the grants of another tier ("organization", "channel").
  openTier?: (tier: string) => void;
  // A stored personal Composio token, after the shell's re-check ("" when declined).
  revealComposioToken?: (userId: string) => Promise<string>;
  // The shell's re-check of the signed-in administrator, and its wording of a passkey failure.
  freshAuth?: () => Promise<unknown>;
  errorMessage?: (error: unknown) => string;
  // The shell's confirmation and information dialogs.
  confirm?: (options: DialogOptions) => Promise<boolean>;
  info?: (options: DialogOptions) => Promise<unknown>;
  // A linkable account's chat system in words, by the shell's name for it.
  accountLabel?: (platform: string) => string;
  // Copy that names a chat system, by the shell's names (the server declares no fact for it yet).
  copy?: Partial<UsersCopy>;
}

export interface UsersCopy {
  // The Add user field's placeholder.
  addUserPlaceholder: string;
  // The auto-approval preview button, and the note under the auto-approval form.
  previewButton: string;
  autoApprovalNote: string;
  // The note under "This person's other chat accounts".
  linkedAccountsNote: string;
}

export const DEFAULT_COPY: UsersCopy = {
  addUserPlaceholder: "User ID",
  previewButton: "Preview existing users",
  autoApprovalNote: "Members are checked on their next message when their chat system supplies an email; a missing email or a failed lookup needs manual approval.",
  linkedAccountsNote: "Select this person's approved accounts on other chat systems.",
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

// Keys of a listed user that are not grants.
const NOT_GRANTS = new Set(["name", "activityPlatform", "activityIdentities", "isAdmin", "approved", "nudges", "replyMentions",
  "hasComposioToken", "composioTokenLast4", "composioTokenLabel", "secrets", "customMcps", "emailAccounts"]);

export function readUser(value: unknown): UserRecord {
  const record = isRecord(value) ? value : {};
  const grants = Object.fromEntries(Object.entries(record).filter(([key]) => !NOT_GRANTS.has(key)));
  return {
    name: text(record.name),
    activityPlatform: text(record.activityPlatform),
    activityIdentities: strings(record.activityIdentities),
    isAdmin: record.isAdmin === true,
    approved: record.approved === true,
    nudges: record.nudges === true,
    replyMentions: record.replyMentions === true,
    hasComposioToken: record.hasComposioToken === true,
    composioTokenLast4: text(record.composioTokenLast4),
    composioTokenLabel: text(record.composioTokenLabel),
    secrets: readSecretVars({ vars: record.secrets }),
    customMcps: readCustomMcps(record.customMcps),
    emailAccounts: readEmailAccounts(record.emailAccounts),
    skills: strings(record.skills),
    grants,
  };
}

// The `users` of a listing, by id.
export function readDirectory(value: unknown): Directory {
  if (!isRecord(value) || !isRecord(value.users)) throw new TypeError("The user listing is not an object");
  return Object.fromEntries(Object.entries(value.users).map(([id, user]) => [id, readUser(user)]));
}

// The ids of a listing, by name (the id when there is none), case-insensitively.
export function sortedIds(users: Directory): string[] {
  return Object.keys(users).sort((a, b) => (users[a].name || a).localeCompare(users[b].name || b, undefined, { sensitivity: "base" }));
}

// How many of a person's skill grants load, and how many do not because they are another
// person's personal skill (skipped at run time; removed when the person is next saved).
export function skillCounts(saved: readonly string[], personal: readonly { slug: string; createdBy?: string }[], ownerId: string): { loaded: number; foreign: number } {
  const clean = [...new Set(saved.map(name => name.trim()).filter(Boolean))];
  const owners = new Map(personal.filter(skill => typeof skill?.slug === "string").map(skill => [skill.slug.toLowerCase(), String(skill.createdBy || "")]));
  const isForeign = (name: string) => owners.has(name.toLowerCase()) && owners.get(name.toLowerCase()) !== ownerId;
  const foreign = new Set(clean.filter(isForeign));
  return { loaded: saved.filter(name => !foreign.has(name.trim())).length, foreign: foreign.size };
}

// The accounts that may be linked to a person as their other chat accounts: approved accounts of
// another chat system that are not linked elsewhere and link nothing themselves, plus those
// already linked to this person.
export function linkCandidates(users: Directory, id: string): string[] {
  const linked = new Set(users[id]?.activityIdentities ?? []);
  return Object.entries(users).filter(([uid, user]) => {
    if (uid === id) return false;
    if (linked.has(uid)) return true;
    const assigned = Object.entries(users).some(([owner, record]) => owner !== id && record.activityIdentities.includes(uid));
    return (user.approved || user.isAdmin) && Boolean(user.activityPlatform) && !assigned && !user.activityIdentities.length;
  }).map(([uid]) => uid);
}

interface NamedRow { channelId?: string; name?: string; error?: string }

// What saving a person's approval did to conversations' named members, in one sentence ("" when
// nothing). `result` is the user PUT's answer.
export function approvalOutcomeNote(result: unknown): string {
  const answer = isRecord(result) ? result : {};
  const rowsOf = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []) as NamedRow[];
  const names = (rows: NamedRow[]) => rows.map(row => row.name || row.channelId).join(", ");
  const count = (rows: NamedRow[]) => `${rows.length} conversation${rows.length === 1 ? "" : "s"}`;
  const parts: string[] = [];
  const removed = rowsOf(answer.removedNamedMembers), named = rowsOf(answer.namedIn), failed = rowsOf(answer.namedMemberRemovalErrors);
  if (removed.length) parts.push(`No longer a user, so removed from the named members of ${count(removed)}: ${names(removed)}.`);
  // A failure with no conversation is the lookup itself: nothing is known about any list.
  const unwritten = failed.filter(row => row.channelId), unread = failed.filter(row => !row.channelId);
  if (unwritten.length) parts.push(`Could not remove them from the named members of ${count(unwritten)} (${unwritten.map(row => row.channelId).join(", ")}); remove them in that conversation's Access settings.`);
  if (unread.length) parts.push(`${unread[0].error} Their approval was saved; check the named members of restricted conversations in their Access settings.`);
  if (named.length) parts.push(`${named.length === 1 ? "1 restricted conversation already named them and admits" : `${named.length} restricted conversations already named them and admit`} them from now on: ${names(named)}.`);
  return parts.join(" ");
}
