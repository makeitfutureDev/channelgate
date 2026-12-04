// The gateway's own web surface, seen from a channel container.
//
// Why: the egress proxy admits public destinations, and the gateway's Public URL is one. Without
// this rule a container could call back into the gateway that runs it — the run API (with a key
// it was handed or minted), the admin API, an approval link, an upload or editor page — and so
// act on the gateway from inside the confinement the gateway provides. Nothing in a channel needs
// that: a run reads and changes gateway state through the control MCP, which carries its own
// verified identity.
//
// What counts as "the gateway":
//   - by NAME: every host the web server answers its API for that is not loopback (the Public
//     URL's host, a configured external bind host, CG_ALLOWED_HOSTS), on the Public URL's port,
//     on 80 and 443 (a reverse proxy in front), and on the gateway's own listening port;
//   - by ADDRESS: the gateway's own listening port on one of this machine's interface addresses
//     or on an address one of those names resolves to, under whatever name it was reached
//     (another DNS name pointed at this host). The policy (policy.js) does that comparison.
// Other services on the same host or name, on other ports, are not the gateway and are left alone.
// When the Public URL has a PATH (`https://example.com/gateway`), only that path is the gateway:
// the rest of the site is somebody else's and stays reachable — but only for a path written
// plainly, because a reverse proxy would normalize `/x/../gateway/api` into the gateway's path.
//
// What is still allowed: a public file link (`GET`/`HEAD` `/f/<token>`, src/web/public-files.js).
// Such a link is made to be handed to a third party, the token is the whole authorization, and a
// run can only mint one for a file of its own conversation — fetching it gives the container
// nothing it does not already hold. Everything else is refused with a sentence that says why, and
// a raw (unread) tunnel to the gateway is refused outright because no path can be checked in it.
//
// Pure: no settings, no database. The service (service.js) gathers the inputs and hands the
// result to the destination policy, like every other part of the policy.
import { isIP } from "node:net";

export interface GatewaySelf {
  hosts: string[];
  ports: number[];
  addresses: string[];
  ownPorts: number[];
  // The Public URL's port and path ("" when it has none); 0 without a Public URL.
  publicPort: number;
  pathPrefix: string;
}

// What a decision carries when the destination is the gateway: requests on it are path-checked.
export interface SelfTarget {
  pathPrefix: string;
}

export const SELF_CATEGORY = "gateway-self";

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "localhost", "::1"]);

function normalizeName(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

// One spelling per address, so `2001:DB8:0:0::1` and an IPv4-mapped form compare equal to the
// address they reach. "" for anything that is not an IP literal.
export function canonicalAddress(value: unknown): string {
  const raw = normalizeName(value).split("%")[0];
  const family = isIP(raw);
  if (family === 4) return raw;
  if (family !== 6) return "";
  let text: string;
  try {
    text = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
  } catch {
    return "";
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(text);
  if (!mapped) return text;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

const isLoopbackName = (host: string) => WILDCARD_HOSTS.has(host) || /^127(\.\d{1,3}){3}$/.test(host);

function validPorts(values: Iterable<unknown>): number[] {
  const out = new Set<number>();
  for (const value of values) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port < 65536) out.add(port);
  }
  return [...out];
}

/**
 * The rule the destination policy receives. `hosts` are the names the web server answers its API
 * for (loopback and wildcard names are dropped here: a container cannot reach them anyway),
 * `interfaceAddresses` this machine's own addresses, `ownPorts` the gateway's listening port(s).
 */
export function gatewaySelfFrom({ publicUrl = "", hosts = [], ownPorts = [], interfaceAddresses = [] }: {
  publicUrl?: string;
  hosts?: Iterable<unknown>;
  ownPorts?: Iterable<unknown>;
  interfaceAddresses?: Iterable<unknown>;
} = {}): GatewaySelf {
  const names = new Set<string>();
  const own = validPorts(ownPorts);
  const ports: unknown[] = [80, 443, ...own];
  let pathPrefix = "";
  let publicPort = 0;
  const raw = String(publicUrl || "").trim();
  if (raw) {
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
      names.add(normalizeName(url.hostname));
      publicPort = Number(url.port || (url.protocol === "http:" ? 80 : 443));
      ports.push(publicPort);
      pathPrefix = url.pathname.replace(/\/+$/, "");
    } catch {
      /* an unparseable Public URL names no host */
    }
  }
  for (const host of hosts) names.add(normalizeName(host));
  const addresses = new Set<string>();
  for (const address of interfaceAddresses) {
    const canonical = canonicalAddress(address);
    if (canonical) addresses.add(canonical);
  }
  return {
    hosts: [...names].filter((name) => name && !isLoopbackName(name)).map((name) => canonicalAddress(name) || name),
    ports: validPorts(ports),
    addresses: [...addresses],
    ownPorts: own,
    publicPort,
    pathPrefix,
  };
}

