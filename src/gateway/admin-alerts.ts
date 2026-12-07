// One unattended alert for the organization's admins, each reached on their own chat system.
//
// The gateway tells its admins about trouble nobody is watching for: the sign-in watch
// (./login-watch.js: the gateway's Claude login and the added sign-in licenses), a Google Drive
// sync that has wedged (./drivesync.js) and the Slack app's missing bot scopes (src/slack/app.js).
// Those alerts used to go through the default chat system's
// client only, so an admin who works on Microsoft Teams or Google Chat never saw one. This module is
// the one way such an alert is delivered:
//
//  - WHO is an admin comes only from the gateway's own user records (`isAdmin`).
//  - Each admin account is addressed on the chat system it belongs to (accountPlatform: its stored
//    record or its id's shape), through that system's LIVE connection (src/platforms/live.js) and
//    the one private-message path, postDirectMessage (src/platforms/notify.js). No platform id is
//    compared here.
//  - A person whose accounts an administrator linked (./person-identities.ts) is told ONCE. Their
//    admin accounts are tried in link order, a fact the records already hold: the main account
//    (the one the links are stored on) first, then the linked accounts in the order they were
//    listed. The first one whose chat system is connected and opens a direct message gets it.
//    Only accounts that are themselves admins are addressed: a link transfers no role, so a
//    person's non-admin account on another chat system receives no admin alert.
//  - A chat system that is not connected, or that cannot open a direct message with that account,
//    is skipped with a log line and reported in the result. An alert is NEVER posted into a group
//    or a channel instead.
//
// Throttling stays with each caller (a day mark per message class, per channel, per license): the
// result's `sent` counts PEOPLE reached, so "nobody heard it" keeps a caller's alert due.
import { getUsers } from "../config/store.js";
import { liveConnector } from "../platforms/live.js";
import { asConnector, postDirectMessage } from "../platforms/notify.js";
import { personIdentitiesInLinkOrder, type PersonIdentity } from "./person-identities.ts";

type Logger = { warn?: (line: string) => void } | null | undefined;

export type AdminAlertPerson = { person: string; accounts: PersonIdentity[] };
export type AdminAlertSkip = { person: string; userId: string; platform: string; reason: "not-connected" | "no-direct-message" | "failed"; detail?: string };
export type AdminAlertResult = {
  /** People the alert reached (one message each). */
  sent: number;
  /** People it was meant for. */
  people: number;
  delivered: Array<{ person: string; userId: string; platform: string }>;
  /** Every account that was tried and not reached, with why. */
  skipped: AdminAlertSkip[];
  /** People none of whose admin accounts could be reached. */
  unreached: string[];
};

/** An alert's text, or its text for the chat system a recipient is reached on (its own markup). */
export type AdminAlertText = string | ((recipient: { platform: string }) => string);

/** A caller's own delivery (tests, and the sign-in watch's `notify` seam): throwing means "not delivered". */
export type AdminAlertDeliver = (recipient: { userId: string; platform: string; text: string }) => Promise<unknown>;

type Transport = {
  connectorFor: (platform: string) => unknown;
  directMessage: (connector: unknown, message: { userId: string; text: string }) => Promise<unknown>;
};

const defaultTransport: Transport = {
  // A connection that reports itself not ready is not connected.
  connectorFor: (platform) => {
    const connector = liveConnector(platform) as { ready?: () => boolean } | null;
    return connector && connector.ready?.() !== false ? connector : null;
  },
  directMessage: (connector, message) => (postDirectMessage as (target: unknown, options: Record<string, unknown>) => Promise<unknown>)(connector, message),
};
let transport: Transport = defaultTransport;

/** Test seam: replace the live connections and the direct-message call; no argument restores them. */
export function __setAdminAlertTransport(next?: Partial<Transport> | null): void {
  transport = next ? { ...defaultTransport, ...next } : defaultTransport;
}

/** Every admin account in the gateway's user records. */
export async function adminAccountIds(): Promise<string[]> {
  const users = (await getUsers()) as Record<string, any>;
  return Object.entries(users).filter(([, user]) => user?.isAdmin).map(([userId]) => userId);
}

/** The people behind a list of admin accounts, each with their admin accounts in link order. */
export async function adminAlertPeople(accountIds: string[]): Promise<AdminAlertPerson[]> {
  const admins = new Set(accountIds);
  const people = new Map<string, AdminAlertPerson>();
  for (const userId of accountIds) {
    const group = await personIdentitiesInLinkOrder(userId);
    const person = group[0]?.userId || userId;
    if (people.has(person)) continue;
    // The asked account is always in its own group, so a person here has at least one account.
    people.set(person, { person, accounts: group.filter((account) => admins.has(account.userId)) });
  }
  return [...people.values()];
}

/**
 * Deliver one alert to every organization admin, once per person, on their own chat system.
 * `admins` (account ids) and `deliver` are the caller's seams; without `deliver` the live
 * connection of each account's chat system carries it. `via` is connections (or Slack clients)
 * the caller already holds: an account of a held connection's chat system goes through it first,
 * which is how a chat system alerts while it is still connecting (its live connection is
 * registered once the connect finishes).
 */
export async function alertAdmins(text: AdminAlertText, {
  tag = "admin-alert",
  log = console,
  admins = adminAccountIds,
  deliver = null,
  via = [],
}: { tag?: string; log?: Logger; admins?: () => Promise<string[]>; deliver?: AdminAlertDeliver | null; via?: unknown[] } = {}): Promise<AdminAlertResult> {
  const held = new Map<string, unknown>();
  for (const client of via) {
    const connector = asConnector(client) as { platform?: string } | null;
    if (connector?.platform && !held.has(connector.platform)) held.set(connector.platform, connector);
  }
  const textFor = (platform: string) => (typeof text === "function" ? text({ platform }) : text);
  const people = await adminAlertPeople(await admins());
  const result: AdminAlertResult = { sent: 0, people: people.length, delivered: [], skipped: [], unreached: [] };
  for (const { person, accounts } of people) {
    let reached = false;
    for (const { userId, platform } of accounts) {
      const skip = (reason: AdminAlertSkip["reason"], detail = "") => {
        result.skipped.push({ person, userId, platform, reason, ...(detail ? { detail } : {}) });
        const why = reason === "not-connected" ? `its chat system (${platform}) is not connected`
          : reason === "no-direct-message" ? `no direct message could be opened on ${platform}` : detail;
        log?.warn?.(`[${tag}] could not DM admin ${userId} — ${why}`);
      };
      try {
        if (deliver) {
          await deliver({ userId, platform, text: textFor(platform) });
        } else {
          const connector = held.get(platform) || transport.connectorFor(platform);
          if (!connector) { skip("not-connected"); continue; }
          if (!(await transport.directMessage(connector, { userId, text: textFor(platform) }))) { skip("no-direct-message"); continue; }
        }
      } catch (error) {
        // One unreachable admin must never cost the others their alert.
        skip("failed", String((error as Error)?.message || error));
        continue;
      }
      result.delivered.push({ person, userId, platform });
      result.sent += 1;
      reached = true;
      break;
    }
    if (!reached) result.unreached.push(person);
  }
  return result;
}
