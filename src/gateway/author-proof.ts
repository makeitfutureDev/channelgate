// Which runs may escalate at all, before rank and mode are asked (gateway/run.js `mayEscalate`).
//
// The permission bypass is an organization admin's, in an Admin-mode conversation, for a turn the
// admin is running right now. "The admin is running it" is only as true as the proof that the
// admin typed the message, and that proof differs per chat system. So the decision is made here,
// once, from two declared facts and never from a chat system's name:
//
//   • the origin's `escalatable` fact (gateway/origins.ts). A schedule, a background agent, a
//     recovery, a delegated or voice-dispatched turn and a provider-started turn are never
//     escalatable, whoever their stored author is;
//   • for a chat system's own foreground turn, that chat system's declared `authorProof`
//     (platforms/contract.js). "connection": every event reaches the daemon over a connection the
//     daemon dialled and authenticated, which nothing but the chat system can write to (Slack
//     Socket Mode), so the author the event names is the author. "none", the default of every
//     adapter that does not declare it: never.
//
// The run API's own foreground origin belongs to no chat system: its proof is the admin key the
// request was authenticated with, and the caller's rank rule (run-stages/origin.ts) covers it.
//
// Everything fails closed: an unknown origin, a declaration that is not "connection", a reader
// that throws, and a conversation that is not on the chat system the origin names.
import { originFacts } from "./origins.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { platformFor } from "../platforms/registry.js";

/** A chat system's declared proof of who typed a foreground message (platforms/contract.js). */
export type AuthorProof = "none" | "connection";

export interface EscalationOrigin {
  origin?: unknown;
  /** The run's conversation. When given, it must be on the chat system the origin names. */
  channelId?: unknown;
  /** The declaration reader; tests replace it. Default: the registered adapter's capability. */
  authorProofOf?: (platformId: string) => unknown;
}

// The registered adapter's own declaration, never the Slack fallback an unknown id gets elsewhere
// (registry.js platformOr): an id with no adapter has declared nothing.
const declaredAuthorProof = (platformId: string): unknown => (platformFor(platformId) as { capabilities?: Record<string, unknown> } | undefined)?.capabilities?.authorProof;

/** May a run of this origin run with the permission bypass, if its author and mode also allow it? */
export function originMayEscalate({ origin, channelId = "", authorProofOf = declaredAuthorProof }: EscalationOrigin = {}): boolean {
  const facts = originFacts(origin);
  if (!facts?.escalatable) return false;
  if (facts.foregroundOf === null) return true;
  // A foreground origin vouches only for a conversation of its own chat system.
  if (channelId && platformOfConversation(String(channelId)) !== facts.foregroundOf) return false;
  try { return authorProofOf(facts.foregroundOf) === "connection"; } catch { return false; }
}
