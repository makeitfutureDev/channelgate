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

/**
 * What to do with an active new sign-in. `old` set: it takes that lapsed account's place and its
 * alias. `old` null: there is nothing left to replace (the account it names is gone, or works
 * again), so it only gives up its marker.
 */
export interface ReconnectPlan { fresh: OwnedAccount; old: OwnedAccount | null; alias: string }

/** The provider's words for an account whose sign-in no longer works and that a new sign-in can replace. */
export const RECONNECTABLE_STATUSES: readonly string[] = Object.freeze(["EXPIRED", "FAILED", "INACTIVE", "REVOKED"]);

const MARKER = "reconnect-";
const REPLACEABLE_ID = /^[A-Za-z0-9_-]{1,70}$/; // marker + id stays inside the 80-character alias

const upper = (value: unknown): string => (typeof value === "string" ? value.trim().toUpperCase() : "");

export function isReconnectable(status: unknown): boolean {
  return RECONNECTABLE_STATUSES.includes(upper(status));
}

/** A sign-in that was started and never finished: the account never worked. */
export const UNFINISHED_STATUSES: readonly string[] = ["INITIATED", "INITIALIZING"];

/**
 * Whether an account is of no use as it is: its sign-in lapsed, or was never finished. Only such
 * an account may be removed by an agent's tool (a working one, and one an administrator
 * disabled, are the person's to remove on their Connections page).
 */
export function isUnusable(status: unknown): boolean {
  return isReconnectable(status) || UNFINISHED_STATUSES.includes(upper(status));
}

/** How long a started sign-in is left alone before it counts as abandoned: its owner may still be on the application's sign-in page. */
export const ABANDONED_AFTER_MS = 60 * 60_000;

export type CleanupRefusal = "" | "working" | "disabled" | "other" | "reconnecting" | "recent";

/**
 * Why an agent may not remove this account of the person's, or "" when it may. Removable: a
 * lapsed account, and a sign-in that was started at least ABANDONED_AFTER_MS ago and never
 * finished (one of unknown age counts as recent). Never: a working or disabled account, one in
 * a state this build does not know, and the lapsed account a Reconnect is replacing right now
 * (another account of the person's is under its marker): removing that one would lose the alias
 * the new sign-in is about to take over.
 */
export function cleanupRefusal(account: OwnedAccount & { startedAt?: number | null }, accounts: readonly OwnedAccount[], now: number): CleanupRefusal {
  const status = upper(account.status);
  if (status === "ACTIVE") return "working";
  if (status === "DISABLED") return "disabled";
  if (!isUnusable(status)) return "other";
  const marker = reconnectAlias(account.id);
  if (marker && accounts.some((other) => other.id !== account.id && other.alias === marker)) return "reconnecting";
  if (UNFINISHED_STATUSES.includes(status)) {
    const started = account.startedAt;
    if (typeof started !== "number" || !Number.isFinite(started) || now - started < ABANDONED_AFTER_MS) return "recent";
  }
  return "";
}

/**
 * Whether Reconnect is offered on an account: its sign-in lapsed, and it is not itself the new
 * sign-in for another account (an unfinished or failed one is started again from the account it
 * was for, never from itself).
 */
export function offersReconnect(account: { id?: unknown; status?: unknown; alias?: unknown }): boolean {
  return isReconnectable(account.status) && !replacedAccountId(account.alias) && Boolean(reconnectAlias(account.id));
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
 * What can be completed now, one plan per ACTIVE account that carries a marker alias:
 * - the account it names is the person's, of the same application and lapsed: it is replaced;
 * - that account is gone, or works again: nothing is replaced and the marker is given up;
 * - anything else (disabled, another application, a state the provider is still settling): no
 *   plan, the marker stays until one of the above holds.
 * settleActivityReconnects() carries out exactly these, and the inventory's `reconnectPending`
 * is "there is a plan", so the page never asks for a settle that has nothing to do.
 */
export function planReconnects(accounts: readonly OwnedAccount[]): ReconnectPlan[] {
  const plans: ReconnectPlan[] = [];
  for (const fresh of accounts) {
    const replaced = replacedAccountId(fresh.alias);
    if (!replaced || upper(fresh.status) !== "ACTIVE" || replaced === fresh.id) continue;
    const old = accounts.find((account) => account.id === replaced) ?? null;
    if (!old || (old.app === fresh.app && upper(old.status) === "ACTIVE")) { plans.push({ fresh, old: null, alias: "" }); continue; }
    if (old.app !== fresh.app || !isReconnectable(old.status)) continue;
    plans.push({ fresh, old, alias: replacedAccountId(old.alias) ? "" : old.alias });
  }
  return plans;
}

/** Earlier sign-ins for the same account that were started and never finished: removed before a new one. */
export function unfinishedAttempts(accounts: readonly OwnedAccount[], accountId: string): OwnedAccount[] {
  const marker = reconnectAlias(accountId);
  return marker ? accounts.filter((account) => account.alias === marker && upper(account.status) !== "ACTIVE") : [];
}
