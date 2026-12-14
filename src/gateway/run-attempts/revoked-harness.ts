// A license taken off this conversation's approved harnesses WHILE a turn on it was running.
//
// The egress proxy asks the conversation's CURRENT approved list at every swap of an engine login
// (egress/grants.js `gatewayClaudeApprovedIn`, `licenseUsableIn`), so from the next provider
// request on the running engine's placeholder leaves unswapped and the provider answers 401 (or an
// open WebSocket is closed, and Codex's reconnect then fails its token refresh). The runner reads
// that as an AUTHENTICATION failure, or an outage. Carried out as one, it would start the license's
// gateway-wide authentication cooldown (./cooldowns.ts: every other conversation on that login
// passed over for the window) and hand the turn to another license, as if the login were broken.
// Nothing is wrong with the login; this conversation no longer approves it. So the turn ends with
// the approved-harness refusal in words: no cooldown, no takeover, no "authentication failed".
import { getChannelMeta } from "../../config/store.js";
import { channelEngineRefusal, isChannelEngineApproved } from "../channel-engines.js";
import type { TurnError } from "./types.ts";

/** The code every approved-harness refusal carries (channel-engines.js `assertChannelEngineApproved`). */
const NOT_APPROVED_CODE = "channel_engine_not_approved";

/** Is `error` the approved-harness refusal (`assertChannelEngineApproved`, or the mid-turn one below)? */
export function isNotApprovedRefusal(error: unknown): boolean {
  const err = error as TurnError | null;
  return Boolean(err && typeof err === "object" && err.code === NOT_APPROVED_CODE && err.details?.channelEngineRefused === true);
}

/**
 * The refusal as the turn's RESULT: the same shape the admission stage returns for a harness the
 * conversation does not approve (run-stages/harness.ts `admitChannelHarness`), whichever check
 * raised it — an attempt's start, a pool move or takeover, the mid-turn proxy refusal. So every
 * surface says the one sentence as the answer, never "Something went wrong" around it; no
 * diagnosis thread, no harness-switch card, and a schedule or API run files it as the refusal
 * it is (run-admission-result.js). `engineStarted` and `usageRecorded` say whether an attempt ran
 * and banked its own usage (post-run.ts `recordFailedTurn`), so the result adds no usage row.
 */
export function notApprovedResult(error: TurnError, slug: string): Record<string, unknown> {
  const details = error.details || {};
  return {
    slug, cwd: "", model: "", engine: String(details.engine || ""), content: error.message,
    engineRefused: true, channelEngineRefused: true, sessionId: null, isNew: false,
    usage: {}, costUSD: 0, durationMs: 0,
    engineStarted: error.engineStarted === true, usageRecorded: details.usageRecorded === true,
    ...(details.revokedMidTurn ? { revokedMidTurn: true } : {}),
  };
}

/** Does the conversation, as stored NOW, still approve `engine`? An unreadable record keeps `fallbackMeta`'s answer. */
export async function stillApprovedHere(slug: string, engine: string, fallbackMeta: unknown): Promise<boolean> {
  const current = await (getChannelMeta as (slug: string) => Promise<unknown>)(slug).catch(() => null);
  return isChannelEngineApproved(current ?? fallbackMeta ?? {}, engine);
}

/**
 * When `err` is a provider failure of `engine` and the conversation no longer approves `engine`,
 * the same error reworded as the refusal (its usage and session facts kept, so the failed turn is
 * still banked); otherwise null and the failure is read as it always was.
 *
 * Any provider failure, not only one classed as authentication: what a withdrawn grant looks like
 * from inside the engine depends on the harness and on where in the request it lands — a 401 on
 * the next request, a closed WebSocket ("stream disconnected", transient), the CLI's failed token
 * refresh. Whatever the provider said, this engine may not run here any more, so no retry,
 * takeover, cooldown or diagnosis follows. A stop the person asked for, and a failure that is not
 * the provider's (a crash, a wedge), keep their own reading.
 */
export async function revokedHarnessRefusal(err: TurnError, { engine, slug, fallbackMeta }: { engine: string; slug: string; fallbackMeta: unknown }): Promise<TurnError | null> {
  const details = err?.details || {};
  if (details.providerError !== true && details.providerKind !== "authentication") return null;
  if (details.explicitStop === true || err?.name === "AbortError") return null;
  if (details.engine && details.engine !== engine) return null;
  const current = await (getChannelMeta as (slug: string) => Promise<unknown>)(slug).catch(() => null);
  const meta = current ?? fallbackMeta ?? {};
  if (isChannelEngineApproved(meta, engine)) return null;
  const providerMessage = err.message;
  err.message = `This turn stopped part-way: ${channelEngineRefusal(meta, engine)}`;
  err.code = NOT_APPROVED_CODE;
  err.details = {
    ...details,
    // Not a provider state: no login alert, no "login" automation problem, no switch hint.
    providerKind: "engine_not_approved",
    channelEngineRefused: true,
    revokedMidTurn: true,
    revokedProviderMessage: providerMessage,
    // The answer itself (run-attempts/failover.ts `endsTurn`), never a diagnosis thread (diagnosis.js).
    endsTurn: true,
    namedRefusal: true,
    replaySafe: false,
  };
  return err;
}
