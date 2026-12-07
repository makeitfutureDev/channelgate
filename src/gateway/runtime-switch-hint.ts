// What a failed turn says about moving it by hand, in one sentence for every chat system.
//
// When a turn dies on a provider limit/credential failure that automatic failover could NOT cover
// (the other harness is off, failover is disabled, the thread is PINNED to this harness or to a
// model, or the fallback failed too), the bare error leaves the person with no move. Name the
// manual one: every session can switch harness by asking for it. A pinned one says so explicitly:
// the person chose that harness or that model, and silence about it reads as a broken failover
// rather than a respected choice.
//
// The sentence names only what every chat system answers: the harness words of the engine
// directive (gateway/engine-directive.ts, applied by Slack's pipeline and by the ingest Microsoft
// Teams and Google Chat share) and `/model`, a command of the registry served on both intake
// paths (gateway/commands.ts). test/pinned-model-recovery.test.ts fails when either stops being
// true. A chat system supplies only its own word for a session (Slack: thread).
import { engineLabel, harnessOf, offeredHarnessIds } from "../engines/registry.js";

type HintOptions = {
  /** The chat system's word for a session. */
  session?: string;
  /** Narrows the offer to an explicit id list (tests). */
  engines?: readonly string[];
};

const label = engineLabel as (engine: string) => string;
const harness = harnessOf as (engine: string) => string;

/**
 * The hint for `error`, or "" for any other failure, so ordinary errors stay unadorned.
 *
 * The words offered are the other HARNESSES (registry.js offeredHarnessIds: the ones the directive
 * answers to): a license of the same harness is moved to automatically when the selection names
 * it, and is never something to type.
 */
export function runtimeSwitchHint(error: unknown, { session = "session", engines }: HintOptions = {}): string {
  const details: Record<string, any> = (error as { details?: Record<string, any> } | null)?.details || {};
  // `outsideFallback`: the harness has no automatic failover at all (run-attempts/failover.ts), so
  // its failure is answered like a pinned one even when a default chose it.
  const held = Boolean(details.runtimePinned || details.outsideFallback);
  if (details.providerError !== true && !(details.runtimeCredential === true && held)) return "";
  if (!held && details.providerKind !== "usage_limit" && details.providerKind !== "authentication") return "";
  const other = engines ? engines.filter((id) => id !== details.engine) : (offeredHarnessIds() as string[]).filter((id) => id !== harness(details.engine));
  if (!other.length) return "";
  const names = other.map((id) => `\`${id}\``).join(" or ");
  if (details.runtimePinned) {
    const pin = details.pinnedModel ? `${label(details.engine)} · \`${details.pinnedModel}\`` : label(details.engine);
    return `This ${session} is pinned to ${pin}, so it was not switched automatically — say ${names} to move it, or /model to repin it.`;
  }
  if (details.outsideFallback) {
    return `${label(harness(details.engine) || details.engine)} is never switched to another harness automatically — say ${names} in this ${session} to move it, or /model to pick another.`;
  }
  return `${label(details.engine)} is unavailable right now — say ${names} in this ${session} to run it on the other harness.`;
}
