// One person, the accounts they hold on each chat system.
//
// An administrator links a person's Google Chat and Microsoft Teams accounts to their main account
// (Users page, src/config/activity-identities.js). This module answers "which accounts are this
// person?" from EITHER side of that link: asked for the main account or for one of the linked
// ones, it returns the same group.
//
// A link never widens what an account may do. Every account in the group keeps its own approval,
// its own channel access and its own live membership, and each is checked on its own before it is
// used. What the link adds is reach: a person working from one chat system can use the account
// they hold on another, exactly as if they had typed there themselves.
import { activityIdentityIds, activityIdentityPlatform } from "../config/activity-identities.js";
import { getUsers } from "../config/store.js";
import { DEFAULT_PLATFORM } from "../platforms/registry.js";

export type PersonIdentity = { userId: string; platform: string };

const links = (user: any): string[] => Array.isArray(user?.activityIdentities) ? user.activityIdentities : [];

/** The person's accounts, the asked one first. An unlinked account is a group of one. */
export async function personIdentities(userId: string): Promise<PersonIdentity[]> {
  const users = (await getUsers()) as Record<string, any>;
  const owner = Object.keys(users).find((id) => id !== userId && links(users[id]).includes(userId)) || userId;
  // activityIdentityIds re-checks approval and assignment on every read, so a revoked or removed
  // link stops contributing at once.
  const linked: string[] = await activityIdentityIds(owner);
  const group = linked.includes(userId) ? [userId, ...linked.filter((id) => id !== userId)] : [userId];
  return group.map((id) => ({ userId: id, platform: activityIdentityPlatform(id, users[id]) || DEFAULT_PLATFORM }));
}

/** The chat system one account belongs to: its stored record or its id's shape; an account that names none is the default system's. */
export function accountPlatform(userId: string, user?: unknown): string {
  return activityIdentityPlatform(userId, user) || DEFAULT_PLATFORM;
}