/** Is `host:port` the gateway by name? */
export function selfByName(self: GatewaySelf | null | undefined, host: unknown, port: unknown): SelfTarget | null {
  if (!self?.hosts?.length) return null;
  const name = normalizeName(host);
  const key = canonicalAddress(name) || name;
  const portNumber = Number(port);
  if (!key || !self.hosts.includes(key) || !self.ports.includes(portNumber)) return null;
  // The gateway's own listener serves from the root; the Public URL's path exists only in front.
  const direct = self.ownPorts.includes(portNumber) && portNumber !== self.publicPort;
  return { pathPrefix: direct ? "" : self.pathPrefix };
}

/**
 * Is `address:port` the gateway's own listener, whatever name led there? `extraAddresses` are the
 * addresses the gateway's names currently resolve to (the policy looks them up).
 */
export function selfByAddress(self: GatewaySelf | null | undefined, address: unknown, port: unknown, extraAddresses: Iterable<unknown> = []): SelfTarget | null {
  if (!self || !self.ownPorts.includes(Number(port))) return null;
  const canonical = canonicalAddress(address);
  if (!canonical) return null;
  if (self.addresses.includes(canonical)) return { pathPrefix: "" };
  for (const extra of extraAddresses) if (canonicalAddress(extra) === canonical) return { pathPrefix: "" };
  return null;
}

export function selfTunnelRefusal(host: string, port: number): string {
  return `${host}:${port} is this gateway's own address. A channel cannot open a raw connection to the gateway that runs it.`;
}

const TOKEN_PATH = /^\/f\/[A-Za-z0-9_-]+$/;
// Anything a server in front could rewrite into another path: an escape, a backslash, a path
// parameter, a doubled slash, a `.` or `..` segment.
const REWRITABLE = /[%\\;]|\/\/|\/\.{1,2}(?:\/|$)/;

/**
 * "" when a request to the gateway's address may go through, else the sentence the client gets.
 * On the gateway itself only a public file link passes: `GET`/`HEAD` on exactly `/f/<token>`. The
 * path is matched as sent — no decoding, no dot segments, no doubled slashes — so nothing a
 * reverse proxy would later normalize into another route gets through. With a Public URL path,
 * a plainly written path outside it is not the gateway and passes like any other request.
 */
export function selfRequestProblem({ method, path, pathPrefix = "", host = "" }: { method: unknown; path: unknown; pathPrefix?: string; host?: string }): string {
  const verb = String(method ?? "").toUpperCase();
  const target = String(path ?? "");
  const cut = target.search(/[?#]/);
  const pathname = cut < 0 ? target : target.slice(0, cut);
  let rest = pathname;
  if (pathPrefix) {
    // Compared without case: some reverse proxies match paths that way.
    const lower = pathname.toLowerCase();
    const prefix = pathPrefix.toLowerCase();
    const inside = lower === prefix || lower.startsWith(`${prefix}/`);
    if (!inside && !REWRITABLE.test(pathname)) return "";
    rest = inside ? pathname.slice(pathPrefix.length) : "";
  }
  if ((verb === "GET" || verb === "HEAD") && TOKEN_PATH.test(rest)) return "";
  const name = host ? `${host} is` : "This is";
  return `${name} this gateway's own address, and a channel cannot call the gateway that runs it: its APIs and pages are refused from inside a channel. `
    + "Use the gateway's tools for anything about the gateway itself. A public file link (/f/<token>) can still be fetched from here, and it keeps working for whoever it was made for.";
}
