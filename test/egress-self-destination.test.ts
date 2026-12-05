// The gateway's own web surface as a destination (src/gateway/egress/self-destination.ts and its
// use in policy.js).
//
// What must hold: the Public URL's host — and every other non-loopback name the web server answers
// for — is recognized on the ports that are the gateway; the gateway's own port is recognized on
// this machine's addresses whatever name led there; on the gateway only a public file link passes,
// with the path matched exactly as sent; a raw tunnel to the gateway is refused; the channel's
// network switch still answers first.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const self = await import("../src/gateway/egress/self-destination.ts");
type Loose = Record<string, any>;
const { checkDestination } = (await import("../src/gateway/egress/policy.js")) as Loose;

const RULE = self.gatewaySelfFrom({
  publicUrl: "https://gateway.example.com",
  hosts: ["localhost", "127.0.0.1", "::1", "0.0.0.0", "gateway.example.com", "Alt.Example.com.", "93.184.216.9"],
  ownPorts: [4748],
  interfaceAddresses: ["127.0.0.1", "93.184.216.7", "2606:2800:220:1::7"],
});

test("the rule names the gateway's non-loopback hosts, its ports and this machine's addresses", () => {
  assert.deepEqual(RULE.hosts.sort(), ["93.184.216.9", "alt.example.com", "gateway.example.com"]);
  assert.deepEqual(RULE.ports.sort((a: number, b: number) => a - b), [80, 443, 4748]);
  assert.deepEqual(RULE.ownPorts, [4748]);
  assert.equal(RULE.publicPort, 443);
  assert.equal(RULE.pathPrefix, "");
  const custom = self.gatewaySelfFrom({ publicUrl: "http://gw.example.com:8080/gateway/", ownPorts: [4748] });
  assert.deepEqual(custom.hosts, ["gw.example.com"]);
  assert.deepEqual(custom.ports.sort((a: number, b: number) => a - b), [80, 443, 4748, 8080]);
  assert.equal(custom.pathPrefix, "/gateway");
  assert.equal(self.gatewaySelfFrom({ publicUrl: "gateway.example.com" }).hosts[0], "gateway.example.com", "a bare host is read as https");
  // No Public URL and a loopback bind: nothing is the gateway by name.
  assert.deepEqual(self.gatewaySelfFrom({ hosts: ["localhost", "127.0.0.1", "::1", "0.0.0.0"], ownPorts: [4748] }).hosts, []);
});

test("selfByName matches the host on the gateway's ports only, in any spelling", () => {
  for (const [host, port] of [["gateway.example.com", 443], ["GATEWAY.example.com.", 443], ["gateway.example.com", 80], ["gateway.example.com", 4748], ["alt.example.com", 443], ["93.184.216.9", 443]] as const) {
    assert.deepEqual(self.selfByName(RULE, host, port), { pathPrefix: "" }, `${host}:${port}`);
  }
  for (const [host, port] of [["gateway.example.com", 8443], ["gateway.example.com", 22], ["other.example.com", 443], ["sub.gateway.example.com", 443], ["", 443]] as const) {
    assert.equal(self.selfByName(RULE, host, port), null, `${host}:${port}`);
  }
  assert.equal(self.selfByName(null, "gateway.example.com", 443), null);
  // A Public URL with a path: that path is the gateway behind the reverse proxy, but the gateway's
  // own listener serves from the root.
  const prefixed = self.gatewaySelfFrom({ publicUrl: "https://example.com/gateway", ownPorts: [4748] });
  assert.deepEqual(self.selfByName(prefixed, "example.com", 443), { pathPrefix: "/gateway" });
  assert.deepEqual(self.selfByName(prefixed, "example.com", 4748), { pathPrefix: "" });
});

test("selfByAddress matches the gateway's own port on this machine, in any address spelling", () => {
  assert.deepEqual(self.selfByAddress(RULE, "93.184.216.7", 4748), { pathPrefix: "" });
  assert.deepEqual(self.selfByAddress(RULE, "::ffff:93.184.216.7", 4748), { pathPrefix: "" }, "IPv4-mapped");
  assert.deepEqual(self.selfByAddress(RULE, "2606:2800:220:1:0:0:0:7", 4748), { pathPrefix: "" }, "uncompressed IPv6");
  assert.equal(self.selfByAddress(RULE, "93.184.216.7", 443), null, "another service on this machine is not the gateway");
  assert.equal(self.selfByAddress(RULE, "93.184.216.8", 4748), null);
  assert.deepEqual(self.selfByAddress(RULE, "93.184.216.44", 4748, ["93.184.216.44"]), { pathPrefix: "" }, "an address the gateway's name resolves to");
  assert.equal(self.canonicalAddress("not-an-ip"), "");
});

