// Destination policy for the egress proxy: may this channel reach host:port, and at which address?
//
// Why: once containers run with `--network none`, the proxy IS the network, so it is also the SSRF
// boundary. A container must not reach the daemon's loopback services, the LAN, or the cloud
// metadata endpoint just because a hostname resolves there. The check resolves ALL addresses and
// refuses when ANY of them is non-public (so a name that mixes a public and a private answer cannot
// be raced), then returns the first address PINNED for the connect — the proxy dials that literal,
// never the name again, which is what makes DNS rebinding useless.
//
// Address classes come from src/web/ip-policy.js (the admin UI's SSRF guard): loopback, private,
// link-local incl. 169.254.169.254, CGNAT, unspecified, multicast, documentation/reserved ranges,
// and IPv4-mapped IPv6 forms of all of them (it compares numeric addresses).
//
// Modes (the per-channel Allow network switch): "off" → only `engineHosts` (the engine endpoints
// and relays a turn needs); "on" → any public destination, or only `allowHosts` (plus engine hosts)
// when an allowlist is given. `rawPassthrough` ({host, port} entries) marks destinations that get a
// plain CONNECT tunnel WITHOUT TLS termination (SSH, Postgres); honored only when mode is "on".
// `privateDestinations` ({host, port, address}: admin-approved, see private-hosts.js) are the one
// exception to the public-only rule: an exact host:port match may reach its PINNED private or
// loopback address as a raw tunnel, only while every DNS answer still equals that pin.
// `self` (self-destination.ts) names the gateway's OWN web surface: a destination that is the
// gateway comes back with `self: { pathPrefix }`, which makes the proxy check every request's
// path (only a public file link passes), and a raw tunnel to it is refused (`gateway-self`).
// Unknown modes fail closed.
import dns from "node:dns";
import { isIP } from "node:net";
import { classifyAddress } from "../../web/ip-policy.js";
import { hostMatches, normalizeHost } from "./rules.js";
import { LOOPBACK_ALIAS, privateAddressProblem } from "./private-hosts.js";
import { SELF_CATEGORY, selfByAddress, selfByName, selfTunnelRefusal } from "./self-destination.ts";

const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

// A syntactically valid DNS name (no wildcard, ≤ 253 chars, labels 1–63 of [a-z0-9-]) or IP literal.
export function isValidDestinationHost(host) {
  const h = normalizeHost(host);
  if (!h) return false;
  if (isIP(h)) return !h.includes("%");
  if (h.length > 253) return false;
  const labels = h.split(".");
  return labels.every((label) => DNS_LABEL.test(label)) && !/^\d+$/.test(labels[labels.length - 1]);
}

function refuse(category, reason) {
  return { ok: false, category, reason, address: null, tunnel: false };
}

function matchesAny(patterns, hostname) {
  return Array.isArray(patterns) && patterns.some((pattern) => hostMatches(pattern, hostname));
}

function defaultLookup(hostname, options) {
  return dns.promises.lookup(hostname, options);
}

export const DNS_LOOKUP_TIMEOUT_MS = 5_000;

// A lookup runs on libuv's small shared thread pool; one that never answers must not hold a CONNECT
// (or a pool thread's worth of other channels' work) forever. Racing it against a deadline frees
// the request; the stuck lookup itself finishes or fails in the background.
function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("DNS lookup timed out"), { code: "CG_DNS_TIMEOUT" })), ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function resolveAll(hostname, lookup, timeoutMs = DNS_LOOKUP_TIMEOUT_MS) {
  if (isIP(hostname)) return [{ address: hostname, family: isIP(hostname) }];
  const fn = lookup || defaultLookup;
  // Support both a promise-returning lookup and the callback style of dns.lookup.
  const pending = fn.length >= 3
    ? new Promise((resolve, reject) => fn(hostname, { all: true, verbatim: true }, (err, addrs) => (err ? reject(err) : resolve(addrs))))
    : Promise.resolve().then(() => fn(hostname, { all: true, verbatim: true }));
  pending.catch(() => {}); // a lookup that loses the race may still reject later
  const result = await withDeadline(pending, timeoutMs);
  const list = Array.isArray(result) ? result : result ? [result] : [];
  return list.map((entry) => (typeof entry === "string" ? { address: entry, family: isIP(entry) } : entry));
}

