// The Teams half of the dashboard's conversation roster (src/platforms/member-roster.ts): the Bot
// Framework conversation members of a chat or a channel (`GET v3/conversations/{id}/members`, the
// connector's `listMembers`, routed to the conversation's own regional service). Each row's id is
// the Bot Framework user id (`29:…`) — the same id a Teams message is authorized under — so a guest
// grant saved from it is what `isAuthorized()` compares. Bots (the app included) are dropped; a
// guest account or a member from another tenant is marked external.
//
// A channel roster can need resource-specific consent the team owner or tenant administrator did
// not grant; Teams then answers 403 and the dashboard says so instead of showing anyone.
import type { MemberRosterProvider, ProviderRoster, RosterMember } from "../member-roster.ts";

type TeamsMember = { id?: string; name?: string; email?: string; userRole?: string; tenantId?: string };

export const TEAMS_ROSTER_CONSENT_REMEDY = "Teams refused the member list. A channel roster can need the app's resource-specific "
  + "consent (RSC), which a team owner or tenant administrator grants when the app is installed in the team "
  + "(docs/PLATFORMS.md → Microsoft Teams). Reinstall or re-consent the app in that team, then reopen this conversation.";

const isBotId = (id: string, botId: string) => id.startsWith("28:") || (Boolean(botId) && (id === botId || id === `28:${botId}`));

export function createTeamsMemberRoster({ listMembers, botId = "", tenantId = "" }: {
  listMembers: (conversationId: string) => Promise<TeamsMember[]>; botId?: string; tenantId?: string;
}): MemberRosterProvider {
  return {
    async list(conversationId: string): Promise<ProviderRoster> {
      const rows = await listMembers(conversationId);
      if (!Array.isArray(rows)) throw new Error("Teams returned a malformed member list");
      const members: RosterMember[] = [];
      for (const row of rows) {
        const id = String(row?.id || "");
        if (!id || isBotId(id, botId)) continue;
        const external = String(row.userRole || "").toLowerCase() === "guest"
          || Boolean(tenantId && row.tenantId && row.tenantId !== tenantId);
        members.push({ id, name: String(row.name || row.email || id), isExternal: external });
      }
      return { members, complete: true };
    },
    remedy(error: unknown): string {
      const status = (error as { status?: number })?.status;
      if (status === 401 || status === 403) return TEAMS_ROSTER_CONSENT_REMEDY;
      if (status === 404) return "Teams no longer knows this conversation for the app: it may have been removed from the chat or team.";
      return "Check the Microsoft Teams connection in Settings → Microsoft Teams.";
    },
  };
}
