// The Google Chat half of the dashboard's conversation roster (src/platforms/member-roster.ts):
// every person who has JOINED the space, read with app authentication (chat.bot) through
// `spaces.members.list` with `showGroups=true`, up to 1,000 per page with pageToken paging.
//
// What Google gives an app, and what that means here:
//   • displayName is populated for people under app authentication; e-mail is not guaranteed (and is
//     normally absent). App memberships are never listed, and bots are dropped anyway.
//   • A Google Group membership names only the group: its people cannot be expanded with the bot's
//     scopes. It is shown as one row, marked as a group, never grantable, and the roster says that
//     anyone who is in the space only through a group is missing.
//   • Invited (not yet joined) people are visible only to user authentication, which the gateway
//     does not hold; they are not members yet and are not listed.
//
// Identity: a grant must be the id a message is authorized under (`isAuthorized()` compares the
// sender's gateway id). That id is the person's gateway record — keyed by e-mail — found through the
// `users/NNN` resource the transport records on every message and click (`googleChatUserName`,
// mapped only when exactly one record holds it), else the e-mail Google shared, matched to an
// existing record case-insensitively. A member with neither is listed but NOT selectable: the
// gateway learns their identity on their first message to the app, and a guessed id would be a grant
// that never matches — or worse, matches someone else.
import { isUserName } from "./api.js";
import { googleChatIdentityMap } from "./agent-directory.js";
import type { MemberRosterProvider, ProviderRoster, RosterMember } from "../member-roster.ts";

type UserRecord = { name?: string; googleChatUserName?: string };
type Users = Record<string, UserRecord>;
type Membership = {
  state?: string;
  member?: { name?: string; displayName?: string; email?: string; type?: string };
  groupMember?: { name?: string };
};
type MembershipRead = { memberships: Membership[]; complete: boolean } | null;
type ChatApi = { listMembershipPages: (space: string, options: { pageSize?: number; maxPages?: number }) => Promise<MembershipRead> };

const GROUP_RE = /^groups\/[A-Za-z0-9_.-]+$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+$/;
export const GOOGLE_CHAT_ROSTER_PAGE_SIZE = 1000;
export const GOOGLE_CHAT_ROSTER_MAX_PAGES = 10;

async function defaultLoadUsers(): Promise<Users> {
  const { getUsers } = await import("../../config/store.js");
  return getUsers() as Promise<Users>;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function createGoogleChatMemberRoster({ api, toSpace, loadUsers = defaultLoadUsers, maxPages = GOOGLE_CHAT_ROSTER_MAX_PAGES }: {
  api: ChatApi; toSpace: (conversationId: string) => string; loadUsers?: () => Promise<Users>; maxPages?: number;
}): MemberRosterProvider {
  if (typeof api?.listMembershipPages !== "function") throw new TypeError("Google Chat member roster needs listMembershipPages");
  return {
    async list(conversationId: string): Promise<ProviderRoster> {
      const space = toSpace(conversationId);
      const read = await api.listMembershipPages(space, { pageSize: GOOGLE_CHAT_ROSTER_PAGE_SIZE, maxPages });
      if (!read || !Array.isArray(read.memberships)) throw new Error("Google Chat returned a malformed member list");
      const users = await loadUsers() || {};
      const aliases = googleChatIdentityMap(users) as Map<string, string>;
      const byLowerKey = new Map<string, string | null>();
      for (const id of Object.keys(users)) {
        const key = id.toLowerCase();
        byLowerKey.set(key, byLowerKey.has(key) ? null : id);
      }
      const members: RosterMember[] = [];
      let groups = 0;
      let unmatched = 0;
      for (const membership of read.memberships) {
        const state = String(membership?.state || "JOINED").toUpperCase();
        if (state !== "JOINED") continue;
        const group = String(membership?.groupMember?.name || "");
        if (group) {
          if (!GROUP_RE.test(group)) continue;
          groups += 1;
          members.push({ id: group, name: "Google Group", kind: "group", selectable: false,
            note: "Google Group — the app cannot list its people, so it cannot be named as a member here" });
          continue;
        }
        const member = membership?.member || {};
        if (String(member.type || "").toUpperCase() === "BOT") continue;
        const resource = String(member.name || "");
        if (!isUserName(resource)) continue;
        const email = EMAIL_RE.test(String(member.email || "")) ? String(member.email) : "";
        const known = aliases.get(resource) || (email ? byLowerKey.get(email.toLowerCase()) || "" : "");
        const id = known || (email ? email.toLowerCase() : "");
        const name = String(member.displayName || "").trim() || String(users[id]?.name || "").trim() || email
          || `Google Chat user ${resource.slice("users/".length)}`;
        if (id) { members.push({ id, name }); continue; }
        unmatched += 1;
        members.push({ id: resource, name, selectable: false,
          note: "has not messaged the app yet, so the gateway cannot match them to an account" });
      }
      const notes: string[] = [];
      if (!read.complete) {
        notes.push(`Partial list: this space has more than ${read.memberships.length} memberships and only the first ${read.memberships.length} were read.`);
      }
      if (groups) {
        notes.push(`Partial list: this space has ${plural(groups, "Google Group membership", "Google Group memberships")}. Google does not let the app list a group's people, so anyone who is in the space only through a group is not shown and cannot be granted guest access here.`);
      }
      if (unmatched) {
        notes.push(`${plural(unmatched, "member has", "members have")} not messaged the app yet. Google does not share their e-mail with the app, so they can be picked after their first message to it.`);
      }
      return { members, complete: read.complete && !groups, notes };
    },
    remedy(error: unknown): string {
      const status = (error as { status?: number })?.status;
      if (status === 403 || status === 404) return "Google Chat refused the member list: the app may have been removed from this space.";
      return "Check the Google Chat connection in Settings → Google Chat.";
    },
  };
}
