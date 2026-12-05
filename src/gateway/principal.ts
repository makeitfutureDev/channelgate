// A PRINCIPAL is the party a turn, a background job or a click acts for: a person on a chat
// system, the HTTP run API's fixed principal, or another channel's agent (config/api-principal.js).
//
// It carries identity ONLY. Rights are never stored on it: `roles()` reads the store at call
// time, because the author's CURRENT role decides every spawn — a demoted admin loses the admin
// lane at the next turn, and a stored job's claimed role grants nothing. Keep a Principal as long
// as you like; never keep what `roles()` returned across an await that a role change could cross.
import { isAdminPrincipal, isApproved } from "../config/store.js";
import { isAgentPrincipal, isApiPrincipal } from "../config/api-principal.js";

/** `person`: a chat-system account. `api`: the run API key. `agent`: another channel's agent. */
export type PrincipalKind = "person" | "api" | "agent";

/** What the store says about a principal at the moment it was asked. */
export type RoleFacts = {
  /** A stored organization admin, or the run API principal (whose key is an admin credential). */
  readonly admin: boolean;
  /** On the approved-users list (an admin always is). Never true for the API or an agent principal. */
  readonly approved: boolean;
};

export type Principal = {
  readonly id: string;
  /** The chat system the account belongs to; "" when the principal is not a person on one. */
  readonly platform: string;
  readonly kind: PrincipalKind;
  /** The CURRENT role facts, read from the store on every call. */
  roles(): Promise<RoleFacts>;
};

/**
 * Is this run author an admin RIGHT NOW? The one answer for "who asked for this work": a stored
 * admin, or the run API principal. Never for who clicked, approved or signed in — the API
 * principal can never appear there and must never count (use the store's `isAdmin`).
 */
export async function isAdminAuthorNow(authorId: unknown): Promise<boolean> {
  return isAdminPrincipal(authorId);
}

function kindOf(id: string): PrincipalKind {
  if (isApiPrincipal(id)) return "api";
  return isAgentPrincipal(id) ? "agent" : "person";
}

export function principalOf(authorId: unknown, platform: unknown = ""): Principal {
  const id = String(authorId ?? "");
  if (!id) throw new TypeError("a principal needs an id");
  const kind = kindOf(id);
  return Object.freeze({
    id,
    platform: kind === "person" ? String(platform ?? "") : "",
    kind,
    roles: async (): Promise<RoleFacts> => ({ admin: await isAdminAuthorNow(id), approved: await isApproved(id) }),
  });
}
