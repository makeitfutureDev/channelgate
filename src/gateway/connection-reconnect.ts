// Reconnecting an application account whose sign-in has lapsed (Activity → Settings → Connections).
//
// The provider has no "sign in again" for an existing account: a lapsed account is replaced by a
// new one. So a reconnect is three steps, and this file holds what decides them:
//   1. the new sign-in is started under a marker alias that names the account it replaces
//      (`reconnect-<account id>`), with nothing changed on the lapsed account;
//   2. the person signs in at the provider;
//   3. once the new account is ACTIVE, the lapsed one is removed and the new one takes its alias.
// The marker alias is the whole record of a reconnect in progress: nothing is stored on the
// gateway, a restart loses nothing, and an abandoned sign-in leaves the lapsed account as it was.
// The calls to the provider are in activity-connections.js.

/** One account of the signed-in person, as the provider reports it. */
export interface OwnedAccount { id: string; app: string; status: string; alias: string }

/** A new account that is ready to take a lapsed one's place. `old` is null when that one is already gone. */
export interface ReconnectPlan { fresh: OwnedAccount; old: OwnedAccount | null; alias: string }

/** The provider's words for an account whose sign-in no longer works and that a new sign-in can replace. */
export const RECONNECTABLE_STATUSES: readonly string[] = Object.freeze(["EXPIRED", "FAILED", "INACTIVE", "REVOKED"]);

const MARKER = "reconnect-";
const REPLACEABLE_ID = /^[A-Za-z0-9_-]{1,70}$/; // marker + id stays inside the 80-character alias

const upper = (value: unknown): string => (typeof value === "string" ? value.trim().toUpperCase() : "");

export function isReconnectable(status: unknown): boolean {
  return RECONNECTABLE_STATUSES.includes(upper(status));
}

/** The alias a replacement is started under, or "" for an id that cannot be named in one. */
export function reconnectAlias(accountId: unknown): string {
  return typeof accountId === "string" && REPLACEABLE_ID.test(accountId) ? `${MARKER}${accountId}` : "";
}

/** The id an alias says its account replaces, or "". */
export function replacedAccountId(alias: unknown): string {
  if (typeof alias !== "string" || !alias.startsWith(MARKER)) return "";
  const id = alias.slice(MARKER.length);
  return REPLACEABLE_ID.test(id) ? id : "";
}

/**
 * What can be completed now: every ACTIVE account that carries a marker alias, with the account it
 * replaces. An account that is ACTIVE is never replaced, an account of another application never
 * matches, and a marker whose account is already gone only gives its alias back (to nothing).
 */
export function planReconnects(accounts: readonly OwnedAccount[]): ReconnectPlan[] {
  const plans: ReconnectPlan[] = [];
  for (const fresh of accounts) {
    const replaced = replacedAccountId(fresh.alias);
    if (!replaced || upper(fresh.status) !== "ACTIVE" || replaced === fresh.id) continue;
    const old = accounts.find((account) => account.id === replaced) ?? null;
    if (old && (old.app !== fresh.app || upper(old.status) === "ACTIVE")) continue;
    plans.push({ fresh, old, alias: old && !replacedAccountId(old.alias) ? old.alias : "" });
  }
  return plans;
}

/** Earlier sign-ins for the same account that were started and never finished: removed before a new one. */
export function unfinishedAttempts(accounts: readonly OwnedAccount[], accountId: string): OwnedAccount[] {
  const marker = reconnectAlias(accountId);
  return marker ? accounts.filter((account) => account.alias === marker && upper(account.status) !== "ACTIVE") : [];
}
