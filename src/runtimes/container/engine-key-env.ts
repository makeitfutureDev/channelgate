// The daemon's own Anthropic API key, as an engine inside a proxy-mode container holds it.
//
// Why: an install that authenticates Claude with an API key keeps that key in the daemon's
// environment (service.env: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN), and
// src/engines/child-env.js passes those names to every engine child. Inside a channel container
// that made the REAL key readable by anything the agent ran — `printenv`, a script, a tool another
// member started — while every other credential there was already a placeholder the egress proxy
// swaps: the relayed sign-in, a channel's secrets, the login a nested `claude` uses (security
// review 2026-12-05, recommendation 4).
//
// What an engine's environment carries instead: under each of the two names the daemon holds, the
// channel's relay placeholder. The proxy swaps it for the daemon's CURRENT key, on
// api.anthropic.com only and only while the channel has live work and approves the gateway's
// Claude (gateway/egress/grants.js). Applied in the gateway-owned last group of buildClaudeEnv /
// buildCodexEnv, so nothing a channel stores can put a value back. The placeholder is asked from
// the egress service through the backend hook, because this layer must not import the grants (and
// the database) itself. No placeholder → the name is REMOVED: a container this rule applies to
// never receives the key because a lookup failed.
//
// Where the rule does NOT apply, and the environment is returned exactly as it came:
//   - the proxy is not the target's egress (the legacy bridge mode, a `/sudo` host thread): a
//     placeholder cannot authenticate where nothing swaps it;
//   - the channel has the admin-set raw network: its processes reach servers directly, beside the
//     proxy, and what they hold in this name keeps working there as it does today;
//   - the key belongs to an Anthropic-COMPATIBLE endpoint of the operator's own (ANTHROPIC_BASE_URL
//     set to anything but the Anthropic API): the relay swaps on api.anthropic.com only, and a key
//     meant for another server must never be sent there.
// Not covered here at all: OPENAI_API_KEY / CODEX_API_KEY. The proxy has no relay for a key in the
// daemon's environment under those names (Codex's own container login is the relayed auth.json,
// gateway/codex-token-relay.js), so they are passed on as before; a run on a provider's own
// credential (buildClaudeEnv's providerEnv) never reaches this step either. Documented limits.
import { egressProvider } from "./egress-hook.js";

// Kept in step with CLAUDE_API_RELAY_NAMES (gateway/egress/catalog-rules.js): a test pins it. Not
// imported from there — that module reaches the engine adapters, which import the env builders.
export const ANTHROPIC_KEY_ENV_NAMES: readonly string[] = Object.freeze(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

// Is this ANTHROPIC_BASE_URL the Anthropic API itself (unset counts)? The one definition of it:
// the grants ask the same question before they resolve an API-key relay.
export function isCanonicalAnthropicEndpoint(baseUrl: unknown): boolean {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  return !base || base === "https://api.anthropic.com";
}

interface EgressTarget {
  container?: { egress?: { active?: boolean; rawNetwork?: boolean } | null } | null;
}

// The proxy is this target's ONLY way out: its egress (the fact egressEnv() sets CG_EGRESS=proxy
// from) and no raw network beside it.
export function engineKeyRelayApplies(target: unknown): boolean {
  const egress = (target as EgressTarget | null | undefined)?.container?.egress;
  return egress?.active === true && egress.rawNetwork !== true;
}

/**
 * The engine environment with the daemon's Anthropic API key replaced by the channel's relay
 * placeholders (see the header). Returns `env` itself, untouched, wherever the rule does not
 * apply or there is no such key to stand for; a new object otherwise.
 */
export function applyEngineKeyRelay(env: Record<string, string>, target: unknown): Record<string, string> {
  if (!engineKeyRelayApplies(target)) return env;
  const held = ANTHROPIC_KEY_ENV_NAMES.filter((name) => env[name]);
  if (!held.length || !isCanonicalAnthropicEndpoint(env.ANTHROPIC_BASE_URL)) return env;
  let relay: Record<string, unknown> = {};
  try {
    relay = egressProvider()?.engineKeyEnv?.(target) || {};
  } catch {
    relay = {};
  }
  const out: Record<string, string> = { ...env };
  for (const name of held) {
    const placeholder = Object.hasOwn(relay, name) ? relay[name] : "";
    if (typeof placeholder === "string" && placeholder) out[name] = placeholder;
    else delete out[name];
  }
  return out;
}
