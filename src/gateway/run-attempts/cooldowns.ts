// How long a license that failed is passed over: the cooldowns a turn writes after a usage limit,
// an outage or a broken credential, and reads before it starts a license again.
//
// Module state, held once: gateway/run.js and the attempt modules import this same file (run.js
// re-exports `resetEngineCooldowns`, the test seam).
//
// After a hit we route straight to the fallback for a cooldown window instead of re-probing the
// limited engine on every message. A usage-limit or outage cooldown is PER CHANNEL AND PER ENGINE
// (keyed `engine::slug`): one channel tripping the detector must not reroute every other channel
// for 15 minutes, and Claude being limited says nothing about Codex's quota. An authentication
// cooldown is gateway-wide: a shared daemon credential is broken for every channel.
import { engineCredentialState } from "../../engines/registry.js";

export const LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
// A provider that stayed unavailable through the in-place retries is an OUTAGE, not a quota: the
// channel's next turns go straight to the other harness for a few minutes, then try the primary
// again — long enough to ride out the blip, short enough that the thread comes home.
export const TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000;

const engineLimitedUntil = new Map<string, number>(); // `${engine}::${slug}` -> epoch ms the cooldown ends
const engineAuthFailedUntil = new Map<string, number>(); // engine -> epoch ms; a shared daemon credential is gateway-wide
// engine -> the credential fingerprint that FAILED. A cooldown remembers a broken credential, not
// a broken engine: once the operator replaces it (`codex login`), the fingerprint changes and the
// cooldown is dropped on the next turn instead of stranding every channel for the full window.
const engineAuthFailedFingerprint = new Map<string, string>();

// Test seam: the cooldown maps are module state that would otherwise leak between cases.
export function resetEngineCooldowns(): void {
  engineLimitedUntil.clear();
  engineAuthFailedUntil.clear();
  engineAuthFailedFingerprint.clear();
}

// Does the engine's credential differ from the one that failed? Only a POSITIVE answer — the
// adapter can read the credential, calls it usable, and it is not the failed one — releases the
// cooldown. An engine with no probe, an unreadable credential, or the same bytes keeps waiting.
export async function engineCredentialReplaced(engine: string): Promise<boolean> {
  const state = await engineCredentialState(engine).catch(() => null);
  if (!state?.known || !state.authenticated || !state.fingerprint) return false;
  return state.fingerprint !== (engineAuthFailedFingerprint.get(engine) || "");
}

/** The gateway-wide cooldown of a license whose credential failed. */
export async function rememberAuthFailure(engine: string): Promise<void> {
  const state = await engineCredentialState(engine).catch(() => null);
  // Independently authenticated channel CLIs have no shared service credential. One channel's
  // sign-in failure must never suppress that engine in every other conversation.
  if (!state?.known || !state.fingerprint) return;
  engineAuthFailedUntil.set(engine, Date.now() + LIMIT_COOLDOWN_MS);
  engineAuthFailedFingerprint.set(engine, state.fingerprint);
}

/** This license is known to be limited in this channel, or its credential failed, right now. */
export function coolingDown(engine: string, slug: string): boolean {
  return (engineLimitedUntil.get(`${engine}::${slug}`) || 0) > Date.now() || (engineAuthFailedUntil.get(engine) || 0) > Date.now();
}

/** Start this license's usage-limit cooldown in this channel. */
export function noteUsageLimit(engine: string, slug: string): void {
  engineLimitedUntil.set(`${engine}::${slug}`, Date.now() + LIMIT_COOLDOWN_MS);
}

/**
 * The cooldown a failed license gets before the walk (run-attempts/failover.ts `cooldown`): an
 * auth failure is a broken CREDENTIAL, so its cooldown is gateway-wide; a usage limit is a quota
 * the daemon can't scope any better than the channel that hit it; an outage gets the short one.
 */
export async function noteCooldown(engine: string, slug: string, kind: string): Promise<void> {
  if (kind === "authentication") await rememberAuthFailure(engine);
  else engineLimitedUntil.set(`${engine}::${slug}`, Date.now() + (kind === "transient" ? TRANSIENT_COOLDOWN_MS : LIMIT_COOLDOWN_MS));
}

/**
 * The license's credential failed gateway-wide and has not been replaced since. An expired
 * cooldown, or one whose credential was replaced, is dropped here.
 */
export async function authCooldownActive(engine: string): Promise<boolean> {
  const authUntil = engineAuthFailedUntil.get(engine) || 0;
  if (authUntil > Date.now() && !(await engineCredentialReplaced(engine))) return true;
  if (authUntil) { engineAuthFailedUntil.delete(engine); engineAuthFailedFingerprint.delete(engine); }
  return false;
}

/** The license hit its usage limit (or an outage) in this channel within the window; an expired entry is dropped. */
export function usageLimitActive(engine: string, slug: string): boolean {
  const limitKey = `${engine}::${slug}`;
  const until = engineLimitedUntil.get(limitKey) || 0;
  if (until > Date.now()) return true;
  if (until) engineLimitedUntil.delete(limitKey); // expired — retry this engine and drop the entry
  return false;
}
