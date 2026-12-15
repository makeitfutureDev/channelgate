// Everything between the pre-attempt stages and the spawn of the turn's own license: the run slot,
// the credential gate, the lease, the liveness mark, the runtime, the cooldown reroute and the mint.
//
// The ORDER of these steps is safety-relevant and is the order below: the slot is taken only after
// every pre-attempt stage (a refused turn never queues), the lease before the runtime is brought up
// (so the idle reaper cannot stop it under the turn), the liveness mark before anything the egress
// proxy could swap a placeholder for, the channel's harness approval re-read before the capability
// is minted, and no capability or token-bearing file exists while the turn is parked for a slot.
// The checks repeated before EVERY spawn (a forced shutdown, a revoked sudo authority, the budget)
// stay in ./attempt.ts.
import { getChannelMeta } from "../../config/store.js";
import { engineLabel } from "../../engines/registry.js";
import { newRunId } from "../../runtimes/contract.js";
import { assertChannelEngineApproved } from "../channel-engines.js";
import { markLive } from "../egress/liveness.js";
import { acquireRunSlotWithStatus } from "../run-slots.ts";
import type { Untyped } from "../run-stages/types.ts";
import { authCooldownActive, usageLimitActive } from "./cooldowns.ts";
import { fallbackEndsTurn, labelList } from "./failover.ts";
import { bringRuntimeUp } from "./runtime-up.ts";
import { walkFallbackQueue } from "./takeover.ts";
import type { AttemptResult, PreparedOwnAttempt, ShellTurn, TurnError } from "./types.ts";

/**
 * Makes the turn's own license ready to spawn. Returns `answeredBy` when the selection's other
 * licenses (its own license could not authenticate) or the fallback harness (its own license is
 * cooling down) already answered the turn; otherwise the turn's own attempt comes next, and its
 * answer leads with `mcpDropNote`.
 */
