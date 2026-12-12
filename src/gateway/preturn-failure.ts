// A message whose turn never started because something before it failed — registering the
// conversation, preparing its folder, reading the message's attachments, a command's own step —
// is never dropped in silence (AGENTS.md: "the user must always be able to tell a run is alive").
// Written ONCE for every chat system: each intake catches what escapes its handler and hands it
// here, with how to say a sentence in the thread; nothing here knows a chat system.
//
// What happens, in this order:
//   1. A failure thrown from INSIDE the turn (after the shared lifecycle took it over,
//      message-flow.ts) is not this module's: the lifecycle already reported it, or rethrew it on
//      purpose (a daemon exit, a delivery the durable inbox owns). `turnHasStarted` tells them apart.
//   2. The person must be someone this conversation admits right now (the typed door's own rule,
//      stored-author.ts `authorStanding`, on the stored record): a person the gateway would refuse
//      is told nothing about its state, as before. Without a stored record nobody is told.
//   3. The failure is audited as a failed run is (`run_error`, gateway/turn-hooks.ts), with the
//      stage it failed in, then said once in the thread: the TurnSetupFailure's own sentence
//      (turn-setup-failure.ts), never the raw error. A turn nobody typed (an automated origin) is
//      audited and not said.
// The raw error is logged for the operator; its message already names only the conversation's
// own paths (safe-fs.js never lets a descriptor path out).
import { getChannelEntry, getChannelMeta } from "../config/store.js";
import { logEvent } from "../util/logger.js";
import { authorStanding } from "./stored-author.ts";
import { logRunError } from "./turn-hooks.ts";
import { TurnSetupFailure, asTurnSetupFailure } from "./turn-setup-failure.ts";

// Errors that left a turn the shared lifecycle had already taken over (message-flow.ts marks them).
const startedTurnErrors = new WeakSet<object>();

/** message-flow.ts: this error escaped a turn that had started (its queue lane was entered). */
export function markTurnStarted(error: unknown): void {
  if (error && typeof error === "object") startedTurnErrors.add(error);
}

/** Did this error come out of a turn that had already started? Then it is not a pre-turn failure. */
export function turnHasStarted(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && startedTurnErrors.has(error));
}

/** The failure as a person reads it: a folder failure in its own words, anything else as the intake's. */
export function preTurnFailureOf(error: unknown, where = ""): TurnSetupFailure {
  const setup = asTurnSetupFailure(error, where || "(unregistered conversation)", { warn: () => {} });
  return setup instanceof TurnSetupFailure ? setup : new TurnSetupFailure("intake", { cause: error });
}

// Refusals the gateway raises before a turn in words already written for the person who asked
// (the linked-workspace conflict, a harness this conversation does not approve): said as they are.
const WORDED_REFUSALS = new Set(["workspace_selection_conflict", "channel_engine_not_approved"]);
const wordedRefusal = (error: unknown) => {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && WORDED_REFUSALS.has(code) ? detail(error) : "";
};

export interface PreTurnFailure {
  error: unknown;
  /** The stored conversation id (bare on Slack, namespaced elsewhere). */
  channelId: string;
  authorId: string;
  isDM: boolean;
  /** The chat system's id, for the audit event and the log line. */
  platform: string;
  /** Nobody typed this turn (a daemon-made one): audited, never said. */
  automated?: boolean;
  /** Post one plain message in the thread the person wrote in. */
  say: (text: string) => Promise<unknown>;
  log?: { error?: (...args: unknown[]) => void; warn?: (...args: unknown[]) => void };
}

const isArchivedRefusal = (error: unknown) =>
  Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "channel_archived");

const detail = (error: unknown) => String(error && typeof error === "object" && "message" in error ? (error as Error).message : error);

/**
 * Report a failure that stopped a message before its turn started. Answers whether it was handled
 * here (said, or deliberately not said); false when it is not a pre-turn failure at all (the
 * caller then does what it always did).
 */
export async function reportPreTurnFailure(failure: PreTurnFailure): Promise<boolean> {
  const { error, channelId, authorId, isDM, platform, automated = false, say, log = console } = failure;
  if (turnHasStarted(error)) return false;
  // An archived conversation (the agent was removed from it, or its chat system closed it) is the
  // gateway's own refusal, not a failed setup: nothing can be posted where the agent is not, and
  // each intake keeps handling it as it always did (the durable inbox records the rejection).
  if (isArchivedRefusal(error)) return false;
  let slug = "";
  let meta: Record<string, unknown> | null = null;
  try {
    const entry = await getChannelEntry(channelId) as { slug?: string } | null;
    slug = entry?.slug || "";
    meta = slug ? await getChannelMeta(slug) as Record<string, unknown> | null : null;
  } catch { /* the store itself failed: nobody can be admitted below */ }
  const setup = preTurnFailureOf(error, slug);
  log.error?.(`[${platform}] ${slug || channelId}: the message did not reach a turn (${setup.stage}): ${detail(error)}`);
  if (!meta) return true;
  let authorized = false;
  try { authorized = (await authorStanding(meta, authorId, isDM)).authorized; } catch { authorized = false; }
  if (!authorized) return true;
  await logRunError({ channelId, authorId, slug }, setup,
    (event, fields) => logEvent(event, { ...fields, setupFailure: setup.stage, platform })).catch(() => {});
  if (automated) return true;
  const refusal = wordedRefusal(error);
  try { await say(refusal || `⚠️ ${setup.message}`); }
  catch (notice) { log.warn?.(`[${platform}] ${slug || channelId}: the setup failure could not be posted: ${detail(notice)}`); }
  return true;
}
