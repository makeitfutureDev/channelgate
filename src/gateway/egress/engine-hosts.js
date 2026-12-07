// The endpoints an ENGINE needs to answer a turn, reachable through the egress proxy even when the
// channel's Allow network switch is off. "Network off" means the agent's tools do not reach the
// internet — not that the model itself goes silent.
//
// Deliberately small and exact: an OAuth host or a telemetry host that is missing here fails that
// one call visibly (the proxy answers 403 with the reason), which is how a gap is found; a
// wildcard here would quietly widen every off-network channel.
import { platformOr } from "../../platforms/registry.js";

export const ENGINE_HOSTS = Object.freeze({
  claude: Object.freeze(["api.anthropic.com", "claude.ai", "statsig.anthropic.com"]),
  // ab.chatgpt.com and *.oaiusercontent.com were observed on a real codex-cli 0.156.1 turn (the
  // 2026-09-26 spike): experiment flags and the user-content downloads a turn may fetch. They are
  // reachable, but the login relay swaps only on the API hosts (catalog-rules.js CODEX_RELAY_RULE).
  codex: Object.freeze(["api.openai.com", "chatgpt.com", "ab.chatgpt.com", "auth.openai.com", "*.oaiusercontent.com"]),
});

// The endpoints one LICENSE KIND's turns need beyond its harness's, admitted with the network
// switch off ONLY while a turn on a license of that kind is live in the channel
// (holdLicenseKindHosts below). The egress socket is per CHANNEL and cannot tell which process
// sent a request, so while such a turn is live they are open to every process in that channel
// (a concurrent Claude or Codex turn included); with none live they are closed to all.
//
// Antigravity's personal Google sign-in (`agy-login`): the hosts the pinned CLI (agy 1.5.25) names
// for a signed-in account — the Code Assist and AI Code model APIs it calls for personal and
// business accounts, and Google's OAuth token endpoint it refreshes the sign-in at. Taken from the
// binary's strings; the user-info address (www.googleapis.com, which also serves Drive and
// Gmail) is deliberately absent — refusing it did not stop a turn in the probe, and a refused call
// names its host. The sign-in rides inside the container as a real file (an accepted trade-off of
// this kind), so nothing here is swapped: these are plain engine destinations.
export const LICENSE_KIND_HOSTS = Object.freeze({
  "agy-login": Object.freeze([
    "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com",
    "aicode.googleapis.com", "businessaicode.googleapis.com",
    "oauth2.googleapis.com",
  ]),
});
export const licenseKindHosts = (kind) => [...(LICENSE_KIND_HOSTS[kind] || [])];

// channel → (hold → kind). A channel is its platform and slug, as the egress service keys it.
const kindHolds = new Map();
const holdKey = ({ platform, slug } = {}) => `${platformOr(platform).id}|${String(slug || "")}`;

// Admit `kind`'s hosts for this channel until the returned release() is called (idempotent). A
// kind with no hosts, or a target with no slug, holds nothing.
export function holdLicenseKindHosts(target, kind) {
  if (!target?.slug || !LICENSE_KIND_HOSTS[kind]) return () => {};
  const key = holdKey(target);
  const token = Symbol(kind);
  const holds = kindHolds.get(key) || new Map();
  holds.set(token, kind);
  kindHolds.set(key, holds);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds.delete(token);
    if (!holds.size && kindHolds.get(key) === holds) kindHolds.delete(key);
  };
}

// The hosts the channel's live license-kind turns hold right now ([] when none).
export function liveLicenseKindHosts(ctx) {
  const holds = kindHolds.get(holdKey(ctx || {}));
  return holds ? [...new Set([...holds.values()].flatMap(licenseKindHosts))] : [];
}

// The union for the given engines (default: every engine). The proxy's policy uses the union: which
// harness answers the next request is a per-thread fact the socket cannot see, and every host here
// is an engine API the gateway itself authenticates.
export function engineHostsFor(engines = Object.keys(ENGINE_HOSTS)) {
  const out = new Set();
  for (const engine of engines) for (const host of ENGINE_HOSTS[engine] || []) out.add(host);
  return [...out];
}

// The hostname of an http(s) URL, or "" (for the Qwen endpoints and remote MCP URLs).
export function hostOfUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return ["https:", "http:"].includes(url.protocol) ? url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1") : "";
  } catch {
    return "";
  }
}