export async function prepareOwnAttempt(turn: ShellTurn): Promise<PreparedOwnAttempt> {
  const { ctx, state, io, seams, failover, shell } = turn;
  const { entry, engine, target, settingsKey, channelMeta, heldCredentialError, untrustedPrincipal, origin } = ctx;
  const { channelId, authorId, threadKey, signal, onEvent } = shell.request;
  const { poolEngines, fallbackOn } = failover;
  const { mintOwnMcp } = shell;

  // Park for a global run slot. Reports honestly (only if it actually queues) and stays
  // cancellable, so a stop while queued never burns the slot it was waiting for.
  state.releaseRunSlot = await acquireRunSlotWithStatus({ signal, onEvent, origin });
  // A stop that landed while this turn was parked on the semaphore must win BEFORE any side
  // effects — the caller already marked the handle aborted and posted "🛑 Stopped.".
  if (signal?.aborted) throw Object.assign(new Error("Run aborted while queued"), { name: "AbortError" });
  await seams.assertRuntimeCanStart();

  // ── Make the run environment ready ────────────────────────────────────────────────────────
  // Credentials first: a container with no engine token can never answer, and warming one up to
  // discover that wastes seconds and leaves the operator reading an engine error instead of the
  // configuration message. Then the LEASE (so the idle reaper cannot stop the environment out
  // from under a turn that is about to spawn in it), then ensureUp. Daemon-internal turns never come
  // through here (they spawn on the local runtime directly), which is why there is no branch.
  // A license that cannot authenticate here is a configuration problem, never a provider outage:
  // it does not fail over to the other harness. The OTHER LICENSES of this selection are a
  // different matter — the person who chose them chose them for exactly this — so a selection
  // that has one hands the turn to it (below, once the environment is up) instead of ending on
  // the first license's missing sign-in while another approved one sits idle.
  let credentialGateError: TurnError | null = heldCredentialError;
  if (!credentialGateError) {
    try { seams.assertRuntimeCredentials(target, engine); } catch (caught) {
      const error = caught as TurnError;
      if (!error?.details?.runtimeCredential || !poolEngines.length) throw error;
      credentialGateError = error;
    }
  }
  if (credentialGateError && !poolEngines.length) throw credentialGateError;
  state.runtimeLease = target.runtime.acquireLease(target, { kind: "run", id: newRunId("run") });
  // The turn is live work in this channel from here to the finally: the egress proxy swaps this
  // channel's (and, for this author, their personal) placeholders only while it is.
  shell.releaseEgressLive = (markLive as Untyped)({ channelId, ownerId: untrustedPrincipal || ctx.projectAudience ? "" : authorId, kind: "turn", id: threadKey, threadKey: settingsKey });
  await bringRuntimeUp(turn);
  // Every gateway note below is part of `content` for surfaces with no stream — and ANNOUNCED, so a
  // surface that writes its answer from the live stream delivers it too (see announceAnswerNote).
  // License and unavailable-skill warnings apply whichever engine answers this turn.
  if (state.runWarning) io.announceAnswerNote(state.runWarning);

  if (credentialGateError) return { answeredBy: await walkPoolAfterCredentialGate(turn, credentialGateError) };

  // If THIS engine was recently limited in THIS channel (or its credential failed gateway-wide),
  // skip it and use the fallback harness for the cooldown window instead of re-probing it.
  // An expired cooldown, or one whose credential was replaced, is dropped on the way (./cooldowns.ts).
  if (fallbackOn) {
    if (await authCooldownActive(engine)) {
      return { answeredBy: await walkFallbackQueue(turn,
        (label) => `⚠️ _${engineLabel(engine)} authentication is unavailable right now — using ${label}._\n\n`,
        "its authentication was unavailable before any tool call",
      ) };
    }
    if (usageLimitActive(engine, entry.slug)) {
      return { answeredBy: await walkFallbackQueue(turn, (label) => `⚠️ _${engineLabel(engine)} is at its usage limit right now — using ${label}._\n\n`) };
    }
  }

  // An engine will actually spawn now — mint the signed gateway capability (its TTL starts here,
  // not at the head of a queue this turn may have sat in for hours) and materialize the
  // token-bearing config file built around it (./turn-shell.ts). From here on the session row is the
  // engine's: a later failure keeps it (resume-heal, failover and /clear own that story).
  // Minted BEFORE `engineStarted` flips: a failure in here is still a turn whose engine never
  // spawned, so the session row this turn minted must not survive it (see dropUnusedSession).
  assertChannelEngineApproved((await getChannelMeta(entry.slug)) ?? channelMeta, engine);
  const mcpDropNote = await mintOwnMcp();
  if (mcpDropNote) io.announceAnswerNote(mcpDropNote);
  state.ownMcp.configFile = await io.materializeMcpConfig(engine, state.ownMcp.configJson);
  return { mcpDropNote };
}

/**
 * The turn's own license cannot authenticate, and its selection has other licenses: the first of
 * them that answers takes the turn. When none can, the first license's own configuration message
 * stays the error, with the rest said in one sentence.
 */
async function walkPoolAfterCredentialGate(turn: ShellTurn, credentialGateError: TurnError): Promise<AttemptResult> {
  const { ctx: { engine, entry }, failover: { poolEngines } } = turn;
  console.warn(`[gateway] ${engine} has no usable sign-in in ${entry.slug} (${credentialGateError.message}) — trying the selection's other licenses`);
  try {
    return await walkFallbackQueue(turn,
      (label) => `⚠️ _${engineLabel(engine)} has no usable sign-in right now — using ${label}._\n\n`,
      "its sign-in was unavailable before it could start",
      poolEngines,
    );
  } catch (caught) {
    const poolError = caught as TurnError;
    if (fallbackEndsTurn(poolError)) throw poolError;
    // No license of the selection could take over. The first license's own configuration
    // message stays authoritative (and unclassified as a provider failure); it says the rest
    // in one sentence, like a failed failover does.
    const tried = poolError?.fallbackTried?.length ? poolError.fallbackTried : poolEngines.map((id) => ({ engine: id, label: engineLabel(id) }));
    credentialGateError.details = { ...(credentialGateError.details || {}), fallbackError: poolError.message, alsoFailed: tried.map((t) => t.engine) };
    credentialGateError.message = `${credentialGateError.message} — ${labelList(tried.map((t) => t.label))} could not answer either: ${poolError.message}`;
    throw credentialGateError;
  }
}
