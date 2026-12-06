// Who may run with the permission bypass, and the tiers beside it: the escalation rule the posture
// stage (./posture.ts) asks for every turn. gateway/run.js re-exports every name here for the
// callers and tests that import them from the orchestrator.
import { platformOfConversation } from "../../platforms/ids.js";
import { hasSudoRuntimeAuthority } from "../../runtimes/sudo-authority.js";
import { operatorHomeDirectories } from "../folders.js";
import { ESCALATABLE_ORIGINS as ESCALATABLE_ORIGIN_LIST, originFacts } from "../origins.ts";
import type { Meta, RunTarget } from "./types.ts";

// The origins that may escalate: a chat system's own foreground turn, authored by a person who is
// watching it run, and a live HTTP run API turn, whose key is an admin credential (it escalates only
// as the API principal — never as an author the request names; see runMessage). Everything
// daemon-triggered (schedule/background/continuation/recovery/diagnosis) fires a prompt persisted
// earlier — injected content during an admin's turn must not become a silent full-machine run later.
// A delegated or voice-dispatched turn and a provider-started one are not here either.
// Every chat system's foreground turn is in this set: who is an admin is decided by the gateway's
// own user records alone, and an admin's own turn has the same standing on Slack, Microsoft Teams
// and Google Chat. Recorded limit (FEATURES.md "Admin turns on every chat system"): on Teams and
// Google Chat the sender an inbound message names is taken as delivered (Teams: a Bot Framework
// token checked against Microsoft's keys but not bound to the activity body; Google Chat: an event
// from the operator's Pub/Sub subscription, or the HTTP endpoint's Google token), so a party able
// to inject a message there could name an admin.
// The set itself is a view of the origin table (gateway/origins.ts, the `escalatable` fact).
export const ESCALATABLE_ORIGINS = new Set(ESCALATABLE_ORIGIN_LIST);

// May a run of this origin run with the permission bypass at all, before rank and mode are asked?
// The origin's `escalatable` fact decides; a chat system's foreground origin additionally vouches
// only for a conversation of its OWN chat system (a Teams origin on a Slack conversation id, or on
// none, never escalates). The run API's origin belongs to no chat system: its proof is the admin
// key the request was authenticated with (run-stages/origin.ts). An unknown origin fails closed.
export function originMayEscalate({ origin = "", channelId = "" }: { origin?: unknown; channelId?: string } = {}): boolean {
  const facts = originFacts(origin);
  if (!facts?.escalatable) return false;
  if (facts.foregroundOf === null) return true;
  return Boolean(channelId) && platformOfConversation(String(channelId)) === facts.foregroundOf;
}

// Escalation (--dangerously-skip-permissions + the bypass-allowing settings variant) requires an
// origin that may escalate (originMayEscalate, or a separately validated explicit sudo schedule),
// adminMode and an admin author. An ordinary unattended run never gains bypass from a stored
// sudoMode field. Refused for untrustedPrincipal: we never authenticated the author's rank. The
// HTTP run API authenticates its admin KEY, which ranks as the API principal, never as the
// `author` the request body names.
//
// `channelId` binds a foreground origin to a conversation of its own chat system. The caller reads
// `isAdminAuthor` from the store for THIS turn's author id at THIS spawn: an account linked to an
// admin's on another chat system has its own record and its own rank.
//
// Refused runs still work — they use the folder's permission allowlist like every other run.
// Unknown/missing origin fails closed here as a second layer even though runMessage already threw.
export function mayEscalate({ meta = {}, isAdminAuthor = false, untrustedPrincipal = false, origin = "", sudoSchedule = false, channelId = "" }: {
  meta?: Meta; isAdminAuthor?: boolean; untrustedPrincipal?: boolean; origin?: unknown; sudoSchedule?: boolean; channelId?: string;
} = {}): boolean {
  const eligibleOrigin = originMayEscalate({ origin, channelId })
    || (origin === "schedule" && sudoSchedule && hasSudoRuntimeAuthority(meta));
  return eligibleOrigin && Boolean(meta.adminMode) && Boolean(isAdminAuthor) && !untrustedPrincipal;
}

// Admin outranks auto. A run that may NOT escalate (any daemon origin, or a foreground turn that
// failed mayEscalate) but whose stored author is an admin in an adminMode channel is upgraded to
// the AUTO tier: writable work folder + auto-approved permission prompts. It is a tier, not an
// escalation — the permission bypass remains foreground-only (A2), untrusted principals never
// qualify, and a non-admin author in the same channel stays at the read floor.
export function adminUnattendedTier({ meta = {}, isAdminAuthor = false, untrustedPrincipal = false, dangerouslySkip = false }: {
  meta?: Meta; isAdminAuthor?: boolean; untrustedPrincipal?: boolean; dangerouslySkip?: boolean;
} = {}): boolean {
  return !dangerouslySkip && Boolean(meta.adminMode) && Boolean(isAdminAuthor) && !untrustedPrincipal;
}

// Does this run need the home guard? Only when the resolved container mounts the operator home
// AND the run is not an admin author's (escalated live turn, or the admin unattended tier).
export function homeGuardRequired({ target = null, dangerouslySkip = false, adminUnattended = false }: {
  target?: RunTarget | null; dangerouslySkip?: boolean; adminUnattended?: boolean;
} = {}): boolean {
  return !dangerouslySkip && !adminUnattended && operatorHomeDirectories(target).length > 0;
}