test("on the gateway only a public file link passes, matched exactly as sent", () => {
  const ok = (method: string, path: string, pathPrefix = "") => self.selfRequestProblem({ method, path, pathPrefix, host: "gateway.example.com" });
  assert.equal(ok("GET", "/f/AbC_d-09"), "");
  assert.equal(ok("HEAD", "/f/AbC_d-09"), "");
  assert.equal(ok("get", "/f/AbC_d-09?download=1"), "");
  const refused = [
    ["POST", "/api/runs"], ["GET", "/api/runs/abc"], ["GET", "/api/health"], ["GET", "/api/settings"], ["POST", "/api/secrets/reveal"],
    ["GET", "/approve/tok"], ["POST", "/approve/tok"], ["POST", "/mcp/skills"], ["GET", "/"], ["GET", ""], ["GET", "/activity"],
    ["GET", "/file-editor/x"], ["GET", "/file-download/x"], ["POST", "/file-upload/x"], ["POST", "/api/teams/messages"],
    // The link route itself, with anything but a read.
    ["POST", "/f/AbC"], ["PUT", "/f/AbC"], ["DELETE", "/f/AbC"], ["OPTIONS", "/f/AbC"],
    // Nothing a server in front could normalize into another route.
    ["GET", "/f/AbC/../../api/runs"], ["GET", "/f/../api/runs"], ["GET", "/f/%2e%2e/api/runs"], ["GET", "/f/AbC%2f..%2fapi"], ["GET", "//f/AbC"],
    ["GET", "/f//AbC"], ["GET", "/f/AbC/"], ["GET", "/f/"], ["GET", "/f"], ["GET", "/F/AbC"], ["GET", "/f/AbC;x=1"], ["GET", "/f\\AbC"], ["GET", "/x/../f/AbC"],
    ["GET", "/f/Ab.C"], ["GET", "https://other.example/f/AbC"],
  ];
  for (const [method, path] of refused) {
    const problem = ok(method, path);
    assert.ok(problem, `${method} ${path}`);
    assert.match(problem, /^gateway\.example\.com is this gateway's own address, and a channel cannot call the gateway that runs it/);
    assert.match(problem, /public file link \(\/f\/<token>\) can still be fetched/);
  }
});

test("a Public URL with a path: only that path is the gateway, and only plainly written paths are outside it", () => {
  const ok = (method: string, path: string) => self.selfRequestProblem({ method, path, pathPrefix: "/gateway" });
  assert.equal(ok("GET", "/gateway/f/AbC"), "");
  assert.equal(ok("HEAD", "/gateway/f/AbC?x=1"), "");
  // The rest of the site is somebody else's.
  assert.equal(ok("POST", "/shop/api/orders"), "");
  assert.equal(ok("GET", "/"), "");
  assert.equal(ok("GET", "/gateway-docs/index.html"), "", "a longer name is not the gateway's path");
  for (const [method, path] of [
    ["POST", "/gateway/api/runs"], ["GET", "/gateway"], ["GET", "/gateway/"], ["POST", "/GATEWAY/api/runs"], ["GET", "/Gateway/approve/t"],
    ["GET", "/shop/../gateway/api/runs"], ["GET", "/shop/%2e%2e/gateway/api/runs"], ["GET", "//gateway/api/runs"], ["GET", "/./gateway/api/runs"],
    ["GET", "/shop;x/..;/gateway/api"], ["GET", "/gateway/f/../api/runs"], ["POST", "/gateway/f/AbC"],
  ]) {
    const problem = ok(method, path);
    assert.ok(problem, `${method} ${path}`);
    assert.match(problem, /^This is this gateway's own address/);
  }
});

// ── In the destination policy ───────────────────────────────────────────────────────────────────

const ADDRESSES: Record<string, string> = {
  "gateway.example.com": "93.184.216.10", // a reverse proxy elsewhere
  "alt.example.com": "93.184.216.10",
  "alias.attacker.example": "93.184.216.7", // another name for this machine
  "via-proxy.attacker.example": "93.184.216.10", // another name for the address the Public URL resolves to
  "site.example.org": "93.184.216.80",
  "db.internal.example": "10.0.0.5",
};
const lookup = async (hostname: string) => {
  if (ADDRESSES[hostname]) return [{ address: ADDRESSES[hostname], family: 4 }];
  throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
};
const decide = (hostname: string, port: number, extra: Loose = {}) => checkDestination({ hostname, port, mode: "on", self: RULE, lookup, ...extra });

test("policy: the gateway's host is admitted for inspection and marked, other destinations are not", async () => {
  for (const [host, port] of [["gateway.example.com", 443], ["gateway.example.com", 80], ["alt.example.com", 443], ["Gateway.Example.com.", 443]] as const) {
    const decision = await decide(host, port);
    assert.equal(decision.ok, true, `${host}:${port}`);
    assert.equal(decision.tunnel, false);
    assert.deepEqual(decision.self, { pathPrefix: "" });
  }
  const other = await decide("site.example.org", 443);
  assert.equal(other.ok, true);
  assert.equal(other.self, undefined);
  const otherPort = await decide("gateway.example.com", 8443);
  assert.equal(otherPort.self, undefined, "another service on the same name is not the gateway");
  const none = await checkDestination({ hostname: "gateway.example.com", port: 443, mode: "on", lookup });
  assert.equal(none.self, undefined, "no rule, no mark");
});

test("policy: the gateway's own port is the gateway under any name that reaches it", async () => {
  // Another DNS name for this machine.
  assert.deepEqual((await decide("alias.attacker.example", 4748)).self, { pathPrefix: "" });
  // Another DNS name for the address the gateway's Public URL resolves to.
  assert.deepEqual((await decide("via-proxy.attacker.example", 4748)).self, { pathPrefix: "" });
  // The addresses themselves.
  assert.deepEqual((await decide("93.184.216.7", 4748)).self, { pathPrefix: "" });
  assert.deepEqual((await decide("93.184.216.10", 4748)).self, { pathPrefix: "" });
  // The same addresses on other ports are other services.
  assert.equal((await decide("alias.attacker.example", 443)).self, undefined);
  assert.equal((await decide("93.184.216.7", 8080)).self, undefined);
  assert.equal((await decide("site.example.org", 4748)).self, undefined);
});

test("policy: a raw tunnel to the gateway is refused, declared pass-through or approved private host", async () => {
  const raw = await decide("gateway.example.com", 443, { rawPassthrough: [{ host: "gateway.example.com", port: 443 }] });
  assert.equal(raw.ok, false);
  assert.equal(raw.category, "gateway-self");
  assert.match(raw.reason, /gateway\.example\.com:443 is this gateway's own address/);
  const rawAlias = await decide("alias.attacker.example", 4748, { rawPassthrough: [{ host: "alias.attacker.example", port: 4748 }] });
  assert.equal(rawAlias.category, "gateway-self");
  const pinnedByName = await decide("gateway.example.com", 4748, { privateDestinations: [{ host: "gateway.example.com", port: 4748, address: "10.0.0.5" }] });
  assert.equal(pinnedByName.category, "gateway-self");
  const lan = self.gatewaySelfFrom({ publicUrl: "https://gateway.example.com", ownPorts: [4748], interfaceAddresses: ["10.0.0.5"] });
  const pinnedByAddress = await checkDestination({ hostname: "db.internal.example", port: 4748, mode: "on", self: lan, lookup, privateDestinations: [{ host: "db.internal.example", port: 4748, address: "10.0.0.5" }] });
  assert.equal(pinnedByAddress.category, "gateway-self", "this machine's LAN address on the gateway's port");
  // An approved private host that is not the gateway still gets its tunnel.
  const database = await checkDestination({ hostname: "db.internal.example", port: 5432, mode: "on", self: lan, lookup, privateDestinations: [{ host: "db.internal.example", port: 5432, address: "10.0.0.5" }] });
  assert.equal(database.ok, true);
  assert.equal(database.tunnel, true);
  // And a declared raw tunnel elsewhere is unchanged.
  const ssh = await decide("site.example.org", 22, { rawPassthrough: [{ host: "site.example.org", port: 22 }] });
  assert.deepEqual({ ok: ssh.ok, tunnel: ssh.tunnel, self: ssh.self }, { ok: true, tunnel: true, self: undefined });
});

test("policy: the network switch answers first", async () => {
  const off = await checkDestination({ hostname: "gateway.example.com", port: 443, mode: "off", self: RULE, lookup, engineHosts: ["api.anthropic.com"] });
  assert.equal(off.category, "network-off");
  // Admitted as an "engine host" (a channel's selected remote MCP on the gateway's own name) while
  // the switch is off: still the gateway, still path-checked.
  const listed = await checkDestination({ hostname: "gateway.example.com", port: 443, mode: "off", self: RULE, lookup, engineHosts: ["gateway.example.com"] });
  assert.deepEqual(listed.self, { pathPrefix: "" });
});