// → { ok, category?, reason?, address, family?, tunnel, self? }.
// `allowLoopbackHosts` is TEST-ONLY: names listed there may resolve to loopback (the end-to-end
// suite points a fake hostname at a 127.0.0.1 upstream). Production callers never pass it.
export async function checkDestination({ hostname, port, mode, allowHosts = null, rawPassthrough = [], privateDestinations = [], engineHosts = [], self = null, lookup, allowLoopbackHosts = [], lookupTimeoutMs = DNS_LOOKUP_TIMEOUT_MS }) {
  const host = normalizeHost(hostname);
  const portNumber = Number(port);
  if (!isValidDestinationHost(host) || !Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    return refuse("invalid-destination", "The destination is not a valid host name and port.");
  }
  const engine = matchesAny(engineHosts, host);
  let tunnel = false;
  if (mode === "off") {
    if (!engine) return refuse("network-off", `Network access is off for this channel; ${host} is not an engine endpoint.`);
  } else if (mode === "on") {
    tunnel = Array.isArray(rawPassthrough) && rawPassthrough.some((rule) => hostMatches(rule?.host, host) && Number(rule?.port) === portNumber);
    if (allowHosts !== null && allowHosts !== undefined && !engine && !tunnel && !matchesAny(allowHosts, host)) {
      return refuse("not-allowlisted", `${host} is not on this channel's allowed hosts.`);
    }
  } else {
    return refuse("policy", "No network policy is configured for this channel.");
  }

  // The gateway itself, by name. A raw tunnel carries bytes the proxy never reads, so no path can
  // be checked in it: refused, whether it is declared pass-through or an approved private host.
  const selfNamed = selfByName(self, host, portNumber);
  // The gateway itself, by address: its own port on this machine, or on an address one of its
  // names resolves to. Those names are looked up only for a destination on that port.
  const selfAddressed = async (candidates) => {
    if (!self?.ownPorts?.includes(portNumber)) return null;
    const local = candidates.map((address) => selfByAddress(self, address, portNumber)).find(Boolean);
    if (local) return local;
    const named = [];
    for (const name of self.hosts || []) {
      if (isIP(name)) { named.push(name); continue; }
      try {
        for (const entry of await resolveAll(name, lookup, lookupTimeoutMs)) named.push(entry.address);
      } catch { /* a name that does not resolve adds no address */ }
    }
    return candidates.map((address) => selfByAddress(self, address, portNumber, named)).find(Boolean) || null;
  };
  const selfRefusal = () => refuse(SELF_CATEGORY, selfTunnelRefusal(host, portNumber));

  const pinned = mode === "on" && Array.isArray(privateDestinations)
    ? privateDestinations.find((rule) => normalizeHost(rule?.host) === host && Number(rule?.port) === portNumber)
    : null;
  if (selfNamed && (tunnel || pinned)) return selfRefusal();
  if (pinned) {
    if (await selfAddressed([pinned.address])) return selfRefusal();
    return checkPinned(host, portNumber, pinned, lookup, lookupTimeoutMs);
  }
  if (host === LOOPBACK_ALIAS) {
    return refuse("not-approved", `${host}:${portNumber} is not an approved private destination for this channel; ask an admin with channel_hosts (action allow_private).`);
  }

  let addresses;
  try {
    addresses = await resolveAll(host, lookup, lookupTimeoutMs);
  } catch (error) {
    if (error?.code === "CG_DNS_TIMEOUT") return refuse("dns-timeout", `${host} did not resolve in time.`);
    return refuse("dns-failure", `${host} could not be resolved.`);
  }
  if (!addresses.length) return refuse("dns-failure", `${host} could not be resolved.`);
  const loopbackOk = matchesAny(allowLoopbackHosts, host);
  for (const { address } of addresses) {
    const kind = classifyAddress(address);
    if (kind === "" || (kind === "loopback" && loopbackOk)) continue;
    const label = kind === "invalid" ? "an invalid address" : `a ${kind} address`;
    const hint = kind === "private" || kind === "loopback" || kind.startsWith("carrier-grade")
      ? ` An admin can approve this exact host and port with channel_hosts (action allow_private)${kind === "loopback" ? ` (reach it as ${LOOPBACK_ALIAS}:<port>)` : ""}.`
      : "";
    return refuse("blocked-address", `${host} resolves to ${label}, which channels may not reach.${hint}`);
  }
  const selfTarget = (await selfAddressed(addresses.map((entry) => entry.address))) || selfNamed;
  if (selfTarget && tunnel) return selfRefusal();
  const first = addresses[0];
  return { ok: true, address: first.address, family: first.family || isIP(first.address), tunnel, ...(selfTarget ? { self: selfTarget } : {}) };
}

// An approved private destination: the pinned address, only while DNS still agrees with it.
async function checkPinned(host, port, rule, lookup, lookupTimeoutMs) {
  const address = String(rule.address || "").toLowerCase();
  const problem = privateAddressProblem(address, port);
  if (problem) return refuse("blocked-address", `${host} ${problem}.`);
  if (host !== LOOPBACK_ALIAS && !isIP(host)) {
    let addresses;
    try {
      addresses = await resolveAll(host, lookup, lookupTimeoutMs);
    } catch (error) {
      if (error?.code === "CG_DNS_TIMEOUT") return refuse("dns-timeout", `${host} did not resolve in time.`);
      return refuse("dns-failure", `${host} could not be resolved.`);
    }
    if (!addresses.length || addresses.some((entry) => String(entry.address).toLowerCase() !== address)) {
      return refuse("pin-mismatch", `${host} no longer resolves only to its approved address ${address}; an admin must approve it again.`);
    }
  }
  return { ok: true, address, family: isIP(address), tunnel: true, private: true };
}
