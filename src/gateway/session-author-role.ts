// Prompt history only. The current role comes from the turn's principal and settings stages.
import { metaGet, metaSet } from "../db/index.js";

interface TurnAuthor {
  authorId: string;
  untrustedPrincipal: boolean;
  trustedAdminAuthor: boolean;
}

const roleKey = (slug: string, sessionId: string) => `session-author-role:${slug}:${sessionId}`;
const stamp = (authorId: string, admin: boolean) => JSON.stringify([authorId, admin]);

export function sessionRolePreamble(slug: string, sessionId: string, author: TurnAuthor): string {
  if (!sessionId || !author.authorId || author.untrustedPrincipal) return "";
  // Only the opposite role of this same person constitutes a change. A different speaker
  // or a session that predates the record gives us no basis to announce one.
  if (metaGet(roleKey(slug, sessionId)) !== stamp(author.authorId, !author.trustedAdminAuthor)) return "";
  const role = author.trustedAdminAuthor ? "an organization admin" : "a member without organization admin access";
  return `[Gateway note] The author's organization role changed since the previous turn. They are now ${role}. `
    + "Use the tools offered for this turn when answering their request.\n\n";
}

export function recordSessionAuthorRole(slug: string, sessionId: string, author: TurnAuthor): void {
  if (!sessionId) return;
  const key = roleKey(slug, sessionId);
  const current = author.authorId && !author.untrustedPrincipal ? stamp(author.authorId, author.trustedAdminAuthor) : "";
  if ((metaGet(key) ?? "") !== current) metaSet(key, current);
}
