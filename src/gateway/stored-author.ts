// Who may talk, asked again for work that runs as a STORED author. A typed message meets this
// rule at the door (message-flow.ts checkMessageAdmission); a schedule, a loop tick, a background
// job, its continuation and a turn replayed after a restart start later, with nobody typing, as
// the person recorded when the work was created. That person may have stopped being a user in the
// meantime (un-approved on the Users page, taken off a restricted conversation's named members,
// excluded, or never a user under the current rule at all), and such work must not start: it
// would run with the conversation's container and secrets and with that person's own connections.
//
// One rule, one place: `authorStanding` is the rank lookup plus `isAuthorized` (modes.js), exactly
// what the typed door asks, and `storedAuthorAccess` applies it to a stored author from the
// conversation's LIVE record. Every unattended path asks here, at its own spawn; none keeps a
// second notion of "still allowed".
//
// Principals that are no person keep working as before: the HTTP run API's principal and another
// conversation's agent have no approval to lose (config/api-principal.js), and a row that names
// no author runs with no personal scope. Their admission is decided where they are created.
import { getChannelEntry, getChannelMeta, isAdmin, isApproved } from "../config/store.js";
import { isAgentPrincipal, isApiPrincipal } from "../config/api-principal.js";
import { isAuthorized } from "./modes.js";
import { logEvent } from "../util/logger.js";

type Meta = Record<string, unknown>;

export interface AuthorStanding { authorIsAdmin: boolean; authorApproved: boolean; authorized: boolean }

/** A person's current rank and whether this conversation admits them: the typed door's own rule. */
export async function authorStanding(meta: Meta | null | undefined, actorId: string, isDM: boolean): Promise<AuthorStanding> {
  const authorIsAdmin = Boolean(await isAdmin(actorId));
  const authorApproved = Boolean(await isApproved(actorId));
  const authorized = isAuthorized(meta || {}, actorId, isDM, { isAdminUser: authorIsAdmin, isApprovedUser: authorApproved });
  return { authorIsAdmin, authorApproved, authorized };
}

/** `api`, `agent`, `none`: not a person, so nothing to re-check. */
export type StoredAuthorKind = "person" | "api" | "agent" | "none";
export interface StoredAuthorAccess {
  allowed: boolean;
  kind: StoredAuthorKind;
  /** Set on a refusal. `conversation-missing`: no live record to ask; the run itself refuses it. */
  reason: "" | "unauthorized" | "conversation-missing";
  slug: string;
}

interface StoredEntry { slug?: string; isDM?: boolean }

export function storedAuthorKind(authorId: unknown): StoredAuthorKind {
  const id = String(authorId || "");
  if (!id) return "none";
  if (isApiPrincipal(id)) return "api";
  return isAgentPrincipal(id) ? "agent" : "person";
}

/** May work stored under `authorId` still start in this conversation? Read from live records. */
export async function storedAuthorAccess({ channelId, authorId }: { channelId?: string; authorId?: string }): Promise<StoredAuthorAccess> {
  const kind = storedAuthorKind(authorId);
  if (kind !== "person") return { allowed: true, kind, reason: "", slug: "" };
  const entry = (channelId ? await getChannelEntry(channelId) : null) as StoredEntry | null;
  if (!entry?.slug) return { allowed: false, kind, reason: "conversation-missing", slug: "" };
  const meta = (await getChannelMeta(entry.slug)) as Meta | null;
  const { authorized } = await authorStanding(meta, String(authorId), Boolean(entry.isDM || meta?.isDM === true));
  return { allowed: authorized, kind, reason: authorized ? "" : "unauthorized", slug: entry.slug };
}

/** The audit row of unattended work that did not start because its author may not talk there. */
export const STORED_AUTHOR_REFUSED_EVENT = "automated_turn_refused";

// The same event the shared intake writes for a provider-started turn it refuses
// (platforms/ingest.js), so one query finds every unattended refusal. `origin` names the path.
export async function logStoredAuthorRefusal({ channelId = "", slug = "", authorId = "", origin, ...more }: { channelId?: string; slug?: string; authorId?: string; origin: string; [key: string]: unknown }): Promise<void> {
  await logEvent(STORED_AUTHOR_REFUSED_EVENT, { channel: channelId, author: authorId, slug, origin, reason: "unauthorized", ...more }).catch(() => {});
}

/**
 * The one question every unattended path asks before it runs as its stored author. True when the
 * work must NOT start; the refusal is already audited. A conversation with no live record is left
 * to the run, which refuses it by its own rule (a turn in an unregistered conversation never starts).
 */
export async function storedAuthorRefused({ channelId = "", authorId = "", origin, ...more }: { channelId?: string; authorId?: string; origin: string; [key: string]: unknown }): Promise<boolean> {
  const access = await storedAuthorAccess({ channelId, authorId });
  if (access.reason !== "unauthorized") return false;
  await logStoredAuthorRefusal({ channelId, slug: access.slug, authorId, origin, ...more });
  return true;
}
