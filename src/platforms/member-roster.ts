// The live people of ONE conversation, for the admin dashboard's named-members picker and for the
// server check that keeps a channel's named members (`meta.allowedUsers`) constrained to current
// members. (The provider method is still called `guests` from when that list could admit them.) Every chat
// system answers through its connector's `memberRoster` provider (declared by the `memberRoster`
// capability); nothing here names a chat system, and nothing ever falls back to an organization-wide
// user directory — a roster that cannot be read is an error, never a guess.
//
// A row's `id` is the identity the gateway authorizes a message from that person under, so a grant
// saved from this list is the id `isAuthorized()` compares at message time. A row a chat system
// cannot map to such an id (a Google Group, a Google Chat member the gateway has never seen) is
// listed with `selectable: false` and a note, so nobody disappears from the list and nothing
// unmatchable is ever saved as a grant.
import { platformLabel, platformSupports } from "./registry.js";

export interface RosterMember {
  id: string;
  name: string;
  /** "group": a membership that stands for people the chat system will not enumerate. */
  kind?: "person" | "group";
  isExternal?: boolean;
  /** false: shown, never grantable (no gateway identity, or a group). Default true. */
  selectable?: boolean;
  /** Why the row is not selectable, in the person's words. */
  note?: string;
}

export interface ProviderRoster {
  members: RosterMember[];
  /** false when the chat system's answer leaves people out (group memberships, a page cap). */
  complete: boolean;
  /** Plain sentences saying what is missing and why. */
  notes?: string[];
}

export interface MemberRosterProvider {
  list(conversationId: string): Promise<ProviderRoster>;
  /** The requested ids that are current, grantable members. Defaults to a filter over `list`. */
  guests?(conversationId: string, requestedIds: string[]): Promise<string[]>;
  /** A safe, actionable sentence for a failed read (never the upstream body). */
  remedy?(error: unknown): string;
}

export interface ConversationRoster {
  platform: string;
  platformLabel: string;
  members: RosterMember[];
  complete: boolean;
  notes: string[];
}

type Connector = { memberRoster?: MemberRosterProvider | null } | null | undefined;

function rosterError(message: string, statusCode: number): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function providerFor(platform: string, connector: Connector): MemberRosterProvider {
  const label = platformLabel(platform);
  if (!platformSupports(platform, "memberRoster")) {
    throw rosterError(`${label} conversations cannot list their members here, so its named members cannot be edited from the dashboard.`, 501);
  }
  const provider = connector?.memberRoster;
  if (!provider || typeof provider.list !== "function") {
    throw rosterError(`${label} is disconnected; reconnect it to edit a channel's named members.`, 503);
  }
  return provider;
}

function readFailure(platform: string, provider: MemberRosterProvider, error: unknown): Error {
  let remedy = "";
  try { remedy = String(provider.remedy?.(error) || ""); } catch { remedy = ""; }
  return rosterError(`Could not load this channel's ${platformLabel(platform)} members.${remedy ? ` ${remedy}` : ""}`, 502);
}

const byName = (a: RosterMember, b: RosterMember) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id);

function normalizeMember(member: RosterMember): RosterMember | null {
  const id = String(member?.id || "");
  if (!id) return null;
  const out: RosterMember = { id, name: String(member.name || id) };
  if (member.kind === "group") out.kind = "group";
  if (typeof member.isExternal === "boolean") out.isExternal = member.isExternal;
  if (member.selectable === false || member.kind === "group") {
    out.selectable = false;
    if (member.note) out.note = String(member.note);
  }
  return out;
}

/** The conversation's current people, as its chat system reports them. Throws with `statusCode`. */
export async function conversationMemberRoster(conversationId: string, { platform, connector }: { platform: string; connector: Connector }): Promise<ConversationRoster> {
  const provider = providerFor(platform, connector);
  let roster: ProviderRoster;
  try { roster = await provider.list(conversationId); }
  catch (error) { throw readFailure(platform, provider, error); }
  if (!roster || !Array.isArray(roster.members)) throw readFailure(platform, provider, new Error("malformed roster"));
  const seen = new Set<string>();
  const members: RosterMember[] = [];
  for (const raw of roster.members) {
    const member = normalizeMember(raw);
    if (!member || seen.has(member.id)) continue;
    seen.add(member.id);
    members.push(member);
  }
  return {
    platform,
    platformLabel: platformLabel(platform),
    members: members.sort(byName),
    complete: roster.complete !== false,
    notes: (roster.notes || []).map(String).filter(Boolean),
  };
}

/** The requested ids that are current, selectable members, in roster order. Throws with `statusCode`. */
export async function conversationGuestIds(conversationId: string, requestedIds: unknown[], { platform, connector }: { platform: string; connector: Connector }): Promise<string[]> {
  const requested = [...new Set((requestedIds || []).map(String))];
  const provider = providerFor(platform, connector);
  if (typeof provider.guests === "function") {
    try { return await provider.guests(conversationId, requested); }
    catch (error) { throw readFailure(platform, provider, error); }
  }
  const wanted = new Set(requested);
  const roster = await conversationMemberRoster(conversationId, { platform, connector });
  return roster.members.filter((member) => member.selectable !== false && wanted.has(member.id)).map((member) => member.id);
}
